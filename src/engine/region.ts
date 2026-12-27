import type { ContainerRef, EdgeIR, GraphIR } from "../ir/types.ts";

/*
 * The region tree of a GraphIR, built once from the containers' `parent` links
 * (docs/design/m2-w0c-engine.md §1-1, §3-1). A region is the root, a loop body, a
 * par branch or a map item; its elements are the nodes it holds directly and the
 * containers whose parent it is. Nothing here is guessed from the run.
 */

type ContainerKind = "loop" | "map" | "par";

export type Element =
  | { readonly kind: "node"; readonly id: string }
  | { readonly kind: ContainerKind; readonly id: string };

interface Region {
  readonly key: string;
  /** The container the region belongs to; null for the root. */
  readonly container: { readonly kind: ContainerKind; readonly id: string } | null;
  readonly branch: string | null;
  /** Whether it is a shadow branch of its par. */
  readonly shadow: boolean;
  readonly nodeIds: ReadonlySet<string>;
  readonly entryNodeIds: ReadonlyArray<string>;
  /** The region that holds the container; null for the root. */
  readonly holder: string | null;
}

export interface RegionIndex {
  readonly regions: ReadonlyMap<string, Region>;
  /** The deepest region holding each node. */
  readonly innermost: ReadonlyMap<string, string>;
  /** The region holding each container, keyed by `containerKey`. */
  readonly holderOf: ReadonlyMap<string, string>;
  /** Non-back edges by `portKey`; the onExhausted ones leave a loop, so no walk inside takes them. */
  readonly forward: ReadonlyMap<string, ReadonlyArray<EdgeIR>>;
  /** Back edges by `portKey(nodeId, port)`. */
  readonly back: ReadonlyMap<string, ReadonlyArray<EdgeIR>>;
  /** onExhausted edges by `JSON.stringify([loopId, nodeId, port])`. */
  readonly exhausted: ReadonlyMap<string, ReadonlyArray<EdgeIR>>;
}

export const ROOT = "root";

export const containerKey = (kind: ContainerKind, id: string): string => JSON.stringify([kind, id]);

const branchKey = (id: string, branch: string): string => JSON.stringify(["par", id, branch]);

export const portKey = (nodeId: string, port: string): string => JSON.stringify([nodeId, port]);

const refKey = (ref: ContainerRef | undefined): string =>
  ref === undefined
    ? ROOT
    : ref.kind === "par"
      ? branchKey(ref.id, ref.branch)
      : containerKey(ref.kind, ref.id);

/** Edges by a key of each; `key` returns undefined for an edge the index leaves out. */
const group = (
  edges: ReadonlyArray<EdgeIR>,
  key: (edge: EdgeIR) => string | undefined,
): ReadonlyMap<string, ReadonlyArray<EdgeIR>> => {
  const out = new Map<string, Array<EdgeIR>>();
  for (const edge of edges) {
    const k = key(edge);
    if (k !== undefined) out.set(k, [...(out.get(k) ?? []), edge]);
  }
  return out;
};

/** Builds the region tree; containers and branches are visited in code-unit order of their ids. */
export const regionIndex = (ir: GraphIR): RegionIndex => {
  const regions = new Map<string, Region>();
  const holderOf = new Map<string, string>();
  regions.set(ROOT, {
    key: ROOT,
    container: null,
    branch: null,
    shadow: false,
    nodeIds: new Set(Object.keys(ir.nodes)),
    entryNodeIds: ir.entryNodeIds,
    holder: null,
  });
  const add = (
    kind: ContainerKind,
    id: string,
    parent: ContainerRef | undefined,
    members: ReadonlyArray<{
      readonly key: string;
      readonly branch: string | null;
      readonly shadow?: boolean;
      readonly nodeIds: ReadonlyArray<string>;
      readonly entryNodeIds: ReadonlyArray<string>;
    }>,
  ): void => {
    const holder = refKey(parent);
    holderOf.set(containerKey(kind, id), holder);
    for (const m of members) {
      regions.set(m.key, {
        key: m.key,
        container: { kind, id },
        branch: m.branch,
        shadow: m.shadow === true,
        nodeIds: new Set(m.nodeIds),
        entryNodeIds: m.entryNodeIds,
        holder,
      });
    }
  };
  for (const id of Object.keys(ir.loops).toSorted()) {
    const l = ir.loops[id]!;
    add("loop", id, l.parent, [{ key: containerKey("loop", id), branch: null, ...l }]);
  }
  for (const id of Object.keys(ir.maps).toSorted()) {
    const m = ir.maps[id]!;
    add("map", id, m.parent, [{ key: containerKey("map", id), branch: null, ...m }]);
  }
  for (const id of Object.keys(ir.pars).toSorted()) {
    const p = ir.pars[id]!;
    add(
      "par",
      id,
      p.parent,
      p.branches.map((b) => ({
        key: branchKey(id, b.name),
        branch: b.name,
        shadow: b.shadow,
        nodeIds: b.nodeIds,
        entryNodeIds: b.entryNodeIds,
      })),
    );
  }
  const depth = (key: string): number => {
    let d = 0;
    for (let r = regions.get(key); r?.holder != null; r = regions.get(r.holder)) d += 1;
    return d;
  };
  const innermost = new Map<string, string>();
  for (const nodeId of Object.keys(ir.nodes).toSorted()) {
    let best = ROOT;
    for (const region of regions.values()) {
      if (region.nodeIds.has(nodeId) && depth(region.key) > depth(best)) best = region.key;
    }
    innermost.set(nodeId, best);
  }
  return {
    regions,
    innermost,
    holderOf,
    forward: group(ir.edges, (e) => (e.isBackEdge ? undefined : portKey(e.fromNodeId, e.fromPort))),
    back: group(ir.edges, (e) => (e.isBackEdge ? portKey(e.fromNodeId, e.fromPort) : undefined)),
    exhausted: group(ir.edges, (e) =>
      e.onExhausted === true ? JSON.stringify([e.loopId, e.fromNodeId, e.fromPort]) : undefined,
    ),
  };
};

/**
 * The element of `region` that holds `nodeId`: the node itself when the region holds
 * it directly, else the outermost container below `region` on the way to it.
 */
export const elementOf = (
  index: RegionIndex,
  region: string,
  nodeId: string,
): Element | undefined => {
  let current = index.innermost.get(nodeId)!;
  if (current === region) return { kind: "node", id: nodeId };
  while (current !== ROOT) {
    const container = index.regions.get(current)!.container!;
    const holder = index.holderOf.get(containerKey(container.kind, container.id))!;
    if (holder === region) return container;
    current = holder;
  }
  return undefined;
};

/** Whether `nodeId`, a node of `region`, sits in a shadow branch somewhere below it. */
export const shadowedIn = (index: RegionIndex, region: string, nodeId: string): boolean => {
  for (let key = index.innermost.get(nodeId)!; key !== region && key !== ROOT;) {
    const { shadow, holder } = index.regions.get(key)!;
    if (shadow) return true;
    key = holder!;
  }
  return false;
};
