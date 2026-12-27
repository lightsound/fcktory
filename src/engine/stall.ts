import { verifierOf } from "../ir/verify.ts";
import { nodeKey } from "../reducer/reduce-run.ts";
import type { RunState } from "../reducer/types.ts";
import type { Seg } from "../schema/types.ts";
import { inShadow } from "./attest.ts";
import type { Plan } from "./plan.ts";
import { heardOf } from "./prior.ts";
import { containerKey, shadowedIn } from "./region.ts";
import { type EngineState, traversalKey } from "./trail.ts";
import { treeFor } from "./tree.ts";

/*
 * Whether the rounds of a loop that mend by themselves change nothing any more
 * (docs/design/m4-council-replay.md §2). Whoever tells a person of it asks here too, so that
 * what is said is why it ended. Pure.
 */

type Scope = ReadonlyArray<Seg>;

export interface Stall {
  /** The tree and the way back were the same, or a finding stayed. */
  readonly why: "tree" | "finding";
  /** So many rounds in a row. */
  readonly rounds: number;
  /** The findings that stayed. */
  readonly ids: ReadonlyArray<string>;
}

const isWithin = (scope: Scope, at: Scope): boolean =>
  nodeKey(scope.slice(0, at.length), "") === nodeKey(at, "");

/**
 * Why the loop `loopId` at `parent` is to end, now that its round that is on goes back by the
 * edges `back`; undefined: it is not. A round is set against the one before it, so the first of
 * a human's never counts, nor any before that.
 */
export const stalledAt = (
  plan: Plan,
  { run, trail }: { readonly run: Pick<RunState, "loops">; readonly trail: EngineState["trail"] },
  loopId: string,
  parent: Scope,
  back: ReadonlyArray<string>,
): Stall | undefined => {
  const { ir, index } = plan;
  const { review } = trail;
  const loop = ir.loops[loopId]!;
  const key = nodeKey(parent, loopId);
  const view = run.loops[key];
  if (review === undefined || view === undefined) return undefined;
  const reviewers = loop.nodeIds.filter((id) => {
    const node = ir.nodes[id]!;
    return (
      node.kind === "ai" &&
      node.station === "council_room" &&
      verifierOf(node) === undefined &&
      !shadowedIn(index, containerKey("loop", loopId), id)
    );
  });
  const needed = reviewers.length > 0 ? review.stopWhenUnchanged : loop.stallFingerprints;
  const last = view.iteration;
  const first = last - needed + 1;
  if (first <= (trail.rounds[key]?.start ?? 1)) return undefined;
  const at = (iteration: number): Scope => [
    ...parent,
    { kind: "loop", node: loopId, iteration, humanRound: view.humanRound },
  ];
  const counted = Array.from({ length: needed }, (_, i) => first + i);

  // The way back of the round that is on is taken only once this is decided.
  const wayBack = (iteration: number) =>
    loop.backEdgeIds
      .filter((id) =>
        iteration === last
          ? back.includes(id)
          : trail.traversed[traversalKey(at(iteration), id)] === true,
      )
      .join("\n");
  // Only what was written in the loop, or a step after it would undo why it ended.
  const inside = Object.entries(trail.sealed).filter(([, { scope }]) => isWithin(scope, parent));
  const none = { ...plan, env: { ...plan.env, baseTreeSha: "" } };
  const treeOf = (iteration: number, from = 1): string => {
    const sealed = Object.fromEntries(
      inside.filter(([, { scope }]) => {
        const seg = scope[parent.length];
        return (
          seg?.kind === "loop" &&
          seg.node === loopId &&
          seg.iteration >= from &&
          seg.iteration <= iteration
        );
      }),
    );
    return treeFor(none, { trail: { ...trail, sealed } }, at(iteration), "work");
  };
  // A round in which nobody was to write says nothing of whether mending still helps.
  const isWritten = (iteration: number): boolean => treeOf(iteration, iteration) !== "";
  const isSame = (iteration: number): boolean => {
    return (
      isWritten(iteration) &&
      isWritten(iteration - 1) &&
      treeOf(iteration) === treeOf(iteration - 1) &&
      wayBack(iteration) === wayBack(iteration - 1)
    );
  };
  if (counted.every(isSame)) return { why: "tree", rounds: needed, ids: [] };

  const isGrave = (id: string): boolean => {
    const cut = id.lastIndexOf("#");
    const { severity, origin } =
      trail.said![id.slice(0, cut)]!.findings[Number(id.slice(cut + 1))]!;
    return (
      (severity === "blocker" || severity === "major") &&
      !(review.preexisting === "note" && origin === "preexisting")
    );
  };
  // Each review by where it stands but for the round: the last word of a round is its word.
  const seats = new Map(
    inside.flatMap(([, { scope, nodeId }]) =>
      reviewers.includes(nodeId) &&
      isWithin(scope, at(last)) &&
      !inShadow(scope.slice(parent.length))
        ? [[nodeKey(scope, nodeId), { scope, nodeId }] as const]
        : [],
    ),
  );
  const ids = [...seats.values()].flatMap((seat) => {
    const { heard } = heardOf(trail, seat);
    const words = counted.map((i) => heard.findLast(({ scope }) => isWithin(scope, at(i))));
    return [...(words.at(-1)?.asked ?? [])].filter(
      (id) => isGrave(id) && words.every((word) => word?.answers.get(id) === "persists"),
    );
  });
  return ids.length === 0 ? undefined : { why: "finding", rounds: needed, ids: [...new Set(ids)] };
};
