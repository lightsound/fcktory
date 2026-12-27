import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { captureDoBase } from "../../src/do/base.ts";
import { prepareDoStateDirs } from "../../src/do/home.ts";
import { saveDoPlan, specSha256Of, type DoPlanRecord } from "../../src/do/plan-store.ts";
import type { DoRequest } from "../../src/do/request.ts";
import { mergeDoSettings, type RepoSettings } from "../../src/do/settings.ts";
import { buildDoSpec, validateDoSpec } from "../../src/do/spec.ts";
import { drive } from "../../src/engine/drive.ts";
import {
  AiExecutor,
  BrokerHost,
  GateDesk,
  MapSource,
  ReviewedFiles,
  Secrets,
  Shipper,
  ToolRunner,
} from "../../src/engine/services.ts";
import { startRun } from "../../src/engine/start.ts";
import type { ReviewV1 } from "../../src/ir/findings.ts";
import { append, bellsLayer } from "../../src/store/events.ts";
import { layer as storeLayer } from "../../src/store/sql.ts";
import { TreeStore, treeStoreLayer } from "../../src/tree/store.ts";
import { ENV } from "./hand-log.ts";

/** A saved plan, and its run as far as `run` says, by the real engine with stand-ins for the AIs. */

export const git = (cwd: string, args: ReadonlyArray<string>): string =>
  execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      HOME: "/nonexistent",
    },
  });

export const initRepo = (dir: string) => {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "Owner"]);
  git(dir, ["config", "user.email", "owner@example.com"]);
  writeFileSync(join(dir, "a.ts"), "export const x = 1;\n");
  writeFileSync(join(dir, "secret.env"), "TOKEN=old\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "init"]);
};

const CLEAN_REVIEW: ReviewV1 = { findings: [], cleared: [], prior: [] };

