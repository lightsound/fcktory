import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Result, Stream } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import { diffRecipes, renderWorkflowMermaid, renderWorkflowSteps } from "../../src/cli/do-flow.ts";
import {
  ai,
  check,
  implement,
  investigate,
  review,
  rounds,
  testFirst,
  tests,
  workflow,
  type Recipe,
} from "../../src/do/kit.ts";
import { PathsChecker } from "../../src/do/paths/check.ts";
import {
  readDoPlan,
  saveDoPlan,
  specSha256Of,
  type DoPlanRecord,
} from "../../src/do/plan-store.ts";
import {
  BUILT_IN,
  decodeRecipe,
  numberWorkflowSteps,
  recipeDigest,
  recipeProblems,
  RecipeSchema,
  recipeWarnings,
} from "../../src/do/recipe.ts";
import type { DoRequest } from "../../src/do/request.ts";
import {
  mergeDoSettings,
  settingsWithRecipe,
  type LoadedDoSettings,
} from "../../src/do/settings.ts";
import { buildDoSpec, validateDoSpec } from "../../src/do/spec.ts";
import { buildDoSummary } from "../../src/do/summary.ts";
import { collectDoWarnings } from "../../src/do/warnings.ts";
import { buildDoInstructions } from "../../src/do/words.ts";
import type { RoleBinding } from "../../src/ir/types.ts";
import { SandboxDriver } from "../../src/sandbox/types.ts";
import { asMac } from "../support/as-mac.ts";
import { testsPass } from "../support/tests-tried.ts";
import { invokeCli } from "../support/invoke-cli.ts";

const CLAUDE_SONNET: RoleBinding = {
  vendor: "anthropic",
  cli: "claude",
  accountId: "default",
  model: "claude-sonnet-5-6",
  effort: "low",
  authProfile: "subscription",
};

const CLAUDE_OPUS: RoleBinding = {
  vendor: "anthropic",
  cli: "claude",
  accountId: "default",
  model: "claude-opus-5-6",
  effort: "low",
  authProfile: "subscription",
};

const GPT_ASTRA: RoleBinding = {
  vendor: "openai",
  cli: "codex",
  accountId: "default",
  model: "gpt-6.3-astra",
  effort: "low",
  authProfile: "subscription",
};

const GEMINI_NEON: RoleBinding = {
  vendor: "google",
  cli: "agy",
  accountId: "default",
  model: "gemini-4-neon-high",
  effort: "low",
  authProfile: "subscription",
};

const BASE_TREE = "1".repeat(40);
const BASE_COMMIT = "2".repeat(40);

const IMPL_REQ: DoRequest = {
  request: "注文の割引計算に上限チェックを追加して",
  flow: "implement",
  flowReason: "機能追加",
  criteria: ["割引額が商品価格を超えない", "既存テストがすべて通る"],
  start: { ask: false, reason: "小規模" },
};

const INV_REQ: DoRequest = {
  request: "割引計算の現在の実装場所を調べて",
  flow: "investigate",
  flowReason: "調査",
  criteria: ["該当ファイルと行番号を示す"],
  start: { ask: false, reason: "読み取りのみ" },
};

const withTempDir = async <A>(fn: (dir: string) => Promise<A> | A): Promise<A> => {
  const realTmp = realpathSync.native(tmpdir());
  const tmpBase = Buffer.byteLength(realTmp, "utf8") <= 40 ? realTmp : "/tmp";
  const dir = realpathSync.native(mkdtempSync(join(tmpBase, "fck-s5-")));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const initGitRepo = (dir: string): void => {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env });
  writeFileSync(join(dir, "README.md"), "# test\n");
  execFileSync("git", ["add", "."], { cwd: dir, env });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir, env });
};

const makeLoaded = (layers: Parameters<typeof mergeDoSettings>[0] = {}): LoadedDoSettings => {
  const merged = Effect.runSync(mergeDoSettings(layers));
  return {
    home: "/tmp/home",
    repoRoot: "/tmp/repo",
    worktreeRoot: "/tmp/repo",
    files: {
      global: { path: "/tmp/home/settings.json", exists: false },
      repo: { path: "/tmp/home/repos/repo-12345678.json", exists: false },
    },
    repoSnapshot: { exists: false },
    settings: merged.settings,
    sources: merged.sources,
  };
};

const FAST_PATHS = Layer.succeed(PathsChecker, {
  check: () => Effect.succeed({ status: "ok" as const, states: 8, merged: 5, seconds: 0.01 }),
});

const fakeDriverLayer = (reply: (stdinText: string) => string) =>
  Layer.succeed(SandboxDriver, {
    name: "linux-bwrap",
    capabilities: {
      memoryLimit: false,
      tasksLimit: false,
      reclaimsDetached: false,
      privateLoopback: false,
      syscallFilter: false,
      hidesHostServices: false,
      remapsPaths: false,
      freezesAll: false,
    },
    boxTools: { node: process.execPath, mcpBridge: "/bin/true" },
    sweep: () => Effect.succeed([]),
    open: () => {
      let stdinBuf = "";
      let resolveExit!: () => void;
      const done = new Promise<void>((r) => {
        resolveExit = r;
      });
      const outChunks: Array<Uint8Array> = [];
      const exited = { reason: "exited" as const, code: 0, signal: null };
      return Effect.succeed({
        id: "fake-box",
        pid: 1,
        writeStdin: (chunk: Uint8Array) =>
          Effect.sync(() => {
            stdinBuf += Buffer.from(chunk).toString("utf8");
          }),
        closeStdin: Effect.sync(() => {
          outChunks.push(Buffer.from(reply(stdinBuf), "utf8"));
          resolveExit();
        }),
        stdout: Stream.unwrap(
          Effect.promise(() => done).pipe(Effect.map(() => Stream.fromIterable(outChunks))),
        ),
        stderr: Stream.empty,
        exit: Effect.promise(() => done).pipe(Effect.map(() => exited)),
        terminate: () => Effect.succeed(exited),
        freeze: Effect.void,
        thaw: Effect.void,
        status: Effect.succeed("running" as const),
      });
    },
  });

