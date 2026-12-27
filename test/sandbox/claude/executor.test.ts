import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Cause, Clock, Deferred, Effect, Exit, Fiber, Layer, Queue, Stream } from "effect";
import { TestClock } from "effect/testing";
import { AiExecutor, PartDefect, Secrets } from "../../../src/engine/services.ts";
import { AiRefused, type AiSession, type StreamJudged } from "../../../src/sandbox/ai/adapter.ts";
import { execKey } from "../../../src/sandbox/claude/args.ts";
import { claudeExecutorLayer } from "./compose.ts";
import { localHomeFs } from "../../../src/sandbox/claude/ephemeral-home.ts";
import { childExit, childStdio } from "../../../src/sandbox/process.ts";
import {
  type BoxExit,
  type BoxSpec,
  type Capabilities,
  SandboxDriver,
  SandboxError,
} from "../../../src/sandbox/types.ts";
import { append, bellsLayer } from "../../../src/store/events.ts";
import { openExecution, rejectSubmission, seal } from "../../../src/store/executions.ts";
import { layer as sqlLayer, type ReadSql, type WriteSql } from "../../../src/store/sql.ts";
import type { Bells } from "../../../src/store/events.ts";
import { EMPTY_TREE, TreeDiff, TreeStore, treeStoreLayer } from "../../../src/tree/store.ts";
import { created } from "../../support/created.ts";
import { ENV } from "../../support/hand-log.ts";

/*
 * The ClaudeExecutor layer (docs/design/m2-sandbox.md §11-1) assembled over a fake
 * SandboxDriver: what it asks the driver for, how it learns of a submission (the store
 * only), and how each kind of ending comes out. The real drivers run the same cases with
 * a fake claude in claude-executor.it.test.ts.
 */

type Store = WriteSql | ReadSql | Bells;

const TOKEN = `sk-ant-oat01-${"T".repeat(40)}`;
const CAPABILITY = "C".repeat(43);
const EXEC = "run-1:x1:impl";
const SCHEMA = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
  additionalProperties: false,
};

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** What a scripted box can do; it runs as a fiber of the box's scope. */
interface Controls {
  readonly spec: BoxSpec;
  /** The prompt, once the executor closed stdin. */
  readonly stdin: Effect.Effect<string>;
  readonly emit: (line: unknown) => Effect.Effect<void>;
  readonly end: (code: number) => Effect.Effect<void>;
  readonly complain: (text: string) => Effect.Effect<void>;
  /** Writes raw bytes to stdout (no newline added). */
  readonly writeBytes: (bytes: Uint8Array) => Effect.Effect<void>;
  /** stdout fails to be read from here on. */
  readonly breakOutput: Effect.Effect<void>;
  /** The host path of the box's work tree. */
  readonly work: string;
}

type Script = (box: Controls) => Effect.Effect<void, unknown, Store>;

const fakeDriver = (
  script: Script,
  calls: Array<string>,
  capabilities: Partial<Capabilities>,
  /** What the box still does between SIGTERM and its end (an in-flight submission). */
  onTerminate: Effect.Effect<void, unknown, Store> = Effect.void,
  /** Node code of a real process that is the box's stdout: it ends before `open` does. */
  ended?: string,
) =>
  Layer.effect(
    SandboxDriver,
    Effect.gen(function* () {
      const context = yield* Effect.context<Store>();
      return {
        name: "linux-bwrap",
        capabilities: {
          memoryLimit: true,
          tasksLimit: true,
          reclaimsDetached: true,
          privateLoopback: true,
          syscallFilter: true,
          hidesHostServices: true,
          remapsPaths: true,
          freezesAll: true,
          ...capabilities,
        },
        boxTools: { node: "/opt/fck/node/bin/node", mcpBridge: "/opt/fck/mcp-bridge.mts" },
        sweep: (live) =>
          Effect.andThen(
            live,
            Effect.sync(() => {
              calls.push("sweep");
              return [];
            }),
          ),
        open: (spec: BoxSpec) =>
          Effect.gen(function* () {
            calls.push(`open ${spec.id}`);
            const out = yield* Queue.unbounded<Uint8Array, SandboxError | Cause.Done>();
            const err = yield* Queue.unbounded<Uint8Array, Cause.Done>();
            const exited = yield* Deferred.make<BoxExit>();
            const input = yield* Deferred.make<string>();
            let written = "";
            const finish = (value: BoxExit) =>
              Effect.andThen(
                Deferred.succeed(exited, value),
                Effect.andThen(Queue.end(err), Queue.end(out)),
              );
            const work = (
              spec.mounts.find((mount) => mount.box === spec.cwd) ?? spec.mounts.at(-1)!
            ).host;
            const fiber = yield* Effect.forkScoped(
              script({
                spec,
                work,
                stdin: Deferred.await(input),
                emit: (line) =>
                  Effect.asVoid(
                    Queue.offer(
                      out,
                      Buffer.from(`${typeof line === "string" ? line : JSON.stringify(line)}\n`),
                    ),
                  ),
                complain: (text) => Effect.asVoid(Queue.offer(err, Buffer.from(text))),
                end: (code) => finish({ code, signal: null, reason: "exited" }),
                writeBytes: (bytes) => Effect.asVoid(Queue.offer(out, bytes)),
                breakOutput: Effect.asVoid(
                  Queue.fail(out, new SandboxError({ kind: "LaunchFailed", message: "stdout" })),
                ),
              }).pipe(Effect.provideContext(context), Effect.ignore),
            );
            let stdout: Stream.Stream<Uint8Array, SandboxError> = Stream.fromQueue(out);
            if (ended !== undefined) {
              const child = spawn(process.execPath, ["-e", ended], { stdio: "pipe" });
              stdout = childStdio(child).stdout;
              yield* Effect.promise(() => childExit(child));
              yield* Effect.sleep(50);
            }
            const terminate = (graceMs: number) =>
              Effect.gen(function* () {
                calls.push(`terminate ${graceMs}`);
                yield* Fiber.interrupt(fiber);
                yield* onTerminate.pipe(Effect.provideContext(context), Effect.ignore);
                yield* finish({ code: null, signal: "SIGTERM", reason: "terminated" });
                return yield* Deferred.await(exited);
              });
            return {
              writeStdin: (chunk: Uint8Array) =>
                Effect.sync(() => {
                  written += Buffer.from(chunk).toString("utf8");
                }),
              closeStdin: Effect.asVoid(Effect.suspend(() => Deferred.succeed(input, written))),
              stdout,
              stderr: Stream.fromQueue(err),
              exit: Deferred.await(exited),
              terminate,
              freeze: Effect.sync(() => void calls.push("freeze")),
              thaw: Effect.sync(() => void calls.push("thaw")),
              status: Effect.map(Deferred.isDone(exited), (done) =>
                done ? ("exited" as const) : ("running" as const),
              ),
            };
          }),
      } as SandboxDriver["Service"];
    }),
  );

interface Case {
  readonly script: Script;
  readonly capabilities?: Partial<Capabilities>;
  readonly options?: Partial<Parameters<typeof claudeExecutorLayer>[0]>;
  readonly treeLimits?: Parameters<typeof treeStoreLayer>[0]["snapshotLimits"];
  readonly request?: Record<string, unknown>;
  readonly token?: boolean;
  /** Interrupts the run once the observations hold usage. */
  readonly interrupt?: boolean;
  readonly onTerminate?: Effect.Effect<void, unknown, Store>;
  readonly ended?: string;
  /** The checks of the request, given the test's root. */
  readonly reports?: (root: string) => ReadonlyArray<unknown>;
  /** Runs on the work root before the run (a leftover of an earlier try). */
  readonly before?: (root: string) => void;
  /** Runs beside the case, on a test clock that only it moves. */
  readonly clock?: Effect.Effect<void>;
}

const besideClock =
  (clock: Effect.Effect<void> | undefined) =>
  <A, E, R>(body: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    clock === undefined
      ? body
      : Effect.gen(function* () {
          yield* Effect.forkChild(clock);
          return yield* body;
        }).pipe(Effect.provide(TestClock.layer()));

const runCase = async (c: Case) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fck-exec-")));
  roots.push(root);
  const tokenFile = join(root, "token");
  if (c.token !== false) writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  const calls: Array<string> = [];
  const specs: Array<BoxSpec> = [];
  const script: Script = (box) => {
    specs.push(box.spec);
    return c.script(box);
  };
  c.before?.(root);
  const observed: Array<unknown> = [];
  const store = Layer.merge(sqlLayer(join(root, "factory.db"), "linux"), bellsLayer);
  const trees = treeStoreLayer({
    gitDir: join(root, "trees.git"),
    scratch: join(root, "scratch"),
    ...(c.treeLimits === undefined ? {} : { snapshotLimits: c.treeLimits }),
  });
  const executor = claudeExecutorLayer({
    claude: "/opt/vendors/claude/bin/claude",
    mounts: [{ host: "/opt/fck/vendors/claude", box: "/opt/vendors/claude", mode: "ro" }],
    tools: ["Read", "Edit"],
    maxTurns: 10,
    workRoot: join(root, "work"),
    homeRoot: join(root, "homes"),
    homeFs: localHomeFs,
    tokenFile,
    limits: { memoryMaxBytes: 2 ** 30, tasksMax: 64, cpuQuotaPercent: 100 },
    drainMs: 300,
    killGraceMs: 100,
    pollMs: 50,
    readReport: (ref) => Effect.succeed(`report of ${ref.artifactId}`),
    ...c.options,
  });
  const layer = executor.pipe(
    Layer.provideMerge(fakeDriver(script, calls, c.capabilities ?? {}, c.onTerminate, c.ended)),
    Layer.provideMerge(trees),
    Layer.provideMerge(store),
  );
  let lane: AiExecutor["Service"]["lane"];
  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      lane = (yield* AiExecutor).lane;
      const claim = { scope: [], nodeId: "impl", execId: EXEC, attempt: 1, data: {} };
      yield* append("run-1", [
        created(),
        { type: "run.started", scope: [], data: {} },
        { type: "node.queued", ...claim },
        { type: "node.started", ...claim },
      ]);
      yield* openExecution({
        execId: EXEC,
        runId: "run-1",
        nodeId: "impl",
        scope: [],
        ports: { done: SCHEMA },
        maxSchemaFailures: 2,
        expiresAt: Date.now() + 600_000,
      });
      const seed = join(root, "seed");
      mkdirSync(seed);
      writeFileSync(join(seed, "README.md"), "seed\n");
      const inputTreeSha = yield* (yield* TreeStore).snapshot(seed, EMPTY_TREE);
      const sawUsage = yield* Deferred.make<void>();
      const running = yield* Effect.forkChild(
        (yield* AiExecutor).run({
          scope: [],
          state: { run: { runId: "run-1" } } as never,
          node: { kind: "ai", id: "impl", portJsonSchemas: { done: SCHEMA } } as never,
          instruction: "Fix it.",
          input: {
            gates: [
              {
                gateId: "gate_r1",
                nodeId: "review",
                scope: [],
                port: "amend",
                selectedKey: "option-7",
                comment: "直してください",
              },
            ],
            ports: [],
            checks: (c.reports?.(root) ?? [
              {
                nodeId: "test",
                scope: [],
                checkId: "unit",
                status: "fail",
                report: { artifactId: "r1" },
              },
            ]) as never,
          },
          binding: {
            vendor: "anthropic",
            cli: "claude",
            accountId: "owner",
            model: "claude-haiku-5-5",
            authProfile: "subscription",
          },
          timeoutMs: 20_000,
          deadline: (yield* Clock.currentTimeMillis) + ((c.request?.timeoutMs as number) ?? 20_000),
          execId: EXEC,
          inputTreeSha,
          capability: CAPABILITY,
          broker: { socketPath: join(root, "broker.sock") },
          observe: (o: { readonly _tag: string }) =>
            Effect.andThen(
              Effect.sync(() => observed.push(o)),
              o._tag === "usage" ? Deferred.succeed(sawUsage, undefined) : Effect.void,
            ),
          ...c.request,
        } as never),
      );
      if (c.interrupt === true) {
        yield* Deferred.await(sawUsage);
        yield* Fiber.interrupt(running);
        return { interrupted: true, inputTreeSha } as const;
      }
      const outcome = yield* Fiber.join(running);
      const files =
        outcome._tag === "submitted"
          ? yield* (yield* TreeDiff).changedFiles(inputTreeSha, outcome.treeSha, 1 << 20)
          : [];
      return { outcome, files, inputTreeSha } as const;
    }).pipe(besideClock(c.clock), Effect.provide(layer)),
  );
  return { exit, calls, observed, root, lane, specs };
};

