/**
 * End-to-end M3 acceptance tests through the real `fcktory` CLI (`run`, `gate`, `capture`),
 * real OS sandbox (Seatbelt on macOS, bubblewrap on Linux), real `SnapshotToolRunner`
 * (`node --test`), real `liveGateDeskLayer` (Pin, risk tiering, focused diff), and real
 * `githubShipperLayer` (local bare Git remote + local mock GitHub HTTP/GraphQL API +
 * ephemeral 0600 RSA key), with only a fake `claude` binary.
 *
 * Runs with FCK_SANDBOX_IT=mac or FCK_SANDBOX_IT=linux. Never uses real Claude or real GitHub.
 */
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import { checkSpecDigestOf, compileGraph, loop, seq, step } from "../../src/ir/dsl.ts";
import type { Flow, StepDef } from "../../src/ir/types.ts";
import { verifyShipStamp } from "../../src/ship/attestation.ts";
import { bellsLayer } from "../../src/store/events.ts";
import { layer as sqlLayer, WriteSql } from "../../src/store/sql.ts";
import { BIN, type CliChild, logOf, realParts, startCli } from "../support/cli-child.ts";
import { git, makeTree, MOCK_GH_TOKEN, startMockGitHubForBareRepo } from "../support/ship-world.ts";

const PLATFORM = process.env.FCK_SANDBOX_IT;
const OWNER = randomBytes(24).toString("hex");
const CLAUDE_TOKEN = `sk-ant-oat01-fake${randomBytes(16).toString("hex")}`;
/**
 * Fake `claude` binary running inside the real sandbox:
 * - Reads full prompt from stdin so it receives `AiInput.gates` feedback on round 2.
 * - Mode `fix`: on round 1 fixes `math.js`; when `Human Gate feedback` contains
 *   `please add unit doc`, adds a JSDoc comment to `math.js` and submits.
 * - Mode `touch_protected`: fixes `math.js` AND edits `test/math.test.js` (matches protectedPaths).
 */
const fakeClaude = (node: string, modeFile: string) => `#!${node}
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const argv = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8"));
const server = Object.values(config.mcpServers)[0];
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
let promptText = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { promptText += chunk; });
process.stdin.on("end", () => {
  out({ type: "system", subtype: "init" });
  const feedbackMatch = /## Human Gate feedback[\\s\\S]*?\`\`\`json\\n([\\s\\S]*?)\\n\`\`\`/.exec(promptText);
  let gateComment = "";
  if (feedbackMatch) {
    try {
      const gates = JSON.parse(feedbackMatch[1]);
      if (Array.isArray(gates) && gates.length > 0 && typeof gates[0].comment === "string") {
        gateComment = gates[0].comment;
      }
    } catch {}
  }
  if (mode === "touch_protected") {
    fs.writeFileSync("math.js", "exports.add = (a, b) => a + b;\\n");
    const prevTest = fs.readFileSync("test/math.test.js", "utf8");
    fs.writeFileSync("test/math.test.js", "// touched protected test\\n" + prevTest);
  } else if (gateComment.includes("please add unit doc")) {
    fs.writeFileSync("math.js", "/** Adds two numbers. */\\nexports.add = (a, b) => a + b;\\n");
  } else {
    fs.writeFileSync("math.js", "exports.add = (a, b) => a + b;\\n");
  }
  out({
    type: "assistant",
    message: {
      id: gateComment ? "m2" : "m1",
      content: [{ type: "tool_use", name: "Edit", input: { file_path: "/work/math.js" } }],
      usage: { input_tokens: 12 },
    },
  });
  const bridge = spawn(server.command, server.args, {
    env: server.env,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const send = (m) => bridge.stdin.write(JSON.stringify(m) + "\\n");
  bridge.stdout.on("data", (d) => {
    if (!String(d).includes('"id":2')) return;
    bridge.stdin.end();
    out({
      type: "result",
      subtype: "success",
      is_error: false,
      total_cost_usd: 0.001,
      usage: { input_tokens: 12, output_tokens: 6 },
    });
    process.exit(0);
  });
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "fake-m3", version: "1" },
    },
  });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "submit_done",
      arguments: { summary: gateComment ? "added unit doc per gate feedback" : "fixed add" },
    },
  });
});
`;

const EMPTY = { type: "object", properties: {}, required: [], additionalProperties: false };
const SUMMARY = {
  type: "object",
  properties: { summary: { type: "string" } },
  required: ["summary"],
  additionalProperties: false,
};

