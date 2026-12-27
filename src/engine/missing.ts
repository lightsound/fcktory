import type { GraphIR } from "../ir/types.ts";
import { verifierOf } from "../ir/verify.ts";
import { isStaleScope, nodeKey } from "../reducer/reduce-run.ts";
import type { RunState } from "../reducer/types.ts";
import type { DurableEvent, EventDraft, HeldPart, Seg } from "../schema/types.ts";
import { inShadow } from "./attest.ts";
import { type Decision, decide } from "./decide.ts";
import type { Plan } from "./plan.ts";
import type { Turn } from "./turn.ts";
import { type EngineState, foldEngine, initialEngineState } from "./trail.ts";
import { acrossRounds, beside, inOrder, itemGone } from "./tree.ts";

/*
 * The AIs a run goes on without for want of quota (docs/design/m4-quota-switch.md §5): how the
 * log is told of them, and who is told of them after. Pure.
 */

/** The most parts one event lists. */
const MAX_PARTS = 100;

const placeOf = ({ scope, nodeId }: Pick<EventDraft, "scope" | "nodeId">) =>
  nodeKey(scope, nodeId!);

/** `parts` as an event lists them: the first hundred, and how many more there are. */
export const listed = (parts: ReadonlyArray<HeldPart>) => ({
  parts: parts.slice(0, MAX_PARTS),
  ...(parts.length > MAX_PARTS ? { more: parts.length - MAX_PARTS } : {}),
});

const keyOf = ({ scope, nodeId }: Pick<HeldPart, "scope" | "nodeId">) => nodeKey(scope, nodeId);

/**
 * The events that go on without every AI of `list` whose turn is to be missed, all in one
 * append: each is an attempt that ran on nothing, so it has no execId and no binding.
 */
export const missedOf = (
  ir: GraphIR,
  list: ReadonlyArray<Decision>,
  turns: ReadonlyArray<Turn>,
): ReadonlyArray<EventDraft> => {
  const byKey = new Map(turns.map((turn) => [turn.key, turn]));
  return list.flatMap((d): ReadonlyArray<EventDraft> => {
    const turn = d._tag === "StartAi" ? byKey.get(keyOf(d.at)) : undefined;
    if (d._tag !== "StartAi" || turn?._tag !== "miss") return [];
    const ids = { ...d.at, attempt: d.attempt };
    const { station } = ir.nodes[d.at.nodeId]!;
    const { why, vendor, model, resumeAt } = turn.part;
    const known = resumeAt === undefined ? {} : { resumeAt };
    const quota = {
      vendor,
      accountId: turn.accountId,
      model,
      why,
      ...known,
      missed: true,
    } as const;
    const failure = why === "rate_limited" ? why : "quota_exhausted";
    return [
      { type: "node.queued", ...ids, data: { station } },
      { type: "node.started", ...ids, data: { station } },
      { type: "node.failed", ...ids, data: { failure, quota } },
    ];
  });
};

/**
 * The run as it was right before a join of `drafts` was settled: what decide listed then, for
 * once a join is settled the AIs it leaves unstarted are listed no more, and the event (`by`)
 * that settled it.
 */
export const beforeJoin = (
  plan: Plan,
  log: ReadonlyArray<DurableEvent>,
  drafts: ReadonlyArray<EventDraft>,
) => {
  const joins = new Set(drafts.filter(({ type }) => type === "join.resolved").map(placeOf));
  const states = [initialEngineState(log[0]!.runId)];
  for (const e of log) states.push(foldEngine(states.at(-1)!, e));
  for (let i = log.length - 1; i >= 0; i -= 1) {
    const state = states[i]!;
    const list = decide(plan, state);
    const isSettled = list.some(
      (d) =>
        d._tag === "Emit" &&
        d.drafts.some((e) => e.type === "join.resolved" && joins.has(placeOf(e))),
    );
    if (!isSettled) return { state, list, by: log[i]! };
  }
  return undefined;
};

