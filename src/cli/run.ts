import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Console, Effect, Option } from "effect";
import { type CliError, Command, Flag } from "effect/cli";
import { planOf } from "../engine/plan.ts";
import { invalidRefRunId, RunRefused } from "../engine/start.ts";
import { foldEvents } from "../engine/trail.ts";
import { treeFor } from "../engine/tree.ts";
import type { GraphIR } from "../ir/types.ts";
import type { DurableEvent, RunHeld } from "../schema/types.ts";
import { readSnapshot } from "../store/events.ts";
import { sayText } from "../surface/held.ts";
import { endOf } from "../surface/stops.ts";
import { isBrowserKit, touchKit } from "../tools/browser-kit.ts";
import { dependencyNewsOf } from "../tools/deps/news.ts";
import type { DependencyNews } from "../tools/deps/plan.ts";
import { treeStoreLayer } from "../tree/store.ts";
import { readLog } from "./gate.ts";
import {
  driveWhenFree,
  leaseExpiry,
  type LiveConfig,
  liveStore,
  loginProblem,
  recordedProblem,
  recordedSettings,
  serveHere,
  statusOf,
  untilLogMoves,
} from "../run/live.ts";
import { checkRecordedShip, liveLayer, startFromSpec } from "../run/live-ship.ts";
import {
  DEFAULT_STATE_DIR,
  machineFlags,
  optional,
  prepareMachine,
  whyOf,
  whyStopped,
  withGitleaks,
} from "./machine.ts";
import { followQuota, keptSettings, RunSuspended } from "../run/quota.ts";
import { keptReview } from "../run/review.ts";
import { ownerToken, parseListen, readRunSpec, type RunSpecInput } from "../run/run-spec.ts";
import {
  checkLease,
  checkReserve,
  checkRunId,
  ciProblem,
  refuse,
  sameAccounts,
} from "../spec/spec-parts.ts";

/*
 * `fcktory run` (docs/design/m2-contract.md §18): starts a run from a spec file, or takes
 * one back with --resume, and drives it on the real parts; with --listen it serves the
 * run's SSE, snapshot, cancel and Gate answers on the same store meanwhile, and waits at an
 * open Gate for its answer. A --resume may take the spec too: only its toolchain, lockfile
 * and claude options are used then (the run's record decides the rest). SIGINT and SIGTERM close the scope: server, sweeper, boxes and
 * the lease. It exits with 75 when a quota stopped the run, which --resume takes on. Every line
 * it prints is one JSON object with --json.
 */

const flags = {
  ...machineFlags,
  spec: optional(
    "spec",
    "The run's spec file (JSON: flow, cast, policy, repo or baseTreeSha, instructions)",
  ),
  review: optional(
    "review",
    "A file of review settings (JSON: reviewers, verify, stopWhenUnchanged, preexisting), for a spec without any",
  ),
  resume: optional(
    "resume",
    "Take back the unfinished run with this id (with --spec: its toolchain, claude and ship)",
  ),
  runId: optional("run-id", "The new run's id (default run-<time>-<random>)"),
  listen: optional("listen", "Serve the HTTP/SSE API on host:port (token from FCK_OWNER_TOKEN)"),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print one JSON object per line"),
    Flag.withDefault(false),
  ),
};

type Flags = {
  readonly [K in keyof typeof flags]: (typeof flags)[K] extends Flag.Flag<infer A> ? A : never;
};

type MachineFlags = Parameters<typeof prepareMachine>[0];

interface LiveRunOptions {
  readonly machine: MachineFlags;
  readonly runId: string;
  readonly spec?: RunSpecInput;
  readonly resume: boolean;
  /** With `resume`: only while nobody has driven the run since the lease of this number. */
  readonly after?: number;
  readonly listen?: { readonly host: string; readonly port: number; readonly token: string };
  readonly say: (line: Record<string, unknown>) => Effect.Effect<void>;
  readonly onExists?: (runId: string) => CliError.UserError;
}

/** What became of the dependencies in what the run has made so far. */
const dependencyNewsOfRun = (
  log: ReadonlyArray<DurableEvent>,
  { dependencies, dirs }: Pick<LiveConfig, "dependencies" | "dirs">,
): Effect.Effect<DependencyNews> => {
  const [first] = log;
  if (first?.type !== "run.created") return Effect.succeed({ kind: "none" });
  const { graph, policyDigest, env, mode } = first.data;
  const plan = planOf(graph as GraphIR, policyDigest, env, mode);
  if (plan === undefined) return Effect.succeed({ kind: "none" });
  return dependencyNewsOf({
    installs: dependencies,
    store: dirs.deps,
    base: env.baseTreeSha,
    tree: treeFor(plan, foldEvents(first.runId, log), [], "main"),
  }).pipe(
    Effect.provide(treeStoreLayer({ gitDir: dirs.trees, scratch: dirs.scratch })),
    Effect.catch(() => Effect.succeed({ kind: "unknown" } as const)),
  );
};

