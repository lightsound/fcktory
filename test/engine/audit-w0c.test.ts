import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, Layer } from "effect";
import { drive } from "../../src/engine/drive.ts";
import { policyDigestOf } from "../../src/engine/plan.ts";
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
import { doctor } from "../../src/ir/doctor.ts";
import { compileGraph, loop, on, seq, step } from "../../src/ir/dsl.ts";
import type { Flow, StepDef } from "../../src/ir/types.ts";
import type { DurableEvent } from "../../src/schema/types.ts";
import { append, type Bells, readRunEvents } from "../../src/store/events.ts";
import type { ReadSql, WriteSql } from "../../src/store/sql.ts";
import { ENV, tool } from "../support/hand-log.ts";
import { withStore } from "../support/harness.ts";
import { resumeInput } from "../support/plan-runs.ts";
import { customAi, NON_ANTHROPIC_CAST, STRICT_OBJ } from "../support/sim-plans.ts";
import { startFor } from "../support/created.ts";

/*
 * Fixed regressions for the first Codex audit of the W0c completion line (2026-12-20,
 * ledger 2026-12-19-w0b §18): B1, B2, B3, B4, B5, B6, B7, B8, B9.
 */

type AiDef = Extract<StepDef, { readonly kind: "ai" }>;
type ToolDef = Extract<StepDef, { readonly kind: "tool" }>;
type Parts = {
  readonly ai?: AiExecutor["Service"];
  readonly tool?: ToolRunner["Service"];
  readonly desk?: GateDesk["Service"];
  readonly shipper?: Shipper["Service"];
};

const S = STRICT_OBJ;
const ai = (id: string, extra: Partial<AiDef> = {}): StepDef => ({
  ...(customAi(id, "@codex_dev") as AiDef),
  ...extra,
});
const check = (id: string, map: Record<string, string> = { "0": "pass", "1": "fail" }) =>
  step({ ...(tool(id, `chk-${id}`) as ToolDef), exitCodePortMap: map });
const gate = (id: string) =>
  step({ kind: "gate", id, label: id, station: "control_tower", portJsonSchemas: { approve: S } });
const shipStep = (requiredChecks: ReadonlyArray<string>) =>
  step({
    kind: "ship",
    id: "s",
    label: "s",
    station: "shipping_dock",
    action: "create_pr",
    capabilities: ["github_ship"],
    requiredChecks,
    portJsonSchemas: { shipped: S, conflict: S, blocked: S },
  });

const failing = (failure: "timeout" | "lease_lost" | "no_submit"): AiExecutor["Service"] => ({
  run: () => Effect.succeed({ _tag: "failed", failure, tokens: 0, costUsd: 0 }),
  seal: () => Effect.die("not called"),
});

/** Drives `flow` as run "r" with the given parts; the rest die if called. */
const driveFlow = (flow: Flow, parts: Parts, runs = 1) =>
  withStore(
    Effect.gen(function* () {
      const ir = yield* Effect.orDie(compileGraph(flow));
      yield* startFor(ir, { cast: NON_ANTHROPIC_CAST });
      const layer = Layer.mergeAll(
        Layer.succeed(AiExecutor, parts.ai ?? failing("timeout")),
        Layer.succeed(ToolRunner, {
          check: parts.tool?.check ?? (() => Effect.die("not called")),
          fingerprint: Effect.succeed({ toolchainDigest: ENV.toolchainDigest, depsDigest: "d" }),
        }),
        Layer.succeed(GateDesk, parts.desk ?? { present: () => Effect.die("not called") }),
        Layer.succeed(Shipper, parts.shipper ?? { ship: () => Effect.die("not called") }),
        Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
        Layer.succeed(BrokerHost, {
          open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
        }),
        Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
      );
      let exit: Exit.Exit<unknown, unknown> = Exit.void;
      for (let i = 0; i < runs; i += 1) {
        exit = yield* Effect.exit(drive("r", "simulate").pipe(Effect.provide(layer)));
      }
      const events: ReadonlyArray<DurableEvent> = yield* Effect.orDie(readRunEvents("r", 0));
      return { exit, events };
    }),
  );

const startsOf = (events: ReadonlyArray<DurableEvent>) =>
  events.filter((e) => e.type === "node.started").map((e) => [e.nodeId, e.attempt ?? null]);

