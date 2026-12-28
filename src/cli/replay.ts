import { createHash } from "node:crypto";
import { readOnlySqlLayer } from "../run/read-sql.ts";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { Console, Effect, Exit, HashMap, Layer, Option } from "effect";
import { CliError, Command, Flag } from "effect/cli";
import {
  logOfCase,
  MAX_REFS,
  OVERRULES,
  readCaptureFile,
  readRegularSync,
} from "../capture/capture.ts";
import type { CaptureCase, CaptureUsage } from "../capture/schema.ts";
import { aiRolesOf, usageOf } from "../capture/usage.ts";
import { pathsIn } from "../engine/reviews.ts";
import { ReviewedFiles } from "../engine/services.ts";
import { checked } from "../engine/start.ts";
import { canonicalJson } from "../ir/dsl.ts";
import type { Cast, GraphIR, RepoPolicy, RoleBinding } from "../ir/types.ts";
import { accountKey, EMPTY_QUOTA, type QuotaState, record } from "../quota/policy.ts";
import {
  compareLines,
  isBroken,
  isComplete,
  isLost,
  type ReplayComparison,
} from "../replay/compare.ts";
import {
  checksOf,
  fullEstimate,
  recordedOf,
  reviewersOf,
  reviewEstimate,
} from "../replay/estimate.ts";
import { givenIn, instructedBy } from "../replay/given.ts";
import { reviewGraph } from "../replay/review-graph.ts";
import {
  estimateLines,
  type MachineSettings,
  type ReplayEstimate,
  type WindowSeen,
} from "../replay/show.ts";
import { sideBySide } from "../replay/side-by-side.ts";
import type { ArtifactRef, DurableEvent } from "../schema/types.ts";
import { sayText } from "../surface/held.ts";
import { inline, oneLine, shownJson } from "../surface/name.ts";
import { ReadSql } from "../store/sql.ts";
import { isRefRunId } from "../engine/run-id.ts";
import { EMPTY_TREE, isTreeSha } from "../tree/git-args.ts";
import { reviewedFilesLayer } from "../tree/reviewed-files.ts";
import { treeStoreLayer } from "../tree/store.ts";
import { checkExplicitCaseId, mapCaptureError, requireDbFile } from "./capture.ts";
import { livePartsLayer, loginProblem, noShipping } from "../run/live.ts";
import { machineSettings, prepareMachine, whyOf, withGitleaks } from "../run/machine.ts";
import { machineFlags } from "./machine.ts";
import { RunSuspended } from "../run/quota.ts";
import {
  brokenBaseline,
  castFor,
  type Comparison,
  comparisonNow,
  dbName,
  earlierResults,
  findComparison,
  heardNow,
  lostRun,
  type ReplayWork,
  runComparison,
  sameCast,
  settingsDigest,
} from "./replay-run.ts";
import {
  checkLease,
  checkReserve,
  checkRunId,
  ciProblem,
  portProblem,
  readReplaySpec,
  recordedCast,
  refuse,
  resendingStep,
} from "../spec/spec-parts.ts";

/*
 * `fcktory replay` (docs/design/m4-council-replay.md §4): says what running a case again with
 * another cast would start, and with --yes runs it, or its reviewers alone, and compares. Nothing it
 * loads can ship (test/cli/replay-closure.test.ts). Without --yes it starts no process (but git,
 * to read what the reviews on record speak of) and changes neither the case nor the database (SQLite may leave its -shm and -wal beside it).
 */

/** The case's file: an id is of the state directory's captures, anything like a path is one. */
const caseFileOf = (value: string, stateDir: string) =>
  /[\\/]/.test(value) || value.endsWith(".json")
    ? Effect.succeed(resolve(value))
    : Effect.map(checkExplicitCaseId(value, "--case"), (id) =>
        join(resolve(stateDir), "captures", id, "case.json"),
      );