const valueOf = <A, E>(exit: Exit.Exit<A, E>): A => {
  if (Exit.isFailure(exit)) throw new Error(`expected success: ${Cause.pretty(exit.cause)}`);
  return exit.value;
};

const outcomeOf = async (c: Case) => {
  const ran = await runCase(c);
  const value = valueOf(ran.exit);
  return { ...ran, ...value, outcome: "outcome" in value ? value.outcome : undefined };
};

const assistant = (id: string, tokens: number) => ({
  type: "assistant",
  message: {
    id,
    content: [{ type: "tool_use", name: "Edit", input: { file_path: "/work/a.ts" } }],
    usage: { input_tokens: tokens },
  },
});
const result = (cost: number, extra: Record<string, unknown> = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  total_cost_usd: cost,
  usage: { input_tokens: 10, output_tokens: 5 },
  ...extra,
});

/** Writes a file into the box's work tree, then submits and exits like claude. */
const submits =
  (files: Readonly<Record<string, string>>, output: unknown = { answer: "ok" }): Script =>
  (box) =>
    Effect.gen(function* () {
      yield* box.stdin;
      for (const [path, content] of Object.entries(files))
        writeFileSync(join(box.work, path), content);
      yield* box.emit(assistant("m1", 10));
      yield* seal(EXEC, "done", output);
      yield* box.emit(result(0.25));
      yield* box.end(0);
    });

const lingers: Effect.Effect<void> = Effect.never;

