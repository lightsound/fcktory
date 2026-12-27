import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Result } from "effect";
import { drive } from "../../src/engine/drive.ts";
import {
  AiExecutor,
  BrokerHost,
  GateDesk,
  MapSource,
  Secrets,
  Shipper,
  ToolRunner,
} from "../../src/engine/services.ts";
import { simulatePipeline } from "../../src/engine/simulate.ts";
import { startRun } from "../../src/engine/start.ts";
import { doctor } from "../../src/ir/doctor.ts";
import { compileGraph, step } from "../../src/ir/dsl.ts";
import type { Flow } from "../../src/ir/types.ts";
import { append, type Bells, readRunEvents } from "../../src/store/events.ts";
import { openExecution, rejectSubmission, seal } from "../../src/store/executions.ts";
import { ReadSql, type WriteSql } from "../../src/store/sql.ts";
import { instructionsFor } from "../support/created.ts";
import { instrument, withStore } from "../support/harness.ts";
import { customAi, customTool, NON_ANTHROPIC_CAST } from "../support/sim-plans.ts";

/*
 * Fixed regressions for the first Codex audit of the contract commit (2026-12-20, ledger
 * 2026-12-19-w0b §20): the safety findings B1, B3, B4, B5 and B6.
 */

type Store = WriteSql | ReadSql | Bells;
const irOf = (flow: Flow) => Effect.runPromise(compileGraph(flow));
const POLICY = { visibility: "private" as const };
/** The simulator's environment, so a live run can share its proof_cache keys. */
const SIM_ENV = { baseTreeSha: "base-tree-0", toolchainDigest: "vp-1.10.0", depsDigest: "deps-v1" };

const refusal = (r: Result.Result<unknown, { readonly reason: string }>) =>
  Result.isFailure(r) ? r.failure.reason : "ran";

/** Parts that die if called, with the given ones over them. */
const partsWith = (over: {
  readonly ai?: AiExecutor["Service"];
  readonly tool?: ToolRunner["Service"];
}) =>
  Layer.mergeAll(
    Layer.succeed(
      AiExecutor,
      over.ai ?? { run: () => Effect.die("not called"), seal: () => Effect.die("not called") },
    ),
    Layer.succeed(
      ToolRunner,
      over.tool ?? {
        check: () => Effect.die("not called"),
        fingerprint: Effect.succeed({
          toolchainDigest: SIM_ENV.toolchainDigest,
          depsDigest: SIM_ENV.depsDigest,
        }),
      },
    ),
    Layer.succeed(GateDesk, { present: () => Effect.die("not called") }),
    Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
    Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
    Layer.succeed(BrokerHost, {
      open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
    }),
    Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
  );

const typesOf = (runId: string) =>
  Effect.map(Effect.orDie(readRunEvents(runId, 0)), (all) => all.map((e) => e.type));

describe("B1: the simulator never drives a live run, and its proofs stay its own", () => {
  it("refuses a live run without writing, and a live run does not reuse a simulated pass", async () => {
    const graph = await irOf(step(customTool("t", "ct")));
    const out = await withStore(
      Effect.gen(function* () {
        const live = {
          runId: "r",
          graph,
          cast: {},
          policy: POLICY,
          mode: "live" as const,
          env: SIM_ENV,
        };
        yield* startRun(live);
        const before = yield* typesOf("r");
        const reason = refusal(
          yield* Effect.result(
            simulatePipeline({ runId: "r", pipeline: step(customTool("t", "ct")), cast: {} }),
          ),
        );
        const after = yield* typesOf("r");
        // A simulated pass of the same check, environment and tree.
        yield* simulatePipeline({ runId: "s", pipeline: step(customTool("t", "ct")), cast: {} });
        let checks = 0;
        yield* startRun({ ...live, runId: "l" });
        yield* Effect.exit(
          drive("l", "live").pipe(
            Effect.provide(
              partsWith({
                tool: {
                  check: () =>
                    Effect.sync(() => {
                      checks += 1;
                      return { _tag: "exited" as const, port: "fail" };
                    }),
                  fingerprint: Effect.succeed({
                    toolchainDigest: SIM_ENV.toolchainDigest,
                    depsDigest: SIM_ENV.depsDigest,
                  }),
                },
              }),
            ),
          ),
        );
        return { before, after, reason, checks, end: (yield* typesOf("l")).at(-1) };
      }),
    );
    expect(out.reason).toBe("run 'r' was started live, not simulate");
    expect(out.after).toEqual(out.before);
    expect(out.checks).toBe(1);
    expect(out.end).toBe("run.failed");
  });
});

