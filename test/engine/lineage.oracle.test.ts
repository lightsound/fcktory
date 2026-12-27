import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import type { DurableEvent } from "../../src/schema/types.ts";
import { historyArb, picker, planFor, scriptOf, whole } from "../support/histories.ts";
import { inShadow, type ModelRun, modelRun, placeOf } from "../support/model-run.ts";

/*
 * M4-1a laws of whole runs (docs/design/m2-w0c-engine.md §3-8 E4, E5, E12, E15, E16 (1),
 * E17), on the storeless model of test/support/model-run.ts: generated manuscripts doctor
 * accepts, around one Gate and one ship at the root, with scripted answers. The generated part may hold
 * Gates and ships of its own.
 *
 * Limits: manuscripts of depth 3; a Gate always approves; which failure a failed run names is
 * not compared across orders, only that it failed (two parts may both stop, and the one seen
 * first ends the join).
 */

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

/** How the run ended, for comparing two of them. */
const endOf = (r: ModelRun) => ({
  status: r.status,
  shipped: r.shipped,
  head: r.head,
  faults: r.faults,
});

oracleProperty({
  id: "run-end-is-order-free",
  law: {
    statement:
      "For every manuscript doctor accepts, starting the moves decide offers and finishing the parts under way in any order gives the same status, the same ship result and the same main-line tree as running the head move alone; every ship goes out exactly when the last main-line write is approved and carries a main-line pass of its check, one approval lets out one ship at most, decide only waits while a Gate is open, no execId, node attempt or edge is used twice, and the run ends with nothing under way.",
    authority: "docs/design/m2-w0c-engine.md §3-8 E12, E15, E16 (1), E17; §3-4, §3-5, §3-7",
    limits:
      "Manuscripts of depth 3, with Gates and ships of their own, before one Gate and one ship at the root; six orders each; the failure a failed run names is not compared.",
  },
  histories: { arbitrary: historyArb, runs: 200, fixedSeeds: [20261222] },
  model: () => [],
  driver: async (h, observe) => {
    const plan = await planFor(whole(h));
    if (plan === undefined) return observe("differences", []);
    const alone = endOf(modelRun(plan, scriptOf(h)));
    const orders = [0, 1, 2, 3, 4, 5].map((salt) =>
      endOf(modelRun(plan, scriptOf(h), picker(h, salt))),
    );
    observe("differences", [
      ...alone.faults,
      ...orders.filter((o) => JSON.stringify(o) !== JSON.stringify(alone)).map((o) => [alone, o]),
    ]);
  },
  check: (_h, trace, expected) =>
    differs("differences", "run-end", valueAt(trace, "differences"), expected) ?? pass,
  owns: ["src/engine/decide.ts#decide", "src/engine/join.ts#joinDecided"],
});

oracleProperty({
  id: "a-crash-starts-nothing-twice",
  law: {
    statement:
      "Cutting a run off at any choice, with every part under way lost, and going on from the log starts no node attempt twice, uses no execId or edge twice, opens no Gate over a part under way, ships only on the evidence owed, and still ends the run with nothing under way.",
    authority: "docs/design/m4-parallel.md; docs/design/m2-w0c-engine.md §4-4, §3-8 E12, E16, E17",
    limits:
      "As run-end-is-order-free; one crash a run, at one of the first 40 choices, in three orders; how the run ends is not compared, as an AI cut off before it submitted fails.",
  },
  histories: { arbitrary: historyArb, runs: 200, fixedSeeds: [20261222] },
  model: () => [],
  driver: async (h, observe) => {
    const plan = await planFor(whole(h));
    if (plan === undefined) return observe("differences", []);
    observe(
      "differences",
      [0, 1, 2].flatMap(
        (salt) => modelRun(plan, scriptOf(h), picker(h, salt), h.picks[salt]! % 40).faults,
      ),
    );
  },
  check: (_h, trace, expected) =>
    differs("differences", "crash", valueAt(trace, "differences"), expected) ?? pass,
  owns: ["src/engine/decide.ts#decide"],
});

