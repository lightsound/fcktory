import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Effect, Option, Schema } from "effect";
import { aiRolesOf } from "../capture/usage.ts";
import { logOfCase } from "../capture/capture.ts";
import type { CaptureCase } from "../capture/schema.ts";
import { runnerEnv, startRun } from "../engine/start.ts";
import { canonicalJson } from "../ir/dsl.ts";
import type { Cast, GraphIR, RepoPolicy } from "../ir/types.ts";
import type { QuotaSettings } from "../quota/choose.ts";
import type { ReplayComparison } from "../replay/compare.ts";
import type { MachineSettings } from "../replay/show.ts";
import { isOwnEnd, type RunSummary, summaryOf } from "../replay/summary.ts";
import type { Unlike } from "../replay/given.ts";
import { heardOn, sourceOn } from "../replay/side-by-side.ts";
import { takeInTree } from "../replay/trees.ts";
import type { DurableEvent } from "../schema/types.ts";
import { readSnapshot } from "../store/events.ts";
import { ReadSql } from "../store/sql.ts";
import { isRefRunId } from "../engine/run-id.ts";
import { driveWhenFree, leaseExpiry, type LiveConfig } from "../run/live.ts";
import { whyOf } from "../run/machine.ts";
import { refuse } from "../spec/spec-parts.ts";

/*
 * The runs of a comparison (docs/design/m4-council-replay.md §4): which they are is written to
 * a file before the first starts, so that a killed `fcktory replay` is taken on with --resume.
 * What each came to is only ever read from its log.
 */

const Id = Schema.String.check(Schema.makeFilter(isRefRunId, { expected: "a run id" }));

const Comparison = Schema.Struct({
  v: Schema.Literal(1),
  id: Id,
  caseId: Schema.String,
  caseDigest: Schema.String,
  scope: Schema.Literals(["full", "review"]),
  startedAt: Schema.Int,
  cast: Schema.Record(Schema.String, Schema.Unknown),
  /** The database its runs are in: a copy of it may not know what was run since. */
  db: Schema.String,
  /** The old cast's run; null: its log alone is compared. */
  old: Schema.NullOr(Id),
  /** Whether that run is one of an earlier comparison. */
  reused: Schema.Boolean,
  new: Id,
  /** Of the settings of this machine its runs are on (`settingsDigest`). */
  settings: Schema.optional(Schema.String),
  /** Of a review: what its reviewers are told, by its digest, and in what it is not as in the source run. */
  given: Schema.optional(
    Schema.Struct({
      digest: Schema.String,
      unlike: Schema.Array(
        Schema.Literals([
          "unknown",
          "hidden",
          "reports",
          "prior",
          "changed",
        ] satisfies ReadonlyArray<Unlike>),
      ),
      isUntold: Schema.optional(Schema.Literal(true)),
      hasAnswers: Schema.optional(Schema.Literal(true)),
      priorLeft: Schema.optional(Schema.Int),
    }),
  ),
});
export type Comparison = typeof Comparison.Type;

/** Of all a run does its work by on this machine; how much quota is held back is none of it. */
export const settingsDigest = ({ reserve: _reserve, ...machine }: MachineSettings): string =>
  createHash("sha256").update(canonicalJson(machine)).digest("hex");

/** What the runs of a comparison are of. */
export interface ReplayWork {
  readonly scope: Comparison["scope"];
  readonly graph: GraphIR;
  /** What they start from; of a review, what it looks at. */
  readonly treeSha: string;
  /** The Gate of the source run a human saw that tree at, of a review. */
  readonly gateId?: string | undefined;
  readonly review: CaptureCase["review"];
  /** What its AIs are instructed in; of a review, with what they are told of the change. */
  readonly instructions: CaptureCase["instructions"];
  /** Of a review, once the source run's log was looked for. */
  readonly given?: Comparison["given"];
}

/** Of a cast, those `graph` has work for: a run with any other is refused. */
export const castFor = (graph: GraphIR, cast: Cast): Cast => {
  const roles = new Set(aiRolesOf(graph).values());
  return Object.fromEntries(Object.entries(cast).filter(([role]) => roles.has(role)));
};

