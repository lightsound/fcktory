import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Fiber, Layer, Result } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import { buildDoFlow, decideTestFirst } from "../../src/do/flows.ts";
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
import { evaluateDoOutcome, type ExpectedRunSpec } from "../../src/do/outcome.ts";
import {
  planWorkflowOf,
  readDoPlan,
  saveDoPlan,
  specSha256Of,
  type DoPlanRecord,
} from "../../src/do/plan-store.ts";
import {
  BUILT_IN,
  decodeRecipe,
  recipeDigest,
  recipeProblems,
  RecipeSchema,
  recipeWarnings,
} from "../../src/do/recipe.ts";
import { aiNodeLabel, renderDoReport } from "../../src/do/report.ts";
import type { DoRequest } from "../../src/do/request.ts";
import { resumeDoPlan, statusDoPlans } from "../../src/do/run.ts";
import {
  mergeDoSettings,
  type LoadedDoSettings,
  type OverrideSettings,
  type RepoSettings,
  type ResolvedDoSettings,
} from "../../src/do/settings.ts";
import { buildDoSpec, validateDoSpec } from "../../src/do/spec.ts";
import { buildDoSummary } from "../../src/do/summary.ts";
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
import type { RoleBinding } from "../../src/ir/types.ts";
import type { DurableEvent, FailureKind, GateRiskReport } from "../../src/schema/types.ts";
import { append, bellsLayer, readRunEvents } from "../../src/store/events.ts";
import { seal } from "../../src/store/executions.ts";
import { layer as storeLayer } from "../../src/store/sql.ts";
import { ENV } from "../support/hand-log.ts";
import { type Store, withStore } from "../support/harness.ts";

const BASE_COMMIT = "1".repeat(40);
const BASE_TREE = "0".repeat(40);
const SPEC_TREE = "a".repeat(40);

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

const IMPL_REQ: DoRequest = {
  request: "ボタンの色を修正してほしい",
  flow: "implement",
  flowReason: "UI修正",
  criteria: ["ボタンが青になる"],
  start: { ask: false, reason: "軽微" },
};

const INV_REQ: DoRequest = {
  request: "構成を調べてほしい",
  flow: "investigate",
  flowReason: "調査",
  criteria: ["構成が分かる"],
  start: { ask: false, reason: "読み取り専用" },
};

const CLEAN_REVIEW: ReviewV1 = { findings: [], cleared: [], prior: [] };
const FILE_TEXT = Array.from({ length: 10 }, (_, i) => `line ${i + 1};`).join("\n") + "\n";

const LOW_RISK: GateRiskReport = {
  tier: "tier0",
  reasons: ["small change"],
  changedPaths: ["a.ts", "README.md"],
  deletedPaths: [],
  protectedHits: [],
};

const DOCS_RECIPE: Recipe = workflow({
  name: "impl-with-docs",
  kind: "implement",
  description: "実装の後に文書も直す工程",
  steps: [
    testFirst(),
    rounds([
      implement(),
      ai({
        id: "docs",
        label: "文書更新",
        instructions: "実装の変更に合わせて README.md と docs/ を更新する。",
        access: "write",
      }),
      tests(),
      review(),
    ]),
  ],
});

const DESIGN_READ_RECIPE: Recipe = workflow({
  name: "design-then-impl",
  kind: "implement",
  description: "先に設計を読むだけで考える工程",
  steps: [
    ai({
      id: "design",
      label: "設計メモ",
      instructions: "変更前に関連コードと設計方針を整理し、要約にまとめる。",
      access: "read",
    }),
    rounds([implement(), tests(), review()]),
  ],
});

const CAN_REJECT_RECIPE: Recipe = workflow({
  name: "impl-with-sec-gate",
  kind: "implement",
  description: "実装の後にセキュリティ観点の確認を挟む工程",
  steps: [
    rounds([
      implement(),
      tests(),
      ai({
        id: "sec",
        label: "秘密・権限の確認",
        instructions: "秘密鍵や危険な権限設定が紛れ込んでいないか確認する。",
        access: "read",
        canReject: true,
        minutes: 10,
      }),
      review(),
    ]),
  ],
});

const INV_CUSTOM_RECIPE: Recipe = workflow({
  name: "deep-investigate",
  kind: "investigate",
  description: "事前整理と追加確認を含む調査工程",
  steps: [
    ai({
      id: "scope",
      label: "調査範囲の整理",
      instructions: "対象ディレクトリと読むべき主要ファイルを一覧化する。",
      access: "read",
      webSearch: false,
    }),
    rounds([
      investigate(),
      check(),
      ai({
        id: "factcheck",
        label: "追加の妥当性確認",
        instructions: "結論と前提に飛躍がないか確認する。",
        access: "read",
        canReject: true,
        agent: CLAUDE_SONNET,
      }),
    ]),
  ],
});

const reseq = (events: ReadonlyArray<DurableEvent>): ReadonlyArray<DurableEvent> =>
  events.map((e, i) => ({ ...e, seq: i + 1 }) as DurableEvent);

