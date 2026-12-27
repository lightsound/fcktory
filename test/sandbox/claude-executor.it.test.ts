/**
 * The ClaudeExecutor layer through a real driver (docs/design/m2-sandbox.md §11-1), with a
 * fake claude: a Node script that reads the prompt, prints stream-json and submits through
 * the in-box MCP bridge to a real broker on its Unix socket. One case per way a run ends.
 * Runs with FCK_SANDBOX_IT=linux in the Lima VM (as fck-control) or FCK_SANDBOX_IT=mac on
 * a Mac. It never runs the real claude and never reads the real token.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Deferred, Effect, Exit, Fiber, Layer } from "effect";
import { AiExecutor, BrokerHost } from "../../src/engine/services.ts";
import { submitBrokerLayer } from "../../src/mcp/submit.ts";
import { execKey } from "../../src/sandbox/claude/args.ts";
import { localHomeFs, workerHomeFs } from "../../src/sandbox/claude/ephemeral-home.ts";
import { newCapability } from "../../src/sandbox/claude/broker-host.ts";
import { claudeBrokerHostLayer, claudeExecutorLayer } from "./claude/compose.ts";
import { sweepLeftovers } from "../../src/sandbox/claude/sweeper.ts";
import { linuxBwrapDriver } from "../../src/sandbox/linux/driver.ts";
import { asWorker } from "../../src/sandbox/linux/systemd-args.ts";
import { macSeatbeltDriver } from "../../src/sandbox/mac/driver.ts";
import { serveOnSocket } from "../../src/sandbox/serve-socket.ts";
import { SandboxDriver } from "../../src/sandbox/types.ts";
import { append, type Bells, bellsLayer, readRunEvents } from "../../src/store/events.ts";
import { openExecution, rejectSubmission, seal } from "../../src/store/executions.ts";
import { type ReadSql, layer as sqlLayer, type WriteSql } from "../../src/store/sql.ts";
import { EMPTY_TREE, TreeDiff, TreeStore, treeStoreLayer } from "../../src/tree/store.ts";
import { openForReadingAs, openForReadingLocal } from "../../src/tree/worker.ts";
import { boundTo, CLAUDE_BINDING } from "../support/created.ts";
import { webHandler } from "../support/harness.ts";
import { acquireLinuxSandboxLock, LINUX_LOCK_WAIT_MS } from "../support/linux-it-lock.ts";

const PLATFORM = process.env.FCK_SANDBOX_IT;
/** A stand-in token: the real one is never read here. */
const TOKEN = `sk-ant-oat01-fake${randomBytes(16).toString("hex")}`;
const SCHEMA = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
  additionalProperties: false,
};
/** A child the interrupt case leaves running; no process with it may outlive the box. */
const MARKER = `${process.pid}${Date.now() % 100_000}`;