const invokeWith = <R>(argv: ReadonlyArray<string>, extra: Layer.Layer<R>) =>
  invokeCli(argv).pipe(Effect.provide(extra));

describe("stage 5-1.1: per-step agent/prompt in kit.ts & recipe.ts", () => {
  it("keeps zero-arg JSON and recipeDigest 100% byte-identical to stage 4", () => {
    expect(JSON.stringify(testFirst())).toBe('{"step":"testFirst"}');
    expect(JSON.stringify(implement())).toBe('{"step":"implement"}');
    expect(JSON.stringify(tests())).toBe('{"step":"tests"}');
    expect(JSON.stringify(review())).toBe('{"step":"review"}');
    expect(JSON.stringify(investigate())).toBe('{"step":"investigate"}');
    expect(JSON.stringify(check())).toBe('{"step":"check"}');

    const impl = workflow({
      name: "legacy-impl",
      kind: "implement",
      description: "既存の実装工程",
      steps: [testFirst(), rounds([implement(), tests(), review()])],
    });
    expect(JSON.stringify(impl)).toBe(
      JSON.stringify({
        version: 1,
        name: "legacy-impl",
        kind: "implement",
        description: "既存の実装工程",
        steps: [
          { step: "testFirst" },
          {
            step: "rounds",
            steps: [{ step: "implement" }, { step: "tests" }, { step: "review" }],
          },
        ],
      }),
    );
    expect(recipeDigest(BUILT_IN.implement)).toBe(
      recipeDigest({
        version: 1,
        name: "implement",
        kind: "implement",
        description: BUILT_IN.implement.description,
        steps: [
          { step: "testFirst" },
          {
            step: "rounds",
            steps: [{ step: "implement" }, { step: "tests" }, { step: "review" }],
          },
        ],
      }),
    );
  });

  it("matches RecipeSchema type exactly and accepts agent/prompt on built-in steps and judge", () => {
    expectTypeOf<typeof RecipeSchema.Type>().toEqualTypeOf<Recipe>();

    const richImpl = workflow({
      name: "rich-impl",
      kind: "implement",
      description: "手順ごとにモデルとプロンプトを指定した実装工程",
      steps: [
        testFirst({
          agent: GPT_ASTRA,
          prompt: { mode: "add", text: "境界値テストを必ず含める。" },
        }),
        rounds([
          implement({
            agent: GEMINI_NEON,
            prompt: { mode: "add", text: "純関数を優先する。" },
          }),
          tests(),
          review({
            agents: [GPT_ASTRA, CLAUDE_OPUS],
            verify: [CLAUDE_SONNET],
            prompt: { mode: "add", text: "エラー処理の漏れを重点的に見る。" },
          }),
        ]),
      ],
      judge: {
        agent: CLAUDE_OPUS,
        prompt: { mode: "add", text: "公開 API の変更は必ず人に確認する。" },
      },
    });
    const decodedImpl = Effect.runSync(decodeRecipe(richImpl));
    expect(decodedImpl).toEqual(richImpl);
    expect(decodedImpl.judge?.agent).toEqual(CLAUDE_OPUS);
    expect(recipeProblems(decodedImpl)).toEqual([]);

    const richInv = workflow({
      name: "rich-inv",
      kind: "investigate",
      description: "手順ごとにモデルとプロンプトを指定した調査工程",
      steps: [
        rounds([
          investigate({
            agent: GEMINI_NEON,
            prompt: { mode: "replace", text: "設計ドキュメントと実装の差分だけを調べる。" },
          }),
          check({
            agent: GPT_ASTRA,
            prompt: { mode: "add", text: "行番号の正確さを特に確認する。" },
          }),
        ]),
      ],
      judge: {
        agent: CLAUDE_SONNET,
        prompt: { mode: "replace", text: "根拠が 1 件でも曖昧なら ask にする。" },
      },
    });
    const decodedInv = Effect.runSync(decodeRecipe(richInv));
    expect(decodedInv).toEqual(richInv);
    expect(recipeProblems(decodedInv)).toEqual([]);
  });

  it("refuses invalid review.agents (empty or >8), invalid review.verify (>8), invalid prompt, and bad castProblem bindings", () => {
    const emptyReviewAgents = workflow({
      name: "bad-review-empty",
      kind: "implement",
      description: "審査 0 人",
      steps: [rounds([implement(), review({ agents: [] })])],
    });
    expect(Result.isFailure(Effect.runSync(Effect.result(decodeRecipe(emptyReviewAgents))))).toBe(
      true,
    );
    expect(recipeProblems(emptyReviewAgents).length).toBeGreaterThan(0);

    const tooManyReviewers = workflow({
      name: "bad-review-9",
      kind: "implement",
      description: "審査 9 人",
      steps: [rounds([implement(), review({ agents: Array(9).fill(GPT_ASTRA) })])],
    });
    expect(Result.isFailure(Effect.runSync(Effect.result(decodeRecipe(tooManyReviewers))))).toBe(
      true,
    );

    const tooManyVerifiers = workflow({
      name: "bad-verify-9",
      kind: "implement",
      description: "確かめ 9 人",
      steps: [rounds([implement(), review({ verify: Array(9).fill(CLAUDE_SONNET) })])],
    });
    expect(Result.isFailure(Effect.runSync(Effect.result(decodeRecipe(tooManyVerifiers))))).toBe(
      true,
    );

    // Empty verify array IS allowed (disables verify in recipe)
    const zeroVerify = workflow({
      name: "ok-zero-verify",
      kind: "implement",
      description: "確かめ 0 人",
      steps: [rounds([implement(), review({ agents: [GPT_ASTRA], verify: [] })])],
    });
    expect(Result.isSuccess(Effect.runSync(Effect.result(decodeRecipe(zeroVerify))))).toBe(true);

    // Blank / control-char / invalid mode prompt rejected
    const badPromptBlank = workflow({
      name: "bad-prompt-blank",
      kind: "implement",
      description: "空プロンプト",
      steps: [rounds([implement({ prompt: { mode: "add", text: "   " } })])],
    });
    expect(Result.isFailure(Effect.runSync(Effect.result(decodeRecipe(badPromptBlank))))).toBe(
      true,
    );

    const badPromptHidden = workflow({
      name: "bad-prompt-hidden",
      kind: "implement",
      description: "不可視文字",
      steps: [rounds([implement({ prompt: { mode: "add", text: "確認\u202E" } })])],
    });
    expect(Result.isFailure(Effect.runSync(Effect.result(decodeRecipe(badPromptHidden))))).toBe(
      true,
    );

    // Unusable agent bindings (devin / api_key / vendor-cli mismatch) caught by recipeProblems via castProblem
    const devinBinding: RoleBinding = {
      vendor: "cognition",
      cli: "devin",
      accountId: "default",
      model: "devin-1",
      authProfile: "subscription",
    };
    const apiKeyBinding: RoleBinding = {
      ...GEMINI_NEON,
      authProfile: "api_key",
    };

    for (const bad of [
      workflow({
        name: "bad-tf-agent",
        kind: "implement",
        description: "t",
        steps: [testFirst({ agent: devinBinding }), rounds([implement()])],
      }),
      workflow({
        name: "bad-impl-agent",
        kind: "implement",
        description: "t",
        steps: [rounds([implement({ agent: apiKeyBinding })])],
      }),
      workflow({
        name: "bad-review-agent",
        kind: "implement",
        description: "t",
        steps: [rounds([implement(), review({ agents: [devinBinding] })])],
      }),
      workflow({
        name: "bad-verify-agent",
        kind: "implement",
        description: "t",
        steps: [rounds([implement(), review({ verify: [apiKeyBinding] })])],
      }),
      workflow({
        name: "bad-judge-agent",
        kind: "implement",
        description: "t",
        steps: [rounds([implement()])],
        judge: { agent: devinBinding },
      }),
      workflow({
        name: "bad-inv-agent",
        kind: "investigate",
        description: "t",
        steps: [rounds([investigate({ agent: devinBinding }), check()])],
      }),
      workflow({
        name: "bad-check-agent",
        kind: "investigate",
        description: "t",
        steps: [rounds([investigate(), check({ agent: apiKeyBinding })])],
      }),
    ]) {
      const problems = recipeProblems(bad);
      expect(problems.length, bad.name).toBeGreaterThan(0);
      expect(problems[0], bad.name).toContain("使えません");
    }
  });
});

