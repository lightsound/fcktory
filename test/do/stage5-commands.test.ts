import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Layer, Result } from "effect";
import { describe, expect, it } from "vitest";
import { diffRecipes, renderWorkflowMermaid, renderWorkflowSteps } from "../../src/cli/do-flow.ts";
import { prepareMachine } from "../../src/run/machine.ts";
import {
  ai,
  check,
  command,
  implement,
  investigate,
  review,
  rounds,
  testFirst,
  tests,
  workflow,
  type Recipe,
} from "../../src/do/kit.ts";
import { CommandProber, probeWorkflowCommands } from "../../src/do/find-tests.ts";
import { checkGraphPaths, checkPaths, PathsChecker } from "../../src/do/paths/check.ts";
import { evaluateDoOutcome } from "../../src/do/outcome.ts";
import { readDoPlan, specSha256Of } from "../../src/do/plan-store.ts";
import {
  BUILT_IN,
  decodeRecipe,
  numberWorkflowSteps,
  recipeDigest,
  recipeProblems,
  recipeWarnings,
} from "../../src/do/recipe.ts";
import { renderDoReport } from "../../src/do/report.ts";
import { decodeDoPlanRequest, decodeDoRequest, type DoRequest } from "../../src/do/request.ts";
import {
  DoChecksFailed,
  DoRunFailed,
  resumeDoPlan,
  startDoPlan,
  statusDoPlans,
} from "../../src/do/run.ts";
import {
  mergeDoSettings,
  type LoadedDoSettings,
  type OverrideSettings,
  type RepoSettings,
} from "../../src/do/settings.ts";
import { buildDoSpec, validateDoSpec } from "../../src/do/spec.ts";
import { buildDoSummary } from "../../src/do/summary.ts";
import { buildDoInstructions } from "../../src/do/words.ts";
import { drive } from "../../src/engine/drive.ts";
import { policyDigestOf } from "../../src/engine/plan.ts";
import {
  AiExecutor,
  BrokerHost,
  GateDesk,
  MapSource,
  PartDefect,
  ReviewedFiles,
  Secrets,
  Shipper,
  ToolRunner,
  type AiInput,
} from "../../src/engine/services.ts";
import { startRun } from "../../src/engine/start.ts";
import { compileGraph, seq, step } from "../../src/ir/dsl.ts";
import type { ReviewV1 } from "../../src/ir/findings.ts";
import type { DurableEvent, GateRiskReport } from "../../src/schema/types.ts";
import { append, readRunEvents } from "../../src/store/events.ts";
import { seal } from "../../src/store/executions.ts";
import { asMac } from "../support/as-mac.ts";
import { ENV } from "../support/hand-log.ts";
import { type Store, withStore } from "../support/harness.ts";
import { invokeCli } from "../support/invoke-cli.ts";

const BASE_TREE = "1".repeat(40);
const BASE_COMMIT = "2".repeat(40);
const CLEAN_REVIEW: ReviewV1 = { findings: [], cleared: [], prior: [] };
const LOW_RISK: GateRiskReport = {
  tier: "tier0",
  reasons: ["small change"],
  changedPaths: ["a.ts"],
  deletedPaths: [],
  protectedHits: [],
};

const IMPL_REQ: DoRequest = {
  request: "ボタンの色を修正してほしい",
  flow: "implement",
  flowReason: "UI の軽微な修正のため",
  criteria: ["ボタンが青になる"],
  start: { ask: false, reason: "軽微な変更のため" },
};

const INV_REQ: DoRequest = {
  request: "設定の読み込み箇所を調べて",
  flow: "investigate",
  flowReason: "調査のため",
  criteria: ["該当ファイルが分かる"],
  start: { ask: false, reason: "読み取りのみ" },
};

const CHECKS_REQ: DoRequest = {
  request: "lint とテストを動かして",
  flow: "checks",
  flowReason: "検査だけ実行",
  criteria: [],
  start: { ask: false, reason: "検査のみ" },
};

const initGitRepo = (dir: string) => {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "index.mjs"), "export const x = 1;\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
};

const withTempDir = async <A>(fn: (dir: string) => Promise<A>): Promise<A> => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fck-s5b-")));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const settingsWith = (repo?: RepoSettings, override?: OverrideSettings) =>
  Effect.runSync(
    mergeDoSettings({
      ...(repo === undefined ? {} : { repo }),
      ...(override === undefined ? {} : { override }),
    }),
  );

const LINT_CMD = command({
  id: "lint",
  label: "Lint 検査",
  run: ["node", "scripts/lint.mjs"],
});

const TSC_CMD = command({
  id: "typecheck",
  label: "型チェック",
  run: ["node", "scripts/tsc.mjs"],
  minutes: 10,
  failCodes: [1, 2],
});

const IMPL_WITH_LINT: Recipe = workflow({
  name: "impl-with-lint",
  kind: "implement",
  description: "実装の後に lint を通す工程",
  steps: [rounds([implement(), LINT_CMD, tests(), review()])],
});

const CHECKS_THREE: Recipe = workflow({
  name: "three-checks",
  kind: "checks",
  description: "3 つのコマンドを順に実行する検査工程",
  steps: [
    LINT_CMD,
    TSC_CMD,
    command({ id: "fmt", label: "書式検査", run: ["node", "scripts/fmt.mjs"] }),
  ],
});

const FAST_PATHS = Layer.succeed(PathsChecker, {
  check: () => Effect.succeed({ status: "ok", states: 10, merged: 5, seconds: 0.01 }),
});