/** A case's id is whatever its file says: one that is no plain name goes by its digest. */
const dirOf = (stateDir: string, caseId: string) =>
  join(
    resolve(stateDir),
    "replays",
    isRefRunId(caseId) ? caseId : createHash("sha256").update(caseId).digest("hex").slice(0, 32),
  );

const readOne = (file: string): Comparison | undefined => {
  try {
    return Schema.decodeUnknownSync(Comparison)(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return undefined;
  }
};

/** The comparisons made of this very case, the latest first. */
const comparisonsOf = (stateDir: string, { caseId, integritySha256 }: CaptureCase) => {
  const dir = dirOf(stateDir, caseId);
  return (existsSync(dir) ? readdirSync(dir) : [])
    .filter((name) => name.endsWith(".json"))
    .flatMap((name) => readOne(join(dir, name)) ?? [])
    .filter(({ caseDigest }) => caseDigest === integritySha256)
    .toSorted((a, b) => b.startedAt - a.startedAt);
};

export const findComparison = (stateDir: string, captureCase: CaptureCase, id: string) => {
  const found = comparisonsOf(stateDir, captureCase).find((c) => c.id === id);
  return found === undefined
    ? Effect.fail(refuse(`there is no comparison '${id}' of case '${captureCase.caseId}' here`))
    : Effect.succeed(found);
};

/** A database by one name, however it is said. */
export const dbName = (file: string): string => {
  try {
    return realpathSync(file);
  } catch {
    return resolve(file);
  }
};

/**
 * That a run began, beside the plan it is of: written once its record is in the database and
 * before any AI starts, so that with the mark and no record the record is gone.
 */
const markOf = (stateDir: string, { caseId }: Comparison, runId: string) =>
  join(dirOf(stateDir, caseId), `${runId}.begun`);

const newComparison = (
  scope: Comparison["scope"],
  captureCase: CaptureCase,
  cast: Cast,
  db: string,
  settings: string,
  baseline: "rerun" | "recorded" | { readonly reuse: string },
  given: Comparison["given"],
): Comparison => {
  const now = Date.now();
  const id = `replay-${now.toString(36)}-${randomBytes(4).toString("hex")}`;
  return {
    v: 1,
    id,
    caseId: captureCase.caseId,
    caseDigest: captureCase.integritySha256,
    scope,
    startedAt: now,
    cast,
    db: dbName(db),
    old: baseline === "rerun" ? `${id}-old` : baseline === "recorded" ? null : baseline.reuse,
    reused: typeof baseline === "object",
    new: `${id}-new`,
    settings,
    ...(given === undefined ? {} : { given }),
  };
};

const save = (stateDir: string, comparison: Comparison) =>
  Effect.try({
    try: () => {
      const file = join(dirOf(stateDir, comparison.caseId), `${comparison.id}.json`);
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, `${JSON.stringify(comparison, null, 2)}\n`, {
        mode: 0o600,
        flag: "wx",
        flush: true,
      });
    },
    catch: (error) => refuse(`cannot record the comparison: ${String(error)}`, error),
  });

const logOf = (runId: string) =>
  ReadSql.use((sql) =>
    Effect.map(
      sql<{ envelope: string }>`SELECT envelope_json AS envelope FROM events
        WHERE run_id = ${runId} ORDER BY seq`,
      (rows) => rows.map(({ envelope }) => JSON.parse(envelope) as DurableEvent),
    ),
  );

/** A replay of this case, or undefined: a run of the same name that is none is not taken for it. */
const replaySummary = (runId: string, captureCase: CaptureCase, scope: Comparison["scope"]) =>
  Effect.map(logOf(runId), (log) => {
    const [created] = log;
    return created?.type === "run.created" &&
      created.data.replay?.caseDigest === captureCase.integritySha256 &&
      created.data.replay.scope === scope
      ? summaryOf(log)
      : undefined;
  });