describe("stage 5-1.2: settingsWithRecipe precedence and propagation", () => {
  asMac();

  const customModelsRecipe = workflow({
    name: "custom-models",
    kind: "implement",
    description: "実装に Gemini Neon、審査に GPT Astra を使う工程",
    steps: [
      testFirst(),
      rounds([
        implement({ agent: GEMINI_NEON }),
        tests(),
        review({ agents: [GPT_ASTRA], verify: [] }),
      ]),
    ],
    judge: { agent: CLAUDE_OPUS },
  });

  it("enforces precedence: override > recipe > repo > global > default", () => {
    // Repo sets implement=CLAUDE_OPUS, review=[CLAUDE_SONNET]; recipe overrides both!
    const repoLoaded = makeLoaded({
      global: { agents: { implement: CLAUDE_SONNET, judge: CLAUDE_SONNET } },
      repo: {
        visibility: "private",
        tests: [{ id: "unit", command: ["node", "--test"] }],
        agents: { implement: CLAUDE_OPUS, review: [CLAUDE_SONNET] },
      },
    });
    const overlaid = settingsWithRecipe(repoLoaded, customModelsRecipe);
    expect(overlaid.settings.agents.implement).toEqual(GEMINI_NEON);
    expect(overlaid.sources.agents.implement).toBe("recipe");
    expect(overlaid.settings.agents.review).toEqual([GPT_ASTRA]);
    expect(overlaid.sources.agents.review).toBe("recipe");
    expect(overlaid.settings.agents.verify).toEqual([]);
    expect(overlaid.sources.agents.verify).toBe("recipe");
    expect(overlaid.settings.agents.judge).toEqual(CLAUDE_OPUS);
    expect(overlaid.sources.agents.judge).toBe("recipe");
    // Unspecified in recipe keeps repo/global/default
    expect(overlaid.sources.agents.testAuthor).toBe("default");

    // Request override beats recipe!
    const overrideLoaded = makeLoaded({
      repo: {
        visibility: "private",
        tests: [{ id: "unit", command: ["node", "--test"] }],
        agents: { implement: CLAUDE_OPUS },
      },
      override: {
        agents: { implement: CLAUDE_SONNET, review: [CLAUDE_OPUS] },
      },
    });
    const withOverride = settingsWithRecipe(overrideLoaded, customModelsRecipe);
    expect(withOverride.settings.agents.implement).toEqual(CLAUDE_SONNET);
    expect(withOverride.sources.agents.implement).toBe("override");
    expect(withOverride.settings.agents.review).toEqual([CLAUDE_OPUS]);
    expect(withOverride.sources.agents.review).toBe("override");
    // Judge was not overridden, so recipe wins
    expect(withOverride.settings.agents.judge).toEqual(CLAUDE_OPUS);
    expect(withOverride.sources.agents.judge).toBe("recipe");
  });

  it("propagates recipe AIs to spec.cast, summary, diagram, warnings, and saved plan.json", async () => {
    const loaded = makeLoaded({
      repo: {
        visibility: "private",
        tests: [{ id: "unit", command: ["node", "--test"] }],
      },
    });
    const effective = settingsWithRecipe(loaded, customModelsRecipe);

    const spec = buildDoSpec(effective.settings, IMPL_REQ, BASE_TREE, customModelsRecipe);
    expect(spec.cast["@dev"]).toEqual(GEMINI_NEON);
    expect(spec.cast["@reviewer_1"]).toEqual(GPT_ASTRA);
    expect(spec.cast["@reviewer_2"]).toBeUndefined();
    expect(spec.cast["@verifier_1"]).toBeUndefined();
    expect(spec.cast["@judge"]).toEqual(CLAUDE_OPUS);
    await Effect.runPromise(validateDoSpec(spec));

    // Warnings reflect verify=[] from recipe
    const warnings = collectDoWarnings(effective.settings, "implement");
    expect(warnings.some((w) => w.includes("指摘の確かめ役"))).toBe(true);

    // Summary marks recipe-specified AIs with （工程で指定）
    const summary = buildDoSummary({
      loaded: effective,
      request: IMPL_REQ,
      warnings,
      recipe: customModelsRecipe,
    });
    expect(summary.text).toContain("gemini-4-neon-high");
    expect(summary.text).toContain("gpt-6.3-astra");
    expect(summary.text).toContain("（工程で指定）");

    // Diagram and step list reflect the exact same AIs
    const diagram = renderWorkflowMermaid(customModelsRecipe, effective.settings);
    expect(diagram).toContain("gemini-4-neon-high");
    expect(diagram).toContain("gpt-6.3-astra");
    expect(diagram).toContain("claude-opus-5-6");

    const stepsText = renderWorkflowSteps(
      customModelsRecipe,
      effective.settings,
      effective.sources,
    );
    expect(stepsText).toContain("gemini-4-neon-high");
    expect(stepsText).toContain("gpt-6.3-astra");
    expect(stepsText).toContain("（工程で指定）");

    // Plan persistence round-trip preserves recipe AIs
    await withTempDir(async (home) => {
      const plan: DoPlanRecord = {
        version: 1,
        planId: "p-s5-models",
        createdAt: "2026-12-26T00:00:00.000Z",
        request: IMPL_REQ,
        settings: effective.settings,
        spec,
        workflow: {
          name: customModelsRecipe.name,
          digest: recipeDigest(customModelsRecipe),
          recipe: customModelsRecipe,
        },
        worktreeRoot: "/tmp/repo",
        repoRoot: "/tmp/repo",
        baseCommitSha: BASE_COMMIT,
        baseTreeSha: BASE_TREE,
        runId: "run-p-s5-models",
        summary: summary.text,
        askBeforeStart: summary.askBeforeStart,
        specSha256: specSha256Of(spec),
      };
      Effect.runSync(saveDoPlan(home, plan));
      const reread = await Effect.runPromise(readDoPlan(home, "p-s5-models"));
      expect(reread.settings.agents.implement).toEqual(GEMINI_NEON);
      expect(reread.settings.agents.review).toEqual([GPT_ASTRA]);
      expect(reread.spec.cast["@dev"]).toEqual(GEMINI_NEON);
      expect(reread.spec.cast["@reviewer_1"]).toEqual(GPT_ASTRA);
    });
  });

  it("wires settingsWithRecipe through `do plan` CLI end-to-end (recipe wins over repo, override wins over recipe)", async () => {
    await withTempDir(async (base) => {
      const home = join(base, "h");
      const repo = join(base, "r");
      mkdirSync(repo, { recursive: true });
      initGitRepo(repo);

      // Register customModelsRecipe via flow check + add
      const tsFile = join(base, "custom-models.ts");
      writeFileSync(tsFile, "export default {};\n");
      const driver = fakeDriverLayer(
        (stdin) => `${stdin.trim()}${JSON.stringify(customModelsRecipe)}\n`,
      );
      const testLayer = Layer.mergeAll(FAST_PATHS, testsPass, driver);

      const prevHome = process.env.FCKTORY_HOME;
      process.env.FCKTORY_HOME = home;
      try {
        // Set repo settings with different agents
        const settingsInfo = await Effect.runPromise(
          invokeWith(["do", "settings", "--repo", repo, "--json"], testLayer),
        );
        const repoSettingsPath = (
          JSON.parse(settingsInfo.stdout) as { files: { repo: { path: string } } }
        ).files.repo.path;
        mkdirSync(join(home, "repos"), { recursive: true });
        writeFileSync(
          repoSettingsPath,
          JSON.stringify({
            visibility: "private",
            tests: [{ id: "unit", command: ["node", "--version"] }],
            agents: { implement: CLAUDE_OPUS, review: [CLAUDE_SONNET] },
          }),
        );

        const checked = await Effect.runPromise(
          invokeWith(["do", "flow", "check", tsFile, "--repo", repo, "--json"], testLayer),
        );
        expect(checked.ok, checked.stderr).toBe(true);
        const checkJson = JSON.parse(checked.stdout) as {
          draftId: string;
          diagram: string;
          steps: ReadonlyArray<{ number: number; text: string }>;
        };
        expect(checkJson.diagram).toContain("gemini-4-neon-high");
        expect(checkJson.diagram).toContain("gpt-6.3-astra");

        const added = await Effect.runPromise(
          invokeWith(
            ["do", "flow", "add", checkJson.draftId, "--confirmed", "--repo", repo, "--json"],
            testLayer,
          ),
        );
        expect(added.ok, added.stderr).toBe(true);

        // 1) Plan without override -> recipe beats repo
        const reqFile1 = join(base, "req1.json");
        writeFileSync(
          reqFile1,
          JSON.stringify({
            request: "割引上限を追加",
            flow: "custom-models",
            flowReason: "テスト",
            criteria: ["上限を超える割引にならない"],
            start: { ask: false, reason: "小" },
          }),
        );
        const plan1 = await Effect.runPromise(
          invokeWith(["do", "plan", "--repo", repo, "--request", reqFile1, "--json"], testLayer),
        );
        expect(plan1.ok, plan1.stderr).toBe(true);
        const p1 = JSON.parse(plan1.stdout) as {
          planId: string;
          spec: { cast: Record<string, RoleBinding> };
          summary: string;
        };
        expect(p1.spec.cast["@dev"]).toEqual(GEMINI_NEON);
        expect(p1.spec.cast["@reviewer_1"]).toEqual(GPT_ASTRA);
        expect(p1.summary).toContain("（工程で指定）");

        const saved1 = await Effect.runPromise(readDoPlan(home, p1.planId));
        expect(saved1.settings.agents.implement).toEqual(GEMINI_NEON);
        expect(saved1.settings.agents.review).toEqual([GPT_ASTRA]);

        // 2) Plan with override -> override beats recipe
        const reqFile2 = join(base, "req2.json");
        writeFileSync(
          reqFile2,
          JSON.stringify({
            request: "割引上限を追加（実装は Sonnet で）",
            flow: "custom-models",
            flowReason: "テスト",
            criteria: ["上限を超える割引にならない"],
            start: { ask: false, reason: "小" },
            overrides: { agents: { implement: CLAUDE_SONNET } },
          }),
        );
        const plan2 = await Effect.runPromise(
          invokeWith(["do", "plan", "--repo", repo, "--request", reqFile2, "--json"], testLayer),
        );
        expect(plan2.ok, plan2.stderr).toBe(true);
        const p2 = JSON.parse(plan2.stdout) as {
          spec: { cast: Record<string, RoleBinding> };
        };
        expect(p2.spec.cast["@dev"]).toEqual(CLAUDE_SONNET);
        expect(p2.spec.cast["@reviewer_1"]).toEqual(GPT_ASTRA);
      } finally {
        if (prevHome === undefined) delete process.env.FCKTORY_HOME;
        else process.env.FCKTORY_HOME = prevHome;
      }
    });
  });
});