describe("stage 5 ②: command step kit, schema, validation, and built-in checks", () => {
  it("keeps no-command implement/investigate recipe JSON, digest, and spec SHA identical", () => {
    const { settings } = settingsWith({
      tests: [{ id: "unit", command: ["node", "--test", "a.test.mjs"] }],
    });
    const implSpec1 = buildDoSpec(settings, IMPL_REQ, BASE_TREE);
    const implSpec2 = buildDoSpec(settings, IMPL_REQ, BASE_TREE, BUILT_IN.implement);
    expect(specSha256Of(implSpec1)).toBe(specSha256Of(implSpec2));
    expect(JSON.stringify(implSpec1)).toBe(JSON.stringify(implSpec2));
    expect(implSpec1.instructions.test_author).not.toContain("自動で走るコマンド検査");
    expect(implSpec1.instructions.impl).not.toContain("この工程の手順");

    const invSpec1 = buildDoSpec(settings, INV_REQ, BASE_TREE);
    const invSpec2 = buildDoSpec(settings, INV_REQ, BASE_TREE, BUILT_IN.investigate);
    expect(specSha256Of(invSpec1)).toBe(specSha256Of(invSpec2));
    expect(recipeDigest(BUILT_IN.implement)).toBe(
      recipeDigest(
        workflow({
          name: "implement",
          kind: "implement",
          description: BUILT_IN.implement.description,
          steps: [testFirst(), rounds([implement(), tests(), review()])],
        }),
      ),
    );
  });

  it("validates failCodes [1, 2], id uniqueness with ai, placement rules, and checks restrictions", () => {
    // Valid command with failCodes [1, 2] and minutes 10
    const okRecipe = workflow({
      name: "ok-cmd",
      kind: "implement",
      description: "コマンドあり",
      steps: [rounds([implement(), TSC_CMD, tests(), review()])],
    });
    expect(recipeProblems(okRecipe)).toEqual([]);
    const decodedOk = Effect.runSync(decodeRecipe(okRecipe));
    expect(decodedOk).toEqual(okRecipe);

    // Valid command in investigate after investigate
    const okInv = workflow({
      name: "inv-cmd",
      kind: "investigate",
      description: "調査の後にコマンド",
      steps: [rounds([investigate(), LINT_CMD, check()])],
    });
    expect(recipeProblems(okInv)).toEqual([]);

    // Invalid failCodes: duplicate, 0, 256, empty
    for (const badCodes of [[1, 1], [0], [256], []]) {
      const bad = workflow({
        name: "bad-fc",
        kind: "implement",
        description: "不正な failCodes",
        steps: [
          rounds([
            implement(),
            command({ id: "lint", label: "Lint", run: ["node", "-v"], failCodes: badCodes }),
          ]),
        ],
      });
      const res = Effect.runSync(Effect.result(decodeRecipe(bad)));
      expect(Result.isFailure(res), `failCodes=${JSON.stringify(badCodes)}`).toBe(true);
    }

    // Duplicate id between ai and command
    const dupAiCmd = workflow({
      name: "dup-id",
      kind: "implement",
      description: "id 重複",
      steps: [
        rounds([
          implement(),
          ai({ id: "lint", label: "AI lint", instructions: "確認する", access: "read" }),
          LINT_CMD,
        ]),
      ],
    });
    expect(Result.isFailure(Effect.runSync(Effect.result(decodeRecipe(dupAiCmd))))).toBe(true);
    expect(recipeProblems(dupAiCmd).some((p) => p.includes("lint"))).toBe(true);

    // Command placed before write step
    const beforeWrite = workflow({
      name: "before-write",
      kind: "implement",
      description: "write より前",
      steps: [
        rounds([
          implement(),
          LINT_CMD,
          ai({ id: "docs", label: "文書更新", instructions: "更新する", access: "write" }),
        ]),
      ],
    });
    expect(recipeProblems(beforeWrite).length).toBeGreaterThan(0);

    // Command placed before implement
    const beforeImpl = workflow({
      name: "before-impl",
      kind: "implement",
      description: "implement より前",
      steps: [rounds([LINT_CMD, implement()])],
    });
    expect(recipeProblems(beforeImpl).length).toBeGreaterThan(0);

    // Command placed before investigate
    const beforeInv = workflow({
      name: "before-inv",
      kind: "investigate",
      description: "investigate より前",
      steps: [rounds([LINT_CMD, investigate(), check()])],
    });
    expect(recipeProblems(beforeInv).length).toBeGreaterThan(0);

    // checks with ai, rounds, judge, testFirst, or empty steps
    const checksWithAi = workflow({
      name: "bad-checks-ai",
      kind: "checks",
      description: "checks に ai",
      steps: [LINT_CMD, ai({ id: "x", label: "X", instructions: "読む", access: "read" })],
    });
    expect(recipeProblems(checksWithAi).length).toBeGreaterThan(0);

    const checksWithRounds = workflow({
      name: "bad-checks-rounds",
      kind: "checks",
      description: "checks に rounds",
      steps: [rounds([LINT_CMD])],
    });
    expect(recipeProblems(checksWithRounds).length).toBeGreaterThan(0);

    const checksWithJudge = workflow({
      name: "bad-checks-judge",
      kind: "checks",
      description: "checks に judge",
      steps: [LINT_CMD],
      judge: { prompt: { mode: "add", text: "追加" } },
    });
    expect(recipeProblems(checksWithJudge).length).toBeGreaterThan(0);

    const checksWithTestFirst = workflow({
      name: "bad-checks-tf",
      kind: "checks",
      description: "checks に testFirst",
      steps: [testFirst(), LINT_CMD],
    });
    expect(recipeProblems(checksWithTestFirst).length).toBeGreaterThan(0);

    // Reserved built-in name "checks"
    const reservedChecks = workflow({
      name: "checks",
      kind: "checks",
      description: "予約名",
      steps: [tests()],
    });
    expect(Result.isFailure(Effect.runSync(Effect.result(decodeRecipe(reservedChecks))))).toBe(
      true,
    );
    expect(BUILT_IN.checks.kind).toBe("checks");
    expect(BUILT_IN.checks.description).toBe(
      "AI を使わず、リポのテストとリポ設定の検査（checks）だけを動かして結果を報告する内蔵の検査工程",
    );
    expect(recipeProblems(BUILT_IN.checks)).toEqual([]);
  });

  it("updates recipeWarnings when implement omits tests() but has command steps", () => {
    const withTwoCmds = workflow({
      name: "impl-cmds-only",
      kind: "implement",
      description: "コマンドのみ",
      steps: [testFirst(), rounds([implement(), LINT_CMD, TSC_CMD, review()])],
    });
    expect(recipeWarnings(withTwoCmds)).toEqual([
      "リポの設定のテスト（tests）は含まれていません（コマンドの検査は 2 個）",
    ]);

    const noTestsNoCmds = workflow({
      name: "impl-no-tests",
      kind: "implement",
      description: "テストなし",
      steps: [testFirst(), rounds([implement(), review()])],
    });
    expect(recipeWarnings(noTestsNoCmds)).toEqual([
      "この工程にはテスト（tests）が含まれていません。",
    ]);
  });

  it("refuses checkId collision between repo settings.tests and command step cmd_<id>", () => {
    const { settings } = settingsWith({
      tests: [{ id: "cmd_lint", command: ["node", "--test", "a.test.mjs"] }],
    });
    expect(() => buildDoSpec(settings, IMPL_REQ, BASE_TREE, IMPL_WITH_LINT)).toThrow(/cmd_lint/);
  });

  it("includes command steps in instructions, numbering, Mermaid diagram, step list, diff, and summary", () => {
    const { settings, sources } = settingsWith({
      tests: [{ id: "unit", command: ["node", "--test", "a.test.mjs"] }],
    });
    const recipe = workflow({
      name: "impl-lint-tf",
      kind: "implement",
      description: "lint 付き実装",
      steps: [testFirst(), rounds([implement(), LINT_CMD, tests(), review()])],
    });

    const instructions = buildDoInstructions(settings, IMPL_REQ, {
      hasReview: true,
      hasVerify: true,
      hasTestFirst: true,
      recipe,
    });
    expect(instructions.impl).toContain("この工程の手順");
    expect(instructions.impl).toContain("Lint 検査");
    expect(instructions.impl).toContain("node scripts/lint.mjs");
    expect(instructions.test_author).toContain("自動で走るテストコマンド");
    expect(instructions.test_author).toContain("Lint 検査");
    expect(instructions.test_author).toContain("node scripts/lint.mjs");

    const numbered = numberWorkflowSteps(recipe, {
      testFirstActive: true,
      hasTests: true,
      hasReview: true,
      finish: "auto",
    });
    expect(numbered.some((s) => s.kind === "command" && s.raw.id === "lint")).toBe(true);

    const diagram = renderWorkflowMermaid(recipe, settings);
    expect(diagram).toContain("Lint 検査");
    expect(diagram).toContain("node scripts/lint.mjs");

    const stepsText = renderWorkflowSteps(recipe, settings, sources);
    expect(stepsText).toContain("Lint 検査");
    expect(stepsText).toContain("node scripts/lint.mjs");

    const diff = diffRecipes(BUILT_IN.implement, recipe, settings);
    expect(diff.added.some((a) => a.includes("Lint 検査"))).toBe(true);
    expect(diff.summary).toContain("node scripts/lint.mjs");

    const loaded: LoadedDoSettings = {
      home: "/tmp/h",
      repoRoot: "/tmp/r",
      worktreeRoot: "/tmp/r",
      files: {
        global: { path: "/tmp/h/settings.json", exists: false },
        repo: { path: "/tmp/h/repos/r.json", exists: false },
      },
      repoSnapshot: { exists: false },
      settings,
      sources,
    };
    const summary = buildDoSummary({
      loaded,
      request: IMPL_REQ,
      warnings: [],
      recipe,
      preFailingCommands: [LINT_CMD],
    });
    expect(summary.text).toContain("Lint 検査");
    expect(summary.text).toContain("node scripts/lint.mjs");
    expect(summary.text).toContain("始める前から不合格の検査：Lint 検査");

    // Checks diagram & step list
    const checksDiagram = renderWorkflowMermaid(CHECKS_THREE, settings);
    expect(checksDiagram).toContain("flowchart TD");
    expect(checksDiagram).toContain("Lint 検査");
    expect(checksDiagram).toContain("型チェック");
    expect(checksDiagram).toContain("書式検査");
    const checksSteps = renderWorkflowSteps(CHECKS_THREE, settings, sources);
    expect(checksSteps).toContain("node scripts/lint.mjs");
    expect(checksSteps).toContain("node scripts/tsc.mjs");
    expect(checksSteps).toContain("1, 2");
  });
});