const IMPL = {
  kind: "ai",
  id: "impl",
  executorId: "fix",
  executorDigest: "fix",
  label: "fix the bug",
  station: "forge",
  role: "@dev",
  workspace: "write_exclusive",
  inputJsonSchema: EMPTY,
  portJsonSchemas: { done: SUMMARY },
  timeoutMs: 300_000,
  retry: { max: 1, on: ["lease_lost"] },
} as const;

const CHECK_DEF = {
  kind: "tool",
  id: "t",
  checkId: "unit",
  command: ["node", "--test"],
  label: "unit tests",
  station: "lab_fast",
  exitCodePortMap: { "0": "pass", "1": "fail" },
  covers: ["unit"],
  timeoutMs: 60_000,
} as const satisfies StepDef;

const GATE = step({
  kind: "gate",
  id: "g",
  label: "human review",
  station: "control_tower",
  portJsonSchemas: { approve: EMPTY, pushback: EMPTY, reject: EMPTY },
});

const SHIP = step({
  kind: "ship",
  id: "ship",
  label: "ship PR",
  station: "shipping_dock",
  action: "enqueue_merge",
  capabilities: ["github_ship"],
  requiredChecks: ["unit"],
  portJsonSchemas: { shipped: EMPTY, conflict: EMPTY, blocked: EMPTY },
});

/** Outer human-feedback loop (`fail` / `pushback` return to AI; `approve` advances to `ship`; `reject` ends). */
const M3_FLOW: Flow = seq(
  loop(
    { id: "review_loop", maxAuto: 2, maxHuman: 2, maxTotal: 6, stallFingerprints: 2 },
    seq(step(IMPL), step(CHECK_DEF), GATE),
    { repeatOn: ["fail", "pushback"] },
  ),
  SHIP,
);

const INITIAL_FILES = {
  "math.js": "exports.add = (a, b) => a - b;\n",
  "test/math.test.js":
    'const test = require("node:test");\nconst assert = require("node:assert");\n' +
    'const { add } = require("../math.js");\ntest("adds", () => assert.strictEqual(add(2, 3), 5));\n',
} as const;

const assertNoSecrets = (text: string, extraSecrets: ReadonlyArray<string> = []): void => {
  for (const secret of [OWNER, CLAUDE_TOKEN, MOCK_GH_TOKEN, "BEGIN PRIVATE KEY", ...extraSecrets]) {
    if (secret.length > 0) expect(text).not.toContain(secret);
  }
};

const runCliCommand = (
  args: ReadonlyArray<string>,
  extraEnv: Readonly<Record<string, string>> = {},
  timeoutMs = 60_000,
): Promise<{
  readonly code: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
}> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { ...process.env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`CLI timed out (${args.join(" ")}): stdout=${stdout} stderr=${stderr}`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      try {
        assertNoSecrets(`${stdout}\n${stderr}`);
        resolve({ code, signal, stdout, stderr });
      } catch (err) {
        reject(err);
      }
    });
  });