describe("B1: a stop never takes a port's edge, whatever the port is called", () => {
  const x = ai("x", { portJsonSchemas: { timeout: S, done: S } });
  const budget = { id: "L", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 };

  it("does not go round a loop on a port named like the failure (no retry)", async () => {
    const { events } = await driveFlow(loop(budget, step(x), { repeatOn: ["timeout"] }), {});
    expect(startsOf(events)).toEqual([["x", 1]]);
    expect(events.at(-1)).toMatchObject({ type: "run.failed", data: { failure: "timeout" } });
  });

  it("does not take a forward edge from a port named like the failure", async () => {
    const { events } = await driveFlow(on(step(x), { timeout: check("t") }), {});
    expect(startsOf(events)).toEqual([["x", 1]]);
    expect(events.filter((e) => e.type === "edge.traversed")).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "run.failed", data: { failure: "timeout" } });
  });

  it("retries only as far as retry allows, then stops", async () => {
    const retried = ai("x", {
      portJsonSchemas: { timeout: S, done: S },
      retry: { max: 1, on: ["timeout"] },
    });
    const { events } = await driveFlow(loop(budget, step(retried), { repeatOn: ["timeout"] }), {});
    expect(startsOf(events)).toEqual([
      ["x", 1],
      ["x", 2],
    ]);
    expect(events.at(-1)).toMatchObject({ type: "run.failed", data: { failure: "timeout" } });
  });

  it("fails a resumed AI cut off before it submitted, even with a lease_lost back edge", async () => {
    const pipeline = loop(budget, step(ai("x", { portJsonSchemas: { lease_lost: S, done: S } })), {
      repeatOn: ["lease_lost"],
    });
    const input = {
      runId: "restart",
      pipeline,
      cast: NON_ANTHROPIC_CAST,
      policy: { visibility: "private" as const },
    };
    const whole = await resumeInput(input, [], 0);
    const cut = whole.events.findIndex((e) => e.type === "actor.activity") + 1;
    const resumed = await resumeInput(input, whole.events, cut);
    expect(startsOf(resumed.events)).toEqual([["x", 1]]);
    expect(resumed.events.at(-1)).toMatchObject({
      type: "run.failed",
      data: { failure: "lease_lost" },
    });
  });
});

const POLICY_DIGEST = await Effect.runPromise(policyDigestOf({ visibility: "private" }));

describe("B2: only the last approved main Gate's own approval counts", () => {
  const answering =
    (approvals: Record<string, boolean>) =>
    (req: Parameters<GateDesk["Service"]["present"]>[0]) => {
      const { scope, node, gateId, sourceTreeSha } = req;
      return append("r", [
        {
          type: "gate.resolved",
          scope,
          nodeId: node.id,
          data: {
            gateId,
            port: "approve",
            selectedKey: "ok",
            ...(approvals[node.id] === true
              ? {
                  attestation: {
                    kind: "human_approval" as const,
                    gateId,
                    port: "approve",
                    selectedKey: "ok",
                    sourceTreeSha,
                    // The run's own policy digest (the entry computes it from the policy).
                    policyDigest: POLICY_DIGEST,
                  },
                }
              : {}),
          },
        },
      ]).pipe(Effect.orDie, Effect.asVoid);
    };

  const shipsWith = async (approvals: Record<string, boolean>) => {
    let shipped = 0;
    const { events } = await driveFlowWithStore(
      seq(check("t"), gate("g1"), gate("g2"), shipStep(["chk-t"])),
      approvals,
      () => {
        shipped += 1;
      },
    );
    return { shipped, port: events.find((e) => e.type === "ship.completed")?.data };
  };

  /** Like driveFlow, with a GateDesk that writes its answer through the same store. */
  const driveFlowWithStore = (flow: Flow, approvals: Record<string, boolean>, onShip: () => void) =>
    withStore(
      Effect.gen(function* () {
        const ir = yield* Effect.orDie(compileGraph(flow));
        yield* startFor(ir, { cast: NON_ANTHROPIC_CAST });
        const store = yield* Effect.context<WriteSql | ReadSql | Bells>();
        const present = answering(approvals);
        const layer = Layer.mergeAll(
          Layer.succeed(AiExecutor, failing("timeout")),
          Layer.succeed(ToolRunner, {
            check: () => Effect.succeed({ _tag: "exited", port: "pass" }),
            fingerprint: Effect.succeed({ toolchainDigest: ENV.toolchainDigest, depsDigest: "d" }),
          }),
          Layer.succeed(GateDesk, { present: (req) => present(req).pipe(Effect.provide(store)) }),
          Layer.succeed(Shipper, {
            ship: () => Effect.sync(onShip).pipe(Effect.as({ port: "shipped" as const })),
          }),
          Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
          Layer.succeed(BrokerHost, {
            open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
          }),
          Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
        );
        yield* Effect.exit(drive("r", "simulate").pipe(Effect.provide(layer)));
        const events: ReadonlyArray<DurableEvent> = yield* Effect.orDie(readRunEvents("r", 0));
        return { events };
      }),
    );

  it("ships when the last approve carries a matching approval", async () => {
    expect(await shipsWith({ g1: true, g2: true })).toEqual({
      shipped: 1,
      port: { port: "shipped" },
    });
  });

  it("blocks when the last approve has no approval, even if an earlier Gate's does", async () => {
    expect(await shipsWith({ g1: true, g2: false })).toEqual({
      shipped: 0,
      port: { port: "blocked" },
    });
  });
});

