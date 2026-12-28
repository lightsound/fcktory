import { existsSync } from "node:fs";
import { Effect, Option } from "effect";
import type { CliError } from "effect/cli";
import { planOf } from "../engine/plan.ts";
import { invalidRefRunId, RunRefused } from "../engine/start.ts";
import { foldEvents } from "../engine/trail.ts";
import { treeFor } from "../engine/tree.ts";
import type { GraphIR } from "../ir/types.ts";
import type { DurableEvent, RunHeld } from "../schema/types.ts";
import { readSnapshot } from "../store/events.ts";
import { endOf } from "../surface/stops.ts";
import { isBrowserKit, touchKit } from "../tools/browser-kit.ts";
import { dependencyNewsOf } from "../tools/deps/news.ts";
import type { DependencyNews } from "../tools/deps/plan.ts";
import { treeStoreLayer } from "../tree/store.ts";
import {
  checkLease,
  checkReserve,
  checkRunId,
  ciProblem,
  refuse,
  sameAccounts,
} from "../spec/spec-parts.ts";
import { readLog } from "./gate-local.ts";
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
} from "./live.ts";
import { checkRecordedShip, liveLayer, startFromSpec } from "./live-ship.ts";
import { type MachineChoices, prepareMachine, whyOf, whyStopped, withGitleaks } from "./machine.ts";
import { followQuota, keptSettings } from "./quota.ts";
import { keptReview } from "./review.ts";
import type { RunSpecInput } from "./run-spec.ts";

/*
 * Drives one run on the real parts, from a spec or taken back: what `fcktory run` and
 * `fcktory do` both do once they know what to run (docs/design/m2-contract.md §18).
 */

interface LiveRunOptions {
  readonly machine: MachineChoices;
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
