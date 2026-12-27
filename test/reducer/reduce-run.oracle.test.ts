import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import type { DurableEvent, Seg } from "../../src/schema/types.ts";
import { histories } from "./histories.ts";
import { recompute } from "./model.ts";

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

const snapshotOf = <A>(value: A): A => JSON.parse(JSON.stringify(value));

const model = (log: ReadonlyArray<DurableEvent>) => {
  const final = recompute("run", log);
  const next = log.length + 1;
  return {
    prefixes: log.map((_, k) => recompute("run", log.slice(0, k))).concat([final]),
    resumed: log.map(() => final).concat([final]),
    replayed: log.map(() => final),
    gap: {
      name: "Error",
      isGap: true,
      expected: next,
      actual: next + 1,
      message: `expected seq ${next}, got ${next + 1}`,
    },
  };
};

oracleProperty({
  id: "reduce-run",
  law: {
    statement:
      "Folding the log with reduceRun from initialRunState gives, after every prefix, the state recomputed from that prefix field by field (status from the last run.* event, each (scope, nodeId) from its own events, uncapped edge counts, the latest {iteration, humanRound} per loop, actors, gates and attestations, artifacts, usage sums and scores), where loop.iteration.started supersedes every node and gate of an earlier iteration of the same loop under the same parent scope and drops human approvals of superseded gates; resuming from the JSON snapshot of any prefix and folding the rest gives the same final state; folding an already folded seq changes nothing; and a seq past the next one throws SeqGapError naming both numbers.",
    authority:
      "M1 Phase 2 brief §1-4, docs/architecture-blueprint.md §3-2 (reconnect / time travel) and invariant 4",
    limits:
      "A fixed universe of scopes, nodes, gates, actors and edges, so keys collide; data payloads are representative, not exhaustive.",
  },
  histories: { enumerated: histories, states: ["superseded", "resolved", "cancelled", "gap"] },
  work: { ratio: 1.02 },
  label: (log) => (log.length === 0 ? "(empty)" : log.map((e) => e.type).join(",")),
  reached: (log) => {
    const final = recompute("run", log);
    const nodes = Object.values(final.nodes) as Array<{ status: string }>;
    const gates = Object.values(final.gates) as Array<{ status: string }>;
    return [
      "gap",
      ...[...nodes, ...gates].map((x) => x.status).filter((s) => s === "superseded"),
      ...gates.map((g) => g.status).filter((s) => s === "resolved" || s === "cancelled"),
    ];
  },
  model,
  driver: async (log, observe) => {
    try {
      const { initialRunState, reduceRun, SeqGapError } =
        await import("../../src/reducer/reduce-run.ts");
      const fold = (
        state: ReturnType<typeof initialRunState>,
        events: ReadonlyArray<DurableEvent>,
      ) => events.reduce(reduceRun, state);
      const prefixes = [initialRunState("run")];
      for (const event of log) prefixes.push(reduceRun(prefixes.at(-1)!, event));
      const final = prefixes.at(-1)!;
      observe("prefixes", snapshotOf(prefixes));
      observe(
        "resumed",
        snapshotOf(prefixes.map((state, k) => fold(snapshotOf(state), log.slice(k)))),
      );
      observe("replayed", snapshotOf(log.map((event) => reduceRun(final, event))));
      try {
        reduceRun(final, {
          ...log[0]!,
          type: "run.started",
          data: {},
          seq: log.length + 2,
        } as DurableEvent);
        observe("gap", "accepted");
      } catch (error) {
        const gap = error as InstanceType<typeof SeqGapError>;
        observe("gap", {
          name: gap.name,
          isGap: gap instanceof SeqGapError,
          expected: gap.expected,
          actual: gap.actual,
          message: gap.message,
        });
      }
    } catch (error) {
      observe("prefixes", { error: String(error) });
    }
  },
  check: (log, trace, expected) =>
    differs(
      "prefixes",
      "incremental-equals-recompute",
      valueAt(trace, "prefixes"),
      expected.prefixes,
    ) ??
    differs("resumed", "snapshot-plus-delta", valueAt(trace, "resumed"), expected.resumed) ??
    differs("replayed", "idempotent-replay", valueAt(trace, "replayed"), expected.replayed) ??
    (log.length === 0
      ? undefined
      : differs("gap", "seq-gap", valueAt(trace, "gap"), expected.gap)) ??
    pass,
  owns: ["src/reducer/reduce-run.ts"],
});

