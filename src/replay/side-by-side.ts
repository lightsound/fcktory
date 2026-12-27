import { planOf } from "../engine/plan.ts";
import { reconcile, type Review } from "../engine/reconcile.ts";
import { findersOf } from "../engine/prior.ts";
import { givenBy, submissionOf } from "../engine/reviews.ts";
import { foldEngine, initialEngineState } from "../engine/trail.ts";
import type { Placed } from "../ir/findings.ts";
import type { Cast, GraphIR, Vendor } from "../ir/types.ts";
import type { DurableEvent } from "../schema/types.ts";
import { type RunSummary, type StandIn, standInOf, summaryOf } from "./summary.ts";

/*
 * What the reviewers of several runs found in one and the same tree
 * (docs/design/m4-council-replay.md §4), by the rule a council is read by: place and category
 * alone. It says who found what, and nothing of who is right. Pure.
 */

export const SIDES = ["source", "old", "new"] as const;
export type Side = (typeof SIDES)[number];

interface SideFinding {
  readonly side: Side;
  readonly nodeId: string;
  readonly lines: { readonly from: number; readonly to: number } | null;
  readonly severity: string;
  readonly claim: string;
  /** Whether it thinks the flaw older than the change; absent, it does not say. */
  readonly origin?: string;
  /** The AI that said it, where it is not its role's own. */
  readonly standIn?: StandIn;
  /** The other companies that found it before, where it may only say it again. */
  readonly foundBefore?: ReadonlyArray<Vendor>;
}
/** A review, and the AI that gave it where it is not its role's own. */
interface HeardReview extends Review {
  readonly standIn?: StandIn;
}
export interface SideBySide {
  readonly groups: ReadonlyArray<{
    readonly by: ReadonlyArray<Side>;
    /** Another review, of any side, called the place sound. */
    readonly isContested?: true;
    /** "preexisting": all that found it think it older than the change; "split": only some do. */
    readonly origin?: "preexisting" | "split";
    /** Where the gravest of them puts it. How grave it is, and why, each says for itself. */
    readonly path: string;
    readonly lines: { readonly from: number; readonly to: number } | null;
    readonly category: Placed["category"];
    readonly findings: ReadonlyArray<SideFinding>;
  }>;
  /** How many groups more there are than listed. */
  readonly more?: number;
  /** How many reviews of a side have another form, so that nothing was compared with them. */
  readonly unstructured: Partial<Readonly<Record<Side, number>>>;
  /** How many of its reviewers gave no answer on this tree: out of time or quota, say. */
  readonly unanswered: Partial<Readonly<Record<Side, number>>>;
}

type Opened = Extract<DurableEvent, { readonly type: "gate.opened" }>;

const spanOf = (lines: SideFinding["lines"]): SideFinding["lines"] =>
  lines === null ? null : { from: lines.from, to: lines.to };

/** The last answer each of `nodeIds` gave on `tree` in a run, before its Gate `gateId` if it is said. */
export const heardOn = (
  whole: ReadonlyArray<DurableEvent>,
  nodeIds: ReadonlySet<string>,
  tree: string,
  gateId?: string,
): ReadonlyArray<HeardReview> => {
  const [created] = whole;
  if (created?.type !== "run.created") return [];
  const graph = created.data.graph as GraphIR;
  const plan = planOf(graph, created.data.policyDigest, created.data.env);
  if (plan === undefined) return [];
  const end = whole.findIndex((e) => e.type === "gate.opened" && e.data.gateId === gateId);
  const log = end < 0 ? whole : whole.slice(0, end);
  const ranOn = new Map(
    log.flatMap((e) =>
      e.type === "node.started" && e.data.binding !== undefined
        ? [[e.execId, e.data.binding] as const]
        : [],
    ),
  );
  const cast = created.data.cast as Cast;
  const foundBy = findersOf(plan, cast, log.reduce(foldEngine, initialEngineState(created.runId)));
  const ended = log.filter((e) => e.type === "node.completed" && nodeIds.has(e.nodeId!));
  const { trees, submitted } = givenBy(plan, log, new Set(ended.map((e) => e.execId ?? null)));
  const last = new Map<string, HeardReview>();
  for (const { nodeId, scope, execId } of ended) {
    const node = graph.nodes[nodeId!];
    const said = submitted.get(execId ?? "");
    if (node?.kind !== "ai" || said === undefined || trees.get(execId!) !== tree) continue;
    const binding = ranOn.get(execId);
    last.set(node.id, {
      nodeId: node.id,
      scope,
      vendor: (binding ?? cast[node.role]!).vendor,
      submission: submissionOf(node, execId!, said, foundBy),
      ...standInOf(binding),
    });
  }
  return [...last.values()];
};

/**
 * The source run as it is of `tree` alone, for a review of that tree, and what its reviewers said
 * of it: at the Gate `gateId`, else at the last that showed the tree. What was said of any other
 * tree is left out, and so is a Gate's record of findings that may be of one.
 */
