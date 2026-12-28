import { randomUUID } from "node:crypto";
import { readOnlySqlLayer } from "../run/read-sql.ts";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Console, Data, Effect, Layer, Option, Result, Runtime } from "effect";
import type { CliError } from "effect/cli";
import { executeLiveRun } from "../run/execute.ts";
import { answerOffline, loadLocalGateCard, readLog } from "../run/gate-local.ts";
import { candidatesOf, ciProblem, messageOf, refuse } from "../spec/spec-parts.ts";
import { RunRefused } from "../engine/start.ts";
import { assessTreeRisk } from "../gate/desk.ts";
import type { GateView, RunState } from "../reducer/types.ts";
import type { GateRiskReport, RunHeld } from "../schema/types.ts";
import { append, bellsLayer, readSnapshot } from "../store/events.ts";
import { layer as storeLayer, ReadSql } from "../store/sql.ts";
import { findingsLines } from "../surface/findings.ts";
import { missingLines, WHY } from "../surface/held.ts";
import { inline, oneLine } from "../surface/name.ts";
import { stopLines } from "../surface/stops.ts";
import type { GateCard } from "../surface/types.ts";
import type { DependencyNews } from "../tools/deps/plan.ts";
import { gitCommand } from "../tree/git-args.ts";
import { TreeDiff, treeStoreLayer } from "../tree/store.ts";
import { accountsOf, usingHere, type Waiting } from "./accounts.ts";
import { clientHere, eyeOf } from "./cloud/client.ts";
import { commentProblem, EXIT, type Port as DoAnswerPort } from "./cloud/protocol.ts";
import { execGit, TARGET_GIT_ENV, targetGitArgs } from "./base.ts";
import { isDriven, whileDriving } from "./driving.ts";
import { expectedRunOf } from "./expected.ts";
import { dependencyNewsFor, finishDoPlan, type DoFinishResult } from "./finish.ts";
import { evaluateDoOutcome, withGeminiHomeBusyHint, type DoOutcomeKind } from "./outcome.ts";
import {
  isDoCancelled,
  drivingLock,
  noteDoLease,
  readDoDelivered,
  readDoExit,
  readDoPlan,
  saveDoCancelled,
  writeDoReportFile,
  type DoPlanRecord,
} from "./plan-store.ts";
import { aiNodeLabel, renderOutcomeDetails } from "./report.ts";
import { ensurePlannedGit, findClaudeOnPath } from "./settings.ts";
import { validateDoSpec } from "./spec.ts";

/*
 * Orchestrates `fcktory do start`, `answer`, `resume`, and read-only `status`: shares `fcktory run`'s
 * live driver and `gate show`/`answer` internals, always passes stops through `finishDoPlan`, and maps
 * outcomes to exit codes 0 (done), 10 (waiting human), 75 (quota suspended), and 1 (failed).
 */

const TREE_PREFIX_RE = /^[0-9a-f]{12,64}$/;
const STATUS_LIST_LIMIT = 20;

type DoStatusCode =
  | "planned"
  | "running"
  | "waiting_human"
  | "suspended"
  | "completed"
  | "checks_failed"
  | "failed";

/** Silent exit code 10: human answer required (stdout already carries the ask card / JSON). */
export class DoWaitingHuman extends Data.TaggedError("DoWaitingHuman")<{
  readonly planId: string;
}> {
  override readonly [Runtime.errorExitCode] = 10;
  override readonly [Runtime.errorReported] = false;
}

/** Silent exit code 3: checks-only run completed with at least one failing check. */
export class DoChecksFailed extends Data.TaggedError("DoChecksFailed")<{
  readonly planId: string;
}> {
  override readonly [Runtime.errorExitCode] = 3;
  override readonly [Runtime.errorReported] = false;
}

/** Silent exit code 1: run failed (stdout already carries the failure report / JSON). */
export class DoRunFailed extends Data.TaggedError("DoRunFailed")<{
  readonly planId: string;
}> {
  override readonly [Runtime.errorExitCode] = 1;
  override readonly [Runtime.errorReported] = false;
}

/** A question to the owner, for one who shows it elsewhere and has commands of another kind for it. */
interface DoQuestion {
  /** The id of the open Gate, or `EXIT`: no two questions of a run have the same. */
  readonly gate: string;
  readonly ports: ReadonlyArray<DoAnswerPort>;
  readonly treeSha: string;
  /** What the card says, without where the diff is and how to answer. */
  readonly body: string;
  /** Every place of `protectedPaths` that differs from the base. */
  readonly touched: ReadonlyArray<string>;
  readonly diffPath?: string;
  readonly diffTruncated?: boolean;
}
interface DoCommandOutput {
  readonly question?: DoQuestion;
  readonly exitCode: 0 | 1 | 3 | 10 | 75;
  readonly runId: string;
  readonly text: string;
  readonly json: Readonly<Record<string, unknown>>;
}

const STATUS_LABEL: Readonly<Record<DoStatusCode, string>> = {
  planned: "開始待ち",
  running: "動いている",
  waiting_human: "聞いている",
  suspended: "枠切れ",
  completed: "完了",
  checks_failed: "検査に不合格",
  failed: "失敗",
};

export const dbPathOf = (home: string) => join(resolve(home), "state", "control", "factory.db");
const openGateOf = (state: RunState): readonly [string, GateView] | undefined =>
  Object.entries(state.gates).find(([, g]) => g.status === "open");
const isTerminal = (s: RunState["status"]): boolean =>
  s === "completed" || s === "failed" || s === "cancelled";

export const inspectRunReadOnly = (dbPath: string, runId: string, withLog = false) =>
  !existsSync(dbPath)
    ? Effect.succeed(undefined)
    : Effect.scoped(
        Effect.gen(function* () {
          const snap = yield* readSnapshot(runId);
          if (Option.isNone(snap)) return undefined;
          const sql = yield* ReadSql;
          const leases = yield* sql<{ readonly expiresAt: number; readonly generation: number }>`
            SELECT expires_at AS expiresAt, generation FROM drive_leases WHERE run_id = ${runId}`;
          return {
            state: snap.value.state,
            leaseExpiresAt: leases[0]?.expiresAt ?? 0,
            leaseGeneration: leases[0]?.generation,
            ...(withLog ? { log: yield* readLog(runId) } : {}),
          };
        }).pipe(
          Effect.provide(readOnlySqlLayer(dbPath)),
          Effect.mapError((err) => refuse(`Run の状態を読めません: ${messageOf(err)}`, err)),
        ),
      );

/** Which question a plan that waits for the owner stands at. */
export const openQuestionOf = (home: string, planId: string) =>
  Effect.gen(function* () {
    const { runId } = yield* readDoPlan(home, planId);
    const inspected = yield* inspectRunReadOnly(dbPathOf(home), runId);
    return (inspected === undefined ? undefined : openGateOf(inspected.state)?.[0]) ?? EXIT;
  });