/** The fake claude: argv as buildClaudeArgs makes it, the prompt's first line picks the case. */
const fakeClaude = (node: string) => `#!${node}
const fs = require("node:fs");
const { spawn, execFileSync } = require("node:child_process");
const argv = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8"));
const server = Object.values(config.mcpServers)[0];
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const linger = () => setInterval(() => {}, 1 << 30);
const result = (extra) => out({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.5, usage: { input_tokens: 10, output_tokens: 5 }, ...extra });
const call = (calls) => new Promise((resolve) => {
  const bridge = spawn(server.command, server.args, { env: server.env, stdio: ["pipe", "pipe", "inherit"] });
  const send = (message) => bridge.stdin.write(JSON.stringify(message) + "\\n");
  let buffer = "";
  const answers = [];
  bridge.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\\n");
    buffer = lines.pop();
    for (const line of lines) {
      const message = JSON.parse(line);
      if (message.id >= 2) answers.push(message);
      if (answers.length === calls.length) { bridge.stdin.end(); resolve(answers); }
    }
  });
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake", version: "1" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  calls.forEach((args, index) => send({ jsonrpc: "2.0", id: index + 2, method: "tools/call", params: { name: "submit_done", arguments: args } }));
});
let prompt = "";
process.stdin.on("data", (chunk) => (prompt += chunk));
process.stdin.on("end", async () => {
  const [mode, arg] = prompt.split("\\n")[0].split(" ");
  out({ type: "system", subtype: "init" });
  if (mode === "submitted") {
    fs.writeFileSync("out.txt", "done\\n");
    out({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", name: "Write", input: { file_path: "/work/out.txt" } }], usage: { input_tokens: 10 } } });
    await call([{ answer: "ok" }]);
    result({});
    process.exit(0);
  } else if (mode === "no_submit") {
    result({});
    process.exit(0);
  } else if (mode === "timeout") {
    setInterval(() => out({ type: "system", subtype: "busy" }), 200);
  } else if (mode === "idle_stalled") {
    linger();
  } else if (mode === "secret_tree") {
    fs.writeFileSync("leak.txt", "x " + process.env.CLAUDE_CODE_OAUTH_TOKEN + "\\n");
    await call([{ answer: "ok" }]);
    process.exit(0);
  } else if (mode === "secret_output") {
    await call([{ answer: server.env.FCK_BROKER_TOKEN }]);
    process.exit(0);
  } else if (mode === "fifo") {
    execFileSync("mkfifo", ["pipe"]);
    await call([{ answer: "ok" }]);
    process.exit(0);
  } else if (mode === "schema_unmet") {
    await call([{ wrong: 1 }, { wrong: 2 }]);
    linger();
  } else if (mode === "quota_exhausted") {
    out({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: 2000000000 } });
    result({ subtype: "error_during_execution", is_error: true });
    process.exit(1);
  } else if (mode === "locked" || mode === "locked_idle") {
    fs.mkdirSync("d/e", { recursive: true });
    fs.writeFileSync("d/e/f.txt", "f\\n");
    fs.chmodSync("d/e/f.txt", 0o000);
    fs.chmodSync("d/e", 0o000);
    fs.chmodSync("d", 0o500);
    if (mode === "locked_idle") {
      // A sticky directory too: only its owner could remove what is in it (review #9).
      fs.mkdirSync("s");
      fs.writeFileSync("s/f.txt", "s\\n");
      fs.chmodSync("s", 0o1700);
      return linger();
    }
    await call([{ answer: "ok" }]);
    process.exit(0);
  } else if (mode === "cap_linger") {
    fs.writeFileSync("cap.txt", server.env.FCK_BROKER_TOKEN + "\\n");
    linger();
  } else if (mode === "deep_linger") {
    // A tree just short enough to list, a name below it too long to name (audit 3a-5 B2).
    for (let level = 0; level < Number(arg); level += 1) {
      fs.mkdirSync("a");
      process.chdir("a");
    }
    fs.writeFileSync("f".repeat(200), "x");
    linger();
  } else if (mode === "write_linger") {
    fs.writeFileSync("out.txt", "done\\n");
    linger();
  } else if (mode === "secret_linger") {
    fs.writeFileSync("leak.txt", "x " + process.env.CLAUDE_CODE_OAUTH_TOKEN + "\\n");
    linger();
  } else if (mode === "fifo_linger") {
    execFileSync("mkfifo", ["pipe"]);
    linger();
  } else if (mode === "interrupt") {
    spawn("/bin/sleep", ["${MARKER}"], { stdio: "ignore" });
    out({ type: "assistant", message: { id: "m1", content: [], usage: { input_tokens: 42 } } });
    linger();
  }
});
`;

interface Platform {
  readonly root: string;
  readonly driver: ReturnType<typeof linuxBwrapDriver>;
  readonly node: string;
  readonly mounts: ReadonlyArray<{
    readonly host: string;
    readonly box: string;
    readonly mode: "ro";
  }>;
  readonly homeFs: Parameters<typeof claudeExecutorLayer>[0]["homeFs"];
  readonly homeRoot: string;
  readonly openForReading?: Parameters<typeof treeStoreLayer>[0]["openForReading"];
  readonly groupWritable: boolean;
}

