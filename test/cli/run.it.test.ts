/**
 * `fcktory run` end to end on the real parts (docs/design/m2-contract.md §18), with a fake
 * claude only: the real driver (Seatbelt on a Mac, bwrap in the Lima VM as fck-control),
 * the real SnapshotToolRunner (node --test), the real broker and sweeper, and the CLI in
 * a Node child process. It covers the SSE server beside the drive (the stream equals the
 * snapshot and the fold, a Gate answered over HTTP), a cancel over HTTP stopping the AI,
 * and M2's crash acceptance: the controller SIGKILLed while the AI runs, then right after
 * it submitted, and `fcktory run --resume` taking the run on to its Gate.
 *
 * Runs with FCK_SANDBOX_IT=mac or FCK_SANDBOX_IT=linux. Never the real claude nor its token.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import { compileGraph, seq, step } from "../../src/ir/dsl.ts";
import type { Flow } from "../../src/ir/types.ts";
import { initialRunState, reduceRun } from "../../src/reducer/reduce-run.ts";
import type { DurableEvent } from "../../src/schema/types.ts";
import { bellsLayer } from "../../src/store/events.ts";
import { layer as sqlLayer, WriteSql } from "../../src/store/sql.ts";
import { type CliChild, logOf, realParts, startCli, until } from "../support/cli-child.ts";

const PLATFORM = process.env.FCK_SANDBOX_IT;
const OWNER = randomBytes(24).toString("hex");
const TOKEN = `sk-ant-oat01-fake${randomBytes(16).toString("hex")}`;

/**
 * The fake claude. Its mode file (read-only in the box, the test changes it between
 * processes) says how it ends: `fix` fixes math.js and submits, `linger` fixes it and
 * never submits, `submit_linger` submits and then stays.
 */
const fakeClaude = (node: string, modeFile: string) => `#!${node}
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const argv = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8"));
const server = Object.values(config.mcpServers)[0];
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const linger = () => setInterval(() => out({ type: "system", subtype: "busy" }), 1000);
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
process.stdin.resume();
process.stdin.on("end", () => {
  out({ type: "system", subtype: "init" });
  fs.writeFileSync("math.js", "exports.add = (a, b) => a + b;\\n");
  out({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", name: "Edit", input: { file_path: "/work/math.js" } }], usage: { input_tokens: 10 } } });
  if (mode === "linger") return linger();
  if (mode === "quota") {
    // Five hours' window at 90%, reset in 6 s: past a 20% reserve, within a 5% one.
    out({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.9, resetsAt: Math.floor(Date.now() / 1000) + 6 } });
  }
  const bridge = spawn(server.command, server.args, { env: server.env, stdio: ["pipe", "pipe", "inherit"] });
  const send = (m) => bridge.stdin.write(JSON.stringify(m) + "\\n");
  bridge.stdout.on("data", (d) => {
    if (!String(d).includes('"id":2')) return;
    bridge.stdin.end();
    out({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.001, usage: { input_tokens: 10, output_tokens: 5 } });
    if (mode === "submit_linger") return linger();
    process.exit(0);
  });
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake", version: "1" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "submit_done", arguments: { summary: "add now adds" } } });
});
`;

const EMPTY = { type: "object", properties: {}, required: [], additionalProperties: false };
const SUMMARY = {
  type: "object",
  properties: { summary: { type: "string" } },
  required: ["summary"],
  additionalProperties: false,
};

/** The AI step: retried once after a lost lease. */
const IMPL = {
  kind: "ai",
  id: "impl",
  executorId: "fix",
  executorDigest: "fix",
  label: "fix the bug",
  station: "forge",
  role: "@dev",
  // On the main line (D8), so the Gate names the AI's sealed tree (review #14).
  workspace: "write_exclusive",
  inputJsonSchema: EMPTY,
  portJsonSchemas: { done: SUMMARY },
  timeoutMs: 300_000,
  retry: { max: 1, on: ["lease_lost"] },
} as const;