/** Only what the plan's own AIs need: what is wrong with another one's settings stops no run. */
const machineFlagsFromPlan = (home: string, plan: DoPlanRecord) => {
  const m = plan.settings.machine;
  const used = new Set(
    Object.values(plan.spec.cast).flatMap((binding) => candidatesOf(binding).map(({ cli }) => cli)),
  );
  const ifUsed = (cli: "claude" | "codex" | "agy", value: string | undefined) =>
    used.has(cli) ? Option.fromUndefinedOr(value) : Option.none<string>();
  return {
    stateDir: join(resolve(home), "state"),
    db: Option.none<string>(),
    workDir: Option.none<string>(),
    homeDir: Option.none<string>(),
    brokerDir: Option.none<string>(),
    driver: "auto" as const,
    claude: ifUsed(
      "claude",
      m?.claude ?? (process.platform === "darwin" ? findClaudeOnPath() : undefined),
    ),
    codexDir: ifUsed("codex", m?.codexDir),
    codexHome: ifUsed("codex", m?.codexHome),
    agyDir: ifUsed("agy", m?.agyDir),
    agyHome: ifUsed("agy", m?.agyHome),
    // Whichever AI runs: the token must not lie where its box can read.
    tokenFile: used.size === 0 ? Option.none<string>() : Option.fromUndefinedOr(m?.tokenFile),
    reserve: m?.reserve ?? 0.2,
    leaseMs: 30_000,
  };
};

export const formatResumeTime = (resumeAt: number | undefined): string => {
  if (resumeAt === undefined || !Number.isFinite(resumeAt)) return "回復時刻は不明";
  const d = new Date(resumeAt);
  if (Number.isNaN(d.getTime())) return "回復時刻は不明";
  const two = (n: number) => String(n).padStart(2, "0");
  const offset = -d.getTimezoneOffset();
  const zone = `${offset < 0 ? "-" : "+"}${two(Math.floor(Math.abs(offset) / 60))}:${two(Math.abs(offset) % 60)}`;
  return `回復予定 ${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())} ${zone}`;
};

const earliestResumeIso = (held: RunHeld | undefined): string | null => {
  const times = (held?.parts ?? [])
    .map((p) => p.resumeAt)
    .filter((t): t is number => typeof t === "number" && Number.isFinite(t));
  return times.length === 0 ? null : new Date(Math.min(...times)).toISOString();
};

const filePathFromUri = (uri: string | undefined): string | undefined => {
  if (uri === undefined || !uri.startsWith("file://")) return undefined;
  try {
    return fileURLToPath(uri);
  } catch {
    return undefined;
  }
};

const allowedPortsForGate = (card: GateCard): ReadonlyArray<DoAnswerPort> => {
  const raw =
    card.options !== undefined && card.options.length > 0
      ? card.options
      : card.nodeId === "last"
        ? ["approve", "discard"]
        : ["approve", "pushback"];
  return raw.filter(
    (p): p is DoAnswerPort => p === "approve" || p === "pushback" || p === "discard",
  );
};

const buildAskResult = (input: {
  readonly plan: DoPlanRecord;
  readonly finishResult: DoFinishResult;
  readonly gateCard?: GateCard;
}): DoCommandOutput => {
  const { plan, finishResult, gateCard } = input;
  const { outcome } = finishResult;
  const { facts } = outcome;
  const isImpl = facts.flow === "implement";
  const source: "gate" | "exit" = gateCard !== undefined ? "gate" : "exit";
  const subjectSha = facts.subjectSha;
  const treePrefix = subjectSha.slice(0, 12);
  const risk = gateCard?.risk ?? facts.risk;
  const changedCount =
    risk === undefined ? undefined : risk.changedPaths.length + risk.deletedPaths.length;
  const hasChanges =
    isImpl &&
    facts.lastTreeSha !== plan.baseTreeSha &&
    (changedCount === undefined || changedCount > 0);
  const gateDiffPath =
    hasChanges && (gateCard?.diffArtifact?.byteSize ?? 0) > 0
      ? filePathFromUri(gateCard?.diffArtifact?.uri)
      : undefined;
  const diffPath = hasChanges ? (finishResult.diffPath ?? gateDiffPath) : undefined;
  const diffTruncated =
    diffPath === undefined ? undefined : (finishResult.diffTruncated ?? gateCard?.diffTruncated);

  const asking =
    source === "gate"
      ? gateCard!.nodeId === "last"
        ? "やり直しの上限に到達しました。このまま結果を使うか破棄するかを選んでください。"
        : isImpl
          ? "完了の承認（この変更でブランチを作ってよいか、やり直すか）"
          : "調査結果の承認（この報告で完了してよいか、調べ直すか）"
      : isImpl
        ? "出口での最終確認（このままブランチを作るか、破棄するか）"
        : "出口での最終確認（この調査報告で完了するか、破棄するか）";

  let whyKind: "judge_ask" | "always" | "exhausted" | "exit_ask";
  let why: ReadonlyArray<string>;
  if (gateCard !== undefined) {
    if (gateCard.nodeId === "last") {
      whyKind = "exhausted";
      why = [
        "やり直しの上限に到達しました",
        ...stopLines(gateCard.stops ?? facts.stops).map((s) => s.replace(/^- /, "")),
      ];
    } else if (plan.settings.confirm.finish === "always") {
      whyKind = "always";
      why = ["設定（confirm.finish=always）により必ず人に確認します"];
    } else {
      whyKind = "judge_ask";
      why = [
        facts.judge?.reason !== undefined
          ? `判断役の AI の理由: ${oneLine(facts.judge.reason)}`
          : "判断役の AI が確認が必要と判断しました",
      ];
    }
  } else {
    whyKind = "exit_ask";
    why = outcome.reasons;
  }

  const allowedPorts: ReadonlyArray<DoAnswerPort> =
    gateCard !== undefined ? allowedPortsForGate(gateCard) : ["approve", "discard"];
  const answerCommands: Partial<Record<DoAnswerPort, string>> = {
    ...(allowedPorts.includes("approve")
      ? { approve: `fcktory do answer ${inline(plan.planId)} --port approve --tree ${treePrefix}` }
      : {}),
    ...(allowedPorts.includes("pushback")
      ? {
          pushback: `fcktory do answer ${inline(plan.planId)} --port pushback --tree ${treePrefix} --comment "直してほしい内容"`,
        }
      : {}),
    ...(allowedPorts.includes("discard")
      ? { discard: `fcktory do answer ${inline(plan.planId)} --port discard --tree ${treePrefix}` }
      : {}),
  };

  const hasGateFindings = gateCard?.findings !== undefined;
  /** `all`: how to see every finding, where they are too many for the card. */
  const body = (all: string): Array<string> => [
    `結論: 人の確認が必要です（プラン: ${inline(plan.planId)}）`,
    "",
    "【何を聞いているか】",
    asking,
    "",
    "【なぜ聞くか】",
    ...why.map((w) => `- ${oneLine(w)}`),
    "",
    ...renderOutcomeDetails(facts, { riskOverride: risk, skipOpenFindings: hasGateFindings }),
    ...(gateCard?.missing !== undefined
      ? missingLines(gateCard.missing)
      : facts.review !== undefined && facts.review.missing.length > 0
        ? missingLines({ parts: facts.review.missing })
        : []),
    ...(gateCard?.findings === undefined
      ? []
      : ["", ...findingsLines(gateCard.findings, gateCard.told, all)]),
  ];
  const lines = body(
    `fcktory gate show ${inline(gateCard?.gateId ?? "")} --run-id ${inline(plan.runId)} --json`,
  );
  if (diffPath !== undefined) {
    lines.push(
      "",
      "【差分ファイル】",
      `場所: ${oneLine(diffPath)}`,
      ...(diffTruncated ? ["※ 差分が大きいため途中で切り詰めました"] : []),
    );
  }
  lines.push("", "【答え方】");
  if (answerCommands.approve !== undefined) lines.push(`承認する: ${answerCommands.approve}`);
  if (answerCommands.pushback !== undefined) lines.push(`差し戻す: ${answerCommands.pushback}`);
  if (answerCommands.discard !== undefined) lines.push(`破棄する: ${answerCommands.discard}`);

  const text = lines.join("\n");
  return {
    exitCode: 10,
    runId: plan.runId,
    text,
    question: {
      gate: gateCard?.gateId ?? EXIT,
      ports: allowedPorts,
      treeSha: subjectSha,
      body: body("fcktory の記録にあります").join("\n"),
      // The Gate's own list may begin at a tree that was approved earlier.
      touched: [
        ...new Set([
          ...(facts.risk?.protectedHits ?? []),
          ...(gateCard?.risk?.protectedHits ?? []),
        ]),
      ],
      ...(diffPath === undefined ? {} : { diffPath, diffTruncated: diffTruncated === true }),
    },
    json: {
      planId: plan.planId,
      runId: plan.runId,
      status: "waiting_human",
      exitCode: 10,
      source,
      ...(gateCard === undefined ? {} : { gateId: gateCard.gateId, gateNodeId: gateCard.nodeId }),
      asking,
      whyKind,
      why,
      ...(outcome.askTriggers === undefined ? {} : { askTriggers: outcome.askTriggers }),
      allowedPorts,
      treeSha: subjectSha,
      treePrefix,
      flow: facts.flow,
      ...(facts.workflow === undefined ? {} : { workflow: facts.workflow }),
      ...(facts.steps === undefined ? {} : { steps: facts.steps }),
      ...(risk === undefined ? {} : { changedFiles: risk }),
      ...(facts.dependencies === undefined ? {} : { dependencies: facts.dependencies }),
      ...(facts.summary === undefined ? {} : { summary: facts.summary }),
      ...(facts.testAuthor === undefined ? {} : { testAuthor: facts.testAuthor }),
      ...(isImpl ? { tests: facts.tests } : {}),
      ...(facts.commands === undefined ? {} : { commands: facts.commands }),
      ...(facts.review === undefined ? {} : { review: facts.review }),
      ...(gateCard === undefined ? {} : { gateCard }),
      ...(facts.investigation === undefined ? {} : { investigation: facts.investigation }),
      ...(diffPath === undefined ? {} : { diffPath, diffTruncated: diffTruncated === true }),
      reportPath: finishResult.reportPath,
      answerCommands,
      text,
    },
  };
};

