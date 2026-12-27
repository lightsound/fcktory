import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import fc from "fast-check";
import type { Plan } from "../../src/engine/plan.ts";
import { regionIndex } from "../../src/engine/region.ts";
import { initialEngineState, traversalKey } from "../../src/engine/trail.ts";
import { treeFor } from "../../src/engine/tree.ts";
import type { GraphIR, NodeIR } from "../../src/ir/types.ts";
import { nodeKey } from "../../src/reducer/reduce-run.ts";
import type { Seg } from "../../src/schema/types.ts";

/*
 * W0c tree law (docs/design/m2-w0c-engine.md §3-4, C1, D8; parent's decision on N2,
 * 2026-12-20): which tree a reader sees, for generated sets of sealed writes, reader
 * scopes and closed containers, against a model written from the design's rules alone.
 *
 * Limits: one fixed universe of containers (a concurrent par with a shadow branch, a
 * serial par, a concurrent and a serial map, a loop); scopes of up to three segments
 * drawn freely from them, so some nestings are ones compileGraph never makes. Run-level
 * properties (E5, E12, E15) stay with stage 7.
 */

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

const ai = (id: string, workspace: "write_exclusive" | "isolated_write" | "readonly"): NodeIR => ({
  kind: "ai",
  id,
  executorId: id,
  executorDigest: id,
  label: id,
  station: "forge",
  role: "@dev",
  workspace,
  inputJsonSchema: { type: "object" },
  portJsonSchemas: { done: { type: "object" } },
  timeoutMs: 1000,
});

const members = ["we", "iw", "ro"];
const branch = (name: string, shadow = false) => ({
  name,
  entryNodeIds: ["we"],
  exitNodeIds: ["we"],
  nodeIds: members,
  shadow,
});

/** The universe every history draws from; `we` leaving to `x` closes what it is in. */
const IR: GraphIR = {
  v: 1,
  entryNodeIds: ["we"],
  nodes: {
    we: ai("we", "write_exclusive"),
    iw: ai("iw", "isolated_write"),
    ro: ai("ro", "readonly"),
    x: ai("x", "readonly"),
    ck: {
      kind: "tool",
      id: "ck",
      checkId: "ck",
      checkSpecDigest: "ck",
      command: ["check", "ck"],
      label: "ck",
      station: "lab_fast",
      exitCodePortMap: { "0": "pass" },
      covers: [],
      timeoutMs: 1000,
    },
  },
  // e2 leaves from outside every container, so it never closes one.
  edges: [
    { id: "e1", fromNodeId: "we", fromPort: "done", toNodeId: "x", isBackEdge: false },
    { id: "e2", fromNodeId: "x", fromPort: "done", toNodeId: "ck", isBackEdge: false },
  ],
  loops: {
    L: {
      id: "L",
      entryNodeIds: ["we"],
      nodeIds: members,
      backEdgeIds: [],
      maxAuto: 2,
      maxHuman: 0,
      maxTotal: 2,
      stallFingerprints: 1,
      repeatOn: ["done"],
    },
  },
  pars: {
    P: {
      id: "P",
      join: "all",
      entryNodeIds: ["we"],
      branches: [branch("a"), branch("b"), branch("s", true)],
    },
    Q: {
      id: "Q",
      join: "all",
      maxConcurrent: 1,
      entryNodeIds: ["we"],
      branches: [branch("a"), branch("b")],
    },
  },
  maps: {
    M: {
      id: "M",
      sourceId: "s",
      keySelectorId: "k",
      maxItems: 4,
      maxConcurrent: 2,
      entryNodeIds: ["we"],
      exitNodeIds: ["we"],
      nodeIds: members,
    },
    N: {
      id: "N",
      sourceId: "s",
      keySelectorId: "k",
      maxItems: 4,
      maxConcurrent: 1,
      entryNodeIds: ["we"],
      exitNodeIds: ["we"],
      nodeIds: members,
    },
  },
  graphDigest: "tree-law",
};

