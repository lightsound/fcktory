import { SqliteClient } from "@effect/sql-sqlite-node";
import { chmodSync, existsSync, lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Clock, Effect, Layer } from "effect";
import type { CliError } from "effect/cli";
import { Reactivity } from "effect/reactivity";
import { messageOf, refuse } from "../spec/spec-parts.ts";
import { assessTreeRisk } from "../gate/desk.ts";
import { createFocusDiffFile } from "../gate/diff.ts";
import type { DurableEvent, GateRiskReport } from "../schema/types.ts";
import { readRunEvents } from "../store/events.ts";
import { ReadSql } from "../store/sql.ts";
import { inline, oneLine } from "../surface/name.ts";
import { dependencyNewsOf } from "../tools/deps/news.ts";
import type { DependencyNews } from "../tools/deps/plan.ts";
import { TreeDiff, treeStoreLayer, type TreeChange } from "../tree/store.ts";
import { deliverDoBranch, type DoDeliveryResult } from "./deliver.ts";
import { expectedRunOf } from "./expected.ts";
import { readReportTail } from "./find-tests.ts";
import { evaluateDoOutcome, type DoOutcome } from "./outcome.ts";
import {
  readDoExit,
  readDoPlan,
  saveDoDelivered,
  saveDoExit,
  writeDoReportFile,
  type DoExitAnswer,
  type DoPlanRecord,
} from "./plan-store.ts";
import { renderDoReport } from "./report.ts";

/*
 * Orchestrates the `fcktory do` exit stage for a completed Run: reads the saved plan + read-only
 * event log, computes risk via unit 1's assessTreeRisk, records exit-level human decisions in the
 * plan directory (never mutating factory.db), delivers the branch when allowed, and saves report.md.
 */

const APPROVE_PREFIX_RE = /^[0-9a-f]{12,64}$/;
const SQLITE_BUSY = 5;
const EXIT_LOCK_POLL_MS = 50;
const DEFAULT_EXIT_LOCK_TIMEOUT_MS = 30_000;

const isSqliteBusy = (error: unknown): boolean => {
  const errcode = (error as { readonly errcode?: unknown } | null)?.errcode;
  return typeof errcode === "number" && (errcode & 0xff) === SQLITE_BUSY;
};

const tryExclusiveLock = (db: DatabaseSync): boolean => {
  try {
    db.exec("BEGIN EXCLUSIVE");
    return true;
  } catch (error) {
    if (isSqliteBusy(error)) return false;
    throw error;
  }
};

/**
 * Serializes exit read / decide / write / branch-delivery for one plan via an SQLite exclusive
 * lock (modeled after `src/sandbox/ai/home.ts#holdHome`): the OS drops the lock automatically if
 * the holder dies, so a stale `.exit.lock` file never blocks recovery.
 */
const withDoExitLock = <A>(
  home: string,
  planId: string,
  timeoutMs: number,
  body: Effect.Effect<A, CliError.UserError>,
): Effect.Effect<A, CliError.UserError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const planDir = join(home, "plans", planId);
      const lockFile = join(planDir, ".exit.lock");
      let locked = false;
      const db = yield* Effect.acquireRelease(
        Effect.try({
          try: () => {
            const dirStat = lstatSync(planDir);
            if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
              throw new Error(`${planDir} is not a real directory`);
            }
            if (existsSync(lockFile) && lstatSync(lockFile).isSymbolicLink()) {
              throw new Error(`${lockFile} must not be a symlink`);
            }
            const open = new DatabaseSync(lockFile, { timeout: 0 });
            chmodSync(lockFile, 0o600);
            return open;
          },
          catch: (error) => refuse(`出口の排他ロックを開けません: ${messageOf(error)}`, error),
        }),
        (open) =>
          Effect.sync(() => {
            if (locked) {
              try {
                open.exec("ROLLBACK");
              } catch {
                // Closing the handle releases the OS lock even if rollback fails.
              }
            }
            open.close();
          }),
      );
      const deadline = (yield* Clock.currentTimeMillis) + timeoutMs;
      for (;;) {
        const acquired = yield* Effect.try({
          try: () => tryExclusiveLock(db),
          catch: (error) =>
            refuse(`出口の排他ロックの取得に失敗しました: ${messageOf(error)}`, error),
        });
        if (acquired) {
          locked = true;
          break;
        }
        const left = deadline - (yield* Clock.currentTimeMillis);
        if (left <= 0) {
          return yield* refuse(
            `別の処理がプラン ${inline(planId)} の出口処理を実行中のため待てませんでした。まず \`fcktory do status ${inline(planId)}\` で状態を確認し、必要なら \`fcktory do resume ${inline(planId)}\` を実行してください`,
          );
        }
        yield* Effect.sleep(Math.min(EXIT_LOCK_POLL_MS, left));
      }
      return yield* body;
    }),
  );

