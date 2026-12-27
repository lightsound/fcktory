import { reviewPairs } from "../ir/independence.ts";
import type { Cast, RoleBinding } from "../ir/types.ts";
import { bindingOf } from "./cut.ts";
import type { Plan } from "./plan.ts";
import type { EngineState } from "./trail.ts";

/**
 * Why a review may not start as `execId` on `binding`: it is the execution that made the work,
 * or, unless the policy says a context of its own is enough, of the vendor that did
 * (docs/design/m4-quota-switch.md §4). doctor refuses every cast that could come to this; it is
 * asked again of what really ran, and no review starts on work the log names nobody for. The
 * work is all that was sealed, of every round.
 */
export const dependentOn = (
  plan: Plan,
  cast: Cast,
  state: EngineState,
  { nodeId, execId }: { readonly nodeId: string; readonly execId: string },
  binding: RoleBinding,
): string | undefined => {
  const { nodes, edges, loops, pars, maps } = plan.ir;
  const containers = {
    loops: Object.values(loops),
    pars: Object.values(pars),
    maps: Object.values(maps),
  };
  const producers = new Map(
    reviewPairs(Object.values(nodes), edges, containers).flatMap(({ producer, reviewer }) =>
      reviewer.id === nodeId ? [[producer.id, producer] as const] : [],
    ),
  );
  for (const [made, { nodeId: from }] of Object.entries(state.trail.sealed)) {
    const producer = producers.get(from);
    if (producer === undefined) continue;
    if (made === execId) return `review '${nodeId}' is the execution that did the work`;
    const vendor = bindingOf(state, cast, producer, made)?.vendor;
    if (vendor === undefined)
      return `the log does not say who did the work of '${from}', which review '${nodeId}' is of`;
    if (plan.reviewIndependence !== "context" && vendor === binding.vendor)
      return `review '${nodeId}' would run on '${binding.vendor}', as the work of '${from}' did`;
  }
  return undefined;
};