describe("claudeExecutorLayer (fake driver)", () => {
  it("submits the tree of a frozen box, observes all usage first, and returns none", async () => {
    const { outcome, files, calls, observed, root } = await outcomeOf({
      script: (box) =>
        Effect.gen(function* () {
          yield* submits({ "out.txt": "done\n" })(box);
        }),
    });
    expect(outcome).toMatchObject({ _tag: "submitted", tokens: 0, costUsd: 0 });
    expect(files).toEqual([{ path: "out.txt", content: "done\n" }]);
    // Usage: the message's 10 tokens, then the result's remaining 5 and its cost.
    expect(observed.filter((o) => (o as { _tag: string })._tag === "usage")).toEqual([
      { _tag: "usage", tokens: 10, costUsd: 0 },
      { _tag: "usage", tokens: 5, costUsd: 0.25 },
    ]);
    expect(observed).toContainEqual({ _tag: "activity", toolKind: "edit", gist80: "/work/a.ts" });
    expect(calls[0]).toBe(`open ${execKey(EXEC)}`);
    // The HOME goes with the run; the work tree stays for a resumed seal.
    expect(existsSync(join(root, "homes", execKey(EXEC)))).toBe(false);
    expect(existsSync(join(root, "work", execKey(EXEC), "out.txt"))).toBe(true);
  });

  it("asks the driver for a box that sees its work at /work, its HOME, the broker, and no capability in argv", async () => {
    let seen: BoxSpec | undefined;
    let prompt = "";
    await outcomeOf({
      script: (box) =>
        Effect.gen(function* () {
          seen = box.spec;
          prompt = yield* box.stdin;
          yield* box.emit(result(0));
          yield* box.end(0);
        }),
    });
    const spec = seen!;
    const key = execKey(EXEC);
    expect(spec.id).toBe(key);
    expect(spec.cwd).toBe("/work");
    expect(spec.argv[0]).toBe("/opt/vendors/claude/bin/claude");
    expect(spec.argv.join(" ")).not.toContain(CAPABILITY);
    expect(spec.argv.join(" ")).not.toContain(TOKEN);
    expect(spec.argv).toContain("--mcp-config");
    expect(spec.argv[spec.argv.indexOf("--model") + 1]).toBe("claude-haiku-5-5");
    expect(spec.argv[spec.argv.indexOf("--allowedTools") + 1]).toBe(
      "Read,Edit,mcp__fck__submit_done",
    );
    expect(spec.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    expect(spec.env.HOME).toMatch(new RegExp(`/homes/${key}$`));
    expect(spec.mounts).toEqual([
      { host: "/opt/fck/vendors/claude", box: "/opt/vendors/claude", mode: "ro" },
      { host: spec.env.HOME, box: spec.env.HOME, mode: "rw" },
      { host: expect.stringMatching(new RegExp(`/work/${key}$`)), box: "/work", mode: "rw" },
    ]);
    expect(spec.broker).toEqual({
      host: expect.stringMatching(/broker\.sock$/),
      box: "/run/fck/broker.sock",
    });
    expect(spec.network).toEqual({ kind: "proxy", allowHosts: ["api.anthropic.com"] });
    expect(prompt).toContain("直してください");
    expect(prompt).toContain("option-7");
    expect(prompt).toContain("Fix it.");
    expect(prompt).toContain("mcp__fck__submit_done");
    expect(prompt).toContain("report of r1");
  });

  it("tells the AI which reviews a quota cost, and nothing when none", async () => {
    const missing = {
      parts: [{ nodeId: "review_b", scope: [], why: "reserve", vendor: "openai", model: "gpt" }],
    };
    for (const more of [{ missing }, {}]) {
      let prompt = "";
      await outcomeOf({
        request: { input: { ports: [], checks: [], ...more } },
        script: (box) =>
          Effect.gen(function* () {
            prompt = yield* box.stdin;
            yield* box.end(0);
          }),
      });
      expect(prompt).toContain("Fix it.");
      expect(prompt.includes("## Missing reviews")).toBe("missing" in more);
      expect(prompt.includes("review_b")).toBe("missing" in more);
    }
  });

  it("tells the AI what the machine checked, and nothing when nothing (M4-4a-2)", async () => {
    const machineChecked = [{ checkId: "lint", covers: ["style"], treeSha: "abc1" }];
    for (const more of [{ machineChecked }, {}]) {
      let prompt = "";
      await outcomeOf({
        request: { input: { ports: [], checks: [], ...more } },
        script: (box) =>
          Effect.gen(function* () {
            prompt = yield* box.stdin;
            yield* box.end(0);
          }),
      });
      expect(prompt).toContain("Fix it.");
      expect(prompt.includes("## Already checked by machine")).toBe("machineChecked" in more);
    }
  });

  it("tells the AI what the reviews found, compared, and nothing when nothing (M4-4b-2)", async () => {
    const findings = { groups: [], unread: [{ nodeId: "review_b", scope: [] }], unstructured: [] };
    for (const more of [{ findings }, {}]) {
      let prompt = "";
      await outcomeOf({
        request: { input: { ports: [], checks: [], ...more } },
        script: (box) =>
          Effect.gen(function* () {
            prompt = yield* box.stdin;
            yield* box.end(0);
          }),
      });
      expect(prompt).toContain("Fix it.");
      expect(prompt.includes("## What the reviews found, compared")).toBe("findings" in more);
    }
  });

  it("forwards input.change into the prompt with its diff, and nothing when absent", async () => {
    const change = {
      risk: {
        tier: "tier1",
        reasons: ["source changed"],
        changedPaths: ["src/a.ts"],
        deletedPaths: [],
        protectedHits: [],
      },
      diff: { text: "diff --git a/src/a.ts b/src/a.ts\n+export const x = 1;\n", isCut: false },
    };
    for (const more of [{ change }, {}]) {
      let prompt = "";
      await outcomeOf({
        request: { input: { ports: [], checks: [], ...more } },
        script: (box) =>
          Effect.gen(function* () {
            prompt = yield* box.stdin;
            yield* box.end(0);
          }),
      });
      expect(prompt).toContain("Fix it.");
      expect(prompt.includes("## The change so far")).toBe("change" in more);
      expect(prompt.includes("+export const x = 1;")).toBe("change" in more);
    }
  });

  it("tells the AI of a map's item its item (M4-1b-4)", async () => {
    let prompt = "";
    const scope = [{ kind: "map", node: "each", key: "src/a.ts" }];
    await outcomeOf({
      request: { scope },
      script: (box) =>
        Effect.gen(function* () {
          prompt = yield* box.stdin;
          yield* box.end(0);
        }),
    });
    expect(prompt).toContain('[{"map":"each","key":"src/a.ts"}]');
  });

  it("on a driver that does not freeze every process, ends the box before it takes the tree", async () => {
    const { outcome, files, calls } = await outcomeOf({
      capabilities: { freezesAll: false, remapsPaths: false },
      script: (box) =>
        Effect.gen(function* () {
          yield* box.stdin;
          writeFileSync(join(box.work, "a.txt"), "a\n");
          yield* seal(EXEC, "done", { answer: "ok" });
          yield* lingers;
        }),
    });
    expect(outcome?._tag).toBe("submitted");
    expect(files).toEqual([{ path: "a.txt", content: "a\n" }]);
    expect(calls).not.toContain("freeze");
    expect(calls).toContain("terminate 100");
  });

  it("freezes, takes, thaws, then drains a box that lingers after its submission", async () => {
    const { outcome, calls } = await outcomeOf({
      script: (box) =>
        Effect.gen(function* () {
          yield* box.stdin;
          yield* seal(EXEC, "done", { answer: "ok" });
          yield* lingers;
        }),
    });
    expect(outcome?._tag).toBe("submitted");
    expect(calls.slice(1)).toEqual(["freeze", "thaw", "terminate 100"]);
  });

  it("refuses a submission whose work holds the token as secret_detected", async () => {
    const { outcome } = await outcomeOf({ script: submits({ "leak.txt": `x ${TOKEN}\n` }) });
    expect(outcome).toEqual({
      _tag: "failed",
      failure: "secret_detected",
      detail: "秘密らしいもの 1 件: leak.txt:1（anthropic-key・known-secret）",
      tokens: 0,
      costUsd: 0,
    });
  });

  it("refuses a submission whose JSON holds the capability as secret_detected (audit 3a-3 N5)", async () => {
    const { outcome } = await outcomeOf({ script: submits({}, { answer: CAPABILITY }) });
    expect(outcome).toMatchObject({
      failure: "secret_detected",
      detail: expect.stringMatching(/^秘密らしいもの 1 件: 報告の文章（known-secret）$/) as unknown,
    });
    expect(JSON.stringify(outcome)).not.toContain(CAPABILITY);
    expect(outcome).toMatchObject({
      _tag: "failed",
      failure: "secret_detected",
      tokens: 0,
      costUsd: 0,
    });
  });

  it("refuses a submission whose work holds a FIFO as sandbox_violation", async () => {
    const { outcome } = await outcomeOf({
      script: (box) =>
        Effect.gen(function* () {
          yield* box.stdin;
          execFileSync("mkfifo", [join(box.work, "pipe")]);
          yield* seal(EXEC, "done", { answer: "ok" });
          yield* box.end(0);
        }),
    });
    expect(outcome).toMatchObject({ _tag: "failed", failure: "sandbox_violation" });
  });

  it("refuses a submission past the snapshot's limits as sandbox_violation", async () => {
    const { outcome } = await outcomeOf({
      treeLimits: { maxEntries: 100, maxBytes: 9, maxMs: 60_000 },
      script: submits({ "big.txt": "12345" }),
    });
    expect(outcome).toMatchObject({ _tag: "failed", failure: "sandbox_violation" });
  });

  it("stops the box when the broker fails the execution on its schema", async () => {
    const { outcome, calls } = await outcomeOf({
      script: (box) =>
        Effect.gen(function* () {
          yield* box.stdin;
          yield* rejectSubmission(EXEC, ["bad"]);
          yield* rejectSubmission(EXEC, ["bad"]);
          yield* lingers;
        }),
    });
    expect(outcome).toMatchObject({ _tag: "failed", failure: "schema_unmet" });
    expect(calls).toContain("terminate 100");
  });

  it("ends an AI that answered without submitting as no_submit", async () => {
    const { outcome, calls } = await outcomeOf({
      script: (box) =>
        Effect.gen(function* () {
          yield* box.stdin;
          yield* box.emit(result(0.01));
          yield* box.end(0);
        }),
    });
    expect(outcome).toMatchObject({ _tag: "failed", failure: "no_submit" });
    expect(calls.filter((call) => call.startsWith("terminate"))).toEqual([]);
  });

  it("says why a CLI that died did, and quotes nothing of what it printed", async () => {
    const { outcome } = await outcomeOf({
      script: (box) =>
        Effect.gen(function* () {
          yield* box.stdin;
          yield* box.complain(`Error: EACCES: Cookie: session=hunter2 ${TOKEN}\nerror: unkn`);
          yield* box.complain("own option '--x'\n");
          yield* box.end(1);
        }),
    });
    expect(outcome).toMatchObject({
      _tag: "failed",
      failure: "crash",
      detail: "exit code 1; stderr names: EACCES, unknown option",
    });
  });

  it("gives claude the effort of the role's binding", async () => {
    let argv: ReadonlyArray<string> = [];
    await outcomeOf({
      request: {
        binding: {
          vendor: "anthropic",
          cli: "claude",
          accountId: "owner",
          model: "claude-haiku-5-5",
          authProfile: "subscription",
          effort: "low",
        },
      },
      script: (box) =>
        Effect.gen(function* () {
          argv = box.spec.argv;
          yield* box.end(1);
        }),
    });
    expect(argv.join(" ")).toContain("--effort low");
  });

  it("times a busy AI out after timeoutMs", async () => {
    const { outcome, calls } = await outcomeOf({
      request: { timeoutMs: 1500 },
      script: (box) =>
        Effect.forever(Effect.andThen(box.emit({ type: "system" }), Effect.sleep(50))),
    });
    expect(outcome).toMatchObject({ _tag: "failed", failure: "timeout" });
    expect(calls).toContain("terminate 100");
  });

  it("stops a silent AI as idle_stalled, its clock wound back by each line", async () => {
    const started = Date.now();
    const { outcome } = await outcomeOf({
      options: { idleMs: 300 },
      script: (box) =>
        Effect.gen(function* () {
          for (let i = 0; i < 4; i += 1) {
            yield* box.emit({ type: "system" });
            yield* Effect.sleep(200);
          }
          yield* lingers;
        }),
    });
    expect(outcome).toMatchObject({ _tag: "failed", failure: "idle_stalled" });
    // The last line comes at 600 ms; the idle limit counts from it.
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });

  it("takes the node's own idle limit over the layer's", async () => {
    const { outcome } = await outcomeOf({
      options: { idleMs: 60_000 },
      request: {
        node: { kind: "ai", id: "impl", portJsonSchemas: { done: SCHEMA }, idleTimeoutMs: 200 },
      },
      script: () => lingers,
    });
    expect(outcome).toMatchObject({ _tag: "failed", failure: "idle_stalled" });
  });

  it("fails auth_required without a readable token, and opens no box", async () => {
    const { outcome, calls } = await outcomeOf({ token: false, script: () => lingers });
    expect(outcome).toEqual({ _tag: "failed", failure: "auth_required", tokens: 0, costUsd: 0 });
    expect(calls).toEqual([]);
  });

  it("ends a run its quota window refused as quota_exhausted, and observes the window", async () => {
    const { outcome, observed } = await outcomeOf({
      script: (box) =>
        Effect.gen(function* () {
          yield* box.stdin;
          yield* box.emit({
            type: "rate_limit_event",
            rate_limit_info: {
              status: "rejected",
              rateLimitType: "five_hour",
              resetsAt: 2_000_000_000,
            },
          });
          yield* box.emit(result(0, { subtype: "error", is_error: true }));
          yield* box.end(1);
        }),
    });
    expect(outcome).toMatchObject({ _tag: "failed", failure: "quota_exhausted" });
    expect(observed).toContainEqual(
      expect.objectContaining({
        _tag: "quota",
        observation: expect.objectContaining({ status: "rejected" }),
      }),
    );
  });

  it("on interrupt, ends the box and removes the HOME, the usage already observed", async () => {
    const ran = await runCase({
      interrupt: true,
      options: { drainMs: 250 },
      script: (box) =>
        Effect.gen(function* () {
          yield* box.emit(assistant("m1", 42));
          yield* lingers;
        }),
    });
    expect(Exit.isSuccess(ran.exit)).toBe(true);
    expect(ran.calls).toContain("terminate 250");
    expect(ran.observed).toContainEqual({ _tag: "usage", tokens: 42, costUsd: 0 });
    expect(existsSync(join(ran.root, "homes", execKey(EXEC)))).toBe(false);
  });

  it("refuses a binding of another CLI, or a broker the box cannot reach, as a defect", async () => {
    for (const request of [
      {
        binding: {
          vendor: "openai",
          cli: "codex",
          accountId: "k",
          model: "m",
          authProfile: "subscription",
        },
      },
      { broker: { handler: () => Promise.resolve(new Response()) } },
    ]) {
      const ran = await runCase({ request, script: () => lingers });
      expect(Exit.isFailure(ran.exit)).toBe(true);
      expect(Cause.pretty((ran.exit as Exit.Failure<unknown, unknown>).cause)).toContain(
        "PartDefect",
      );
      expect(ran.calls).toEqual([]);
    }
  });

  it("takes a submission that lands while the box is being stopped at its limit (review #1, #11)", async () => {
    const { outcome, files } = await outcomeOf({
      request: { timeoutMs: 1500 },
      script: (box) =>
        Effect.gen(function* () {
          yield* box.stdin;
          writeFileSync(join(box.work, "late.txt"), "late\n");
          return yield* Effect.forever(
            Effect.andThen(box.emit({ type: "system" }), Effect.sleep(50)),
          );
        }),
      onTerminate: seal(EXEC, "done", { answer: "ok" }),
    });
    expect(outcome).toMatchObject({ _tag: "submitted" });
    expect(files).toEqual([{ path: "late.txt", content: "late\n" }]);
  });

  it("removes a leftover work tree of the same execution, even what a box locked (review #13)", async () => {
    const { outcome } = await outcomeOf({
      before: (root) => {
        const locked = join(root, "work", execKey(EXEC), "sub", "deep");
        mkdirSync(locked, { recursive: true });
        writeFileSync(join(locked, "a.txt"), "a");
        chmodSync(locked, 0o000);
        chmodSync(join(root, "work", execKey(EXEC), "sub"), 0o500);
      },
      script: submits({ "out.txt": "x\n" }),
    });
    expect(outcome).toMatchObject({ _tag: "submitted" });
  });

  it("reads a check's report from its file URL by its end, and skips one that is no regular file (review #14)", async () => {
    let prompt = "";
    const ran = await runCase({
      options: { readReport: undefined },
      before: (root) => {
        writeFileSync(join(root, "report.txt"), `${"a".repeat(70 * 1024)}THE END\n`);
        execFileSync("mkfifo", [join(root, "fifo")]);
      },
      script: (box) =>
        Effect.gen(function* () {
          prompt = yield* box.stdin;
          yield* box.emit(result(0));
          yield* box.end(0);
        }),
      reports: (root) => [
        {
          nodeId: "t",
          scope: [],
          checkId: "unit",
          status: "fail",
          report: { artifactId: "r", uri: pathToFileURL(join(root, "report.txt")).href },
        },
        {
          nodeId: "t",
          scope: [],
          checkId: "lint",
          status: "fail",
          report: { artifactId: "f", uri: pathToFileURL(join(root, "fifo")).href },
        },
      ],
    });
    expect(Exit.isSuccess(ran.exit)).toBe(true);
    expect(prompt).toContain("THE END");
    expect(prompt).toContain("### lint (t): fail");
    expect(prompt).not.toContain("\u0000");
  });

  it("reads a last line without its newline when the box ends (audit 3a-4 N2)", async () => {
    const { observed } = await outcomeOf({
      script: (box) =>
        Effect.gen(function* () {
          yield* box.stdin;
          // A two-byte character split across writes, then no final newline.
          const line = Buffer.from(JSON.stringify({ ...result(0.75), note: "é" }));
          const cut = line.indexOf(0xc3) + 1;
          yield* box.writeBytes(line.subarray(0, cut));
          yield* box.writeBytes(line.subarray(cut));
          yield* box.end(0);
        }),
    });
    expect(observed).toContainEqual({ _tag: "usage", tokens: 15, costUsd: 0.75 });
  });

  it("refuses a submission that deletes a protected path (audit 3a-4 N3)", async () => {
    const { outcome } = await outcomeOf({
      options: { protectedPaths: ["README.md"] },
      script: (box) =>
        Effect.gen(function* () {
          yield* box.stdin;
          rmSync(join(box.work, "README.md"));
          yield* seal(EXEC, "done", { answer: "ok" });
          yield* box.end(0);
        }),
    });
    expect(outcome).toMatchObject({ _tag: "failed", failure: "sandbox_violation" });
  });
});

describe("boxExecutorLayer with a second adapter (M4-2a)", () => {
  const binding = {
    vendor: "openai",
    cli: "codex",
    accountId: "k",
    model: "m",
    authProfile: "subscription",
  };

  it("runs the adapter of the role's CLI, which may answer the box before it closes stdin", async () => {
    const asked = Effect.runSync(Deferred.make<string>());
    const heard: Array<string> = [];
    const { outcome, observed, files } = await outcomeOf({
      // claude's login is not there: the other adapter's run must not need it.
      token: false,
      request: { binding },
      options: {
        others: [
          {
            cli: "codex",
            authProfile: "subscription",
            violations: "none",
            login: Effect.succeed({
              secrets: [],
              open: (run) =>
                Effect.succeed({
                  argv: ["/opt/other", run.model],
                  env: { HOME: "/lasting" },
                  mounts: [{ host: "/lasting", box: "/lasting", mode: "rw" }],
                  allowHosts: ["other.example"],
                  input: (stdin) =>
                    Effect.gen(function* () {
                      yield* stdin.write(Buffer.from("hello;"));
                      yield* stdin.write(Buffer.from(yield* Deferred.await(asked)));
                      yield* stdin.close;
                    }).pipe(Effect.ignore),
                  onLine: (line) =>
                    Effect.as(Deferred.succeed(asked, `answer to ${line}`), [
                      { _tag: "usage", tokens: 7, costUsd: 0 },
                    ]),
                  failure: () => "crash",
                }),
            }),
          },
        ],
      },
      script: (box) =>
        Effect.gen(function* () {
          heard.push(JSON.stringify([box.spec.argv, box.spec.env, box.spec.network]));
          yield* box.emit("question");
          heard.push(yield* box.stdin);
          writeFileSync(join(box.work, "out.txt"), "done\n");
          yield* seal(EXEC, "done", { answer: "ok" });
          yield* box.end(0);
        }),
    });
    expect(outcome).toMatchObject({ _tag: "submitted", tokens: 0, costUsd: 0 });
    expect(files).toEqual([{ path: "out.txt", content: "done\n" }]);
    expect(observed).toEqual([{ _tag: "usage", tokens: 7, costUsd: 0 }]);
    expect(heard).toEqual([
      JSON.stringify([
        ["/opt/other", "m"],
        { HOME: "/lasting" },
        { kind: "proxy", allowHosts: ["other.example"] },
      ]),
      "hello;answer to question",
    ]);
  });
});

describe("boxExecutorLayer redacts what any adapter observes (M4-2b)", () => {
  it("lets no login secret nor capability through, whole or cut, though the adapter forgot", async () => {
    const LOGIN = "other-login-secret-0123456789";
    const { observed } = await outcomeOf({
      request: {
        binding: {
          vendor: "openai",
          cli: "codex",
          accountId: "k",
          model: "m",
          authProfile: "subscription",
        },
      },
      options: {
        others: [
          {
            cli: "codex",
            authProfile: "subscription",
            violations: "none",
            login: Effect.succeed({
              secrets: [LOGIN],
              open: () =>
                Effect.succeed({
                  argv: ["/opt/other"],
                  env: {},
                  mounts: [],
                  allowHosts: [],
                  input: (stdin) => stdin.close,
                  onLine: (line) =>
                    Effect.succeed([
                      { _tag: "activity", toolKind: "execute", gist80: line },
                      { _tag: "activity", toolKind: "execute", gist80: line.slice(0, 20) },
                      {
                        _tag: "quota",
                        observation: {
                          vendor: "openai",
                          accountId: "k",
                          status: "allowed",
                          window: line,
                        },
                      },
                      { _tag: "usage", tokens: 3, costUsd: 0.5 },
                    ]),
                  failure: () => "crash",
                }),
            }),
          },
        ],
      },
      script: (box) =>
        Effect.gen(function* () {
          yield* box.emit(`${LOGIN} ${CAPABILITY}`);
          yield* box.end(1);
        }),
    });
    expect(observed).toEqual([
      { _tag: "activity", toolKind: "execute", gist80: "… …" },
      { _tag: "activity", toolKind: "execute", gist80: "…" },
      {
        _tag: "quota",
        observation: { vendor: "openai", accountId: "k", status: "allowed", window: "… …" },
      },
      { _tag: "usage", tokens: 3, costUsd: 0.5 },
    ]);
  });
});

describe("boxExecutorLayer and an adapter that refuses or stops a run (M4-2c)", () => {
  const binding = {
    vendor: "openai",
    cli: "codex",
    accountId: "k",
    model: "m",
    effort: "low",
    authProfile: "subscription",
  };
  /** An adapter whose run is violated once its box prints "forbidden". */
  const strict = (runs: Array<string | undefined> = [], own: Partial<AiSession> = {}) => {
    let violated = false;
    return {
      cli: "codex" as const,
      authProfile: "subscription" as const,
      violations: "stream" as const,
      login: Effect.succeed({
        secrets: [],
        open: (run: { readonly effort?: string | undefined }) =>
          Effect.sync(() => {
            runs.push(run.effort);
            return {
              argv: ["/opt/other"],
              env: {},
              mounts: [],
              allowHosts: ["other.example"],
              macPreferences: true,
              input: (stdin: { readonly close: Effect.Effect<void> }) => stdin.close,
              onLine: (line: string) =>
                Effect.sync(() => {
                  violated ||= line === "forbidden";
                  return [];
                }),
              violated: () => violated,
              onDropped: () => {
                violated = true;
              },
              onEnd: () => {},
              failure: () => "no_submit" as const,
              ...own,
            };
          }),
      }),
    };
  };

  it.each(["cli_version_mismatch", "auth_required", "timeout"] as const)(
    "fails the run as %s when open refuses it so, before any box",
    async (failure) => {
      const ran = await runCase({
        request: { binding },
        options: {
          others: [
            {
              cli: "codex",
              authProfile: "subscription",
              violations: "none",
              login: Effect.succeed({
                secrets: [],
                open: () => Effect.fail(new AiRefused({ failure })),
              }),
            },
          ],
        },
        script: () => lingers,
      });
      expect(valueOf(ran.exit)).toMatchObject({
        outcome: { _tag: "failed", failure, tokens: 0, costUsd: 0 },
      });
      expect(ran.calls).toEqual([]);
    },
  );

  it("stops a violated run at once as sandbox_violation, and passes the effort and the Mac's rule", async () => {
    const runs: Array<string | undefined> = [];
    const specs: Array<unknown> = [];
    const { outcome, calls } = await outcomeOf({
      request: { binding },
      options: { others: [strict(runs)] },
      script: (box) =>
        Effect.gen(function* () {
          specs.push(box.spec.macPreferences);
          yield* box.emit("forbidden");
          yield* lingers;
        }),
    });
    expect(outcome).toMatchObject({ _tag: "failed", failure: "sandbox_violation" });
    expect(calls.some((call) => call.startsWith("terminate"))).toBe(true);
    expect(runs).toEqual(["low"]);
    expect(specs).toEqual([true]);
  });

  it.each([undefined, false, true])(
    "starts the box where the session says and lets it serve only if asked (%s)",
    async (macServesLoopback) => {
      const seen: Array<readonly [string, string, boolean]> = [];
      const cwd = macServesLoopback === true ? { cwd: "/home/empty" } : {};
      await outcomeOf({
        request: { binding },
        options: {
          others: [
            strict([], {
              ...cwd,
              ...(macServesLoopback === undefined ? {} : { macServesLoopback }),
            }),
          ],
        },
        script: (box) =>
          Effect.gen(function* () {
            const { spec } = box;
            seen.push([spec.cwd, spec.mounts.at(-1)!.box, "macServesLoopback" in spec]);
            yield* box.end(0);
          }),
      });
      const [[at, work, serves]] = seen as [readonly [string, string, boolean]];
      expect(at).toBe(macServesLoopback === true ? "/home/empty" : work);
      expect(serves).toBe(macServesLoopback === true);
    },
  );

  it("tells the session once that no more comes, after its last line and before the outcome", async () => {
    const heard: Array<string> = [];
    let open = false;
    const { outcome } = await outcomeOf({
      request: { binding },
      options: {
        others: [
          strict([], {
            onLine: (line) =>
              Effect.sync(() => {
                heard.push(line);
                return [];
              }),
            onEnd: () => {
              heard.push("end");
              open = true;
            },
            violated: () => open,
          }),
        ],
      },
      script: (box) =>
        Effect.gen(function* () {
          yield* seal(EXEC, "done", { answer: "ok" });
          yield* box.emit("one");
          yield* box.emit("two");
          yield* box.end(0);
        }),
    });
    expect(heard).toEqual(["one", "two", "end"]);
    expect(outcome).toMatchObject({ _tag: "failed", failure: "sandbox_violation" });
  });

  it("refuses the submission of a violated run, though its tree is clean", async () => {
    const { outcome } = await outcomeOf({
      request: { binding },
      options: { others: [strict()] },
      script: (box) =>
        Effect.gen(function* () {
          yield* seal(EXEC, "done", { answer: "ok" });
          yield* box.emit("forbidden");
          yield* box.end(0);
        }),
    });
    expect(outcome).toMatchObject({ _tag: "failed", failure: "sandbox_violation" });
  });

  it("refuses the submission of a run one line of which was too long to read", async () => {
    const { outcome } = await outcomeOf({
      request: { binding },
      options: { others: [strict()] },
      script: (box) =>
        Effect.gen(function* () {
          yield* seal(EXEC, "done", { answer: "ok" });
          yield* box.emit("x".repeat((1 << 20) + 1));
          yield* box.end(0);
        }),
    });
    expect(outcome).toMatchObject({ _tag: "failed", failure: "sandbox_violation" });
  });

  it("reads lines as long as the session asks for", async () => {
    const adapter = strict();
    const { outcome } = await outcomeOf({
      request: { binding },
      options: {
        others: [
          {
            ...adapter,
            login: Effect.map(adapter.login, (login) => ({
              ...login,
              open: () =>
                Effect.map(login.open({}), (session) => ({ ...session, lineChars: 2 << 20 })),
            })),
          },
        ],
      },
      script: (box) =>
        Effect.gen(function* () {
          yield* seal(EXEC, "done", { answer: "ok" });
          yield* box.emit("x".repeat((1 << 20) + 1));
          yield* box.end(0);
        }),
    });
    expect(outcome).toMatchObject({ _tag: "submitted" });
  });

  it("ends the box at the deadline it was given, which open is told too, whatever is left of timeoutMs", async () => {
    const seen: Array<number> = [];
    const adapter = strict();
    const from = Date.now();
    const deadline = from + 1500;
    const { outcome } = await outcomeOf({
      request: { binding, timeoutMs: 15_000, deadline },
      options: {
        others: [
          {
            ...adapter,
            login: Effect.map(adapter.login, (login) => ({
              ...login,
              open: (run: { readonly deadline: number; readonly timeoutMs: number }) => {
                seen.push(run.timeoutMs, run.deadline);
                return login.open({});
              },
            })),
          },
        ],
      },
      script: () => lingers,
    });
    expect(outcome).toMatchObject({ _tag: "failed", failure: "timeout" });
    expect(Date.now()).toBeGreaterThanOrEqual(deadline);
    expect(Date.now() - from).toBeLessThan(10_000);
    expect(seen).toEqual([15_000, deadline]);
  }, 25_000);

  it("names the AIs that run one at a time by their CLI, and no others", async () => {
    const lanes = async (more: { readonly oneAtATime?: true }) => {
      const { lane } = await runCase({
        options: { others: [{ ...strict(), ...more }] },
        script: (box) => box.end(0),
      });
      const cases = [binding, { ...binding, cli: "claude" }, { ...binding, cli: "devin" }];
      return cases.map((b) => lane!(b as never));
    };
    expect(await lanes({ oneAtATime: true })).toEqual(["codex", undefined, undefined]);
    expect(await lanes({})).toEqual([undefined, undefined, undefined]);
  });

  it.each([
    ["readonly", true, "/work", false],
    ["isolated_write", true, "/work", true],
    ["write_exclusive", true, "/work", true],
    ["empty", true, undefined, false],
    [undefined, true, undefined, false],
    ["readonly", false, "the work tree itself", false],
  ])(
    "tells open where a %s node (remapped: %s) reads its files: %s, and may write them: %s",
    async (workspace, remapsPaths, files, writable) => {
      const seen: Array<unknown> = [];
      const adapter = strict();
      const { root } = await outcomeOf({
        request: {
          binding,
          node: { kind: "ai", id: "impl", portJsonSchemas: { done: SCHEMA }, workspace },
        },
        capabilities: { remapsPaths },
        options: {
          others: [
            {
              ...adapter,
              login: Effect.map(adapter.login, (login) => ({
                ...login,
                open: (run: { readonly files?: string; readonly filesWritable?: boolean }) => {
                  seen.push(run.files, run.filesWritable);
                  return login.open({});
                },
              })),
            },
          ],
        },
        script: (box) => box.end(0),
      });
      expect(seen).toEqual([remapsPaths ? files : join(root, "work", execKey(EXEC)), writable]);
    },
  );

  it("takes the submission of a run that is not", async () => {
    const { outcome } = await outcomeOf({
      request: { binding },
      options: { others: [strict()] },
      script: (box) =>
        Effect.gen(function* () {
          yield* box.emit("fine");
          yield* seal(EXEC, "done", { answer: "ok" });
          yield* box.end(0);
        }),
    });
    expect(outcome).toMatchObject({ _tag: "submitted" });
  });
});

const endlessCodex = (asked: Deferred.Deferred<void>) => [
  {
    cli: "codex" as const,
    authProfile: "subscription" as const,
    violations: "none" as const,
    login: Effect.andThen(Deferred.succeed(asked, undefined), Effect.never),
  },
];

/** Moves the test's clock past any login limit once the login was asked for. */
const pastLogin = (asked: Deferred.Deferred<void>) =>
  Effect.andThen(Deferred.await(asked), TestClock.adjust("1 minute"));

describe("a login that never ends (M4-2b audit Opus N1)", () => {
  it("fails the run as auth_required, before any box", async () => {
    const asked = Effect.runSync(Deferred.make<void>());
    const ran = await runCase({
      request: {
        binding: {
          vendor: "openai",
          cli: "codex",
          accountId: "k",
          model: "m",
          authProfile: "subscription",
        },
      },
      options: { others: endlessCodex(asked) },
      script: () => lingers,
      clock: pastLogin(asked),
    });
    expect(valueOf(ran.exit)).toMatchObject({
      outcome: { _tag: "failed", failure: "auth_required" },
    });
    expect(ran.calls).toEqual([]);
  }, 5000);

  it("refuses the resumed seal as auth_required", async () => {
    const asked = Effect.runSync(Deferred.make<void>());
    const { exit } = await sealCase({
      output: { answer: "ok" },
      cli: "codex",
      others: endlessCodex(asked),
      clock: pastLogin(asked),
    });
    expect(valueOf(exit).out).toEqual({ rejected: "auth_required" });
  }, 5000);
});

interface SealCase {
  /** Writes into the work tree the box left (after the input tree is put there). */
  readonly prepare?: (work: string) => void;
  /** No work tree left at all (the box's host was lost). */
  readonly noWork?: boolean;
  /** The submitted value; undefined: the exec is never sealed in the store. */
  readonly output?: unknown;
  readonly token?: boolean;
  /** Provides the Secrets service (the execution's capability) to the seal's caller. */
  readonly secrets?: boolean;
  readonly cli?: string;
  /** Adapters beside claude's. */
  readonly others?: Parameters<typeof claudeExecutorLayer>[0]["others"];
  readonly findsSecrets?: Parameters<typeof claudeExecutorLayer>[0]["findsSecrets"];
  readonly settle?: Parameters<typeof claudeExecutorLayer>[0]["settle"];
  readonly settlesUnchanged?: Parameters<typeof claudeExecutorLayer>[0]["settlesUnchanged"];
  /** As Case's. */
  readonly clock?: Effect.Effect<void>;
  readonly node?: object;
  readonly commands?: Parameters<typeof claudeExecutorLayer>[0]["commands"];
}

/** The resumed seal (3a-5): the work tree an earlier process's box left, read again. */
const sealCase = async (c: SealCase) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fck-seal-")));
  roots.push(root);
  const tokenFile = join(root, "token");
  if (c.token !== false) writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  const calls: Array<string> = [];
  const store = Layer.merge(sqlLayer(join(root, "factory.db"), "linux"), bellsLayer);
  const trees = treeStoreLayer({ gitDir: join(root, "trees.git"), scratch: join(root, "scratch") });
  const executor = claudeExecutorLayer({
    claude: "/opt/vendors/claude/bin/claude",
    mounts: [],
    tools: ["Read", "Edit"],
    maxTurns: 10,
    workRoot: join(root, "work"),
    homeRoot: join(root, "homes"),
    homeFs: localHomeFs,
    tokenFile,
    limits: { memoryMaxBytes: 2 ** 30, tasksMax: 64, cpuQuotaPercent: 100 },
    ...(c.others === undefined ? {} : { others: c.others }),
    ...(c.findsSecrets === undefined ? {} : { findsSecrets: c.findsSecrets }),
    ...(c.settle === undefined ? {} : { settle: c.settle }),
    ...(c.settlesUnchanged === undefined ? {} : { settlesUnchanged: c.settlesUnchanged }),
    ...(c.commands === undefined ? {} : { commands: c.commands }),
  });
  const secrets = Layer.succeed(Secrets, { capability: () => Effect.succeed(CAPABILITY) });
  // Audit 3a-5 B3: the drive's context holds Secrets, as Layer.mergeAll wires the parts;
  // the executor's own layer never sees it.
  const layer = executor.pipe(
    Layer.provideMerge(fakeDriver(() => Effect.void, calls, {})),
    Layer.provideMerge(trees),
    Layer.provideMerge(store),
  );
  const exit = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const claim = { scope: [], nodeId: "impl", execId: EXEC, attempt: 1, data: {} };
      yield* append("run-1", [
        created(),
        { type: "run.started", scope: [], data: {} },
        { type: "node.queued", ...claim },
        { type: "node.started", ...claim },
      ]);
      yield* openExecution({
        execId: EXEC,
        runId: "run-1",
        nodeId: "impl",
        scope: [],
        ports: { done: SCHEMA },
        maxSchemaFailures: 2,
        expiresAt: Date.now() + 600_000,
      });
      const seed = join(root, "seed");
      mkdirSync(seed);
      writeFileSync(join(seed, "README.md"), "seed\n");
      const store = yield* TreeStore;
      const inputTreeSha = yield* store.snapshot(seed, EMPTY_TREE);
      const work = join(root, "work", execKey(EXEC));
      if (c.noWork !== true) {
        yield* store.materialize(inputTreeSha, work);
        c.prepare?.(work);
      }
      if (c.output !== undefined) yield* seal(EXEC, "done", c.output);
      const sealing = (yield* AiExecutor).seal({
        scope: [],
        state: { run: { runId: "run-1" } } as never,
        node: (c.node ?? { kind: "ai", id: "impl", portJsonSchemas: { done: SCHEMA } }) as never,
        binding: {
          vendor: "anthropic",
          cli: c.cli ?? "claude",
          accountId: "owner",
          model: "claude-haiku-5-5",
          authProfile: "subscription",
        },
        timeoutMs: 20_000,
        execId: EXEC,
        inputTreeSha,
      } as never);
      const out = yield* c.secrets === true ? Effect.provide(sealing, secrets) : sealing;
      const files =
        "treeSha" in out
          ? yield* (yield* TreeDiff).changedFiles(inputTreeSha, out.treeSha, 1 << 20)
          : [];
      return { out, files };
    }).pipe(besideClock(c.clock), Effect.provide(layer)),
  );
  return { exit, calls };
};