const errMsg = (error: unknown): string => {
  if (error === undefined) return "";
  if (
    typeof error === "object" &&
    error !== null &&
    "userMessage" in error &&
    typeof error.userMessage === "string"
  ) {
    return error.userMessage;
  }
  if (error instanceof Error) return error.message;
  return JSON.stringify(error);
};

describe("stage 5 ②: simulation of [implement, lint, tests, review] and exit verification", () => {
  const simulate = (options: {
    readonly recipe: Recipe;
    readonly repo?: RepoSettings;
    readonly onLint: (call: number) => { readonly port: "pass" | "fail"; readonly output?: string };
    readonly onTest?: (call: number) => "pass" | "fail";
    readonly onImpl?: (call: number, input: AiInput) => void;
    /** Instead of the two above: how each check ends, and what it says. */
    readonly onCheck?: (checkId: string, call: number) => "pass" | "fail" | "crash";
    readonly gateAnswers?: ReadonlyArray<string>;
  }) =>
    withStore(
      Effect.gen(function* () {
        const { settings } = yield* mergeDoSettings(
          options.repo === undefined ? {} : { repo: options.repo },
        );
        const spec = buildDoSpec(settings, IMPL_REQ, BASE_TREE, options.recipe);
        const validated = yield* validateDoSpec(spec);
        const runId = "sim-cmd-1";
        yield* startRun({
          runId,
          graph: validated.graph,
          cast: validated.cast,
          policy: validated.policy,
          instructions: validated.instructions,
          ...(validated.review === undefined ? {} : { review: validated.review }),
          quota: validated.quota,
          mode: "simulate",
          env: { ...ENV, baseTreeSha: BASE_TREE },
        });

        const store = yield* Effect.context<Store>();
        const calls = new Map<string, number>();
        const aiCalls: Array<{ readonly nodeId: string; readonly input: AiInput }> = [];
        const gateQueue = [...(options.gateAnswers ?? ["approve"])];

        const policyDigest = yield* policyDigestOf(validated.policy);
        const parts = Layer.mergeAll(
          Layer.succeed(AiExecutor, {
            run: (req) =>
              Effect.gen(function* () {
                const count = (calls.get(req.node.id) ?? 0) + 1;
                calls.set(req.node.id, count);
                aiCalls.push({ nodeId: req.node.id, input: req.input });
                if (req.node.id === "impl") options.onImpl?.(count, req.input);
                const treeSha =
                  req.node.id === "impl"
                    ? `${count.toString(16).padStart(40, "a")}`
                    : req.inputTreeSha;
                const answer =
                  req.node.id === "impl"
                    ? { port: "done", output: { summary: `round ${count} impl` } }
                    : req.node.id === "judge"
                      ? { port: "skip", output: { reason: "軽微な変更" } }
                      : { port: "approved", output: CLEAN_REVIEW };
                yield* seal(req.execId, answer.port, answer.output).pipe(
                  Effect.orDie,
                  Effect.provide(store),
                );
                return { _tag: "submitted" as const, treeSha, tokens: 10, costUsd: 0.001 };
              }),
            seal: () => Effect.die("unexpected seal"),
          }),
          Layer.succeed(ToolRunner, {
            fingerprint: Effect.succeed({
              toolchainDigest: ENV.toolchainDigest,
              depsDigest: ENV.depsDigest,
            }),
            check: (req) =>
              Effect.sync(() => {
                const count = (calls.get(req.node.checkId) ?? 0) + 1;
                calls.set(req.node.checkId, count);
                const { checkId } = req.node;
                const end = options.onCheck?.(checkId, count);
                if (end === "crash") return { _tag: "failed" as const, failure: "crash" as const };
                if (end !== undefined) {
                  const report = {
                    artifactId: `rep-${checkId}-${count}`,
                    kind: "check_report" as const,
                    title: checkId,
                    mimeType: "text/plain",
                    byteSize: 1,
                    sha256: "a".repeat(64),
                    uri: `file:///tmp/rep-${checkId}-${count}.txt`,
                  };
                  return { _tag: "exited" as const, port: end, report };
                }
                if (checkId === "cmd_lint") {
                  const res = options.onLint(count);
                  return {
                    _tag: "exited" as const,
                    port: res.port,
                    report: {
                      artifactId: `rep-lint-${count}`,
                      kind: "check_report" as const,
                      title: "cmd_lint",
                      mimeType: "text/plain",
                      byteSize: (res.output ?? "").length,
                      sha256: "a".repeat(64),
                      uri: `file:///tmp/rep-lint-${count}.txt`,
                    },
                  };
                }
                return {
                  _tag: "exited" as const,
                  port: options.onTest?.(count) ?? "pass",
                };
              }),
          }),
          Layer.succeed(GateDesk, {
            present: (req) =>
              Effect.gen(function* () {
                const port = gateQueue.shift() ?? "approve";
                yield* append(runId, [
                  {
                    type: "gate.resolved",
                    scope: req.scope,
                    nodeId: req.node.id,
                    data: {
                      gateId: req.gateId,
                      port,
                      ...(port === "approve"
                        ? {
                            attestation: {
                              kind: "human_approval" as const,
                              gateId: req.gateId,
                              port,
                              sourceTreeSha: req.sourceTreeSha,
                              policyDigest,
                            },
                          }
                        : {}),
                    },
                  },
                ]).pipe(Effect.orDie, Effect.provide(store));
              }),
            look: () =>
              Effect.succeed({
                risk: LOW_RISK,
                diff: { text: "diff --git a/a.ts b/a.ts\n+change\n", isCut: false },
              }),
          }),
          Layer.succeed(Shipper, { ship: () => Effect.die("unused") }),
          Layer.succeed(MapSource, { keys: () => Effect.die("unused") }),
          Layer.succeed(ReviewedFiles, {
            read: (_treeSha, paths) =>
              Effect.succeed(new Map(paths.map((p) => [p, "line 1;\n"] as const))),
          }),
          Layer.succeed(BrokerHost, {
            open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
          }),
          Layer.succeed(Secrets, { capability: (id) => Effect.succeed(`cap-${id}`) }),
        );

        const ended = yield* drive(runId, "simulate").pipe(Effect.provide(parts));
        const log: Array<DurableEvent> = [];
        for (let after = 0; ;) {
          const page = yield* Effect.orDie(readRunEvents(runId, after));
          if (page.length === 0) break;
          log.push(...page);
          after = page.at(-1)!.seq;
        }
        return {
          ended,
          log,
          aiCalls,
          plan: {
            runId,
            baseTreeSha: BASE_TREE,
            baseCommitSha: BASE_COMMIT,
            request: IMPL_REQ,
            settings,
            spec,
            workflow: {
              name: options.recipe.name,
              digest: recipeDigest(options.recipe),
              recipe: options.recipe,
            },
          },
          expected: {
            graph: validated.graph,
            cast: validated.cast,
            policyDigest,
            ...(validated.review === undefined ? {} : { review: validated.review }),
            instructions: validated.instructions,
            quota: validated.quota,
          },
        };
      }),
    );

  it("retries when lint fails, hands lint failure output to impl, and delivers once lint passes", async () => {
    const implInputs: Array<AiInput> = [];
    const res = await simulate({
      recipe: IMPL_WITH_LINT,
      repo: {
        tests: [{ id: "unit", command: ["node", "--test", "a.test.mjs"] }],
        rounds: { auto: 2, human: 0 },
      },
      onLint: (call) =>
        call === 1
          ? { port: "fail", output: "a.ts:1:1 error no-unused-vars" }
          : { port: "pass", output: "ok" },
      onImpl: (_call, input) => {
        implInputs.push(input);
      },
    });

    expect(res.ended.run.status).toBe("completed");
    expect(implInputs).toHaveLength(2);
    // Round 2 impl receives the failed lint check and its report
    expect(implInputs[1]!.checks.some((c) => c.checkId === "cmd_lint" && c.status === "fail")).toBe(
      true,
    );
    expect(
      implInputs[1]!.checks.some(
        (c) => c.checkId === "cmd_lint" && c.report?.artifactId === "rep-lint-1",
      ),
    ).toBe(true);

    const outcome = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: res.log,
      risk: LOW_RISK,
    });
    expect(outcome.kind).toBe("deliver");
    expect(outcome.facts.commands).toEqual([
      expect.objectContaining({
        id: "lint",
        checkId: "cmd_lint",
        label: "Lint 検査",
        status: "passed",
      }),
    ]);

    const report = renderDoReport({
      plan: {
        ...res.plan,
        version: 1,
        planId: "p-sim-1",
        createdAt: "2026-12-26T00:00:00.000Z",
        worktreeRoot: "/tmp/r",
        repoRoot: "/tmp/r",
        summary: "summary",
        askBeforeStart: false,
        specSha256: specSha256Of(res.plan.spec),
      },
      outcome,
    });
    expect(report).toContain("Lint 検査");
    expect(report).toContain("合格");

    // Tampered log missing lint proof on final tree -> outcome refuses
    const withoutFinalLintProof = res.log
      .filter(
        (e) =>
          !(
            e.type === "proof.issued" &&
            e.data.attestation.kind === "machine_proof" &&
            e.data.attestation.checkId === "cmd_lint"
          ),
      )
      .map((e, i) => ({ ...e, seq: i + 1, gseq: i + 1 }));
    const missingProofOutcome = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: withoutFinalLintProof,
      risk: LOW_RISK,
    });
    expect(missingProofOutcome.kind).toBe("failed");
    expect(missingProofOutcome.reasons.some((r) => r.includes("Lint 検査"))).toBe(true);

    // Tampered log where lint proof is only for an older round's tree -> outcome refuses
    const staleProofLog: ReadonlyArray<DurableEvent> = res.log.map((e) =>
      e.type === "proof.issued" &&
      e.data.attestation.kind === "machine_proof" &&
      e.data.attestation.checkId === "cmd_lint"
        ? {
            ...e,
            data: {
              ...e.data,
              attestation: { ...e.data.attestation, treeSha: "9".repeat(40) },
            },
          }
        : e,
    );
    const staleOutcome = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: staleProofLog,
      risk: LOW_RISK,
    });
    expect(staleOutcome.kind).toBe("failed");
    expect(staleOutcome.reasons.some((r) => r.includes("Lint 検査"))).toBe(true);
  });

  it("runs the checks after one that failed, and hands every failure to impl at once", async () => {
    const implInputs: Array<AiInput> = [];
    const res = await simulate({
      recipe: IMPL_WITH_LINT,
      repo: {
        tests: [{ id: "unit", command: ["node", "--test", "a.test.mjs"] }],
        rounds: { auto: 2, human: 0 },
      },
      onLint: (call) => ({ port: call === 1 ? "fail" : "pass" }),
      onTest: (call) => (call === 1 ? "fail" : "pass"),
      onImpl: (_call, input) => {
        implInputs.push(input);
      },
    });
    const finished = res.log.flatMap((e) =>
      e.type === "check.finished" ? [`${e.data.checkId} ${e.data.status}`] : [],
    );
    expect(finished.toSorted()).toEqual([
      "cmd_lint fail",
      "cmd_lint pass",
      "unit fail",
      "unit pass",
    ]);
    // One round mends both: a round is counted by the work, not by the check that failed.
    expect(implInputs).toHaveLength(2);
    expect(implInputs[1]!.checks.map((c) => [c.checkId, c.status])).toEqual([
      ["cmd_lint", "fail"],
      ["unit", "fail"],
    ]);
    expect(res.ended.run.status).toBe("completed");
    expect(
      evaluateDoOutcome({ plan: res.plan, expected: res.expected, log: res.log, risk: LOW_RISK })
        .kind,
    ).toBe("deliver");
  });

  const BETWEEN = workflow({
    name: "between",
    kind: "implement",
    description: "テストの前後に検査がある工程",
    steps: [
      rounds([
        implement(),
        command({ id: "lint", label: "Lint", run: ["node", "lint.mjs"] }),
        tests(),
        command({ id: "types", label: "型", run: ["node", "types.mjs"] }),
        review(),
      ]),
    ],
  });
  const UNIT: RepoSettings = {
    tests: [{ id: "unit", command: ["node", "--test", "a.test.mjs"] }],
    rounds: { auto: 2, human: 0 },
  };

  it("runs the third check though two failed, and hands on what each of them said", async () => {
    const implInputs: Array<AiInput> = [];
    const res = await simulate({
      recipe: BETWEEN,
      repo: UNIT,
      onLint: () => ({ port: "pass" }),
      onCheck: (checkId, call) => (call === 1 && checkId !== "cmd_types" ? "fail" : "pass"),
      onImpl: (_call, input) => implInputs.push(input),
    });
    expect(implInputs).toHaveLength(2);
    expect(implInputs[1]!.checks.map((c) => [c.checkId, c.status, c.report?.artifactId])).toEqual([
      ["cmd_lint", "fail", "rep-cmd_lint-1"],
      ["unit", "fail", "rep-unit-1"],
      ["cmd_types", "pass", "rep-cmd_types-1"],
    ]);
    expect(res.ended.run.status).toBe("completed");
  });

  it.each([
    ["cmd_lint", "unit"],
    ["unit", "cmd_lint"],
    ["cmd_types", "cmd_lint"],
  ])("never passes where %s fails and %s cannot run", async (fails, crashes) => {
    const res = await simulate({
      recipe: BETWEEN,
      repo: UNIT,
      onLint: () => ({ port: "pass" }),
      onCheck: (checkId) => (checkId === fails ? "fail" : checkId === crashes ? "crash" : "pass"),
    });
    expect(res.ended.run.status).toBe("failed");
    expect(res.aiCalls.filter(({ nodeId }) => nodeId !== "impl")).toEqual([]);
    expect(
      evaluateDoOutcome({ plan: res.plan, expected: res.expected, log: res.log, risk: LOW_RISK })
        .kind,
    ).toBe("failed");
  });

  it.each(["lint", "unit"])("goes no further while %s alone fails", async (which) => {
    const res = await simulate({
      recipe: IMPL_WITH_LINT,
      repo: {
        tests: [{ id: "unit", command: ["node", "--test", "a.test.mjs"] }],
        rounds: { auto: 2, human: 0 },
      },
      onLint: () => ({ port: which === "lint" ? "fail" : "pass" }),
      onTest: () => (which === "unit" ? "fail" : "pass"),
      gateAnswers: ["discard"],
    });
    const asked = res.aiCalls.map(({ nodeId }) => nodeId);
    expect(asked.filter((id) => id === "impl")).toHaveLength(2);
    expect(asked.filter((id) => id.startsWith("review"))).toEqual([]);
    expect(
      evaluateDoOutcome({ plan: res.plan, expected: res.expected, log: res.log, risk: LOW_RISK })
        .kind,
    ).toBe("discarded");
  });

  it("handles exhausted command failures approved by human at last Gate (same as tests)", async () => {
    const res = await simulate({
      recipe: IMPL_WITH_LINT,
      repo: {
        tests: [{ id: "unit", command: ["node", "--test", "a.test.mjs"] }],
        rounds: { auto: 1, human: 0 },
      },
      onLint: () => ({ port: "fail", output: "still broken" }),
      gateAnswers: ["approve"],
    });
    expect(res.ended.run.status).toBe("completed");
    const outcome = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: res.log,
      risk: LOW_RISK,
    });
    expect(outcome.kind).toBe("deliver");
    expect(outcome.facts.exhausted).toBe(true);
    expect(outcome.facts.commands).toEqual([
      expect.objectContaining({ id: "lint", label: "Lint 検査", status: "failed" }),
    ]);
    const report = renderDoReport({
      plan: {
        ...res.plan,
        version: 1,
        planId: "p-sim-ex",
        createdAt: "2026-12-26T00:00:00.000Z",
        worktreeRoot: "/tmp/r",
        repoRoot: "/tmp/r",
        summary: "summary",
        askBeforeStart: false,
        specSha256: specSha256Of(res.plan.spec),
      },
      outcome,
    });
    expect(report).toContain("Lint 検査");
    expect(report).toContain("不合格");
  });
});

