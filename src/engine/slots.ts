import type { GraphIR } from "../ir/types.ts";
import { nodeKey } from "../reducer/reduce-run.ts";
import type { NodeView } from "../reducer/types.ts";
import type { Seg } from "../schema/types.ts";

/*
 * maxConcurrent (docs/design/m4-parallel.md §6): how many main-line branches of a par, or
 * items of a map, may run at once, counted for each instance. A branch takes one slot
 * however many of its parts run; a shadow takes none. Pure.
 */

interface Seat {
  /** The par or map instance, and how many of its members may run. */
  readonly instance: string;
  readonly limit: number;
  readonly member: string;
}

/** The seats a part at `scope` takes, outermost first. Around a shadow it takes none. */
const seatsOf = (ir: GraphIR, scope: ReadonlyArray<Seg>): ReadonlyArray<Seat> => {
  const shadow = scope.findLastIndex((s) => s.kind === "par" && s.shadow === true);
  return scope.flatMap((seg, i) => {
    if (i <= shadow || seg.kind === "loop") return [];
    const limit = (seg.kind === "par" ? ir.pars : ir.maps)[seg.node]!.maxConcurrent;
    if (limit === undefined) return [];
    const instance = nodeKey(scope.slice(0, i), seg.node);
    return [{ instance, limit, member: nodeKey(scope.slice(0, i + 1), "") }];
  });
};

/** The free slots of a run whose parts at `busy` run. */
export const slotsOf = (ir: GraphIR, busy: Iterable<ReadonlyArray<Seg>>) => {
  const taken = new Map<string, Set<string>>();
  const take = (scope: ReadonlyArray<Seg>): void => {
    for (const { instance, member } of seatsOf(ir, scope)) {
      taken.set(instance, (taken.get(instance) ?? new Set()).add(member));
    }
  };
  for (const scope of busy) take(scope);
  /** Whether a part at `scope` may start now. */
  const free = (scope: ReadonlyArray<Seg>): boolean =>
    seatsOf(ir, scope).every(({ instance, limit, member }) => {
      const members = taken.get(instance);
      return members === undefined || members.has(member) || members.size < limit;
    });
  return { take, free };
};

/** `starts` with those of branches and items already begun first, so these end before more begin. */
export const begunFirst = <A>(
  ir: GraphIR,
  nodes: Readonly<Record<string, NodeView>>,
  starts: ReadonlyArray<A>,
  scopeOf: (start: A) => ReadonlyArray<Seg>,
): ReadonlyArray<A> => {
  const begun = new Set(
    Object.values(nodes).flatMap(({ scope }) =>
      scope.map((_, i) => nodeKey(scope.slice(0, i + 1), "")),
    ),
  );
  const depth = (start: A) =>
    seatsOf(ir, scopeOf(start)).filter(({ member }) => begun.has(member)).length;
  return starts.toSorted((a, b) => depth(b) - depth(a));
};
