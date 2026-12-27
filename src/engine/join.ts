import { isCouncil } from "../ir/fresh-checks.ts";
import type { GraphIR, ParIR } from "../ir/types.ts";
import type { FailureKind, Seg } from "../schema/types.ts";
import { isAdvancingPort } from "../ir/ports.ts";
import { containerKey, portKey, type RegionIndex } from "./region.ts";

/*
 * How a par or a map ends once its members have (docs/design/m2-w0c-engine.md §3-5, D5).
 * Only the set of member results matters, never their order.
 */

/** How an element or a region ended: a port, a stop (environment failure), or a spent loop. */
export interface Exit {
  readonly nodeId: string;
  readonly port: string;
  readonly kind: "port" | "stopped" | "exhausted";
  readonly failure?: FailureKind;
  readonly loopId?: string;
  /** The run goes on without this part (m4-quota-switch.md §5): no result, good or bad. */
  readonly missed?: true;
  /** Where that node ended so; the last key, so it only breaks ties. */
  readonly scope: ReadonlyArray<Seg>;
}

/** Whether the run goes on without what ended so. */
export const isMissed = (exits: ReadonlyArray<Exit>): boolean =>
  exits.some((ex) => ex.missed === true);

const advanced = (ex: Exit): boolean => ex.kind === "port" && isAdvancingPort(ex.port);

/**
 * A member succeeded when it left only by advancing ports. A member that never started
 * or was cut off between two parts counts too, but only a decided join leaves such members,
 * and then their count cannot change its outcome.
 */
const succeeded = (exits: ReadonlyArray<Exit>): boolean => exits.every(advanced);

/** How many members must succeed for an any or a quorum join, or a council. */
const joinNeed = (p: ParIR): number => (p.join === "quorum" ? p.quorum! : 1);

/** A failure nothing can wire on: a stop, a spent loop, or a port no edge leaves by. */
const isFinal = (index: RegionIndex, ex: Exit): boolean => {
  const key = portKey(ex.nodeId, ex.port);
  return ex.kind !== "port" || !(index.forward.has(key) || index.back.has(key));
};

/**
 * The exit an all-style join (a par with join "all", any map) fails on: a stop, then a
 * failure nothing wires, then one unwired here (no forward edge out of the container and no
 * back edge) that an outer container wires, then a wired one, so the result does not hang
 * on member order. A member the join itself cancelled decided nothing, so it comes last;
 * it is still a failure, so a join never passes on it.
 */
const firstFailure = (
  index: RegionIndex,
  exits: ReadonlyArray<Exit>,
  kind: "par" | "map",
  id: string,
): Exit | undefined => {
  const failures = exits.filter((ex) => !advanced(ex));
  const own = failures.filter((ex) => ex.failure !== "cancelled");
  const failing = own.length > 0 ? own : failures;
  const holder = index.regions.get(index.holderOf.get(containerKey(kind, id))!)!;
  const unwired = (ex: Exit) =>
    (index.back.get(portKey(ex.nodeId, ex.port)) ?? []).length === 0 &&
    !(index.forward.get(portKey(ex.nodeId, ex.port)) ?? []).some((e) =>
      holder.nodeIds.has(e.toNodeId),
    );
  // Within a class the smallest exit (by node id, then the rest) wins, so member order never
  // picks the failure; equal keys are equal exits.
  const first = (xs: ReadonlyArray<Exit>) =>
    xs.reduce<Exit | undefined>(
      (a, b) => (a === undefined || JSON.stringify(b) < JSON.stringify(a) ? b : a),
      undefined,
    );
  return (
    first(failing.filter((ex) => ex.kind !== "port" && ex.missed !== true)) ??
    first(failing.filter((ex) => ex.missed === true)) ??
    first(failing.filter((ex) => isFinal(index, ex))) ??
    first(failing.filter(unwired)) ??
    first(failing)
  );
};