describe("stage 5 ②: pre-run command probe in do plan", () => {
  asMac();

  it("refuses unrunnable commands with Japanese reason, output tail, and node_modules hint", async () => {
    await withTempDir(async (base) => {
      const reportFile = join(base, "err.txt");
      writeFileSync(
        reportFile,
        "line 1\nError [ERR_MODULE_NOT_FOUND]: Cannot find package 'eslint' imported from /work/lint.mjs\n",
      );
      const fakeRunner: ToolRunner["Service"] = {
        fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
        check: (req) => {
          if (req.node.checkId === "cmd_missing_mod") {
            return Effect.succeed({
              _tag: "failed" as const,
              failure: "check_unmapped_exit" as const,
              report: {
                artifactId: "r1",
                kind: "check_report" as const,
                title: "cmd_missing_mod",
                mimeType: "text/plain",
                byteSize: 100,
                sha256: "a".repeat(64),
                uri: pathToFileURL(reportFile).href,
              },
            });
          }
          if (req.node.checkId === "cmd_not_allowed") {
            return Effect.fail(
              new PartDefect({
                reason: "check 'cmd_not_allowed': the toolchain has no command 'eslint'",
              }),
            );
          }
          if (req.node.checkId === "cmd_prefail") {
            return Effect.succeed({ _tag: "exited" as const, port: "fail" as const });
          }
          return Effect.succeed({ _tag: "exited" as const, port: "pass" as const });
        },
      };

      const res = await Effect.runPromise(
        probeWorkflowCommands({
          commands: [
            command({ id: "missing_mod", label: "ESLint 確認", run: ["node", "scripts/lint.mjs"] }),
            command({ id: "not_allowed", label: "許可外コマンド", run: ["eslint", "."] }),
            command({
              id: "prefail",
              label: "既存違反 Lint",
              run: ["node", "scripts/old-lint.mjs"],
            }),
          ],
          baseTreeSha: BASE_TREE,
          toolchain: undefined,
          dirs: {
            db: join(base, "db"),
            trees: join(base, "trees"),
            scratch: join(base, "scratch"),
            work: join(base, "work"),
            homes: join(base, "homes"),
            broker: join(base, "broker"),
            checks: join(base, "checks"),
            reports: join(base, "reports"),
            deps: join(base, "deps"),
          },
          platform: "mac",
          toolRunner: fakeRunner,
        }),
      );

      expect(res[0]!.status).toBe("unrunnable");
      expect(res[0]!.reason).toContain(
        "外から入れる部品（node_modules）が要る検査は、bun.lock をコミットした Bun のリポでだけ動かせます",
      );
      expect(res[0]!.outputTail).toContain("ERR_MODULE_NOT_FOUND");
      expect(res[1]!.status).toBe("unrunnable");
      expect(res[2]!.status).toBe("failed");
    });
  });

  it("refuses do plan without saving when a command is unrunnable, warns on pre-failing, and skips probing for checks", async () => {
    await withTempDir(async (base) => {
      const home = join(base, "home");
      const repo = join(base, "repo");
      initGitRepo(repo);
      mkdirSync(join(home, "workflows"), { recursive: true });
      const writeWorkflow = (r: Recipe) => {
        const src = "// test\n";
        writeFileSync(
          join(home, "workflows", `${r.name}.json`),
          JSON.stringify({
            version: 1,
            name: r.name,
            recipe: r,
            source: src,
            sourceDigest: createHash("sha256").update(src).digest("hex"),
            digest: recipeDigest(r),
            registeredAt: "2026-12-26T00:00:00.000Z",
          }),
        );
      };
      writeWorkflow(IMPL_WITH_LINT);
      writeWorkflow(CHECKS_THREE);

      const prevHome = process.env.FCKTORY_HOME;
      process.env.FCKTORY_HOME = home;
      try {
        // 1) Unrunnable command -> plan refused and not saved
        const reqFile = join(base, "req-impl.json");
        writeFileSync(reqFile, JSON.stringify({ ...IMPL_REQ, flow: IMPL_WITH_LINT.name }));
        const failProbeLayer = Layer.merge(
          FAST_PATHS,
          Layer.succeed(CommandProber, {
            probe: (opts) =>
              Effect.succeed(
                opts.commands.map((c) => ({
                  command: c,
                  status: "unrunnable" as const,
                  reason:
                    "外から入れる部品（node_modules）が要る検査は、bun.lock をコミットした Bun のリポでだけ動かせます",
                  outputTail: "Cannot find module 'eslint'",
                })),
              ),
          }),
        );
        const refused = await Effect.runPromise(
          invokeCli(["do", "plan", "--repo", repo, "--request", reqFile]).pipe(
            Effect.provide(failProbeLayer),
          ),
        );
        expect(refused.ok).toBe(false);
        expect(errMsg(refused.error)).toContain("Lint 検査");
        expect(errMsg(refused.error)).toContain("node_modules");
        expect(existsSync(join(home, "plans")) ? readdirSync(join(home, "plans")) : []).toEqual([]);

        // 2) Pre-failing command -> plan succeeds with notice in summary
        const preFailLayer = Layer.merge(
          FAST_PATHS,
          Layer.succeed(CommandProber, {
            probe: (opts) =>
              Effect.succeed(opts.commands.map((c) => ({ command: c, status: "failed" as const }))),
          }),
        );
        const okPlan = await Effect.runPromise(
          invokeCli(["do", "plan", "--repo", repo, "--request", reqFile, "--json"]).pipe(
            Effect.provide(preFailLayer),
          ),
        );
        expect(okPlan.ok, errMsg(okPlan.error)).toBe(true);
        const planJson = JSON.parse(okPlan.stdout) as { summary: string };
        expect(planJson.summary).toContain("始める前から不合格の検査：Lint 検査");

        // 3) Checks workflow -> prober is NOT called at all, criteria/start/flowReason omitted
        let proberCalled = 0;
        const checksLayer = Layer.merge(
          FAST_PATHS,
          Layer.succeed(CommandProber, {
            probe: () => {
              proberCalled += 1;
              return Effect.succeed([]);
            },
          }),
        );
        const checksReqFile = join(base, "req-checks.json");
        writeFileSync(
          checksReqFile,
          JSON.stringify({ request: "検査を全部流して", flow: CHECKS_THREE.name }),
        );
        const checksPlan = await Effect.runPromise(
          invokeCli(["do", "plan", "--repo", repo, "--request", checksReqFile, "--json"]).pipe(
            Effect.provide(checksLayer),
          ),
        );
        expect(checksPlan.ok, errMsg(checksPlan.error)).toBe(true);
        expect(proberCalled).toBe(0);
        const checksJson = JSON.parse(checksPlan.stdout) as {
          planId: string;
          askBeforeStart: boolean;
        };
        expect(checksJson.askBeforeStart).toBe(false);
      } finally {
        if (prevHome === undefined) delete process.env.FCKTORY_HOME;
        else process.env.FCKTORY_HOME = prevHome;
      }
    });
  });
});

