import { Data, Effect, Option, Runtime, Schema, Semaphore } from "effect";
import { inShadow } from "../engine/attest.ts";
import { missingAt } from "../engine/missing.ts";
import { MISSING } from "../engine/moves.ts";
import type { GraphIR } from "../ir/types.ts";
import type { QuotaSettings } from "../quota/choose.ts";
import { initialRunState, nodeKey, reduceRun } from "../reducer/reduce-run.ts";
import type { DurableEvent, HeldPart, RunHeld, Seg } from "../schema/types.ts";
import { readRunEvents, readSnapshot } from "../store/events.ts";
import { missingCount } from "../surface/held.ts";

/*
 * What `fcktory run` takes and says of quotas (docs/design/m4-quota-switch.md §2, §5): the
 * spec's settings, and a line for each switch, wait and missing review as the log has them.
 */

const MINUTE = 60_000;
/** Seven days: whenever a week's window ends, it is within that. */
const MAX_WAIT = 10_080;
const SWITCH_AFTER = 15;
const WAIT_UP_TO = 300;

const Minutes = Schema.Number.check(
  Schema.isInt(),
  Schema.isBetween({ minimum: 0, maximum: MAX_WAIT }),
);

const FIELDS = {
  switchAfterMinutes: Schema.optional(Minutes),
  waitUpToMinutes: Schema.optional(Minutes),
  onMissing: Schema.optional(Schema.Literals(["proceed", "suspend"])),
};

/** The spec's `quota`; a field it does not know is dropped here and refused by `settingsOf`. */
export const QuotaSpec = Schema.Struct(FIELDS);

/** The settings a run records, with what the spec leaves out filled in, or why it may not. */
export const settingsOf = (
  given: typeof QuotaSpec.Type = {},
  /** As the file has it: decoding drops what it does not know. */
  raw: unknown = {},
): QuotaSettings | string => {
  const unknown = Object.keys(raw as object).find((key) => !Object.hasOwn(FIELDS, key));
  if (unknown !== undefined)
    return `the spec's quota has ${JSON.stringify(unknown)}; it takes only ${Object.keys(FIELDS).join(", ")}`;
  const waitUpTo = given.waitUpToMinutes ?? WAIT_UP_TO;
  const switchAfter = given.switchAfterMinutes ?? Math.min(SWITCH_AFTER, waitUpTo);
  if (switchAfter > waitUpTo)
    return `the spec's quota.switchAfterMinutes (${switchAfter}) is longer than its waitUpToMinutes (${waitUpTo})`;
  return {
    switchAfterMs: switchAfter * MINUTE,
    waitUpToMs: waitUpTo * MINUTE,
    onMissing: given.onMissing ?? "proceed",
  };
};

/** What to say when a resumed run goes on by other settings than the spec's, if it does. */
export const keptSettings = (
  given: QuotaSettings,
  recorded: QuotaSettings | undefined,
): Record<string, unknown> | undefined =>
  recorded !== undefined &&
  recorded.switchAfterMs === given.switchAfterMs &&
  recorded.waitUpToMs === given.waitUpToMs &&
  recorded.onMissing === given.onMissing
    ? undefined
    : { event: "quota.recorded", quota: recorded ?? null };

const keyOf = ({ scope, nodeId }: HeldPart) => nodeKey(scope, nodeId);

/** Whether `scope` is in a branch of the par `parId` at `at`. */
const isInPar = (scope: ReadonlyArray<Seg>, at: ReadonlyArray<Seg>, parId: string): boolean => {
  const seg = scope[at.length];
  return seg?.kind === "par" && nodeKey(scope.slice(0, at.length), seg.node) === nodeKey(at, parId);
};

type Line = Record<string, unknown>;

const ENDS: ReadonlyMap<DurableEvent["type"], string> = new Map([
  ["run.completed", "completed"],
  ["run.failed", "failed"],
  ["run.cancelled", "cancelled"],
]);

/** What ends the parts a join leaves running, written between a list of waits and that join. */
const isCancelling = (e: DurableEvent): boolean =>
  e.type === "actor.finished" || (e.type === "node.failed" && e.data.failure === "cancelled");

/**
 * Reads a run's log on from its start, page by page, and returns the lines it makes: each
 * switch, each wait and each review the run goes on without. Who is missing is asked of what
 * tells the Gate (missingAt), and each is told of once until it is asked again: at a join those
 * a quota stopped there, and at each Gate and the run's end, however it ends, the reviewers
 * behind them too, for only then is it settled which ways the run went. `more`: another page may
 * follow, so a wait at the end of this one is kept until it is known whether a join was
 * written with it: then it is over already (leftBehind). An empty page ends the log. A
 * suspension is told of by who ends the run.
 */