const buildSuspendedResult = (input: {
  readonly plan: DoPlanRecord;
  readonly finishResult: DoFinishResult;
  readonly held: RunHeld | undefined;
}): DoCommandOutput => {
  const { plan, finishResult, held } = input;
  const resumeCommand = `fcktory do resume ${inline(plan.planId)}`;
  const lines: Array<string> = [
    `結論: 利用枠切れのため中断しました（プラン: ${inline(plan.planId)}）`,
    ...(held?.parts ?? []).map(
      (p) =>
        `- ${aiNodeLabel(p.nodeId, plan.workflow?.recipe)}: ${p.vendor}/${inline(p.model)} の${WHY[p.why]}（${formatResumeTime(p.resumeAt)}）`,
    ),
    ...(held?.more === undefined ? [] : [`- ほか ${held.more} 件`]),
    "",
    `再開する: ${resumeCommand}`,
  ];
  const text = lines.join("\n");
  return {
    exitCode: 75,
    runId: plan.runId,
    text,
    json: {
      planId: plan.planId,
      runId: plan.runId,
      status: "suspended",
      exitCode: 75,
      ...(held === undefined ? {} : { held }),
      resumeAt: earliestResumeIso(held),
      resumeCommand,
      reportPath: finishResult.reportPath,
      text,
    },
  };
};

const finishOutputOf = (plan: DoPlanRecord, finishResult: DoFinishResult): DoCommandOutput => {
  if (finishResult.outcome.kind === "ask") return buildAskResult({ plan, finishResult });
  if (finishResult.outcome.kind === "checks_failed") {
    return {
      exitCode: 3,
      runId: plan.runId,
      text: finishResult.report.trimEnd(),
      json: { ...finishResult, status: "checks_failed", exitCode: 3 },
    };
  }
  const ok =
    finishResult.outcome.kind === "deliver" ||
    finishResult.outcome.kind === "empty" ||
    finishResult.outcome.kind === "discarded";
  const status: DoStatusCode = ok ? "completed" : "failed";
  return {
    exitCode: ok ? 0 : 1,
    runId: plan.runId,
    text: finishResult.report.trimEnd(),
    json: { ...finishResult, status, exitCode: ok ? 0 : 1 },
  };
};

const isLeaseHeldError = (err: CliError.UserError): boolean =>
  err.cause instanceof RunRefused && err.cause.code === "lease_held";

/** How long a run whose lease ran out waits before each try: a slow machine may be free by then. */
const EXPIRY_WAITS: ReadonlyArray<number> = [30_000, 60_000, 120_000];

type Say = (line: Record<string, unknown>) => Effect.Effect<void>;

/**
 * Drives, and drives on when the lease ran out (a machine too slow to renew it) and nobody has
 * taken it since: the take itself looks at that. Each try is what `fcktory do resume` does: the one
 * before has let go of its boxes, server and store, and the new one is another controller. What the
 * run came to meanwhile is taken as it is, and one that another drove is that one's.
 */