describe("B3: a seal between the restart's fold and its lease_lost write wins", () => {
  it("finishes the seal instead of crashing", async () => {
    const graph = await irOf(step(customAi("x", "@codex_dev")));
    const types = await withStore(
      Effect.gen(function* () {
        yield* startRun({
          runId: "r",
          graph,
          cast: NON_ANTHROPIC_CAST,
          policy: POLICY,
          mode: "live",
          env: SIM_ENV,
          instructions: instructionsFor(graph),
        });
        const ids = { scope: [], nodeId: "x", execId: "r:x1:x", attempt: 1 };
        yield* Effect.orDie(
          append("r", [
            { type: "node.queued", ...ids, data: {} },
            { type: "node.started", ...ids, data: {} },
          ]),
        );
        yield* Effect.orDie(
          openExecution({
            execId: "r:x1:x",
            runId: "r",
            nodeId: "x",
            scope: [],
            ports: { done: { type: "object" } },
            maxSchemaFailures: 2,
            expiresAt: 10_000,
          }),
        );
        const store = yield* Effect.context<Store>();
        let sealed = false;
        // The submission lands right after the restart folded the log (its last, empty page).
        const { context } = instrument(ReadSql, yield* ReadSql, (sql, rows) =>
          !sealed && sql.includes("FROM events") && Array.isArray(rows) && rows.length === 0
            ? Effect.suspend(() => {
                sealed = true;
                return seal("r:x1:x", "done", { ok: true }).pipe(
                  Effect.provide(store),
                  Effect.orDie,
                  Effect.asVoid,
                );
              })
            : Effect.void,
        );
        yield* Effect.exit(
          drive("r", "live").pipe(
            Effect.provide(
              partsWith({
                ai: {
                  run: () => Effect.die("not called"),
                  seal: () => Effect.succeed({ treeSha: "t1", tokens: 1, costUsd: 0 }),
                },
              }),
            ),
            Effect.provide(context),
          ),
        );
        return yield* typesOf("r");
      }),
    );
    expect(types.filter((t) => t === "node.failed")).toEqual([]);
    expect(types.at(-1)).toBe("run.completed");
  });
});

describe("B4: a failure is written only for the running attempt it belongs to", () => {
  it("refuses a timeout after the broker failed the attempt with schema_unmet", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        const graph = yield* Effect.orDie(compileGraph(step(customAi("x", "@codex_dev"))));
        yield* startRun({
          runId: "r",
          graph,
          cast: NON_ANTHROPIC_CAST,
          policy: POLICY,
          mode: "live",
          env: SIM_ENV,
          instructions: instructionsFor(graph),
        });
        const ids = { scope: [], nodeId: "x", execId: "r:x1:x", attempt: 1 };
        yield* Effect.orDie(
          append("r", [
            { type: "node.queued", ...ids, data: {} },
            { type: "node.started", ...ids, data: {} },
          ]),
        );
        yield* Effect.orDie(
          openExecution({
            execId: "r:x1:x",
            runId: "r",
            nodeId: "x",
            scope: [],
            ports: { done: { type: "object" } },
            maxSchemaFailures: 1,
            expiresAt: 10_000,
          }),
        );
        yield* Effect.orDie(rejectSubmission("r:x1:x", ["bad"]));
        const late = yield* Effect.result(
          append("r", [{ type: "node.failed", ...ids, data: { failure: "timeout" } }]),
        );
        return Result.isFailure(late) ? (late.failure as { _tag: string })._tag : "accepted";
      }),
    );
    expect(out).toBe("NodeNotRunning");
  });
});