const platform = (): Platform => {
  if (PLATFORM === "linux") {
    const uid = Number(execFileSync("id", ["-u", "fck-worker"], { encoding: "utf8" }).trim());
    const root = mkdtempSync("/srv/fck/work/it-exec-");
    // The worker reaches the work trees, the fake and the broker through the shared group.
    chmodSync(root, 0o2770);
    return {
      root,
      driver: linuxBwrapDriver(),
      node: "/opt/fck/node/bin/node",
      mounts: [],
      homeFs: workerHomeFs((argv) => asWorker("fck-worker", uid, argv)),
      homeRoot: "/var/lib/fck/box-homes",
      openForReading: openForReadingAs("fck-worker", (argv) => asWorker("fck-worker", uid, argv)),
      groupWritable: true,
    };
  }
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fck-exec-it-")));
  const node = realpathSync(process.execPath);
  return {
    root,
    driver: macSeatbeltDriver(),
    node,
    mounts: [{ host: dirname(dirname(node)), box: dirname(dirname(node)), mode: "ro" }],
    homeFs: localHomeFs,
    homeRoot: join(root, "homes"),
    openForReading: openForReadingLocal,
    groupWritable: false,
  };
};

if (PLATFORM === "linux" || PLATFORM === "mac") {
  const p = platform();
  let releaseLinuxLock: (() => void) | undefined;
  if (PLATFORM === "linux") {
    beforeAll(async () => {
      releaseLinuxLock = await acquireLinuxSandboxLock();
    }, LINUX_LOCK_WAIT_MS);
  }
  afterAll(async () => {
    try {
      // The boxes' locked trees (chmod 000, sticky) are given back first; then all goes.
      if (p.openForReading !== undefined)
        await Effect.runPromise(Effect.ignore(p.openForReading(p.root)));
      rmSync(p.root, { recursive: true, force: true });
    } finally {
      releaseLinuxLock?.();
    }
  });
  const fakeDir = join(p.root, "fake");
  mkdirSync(fakeDir);
  chmodSync(fakeDir, 0o2750);
  // .cjs: Node knows its module type without looking for a package.json above it.
  const fake = join(fakeDir, "claude.cjs");
  writeFileSync(fake, fakeClaude(p.node), { mode: 0o755 });
  const FAKE_BOX = PLATFORM === "linux" ? "/opt/vendors/fake" : fakeDir;
  const tokenFile = join(p.root, "token");
  writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  const trees = treeStoreLayer({
    gitDir: join(p.root, "trees.git"),
    scratch: join(p.root, "scratch"),
    groupWritable: p.groupWritable,
    ...(p.openForReading === undefined ? {} : { openForReading: p.openForReading }),
  });
  let cases = 0;
  /** Short socket directories on the Mac, removed with the rest (review #11). */
  const shortDirs: Array<string> = [];
  const shortDir = () => {
    const dir = realpathSync(mkdtempSync("/tmp/fbh-"));
    shortDirs.push(dir);
    return dir;
  };
  afterAll(() => {
    for (const dir of shortDirs) rmSync(dir, { recursive: true, force: true });
  });

  const runFake = async (
    mode: string,
    tune: {
      readonly timeoutMs?: number;
      readonly idleMs?: number;
      readonly token?: string;
      readonly interrupt?: boolean;
      readonly execId?: string;
      /** The real BrokerHost (its secret screen) instead of a bare submitBrokerLayer. */
      readonly realBroker?: boolean;
      readonly authProfile?: "subscription" | "api_key";
    } = {},
  ) => {
    cases += 1;
    const dir = join(p.root, `case-${cases}`);
    mkdirSync(dir);
    const runId = `run-${cases}`;
    const execId = tune.execId ?? `${runId}:x1:impl`;
    // As production makes them: found by its prefix (audit 3a-5 B3).
    const capability = newCapability();
    const observed: Array<{ readonly _tag: string }> = [];
    const executor = claudeExecutorLayer({
      claude: `${FAKE_BOX}/claude.cjs`,
      mounts: [...p.mounts, { host: fakeDir, box: FAKE_BOX, mode: "ro" }],
      tools: ["Read", "Write"],
      maxTurns: 6,
      workRoot: join(p.root, "work"),
      homeRoot: p.homeRoot,
      homeFs: p.homeFs,
      ...(p.openForReading === undefined ? {} : { openWork: p.openForReading }),
      tokenFile: tune.token ?? tokenFile,
      limits: { memoryMaxBytes: 2 ** 30, tasksMax: 64, cpuQuotaPercent: 100 },
      drainMs: 2000,
      killGraceMs: 1000,
      pollMs: 200,
      ...(tune.idleMs === undefined ? {} : { idleMs: tune.idleMs }),
    });
    const store = Layer.merge(sqlLayer(join(dir, "factory.db"), "linux"), bellsLayer);
    const layer = executor.pipe(
      Layer.provideMerge(Layer.merge(p.driver, trees)),
      Layer.provideMerge(store),
    );
    const started = Date.now();
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          const claim = { scope: [], nodeId: "impl", execId, attempt: 1, data: {} };
          yield* append(runId, [
            boundTo(CLAUDE_BINDING),
            { type: "run.started", scope: [], data: {} },
            { type: "node.queued", ...claim },
            { type: "node.started", ...claim },
          ]);
          yield* openExecution({
            execId,
            runId,
            nodeId: "impl",
            scope: [],
            ports: { done: SCHEMA },
            maxSchemaFailures: 2,
            expiresAt: Date.now() + 600_000,
          });
          let socket = join(dir, "broker.sock");
          if (tune.realBroker === true) {
            const context = yield* Effect.context<WriteSql | ReadSql | Bells>();
            const host = yield* Effect.provide(
              BrokerHost,
              // A Mac socket's path must stay under 104 bytes: a short directory there.
              claudeBrokerHostLayer({
                dir: PLATFORM === "mac" ? shortDir() : dir,
                tokenFile,
                socketMode: 0o666,
              }).pipe(Layer.provide(Layer.succeedContext(context))),
            );
            const broker = yield* host.open(execId, capability);
            if ("socketPath" in broker) socket = broker.socketPath;
          } else {
            const handler = yield* webHandler(submitBrokerLayer(execId, capability));
            yield* serveOnSocket(socket, (request) => Effect.runPromise(handler(request)));
            chmodSync(socket, 0o666);
          }
          const seed = join(dir, "seed");
          mkdirSync(seed);
          writeFileSync(join(seed, "README.md"), "seed\n");
          const inputTreeSha = yield* (yield* TreeStore).snapshot(seed, EMPTY_TREE);
          const sawUsage = yield* Deferred.make<void>();
          const running = yield* Effect.forkChild(
            (yield* AiExecutor).run({
              scope: [],
              state: undefined as never,
              node: { kind: "ai", id: "impl", portJsonSchemas: { done: SCHEMA } } as never,
              instruction: mode,
              input: { ports: [], checks: [], gates: [] },
              binding: {
                vendor: "anthropic",
                cli: "claude",
                accountId: "owner",
                model: "claude-haiku-5-5",
                authProfile: tune.authProfile ?? "subscription",
              },
              timeoutMs: tune.timeoutMs ?? 60_000,
              deadline: Date.now() + (tune.timeoutMs ?? 60_000),
              execId,
              inputTreeSha,
              capability,
              broker: { socketPath: socket },
              observe: (o) =>
                Effect.andThen(
                  Effect.sync(() => observed.push(o)),
                  o._tag === "usage" ? Deferred.succeed(sawUsage, undefined) : Effect.void,
                ),
            }),
          );
          if (tune.interrupt === true) {
            yield* Deferred.await(sawUsage);
            yield* Fiber.interrupt(running);
            return { outcome: undefined, files: [], inputTreeSha, events: [] };
          }
          const outcome = yield* Fiber.join(running);
          const files =
            outcome._tag === "submitted"
              ? yield* (yield* TreeDiff).changedFiles(inputTreeSha, outcome.treeSha, 1 << 20)
              : [];
          const events = yield* readRunEvents(runId, 0);
          return { outcome, files, inputTreeSha, events };
        }),
      ).pipe(Effect.provide(layer)),
    );
    return {
      exit,
      observed,
      elapsedMs: Date.now() - started,
      key: execKey(execId),
      dir,
      execId,
      runId,
    };
  };

  /** A driver whose sweep reclaims nothing: the VM's other suites keep their boxes. */
  const quietDriver = Layer.effect(
    SandboxDriver,
    Effect.gen(function* () {
      const driver = yield* SandboxDriver;
      return { ...driver, sweep: () => Effect.succeed([] as ReadonlyArray<string>) };
    }),
  ).pipe(Layer.provide(p.driver));

  const executorOptions = {
    claude: `${FAKE_BOX}/claude.cjs`,
    mounts: [...p.mounts, { host: fakeDir, box: FAKE_BOX, mode: "ro" as const }],
    tools: ["Read", "Write"],
    maxTurns: 6,
    workRoot: join(p.root, "work"),
    homeRoot: p.homeRoot,
    homeFs: p.homeFs,
    ...(p.openForReading === undefined ? {} : { openWork: p.openForReading }),
    tokenFile,
    limits: { memoryMaxBytes: 2 ** 30, tasksMax: 64, cpuQuotaPercent: 100 },
  };

  /**
   * A restart after a submission: the store takes `output` for the execution a case left
   * running, then a new executor (another process's) seals the work tree its box left.
   */
  const resumeSeal = async (
    ran: { readonly dir: string; readonly execId: string },
    inputTreeSha: string,
    output: unknown,
    authProfile: "subscription" | "api_key" = "subscription",
  ) => {
    const store = Layer.merge(sqlLayer(join(ran.dir, "factory.db"), "linux"), bellsLayer);
    const layer = claudeExecutorLayer(executorOptions).pipe(
      Layer.provideMerge(Layer.merge(quietDriver, trees)),
      Layer.provideMerge(store),
    );
    return Effect.runPromise(
      Effect.gen(function* () {
        if (output !== undefined) yield* seal(ran.execId, "done", output);
        const out = yield* (yield* AiExecutor).seal({
          scope: [],
          state: undefined as never,
          node: { kind: "ai", id: "impl", portJsonSchemas: { done: SCHEMA } } as never,
          binding: {
            vendor: "anthropic",
            cli: "claude",
            accountId: "owner",
            model: "claude-haiku-5-5",
            authProfile,
          },
          timeoutMs: 60_000,
          execId: ran.execId,
          inputTreeSha,
        });
        const files =
          "treeSha" in out
            ? yield* (yield* TreeDiff).changedFiles(inputTreeSha, out.treeSha, 1 << 20)
            : [];
        return { out, files };
      }).pipe(Effect.provide(layer)),
    );
  };

  const outcomeOf = async (...args: Parameters<typeof runFake>) => {
    for (let attempt = 1; ; attempt += 1) {
      const ran = await runFake(...args);
      if (Exit.isFailure(ran.exit)) {
        throw new Error(`run failed: ${JSON.stringify(ran.exit.cause)}`);
      }
      // The conformance suites sweep every controller's boxes (sweep with no live
      // controllers) while this file runs beside them: a box they reclaim ends lease_lost,
      // as it should. That is the other file's doing, so the case runs once more.
      const outcome = ran.exit.value.outcome;
      if (attempt === 1 && outcome?._tag === "failed" && outcome.failure === "lease_lost") continue;
      return { ...ran, ...ran.exit.value };
    }
  };

  /** Whether the worker's `path` exists (Linux: only the worker may look into its HOMEs). */
  const workerSees = (path: string) =>
    PLATFORM === "mac"
      ? existsSync(path)
      : execFileSync(
          "sudo",
          ["-n", "-u", "fck-worker", "sh", "-c", 'test -e "$1" && echo yes || echo no', "sh", path],
          { encoding: "utf8" },
        ).trim() === "yes";

  const boxProcesses = (pattern: string) => {
    try {
      return execFileSync("pgrep", ["-f", pattern], { encoding: "utf8" }).trim().split("\n").length;
    } catch {
      return 0; // pgrep exits 1 when nothing matches
    }
  };

  describe(`ClaudeExecutor with a fake claude (${PLATFORM})`, { timeout: 90_000 }, () => {
    it("submitted: the tree of the work, all usage observed, none returned", async () => {
      const { outcome, files, observed } = await outcomeOf("submitted");
      expect(outcome).toMatchObject({ _tag: "submitted", tokens: 0, costUsd: 0 });
      expect(files).toEqual([{ path: "out.txt", content: "done\n" }]);
      const usage = observed.filter((o) => o._tag === "usage");
      expect(usage).toEqual([
        { _tag: "usage", tokens: 10, costUsd: 0 },
        { _tag: "usage", tokens: 5, costUsd: 0.5 },
      ]);
    });

    it("refuses an api_key binding before any box, run or seal (M2 final audit B3)", async () => {
      const ran = await runFake("submitted", { authProfile: "api_key" });
      expect(Exit.isFailure(ran.exit)).toBe(true);
      expect(JSON.stringify(Exit.isFailure(ran.exit) ? ran.exit.cause : "")).toContain(
        "the subscription's token only",
      );
      expect(existsSync(join(p.root, "work", ran.key))).toBe(false);
      const sealed = resumeSeal(ran, EMPTY_TREE, undefined, "api_key");
      await expect(sealed).rejects.toMatchObject({
        reason: expect.stringContaining("the subscription's token only"),
      });
    });

    it("no_submit: an answer without a submission", async () => {
      expect((await outcomeOf("no_submit")).outcome).toMatchObject({
        _tag: "failed",
        failure: "no_submit",
      });
    });

    it("timeout: a busy AI past its timeoutMs", async () => {
      const { outcome, elapsedMs } = await outcomeOf("timeout", { timeoutMs: 3000 });
      expect(outcome).toMatchObject({ _tag: "failed", failure: "timeout" });
      expect(elapsedMs).toBeLessThan(20_000);
    });

    it("idle_stalled: a silent AI past the idle limit", async () => {
      const { outcome } = await outcomeOf("idle_stalled", { idleMs: 2000 });
      expect(outcome).toMatchObject({ _tag: "failed", failure: "idle_stalled" });
    });

    it("secret_detected: the token written into the work tree", async () => {
      expect((await outcomeOf("secret_tree")).outcome).toMatchObject({
        _tag: "failed",
        failure: "secret_detected",
      });
    });

    it("secret_detected: the capability in the submitted JSON (audit 3a-3 N5)", async () => {
      expect((await outcomeOf("secret_output")).outcome).toMatchObject({
        _tag: "failed",
        failure: "secret_detected",
      });
    });

    it("sandbox_violation: a FIFO in the work tree", async () => {
      expect((await outcomeOf("fifo")).outcome).toMatchObject({
        _tag: "failed",
        failure: "sandbox_violation",
      });
    });

    it("schema_unmet: the broker failed the execution, and the box is stopped", async () => {
      const { outcome, elapsedMs } = await outcomeOf("schema_unmet");
      expect(outcome).toMatchObject({ _tag: "failed", failure: "schema_unmet" });
      expect(elapsedMs).toBeLessThan(30_000);
    });

    it("auth_required: no readable token, no box", async () => {
      const { outcome } = await outcomeOf("submitted", { token: join(p.root, "no-token") });
      expect(outcome).toEqual({ _tag: "failed", failure: "auth_required", tokens: 0, costUsd: 0 });
    });

    it("quota_exhausted: a refused rate-limit window", async () => {
      const { outcome, observed } = await outcomeOf("quota_exhausted");
      expect(outcome).toMatchObject({ _tag: "failed", failure: "quota_exhausted" });
      expect(observed.some((o) => o._tag === "quota")).toBe(true);
    });

    it("a locked work tree: the box's own chmod 000 neither hides its work nor fails the run (review #2)", async () => {
      const { outcome, files } = await outcomeOf("locked");
      expect(outcome).toMatchObject({ _tag: "submitted" });
      expect(files).toEqual([{ path: "d/e/f.txt", content: "f\n" }]);
    });

    it("a re-run of an execution over the locked work tree its last box left (review #13)", async () => {
      const execId = `rerun-${MARKER}:x1:impl`;
      const first = await outcomeOf("locked_idle", { idleMs: 1500, execId });
      expect(first.outcome).toMatchObject({ _tag: "failed", failure: "idle_stalled" });
      const second = await outcomeOf("submitted", { execId });
      expect(second.outcome).toMatchObject({ _tag: "submitted" });
      expect(second.files).toEqual([{ path: "out.txt", content: "done\n" }]);
    });

    it("interrupt: no box process is left, its HOME is gone, its usage was observed", async () => {
      const ran = await runFake("interrupt", { interrupt: true });
      expect(Exit.isSuccess(ran.exit)).toBe(true);
      expect(ran.observed).toContainEqual({ _tag: "usage", tokens: 42, costUsd: 0 });
      expect(boxProcesses(`sleep ${MARKER}`)).toBe(0);
      if (PLATFORM === "mac") expect(existsSync(join(p.homeRoot, ran.key))).toBe(false);
      else {
        const left = execFileSync(
          "sudo",
          [
            "-n",
            "-u",
            "fck-worker",
            "sh",
            "-c",
            'test -e "$1" && echo yes || echo no',
            "sh",
            join(p.homeRoot, ran.key),
          ],
          { encoding: "utf8" },
        ).trim();
        expect(left).toBe("no");
      }
    });
  });

  describe(`ClaudeExecutor 3a-5 with a fake claude (${PLATFORM})`, { timeout: 90_000 }, () => {
    it("the resumed seal takes the work tree a stopped box left", async () => {
      const ran = await outcomeOf("write_linger", { idleMs: 1500 });
      expect(ran.outcome).toMatchObject({ failure: "idle_stalled" });
      const { out, files } = await resumeSeal(ran, ran.inputTreeSha, { answer: "ok" });
      expect(out).toMatchObject({ treeSha: expect.any(String), tokens: 0, costUsd: 0 });
      expect(files).toEqual([{ path: "out.txt", content: "done\n" }]);
    });

    it("the resumed seal answers lease_lost for a sealing execution whose work tree is gone (audit 3a-5 N3)", async () => {
      const ran = await outcomeOf("write_linger", { idleMs: 1500 });
      const work = join(p.root, "work", ran.key);
      if (p.openForReading !== undefined) await Effect.runPromise(p.openForReading(work));
      rmSync(work, { recursive: true, force: true });
      expect((await resumeSeal(ran, ran.inputTreeSha, { answer: "ok" })).out).toEqual({
        rejected: "lease_lost",
      });
    });

    it("the resumed seal finds the capability the box wrote, with no Secrets at hand (audit 3a-5 B3)", async () => {
      const ran = await outcomeOf("cap_linger", { idleMs: 1500 });
      expect((await resumeSeal(ran, ran.inputTreeSha, { answer: "ok" })).out).toEqual({
        rejected: "secret_detected",
      });
    });

    it.skipIf(PLATFORM !== "linux")(
      "a tree deeper than PATH_MAX is sandbox_violation, and the sweep removes it (audit 3a-5 B2)",
      async () => {
        const execId = `deep-${MARKER}:x1:impl`;
        const host = join(p.root, "work", execKey(execId)).length;
        const levels = Math.floor((4096 - 100 - host) / 2);
        const ran = await outcomeOf(`deep_linger ${levels}`, { idleMs: 3000, execId });
        expect(ran.outcome).toMatchObject({ failure: "idle_stalled" });
        expect((await resumeSeal(ran, ran.inputTreeSha, { answer: "ok" })).out).toEqual({
          rejected: "sandbox_violation",
        });
        const store = Layer.merge(sqlLayer(join(ran.dir, "factory.db"), "linux"), bellsLayer);
        const swept = await Effect.runPromise(
          Effect.gen(function* () {
            yield* append(ran.runId, [{ type: "run.cancelled", scope: [], data: {} }]);
            return yield* sweepLeftovers({
              workRoot: join(p.root, "work"),
              homeRoot: join(p.homeRoot, `it-deep-${MARKER}`),
              homeFs: p.homeFs,
              ...(p.openForReading === undefined ? {} : { openWork: p.openForReading }),
              settleMs: 0,
            });
          }).pipe(Effect.provide(Layer.merge(quietDriver, store))),
        );
        expect(swept.works).toContain(ran.key);
        expect(existsSync(join(p.root, "work", ran.key))).toBe(false);
      },
    );

    it("the resumed seal refuses the token the box wrote as secret_detected", async () => {
      const ran = await outcomeOf("secret_linger", { idleMs: 1500 });
      expect((await resumeSeal(ran, ran.inputTreeSha, { answer: "ok" })).out).toEqual({
        rejected: "secret_detected",
      });
    });

    it("the resumed seal refuses a FIFO the box made as sandbox_violation", async () => {
      const ran = await outcomeOf("fifo_linger", { idleMs: 1500 });
      expect((await resumeSeal(ran, ran.inputTreeSha, { answer: "ok" })).out).toEqual({
        rejected: "sandbox_violation",
      });
    });

    it("the real broker refuses a submission with the capability before the events see it", async () => {
      const ran = await outcomeOf("secret_output", { realBroker: true });
      expect(ran.outcome).toMatchObject({ _tag: "failed", failure: "no_submit" });
      const types = ran.events.map((event) => event.type);
      expect(types).not.toContain("exec.sealing");
      // The capability is the only secret the fake submits; none of it reaches the log.
      expect(JSON.stringify(ran.events)).not.toMatch(/"answer"/);
    });

    it("the sweep removes the locked work tree and the HOME of a finished execution only", async () => {
      const ran = await outcomeOf("locked_idle", { idleMs: 1500 });
      expect(ran.outcome).toMatchObject({ failure: "idle_stalled" });
      const homeRoot = join(p.homeRoot, `it-sweep-${MARKER}`);
      const home = join(homeRoot, ran.key);
      const work = join(p.root, "work", ran.key);
      const store = Layer.merge(sqlLayer(join(ran.dir, "factory.db"), "linux"), bellsLayer);
      const sweep = sweepLeftovers({
        workRoot: join(p.root, "work"),
        homeRoot,
        homeFs: p.homeFs,
        ...(p.openForReading === undefined ? {} : { openWork: p.openForReading }),
        settleMs: 0,
      }).pipe(Effect.provide(Layer.merge(quietDriver, store)));
      await Effect.runPromise(p.homeFs.write(join(home, ".claude", "x.json"), "{}"));
      // Still running in its store: kept.
      const first = await Effect.runPromise(sweep);
      expect(first.works).not.toContain(ran.key);
      expect(existsSync(work)).toBe(true);
      expect(workerSees(home)).toBe(true);
      // Failed (schema_unmet): its tree, locked by the box, and its HOME go.
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* rejectSubmission(ran.execId, ["x"]);
          yield* rejectSubmission(ran.execId, ["x"]);
        }).pipe(Effect.provide(store)),
      );
      const second = await Effect.runPromise(sweep);
      expect(second.works).toContain(ran.key);
      expect(second.homes).toEqual([ran.key]);
      expect(existsSync(work)).toBe(false);
      expect(workerSees(home)).toBe(false);
      await Effect.runPromise(p.homeFs.remove(homeRoot));
    });
  });
} else {
  describe.skip("ClaudeExecutor with a fake claude (set FCK_SANDBOX_IT=linux or mac)", () => {
    it("runs in the Lima VM or on a Mac only", () => {});
  });
}