oracleProperty({
  id: "branch-order-is-free",
  law: {
    statement:
      "Reversing the main branches of every concurrent par of a manuscript doctor accepts changes neither the status, the ship result nor the main-line tree, and every main-line tool and AI that ran in both orders was given the same tree.",
    authority: "docs/design/m2-w0c-engine.md §3-8 E5; §3-4 C1; ledger 2026-12-19-w0b §18-4 N1",
    limits: "As run-end-is-order-free; the head move alone runs; edges taken are not compared.",
  },
  histories: { arbitrary: historyArb, runs: 200, fixedSeeds: [20261222] },
  model: () => [],
  driver: async (h, observe) => {
    const first = await planFor(whole(h));
    if (first === undefined) return observe("differences", []);
    const one = modelRun(first, scriptOf(h));
    const plan = await planFor(whole(h, { reversed: true }));
    if (plan === undefined) return observe("differences", ["doctor refuses the reversed one"]);
    const two = modelRun(plan, scriptOf(h));
    observe("differences", [
      ...(JSON.stringify(endOf(one)) === JSON.stringify(endOf(two))
        ? []
        : [endOf(one), endOf(two)]),
      ...[...one.inputs].filter(([k, v]) => two.inputs.has(k) && two.inputs.get(k) !== v),
    ]);
  },
  check: (_h, trace, expected) =>
    differs("differences", "branch-order", valueAt(trace, "differences"), expected) ?? pass,
  owns: ["src/engine/join.ts#parExits", "src/engine/tree.ts#treeFor"],
});

/** What the main line did, in order, without ids that shadows share or shape. */
const mainLine = (r: ModelRun) =>
  r.events
    .filter((e: DurableEvent) => !inShadow(e.scope))
    .flatMap((e) =>
      e.type === "node.started" ||
      e.type === "node.completed" ||
      e.type === "node.failed" ||
      e.type === "exec.sealed" ||
      e.type === "check.finished" ||
      e.type === "proof.issued" ||
      e.type === "gate.resolved" ||
      e.type === "ship.completed" ||
      e.type === "run.failed" ||
      e.type === "run.completed"
        ? [
            JSON.stringify([
              e.type,
              e.nodeId ?? null,
              placeOf(e.scope),
              e.type === "gate.resolved" ? e.data.port : e.data,
            ]),
          ]
        : [],
    );

oracleProperty({
  id: "shadows-change-nothing",
  law: {
    statement:
      "Changing what the parts of every shadow branch answer, or leaving the shadow branches out of the manuscript, changes no main-line event (starts, ends, seals, checks, proofs, Gate answers, ships and the run's end with its cause), nor their order.",
    authority: "docs/design/m2-w0c-engine.md §3-8 E4; §3-7; ledger 2026-12-19-w0b W0c-A-B5",
    limits:
      "As run-end-is-order-free; the head move alone runs; edges, joins and execIds are not compared, as their ids depend on the shadows. Pars add no scope to a place.",
  },
  histories: { arbitrary: historyArb, runs: 200, fixedSeeds: [20261222] },
  model: () => [],
  driver: async (h, observe) => {
    const plan = await planFor(whole(h));
    if (plan === undefined) return observe("differences", []);
    const bare = await planFor(whole(h, { shadows: false }));
    if (bare === undefined) return observe("differences", ["doctor refuses the bare one"]);
    const line = mainLine(modelRun(plan, scriptOf(h)));
    const others = [
      mainLine(modelRun(plan, scriptOf(h, h.shadowSeed + 1))),
      mainLine(modelRun(bare, scriptOf(h))),
    ];
    observe(
      "differences",
      others.flatMap((o) => {
        const at = Math.max(line.length, o.length);
        const i = Array.from({ length: at }, (_, n) => n).find((n) => line[n] !== o[n]);
        return i === undefined ? [] : [[line[i] ?? "end", o[i] ?? "end"]];
      }),
    );
  },
  check: (_h, trace, expected) =>
    differs("differences", "main-line", valueAt(trace, "differences"), expected) ?? pass,
  owns: ["src/engine/decide.ts#decide"],
});