/** What a comparison came to so far, from the logs of its runs. */
export const comparisonNow = (
  stateDir: string,
  comparison: Comparison,
  captureCase: CaptureCase,
  oldCast: Cast,
  work: ReplayWork,
) =>
  Effect.gen(function* () {
    const { scope, graph, treeSha, gateId } = work;
    const log = yield* logOfCase(captureCase);
    const source =
      log === undefined
        ? undefined
        : scope === "full"
          ? summaryOf(log)
          : sourceOn(log, new Set(aiRolesOf(graph).keys()), treeSha, gateId)?.source;
    const earlier: Array<ReplayComparison["earlier"][number]> = [];
    for (const other of comparisonsOf(stateDir, captureCase)) {
      if (
        other.scope !== scope ||
        other.startedAt >= comparison.startedAt ||
        other.id === comparison.id
      )
        continue;
      const run = yield* replaySummary(other.new, captureCase, scope);
      if (run === undefined || run.end._tag === "unfinished") continue;
      earlier.push({
        id: other.id,
        startedAt: other.startedAt,
        new: run,
        cast: castFor(graph, other.cast as Cast),
        ...(scope === "review" && other.given?.digest !== comparison.given?.digest
          ? { isToldOther: true as const }
          : {}),
      });
    }
    const { digest: _, ...notes } = comparison.given ?? {};
    const out: ReplayComparison = {
      id: comparison.id,
      caseId: comparison.caseId,
      scope,
      ...(scope === "full" ? {} : { treeSha }),
      ...notes,
      startedAt: comparison.startedAt,
      source,
      sourceEnv: captureCase.env,
      old:
        comparison.old === null
          ? undefined
          : yield* replaySummary(comparison.old, captureCase, scope),
      owed: comparison.old !== null,
      reused: comparison.reused,
      new: yield* replaySummary(comparison.new, captureCase, scope),
      begun: {
        // One taken over from before was over by then.
        old:
          comparison.old !== null &&
          (comparison.reused || existsSync(markOf(stateDir, comparison, comparison.old))),
        new: existsSync(markOf(stateDir, comparison, comparison.new)),
      },
      casts: { old: castFor(graph, oldCast), new: castFor(graph, comparison.cast as Cast) },
      earlier,
    };
    return out;
  });

/** What the reviewers of each side said of the tree a review looked at. */
export const heardNow = (comparison: Comparison, captureCase: CaptureCase, work: ReplayWork) =>
  Effect.gen(function* () {
    const { graph, treeSha, gateId } = work;
    const nodeIds = new Set(aiRolesOf(graph).keys());
    const source = yield* logOfCase(captureCase);
    const { old } = comparison;
    // A side there is no run of is left out: nobody was asked there.
    return {
      ...(source === undefined
        ? {}
        : { source: sourceOn(source, nodeIds, treeSha, gateId)?.heard ?? [] }),
      ...(old === null ? {} : { old: heardOn(yield* logOf(old), nodeIds, treeSha) }),
      new: heardOn(yield* logOf(comparison.new), nodeIds, treeSha),
    };
  });

/** Who does a run, the order of its roles aside. */
export const sameCast = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

/** An earlier replay of the case by this cast that came to its end by itself. */
interface EarlierResult {
  readonly runId: string;
  readonly startedAt: number;
  readonly env: RunSummary["env"];
}

/** Those that may stand for the old cast's, the latest first. */
export const earlierResults = (
  captureCase: CaptureCase,
  oldCast: Cast,
  { scope, graph, instructions }: Pick<ReplayWork, "scope" | "graph" | "instructions">,
) =>
  Effect.gen(function* () {
    const sql = yield* ReadSql;
    const rows = yield* sql<{ runId: string; envelope: string }>`
      SELECT run_id AS runId, envelope_json AS envelope FROM events WHERE seq = 1
        AND json_extract(envelope_json, '$.data.replay.caseDigest') = ${captureCase.integritySha256}
        AND json_extract(envelope_json, '$.data.replay.scope') = ${scope}
      ORDER BY gseq DESC`;
    const own = castFor(graph, oldCast);
    const found: Array<EarlierResult> = [];
    for (const { runId, envelope } of rows) {
      const created = JSON.parse(envelope) as DurableEvent;
      if (created.type !== "run.created" || !sameCast(created.data.cast, own)) continue;
      // One that was told other things is no result of the cast in this.
      if (canonicalJson(created.data.instructions ?? {}) !== canonicalJson(instructions ?? {}))
        continue;
      const summary = yield* replaySummary(runId, captureCase, scope);
      if (summary === undefined) continue;
      const { end, startedAt, env } = summary;
      // One somebody cancelled, or that this machine broke, says nothing of the cast.
      if (isOwnEnd(end)) found.push({ runId, startedAt, env });
    }
    return found;
  });

