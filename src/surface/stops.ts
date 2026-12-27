import { planOf } from "../engine/plan.ts";
import { type Stall, stalledAt } from "../engine/stall.ts";
import { closedByOthers, unresolvedAt } from "../engine/prior.ts";
import { foldEngine, foldEvents, initialEngineState } from "../engine/trail.ts";
import { SEVERITIES } from "../ir/findings.ts";
import type { Cast, GraphIR, Vendor } from "../ir/types.ts";
import { isStaleScope, nodeKey } from "../reducer/reduce-run.ts";
import type { DurableEvent, Seg } from "../schema/types.ts";
import { mendedBy } from "./findings.ts";
import { named, WEIGHT } from "./name.ts";

/* Why the rounds that mend by themselves ended, for a person (m4-council-replay.md §2). */

export interface Stop {
  readonly loopId: string;
  /** The scope the loop is in. */
  readonly scope: ReadonlyArray<Seg>;
  /** The round it ended in. */
  readonly rounds: number;
  /** Absent: it had no round left. */
  readonly stall?: Stall;
}

/**
 * The loops that ended without passing, as things stand at the end of `log`, in a run that
 * recorded review settings. Each is asked of as it was when it ended, by what ended it.
 */
export const stopsOf = (log: ReadonlyArray<DurableEvent>): ReadonlyArray<Stop> => {
  const [first] = log;
  if (first?.type !== "run.created" || first.data.review === undefined) return [];
  const ir = first.data.graph as GraphIR;
  const plan = planOf(ir, first.data.policyDigest, first.data.env);
  if (plan === undefined) return [];
  const stops = new Map<string, Stop>();
  let state = initialEngineState(first.runId);
  const end = (loopId: string, scope: ReadonlyArray<Seg>, nodeId: string, port: string) => {
    const back = ir.edges.flatMap((e) =>
      e.isBackEdge && e.loopId === loopId && e.fromNodeId === nodeId && e.fromPort === port
        ? [e.id]
        : [],
    );
    const key = nodeKey(scope, loopId);
    // A round a human sent back is never kept from beginning by a stall: only the count does that.
    const stall =
      ir.nodes[nodeId]!.kind === "gate" ? undefined : stalledAt(plan, state, loopId, scope, back);
    const rounds = state.run.loops[key]!.iteration;
    stops.set(key, { loopId, scope, rounds, ...(stall === undefined ? {} : { stall }) });
  };
  for (const e of log) {
    if (e.type === "edge.traversed") {
      const edge = ir.edges.find(({ id }) => id === e.data.edgeId);
      if (edge?.onExhausted === true && edge.loopId !== undefined)
        end(edge.loopId, e.scope, edge.fromNodeId, edge.fromPort);
    }
    const cause = e.type === "run.failed" ? e.data.cause : undefined;
    if (cause?.why === "budget") {
      const { nodeId, scope } = cause;
      const port = state.run.nodes[nodeKey(scope, nodeId)]?.port;
      const back = ir.edges.find(
        (one) => one.isBackEdge && one.fromNodeId === nodeId && one.fromPort === port,
      );
      const at = scope.findIndex((seg) => seg.kind === "loop" && seg.node === back?.loopId);
      if (at >= 0) end(back!.loopId!, scope.slice(0, at), nodeId, port!);
    }
    state = foldEngine(state, e);
  }
  return [...stops.values()].filter(({ scope }) => !isStaleScope(state.run, scope));
};

/** How many findings no review has said to be mended, of each severity there is any of. */
type Left = Partial<Readonly<Record<(typeof SEVERITIES)[number], number>>>;

/** How many findings of one company another said to be mended. */
interface ByOther {
  readonly found: Vendor;
  readonly by: Vendor;
  readonly count: number;
}

/** What the last line of a run says of its reviews: nothing, where there is nothing to say. */
export const endOf = (
  log: ReadonlyArray<DurableEvent>,
): {
  readonly stops?: ReadonlyArray<Stop>;
  readonly unresolved?: Left;
  readonly resolvedByOther?: ReadonlyArray<ByOther>;
} => {
  const [first] = log;
  if (first?.type !== "run.created" || first.data.review === undefined) return {};
  const plan = planOf(first.data.graph as GraphIR, first.data.policyDigest, first.data.env);
  if (plan === undefined) return {};
  const stops = stopsOf(log);
  const state = foldEvents(first.runId, log);
  const open = unresolvedAt(plan, state).flatMap((one) => one.open);
  const counts = SEVERITIES.flatMap((severity) => {
    const { length } = open.filter((one) => one.severity === severity);
    return length === 0 ? [] : [[severity, length] as const];
  });
  const closed = closedByOthers(plan, first.data.cast as Cast, state);
  const others = Object.values(Object.groupBy(closed, ({ found, by }) => `${found} ${by}`));
  return {
    ...(stops.length === 0 ? {} : { stops }),
    ...(counts.length === 0 ? {} : { unresolved: Object.fromEntries(counts) }),
    ...(closed.length === 0
      ? {}
      : {
          resolvedByOther: others.map((those) => {
            const [{ found, by }] = those as [(typeof closed)[number]];
            return { found, by, count: those!.length };
          }),
        }),
  };
};

export const UNRESOLVED = "直ったと確かめていない審査の指摘";
/** A Gate shows what two of them agree on as one. */
export const HOW_COUNTED = "（審査役ごとに数えた件数。同じ問題を 2 つの審査役が挙げると 2 件）";
export const leftLine = (left: Left): string =>
  SEVERITIES.flatMap((severity) => {
    const count = left[severity];
    return count === undefined ? [] : [`${WEIGHT[severity]} ${count} 件`];
  }).join(" / ");

export const BY_OTHER = "別の会社が直ったと答えた指摘";
export const byOtherLine = (all: ReadonlyArray<ByOther>): string =>
  all.map(({ found, by, count }) => `${mendedBy(found, by)}: ${count} 件`).join(" / ");

const why = (stall: Stall | undefined): string =>
  stall === undefined
    ? "回数の上限に達しました。"
    : stall.why === "tree"
      ? `直しても、${stall.rounds} 回続けてファイルが前の周と同じで、同じ所から差し戻されました。`
      : `同じ重い指摘が、${stall.rounds} 回続けて「まだ残っています」と答えられました（${stall.ids.map(named).join("、")}）。`;

export const STOPPED = "自動の直しが止まった理由";

/** One line for each. */
export const stopLines = (stops: ReadonlyArray<Stop>): ReadonlyArray<string> =>
  stops.map(({ loopId, scope, rounds, stall }) => {
    const items = scope.flatMap((seg) => (seg.kind === "map" ? [named(seg.key)] : []));
    const where = `${named(loopId)}${items.length === 0 ? "" : `［${items.join(" / ")}］`}`;
    return `- 繰り返し ${where} は ${rounds} 周目で止まりました: ${why(stall)}`;
  });
