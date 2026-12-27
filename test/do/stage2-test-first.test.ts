import { describe, expect, it } from "vitest";
import { Effect, Layer, Result, Schema } from "effect";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureDoBase } from "../../src/do/base.ts";
import { decideTestFirst } from "../../src/do/flows.ts";
import { prepareDoStateDirs } from "../../src/do/home.ts";
import { evaluateDoOutcome, type ExpectedRunSpec } from "../../src/do/outcome.ts";
import {
  readDoPlan,
  saveDoPlan,
  specSha256Of,
  type DoPlanRecord,
} from "../../src/do/plan-store.ts";
import { renderDoReport } from "../../src/do/report.ts";
import { decodeDoRequest, type DoRequest } from "../../src/do/request.ts";
import { resumeDoPlan, startDoPlan } from "../../src/do/run.ts";
import {
  decodeSettingsLayer,
  mergeDoSettings,
  type GlobalSettings,
  type OverrideSettings,
  type RepoSettings,
} from "../../src/do/settings.ts";
import { buildDoSpec, validateDoSpec } from "../../src/do/spec.ts";
import { buildDoSummary } from "../../src/do/summary.ts";
import { collectDoWarnings } from "../../src/do/warnings.ts";
import { buildDoInstructions } from "../../src/do/words.ts";
import { drive } from "../../src/engine/drive.ts";
import { policyDigestOf } from "../../src/engine/plan.ts";
import {
  AiExecutor,
  BrokerHost,
  GateDesk,
  MapSource,
  ReviewedFiles,
  Secrets,
  Shipper,
  ToolRunner,
  type AiInput,
} from "../../src/engine/services.ts";
import { startRun } from "../../src/engine/start.ts";
import type { ReviewV1 } from "../../src/ir/findings.ts";
import { compilePortSchema } from "../../src/ir/port-schema.ts";
import type { RoleBinding } from "../../src/ir/types.ts";
import { renderPrompt, REPORT_LIMIT_BYTES } from "../../src/sandbox/claude/prompt.ts";
import type { DurableEvent, FailureKind, GateRiskReport } from "../../src/schema/types.ts";
import { append, bellsLayer, readRunEvents } from "../../src/store/events.ts";
import { seal } from "../../src/store/executions.ts";
import { layer as storeLayer } from "../../src/store/sql.ts";
import { TreeStore, treeStoreLayer } from "../../src/tree/store.ts";
import { asMac } from "../support/as-mac.ts";
import { ENV } from "../support/hand-log.ts";
import { type Store, withStore } from "../support/harness.ts";

asMac();

const BASE_COMMIT = "1".repeat(40);
const BASE_TREE = "0".repeat(40);

const CLAUDE_SONNET: RoleBinding = {
  vendor: "anthropic",
  cli: "claude",
  accountId: "default",
  model: "claude-sonnet-5-6",
  authProfile: "subscription",
  effort: "low",
};

const GPT_LUNA: RoleBinding = {
  vendor: "openai",
  cli: "codex",
  accountId: "default",
  model: "gpt-6-luna",
  authProfile: "subscription",
  effort: "low",
};

const GEMINI_HELIUM: RoleBinding = {
  vendor: "google",
  cli: "agy",
  accountId: "default",
  model: "gemini-helium",
  authProfile: "subscription",
  effort: "low",
};

const SAMPLE_REQ: DoRequest = {
  request: "割引計算で負の金額にならないように直してほしい",
  flow: "implement",
  flowReason: "計算ロジックの修正のため",
  criteria: ["割引額が商品価格を超えても合計は 0 円になる", "画面上の表示崩れがない"],
  start: { ask: false, reason: "小規模なバグ修正のため" },
};

const CLEAN_REVIEW: ReviewV1 = { findings: [], cleared: [], prior: [] };

const LOW_RISK: GateRiskReport = {
  tier: "tier0",
  reasons: ["small change"],
  changedPaths: ["price.ts", "price.test.ts"],
  deletedPaths: [],
  protectedHits: [],
};

const FILE_TEXT = Array.from({ length: 10 }, (_, i) => `line ${i + 1};`).join("\n") + "\n";

const SAMPLE_TEST_AUTHOR_OUTPUT = {
  summary: "合格条件 1・2 の境界値テストを深いパスのテストファイルに追加しました。",
  tests: [
    {
      criteria: [1, 2],
      path: "packages/billing/src/pricing/discounts/calculate-total.test.ts",
      name: "割引額が価格を超えても合計が 0 になる",
    },
  ],
  notCovered: [
    {
      criteria: [2],
      reason: "画面の見た目の崩れは自動テストでは判定できないため",
    },
  ],
};

const makeShortTempDir = (prefix = "fs2-"): string => {
  const realTmp = realpathSync.native(tmpdir());
  const base = Buffer.byteLength(realTmp, "utf8") <= 40 ? realTmp : "/tmp";
  return realpathSync.native(mkdtempSync(join(base, prefix)));
};

const withTempDir = async <A>(fn: (dir: string) => Promise<A> | A): Promise<A> => {
  const dir = makeShortTempDir();
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const git = (cwd: string, args: ReadonlyArray<string>): string =>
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

const initRepo = (dir: string) => {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "Owner"]);
  git(dir, ["config", "user.email", "owner@example.com"]);
  writeFileSync(join(dir, "price.ts"), "export const total = (p: number, d: number) => p - d;\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "init"]);
};