export interface DoFinishResult {
  readonly planId: string;
  readonly runId: string;
  readonly outcome: DoOutcome;
  readonly delivery?: DoDeliveryResult;
  readonly reportPath: string;
  readonly report: string;
  readonly exitPath?: string;
  readonly diffPath?: string;
  readonly diffTruncated?: boolean;
}

export const readOnlySqlLayer = (filename: string) =>
  Layer.effect(
    ReadSql,
    Effect.gen(function* () {
      const read = yield* SqliteClient.make({ filename, readonly: true });
      yield* read.unsafe("PRAGMA busy_timeout = 5000");
      return read;
    }),
  ).pipe(Layer.provide(Reactivity.layer));

const readAllRunEvents = (
  dbPath: string,
  runId: string,
): Effect.Effect<ReadonlyArray<DurableEvent>, CliError.UserError> =>
  Effect.gen(function* () {
    if (!existsSync(dbPath)) {
      return yield* refuse(
        `Run のデータベースが見つかりません (${inline(dbPath)})。まだ実行が始まっていません`,
      );
    }
    const events: Array<DurableEvent> = [];
    for (let after = 0; ;) {
      const page = yield* readRunEvents(runId, after).pipe(
        Effect.mapError((err) => refuse(`Run のログを読めません: ${messageOf(err)}`, err)),
      );
      if (page.length === 0) break;
      events.push(...page);
      after = page.at(-1)!.seq;
    }
    return events;
  }).pipe(
    Effect.provide(readOnlySqlLayer(dbPath)),
    Effect.mapError((err) =>
      err._tag === "UserError"
        ? err
        : refuse(`Run のデータベースを開けません: ${messageOf(err)}`, err),
    ),
    Effect.catchDefect((defect) =>
      refuse(`Run のデータベースを開けません: ${messageOf(defect)}`, defect),
    ),
  );

/** What became of the dependencies in the last tree of a run of `plan`'s. */
export const dependencyNewsFor = (
  home: string,
  plan: Pick<DoPlanRecord, "spec" | "baseTreeSha">,
  lastTreeSha: string,
): Effect.Effect<DependencyNews> =>
  dependencyNewsOf({
    installs: plan.spec.dependencies,
    store: join(home, "state", "deps"),
    base: plan.baseTreeSha,
    tree: lastTreeSha,
  }).pipe(
    Effect.provide(
      treeStoreLayer({
        gitDir: join(home, "state", "control", "trees.git"),
        scratch: join(home, "state", "control", "scratch"),
      }),
    ),
    Effect.catch(() => Effect.succeed({ kind: "unknown" } as const)),
  );

