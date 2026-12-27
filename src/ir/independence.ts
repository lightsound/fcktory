import { takesFindings } from "./findings.ts";
import { isAdvancingPort } from "./ports.ts";
import type { EdgeIR, LoopIR, MapIR, NodeIR, ParIR } from "./types.ts";

/*
 * Who reviews whose work (docs/design/m4-quota-switch.md §4): the one rule both doctor and the
 * driver read, so that what is refused and what a Gate shows are of the same pairs. Pure.
 */

type AiNode = Extract<NodeIR, { readonly kind: "ai" }>;

interface ReviewPair {
  readonly producer: AiNode;
  readonly reviewer: AiNode;
  /** No path leads there: only the order this container runs its branches or items in. */
  readonly inTurn?: ContainerId;
  /** No path leads there from it: only from another branch or item this container is left by. */
  readonly leftBy?: ContainerId;
}

interface ContainerId {
  readonly kind: "par" | "map";
  readonly id: string;
}

interface Containers {
  readonly loops: ReadonlyArray<LoopIR>;
  readonly pars: ReadonlyArray<ParIR>;
  readonly maps: ReadonlyArray<MapIR>;
}

/**
 * The nodes that come to stand on the files `id` writes to the tree with no edge to say so:
 * those of the later branches of a par, and of the next items of a map, that runs one at a time
 * (m4-parallel.md §9; standsOn is the same rule, of a run).
 */
const inTurnAfter = (id: string, { pars, maps }: Containers) => [
  ...pars.flatMap((par) => {
    const at = par.branches.findIndex(({ nodeIds }) => nodeIds.includes(id));
    if (par.maxConcurrent !== 1 || at === -1) return [];
    const nodeIds = par.branches.slice(at + 1).flatMap((branch) => branch.nodeIds);
    return [{ kind: "par" as const, id: par.id, nodeIds }];
  }),
  ...maps
    .filter((map) => map.maxConcurrent === 1 && map.maxItems > 1 && map.nodeIds.includes(id))
    .map((map) => ({ kind: "map" as const, id: map.id, nodeIds: map.nodeIds })),
];

/**
 * What hands on the files of `producer` where branches or items run one at a time: itself when it
 * writes the main line; of a copy, every such writer a path leads to within its own branch or
 * item, for there its tree is what the next ones start on (treeFor). A reader leaves no files.
 */
const handsOn = (
  producer: AiNode,
  writers: ReadonlySet<string>,
  next: ReadonlyMap<string, ReadonlyArray<string>>,
  { pars, maps }: Containers,
): ReadonlyArray<string> => {
  if (writers.has(producer.id)) return [producer.id];
  if (producer.workspace !== "isolated_write") return [];
  const [home] = [...pars.flatMap(({ branches }) => branches), ...maps]
    .map(({ nodeIds }) => nodeIds)
    .filter((nodeIds) => nodeIds.includes(producer.id))
    .toSorted((a, b) => a.length - b.length);
  const reached = new Set([producer.id]);
  for (const id of reached)
    for (const to of next.get(id) ?? []) if (home?.includes(to) === true) reached.add(to);
  return [...reached].filter((id) => writers.has(id));
};

/** Whether the loop `loopId` is around `inner`, by the parents; a ring of those ends too. */
const isAround = (
  loopId: string | undefined,
  inner: ParIR | MapIR,
  { loops, pars, maps }: Containers,
): boolean => {
  const seen = new Set<unknown>();
  for (let ref = inner.parent; ref !== undefined && !seen.has(ref);) {
    const { kind, id } = ref;
    if (kind === "loop" && id === loopId) return true;
    seen.add(ref);
    const all = kind === "loop" ? loops : kind === "map" ? maps : pars;
    ref = all.find((container) => container.id === id)?.parent;
  }
  return false;
};

/**
 * The edges by which a par or map around `id` is left through another branch or item: whichever
 * port decides it, the files of all of them are in the tree from then on (treeFor), and what
 * they submitted is told (m4-parallel.md §9). Out of its own branch the path from `id` itself
 * tells; and a branch that fails a par in turn that needs them all does so before a later one
 * begins.
 */