/**
 * A replay asks nobody and has no other AI to turn to: without quota it stops at once, for
 * --resume to go on with, and goes on without no reviewer.
 */
const QUOTA: QuotaSettings = { switchAfterMs: 0, waitUpToMs: 0, onMissing: "suspend" };

/** Why a run that began and is not in the database is not begun again. */
export const lostRun = (runId: string, db: string) =>
  refuse(
    `run '${runId}' began, and its record is not in ${db}: running it again would have its AIs do their work twice; start a new comparison`,
  );

/** Why the new cast is not run once this machine ended the old cast's run. */
export const brokenBaseline = ({ runId, end }: RunSummary) =>
  refuse(
    `the old cast's run '${runId}' was ended by this machine and not by the cast (${end._tag === "stopped" ? (end.failure ?? end.status) : end._tag}), so there is nothing to compare the new cast with; put that right and start a new comparison, or use --baseline recorded`,
  );

/** Starts `runId` unless it is there, and drives it to its end or until a quota stops it. */
const drivenToEnd = (
  runId: string,
  cast: Cast,
  captureCase: CaptureCase,
  work: ReplayWork,
  env: RunSummary["env"],
  mark: string,
  { say, controller, dirs }: Pick<LiveConfig, "say" | "controller" | "dirs">,
) =>
  Effect.gen(function* () {
    const found = Option.getOrUndefined(yield* readSnapshot(runId));
    if (found === undefined) {
      if (existsSync(mark)) return yield* lostRun(runId, dirs.db);
      yield* startRun({
        runId,
        graph: work.graph,
        cast: castFor(work.graph, cast),
        policy: captureCase.policy as unknown as RepoPolicy,
        mode: "live",
        env,
        ...(work.instructions === undefined ? {} : { instructions: work.instructions }),
        quota: QUOTA,
        // As the source run read its councils, or the two could not be put side by side.
        ...(work.review === undefined ? {} : { review: work.review }),
        replay: {
          caseId: captureCase.caseId,
          sourceRunId: captureCase.sourceRunId,
          caseDigest: captureCase.integritySha256,
          scope: work.scope,
          // The run of a review begins from the change itself.
          ...(work.scope === "full" ? {} : { baseTreeSha: captureCase.baseTreeSha }),
        },
      });
    } else if (
      found.state.replay?.caseDigest !== captureCase.integritySha256 ||
      found.state.replay.scope !== work.scope
    ) {
      return yield* refuse(
        `run '${runId}' is no ${work.scope} replay of case '${captureCase.caseId}'`,
      );
    } else if (found.state.status !== "running") {
      return "over" as const;
    }
    yield* Effect.try({
      try: () => writeFileSync(mark, "", { mode: 0o600, flush: true }),
      catch: (error) => refuse(`cannot record that '${runId}' began: ${String(error)}`, error),
    });
    yield* say({ event: "replay.run", runId, resumed: found !== undefined });
    const waitMs =
      found === undefined
        ? 0
        : Math.max(controller.leaseMs * 2, (yield* leaseExpiry(runId)) - Date.now()) + 5000;
    const drive = driveWhenFree(runId, waitMs, say);
    const ended = yield* drive.pipe(
      Effect.map((state) => state.run),
      Effect.catch((error) =>
        // A part that broke ended the run: that is what this run came to. Anything else, such as
        // another controller's lease, is no end of it.
        Effect.flatMap(readSnapshot(runId), (now) => {
          const state = Option.getOrUndefined(now)?.state;
          return state?.status === "failed" || state?.status === "cancelled"
            ? Effect.as(say({ event: "replay.broke", runId, reason: whyOf(error) }), state)
            : Effect.fail(error);
        }),
      ),
    );
    yield* say({ event: "replay.run.ended", runId, status: ended.status });
    if (ended.status !== "running") return "over" as const;
    return ended.held?.mode === "suspended" ? ("suspended" as const) : ("waiting" as const);
  });