describe("B3: a check proves only an explicit pass of its own map", () => {
  it("fails the run, with no proof, when the runner answers an undeclared port", async () => {
    for (const port of ["done", "bogus"]) {
      const { events } = await driveFlow(seq(check("t"), gate("g")), {
        tool: {
          check: () => Effect.succeed({ _tag: "exited", port }),
          fingerprint: Effect.die("unused"),
        },
      });
      expect(events.filter((e) => e.type === "proof.issued")).toEqual([]);
      expect(events.at(-1)).toMatchObject({ type: "run.failed", data: { failure: "crash" } });
    }
  });

  it("refuses a D3 port the check's own map does not declare, naming it", async () => {
    const { exit, events } = await driveFlow(check("t"), {
      tool: {
        check: () => Effect.succeed({ _tag: "exited", port: "inconclusive" }),
        fingerprint: Effect.die("unused"),
      },
    });
    expect(events.filter((e) => e.type === "check.finished")).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "run.failed", data: { failure: "crash" } });
    expect(
      Exit.isFailure(exit) && Cause.squash(exit.cause) instanceof Error
        ? (Cause.squash(exit.cause) as { reason?: string }).reason
        : undefined,
    ).toBe("check 't' answered 'inconclusive'");
  });
});

describe("B4: retry settings are checked before a run", () => {
  const irWith = (retry: unknown) =>
    Effect.runPromise(compileGraph(step({ ...(ai("x") as AiDef), retry } as StepDef)));

  it("refuses a retry whose max is not a non-negative safe integer or whose on is not failures", async () => {
    for (const retry of [
      { max: "2", on: "not_no_submit" },
      { max: 2, on: {} },
      { max: 2, on: "no_submit" },
      { max: -1, on: ["no_submit"] },
      { max: 1.5, on: ["no_submit"] },
      { max: Number.MAX_SAFE_INTEGER + 1, on: ["no_submit"] },
      { max: 1, on: ["bogus"] },
      { max: 1 },
      null,
      "no_submit",
      5,
    ]) {
      // m2-contract §8: the retry rule is doctor's now.
      expect(
        doctor(await irWith(retry), NON_ANTHROPIC_CAST, { visibility: "private" }).map((d) => [
          d.code,
          d.nodeId,
          d.message,
        ]),
      ).toEqual([["INVALID_RETRY", "x", "node 'x' has a malformed retry"]]);
    }
    for (const retry of [
      { max: 0, on: [] },
      { max: 2, on: ["timeout", "lease_lost"] },
    ]) {
      expect(doctor(await irWith(retry), NON_ANTHROPIC_CAST, { visibility: "private" })).toEqual(
        [],
      );
    }
  });
});