const driveOn = (input: {
  readonly home: string;
  readonly plan: DoPlanRecord;
  readonly resume: boolean;
  readonly say: Say;
  readonly waits: ReadonlyArray<number>;
  readonly drive: (resume: boolean, say: Say, after?: number) => ReturnType<typeof executeLiveRun>;
}): ReturnType<typeof executeLiveRun> => {
  const { home, plan, drive } = input;
  const { runId, planId } = plan;
  // A cancel could not tell that one between two tries goes on.
  const waits = existsSync(drivingLock(home, planId)) ? input.waits : [];
  const say: Say = (line) =>
    String(line.event).startsWith("lease.")
      ? Effect.andThen(noteDoLease(home, planId, line), input.say(line))
      : input.say(line);
  /** What the run has come to, if it is not to be taken on from the lease `after`. */
  const settled = (after: number | undefined, error: CliError.UserError) =>
    Effect.gen(function* () {
      if (yield* isDoCancelled(home, planId)) yield* endRun(dbPathOf(home), runId);
      const now = yield* inspectRunReadOnly(dbPathOf(home), runId);
      if (now === undefined) return yield* error;
      const { state, leaseGeneration } = now;
      const { asOfSeq, held } = state;
      if (isTerminal(state.status)) return { status: state.status, asOfSeq };
      if (openGateOf(state) !== undefined) return { status: "waiting_gate", asOfSeq };
      if (held?.mode === "suspended") return { status: "suspended", asOfSeq, held };
      if (leaseGeneration === after) return undefined;
      const id = inline(planId);
      return yield* refuse(
        `別の start / resume がこの仕事を引き継いだので、自動の再開をやめました。\`fcktory do status ${id}\` で確かめ、止まっていれば \`fcktory do resume ${id}\` を実行してください`,
        error.cause ?? error,
      );
    });
  // Held over the waits too: one between two tries has not stopped.
  return whileDriving(
    home,
    planId,
    Effect.gen(function* () {
      let { resume } = input;
      let after: number | undefined;
      for (let tried = 0; ; tried++) {
        const res = yield* Effect.result(drive(resume, say, after));
        if (Result.isSuccess(res)) return res.success;
        const error = res.failure;
        const { cause } = error;
        const code = cause instanceof RunRefused ? cause.code : undefined;
        if (!(cause instanceof RunRefused) || (code !== "lease_expired" && code !== "lease_taken"))
          return yield* error;
        if (code === "lease_expired") after = cause.generation;
        const before = yield* settled(after, error);
        if (before !== undefined) return before;
        const waitMs = waits[tried];
        if (waitMs === undefined) {
          const again = tried === 0 ? "" : `自動で ${tried} 回再開しましたが、また止まりました。`;
          return yield* refuse(
            `担当権の期限切れで止まりました。${again}この機械が重すぎるようです。空いてから \`fcktory do resume ${inline(planId)}\` を実行してください。記録: ${join(home, "plans", planId, "lease.jsonl")}`,
            error.cause ?? error,
          );
        }
        yield* say({ event: "lease.retry", runId, attempt: tried + 1, of: waits.length, waitMs });
        // Whoever cancels it waits until this lets go of the plan.
        for (const until = Date.now() + waitMs; ;) {
          const leftMs = until - Date.now();
          if (leftMs > 0) yield* Effect.sleep(Math.min(leftMs, 1_000));
          const now = yield* settled(after, error);
          if (now !== undefined) return now;
          if (Date.now() >= until) break;
        }
        resume = true;
      }
    }),
  );
};

const formatLiveRunError = (
  planId: string,
  err: CliError.UserError,
  options?: { readonly answerRecorded?: boolean },
): CliError.UserError => {
  const id = inline(planId);
  if (isLeaseHeldError(err)) {
    const prefix = options?.answerRecorded === true ? "回答は記録済みです。" : "";
    return refuse(
      `${prefix}別の start / resume が動いています（実行権の待機が時間切れになりました）。まず \`fcktory do status ${id}\` で確かめ、止まっていれば \`fcktory do resume ${id}\` を実行してください`,
      err.cause ?? err,
    );
  }
  const own = err.userMessage ?? err.message;
  const baseMsg = withGeminiHomeBusyHint(own);
  if (options?.answerRecorded === true) {
    return refuse(
      `回答は記録済みですが、続きの起動に失敗しました: ${baseMsg}\nまず \`fcktory do status ${id}\` で確かめ、止まっていれば \`fcktory do resume ${id}\` を実行してください`,
      err.cause ?? err,
    );
  }
  return baseMsg === own ? err : refuse(baseMsg, err.cause ?? err);
};

const finalizeDoRun = (input: {
  readonly home: string;
  readonly plan: DoPlanRecord;
  readonly status: string;
  readonly held?: RunHeld;
}): Effect.Effect<DoCommandOutput, CliError.UserError> =>
  Effect.gen(function* () {
    const { home, plan, status, held } = input;
    const finishResult = yield* finishDoPlan({
      home,
      planId: plan.planId,
      writeDiff: status === "waiting_gate",
    });
    if (status === "waiting_gate") {
      const dbPath = dbPathOf(home);
      const inspected = yield* inspectRunReadOnly(dbPath, plan.runId);
      const open = inspected === undefined ? undefined : openGateOf(inspected.state);
      const gateCard =
        open === undefined ? undefined : yield* loadLocalGateCard(dbPath, plan.runId, open[0]);
      return buildAskResult({
        plan,
        finishResult,
        ...(gateCard === undefined ? {} : { gateCard }),
      });
    }
    if (status === "suspended") return buildSuspendedResult({ plan, finishResult, held });
    return finishOutputOf(plan, finishResult);
  });

const checkHeadMoved = (plan: DoPlanRecord): Effect.Effect<string | undefined> =>
  Effect.result(
    execGit(
      targetGitArgs(plan.worktreeRoot, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]),
      TARGET_GIT_ENV,
    ),
  ).pipe(
    Effect.map((res) => {
      if (Result.isFailure(res)) return undefined;
      const sha = res.success.stdout.trim();
      return sha.length === 40 && sha !== plan.baseCommitSha ? sha : undefined;
    }),
  );

/** For an account that a plan on the cloud machine uses. That machine is only looked at then. */
const waitingFor = (home: string, again: string, minutes: number | undefined): Waiting => ({
  eye: eyeOf(clientHere(home)),
  tell: (line) => Console.error(line),
  again,
  ...(minutes === undefined ? {} : { minutes }),
});

/** Ends the run for good. What drives it sees that within a third of its lease, and stops. */
const endRun = (dbPath: string, runId: string) =>
  append(runId, [{ type: "run.cancelled", scope: [], data: {} }]).pipe(
    Effect.provide(Layer.merge(storeLayer(dbPath), bellsLayer)),
    Effect.asVoid,
    // It ended just before.
    Effect.catchTag("InvalidRunTransition", () => Effect.void),
    Effect.mapError((err) => refuse(`取り消しを記録できません: ${messageOf(err)}`, err)),
  );

/** For a run that was made while its plan was cancelled. What it cannot tell stops no run. */
const endIfCancelled = (home: string, plan: DoPlanRecord) =>
  Effect.flatMap(isDoCancelled(home, plan.planId), (is) =>
    is ? endRun(dbPathOf(home), plan.runId) : Effect.void,
  ).pipe(Effect.catch((error) => Console.error(error.userMessage ?? error.message)));

const CANCEL_WAIT_MS = 45_000;

/**
 * Cancels a plan however it stands. `isCancelled` says that nothing of it goes on and that no branch
 * comes of it, `isOld` that it was so before; it is not cancelled when it had ended with a result.
 * Whether what drove it has stopped is waited for, and fails when it cannot be told. That is another's
 * to see to when `driven` is given: true while something may still drive it, and false when nothing does.
 */
export const cancelDoPlan = (options: {
  readonly home: string;
  readonly planId: string;
  readonly driven?: boolean;
  readonly waitMs?: number;
}): Effect.Effect<
  {
    readonly isCancelled: boolean;
    readonly isOld: boolean;
    readonly text: string;
    readonly json: Readonly<Record<string, unknown>>;
  },
  CliError.UserError
