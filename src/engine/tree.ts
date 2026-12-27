import { canonicalScope, nodeKey } from "../reducer/reduce-run.ts";
import type { Seg } from "../schema/types.ts";
import type { Plan } from "./plan.ts";
import { type EngineState, traversalKey } from "./trail.ts";

/*
 * Which tree a reader sees (docs/design/m2-w0c-engine.md §3-4, C1, D8). The trail holds
 * every seal as a raw fact; whether a seal was a write, and whom it reaches, is decided
 * here against the Plan.
 */

const sameSeg = (a: Seg, b: Seg): boolean =>
  JSON.stringify(canonicalScope([a])) === JSON.stringify(canonicalScope([b]));

/**
 * Whether work at `from` ran beside a reader at `scope`: in another branch or item of a par
 * or map the reader is in (m4-parallel.md §9). An AI is not told its results, so what it
 * reads never turns on which branch ended first. An earlier round of a loop is not beside.
 */
export const beside = (from: ReadonlyArray<Seg>, scope: ReadonlyArray<Seg>): boolean =>
  partedAt(from, scope) !== undefined;

/** The branch or item of `from` that is beside `scope`'s own in the same par or map. */
const partedAt = (from: ReadonlyArray<Seg>, scope: ReadonlyArray<Seg>) => {
  const at = from.findIndex((seg, i) => scope[i] === undefined || !sameSeg(seg, scope[i]));
  const [a, b] = [from[at], scope[at]];
  return a !== undefined && a.kind !== "loop" && a.kind === b?.kind && a.node === b.node
    ? a
    : undefined;
};

/**
 * Whether work at `from`, sealed already, may be in what a reader at `scope` stands on: all but
 * what was done beside it, and of that the main line's writes in a par or map that runs one
 * branch or item at a time (m4-parallel.md §9, as treeFor). A copy is in there with a write of
 * its own branch or item that began on it: one of `later`, the seals of those that began since.
 */
export const standsOn = (
  ir: Plan["ir"],
  { nodeId, scope: from }: { readonly nodeId: string; readonly scope: ReadonlyArray<Seg> },
  scope: ReadonlyArray<Seg>,
  later: ReadonlyArray<{ readonly nodeId: string; readonly scope: ReadonlyArray<Seg> }> = [],
): boolean => {
  const seg = partedAt(from, scope);
  if (seg === undefined) return true;
  const node = ir.nodes[nodeId];
  if (node?.kind !== "ai") return false;
  if (node.workspace === "isolated_write")
    return later.some(
      (write) =>
        from.every((s, i) => s.kind === "loop" || sameUpTo(from, write.scope, i)) &&
        standsOn(ir, write, scope),
    );
  return (
    node.workspace === "write_exclusive" &&
    (seg.kind === "map" ? ir.maps : ir.pars)[seg.node]?.maxConcurrent === 1
  );
};

/** Whether `a` and `b` are the same up to and with the segment at `last`. */
const sameUpTo = (a: ReadonlyArray<Seg>, b: ReadonlyArray<Seg>, last: number): boolean =>
  a.slice(0, last + 1).every((seg, i) => b[i] !== undefined && sameSeg(seg, b[i]));

/** The items work at `scope` is of, the outermost map's first (m4-parallel.md §12). */
export const itemsOf = (scope: ReadonlyArray<Seg>) =>
  scope.flatMap((seg) => (seg.kind === "map" ? [{ map: seg.node, key: seg.key }] : []));

/** The key of the nearest map's item `scope` is in: the one thing a check there is told of. */
export const itemKeyOf = (scope: ReadonlyArray<Seg>): string | undefined =>
  itemsOf(scope).at(-1)?.key;

/**
 * The spec a check's proof is kept under. A live check in a map judges its item alone
 * (m4-parallel.md §12): its proof is the item's, never another item's nor the whole tree's.
 */
export const checkSpecOf = (
  plan: Pick<Plan, "mode" | "checkSpecDigests">,
  checkId: string,
  scope: ReadonlyArray<Seg>,
): string => {
  const item = plan.mode === "live" ? itemKeyOf(scope) : undefined;
  const digest = plan.checkSpecDigests[checkId]!;
  return item === undefined ? digest : `${digest} item ${JSON.stringify(item)}`;
};

/** The same node across loop rounds, keeping map items and parallel branches separate. */
export const acrossRounds = (scope: ReadonlyArray<Seg>, nodeId: string): string =>
  nodeKey(
    scope.filter((seg) => seg.kind !== "loop"),
    nodeId,
  );

/**
 * Whether work at `from` was of an item that is gone now that `map` opened again at `at`,
 * whatever the round, with `keys` (m4-parallel.md §9). The same map in another branch or item
 * is another one.
 */
