import { Effect, Option, Result } from "effect";
import { simulatePipeline, simulator } from "../../src/engine/simulate.ts";
import { compileGraph } from "../../src/ir/dsl.ts";
import type { Flow, GraphIR } from "../../src/ir/types.ts";
import type { RunState } from "../../src/reducer/types.ts";
import type { DurableEvent } from "../../src/schema/types.ts";
import { append, readRunEvents, readSnapshot } from "../../src/store/events.ts";
import { referenceCast, referencePipeline, referenceRepoPolicy } from "../../src/sim/reference.ts";
import { withStore } from "./harness.ts";
import { type SimPlan, type SimPlanInput, simPlanInput } from "./sim-plans.ts";

/** One legacy simulator run of an oracle plan: its IR, its whole log and the stored projection. */
interface PlanRun {
  readonly name: SimPlan["name"];
  readonly runId: string;
  readonly ir: GraphIR;
  readonly events: ReadonlyArray<DurableEvent>;
  readonly snapshot: RunState | undefined;
  readonly failed: boolean;
}

const cache = new Map<SimPlan["name"], Promise<PlanRun>>();

const runOnce = (name: SimPlan["name"]): Promise<PlanRun> => {
  const input = simPlanInput(name);
  const runId = input.runId!;
  return withStore(
    Effect.gen(function* () {
      const result = yield* Effect.result(simulatePipeline(input));
      const ir = yield* Effect.orDie(compileGraph(input.pipeline ?? referencePipeline));
      const events: Array<DurableEvent> = [];
      for (;;) {
        const page = yield* Effect.orDie(readRunEvents(runId, events.at(-1)?.seq ?? 0));
        if (page.length === 0) break;
        events.push(...page);
      }
      const snapshot = Option.getOrUndefined(yield* Effect.orDie(readSnapshot(runId)))?.state;
      return { name, runId, ir, events, snapshot, failed: Result.isFailure(result) };
    }),
  );
};

/** The legacy run of `name`, computed once per test process. */
export const planRun = (name: SimPlan["name"]): Promise<PlanRun> => {
  const hit = cache.get(name);
  if (hit !== undefined) return hit;
  const run = runOnce(name);
  cache.set(name, run);
  return run;
};

/** Every oracle plan that writes a log, in the oracle's order. */
export const LOGGED_PLANS: ReadonlyArray<SimPlan["name"]> = [
  "happy-path",
  "non-anthropic-cast",
  "standalone-tool",
  "loop-on-exhausted",
  "loop-exhausted-no-handler",
  "ship-blocked-fails",
  "rich-schema-and-custom-port",
  "shadow-and-par-variants",
  "gate-variants",
  "loop-around-par-tiebreak",
  "unwired-failure-tool",
  "empty-ports-error",
  "map-tool-only",
  "round2-same-check-recorded",
  "unreached-ship-on-fail-branch",
  "par-all-unhandled-fail-halts",
];

/** A run resumed from the first `k` events of a plan's log, in a fresh store (§4-4). */
interface Resumed {
  readonly events: ReadonlyArray<DurableEvent>;
  readonly snapshot: RunState | undefined;
  readonly failed: string | null;
}

const draftOf = (e: DurableEvent) => {
  const { v: _v, runId: _r, seq: _s, gseq: _g, id: _i, ts: _t, ...draft } = e;
  return draft as Parameters<typeof append>[1][number];
};

/** Runs `input` from the first `k` events of `log` (all of them when there is no log). */
export const resumeInput = (
  input: SimPlanInput & { readonly runId: string; readonly pipeline: Flow },
  log: ReadonlyArray<DurableEvent>,
  k: number,
): Promise<Resumed> =>
  withStore(
    Effect.gen(function* () {
      const ir = yield* Effect.orDie(compileGraph(input.pipeline));
      for (const e of log.slice(0, k)) yield* Effect.orDie(append(input.runId, [draftOf(e)]));
      // With no log, the simulator starts the run through the one entry (B10).
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const sim = yield* simulator(
            input.runId,
            ir,
            input.cast ?? referenceCast,
            input.policy ?? referenceRepoPolicy,
          );
          return yield* sim.drive;
        }),
      ).pipe(Effect.result);
      const events: Array<DurableEvent> = [];
      for (;;) {
        const page = yield* Effect.orDie(readRunEvents(input.runId, events.at(-1)?.seq ?? 0));
        if (page.length === 0) break;
        events.push(...page);
      }
      const snapshot = Option.getOrUndefined(yield* Effect.orDie(readSnapshot(input.runId)))?.state;
      return { events, snapshot, failed: Result.isFailure(result) ? result.failure.reason : null };
    }),
  );

export const resumeAt = async (name: SimPlan["name"], k: number): Promise<Resumed> => {
  const run = await planRun(name);
  const input = simPlanInput(name);
  return resumeInput(
    { ...input, runId: run.runId, pipeline: input.pipeline ?? referencePipeline },
    run.events,
    k,
  );
};
