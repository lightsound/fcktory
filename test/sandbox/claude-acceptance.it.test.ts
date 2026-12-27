/**
 * The 3a-5 acceptance (docs/design/m2-sandbox.md §11): the engine drives a run end to end
 * on the real parts in the Lima VM: an AI (the real ClaudeExecutor, `claude -p` in an AI
 * Box) fixes a toy repository and submits, the real SnapshotToolRunner checks its tree in a
 * Tool Box, and the run waits at its Gate. It also measures H2 (what the real claude leaves
 * in the work tree) and audit 3a-4 N5 (how fast observations come, the result line kept).
 *
 * Runs only with FCK_ACCEPTANCE=claude and FCK_SANDBOX_IT=linux, as fck-control. It spends
 * real subscription quota (the parent's budget: two runs at most) unless
 * FCK_ACCEPTANCE_FAKE=1 swaps claude for a script that walks the same path. The token is
 * never printed; the report holds counts and paths only.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import { drive } from "../../src/engine/drive.ts";
import { Controller, GateDesk, MapSource, Secrets, Shipper } from "../../src/engine/services.ts";
import { runnerEnv, startRun } from "../../src/engine/start.ts";
import { compileGraph, seq, step } from "../../src/ir/dsl.ts";
import { newCapability } from "../../src/sandbox/claude/broker-host.ts";
import { workerHomeFs } from "../../src/sandbox/claude/ephemeral-home.ts";
import { claudeBrokerHostLayer, claudeExecutorLayer } from "./claude/compose.ts";
import { scanSealed } from "../../src/sandbox/claude/secret-scan.ts";
import { CLAUDE_TOKEN_FILE, readClaudeToken } from "../../src/sandbox/claude/token.ts";
import { linuxBwrapDriver } from "../../src/sandbox/linux/driver.ts";
import { asWorker } from "../../src/sandbox/linux/systemd-args.ts";
import { SandboxDriver } from "../../src/sandbox/types.ts";
import { bellsLayer, readRunEvents } from "../../src/store/events.ts";
import { layer as sqlLayer } from "../../src/store/sql.ts";
import { snapshotToolRunnerLayer } from "../../src/tools/snapshot-runner.ts";
import { EMPTY_TREE, TreeDiff, TreeStore, treeStoreLayer } from "../../src/tree/store.ts";
import { openForReadingAs } from "../../src/tree/worker.ts";
import { acquireLinuxSandboxLock, LINUX_LOCK_WAIT_MS } from "../support/linux-it-lock.ts";

const VENDOR_HOST = "/opt/fck/vendors/claude";
const VENDOR_BOX = "/opt/vendors/claude";
const MODEL = process.env.FCK_ACCEPTANCE_MODEL ?? "claude-haiku-5-5";
const FAKE = process.env.FCK_ACCEPTANCE_FAKE === "1";
const CONTROLLER = "acceptance";

const SUMMARY = {
  type: "object",
  properties: { summary: { type: "string" } },
  required: ["summary"],
  additionalProperties: false,
};
/** Strict-compatible (doctor): an object with nothing in it. */
const EMPTY_OBJECT = { type: "object", properties: {}, required: [], additionalProperties: false };
const INSTRUCTION = [
  "This repository has a bug: `add` in math.js subtracts instead of adding.",
  "Fix math.js so that add(a, b) returns a + b. Change nothing else, create no other file,",
  "and do not run anything. Then submit a one-sentence summary of the fix.",
].join("\n");

/** Stands in for claude without quota: fixes the file, submits, prints a result. */
const fakeClaude = `#!/opt/fck/node/bin/node
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const argv = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8"));
const server = Object.values(config.mcpServers)[0];
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => {
  out({ type: "system", subtype: "init" });
  fs.writeFileSync("math.js", "exports.add = (a, b) => a + b;\\n");
  out({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", name: "Edit", input: { file_path: "/work/math.js" } }], usage: { input_tokens: 10 } } });
  const bridge = spawn(server.command, server.args, { env: server.env, stdio: ["pipe", "pipe", "inherit"] });
  const send = (m) => bridge.stdin.write(JSON.stringify(m) + "\\n");
  bridge.stdout.on("data", (d) => {
    if (String(d).includes('"id":2')) {
      bridge.stdin.end();
      out({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.001, usage: { input_tokens: 10, output_tokens: 5 } });
      process.exit(0);
    }
  });
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake", version: "1" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "submit_done", arguments: { summary: "add now adds" } } });
});
`;