export const itemGone = (
  from: ReadonlyArray<Seg>,
  map: string,
  at: ReadonlyArray<Seg>,
  keys: ReadonlyArray<string>,
): boolean =>
  from.some(
    (seg, i) =>
      seg.kind === "map" &&
      seg.node === map &&
      !keys.includes(seg.key) &&
      acrossRounds(from.slice(0, i), map) === acrossRounds(at, map),
  );

/**
 * `results`, given as they ended, with those of one par or map in the order of its branches or
 * keys (m2-w0c-engine.md §3-4), standing where its last one ended: what an AI reads never turns
 * on which branch ended first (audit N1). The rest, loop rounds too, stay as they ended.
 */
export const inOrder = <A extends { readonly scope: ReadonlyArray<Seg> }>(
  ir: Pick<Plan["ir"], "pars">,
  results: ReadonlyArray<A>,
): ReadonlyArray<A> => {
  const last = new Map<string, number>();
  const groups = results.map(({ scope }, at) =>
    scope.flatMap((seg, i) => {
      if (seg.kind === "loop") return [];
      const group = nodeKey(scope.slice(0, i), seg.node);
      last.set(group, at);
      const names = seg.kind === "map" ? [] : ir.pars[seg.node]!.branches.map((b) => b.name);
      return [{ group, member: seg.kind === "map" ? seg.key : names.indexOf(seg.branch) }];
    }),
  );
  const ranked = results.map((result, at) => ({
    result,
    rank: [...groups[at]!.flatMap((g) => [last.get(g.group)!, g.member]), at],
  }));
  const sorted = ranked.toSorted(({ rank: a }, { rank: b }) => {
    const i = a.findIndex((x, k) => x !== b[k]);
    return a[i]! < b[i]! ? -1 : 1;
  });
  return sorted.map(({ result }) => result);
};

/** What tells which writes a reader sees. */
interface Seals {
  readonly trail: Pick<EngineState["trail"], "joined" | "sealed" | "traversed">;
}

/** Whether a par or map instance has closed: joined, or left by an edge at its parent scope. */
const closed = (plan: Plan, state: Seals, seg: Seg, parent: ReadonlyArray<Seg>): boolean => {
  const { ir } = plan;
  const { trail } = state;
  if (seg.kind === "par" && trail.joined[nodeKey(parent, seg.node)] !== undefined) return true;
  const members = seg.kind === "map" ? ir.maps[seg.node]!.nodeIds : ir.pars[seg.node]!.entryNodeIds;
  return ir.edges.some(
    (e) => members.includes(e.fromNodeId) && trail.traversed[traversalKey(parent, e.id)] === true,
  );
};

/**
 * The tree a reader at `scope` sees: the latest sealed write visible to it. A write
 * inside a concurrent par or map is hidden from outside until that instance closes; a
 * shadow write is never seen outside its branch; `isolated_write` stays in its branch or
 * item and never reaches the main line ("main" readers: Gates, ships), not even at the root.
 */
export const treeFor = (
  plan: Plan,
  state: Seals,
  scope: ReadonlyArray<Seg>,
  reader: "main" | "work",
): string => {
  const { ir } = plan;
  const visible = Object.values(state.trail.sealed).filter((w) => {
    // Only an AI has a workspace; any other seal (and a read-only AI's) is not a write.
    const node = ir.nodes[w.nodeId] as { readonly workspace?: string };
    if (node.workspace !== "write_exclusive" && node.workspace !== "isolated_write") return false;
    let shared = 0;
    while (
      shared < w.scope.length &&
      shared < scope.length &&
      sameSeg(w.scope[shared]!, scope[shared]!)
    ) {
      shared += 1;
    }
    // D8 and N2 (parent's decision 2026-12-20): an isolated write never reaches Gates and
    // ships, and reaches a tool or an AI only inside the writer's own branch or item.
    if (node.workspace === "isolated_write") {
      if (reader === "main") return false;
      if (!w.scope.every((s, i) => s.kind === "loop" || i < shared)) return false;
    }
    return !w.scope.slice(shared).some((s, j) => {
      if (s.kind === "loop") return false;
      if (s.kind === "par" && s.shadow === true) return true;
      const c = s.kind === "par" ? ir.pars[s.node]! : ir.maps[s.node]!;
      return c.maxConcurrent !== 1 && !closed(plan, state, s, w.scope.slice(0, shared + j));
    });
  });
  return visible.toSorted((x, y) => y.seq - x.seq)[0]?.treeSha ?? plan.env.baseTreeSha;
};