/** What a `review` looks at: the tree a human first overruled, else the last one. */
const reviewedTree = ({
  overruled,
  observations,
  finalTreeSha,
}: CaptureCase): { readonly treeSha: string | undefined; readonly gateId?: string } => {
  if (overruled !== undefined) return overruled;
  // A case captured before M4-4c-2 names it with its gates.
  const gate = observations.gates.find(
    ({ port, sourceTreeSha }) => OVERRULES.has(port) && sourceTreeSha !== undefined,
  );
  return gate === undefined
    ? { treeSha: finalTreeSha }
    : { treeSha: gate.sourceTreeSha, gateId: gate.gateId };
};

/** Why nobody could look at the case's change again; undefined when they can. */
const notReviewable = (captureCase: CaptureCase): string | undefined => {
  const graph = captureCase.graph as GraphIR;
  const reviewers = reviewersOf(graph);
  if (reviewers.length === 0) return "its flow has no reviewer";
  const inMap = reviewers.find(({ id }) =>
    Object.values(graph.maps).some(({ nodeIds }) => nodeIds.includes(id)),
  );
  if (inMap !== undefined)
    return `the reviewer '${inline(inMap.id)}' looks at one item of a map, and a review has no items to give`;
  // Side by side they would write over each other, which no run is let do.
  const writers = reviewers.filter(({ workspace }) => workspace === "write_exclusive");
  if (writers.length > 1)
    return `the reviewers ${writers.map(({ id }) => `'${inline(id)}'`).join(", ")} may write, and a review has them work side by side`;
  const { treeSha } = reviewedTree(captureCase);
  return treeSha === undefined || treeSha === captureCase.baseTreeSha
    ? "it recorded no change to review"
    : undefined;
};

/** The instructions of a review's reviewers, each with what `texts` has for it behind them. */
const toldBy = (
  { graph, instructions }: CaptureCase,
  own: GraphIR,
  texts: ReadonlyMap<string, string>,
) =>
  instructions === undefined
    ? undefined
    : instructedBy(
        reviewersOf(graph as GraphIR).map(({ id, executorId }) => ({
          id,
          from: executorId,
          executorId: (own.nodes[id] as { readonly executorId: string }).executorId,
        })),
        instructions,
        texts,
      );

/** The most a check's report may hold to be read again. */
const MAX_REPORT = 64 * 2 ** 20;

/** A report as the check wrote it; undefined when it is gone, or no longer that. */
const reportText = ({ uri, sha256 }: ArtifactRef): string | undefined => {
  try {
    const bytes = readRegularSync(fileURLToPath(uri), MAX_REPORT);
    return createHash("sha256").update(bytes).digest("hex") === sha256
      ? bytes.toString("utf8")
      : undefined;
  } catch {
    return undefined;
  }
};

/** `work`, its reviewers told what those of the source run were, as far as `log` has it. */
const withGiven = (
  captureCase: CaptureCase,
  work: ReplayWork,
  log: ReadonlyArray<DurableEvent> | undefined,
): ReplayWork => {
  if (work.scope === "full") return work;
  const {
    texts,
    inputs: _,
    ...notes
  } = givenIn(log ?? [], {
    nodeIds: reviewersOf(work.graph).map(({ id }) => id),
    tree: work.treeSha,
    gateId: work.gateId,
    readReport: reportText,
    isRedacted: captureCase.redacted,
  });
  const instructions = toldBy(captureCase, work.graph, texts);
  const digest = createHash("sha256")
    .update(canonicalJson(instructions ?? {}))
    .digest("hex");
  return { ...work, instructions, given: { digest, ...notes } };
};

/** What the runs of a replay are of; a review's only once `notReviewable` has nothing to say. */
const workOf = (captureCase: CaptureCase, scope: ReplayWork["scope"]) =>
  Effect.gen(function* () {
    const graph = captureCase.graph as GraphIR;
    const { baseTreeSha, review } = captureCase;
    const { instructions } = captureCase;
    if (scope === "full")
      return { scope, graph, treeSha: baseTreeSha, review, instructions } as ReplayWork;
    const { treeSha, gateId } = reviewedTree(captureCase);
    const own = yield* reviewGraph(graph);
    const work: ReplayWork = {
      scope,
      graph: own,
      instructions: toldBy(captureCase, own, new Map()),
      treeSha: treeSha!,
      gateId,
      // One from before `review` was recorded is read as any other: places are what is compared.
      review: {
        v: 1,
        reviewers: reviewersOf(graph).map(({ role }) => ({ role })),
        stopWhenUnchanged: 2,
        ...review,
        verify: false,
      },
    };
    return work;
  });

