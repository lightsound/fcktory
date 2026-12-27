import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import { Effect } from "effect";
import { isDeepStrictEqual } from "node:util";
import { containerKey, elementOf, regionIndex, ROOT } from "../../src/engine/region.ts";
import { foldEngine, foldEvents, initialEngineState } from "../../src/engine/trail.ts";
import { compileGraph, loop, map, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import type { Flow, GraphIR } from "../../src/ir/types.ts";
import { initialRunState, reduceRun } from "../../src/reducer/reduce-run.ts";
import type { DurableEvent, Seg } from "../../src/schema/types.ts";
import { referencePipeline } from "../../src/sim/reference.ts";
import { type Draft, log, ran, tool } from "../support/hand-log.ts";
import { LOGGED_PLANS, planRun } from "../support/plan-runs.ts";
import { customAi, customTool, type SimPlan, simPlanInput } from "../support/sim-plans.ts";

/*
 * W0c stage 2 laws for the pure foundations of the engine (docs/design/m2-w0c-engine.md
 * §1-1, §2-2, §3-1; ledger 2026-12-19-w0b §3 B-B9b).
 *
 * - region-tree-from-parent: the region tree built from `parent` links is the tree
 *   containment of node sets gives, and `elementOf` names the child of a region on the
 *   way to each node.
 * - trail-folds-the-log: folding the legacy log reproduces the stored RunState
 *   projection, ignores replayed events, and holds exactly the raw facts of the log.
 *
 * Limits: the oracle's fixed plans plus three nested manuscripts; generated manuscripts
 * join once the generator moves to test/support (#17 holds test/ir).
 */

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

const NESTED: Readonly<Record<string, Flow>> = {
  "map-of-loop": map(
    { sourceId: "files" },
    loop(
      { id: "inner", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 },
      step(customTool("t_ml", "chk-ml")),
      { repeatOn: ["fail"] },
    ),
    { id: "outer_map", keySelectorId: "path", maxItems: 4 },
  ),
  "loop-of-map": loop(
    { id: "outer_loop", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 },
    map({ sourceId: "files" }, step(customTool("t_lm", "chk-lm")), {
      id: "inner_map",
      keySelectorId: "path",
      maxItems: 4,
    }),
    { repeatOn: ["fail"] },
  ),
  "loop-of-par-with-shadow": loop(
    { id: "lp", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 },
    seq(
      shadow(step(customAi("obs", "@codex_dev"))),
      par(
        { a: step(customAi("pa", "@codex_dev")), b: step(customTool("pb", "chk-pb")) },
        { id: "inner_par", join: "all" },
      ),
      step(customTool("after", "chk-after")),
    ),
    { repeatOn: ["fail"] },
  ),
};

interface RegionCase {
  readonly name: string;
  readonly flow: Flow;
}

const regionCases: ReadonlyArray<RegionCase> = [
  ...LOGGED_PLANS.map((name) => ({ name, flow: simPlanInput(name).pipeline ?? referencePipeline })),
  ...Object.entries(NESTED).map(([name, flow]) => ({ name, flow })),
];

/** Regions as containment sees them: every node set with the container it belongs to. */
const containmentRegions = (ir: GraphIR) => {
  const regions: Array<{ key: string; owner: string | null; nodes: ReadonlySet<string> }> = [
    { key: ROOT, owner: null, nodes: new Set(Object.keys(ir.nodes)) },
  ];
  for (const [id, l] of Object.entries(ir.loops)) {
    const owner = containerKey("loop", id);
    regions.push({ key: owner, owner, nodes: new Set(l.nodeIds) });
  }
  for (const [id, m] of Object.entries(ir.maps)) {
    const owner = containerKey("map", id);
    regions.push({ key: owner, owner, nodes: new Set(m.nodeIds) });
  }
  for (const [id, p] of Object.entries(ir.pars)) {
    const owner = containerKey("par", id);
    for (const b of p.branches) {
      regions.push({ key: JSON.stringify(["par", id, b.name]), owner, nodes: new Set(b.nodeIds) });
    }
  }
  return regions;
};

/**
 * What containment of node sets says, never reading `parent`: the candidate holders of
 * each container and the candidate innermost regions of each node (the smallest
 * holding regions; more than one only when nested containers hold the same nodes,
 * which containment cannot order and `parent` must).
 */
const containmentModel = (ir: GraphIR) => {
  const regions = containmentRegions(ir);
  const smallest = (candidates: typeof regions): ReadonlyArray<string> => {
    const min = Math.min(...candidates.map((r) => r.nodes.size));
    return candidates.filter((r) => r.nodes.size === min).map((r) => r.key);
  };
  const owners = [...new Set(regions.flatMap((r) => (r.owner === null ? [] : [r.owner])))];
  const holder = new Map<string, ReadonlyArray<string>>();
  for (const owner of owners) {
    const members = regions.filter((r) => r.owner === owner).flatMap((r) => [...r.nodes]);
    const supersets = regions.filter(
      (r) => r.owner !== owner && members.every((n) => r.nodes.has(n)),
    );
    const size = new Set(members).size;
    holder.set(owner, [
      ...supersets.filter((r) => r.nodes.size === size).map((r) => r.key),
      ...smallest(supersets.filter((r) => r.nodes.size > size)),
    ]);
  }
  const innermost = new Map<string, ReadonlyArray<string>>();
  for (const n of Object.keys(ir.nodes)) {
    innermost.set(n, smallest(regions.filter((r) => r.nodes.has(n))));
  }
  return { regions, holder, innermost };
};

/** Walks elementOf from the root to `n`; returns the regions entered, or a failure reason. */
const walk = (
  index: ReturnType<typeof regionIndex>,
  regions: ReturnType<typeof containmentRegions>,
  n: string,
): string | null => {
  let region = ROOT;
  for (let step = 0; step <= regions.length; step += 1) {
    const element = elementOf(index, region, n);
    if (element === undefined) return `no element in ${region}`;
    if (element.kind === "node") {
      return index.innermost.get(n) === region ? null : `node reached in ${region}`;
    }
    const owner = containerKey(element.kind, element.id);
    if (index.holderOf.get(owner) !== region) return `${owner} is not held by ${region}`;
    const next = regions.find((r) => r.owner === owner && r.nodes.has(n));
    if (next === undefined) return `${owner} does not hold ${n}`;
    region = next.key;
  }
  return "no end";
};

interface Frame {
  readonly kind: "loop" | "map" | "par";
  /** The manuscript's id; null where compileGraph names the container itself. */
  readonly id: string | null;
  readonly branch: string | null;
}

/**
 * Each step's chain of containers read off the manuscript's nesting alone (Codex audit
 * 2026-12-20 B7): a seq wraps a run of shadows and the next main flow in a par whose
 * branches are main, shadow, shadow_2…; an onExhausted flow sits beside its loop.
 */
const manuscriptChains = (flow: Flow): ReadonlyMap<string, ReadonlyArray<Frame>> => {
  const out = new Map<string, ReadonlyArray<Frame>>();
  const go = (f: Flow, stack: ReadonlyArray<Frame>): void => {
    switch (f._tag) {
      case "step":
        out.set(f.def.id, stack);
        return;
      case "seq": {
        let pending: Array<Flow> = [];
        const wrap = (main: Flow | undefined) => {
          const at = (branch: string) => [...stack, { kind: "par" as const, id: null, branch }];
          if (main !== undefined) go(main, at("main"));
          pending.forEach((sh, i) => go(sh, at(i === 0 ? "shadow" : `shadow_${i + 1}`)));
          pending = [];
        };
        for (const item of f.steps) {
          if (item._tag === "shadow") pending.push(item.flow);
          else if (pending.length > 0) wrap(item);
          else go(item, stack);
        }
        if (pending.length > 0) wrap(undefined);
        return;
      }
      case "on":
        go(f.flow, stack);
        for (const branch of Object.values(f.portBranches)) go(branch, stack);
        return;
      case "par":
        for (const [name, b] of Object.entries(f.branches)) {
          go(b._tag === "shadow" ? b.flow : b, [
            ...stack,
            { kind: "par", id: f.options.id ?? null, branch: name },
          ]);
        }
        return;
      case "map":
        go(f.itemFlow, [...stack, { kind: "map", id: f.options.id ?? null, branch: null }]);
        return;
      case "loop":
        go(f.body, [...stack, { kind: "loop", id: f.config.id, branch: null }]);
        if (f.config.onExhausted !== undefined) go(f.config.onExhausted, stack);
        return;
      case "shadow":
        go(f.flow, stack);
        return;
    }
  };
  go(flow, []);
  return out;
};

/** The chain elementOf walks from the root to `n`, branch names included. */
const walkedChain = (
  index: ReturnType<typeof regionIndex>,
  n: string,
): ReadonlyArray<Frame> | string => {
  const chain: Array<Frame> = [];
  let region = ROOT;
  for (let step = 0; step <= index.regions.size; step += 1) {
    const element = elementOf(index, region, n);
    if (element === undefined) return `no element in ${region}`;
    if (element.kind === "node") return chain;
    const next = [...index.regions.values()].find(
      (r) =>
        r.container?.kind === element.kind && r.container.id === element.id && r.nodeIds.has(n),
    );
    if (next === undefined) return `${element.kind} ${element.id} does not hold ${n}`;
    chain.push({ kind: element.kind, id: element.id, branch: next.branch });
    region = next.key;
  }
  return "no end";
};

const sameChain = (walked: ReadonlyArray<Frame>, expected: ReadonlyArray<Frame>): boolean =>
  walked.length === expected.length &&
  walked.every(
    (w, i) =>
      w.kind === expected[i]!.kind &&
      (expected[i]!.id === null || w.id === expected[i]!.id) &&
      w.branch === expected[i]!.branch,
  );

oracleProperty({
  id: "region-tree-from-parent",
  law: {
    statement:
      "For every compiled manuscript, the region index built from the containers' parent links puts each container in the region that containment of node sets gives (the smallest other region holding all its nodes), puts each node in its smallest holding region (where nested containers hold the same nodes, containment cannot order them and the index must pick one of the tied regions), and walking elementOf from the root reaches every node: each step names a container held by the current region that holds the node, and the walk ends at the node's innermost region. The chain of containers that walk passes through is the manuscript's own nesting of the step (kinds, branch names and every id the manuscript gives), so `parent` decides the order of nested containers that hold the same nodes.",
    authority:
      "docs/design/m2-w0c-engine.md §1-1 and §3-1 (regions come from parent, nothing is guessed at run time); technical-decisions W0b-1; ledger 2026-12-19-w0b B-B9b; Codex audit 2026-12-20 B7",
    limits:
      "The simulate oracle's plans and three nested manuscripts (map of loop, loop of map, loop of a par with a seq shadow); no generated manuscripts yet.",
  },
  histories: regionCases,
  label: (c) => c.name,
  model: () => ({ holders: [], innermost: [], walks: [], chains: [] }),
  driver: async (c, observe) => {
    const ir = await Effect.runPromise(compileGraph(c.flow));
    const model = containmentModel(ir);
    const index = regionIndex(ir);
    const expected = manuscriptChains(c.flow);
    observe("region", {
      chains: Object.keys(ir.nodes)
        .toSorted()
        .flatMap((n) => {
          const walked = walkedChain(index, n);
          return typeof walked !== "string" && sameChain(walked, expected.get(n) ?? [])
            ? []
            : [[n, walked]];
        }),
      holders: [...model.holder].filter(
        ([owner, keys]) => !keys.includes(index.holderOf.get(owner) ?? ""),
      ),
      innermost: [...model.innermost].filter(
        ([n, keys]) => !keys.includes(index.innermost.get(n) ?? ""),
      ),
      walks: Object.keys(ir.nodes)
        .toSorted()
        .flatMap((n) => {
          const failure = walk(index, model.regions, n);
          return failure === null ? [] : [[n, failure]];
        }),
    });
  },
  check: (_c, trace, expected) =>
    differs("region", "region-tree", valueAt(trace, "region"), expected) ?? pass,
  owns: ["src/engine/region.ts#regionIndex", "src/engine/region.ts#elementOf"],
});

/** The model's own key of a scoped id; it never calls the implementation's key helpers. */
const modelKey = (scope: ReadonlyArray<Seg>, id: string): string =>
  `${scope
    .map((seg) =>
      seg.kind === "loop"
        ? `L:${seg.node}:${seg.iteration}:${seg.humanRound}`
        : seg.kind === "map"
          ? `M:${seg.node}:${seg.key}`
          : `P:${seg.node}:${seg.branch}:${seg.shadow === true}`,
    )
    .join("/")}|${id}`;

/** Re-keys a trail record (keys are `[scope, id]` in JSON) by the model's key. */
const rekey = <A>(record: Readonly<Record<string, A>>): Record<string, A> =>
  Object.fromEntries(
    Object.entries(record).map(([key, value]) => {
      const [scope, id] = JSON.parse(key) as [ReadonlyArray<Seg>, string];
      return [modelKey(scope, id), value];
    }),
  );

/** The trail as the raw log says it should be, computed without `foldEngine` or its keys. */
const trailModel = (events: ReadonlyArray<DurableEvent>) => {
  const traversed: Record<string, true> = {};
  const joined: Record<string, string> = {};
  const mapKeys: Record<string, ReadonlyArray<string>> = {};
  const rounds: Record<string, { humanRound: number; start: number }> = {};
  const sealed: Record<string, unknown> = {};
  let execCount = 0;
  let gateCount = 0;
  for (const e of events) {
    if (e.type === "edge.traversed") traversed[modelKey(e.scope, e.data.edgeId)] = true;
    if (e.type === "join.resolved") joined[modelKey(e.scope, e.nodeId!)] = e.data.port;
    if (e.type === "map.expanded") mapKeys[modelKey(e.scope, e.nodeId!)] = e.data.keys;
    if (e.type === "loop.iteration.started") {
      const seg = e.scope.at(-1)! as Extract<Seg, { kind: "loop" }>;
      const key = modelKey(e.scope.slice(0, -1), seg.node);
      if (rounds[key]?.humanRound !== seg.humanRound) {
        rounds[key] = { humanRound: seg.humanRound, start: seg.iteration };
      }
    }
    if (e.type === "exec.sealed" && e.data.treeSha !== undefined) {
      sealed[e.execId!] = { scope: e.scope, nodeId: e.nodeId, treeSha: e.data.treeSha, seq: e.seq };
    }
    if (e.type === "node.started" && e.execId !== undefined) execCount += 1;
    if (e.type === "gate.opened") gateCount += 1;
  }
  // None of these logs records a quota, so nothing of one may show (m4-quota-switch.md §3).
  const quota = { cuts: [], missed: {}, bindings: {} };
  return { traversed, joined, mapKeys, rounds, sealed, execCount, gateCount, ...quota };
};

/** Codex audit 2026-12-20 N1: two map items take the same inner edge. */
const twoItemsLog = async () => {
  const flow = map({ sourceId: "files" }, seq(step(tool("t1")), step(tool("t2"))), {
    id: "m",
    keySelectorId: "path",
    maxItems: 4,
  });
  const ir = await Effect.runPromise(compileGraph(flow));
  const inner = ir.edges.find((e) => e.fromNodeId === "t1" && e.toNodeId === "t2")!;
  const item = (key: string): ReadonlyArray<Draft> => {
    const scope: ReadonlyArray<Seg> = [{ kind: "map", node: "m", key }];
    return [
      ...ran("t1", scope, "pass"),
      {
        type: "edge.traversed",
        scope,
        data: { edgeId: inner.id, fromPort: "pass", toNodeId: "t2", isBackEdge: false },
      },
      ...ran("t2", scope, "pass"),
    ];
  };
  return log([
    { type: "map.expanded", scope: [], nodeId: "m", data: { keys: ["a", "b"] } },
    ...item("a"),
    ...item("b"),
  ]);
};

type TrailCase = { readonly name: SimPlan["name"] } | { readonly name: "two-map-items-same-edge" };

oracleProperty({
  id: "trail-folds-the-log",
  law: {
    statement:
      "Folding a run's whole log with foldEngine yields (1) a run part equal to the RunState projection the store wrote (for a hand-built log, to reduceRun's fold), (2) the same state when any prefix of the log is folded twice, and (3) a trail holding exactly the log's raw facts, compared under keys of the model's own: every edge traversal by scope, every join and map expansion, the iteration each humanRound of a loop instance began at, every sealed tree with its seq, and the counts of executions and gates.",
    authority:
      "docs/architecture-blueprint.md invariant 1 (the event log is the single source of truth); docs/design/m2-w0c-engine.md §2-2, D1 and C5; Codex audit 2026-12-20 N1",
    limits:
      "Logs of the legacy simulator over the oracle's plans and one hand-built log of two map items taking the same inner edge; the replay cut is every prefix of each log.",
  },
  histories: [
    ...LOGGED_PLANS.map((name): TrailCase => ({ name })),
    { name: "two-map-items-same-edge" },
  ],
  label: (c) => c.name,
  model: () => ({ projection: true, replayCuts: [], trail: true }),
  driver: async (c, observe) => {
    const hand = c.name === "two-map-items-same-edge";
    const run = hand
      ? { runId: "r", events: await twoItemsLog(), snapshot: undefined }
      : await planRun(c.name);
    const whole = foldEvents(run.runId, run.events);
    const replayCuts: Array<number> = [];
    for (let k = 0; k <= run.events.length; k += 1) {
      const twice = [...run.events.slice(0, k), ...run.events].reduce(
        foldEngine,
        initialEngineState(run.runId),
      );
      if (!isDeepStrictEqual(twice, whole)) replayCuts.push(k);
    }
    const t = whole.trail;
    observe("fold", {
      projection: isDeepStrictEqual(
        whole.run,
        hand ? run.events.reduce(reduceRun, initialRunState(run.runId)) : run.snapshot,
      ),
      replayCuts,
      trail: isDeepStrictEqual(
        {
          ...t,
          traversed: rekey(t.traversed),
          joined: rekey(t.joined),
          mapKeys: rekey(t.mapKeys),
          rounds: rekey(t.rounds),
        },
        trailModel(run.events),
      ),
    });
  },
  check: (_c, trace, expected) =>
    differs("fold", "trail", valueAt(trace, "fold"), expected) ?? pass,
  owns: ["src/engine/trail.ts#foldEngine", "src/engine/trail.ts#foldEvents"],
});