/** Runs the idempotent exit pipeline for `planId`; callable directly by `do finish` and unit 6. */
export const finishDoPlan = (options: {
  readonly home: string;
  readonly planId: string;
  readonly approve?: string;
  readonly discard?: boolean;
  readonly comment?: string;
  readonly maxDiffBytes?: number;
  readonly writeDiff?: boolean;
  readonly rejectAlreadyAnswered?: boolean;
  readonly lockTimeoutMs?: number;
}): Effect.Effect<DoFinishResult, CliError.UserError> =>
  Effect.gen(function* () {
    const home = resolve(options.home);
    if (options.approve !== undefined && options.discard === true) {
      return yield* refuse("--approve と --discard は同時に指定できません");
    }
    if (
      options.comment !== undefined &&
      options.approve === undefined &&
      options.discard !== true
    ) {
      return yield* refuse("--comment は --approve または --discard と一緒に指定してください");
    }
    const approvePrefix = options.approve?.toLowerCase();
    if (approvePrefix !== undefined && !APPROVE_PREFIX_RE.test(approvePrefix)) {
      return yield* refuse(
        "--approve には対象の木（または報告）の SHA の先頭 12 桁以上の 16 進数を指定してください",
      );
    }

    const plan = yield* readDoPlan(home, options.planId);
    const control = join(home, "state", "control");
    const dbPath = join(control, "factory.db");
    const treesDir = join(control, "trees.git");
    const scratchDir = join(control, "scratch");

    return yield* withDoExitLock(
      home,
      plan.planId,
      options.lockTimeoutMs ?? DEFAULT_EXIT_LOCK_TIMEOUT_MS,
      Effect.gen(function* () {
        const log = yield* readAllRunEvents(dbPath, plan.runId);
        if (log.length === 0) {
          return yield* refuse(
            `Run ${inline(plan.runId)} のイベントが見つかりません（まだ実行されていません）`,
          );
        }

        const { validated, expected } = yield* expectedRunOf(home, plan, log);
        // Preliminary pass (without risk) to discover lastTreeSha & report URIs first.
        const probe = evaluateDoOutcome({ plan, expected, log });
        const reportTails = new Map<string, string>();
        for (const c of probe.facts.commands ?? []) {
          if (c.status !== "passed" && c.reportUri !== undefined) {
            const tail = readReportTail(c.reportUri);
            if (tail !== undefined) reportTails.set(c.reportUri, tail);
          }
        }
        let risk: GateRiskReport | undefined;
        let assessedChanges: ReadonlyArray<TreeChange> | undefined;
        let dependencies: DependencyNews | undefined;
        if (
          plan.request.flow === "implement" &&
          probe.facts.lastTreeSha !== plan.baseTreeSha &&
          existsSync(treesDir)
        ) {
          const assessed = yield* Effect.gen(function* () {
            const diff = yield* TreeDiff;
            return yield* assessTreeRisk(
              diff,
              plan.baseTreeSha,
              probe.facts.lastTreeSha,
              validated.policy.protectedPaths ?? [],
            );
          }).pipe(
            Effect.provide(treeStoreLayer({ gitDir: treesDir, scratch: scratchDir })),
            Effect.mapError((err) =>
              refuse(
                `変更ファイルと危険度の計算に失敗しました: ${oneLine("reason" in err ? err.reason : err.message)}`,
                err,
              ),
            ),
          );
          risk = assessed.risk;
          assessedChanges = assessed.changes;
          dependencies = yield* dependencyNewsFor(home, plan, probe.facts.lastTreeSha);
        }

        let exitRecord = yield* readDoExit(home, plan.planId);
        if (exitRecord !== undefined && exitRecord.runId !== plan.runId) {
          return yield* refuse("出口の記録の runId が plan と一致しません");
        }

        const withoutNewAnswer = evaluateDoOutcome({
          plan,
          expected,
          log,
          ...(risk === undefined ? {} : { risk }),
          ...(dependencies === undefined ? {} : { dependencies }),
          ...(exitRecord?.answer === undefined ? {} : { exitApproval: exitRecord.answer }),
          ...(reportTails.size === 0 ? {} : { reportTails }),
        });

        let exitPath: string | undefined;
        if (approvePrefix !== undefined || options.discard === true) {
          const targetDecision: "approve" | "discard" =
            approvePrefix !== undefined ? "approve" : "discard";
          const subjectSha = withoutNewAnswer.facts.subjectSha;

          if (withoutNewAnswer.kind === "failed" || withoutNewAnswer.kind === "stopped") {
            return yield* refuse(
              `この Run は ${withoutNewAnswer.kind} のため出口で回答できません: ${withoutNewAnswer.reasons.map(oneLine).join(" / ")}`,
            );
          }
          if (exitRecord?.answer !== undefined) {
            if (exitRecord.answer.decision !== targetDecision) {
              return yield* refuse(
                `すでに回答済みです（別の回答 ${exitRecord.answer.decision} が記録されています）。\`fcktory do status ${inline(plan.planId)}\` で状態を確認してください`,
              );
            }
            if (options.rejectAlreadyAnswered === true) {
              return yield* refuse(
                `すでに回答済みです（記録された回答: ${exitRecord.answer.decision}）。\`fcktory do status ${inline(plan.planId)}\` で確かめ、出口の処理が残っていれば \`fcktory do resume ${inline(plan.planId)}\` を実行してください`,
              );
            }
          }
          if (approvePrefix !== undefined) {
            if (exitRecord !== undefined && exitRecord.subjectSha !== subjectSha) {
              return yield* refuse("記録された確認対象と現在の結果が一致しません");
            }
            if (!subjectSha.startsWith(approvePrefix)) {
              return yield* refuse(
                `指定された SHA (${inline(approvePrefix)}) が対象 (${subjectSha.slice(0, 12)}) と一致しません`,
              );
            }
          }
          if (exitRecord?.answer === undefined) {
            if (withoutNewAnswer.kind !== "ask") {
              if (
                withoutNewAnswer.facts.human?.approvedFinal === true ||
                withoutNewAnswer.facts.human?.port === "discard"
              ) {
                return yield* refuse(
                  `すでに回答済みです（現在の状態: ${withoutNewAnswer.kind}）。\`fcktory do status ${inline(plan.planId)}\` で状態を確認してください`,
                );
              }
              return yield* refuse(
                `この Run は出口での確認待ち（ask）ではありません（現在の状態: ${withoutNewAnswer.kind}）。\`fcktory do status ${inline(plan.planId)}\` で状態を確認してください`,
              );
            }
            const now = new Date().toISOString();
            const answer: DoExitAnswer = {
              decision: targetDecision,
              subjectSha,
              policyDigest: expected.policyDigest,
              ...(options.comment === undefined ? {} : { comment: options.comment }),
              answeredAt: now,
            };
            exitRecord = {
              version: 1,
              planId: plan.planId,
              runId: plan.runId,
              subjectSha,
              policyDigest: expected.policyDigest,
              reasons: exitRecord?.reasons ?? withoutNewAnswer.reasons,
              askedAt: exitRecord?.askedAt ?? now,
              answer,
            };
            exitPath = yield* saveDoExit(home, exitRecord);
          }
        }

        const outcome = evaluateDoOutcome({
          plan,
          expected,
          log,
          ...(risk === undefined ? {} : { risk }),
          ...(dependencies === undefined ? {} : { dependencies }),
          ...(exitRecord?.answer === undefined ? {} : { exitApproval: exitRecord.answer }),
          ...(reportTails.size === 0 ? {} : { reportTails }),
        });

        let diffFile: { readonly path: string; readonly truncated: boolean } | undefined;
        if (outcome.kind === "ask") {
          exitPath = yield* saveDoExit(home, {
            version: 1,
            planId: plan.planId,
            runId: plan.runId,
            subjectSha: outcome.facts.subjectSha,
            policyDigest: outcome.facts.policyDigest,
            reasons: outcome.reasons,
            askedAt: exitRecord?.askedAt ?? new Date().toISOString(),
            ...(exitRecord?.answer === undefined ? {} : { answer: exitRecord.answer }),
          });
        }
        const hasChangedFiles =
          plan.request.flow === "implement" &&
          outcome.facts.lastTreeSha !== plan.baseTreeSha &&
          (assessedChanges === undefined || assessedChanges.length > 0);
        if (
          (outcome.kind === "ask" || options.writeDiff === true) &&
          hasChangedFiles &&
          existsSync(treesDir)
        ) {
          const planDir = join(home, "plans", plan.planId);
          const written = yield* Effect.gen(function* () {
            const diff = yield* TreeDiff;
            return yield* createFocusDiffFile({
              diff,
              reportsDir: planDir,
              baseTreeSha: plan.baseTreeSha,
              sourceTreeSha: outcome.facts.lastTreeSha,
              ...(assessedChanges === undefined ? {} : { focusChanges: assessedChanges }),
              ...(options.maxDiffBytes === undefined ? {} : { maxBytes: options.maxDiffBytes }),
            });
          }).pipe(
            Effect.provide(treeStoreLayer({ gitDir: treesDir, scratch: scratchDir })),
            Effect.mapError((err) =>
              refuse(
                `差分ファイルの書き出しに失敗しました: ${oneLine("reason" in err ? err.reason : err.message)}`,
                err,
              ),
            ),
          );
          diffFile = { path: written.filePath, truncated: written.truncated };
        }

        let delivery: DoDeliveryResult | undefined;
        if (outcome.kind === "deliver" && plan.request.flow === "implement") {
          delivery = yield* deliverDoBranch({
            worktreeRoot: plan.worktreeRoot,
            treesDir,
            runId: plan.runId,
            baseCommitSha: plan.baseCommitSha,
            baseTreeSha: plan.baseTreeSha,
            treeSha: outcome.facts.lastTreeSha,
            endedAtMs: outcome.facts.endedAt,
            ...(outcome.facts.summary === undefined ? {} : { summary: outcome.facts.summary }),
          });
        }

        const report = renderDoReport({
          plan,
          outcome,
          ...(delivery === undefined ? {} : { delivery }),
          ...(diffFile === undefined ? {} : { diffFile }),
        });
        const reportPath = yield* writeDoReportFile(home, plan.planId, report);
        if (outcome.kind === "deliver") {
          yield* saveDoDelivered(home, {
            version: 1,
            planId: plan.planId,
            runId: plan.runId,
            flow: plan.request.flow,
            subjectSha: outcome.facts.subjectSha,
            deliveredAt: new Date().toISOString(),
            ...(delivery === undefined
              ? {}
              : { branch: delivery.branch, commitSha: delivery.commitSha }),
            reportPath,
          });
        }

        return {
          planId: plan.planId,
          runId: plan.runId,
          outcome,
          ...(delivery === undefined ? {} : { delivery }),
          reportPath,
          report,
          ...(exitPath === undefined ? {} : { exitPath }),
          ...(diffFile === undefined
            ? {}
            : { diffPath: diffFile.path, diffTruncated: diffFile.truncated }),
        };
      }),
    );
  });