const textOf = (file: string): string => {
  try {
    return readRegularSync(file, MAX_REFS).toString("utf8");
  } catch {
    return "";
  }
};

/** Whether trees.git has this pin of the case at this tree, read from its files, never by git. */
const pinnedIn = (treesDir: string, ref: string, treeSha: string): boolean => {
  const id = /^refs\/fcktory\/pins\/([^/]+)\/[1-9]$/.exec(ref)?.[1];
  if (id === undefined || !isRefRunId(id)) return false;
  const loose = textOf(join(treesDir, ref)).trim();
  return loose === ""
    ? textOf(join(treesDir, "packed-refs")).split("\n").includes(`${treeSha} ${ref}`)
    : loose === treeSha;
};

interface CaseRead {
  readonly captureCase: CaptureCase;
  readonly bundleRefs?: ReadonlyArray<string> | undefined;
}

/** The ref the case's bundle has `treeSha` by. */
const bundledAs = ({ captureCase, bundleRefs = [] }: CaseRead, treeSha: string) => {
  const { baseTreeSha, finalTreeSha, overruled } = captureCase;
  const names = [
    ["base", baseTreeSha],
    ["final", finalTreeSha],
    ["overruled", overruled?.bundled === true ? overruled.treeSha : undefined],
  ] as const;
  return bundleRefs.find((ref) =>
    names.some(([name, sha]) => sha === treeSha && ref.endsWith(`/${name}`)),
  );
};

/** Whether a replay could lay out `treeSha`: from the case's bundle, or this factory's trees. */
const hasTree = (read: CaseRead, treesDir: string, treeSha: string): boolean => {
  const { pinRefs } = read.captureCase;
  return (
    isTreeSha(treeSha) &&
    (treeSha === EMPTY_TREE ||
      bundledAs(read, treeSha) !== undefined ||
      pinRefs.some((pin) => pin.treeSha === treeSha && pinnedIn(treesDir, pin.ref, treeSha)))
  );
};

/** Why `cast` cannot do the work, the case's own or a review's, as a run would say it. */
const castRefusal = (
  captureCase: CaptureCase,
  cast: Cast,
  { graph, review, instructions }: Pick<ReplayWork, "graph" | "review" | "instructions">,
) =>
  Effect.gen(function* () {
    const plan = yield* Effect.exit(
      checked({
        graph,
        cast,
        policy: captureCase.policy as unknown as RepoPolicy,
        mode: "live",
        env: captureCase.env,
        ...(instructions === undefined ? {} : { instructions }),
        ...(review === undefined ? {} : { review }),
      }),
    );
    if (Exit.isSuccess(plan)) {
      const { graphDigest, ...body } = graph;
      if (createHash("sha256").update(canonicalJson(body)).digest("hex") !== graphDigest)
        return "its graph does not match its digest";
      return plan.value.policyDigest === captureCase.policyDigest
        ? (portProblem(graph) ?? resendingStep(graph, cast))
        : "the policy does not match its digest";
    }
    const failure = Exit.findErrorOption(plan);
    return Option.isSome(failure) ? failure.value.reason : "its graph or policy cannot be read";
  });

const REDACTED =
  "what was hidden as a secret may have changed it: look at the case, and capture the run again with --allow-raw if that is safe";

/** The log's own usage, for a case captured before M4-4c-2 whose run this factory still has. */
const loggedUsage = (captureCase: CaptureCase) =>
  Effect.map(logOfCase(captureCase), (log): CaptureUsage | undefined =>
    log === undefined ? undefined : usageOf(log, aiRolesOf(captureCase.graph)),
  );

/** Whether the source run's log has settings of its councils that the case was captured without. */
const reviewLeftOut = (captureCase: CaptureCase) =>
  captureCase.review !== undefined
    ? Effect.succeed(false)
    : Effect.map(logOfCase(captureCase), (log) => {
        const created = log?.[0];
        return created?.type === "run.created" && created.data.review !== undefined;
      });