> =>
  Effect.gen(function* () {
    const home = resolve(options.home);
    const plan = yield* readDoPlan(home, options.planId);
    const { planId, runId } = plan;
    const dbPath = dbPathOf(home);
    const look = inspectRunReadOnly(dbPath, runId);
    const status = evaluatePlanStatus(home, dbPath, plan);
    const says = (isCancelled: boolean, isOld: boolean, text: string, more: object = {}) => ({
      isCancelled,
      isOld,
      text,
      json: { planId, runId, cancelled: isCancelled, already: isOld, ...more, text },
    });
    let ran = yield* look;
    if (ran === undefined) {
      const isOld = yield* isDoCancelled(home, planId);
      // The mark comes first, and a start looks for it last: one of the two sees the other.
      yield* saveDoCancelled(home, planId);
      ran = yield* look;
      if (ran === undefined) {
        const text = `結論: 始める前に取り消しました（プラン: ${inline(planId)}）`;
        const reportPath = yield* writeDoReportFile(home, planId, text);
        return says(true, isOld, isOld ? `もう取り消されていました。\n${text}` : text, {
          reportPath,
        });
      }
    }
    const wasCancelled = ran.state.status === "cancelled";
    if (!isTerminal(ran.state.status)) yield* endRun(dbPath, runId);
    ran = (yield* look) ?? ran;
    // It may have come to its own end first, and then what it made is still to be handed in.
    const isStopped = ran.state.status === "cancelled";
    if (options.driven === true) return says(isStopped, wasCancelled, "");
    if (isStopped && options.driven === undefined) {
      const until = Date.now() + (options.waitMs ?? CANCEL_WAIT_MS);
      for (;;) {
        const { leaseExpiresAt } = (yield* look) ?? ran;
        // One that was let go of is 0, which tells enough of a plan from before the lock: only one
        // with it is taken on by itself. One that ran out says nothing of who had it.
        if (leaseExpiresAt === 0 && !existsSync(drivingLock(home, planId))) break;
        if (leaseExpiresAt <= Date.now() && !(yield* isDriven(home, planId, dbPath))) break;
        if (Date.now() >= until)
          return yield* refuse(
            `取り消しは記録したので、ブランチは作られません。ただし、動かしていたものが止まったことを、まだ確かめられません。止まっているはずなら、\`fcktory do cancel ${inline(planId)}\` をもう一度動かしてください`,
          );
        yield* Effect.sleep("500 millis");
      }
    }
    let isOld = wasCancelled;
    if (!isStopped) {
      const { outcome } = yield* status;
      isOld = outcome?.kind === "discarded";
      // Past its run, a plan may still ask whether to make its branch. Who answers it at this moment
      // may be first: how it stands then is what counts.
      if (outcome?.kind === "ask")
        yield* Effect.result(finishDoPlan({ home, planId, discard: true }));
      const now = yield* status;
      if (now.outcome?.kind !== "discarded")
        return says(
          false,
          false,
          `取り消す前に終わっていました（${now.detail}）。\`fcktory do status ${inline(planId)}\` で確かめてください`,
        );
    }
    const { report, reportPath } = yield* finishDoPlan({ home, planId });
    const before = isOld ? `もう${isStopped ? "取り消" : "破棄"}されていました。\n` : "";
    return says(true, isOld, `${before}${report.trimEnd()}`, { reportPath });
  });

/** Starts a saved `do` plan, waiting until Gate / quota suspension / completion, then runs ⑤. */
export const startDoPlan = (options: {
  readonly home: string;
  readonly planId: string;
  readonly confirmed: boolean;
  readonly say: (line: Record<string, unknown>) => Effect.Effect<void>;
  readonly warn: (line: string) => Effect.Effect<void>;
  readonly waitMinutes?: number;
  readonly driveLive?: typeof executeLiveRun;
  /** For a test: how long each try after an expired lease waits. */
  readonly expiryWaits?: ReadonlyArray<number>;
}): Effect.Effect<DoCommandOutput, CliError.UserError> =>
  Effect.gen(function* () {
    const home = resolve(options.home);
    const plan = yield* readDoPlan(home, options.planId);
    if (plan.askBeforeStart && !options.confirmed) {
      return yield* refuse(
        `plan ${inline(plan.planId)} は始める前に持ち主の確認が必要です。要約を見せて合意を得たら --confirmed を付けてやり直してください`,
      );
    }
    const notCancelled = Effect.flatMap(isDoCancelled(home, plan.planId), (is) =>
      is ? refuse(`plan ${inline(plan.planId)} は取り消してあります`) : Effect.void,
    );
    yield* notCancelled;
    const spec = yield* validateDoSpec(plan.spec);
    const dupMessage = () =>
      refuse(
        `plan ${inline(plan.planId)} の Run (${inline(plan.runId)}) はすでに存在します。続きを動かすには \`fcktory do resume ${inline(plan.planId)}\` を実行してください`,
      );
    if ((yield* inspectRunReadOnly(dbPathOf(home), plan.runId)) !== undefined) {
      return yield* dupMessage();
    }
    const movedHead = yield* checkHeadMoved(plan);
    if (movedHead !== undefined) {
      yield* options.warn(
        `注意: 対象リポの HEAD (${movedHead.slice(0, 12)}) が plan の基準コミット (${plan.baseCommitSha.slice(0, 12)}) から動いていますが、基準コミットのまま続けます。`,
      );
    }
    const driveLive = options.driveLive ?? executeLiveRun;
    yield* ensurePlannedGit(home, plan.spec.toolchain);
    const droveRes = yield* Effect.result(
      usingHere(
        home,
        accountsOf(plan.spec.cast),
        waitingFor(home, `fcktory do start ${plan.planId}`, options.waitMinutes),
        // It may have waited long for its accounts. One that is cancelled from here on finds the run,
        // or its mark is found when the run is there.
        Effect.andThen(
          notCancelled,
          driveOn({
            home,
            plan,
            resume: false,
            say: (line) =>
              Effect.andThen(
                line.event === "run.started" ? endIfCancelled(home, plan) : Effect.void,
                options.say(line),
              ),
            waits: options.expiryWaits ?? EXPIRY_WAITS,
            drive: (resume, say, after) => {
              // The rules are within the record by then, and nothing to tell of.
              const { ruleFiles: _, ...recorded } = spec;
              return driveLive({
                machine: machineFlagsFromPlan(home, plan),
                runId: plan.runId,
                spec: resume ? recorded : spec,
                resume,
                say,
                ...(after === undefined ? {} : { after }),
                ...(resume ? {} : { onExists: dupMessage }),
              });
            },
          }),
        ).pipe(Effect.mapError((err) => formatLiveRunError(plan.planId, err))),
      ),
    );
    if (Result.isFailure(droveRes)) {
      if (plan.request.flow === "checks") {
        const after = yield* inspectRunReadOnly(dbPathOf(home), plan.runId);
        if (after !== undefined && isTerminal(after.state.status)) {
          return yield* finalizeDoRun({ home, plan, status: after.state.status });
        }
      }
      return yield* droveRes.failure;
    }
    const drove = droveRes.success;
    return yield* finalizeDoRun({
      home,
      plan,
      status: drove.status,
      ...(drove.held === undefined ? {} : { held: drove.held }),
    });
  });