describe("stage 2: settings, request, warnings, and old plan compatibility", () => {
  it("merges testFirst and agents.testAuthor across all 4 layers with defaults auto / gpt-6-luna low", () => {
    const def = Effect.runSync(mergeDoSettings({}));
    expect(def.settings.testFirst).toBe("auto");
    expect(def.sources.testFirst).toBe("default");
    expect(def.settings.agents.testAuthor).toEqual(GPT_LUNA);
    expect(def.sources.agents.testAuthor).toBe("default");

    const global: GlobalSettings = {
      testFirst: "always",
      agents: { testAuthor: GEMINI_HELIUM },
    };
    const repo: RepoSettings = {
      testFirst: "never",
      agents: { testAuthor: CLAUDE_SONNET },
    };
    const override: OverrideSettings = {
      testFirst: "always",
    };

    const gOnly = Effect.runSync(mergeDoSettings({ global }));
    expect(gOnly.settings.testFirst).toBe("always");
    expect(gOnly.sources.testFirst).toBe("global");
    expect(gOnly.settings.agents.testAuthor).toEqual(GEMINI_HELIUM);
    expect(gOnly.sources.agents.testAuthor).toBe("global");

    const all = Effect.runSync(mergeDoSettings({ global, repo, override }));
    expect(all.settings.testFirst).toBe("always");
    expect(all.sources.testFirst).toBe("override");
    expect(all.settings.agents.testAuthor).toEqual(CLAUDE_SONNET);
    expect(all.sources.agents.testAuthor).toBe("repo");
  });

  it.each([
    ["invalid testFirst in global", "global", { testFirst: "sometimes" }],
    ["invalid testFirst in repo", "repo", { testFirst: true }],
    ["invalid testFirst in override", "override", { testFirst: "yes" }],
    [
      "unknown key in agents.testAuthor",
      "override",
      { agents: { testAuthor: { ...GPT_LUNA, extra: 1 } } },
    ],
  ] as const)("refuses invalid testFirst settings: %s", (_label, layer, raw) => {
    const res = Effect.runSync(Effect.result(decodeSettingsLayer(layer, raw, "test")));
    expect(Result.isFailure(res)).toBe(true);
  });

  it("validates optional request.testFirst strictly", () => {
    const ok = Effect.runSync(
      decodeDoRequest({
        ...SAMPLE_REQ,
        testFirst: { write: false, reason: "ドキュメント修正のみのため" },
      }),
    );
    expect(ok.testFirst).toEqual({ write: false, reason: "ドキュメント修正のみのため" });

    for (const bad of [
      { ...SAMPLE_REQ, testFirst: { write: true, reason: "   " } },
      { ...SAMPLE_REQ, testFirst: { write: true, reason: "あ".repeat(1_001) } },
      { ...SAMPLE_REQ, testFirst: { write: "yes", reason: "ok" } },
      { ...SAMPLE_REQ, testFirst: { write: true, reason: "ok", extra: 1 } },
    ]) {
      const res = Effect.runSync(Effect.result(decodeDoRequest(bad)));
      expect(Result.isFailure(res)).toBe(true);
    }
  });

  it("does not warn for testFirst=never or same vendor/model testAuthor", () => {
    const { settings } = Effect.runSync(
      mergeDoSettings({
        repo: {
          visibility: "private",
          testFirst: "never",
          tests: [{ id: "unit", command: ["node", "--test"] }],
          agents: {
            implement: CLAUDE_SONNET,
            testAuthor: CLAUDE_SONNET,
            review: [CLAUDE_SONNET],
            verify: [CLAUDE_SONNET],
            judge: CLAUDE_SONNET,
          },
        },
      }),
    );
    expect(collectDoWarnings(settings, "implement")).toEqual([]);
  });

  it("reads old Stage 1 plan.json without testFirst or agents.testAuthor and produces identical spec", async () => {
    await withTempDir(async (base) => {
      const home = join(base, "home");
      const { settings: newSettings } = Effect.runSync(
        mergeDoSettings({
          repo: {
            visibility: "private",
            testFirst: "never",
            tests: [{ id: "unit", command: ["node", "--test"] }],
          },
        }),
      );
      const stage1Spec = buildDoSpec(newSettings, SAMPLE_REQ, BASE_TREE);
      const specSha256 = specSha256Of(stage1Spec);

      // Strip Stage 2 fields from persisted settings to simulate a Stage 1 plan.json on disk.
      const { testFirst: _tf, agents, ...restSettings } = newSettings;
      const { testAuthor: _ta, ...stage1Agents } = agents;
      const oldPlanJson = {
        version: 1,
        planId: "p-legacy-1",
        createdAt: "2026-12-25T00:00:00.000Z",
        request: SAMPLE_REQ,
        settings: { ...restSettings, agents: stage1Agents },
        spec: stage1Spec,
        worktreeRoot: "/tmp/repo",
        repoRoot: "/tmp/repo",
        baseCommitSha: BASE_COMMIT,
        baseTreeSha: BASE_TREE,
        runId: "run-p-legacy-1",
        summary: "old summary",
        askBeforeStart: false,
        specSha256,
      };
      const planDir = join(home, "plans", "p-legacy-1");
      mkdirSync(planDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(planDir, "plan.json"), JSON.stringify(oldPlanJson, null, 2), {
        mode: 0o600,
      });

      const loaded = await Effect.runPromise(readDoPlan(home, "p-legacy-1"));
      expect(loaded.settings.testFirst).toBeUndefined();
      const decision = decideTestFirst(loaded.settings, loaded.request);
      expect(decision.enabled).toBe(false);
      expect(decision.kind).toBe("unset");
      expect(decision.reason).toContain("第 2 段の前");
      expect(decision.reason).not.toContain("never");
      expect(buildDoSpec(loaded.settings, loaded.request, BASE_TREE)).toEqual(stage1Spec);

      const legacyMerged = Effect.runSync(mergeDoSettings({}));
      const legacySummary = buildDoSummary({
        loaded: {
          home,
          repoRoot: "/tmp/repo",
          worktreeRoot: "/tmp/repo",
          files: {
            global: { path: join(home, "settings.json"), exists: false },
            repo: { path: join(home, "repos/repo-12345678.json"), exists: false },
          },
          repoSnapshot: { exists: false as const },
          settings: loaded.settings,
          sources: legacyMerged.sources,
        },
        request: loaded.request,
        warnings: [],
      });
      expect(legacySummary.text).toContain("テストを先に作る: いいえ");
      expect(legacySummary.text).toContain("第 2 段の前");
      expect(legacySummary.text).not.toContain("never");
    });
  });
});