/** Why the trees a case names cannot be gone by; never with the name itself, which may be any text. */
const treeProblem = ({ baseTreeSha, finalTreeSha, env, observations }: CaptureCase) => {
  const named: ReadonlyArray<readonly [string, string | undefined]> = [
    ["base tree", baseTreeSha],
    ["base tree", env.baseTreeSha],
    ["final tree", finalTreeSha],
    ...observations.gates.map((gate) => ["tree at a gate", gate.sourceTreeSha] as const),
  ];
  const bad = named.find(([, sha]) => sha !== undefined && !isTreeSha(sha));
  if (bad !== undefined) return `the ${bad[0]} it names is no git tree`;
  return baseTreeSha === env.baseTreeSha
    ? undefined
    : "its base tree is not the one its run began from";
};

const observedQuota = ReadSql.use((sql) =>
  Effect.map(
    sql<{ envelope: string }>`SELECT envelope_json AS envelope FROM events
      WHERE json_extract(envelope_json, '$.type') = 'quota.observed' ORDER BY gseq`,
    (rows) =>
      rows.reduce((state, { envelope }) => {
        const event = JSON.parse(envelope) as DurableEvent;
        return event.type === "quota.observed" ? record(state, event.data, event.ts) : state;
      }, EMPTY_QUOTA),
  ),
);

const windowsOf = (
  quota: QuotaState,
  { vendor, accountId }: RoleBinding,
): ReadonlyArray<WindowSeen> => {
  const windows = HashMap.get(quota, accountKey(vendor, accountId));
  return Option.isNone(windows)
    ? []
    : [...HashMap.entries(windows.value)]
        .map(([window, seen]) => ({ window, ...seen }))
        .toSorted((a, b) => (a.window < b.window ? -1 : 1));
};

/** What a replay says as it goes; a Gate it reached is the end of it, not a cancel. */
const replayText = (line: Readonly<Record<string, unknown>>, stateDir: string): string => {
  const run = `Run ${String(line.runId)}`;
  switch (line.event) {
    case "replay.started":
      return `\n比較 ${String(line.id)} を流します。途中で止まったら --resume ${String(line.id)} で続けられます。`;
    case "replay.run":
      return `${line.resumed === true ? "再開" : "開始"}  ${run}`;
    case "replay.run.ended":
      return line.status === "running"
        ? `中断  ${run}`
        : `終わり  ${run}。この Run はここまでです。\n`;
    case "replay.broke":
      return `${run} は途中で壊れて終わりました：${inline(String(line.reason))}`;
    default:
      return sayText({ ...line }, resolve(stateDir));
  }
};

/** What a review found, side by side; "unread" when the tree it is of is out of reach. */
const sidesOf = (
  comparison: Comparison,
  captureCase: CaptureCase,
  work: ReplayWork,
  treesDir: string,
) =>
  Effect.gen(function* () {
    const heard = yield* heardNow(comparison, captureCase, work);
    const due = reviewersOf(work.graph).length;
    const paths = pathsIn(Object.values(heard).flat());
    if (paths.length === 0) return sideBySide(heard, new Map(), due);
    if (!existsSync(treesDir)) return "unread" as const;
    const scratch = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "fck-replay-"))),
      (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
    );
    return yield* ReviewedFiles.use((files) => files.read(work.treeSha, paths)).pipe(
      Effect.map((files) => sideBySide(heard, files, due)),
      Effect.provide(
        reviewedFilesLayer.pipe(Layer.provide(treeStoreLayer({ gitDir: treesDir, scratch }))),
      ),
      Effect.catch(() => Effect.succeed("unread" as const)),
    );
  }).pipe(Effect.scoped);

