import { bindingAt } from "../ir/cast.ts";
import { isCouncil } from "../ir/fresh-checks.ts";
import type { Cast, GraphIR, NodeIR, Vendor } from "../ir/types.ts";
import { verifierOf } from "../ir/verify.ts";
import { isStaleScope, nodeKey } from "../reducer/reduce-run.ts";
import type { NodeView, RunState } from "../reducer/types.ts";
import type { Seg } from "../schema/types.ts";
import { inShadow } from "./attest.ts";
import type { EngineState } from "./trail.ts";

type AiNode = Extract<NodeIR, { readonly kind: "ai" }>;
type Voice = { readonly vendor: Vendor; readonly model: string };

/** The AIs among `nodeIds` that are no shadow's. */
const voicesIn = (ir: GraphIR, nodeIds: ReadonlyArray<string>): ReadonlyArray<AiNode> => {
  const shadowed = new Set(
    Object.values(ir.pars).flatMap(({ branches }) =>
      branches.flatMap((branch) => (branch.shadow === true ? branch.nodeIds : [])),
    ),
  );
  return nodeIds.flatMap((id) => {
    const node = ir.nodes[id];
    return node?.kind === "ai" && !shadowed.has(id) && verifierOf(node) === undefined ? [node] : [];
  });
};

const under = (view: NodeView, branch: ReadonlyArray<Seg>): boolean =>
  nodeKey(view.scope.slice(0, branch.length), "") === nodeKey(branch, "");

/**
 * Whether what the branches at `others` submitted in this round is enough to go on without a
 * branch of `nodeIds` (docs/design/m4-quota-switch.md §5): a review where one is lost with it,
 * else any AI's work. A check alone, a map of no items, a shadow and an
 * earlier round (superseded) say nothing.
 */
export const enoughWithout = (
  ir: GraphIR,
  run: RunState,
  nodeIds: ReadonlyArray<string>,
  others: ReadonlyArray<ReadonlyArray<Seg>>,
): boolean => {
  const review = voicesIn(ir, nodeIds).some(({ station }) => station === "council_room");
  return Object.values(run.nodes).some((view) => {
    const node = ir.nodes[view.nodeId];
    return (
      view.status === "completed" &&
      node?.kind === "ai" &&
      verifierOf(node) === undefined &&
      (!review || node.station === "council_room") &&
      !inShadow(view.scope) &&
      others.some((branch) => under(view, branch))
    );
  });
};

/**
 * The models the other branches of the councils (isCouncil) around `at` give their
 * opinion with, so that no fallback makes one model two voices (docs/design/m4-quota-switch.md
 * §5): what one that runs or submitted runs on, and the own binding of each AI that may yet
 * begin on it: one not begun, one that runs (it may be cut), one a loop or a map may run again.
 * In a branch that ended (`over`, as decide says) none begins any more. One that failed gave no
 * opinion, a shadow is no voice, and one to be tried again is for chooseAll, which knows
 * whether it will be.
 */
export const takenIn = (
  ir: GraphIR,
  cast: Cast,
  { run, trail }: EngineState,
  at: { readonly scope: ReadonlyArray<Seg>; readonly over?: ReadonlyArray<string> },
): ReadonlyArray<Voice> => {
  const views = Object.values(run.nodes).filter(({ scope }) => !isStaleScope(run, scope));
  const taken = at.scope.flatMap((seg, i) => {
    if (seg.kind !== "par" || seg.shadow === true) return [];
    const council = ir.pars[seg.node]!;
    if (!isCouncil(council)) return [];
    return council.branches
      .filter(({ name }) => name !== seg.branch)
      .flatMap(({ name, nodeIds }) => {
        const branch = [...at.scope.slice(0, i), { ...seg, branch: name }];
        const ended = at.over?.includes(nodeKey(branch, "")) === true;
        return voicesIn(ir, nodeIds).flatMap(({ id, role }) => {
          const own = cast[role];
          const here = views.filter((view) => view.nodeId === id && under(view, branch));
          const live = here.filter(({ status }) => status !== "failed");
          const again = ({ status, scope }: NodeView) =>
            status !== "completed" ||
            scope.slice(i + 1).some(({ kind }) => kind === "loop" || kind === "map");
          const used = live.map(({ execId }) => bindingAt(own, trail.bindings[execId ?? ""]));
          return !ended && (here.length === 0 || live.some(again)) ? [...used, own] : used;
        });
      });
  });
  const voices = taken.flatMap((b) =>
    b === undefined ? [] : [{ vendor: b.vendor, model: b.model }],
  );
  return voices.filter(
    (a, i) => voices.findIndex((b) => a.vendor === b.vendor && a.model === b.model) === i,
  );
};