/** Whether `scope` is in a branch of the par that `join` settles, and no shadow's there. */
const isInPar = (
  scope: ReadonlyArray<Seg>,
  join: Pick<EventDraft, "scope" | "nodeId">,
): boolean => {
  const at = join.scope.length;
  const seg = scope[at];
  return (
    seg?.kind === "par" &&
    nodeKey(scope.slice(0, at), seg.node) === placeOf(join) &&
    !inShadow(scope)
  );
};

/**
 * What the log is told right before a join of `drafts` is resolved without AIs that a quota
 * holds back and that never ran: nothing else would say that they were to give an answer. What
 * else waits stays listed beside them. All of them are named, by as many events as it takes,
 * each saying how many are still to come (`more`).
 */
export const leftBehind = (
  { run: { held, nodes }, trail: { missed } }: EngineState,
  turns: ReadonlyArray<Turn>,
  drafts: ReadonlyArray<EventDraft>,
): ReadonlyArray<EventDraft> => {
  const joins = drafts.filter(({ type }) => type === "join.resolved");
  const known = new Map((held?.parts ?? []).map((part) => [keyOf(part), part]));
  for (const turn of turns) {
    // One that began since it was held back is none, unless that attempt was cut.
    const hasBegun = nodes[turn.key] !== undefined && nodes[turn.key]!.status !== "failed";
    if (turn._tag !== "go" && missed[turn.key] !== true && !hasBegun)
      known.set(turn.key, turn.part);
  }
  const isLeft = ({ scope }: HeldPart) => joins.some((join) => isInPar(scope, join));
  const left = [...known.values()].filter(isLeft);
  const others = held?.mode === "waiting" ? held.parts.filter((part) => !isLeft(part)) : [];
  const all = [...left, ...others];
  const out: Array<EventDraft> = [];
  for (let at = 0; at < left.length; at += MAX_PARTS)
    out.push({
      type: "run.held",
      scope: [],
      data: { mode: "waiting", ...listed(all.slice(at)) },
    });
  return out;
};

type Scope = ReadonlyArray<Seg>;
type Place = Pick<HeldPart, "scope" | "nodeId">;

/** An AI that a quota left without a result, and the event (by its place in the log) that says so. */
interface Loss {
  readonly part: HeldPart;
  readonly at: number;
  /** The nodes it kept from running in its round, itself among them. */
  readonly kept: ReadonlySet<string>;
  /** How much of its scope is of the branch the run went on without. */
  readonly depth: number;
}

const isUnder = (scope: Scope, at: Scope): boolean =>
  nodeKey(scope.slice(0, at.length), "") === nodeKey(at, "");

const noLoops = (scope: Scope): Scope => scope.filter(({ kind }) => kind !== "loop");

/** Whether `from` was of an earlier round than `scope` of a loop both are in. */
const isEarlier = (from: Scope, scope: Scope): boolean => {
  const at = from.findIndex((seg, i) => scope[i] === undefined || !isUnder([seg], [scope[i]]));
  const [a, b] = [from[at], scope[at]];
  return a?.kind === "loop" && b?.kind === "loop" && a.node === b.node && a.iteration < b.iteration;
};

const holds = (ir: GraphIR, seg: Seg, nodeId: string): boolean =>
  (seg.kind === "par"
    ? ir.pars[seg.node]!.branches.find(({ name }) => name === seg.branch)!
    : (seg.kind === "loop" ? ir.loops : ir.maps)[seg.node]!
  ).nodeIds.includes(nodeId);

/** The most of `scope` that `nodeId` is in too. */
const sharedWith = (ir: GraphIR, scope: Scope, nodeId: string): Scope => {
  const end = scope.findIndex((seg) => !holds(ir, seg, nodeId));
  return end < 0 ? scope : scope.slice(0, end);
};

/** What the log says of the ways taken: the joins resolved, and the edges out of a par. */
interface Ways {
  readonly joined: ReadonlySet<string>;
  readonly taken: ReadonlyArray<{ readonly scope: Scope; readonly edgeId: string }>;
}