describe("B5: a part's defect ends the run too, keeping its cause", () => {
  it("fails with crash on a die or a synchronous throw, and the exit keeps the defect", async () => {
    for (const check_ of [
      () => Effect.die("broken"),
      () => {
        throw new Error("thrown");
      },
    ]) {
      const { exit, events } = await driveFlow(check("t"), {
        tool: { check: check_, fingerprint: Effect.die("unused") },
      });
      expect(events.at(-1)).toMatchObject({ type: "run.failed", data: { failure: "crash" } });
      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    }
  });

  it("cancels on a defect while a Gate waits", async () => {
    const { events } = await driveFlow(gate("g"), { desk: { present: () => Effect.die("x") } });
    expect(events.at(-1)).toMatchObject({ type: "run.cancelled" });
  });
});

describe("B6, B7: ids that pass D15 work end to end and never collide", () => {
  const input = (runId: string, pipeline: Flow) => ({
    runId,
    pipeline,
    cast: NON_ANTHROPIC_CAST,
    policy: { visibility: "private" as const },
  });

  it("gives two runs in one store distinct execIds", async () => {
    const statuses = await withStore(
      Effect.gen(function* () {
        const one = yield* simulatePipeline(input("r", step(ai("x1-y"))));
        const two = yield* simulatePipeline(input("r-x1", step(ai("y"))));
        return [one.finalStatus, two.finalStatus];
      }),
    );
    expect(statuses).toEqual(["completed", "completed"]);
  });

  it("refuses the run ids . and ..", async () => {
    for (const runId of [".", ".."]) {
      const res = await withStore(Effect.result(simulatePipeline({ runId })));
      expect(res._tag === "Failure" && res.failure.reason).toBe(`invalid run id '${runId}'`);
    }
  });

  it("runs a node whose id is not ASCII", async () => {
    const run = await withStore(simulatePipeline(input("jp", step(ai("日本語")))));
    expect(run.finalStatus).toBe("completed");
  });
});

describe("B8: the simulator's AI prefers shipped among its ports", () => {
  it("submits shipped over another advancing port", async () => {
    const run = await resumeInput(
      {
        runId: "pref",
        pipeline: on(step(ai("x", { portJsonSchemas: { alpha: S, shipped: S } })), {
          alpha: check("f", { "1": "fail" }),
          shipped: check("t"),
        }),
        cast: NON_ANTHROPIC_CAST,
        policy: { visibility: "private" },
      },
      [],
      0,
    );
    expect(run.events.find((e) => e.type === "exec.sealing")?.data).toMatchObject({
      port: "shipped",
    });
  });
});

describe("B9: a Gate opened in this drive is presented once", () => {
  it("presents a new Gate once per drive, and again on the next drive", async () => {
    let presented = 0;
    const desk = {
      present: () =>
        Effect.sync(() => {
          presented += 1;
        }),
    };
    await driveFlow(gate("g"), { desk });
    expect(presented).toBe(1);
    presented = 0;
    const { events } = await driveFlow(gate("g"), { desk }, 2);
    expect(presented).toBe(2);
    expect(events.filter((e) => e.type === "gate.opened")).toHaveLength(1);
  });
});

describe("3b-1 audit B3: a check that cannot judge stops the run as check_inconclusive", () => {
  it("takes the runner's check_inconclusive failure for a check whose map has no inconclusive port", async () => {
    const { events } = await driveFlow(check("t"), {
      tool: {
        check: () => Effect.succeed({ _tag: "failed", failure: "check_inconclusive" }),
        fingerprint: Effect.die("not called"),
      },
    });
    expect(events.at(-1)).toMatchObject({
      type: "run.failed",
      data: { failure: "check_inconclusive" },
    });
  });
  it("records the report of a check that failed before its end", async () => {
    const report = {
      artifactId: "report-x",
      kind: "check_report" as const,
      title: "t",
      mimeType: "application/octet-stream",
      byteSize: 1,
      sha256: "a".repeat(64),
      uri: "file:///r",
    };
    const { events } = await driveFlow(check("t"), {
      tool: {
        check: () => Effect.succeed({ _tag: "failed", failure: "timeout", report }),
        fingerprint: Effect.die("not called"),
      },
    });
    const types = events.map((e) => e.type);
    expect(
      types.slice(types.indexOf("artifact.created"), types.indexOf("node.failed") + 1),
    ).toEqual(["artifact.created", "node.failed"]);
    expect(events.find((e) => e.type === "artifact.created")?.data).toEqual({ artifact: report });
  });
});