describe("stage 5-1.3 & 5-1.4: prompts (add/replace), docs/comments rule, --prompts, check diff/warnings", () => {
  it("supports add and replace prompts while preserving output format, test-first, web search, owner request, criteria, feedback, and notes", () => {
    const { settings } = Effect.runSync(
      mergeDoSettings({
        repo: {
          visibility: "private",
          tests: [{ id: "unit", command: ["node", "--test"] }],
          webSearch: true,
          notes: "必ず既存の命名規約に従うこと",
        },
      }),
    );

    const addRecipe = workflow({
      name: "prompt-add",
      kind: "implement",
      description: "追加プロンプトの試験",
      steps: [
        testFirst({ prompt: { mode: "add", text: "テスト名は日本語で書く。" } }),
        rounds([
          implement({ prompt: { mode: "add", text: "副作用のない純関数にする。" } }),
          tests(),
          review({ prompt: { mode: "add", text: "型安全性を重点的に見る。" } }),
        ]),
      ],
      judge: { prompt: { mode: "add", text: "金額計算の修正は必ず ask にする。" } },
    });

    const addInst = buildDoInstructions(settings, IMPL_REQ, {
      hasReview: true,
      hasVerify: true,
      hasTestFirst: true,
      recipe: addRecipe,
    });

    for (const [role, expectedText] of [
      ["test_author", "テスト名は日本語で書く。"],
      ["impl", "副作用のない純関数にする。"],
      ["review", "型安全性を重点的に見る。"],
      ["judge", "金額計算の修正は必ず ask にする。"],
    ] as const) {
      const text = addInst[role]!;
      expect(text, role).toContain("## この手順への追加の指示");
      expect(text, role).toContain(expectedText);
      expect(text, role).toContain("手順の指示は持ち主が登録したもので");
      expect(text, role).toContain(IMPL_REQ.request);
      expect(text, role).toContain(IMPL_REQ.criteria[0]!);
      expect(text, role).toContain("必ず既存の命名規約に従うこと");
    }
    // Standard role wording remains in add mode
    expect(addInst.impl).toContain("あなたは実装役です");
    expect(addInst.review).toContain("この仕事で必ず見ること");
    // Review and judge receive "## この工程の手順" because recipe has prompts (even with 0 custom ai steps!)
    expect(addInst.review).toContain("## この工程の手順");
    expect(addInst.review).toContain("副作用のない純関数にする。");
    expect(addInst.judge).toContain("## この工程の手順");
    expect(addInst.judge).toContain("副作用のない純関数にする。");

    // Replace mode
    const replaceRecipe = workflow({
      name: "prompt-replace",
      kind: "implement",
      description: "置き換えプロンプトの試験",
      steps: [
        testFirst({ prompt: { mode: "replace", text: "独自のテスト作成ルールに従う。" } }),
        rounds([
          implement({ prompt: { mode: "replace", text: "独自の実装ルールに従う。" } }),
          tests(),
          review({ prompt: { mode: "replace", text: "独自の審査ルールに従う。" } }),
        ]),
      ],
      judge: { prompt: { mode: "replace", text: "独自の判断ルールに従う。" } },
    });

    const repInst = buildDoInstructions(settings, IMPL_REQ, {
      hasReview: true,
      hasVerify: true,
      hasTestFirst: true,
      recipe: replaceRecipe,
    });

    // impl replace: standard role replaced, but output format, test-first, web search, request, criteria, feedback, notes all remain!
    expect(repInst.impl).not.toContain("あなたは実装役です");
    expect(repInst.impl).toContain("独自の実装ルールに従う。");
    expect(repInst.impl).toContain("done ポート");
    expect(repInst.impl).toContain("## 先に書かれたテストの扱い");
    expect(repInst.impl).toContain("## Web 検索の使い方");
    expect(repInst.impl).toContain("## 持ち主の依頼の原文");
    expect(repInst.impl).toContain(IMPL_REQ.request);
    expect(repInst.impl).toContain("## 合格条件");
    expect(repInst.impl).toContain("## 差し戻しの扱い");
    expect(repInst.impl).toContain("## 追加の注意（notes）");
    expect(repInst.impl).toContain("必ず既存の命名規約に従うこと");

    // test_author replace: standard role replaced, output format + test commands + web search + owner context remain
    expect(repInst.test_author).not.toContain("あなたはテストを先に作る役です");
    expect(repInst.test_author).toContain("独自のテスト作成ルールに従う。");
    expect(repInst.test_author).toContain("done ポート");
    expect(repInst.test_author).toContain("## 自動で走るテストコマンド");
    expect(repInst.test_author).toContain("## Web 検索の使い方");
    expect(repInst.test_author).toContain("## 持ち主の依頼の原文");

    // review replace: REVIEW_TEXT preserved, REVIEW_EXTRA replaced, test-first + workflowSteps + owner context remain
    expect(repInst.review).toContain("あなたはコードの審査役です");
    expect(repInst.review).toContain("提出の書き方");
    expect(repInst.review).not.toContain("## この仕事で必ず見ること");
    expect(repInst.review).toContain("独自の審査ルールに従う。");
    expect(repInst.review).toContain("## 先に書かれたテストの確認");
    expect(repInst.review).toContain("## この工程の手順");
    expect(repInst.review).toContain("## 持ち主の依頼の原文");

    // The owner is always asked about protected places, whatever the judge is told instead.
    expect(repInst.judge).toContain(
      "protectedHits）を変えているときは、上の指示にかかわらず必ず ask",
    );
    // judge replace: standard role replaced, ask/skip + reason output + test-first + workflowSteps + owner context remain
    expect(repInst.judge).not.toContain("あなたは完了時の承認が人に必要かを判断する役です");
    expect(repInst.judge).toContain("独自の判断ルールに従う。");
    expect(repInst.judge).toContain("ask");
    expect(repInst.judge).toContain("skip");
    expect(repInst.judge).toContain("reason");
    expect(repInst.judge).toContain("## 先に書かれたテストの扱い");
    expect(repInst.judge).toContain("## この工程の手順");
    expect(repInst.judge).toContain("## 持ち主の依頼の原文");

    // Warnings for replace (non-blocking)
    const repWarnings = recipeWarnings(replaceRecipe);
    expect(repWarnings.some((w) => w.includes("標準の役割の指示を置き換えています"))).toBe(true);
    expect(recipeWarnings(addRecipe).some((w) => w.includes("置き換えています"))).toBe(false);

    // Investigate & check replace preserves output format, web search, owner context, and warns
    const invReplace = workflow({
      name: "inv-replace",
      kind: "investigate",
      description: "調査置き換え",
      steps: [
        rounds([
          investigate({ prompt: { mode: "replace", text: "独自の調査ルール。" } }),
          check({ prompt: { mode: "replace", text: "独自の確認ルール。" } }),
        ]),
      ],
      judge: { prompt: { mode: "replace", text: "独自の調査判断ルール。" } },
    });
    const invRepInst = buildDoInstructions(settings, INV_REQ, {
      hasReview: false,
      hasVerify: false,
      recipe: invReplace,
    });
    expect(invRepInst.investigate).not.toContain("あなたは調査役です");
    expect(invRepInst.investigate).toContain("独自の調査ルール。");
    expect(invRepInst.investigate).toContain("webSources");
    expect(invRepInst.investigate).toContain("## Web 検索の使い方");
    expect(invRepInst.investigate).toContain(INV_REQ.request);
    expect(invRepInst.check).not.toContain("あなたは調査の根拠を確かめる役です");
    expect(invRepInst.check).toContain("独自の確認ルール。");
    expect(invRepInst.check).toContain("approved");
    expect(invRepInst.check).toContain("rejected");
    expect(invRepInst.check).toContain("## この工程の手順");
    expect(invRepInst.judge).toContain("独自の調査判断ルール。");
    expect(invRepInst.judge).toContain("## この工程の手順");
    expect(
      recipeWarnings(invReplace).some((w) => w.includes("標準の役割の指示を置き換えています")),
    ).toBe(true);
  });

  it("includes docs/comments rule in standard impl, review, and judge instructions and updates SKILL.md / kit.ts examples", () => {
    const { settings } = Effect.runSync(
      mergeDoSettings({
        repo: { visibility: "private", tests: [{ id: "unit", command: ["node", "--test"] }] },
      }),
    );
    const inst = buildDoInstructions(settings, IMPL_REQ, {
      hasReview: true,
      hasVerify: true,
      hasTestFirst: true,
    });
    expect(inst.impl).toContain(
      "この変更で内容が古くなる関連の説明（文書）やコードのコメントは、同じ変更の中で直す。どのファイルに書くかはリポの決まりと今あるファイルに従い、説明のためだけに新しいファイルを作らない。",
    );
    expect(inst.review).toContain(
      "変更で古くなった説明やコメントを直した分は、頼まれた変更に含める",
    );
    expect(inst.judge).toContain(
      "変更で古くなった説明やコメントを直した分は、頼まれた変更に含める",
    );

    const skillText = readFileSync(
      join(import.meta.dirname, "../../docs/skills/fcktory-do/SKILL.md"),
      "utf8",
    );
    const kitText = readFileSync(join(import.meta.dirname, "../../src/do/kit.ts"), "utf8");
    expect(skillText).not.toContain("impl-with-docs");
    expect(skillText).not.toContain("いつも実装の後に文書も直して");
    expect(skillText).toContain('access: "read"');
    expect(skillText).toContain("canReject: true");
    expect(skillText).toContain("flow show");
    expect(kitText).not.toContain("impl-with-docs");
    expect(kitText).toContain('access: "read"');
    expect(kitText).toContain("canReject: true");
  });

  it("shows full prompt text and AI changes in `do flow check` details/diff and supports `do flow show --prompts` (text and --json)", async () => {
    await withTempDir(async (base) => {
      const home = join(base, "h");
      const recipe = workflow({
        name: "prompt-check-cli",
        kind: "implement",
        description: "プロンプトと AI を変えた工程",
        steps: [
          testFirst(),
          rounds([
            implement({
              agent: GEMINI_NEON,
              prompt: { mode: "replace", text: "置き換えの独自実装ルール全文" },
            }),
            tests(),
            review({
              agents: [GPT_ASTRA],
              prompt: { mode: "add", text: "追加の審査チェック観点全文" },
            }),
          ]),
        ],
        judge: {
          agent: CLAUDE_OPUS,
          prompt: { mode: "add", text: "判断役への追加指示全文" },
        },
      });
      const tsFile = join(base, "prompt-check-cli.ts");
      writeFileSync(tsFile, "export default {};\n");
      const driver = fakeDriverLayer((stdin) => `${stdin.trim()}${JSON.stringify(recipe)}\n`);
      const testLayer = Layer.merge(FAST_PATHS, driver);

      const prevHome = process.env.FCKTORY_HOME;
      process.env.FCKTORY_HOME = home;
      try {
        // Text check shows full prompts, AI changes, and replace warning
        const checkedText = await Effect.runPromise(
          invokeWith(["do", "flow", "check", tsFile], testLayer),
        );
        expect(checkedText.ok, checkedText.stderr).toBe(true);
        expect(checkedText.stdout).toContain("置き換えの独自実装ルール全文");
        expect(checkedText.stdout).toContain("追加の審査チェック観点全文");
        expect(checkedText.stdout).toContain("判断役への追加指示全文");
        expect(checkedText.stdout).toContain("gemini-4-neon-high");
        expect(checkedText.stdout).toContain("gpt-6.3-astra");
        expect(checkedText.stdout).toContain("標準の役割の指示を置き換えています");

        // Diff also explicitly reports built-in step AI and prompt changes
        const diff = diffRecipes(undefined, recipe);
        expect(diff.summary).toContain("置き換えの独自実装ルール全文");
        expect(diff.summary).toContain("追加の審査チェック観点全文");
        expect(diff.summary).toContain("判断役への追加指示全文");
        expect(diff.summary).toContain("gemini-4-neon-high");
        expect(diff.summary).toContain("gpt-6.3-astra");

        const checkedJson = await Effect.runPromise(
          invokeWith(["do", "flow", "check", tsFile, "--json"], testLayer),
        );
        const draftId = (JSON.parse(checkedJson.stdout) as { draftId: string }).draftId;
        await Effect.runPromise(
          invokeWith(["do", "flow", "add", draftId, "--confirmed"], testLayer),
        );

        // `do flow show <name> --prompts` (text)
        const showText = await Effect.runPromise(
          invokeWith(["do", "flow", "show", "prompt-check-cli", "--prompts"], testLayer),
        );
        expect(showText.ok, showText.stderr).toBe(true);
        expect(showText.stdout).toContain("置き換えの独自実装ルール全文");
        expect(showText.stdout).toContain("追加の審査チェック観点全文");
        expect(showText.stdout).toContain("判断役への追加指示全文");
        expect(showText.stdout).toContain("ここに依頼の文章が入ります");

        // `do flow show <name> --prompts --json`
        const showJsonRes = await Effect.runPromise(
          invokeWith(["do", "flow", "show", "prompt-check-cli", "--prompts", "--json"], testLayer),
        );
        expect(showJsonRes.ok, showJsonRes.stderr).toBe(true);
        const showJson = JSON.parse(showJsonRes.stdout) as {
          steps: ReadonlyArray<{ number: number; kind: string }>;
          prompts: ReadonlyArray<{ number: number; step: string; text: string }>;
        };
        expect(showJson.prompts.length).toBeGreaterThanOrEqual(4);
        const implStepNum = showJson.steps.find((s) => s.kind === "implement")!.number;
        const implPrompt = showJson.prompts.find((p) => p.step === "implement")!;
        expect(implPrompt.number).toBe(implStepNum);
        expect(implPrompt.text).toContain("置き換えの独自実装ルール全文");
        expect(implPrompt.text).toContain("ここに依頼の文章が入ります");

        // Also works on built-in `implement`
        const builtInPrompts = await Effect.runPromise(
          invokeWith(["do", "flow", "show", "implement", "--prompts", "--json"], testLayer),
        );
        expect(builtInPrompts.ok, builtInPrompts.stderr).toBe(true);
        const bip = JSON.parse(builtInPrompts.stdout) as {
          prompts: ReadonlyArray<{ number: number; step: string; text: string }>;
        };
        expect(bip.prompts.find((p) => p.step === "implement")?.text).toContain(
          "あなたは実装役です",
        );
      } finally {
        if (prevHome === undefined) delete process.env.FCKTORY_HOME;
        else process.env.FCKTORY_HOME = prevHome;
      }
    });
  });
});