const PLAN: Plan = {
  ir: IR,
  index: regionIndex(IR),
  policyDigest: "p",
  mode: "simulate",
  instructions: {},
  checkSpecDigests: {},
  env: { baseTreeSha: "base", toolchainDigest: "t", depsDigest: "d" },
};

const SEGS: ReadonlyArray<Seg> = [
  { kind: "par", node: "P", branch: "a" },
  { kind: "par", node: "P", branch: "b" },
  { kind: "par", node: "P", branch: "s", shadow: true },
  { kind: "par", node: "Q", branch: "a" },
  { kind: "par", node: "Q", branch: "b" },
  { kind: "map", node: "M", key: "k1" },
  { kind: "map", node: "M", key: "k2" },
  { kind: "map", node: "N", key: "k1" },
  { kind: "loop", node: "L", iteration: 1, humanRound: 0 },
  { kind: "loop", node: "L", iteration: 2, humanRound: 0 },
];

interface TreeHistory {
  readonly writes: ReadonlyArray<{ readonly scope: ReadonlyArray<Seg>; readonly node: string }>;
  /** Per closable instance met in the writes: 0 open, 1 joined, 2 left by an edge. */
  readonly closings: ReadonlyArray<number>;
  readonly reader: ReadonlyArray<Seg>;
  readonly kind: "main" | "work";
}

const scopeArb = fc.array(fc.constantFrom(...SEGS), { maxLength: 3 });

const historyArb: fc.Arbitrary<TreeHistory> = fc
  .record({
    writes: fc.array(
      fc.record({ scope: scopeArb, node: fc.constantFrom("we", "iw", "ro", "ck") }),
      {
        maxLength: 5,
      },
    ),
    closings: fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 12, maxLength: 12 }),
    reader: scopeArb,
    fromWrite: fc.nat({ max: 9 }),
    cut: fc.nat({ max: 3 }),
    tail: fc.option(fc.constantFrom(...SEGS), { nil: undefined }),
    kind: fc.constantFrom("main" as const, "work" as const),
  })
  .map(({ writes, closings, reader, fromWrite, cut, tail, kind }) => {
    // Half the readers sit inside a written scope, where most of the rules bite.
    const base = writes[fromWrite % Math.max(writes.length, 1)];
    const near =
      fromWrite % 2 === 0 && base !== undefined
        ? [...base.scope.slice(0, cut), ...(tail === undefined ? [] : [tail])]
        : reader;
    return { writes, closings, reader: near, kind };
  });

/** The model's own segment equality, not the implementation's key helpers. */
const segEq = (a: Seg, b: Seg): boolean =>
  a.kind === b.kind &&
  a.node === b.node &&
  (a.kind === "loop"
    ? b.kind === "loop" && a.iteration === b.iteration && a.humanRound === b.humanRound
    : a.kind === "map"
      ? b.kind === "map" && a.key === b.key
      : b.kind === "par" && a.branch === b.branch && (a.shadow === true) === (b.shadow === true));

const samePrefix = (a: ReadonlyArray<Seg>, b: ReadonlyArray<Seg>, n: number): boolean =>
  a.length >= n && b.length >= n && a.slice(0, n).every((s, i) => segEq(s, b[i]!));

/** Every par or map instance the writes pass through, in order: (scope before it, container). */
const instances = (h: TreeHistory) => {
  const out: Array<{ readonly prefix: ReadonlyArray<Seg>; readonly node: string }> = [];
  for (const w of h.writes) {
    w.scope.forEach((seg, i) => {
      const prefix = w.scope.slice(0, i);
      const known = out.some(
        (o) =>
          o.node === seg.node &&
          o.prefix.length === prefix.length &&
          samePrefix(o.prefix, prefix, prefix.length),
      );
      if (seg.kind !== "loop" && !known) out.push({ prefix, node: seg.node });
    });
  }
  return out;
};