export const createPlanFixture = async (options: {
  readonly root: string;
  readonly home?: string;
  readonly repo?: string;
  readonly planId: string;
  readonly createdAt?: string;
  readonly flow?: "implement" | "investigate";
  readonly askBeforeStart?: boolean;
  readonly repoSettings?: RepoSettings;
  readonly run?: {
    readonly editWorktree?: (workDir: string) => void;
    readonly judgeReply?:
      | { readonly port: "skip" | "ask"; readonly reason: string }
      | { readonly failed: "timeout" };
    readonly implFail?: boolean;
    readonly implFailDetail?: string;
    readonly suspendAt?: number;
    readonly emptyGateDiffUri?: string;
    /** While the AI that implements is at it. */
    readonly meanwhile?: () => Promise<unknown>;
  };
}) => {
  const repo = options.repo ?? join(options.root, "repo");
  const home = options.home ?? join(options.root, "home");
  if (!existsSync(join(repo, ".git"))) initRepo(repo);

  const platform = "mac" as const;
  const stateDirs = await Effect.runPromise(prepareDoStateDirs({ home, platform, repoRoot: repo }));
  const base = await Effect.runPromise(
    captureDoBase({
      worktreeRoot: repo,
      treesDir: stateDirs.dirs.trees,
      pinRef: `refs/fcktory/plans/${options.planId}/base`,
    }),
  );

  const flow = options.flow ?? "implement";
  const request: DoRequest = {
    request: flow === "implement" ? "a.ts を更新してほしい" : "x の定義場所を調べてほしい",
    flow,
    flowReason: flow === "implement" ? "実装のため" : "調査のため",
    criteria: flow === "implement" ? ["a.ts が更新されている"] : ["ファイルと行番号が分かる"],
    start: { ask: options.askBeforeStart ?? false, reason: "確認の判断" },
  };
  const { settings } = await Effect.runPromise(
    mergeDoSettings({
      repo: options.repoSettings ?? {
        visibility: "private",
        confirm: { finish: "auto" },
        agents: { review: [] },
      },
    }),
  );
  const spec = buildDoSpec(settings, request, base.baseTreeSha);
  const validated = await Effect.runPromise(validateDoSpec(spec));
  const runId = `run-${options.planId}`;

  const plan: DoPlanRecord = {
    version: 1,
    planId: options.planId,
    createdAt: options.createdAt ?? "2026-12-26T00:00:00.000Z",
    request,
    settings,
    spec,
    worktreeRoot: repo,
    repoRoot: repo,
    baseCommitSha: base.baseCommitSha,
    baseTreeSha: base.baseTreeSha,
    runId,
    summary: "summary",
    askBeforeStart: options.askBeforeStart ?? false,
    specSha256: specSha256Of(spec),
  };
  await Effect.runPromise(saveDoPlan(home, plan));

  let nextTreeSha = base.baseTreeSha;
  if (options.run !== undefined) {
    if (flow === "implement" && options.run.editWorktree !== undefined) {
      const workDir = join(stateDirs.dirs.scratch, `edit-${options.planId}`);
      nextTreeSha = await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* TreeStore;
          yield* store.materialize(base.baseTreeSha, workDir);
          options.run!.editWorktree!(workDir);
          return yield* store.snapshot(workDir, base.baseTreeSha);
        }).pipe(
          Effect.provide(
            treeStoreLayer({ gitDir: stateDirs.dirs.trees, scratch: stateDirs.dirs.scratch }),
          ),
        ),
      );
    }

    const dbLayer = Layer.merge(storeLayer(stateDirs.dirs.db), bellsLayer);
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* startRun({
          runId,
          graph: validated.graph,
          cast: validated.cast,
          policy: validated.policy,
          instructions: validated.instructions,
          ...(validated.review === undefined ? {} : { review: validated.review }),
          quota: validated.quota,
          mode: "simulate",
          env: { ...ENV, baseTreeSha: base.baseTreeSha },
        });

        if (options.run!.suspendAt !== undefined) {
          yield* Effect.orDie(
            append(runId, [
              {
                type: "run.held",
                scope: [],
                data: {
                  mode: "suspended",
                  parts: [
                    {
                      nodeId: flow === "implement" ? "impl" : "investigate",
                      scope: [],
                      vendor: "anthropic",
                      model: "claude-sonnet-5-6",
                      why: "quota_exhausted",
                      resumeAt: options.run!.suspendAt,
                    },
                  ],
                },
              },
            ]),
          );
          return;
        }

        const parts = Layer.mergeAll(
          Layer.succeed(AiExecutor, {
            run: (aiReq) =>
              Effect.gen(function* () {
                if (options.run!.implFail && aiReq.node.id === "impl") {
                  return {
                    _tag: "failed" as const,
                    failure: "crash" as const,
                    detail: options.run!.implFailDetail ?? "fake crash",
                    tokens: 1,
                    costUsd: 0,
                  };
                }
                if (
                  aiReq.node.id === "judge" &&
                  options.run!.judgeReply &&
                  "failed" in options.run!.judgeReply
                ) {
                  return {
                    _tag: "failed" as const,
                    failure: options.run!.judgeReply.failed,
                    detail: "judge timeout",
                    tokens: 1,
                    costUsd: 0,
                  };
                }
                const { seal } = yield* Effect.promise(
                  () => import("../../src/store/executions.ts"),
                );
                if (aiReq.node.id === "impl") {
                  yield* Effect.promise(async () => options.run!.meanwhile?.());
                  yield* Effect.orDie(
                    seal(aiReq.execId, "done", { summary: "a.ts の値を更新しました" }),
                  );
                  return {
                    _tag: "submitted" as const,
                    treeSha: nextTreeSha,
                    tokens: 1,
                    costUsd: 0,
                  };
                }
                if (aiReq.node.id === "investigate") {
                  yield* Effect.orDie(
                    seal(aiReq.execId, "done", {
                      report: "調査本文: x は a.ts の 1 行目で export されています。",
                      sources: [{ path: "a.ts", lines: "1", why: "export const x = 1" }],
                    }),
                  );
                  return {
                    _tag: "submitted" as const,
                    treeSha: aiReq.inputTreeSha,
                    tokens: 1,
                    costUsd: 0,
                  };
                }
                if (aiReq.node.id === "check") {
                  yield* Effect.orDie(
                    seal(aiReq.execId, "approved", { note: "根拠の行番号を確認済み" }),
                  );
                  return {
                    _tag: "submitted" as const,
                    treeSha: aiReq.inputTreeSha,
                    tokens: 1,
                    costUsd: 0,
                  };
                }
                if (aiReq.node.id.startsWith("review_")) {
                  yield* Effect.orDie(seal(aiReq.execId, "approved", CLEAN_REVIEW));
                  return {
                    _tag: "submitted" as const,
                    treeSha: aiReq.inputTreeSha,
                    tokens: 1,
                    costUsd: 0,
                  };
                }
                if (aiReq.node.id === "judge") {
                  const jr =
                    options.run!.judgeReply && !("failed" in options.run!.judgeReply)
                      ? options.run!.judgeReply
                      : { port: "skip" as const, reason: "軽微な変更で問題なし" };
                  yield* Effect.orDie(seal(aiReq.execId, jr.port, { reason: jr.reason }));
                  return {
                    _tag: "submitted" as const,
                    treeSha: aiReq.inputTreeSha,
                    tokens: 1,
                    costUsd: 0,
                  };
                }
                return yield* Effect.die(`unexpected node ${aiReq.node.id}`);
              }).pipe(Effect.provide(dbLayer), Effect.orDie),
            seal: () => Effect.die("unexpected seal"),
          }),
          Layer.succeed(ToolRunner, {
            fingerprint: Effect.succeed({
              toolchainDigest: ENV.toolchainDigest,
              depsDigest: ENV.depsDigest,
            }),
            check: () => Effect.succeed({ _tag: "exited" as const, port: "pass" }),
          }),
          Layer.succeed(GateDesk, {
            ...(options.run!.emptyGateDiffUri === undefined
              ? {}
              : {
                  prepare: (gateReq) =>
                    Effect.succeed({
                      risk: {
                        tier: "tier0" as const,
                        reasons: ["no file changes"],
                        changedPaths: [],
                        deletedPaths: [],
                        protectedHits: [],
                      },
                      diffArtifact: {
                        artifactId: "diff-empty",
                        kind: "git_diff" as const,
                        title: "Diff from base",
                        mimeType: "text/x-diff",
                        byteSize: 0,
                        sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                        uri: options.run!.emptyGateDiffUri!,
                        subjectTreeSha: gateReq.sourceTreeSha,
                        summary80: "ベースからの差分: 変更なし",
                      },
                    }),
                }),
            present: () => Effect.void,
            look: () =>
              Effect.succeed({
                risk: {
                  tier: "tier0",
                  reasons: ["small"],
                  changedPaths: ["a.ts"],
                  deletedPaths: [],
                  protectedHits: [],
                },
                diff: { text: "", isCut: false },
              }),
          }),
          Layer.succeed(ReviewedFiles, { read: () => Effect.succeed(new Map()) }),
          Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
          Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
          Layer.succeed(BrokerHost, {
            open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
          }),
          Layer.succeed(Secrets, { capability: (id) => Effect.succeed(`cap-${id}`) }),
        );

        yield* drive(runId, "simulate").pipe(Effect.provide(parts));
      }).pipe(Effect.provide(dbLayer)),
    );
  }

  return { repo, home, plan, nextTreeSha, dbPath: stateDirs.dirs.db };
};