/** Shared live run driver used by both `fcktory run` and `fcktory do start`/`resume`/`answer`. */
export const executeLiveRun = (
  options: LiveRunOptions,
): Effect.Effect<
  { readonly status: string; readonly asOfSeq: number; readonly held?: RunHeld },
  CliError.UserError
> =>
  Effect.gen(function* () {
    const { machine: mf, spec, resume, after, listen, say, onExists } = options;
    const reserve = yield* checkReserve(mf.reserve);
    const leaseMs = yield* checkLease(mf.leaseMs);
    const runId = yield* checkRunId(options.runId, resume ? "--resume" : "--run-id");
    if (spec && invalidRefRunId(runId, spec.graph))
      return yield* refuse(`invalid run id for Git refs '${runId}'`);
    if (
      spec !== undefined &&
      !resume &&
      spec.ship === undefined &&
      Object.values(spec.graph.nodes).some((node) => node.kind === "ship")
    ) {
      return yield* refuse(
        "the spec's flow contains a ship node, so a ship section is required for live execution",
      );
    }
    // A run taken back goes by the policy on its record (recordedProblem).
    const inCi = spec === undefined || resume ? undefined : ciProblem(spec.cast, spec.policy);
    if (inCi !== undefined) return yield* refuse(inCi);
    const machine = yield* prepareMachine(mf, {
      casts: spec === undefined ? [] : [spec.cast],
      machine: spec,
      repo: spec !== undefined && "repo" in spec.base ? spec.base.repo : undefined,
      resume,
      shipPrivateKeyFile: spec?.ship?.privateKeyFile,
      reserve,
      leaseMs,
      say,
    });
    const { dirs, codex, agy } = machine;
    const { browser } = spec ?? {};
    if (browser !== undefined) touchKit(browser);
    const hasBrowser = browser !== undefined && isBrowserKit(browser);
    // Not worth a refusal: the AIs are told of no browser, and do without.
    if (browser !== undefined && !hasBrowser)
      yield* say({ event: "browser.missing", why: "ブラウザなしで続けます", kit: browser });
    const config = {
      ...machine,
      ...(after === undefined ? {} : { controller: { ...machine.controller, after } }),
      ...(spec?.ship === undefined ? {} : { ship: spec.ship }),
      ...(spec?.fixes === undefined ? {} : { fixes: spec.fixes }),
      ...(spec?.commands === undefined ? {} : { commands: spec.commands }),
      ...(hasBrowser ? { browser } : {}),
    };
    if (!resume && onExists !== undefined && existsSync(dirs.db)) {
      const existing = yield* readSnapshot(runId).pipe(
        Effect.provide(liveStore(config)),
        Effect.mapError((error) => refuse(`fcktory run stopped: ${whyOf(error)}`, error)),
      );
      if (Option.isSome(existing)) return yield* onExists(runId);
    }
    // Asked of the store alone, before liveLayer builds the runner: it measures the box's node,
    // and whatever fails there would be said instead (M4-2g).
    if (resume) {
      const missing = Object.entries({ claude: machine.claude, codex, agy }).flatMap(
        ([cli, given]) => (given === undefined ? [cli] : []),
      );
      const problem = yield* recordedProblem(runId, missing).pipe(
        Effect.provide(liveStore(config)),
        Effect.mapError((error) => refuse(`fcktory run stopped: ${whyOf(error)}`, error)),
      );
      if (problem !== undefined) return yield* refuse(problem);
    }
    // A run from before the quota settings switches to no fallback: it goes on as it did.
    const recorded = !resume
      ? undefined
      : yield* recordedSettings(runId).pipe(
          Effect.provide(liveStore(config)),
          Effect.mapError((error) => refuse(`fcktory run stopped: ${whyOf(error)}`, error)),
        );
    const runs = !resume ? spec : recorded;
    const hasAi =
      runs === undefined || Object.values(runs.graph.nodes).some((node) => node.kind === "ai");
    // One that waits at a Gate is looked at too: what is sent back there starts an AI again.
    if (hasAi && runs?.quota !== undefined && recorded?.isOver !== true) {
      const problem = yield* loginProblem(runs, config);
      if (problem !== undefined) return yield* refuse(problem);
    }
    if (!resume) {
      for (const line of sameAccounts(spec?.cast ?? {})) yield* say(line);
    } else if (recorded !== undefined && spec !== undefined) {
      const kept = [
        spec.saysQuota ? keptSettings(spec.quota, recorded.quota) : undefined,
        spec.saysReview && spec.review !== undefined
          ? keptReview(spec.review, recorded.review)
          : undefined,
        // The record has the rules within its instructions, and nothing to compare these with.
        spec.ruleFiles === undefined ? undefined : { event: "rules.recorded" },
      ];
      for (const line of kept) if (line !== undefined) yield* say({ ...line, runId });
    }
    if (spec === undefined || resume) {
      yield* checkRecordedShip(runId, config).pipe(
        Effect.provide(liveStore(config)),
        Effect.mapError((error) => refuse(`fcktory run stopped: ${whyOf(error)}`, error)),
      );
    }
    const ready = hasAi ? yield* withGitleaks(config) : config;
    const program = Effect.gen(function* () {
      if (listen !== undefined) {
        const at = yield* serveHere(listen.host, listen.port, listen.token);
        yield* say({ event: "listening", url: `http://${at.host}:${at.port}` });
      }
      if (spec !== undefined && !resume) {
        const { baseTreeSha, rules } = yield* startFromSpec(runId, spec, config);
        yield* say({ event: "run.started", runId, baseTreeSha });
        if (rules.executors > 0) yield* say({ event: "rules.read", runId, ...rules });
      } else {
        yield* say({ event: "run.resuming", runId, controller: config.controller.id });
      }
      // A killed controller's lease runs out when its row says (review #4), whatever its
      // length; this one's own length (twice) bounds the wait for a lease taken meanwhile.
      const waitMs = resume
        ? Math.max(leaseMs * 2, (yield* leaseExpiry(runId)) - Date.now()) + 5000
        : 0;
      const tellQuota = yield* followQuota(runId, say);
      yield* Effect.forkScoped(
        Effect.forever(Effect.flatMap(tellQuota, (seq) => untilLogMoves(runId, seq))),
      );
      for (;;) {
        // However the drive ends, what the log has by then is told first.
        const ended = yield* driveWhenFree(runId, waitMs, say).pipe(Effect.ensuring(tellQuota));
        const status = statusOf(ended);
        if (status === "suspended") yield* say({ event: "run.held", runId, ...ended.run.held });
        // Without a server nobody here can answer the Gate: the run waits for a later one.
        if (status !== "waiting_gate" || listen === undefined) {
          const log = yield* Effect.orDie(readLog(runId));
          const news = yield* dependencyNewsOfRun(log, config);
          if (news.kind !== "none") yield* say({ event: "run.dependencies", runId, news });
          yield* say({
            event: "run.result",
            runId,
            status,
            asOfSeq: ended.run.asOfSeq,
            // Whatever it ended as: one that stopped may complete, and look as if it had passed.
            ...endOf(log),
          });
          return {
            status,
            asOfSeq: ended.run.asOfSeq,
            ...(ended.run.held === undefined ? {} : { held: ended.run.held }),
          };
        }
        yield* untilLogMoves(runId, ended.run.asOfSeq);
      }
    });
    return yield* Effect.scoped(program.pipe(Effect.provide(liveLayer(ready)))).pipe(
      Effect.mapError((error) => {
        if (onExists !== undefined && error instanceof RunRefused && error.code === "exists") {
          return onExists(runId);
        }
        const why = whyStopped(error, { resume, hasSpec: spec !== undefined });
        return refuse(`fcktory run stopped: ${why}`, error);
      }),
    );
  }).pipe(Effect.scoped);

