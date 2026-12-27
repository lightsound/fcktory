import { isAdvancingPort } from "./ports.ts";
import type { EdgeIR, MapIR, NodeIR, ParIR } from "./types.ts";

/*
 * Which checks have surely passed on the main-line tree in force when a node is reached
 * (docs/design/m4-parallel.md §7, M4-1a-F1): a must-analysis over every edge, back edges
 * included. A write to the main line makes every pass before it old.
 *
 * A tool reads the newest write it can see, and `isolated_write` is seen in the writer's own
 * zone: the par branch or map around it, or the whole root (src/engine/tree.ts). So beside the
 * checks, the facts carry "the main line's write is the newest in zone z", and a pass counts
 * only where that holds for every zone around the tool.
 */

/** A par branch, a map or the root. As a fact it is the object itself, so no checkId equals it. */
interface Zone {
  readonly ids: ReadonlySet<string>;
}

/** A checkId that passed, or a zone where the main line's write is the newest. */
type Facts = ReadonlySet<string | Zone>;

const intersect = (sets: ReadonlyArray<Facts>): Facts => sets.reduce((a, b) => a.intersection(b));

/** Whether a par leaves by advancing ports only once every main branch has passed (only a quorum join has a quorum). */
export const needsEveryBranch = (p: ParIR): boolean =>
  p.join === "all" || p.quorum === p.branches.filter((b) => !b.shadow).length;

/**
 * Whether a par is a council: it hears every branch out, and may go on without one that is lost.
 * An unopposed one goes on only where none of the others ended on a failing port.
 */
export const isCouncil = (p: ParIR): boolean => p.join === "allSettled" || p.join === "unopposed";

/**
 * The checks fresh at each node. `sure` says whether a tool's pass counts as evidence at all:
 * not one in a shadow, nor one its container may cut off.
 */
export const freshChecks = (
  nodes: Readonly<Record<string, NodeIR>>,
  edges: ReadonlyArray<EdgeIR>,
  entryNodeIds: ReadonlyArray<string>,
  pars: ReadonlyArray<ParIR>,
  maps: ReadonlyArray<MapIR>,
  sure: (toolId: string) => boolean,
): ReadonlyMap<string, Facts> => {
  const workspace = (id: string): string | undefined => {
    const node = nodes[id]!;
    return node.kind === "ai" ? node.workspace : undefined;
  };
  const writes = (id: string): boolean => workspace(id) === "write_exclusive";
  const branches = pars.flatMap((p) =>
    p.branches.map((b) => ({
      ids: new Set(b.nodeIds),
      besideWrite: p.branches.some((o) => o !== b && !o.shadow && o.nodeIds.some(writes)),
    })),
  );
  const items = maps.map((m) => ({
    ids: new Set(m.nodeIds),
    entryNodeIds: m.entryNodeIds,
    writes: m.nodeIds.some(writes),
  }));
  const root: Zone = { ids: new Set(Object.keys(nodes)) };
  const zones: ReadonlySet<Zone> = new Set<Zone>([...branches, ...items, root]);
  /** The zones around a node, the innermost first (the root, as large as any, last). */
  const zonesOf = (id: string): ReadonlyArray<Zone> =>
    [...zones].filter((z) => z.ids.has(id)).toSorted((a, b) => a.ids.size - b.ids.size);
  const every: Facts = new Set<string | Zone>([
    ...zones,
    ...Object.values(nodes)
      .filter((n) => n.kind === "tool")
      .map((n) => n.checkId),
  ]);
  const fresh = new Map<string, Facts>(
    Object.keys(nodes).map((id) => [id, entryNodeIds.includes(id) ? zones : every]),
  );
  const after = (node: NodeIR, port: string): Facts => {
    if (writes(node.id)) return zones;
    const before = fresh.get(node.id)!;
    const around = zonesOf(node.id);
    if (workspace(node.id) === "isolated_write") return before.difference(new Set([around[0]]));
    const passed = node.kind === "tool" && isAdvancingPort(port) && sure(node.id);
    return passed && around.every((z) => before.has(z))
      ? new Set([...before, node.checkId])
      : before;
  };
  const along = (e: EdgeIR): Facts => {
    const leaves = ({ ids }: Zone) => ids.has(e.fromNodeId) && !ids.has(e.toNodeId);
    // What a branch proved may be older than a write beside it, and what is known in a map
    // older than a write of an earlier item.
    const old =
      branches.some((b) => b.besideWrite && leaves(b)) ||
      items.some((m) => m.writes && m.ids.has(e.toNodeId));
    const facts = after(nodes[e.fromNodeId]!, e.fromPort);
    // A map of no items leaves by the same edges, and then nothing in it ran.
    return intersect([
      old ? facts.intersection(zones) : facts,
      ...items.flatMap((m) => (leaves(m) ? m.entryNodeIds.map((id) => fresh.get(id)!) : [])),
    ]);
  };
  // Outermost first: what one branch proved holds after a join that needs them all.
  const joins = pars
    .filter(needsEveryBranch)
    .map((p) => p.branches.map((b) => new Set(b.nodeIds)))
    .toSorted((a, b) => sizeOf(b) - sizeOf(a));
  const meet = (
    into: ReadonlyArray<EdgeIR>,
    [main, ...inner]: ReadonlyArray<ReadonlyArray<ReadonlySet<string>>>,
  ): Facts => {
    if (main === undefined) return intersect(into.map(along));
    const from = (e: EdgeIR) => main.findIndex((b) => b.has(e.fromNodeId));
    const joined = into.filter((e) => from(e) >= 0 && isAdvancingPort(e.fromPort));
    const rest = into.filter((e) => !joined.includes(e));
    const proved = [...Map.groupBy(joined, from).values()].flatMap((out) => [...meet(out, inner)]);
    return intersect([
      ...(rest.length > 0 ? [meet(rest, inner)] : []),
      ...(joined.length > 0 ? [new Set(proved)] : []),
    ]);
  };
  // Sets only shrink from "every fact", so this ends.
  for (let changed = true; changed;) {
    changed = false;
    for (const [id, before] of fresh) {
      const into = edges.filter((e) => e.toNodeId === id);
      if (into.length === 0) continue;
      const now = meet(into, joins).intersection(before);
      changed ||= now.size < before.size;
      fresh.set(id, now);
    }
  }
  return fresh;
};

const sizeOf = (branches: ReadonlyArray<ReadonlySet<string>>): number =>
  branches.flatMap((b) => [...b]).length;