const withTempDir = async <A>(fn: (dir: string) => Promise<A> | A): Promise<A> => {
  const realTmp = realpathSync.native(tmpdir());
  const base = Buffer.byteLength(realTmp, "utf8") <= 40 ? realTmp : "/tmp";
  const dir = realpathSync.native(mkdtempSync(join(base, "fs4-")));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

type AiHandler = (req: {
  readonly nodeId: string;
  readonly callCount: number;
  readonly input: AiInput;
}) =>
  | { readonly port: string; readonly output: unknown; readonly treeSha?: string }
  | { readonly failed: FailureKind; readonly detail?: string };

const simulateRecipeRun = (options: {
  readonly recipe?: Recipe;
  readonly repo?: RepoSettings;
  readonly override?: OverrideSettings;
  readonly request?: DoRequest;
  readonly onAi: AiHandler;
  readonly onTool?: (checkId: string, callCount: number) => "pass" | "fail";
  readonly gateAnswers?: ReadonlyArray<string>;
}) =>
  withStore(
    Effect.gen(function* () {
      const { settings } = yield* mergeDoSettings({
        ...(options.repo === undefined ? {} : { repo: options.repo }),
        ...(options.override === undefined ? {} : { override: options.override }),
      });
      const req = options.request ?? IMPL_REQ;
      const spec = buildDoSpec(settings, req, BASE_TREE, options.recipe);
      const validated = yield* validateDoSpec(spec);
      const policyDigest = yield* policyDigestOf(validated.policy);

      const runId = "sim-s4-1";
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
      const seenInputs = new Map<string, Array<AiInput>>();
      const openedGates: Array<string> = [];
      const gateQueue = [...(options.gateAnswers ?? ["approve"])];
      let treeSeq = 0;

      const parts = Layer.mergeAll(
        Layer.succeed(AiExecutor, {
          run: (aiReq) =>
            Effect.gen(function* () {
              const n = (counts.get(aiReq.node.id) ?? 0) + 1;
              counts.set(aiReq.node.id, n);
              order.push(aiReq.node.id);
              const list = seenInputs.get(aiReq.node.id) ?? [];
              list.push(aiReq.input);
              seenInputs.set(aiReq.node.id, list);
              const reply = options.onAi({
                nodeId: aiReq.node.id,
                callCount: n,
                input: aiReq.input,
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
              openedGates.push(gateReq.node.id);
              order.push(`gate:${gateReq.node.id}`);
              const port = gateQueue.shift() ?? "approve";
              yield* append(runId, [
                {
                  type: "gate.resolved",
                  scope: gateReq.scope,
                  nodeId: gateReq.node.id,
                  data: {
                    gateId: gateReq.gateId,
                    port,
                    attestation: {
                      kind: "human_approval" as const,
                      gateId: gateReq.gateId,
                      port,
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
              diff: { text: "diff --git a/a.ts b/a.ts\n+change\n", isCut: false },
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

      const wf = planWorkflowOf(options.recipe);
      const plan: DoPlanRecord = {
        version: 1,
        planId: "p-s4-1",
        createdAt: "2026-12-26T00:00:00.000Z",
        request: req,
        settings,
        spec,
        ...(wf === undefined ? {} : { workflow: wf }),
        worktreeRoot: "/tmp/repo",
        repoRoot: "/tmp/repo",
        baseCommitSha: BASE_COMMIT,
        baseTreeSha: BASE_TREE,
        runId,
        summary: "summary",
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
      return { finalState, order, seenInputs, openedGates, log, plan, expected, spec };
    }),
  );

describe("stage 4-1: built-in spec SHA-256 immutability (10 combinations) & legacy plan", () => {
  // Captured from main (69b7c65), whose code has no recipes, before refactoring flows.ts / spec.ts / words.ts.
  const PINNED_SHA256: ReadonlyArray<{
    readonly name: string;
    readonly layers: Parameters<typeof mergeDoSettings>[0];
    readonly req: DoRequest;
    readonly expectedSha: string;
    readonly transform?: (s: ResolvedDoSettings) => ResolvedDoSettings;
  }> = [
    {
      name: "impl-default",
      layers: {},
      req: IMPL_REQ,
      expectedSha: "d2067efb61ddfaa38d1daa106aa1213c2ba918bd237ddb1af3c54c1c4196060f",
    },
    {
      name: "impl-with-tests-and-testFirst",
      layers: {
        repo: { visibility: "private", tests: [{ id: "unit", command: ["node", "--test"] }] },
      },
      req: IMPL_REQ,
      expectedSha: "5ea5bef182def5c436a2c39ac09c6eada19dc51f87f331c20c1978c2ba20b2e8",
    },
    {
      name: "impl-testFirst-never-webSearch-false",
      layers: {
        repo: {
          visibility: "private",
          tests: [{ id: "unit", command: ["node", "--test"] }],
          testFirst: "never",
          webSearch: false,
        },
      },
      req: IMPL_REQ,
      expectedSha: "30060097cd38bd9d03b7742b1b12e2e9127ef1ce9c940123cea99a7b55d1e1a0",
    },
    {
      name: "impl-no-review-no-tests-finish-never",
      layers: {
        repo: {
          visibility: "private",
          confirm: { finish: "never" },
          agents: { review: [], verify: [] },
        },
      },
      req: IMPL_REQ,
      expectedSha: "6766a9e6d87ae1a815c3f8cd2b212771cd7d3b5ca72b2d7f06e7c233c6c59595",
    },
    {
      name: "impl-finish-always-same-vendor",
      layers: {
        repo: {
          visibility: "private",
          confirm: { finish: "always" },
          agents: { review: [CLAUDE_SONNET], verify: [] },
        },
      },
      req: IMPL_REQ,
      expectedSha: "b026788089357014eee5660a6d78eded956f3df4715a246bb88f655cfbb11a33",
    },
    {
      name: "impl-legacy-unset-testFirst-webSearch",
      layers: {
        repo: { visibility: "private", tests: [{ id: "unit", command: ["node", "--test"] }] },
      },
      req: IMPL_REQ,
      expectedSha: "30060097cd38bd9d03b7742b1b12e2e9127ef1ce9c940123cea99a7b55d1e1a0",
      transform: (s) => {
        const { testFirst: _a, webSearch: _b, ...rest } = s;
        return rest;
      },
    },
    {
      name: "inv-default-webSearch-true",
      layers: {},
      req: INV_REQ,
      expectedSha: "809e9a27c810ccb22b5f8f26e183367d51aef4e9418e2a085369bd894e9bda07",
    },
    {
      name: "inv-webSearch-false-finish-always",
      layers: { repo: { visibility: "private", webSearch: false, confirm: { finish: "always" } } },
      req: INV_REQ,
      expectedSha: "8dd9b7907b1897d200962243ee4aa7388b67b2819017db818568b20d67b996dc",
    },
    {
      name: "inv-finish-never-same-vendor",
      layers: {
        repo: {
          visibility: "private",
          confirm: { finish: "never" },
          agents: { check: CLAUDE_SONNET },
        },
      },
      req: INV_REQ,
      expectedSha: "8e6b969a8c68f75664f9b15d2d5fe0a502be56e43fd0135daf48b7c85c1114c9",
    },
    {
      name: "inv-legacy-unset-webSearch",
      layers: { repo: { visibility: "private" } },
      req: INV_REQ,
      expectedSha: "75eb0091563d7cc7b1ace070b218f186602e633d460743669d2677d09b441362",
      transform: (s) => {
        const { webSearch: _b, ...rest } = s;
        return rest;
      },
    },
  ];

  /** As it was before a step cut off by a lost lease was done once more: nothing else changed. */
  const beforeLeaseRetry = (spec: ReturnType<typeof buildDoSpec>): typeof spec => {
    const text = JSON.stringify(spec);
    const then = text.replaceAll('"on":["no_submit","lease_lost"]', '"on":["no_submit"]');
    expect(then).not.toBe(text);
    return JSON.parse(then) as typeof spec;
  };

  it.each(PINNED_SHA256)(
    "produces byte-identical spec SHA-256 for $name (both omitted and explicit BUILT_IN)",
    ({ layers, req, expectedSha, transform }) => {
      // As a plan from before stage 6 ② has them: with no word of `commands`.
      const { commands: _, ...before } = Effect.runSync(mergeDoSettings(layers)).settings;
      const settings = transform === undefined ? before : transform(before);
      const specOmitted = buildDoSpec(settings, req, SPEC_TREE);
      const specBuiltIn = buildDoSpec(settings, req, SPEC_TREE, BUILT_IN[req.flow]);
      expect(specSha256Of(beforeLeaseRetry(specOmitted))).toBe(expectedSha);
      expect(specSha256Of(specBuiltIn)).toBe(specSha256Of(specOmitted));
    },
  );

  it("reads a legacy plan without workflow field and keeps the identical spec SHA-256", async () => {
    await withTempDir(async (home) => {
      const {
        settings: { commands: _, ...settings },
      } = Effect.runSync(
        mergeDoSettings({
          repo: { visibility: "private", tests: [{ id: "unit", command: ["node", "--test"] }] },
        }),
      );
      const spec = beforeLeaseRetry(buildDoSpec(settings, IMPL_REQ, SPEC_TREE));
      const sha = specSha256Of(spec);
      const legacyPlan: DoPlanRecord = {
        version: 1,
        planId: "p-legacy-1",
        createdAt: "2026-12-20T00:00:00.000Z",
        request: IMPL_REQ,
        settings,
        spec,
        worktreeRoot: "/tmp/repo",
        repoRoot: "/tmp/repo",
        baseCommitSha: BASE_COMMIT,
        baseTreeSha: SPEC_TREE,
        runId: "run-p-legacy-1",
        summary: "legacy summary",
        askBeforeStart: false,
        specSha256: sha,
      };
      Effect.runSync(saveDoPlan(home, legacyPlan));
      const loaded = await Effect.runPromise(readDoPlan(home, "p-legacy-1"));
      expect(loaded.workflow).toBeUndefined();
      expect(loaded.specSha256).toBe(
        "5ea5bef182def5c436a2c39ac09c6eada19dc51f87f331c20c1978c2ba20b2e8",
      );
    });
  });
});

describe("stage 4-1: kit.ts standalone purity, type lock, and recipe schema/rules", () => {
  it("kit.ts has zero import statements and matches RecipeSchema type exactly", () => {
    const src = readFileSync(join(import.meta.dirname, "../../src/do/kit.ts"), "utf8");
    expect(src).not.toMatch(/^\s*import\b/m);
    expectTypeOf<typeof RecipeSchema.Type>().toEqualTypeOf<Recipe>();
  });

  it("decodes recipes authored with kit.ts cleanly and computes canonical recipeDigest", () => {
    for (const r of [DOCS_RECIPE, DESIGN_READ_RECIPE, CAN_REJECT_RECIPE, INV_CUSTOM_RECIPE]) {
      const decoded = Effect.runSync(decodeRecipe(r));
      expect(decoded).toEqual(r);
      expect(recipeProblems(decoded)).toEqual([]);
      expect(recipeDigest(decoded)).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(recipeProblems(BUILT_IN.implement)).toEqual([]);
    expect(recipeProblems(BUILT_IN.investigate)).toEqual([]);
    // Digest is independent of JS key insertion order.
    const reordered = {
      steps: DOCS_RECIPE.steps,
      description: DOCS_RECIPE.description,
      kind: DOCS_RECIPE.kind,
      name: DOCS_RECIPE.name,
      version: DOCS_RECIPE.version,
    };
    expect(recipeDigest(reordered)).toBe(recipeDigest(DOCS_RECIPE));
  });

  it("refuses unknown keys, reserved names, bad ids, control/hidden chars, bad minutes, and >8 custom steps", () => {
    const badInputs: ReadonlyArray<readonly [string, unknown]> = [
      ["unknown top-level key", { ...DOCS_RECIPE, extra: 1 }],
      [
        "unknown rounds key",
        {
          ...DOCS_RECIPE,
          steps: [{ step: "rounds", steps: [implement()], extra: true }],
        },
      ],
      [
        "unknown ai key",
        {
          ...DOCS_RECIPE,
          steps: [
            {
              step: "rounds",
              steps: [
                implement(),
                {
                  step: "ai",
                  id: "x",
                  label: "L",
                  instructions: "do",
                  access: "read",
                  unknown: 1,
                },
              ],
            },
          ],
        },
      ],
      [
        "unknown built-in step key",
        { ...DOCS_RECIPE, steps: [{ step: "rounds", steps: [{ step: "implement", extra: 1 }] }] },
      ],
      ["reserved name implement", { ...DOCS_RECIPE, name: "implement" }],
      ["reserved name investigate", { ...DOCS_RECIPE, name: "investigate" }],
      ["reserved name do", { ...DOCS_RECIPE, name: "do" }],
      ["reserved name default", { ...DOCS_RECIPE, name: "default" }],
      ["uppercase name", { ...DOCS_RECIPE, name: "BadName" }],
      ["digit-leading name", { ...DOCS_RECIPE, name: "1abc" }],
      ["name > 40 chars", { ...DOCS_RECIPE, name: `a${"b".repeat(40)}` }],
      ["description empty", { ...DOCS_RECIPE, description: "" }],
      ["description > 400 chars", { ...DOCS_RECIPE, description: "あ".repeat(401) }],
      ["description with newline", { ...DOCS_RECIPE, description: "line1\nline2" }],
      ["description with hidden char", { ...DOCS_RECIPE, description: "ok\u200B" }],
      [
        "id > 24 chars",
        workflow({
          name: "ok-name",
          kind: "implement",
          description: "desc",
          steps: [
            rounds([
              implement(),
              ai({ id: `a${"b".repeat(24)}`, label: "L", instructions: "ok", access: "read" }),
            ]),
          ],
        }),
      ],
      [
        "label > 40 chars",
        workflow({
          name: "ok-name",
          kind: "implement",
          description: "desc",
          steps: [
            rounds([
              implement(),
              ai({ id: "a", label: "あ".repeat(41), instructions: "ok", access: "read" }),
            ]),
          ],
        }),
      ],
      [
        "label with newline",
        workflow({
          name: "ok-name",
          kind: "implement",
          description: "desc",
          steps: [
            rounds([
              implement(),
              ai({ id: "a", label: "1行目\n2行目", instructions: "ok", access: "read" }),
            ]),
          ],
        }),
      ],
      [
        "label with bidi invisible char",
        workflow({
          name: "ok-name",
          kind: "implement",
          description: "desc",
          steps: [
            rounds([
              implement(),
              ai({ id: "a", label: "確認\u202E", instructions: "ok", access: "read" }),
            ]),
          ],
        }),
      ],
      [
        "instructions with CR",
        workflow({
          name: "ok-name",
          kind: "implement",
          description: "desc",
          steps: [
            rounds([
              implement(),
              ai({ id: "a", label: "L", instructions: "a\r\nb", access: "read" }),
            ]),
          ],
        }),
      ],
      [
        "instructions with hidden char",
        workflow({
          name: "ok-name",
          kind: "implement",
          description: "desc",
          steps: [
            rounds([
              implement(),
              ai({ id: "a", label: "L", instructions: "ok\u3164", access: "read" }),
            ]),
          ],
        }),
      ],
      [
        "instructions > 8000 chars",
        workflow({
          name: "ok-name",
          kind: "implement",
          description: "desc",
          steps: [
            rounds([
              implement(),
              ai({ id: "a", label: "L", instructions: "あ".repeat(8001), access: "read" }),
            ]),
          ],
        }),
      ],
      [
        "canReject: false",
        {
          ...DOCS_RECIPE,
          steps: [
            {
              step: "rounds",
              steps: [
                implement(),
                {
                  step: "ai",
                  id: "a",
                  label: "L",
                  instructions: "ok",
                  access: "read",
                  canReject: false,
                },
              ],
            },
          ],
        },
      ],
      [
        "minutes = 0",
        workflow({
          name: "ok-name",
          kind: "implement",
          description: "desc",
          steps: [
            rounds([
              implement(),
              ai({ id: "a", label: "L", instructions: "ok", access: "read", minutes: 0 }),
            ]),
          ],
        }),
      ],
      [
        "minutes = 61",
        workflow({
          name: "ok-name",
          kind: "implement",
          description: "desc",
          steps: [
            rounds([
              implement(),
              ai({ id: "a", label: "L", instructions: "ok", access: "read", minutes: 61 }),
            ]),
          ],
        }),
      ],
      [
        "duplicate ids across top-level and rounds",
        workflow({
          name: "ok-name",
          kind: "implement",
          description: "desc",
          steps: [
            ai({ id: "dup", label: "前", instructions: "ok", access: "read" }),
            rounds([
              implement(),
              ai({ id: "dup", label: "後", instructions: "ok", access: "read" }),
            ]),
          ],
        }),
      ],
      [
        "9 custom ai steps (> 8)",
        workflow({
          name: "ok-name",
          kind: "implement",
          description: "desc",
          steps: [
            rounds([
              implement(),
              ...Array.from({ length: 9 }, (_, i) =>
                ai({ id: `s${i + 1}`, label: `手順${i + 1}`, instructions: "ok", access: "read" }),
              ),
            ]),
          ],
        }),
      ],
    ];

    for (const [label, raw] of badInputs) {
      const res = Effect.runSync(Effect.result(decodeRecipe(raw)));
      expect(Result.isFailure(res), `expected decodeRecipe to reject: ${label}`).toBe(true);
    }

    // Valid multiline instructions with \n and \t and exactly 8 custom steps passes.
    const eightSteps = workflow({
      name: "eight-steps",
      kind: "implement",
      description: "8 個の自由な手順",
      steps: [
        ai({ id: "s1", label: "手順1", instructions: "1行目\n\t2行目", access: "read" }),
        rounds([
          implement(),
          ...Array.from({ length: 7 }, (_, i) =>
            ai({
              id: `s${i + 2}`,
              label: `手順${i + 2}`,
              instructions: "確認する",
              access: "read",
            }),
          ),
        ]),
      ],
    });
    expect(Result.isSuccess(Effect.runSync(Effect.result(decodeRecipe(eightSteps))))).toBe(true);
  });

  it("recipeProblems reports every structural rule violation and accepts every valid counter-example", () => {
    const invalidCases: ReadonlyArray<readonly [string, Recipe]> = [
      [
        "no rounds",
        workflow({ name: "a", kind: "implement", description: "d", steps: [testFirst()] }),
      ],
      [
        "two rounds",
        workflow({
          name: "a",
          kind: "implement",
          description: "d",
          steps: [rounds([implement()]), rounds([implement()])],
        }),
      ],
      [
        "rounds not last",
        workflow({
          name: "a",
          kind: "implement",
          description: "d",
          steps: [
            rounds([implement()]),
            ai({ id: "after", label: "後", instructions: "ok", access: "read" }),
          ],
        }),
      ],
      [
        "two testFirst",
        workflow({
          name: "a",
          kind: "implement",
          description: "d",
          steps: [testFirst(), testFirst(), rounds([implement()])],
        }),
      ],
      [
        "testFirst in investigate",
        workflow({
          name: "a",
          kind: "investigate",
          description: "d",
          steps: [testFirst(), rounds([investigate(), check()])],
        }),
      ],
      [
        "write ai before rounds",
        workflow({
          name: "a",
          kind: "implement",
          description: "d",
          steps: [
            ai({ id: "pre", label: "前", instructions: "ok", access: "write" }),
            rounds([implement()]),
          ],
        }),
      ],
      [
        "canReject ai before rounds",
        workflow({
          name: "a",
          kind: "implement",
          description: "d",
          steps: [
            ai({ id: "pre", label: "前", instructions: "ok", access: "read", canReject: true }),
            rounds([implement()]),
          ],
        }),
      ],
      [
        "canReject on write inside rounds",
        workflow({
          name: "a",
          kind: "implement",
          description: "d",
          steps: [
            rounds([
              implement(),
              ai({ id: "w", label: "書", instructions: "ok", access: "write", canReject: true }),
            ]),
          ],
        }),
      ],
      [
        "implement missing in implement rounds",
        workflow({ name: "a", kind: "implement", description: "d", steps: [rounds([tests()])] }),
      ],
      [
        "two implement in implement rounds",
        workflow({
          name: "a",
          kind: "implement",
          description: "d",
          steps: [rounds([implement(), implement()])],
        }),
      ],
      [
        "two tests in implement rounds",
        workflow({
          name: "a",
          kind: "implement",
          description: "d",
          steps: [rounds([implement(), tests(), tests()])],
        }),
      ],
      [
        "two review in implement rounds",
        workflow({
          name: "a",
          kind: "implement",
          description: "d",
          steps: [rounds([implement(), review(), review()])],
        }),
      ],
      [
        "investigate inside implement",
        workflow({
          name: "a",
          kind: "implement",
          description: "d",
          steps: [rounds([implement(), investigate()])],
        }),
      ],
      [
        "check inside implement",
        workflow({
          name: "a",
          kind: "implement",
          description: "d",
          steps: [rounds([implement(), check()])],
        }),
      ],
      [
        "write ai after tests",
        workflow({
          name: "a",
          kind: "implement",
          description: "d",
          steps: [
            rounds([
              implement(),
              tests(),
              ai({ id: "docs", label: "文書", instructions: "ok", access: "write" }),
            ]),
          ],
        }),
      ],
      [
        "write ai after review",
        workflow({
          name: "a",
          kind: "implement",
          description: "d",
          steps: [
            rounds([
              implement(),
              review(),
              ai({ id: "docs", label: "文書", instructions: "ok", access: "write" }),
            ]),
          ],
        }),
      ],
      [
        "write ai after canReject",
        workflow({
          name: "a",
          kind: "implement",
          description: "d",
          steps: [
            rounds([
              implement(),
              ai({
                id: "gate",
                label: "確認",
                instructions: "ok",
                access: "read",
                canReject: true,
              }),
              ai({ id: "docs", label: "文書", instructions: "ok", access: "write" }),
            ]),
          ],
        }),
      ],
      [
        "implement after tests",
        workflow({
          name: "a",
          kind: "implement",
          description: "d",
          steps: [rounds([tests(), implement()])],
        }),
      ],
      [
        "investigate missing check",
        workflow({
          name: "a",
          kind: "investigate",
          description: "d",
          steps: [rounds([investigate()])],
        }),
      ],
      [
        "investigate check before investigate",
        workflow({
          name: "a",
          kind: "investigate",
          description: "d",
          steps: [rounds([check(), investigate()])],
        }),
      ],
      [
        "investigate with write ai",
        workflow({
          name: "a",
          kind: "investigate",
          description: "d",
          steps: [
            rounds([
              investigate(),
              check(),
              ai({ id: "w", label: "書", instructions: "ok", access: "write" }),
            ]),
          ],
        }),
      ],
      [
        "investigate with implement/tests/review",
        workflow({
          name: "a",
          kind: "investigate",
          description: "d",
          steps: [rounds([investigate(), check(), tests()])],
        }),
      ],
      [
        "investigate with canReject before investigate",
        workflow({
          name: "a",
          kind: "investigate",
          description: "d",
          steps: [
            rounds([
              ai({ id: "early", label: "先", instructions: "ok", access: "read", canReject: true }),
              investigate(),
              check(),
            ]),
          ],
        }),
      ],
    ];

    for (const [label, recipe] of invalidCases) {
      const probs = recipeProblems(recipe);
      expect(probs.length, `expected recipeProblems for: ${label}`).toBeGreaterThan(0);
    }
  });

  it("recipeWarnings warns for implement recipes missing tests, review, or testFirst", () => {
    expect(recipeWarnings(BUILT_IN.implement)).toEqual([]);
    expect(recipeWarnings(BUILT_IN.investigate)).toEqual([]);

    const bareImpl = workflow({
      name: "bare-impl",
      kind: "implement",
      description: "最小の実装工程",
      steps: [rounds([implement()])],
    });
    const warns = recipeWarnings(bareImpl);
    expect(warns).toHaveLength(3);
    expect(warns.some((w) => w.includes("tests") || w.includes("テスト"))).toBe(true);
    expect(warns.some((w) => w.includes("review") || w.includes("審査"))).toBe(true);
    expect(warns.some((w) => w.includes("testFirst") || w.includes("先"))).toBe(true);
  });
});

describe("stage 4-1: buildDoFlow / buildDoSpec / words / decideTestFirst", () => {
  it("refuses mismatched request.flow and recipe.kind", () => {
    const { settings } = Effect.runSync(mergeDoSettings({}));
    expect(() => buildDoFlow(settings, INV_REQ, DOCS_RECIPE)).toThrow();
    expect(() => buildDoSpec(settings, INV_REQ, BASE_TREE, DOCS_RECIPE)).toThrow();
    expect(() => buildDoSpec(settings, IMPL_REQ, BASE_TREE, INV_CUSTOM_RECIPE)).toThrow();
  });

  it("disables testFirst when recipe omits testFirst even if settings.testFirst is always", () => {
    const { settings } = Effect.runSync(
      mergeDoSettings({
        repo: {
          visibility: "private",
          testFirst: "always",
          tests: [{ id: "unit", command: ["node", "--test"] }],
        },
      }),
    );
    expect(decideTestFirst(settings, IMPL_REQ, DOCS_RECIPE).enabled).toBe(true);
    expect(decideTestFirst(settings, IMPL_REQ, CAN_REJECT_RECIPE).enabled).toBe(false);
    const spec = buildDoSpec(settings, IMPL_REQ, BASE_TREE, CAN_REJECT_RECIPE);
    expect(spec.cast["@test_author"]).toBeUndefined();
    expect(spec.instructions["test_author"]).toBeUndefined();
  });

  it("wires custom step metadata, webSearch rules, and workflow instructions properly", async () => {
    const { settings } = Effect.runSync(
      mergeDoSettings({
        repo: {
          visibility: "private",
          webSearch: true,
          tests: [{ id: "unit", command: ["node", "--test"] }],
        },
      }),
    );
    const spec = buildDoSpec(settings, INV_REQ, BASE_TREE, INV_CUSTOM_RECIPE);
    const validated = await Effect.runPromise(validateDoSpec(spec));

    // step_scope has webSearch: false -> no webSearch flag; step_factcheck inherits true -> webSearch: true
    const scopeNode = validated.graph.nodes["step_scope"];
    const factNode = validated.graph.nodes["step_factcheck"];
    expect(scopeNode?.kind).toBe("ai");
    expect(factNode?.kind).toBe("ai");
    if (scopeNode?.kind === "ai" && factNode?.kind === "ai") {
      expect(scopeNode.executorId).toBe("step_scope");
      expect(scopeNode.executorDigest).toBe("do-step-v1");
      expect(scopeNode.role).toBe("@step_scope");
      expect(scopeNode.workspace).toBe("readonly");
      expect(scopeNode.station).toBe("design_room");
      expect(scopeNode.timeoutMs).toBe(15 * 60_000);
      expect(scopeNode.webSearch).toBeUndefined();

      expect(factNode.executorId).toBe("step_factcheck");
      expect(factNode.executorDigest).toBe("do-step-v1");
      expect(factNode.role).toBe("@step_factcheck");
      expect(factNode.workspace).toBe("readonly");
      expect(factNode.station).toBe("lab_deep");
      expect(factNode.timeoutMs).toBe(15 * 60_000);
      expect(factNode.webSearch).toBe(true);
    }

    // Default agent for read step is agents.check; explicit agent overrides it.
    expect(spec.cast["@step_scope"]).toEqual(GPT_LUNA);
    expect(spec.cast["@step_factcheck"]).toEqual(CLAUDE_SONNET);

    // Instructions include workflow section for built-in roles when custom steps exist.
    expect(spec.instructions["investigate"]).toContain("## この工程の手順");
    expect(spec.instructions["check"]).toContain("## この工程の手順");
    expect(spec.instructions["judge"]).toContain("## この工程の手順");
    expect(spec.instructions["judge"]).toContain(
      "どの手順の変更も、その手順の指示の範囲なら頼まれた変更に含める",
    );
    expect(spec.instructions["step_scope"]).toContain("調査範囲の整理");
    expect(spec.instructions["step_scope"]).not.toContain("## Web 検索の使い方");
    expect(spec.instructions["step_factcheck"]).toContain(
      "不合格にするのは、この手順の指示に照らして直すべき具体的な問題があるときだけ",
    );
    expect(spec.instructions["step_factcheck"]).toContain("## Web 検索の使い方");

    // Write custom step gets write rules and impl/review/judge get workflow section.
    const docsSpec = buildDoSpec(settings, IMPL_REQ, BASE_TREE, DOCS_RECIPE);
    expect(docsSpec.instructions["step_docs"]).toContain("この手順の指示の範囲だけを変える");
    // The first real run stopped at its owner over "no README unless the user asks for it".
    for (const role of ["impl", "review", "verify", "judge", "step_docs"]) {
      expect(docsSpec.instructions[role], role).toContain("持ち主がはっきり頼んだこととして扱う");
    }
    expect(docsSpec.instructions["impl"]).toContain(
      "後の手順がする仕事（例：文書）は、そこに任せてよい",
    );
    expect(docsSpec.instructions["review"]).toContain(
      "どの手順の変更も、その手順の指示の範囲なら頼まれた変更に含める",
    );
    expect(docsSpec.instructions["verify"]).toContain("## この工程の手順");
    expect(docsSpec.instructions["judge"]).toContain("## この工程の手順");
  });
});

describe("stage 4-1: 4 end-to-end simulations (validateDoSpec + drive + outcome + report)", () => {
  it("1. implement followed by docs write step completes, seals docs tree, and reports workflow & steps", async () => {
    const IMPL_TREE = "c".repeat(40);
    const DOCS_TREE = "d".repeat(40);
    const res = await simulateRecipeRun({
      recipe: DOCS_RECIPE,
      repo: {
        visibility: "private",
        testFirst: "never",
        tests: [{ id: "unit", command: ["node", "--test"] }],
      },
      onAi: ({ nodeId }) => {
        if (nodeId === "impl")
          return { port: "done", output: { summary: "ボタン色を青に変更" }, treeSha: IMPL_TREE };
        if (nodeId === "step_docs")
          return {
            port: "done",
            output: { summary: "README のスクリーンショット説明を更新" },
            treeSha: DOCS_TREE,
          };
        if (nodeId.startsWith("review_")) return { port: "approved", output: CLEAN_REVIEW };
        if (nodeId === "judge")
          return { port: "skip", output: { reason: "実装と文書が一致し安全" } };
        throw new Error(`unexpected node ${nodeId}`);
      },
    });
    expect(res.finalState.run.status).toBe("completed");
    expect(res.order).toEqual(["impl", "step_docs", "test_unit", "review_1", "review_2", "judge"]);

    const outcome = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: res.log,
      risk: LOW_RISK,
    });
    expect(outcome.kind).toBe("deliver");
    expect(outcome.facts.lastTreeSha).toBe(DOCS_TREE);
    expect(outcome.facts.workflow).toEqual({ name: "impl-with-docs" });
    expect(outcome.facts.steps).toEqual([
      { id: "docs", label: "文書更新", summary: "README のスクリーンショット説明を更新" },
    ]);

    const report = renderDoReport({ plan: res.plan, outcome });
    expect(report).toContain("【工程：impl-with-docs】");
    expect(report).toContain("- 文書更新：README のスクリーンショット説明を更新");
    expect(aiNodeLabel("step_docs", DOCS_RECIPE)).toBe("文書更新");
    expect(report).toContain("文書更新=anthropic/claude-sonnet-5-6");
  });

  it("2. read-only design step before rounds runs once and appears in outcome facts & report", async () => {
    const res = await simulateRecipeRun({
      recipe: DESIGN_READ_RECIPE,
      repo: { visibility: "private", tests: [{ id: "unit", command: ["node", "--test"] }] },
      onAi: ({ nodeId }) => {
        if (nodeId === "step_design")
          return { port: "done", output: { summary: "styles.css の primary 色を変更する方針" } };
        if (nodeId === "impl") return { port: "done", output: { summary: "styles.css を更新" } };
        if (nodeId.startsWith("review_")) return { port: "approved", output: CLEAN_REVIEW };
        if (nodeId === "judge") return { port: "skip", output: { reason: "問題なし" } };
        throw new Error(`unexpected node ${nodeId}`);
      },
    });
    expect(res.finalState.run.status).toBe("completed");
    expect(res.order.filter((id) => id === "step_design")).toEqual(["step_design"]);
    expect(res.order[0]).toBe("step_design");

    const outcome = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: res.log,
      risk: LOW_RISK,
    });
    expect(outcome.kind).toBe("deliver");
    expect(outcome.facts.workflow).toEqual({ name: "design-then-impl" });
    expect(outcome.facts.steps).toEqual([
      { id: "design", label: "設計メモ", summary: "styles.css の primary 色を変更する方針" },
    ]);
  });

  it("3. canReject step rejects round 1, passes rejection reason to impl round 2, then approves", async () => {
    const res = await simulateRecipeRun({
      recipe: CAN_REJECT_RECIPE,
      repo: {
        visibility: "private",
        tests: [{ id: "unit", command: ["node", "--test"] }],
        rounds: { auto: 2, human: 1 },
      },
      onAi: ({ nodeId, callCount }) => {
        if (nodeId === "impl")
          return { port: "done", output: { summary: `実装 round ${callCount}` } };
        if (nodeId === "step_sec") {
          return callCount === 1
            ? {
                port: "rejected",
                output: { problems: ["設定ファイルにダミー秘密鍵が残っています"] },
              }
            : { port: "approved", output: { note: "秘密鍵の削除を確認しました" } };
        }
        if (nodeId.startsWith("review_")) return { port: "approved", output: CLEAN_REVIEW };
        if (nodeId === "judge") return { port: "skip", output: { reason: "安全確認済み" } };
        throw new Error(`unexpected node ${nodeId}`);
      },
    });
    expect(res.finalState.run.status).toBe("completed");
    expect(res.order.filter((id) => id === "impl")).toHaveLength(2);
    expect(res.order.filter((id) => id === "step_sec")).toHaveLength(2);

    // Round 2 impl received step_sec's rejection output in input.ports!
    const implRound2Input = res.seenInputs.get("impl")?.[1];
    expect(implRound2Input).toBeDefined();
    const secPort = implRound2Input!.ports.find((p) => p.nodeId === "step_sec");
    expect(secPort?.port).toBe("rejected");
    expect(secPort?.output).toEqual({ problems: ["設定ファイルにダミー秘密鍵が残っています"] });

    const outcome = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: res.log,
      risk: LOW_RISK,
    });
    expect(outcome.kind).toBe("deliver");
    expect(outcome.facts.steps).toEqual([
      { id: "sec", label: "秘密・権限の確認", note: "秘密鍵の削除を確認しました" },
    ]);
  });

  it("4. investigate with pre-rounds and canReject custom steps completes cleanly", async () => {
    const res = await simulateRecipeRun({
      recipe: INV_CUSTOM_RECIPE,
      request: INV_REQ,
      repo: { visibility: "private" },
      onAi: ({ nodeId }) => {
        if (nodeId === "step_scope")
          return { port: "done", output: { summary: "src/do を中心に調査" } };
        if (nodeId === "investigate") {
          return {
            port: "done",
            output: {
              report: "構成を調査しました",
              sources: [{ path: "src/do/flows.ts", lines: "1-20", why: "工程の組み立て" }],
              webSources: [],
            },
          };
        }
        if (nodeId === "check") return { port: "approved", output: { note: "根拠を確認済み" } };
        if (nodeId === "step_factcheck")
          return { port: "approved", output: { note: "論理に飛躍なし" } };
        if (nodeId === "judge") return { port: "skip", output: { reason: "確認済み" } };
        throw new Error(`unexpected node ${nodeId}`);
      },
    });
    expect(res.finalState.run.status).toBe("completed");
    expect(res.order).toEqual(["step_scope", "investigate", "check", "step_factcheck", "judge"]);

    const outcome = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: res.log,
    });
    expect(outcome.kind).toBe("deliver");
    expect(outcome.facts.workflow).toEqual({ name: "deep-investigate" });
    expect(outcome.facts.steps).toEqual([
      { id: "scope", label: "調査範囲の整理", summary: "src/do を中心に調査" },
      { id: "factcheck", label: "追加の妥当性確認", note: "論理に飛躍なし" },
    ]);
  });
});

describe("stage 4-1: outcome safety invariants (writer seals, last tree, canReject, judge rescue)", () => {
  it("refuses as mismatch when impl sealed but docs write step has no exec.sealed", async () => {
    const IMPL_TREE = "c".repeat(40);
    const DOCS_TREE = "d".repeat(40);
    const res = await simulateRecipeRun({
      recipe: DOCS_RECIPE,
      repo: { visibility: "private", testFirst: "never", agents: { review: [], verify: [] } },
      onAi: ({ nodeId }) => {
        if (nodeId === "impl")
          return { port: "done", output: { summary: "impl" }, treeSha: IMPL_TREE };
        if (nodeId === "step_docs")
          return { port: "done", output: { summary: "docs" }, treeSha: DOCS_TREE };
        if (nodeId === "judge") return { port: "skip", output: { reason: "ok" } };
        throw new Error(`unexpected ${nodeId}`);
      },
    });

    // Drop exec.sealed for step_docs from log.
    const missingDocsSeal = reseq(
      res.log.filter((e) => !(e.type === "exec.sealed" && e.nodeId === "step_docs")),
    );
    const outcome = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: missingDocsSeal,
      risk: LOW_RISK,
    });
    expect(outcome.kind).toBe("failed");
    expect(outcome.mismatches?.some((m) => m.includes("step_docs"))).toBe(true);
  });

  it("refuses as mismatch when lastTreeSha differs from the last write step's sealed tree", async () => {
    const IMPL_TREE = "c".repeat(40);
    const DOCS_TREE = "d".repeat(40);
    const EXTRA_TREE = "e".repeat(40);
    const res = await simulateRecipeRun({
      recipe: DOCS_RECIPE,
      repo: { visibility: "private", testFirst: "never", agents: { review: [], verify: [] } },
      onAi: ({ nodeId }) => {
        if (nodeId === "impl")
          return { port: "done", output: { summary: "impl" }, treeSha: IMPL_TREE };
        if (nodeId === "step_docs")
          return { port: "done", output: { summary: "docs" }, treeSha: DOCS_TREE };
        if (nodeId === "judge") return { port: "skip", output: { reason: "ok" } };
        throw new Error(`unexpected ${nodeId}`);
      },
    });

    // Tamper log so a later bogus sealed event shifts lastTreeSha away from step_docs's tree.
    const last = res.log.at(-1)!;
    const tamperedLog: Array<DurableEvent> = [
      ...res.log.slice(0, -1),
      {
        ...res.log.find((e) => e.type === "exec.sealed" && e.nodeId === "impl")!,
        seq: last.seq,
        data: { port: "done", treeSha: EXTRA_TREE },
      } as DurableEvent,
      { ...last, seq: last.seq + 1 },
    ];
    const outcome = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: tamperedLog,
      risk: LOW_RISK,
    });
    expect(outcome.kind).toBe("failed");
    expect(outcome.mismatches?.some((m) => m.includes("一致しません"))).toBe(true);
  });

  it("refuses as mismatch when canReject step has no approved in final round (non-exhausted)", async () => {
    const res = await simulateRecipeRun({
      recipe: CAN_REJECT_RECIPE,
      repo: { visibility: "private", agents: { review: [], verify: [] } },
      onAi: ({ nodeId }) => {
        if (nodeId === "impl") return { port: "done", output: { summary: "impl" } };
        if (nodeId === "step_sec") return { port: "approved", output: { note: "ok" } };
        if (nodeId === "judge") return { port: "skip", output: { reason: "ok" } };
        throw new Error(`unexpected ${nodeId}`);
      },
    });

    // Drop step_sec's exec.sealing / node.completed so approved is missing.
    const withoutApproval = reseq(res.log.filter((e) => e.nodeId !== "step_sec"));
    const outcome = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: withoutApproval,
      risk: LOW_RISK,
    });
    expect(outcome.kind).toBe("failed");
    expect(outcome.mismatches?.some((m) => m.includes("step_sec"))).toBe(true);
  });

  it("rescues judge-only failure when all custom steps in rounds completed cleanly", async () => {
    const res = await simulateRecipeRun({
      recipe: CAN_REJECT_RECIPE,
      repo: { visibility: "private", agents: { review: [], verify: [] } },
      onAi: ({ nodeId }) => {
        if (nodeId === "impl") return { port: "done", output: { summary: "impl" } };
        if (nodeId === "step_sec") return { port: "approved", output: { note: "ok" } };
        if (nodeId === "judge") return { failed: "timeout", detail: "timed out" };
        throw new Error(`unexpected ${nodeId}`);
      },
    });
    expect(res.finalState.run.status).toBe("failed");
    const outcome = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: res.log,
      risk: LOW_RISK,
    });
    expect(outcome.kind).toBe("ask");
    expect(outcome.askTriggers).toContain("judge_failed");
  });

  it("allows exhausted run approved at Gate last even when canReject rejected, and lists gap in report", async () => {
    const res = await simulateRecipeRun({
      recipe: CAN_REJECT_RECIPE,
      repo: {
        visibility: "private",
        rounds: { auto: 1, human: 0 },
        agents: { review: [], verify: [] },
      },
      onAi: ({ nodeId }) => {
        if (nodeId === "impl") return { port: "done", output: { summary: "impl" } };
        if (nodeId === "step_sec") {
          return { port: "rejected", output: { problems: ["設定確認が必要"] } };
        }
        throw new Error(`unexpected ${nodeId}`);
      },
      gateAnswers: ["approve"],
    });
    expect(res.finalState.run.status).toBe("completed");
    expect(res.openedGates).toEqual(["last"]);
    const outcome = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: res.log,
      risk: LOW_RISK,
    });
    expect(outcome.kind).toBe("deliver");
    const report = renderDoReport({ plan: res.plan, outcome });
    expect(report).toContain("【工程：impl-with-sec-gate】");
    expect(report).toContain("- 秘密・権限の確認：不合格（設定確認が必要）");
    expect(report).toContain("手順「秘密・権限の確認」が合格していません");
  });
});