/** Resumes a `do` plan after quota suspension or crash; re-runs ⑤ idempotently if already done. */
export const resumeDoPlan = (options: {
  readonly home: string;
  readonly planId: string;
  readonly say: (line: Record<string, unknown>) => Effect.Effect<void>;
  readonly waitMinutes?: number;
  readonly driveLive?: typeof executeLiveRun;
  /** For a test: how long each try after an expired lease waits. */
  readonly expiryWaits?: ReadonlyArray<number>;
}): Effect.Effect<DoCommandOutput, CliError.UserError> =>
  Effect.gen(function* () {
    const home = resolve(options.home);
    const plan = yield* readDoPlan(home, options.planId);
    const inspected = yield* inspectRunReadOnly(dbPathOf(home), plan.runId);
    if (inspected === undefined) {
      return yield* refuse(
        `plan ${inline(plan.planId)} の Run (${inline(plan.runId)}) はまだ開始されていません。先に \`fcktory do start ${inline(plan.planId)}\` を実行してください`,
      );
    }
    if (isTerminal(inspected.state.status)) {
      return yield* finalizeDoRun({ home, plan, status: inspected.state.status });
    }
    if (openGateOf(inspected.state) !== undefined) {
      return yield* finalizeDoRun({ home, plan, status: "waiting_gate" });
    }
    // The rules are within the record; the plan's are the same ones, and nothing to tell of.
    const { ruleFiles: _, ...spec } = yield* validateDoSpec(plan.spec);
    const driveLive = options.driveLive ?? executeLiveRun;
    yield* ensurePlannedGit(home, plan.spec.toolchain);
    const droveRes = yield* Effect.result(
      usingHere(
        home,
        accountsOf(plan.spec.cast),
        waitingFor(home, `fcktory do resume ${plan.planId}`, options.waitMinutes),
        driveOn({
          home,
          plan,
          resume: true,
          say: options.say,
          waits: options.expiryWaits ?? EXPIRY_WAITS,
          drive: (resume, say, after) =>
            driveLive({
              machine: machineFlagsFromPlan(home, plan),
              runId: plan.runId,
              spec,
              resume,
              say,
              ...(after === undefined ? {} : { after }),
            }),
        }).pipe(Effect.mapError((err) => formatLiveRunError(plan.planId, err))),
      ),
    );
    if (Result.isFailure(droveRes)) {
      if (plan.request.flow === "checks") {
        const after = yield* inspectRunReadOnly(dbPathOf(home), plan.runId);
        if (after !== undefined && isTerminal(after.state.status)) {
          return yield* finalizeDoRun({ home, plan, status: after.state.status });
        }
      }
      return yield* droveRes.failure;
    }
    const drove = droveRes.success;
    return yield* finalizeDoRun({
      home,
      plan,
      status: drove.status,
      ...(drove.held === undefined ? {} : { held: drove.held }),
    });
  });

/** Single answer entry point for both open Gates (`human`/`last`) and ⑤ exit asks, bound to `--tree`. */
export const answerDoPlan = (options: {
  readonly home: string;
  readonly planId: string;
  readonly port: DoAnswerPort;
  readonly tree: string;
  readonly comment?: string;
  readonly say: (line: Record<string, unknown>) => Effect.Effect<void>;
  readonly driveLive?: typeof executeLiveRun;
  /** For a test: how long each try after an expired lease waits. */
  readonly expiryWaits?: ReadonlyArray<number>;
}): Effect.Effect<DoCommandOutput, CliError.UserError> =>
  Effect.gen(function* () {
    const home = resolve(options.home);
    const treePrefix = options.tree.toLowerCase();
    if (!TREE_PREFIX_RE.test(treePrefix)) {
      return yield* refuse(
        "--tree には対象の木（または報告）の SHA の先頭 12 桁以上の 16 進数を指定してください",
      );
    }
    const wrong = commentProblem(options.port, options.comment, false);
    if (wrong !== undefined) return yield* refuse(wrong);

    const plan = yield* readDoPlan(home, options.planId);
    const dbPath = dbPathOf(home);
    const inspected = yield* inspectRunReadOnly(dbPath, plan.runId, true);
    if (inspected === undefined || inspected.log === undefined || inspected.log.length === 0) {
      return yield* refuse(
        `plan ${inline(plan.planId)} の Run (${inline(plan.runId)}) はまだ開始されていません`,
      );
    }
    const { validated, expected } = yield* expectedRunOf(home, plan, inspected.log);
    const open = openGateOf(inspected.state);

    if (open !== undefined) {
      const inCi = ciProblem(validated.cast, validated.policy);
      if (inCi !== undefined) return yield* refuse(inCi);
      const [gateId, gate] = open;
      const gateCard = yield* loadLocalGateCard(dbPath, plan.runId, gateId);
      const allowed = allowedPortsForGate(gateCard);
      if (!allowed.includes(options.port)) {
        return yield* refuse(
          `開いている Gate (${inline(gate.nodeId ?? gateId)}) は ${allowed.join(" / ")} のみ受け付けます（--port ${inline(options.port)} は指定できません）`,
        );
      }
      const probe = evaluateDoOutcome({ plan, expected, log: inspected.log });
      const expectedSha =
        plan.request.flow === "implement"
          ? (gate.sourceTreeSha ?? probe.facts.subjectSha)
          : probe.facts.subjectSha;
      if (!expectedSha.startsWith(treePrefix)) {
        return yield* refuse(
          `指定された --tree (${inline(treePrefix)}) が現在の対象 (${expectedSha.slice(0, 12)}) と一致しません（内容が変わった可能性があります）`,
        );
      }
      yield* answerOffline(dbPath, {
        runId: plan.runId,
        gateId,
        port: options.port,
        ...(options.comment === undefined ? {} : { comment: options.comment }),
        ...(gate.sourceTreeSha === undefined ? {} : { sourceTreeSha: gate.sourceTreeSha }),
        ...(plan.request.flow === "investigate" && probe.facts.investigation !== undefined
          ? { artifactDigest: probe.facts.investigation.reportSha256 }
          : {}),
        policyDigest: expected.policyDigest,
        idempotencyKey: randomUUID(),
      }).pipe(
        Effect.mapError((err) => {
          const tag = (err.cause as { readonly _tag?: unknown } | null)?._tag;
          if (tag === "StaleScope" || tag === "InvalidRunTransition") {
            return refuse(
              `この確認はすでに回答済みです。まず \`fcktory do status ${inline(plan.planId)}\` で確かめ、止まっていれば \`fcktory do resume ${inline(plan.planId)}\` を実行してください`,
              err.cause ?? err,
            );
          }
          return err;
        }),
      );
      return yield* resumeDoPlan({
        home,
        planId: plan.planId,
        say: options.say,
        ...(options.driveLive === undefined ? {} : { driveLive: options.driveLive }),
        ...(options.expiryWaits === undefined ? {} : { expiryWaits: options.expiryWaits }),
      }).pipe(
        Effect.mapError((err) => formatLiveRunError(plan.planId, err, { answerRecorded: true })),
      );
    }

    if (options.port === "pushback") {
      return yield* refuse(
        "Run はすでに終了しており出口の確認待ちのため、--port pushback は指定できません（approve または discard を指定してください）",
      );
    }
    if (!isTerminal(inspected.state.status)) {
      if (inspected.state.held?.mode === "suspended") {
        return yield* refuse(
          `この Run は利用枠の回復待ちです。回復後に \`fcktory do resume ${inline(plan.planId)}\` を実行してください`,
        );
      }
      const hadResolvedGate = Object.values(inspected.state.gates).some(
        (g) => g.status === "resolved",
      );
      if (hadResolvedGate) {
        if (inspected.leaseExpiresAt > Date.now()) {
          return yield* refuse(
            `すでに回答済みで、別の start / resume が動いています。まず \`fcktory do status ${inline(plan.planId)}\` で確かめてください`,
          );
        }
        return yield* refuse(
          `すでに回答済みです（現在の状態: ${inspected.state.status}）。まず \`fcktory do status ${inline(plan.planId)}\` で確かめ、止まっていれば \`fcktory do resume ${inline(plan.planId)}\` を実行してください`,
        );
      }
      return yield* refuse(
        `現在、人の回答待ちではありません（状態: ${inspected.state.status}）。\`fcktory do status ${inline(plan.planId)}\` で状況を確認してください`,
      );
    }
    const tooLong = commentProblem(options.port, options.comment, true);
    if (tooLong !== undefined) return yield* refuse(tooLong);
    const probe = evaluateDoOutcome({ plan, expected, log: inspected.log });
    if (!probe.facts.subjectSha.startsWith(treePrefix)) {
      return yield* refuse(
        `指定された --tree (${inline(treePrefix)}) が現在の対象 (${probe.facts.subjectSha.slice(0, 12)}) と一致しません（内容が変わった可能性があります）`,
      );
    }
    const finishResult = yield* finishDoPlan({
      home,
      planId: plan.planId,
      ...(options.port === "approve" ? { approve: treePrefix } : { discard: true }),
      ...(options.comment === undefined ? {} : { comment: options.comment }),
      rejectAlreadyAnswered: true,
    });
    return finishOutputOf(plan, finishResult);
  });