const CHECK = step({
  kind: "tool",
  id: "t",
  checkId: "unit",
  command: ["node", "--test"],
  label: "unit tests",
  station: "lab_fast",
  exitCodePortMap: { "0": "pass", "1": "fail" },
  covers: ["unit"],
  timeoutMs: 60_000,
});

const GATE = step({
  kind: "gate",
  id: "g",
  label: "review",
  station: "control_tower",
  portJsonSchemas: { approve: EMPTY, reject: EMPTY },
});

/** AI → node --test → Gate. */
const FLOW = seq(step(IMPL), CHECK, GATE);
/** Two AIs in a row (the quota case): the second asks the ledger after the first reported. */
const TWO_AIS = seq(step(IMPL), step({ ...IMPL, id: "impl2" }), CHECK, GATE);

/** An SSE connection held open, as a UI left on (audit B4). */
const holdSse = async (url: string) => {
  const controller = new AbortController();
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${OWNER}` },
    signal: controller.signal,
  });
  expect(response.status).toBe(200);
  // Read on, as a UI does, until released.
  const reader = response.body!.getReader();
  void (async () => {
    try {
      for (;;) if ((await reader.read()).done) return;
    } catch {
      // released
    }
  })();
  return () => controller.abort();
};

/** Reads SSE frames until `stop` says so; the durable events, in order. */
const readSse = async (
  url: string,
  stop: (event: DurableEvent) => boolean,
  child: CliChild,
  timeoutMs = 120_000,
) => {
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${OWNER}` },
    signal: AbortSignal.timeout(timeoutMs),
  }).catch((error: unknown) => {
    throw new Error(
      `SSE: ${String(error)}; lines ${JSON.stringify(child.lines)} stderr ${child.stderr().slice(-3000)}`,
    );
  });
  expect(response.status).toBe(200);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  const events: Array<DurableEvent> = [];
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read().catch((error: unknown) => {
      throw new Error(
        `SSE after ${JSON.stringify(events.map((e) => e.type))}: ${String(error)}; lines ${JSON.stringify(child.lines)} stderr ${child.stderr().slice(-3000)}`,
      );
    });
    if (done) throw new Error("the stream ended");
    buffer += value;
    const frames = buffer.split("\n\n");
    buffer = frames.pop()!;
    for (const frame of frames) {
      const data = frame.split("\n").find((l) => l.startsWith("data:"));
      // A durable frame carries its seq as `id:` (the default event, "message", is unnamed).
      if (data === undefined || !frame.split("\n").some((l) => l.startsWith("id:"))) continue;
      const event = JSON.parse(data.slice(5).trim()) as DurableEvent;
      events.push(event);
      if (stop(event)) {
        await reader.cancel();
        return events;
      }
    }
  }
};