if (PLATFORM === "mac" || PLATFORM === "linux") {
  const linux = PLATFORM === "linux";
  const parts = realParts(linux, "fckm3");
  const { roots } = parts;

  const createWorld = async (name: string) => {
    const root = linux
      ? mkdtempSync(`/srv/fck/work/m3-${name}-`)
      : realpathSync(mkdtempSync(join(tmpdir(), `fck-m3-${name}-`)));
    roots.push(root);
    if (linux) chmodSync(root, 0o2770);
    const brokerDir = linux
      ? join(root, "state", "broker")
      : realpathSync(mkdtempSync("/tmp/fcm3-"));
    if (!linux) roots.push(brokerDir);

    const fake = join(root, "fake");
    mkdirSync(fake);
    chmodSync(fake, 0o2750);
    const node = linux ? "/opt/fck/node/bin/node" : realpathSync(process.execPath);
    const fakeBox = linux ? "/opt/vendors/fake" : fake;
    const modeFile = join(fake, "mode");
    writeFileSync(modeFile, "fix\n");
    chmodSync(modeFile, 0o644);
    writeFileSync(join(fake, "claude.cjs"), fakeClaude(node, `${fakeBox}/mode`), { mode: 0o755 });

    const repo = join(root, "repo");
    mkdirSync(join(repo, "test"), { recursive: true });
    writeFileSync(join(repo, "math.js"), INITIAL_FILES["math.js"]);
    writeFileSync(join(repo, "test/math.test.js"), INITIAL_FILES["test/math.test.js"]);

    const remoteBare = join(root, "remote.git");
    git(remoteBare, ["init", "--bare", "--initial-branch=main", remoteBare]);
    const remoteBaseTreeSha = makeTree(remoteBare, INITIAL_FILES);
    const baseCommitSha = git(remoteBare, ["commit-tree", remoteBaseTreeSha], "initial commit\n");
    git(remoteBare, ["update-ref", "refs/heads/main", baseCommitSha]);

    const gh = await startMockGitHubForBareRepo("acme", "widget", remoteBare);

    const secretsDir = join(root, "secrets");
    mkdirSync(secretsDir, { mode: 0o700 });
    chmodSync(secretsDir, 0o700);
    const tokenFile = join(secretsDir, "token");
    writeFileSync(tokenFile, `${CLAUDE_TOKEN}\n`, { mode: 0o600 });
    chmodSync(tokenFile, 0o600);
    const keyFile = join(secretsDir, "app.pem");
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const privateKeyPem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const privateKeySnippet = privateKeyPem.split("\n")[1] ?? "";
    writeFileSync(keyFile, privateKeyPem, {
      mode: 0o600,
    });
    chmodSync(keyFile, 0o600);

    const makeSpec = (
      filename: string,
      shipOverrides: Readonly<Record<string, unknown>> = {},
    ): string => {
      const specPath = join(root, filename);
      writeFileSync(
        specPath,
        JSON.stringify({
          flow: M3_FLOW,
          cast: {
            "@dev": {
              vendor: "anthropic",
              cli: "claude",
              accountId: "owner",
              model: "claude-haiku-5-5",
              authProfile: "subscription",
            },
          },
          policy: { visibility: "private", protectedPaths: ["test/**"] },
          repo: "repo",
          instructions: { fix: "Fix add in math.js, then submit." },
          claude: { mounts: [{ host: fake, box: fakeBox }], tools: ["Read", "Edit"], maxTurns: 4 },
          ship: {
            owner: "acme",
            repo: "widget",
            baseBranch: "main",
            remoteUrl: `file://${remoteBare}`,
            allowLocalRemote: true,
            apiBaseUrl: gh.baseUrl,
            appId: 101,
            installationId: 202,
            privateKeyFile: keyFile,
            enqueue: true,
            ...shipOverrides,
          },
        }),
      );
      return specPath;
    };

    const spec = makeSpec("spec.json");
    const graph = await Effect.runPromise(compileGraph(M3_FLOW));
    const unitNode = graph.nodes.t!;
    if (unitNode.kind !== "tool") throw new Error("expected tool node 't'");
    const unitSpecDigest = await Effect.runPromise(checkSpecDigestOf(unitNode));
    const stateDir = join(root, "state");
    const db = join(stateDir, "control", "factory.db");
    const treesDir = join(stateDir, "control", "trees.git");

    const run = (args: ReadonlyArray<string>): CliChild =>
      startCli(parts, OWNER, [
        "--state-dir",
        stateDir,
        "--broker-dir",
        brokerDir,
        "--claude",
        `${fakeBox}/claude.cjs`,
        "--token-file",
        tokenFile,
        "--driver",
        PLATFORM,
        "--home-dir",
        join(root, "homes"),
        ...args,
      ]);

    return {
      root,
      stateDir,
      db,
      treesDir,
      remoteBare,
      baseCommitSha,
      remoteBaseTreeSha,
      privateKeySnippet,
      unitSpecDigest,
      gh,
      spec,
      makeSpec,
      run,
      mode: (m: string) => writeFileSync(modeFile, `${m}\n`),
      close: () => gh.close(),
    };
  };

  describe(`M3 end-to-end acceptance (${PLATFORM}, real CLI + sandbox + bare Git + mock GitHub)`, () => {
    it(
      "E2E-1: full pipeline (pushback -> feedback loop -> stale 409 -> approve -> attested stamp -> PR + Merge Queue)",
      { timeout: 300_000 },
      async () => {
        const w = await createWorld("e2e1");
        try {
          const runId = "m3-e2e-1";
          const child = w.run(["--spec", w.spec, "--run-id", runId, "--listen", "127.0.0.1:0"]);
          const { url } = (await child.line("listening")) as { url: string };
          const started = (await child.line("run.started")) as { baseTreeSha: string };
          expect(started.baseTreeSha).toBe(w.remoteBaseTreeSha);

          // Round 1 Gate opens after fake claude fixes math.js and real `node --test` passes.
          const gate1 = (await child.line("gate.opened")) as {
            gateId: string;
            sourceTreeSha: string;
            policyDigest: string;
            options: ReadonlyArray<string>;
            risk?: { tier: string; changedPaths: ReadonlyArray<string> };
            diffArtifact?: { artifactId: string; sha256: string; uri: string };
          };
          expect(gate1.options).toEqual(["approve", "pushback", "reject"]);
          expect(gate1.sourceTreeSha).not.toBe(started.baseTreeSha);
          expect(gate1.risk).toBeDefined();
          expect(gate1.diffArtifact).toBeDefined();

          // Inspect via separate `fcktory gate list` and `fcktory gate show` CLI processes.
          const listRes = await runCliCommand([
            "gate",
            "list",
            "--state-dir",
            w.stateDir,
            "--run-id",
            runId,
            "--json",
          ]);
          expect(listRes.code).toBe(0);
          const listed = JSON.parse(listRes.stdout) as {
            gates: ReadonlyArray<{
              gateId: string;
              status: string;
              sourceTreeSha: string;
              riskTier: string;
            }>;
          };
          expect(listed.gates).toHaveLength(1);
          expect(listed.gates[0]).toMatchObject({
            gateId: gate1.gateId,
            status: "open",
            sourceTreeSha: gate1.sourceTreeSha,
            riskTier: gate1.risk!.tier,
          });

          const showHttpRes = await runCliCommand(
            [
              "gate",
              "show",
              gate1.gateId,
              "--run-id",
              runId,
              "--url",
              url,
              "--state-dir",
              w.stateDir,
              "--json",
            ],
            { FCK_OWNER_TOKEN: OWNER },
          );
          expect(showHttpRes.code).toBe(0);
          const showHttp = JSON.parse(showHttpRes.stdout) as {
            gateId: string;
            sourceTreeSha: string;
            policyDigest: string;
            risk: { tier: string; changedPaths: ReadonlyArray<string> };
            diffArtifact: { sha256: string };
          };
          expect(showHttp).toMatchObject({
            gateId: gate1.gateId,
            sourceTreeSha: gate1.sourceTreeSha,
            policyDigest: gate1.policyDigest,
            risk: { tier: gate1.risk!.tier, changedPaths: ["math.js"] },
            diffArtifact: { sha256: gate1.diffArtifact!.sha256 },
          });

          // Local `gate show` verifies and previews the focused diff artifact on disk.
          const showLocalRes = await runCliCommand([
            "gate",
            "show",
            gate1.gateId,
            "--run-id",
            runId,
            "--state-dir",
            w.stateDir,
            "--json",
          ]);
          expect(showLocalRes.code).toBe(0);
          const showLocal = JSON.parse(showLocalRes.stdout) as {
            diffPreview?: string;
            diffNote?: string;
          };
          expect(showLocal.diffNote).toBeUndefined();
          expect(showLocal.diffPreview).toContain("+exports.add = (a, b) => a + b;");

          // Verify Git Pin recorded for Round 1 Gate.
          const logAtGate1 = await logOf(w.db, runId);
          const opened1 = logAtGate1.find(
            (e) => e.type === "gate.opened" && e.data.gateId === gate1.gateId,
          )!;
          expect(git(w.treesDir, ["rev-parse", `refs/fcktory/pins/${runId}/${opened1.seq}`])).toBe(
            gate1.sourceTreeSha,
          );

          // Pushback over HTTP via `fcktory gate answer --url`.
          const pushbackRes = await runCliCommand(
            [
              "gate",
              "answer",
              gate1.gateId,
              "--run-id",
              runId,
              "--url",
              url,
              "--port",
              "pushback",
              "--comment",
              "please add unit doc",
              "--json",
            ],
            { FCK_OWNER_TOKEN: OWNER },
          );
          expect(pushbackRes.code).toBe(0);
          expect(JSON.parse(pushbackRes.stdout)).toMatchObject({
            runId,
            gateId: gate1.gateId,
            port: "pushback",
          });

          // Round 2 Gate opens after fake claude reads `AiInput.gates` comment and updates math.js.
          const gate2 = (await child.line("gate.opened", (l) => l.gateId !== gate1.gateId)) as {
            gateId: string;
            sourceTreeSha: string;
            policyDigest: string;
          };
          expect(gate2.gateId).not.toBe(gate1.gateId);
          expect(gate2.sourceTreeSha).not.toBe(gate1.sourceTreeSha);

          // Round 2 diff preview proves human comment flowed through `AiInput.gates` into round 2.
          const show2Res = await runCliCommand([
            "gate",
            "show",
            gate2.gateId,
            "--run-id",
            runId,
            "--state-dir",
            w.stateDir,
            "--json",
          ]);
          expect(show2Res.code).toBe(0);
          const show2 = JSON.parse(show2Res.stdout) as { diffPreview?: string };
          expect(show2.diffPreview).toContain("/** Adds two numbers. */");

          // Answering the superseded round-1 gateId with its own tree SHA must reach `append`
          // (`StaleScope`/resolved-gate rejection -> HTTP 409) without closing the open round-2 card.
          const staleGateRes = await runCliCommand(
            [
              "gate",
              "answer",
              gate1.gateId,
              "--run-id",
              runId,
              "--url",
              url,
              "--port",
              "approve",
              "--source-tree-sha",
              gate1.sourceTreeSha,
              "--policy-digest",
              gate1.policyDigest,
              "--json",
            ],
            { FCK_OWNER_TOKEN: OWNER },
          );
          expect(staleGateRes.code).not.toBe(0);
          expect(staleGateRes.stderr).toMatch(/409|conflict/i);

          // Answering the active round-2 gateId with the stale round-1 tree SHA must also fail 409 (`StaleCard`).
          const staleTreeRes = await runCliCommand(
            [
              "gate",
              "answer",
              gate2.gateId,
              "--run-id",
              runId,
              "--url",
              url,
              "--port",
              "approve",
              "--source-tree-sha",
              gate1.sourceTreeSha,
              "--policy-digest",
              gate2.policyDigest,
              "--json",
            ],
            { FCK_OWNER_TOKEN: OWNER },
          );
          expect(staleTreeRes.code).not.toBe(0);
          expect(staleTreeRes.stderr).toMatch(/409|conflict/i);

          // Confirm round-2 gate remained open after both 409 rejections.
          const stillOpenRes = await runCliCommand(
            ["gate", "show", gate2.gateId, "--run-id", runId, "--url", url, "--json"],
            { FCK_OWNER_TOKEN: OWNER },
          );
          expect(stillOpenRes.code).toBe(0);
          expect(JSON.parse(stillOpenRes.stdout)).toMatchObject({
            gateId: gate2.gateId,
            status: "open",
          });

          // Approve round-2 Gate over HTTP -> triggers attested stamp, Git push, PR, Merge Queue.
          const approveRes = await runCliCommand(
            [
              "gate",
              "answer",
              gate2.gateId,
              "--run-id",
              runId,
              "--url",
              url,
              "--port",
              "approve",
              "--policy-digest",
              gate2.policyDigest,
              "--json",
            ],
            { FCK_OWNER_TOKEN: OWNER },
          );
          expect(approveRes.code).toBe(0);

          expect(await child.line("run.result", undefined, 120_000)).toMatchObject({
            runId,
            status: "completed",
          });
          expect((await child.closed).code).toBe(0);
          expect(child.junk).toEqual([]);

          const finalLog = await logOf(w.db, runId);
          const createdEv = finalLog.find((e) => e.type === "run.created")!;
          const shipEv = finalLog.find((e) => e.type === "ship.completed")!;
          expect(shipEv).toBeDefined();
          const shipData = shipEv.data as {
            port: string;
            branch: string;
            commitSha: string;
            prUrl: string;
            prNumber: number;
            attestationsDigest: string;
            queued: boolean;
          };
          expect(shipData).toMatchObject({
            port: "shipped",
            branch: `fcktory/${runId}`,
            prNumber: 10,
            prUrl: "https://github.com/acme/widget/pull/10",
            queued: true,
          });
          expect(shipData.commitSha).toMatch(/^[0-9a-f]{40}$/);
          expect(shipData.attestationsDigest).toMatch(/^[0-9a-f]{64}$/);
          expect(w.gh.state.pulls).toHaveLength(1);
          expect(w.gh.state.enqueuedNodeIds.has("PR_kwDO_10")).toBe(true);

          // Independently verify remote bare Git branch, actual tree, parent commit, file content,
          // trailers, notes, and `verifyShipStamp`.
          const remoteHead = git(w.remoteBare, ["rev-parse", `refs/heads/fcktory/${runId}`]);
          expect(remoteHead).toBe(shipData.commitSha);
          expect(git(w.remoteBare, ["rev-parse", `${remoteHead}^{tree}`])).toBe(
            gate2.sourceTreeSha,
          );
          expect(git(w.remoteBare, ["rev-list", "--parents", "-n", "1", remoteHead])).toBe(
            `${remoteHead} ${w.baseCommitSha}`,
          );
          const shippedMath = git(w.remoteBare, ["show", `${remoteHead}:math.js`]);
          expect(shippedMath).toContain("/** Adds two numbers. */");
          expect(shippedMath).toContain("exports.add = (a, b) => a + b;");
          const trailers = git(w.remoteBare, ["log", "-1", "--format=%(trailers)", remoteHead]);
          expect(trailers).toContain(`Fcktory-Run: ${runId}`);
          expect(trailers).toContain(`Fcktory-Attestations: sha256:${shipData.attestationsDigest}`);
          expect(trailers).toContain(`Fcktory-Tree: ${gate2.sourceTreeSha}`);
          expect(trailers).toContain(`Fcktory-Policy: ${gate2.policyDigest}`);

          const remoteMsg = git(w.remoteBare, ["log", "-1", "--format=%B", remoteHead]);
          const remoteNote = git(w.remoteBare, [
            "notes",
            "--ref=refs/notes/fcktory",
            "show",
            remoteHead,
          ]);
          const verified = await Effect.runPromise(
            verifyShipStamp({
              commitMessage: remoteMsg,
              noteJson: remoteNote,
              expectedTreeSha: gate2.sourceTreeSha,
              expectedRunId: runId,
              expectedPolicyDigest: gate2.policyDigest,
              expectedBaseTreeSha: started.baseTreeSha,
              expectedEnv: createdEv.data.env,
              expectedRequiredChecks: ["unit"],
              expectedCheckSpecDigests: { unit: w.unitSpecDigest },
            }),
          );
          expect(verified.attestationsDigest).toBe(shipData.attestationsDigest);

          // No secret leaked to raw stdout, stderr, remote commit message, or note.
          assertNoSecrets(`${child.stdout()}\n${child.stderr()}\n${remoteMsg}\n${remoteNote}`, [
            w.privateKeySnippet,
          ]);
        } finally {
          await w.close();
        }
      },
    );

    it(
      "E2E-2: zero-slot gate wait -> offline DB gate answer -> resume ship-target pin guard -> resume ships",
      { timeout: 300_000 },
      async () => {
        const w = await createWorld("e2e2");
        try {
          const runId = "m3-e2e-2";

          // Run without `--listen`: stops cleanly at `waiting_gate` holding zero execution slots.
          const first = w.run(["--spec", w.spec, "--run-id", runId]);
          const started = (await first.line("run.started")) as { baseTreeSha: string };
          const gate = (await first.line("gate.opened")) as {
            gateId: string;
            sourceTreeSha: string;
            policyDigest: string;
          };
          expect(await first.line("run.result", undefined, 120_000)).toMatchObject({
            runId,
            status: "waiting_gate",
          });
          expect((await first.closed).code).toBe(0);

          // Confirm zero active lease and zero running execution slots while waiting.
          const slotCheck = await Effect.runPromise(
            Effect.gen(function* () {
              const sql = yield* WriteSql;
              const leases = yield* Effect.orDie(
                sql<{
                  expiresAt: number;
                }>`SELECT expires_at AS expiresAt FROM drive_leases WHERE run_id = ${runId}`,
              );
              const running = yield* Effect.orDie(
                sql<{
                  n: number;
                }>`SELECT count(*) AS n FROM executions WHERE run_id = ${runId} AND status IN ('running', 'sealing')`,
              );
              return { leases, running: running[0]?.n ?? -1 };
            }).pipe(Effect.provide(Layer.merge(sqlLayer(w.db), bellsLayer))),
          );
          expect(slotCheck.leases).toEqual([{ expiresAt: 0 }]);
          expect(slotCheck.running).toBe(0);

          // Answer offline directly against SQLite (no HTTP server running).
          const offlineAns = await runCliCommand([
            "gate",
            "answer",
            gate.gateId,
            "--run-id",
            runId,
            "--db",
            w.db,
            "--port",
            "approve",
            "--json",
          ]);
          expect(offlineAns.code).toBe(0);
          expect(JSON.parse(offlineAns.stdout)).toMatchObject({
            runId,
            gateId: gate.gateId,
            port: "approve",
          });

          // Resume with a different ship target repo must be refused (ship-target pinning).
          const otherSpec = w.makeSpec("spec-other.json", { repo: "other-repo" });
          const refused = w.run(["--resume", runId, "--spec", otherSpec]);
          expect((await refused.closed).code).toBe(1);
          expect(refused.stderr()).toMatch(/does not match its recorded ship target/i);
          expect(w.gh.state.calls).toEqual([]);

          // Resume with the original spec completes shipping cleanly.
          const resumed = w.run(["--resume", runId, "--spec", w.spec]);
          expect(await resumed.line("run.result", undefined, 120_000)).toMatchObject({
            runId,
            status: "completed",
          });
          expect((await resumed.closed).code).toBe(0);

          const log = await logOf(w.db, runId);
          const createdEv = log.find((e) => e.type === "run.created")!;
          const shipEv = log.find((e) => e.type === "ship.completed")!;
          expect(shipEv).toBeDefined();
          const shipData = shipEv.data as {
            port: string;
            commitSha: string;
            prNumber: number;
            attestationsDigest: string;
            queued: boolean;
          };
          expect(shipData).toMatchObject({ port: "shipped", prNumber: 10, queued: true });
          expect(w.gh.state.pulls).toHaveLength(1);
          expect(w.gh.state.enqueuedNodeIds.has("PR_kwDO_10")).toBe(true);

          const remoteHead = git(w.remoteBare, ["rev-parse", `refs/heads/fcktory/${runId}`]);
          expect(remoteHead).toBe(shipData.commitSha);
          expect(git(w.remoteBare, ["rev-parse", `${remoteHead}^{tree}`])).toBe(gate.sourceTreeSha);
          expect(git(w.remoteBare, ["rev-list", "--parents", "-n", "1", remoteHead])).toBe(
            `${remoteHead} ${w.baseCommitSha}`,
          );
          expect(git(w.remoteBare, ["show", `${remoteHead}:math.js`])).toContain(
            "exports.add = (a, b) => a + b;",
          );
          const remoteMsg = git(w.remoteBare, ["log", "-1", "--format=%B", remoteHead]);
          const remoteNote = git(w.remoteBare, [
            "notes",
            "--ref=refs/notes/fcktory",
            "show",
            remoteHead,
          ]);
          const verified = await Effect.runPromise(
            verifyShipStamp({
              commitMessage: remoteMsg,
              noteJson: remoteNote,
              expectedTreeSha: gate.sourceTreeSha,
              expectedRunId: runId,
              expectedPolicyDigest: gate.policyDigest,
              expectedBaseTreeSha: started.baseTreeSha,
              expectedEnv: createdEv.data.env,
              expectedRequiredChecks: ["unit"],
              expectedCheckSpecDigests: { unit: w.unitSpecDigest },
            }),
          );
          expect(verified.attestationsDigest).toBe(shipData.attestationsDigest);
          assertNoSecrets(
            `${first.stdout()}\n${first.stderr()}\n${refused.stdout()}\n${refused.stderr()}\n${resumed.stdout()}\n${resumed.stderr()}\n${remoteMsg}\n${remoteNote}`,
            [w.privateKeySnippet],
          );
        } finally {
          await w.close();
        }
      },
    );

    it(
      "E2E-3: protectedPaths forces tier2 risk and `reject` physically blocks all shipping",
      { timeout: 300_000 },
      async () => {
        const w = await createWorld("e2e3");
        try {
          const runId = "m3-e2e-3";
          w.mode("touch_protected");
          const child = w.run(["--spec", w.spec, "--run-id", runId, "--listen", "127.0.0.1:0"]);
          const { url } = (await child.line("listening")) as { url: string };
          const gate = (await child.line("gate.opened")) as {
            gateId: string;
            risk?: { tier: string; protectedHits: ReadonlyArray<string> };
          };
          expect(gate.risk).toMatchObject({
            tier: "tier2",
            protectedHits: ["test/math.test.js"],
          });

          const showRes = await runCliCommand([
            "gate",
            "show",
            gate.gateId,
            "--run-id",
            runId,
            "--state-dir",
            w.stateDir,
            "--json",
          ]);
          expect(showRes.code).toBe(0);
          expect(JSON.parse(showRes.stdout)).toMatchObject({
            gateId: gate.gateId,
            risk: { tier: "tier2", protectedHits: ["test/math.test.js"] },
          });

          const rejectRes = await runCliCommand(
            [
              "gate",
              "answer",
              gate.gateId,
              "--run-id",
              runId,
              "--url",
              url,
              "--port",
              "reject",
              "--comment",
              "protected test files must not be modified",
              "--json",
            ],
            { FCK_OWNER_TOKEN: OWNER },
          );
          expect(rejectRes.code).toBe(0);

          expect(await child.line("run.result", undefined, 120_000)).toMatchObject({
            runId,
            status: "failed",
          });
          expect((await child.closed).code).toBe(1);

          // Physical shipping block: zero remote pushes, zero GitHub API calls, no ship branch.
          const log = await logOf(w.db, runId);
          expect(log.some((e) => e.type === "ship.completed")).toBe(false);
          expect(log.some((e) => e.type === "node.started" && e.nodeId === "ship")).toBe(false);
          expect(w.gh.state.calls).toEqual([]);
          expect(w.gh.state.pulls).toEqual([]);
          expect(git(w.remoteBare, ["for-each-ref", `refs/heads/fcktory/${runId}`])).toBe("");
          expect(git(w.remoteBare, ["for-each-ref", "refs/notes/fcktory"])).toBe("");
          assertNoSecrets(`${child.stdout()}\n${child.stderr()}`, [w.privateKeySnippet]);
        } finally {
          await w.close();
        }
      },
    );

    it(
      "E2E-4: `fcktory capture` and `capture verify` round-trip plus 1-byte tamper detection",
      { timeout: 300_000 },
      async () => {
        const w = await createWorld("e2e4");
        try {
          const runId = "m3-e2e-4";
          const child = w.run(["--spec", w.spec, "--run-id", runId, "--listen", "127.0.0.1:0"]);
          const { url } = (await child.line("listening")) as { url: string };
          const gate = (await child.line("gate.opened")) as { gateId: string };

          const rejectRes = await runCliCommand(
            [
              "gate",
              "answer",
              gate.gateId,
              "--run-id",
              runId,
              "--url",
              url,
              "--port",
              "reject",
              "--comment",
              "needs redesign",
              "--json",
            ],
            { FCK_OWNER_TOKEN: OWNER },
          );
          expect(rejectRes.code).toBe(0);
          expect(await child.line("run.result", undefined, 120_000)).toMatchObject({
            runId,
            status: "failed",
          });
          expect((await child.closed).code).toBe(1);

          const outDir = join(w.root, "captured-case");
          const capRes = await runCliCommand([
            "capture",
            runId,
            "--state-dir",
            w.stateDir,
            "--out",
            outDir,
            "--json",
          ]);
          expect(capRes.code).toBe(0);
          const cap = JSON.parse(capRes.stdout) as {
            caseId: string;
            sourceRunId: string;
            classification: string;
            caseFile: string;
            bundlePath?: string;
            pinRefs: ReadonlyArray<{ ref: string; treeSha: string }>;
          };
          expect(cap).toMatchObject({
            caseId: `case-${runId}`,
            sourceRunId: runId,
            classification: "human_overrule",
            caseFile: join(outDir, "case.json"),
            bundlePath: join(outDir, "trees.bundle"),
          });
          expect(cap.pinRefs.length).toBeGreaterThanOrEqual(1);
          expect(existsSync(cap.caseFile)).toBe(true);
          expect(existsSync(cap.bundlePath!)).toBe(true);

          // `capture verify` passes on untouched portable case + bundle.
          const verifyOk = await runCliCommand(["capture", "verify", cap.caseFile, "--json"]);
          expect(verifyOk.code).toBe(0);
          expect(JSON.parse(verifyOk.stdout)).toMatchObject({
            ok: true,
            caseId: `case-${runId}`,
            bundleVerified: true,
          });

          // Tamper exactly 1 byte inside `case.json` while keeping valid JSON -> verify MUST fail.
          const originalBytes = readFileSync(cap.caseFile, "utf8");
          assertNoSecrets(`${child.stdout()}\n${child.stderr()}\n${originalBytes}`, [
            w.privateKeySnippet,
          ]);
          expect(originalBytes).toContain("needs redesign");
          const tamperedBytes = originalBytes.replace("needs redesign", "needs redesigN");
          expect(Buffer.byteLength(tamperedBytes, "utf8")).toBe(
            Buffer.byteLength(originalBytes, "utf8"),
          );
          writeFileSync(cap.caseFile, tamperedBytes);

          const verifyTampered = await runCliCommand(["capture", "verify", cap.caseFile, "--json"]);
          expect(verifyTampered.code).not.toBe(0);
          expect(verifyTampered.stderr).toMatch(/IntegrityMismatch|integrity/i);
        } finally {
          await w.close();
        }
      },
    );
  });
} else {
  describe.skip("M3 end-to-end acceptance (set FCK_SANDBOX_IT=mac or linux)", () => {
    it("runs on a Mac or in the Lima VM", () => {});
  });
}