describe("stage 4-1: plan-store workflow integrity, summary, and status output", () => {
  it("validates workflow schema, recipeProblems, digest, and spec match on saveDoPlan / readDoPlan", async () => {
    await withTempDir(async (home) => {
      const { settings } = Effect.runSync(mergeDoSettings({ repo: { visibility: "private" } }));
      const spec = buildDoSpec(settings, IMPL_REQ, BASE_TREE, DOCS_RECIPE);
      const wf = planWorkflowOf(DOCS_RECIPE)!;
      const plan: DoPlanRecord = {
        version: 1,
        planId: "p-wf-1",
        createdAt: "2026-12-26T00:00:00.000Z",
        request: IMPL_REQ,
        settings,
        spec,
        workflow: wf,
        worktreeRoot: "/tmp/repo",
        repoRoot: "/tmp/repo",
        baseCommitSha: BASE_COMMIT,
        baseTreeSha: BASE_TREE,
        runId: "run-p-wf-1",
        summary: "summary",
        askBeforeStart: false,
        specSha256: specSha256Of(spec),
      };

      const savedPath = await Effect.runPromise(saveDoPlan(home, plan));
      const readBack = await Effect.runPromise(readDoPlan(home, "p-wf-1"));
      expect(readBack.workflow).toEqual(wf);

      // Saving a plan whose spec was built from a different recipe must be refused.
      const builtInSpec = buildDoSpec(settings, IMPL_REQ, BASE_TREE);
      const mismatchSave = await Effect.runPromise(
        Effect.result(
          saveDoPlan(home, {
            ...plan,
            planId: "p-wf-bad",
            spec: builtInSpec,
            specSha256: specSha256Of(builtInSpec),
          }),
        ),
      );
      expect(Result.isFailure(mismatchSave)).toBe(true);

      // Tampering workflow digest on disk must be refused by readDoPlan.
      const rawText = readFileSync(savedPath, "utf8");
      const tamperedDigest = JSON.parse(rawText);
      tamperedDigest.workflow.digest = createHash("sha256").update("tampered").digest("hex");
      writeFileSync(savedPath, JSON.stringify(tamperedDigest));
      expect(
        Result.isFailure(await Effect.runPromise(Effect.result(readDoPlan(home, "p-wf-1")))),
      ).toBe(true);

      // Status displays custom workflow name.
      writeFileSync(savedPath, rawText);
      const stOne = await Effect.runPromise(statusDoPlans({ home, planId: "p-wf-1" }));
      expect(stOne.text).toContain("impl-with-docs");
      expect(stOne.json.workflow).toBe("impl-with-docs");
      const stList = await Effect.runPromise(statusDoPlans({ home }));
      expect(stList.text).toContain("impl-with-docs");
    });
  });

  it("buildDoSummary renders custom workflow name, description, step list, custom AIs, and recipeWarnings", () => {
    const merged = Effect.runSync(mergeDoSettings({ repo: { visibility: "private" } }));
    const loaded: LoadedDoSettings = {
      home: "/tmp/home",
      repoRoot: "/tmp/repo",
      worktreeRoot: "/tmp/repo",
      files: {
        global: { path: "/tmp/home/settings.json", exists: false },
        repo: { path: "/tmp/home/repos/repo.json", exists: false },
      },
      repoSnapshot: { exists: false },
      settings: merged.settings,
      sources: merged.sources,
    };
    const noReviewRecipe = workflow({
      name: "quick-docs",
      kind: "implement",
      description: "審査を省いて文書だけ直す工程",
      steps: [
        rounds([
          implement(),
          ai({
            id: "docs",
            label: "文書更新",
            instructions: "README を更新する",
            access: "write",
            agent: GPT_LUNA,
          }),
        ]),
      ],
    });
    const summary = buildDoSummary({
      loaded,
      request: IMPL_REQ,
      warnings: [],
      recipe: noReviewRecipe,
    });
    expect(summary.text).toContain("工程: quick-docs（審査を省いて文書だけ直す工程）");
    expect(summary.text).toContain("文書更新");
    expect(summary.text).toContain("書き換え可");
    expect(summary.text).toContain("gpt-6-luna");
    expect(summary.text).toContain("テスト（tests）が含まれていません");
    expect(summary.text).toContain("審査（review）が含まれていません");
    expect(summary.text).toContain("テスト先書き（testFirst）が含まれていません");
  });

  it("approval card (text and --json) includes custom workflow name and step summaries", async () => {
    await withTempDir(async (home) => {
      const { settings } = Effect.runSync(
        mergeDoSettings({ repo: { visibility: "private", confirm: { finish: "always" } } }),
      );
      const spec = buildDoSpec(settings, INV_REQ, BASE_TREE, INV_CUSTOM_RECIPE);
      const validated = await Effect.runPromise(validateDoSpec(spec));
      const wf = planWorkflowOf(INV_CUSTOM_RECIPE)!;
      const planId = "p-card-wf";
      const runId = `run-${planId}`;
      const plan: DoPlanRecord = {
        version: 1,
        planId,
        createdAt: "2026-12-26T00:00:00.000Z",
        request: INV_REQ,
        settings,
        spec,
        workflow: wf,
        worktreeRoot: "/tmp/repo",
        repoRoot: "/tmp/repo",
        baseCommitSha: BASE_COMMIT,
        baseTreeSha: BASE_TREE,
        runId,
        summary: "summary",
        askBeforeStart: false,
        specSha256: specSha256Of(spec),
      };
      await Effect.runPromise(saveDoPlan(home, plan));

      // Drive a simulated run in `<home>/state/control/factory.db` until Gate human opens.
      mkdirSync(join(home, "state", "control"), { recursive: true });
      const dbPath = join(home, "state", "control", "factory.db");
      const dbLayer = storeLayer(dbPath).pipe(Layer.provideMerge(bellsLayer));
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* startRun({
            runId,
            graph: validated.graph,
            cast: validated.cast,
            policy: validated.policy,
            instructions: validated.instructions,
            quota: validated.quota,
            mode: "simulate",
            env: { ...ENV, baseTreeSha: BASE_TREE },
          });
          const store = yield* Effect.context<Store>();
          const parts = Layer.mergeAll(
            Layer.succeed(AiExecutor, {
              run: (aiReq) =>
                Effect.gen(function* () {
                  const id = aiReq.node.id;
                  const reply =
                    id === "step_scope"
                      ? { port: "done", output: { summary: "src/do 配下を対象に整理" } }
                      : id === "investigate"
                        ? {
                            port: "done",
                            output: {
                              report: "調査完了",
                              sources: [{ path: "src/do/recipe.ts", lines: "1-10", why: "定義" }],
                              webSources: [],
                            },
                          }
                        : { port: "approved", output: { note: "問題なし" } };
                  yield* seal(aiReq.execId, reply.port, reply.output).pipe(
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
              look: () => Effect.succeed({ risk: LOW_RISK, diff: { text: "", isCut: false } }),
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

      const out = await Effect.runPromise(resumeDoPlan({ home, planId, say: () => Effect.void }));
      expect(out.exitCode).toBe(10);
      expect(out.text).toContain("【工程：deep-investigate】");
      expect(out.text).toContain("- 調査範囲の整理：src/do 配下を対象に整理");
      expect(out.text).toContain("- 追加の妥当性確認：合格（問題なし）");
      expect(out.json.workflow).toEqual({ name: "deep-investigate" });
      expect(out.json.steps).toEqual([
        { id: "scope", label: "調査範囲の整理", summary: "src/do 配下を対象に整理" },
        { id: "factcheck", label: "追加の妥当性確認", note: "問題なし" },
      ]);
    });
  });
});

describe("stage 4 audit fixes: workflowStepsSection inactive omission & outcome edge cases", () => {
  it("3. omits inactive testFirst, tests, and review from AI workflowStepsSection", () => {
    const { settings } = Effect.runSync(
      mergeDoSettings({
        repo: {
          visibility: "private",
          tests: [],
          testFirst: "never",
          agents: { review: [], verify: [] },
        },
      }),
    );
    const spec = buildDoSpec(settings, IMPL_REQ, BASE_TREE, DOCS_RECIPE);
    const implInst = spec.instructions["impl"]!;
    const judgeInst = spec.instructions["judge"]!;
    expect(implInst).toContain("## この工程の手順");
    expect(implInst).toContain("文書更新");
    // Inactive steps must be omitted from the step list handed to AIs.
    expect(implInst).not.toContain("テストを先に作る");
    expect(implInst).not.toContain("テスト（読み取り専用・自動実行）");
    expect(implInst).not.toContain("審査（読み取り専用・不合格あり）");
    expect(judgeInst).not.toContain("テストを先に作る");
    expect(judgeInst).not.toContain("テスト（読み取り専用・自動実行）");
    expect(judgeInst).not.toContain("審査（読み取り専用・不合格あり）");
  });

  it("8a. refuses non-exhausted completed run when canReject step ended rejected", async () => {
    const res = await simulateRecipeRun({
      recipe: CAN_REJECT_RECIPE,
      repo: { visibility: "private", agents: { review: [], verify: [] } },
      onAi: ({ nodeId }) => {
        if (nodeId === "impl") return { port: "done", output: { summary: "impl" } };
        if (nodeId === "step_sec") return { port: "approved", output: { note: "ok" } };
        if (nodeId === "judge") return { port: "skip", output: { reason: "ok" } };
        throw new Error(`unexpected ${nodeId}`);
      },
    });
    // Tamper step_sec's sealing/sealed/completed port from approved to rejected.
    const tampered = res.log.map((e) => {
      if (e.nodeId !== "step_sec") return e;
      if (e.type === "exec.sealing") {
        return { ...e, data: { ...e.data, port: "rejected", output: { problems: ["ng"] } } };
      }
      if (e.type === "exec.sealed") {
        return { ...e, data: { ...e.data, port: "rejected" } };
      }
      if (e.type === "node.completed") {
        return { ...e, data: { ...e.data, port: "rejected" } };
      }
      return e;
    });
    const outcome = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: tampered,
      risk: LOW_RISK,
    });
    expect(outcome.kind).toBe("failed");
    expect(outcome.mismatches?.some((m) => m.includes("step_sec"))).toBe(true);
  });

  it("8b. does NOT rescue judge-only failure when canReject step is rejected or incomplete", async () => {
    const res = await simulateRecipeRun({
      recipe: CAN_REJECT_RECIPE,
      repo: { visibility: "private", agents: { review: [], verify: [] } },
      onAi: ({ nodeId }) => {
        if (nodeId === "impl") return { port: "done", output: { summary: "impl" } };
        if (nodeId === "step_sec") return { port: "approved", output: { note: "ok" } };
        if (nodeId === "judge") return { failed: "timeout", detail: "timed out" };
        throw new Error(`unexpected ${nodeId}`);
      },
    });
    expect(res.finalState.run.status).toBe("failed");

    // Case 1: step_sec ended with rejected while judge failed -> must NOT rescue as ask
    const rejectedLog = res.log.map((e) => {
      if (e.nodeId !== "step_sec") return e;
      if (e.type === "exec.sealing") {
        return { ...e, data: { ...e.data, port: "rejected", output: { problems: ["ng"] } } };
      }
      if (e.type === "exec.sealed") return { ...e, data: { ...e.data, port: "rejected" } };
      if (e.type === "node.completed") return { ...e, data: { ...e.data, port: "rejected" } };
      return e;
    });
    const outRejected = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: rejectedLog,
      risk: LOW_RISK,
    });
    expect(outRejected.kind).toBe("failed");
    expect(outRejected.askTriggers).toBeUndefined();

    // Case 2: step_sec never completed while judge failed -> must NOT rescue as ask
    const incompleteLog = reseq(
      res.log.filter(
        (e) =>
          !(
            e.nodeId === "step_sec" &&
            (e.type === "exec.sealing" || e.type === "exec.sealed" || e.type === "node.completed")
          ),
      ),
    );
    const outIncomplete = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: incompleteLog,
      risk: LOW_RISK,
    });
    expect(outIncomplete.kind).toBe("failed");
    expect(outIncomplete.askTriggers).toBeUndefined();
  });

  it("8c. delivers cleanly after human pushback in a workflow with custom steps", async () => {
    const TREE_R1_IMPL = "1".repeat(40);
    const TREE_R1_DOCS = "2".repeat(40);
    const TREE_R2_IMPL = "3".repeat(40);
    const TREE_R2_DOCS = "4".repeat(40);
    const res = await simulateRecipeRun({
      recipe: DOCS_RECIPE,
      repo: {
        visibility: "private",
        testFirst: "never",
        tests: [{ id: "unit", command: ["node", "--test"] }],
      },
      onAi: ({ nodeId, callCount }) => {
        if (nodeId === "impl") {
          return {
            port: "done",
            output: { summary: `impl round ${callCount}` },
            treeSha: callCount === 1 ? TREE_R1_IMPL : TREE_R2_IMPL,
          };
        }
        if (nodeId === "step_docs") {
          return {
            port: "done",
            output: { summary: `docs round ${callCount}` },
            treeSha: callCount === 1 ? TREE_R1_DOCS : TREE_R2_DOCS,
          };
        }
        if (nodeId.startsWith("review_")) return { port: "approved", output: CLEAN_REVIEW };
        if (nodeId === "judge") {
          return callCount === 1
            ? { port: "ask", output: { reason: "初回確認" } }
            : { port: "skip", output: { reason: "差し戻し対応済み" } };
        }
        throw new Error(`unexpected ${nodeId}`);
      },
      gateAnswers: ["pushback"],
    });
    expect(res.finalState.run.status).toBe("completed");
    const outcome = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: res.log,
      risk: LOW_RISK,
    });
    expect(outcome.kind).toBe("deliver");
    expect(outcome.facts.pushbackCount).toBe(1);
    expect(outcome.facts.lastTreeSha).toBe(TREE_R2_DOCS);
    expect(outcome.facts.steps).toEqual([
      { id: "docs", label: "文書更新", summary: "docs round 2" },
    ]);
  });

  it("8d. delivers cleanly after a custom step retries on no_submit", async () => {
    const IMPL_TREE = "c".repeat(40);
    const DOCS_TREE = "d".repeat(40);
    const res = await simulateRecipeRun({
      recipe: DOCS_RECIPE,
      repo: {
        visibility: "private",
        testFirst: "never",
        tests: [{ id: "unit", command: ["node", "--test"] }],
      },
      onAi: ({ nodeId, callCount }) => {
        if (nodeId === "impl") {
          return { port: "done", output: { summary: "impl ok" }, treeSha: IMPL_TREE };
        }
        if (nodeId === "step_docs") {
          if (callCount === 1) return { failed: "no_submit", detail: "forgot to submit" };
          return { port: "done", output: { summary: "docs ok after retry" }, treeSha: DOCS_TREE };
        }
        if (nodeId.startsWith("review_")) return { port: "approved", output: CLEAN_REVIEW };
        if (nodeId === "judge") return { port: "skip", output: { reason: "ok" } };
        throw new Error(`unexpected ${nodeId}`);
      },
    });
    expect(res.finalState.run.status).toBe("completed");
    expect(res.order.filter((id) => id === "step_docs")).toHaveLength(2);
    const outcome = evaluateDoOutcome({
      plan: res.plan,
      expected: res.expected,
      log: res.log,
      risk: LOW_RISK,
    });
    expect(outcome.kind).toBe("deliver");
    expect(outcome.facts.lastTreeSha).toBe(DOCS_TREE);
    expect(outcome.facts.steps).toEqual([
      { id: "docs", label: "文書更新", summary: "docs ok after retry" },
    ]);
  });

  it("8e. delivers cleanly when a custom workflow run crashes mid-step and is resumed", async () => {
    const IMPL_TREE = "c".repeat(40);
    const DOCS_TREE = "d".repeat(40);
    const result = await withStore(
      Effect.gen(function* () {
        const { settings } = yield* mergeDoSettings({
          repo: {
            visibility: "private",
            testFirst: "never",
            tests: [{ id: "unit", command: ["node", "--test"] }],
          },
        });
        const spec = buildDoSpec(settings, IMPL_REQ, BASE_TREE, DOCS_RECIPE);
        const validated = yield* validateDoSpec(spec);
        const policyDigest = yield* policyDigestOf(validated.policy);
        const runId = "sim-s4-resume-1";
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
        const toolStarted = yield* Deferred.make<void>();
        let phase: "crash" | "resume" = "crash";
        const ranNodes: Array<string> = [];

        const parts = Layer.mergeAll(
          Layer.succeed(AiExecutor, {
            run: (aiReq) =>
              Effect.gen(function* () {
                ranNodes.push(`${phase}:${aiReq.node.id}`);
                const reply =
                  aiReq.node.id === "impl"
                    ? { port: "done", output: { summary: "impl ok" }, treeSha: IMPL_TREE }
                    : aiReq.node.id === "step_docs"
                      ? {
                          port: "done",
                          output: { summary: "docs after resume" },
                          treeSha: DOCS_TREE,
                        }
                      : aiReq.node.id.startsWith("review_")
                        ? { port: "approved", output: CLEAN_REVIEW, treeSha: aiReq.inputTreeSha }
                        : { port: "skip", output: { reason: "ok" }, treeSha: aiReq.inputTreeSha };
                yield* seal(aiReq.execId, reply.port, reply.output).pipe(
                  Effect.orDie,
                  Effect.provide(store),
                );
                return {
                  _tag: "submitted" as const,
                  treeSha: reply.treeSha,
                  tokens: 1,
                  costUsd: 0,
                };
              }),
            seal: () => Effect.die("unexpected seal"),
          }),
          Layer.succeed(ToolRunner, {
            fingerprint: Effect.succeed({
              toolchainDigest: ENV.toolchainDigest,
              depsDigest: ENV.depsDigest,
            }),
            check: (toolReq) =>
              Effect.gen(function* () {
                ranNodes.push(`${phase}:${toolReq.node.id}`);
                if (phase === "crash") {
                  yield* Deferred.succeed(toolStarted, undefined);
                  return yield* Effect.never;
                }
                return { _tag: "exited" as const, port: "pass" };
              }),
          }),
          Layer.succeed(GateDesk, {
            present: () => Effect.void,
            look: () =>
              Effect.succeed({
                risk: LOW_RISK,
                diff: { text: "diff --git a/a.ts b/a.ts\n+change\n", isCut: false },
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

        // Pass 1: run through impl and step_docs, then interrupt mid-test to simulate abrupt crash.
        const firstFiber = yield* Effect.forkDetach(
          drive(runId, "simulate").pipe(Effect.provide(parts)),
        );
        yield* Deferred.await(toolStarted);
        yield* Fiber.interrupt(firstFiber);

        // Pass 2: resume from durable log — impl and step_docs must not re-run; test & review finish.
        phase = "resume";
        const finalState = yield* drive(runId, "simulate").pipe(Effect.provide(parts));
        const log: Array<DurableEvent> = [];
        for (let after = 0; ;) {
          const page = yield* Effect.orDie(readRunEvents(runId, after));
          if (page.length === 0) break;
          log.push(...page);
          after = page.at(-1)!.seq;
        }
        const wf = planWorkflowOf(DOCS_RECIPE)!;
        const plan: DoPlanRecord = {
          version: 1,
          planId: "p-s4-resume",
          createdAt: "2026-12-26T00:00:00.000Z",
          request: IMPL_REQ,
          settings,
          spec,
          workflow: wf,
          worktreeRoot: "/tmp/repo",
          repoRoot: "/tmp/repo",
          baseCommitSha: BASE_COMMIT,
          baseTreeSha: BASE_TREE,
          runId,
          summary: "summary",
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
        return { finalState, ranNodes, log, plan, expected };
      }),
    );

    expect(result.finalState.run.status).toBe("completed");
    expect(result.ranNodes).toContain("crash:impl");
    expect(result.ranNodes).toContain("crash:step_docs");
    expect(result.ranNodes).toContain("crash:test_unit");
    expect(result.ranNodes).not.toContain("resume:impl");
    expect(result.ranNodes).not.toContain("resume:step_docs");
    expect(result.ranNodes).toContain("resume:test_unit");

    const outcome = evaluateDoOutcome({
      plan: result.plan,
      expected: result.expected,
      log: result.log,
      risk: LOW_RISK,
    });
    expect(outcome.kind).toBe("deliver");
    expect(outcome.facts.lastTreeSha).toBe(DOCS_TREE);
    expect(outcome.facts.steps).toEqual([
      { id: "docs", label: "文書更新", summary: "docs after resume" },
    ]);
  });
});