describe("stage 2: decideTestFirst, flow, spec validation, and schema budget", () => {
  it("resolves testFirst decision consistently across all combinations", () => {
    const withTests = [{ id: "unit", command: ["node", "--test"] as [string, ...string[]] }];
    const base = Effect.runSync(mergeDoSettings({ repo: { tests: withTests } })).settings;

    // auto + no request.testFirst -> enabled
    expect(decideTestFirst(base, SAMPLE_REQ).enabled).toBe(true);
    // auto + request.testFirst.write=false -> disabled
    expect(
      decideTestFirst(base, {
        ...SAMPLE_REQ,
        testFirst: { write: false, reason: "文言のみ" },
      }).enabled,
    ).toBe(false);
    // auto + request.testFirst.write=true -> enabled
    expect(
      decideTestFirst(base, {
        ...SAMPLE_REQ,
        testFirst: { write: true, reason: "仕様追加" },
      }).enabled,
    ).toBe(true);
    // always overrides request.testFirst.write=false
    expect(
      decideTestFirst(
        { ...base, testFirst: "always" },
        { ...SAMPLE_REQ, testFirst: { write: false, reason: "文言のみ" } },
      ).enabled,
    ).toBe(true);
    // never overrides request.testFirst.write=true
    expect(
      decideTestFirst(
        { ...base, testFirst: "never" },
        { ...SAMPLE_REQ, testFirst: { write: true, reason: "仕様追加" } },
      ).enabled,
    ).toBe(false);
    // 0 tests -> always disabled even with testFirst=always
    expect(decideTestFirst({ ...base, testFirst: "always", tests: [] }, SAMPLE_REQ).enabled).toBe(
      false,
    );
    expect(
      decideTestFirst({ ...base, testFirst: "always", tests: undefined }, SAMPLE_REQ).enabled,
    ).toBe(false);
    // investigate -> always disabled even with tests and testFirst=always
    expect(
      decideTestFirst({ ...base, testFirst: "always" }, { ...SAMPLE_REQ, flow: "investigate" })
        .enabled,
    ).toBe(false);
  });

  const matrix = (["auto", "always", "never"] as const).flatMap((finish) =>
    ([true, false] as const).flatMap((hasReview) =>
      (["same_vendor", "all_different", "test_author_overlaps_review"] as const).map(
        (vendors) =>
          [
            `finish=${finish} review=${hasReview} vendors=${vendors}`,
            finish,
            hasReview,
            vendors,
          ] as const,
      ),
    ),
  );

  it.each(matrix)(
    "validates testFirst spec through validateDoSpec (compileGraph + doctor): %s",
    async (_label, finish, hasReview, vendors) => {
      const agents: RepoSettings["agents"] =
        vendors === "same_vendor"
          ? {
              implement: CLAUDE_SONNET,
              testAuthor: CLAUDE_SONNET,
              review: hasReview ? [CLAUDE_SONNET] : [],
              verify: hasReview ? [CLAUDE_SONNET] : [],
              judge: CLAUDE_SONNET,
            }
          : vendors === "all_different"
            ? {
                // producers: anthropic; reviewers/verifiers/judge: openai & google (disjoint)
                implement: CLAUDE_SONNET,
                testAuthor: CLAUDE_SONNET,
                review: hasReview ? [GPT_LUNA, GEMINI_HELIUM] : [],
                verify: hasReview ? [GEMINI_HELIUM, GPT_LUNA] : [],
                judge: GPT_LUNA,
              }
            : {
                // implement: anthropic, testAuthor: openai (overlaps openai review/judge)
                implement: CLAUDE_SONNET,
                testAuthor: GPT_LUNA,
                review: hasReview ? [GPT_LUNA, GEMINI_HELIUM] : [],
                verify: hasReview ? [GEMINI_HELIUM, GPT_LUNA] : [],
                judge: GPT_LUNA,
              };

      const { settings } = Effect.runSync(
        mergeDoSettings({
          repo: {
            visibility: "private",
            testFirst: "always",
            confirm: { finish },
            agents,
            tests: [{ id: "unit", command: ["node", "--test"] }],
          },
        }),
      );
      const spec = buildDoSpec(settings, SAMPLE_REQ, BASE_TREE);
      const validated = await Effect.runPromise(validateDoSpec(spec));

      const ta = validated.graph.nodes["test_author"];
      expect(ta?.kind).toBe("ai");
      if (ta?.kind === "ai") {
        expect(ta.role).toBe("@test_author");
        expect(ta.workspace).toBe("write_exclusive");
        expect(ta.label).toBe("テストを先に作る");
        expect(ta.timeoutMs).toBe(15 * 60_000);
        expect(ta.retry).toEqual({ max: 1, on: ["no_submit", "lease_lost"] });
        expect(Object.keys(ta.portJsonSchemas)).toEqual(["done"]);
      }

      // test_author precedes do_loop and is outside do_loop
      expect(validated.graph.entryNodeIds).toEqual(["test_author"]);
      expect(validated.graph.loops["do_loop"]?.nodeIds).not.toContain("test_author");
      expect(validated.graph.loops["do_loop"]?.entryNodeIds).toEqual(["impl"]);

      // reviewIndependence check: only all_different (or no reviewers/judges) stays vendor-independent
      const hasAnyReviewerOrJudge = hasReview || finish === "auto";
      if (vendors === "all_different" || !hasAnyReviewerOrJudge) {
        expect(spec.policy.reviewIndependence).toBeUndefined();
      } else {
        expect(spec.policy.reviewIndependence).toBe("context");
      }
    },
  );

  it("keeps worst-case 4-byte UTF-8 test_author done JSON within REPORT_LIMIT_BYTES (16 KiB)", async () => {
    const { settings } = Effect.runSync(
      mergeDoSettings({
        repo: {
          testFirst: "always",
          tests: [{ id: "unit", command: ["node", "--test"] }],
        },
      }),
    );
    const spec = buildDoSpec(settings, SAMPLE_REQ, BASE_TREE);
    const { graph } = await Effect.runPromise(validateDoSpec(spec));
    const ta = graph.nodes["test_author"];
    expect(ta?.kind).toBe("ai");
    if (ta?.kind !== "ai") return;
    const schema = ta.portJsonSchemas["done"]!;
    const codec = compilePortSchema(schema);

    const props = schema.properties as {
      summary: { maxLength: number };
      tests: {
        maxItems: number;
        items: {
          properties: {
            criteria: { minItems: number; maxItems: number };
            path: { maxLength: number };
            name: { maxLength: number };
          };
        };
      };
      notCovered: {
        maxItems: number;
        items: {
          properties: {
            criteria: { minItems: number; maxItems: number };
            reason: { maxLength: number };
          };
        };
      };
    };
    expect(props.summary.maxLength).toBe(400);
    expect(props.tests.items.properties.path.maxLength).toBe(160);
    expect(props.tests.items.properties.name.maxLength).toBe(60);
    expect(props.notCovered.items.properties.reason.maxLength).toBe(100);
    expect(props.tests.items.properties.criteria.minItems).toBe(1);
    expect(props.notCovered.items.properties.criteria.minItems).toBe(1);
    // Both arrays can report all 30 criteria.
    expect(
      props.tests.maxItems * props.tests.items.properties.criteria.maxItems,
    ).toBeGreaterThanOrEqual(30);
    expect(
      props.notCovered.maxItems * props.notCovered.items.properties.criteria.maxItems,
    ).toBeGreaterThanOrEqual(30);

    const worstCase = {
      summary: "😀".repeat(props.summary.maxLength),
      tests: Array.from({ length: props.tests.maxItems }, () => ({
        criteria: Array.from({ length: props.tests.items.properties.criteria.maxItems }, () => 30),
        path: "😀".repeat(props.tests.items.properties.path.maxLength),
        name: "😀".repeat(props.tests.items.properties.name.maxLength),
      })),
      notCovered: Array.from({ length: props.notCovered.maxItems }, () => ({
        criteria: Array.from(
          { length: props.notCovered.items.properties.criteria.maxItems },
          () => 30,
        ),
        reason: "😀".repeat(props.notCovered.items.properties.reason.maxLength),
      })),
    };
    expect(Schema.decodeUnknownSync(codec)(worstCase)).toEqual(worstCase);
    expect(Buffer.byteLength(JSON.stringify(worstCase, null, 2), "utf8")).toBeLessThanOrEqual(
      REPORT_LIMIT_BYTES,
    );

    // Accepts deep 150-char path and rejects empty criteria, out-of-range criterion, and control chars
    const deepPath = `${"packages/".repeat(15)}a.test.ts`;
    expect(deepPath.length).toBeLessThanOrEqual(160);
    expect(
      Schema.decodeUnknownSync(codec)({
        summary: "ok",
        tests: [{ criteria: [1, 2], path: deepPath, name: "deep test" }],
        notCovered: [],
      }),
    ).toBeDefined();
    expect(() =>
      Schema.decodeUnknownSync(codec)({
        summary: "ok",
        tests: Array.from({ length: props.tests.maxItems + 1 }, () => ({
          criteria: [1],
          path: "a.ts",
          name: "x",
        })),
        notCovered: [],
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(codec)({
        summary: "ok",
        tests: [{ criteria: [], path: "a.ts", name: "x" }],
        notCovered: [],
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(codec)({
        summary: "ok",
        tests: [{ criteria: [0], path: "a.ts", name: "x" }],
        notCovered: [],
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(codec)({
        summary: "bad\u0000text",
        tests: [],
        notCovered: [],
      }),
    ).toThrow();
  });
});

describe("stage 2: words and summary", () => {
  it("keeps instructions byte-for-byte identical when testFirst is disabled, and adds Stage 2 guidance when enabled", () => {
    const { settings } = Effect.runSync(
      mergeDoSettings({
        repo: {
          tests: [{ id: "unit", command: ["node", "--test", "test/unit.test.js"] }],
        },
      }),
    );

    const withoutTf = buildDoInstructions(settings, SAMPLE_REQ, {
      hasReview: true,
      hasVerify: true,
      hasTestFirst: false,
    });
    const defaultCall = buildDoInstructions(settings, SAMPLE_REQ, {
      hasReview: true,
      hasVerify: true,
    });
    expect(withoutTf).toEqual(defaultCall);
    expect(withoutTf.test_author).toBeUndefined();
    expect(withoutTf.impl).not.toContain("test_author");
    expect(withoutTf.review).not.toContain("test_author");
    expect(withoutTf.judge).not.toContain("test_author");

    const withTf = buildDoInstructions(settings, SAMPLE_REQ, {
      hasReview: true,
      hasVerify: true,
      hasTestFirst: true,
    });
    expect(withTf.test_author).toBeDefined();
    expect(withTf.test_author).toContain("node --test test/unit.test.js");
    expect(withTf.test_author).toContain("本体のコードは変えない");
    expect(withTf.test_author).toContain("notCovered");
    expect(withTf.test_author).toContain("同じファイルのテストは 1 件にまとめてよい");
    expect(withTf.impl).toContain("先に別の AI");
    expect(withTf.impl).toContain("消す");
    expect(withTf.review).toContain("先に書かれたテスト");
    expect(withTf.review).toContain(
      "test_author が合格条件のために足したテストとその材料は、頼まれた変更に含める",
    );
    expect(withTf.judge).toContain(
      "test_author が合格条件のために足したテストとその材料は、頼まれた変更に含める",
    );
    // The writers cannot run tests; saying so must not make the judge stop the owner.
    expect(withTf.judge).toContain("実際に動かした記録（checks）を正とする");
    expect(withTf.judge).toContain("専用のテストが無い条件があることだけでは ask にしない");
  });

  it("renders testFirst AI, status/reason/layer after tests, and override lines in summary", () => {
    const merged = Effect.runSync(
      mergeDoSettings({
        repo: {
          visibility: "private",
          tests: [{ id: "unit", command: ["node", "--test"] }],
        },
        override: {
          testFirst: "always",
          agents: { testAuthor: GEMINI_HELIUM },
        },
      }),
    );
    const loaded = {
      home: "/tmp/home",
      repoRoot: "/tmp/repo",
      worktreeRoot: "/tmp/repo",
      files: {
        global: { path: "/tmp/home/settings.json", exists: false },
        repo: { path: "/tmp/home/repos/repo-12345678.json", exists: false },
      },
      repoSnapshot: { exists: false as const },
      settings: merged.settings,
      sources: merged.sources,
    };

    const summary = buildDoSummary({ loaded, request: SAMPLE_REQ, warnings: [] });
    expect(summary.text).toContain("- テストを先に作る: google / gemini-helium");
    expect(summary.text).toContain("テストを先に作る: はい");
    expect(summary.text).toContain("上書き");
    expect(summary.text).toContain("【依頼の文章で変えた設定】");
    expect(summary.text).toContain("- テストを先に作る: always");
    expect(summary.text).toContain("- テストを先に作る AI:");
    // Placed after 【走るテスト】 and before 【確認と承認】
    const testsIdx = summary.text.indexOf("【走るテスト】");
    const tfIdx = summary.text.indexOf("テストを先に作る: はい");
    const confirmIdx = summary.text.indexOf("【確認と承認】");
    expect(tfIdx).toBeGreaterThan(testsIdx);
    expect(tfIdx).toBeLessThan(confirmIdx);

    // Disabled by request.testFirst.write=false
    const autoMerged = Effect.runSync(
      mergeDoSettings({
        repo: {
          visibility: "private",
          tests: [{ id: "unit", command: ["node", "--test"] }],
        },
      }),
    );
    const noSummary = buildDoSummary({
      loaded: { ...loaded, settings: autoMerged.settings, sources: autoMerged.sources },
      request: { ...SAMPLE_REQ, testFirst: { write: false, reason: "表示微調整のみ" } },
      warnings: [],
    });
    expect(noSummary.text).toContain("テストを先に作る: いいえ");
    expect(noSummary.text).toContain("表示微調整のみ");
    expect(noSummary.text).toContain("標準");
    expect(noSummary.text).not.toContain("- テストを先に作る:");
  });
});

describe("stage 2: simulation, prompt delivery, outcome, report, and quota resume", () => {
  type AiReply =
    | { readonly port: string; readonly output: unknown; readonly treeSha?: string }
    | { readonly failed: FailureKind; readonly detail?: string };

  const runSim = (options: {
    readonly repo?: RepoSettings;
    readonly request?: DoRequest;
    readonly onAi: (req: {
      readonly nodeId: string;
      readonly callCount: number;
      readonly input: AiInput;
      readonly inputTreeSha: string;
    }) => AiReply;
    readonly onTool?: (checkId: string, callCount: number) => "pass" | "fail";
    readonly gateAnswers?: ReadonlyArray<{ readonly port: string; readonly comment?: string }>;
  }) =>
    withStore(
      Effect.gen(function* () {
        const { settings } = yield* mergeDoSettings(
          options.repo === undefined ? {} : { repo: options.repo },
        );
        const req = options.request ?? SAMPLE_REQ;
        const spec = buildDoSpec(settings, req, BASE_TREE);
        const validated = yield* validateDoSpec(spec);
        const policyDigest = yield* policyDigestOf(validated.policy);
        const runId = "sim-s2-1";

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
        const counts = new Map<string, number>();
        const order: Array<string> = [];
        const captured: Array<{
          readonly nodeId: string;
          readonly callCount: number;
          readonly inputTreeSha: string;
          readonly input: AiInput;
          readonly prompt: string;
        }> = [];
        const gateQueue = [...(options.gateAnswers ?? [{ port: "approve" }])];
        let treeSeq = 0;

        const parts = Layer.mergeAll(
          Layer.succeed(AiExecutor, {
            run: (aiReq) =>
              Effect.gen(function* () {
                const n = (counts.get(aiReq.node.id) ?? 0) + 1;
                counts.set(aiReq.node.id, n);
                order.push(aiReq.node.id);
                const prompt = renderPrompt({
                  instruction: aiReq.instruction,
                  mcpServer: "fck",
                  ports: aiReq.node.portJsonSchemas,
                  input: {
                    ports: aiReq.input.ports,
                    checks: aiReq.input.checks.map((c) => ({
                      nodeId: c.nodeId,
                      scope: c.scope,
                      checkId: c.checkId,
                      status: c.status,
                    })),
                    ...(aiReq.input.gates === undefined ? {} : { gates: aiReq.input.gates }),
                    ...(aiReq.input.missing === undefined ? {} : { missing: aiReq.input.missing }),
                    ...(aiReq.input.machineChecked === undefined
                      ? {}
                      : { machineChecked: aiReq.input.machineChecked }),
                    ...(aiReq.input.findings === undefined
                      ? {}
                      : { findings: aiReq.input.findings }),
                    ...(aiReq.input.toVerify === undefined
                      ? {}
                      : { toVerify: aiReq.input.toVerify }),
                    ...(aiReq.input.prior === undefined ? {} : { prior: aiReq.input.prior }),
                    ...(aiReq.input.changed === undefined ? {} : { changed: aiReq.input.changed }),
                    ...(aiReq.input.change === undefined ? {} : { change: aiReq.input.change }),
                  },
                });
                captured.push({
                  nodeId: aiReq.node.id,
                  callCount: n,
                  inputTreeSha: aiReq.inputTreeSha,
                  input: aiReq.input,
                  prompt,
                });
                const reply = options.onAi({
                  nodeId: aiReq.node.id,
                  callCount: n,
                  input: aiReq.input,
                  inputTreeSha: aiReq.inputTreeSha,
                });
                if ("failed" in reply) {
                  return {
                    _tag: "failed" as const,
                    failure: reply.failed,
                    ...(reply.detail === undefined ? {} : { detail: reply.detail }),
                    tokens: 1,
                    costUsd: 0,
                  };
                }
                yield* seal(aiReq.execId, reply.port, reply.output).pipe(
                  Effect.orDie,
                  Effect.provide(store),
                );
                const treeSha =
                  reply.treeSha ??
                  (aiReq.node.workspace === "write_exclusive"
                    ? `${(++treeSeq).toString(16).padStart(40, "a")}`
                    : aiReq.inputTreeSha);
                return { _tag: "submitted" as const, treeSha, tokens: 1, costUsd: 0 };
              }),
            seal: () => Effect.die("unexpected seal"),
          }),
          Layer.succeed(ToolRunner, {
            fingerprint: Effect.succeed({
              toolchainDigest: ENV.toolchainDigest,
              depsDigest: ENV.depsDigest,
            }),
            check: (toolReq) => {
              const n = (counts.get(toolReq.node.id) ?? 0) + 1;
              counts.set(toolReq.node.id, n);
              order.push(toolReq.node.id);
              const port = options.onTool?.(toolReq.node.checkId, n) ?? "pass";
              return Effect.succeed({ _tag: "exited" as const, port });
            },
          }),
          Layer.succeed(GateDesk, {
            present: (gateReq) =>
              Effect.gen(function* () {
                order.push(`gate:${gateReq.node.id}`);
                const next = gateQueue.shift() ?? { port: "approve" };
                yield* append(runId, [
                  {
                    type: "gate.resolved",
                    scope: gateReq.scope,
                    nodeId: gateReq.node.id,
                    data: {
                      gateId: gateReq.gateId,
                      port: next.port,
                      ...(next.comment === undefined ? {} : { comment: next.comment }),
                      attestation: {
                        kind: "human_approval",
                        gateId: gateReq.gateId,
                        port: next.port,
                        sourceTreeSha: gateReq.sourceTreeSha,
                        policyDigest: gateReq.policyDigest,
                      },
                    },
                  },
                ]).pipe(Effect.orDie, Effect.provide(store));
              }),
            look: () =>
              Effect.succeed({
                risk: LOW_RISK,
                diff: { text: "diff --git a/price.ts b/price.ts\n+fix\n", isCut: false },
              }),
          }),
          Layer.succeed(ReviewedFiles, {
            read: (_treeSha, paths) =>
              Effect.succeed(new Map(paths.map((p) => [p, FILE_TEXT] as const))),
          }),
          Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
          Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
          Layer.succeed(BrokerHost, {
            open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
          }),
          Layer.succeed(Secrets, { capability: (id) => Effect.succeed(`cap-${id}`) }),
        );

        const finalState = yield* drive(runId, "simulate").pipe(Effect.provide(parts));
        const log: Array<DurableEvent> = [];
        for (let after = 0; ;) {
          const page = yield* Effect.orDie(readRunEvents(runId, after));
          if (page.length === 0) break;
          log.push(...page);
          after = page.at(-1)!.seq;
        }
        const plan: DoPlanRecord = {
          version: 1,
          planId: "p-s2-1",
          createdAt: "2026-12-26T00:00:00.000Z",
          request: req,
          settings,
          spec,
          worktreeRoot: "/tmp/repo",
          repoRoot: "/tmp/repo",
          baseCommitSha: BASE_COMMIT,
          baseTreeSha: BASE_TREE,
          runId,
          summary: "plan summary",
          askBeforeStart: false,
          specSha256: specSha256Of(spec),
        };
        const expected: ExpectedRunSpec = {
          graph: validated.graph,
          cast: validated.cast,
          policyDigest,
          ...(validated.review === undefined ? {} : { review: validated.review }),
          ...(validated.instructions === undefined ? {} : { instructions: validated.instructions }),
          ...(validated.quota === undefined ? {} : { quota: validated.quota }),
        };
        return { finalState, order, captured, log, plan, expected };
      }),
    );

  it("runs test_author once, starts impl on test_author tree, does not rerun test_author on test fail or human pushback, and delivers test_author output to round 1/2 impl, reviews, and judge prompts", async () => {
    const TEST_TREE = "b".repeat(40);
    const IMPL_TREE_1 = "c".repeat(40);
    const IMPL_TREE_2 = "d".repeat(40);
    const IMPL_TREE_3 = "e".repeat(40);

    const res = await runSim({
      repo: {
        visibility: "private",
        tests: [{ id: "unit", command: ["node", "--test"] }],
        rounds: { auto: 2, human: 1 },
      },
      onAi: ({ nodeId, callCount }) => {
        if (nodeId === "test_author") {
          return { port: "done", output: SAMPLE_TEST_AUTHOR_OUTPUT, treeSha: TEST_TREE };
        }
        if (nodeId === "impl") {
          const trees = [IMPL_TREE_1, IMPL_TREE_2, IMPL_TREE_3];
          return {
            port: "done",
            output: { summary: `impl round ${callCount}` },
            treeSha: trees[callCount - 1]!,
          };
        }
        if (nodeId.startsWith("review_")) return { port: "approved", output: CLEAN_REVIEW };
        if (nodeId === "judge") {
          return callCount === 1
            ? { port: "ask", output: { reason: "初回確認" } }
            : { port: "skip", output: { reason: "修正済み" } };
        }
        throw new Error(`unexpected node ${nodeId}`);
      },
      onTool: (_checkId, callCount) => (callCount === 1 ? "fail" : "pass"),
      gateAnswers: [{ port: "pushback", comment: "念のためコメントも足して" }],
    });

    expect(res.finalState.run.status).toBe("completed");
    // test_author ran strictly once, before impl
    expect(res.order.filter((id) => id === "test_author")).toEqual(["test_author"]);
    expect(res.order[0]).toBe("test_author");
    expect(res.order[1]).toBe("impl");
    // impl ran 3 times: round 1 (test fail) -> round 2 (judge ask -> pushback) -> round 3 (judge skip)
    expect(res.order.filter((id) => id === "impl")).toHaveLength(3);

    // impl round 1 started on test_author's sealed tree
    const impl1 = res.captured.find((c) => c.nodeId === "impl" && c.callCount === 1)!;
    const impl2 = res.captured.find((c) => c.nodeId === "impl" && c.callCount === 2)!;
    const rev1 = res.captured.find((c) => c.nodeId === "review_1")!;
    const rev2 = res.captured.find((c) => c.nodeId === "review_2")!;
    const judge1 = res.captured.find((c) => c.nodeId === "judge" && c.callCount === 1)!;
    expect(impl1.inputTreeSha).toBe(TEST_TREE);

    // Verify rendered prompts actually receive test_author output for impl round 1, impl round 2, reviews, and judge
    for (const step of [impl1, impl2, rev1, rev2, judge1]) {
      expect(step.prompt, `${step.nodeId}#${step.callCount} missing test_author heading`).toContain(
        "### test_author: done",
      );
      expect(step.prompt, `${step.nodeId}#${step.callCount} missing test path`).toContain(
        "packages/billing/src/pricing/discounts/calculate-total.test.ts",
      );
      expect(step.prompt, `${step.nodeId}#${step.callCount} missing notCovered reason`).toContain(
        "画面の見た目の崩れは自動テストでは判定できないため",
      );
    }

    // Outcome and report include testAuthor tests, notCovered, and usedAi label
    const outcome = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: res.log,
      risk: LOW_RISK,
    });
    expect(outcome.kind).toBe("deliver");
    expect(outcome.facts.testAuthor).toMatchObject({
      summary: SAMPLE_TEST_AUTHOR_OUTPUT.summary,
      tests: SAMPLE_TEST_AUTHOR_OUTPUT.tests,
      notCovered: SAMPLE_TEST_AUTHOR_OUTPUT.notCovered,
    });
    const report = renderDoReport({ plan: res.plan, outcome });
    expect(report).toContain(
      "条件 1, 2: packages/billing/src/pricing/discounts/calculate-total.test.ts",
    );
    expect(report).toContain("割引額が価格を超えても合計が 0 になる");
    expect(report).toContain("条件 2: 画面の見た目の崩れは自動テストでは判定できないため");
    expect(report).toContain("テストを先に作る=openai/gpt-6-luna");
  });

  it("handles test_author changing files while impl makes no further changes", async () => {
    const TEST_TREE = "b".repeat(40);
    const res = await runSim({
      repo: {
        visibility: "private",
        tests: [{ id: "unit", command: ["node", "--test"] }],
      },
      onAi: ({ nodeId }) => {
        if (nodeId === "test_author") {
          return { port: "done", output: SAMPLE_TEST_AUTHOR_OUTPUT, treeSha: TEST_TREE };
        }
        if (nodeId === "impl") {
          // impl keeps test_author's tree unchanged
          return {
            port: "done",
            output: { summary: "既に条件を満たしていたため変更なし" },
            treeSha: TEST_TREE,
          };
        }
        if (nodeId.startsWith("review_")) return { port: "approved", output: CLEAN_REVIEW };
        if (nodeId === "judge")
          return { port: "skip", output: { reason: "テスト追加のみで問題なし" } };
        throw new Error(`unexpected ${nodeId}`);
      },
    });

    const outcome = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: res.log,
      risk: LOW_RISK,
    });
    expect(outcome.kind).toBe("deliver");
    expect(outcome.facts.testAuthor?.onlyTestChanges).toBe(true);
    const report = renderDoReport({ plan: res.plan, outcome });
    expect(report).toContain("実装役はファイルを変更していません");

    // When neither test_author nor impl changes any file, outcome is empty.
    const emptyRes = await runSim({
      repo: {
        visibility: "private",
        confirm: { finish: "never" },
        agents: { review: [] },
        tests: [{ id: "unit", command: ["node", "--test"] }],
      },
      onAi: ({ nodeId }) => {
        if (nodeId === "test_author") {
          return { port: "done", output: SAMPLE_TEST_AUTHOR_OUTPUT, treeSha: BASE_TREE };
        }
        if (nodeId === "impl") {
          return { port: "done", output: { summary: "変更なし" }, treeSha: BASE_TREE };
        }
        throw new Error(`unexpected ${nodeId}`);
      },
    });
    const emptyOutcome = evaluateDoOutcome({
      plan: emptyRes.plan,
      expected: emptyRes.expected,
      log: emptyRes.log,
    });
    expect(emptyOutcome.kind).toBe("empty");
  });

  it("reports a clear Japanese reason when test_author fails", async () => {
    const res = await runSim({
      repo: {
        visibility: "private",
        tests: [{ id: "unit", command: ["node", "--test"] }],
      },
      onAi: ({ nodeId }) => {
        if (nodeId === "test_author") return { failed: "timeout", detail: "15m exceeded" };
        throw new Error(`unexpected ${nodeId}`);
      },
    });
    const outcome = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: res.log,
    });
    expect(outcome.kind).toBe("failed");
    expect(outcome.reasons.join(" ")).toContain("テストを先に作る");
    expect(outcome.reasons.join(" ")).toContain("15m exceeded");
  });

  it("never mistakes test_author sealed tree for impl result on tampered logs or mismatched test proofs", async () => {
    const TEST_TREE = "b".repeat(40);
    const IMPL_TREE = "c".repeat(40);
    const res = await runSim({
      repo: {
        visibility: "private",
        confirm: { finish: "never" },
        agents: { review: [] },
        tests: [{ id: "unit", command: ["node", "--test"] }],
      },
      onAi: ({ nodeId }) => {
        if (nodeId === "test_author") {
          return { port: "done", output: SAMPLE_TEST_AUTHOR_OUTPUT, treeSha: TEST_TREE };
        }
        if (nodeId === "impl") {
          return { port: "done", output: { summary: "fixed" }, treeSha: IMPL_TREE };
        }
        throw new Error(`unexpected ${nodeId}`);
      },
    });

    // 1. Machine proof pointing to test_author's tree (instead of impl's tree) is refused.
    const proofOnTestTree = res.log.map((e) =>
      e.type === "proof.issued" && e.data.attestation.kind === "machine_proof"
        ? {
            ...e,
            data: { ...e.data, attestation: { ...e.data.attestation, treeSha: TEST_TREE } },
          }
        : e,
    );
    const badProof = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: proofOnTestTree,
      risk: LOW_RISK,
    });
    expect(badProof.kind).toBe("failed");
    expect(badProof.mismatches?.join(" ")).toContain("unit");

    // 2. Log with test_author sealed + run.completed but NO impl sealed is refused.
    const withoutImpl = res.log
      .filter((e) => e.nodeId !== "impl")
      .map((e, i) => {
        const next =
          e.type === "proof.issued" && e.data.attestation.kind === "machine_proof"
            ? {
                ...e,
                data: { ...e.data, attestation: { ...e.data.attestation, treeSha: TEST_TREE } },
              }
            : e;
        return { ...next, seq: i + 1 };
      });
    const noImpl = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: withoutImpl,
      risk: LOW_RISK,
    });
    expect(noImpl.kind).toBe("failed");
    expect(noImpl.mismatches?.join(" ")).toContain("impl");
  });

  it("shows testAuthor details in approval card (text + JSON) and supports quota suspend -> resume during test_author", async () => {
    await withTempDir(async (root) => {
      const repo = join(root, "repo");
      const home = join(root, "home");
      initRepo(repo);

      const stateDirs = await Effect.runPromise(
        prepareDoStateDirs({ home, platform: "mac", repoRoot: repo }),
      );
      const planId = "p-s2-live";
      const runId = `run-${planId}`;
      const base = await Effect.runPromise(
        captureDoBase({
          worktreeRoot: repo,
          treesDir: stateDirs.dirs.trees,
          pinRef: `refs/fcktory/plans/${planId}/base`,
        }),
      );
      const { settings } = await Effect.runPromise(
        mergeDoSettings({
          repo: {
            visibility: "private",
            confirm: { finish: "auto" },
            agents: { review: [] },
            tests: [{ id: "unit", command: ["node", "--test"] }],
          },
        }),
      );
      const spec = buildDoSpec(settings, SAMPLE_REQ, base.baseTreeSha);
      const validated = await Effect.runPromise(validateDoSpec(spec));

      await Effect.runPromise(
        saveDoPlan(home, {
          version: 1,
          planId,
          createdAt: "2026-12-26T00:00:00.000Z",
          request: SAMPLE_REQ,
          settings,
          spec,
          worktreeRoot: repo,
          repoRoot: repo,
          baseCommitSha: base.baseCommitSha,
          baseTreeSha: base.baseTreeSha,
          runId,
          summary: "plan summary",
          askBeforeStart: false,
          specSha256: specSha256Of(spec),
        }),
      );

      // Build a real tree in trees.git for test_author + impl changes
      const workDir = join(stateDirs.dirs.scratch, "w");
      const nextTreeSha = await Effect.runPromise(
        Effect.gen(function* () {
          const ts = yield* TreeStore;
          yield* ts.materialize(base.baseTreeSha, workDir);
          writeFileSync(
            join(workDir, "price.ts"),
            "export const total = (p: number, d: number) => Math.max(0, p - d);\n",
          );
          writeFileSync(join(workDir, "price.test.ts"), "// test\n");
          return yield* ts.snapshot(workDir, base.baseTreeSha);
        }).pipe(
          Effect.provide(
            treeStoreLayer({ gitDir: stateDirs.dirs.trees, scratch: stateDirs.dirs.scratch }),
          ),
        ),
      );

      const dbLayer = Layer.merge(storeLayer(stateDirs.dirs.db), bellsLayer);
      const resumeAt = Date.now() + 60_000;

      // 1. startDoPlan suspends on quota at test_author -> exitCode 75
      const suspended = await Effect.runPromise(
        startDoPlan({
          home,
          planId,
          confirmed: true,
          say: () => Effect.void,
          warn: () => Effect.void,
          driveLive: () =>
            Effect.gen(function* () {
              yield* startRun({
                runId,
                graph: validated.graph,
                cast: validated.cast,
                policy: validated.policy,
                instructions: validated.instructions,
                quota: validated.quota,
                mode: "simulate",
                env: { ...ENV, baseTreeSha: base.baseTreeSha },
              });
              yield* Effect.orDie(
                append(runId, [
                  {
                    type: "run.held",
                    scope: [],
                    data: {
                      mode: "suspended",
                      parts: [
                        {
                          nodeId: "test_author",
                          scope: [],
                          vendor: "openai",
                          model: "gpt-6-luna",
                          why: "quota_exhausted",
                          resumeAt,
                        },
                      ],
                    },
                  },
                ]),
              );
              return {
                status: "suspended",
                asOfSeq: 2,
                held: {
                  mode: "suspended" as const,
                  parts: [
                    {
                      nodeId: "test_author",
                      scope: [],
                      vendor: "openai" as const,
                      model: "gpt-6-luna",
                      why: "quota_exhausted" as const,
                      resumeAt,
                    },
                  ],
                },
              };
            }).pipe(Effect.provide(dbLayer), Effect.orDie),
        }),
      );
      expect(suspended.exitCode).toBe(75);
      expect(suspended.text).toContain("テストを先に作る");

      // 2. resumeDoPlan runs test_author -> impl -> unit -> judge ask -> opens Gate human (exitCode 10)
      const asked = await Effect.runPromise(
        resumeDoPlan({
          home,
          planId,
          say: () => Effect.void,
          driveLive: () =>
            Effect.gen(function* () {
              const store = yield* Effect.context<Store>();
              const parts = Layer.mergeAll(
                Layer.succeed(AiExecutor, {
                  run: (aiReq) =>
                    Effect.gen(function* () {
                      if (aiReq.node.id === "test_author") {
                        yield* seal(aiReq.execId, "done", SAMPLE_TEST_AUTHOR_OUTPUT).pipe(
                          Effect.orDie,
                          Effect.provide(store),
                        );
                        return {
                          _tag: "submitted" as const,
                          treeSha: nextTreeSha,
                          tokens: 1,
                          costUsd: 0,
                        };
                      }
                      if (aiReq.node.id === "impl") {
                        yield* seal(aiReq.execId, "done", { summary: "割引計算を修正" }).pipe(
                          Effect.orDie,
                          Effect.provide(store),
                        );
                        return {
                          _tag: "submitted" as const,
                          treeSha: nextTreeSha,
                          tokens: 1,
                          costUsd: 0,
                        };
                      }
                      yield* seal(aiReq.execId, "ask", { reason: "確認してください" }).pipe(
                        Effect.orDie,
                        Effect.provide(store),
                      );
                      return {
                        _tag: "submitted" as const,
                        treeSha: aiReq.inputTreeSha,
                        tokens: 1,
                        costUsd: 0,
                      };
                    }),
                  seal: () => Effect.die("unexpected"),
                }),
                Layer.succeed(ToolRunner, {
                  fingerprint: Effect.succeed({
                    toolchainDigest: ENV.toolchainDigest,
                    depsDigest: ENV.depsDigest,
                  }),
                  check: () => Effect.succeed({ _tag: "exited" as const, port: "pass" }),
                }),
                Layer.succeed(GateDesk, {
                  present: () => Effect.void,
                  look: () =>
                    Effect.succeed({
                      risk: LOW_RISK,
                      diff: { text: "diff --git a/price.ts b/price.ts\n+fix\n", isCut: false },
                    }),
                }),
                Layer.succeed(ReviewedFiles, { read: () => Effect.succeed(new Map()) }),
                Layer.succeed(Shipper, { ship: () => Effect.die("unused") }),
                Layer.succeed(MapSource, { keys: () => Effect.die("unused") }),
                Layer.succeed(BrokerHost, {
                  open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
                }),
                Layer.succeed(Secrets, { capability: (id) => Effect.succeed(`cap-${id}`) }),
              );
              const finalState = yield* drive(runId, "simulate").pipe(Effect.provide(parts));
              return { status: "waiting_gate", asOfSeq: finalState.run.asOfSeq };
            }).pipe(Effect.provide(dbLayer), Effect.orDie),
        }),
      );
      expect(asked.exitCode).toBe(10);
      expect(asked.text).toContain(
        "条件 1, 2: packages/billing/src/pricing/discounts/calculate-total.test.ts",
      );
      expect(asked.text).toContain("画面の見た目の崩れは自動テストでは判定できないため");
      expect(asked.json.testAuthor).toMatchObject({
        summary: SAMPLE_TEST_AUTHOR_OUTPUT.summary,
        tests: SAMPLE_TEST_AUTHOR_OUTPUT.tests,
        notCovered: SAMPLE_TEST_AUTHOR_OUTPUT.notCovered,
      });
    });
  });
});