if (PLATFORM === "mac" || PLATFORM === "linux") {
  const linux = PLATFORM === "linux";
  const parts = realParts(linux, "fckit");
  const { roots } = parts;

  /** One case's world: its repo, spec, fake claude, token and state. */
  const world = async (name: string, flow: Flow = FLOW) => {
    const root = linux
      ? mkdtempSync(`/srv/fck/work/cli-${name}-`)
      : realpathSync(mkdtempSync(join(tmpdir(), `fck-cli-${name}-`)));
    roots.push(root);
    if (linux) chmodSync(root, 0o2770);
    const brokerDir = linux
      ? join(root, "state", "broker")
      : realpathSync(mkdtempSync("/tmp/fcb-"));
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
    writeFileSync(join(repo, "math.js"), "exports.add = (a, b) => a - b;\n");
    writeFileSync(
      join(repo, "test/math.test.js"),
      'const test = require("node:test");\nconst assert = require("node:assert");\n' +
        'const { add } = require("../math.js");\ntest("adds", () => assert.strictEqual(add(2, 3), 5));\n',
    );
    // Audit B5: a read-only file stays read-only, and a repository only this user reads
    // (0700: the box's UID cannot) is still taken in.
    writeFileSync(join(repo, "readonly.txt"), "fixture\n");
    chmodSync(join(repo, "readonly.txt"), 0o444);
    chmodSync(repo, 0o700);
    const tokenFile = join(root, "token");
    writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
    const mounts = [
      // The fake runs on the CLI's own node: on a Mac the CLI mounts what it needs
      // (review #33), so the spec names the fake only.
      { host: fake, box: fakeBox },
    ];
    writeFileSync(
      join(root, "spec.json"),
      JSON.stringify({
        flow,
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
        claude: { mounts, tools: ["Read", "Edit"], maxTurns: 4 },
      }),
    );
    // The flow is the DSL's data: it compiles here as the CLI compiles it.
    await Effect.runPromise(compileGraph(flow));
    const db = join(root, "state", "control", "factory.db");
    const cli = (args: ReadonlyArray<string>): CliChild =>
      startCli(parts, OWNER, [
        ...(args.includes("--state-dir") ? [] : ["--state-dir", join(root, "state")]),
        "--broker-dir",
        brokerDir,
        "--claude",
        `${fakeBox}/claude.cjs`,
        "--token-file",
        tokenFile,
        "--driver",
        PLATFORM,
        // The HOMEs stay in the case's root, removed with it (a killed controller's too).
        ...(args.includes("--home-dir") ? [] : ["--home-dir", join(root, "homes")]),
        ...args,
      ]);
    return {
      root,
      repo,
      db,
      cli,
      mode: (mode: string) => writeFileSync(modeFile, `${mode}\n`),
      spec: join(root, "spec.json"),
    };
  };

  describe(`fcktory run on the real parts (${PLATFORM}, a fake claude)`, () => {
    it(
      "streams the run over SSE as the snapshot and the fold say, refuses a wrong token, and takes the Gate's answer",
      { timeout: 300_000 },
      async () => {
        const w = await world("sse");
        const child = w.cli(["--spec", w.spec, "--run-id", "sse", "--listen", "127.0.0.1:0"]);
        const { url } = (await child.line("listening")) as { url: string };
        // 401 without the owner's token, or with another.
        expect((await fetch(`${url}/runs/sse/snapshot`)).status).toBe(401);
        expect(
          (
            await fetch(`${url}/runs/sse/snapshot`, {
              headers: { authorization: `Bearer ${OWNER}x` },
            })
          ).status,
        ).toBe(401);
        // A port in use stops another run with its reason, never an empty one (review #3).
        const port = new URL(url).port;
        const busy = w.cli(["--spec", w.spec, "--run-id", "busy", "--listen", `127.0.0.1:${port}`]);
        expect((await busy.exited).code).toBe(1);
        expect(busy.stderr()).toMatch(/fcktory run stopped: \S/);
        const events = await readSse(
          `${url}/runs/sse/events`,
          (e) => e.type === "gate.opened",
          child,
        );
        const types = events.map((e) => e.type);
        for (const type of [
          "run.created",
          "actor.activity",
          "usage.reported",
          "exec.sealed",
          "proof.issued",
          "gate.opened",
        ]) {
          expect(types).toContain(type);
        }
        expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
        const gate = (await child.line("gate.opened")) as {
          gateId: string;
          sourceTreeSha: string;
          policyDigest: string;
          options: ReadonlyArray<string>;
        };
        expect(gate.options).toEqual(["approve", "reject"]);
        // The Gate names the tree the AI sealed, not the base (review #14).
        const sealed = events.find((e) => e.type === "exec.sealed")!.data as { treeSha: string };
        expect(gate.sourceTreeSha).toBe(sealed.treeSha);
        const opened = events.find((e) => e.type === "gate.opened")!;
        expect(opened.data.sourceTreeSha).toBe(sealed.treeSha);
        expect(events[0]).toMatchObject({
          type: "run.created",
          data: { policy: { protectedPaths: ["test/**"] } },
        });
        expect(
          execFileSync(
            "git",
            [
              "--git-dir",
              join(w.root, "state", "control", "trees.git"),
              "rev-parse",
              `refs/fcktory/pins/sse/${opened.seq}`,
            ],
            { encoding: "utf8" },
          ).trim(),
        ).toBe(sealed.treeSha);
        const started = (await child.line("run.started")) as { baseTreeSha: string };
        expect(gate.sourceTreeSha).not.toBe(started.baseTreeSha);
        // Audit B4: a stream left open does not keep the process once the run ends.
        const release = await holdSse(`${url}/runs/sse/events`);
        const snapshot = (await (
          await fetch(`${url}/runs/sse/snapshot`, {
            headers: { authorization: `Bearer ${OWNER}` },
          })
        ).json()) as { asOfSeq: number; state: unknown };
        const folded = events.reduce(reduceRun, initialRunState("sse"));
        expect(snapshot.asOfSeq).toBe(events.at(-1)!.seq);
        expect(snapshot.state).toEqual(JSON.parse(JSON.stringify(folded)));
        // The answer over HTTP: the waiting CLI drives on to the run's end.
        const answer = await fetch(`${url}/gates/${gate.gateId}/answer`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${OWNER}`,
            "idempotency-key": "approve-1",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            runId: "sse",
            port: "approve",
            sourceTreeSha: gate.sourceTreeSha,
            policyDigest: gate.policyDigest,
          }),
        });
        expect(answer.status).toBe(200);
        expect(await child.line("run.result")).toMatchObject({ runId: "sse", status: "completed" });
        const endedAt = Date.now();
        expect((await child.exited).code).toBe(0);
        expect(Date.now() - endedAt).toBeLessThan(15_000);
        release();
        // Audit B5: the host's repository is as it was.
        expect(statSync(join(w.repo, "readonly.txt")).mode & 0o777).toBe(0o444);
        expect(statSync(w.repo).mode & 0o777).toBe(0o700);
        expect(child.junk).toEqual([]);
        // Review #8: the box's UID reaches only the shared directories; the database,
        // trees.git and their scratch stay the control plane's own (in control/, 0700).
        const mode = (path: string) => statSync(join(w.root, "state", path)).mode & 0o7777;
        expect(mode("control")).toBe(0o700);
        expect(mode("control/scratch")).toBe(0o700);
        expect(mode(".")).toBe(linux ? 0o2750 : 0o700);
        expect(mode("work")).toBe(linux ? 0o2770 : 0o700);
        expect(mode("checks")).toBe(linux ? 0o2770 : 0o700);
        // No secret on the way out.
        expect(child.stderr()).not.toContain(OWNER);
        expect(JSON.stringify(child.lines)).not.toContain(TOKEN);
      },
    );

    it(
      "stops the AI when the run is cancelled over HTTP, and ends cancelled",
      { timeout: 300_000 },
      async () => {
        const w = await world("cancel");
        w.mode("linger");
        const child = w.cli(["--spec", w.spec, "--run-id", "cx", "--listen", "127.0.0.1:0"]);
        const { url } = (await child.line("listening")) as { url: string };
        await readSse(`${url}/runs/cx/events`, (e) => e.type === "actor.activity", child);
        const cancelled = await fetch(`${url}/runs/cx/cancel`, {
          method: "POST",
          headers: { authorization: `Bearer ${OWNER}`, "idempotency-key": "cancel-1" },
        });
        expect(cancelled.status).toBe(200);
        expect(await child.line("run.result", undefined, 60_000)).toMatchObject({
          status: "cancelled",
        });
        expect((await child.exited).code).toBe(0);
        const types = (await logOf(w.db, "cx")).map((e) => e.type);
        expect(types).toContain("run.cancelled");
        expect(types).not.toContain("exec.sealed");
      },
    );

    it(
      "closes its scope on SIGTERM: the AI stops, the lease is let go, and the run stays resumable",
      { timeout: 300_000 },
      async () => {
        const w = await world("term");
        w.mode("linger");
        const child = w.cli(["--spec", w.spec, "--run-id", "tm", "--listen", "127.0.0.1:0"]);
        const { url } = (await child.line("listening")) as { url: string };
        // Audit B4: with a stream held open, SIGTERM still ends it.
        const release = await holdSse(`${url}/runs/tm/events`);
        await until(
          "the AI's activity",
          async () => (await logOf(w.db, "tm")).find((e) => e.type === "actor.activity"),
          120_000,
        );
        const termAt = Date.now();
        child.process.kill("SIGTERM");
        await child.exited;
        // Review #6: it ended because of the signal, promptly (its scope closed, no hang).
        expect(Date.now() - termAt).toBeLessThan(20_000);
        release();
        const leases = await Effect.runPromise(
          Effect.gen(function* () {
            const sql = yield* WriteSql;
            return yield* Effect.orDie(
              sql<{ expiresAt: number }>`SELECT expires_at AS expiresAt FROM drive_leases`,
            );
          }).pipe(Effect.provide(Layer.merge(sqlLayer(w.db), bellsLayer))),
        );
        // Released at once (expires_at 0), not left to run out.
        expect(leases).toEqual([{ expiresAt: 0 }]);
        const types = (await logOf(w.db, "tm")).map((e) => e.type);
        expect(types).not.toContain("run.cancelled");
        expect(types).not.toContain("run.failed");
        if (!linux) {
          // The fake claude of this case is gone with its box.
          const left = execFileSync("ps", ["-axo", "command"], { encoding: "utf8" });
          expect(left).not.toContain(join(w.root, "fake", "claude.cjs"));
        }
        // Resumable at once: no lease to wait out, the interrupted AI retried, on to the Gate.
        w.mode("fix");
        const again = w.cli(["--resume", "tm", "--spec", w.spec]);
        expect(await again.line("run.result", undefined, 120_000)).toMatchObject({
          status: "waiting_gate",
        });
        expect(again.lines.map((l) => l.event)).not.toContain("lease.waiting");
        const resumed = (await logOf(w.db, "tm")).map((e) => e.type);
        expect(resumed).toContain("exec.sealed");
        expect(resumed.at(-1)).toBe("gate.opened");
      },
    );

    it.runIf(linux)(
      "refuses a state the box's UID cannot reach, before any run (review #21)",
      { timeout: 120_000 },
      async () => {
        const w = await world("reach");
        // As mktemp -d makes it: 0700, this user's group only.
        const state = join(w.root, "closed");
        mkdirSync(state, { mode: 0o700 });
        chmodSync(state, 0o700);
        const child = w.cli(["--spec", w.spec, "--run-id", "rc", "--state-dir", state]);
        expect((await child.exited).code).toBe(1);
        expect(child.stderr()).toMatch(/fck-worker cannot reach/);
        // Review #29: refused before anything is made in it.
        expect(readdirSync(state)).toEqual([]);
        // Review #36: HOMEs where the box's UID cannot make them are refused too.
        const closed = join(w.root, "closed-homes");
        mkdirSync(closed, { mode: 0o700 });
        chmodSync(closed, 0o700);
        const homes = w.cli([
          "--spec",
          w.spec,
          "--run-id",
          "rh",
          "--home-dir",
          join(closed, "homes"),
        ]);
        expect((await homes.exited).code).toBe(1);
        expect(homes.stderr()).toMatch(/fck-worker cannot reach .*homes/);
        expect(existsSync(join(w.root, "state"))).toBe(false);
      },
    );

    it(
      "holds the next AI while the account is past --reserve, and not within it (audit N4)",
      { timeout: 300_000 },
      async () => {
        const gapOf = async (reserve: string) => {
          const w = await world(`reserve${reserve.replace(".", "")}`, TWO_AIS);
          w.mode("quota");
          const child = w.cli(["--spec", w.spec, "--run-id", "rq", "--reserve", reserve]);
          expect(await child.line("run.result", undefined, 180_000)).toMatchObject({
            status: "waiting_gate",
          });
          const log = await logOf(w.db, "rq");
          expect(log.some((e) => e.type === "quota.observed")).toBe(true);
          const done = log.find((e) => e.type === "node.completed" && e.nodeId === "impl")!;
          const next = log.find((e) => e.type === "node.queued" && e.nodeId === "impl2")!;
          return next.ts - done.ts;
        };
        // 90% + 20% passes the window: the second AI waits for its reset (about 6 s on).
        expect(await gapOf("0.2")).toBeGreaterThan(2500);
        // 90% + 5% does not: it starts at once.
        expect(await gapOf("0.05")).toBeLessThan(2500);
      },
    );

    it(
      "takes the run back after the controller is SIGKILLed while the AI runs (lease_lost, retried)",
      { timeout: 300_000 },
      async () => {
        const w = await world("kill-ai");
        w.mode("linger");
        const first = w.cli(["--spec", w.spec, "--run-id", "ka", "--lease-ms", "6000"]);
        await until(
          "the AI's activity",
          async () => (await logOf(w.db, "ka")).find((e) => e.type === "actor.activity"),
          120_000,
        );
        first.process.kill("SIGKILL");
        expect((await first.exited).signal).toBe("SIGKILL");
        w.mode("fix");
        const second = w.cli(["--resume", "ka", "--spec", w.spec, "--lease-ms", "6000"]);
        expect(await second.line("run.result", undefined, 180_000)).toMatchObject({
          runId: "ka",
          status: "waiting_gate",
        });
        expect((await second.exited).code).toBe(0);
        const log = await logOf(w.db, "ka");
        const failed = log.filter((e) => e.type === "node.failed");
        expect(failed.map((e) => (e.data as { failure: string }).failure)).toEqual(["lease_lost"]);
        expect(log.filter((e) => e.type === "exec.sealed")).toHaveLength(1);
        expect(log.filter((e) => e.type === "check.finished").map((e) => e.data)).toMatchObject([
          { checkId: "unit", status: "pass" },
        ]);
        expect(log.at(-1)!.type).toBe("gate.opened");
      },
    );

    it(
      "seals the submission of a controller SIGKILLed right after the AI submitted",
      { timeout: 300_000 },
      async () => {
        const w = await world("kill-seal");
        w.mode("submit_linger");
        const first = w.cli(["--spec", w.spec, "--run-id", "ks", "--lease-ms", "6000"]);
        await until(
          "the submission",
          async () => (await logOf(w.db, "ks")).find((e) => e.type === "exec.sealing"),
          120_000,
        );
        first.process.kill("SIGKILL");
        expect((await first.exited).signal).toBe("SIGKILL");
        const cut = await logOf(w.db, "ks");
        // Killed before its seal: the resumed process seals it.
        expect(cut.map((e) => e.type)).not.toContain("exec.sealed");
        const second = w.cli(["--resume", "ks", "--spec", w.spec, "--lease-ms", "6000"]);
        expect(await second.line("run.result", undefined, 180_000)).toMatchObject({
          runId: "ks",
          status: "waiting_gate",
        });
        const log = await logOf(w.db, "ks");
        expect(log.filter((e) => e.type === "exec.sealing")).toHaveLength(1);
        expect(log.filter((e) => e.type === "exec.sealed")).toHaveLength(1);
        expect(log.filter((e) => e.type === "node.failed")).toEqual([]);
        expect(log.filter((e) => e.type === "check.finished").map((e) => e.data)).toMatchObject([
          { checkId: "unit", status: "pass" },
        ]);
        expect(log.at(-1)!.type).toBe("gate.opened");
      },
    );
  });
} else {
  describe.skip("fcktory run on the real parts (set FCK_SANDBOX_IT=mac or linux)", () => {
    it("runs on a Mac or in the Lima VM", () => {});
  });
}