/**
 * How deep in `scope` the branch is that the run went on without: the innermost one whose par
 * was joined, or the one that par is in when no way led on from it, and so on outwards.
 */
const lostDepth = (ir: GraphIR, scope: Scope, { joined, taken }: Ways): number => {
  let depth = scope.length;
  for (let i = scope.length - 1; i >= 0; i -= 1) {
    const seg = scope[i]!;
    const at = scope.slice(0, i);
    if (seg.kind !== "par" || !joined.has(nodeKey(at, seg.node))) continue;
    depth = i + 1;
    const members = new Set(ir.pars[seg.node]!.branches.flatMap(({ nodeIds }) => nodeIds));
    const ledOn = taken.some((way) => {
      const { fromNodeId } = ir.edges.find(({ id }) => id === way.edgeId)!;
      return isUnder(at, way.scope) && members.has(fromNodeId);
    });
    if (ledOn) break;
  }
  return depth;
};

/**
 * What did not run in the lost branch because the AI `nodeId` at `scope` gave no result: what
 * follows it there, and what a par or map in it that runs in turn had still to begin.
 */
const keptBy = (ir: GraphIR, { scope, nodeId }: Place, depth: number): ReadonlySet<string> => {
  const inTurn = scope.slice(depth).flatMap((seg): ReadonlyArray<string> => {
    if (seg.kind === "loop") return [];
    if ((seg.kind === "map" ? ir.maps : ir.pars)[seg.node]!.maxConcurrent !== 1) return [];
    if (seg.kind === "map") return ir.maps[seg.node]!.nodeIds;
    const { branches } = ir.pars[seg.node]!;
    const own = branches.findIndex(({ name }) => name === seg.branch);
    return branches.slice(own + 1).flatMap(({ nodeIds }) => nodeIds);
  });
  const lost = scope.slice(0, depth);
  // A set takes in what is added while it is gone through.
  const kept = new Set([nodeId, ...inTurn]);
  for (const from of kept)
    for (const edge of ir.edges)
      if (
        edge.fromNodeId === from &&
        !edge.isBackEdge &&
        lost.every((seg) => holds(ir, seg, edge.toNodeId))
      )
        kept.add(edge.toNodeId);
  return kept;
};

const shadowsOf = (ir: GraphIR): ReadonlySet<string> =>
  new Set(
    Object.values(ir.pars).flatMap(({ branches }) =>
      branches.filter(({ shadow }) => shadow).flatMap(({ nodeIds }) => nodeIds),
    ),
  );

/**
 * The AIs of the main line that a quota left without a result, as `log` says: those the run
 * went on without, those cut in a branch its join did not need, and those such a branch never
 * began. For a `reader`, less what is beside it, whose results it would not be told either.
 */
const lossesOf = (
  ir: GraphIR,
  log: ReadonlyArray<DurableEvent>,
  reader: Scope | undefined,
): ReadonlyArray<Loss> => {
  const out = new Map<string, { readonly part: HeldPart; readonly at: number }>();
  const joined = new Set<string>();
  const taken: Array<Ways["taken"][number]> = [];
  let waiting: ReadonlyArray<HeldPart> = [];
  log.forEach((e, at) => {
    const { scope, nodeId } = e;
    if (e.type === "run.held") {
      const before = log[at - 1];
      // The rest of what the event right before it began to name (leftBehind).
      const goesOn =
        before?.type === "run.held" &&
        before.seq === e.seq - 1 &&
        before.data.more !== undefined &&
        !before.data.parts.some((a) => e.data.parts.some((b) => keyOf(a) === keyOf(b)));
      waiting = goesOn ? [...waiting, ...e.data.parts] : e.data.parts;
    }
    if (e.type === "edge.traversed") taken.push({ scope, edgeId: e.data.edgeId });
    if (e.type === "join.resolved") {
      joined.add(placeOf(e));
      for (const part of waiting) if (isInPar(part.scope, e)) out.set(keyOf(part), { part, at });
    }
    if (nodeId === undefined) return;
    const key = nodeKey(scope, nodeId);
    if (e.type === "node.queued") {
      out.delete(key);
      waiting = waiting.filter((part) => keyOf(part) !== key);
    }
    if (e.type === "node.failed" && e.data.quota !== undefined) {
      const { why, vendor, model, resumeAt } = e.data.quota;
      const known = resumeAt === undefined ? {} : { resumeAt };
      out.set(key, { part: { nodeId, scope, why, vendor, model, ...known }, at });
    }
  });
  return [...out.values()].flatMap(({ part, at }) => {
    const { scope } = part;
    // A verifier is no review: the findings themselves say what it did not answer.
    if (verifierOf(ir.nodes[part.nodeId]) !== undefined) return [];
    if (inShadow(scope) || (reader !== undefined && beside(scope, reader))) return [];
    const depth = lostDepth(ir, scope, { joined, taken });
    return [{ part, at, depth, kept: keptBy(ir, part, depth) }];
  });
};