/** The design's rules, one write at a time (§3-4 rules 1-4, D8, N2). */
const expectedTree = (h: TreeHistory): string => {
  const inst = instances(h);
  const how = (prefix: ReadonlyArray<Seg>, node: string) =>
    h.closings[
      inst.findIndex(
        (o) =>
          o.node === node &&
          o.prefix.length === prefix.length &&
          samePrefix(o.prefix, prefix, prefix.length),
      ) % 12
    ] ?? 0;
  // An edge out of `we` at a scope closes every instance at that scope (`we` is in each).
  const leftAt = (prefix: ReadonlyArray<Seg>) =>
    inst.some(
      (o) =>
        o.prefix.length === prefix.length &&
        samePrefix(o.prefix, prefix, prefix.length) &&
        how(o.prefix, o.node) === 2,
    );
  const closedInst = (prefix: ReadonlyArray<Seg>, seg: Seg) =>
    (seg.kind === "par" && how(prefix, seg.node) === 1) || leftAt(prefix);
  const sees = (w: TreeHistory["writes"][number]): boolean => {
    if (w.node === "ro" || w.node === "ck") return false;
    if (w.node === "iw" && h.kind === "main") return false;
    return w.scope.every((seg, i) => {
      if (seg.kind === "loop") return true;
      if (samePrefix(w.scope, h.reader, i + 1)) return true; // the reader is inside it
      if (w.node === "iw") return false; // an isolated write stays in its own branch or item
      if (seg.kind === "par" && seg.shadow === true) return false;
      const serial = seg.node === "Q" || seg.node === "N";
      return serial || closedInst(w.scope.slice(0, i), seg);
    });
  };
  let best = -1;
  h.writes.forEach((w, i) => {
    if (sees(w)) best = i;
  });
  return best < 0 ? "base" : `t${best}`;
};

/** The engine state the history describes: its seals, joins and leaving edges. */
const stateOf = (h: TreeHistory) => {
  const base = initialEngineState("r");
  const inst = instances(h);
  const joined: Record<string, string> = {};
  const traversed: Record<string, true> = {};
  inst.forEach((o, i) => {
    const c = h.closings[i % 12] ?? 0;
    if (c === 1 && o.node in IR.pars) joined[nodeKey(o.prefix, o.node)] = "all";
    if (c === 2) traversed[traversalKey(o.prefix, "e1")] = true;
  });
  return {
    ...base,
    trail: {
      ...base.trail,
      joined,
      traversed,
      sealed: Object.fromEntries(
        h.writes.map((w, i) => [
          `x${i}`,
          { scope: w.scope, nodeId: w.node, treeSha: `t${i}`, seq: 10 + i },
        ]),
      ),
    },
  };
};

oracleProperty({
  id: "tree-visibility",
  law: {
    statement:
      "For any set of sealed writes, closed containers and reader, the tree a reader sees is the latest write it may see, else the base tree: a seal of a read-only AI or of anything but an AI never counts; an isolated write counts only for tool and AI readers inside its own branches and items, never for Gates and ships (even at the root); any other write counts unless, below the part of its scope the reader shares, it sits in a shadow branch or in a concurrent par or map instance that has not closed (joined, or left by an edge at its parent scope). Loop iterations and serial pars and maps never hide a write.",
    authority:
      "docs/design/m2-w0c-engine.md §3-4 (rules 1-4), C1, D8; parent's decision on Codex audit 2026-12-20 N2",
    limits:
      "One fixed universe of containers; scopes of up to three freely drawn segments; at most five writes.",
  },
  histories: { arbitrary: historyArb, runs: 400, fixedSeeds: [20261220] },
  model: expectedTree,
  driver: async (h, observe) => {
    observe("tree", treeFor(PLAN, stateOf(h), h.reader, h.kind));
  },
  check: (_h, trace, expected) =>
    differs("tree", "visible-tree", valueAt(trace, "tree"), expected) ?? pass,
  owns: ["src/engine/tree.ts#treeFor"],
});