describe("B5: a run checks on the toolchain it recorded", () => {
  it("refuses to drive when the runner's fingerprint is not the record's", async () => {
    const graph = await irOf(step(customTool("t", "ct")));
    const out = await withStore(
      Effect.gen(function* () {
        yield* startRun({
          runId: "r",
          graph,
          cast: {},
          policy: POLICY,
          mode: "live",
          env: SIM_ENV,
          instructions: instructionsFor(graph),
        });
        const before = yield* typesOf("r");
        let checks = 0;
        const reason = refusal(
          yield* Effect.result(
            drive("r", "live").pipe(
              Effect.provide(
                partsWith({
                  tool: {
                    check: () =>
                      Effect.sync(() => {
                        checks += 1;
                        return { _tag: "exited" as const, port: "pass" };
                      }),
                    fingerprint: Effect.succeed({
                      toolchainDigest: "other",
                      depsDigest: "deps-v1",
                    }),
                  },
                }),
              ),
            ),
          ),
        );
        return { reason, checks, same: (yield* typesOf("r")).length === before.length };
      }),
    );
    expect(out).toEqual({
      reason:
        "run 'r' recorded toolchain vp-1.10.0 and deps deps-v1, the runner has other and deps-v1",
      checks: 0,
      same: true,
    });
  });
});

describe("B6: a run drives what it recorded, not what its caller holds", () => {
  it("ignores changes to the caller's objects after the start", async () => {
    const graph = await irOf(step(customTool("t", "ct")));
    const seen = await withStore(
      Effect.gen(function* () {
        const env = { ...SIM_ENV };
        const mutable = JSON.parse(JSON.stringify(graph));
        yield* startRun({
          runId: "r",
          graph: mutable,
          cast: {},
          policy: POLICY,
          mode: "live",
          env,
        });
        env.baseTreeSha = "changed";
        mutable.nodes.t.command[0] = "true";
        const seen: Array<unknown> = [];
        yield* drive("r", "live").pipe(
          Effect.provide(
            partsWith({
              tool: {
                check: ({ node, treeSha }) =>
                  Effect.sync(() => {
                    seen.push({ command: node.command, treeSha });
                    return { _tag: "exited" as const, port: "pass" };
                  }),
                fingerprint: Effect.succeed({
                  toolchainDigest: SIM_ENV.toolchainDigest,
                  depsDigest: SIM_ENV.depsDigest,
                }),
              },
            }),
          ),
        );
        return seen;
      }),
    );
    expect(seen).toEqual([{ command: ["check", "spec-ct"], treeSha: "base-tree-0" }]);
  });
});

describe("B7: a malformed check spec from JSON is refused, not a crash", () => {
  it("fails compileGraph with MALFORMED_CHECK_SPEC", async () => {
    const base = customTool("t", "ct") as Record<string, unknown>;
    for (const over of [
      { covers: 42 },
      { covers: ["lint", 1] },
      { command: "check" },
      { command: [] },
      { command: ["check", 2] },
      { exitCodePortMap: { "0": 1 } },
      { checkId: 5 },
    ]) {
      const exit = await Effect.runPromiseExit(compileGraph(step({ ...base, ...over } as never)));
      expect(
        exit._tag === "Failure" && exit.cause.reasons[0]?._tag === "Fail"
          ? (exit.cause.reasons[0].error as { code: string }).code
          : JSON.stringify(exit),
      ).toBe("MALFORMED_CHECK_SPEC");
    }
  });
});

describe("B2: a resumed simulation runs what the run recorded, nothing else", () => {
  it("refuses another graph, cast or policy for a recorded run", async () => {
    const reasons = await withStore(
      Effect.gen(function* () {
        const tool = step(customTool("t", "ct"));
        yield* simulatePipeline({ runId: "r", pipeline: tool, cast: {}, policy: POLICY });
        const again = (options: Parameters<typeof simulatePipeline>[0]) =>
          Effect.map(Effect.result(simulatePipeline({ runId: "r", ...options })), refusal);
        return [
          yield* again({ pipeline: step(customTool("u", "cu")), cast: {}, policy: POLICY }),
          yield* again({ pipeline: tool, cast: NON_ANTHROPIC_CAST, policy: POLICY }),
          yield* again({ pipeline: tool, cast: {}, policy: { ...POLICY, requireZdr: true } }),
        ];
      }),
    );
    expect(reasons).toEqual([
      "run 'r' was started on another graph",
      "run 'r' was started with another cast",
      "run 'r' was started under another policy",
    ]);
  });
});