describe("stage 5 ②: checks-only workflow execution, exit codes (0 / 3 / 1), and zero-AI requirement", () => {
  it("accepts checks request JSON without criteria/testFirst/start/flowReason", () => {
    const planReq = Effect.runSync(
      decodeDoPlanRequest({ request: "テストを実行して", flow: "checks" }),
    );
    expect(planReq.flow).toBe("checks");
    const req = Effect.runSync(
      decodeDoRequest({
        request: "テストを実行して",
        flow: "checks",
        flowReason: "検査工程",
        criteria: [],
        start: { ask: false, reason: "検査のみ" },
      }),
    );
    expect(req.flow).toBe("checks");
  });

  it("prepareMachine allows Mac execution with no --claude/--codex-dir/--agy-dir when cast is empty", async () => {
    await withTempDir(async (base) => {
      const res = await Effect.runPromise(
        Effect.scoped(
          Effect.result(
            prepareMachine(
              {
                stateDir: join(base, "st"),
                db: { _tag: "None" } as never,
                workDir: { _tag: "None" } as never,
                homeDir: { _tag: "None" } as never,
                brokerDir: { _tag: "None" } as never,
                driver: "mac",
                claude: { _tag: "None" } as never,
                codexDir: { _tag: "None" } as never,
                codexHome: { _tag: "None" } as never,
                agyDir: { _tag: "None" } as never,
                agyHome: { _tag: "None" } as never,
                tokenFile: { _tag: "None" } as never,
                reserve: 0.2,
                leaseMs: 30_000,
              },
              {
                casts: [{}],
                machine: undefined,
                repo: undefined,
                resume: false,
                reserve: 0.2,
                leaseMs: 30_000,
                say: () => Effect.void,
              },
            ),
          ),
        ),
      );
      expect(Result.isSuccess(res)).toBe(true);
    });
  });

  it("runs all checks even when middle fails, returns exit codes 0 / 3 / 1, and works with status/show/resume", async () => {
    await withTempDir(async (base) => {
      const runChecksScenario = async (scenario: "all_pass" | "middle_fail" | "unrunnable") => {
        const dir = join(base, scenario);
        const home = join(dir, "home");
        const repo = join(dir, "repo");
        initGitRepo(repo);
        const { settings } = settingsWith();
        const spec = buildDoSpec(settings, CHECKS_REQ, BASE_TREE, CHECKS_THREE);
        expect(spec.cast).toEqual({});
        expect(spec.instructions).toEqual({});
        const validated = await Effect.runPromise(validateDoSpec(spec));

        const planId = `p-chk-${scenario.replaceAll("_", "-")}`;
        const runId = `run-${planId}`;
        const plansDir = join(home, "plans", planId);
        mkdirSync(plansDir, { recursive: true });
        writeFileSync(
          join(plansDir, "plan.json"),
          JSON.stringify(
            {
              version: 1,
              planId,
              createdAt: "2026-12-26T00:00:00.000Z",
              request: CHECKS_REQ,
              settings,
              spec,
              workflow: {
                name: CHECKS_THREE.name,
                digest: recipeDigest(CHECKS_THREE),
                recipe: CHECKS_THREE,
              },
              worktreeRoot: repo,
              repoRoot: repo,
              baseCommitSha: BASE_COMMIT,
              baseTreeSha: BASE_TREE,
              runId,
              summary: "検査プラン要約",
              askBeforeStart: false,
              specSha256: specSha256Of(spec),
            },
            null,
            2,
          ),
        );

        const ranCheckIds: Array<string> = [];
        const dbPath = join(home, "state", "control", "factory.db");
        const reportsDir = join(home, "state", "control", "reports");
        mkdirSync(reportsDir, { recursive: true });
        const failReport = join(reportsDir, "tsc-fail.txt");
        writeFileSync(failReport, "src/a.ts(3,5): error TS2322: Type 'string' is not assignable\n");

        const driveFake: Parameters<typeof startDoPlan>[0]["driveLive"] = (opts) =>
          Effect.gen(function* () {
            const { layer: storeLayer } = yield* Effect.promise(
              () => import("../../src/store/sql.ts"),
            );
            const { bellsLayer } = yield* Effect.promise(() => import("../../src/store/events.ts"));
            const store = Layer.merge(storeLayer(dbPath), bellsLayer);
            const toolLayer = Layer.mergeAll(
              Layer.succeed(AiExecutor, {
                run: () => Effect.die("AI must never run in checks workflow"),
                seal: () => Effect.die("AI must never seal in checks workflow"),
              }),
              Layer.succeed(ToolRunner, {
                fingerprint: Effect.succeed({
                  toolchainDigest: ENV.toolchainDigest,
                  depsDigest: ENV.depsDigest,
                }),
                check: (req) =>
                  Effect.sync(() => {
                    ranCheckIds.push(req.node.checkId);
                    if (scenario === "middle_fail" && req.node.checkId === "cmd_typecheck") {
                      return {
                        _tag: "exited" as const,
                        port: "fail" as const,
                        report: {
                          artifactId: "rep-tsc",
                          kind: "check_report" as const,
                          title: "cmd_typecheck",
                          mimeType: "text/plain",
                          byteSize: 60,
                          sha256: "b".repeat(64),
                          uri: pathToFileURL(failReport).href,
                        },
                      };
                    }
                    if (scenario === "unrunnable" && req.node.checkId === "cmd_typecheck") {
                      return {
                        _tag: "failed" as const,
                        failure: "timeout" as const,
                        report: {
                          artifactId: "rep-tsc-to",
                          kind: "check_report" as const,
                          title: "cmd_typecheck",
                          mimeType: "text/plain",
                          byteSize: 60,
                          sha256: "b".repeat(64),
                          uri: pathToFileURL(failReport).href,
                        },
                      };
                    }
                    return { _tag: "exited" as const, port: "pass" as const };
                  }),
              }),
              Layer.succeed(GateDesk, {
                present: () => Effect.die("gate must never open in checks workflow"),
                look: () => Effect.die("look unused"),
              }),
              Layer.succeed(Shipper, { ship: () => Effect.die("unused") }),
              Layer.succeed(MapSource, { keys: () => Effect.die("unused") }),
              Layer.succeed(ReviewedFiles, { read: () => Effect.succeed(new Map()) }),
              Layer.succeed(BrokerHost, {
                open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
              }),
              Layer.succeed(Secrets, { capability: (id) => Effect.succeed(`cap-${id}`) }),
            );

            const ended = yield* Effect.gen(function* () {
              yield* startRun({
                runId: opts.runId,
                graph: validated.graph,
                cast: validated.cast,
                policy: validated.policy,
                instructions: validated.instructions,
                quota: validated.quota,
                mode: "live",
                env: { ...ENV, baseTreeSha: BASE_TREE },
              });
              return yield* drive(opts.runId, "live");
            }).pipe(Effect.provide(Layer.merge(store, toolLayer)), Effect.orDie);

            return { status: ended.run.status, asOfSeq: ended.run.asOfSeq };
          });

        const started = await Effect.runPromise(
          startDoPlan({
            home,
            planId,
            confirmed: false,
            say: () => Effect.void,
            warn: () => Effect.void,
            driveLive: driveFake,
          }),
        );
        const resumed = await Effect.runPromise(
          resumeDoPlan({
            home,
            planId,
            say: () => Effect.void,
            driveLive: driveFake,
          }),
        );
        const status = await Effect.runPromise(statusDoPlans({ home, planId }));
        const shown = await Effect.runPromise(readDoPlan(home, planId));
        const branches = execFileSync("git", ["branch", "--list", "fcktory/*"], {
          cwd: repo,
          encoding: "utf8",
        }).trim();

        return { started, resumed, status, shown, ranCheckIds, branches };
      };

      // 1) All pass -> exitCode 0
      const passRes = await runChecksScenario("all_pass");
      expect(passRes.ranCheckIds).toEqual(["cmd_lint", "cmd_typecheck", "cmd_fmt"]);
      expect(passRes.started.exitCode).toBe(0);
      expect(passRes.resumed.exitCode).toBe(0);
      expect(passRes.branches).toBe("");
      expect(passRes.started.text).toContain("1.");
      expect(passRes.started.text).toContain("Lint 検査");
      expect(passRes.started.text).toContain("型チェック");
      expect(passRes.started.text).toContain("書式検査");
      expect(passRes.started.text).toContain("合格");
      expect(passRes.status.json.status).toBe("completed");
      expect(passRes.shown.request.flow).toBe("checks");

      // 2) Middle fail -> 3rd STILL runs, exitCode 3, failing output tail included
      const failRes = await runChecksScenario("middle_fail");
      expect(failRes.ranCheckIds).toEqual(["cmd_lint", "cmd_typecheck", "cmd_fmt"]);
      expect(failRes.started.exitCode).toBe(3);
      expect(failRes.resumed.exitCode).toBe(3);
      expect(failRes.branches).toBe("");
      expect(failRes.started.text).toContain("不合格");
      expect(failRes.started.text).toContain("TS2322");
      expect(failRes.status.text).toContain("検査");

      // 3) Unrunnable -> exitCode 1
      const errRes = await runChecksScenario("unrunnable");
      expect(errRes.ranCheckIds).toEqual(["cmd_lint", "cmd_typecheck", "cmd_fmt"]);
      expect(errRes.started.exitCode).toBe(1);
      expect(errRes.resumed.exitCode).toBe(1);
      expect(errRes.branches).toBe("");
      expect(errRes.started.text).toContain("動かせず");
      expect(
        new DoChecksFailed({ planId: "p" })[Symbol.for("effect/Runtime/errorExitCode") as never] ??
          3,
      ).toBe(3);
      expect(new DoRunFailed({ planId: "p" })).toBeDefined();
    });
  });
});