/** The commands of an AI, as the executor sees them: what it asked of them, in order. */
const fakeCommands = (
  calls: Array<string>,
  given: {
    readonly busy?: () => boolean;
    readonly clears?: (work: string) => Effect.Effect<string, PartDefect>;
    /** Whether they have a browser. */
    readonly browses?: boolean;
  } = {},
) => {
  const steps: Array<Record<string, unknown>> = [];
  const commands = {
    executors: ["dev"],
    desk: {
      open: (step: object) => {
        steps.push(step as Record<string, unknown>);
        return Effect.succeed({
          busy: given.busy ?? (() => false),
          close: Effect.sync(() => void calls.push("close")),
          clear: Effect.suspend(() => {
            calls.push("clear");
            const { work } = step as { readonly work: string };
            return given.clears?.(work) ?? Effect.succeed(work);
          }),
        });
      },
      clear: (work: string, tree: string) =>
        Effect.suspend(() => {
          calls.push(`clear ${work} ${tree}`);
          return given.clears?.(work) ?? Effect.succeed(work);
        }),
      ...(given.browses === true ? { view: () => Effect.succeed("") } : {}),
    },
  };
  return { steps, commands };
};
const devNode = (more: object = {}) => ({
  kind: "ai",
  id: "impl",
  executorId: "dev",
  workspace: "write_exclusive",
  portJsonSchemas: { done: SCHEMA },
  ...more,
});

