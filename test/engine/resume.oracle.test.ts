import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import fc from "fast-check";
import { isDeepStrictEqual } from "node:util";
import { foldEvents } from "../../src/engine/trail.ts";
import { canonicalScope, nodeKey } from "../../src/reducer/reduce-run.ts";
import type { DurableEvent } from "../../src/schema/types.ts";
import { LOGGED_PLANS, planRun, resumeAt } from "../support/plan-runs.ts";
import type { SimPlan } from "../support/sim-plans.ts";

/*
 * W0c stage 5 laws for restarts (docs/design/m2-w0c-engine.md §4-4, §3-8 E3a, E11, E18).
 * A run's log is cut where a write ends (the driver writes a claim, a check's result with
 * its proof and completion, an AI's seal and a ship each in one append or transaction),
 * copied into a fresh store, and driven again.
 *
 * Limits: the simulate oracle's plans (none retries; E3b's retry is a fixed case in
 * failure.test.ts); a sample of cuts plus one cut per kind of unfinished move in the
 * reference pipeline, and the shadow cuts audit N2 found.
 */

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

const PLANS = LOGGED_PLANS;

/** Whether cutting after the first `k` events splits one write in two. */
const splitsAWrite = (log: ReadonlyArray<DurableEvent>, k: number): boolean => {
  const prev = log[k - 1]?.type;
  const next = log[k]?.type;
  return (
    (prev === "node.queued" && next === "node.started") ||
    next === "actor.spawned" ||
    next === "actor.activity" ||
    next === "proof.issued" ||
    next === "actor.finished" ||
    next === "usage.reported" ||
    (next === "node.completed" &&
      (prev === "check.finished" ||
        prev === "proof.issued" ||
        prev === "exec.sealed" ||
        prev === "ship.completed"))
  );
};

/** The claim of the AI a cut leaves between its claim and its submission, if any. */
const aiCutOff = (log: ReadonlyArray<DurableEvent>, k: number): DurableEvent | undefined => {
  const open = new Map<string, DurableEvent>();
  for (const e of log.slice(0, k)) {
    if (e.type === "node.started" && e.execId !== undefined) open.set(e.execId, e);
    if (e.type === "exec.sealing" || e.type === "node.failed") open.delete(e.execId!);
  }
  return [...open.values()][0];
};

const inShadow = (e: DurableEvent) =>
  e.scope.some((seg) => seg.kind === "par" && seg.shadow === true);

const isTerminal = (e: DurableEvent) =>
  e.type === "run.completed" || e.type === "run.failed" || e.type === "run.cancelled";

/**
 * What a restart owes an AI it finds cut off (§4-4, D16, audit B11, N2): the log up to the
 * cut as it was; then that AI's own node.failed{lease_lost}, same execId, scope and attempt;
 * then no main-line claim at all when it was a main-line AI (no plan here retries; shadows
 * still run until stage 7 cancels them), which ends the run with lease_lost; or, for a shadow's AI, the run ending as the uninterrupted one did.
 */
const owedAfterCutOff = (
  whole: ReadonlyArray<DurableEvent>,
  resumed: ReadonlyArray<DurableEvent>,
  k: number,
  claim: DurableEvent,
): boolean => {
  const stop = resumed[k];
  const after = resumed.slice(k + 1);
  const shadow = inShadow(claim);
  const node = foldEvents(claim.runId, resumed).run.nodes[nodeKey(claim.scope, claim.nodeId!)];
  const own =
    isDeepStrictEqual(resumed.slice(0, k).map(view), whole.slice(0, k).map(view)) &&
    stop?.type === "node.failed" &&
    stop.execId === claim.execId &&
    stop.nodeId === claim.nodeId &&
    isDeepStrictEqual(canonicalScope(stop.scope), canonicalScope(claim.scope)) &&
    isDeepStrictEqual(stop.data, { failure: "lease_lost" }) &&
    node?.attempt === claim.attempt;
  const end = resumed.filter(isTerminal).at(-1);
  return shadow
    ? own && isDeepStrictEqual(view(end!), view(whole.filter(isTerminal).at(-1)!))
    : own &&
        !after.some(
          (e) => (e.type === "node.started" || e.type === "actor.spawned") && !inShadow(e),
        ) &&
        // D4: the run names the AI it lost.
        isDeepStrictEqual(end?.data, {
          failure: "lease_lost",
          cause: { nodeId: claim.nodeId, scope: canonicalScope(claim.scope), why: "node_failed" },
        });
};