describe("stage 5 ②: exhaustive paths check for commands and checks workflows", () => {
  it("passes paths check for implement+command, investigate+command, and checks workflows", async () => {
    const { settings } = settingsWith({
      tests: [{ id: "unit", command: ["node", "--test", "a.test.mjs"] }],
    });
    const r1 = await Effect.runPromise(checkPaths(IMPL_WITH_LINT, settings, IMPL_REQ));
    expect(r1.status).toBe("ok");

    const invWithCmd = workflow({
      name: "inv-with-cmd",
      kind: "investigate",
      description: "調査＋コマンド",
      steps: [rounds([investigate(), LINT_CMD, check()])],
    });
    const r2 = await Effect.runPromise(checkPaths(invWithCmd, settings, INV_REQ));
    expect(r2.status).toBe("ok");

    const r3 = await Effect.runPromise(checkPaths(BUILT_IN.checks, settings, CHECKS_REQ));
    expect(r3.status).toBe("ok");

    const r4 = await Effect.runPromise(checkPaths(CHECKS_THREE, settings, CHECKS_REQ));
    expect(r4.status).toBe("ok");
  }, 60_000);

  it("catches broken command wiring (fail routed forward) and broken checks wiring (stops early)", async () => {
    // 1) Broken implement: cmd_lint fail wired forward to completion instead of retrying
    const brokenImplFlow = seq(
      step({
        kind: "ai",
        id: "impl",
        executorId: "impl",
        executorDigest: "v1",
        label: "実装",
        station: "forge",
        role: "@dev",
        workspace: "write_exclusive",
        inputJsonSchema: {
          type: "object",
          properties: {},
          required: [],
          additionalProperties: false,
        },
        portJsonSchemas: {
          done: { type: "object", properties: {}, required: [], additionalProperties: false },
        },
        timeoutMs: 60_000,
      }),
      step({
        kind: "tool",
        id: "cmd_lint",
        checkId: "cmd_lint",
        command: ["node", "lint.mjs"],
        label: "Lint 検査",
        station: "lab_fast",
        // Deliberately broken: exit code 1 mapped to pass so a failure advances to done!
        exitCodePortMap: { "0": "pass", "1": "fail" },
        covers: [],
        timeoutMs: 60_000,
      }),
    );
    const compiledImpl = await Effect.runPromise(compileGraph(brokenImplFlow));
    // Mutate edge/graph: add a judge node after cmd_lint wired from BOTH pass and fail
    const brokenGraph = {
      ...compiledImpl,
      nodes: {
        ...compiledImpl.nodes,
        after: {
          kind: "ai" as const,
          id: "after",
          executorId: "after",
          executorDigest: "v1",
          label: "後続",
          station: "design_room" as const,
          role: "@after" as const,
          workspace: "readonly" as const,
          inputJsonSchema: {
            type: "object",
            properties: {},
            required: [],
            additionalProperties: false,
          },
          portJsonSchemas: {
            done: { type: "object", properties: {}, required: [], additionalProperties: false },
          },
          timeoutMs: 60_000,
        },
      },
      edges: [
        ...compiledImpl.edges,
        {
          id: "e_pass",
          fromNodeId: "cmd_lint",
          fromPort: "pass",
          toNodeId: "after",
          isBackEdge: false,
        },
        {
          id: "e_fail",
          fromNodeId: "cmd_lint",
          fromPort: "fail",
          toNodeId: "after",
          isBackEdge: false,
        },
      ],
    };
    const res1 = await Effect.runPromise(
      checkGraphPaths({ graph: brokenGraph, kind: "implement", finish: "never" }),
    );
    expect(res1.status).toBe("violated");

    // 2) Broken checks: seq(c1, c2) stops early on c1 fail before c2 ever runs
    const brokenChecksFlow = seq(
      step({
        kind: "tool",
        id: "cmd_lint",
        checkId: "cmd_lint",
        command: ["node", "lint.mjs"],
        label: "Lint 検査",
        station: "lab_fast",
        exitCodePortMap: { "0": "pass", "1": "fail" },
        covers: [],
        timeoutMs: 60_000,
      }),
      step({
        kind: "tool",
        id: "cmd_fmt",
        checkId: "cmd_fmt",
        command: ["node", "fmt.mjs"],
        label: "書式検査",
        station: "lab_fast",
        exitCodePortMap: { "0": "pass", "1": "fail" },
        covers: [],
        timeoutMs: 60_000,
      }),
    );
    const compiledChecks = await Effect.runPromise(compileGraph(brokenChecksFlow));
    const res2 = await Effect.runPromise(
      checkGraphPaths({ graph: compiledChecks, kind: "checks", finish: "never" }),
    );
    expect(res2.status).toBe("violated");
  }, 60_000);
});