export const quotaNews = (runId: string) => {
  const log: Array<DurableEvent> = [];
  const told = new Set<string>();
  /** Where each AI of the main line is that the log itself says a quota stopped. */
  const stopped = new Map<string, ReadonlyArray<Seg>>();
  const stop = ({ scope, nodeId }: Pick<HeldPart, "scope" | "nodeId">) => {
    if (!inShadow(scope)) stopped.set(nodeKey(scope, nodeId), scope);
  };
  let run = initialRunState(runId);
  let ir: GraphIR | undefined;
  let waits: ReadonlyArray<Extract<DurableEvent, { readonly type: "run.held" }>> = [];
  const untold = (parts: ReadonlyArray<HeldPart>) => {
    const left = parts.filter((part) => !told.has(keyOf(part)));
    for (const part of left) told.add(keyOf(part));
    return left;
  };
  const linesOf = (e: DurableEvent): ReadonlyArray<Line> => {
    if (e.type === "run.created") ir = e.data.graph as GraphIR;
    // Of the run, missingAt asks only which round of each loop is on.
    if (e.type === "loop.iteration.started") run = reduceRun(run, { ...e, seq: run.asOfSeq + 1 });
    if (MISSING.has(e.type)) log.push(e);
    if (e.type === "run.held") e.data.parts.forEach(stop);
    // As the Gate has it: nothing of a round that is over.
    const missing = () => (ir === undefined ? [] : missingAt(ir, run, log, undefined));
    if (e.type === "gate.opened") {
      const atGate = e.data.missing ?? { parts: [] };
      const parts = untold(atGate.parts);
      // The Gate names a hundred at the most: how many there are in all is told then.
      const count = atGate.more === undefined ? {} : { count: missingCount(atGate) };
      return parts.length === 0 && atGate.more === undefined
        ? []
        : [{ event: "quota.missing", runId, missing: { parts }, ...count }];
    }
    const status = ENDS.get(e.type);
    if (status !== undefined) {
      const parts = untold(missing());
      return parts.length === 0
        ? []
        : [{ event: "quota.missing", runId, missing: { parts }, status }];
    }
    const { nodeId, scope } = e;
    if (nodeId === undefined) return [];
    const line = { event: e.type, runId, nodeId, scope, ...e.data };
    if (e.type === "node.queued") {
      told.delete(nodeKey(scope, nodeId));
      stopped.delete(nodeKey(scope, nodeId));
    }
    if (e.type === "node.started" && e.data.binding?.switched !== undefined) return [line];
    if (e.type === "node.failed" && e.data.quota?.missed === true) {
      told.add(nodeKey(scope, nodeId));
      return [line];
    }
    if (e.type === "node.failed" && e.data.quota !== undefined) stop({ scope, nodeId });
    // missingAt reads the whole log: it is asked only when somebody there is to be told of.
    if (
      e.type !== "join.resolved" ||
      ![...stopped].some(([key, at]) => !told.has(key) && isInPar(at, scope, nodeId))
    )
      return [];
    const parts = untold(
      missing().filter((part) => stopped.has(keyOf(part)) && isInPar(part.scope, scope, nodeId)),
    );
    return parts.length === 0 ? [] : [{ ...line, missing: { parts } }];
  };
  const waited = (settled: object): ReadonlyArray<Line> => {
    const lines = waits.map(({ type, data }) => ({ event: type, runId, ...data, ...settled }));
    waits = [];
    return lines;
  };
  return (events: ReadonlyArray<DurableEvent>, more = false): ReadonlyArray<Line> => {
    const lines = events.flatMap((e): ReadonlyArray<Line> => {
      const before = waits.at(-1);
      // A list too long for one event goes on in the next, with none of the same.
      const goesOn =
        e.type === "run.held" &&
        before?.data.more !== undefined &&
        !e.data.parts.some((part) => before.data.parts.some((a) => keyOf(a) === keyOf(part)));
      const over =
        goesOn || isCancelling(e)
          ? []
          : waited(e.type === "join.resolved" ? { settled: true } : {});
      if (e.type === "run.held" && e.data.mode === "waiting") waits = [...waits, e];
      return [...over, ...linesOf(e)];
    });
    return more ? lines : [...lines, ...waited({})];
  };
};

/** Whether a wait on record may go on still: some part of it is not back yet. */
const isOn = (held: RunHeld | undefined, now: number): boolean =>
  held?.mode === "waiting" &&
  held.parts.some(({ resumeAt }) => resumeAt === undefined || resumeAt > now);

/**
 * Says the news of a run from here on: `tell` reads the log to its end now, and the lines of
 * one reading never mix with another's. What came before is read too, and not said again but
 * for a wait that is still on: the log does not repeat it.
 */
export const followQuota = <E, R>(
  runId: string,
  say: (line: Record<string, unknown>) => Effect.Effect<void, E, R>,
) =>
  Effect.gen(function* () {
    const found = Option.getOrUndefined(yield* Effect.orDie(readSnapshot(runId)));
    const held = found?.state.held;
    const news = quotaNews(runId);
    const lock = yield* Semaphore.make(1);
    const from = found?.asOfSeq ?? 0;
    let after = 0;
    while (after < from) {
      const page = yield* Effect.orDie(readRunEvents(runId, after));
      const old = page.filter(({ seq }) => seq <= from);
      if (old.length === 0) break;
      news(old, true);
      after = old.at(-1)!.seq;
    }
    news([]);
    if (isOn(held, Date.now())) yield* say({ event: "run.held", runId, ...held });
    const tell = Effect.gen(function* () {
      for (;;) {
        const page = yield* Effect.orDie(readRunEvents(runId, after));
        // One append is read whole: a wait at the log's end has no join to come with it.
        for (const line of news(page, page.length > 0)) yield* say(line);
        if (page.length === 0) return after;
        after = page.at(-1)!.seq;
      }
    }).pipe(lock.withPermits(1));
    return tell;
  });

/** EX_TEMPFAIL: the run stopped for a quota and can go on later; a failed run ends in 1. */
const SUSPENDED_EXIT = 75;

/** The run stopped for a quota. All was said already: only the exit code is left. */
export class RunSuspended extends Data.TaggedError("RunSuspended")<{ readonly runId: string }> {
  override readonly [Runtime.errorExitCode] = SUSPENDED_EXIT;
  override readonly [Runtime.errorReported] = false;
}