const view = (e: DurableEvent) => ({
  type: e.type,
  scope: canonicalScope(e.scope),
  nodeId: e.nodeId,
  execId: e.execId,
  attempt: e.attempt,
  actorId: e.actorId,
  data: e.data,
});

const KINDS = [
  "aiRunning",
  "aiSealing",
  "toolRunning",
  "gateOpening",
  "gateOpen",
  "shipping",
] as const;
type Kind = (typeof KINDS)[number];

interface Cut {
  readonly plan: SimPlan["name"];
  /** Where to cut, as a share of the log; or the first cut that leaves this kind of move. */
  readonly at: number | Kind;
}

/** The first cut, not splitting a write, that leaves the given kind of move unfinished. */
const firstCutOf = (log: ReadonlyArray<DurableEvent>, kind: Kind): number =>
  log.findIndex((e, i) => {
    const next = log[i + 1];
    const k = i + 1;
    if (splitsAWrite(log, k)) return false;
    switch (kind) {
      case "aiRunning":
        return e.type === "actor.activity";
      case "aiSealing":
        return e.type === "exec.sealing";
      case "toolRunning":
        return e.type === "node.started" && next?.type === "check.finished";
      case "gateOpening":
        return e.type === "node.started" && next?.type === "gate.opened";
      case "gateOpen":
        return e.type === "gate.opened";
      case "shipping":
        return e.type === "node.started" && next?.type === "ship.completed";
    }
  }) + 1;

const cutArb: fc.Arbitrary<Cut> = fc.record({
  plan: fc.constantFrom(...PLANS),
  at: fc.oneof(fc.double({ min: 0, max: 1, noNaN: true }), fc.constantFrom(...KINDS)),
});

oracleProperty({
  id: "restart-resumes-the-log",
  law: {
    statement:
      "Cutting a run's log where a write ends and driving it again in a fresh store ends with exactly one terminal event and a stored RunState equal to the fold of the log (E11, E18); the log it ends with is the uninterrupted one (E3a), except that an AI cut off between its claim and its submission gets its own node.failed{lease_lost} (same execId, scope and attempt) right after the cut, and then a main-line AI is never claimed again and the run fails with lease_lost, while a shadow's AI leaves the run ending as the uninterrupted one (D16, §3-6).",
    authority:
      "docs/architecture-blueprint.md invariant 1; docs/design/m2-w0c-engine.md §4-4, §3-8 E3a, E11, E18, D16",
    limits:
      "The simulate oracle's plans, none of which retries (E3b is a fixed case); cuts sampled across each log plus one cut per kind of unfinished move in the reference pipeline and two shadow cuts; the claim count stands for the executor's starts.",
  },
  histories: {
    arbitrary: cutArb,
    runs: 40,
    fixedSeeds: [20261220],
    fixed: (
      ["aiRunning", "aiSealing", "toolRunning", "gateOpening", "gateOpen", "shipping"] as const
    )
      .map((kind) => ({
        name: `happy-path-${kind}`,
        history: { plan: "happy-path" as const, at: kind } as Cut,
      }))
      .concat(
        // Audit N2: an AI of a shadow branch cut off before it submitted.
        { name: "happy-path-shadow-ai", history: { plan: "happy-path", at: 24 / 212 } },
        {
          name: "shadow-and-par-variants-shadow-ai",
          history: { plan: "shadow-and-par-variants", at: 33 / 189 },
        },
      ),
  },
  model: () => ({ terminals: 1, projection: true, owed: true }),
  driver: async (c, observe) => {
    const whole = (await planRun(c.plan)).events;
    // A plan without that kind of move is resumed from its whole log.
    let k =
      typeof c.at === "number"
        ? Math.max(2, Math.round(c.at * whole.length))
        : firstCutOf(whole, c.at) || whole.length;
    while (splitsAWrite(whole, k)) k += 1;
    const resumed = await resumeAt(c.plan, k);
    const terminals = resumed.events.filter(isTerminal);
    const claim = aiCutOff(whole, k);
    const owed =
      claim === undefined
        ? isDeepStrictEqual(resumed.events.map(view), whole.map(view))
        : owedAfterCutOff(whole, resumed.events, k, claim);
    observe("resume", {
      terminals: terminals.length,
      projection: isDeepStrictEqual(
        foldEvents(resumed.events[0]!.runId, resumed.events).run,
        resumed.snapshot,
      ),
      owed,
    });
  },
  check: (_c, trace, expected) =>
    differs("resume", "restart", valueAt(trace, "resume"), expected) ?? pass,
  owns: ["src/engine/drive.ts#drive"],
});