/** Of all that decides what a replay starts, how, and at most how often, as the estimate has it. */
const expectOf = (shown: {
  readonly scope: ReplayWork["scope"];
  /** Of a review: what it looks at. */
  readonly treeSha?: string;
  readonly caseDigest: string;
  readonly casts: ReadonlyArray<Cast>;
  readonly baseline: ReplayEstimate["baseline"];
  /** With `reuse`: the results it may stand on. */
  readonly earlier: ReadonlyArray<string>;
  readonly most: ReadonlyArray<number>;
  /** What the reviews go by. */
  readonly review?: ReplayWork["review"];
  /** What its reviewers are told, by its digest. */
  readonly given?: string;
  readonly machine: MachineSettings;
}): string =>
  createHash("sha256")
    .update(canonicalJson({ v: 1, ...shown }))
    .digest("hex");

const text = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description));

export const replayCommand = Command.make(
  "replay",
  {
    case: text("case", "A captured case: its id, or the path of its case.json"),
    spec: text("spec", "JSON with the new cast, and this machine's toolchain, lockfile and claude"),
    scope: Flag.Literals("scope", ["full", "review"]).pipe(
      Flag.withDescription("full: all up to the first gate; review: the reviewers only"),
      Flag.optional,
    ),
    baseline: Flag.Literals("baseline", ["rerun", "recorded", "reuse"]).pipe(
      Flag.withDescription(
        "rerun: run the old cast again too; recorded: use the source's log only; reuse: use the old cast's latest earlier replay of this case",
      ),
      Flag.withDefault("rerun" as const),
    ),
    yes: Flag.Boolean("yes").pipe(
      Flag.withDescription("Start the AIs, once the estimate is printed"),
      Flag.withDefault(false),
    ),
    expect: text(
      "expect",
      "The digest an estimate printed: refuse to start anything but what it showed",
    ).pipe(Flag.optional),
    resume: text("resume", "Show the comparison with this id, or with --yes go on with it").pipe(
      Flag.optional,
    ),
    ...machineFlags,
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Emit machine-readable JSON output"),
      Flag.withDefault(false),
    ),
  },
  (f) =>
    Effect.gen(function* () {
      const wanted = Option.getOrUndefined(f.scope);
      const resume = Option.isSome(f.resume)
        ? yield* checkRunId(f.resume.value, "--resume")
        : undefined;
      if (f.yes && resume === undefined && wanted === undefined)
        return yield* refuse(
          "--yes needs --scope full or --scope review: say what is to be started",
        );
      const expected = Option.getOrUndefined(f.expect);
      if (expected !== undefined) {
        if (!/^[0-9a-f]{64}$/.test(expected))
          return yield* refuse("--expect takes the 64 hex digits an estimate printed");
        if (resume !== undefined)
          return yield* refuse("--expect is of a new comparison: leave it out with --resume");
      }
      const caseFile = yield* caseFileOf(f.case, f.stateDir);
      const read = yield* readCaptureFile(caseFile).pipe(
        Effect.catchTag("CaptureError", (error) => Effect.fail(mapCaptureError(error))),
      );
      const { captureCase } = read;
      const spec = yield* readReplaySpec(f.spec);
      const { cast } = spec;
      const old = yield* recordedCast(captureCase.cast);

      const trees = treeProblem(captureCase);
      if (trees !== undefined) return yield* refuse(`the case cannot be replayed: ${trees}`);
      const refusal = yield* castRefusal(captureCase, cast, yield* workOf(captureCase, "full"));
      if (refusal !== undefined) {
        return yield* refuse(
          `the case cannot run with the spec's cast: ${refusal}${captureCase.redacted && /digest|DIGEST/.test(refusal) ? `; ${REDACTED}` : ""}`,
        );
      }
      if (
        captureCase.redacted &&
        captureCase.review?.reviewers.some(({ focus }) => focus?.includes("…"))
      ) {
        return yield* refuse(
          `the case cannot be replayed: a reviewer's focus has "…" in it, and the reviewers would be told that; ${REDACTED}`,
        );
      }
      const begun =
        resume === undefined ? undefined : yield* findComparison(f.stateDir, captureCase, resume);
      if (begun !== undefined && wanted !== undefined && begun.scope !== wanted) {
        return yield* refuse(
          `comparison '${begun.id}' is a ${begun.scope} one: go on with it by --scope ${begun.scope}, or start a new one`,
        );
      }
      const scope = begun?.scope ?? wanted;
      const noReview = notReviewable(captureCase);
      if (scope === "review" && noReview !== undefined)
        return yield* refuse(`the case cannot be replayed: ${noReview}`);
      const untold = yield* workOf(captureCase, scope ?? "full");
      const mine = scope === "review" ? castFor(untold.graph, cast) : cast;
      const theirs = scope === "review" ? castFor(untold.graph, old.cast) : old.cast;
      if (scope === "review") {
        const unfit = yield* castRefusal(captureCase, mine, untold);
        if (unfit !== undefined)
          return yield* refuse(`the case's reviewers cannot run with the spec's cast: ${unfit}`);
      }
      const machine = machineSettings(f, spec);
      const settings = settingsDigest(machine);
      const treesDir = join(resolve(f.stateDir), "control", "trees.git");
      const hasDb = yield* Effect.exit(requireDbFile(f.stateDir, f.db));
      if (Exit.isFailure(hasDb) && Option.isSome(f.db)) return yield* hasDb;
      const inDb = <A>(look: Effect.Effect<A, unknown, ReadSql>, none: A) =>
        Exit.isFailure(hasDb)
          ? Effect.succeed(none)
          : look.pipe(
              Effect.provide(readOnlySqlLayer(hasDb.value)),
              Effect.mapError((error) => refuse(`cannot read ${hasDb.value}`, error)),
            );
      const work =
        untold.scope === "full"
          ? untold
          : withGiven(captureCase, untold, yield* inDb(logOfCase(captureCase), undefined));

      const baseline =
        begun === undefined
          ? f.baseline
          : begun.old === null
            ? "recorded"
            : begun.reused
              ? "reuse"
              : "rerun";
      const comparedIn = (db: string, comparison: Comparison) =>
        Effect.gen(function* () {
          const now = yield* Effect.gen(function* () {
            const so = yield* comparisonNow(f.stateDir, comparison, captureCase, old.cast, work);
            // Half a comparison is none.
            return work.scope === "full" || !isComplete(so)
              ? so
              : { ...so, side: yield* sidesOf(comparison, captureCase, work, treesDir) };
          }).pipe(
            Effect.provide(readOnlySqlLayer(db)),
            Effect.mapError((error) => refuse(`cannot read ${db}`, error)),
          );
          yield* Console.log(
            f.json
              ? shownJson({ event: "replay.compared", complete: isComplete(now), ...now })
              : compareLines(now).join("\n"),
          );
          return now;
        });
      if (begun !== undefined) {
        if (!sameCast(begun.cast, cast)) {
          return yield* refuse(
            `the spec's cast is not the one comparison '${begun.id}' started with; start a new one for it`,
          );
        }
        if (Exit.isFailure(hasDb)) return yield* hasDb;
        const db = dbName(hasDb.value);
        if (begun.db !== db) {
          return yield* refuse(
            `comparison '${begun.id}' began in another database, ${begun.db}, and not in ${db}: only that one knows what was run; pass it with --db, or start a new comparison`,
          );
        }
        const now: ReplayComparison = yield* comparedIn(db, begun);
        if (isComplete(now) || !f.yes) return;
        if (isLost(now, "old")) return yield* lostRun(begun.old!, db);
        if (isLost(now, "new")) return yield* lostRun(begun.new, db);
        if (isBroken(now)) return yield* brokenBaseline(now.old!);
        if (begun.settings !== settings) {
          return yield* refuse(
            `comparison '${begun.id}' began on other settings of this machine (the CLIs, their logins, claude's tools, turns and mounts, the toolchain or the lockfile), or does not say on which: put those back, or start a new comparison`,
          );
        }
        if (begun.given?.digest !== work.given?.digest) {
          return yield* refuse(
            `comparison '${begun.id}' does not say that its reviewers were told what they would be told now, so its two casts could not be put side by side; start a new comparison`,
          );
        }
      }

      if (baseline === "rerun") {
        const problem = old.problem ?? (yield* castRefusal(captureCase, theirs, work));
        if (problem !== undefined) {
          return yield* refuse(
            `the case's own cast cannot run again: ${problem}; --baseline recorded compares with its log only`,
          );
        }
      }

      const graph = captureCase.graph as GraphIR;
      const { treeSha: tree } = reviewedTree(captureCase);
      const review = reviewEstimate(graph);
      const fullProblem = hasTree(read, treesDir, captureCase.baseTreeSha)
        ? undefined
        : `the base tree ${captureCase.baseTreeSha} is neither in the case's bundle nor pinned in ${treesDir}`;
      const reviewProblem =
        noReview ??
        // What the change is of, for the reviewers are told which files it is in.
        fullProblem ??
        (hasTree(read, treesDir, tree!)
          ? undefined
          : `the tree to review, ${tree}, is neither in the case's bundle nor pinned in ${treesDir}`);
      const problem = scope === "review" ? reviewProblem : fullProblem;
      if (problem !== undefined) return yield* refuse(`the case cannot be replayed: ${problem}`);

      const logged = yield* inDb(
        Effect.all({
          quota: observedQuota,
          usage:
            captureCase.usage === undefined ? loggedUsage(captureCase) : Effect.succeed(undefined),
          earlier: earlierResults(captureCase, old.cast, work),
          reviewLeftOut: reviewLeftOut(captureCase),
        }),
        { quota: EMPTY_QUOTA, usage: undefined, earlier: [], reviewLeftOut: false },
      );
      if (baseline === "reuse" && logged.earlier.length === 0) {
        return yield* refuse(
          "the old cast has no earlier result of this case here; use --baseline rerun",
        );
      }
      const usage = captureCase.usage ?? logged.usage;

      const runs = baseline === "rerun" ? 2 : 1;
      const scopes = [
        ...(scope === "review"
          ? []
          : [
              {
                scope: "full" as const,
                ...fullEstimate(graph, usage),
                treeSha: captureCase.baseTreeSha,
              },
            ]),
        ...(scope === "full" || reviewProblem !== undefined
          ? []
          : [{ scope: "review" as const, ...review, treeSha: tree! }]),
      ];
      // The full one, unless a review alone was asked for.
      const first = scopes[0]!;
      const casts = baseline === "rerun" ? [theirs, mine] : [mine];
      const digest = expectOf({
        scope: work.scope,
        ...(work.scope === "full" ? {} : { treeSha: work.treeSha }),
        caseDigest: captureCase.integritySha256,
        casts,
        baseline,
        earlier: baseline === "reuse" ? logged.earlier.map(({ runId }) => runId) : [],
        most: [first.most, first.verifiers?.most ?? 0].map((most) => most * runs),
        ...(work.review === undefined ? {} : { review: work.review }),
        ...(work.given === undefined ? {} : { given: work.given.digest }),
        machine,
      });
      const used = new Set(scopes.flatMap(({ nodes }) => nodes.map(({ role }) => role)));
      const bindings = [...used].flatMap((role) => [
        cast[role]!,
        ...(runs === 2 ? [old.cast[role]!] : []),
      ]);
      const accounts = new Map(bindings.map((b) => [accountKey(b.vendor, b.accountId), b]));
      const estimate: ReplayEstimate = {
        caseId: captureCase.caseId,
        sourceRunId: captureCase.sourceRunId,
        caseDigest: captureCase.integritySha256,
        baseline,
        earlier: logged.earlier,
        runs,
        source: {
          status: captureCase.observations.finalStatus,
          usage: recordedOf(usage, new Set(aiRolesOf(graph).keys()), "whole"),
          gateReached: usage?.gateReached,
        },
        roles: [...used].toSorted().map((role) => {
          const mine = new Set(
            Object.values(graph.nodes).flatMap((node) =>
              node.kind === "ai" && node.role === role ? [node.id] : [],
            ),
          );
          return {
            role,
            from: old.cast[role],
            to: cast[role]!,
            fallbackDropped: old.dropped.includes(role),
            untilGate: recordedOf(usage, mine, "untilGate"),
          };
        }),
        scopes: scopes.map(({ nodes, ...rest }) => ({
          ...rest,
          nodeIds: nodes.map(({ id }) => id),
        })),
        ...(scope === undefined && reviewProblem !== undefined ? { noReview: reviewProblem } : {}),
        checks: scope === "review" ? [] : checksOf(graph),
        expect: digest,
        machine,
        reviewLeftOut: logged.reviewLeftOut,
        review: work.review,
        reviewFrom:
          captureCase.review === undefined
            ? "default"
            : canonicalJson(captureCase.review) === canonicalJson(work.review)
              ? "recorded"
              : "no_verifier",
        ...(work.given === undefined ? {} : { given: work.given }),
        vendors: [...new Set(bindings.map(({ vendor }) => vendor))].toSorted(),
        quota: [...accounts.values()].map((binding) => ({
          vendor: binding.vendor,
          accountId: binding.accountId,
          windows: windowsOf(logged.quota, binding),
        })),
      };
      // One it goes on with was estimated when it began.
      if (begun === undefined) {
        // Unknown is said, never left out.
        const json = (indent?: number) =>
          shownJson(
            { ...(f.yes ? { event: "replay.estimate" } : {}), ...estimate },
            indent,
            (_key, value) => value ?? null,
          );
        yield* Console.log(
          f.json ? json(f.yes ? undefined : 2) : estimateLines(estimate, f.yes).join("\n"),
        );
      }
      if (expected !== undefined && expected !== digest) {
        return yield* refuse(
          "what would start now is not the one --expect names: the case, a cast, the baseline, a limit or a setting of this machine changed; look at the estimate above again",
        );
      }
      if (!f.yes) return;
      const policy = captureCase.policy as unknown as RepoPolicy;
      for (const each of casts) {
        const inCi = ciProblem(castFor(work.graph, each), policy);
        if (inCi !== undefined) return yield* refuse(`the case cannot be replayed: ${inCi}`);
      }

      const config = yield* prepareMachine(f, {
        casts,
        machine: spec,
        repo: undefined,
        resume: false,
        reserve: yield* checkReserve(f.reserve),
        leaseMs: yield* checkLease(f.leaseMs),
        say: (line) => {
          const words = f.json ? shownJson(line) : replayText(line, f.stateDir);
          return words === "" ? Effect.void : Console.log(words);
        },
      });
      for (const each of casts) {
        const login = yield* loginProblem({ graph: work.graph, cast: each }, config);
        if (login !== undefined) return yield* refuse(login);
      }
      const ready = yield* withGitleaks(config);
      const bundledTree = (treeSha: string) => {
        const ref = bundledAs(read, treeSha);
        return ref === undefined || read.bundle === undefined
          ? undefined
          : { bytes: read.bundle, ref };
      };
      const { comparison, stopped, broken } = yield* Effect.scoped(
        runComparison({
          stateDir: f.stateDir,
          config: ready,
          captureCase,
          work,
          bundledTree,
          casts: { old: old.cast, new: cast },
          settings,
          go: begun === undefined ? { baseline } : { resume: begun },
        }).pipe(
          Effect.provide(
            livePartsLayer(ready, noShipping("a replay never ships")).pipe(
              Layer.provideMerge(NodeServices.layer),
            ),
          ),
        ),
      ).pipe(Effect.mapError((error) => refuse(`fcktory replay stopped: ${whyOf(error)}`, error)));
      const now = yield* Effect.exit(requireDbFile(f.stateDir, f.db));
      if (Exit.isFailure(now)) return yield* now;
      yield* comparedIn(now.value, comparison);
      if (broken !== undefined) return yield* brokenBaseline(broken);
      if (stopped !== undefined) return yield* new RunSuspended({ runId: stopped });
    }).pipe(
      Effect.scoped,
      // A case and a spec may hold any text: a refusal that quotes one is a line, and only that.
      Effect.mapError((error) =>
        error instanceof CliError.UserError && error.userMessage !== undefined
          ? refuse(oneLine(error.userMessage), error.cause)
          : error,
      ),
      Effect.withSpan("fcktory.cli.replay"),
    ),
).pipe(
  Command.withDescription(
    "Say what running a captured case again with another cast would start, and with --yes run it up to its first gate and compare. It never ships. Only use cases you captured yourself: a case brings the commands its checks run",
  ),
);