const handler = (f: Flags) =>
  Effect.gen(function* () {
    if (Option.isNone(f.spec) && Option.isNone(f.resume)) {
      return yield* refuse("fcktory run needs --spec or --resume");
    }
    if (Option.isSome(f.runId) && Option.isSome(f.resume)) {
      return yield* refuse("--run-id names a new run and --resume an existing one: not both");
    }
    if (Option.isSome(f.review) && Option.isNone(f.spec)) {
      return yield* refuse("--review goes with the --spec whose flow it is for");
    }
    yield* checkReserve(f.reserve);
    yield* checkLease(f.leaseMs);
    const runId = yield* checkRunId(
      Option.isSome(f.resume)
        ? f.resume.value
        : Option.getOrElse(
            f.runId,
            () => `run-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`,
          ),
      Option.isSome(f.resume) ? "--resume" : "--run-id",
    );
    const listen = Option.isSome(f.listen)
      ? { ...(yield* parseListen(f.listen.value)), token: yield* ownerToken }
      : undefined;
    const spec: RunSpecInput | undefined = Option.isSome(f.spec)
      ? yield* readRunSpec(f.spec.value, Option.getOrUndefined(f.review))
      : undefined;
    const stateDir = f.stateDir === DEFAULT_STATE_DIR ? undefined : resolve(f.stateDir);
    const say = (line: Record<string, unknown>) => {
      const text = f.json ? JSON.stringify(line) : sayText(line, stateDir);
      return text === "" ? Effect.void : Console.log(text);
    };
    const { status } = yield* executeLiveRun({
      machine: f,
      runId,
      ...(spec === undefined ? {} : { spec }),
      resume: Option.isSome(f.resume),
      ...(listen === undefined ? {} : { listen }),
      say,
    });
    if (status === "failed") return yield* refuse(`run ${runId} failed`);
    if (status === "suspended") return yield* new RunSuspended({ runId });
  }).pipe(Effect.withSpan("fcktory.cli.run"));

export const runCommand = Command.make("run", flags, handler).pipe(
  Command.withDescription(
    "Run a spec live (claude, codex or agy in a sandbox), or --resume one, with optional SSE; exits 75 when a quota stopped it and --resume can go on",
  ),
);