/**
 * Whether the order in which a concurrent par's branches end could still show if it failed
 * now (E5, E15): a sibling may yet end on a failure that outranks a wired one, and a
 * sibling still to write the main line leaves another tree whether it runs or not.
 */
const mustWait = (
  ir: GraphIR,
  index: RegionIndex,
  p: ParIR,
  main: ReadonlyArray<ReadonlyArray<Exit> | undefined>,
) => {
  if (p.maxConcurrent === 1) return false;
  if (!main.some((exits) => exits?.some((ex) => !advanced(ex) && isFinal(index, ex)))) return true;
  return p.branches
    .filter((b) => !b.shadow)
    .some(
      (b, i) =>
        main[i] === undefined &&
        b.nodeIds.some((id) => {
          const node = ir.nodes[id]!;
          return node.kind === "ai" && node.workspace === "write_exclusive";
        }),
    );
};

/** Whether a par's join is decided by its main branches' exits so far (`undefined`: not ended). */
export const joinDecided = (
  ir: GraphIR,
  index: RegionIndex,
  p: ParIR,
  main: ReadonlyArray<ReadonlyArray<Exit> | undefined>,
): boolean => {
  const done = main.filter((e) => e !== undefined);
  // What runs in turn stands on what came before: none of it overtakes a missed part (§5).
  if (p.maxConcurrent === 1 && done.some(isMissed)) return true;
  const wins = done.filter(succeeded).length;
  const losses = done.length - wins;
  // all fails on a loss and a council waits for every branch; once every branch has ended
  // there is nothing left to start, so "undecided" changes nothing there.
  if (isCouncil(p)) return false;
  if (p.join !== "all" && wins >= joinNeed(p)) return true;
  const lost = p.join === "all" ? losses > 0 : losses > main.length - joinNeed(p);
  return lost && !mustWait(ir, index, p, main);
};

/** The exits of a map whose items all ended: every item's, or the one it fails on. */
export const mapExits = (
  index: RegionIndex,
  mapId: string,
  items: ReadonlyArray<ReadonlyArray<Exit>>,
): ReadonlyArray<Exit> => {
  const failing = firstFailure(index, items.flat(), "map", mapId);
  return failing === undefined ? items.flat() : [failing];
};

/**
 * The exits of a joined par from its main (non-shadow) branches' exits, in branch order.
 * `spared` says of a branch whether the rest of a council is enough without it.
 */
export const parExits = (
  index: RegionIndex,
  p: ParIR,
  main: ReadonlyArray<ReadonlyArray<Exit>>,
  spared: (branch: number) => boolean,
): ReadonlyArray<Exit> => {
  // One that must be unopposed is left by what said no, before any stop or missed part.
  if (p.join === "unopposed") {
    const against = main.flat().filter((ex) => ex.kind !== "stopped" && !advanced(ex));
    const ports = against.filter((ex) => ex.kind === "port");
    const no = firstFailure(index, ports.length > 0 ? ports : against, "par", p.id);
    if (no !== undefined) return [no];
  }
  // Missed itself: a par that runs in turn with a part missed, whatever the others said, and a
  // council whose rest is not enough, even if the log says a branch was missed all the same.
  // What failed there comes first, so that no missed part hides it.
  const stopped = main.flat().filter((ex) => ex.kind === "stopped");
  const short = isCouncil(p) && main.some((exits, i) => isMissed(exits) && !spared(i));
  if (short || (p.maxConcurrent === 1 && main.some(isMissed)))
    return [firstFailure(index, stopped, "par", p.id)!];
  // A council goes by the branches it did not miss.
  const counted = isCouncil(p) ? main.filter((exits) => !isMissed(exits)) : main;
  const failing = firstFailure(index, counted.flat(), "par", p.id);
  if (p.join === "all") return failing === undefined ? main.flat() : [failing];
  const wins = counted.filter(succeeded);
  if (wins.length >= joinNeed(p)) return wins.flat();
  return failing === undefined ? [] : [failing];
};