const shortText = (text: string, limit = 60): string => {
  const flat = oneLine(text).trim();
  const chars = Array.from(flat);
  return chars.length > limit ? `${chars.slice(0, limit).join("")}…` : flat;
};

/** What a step of the plan is called for people; undefined of what only holds others together. */
const stepName = (plan: DoPlanRecord, nodeId: string): string | undefined => {
  const label = aiNodeLabel(nodeId, plan.workflow?.recipe);
  if (label !== inline(nodeId)) return label;
  const find = (part: unknown): string | undefined => {
    if (typeof part !== "object" || part === null) return undefined;
    const { id, label: its } = part as { readonly id?: unknown; readonly label?: unknown };
    if (id === nodeId && typeof its === "string") return oneLine(its);
    for (const inner of Object.values(part)) {
      const found = find(inner);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return find(plan.spec.flow);
};

interface EvaluatedPlanStatus {
  readonly plan: DoPlanRecord;
  readonly status: DoStatusCode;
  readonly detail: string;
  readonly outcome?: {
    readonly kind: DoOutcomeKind;
    readonly delivered?: boolean;
  };
  readonly nextCommand?: string;
  readonly held?: RunHeld;
  readonly resumeAt: string | null;
}

const isBareSha1RepoReadOnly = (treesDir: string): Effect.Effect<boolean> => {
  if (!existsSync(join(treesDir, "HEAD"))) return Effect.succeed(false);
  const cmd = gitCommand({ gitDir: treesDir }, [
    "rev-parse",
    "--is-bare-repository",
    "--show-object-format",
  ]);
  return Effect.result(execGit(cmd.args, cmd.env)).pipe(
    Effect.map((res) => Result.isSuccess(res) && res.success.stdout.trim() === "true\nsha1"),
  );
};

/** Only the record written last says so: a report file is there for an ask too. */
const isPlanDeliveredReadOnly = (
  home: string,
  plan: DoPlanRecord,
  subjectSha: string,
): Effect.Effect<boolean> =>
  Effect.result(readDoDelivered(home, plan.planId)).pipe(
    Effect.map(
      (rec) =>
        Result.isSuccess(rec) &&
        rec.success?.runId === plan.runId &&
        rec.success.subjectSha === subjectSha,
    ),
  );

/** Shared read-only status evaluator used by both `do status <planId>` and `do status` list. */
const evaluatePlanStatus = (
  home: string,
  dbPath: string,
  plan: DoPlanRecord,
): Effect.Effect<EvaluatedPlanStatus, CliError.UserError> =>
  Effect.gen(function* () {
    const inspected = yield* inspectRunReadOnly(dbPath, plan.runId, true);
    if (inspected === undefined && (yield* isDoCancelled(home, plan.planId)))
      return { plan, status: "failed", detail: "始める前に取り消しました", resumeAt: null };
    if (inspected === undefined) {
      return {
        plan,
        status: "planned",
        detail: plan.askBeforeStart ? "開始前の確認待ち" : "まだ開始していません",
        nextCommand: `fcktory do start ${inline(plan.planId)}${plan.askBeforeStart ? " --confirmed" : ""}`,
        resumeAt: null,
      };
    }

    const open = openGateOf(inspected.state);
    if (open !== undefined) {
      return {
        plan,
        status: "waiting_human",
        detail: "人の答えを待っています",
        nextCommand: `fcktory do resume ${inline(plan.planId)}`,
        resumeAt: null,
      };
    }

    if (inspected.state.held?.mode === "suspended") {
      const held = inspected.state.held;
      return {
        plan,
        status: "suspended",
        detail: held.parts
          .map(
            (p) =>
              `${p.vendor}/${inline(p.model)} ${WHY[p.why]}（${formatResumeTime(p.resumeAt)}）`,
          )
          .join(" / "),
        nextCommand: `fcktory do resume ${inline(plan.planId)}`,
        held,
        resumeAt: earliestResumeIso(held),
      };
    }

    if (!isTerminal(inspected.state.status)) {
      const active = Object.values(inspected.state.nodes)
        .filter((n) => n.status === "running" || n.status === "queued")
        .flatMap((n) => stepName(plan, n.nodeId) ?? []);
      if (inspected.state.held?.mode === "waiting") {
        const held = inspected.state.held;
        return {
          plan,
          status: "running",
          detail: `利用枠の回復を待機中（${held.parts.map((p) => formatResumeTime(p.resumeAt)).join(" / ")}）`,
          held,
          resumeAt: earliestResumeIso(held),
        };
      }
      if (inspected.leaseExpiresAt <= Date.now()) {
        return {
          plan,
          status: "running",
          detail: "実行が途中で止まった可能性があります",
          nextCommand: `fcktory do resume ${inline(plan.planId)}`,
          resumeAt: null,
        };
      }
      return {
        plan,
        status: "running",
        detail: active.length > 0 ? `実行中: ${[...new Set(active)].join("、")}` : "実行中",
        resumeAt: null,
      };
    }

    const exitRes = yield* Effect.result(readDoExit(home, plan.planId));
    if (Result.isFailure(exitRes)) {
      return {
        plan,
        status: "failed",
        detail: oneLine(exitRes.failure.userMessage ?? exitRes.failure.message),
        resumeAt: null,
      };
    }
    const exitRecord = exitRes.success;
    const log = inspected.log ?? [];
    const { expected } = yield* expectedRunOf(home, plan, log);
    const probe = evaluateDoOutcome({ plan, expected, log });
    let risk: GateRiskReport | undefined;
    let dependencies: DependencyNews | undefined;
    const treesDir = join(home, "state", "control", "trees.git");
    if (
      plan.request.flow === "implement" &&
      probe.facts.lastTreeSha !== plan.baseTreeSha &&
      (yield* isBareSha1RepoReadOnly(treesDir))
    ) {
      const assessed = yield* Effect.result(
        TreeDiff.use((diff) =>
          assessTreeRisk(
            diff,
            plan.baseTreeSha,
            probe.facts.lastTreeSha,
            plan.spec.policy.protectedPaths ?? [],
          ),
        ).pipe(
          Effect.provide(
            treeStoreLayer({
              gitDir: treesDir,
              scratch: join(home, "state", "control", "scratch"),
            }),
          ),
        ),
      );
      if (Result.isSuccess(assessed)) risk = assessed.success.risk;
      dependencies = yield* dependencyNewsFor(home, plan, probe.facts.lastTreeSha);
    }

    const outcome = evaluateDoOutcome({
      plan,
      expected,
      log,
      ...(risk === undefined ? {} : { risk }),
      ...(dependencies === undefined ? {} : { dependencies }),
      ...(exitRecord?.answer === undefined ? {} : { exitApproval: exitRecord.answer }),
    });

    if (outcome.kind === "ask") {
      return {
        plan,
        status: "waiting_human",
        detail: outcome.reasons.map(oneLine).join(" / "),
        outcome: { kind: "ask" },
        nextCommand: `fcktory do resume ${inline(plan.planId)}`,
        resumeAt: null,
      };
    }
    if (outcome.kind === "deliver") {
      const delivered = yield* isPlanDeliveredReadOnly(home, plan, outcome.facts.subjectSha);
      if (!delivered) {
        return {
          plan,
          status: "running",
          detail: "出口の処理が残っています",
          outcome: { kind: "deliver", delivered: false },
          nextCommand: `fcktory do resume ${inline(plan.planId)}`,
          resumeAt: null,
        };
      }
      return {
        plan,
        status: "completed",
        detail:
          plan.request.flow === "implement"
            ? `ブランチ fcktory/${inline(plan.runId)}`
            : plan.request.flow === "checks"
              ? `検査すべて合格（${(outcome.facts.commands ?? []).length} 件）`
              : "調査完了",
        outcome: { kind: "deliver", delivered: true },
        resumeAt: null,
      };
    }
    if (outcome.kind === "checks_failed") {
      return {
        plan,
        status: "checks_failed",
        detail: outcome.reasons.map(oneLine).join(" / "),
        outcome: { kind: "checks_failed" },
        resumeAt: null,
      };
    }
    if (outcome.kind === "empty" || outcome.kind === "discarded") {
      return {
        plan,
        status: "completed",
        detail: outcome.kind === "empty" ? "変更なし" : "破棄済み",
        outcome: { kind: outcome.kind },
        resumeAt: null,
      };
    }
    return {
      plan,
      status: "failed",
      detail: outcome.reasons.map(oneLine).join(" / "),
      outcome: { kind: outcome.kind },
      resumeAt: null,
    };
  });

const flowDisplayOf = (plan: DoPlanRecord): string => {
  const base =
    plan.request.flow === "implement" ? "実装" : plan.request.flow === "checks" ? "検査" : "調査";
  return plan.workflow === undefined ? base : `${base} / ${inline(plan.workflow.name)}`;
};

/** Read-only status of one plan or a list of recent plans; never creates or writes factory.db or trees.git. */
export const statusDoPlans = (options: {
  readonly home: string;
  readonly planId?: string;
}): Effect.Effect<
  { readonly text: string; readonly json: Readonly<Record<string, unknown>> },
  CliError.UserError
> =>
  Effect.gen(function* () {
    const home = resolve(options.home);
    const dbPath = dbPathOf(home);

    if (options.planId !== undefined) {
      const plan = yield* readDoPlan(home, options.planId);
      const ev = yield* evaluatePlanStatus(home, dbPath, plan);
      const lines = [
        `プラン ID: ${inline(plan.planId)}`,
        `Run ID: ${inline(plan.runId)}`,
        `状態: ${STATUS_LABEL[ev.status]}${ev.detail ? `（${ev.detail}）` : ""}`,
        `工程: ${flowDisplayOf(plan)} / 作成: ${oneLine(plan.createdAt)}`,
        `リポ: ${oneLine(plan.worktreeRoot)}`,
        `依頼: ${shortText(plan.request.request, 120)}`,
        ...(ev.nextCommand === undefined ? [] : [`次のコマンド: ${ev.nextCommand}`]),
      ];
      return {
        text: lines.join("\n"),
        json: {
          planId: plan.planId,
          runId: plan.runId,
          status: ev.status,
          statusLabel: STATUS_LABEL[ev.status],
          detail: ev.detail,
          ...(ev.outcome === undefined ? {} : { outcome: ev.outcome }),
          flow: plan.request.flow,
          ...(plan.workflow === undefined ? {} : { workflow: plan.workflow.name }),
          createdAt: plan.createdAt,
          worktreeRoot: plan.worktreeRoot,
          ...(ev.held === undefined ? {} : { held: ev.held }),
          ...(ev.resumeAt === null ? {} : { resumeAt: ev.resumeAt }),
          ...(ev.nextCommand === undefined ? {} : { nextCommand: ev.nextCommand }),
        },
      };
    }

    const plansDir = join(home, "plans");
    if (!existsSync(plansDir)) {
      return { text: "保存された plan はありません。", json: { plans: [] } };
    }
    const loadedPlans: Array<DoPlanRecord> = [];
    const unreadable: Array<{ readonly planId: string; readonly error: string }> = [];
    for (const entry of readdirSync(plansDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const res = yield* Effect.result(readDoPlan(home, entry.name));
      if (Result.isSuccess(res)) {
        loadedPlans.push(res.success);
      } else {
        unreadable.push({
          planId: entry.name,
          error: oneLine(res.failure.userMessage ?? res.failure.message),
        });
      }
    }
    loadedPlans.sort((a, b) =>
      a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0,
    );
    unreadable.sort((a, b) => (a.planId < b.planId ? -1 : a.planId > b.planId ? 1 : 0));
    const recent = loadedPlans.slice(0, STATUS_LIST_LIMIT);
    const shownUnreadable = unreadable.slice(0, STATUS_LIST_LIMIT);

    const items: Array<Readonly<Record<string, unknown>>> = [];
    const lines: Array<string> = [];
    for (const plan of recent) {
      const ev = yield* evaluatePlanStatus(home, dbPath, plan);
      const extra =
        ev.status === "suspended" && ev.held !== undefined
          ? `（${ev.held.parts.map((p) => formatResumeTime(p.resumeAt)).join(" / ")}）`
          : ev.outcome?.kind === "deliver" && ev.outcome.delivered === false
            ? `（${ev.detail}）`
            : "";
      lines.push(
        `${inline(plan.planId)} [${STATUS_LABEL[ev.status]}]${extra} (${flowDisplayOf(plan)}) ${shortText(plan.request.request)}`,
      );
      items.push({
        planId: plan.planId,
        runId: plan.runId,
        status: ev.status,
        statusLabel: STATUS_LABEL[ev.status],
        detail: ev.detail,
        ...(ev.outcome === undefined ? {} : { outcome: ev.outcome }),
        flow: plan.request.flow,
        ...(plan.workflow === undefined ? {} : { workflow: plan.workflow.name }),
        createdAt: plan.createdAt,
        worktreeRoot: plan.worktreeRoot,
        ...(ev.resumeAt === null ? {} : { resumeAt: ev.resumeAt }),
        ...(ev.nextCommand === undefined ? {} : { nextCommand: ev.nextCommand }),
      });
    }
    for (const bad of shownUnreadable) {
      lines.push(`${inline(bad.planId)} [読めない] ${bad.error}`);
    }

    return {
      text: lines.length === 0 ? "保存された plan はありません。" : lines.join("\n"),
      json: {
        plans: items,
        ...(shownUnreadable.length === 0 ? {} : { unreadable: shownUnreadable }),
      },
    };
  });
