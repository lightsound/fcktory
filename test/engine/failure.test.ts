import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Result } from "effect";
import { drive } from "../../src/engine/drive.ts";
import { planOf, preparePlan } from "../../src/engine/plan.ts";
import {
  AiExecutor,
  BrokerHost,
  GateDesk,
  MapSource,
  Secrets,
  Shipper,
  PartDefect,
  ToolRunner,
} from "../../src/engine/services.ts";
import { simulatePipeline } from "../../src/engine/simulate.ts";
import { doctor } from "../../src/ir/doctor.ts";
import { compileGraph, loop, map, on, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import type { Flow, GraphIR, StepDef } from "../../src/ir/types.ts";
import { append, type Bells, readRunEvents } from "../../src/store/events.ts";
import type { ReadSql, WriteSql } from "../../src/store/sql.ts";
import { ENV, tool } from "../support/hand-log.ts";
import { withStore } from "../support/harness.ts";
import { resumeInput } from "../support/plan-runs.ts";
import { customAi, customTool, NON_ANTHROPIC_CAST, STRICT_OBJ } from "../support/sim-plans.ts";
import { startFor } from "../support/created.ts";

/*
 * W0c stage 8 fixed cases (docs/design/m2-w0c-engine.md §3-6, §4-4, §8 D3, D15, D16;
 * ledger B-B12, B-N3, W0c-R2): rules checked before a run, retries, and how a part's
 * defect ends a run.
 */

const irOf = (flow: Flow) => Effect.runPromise(compileGraph(flow));

type ToolDef = Extract<StepDef, { readonly kind: "tool" }>;

/** A check with D3's ports only. */
const check = (
  id: string,
  exitCodePortMap: Readonly<Record<string, string>> = { "0": "pass", "1": "fail" },
  checkId = `chk-${id}`,
): StepDef => ({ ...(tool(id, checkId) as ToolDef), exitCodePortMap });

/** doctor's diagnostics of a graph with no AI, as [code, nodeId]. */
const codes = (ir: GraphIR) =>
  doctor(ir, {}, { visibility: "private" }).map((d) => [d.code, d.nodeId]);

describe("preparePlan", () => {
  it("refuses a tool port other than pass, fail and inconclusive (D3)", async () => {
    const ir = await irOf(step(check("t", { "0": "pass", "2": "ok_custom" })));
    // m2-contract §8: D3 is doctor's now.
    expect(codes(ir)).toEqual([["INVALID_TOOL_PORT", "t"]]);
  });

  it("refuses an edge out of inconclusive (D3, B-B12)", async () => {
    const ir = await irOf(
      on(step(check("t", { "0": "pass", "2": "inconclusive" })), {
        inconclusive: step(check("h")),
      }),
    );
    expect(codes(ir)).toEqual([["INVALID_TOOL_PORT", "t"]]);
  });

  it("refuses a live map over anything but the changed files, wherever it is (D19, M4-1b-4)", async () => {
    const withPar = await irOf(
      par({ a: step(check("a")), b: step(check("b")) }, { id: "P", join: "all" }),
    );
    const withMap = await irOf(
      map({ sourceId: "s" }, step(check("t")), { id: "M", keySelectorId: "k", maxItems: 2 }),
    );
    const items = { id: "M", keySelectorId: "k", maxItems: 2 };
    const inPar = await irOf(
      par(
        { a: step(check("a")), b: map({ sourceId: "s" }, step(check("b")), items) },
        { join: "all" },
      ),
    );
    const around = await irOf(
      map(
        { sourceId: "s" },
        par({ a: step(check("a")), b: step(check("b")) }, { id: "A", join: "all" }),
        items,
      ),
    );
    const shadowed = await irOf(seq(step(check("a")), shadow(step(check("s"))), step(check("b"))));
    const over = (sourceId: string, keySelectorId: string) =>
      irOf(map({ sourceId }, step(check("t")), { ...items, keySelectorId }));
    for (const ir of [
      withMap,
      inPar,
      around,
      await over("changed_files", "k"),
      await over("s", "path"),
    ]) {
      expect(preparePlan(ir, "p", ENV, "live")).toEqual({
        rule: "LIVE_UNSUPPORTED_MAP_SOURCE",
        nodeId: "M",
      });
      expect(preparePlan(ir, "p", ENV, "simulate")).toEqual(planOf(ir, "p", ENV));
    }
    const changed = await over("changed_files", "path");
    expect(preparePlan(changed, "p", ENV, "live")).toEqual(planOf(changed, "p", ENV, "live"));
    for (const ir of [withPar, shadowed]) {
      expect(preparePlan(ir, "p", ENV, "live")).toEqual(planOf(ir, "p", ENV, "live"));
    }
    const plain = await irOf(seq(step(check("a")), step(check("b"))));
    expect(preparePlan(plain, "p", ENV, "live")).toEqual(planOf(plain, "p", ENV, "live"));
  });

  it("refuses a live ship whose required check runs in a map alone: an item's pass proves no tree", async () => {
    const each = (id: string) =>
      map({ sourceId: "changed_files" }, step(check(id, undefined, "c")), {
        id: "M",
        keySelectorId: "path",
        maxItems: 2,
      });
    const ship = step({
      kind: "ship",
      id: "out",
      label: "out",
      station: "shipping_dock",
      action: "create_pr",
      capabilities: ["github_ship"],
      requiredChecks: ["c"],
      portJsonSchemas: { shipped: STRICT_OBJ, conflict: STRICT_OBJ, blocked: STRICT_OBJ },
    });
    const alone = await irOf(seq(each("t"), ship));
    expect(preparePlan(alone, "p", ENV, "live")).toEqual({
      rule: "LIVE_REQUIRED_CHECK_IN_MAP",
      nodeId: "out",
    });
    expect(preparePlan(alone, "p", ENV, "simulate")).toEqual(planOf(alone, "p", ENV));
    // The same check outside a map proves nothing in a shadow, after the ship, or on an arm that
    // does not lead there: each of these would end blocked too (audit N1).
    const whole = (id: string) => step(check(id, undefined, "c"));
    const again = loop(
      { id: "L", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 2 },
      seq(each("t"), shadow(whole("s")), step(check("q"))),
      { repeatOn: ["fail"] },
    );
    for (const flow of [
      seq(par({ m: each("t"), s: shadow(whole("s")) }, { id: "P", join: "all" }), ship),
      seq(again, ship),
      seq(each("t"), on(ship, { shipped: whole("s") })),
      seq(each("t"), on(step(check("q")), { pass: ship, fail: whole("s") })),
    ]) {
      const ir = await irOf(flow);
      expect(preparePlan(ir, "p", ENV, "live")).toEqual({
        rule: "LIVE_REQUIRED_CHECK_IN_MAP",
        nodeId: "out",
      });
      expect(preparePlan(ir, "p", ENV, "simulate")).toEqual(planOf(ir, "p", ENV));
    }
    // Sure to have passed before the ship, whatever else is around it.
    for (const flow of [
      seq(each("t"), whole("w"), ship),
      seq(par({ m: each("t"), w: whole("w") }, { id: "P", join: "all" }), ship),
      seq(whole("w"), each("t"), shadow(whole("s")), ship),
    ]) {
      const ir = await irOf(flow);
      expect(preparePlan(ir, "p", ENV, "live")).toEqual(planOf(ir, "p", ENV, "live"));
    }
  });

  it("refuses a live map in a shadow, whose failure would end the run (audit N3)", async () => {
    const each = (id: string, body: Flow = step(check(`t-${id}`))) =>
      map({ sourceId: "changed_files" }, body, { id, keySelectorId: "path", maxItems: 2 });
    for (const flow of [
      seq(step(check("a")), shadow(each("M")), step(check("b"))),
      par({ a: step(check("a")), s: shadow(seq(step(check("b")), each("M"))) }, { join: "all" }),
      seq(
        each("A"),
        shadow(par({ x: step(check("x")), y: each("M") }, { id: "Q", join: "all" })),
        step(check("b")),
      ),
    ]) {
      const ir = await irOf(flow);
      expect(preparePlan(ir, "p", ENV, "live")).toEqual({
        rule: "LIVE_MAP_IN_SHADOW",
        nodeId: "M",
      });
      expect(preparePlan(ir, "p", ENV, "simulate")).toEqual(planOf(ir, "p", ENV));
    }
    // A shadow in a map, or beside one, is no matter.
    for (const flow of [
      each("M", seq(step(check("a")), shadow(step(check("s"))))),
      par({ m: each("M"), s: shadow(step(check("s"))) }, { join: "all" }),
    ]) {
      const ir = await irOf(flow);
      expect(preparePlan(ir, "p", ENV, "live")).toEqual(planOf(ir, "p", ENV, "live"));
    }
  });

  it("refuses tools that disagree on a check's spec", async () => {
    const ir = await irOf(
      seq(
        step(check("a", undefined, "c")),
        step({ ...(check("b", undefined, "c") as ToolDef), command: ["check", "other"] }),
      ),
    );
    expect(preparePlan(ir, "p", ENV, "simulate")).toEqual({
      rule: "CONFLICTING_CHECK_SPEC",
      nodeId: "",
    });
  });
});

describe("retries (D16)", () => {
  const retrying = (
    on: ReadonlyArray<"no_submit" | "lease_lost">,
    ports: Record<string, typeof STRICT_OBJ>,
  ) =>
    step({
      ...(customAi("x", "@codex_dev") as Extract<StepDef, { kind: "ai" }>),
      portJsonSchemas: ports,
      retry: { max: 1, on },
    });
  const input = (pipeline: Flow) => ({
    runId: "retry",
    pipeline,
    cast: NON_ANTHROPIC_CAST,
    policy: { visibility: "private" as const, requireZdr: true },
  });

  it("runs a failed AI once more per retry, as a new attempt, then fails the run", async () => {
    const run = await resumeInput(input(retrying(["no_submit"], {})), [], 0);
    expect(
      run.events.filter((e) => e.type === "node.started").map((e) => [e.attempt, e.execId]),
    ).toEqual([
      [1, "retry:x1:x"],
      [2, "retry:x2:x"],
    ]);
    expect(run.events.at(-1)).toMatchObject({ type: "run.failed", data: { failure: "no_submit" } });
  });

  it("ends a run cut off mid-AI the same way when the AI retries lease_lost (E3b)", async () => {
    const pipeline = seq(
      retrying(["lease_lost"], { done: STRICT_OBJ }),
      step(customTool("t", "chk-t")),
    );
    const whole = await resumeInput(input(pipeline), [], 0);
    const cut = whole.events.findIndex((e) => e.type === "actor.activity") + 1;
    const resumed = await resumeInput(input(pipeline), whole.events, cut);
    expect(whole.events.at(-1)?.type).toBe("run.completed");
    expect(resumed.events.at(-1)?.type).toBe("run.completed");
    expect(resumed.events.filter((e) => e.type === "node.failed").map((e) => e.data)).toEqual([
      { failure: "lease_lost" },
    ]);
    expect(
      resumed.events
        .filter((e) => e.type === "node.started" && e.nodeId === "x")
        .map((e) => e.attempt),
    ).toEqual([1, 2]);
  });
});

describe("a part's defect ends the run (E11, B-N3, W0c-R2)", () => {
  const broken = () => Effect.fail(new PartDefect({ reason: "broken" }));
  const parts = (gateDesk: GateDesk["Service"]["present"]) =>
    Layer.mergeAll(
      Layer.succeed(AiExecutor, { run: broken, seal: broken }),
      Layer.succeed(ToolRunner, {
        check: broken,
        fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
      }),
      Layer.succeed(GateDesk, { present: gateDesk }),
      Layer.succeed(Shipper, { ship: broken }),
      Layer.succeed(MapSource, { keys: broken }),
      Layer.succeed(BrokerHost, { open: () => Effect.die("not called") }),
      Layer.succeed(Secrets, { capability: (execId) => Effect.succeed(execId) }),
    );
  const lastOf = (flow: Flow, gateDesk: GateDesk["Service"]["present"]) =>
    withStore(
      Effect.gen(function* () {
        const ir = yield* Effect.orDie(compileGraph(flow));
        yield* startFor(ir);
        const result = yield* Effect.result(
          drive("r", "simulate").pipe(Effect.provide(parts(gateDesk))),
        );
        const state = yield* Effect.orDie(
          Effect.gen(function* () {
            const { readRunEvents } = yield* Effect.promise(
              () => import("../../src/store/events.ts"),
            );
            return yield* readRunEvents("r", 0);
          }),
        );
        return { failed: Result.isFailure(result), last: state.at(-1) };
      }),
    );
  const gate = step({
    kind: "gate",
    id: "g",
    label: "g",
    station: "control_tower",
    portJsonSchemas: { approve: STRICT_OBJ },
  });

  it("fails the run with crash when a part breaks", async () => {
    const out = await lastOf(step(check("t")), () => Effect.void);
    expect(out).toMatchObject({
      failed: true,
      last: { type: "run.failed", data: { failure: "crash" } },
    });
  });

  it("cancels the run when a part breaks while a Gate waits", async () => {
    const out = await lastOf(gate, broken);
    expect(out).toMatchObject({ failed: true, last: { type: "run.cancelled" } });
  });
});

describe("run ids (D15)", () => {
  it("refuses a run id outside [A-Za-z0-9._-]{1,128}", async () => {
    for (const runId of ["a/b", "abc#xyz", "a%41", "実行", "", "x".repeat(129)]) {
      const res = await withStore(Effect.result(simulatePipeline({ runId })));
      expect(Result.isFailure(res) && res.failure.reason).toBe(`invalid run id '${runId}'`);
    }
    const ok = await withStore(simulatePipeline({ runId: "a.b-c_1" }));
    expect(ok.finalStatus).toBe("completed");
  });
});

describe("the log decides (rule (ii))", () => {
  it("names the rule a refused plan breaks", async () => {
    const res = await withStore(
      Effect.result(
        simulatePipeline({
          pipeline: step(check("t", { "0": "ok_custom" })),
          cast: {},
          policy: { visibility: "private" },
        }),
      ),
    );
    expect(Result.isFailure(res) && res.failure.reason).toBe("doctor failed: INVALID_TOOL_PORT");
  });

  it("does not fail an AI again that the broker failed already", async () => {
    const ai = customAi("x", "@codex_dev");
    const ir = await irOf(step(ai));
    const events = await withStore(
      Effect.gen(function* () {
        yield* startFor(ir, { cast: NON_ANTHROPIC_CAST });
        const store = yield* Effect.context<WriteSql | ReadSql | Bells>();
        const parts = Layer.mergeAll(
          Layer.succeed(AiExecutor, {
            // The broker refuses the submission and ends the node itself (schema_unmet).
            run: (req) =>
              append("r", [
                {
                  type: "node.failed",
                  scope: req.scope,
                  nodeId: req.node.id,
                  execId: req.execId,
                  data: { failure: "schema_unmet" },
                },
              ]).pipe(
                Effect.orDie,
                Effect.provide(store),
                Effect.as({
                  _tag: "failed" as const,
                  failure: "no_submit" as const,
                  tokens: 0,
                  costUsd: 0,
                }),
              ),
            seal: () => Effect.die("not called"),
          }),
          Layer.succeed(ToolRunner, {
            check: () => Effect.die("not called"),
            fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
          }),
          Layer.succeed(GateDesk, { present: () => Effect.die("not called") }),
          Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
          Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
          Layer.succeed(BrokerHost, {
            open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
          }),
          Layer.succeed(Secrets, { capability: (execId) => Effect.succeed(execId) }),
        );
        yield* drive("r", "simulate").pipe(Effect.provide(parts));
        return yield* Effect.orDie(readRunEvents("r", 0));
      }),
    );
    expect(events.filter((e) => e.type === "node.failed").map((e) => e.data)).toEqual([
      { failure: "schema_unmet" },
    ]);
    expect(events.at(-1)).toMatchObject({ type: "run.failed", data: { failure: "schema_unmet" } });
  });
});