describe("stage 5-1.5: unified step numbering across diagram, steps, --json, summary, and AI instructions", () => {
  const secRecipe = workflow({
    name: "numbered-sec",
    kind: "implement",
    description: "番号一致の確認用工程",
    steps: [
      ai({
        id: "prep",
        label: "事前整理",
        instructions: "影響範囲を整理する。",
        access: "read",
      }),
      testFirst(),
      rounds([
        implement(),
        ai({
          id: "sec",
          label: "セキュリティの確認",
          instructions: "秘密漏れがないか見る。",
          access: "read",
          canReject: true,
        }),
        tests(),
        review(),
      ]),
    ],
  });

  const cases: ReadonlyArray<{
    readonly label: string;
    readonly recipe: Recipe;
    readonly repo: Parameters<typeof mergeDoSettings>[0]["repo"];
    readonly request: DoRequest;
    readonly expectedKinds: ReadonlyArray<string>;
  }> = [
    {
      label: "full with before-rounds custom ai + auto finish",
      recipe: secRecipe,
      repo: { visibility: "private", tests: [{ id: "unit", command: ["node", "--test"] }] },
      request: IMPL_REQ,
      expectedKinds: [
        "ai",
        "testFirst",
        "implement",
        "ai",
        "tests",
        "review",
        "judge",
        "human",
        "exhausted",
        "done",
        "discarded",
      ],
    },
    {
      label: "testFirst skipped by request does NOT collapse numbers",
      recipe: secRecipe,
      repo: { visibility: "private", tests: [{ id: "unit", command: ["node", "--test"] }] },
      request: { ...IMPL_REQ, testFirst: { write: false, reason: "不要" } },
      expectedKinds: [
        "ai",
        "testFirst",
        "implement",
        "ai",
        "tests",
        "review",
        "judge",
        "human",
        "exhausted",
        "done",
        "discarded",
      ],
    },
    {
      label: "0 tests + no review + finish never (with canReject still keeps exhausted/discarded)",
      recipe: secRecipe,
      repo: {
        visibility: "private",
        tests: [],
        testFirst: "never",
        agents: { review: [], verify: [] },
        confirm: { finish: "never" },
      },
      request: IMPL_REQ,
      expectedKinds: [
        "ai",
        "testFirst",
        "implement",
        "ai",
        "tests",
        "review",
        "exhausted",
        "done",
        "discarded",
      ],
    },
    {
      label: "0 tests + no review + finish never + no canReject (only done at end)",
      recipe: workflow({
        name: "minimal-never",
        kind: "implement",
        description: "最小構成",
        steps: [
          testFirst(),
          rounds([
            implement(),
            ai({ id: "note", label: "要約メモ", instructions: "要約する。", access: "read" }),
            tests(),
            review(),
          ]),
        ],
      }),
      repo: {
        visibility: "private",
        tests: [],
        testFirst: "never",
        agents: { review: [], verify: [] },
        confirm: { finish: "never" },
      },
      request: IMPL_REQ,
      expectedKinds: ["testFirst", "implement", "ai", "tests", "review", "done"],
    },
    {
      label: "confirm.finish = always (no judge, has human/exhausted/done/discarded)",
      recipe: secRecipe,
      repo: {
        visibility: "private",
        tests: [{ id: "unit", command: ["node", "--test"] }],
        confirm: { finish: "always" },
      },
      request: IMPL_REQ,
      expectedKinds: [
        "ai",
        "testFirst",
        "implement",
        "ai",
        "tests",
        "review",
        "human",
        "exhausted",
        "done",
        "discarded",
      ],
    },
  ];

  it.each(cases)(
    "keeps identical numbers across Mermaid, steps list, summary, and AI instructions ($label)",
    ({ recipe, repo, request, expectedKinds }) => {
      const loaded = makeLoaded({ repo });
      const effective = settingsWithRecipe(loaded, recipe);
      const settings = effective.settings;
      const hasTests = (settings.tests ?? []).length > 0;
      const hasReview = settings.agents.review.length > 0;
      const testFirstActive =
        settings.testFirst !== "never" &&
        hasTests &&
        (request.testFirst === undefined || request.testFirst.write);

      const numbered = numberWorkflowSteps(recipe, {
        testFirstActive,
        hasTests,
        hasReview,
        finish: settings.confirm.finish,
      });
      expect(numbered.map((x) => x.kind)).toEqual(expectedKinds);
      expect(numbered.map((x) => x.number)).toEqual(expectedKinds.map((_, i) => i + 1));

      const diagram = renderWorkflowMermaid(recipe, settings);
      const stepsText = renderWorkflowSteps(recipe, settings, effective.sources);
      const summary = buildDoSummary({ loaded: effective, request, warnings: [], recipe });
      const inst = buildDoInstructions(settings, request, {
        hasReview,
        hasVerify: hasReview && settings.agents.verify.length > 0,
        hasTestFirst: testFirstActive,
        recipe,
      });

      // Start node has NO number
      expect(diagram).toContain('start(["開始"])');

      // Every numbered item matches across diagram, steps list, summary, and AI instructions
      const implItem = numbered.find((x) => x.kind === "implement")!;
      expect(diagram).toContain(`${implItem.mark} 実装（`);
      expect(stepsText).toContain(`${implItem.number}. 実装（`);
      expect(summary.text).toContain(`${implItem.number}. 実装（`);
      expect(inst.impl).toContain(`${implItem.number}. 実装（`);

      const doneItem = numbered.find((x) => x.kind === "done")!;
      expect(diagram).toContain(`done(["${doneItem.mark} 完了"])`);
      expect(stepsText).toContain(`${doneItem.number}. 完了`);
      expect(summary.text).toContain(`${doneItem.number}. 完了`);
      expect(inst.impl).toContain(`${doneItem.number}. 完了`);

      const judgeItem = numbered.find((x) => x.kind === "judge");
      if (judgeItem !== undefined) {
        expect(diagram).toContain(`${judgeItem.mark} 承認要否の判断（`);
        expect(stepsText).toContain(`${judgeItem.number}. 承認要否の判断`);
        expect(summary.text).toContain(`${judgeItem.number}. 承認要否の判断`);
        expect(inst.impl).toContain(`${judgeItem.number}. 承認要否の判断`);
      }

      const secItem = numbered.find((x) => x.kind === "ai" && x.raw.id === "sec");
      if (secItem !== undefined) {
        expect(diagram).toContain(`${secItem.mark} セキュリティの確認（`);
        expect(stepsText).toContain(`${secItem.number}. セキュリティの確認`);
        expect(summary.text).toContain(`${secItem.number}. セキュリティの確認`);
        expect(inst.impl).toContain(`${secItem.number}. セキュリティの確認`);
      }
    },
  );
});