const leftBeside = (id: string, edges: ReadonlyArray<EdgeIR>, containers: Containers) => {
  const out = (inner: ParIR | MapIR, nodeIds: ReadonlyArray<string>) =>
    edges.filter(
      (e) =>
        nodeIds.includes(e.fromNodeId) &&
        (!nodeIds.includes(e.toNodeId) || (e.isBackEdge && isAround(e.loopId, inner, containers))),
    );
  return [
    ...containers.pars.flatMap((par) => {
      const branchOf = (nodeId: string) =>
        par.branches.findIndex(({ nodeIds }) => nodeIds.includes(nodeId));
      const at = branchOf(id);
      if (at === -1) return [];
      const needsAll =
        par.join === "all" ||
        par.quorum === par.branches.filter(({ shadow }) => shadow !== true).length;
      const inTurn = needsAll && par.maxConcurrent === 1;
      const left = out(
        par,
        par.branches.flatMap(({ nodeIds }) => nodeIds),
      ).filter(({ fromNodeId, fromPort }) => {
        const from = branchOf(fromNodeId);
        return from !== at && !(inTurn && from < at && !isAdvancingPort(fromPort));
      });
      return [{ kind: "par" as const, id: par.id, to: left.map((e) => e.toNodeId) }];
    }),
    ...containers.maps
      .filter((map) => map.maxItems > 1 && map.nodeIds.includes(id))
      .map((map) => ({
        kind: "map" as const,
        id: map.id,
        to: out(map, map.nodeIds).map((e) => e.toNodeId),
      })),
  ];
};

/** Who may write makes, wherever it stands; so does who designs, though it writes no file. */
const makes = ({ station, workspace }: AiNode): boolean =>
  station === "design_room" ||
  station === "forge" ||
  workspace === "write_exclusive" ||
  workspace === "isolated_write";

/**
 * Who answers as a review does reviews, wherever it stands and whatever it may write; so does
 * all of the council, and who only reads in the deep lab.
 */
const reviews = (node: AiNode): boolean =>
  node.station === "council_room" ||
  (node.station === "lab_deep" && !makes(node)) ||
  Object.values(node.portJsonSchemas).some(takesFindings);

/**
 * Every AI that `makes`, with every AI that `reviews` a path leads to from
 * it, or that reviews its files in a later branch or item (`inTurn`), or its files or answer
 * once the par or map around it is left by another one (`leftBy`). `edges` are the ones a run
 * can take, back edges among them.
 */
export const reviewPairs = (
  nodes: ReadonlyArray<NodeIR>,
  edges: ReadonlyArray<EdgeIR>,
  containers: Containers,
): ReadonlyArray<ReviewPair> => {
  const next = new Map<string, Array<string>>();
  for (const { fromNodeId, toNodeId } of edges) {
    const to = next.get(fromNodeId);
    if (to === undefined) next.set(fromNodeId, [toNodeId]);
    else to.push(toNodeId);
  }
  /** All that a path from `ids` leads to, those among it. */
  const from = (ids: ReadonlyArray<string> = []): ReadonlySet<string> => {
    // A Set goes on to what is added while it is walked.
    const reached = new Set(ids);
    for (const id of reached) for (const to of next.get(id) ?? []) reached.add(to);
    return reached;
  };
  const ais = nodes.filter((node): node is AiNode => node.kind === "ai");
  const writers = new Set(
    ais.flatMap(({ id, workspace }) => (workspace === "write_exclusive" ? [id] : [])),
  );
  const reviewers = ais.filter(reviews);
  return ais.flatMap((producer) => {
    if (!makes(producer)) return [];
    const reached = from(next.get(producer.id));
    // In turn only the main line's tree is handed on, and no answer is told beside it. Past the
    // join the answers are told as well.
    const turns = handsOn(producer, writers, next, containers).flatMap((id) =>
      inTurnAfter(id, containers),
    );
    // But nobody is told what a shadow submitted, nor stands on what it wrote.
    const watches = containers.pars.some(({ branches }) =>
      branches.some(({ shadow, nodeIds }) => shadow === true && nodeIds.includes(producer.id)),
    );
    const exits = watches
      ? []
      : leftBeside(producer.id, edges, containers).map((exit) => ({ ...exit, to: from(exit.to) }));
    return reviewers.flatMap((reviewer): ReadonlyArray<ReviewPair> => {
      // What it wrote itself in a round before is no other's work.
      if (reviewer.id === producer.id) return [];
      if (reached.has(reviewer.id)) return [{ producer, reviewer }];
      const turn = turns.find(({ nodeIds }) => nodeIds.includes(reviewer.id));
      if (turn !== undefined)
        return [{ producer, reviewer, inTurn: { kind: turn.kind, id: turn.id } }];
      const exit = exits.find(({ to }) => to.has(reviewer.id));
      if (exit === undefined) return [];
      return [{ producer, reviewer, leftBy: { kind: exit.kind, id: exit.id } }];
    });
  });
};