if (process.env.FCK_ACCEPTANCE === "claude" && process.env.FCK_SANDBOX_IT === "linux") {
  let releaseLinuxLock: (() => void) | undefined;
  beforeAll(async () => {
    releaseLinuxLock = await acquireLinuxSandboxLock();
  }, LINUX_LOCK_WAIT_MS);
  afterAll(() => {
    releaseLinuxLock?.();
  });
  describe("3a-5 acceptance: drive → ClaudeExecutor → SnapshotToolRunner → Gate", () => {
    it(
      "fixes the toy repository, passes its check, and waits at the Gate",
      { timeout: 600_000 },
      async () => {
        const worker = "fck-worker";
        const uid = Number(execFileSync("id", ["-u", worker], { encoding: "utf8" }).trim());
        const root = mkdtempSync("/srv/fck/work/accept-");
        chmodSync(root, 0o2770);
        for (const dir of ["brokers", "checks", "reports", "fake"]) {
          mkdirSync(join(root, dir));
          chmodSync(join(root, dir), 0o2770);
        }
        // The toy repository (the 3b-1 spike's): add() is wrong, its test says so.
        const repo = join(root, "repo");
        mkdirSync(join(repo, "test"), { recursive: true });
        writeFileSync(join(repo, "math.js"), "exports.add = (a, b) => a - b;\n");
        writeFileSync(
          join(repo, "test/math.test.js"),
          [
            'const test = require("node:test");',
            'const assert = require("node:assert");',
            'const { add } = require("../math.js");',
            'test("adds", () => assert.strictEqual(add(2, 3), 5));',
            "",
          ].join("\n"),
        );
        let tokenFile = CLAUDE_TOKEN_FILE;
        let claude = `${VENDOR_BOX}/bin/claude`;
        let mounts = [{ host: VENDOR_HOST, box: VENDOR_BOX, mode: "ro" as const }];
        if (FAKE) {
          tokenFile = join(root, "token");
          writeFileSync(tokenFile, `sk-ant-oat01-fake${randomBytes(16).toString("hex")}\n`, {
            mode: 0o600,
          });
          writeFileSync(join(root, "fake", "claude.cjs"), fakeClaude, { mode: 0o755 });
          claude = "/opt/vendors/fake/claude.cjs";
          mounts = [{ host: join(root, "fake"), box: "/opt/vendors/fake", mode: "ro" as const }];
        }
        const homeFs = workerHomeFs((argv) => asWorker(worker, uid, argv));
        const openWork = openForReadingAs(worker, (argv) => asWorker(worker, uid, argv));
        const trees = treeStoreLayer({
          gitDir: join(root, "trees.git"),
          scratch: join(root, "scratch"),
          groupWritable: true,
          openForReading: openWork,
        });
        const store = Layer.merge(sqlLayer(join(root, "factory.db"), "linux"), bellsLayer);
        // The boxes carry the controller's generation, so a sweep that sees its lease keeps them.
        const base = Layer.mergeAll(linuxBwrapDriver({ controllerId: CONTROLLER }), trees, store);
        const capabilities = new Map<string, string>();
        const parts = Layer.mergeAll(
          claudeExecutorLayer({
            claude,
            mounts,
            tools: ["Read", "Edit", "Write", "Glob", "Grep"],
            maxTurns: 12,
            workRoot: join(root, "work"),
            homeRoot: "/var/lib/fck/box-homes",
            homeFs,
            openWork,
            tokenFile,
            limits: { memoryMaxBytes: 2 ** 31, tasksMax: 256, cpuQuotaPercent: 200 },
          }),
          claudeBrokerHostLayer({ dir: join(root, "brokers"), tokenFile }),
          Layer.unwrap(
            Effect.gen(function* () {
              const { boxTools } = yield* SandboxDriver;
              return snapshotToolRunnerLayer({
                toolchain: {
                  commands: { node: boxTools.node },
                  path: [dirname(boxTools.node), "/usr/bin", "/bin"],
                },
                lockfile: null,
                scratch: join(root, "checks"),
                reports: join(root, "reports"),
              });
            }),
          ),
          Layer.succeed(GateDesk, { present: () => Effect.void }),
          Layer.succeed(Shipper, { ship: () => Effect.die("no ship here") }),
          Layer.succeed(MapSource, { keys: () => Effect.die("no map here") }),
          Layer.succeed(Secrets, {
            capability: (execId) =>
              Effect.sync(() => {
                const known = capabilities.get(execId) ?? newCapability();
                capabilities.set(execId, known);
                return known;
              }),
          }),
          Layer.succeed(Controller, { id: CONTROLLER, leaseMs: 60_000 }),
        ).pipe(Layer.provideMerge(base));

        const started = Date.now();
        const out = await Effect.runPromise(
          Effect.gen(function* () {
            const graph = yield* compileGraph(
              seq(
                step({
                  kind: "ai",
                  id: "impl",
                  executorId: "fix",
                  executorDigest: "fix",
                  label: "fix the bug",
                  station: "forge",
                  role: "@dev",
                  workspace: "isolated_write",
                  inputJsonSchema: EMPTY_OBJECT,
                  portJsonSchemas: { done: SUMMARY },
                  timeoutMs: 300_000,
                }),
                step({
                  kind: "tool",
                  id: "t",
                  checkId: "unit",
                  command: ["node", "--test"],
                  label: "unit tests",
                  station: "lab_fast",
                  exitCodePortMap: { "0": "pass", "1": "fail" },
                  covers: ["unit"],
                  timeoutMs: 60_000,
                }),
                step({
                  kind: "gate",
                  id: "g",
                  label: "review",
                  station: "control_tower",
                  portJsonSchemas: { approve: EMPTY_OBJECT, reject: EMPTY_OBJECT },
                }),
              ),
            );
            const baseTreeSha = yield* (yield* TreeStore).snapshot(repo, EMPTY_TREE);
            const env = yield* runnerEnv(baseTreeSha);
            yield* startRun({
              runId: "accept",
              graph,
              cast: {
                "@dev": {
                  vendor: "anthropic",
                  cli: "claude",
                  accountId: "owner",
                  model: MODEL,
                  authProfile: "subscription",
                },
              },
              policy: { visibility: "private" },
              mode: "live",
              env,
              instructions: {
                fix: {
                  template: INSTRUCTION,
                  digest: createHash("sha256").update(INSTRUCTION).digest("hex"),
                },
              },
            });
            const state = yield* drive("accept", "live");
            const events = yield* readRunEvents("accept", 0);
            const sealed = events.find((e) => e.type === "exec.sealed");
            const treeSha = (sealed?.data as { treeSha?: string } | undefined)?.treeSha;
            // H2: everything the AI's tree changed, scanned once more with the real secrets.
            const files =
              treeSha === undefined
                ? []
                : yield* (yield* TreeDiff).changedFiles(baseTreeSha, treeSha, 1 << 24);
            const deleted =
              treeSha === undefined
                ? []
                : yield* (yield* TreeDiff).deletedPaths(baseTreeSha, treeSha);
            const token = yield* readClaudeToken(tokenFile);
            const findings = scanSealed({
              files,
              changedPaths: [...files.map((f) => f.path), ...deleted],
              protectedPaths: [],
              knownSecrets: [token, ...capabilities.values()],
            });
            return { state, events, files, deleted, findings };
          }).pipe(Effect.provide(parts)),
        );
        const elapsedMs = Date.now() - started;
        const types = out.events.map((e) => e.type);
        const at = (type: string) => out.events.filter((e) => e.type === type);
        const usage = at("usage.reported").map(
          (e) => e.data as { tokens: number; costUsd: number },
        );
        const report = {
          fake: FAKE,
          model: MODEL,
          elapsedMs,
          status: out.state.run.status,
          types,
          // H2: what the real claude left in its work tree, and what the scan finds there.
          changedPaths: out.files.map((f) => f.path),
          deletedPaths: out.deleted,
          mathJs: out.files.find((f) => f.path === "math.js")?.content,
          findings: out.findings,
          // N5: how the observations came (counts and the time span), the result's cost kept.
          activities: at("actor.activity").length,
          usageEvents: usage.length,
          tokens: usage.reduce((sum, u) => sum + u.tokens, 0),
          costUsd: usage.reduce((sum, u) => sum + u.costUsd, 0),
          checks: at("check.finished").map((e) => e.data),
          gates: at("gate.opened").length,
        };
        console.log(`acceptance report:\n${JSON.stringify(report)}`);
        // Nothing stays behind (review #11): the box's work is given back, then all of it goes.
        await Effect.runPromise(Effect.ignore(openWork(join(root, "work"))));
        rmSync(root, { recursive: true, force: true });
        expect(types).toContain("exec.sealed");
        expect(report.findings).toEqual([]);
        expect(report.mathJs).toMatch(/a \+ b/);
        expect(report.gates).toBe(1);
        expect(report.checks).toMatchObject([{ checkId: "unit", status: "pass" }]);
        // drive returns once the Gate is open and presented: the run waits on it.
        expect(types.at(-1)).toBe("gate.opened");
        expect(report.costUsd).toBeGreaterThan(0);
        // H2 (review #5): the AI's tree changed math.js only, nothing else written or deleted.
        expect(report.changedPaths).toEqual(["math.js"]);
        expect(report.deletedPaths).toEqual([]);
        // N5 (review #5): usage came in while the AI ran, before its submission, and the
        // result line's cost was observed before the seal.
        const sealingAt = types.indexOf("exec.sealing");
        const sealedAt = types.indexOf("exec.sealed");
        expect(types.slice(0, sealingAt)).toContain("usage.reported");
        expect(types.slice(0, sealingAt)).toContain("actor.activity");
        expect(types.slice(sealingAt, sealedAt)).toContain("usage.reported");
      },
    );
  });
} else {
  describe.skip("3a-5 acceptance (set FCK_ACCEPTANCE=claude and FCK_SANDBOX_IT=linux)", () => {
    it("runs in the Lima VM only, with the parent's budget", () => {});
  });
}