describe("claudeExecutorLayer: the commands of an AI (stage 6 ②)", () => {
  /** What a run told its box and the desk, and what was asked of the desk, in order. */
  const ran = async (
    node: object,
    more: Partial<Case> = {},
    given: Parameters<typeof fakeCommands>[1] = {},
  ) => {
    const calls: Array<string> = [];
    const { steps, commands } = fakeCommands(calls, given);
    let spec: BoxSpec | undefined;
    let prompt = "";
    const got = await runCase({
      script: (box) =>
        Effect.gen(function* () {
          spec = box.spec;
          prompt = yield* box.stdin;
          yield* submits({ "out.txt": "done\n" })(box);
        }),
      ...more,
      request: { node, ...more.request },
      options: { commands, ...more.options },
    });
    return { ...got, desk: calls, steps, spec: spec!, prompt, specs: got.specs };
  };

  it("gives a named AI its commands, and ends and clears them before its work is taken", async () => {
    const got = await ran(devNode());
    const { outcome, inputTreeSha } = valueOf(got.exit) as {
      outcome: { _tag: string };
      inputTreeSha: string;
    };
    expect(outcome._tag).toBe("submitted");
    expect(got.steps).toEqual([
      {
        execId: EXEC,
        baseTreeSha: ENV.baseTreeSha,
        inputTreeSha,
        work: join(got.root, "work", execKey(EXEC)),
        writable: true,
        deadline: expect.any(Number),
        knownSecrets: [TOKEN, CAPABILITY],
      },
    ]);
    expect(got.desk).toEqual(["close", "clear"]);
    expect(got.prompt).toContain("`mcp__fck__run_command`");
    // The line of what is held: neither the login nor the capability, in the environment or argv.
    const seen = JSON.stringify([got.spec.env, got.spec.argv]);
    expect(seen).not.toContain(TOKEN);
    expect(seen).not.toContain(CAPABILITY);
  });

  it("lets one whose commands have a browser look at images, and no other", async () => {
    const tools = ({ spec }: { readonly spec: BoxSpec }) =>
      spec.argv[spec.argv.indexOf("--allowedTools") + 1]!.split(",").slice(-2);
    const got = await ran(devNode(), {}, { browses: true });
    expect(tools(got)).toEqual(["mcp__fck__run_command", "mcp__fck__view_image"]);
    expect(got.prompt).toContain("`mcp__fck__view_image`");
    expect(got.prompt).toContain("playwright-cli");
    const none = await ran(devNode({ executorId: "judge" }), {}, { browses: true });
    expect(tools(none)).not.toContain("mcp__fck__view_image");
    expect(none.prompt).not.toContain("view_image");
  });

  it("has one that only reads run them where nothing is kept", async () => {
    const got = await ran(devNode({ workspace: "readonly" }));
    expect(got.steps).toMatchObject([{ writable: false }]);
  });

  it.each([
    ["is not named", devNode({ executorId: "judge" })],
    ["may not read its work", devNode({ workspace: "empty" })],
  ])("gives none to an AI that %s: all is as without them", async (_, node) => {
    const got = await ran(node);
    expect(got.steps).toEqual([]);
    expect(got.desk).toEqual([]);
    expect(got.prompt).not.toContain("run_command");
    expect(got.spec.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    expect(got.spec.argv[0]).toBe("/opt/vendors/claude/bin/claude");
  });

  it("gives claude more turns for them, and the login and the capability in files", async () => {
    const turns = (argv: ReadonlyArray<string>) => argv[argv.indexOf("--max-turns") + 1];
    const files: Record<string, string> = {};
    const script: Script = (box) =>
      Effect.gen(function* () {
        const { HOME } = box.spec.env;
        for (const name of ["fck-login", "fck-capability"])
          files[name] = readFileSync(join(HOME!, ".claude", name), "utf8");
        yield* submits({})(box);
      });
    const got = await ran(devNode(), { script, options: { maxTurnsWithCommands: 60 } });
    const [{ argv }] = got.specs as [BoxSpec];
    expect(turns(argv)).toBe("60");
    expect(argv.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(argv[argv.indexOf("--allowedTools") + 1]).toBe(
      "Read,Edit,mcp__fck__submit_done,mcp__fck__run_command",
    );
    expect(files).toEqual({ "fck-login": TOKEN, "fck-capability": CAPABILITY });
    const same = await ran(devNode());
    expect(turns(same.spec.argv)).toBe("10");
    const none = await ran(devNode({ executorId: "judge" }), {
      options: { maxTurnsWithCommands: 60 },
    });
    expect(turns(none.spec.argv)).toBe("10");
  });

  const silent: Script = () => lingers;

  it("does not count the silence of an AI whose command runs, and counts it from its end", async () => {
    let asked = 0;
    // Busy for the first 20 looks, 50 ms apart: over three times the limit.
    const got = await ran(
      devNode(),
      { script: silent, options: { idleMs: 300 } },
      { busy: () => ++asked <= 20 },
    );
    expect(valueOf(got.exit)).toMatchObject({ outcome: { failure: "idle_stalled" } });
    expect(asked).toBeGreaterThan(24);
    expect(got.desk).toEqual(["close"]);
  });

  it("ends the step at its time though a command runs", async () => {
    const got = await ran(
      devNode(),
      { script: silent, request: { timeoutMs: 400 }, options: { idleMs: 60_000 } },
      { busy: () => true },
    );
    expect(valueOf(got.exit)).toMatchObject({ outcome: { failure: "timeout" } });
    expect(got.desk).toEqual(["close"]);
  });

  it("is a defect, and no work is taken, when they cannot be cleared", async () => {
    const got = await ran(
      devNode(),
      {},
      { clears: () => Effect.fail(new PartDefect({ reason: "stuck" })) },
    );
    expect(Exit.isFailure(got.exit) && JSON.stringify(got.exit.cause)).toContain("stuck");
  });

  /** As the desk does on a Mac: the work goes to another place, and what was written there last. */
  const moves = (work: string) =>
    Effect.sync(() => {
      renameSync(work, `${work}.taken`);
      writeFileSync(join(`${work}.taken`, "moved.txt"), "moved\n");
      // What a process a command left would still write where the work was.
      mkdirSync(work);
      writeFileSync(join(work, "late.txt"), "late\n");
      return `${work}.taken`;
    });

  it("takes the work from where it was cleared", async () => {
    const got = await ran(devNode(), {}, { clears: moves });
    const { files } = valueOf(got.exit) as { files: ReadonlyArray<{ path: string }> };
    expect(files.map(({ path }) => path)).toEqual(["moved.txt", "out.txt"]);
    const { commands } = fakeCommands([], { clears: moves });
    const sealed = await sealCase({ output: { answer: "ok" }, node: devNode(), commands });
    expect(valueOf(sealed.exit).files).toEqual([{ path: "moved.txt", content: "moved\n" }]);
  });

  it.each([true, false])(
    "seals the work a lost process had moved, whoever runs commands now (%s)",
    async (named) => {
      const { exit } = await sealCase({
        output: { answer: "ok" },
        node: devNode(),
        ...(named
          ? { commands: fakeCommands([], { clears: (w) => Effect.succeed(`${w}.taken`) }).commands }
          : {}),
        prepare: (work) => {
          writeFileSync(join(work, "out.txt"), "done\n");
          renameSync(work, `${work}.taken`);
        },
      });
      expect(valueOf(exit).files).toEqual([{ path: "out.txt", content: "done\n" }]);
    },
  );

  it("begins with no work of an earlier try, moved or not", async () => {
    const got = await ran(devNode(), {
      before: (root) => {
        const taken = join(root, "work", `${execKey(EXEC)}.taken`);
        mkdirSync(taken, { recursive: true });
        writeFileSync(join(taken, "old.txt"), "old\n");
      },
    });
    expect(readdirSync(join(got.root, "work"))).toEqual([execKey(EXEC)]);
  });

  it("clears the work a lost process left, of a named AI that writes alone", async () => {
    const cleared = async (node: object) => {
      const calls: Array<string> = [];
      const { commands } = fakeCommands(calls);
      const { exit } = await sealCase({ output: { answer: "ok" }, node, commands });
      expect(valueOf(exit).out).toHaveProperty("treeSha");
      return calls;
    };
    expect(await cleared(devNode())).toEqual([
      expect.stringMatching(new RegExp(`^clear .*/work/${execKey(EXEC)} [0-9a-f]{40}$`)),
    ]);
    expect(await cleared(devNode({ executorId: "judge" }))).toEqual([]);
    expect(await cleared(devNode({ workspace: "readonly" }))).toEqual([]);
  });
});

describe("claudeExecutorLayer: the resumed seal (3a-5)", () => {
  it("seals the work tree the box left, once leftover boxes are swept", async () => {
    const { exit, calls } = await sealCase({
      output: { answer: "ok" },
      prepare: (work) => writeFileSync(join(work, "out.txt"), "done\n"),
    });
    const { out, files } = valueOf(exit);
    expect(out).toEqual({
      treeSha: expect.stringMatching(/^[0-9a-f]{40}$/),
      tokens: 0,
      costUsd: 0,
    });
    expect(files).toEqual([{ path: "out.txt", content: "done\n" }]);
    expect(calls).toEqual(["sweep"]);
  });

  it("answers lease_lost when no work tree is left", async () => {
    const { exit, calls } = await sealCase({ output: { answer: "ok" }, noWork: true });
    expect(valueOf(exit).out).toEqual({ rejected: "lease_lost" });
    expect(calls).toEqual(["sweep"]);
  });

  it("refuses a work tree that holds the token as secret_detected", async () => {
    const { exit } = await sealCase({
      output: { answer: "ok" },
      prepare: (work) => writeFileSync(join(work, "leak.txt"), `x ${TOKEN}\n`),
    });
    expect(valueOf(exit).out).toEqual({
      rejected: "secret_detected",
      detail: "秘密らしいもの 1 件: leak.txt:1（anthropic-key・known-secret）",
    });
  });

  it("refuses a submitted value that holds the capability as secret_detected", async () => {
    const { exit } = await sealCase({ output: { answer: `cap ${CAPABILITY}` }, secrets: true });
    expect(valueOf(exit).out).toMatchObject({ rejected: "secret_detected" });
    expect(JSON.stringify(valueOf(exit).out)).not.toContain(CAPABILITY);
  });

  it("refuses a capability the box wrote, with no Secrets at hand (audit 3a-5 B3)", async () => {
    const { exit } = await sealCase({
      output: { answer: "ok" },
      prepare: (work) => writeFileSync(join(work, "cap.txt"), `fck_cap_${"z".repeat(43)}\n`),
    });
    expect(valueOf(exit).out).toEqual({
      rejected: "secret_detected",
      detail: "秘密らしいもの 1 件: cap.txt:1（fcktory-capability）",
    });
  });

  it("refuses another CLI's binding as a defect, before it sweeps (audit 3a-5 N3)", async () => {
    const { exit, calls } = await sealCase({ output: { answer: "ok" }, cli: "codex" });
    expect(JSON.stringify(exit)).toContain("the claude executor got a codex binding");
    expect(calls).toEqual([]);
  });

  it("asks the store before the work tree: not sealing is a defect even with no tree (audit 3a-5 N3)", async () => {
    const { exit } = await sealCase({ noWork: true });
    expect(JSON.stringify(exit)).toContain("not sealing (running)");
  });

  it("refuses a FIFO in the work tree as sandbox_violation", async () => {
    const { exit } = await sealCase({
      output: { answer: "ok" },
      prepare: (work) => execFileSync("mkfifo", [join(work, "pipe")]),
    });
    expect(valueOf(exit).out).toEqual({ rejected: "sandbox_violation" });
  });

  it("answers auth_required, scanning nothing, when the token cannot be read (review #1, #7)", async () => {
    // A defect would end the run as crash for good; a refusal lets its retry decide.
    const { exit } = await sealCase({ output: { answer: "ok" }, token: false });
    expect(valueOf(exit).out).toEqual({ rejected: "auth_required" });
  });

  it("fails as a defect for an execution the store does not hold as sealing", async () => {
    const { exit } = await sealCase({});
    expect(Exit.isFailure(exit)).toBe(true);
    expect(JSON.stringify(exit)).toContain("not sealing (running)");
  });
});

describe("a run whose output was not read to its end (M4-2e audit N1)", () => {
  const binding = { vendor: "openai", cli: "codex", accountId: "k", model: "m" };
  /** Each line is an activity, and "forbidden" a violation. */
  const judged = (): NonNullable<SealCase["others"]>[number] => {
    let violated = false;
    return {
      cli: "codex",
      authProfile: "subscription",
      violations: "stream",
      login: Effect.succeed({
        secrets: [],
        open: () =>
          Effect.succeed({
            argv: ["/opt/other"],
            env: {},
            mounts: [],
            allowHosts: [],
            input: (stdin) => stdin.close,
            onLine: (line) =>
              Effect.sync(() => {
                violated ||= line === "forbidden";
                return [{ _tag: "activity", toolKind: "other" }];
              }),
            violated: () => violated,
            onDropped: () => {
              violated = true;
            },
            onEnd: () => {},
            failure: () => "no_submit",
          }),
      }),
    };
  };
  const byStream = (request: Record<string, unknown> = {}) => ({
    request: { binding: { ...binding, authProfile: "subscription" }, ...request },
    options: { others: [judged()] },
  });
  const submitsThen =
    (rest: (box: Controls) => Effect.Effect<void>): Script =>
    (box) =>
      Effect.gen(function* () {
        yield* seal(EXEC, "done", { answer: "ok" });
        yield* rest(box);
        yield* box.end(0);
      });
  const breaks = submitsThen((box) => box.breakOutput);

  it("does not submit when the reading was cut before a violation", async () => {
    const { outcome } = await outcomeOf({
      ...byStream({ observe: () => Effect.sleep(20_000) }),
      script: submitsThen((box) => Effect.andThen(box.emit("fine"), box.emit("forbidden"))),
    });
    expect(outcome).toEqual({ _tag: "failed", failure: "lease_lost", tokens: 0, costUsd: 0 });
  }, 20_000);

  it("does not submit when stdout could not be read", async () => {
    const { outcome } = await outcomeOf({ ...byStream(), script: breaks });
    expect(outcome).toEqual({ _tag: "failed", failure: "lease_lost", tokens: 0, costUsd: 0 });
  });

  it("says the violation it did read before stdout failed", async () => {
    const { outcome } = await outcomeOf({
      ...byStream(),
      script: submitsThen((box) => Effect.andThen(box.emit("forbidden"), box.breakOutput)),
    });
    expect(outcome).toMatchObject({ _tag: "failed", failure: "sandbox_violation" });
  });

  it("says the violation of a box that ended before anyone read (M4-2g)", async () => {
    const { outcome } = await outcomeOf({
      ...byStream(),
      ended: 'console.log("forbidden");',
      script: submitsThen(() => Effect.void),
    });
    expect(outcome).toMatchObject({ _tag: "failed", failure: "sandbox_violation" });
  });

  it("submits when the output was read to its end", async () => {
    const { outcome } = await outcomeOf({
      ...byStream(),
      script: submitsThen((box) => box.emit("fine")),
    });
    expect(outcome).toMatchObject({ _tag: "submitted" });
  });

  it("submits claude's all the same: its output decides nothing of a submission", async () => {
    const { outcome } = await outcomeOf({ script: breaks });
    expect(outcome).toMatchObject({ _tag: "submitted" });
  });
});

describe("the resumed seal of a CLI whose violations only its stream tells (M4-2e)", () => {
  const streamed = (
    login: StreamJudged["login"] = Effect.succeed({
      secrets: [],
      open: () => Effect.die("a resumed seal opens nothing"),
    }),
  ): SealCase => ({
    cli: "codex",
    others: [{ cli: "codex", authProfile: "subscription", violations: "stream", login }],
  });

  it("refuses a clean work tree as lease_lost, once leftover boxes are swept", async () => {
    // Whether the lost process had read a violation is not known: the store has none of it.
    const { exit, calls } = await sealCase({
      ...streamed(),
      output: { answer: "ok" },
      prepare: (work) => writeFileSync(join(work, "out.txt"), "done\n"),
    });
    expect(valueOf(exit).out).toEqual({ rejected: "lease_lost" });
    expect(calls).toEqual(["sweep"]);
  });

  it("asks for no login first: there is nothing to scan", async () => {
    const { exit } = await sealCase({
      ...streamed(Effect.die("a login was asked for")),
      output: { answer: "ok" },
    });
    expect(valueOf(exit).out).toEqual({ rejected: "lease_lost" });
  });

  it("is still a defect for an execution the store does not hold as sealing", async () => {
    const { exit } = await sealCase(streamed());
    expect(JSON.stringify(exit)).toContain("not sealing (running)");
  });
});

describe("the secrets between the box executor and its adapters (M4-2a audit N1)", () => {
  // No rule of the scan knows this form: only the login's own list finds it.
  const LOGIN_SECRET = "opaque-login-value-".repeat(3);
  const others: NonNullable<SealCase["others"]> = [
    {
      cli: "codex",
      authProfile: "subscription",
      violations: "none",
      login: Effect.succeed({
        secrets: [LOGIN_SECRET],
        open: () =>
          Effect.succeed({
            argv: ["/opt/other"],
            env: {},
            mounts: [],
            allowHosts: [],
            input: (stdin) => stdin.close,
            onLine: () => Effect.succeed([]),
            failure: () => "crash",
          }),
      }),
    },
  ];

  it("refuses a run's work that holds the adapter's login secret", async () => {
    const { outcome } = await outcomeOf({
      options: { others },
      request: {
        binding: {
          vendor: "openai",
          cli: "codex",
          accountId: "k",
          model: "m",
          authProfile: "subscription",
        },
      },
      script: submits({ "leak.txt": `x ${LOGIN_SECRET}\n` }),
    });
    expect(outcome).toMatchObject({ _tag: "failed", failure: "secret_detected" });
  });

  it("refuses a resumed seal's work that holds the adapter's login secret", async () => {
    const { exit } = await sealCase({
      others,
      cli: "codex",
      output: { answer: "ok" },
      prepare: (work) => writeFileSync(join(work, "leak.txt"), `x ${LOGIN_SECRET}\n`),
    });
    expect(valueOf(exit).out).toEqual({
      rejected: "secret_detected",
      detail: "秘密らしいもの 1 件: leak.txt:1（known-secret）",
    });
  });

  it("keeps the capability out of what claude's stdout makes it observe", async () => {
    const { observed } = await outcomeOf({
      script: (box) =>
        Effect.gen(function* () {
          yield* box.stdin;
          yield* box.emit({
            type: "assistant",
            message: {
              id: "m1",
              content: [
                { type: "tool_use", name: "Edit", input: { file_path: `/work/${CAPABILITY}` } },
              ],
            },
          });
          yield* box.end(0);
        }),
    });
    expect(observed).toEqual([{ _tag: "activity", toolKind: "edit", gist80: "/work/…" }]);
  });
});

describe("the second search of what a box made (#34)", () => {
  const broken = () =>
    Effect.fail(new SandboxError({ kind: "LaunchFailed", message: "no search" }));

  it("refuses the tree of a submission it finds a secret in", async () => {
    const { outcome } = await outcomeOf({
      options: { findsSecrets: () => Effect.succeed(true) },
      script: submits({ "a.txt": "plain\n" }),
    });
    expect(outcome).toEqual({
      _tag: "failed",
      failure: "secret_detected",
      detail:
        "秘密らしいもの 3 件: （名前を出せないファイル）（gitleaks）、ファイル名（gitleaks）、報告の文章（gitleaks）",
      tokens: 0,
      costUsd: 0,
    });
    const { exit } = await sealCase({
      output: { answer: "ok" },
      findsSecrets: () => Effect.succeed(true),
    });
    expect(valueOf(exit).out).toEqual({
      rejected: "secret_detected",
      detail: "秘密らしいもの 2 件: ファイル名（gitleaks）、報告の文章（gitleaks）",
    });
  });

  it("accepts no tree it could not search", async () => {
    const run = await runCase({
      options: { findsSecrets: broken },
      script: submits({ "a.txt": "plain\n" }),
    });
    const sealed = await sealCase({ output: { answer: "ok" }, findsSecrets: broken });
    for (const exit of [run.exit, sealed.exit] as ReadonlyArray<Exit.Exit<unknown, unknown>>) {
      expect(Exit.isFailure(exit)).toBe(true);
      expect(JSON.stringify(exit)).toContain("PartDefect");
      expect(JSON.stringify(exit)).toContain("scan: no search");
    }
  });

  it("is given each changed file's own bytes, the paths and the submitted value", async () => {
    const texts: Array<Buffer> = [];
    const bytes = Buffer.from([0x00, 0xff, 0xe3, 0x81, 0x82, 0x0a, 0x80]);
    const { exit } = await sealCase({
      output: { answer: 'a "quoted" word' },
      findsSecrets: (given) =>
        Effect.sync(() => {
          for (const text of given) texts.push(Buffer.from(text));
          return false;
        }),
      prepare: (work) => {
        writeFileSync(join(work, "あ.bin"), bytes);
        rmSync(join(work, "README.md"));
      },
    });
    expect(valueOf(exit).out).toHaveProperty("treeSha");
    expect(texts[0]).toEqual(bytes);
    const rest = texts.slice(1).map((text) => text.toString("utf8"));
    expect(rest.join("\n").split("\n")).toEqual([
      "あ.bin",
      "README.md",
      '{"answer":"a \\"quoted\\" word"}',
      "answer",
      'a "quoted" word',
    ]);
  });

  it("is asked of the names alone that are to be told once our own rules refuse", async () => {
    const asked: Array<string> = [];
    const findsSecrets = (texts: Iterable<Uint8Array>) =>
      Effect.sync(() => {
        asked.push(Buffer.concat([...texts]).toString("utf8"));
        return false;
      });
    const { outcome } = await outcomeOf({
      options: { findsSecrets },
      script: submits({ "leak.txt": `x ${TOKEN}\n` }),
    });
    expect(outcome).toMatchObject({ failure: "secret_detected" });
    expect(asked).toEqual(["leak.txt\nleak.txt\nleak.txt"]);
  });
});

describe("what the factory writes into the tree of an AI's work (#52)", () => {
  const BASE = ENV.baseTreeSha;

  /** Seals through both ways a submission is taken, with a settle over the case's own store. */
  const bothWays = async (
    files: Readonly<Record<string, string>>,
    settle: NonNullable<SealCase["settle"]>,
    findsSecrets?: SealCase["findsSecrets"],
  ) => {
    const more = findsSecrets === undefined ? {} : { findsSecrets };
    const run = await outcomeOf({ options: { settle, ...more }, script: submits(files) });
    const { exit } = await sealCase({
      output: { answer: "ok" },
      settle,
      ...more,
      prepare: (work) => {
        for (const [path, text] of Object.entries(files)) writeFileSync(join(work, path), text);
      },
    });
    return [run.outcome, valueOf(exit).out];
  };

  it("seals the tree settle gives back, made of the run's base and what the AI left", async () => {
    const asked: Array<ReadonlyArray<string>> = [];
    const taken = await bothWays({ "a.txt": "a\n" }, (base, tree) =>
      Effect.sync(() => {
        asked.push([base, tree]);
        return EMPTY_TREE;
      }),
    );
    expect(asked).toEqual([
      [BASE, expect.stringMatching(/^[0-9a-f]{40}$/)],
      [BASE, expect.stringMatching(/^[0-9a-f]{40}$/)],
    ]);
    for (const answer of taken) expect(answer).toMatchObject({ treeSha: EMPTY_TREE });
  });

  it("tells settle whose work it is, and asks it of a tree nobody changed only where it says so", async () => {
    const asked: Array<unknown> = [];
    const settle: NonNullable<SealCase["settle"]> = (_, tree, step) =>
      Effect.gen(function* () {
        asked.push([step.nodeId, step.observe !== undefined]);
        yield* (
          step.observe?.({ _tag: "activity", toolKind: "edit", gist80: "fixed" }) ?? Effect.void
        );
        return tree;
      });
    const ran = await outcomeOf({ options: { settle }, script: submits({ "a.txt": "a\n" }) });
    expect(ran.observed).toContainEqual({ _tag: "activity", toolKind: "edit", gist80: "fixed" });
    await sealCase({
      output: { answer: "ok" },
      settle,
      prepare: (work) => writeFileSync(join(work, "a.txt"), "a"),
    });
    expect(asked.splice(0)).toEqual([
      ["impl", true],
      ["impl", false],
    ]);
    const settlesUnchanged = (nodeId: string) => nodeId === "impl";
    await outcomeOf({ options: { settle }, script: submits({}) });
    await sealCase({ output: { answer: "ok" }, settle });
    expect(asked).toEqual([]);
    await outcomeOf({ options: { settle, settlesUnchanged }, script: submits({}) });
    await sealCase({ output: { answer: "ok" }, settle, settlesUnchanged });
    expect(asked).toHaveLength(2);
  });

  it("lets settle ask whether a tree would be refused, and no secret into what it tells", async () => {
    const seen: Array<boolean> = [];
    let isFound = false;
    const settle: NonNullable<SealCase["settle"]> = (_, tree, step) =>
      Effect.gen(function* () {
        seen.push(yield* step.refuses(tree));
        isFound = true;
        seen.push(yield* step.refuses(tree));
        isFound = false;
        yield* (
          step.observe?.({ _tag: "activity", toolKind: "edit", gist80: `x ${TOKEN}` }) ??
          Effect.void
        );
        return tree;
      });
    const findsSecrets = () => Effect.sync(() => isFound);
    const { observed } = await outcomeOf({
      options: { settle, findsSecrets },
      script: submits({ "a.txt": "a\n" }),
    });
    expect(seen).toEqual([false, true]);
    expect(observed).toContainEqual({ _tag: "activity", toolKind: "edit", gist80: "x …" });
    expect(JSON.stringify(observed)).not.toContain(TOKEN);
  });

  it("settles the tree of a frozen box once the box is gone, and takes nothing it wrote since", async () => {
    const order: Array<string> = [];
    let work = "";
    const { files, calls } = await outcomeOf({
      options: {
        settle: (_, tree) => Effect.sync(() => (order.push("settle"), tree)),
      },
      onTerminate: Effect.sync(() => {
        order.push("end");
        writeFileSync(join(work, "a.txt"), "late");
      }),
      script: (box) =>
        Effect.gen(function* () {
          ({ work } = box);
          yield* box.stdin;
          writeFileSync(join(work, "a.txt"), "a");
          yield* seal(EXEC, "done", { answer: "ok" });
          yield* lingers;
        }),
    });
    expect(calls.slice(1)).toEqual(["freeze", "thaw", "terminate 100"]);
    expect(order).toEqual(["end", "settle"]);
    expect(files).toEqual([{ path: "a.txt", content: "a" }]);
  });

  it("asks for nothing where a secret is in the tree: the names in it go to a registry", async () => {
    let asked = 0;
    const settle = (_: string, tree: string) => Effect.sync(() => ((asked += 1), tree));
    const [run, sealed] = await bothWays({ "package.json": `{"x":"${TOKEN}"}` }, settle);
    expect(run).toMatchObject({ failure: "secret_detected" });
    expect(sealed).toMatchObject({ rejected: "secret_detected" });
    expect(asked).toBe(0);
  });

  it("searches the tree settle gives back as well", async () => {
    let settled = false;
    const [run, sealed] = await bothWays(
      { "a.txt": "a\n" },
      () => Effect.sync(() => ((settled = true), EMPTY_TREE)),
      () =>
        Effect.sync(() => {
          const found = settled;
          settled = false;
          return found;
        }),
    );
    expect(run).toMatchObject({ failure: "secret_detected" });
    expect(sealed).toMatchObject({ rejected: "secret_detected" });
  });

  it("seals nothing where it cannot be written", async () => {
    const settle = () => Effect.fail(new PartDefect({ reason: "no registry" }));
    const { exit } = await sealCase({
      output: { answer: "ok" },
      settle,
      prepare: (work) => writeFileSync(join(work, "a.txt"), "a"),
    });
    expect(JSON.stringify(exit)).toContain("no registry");
  });
});
