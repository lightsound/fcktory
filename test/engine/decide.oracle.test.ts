import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import { Effect } from "effect";
import { isDeepStrictEqual } from "node:util";
import { decide } from "../../src/engine/decide.ts";
import { planOf, policyDigestOf } from "../../src/engine/plan.ts";
import { foldEngine, initialEngineState } from "../../src/engine/trail.ts";
import { referenceRepoPolicy } from "../../src/sim/reference.ts";
import { LOGGED_PLANS, planRun } from "../support/plan-runs.ts";
import { type SimPlan, simPlanInput } from "../support/sim-plans.ts";

/*
 * W0c stage 3 laws for decide (docs/design/m2-w0c-engine.md §3-8).
 *
 * - decide-is-deterministic (E1): the same Plan and state give the same moves, also
 *   after a JSON round trip of the state.
 *
 * E2 (decide replays the legacy log) proved the switch of stage 4 and went away with the
 * legacy engine; the fixed eventsDigest of happy-path guards the event stream since.
 *
 * Limits: the simulate oracle's plans.
 */

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

const planInputs = async (name: SimPlan["name"]) => {
  const run = await planRun(name);
  const policyDigest = await Effect.runPromise(
    policyDigestOf(simPlanInput(name).policy ?? referenceRepoPolicy),
  );
  const env = { baseTreeSha: "base-tree-0", toolchainDigest: "vp-1.10.0", depsDigest: "deps-v1" };
  return { run, plan: planOf(run.ir, policyDigest, env)! };
};

oracleProperty({
  id: "decide-is-deterministic",
  law: {
    statement:
      "For every prefix of every legacy log, decide returns deep-equal moves when called twice on the same Plan and state, and when the state has made a JSON round trip.",
    authority: "docs/design/m2-w0c-engine.md §3-8 E1 (decide is pure: no I/O, clock or randomness)",
    limits: "States folded from the simulate oracle's legacy logs.",
  },
  histories: LOGGED_PLANS.map((name) => ({ name })),
  label: (c) => c.name,
  model: () => [],
  driver: async (c, observe) => {
    const { run, plan } = await planInputs(c.name);
    const unstable: Array<number> = [];
    let state = initialEngineState(run.runId);
    for (const e of [undefined, ...run.events]) {
      if (e !== undefined) state = foldEngine(state, e);
      const first = decide(plan, state);
      const again = decide(plan, state);
      const roundTrip = decide(plan, JSON.parse(JSON.stringify(state)));
      if (!isDeepStrictEqual(first, again) || !isDeepStrictEqual(first, roundTrip)) {
        unstable.push(state.run.asOfSeq);
      }
    }
    observe("unstable", unstable);
  },
  check: (_c, trace, expected) =>
    differs("unstable", "determinism", valueAt(trace, "unstable"), expected) ?? pass,
  owns: ["src/engine/decide.ts#decide"],
});