interface ScopePlan {
  readonly name: string;
  readonly scope: ReadonlyArray<Seg>;
  readonly expected: ReadonlyArray<Seg>;
}

const scopePlans: ReadonlyArray<ScopePlan> = [
  {
    name: "map-reversed",
    scope: [{ key: "k", node: "X", kind: "map" } as unknown as Seg],
    expected: [{ kind: "map", node: "X", key: "k" }],
  },
  {
    name: "loop-reversed",
    scope: [{ humanRound: 1, iteration: 2, node: "L", kind: "loop" } as unknown as Seg],
    expected: [{ kind: "loop", node: "L", iteration: 2, humanRound: 1 }],
  },
  {
    name: "par-undefined-shadow",
    scope: [{ shadow: undefined, branch: "a", node: "P", kind: "par" } as unknown as Seg],
    expected: [{ kind: "par", node: "P", branch: "a" }],
  },
  {
    name: "par-with-shadow",
    scope: [{ shadow: true, branch: "b", node: "P", kind: "par" } as unknown as Seg],
    expected: [{ kind: "par", node: "P", branch: "b", shadow: true }],
  },
];

oracleProperty({
  id: "canonical-scope",
  law: {
    statement:
      "canonicalScope, nodeKey, isSupersededByLoop and isStaleScope normalize Seg key insertion order and omit undefined par.shadow.",
    authority: "M1 Phase 2 final edge-case #1",
    limits: "Representative loop, map and par segments.",
  },
  histories: scopePlans,
  label: (plan) => plan.name,
  model: (plan) => ({
    canonical: plan.expected,
    keys: plan.expected.map((s) => Object.keys(s)),
    keyMatch: true,
    supersededMatch: true,
    staleMatch: true,
  }),
  driver: async (plan, observe) => {
    try {
      const {
        canonicalScope,
        initialRunState,
        isStaleScope,
        isSupersededByLoop,
        nodeKey,
        reduceRun,
      } = await import("../../src/reducer/reduce-run.ts");
      const canonical = canonicalScope(plan.scope);
      const loop: Extract<Seg, { readonly kind: "loop" }> = {
        kind: "loop",
        node: "L",
        iteration: 2,
        humanRound: 1,
      };
      const parentStr = JSON.stringify(plan.expected);
      const target = [
        ...plan.scope,
        { humanRound: 0, iteration: 1, node: "L", kind: "loop" } as unknown as Seg,
      ];
      const base = reduceRun(initialRunState("r"), {
        v: 1,
        runId: "r",
        seq: 1,
        gseq: 1,
        id: "00000000000000000000000001",
        ts: 0,
        type: "loop.iteration.started",
        scope: [...plan.expected, loop],
        data: {},
      });
      observe("scope", {
        canonical,
        keys: canonical.map((s) => Object.keys(s)),
        keyMatch: nodeKey(plan.scope, "n") === nodeKey(plan.expected, "n"),
        supersededMatch: isSupersededByLoop(loop, plan.scope.length, parentStr, target),
        staleMatch: isStaleScope(base, target),
      });
    } catch (error) {
      observe("scope", { error: String(error) });
    }
  },
  check: (_plan, trace, expected) =>
    differs("scope", "canonical", valueAt(trace, "scope"), expected) ?? pass,
  owns: [
    "src/reducer/reduce-run.ts#canonicalScope",
    "src/reducer/reduce-run.ts#nodeKey",
    "src/reducer/reduce-run.ts#isSupersededByLoop",
    "src/reducer/reduce-run.ts#isStaleScope",
  ],
});