/** Has the comparison's runs driven, the old cast's first; which one a quota stopped, if any. */
export const runComparison = (options: {
  readonly stateDir: string;
  readonly config: LiveConfig;
  readonly captureCase: CaptureCase;
  readonly work: ReplayWork;
  /** What the case's bundle has of a tree. */
  readonly bundledTree: (
    treeSha: string,
  ) => { readonly bytes: Uint8Array; readonly ref: string } | undefined;
  readonly casts: { readonly old: Cast; readonly new: Cast };
  /** The settings of this machine, by their digest. */
  readonly settings: string;
  /** One to go on with, or what a new one compares with. */
  readonly go:
    | { readonly resume: Comparison }
    | { readonly baseline: "rerun" | "recorded" | "reuse" };
}) =>
  Effect.gen(function* () {
    const { stateDir, config, captureCase, work, casts, settings, go } = options;
    const { scope, treeSha } = work;
    const needed = [
      ["base", captureCase.baseTreeSha],
      ...(scope === "full" ? [] : [["reviewed", treeSha] as const]),
    ] as const;
    for (const [name, sha] of needed) {
      yield* takeInTree({
        treesDir: config.dirs.trees,
        treeSha: sha,
        caseDigest: captureCase.integritySha256,
        name,
        bundle: options.bundledTree(sha),
      });
    }
    const env = yield* runnerEnv(treeSha);
    const same = (other: RunSummary["env"]) => canonicalJson(other) === canonicalJson(env);
    let comparison: Comparison;
    if ("resume" in go) {
      comparison = go.resume;
      // Both runs of a comparison are on one machine's tools, or the casts are not all that differs.
      for (const runId of [comparison.old, comparison.new]) {
        const run = runId === null ? undefined : yield* replaySummary(runId, captureCase, scope);
        if (run !== undefined && !same(run.env)) {
          return yield* refuse(
            `run '${run.runId}' of comparison '${comparison.id}' was on another toolchain or lockfile; put those back, or start a new comparison`,
          );
        }
      }
    } else if (go.baseline === "reuse") {
      const made = comparisonsOf(stateDir, captureCase);
      const usable = (yield* earlierResults(captureCase, casts.old, work)).find(
        (r) =>
          same(r.env) &&
          made.some(
            (c) => !c.reused && (c.old === r.runId || c.new === r.runId) && c.settings === settings,
          ),
      );
      if (usable === undefined) {
        return yield* refuse(
          "the old cast has no earlier result on this toolchain, this lockfile and these settings of this machine; use --baseline rerun",
        );
      }
      comparison = newComparison(
        scope,
        captureCase,
        casts.new,
        config.dirs.db,
        settings,
        {
          reuse: usable.runId,
        },
        work.given,
      );
    } else {
      comparison = newComparison(
        scope,
        captureCase,
        casts.new,
        config.dirs.db,
        settings,
        go.baseline,
        work.given,
      );
    }
    if (!("resume" in go)) yield* save(stateDir, comparison);
    yield* config.say({ event: "replay.started", id: comparison.id });
    const todo = [
      ...(comparison.old === null || comparison.reused
        ? []
        : [{ runId: comparison.old, cast: casts.old }]),
      { runId: comparison.new, cast: casts.new },
    ];
    let stopped: string | undefined;
    for (const { runId, cast } of todo) {
      const mark = markOf(stateDir, comparison, runId);
      const end = yield* drivenToEnd(runId, cast, captureCase, work, env, mark, config);
      if (end === "over") {
        const run =
          runId === comparison.old ? yield* replaySummary(runId, captureCase, scope) : undefined;
        if (run === undefined || isOwnEnd(run.end)) continue;
        return { comparison, stopped, broken: run };
      }
      stopped = runId;
      break;
    }
    return { comparison, stopped, broken: undefined };
  });