/**
 * Who gave no result for want of quota, in the manuscript's order: each AI cut or held back,
 * and each reviewer behind it that so was never asked, named with the quota that ran out. A
 * Gate (no `reader`) is told of the round that is on. An AI is told of each until the same one
 * is asked again, whatever round it is in by then: what it would have said is missing still.
 */
export const missingAt = (
  ir: GraphIR,
  run: RunState,
  log: ReadonlyArray<DurableEvent>,
  reader: Scope | undefined,
): ReadonlyArray<HeldPart> => {
  const shadows = shadowsOf(ir);
  const out = new Map<string, HeldPart>();
  for (const { part, at, kept } of lossesOf(ir, log, reader)) {
    const behind = [...kept].flatMap((nodeId): ReadonlyArray<HeldPart> => {
      const node = ir.nodes[nodeId]!;
      if (node.kind !== "ai" || node.station !== "council_room") return [];
      const scope = sharedWith(ir, part.scope, nodeId);
      const wasAsked = log.some((e) => e.nodeId === nodeId && isUnder(e.scope, scope));
      return shadows.has(nodeId) || wasAsked ? [] : [{ ...part, nodeId, scope }];
    });
    for (const lost of [part, ...behind]) {
      const place = noLoops(lost.scope);
      const isOver = log
        .slice(at + 1)
        .some(
          (e) =>
            !(reader !== undefined && beside(e.scope, reader)) &&
            ((e.type === "node.queued" &&
              e.nodeId === lost.nodeId &&
              isUnder(noLoops(e.scope), place)) ||
              (e.type === "map.expanded" && itemGone(lost.scope, e.nodeId!, e.scope, e.data.keys))),
        );
      if (!isOver && !(reader === undefined && isStaleScope(run, lost.scope)))
        out.set(acrossRounds(lost.scope, lost.nodeId), lost);
    }
  }
  return inOrder(ir, [...out.values()]);
};

/**
 * Whether a result is of an earlier round than one in which a quota kept its node from giving
 * another: a `reader` would take it for what is said of the work as it is now.
 */
export const outdatedBy = (
  ir: GraphIR,
  log: ReadonlyArray<DurableEvent>,
  reader: Scope,
): ((result: Place) => boolean) => {
  const losses = lossesOf(ir, log, reader);
  return ({ scope, nodeId }) =>
    losses.some(
      ({ part, kept, depth }) =>
        kept.has(nodeId) &&
        isEarlier(scope, part.scope) &&
        isUnder(noLoops(scope), noLoops(part.scope.slice(0, depth))),
    );
};

/**
 * `text` as the log may keep it for a terminal to show (run.failed's detail): one line, with
 * nothing in it that is not seen, 500 characters at the most.
 */
export const lineOf = (text: string): string =>
  text.slice(0, 500).replaceAll(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu, "\uFFFD");
