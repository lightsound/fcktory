import { bindingAt } from "../ir/cast.ts";
import { reviewPairs } from "../ir/independence.ts";
import type { Cast, GraphIR, Vendor } from "../ir/types.ts";
import { isStaleScope } from "../reducer/reduce-run.ts";
import type { RunState } from "../reducer/types.ts";
import type { DurableEvent, Seg } from "../schema/types.ts";
import { inShadow } from "./attest.ts";
import { standsOn } from "./tree.ts";

/** An execution on its way to a submission: who runs it, and the work that was there before it. */
interface Running {
  readonly nodeId: string;
  readonly scope: ReadonlyArray<Seg>;
  readonly vendor: Vendor;
  /** How many of the seals were in the log when it began. */
  readonly before: number;
}

/**
 * The vendors that both made the work a Gate at `scope` shows and reviewed it, as `log` says
 * the executions ran (docs/design/m4-quota-switch.md §4): in the order of their names, and
 * empty under the default policy, whose cast doctor refuses otherwise.
 *
 * Only what was submitted counts, and never a shadow's. The reviews are those of this round;
 * the work is that of every round, for the tree still holds it. Work beside the review or the
 * Gate counts when its files are in the tree they stand on (standsOn).
 */
export const sharedVendorsOf = (
  ir: GraphIR,
  cast: Cast,
  state: RunState,
  scope: ReadonlyArray<Seg>,
  log: ReadonlyArray<DurableEvent>,
): ReadonlyArray<Vendor> => {
  const reviewed = new Map<string, Set<string>>();
  const containers = {
    loops: Object.values(ir.loops),
    pars: Object.values(ir.pars),
    maps: Object.values(ir.maps),
  };
  for (const { producer, reviewer } of reviewPairs(Object.values(ir.nodes), ir.edges, containers)) {
    reviewed.set(reviewer.id, (reviewed.get(reviewer.id) ?? new Set()).add(producer.id));
  }
  const running = new Map<string, Running>();
  /** Every AI's seal, for a writer of any room may hand on another's copy. */
  const made: Array<Running> = [];
  const reviews: Array<{ readonly review: Running; readonly of: ReadonlySet<string> }> = [];
  for (const event of log) {
    if (event.type === "node.started" && event.execId !== undefined) {
      const node = ir.nodes[event.nodeId ?? ""];
      if (node?.kind !== "ai" || inShadow(event.scope)) continue;
      const vendor = bindingAt(cast[node.role], event.data.binding)?.vendor;
      if (vendor === undefined) continue;
      running.set(event.execId, {
        nodeId: node.id,
        scope: event.scope,
        vendor,
        before: made.length,
      });
    }
    if (event.type !== "exec.sealed") continue;
    const ended = running.get(event.execId ?? "");
    if (ended === undefined) continue;
    made.push(ended);
    const of = reviewed.get(ended.nodeId);
    if (of === undefined || isStaleScope(state, ended.scope)) continue;
    reviews.push({ review: ended, of });
  }
  const shared = reviews.filter(({ review, of }) => {
    const known = made.slice(0, review.before);
    return known.some((work, at) => {
      const since = ({ before }: Running) => before > at;
      return (
        of.has(work.nodeId) &&
        work.vendor === review.vendor &&
        standsOn(ir, work, review.scope, known.filter(since)) &&
        standsOn(ir, work, scope, made.filter(since))
      );
    });
  });
  return [...new Set(shared.map(({ review }) => review.vendor))].toSorted();
};