describe("W0c R2-N1: every run id D15 allows works end to end", () => {
  it("runs ids of 100, 101 and 128 characters and refuses 129", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        const results: Array<string> = [];
        for (const n of [100, 101, 128, 129]) {
          const run = yield* Effect.result(
            simulatePipeline({
              runId: "a".repeat(n),
              pipeline: step(customTool("t", "ct")),
              cast: {},
              policy: POLICY,
            }),
          );
          results.push(Result.isSuccess(run) ? run.success.finalStatus : run.failure.reason);
        }
        return results;
      }),
    );
    expect(out).toEqual([
      "completed",
      "completed",
      "completed",
      `invalid run id '${"a".repeat(129)}'`,
    ]);
  });
});

describe("B6: the entry dies on a store failure other than an existing run", () => {
  it("does not call a malformed record an existing run", async () => {
    const graph = await irOf(step(customTool("t", "ct")));
    const exit = await withStore(
      Effect.exit(
        startRun({
          runId: "r",
          graph,
          cast: {},
          policy: POLICY,
          mode: "live",
          env: { ...SIM_ENV, baseTreeSha: 1 as never },
        }),
      ),
    );
    expect(exit._tag === "Failure" && exit.cause.reasons[0]?._tag).toBe("Die");
  });
});

describe("round two R2-B1: an id that SQLite cannot keep is refused before the run", () => {
  it("refuses a lone surrogate in a node id, and takes a surrogate pair", async () => {
    const codeOf = async (id: string) => {
      const exit = await Effect.runPromiseExit(compileGraph(step(customAi(id, "@codex_dev"))));
      return exit._tag === "Failure" && exit.cause.reasons[0]?._tag === "Fail"
        ? (exit.cause.reasons[0].error as { code: string }).code
        : exit._tag;
    };
    expect(await codeOf("x\ud800")).toBe("MALFORMED_ID");
    expect(await codeOf("x\u{1F600}")).toBe("Success");
    expect(await codeOf("x")).toBe("Success");
  });

  it("refuses a hand-built graph whose node id is not well formed", async () => {
    const ir = await irOf(step(customTool("t", "ct")));
    const bad = {
      ...ir,
      entryNodeIds: ["t\udc00"],
      nodes: { "t\udc00": { ...ir.nodes["t"]!, id: "t\udc00" } },
    };
    const codes = doctor(bad as never, {}, POLICY).map((d) => d.code);
    expect(codes).toContain("MALFORMED_GRAPH_IR");
  });
});

describe("round two R2-B3: an unset option of the cast is no difference", () => {
  it("resumes a simulation whose cast spells an unset option out", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        const binding = NON_ANTHROPIC_CAST["@codex_dev"]!;
        const spelled = { "@codex_dev": { ...binding, effort: undefined, fallback: undefined } };
        const pipeline = step(customAi("x", "@codex_dev"));
        yield* simulatePipeline({ runId: "r", pipeline, cast: spelled, policy: POLICY });
        const again = yield* Effect.result(
          simulatePipeline({ runId: "r", pipeline, cast: spelled, policy: POLICY }),
        );
        const other = yield* Effect.result(
          simulatePipeline({
            runId: "r",
            pipeline,
            cast: { "@codex_dev": { ...binding, model: "another" } },
            policy: POLICY,
          }),
        );
        return [refusal(again), refusal(other)];
      }),
    );
    expect(out).toEqual(["ran", "run 'r' was started with another cast"]);
  });
});

describe("round two R2-N3: the compiler wants a non-empty map of exit codes", () => {
  it("refuses an array or an empty object", async () => {
    for (const exitCodePortMap of [["pass"], {}]) {
      const exit = await Effect.runPromiseExit(
        compileGraph(step({ ...(customTool("t", "ct") as object), exitCodePortMap } as never)),
      );
      expect(
        exit._tag === "Failure" && exit.cause.reasons[0]?._tag === "Fail"
          ? (exit.cause.reasons[0].error as { code: string }).code
          : exit._tag,
      ).toBe("MALFORMED_CHECK_SPEC");
    }
  });
});