export const sourceOn = (
  log: ReadonlyArray<DurableEvent>,
  nodeIds: ReadonlySet<string>,
  tree: string,
  gateId = log.findLast(
    (e): e is Opened => e.type === "gate.opened" && e.data.sourceTreeSha === tree,
  )?.data.gateId,
): { readonly source: RunSummary; readonly heard: ReadonlyArray<HeardReview> } | undefined => {
  // Without one there is no Gate, and no human's answer, to speak of.
  const whole = summaryOf(log, gateId ?? "");
  const [created] = log;
  if (whole === undefined || created?.type !== "run.created") return undefined;
  const heard = heardOn(log, nodeIds, tree, gateId);
  const end = log.findIndex((e) => e.type === "gate.opened" && e.data.gateId === gateId);
  const before = end < 0 ? log : log.slice(0, end);
  const own = new Map(heard.map((one) => [one.nodeId, one.submission!.execId]));
  const standIns = new Map(
    heard.flatMap((one) => (one.standIn ? [[one.nodeId, one.standIn]] : [])),
  );
  const { nodes } = created.data.graph as GraphIR;
  const isAllOfIt = [...nodeIds].every((id) => {
    const last = before.findLast((e) => e.type === "node.completed" && e.nodeId === id);
    return last !== undefined && last.execId === own.get(id);
  });
  const { findings, told, moreMissing, standIns: _, ...rest } = whole;
  const reviews = Object.values(nodes).flatMap((node): RunSummary["reviews"] => {
    if (node.kind !== "ai" || !nodeIds.has(node.id)) return [];
    const { id: nodeId, role } = node;
    const missing = whole.reviews.find((one) => one.nodeId === nodeId && one.missing !== undefined);
    if (missing !== undefined) return [missing];
    const said = before.find((e) => e.type === "node.completed" && e.execId === own.get(nodeId));
    const standIn = standIns.get(nodeId);
    return own.has(nodeId) && said?.type === "node.completed"
      ? [{ nodeId, role, outcome: said.data.port, ...(standIn === undefined ? {} : { standIn }) }]
      : [{ nodeId, role }];
  });
  return {
    heard,
    source: {
      ...rest,
      reviews: heard.length === 0 ? [] : reviews,
      ...(heard.length === 0 || moreMissing === undefined ? {} : { moreMissing }),
      ...(isAllOfIt && findings !== undefined ? { findings } : {}),
      ...(isAllOfIt && told !== undefined ? { told } : {}),
    },
  };
};

/**
 * Sets the reviews of every side against one another; `files`: of the tree they all read, `due`:
 * how many reviewers each side that is given has.
 */
export const sideBySide = (
  heard: Partial<Readonly<Record<Side, ReadonlyArray<HeardReview>>>>,
  files: ReadonlyMap<string, string>,
  due = 0,
): SideBySide => {
  // Two runs may name an execution alike.
  const all = SIDES.flatMap((side) =>
    (heard[side] ?? []).flatMap(({ submission, ...one }) =>
      submission === undefined
        ? []
        : [
            {
              side,
              ...one,
              submission: { ...submission, execId: `${side}:${submission.execId}` },
            },
          ],
    ),
  );
  const { groups = [], more } = reconcile(all, files);
  const byExec = new Map(all.map((one) => [one.submission.execId, one]));
  const found = (id: string) => {
    const cut = id.lastIndexOf("#");
    const { side, nodeId, vendor, standIn, submission } = byExec.get(id.slice(0, cut))!;
    const number = Number(id.slice(cut + 1));
    const before = [...submission.finders![number]!].filter((one) => one !== vendor);
    return {
      side,
      nodeId,
      finding: submission.review!.findings[number]!,
      whose: {
        ...(standIn === undefined ? {} : { standIn }),
        ...(before.length === 0 ? {} : { foundBefore: before }),
      },
    };
  };
  const count = (of: (side: Side) => number) =>
    Object.fromEntries(SIDES.map((side) => [side, of(side)] as const).filter(([, n]) => n > 0));
  return {
    groups: groups.map(({ kind, members }) => {
      const those = members.map(found);
      const { path, lines, category } = those[0]!.finding;
      const old = those.filter(({ finding }) => finding.origin === "preexisting").length;
      return {
        by: SIDES.filter((side) => those.some((one) => one.side === side)),
        ...(kind === "contested" ? { isContested: true as const } : {}),
        ...(old === 0
          ? {}
          : { origin: old === those.length ? ("preexisting" as const) : ("split" as const) }),
        path,
        lines: spanOf(lines),
        category,
        findings: SIDES.flatMap((side) => those.filter((one) => one.side === side)).map(
          ({ side, nodeId, finding, whose }) => ({
            side,
            nodeId,
            lines: spanOf(finding.lines),
            severity: finding.severity,
            claim: finding.claim,
            ...(finding.origin === undefined ? {} : { origin: finding.origin }),
            ...whose,
          }),
        ),
      };
    }),
    ...(more === undefined ? {} : { more }),
    unstructured: count(
      (side) => all.filter((one) => one.side === side && !one.submission.review).length,
    ),
    unanswered: count((side) => (heard[side] === undefined ? 0 : due - heard[side].length)),
  };
};
