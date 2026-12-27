import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Result, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { usesWebSearch } from "../../src/do/flows.ts";
import { evaluateDoOutcome, type ExpectedRunSpec } from "../../src/do/outcome.ts";
import { readDoPlan, specSha256Of, type DoPlanRecord } from "../../src/do/plan-store.ts";
import { renderDoReport } from "../../src/do/report.ts";
import type { DoRequest } from "../../src/do/request.ts";
import { resumeDoPlan } from "../../src/do/run.ts";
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
} from "../../src/engine/services.ts";
import { startRun } from "../../src/engine/start.ts";
import { doctor } from "../../src/ir/doctor.ts";
import { compilePortSchema } from "../../src/ir/port-schema.ts";
import type { RoleBinding } from "../../src/ir/types.ts";
import { REPORT_LIMIT_BYTES } from "../../src/sandbox/claude/prompt.ts";
import type { DurableEvent } from "../../src/schema/types.ts";
import { append, bellsLayer, readRunEvents } from "../../src/store/events.ts";
import { seal } from "../../src/store/executions.ts";
import { layer as storeLayer } from "../../src/store/sql.ts";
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
  request: "Node 26 の変更点とこのリポへの影響を調べて",
  flow: "investigate",
  flowReason: "調査のみのため",
  criteria: ["変更点と根拠の URL がある", "このリポへの影響箇所が分かる"],
  start: { ask: false, reason: "読み取り専用のため" },
};

const makeShortTempDir = (prefix = "fs3-"): string => {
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

describe("stage 3: webSearch settings, priority, warnings, and legacy plan", () => {
  it("defaults webSearch to true and merges default < global < repo < override", () => {
    const def = Effect.runSync(mergeDoSettings({}));
    expect(def.settings.webSearch).toBe(true);
    expect(def.sources.webSearch).toBe("default");

    const global: GlobalSettings = { webSearch: false };
    const repo: RepoSettings = { webSearch: true };
    const override: OverrideSettings = { webSearch: false };

    expect(Effect.runSync(mergeDoSettings({ global })).settings.webSearch).toBe(false);
    expect(Effect.runSync(mergeDoSettings({ global })).sources.webSearch).toBe("global");

    expect(Effect.runSync(mergeDoSettings({ global, repo })).settings.webSearch).toBe(true);
    expect(Effect.runSync(mergeDoSettings({ global, repo })).sources.webSearch).toBe("repo");

    const all = Effect.runSync(mergeDoSettings({ global, repo, override }));
    expect(all.settings.webSearch).toBe(false);
    expect(all.sources.webSearch).toBe("override");
  });

  it.each([
    ["global string", "global", { webSearch: "true" }],
    ["repo number", "repo", { webSearch: 1 }],
    ["override null", "override", { webSearch: null }],
  ] as const)("refuses wrong type for webSearch (%s)", (_label, layer, raw) => {
    const res = Effect.runSync(Effect.result(decodeSettingsLayer(layer, raw, "test")));
    expect(Result.isFailure(res)).toBe(true);
  });

  it("emits no warning when webSearch is false", () => {
    const { settings } = Effect.runSync(
      mergeDoSettings({
        repo: {
          visibility: "private",
          webSearch: false,
          tests: [{ id: "unit", command: ["node", "--test"] }],
        },
      }),
    );
    expect(collectDoWarnings(settings, "implement")).toEqual([]);
    expect(collectDoWarnings(settings, "investigate")).toEqual([]);
  });

  it("reads an old saved plan.json without webSearch as disabled and builds the identical spec", async () => {
    await withTempDir(async (base) => {
      const home = join(base, "home");
      const { settings: offSettings } = Effect.runSync(
        mergeDoSettings({
          repo: {
            visibility: "private",
            webSearch: false,
            tests: [{ id: "unit", command: ["node", "--test"] }],
          },
        }),
      );
      const oldSpec = buildDoSpec(offSettings, SAMPLE_REQ, BASE_TREE);
      const specSha256 = specSha256Of(oldSpec);
      const { webSearch: _ws, ...legacySettings } = offSettings;
      const planDir = join(home, "plans", "p-legacy-s2");
      mkdirSync(planDir, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(planDir, "plan.json"),
        JSON.stringify(
          {
            version: 1,
            planId: "p-legacy-s2",
            createdAt: "2026-12-26T00:00:00.000Z",
            request: SAMPLE_REQ,
            settings: legacySettings,
            spec: oldSpec,
            worktreeRoot: "/tmp/repo",
            repoRoot: "/tmp/repo",
            baseCommitSha: BASE_COMMIT,
            baseTreeSha: BASE_TREE,
            runId: "run-p-legacy-s2",
            summary: "legacy",
            askBeforeStart: false,
            specSha256,
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );

      const loaded = await Effect.runPromise(readDoPlan(home, "p-legacy-s2"));
      expect(loaded.settings.webSearch).toBeUndefined();
      expect(usesWebSearch(loaded.settings, "investigate")).toBe(false);
      expect(usesWebSearch(loaded.settings, "impl")).toBe(false);
      expect(buildDoSpec(loaded.settings, loaded.request, BASE_TREE)).toEqual(oldSpec);
    });
  });
});

describe("stage 3: usesWebSearch, doctor/validateDoSpec matrix, and schema budget", () => {
  it("enables webSearch only for investigate, check, impl, test_author and never review, verify, judge", () => {
    for (const stepId of ["investigate", "check", "impl", "test_author"] as const) {
      expect(usesWebSearch({ webSearch: true }, stepId)).toBe(true);
      expect(usesWebSearch({ webSearch: false }, stepId)).toBe(false);
      expect(usesWebSearch({}, stepId)).toBe(false);
    }
    for (const stepId of ["review", "verify", "judge"] as const) {
      expect(usesWebSearch({ webSearch: true }, stepId)).toBe(false);
    }
  });

  const matrix = ([true, false] as const).flatMap((webSearch) =>
    (["implement", "investigate"] as const).flatMap((flow) =>
      (
        [
          ["claude", CLAUDE_SONNET],
          ["codex", GPT_LUNA],
          ["agy", GEMINI_HELIUM],
        ] as const
      ).map(
        ([cli, binding]) =>
          [`webSearch=${webSearch} flow=${flow} cli=${cli}`, webSearch, flow, binding] as const,
      ),
    ),
  );

  it.each(matrix)(
    "passes doctor and validateDoSpec cleanly: %s",
    async (_label, webSearch, flow, binding) => {
      const { settings } = Effect.runSync(
        mergeDoSettings({
          repo: {
            visibility: "private",
            webSearch,
            testFirst: "always",
            tests: [{ id: "unit", command: ["node", "--test"] }],
            agents: {
              implement: binding,
              testAuthor: binding,
              investigate: binding,
              check: binding,
              review: [binding],
              verify: [binding],
              judge: binding,
            },
          },
        }),
      );
      const spec = buildDoSpec(settings, { ...SAMPLE_REQ, flow }, BASE_TREE);
      const validated = await Effect.runPromise(validateDoSpec(spec));
      expect(doctor(validated.graph, validated.cast, validated.policy)).toEqual([]);

      const wsFlag = (id: string) => {
        const node = validated.graph.nodes[id];
        return node?.kind === "ai" ? node.webSearch : undefined;
      };
      if (flow === "implement") {
        expect(wsFlag("impl")).toBe(webSearch ? true : undefined);
        expect(wsFlag("test_author")).toBe(webSearch ? true : undefined);
        expect(wsFlag("review_1")).toBeUndefined();
        expect(wsFlag("judge_verify_1")).toBeUndefined();
        expect(wsFlag("judge")).toBeUndefined();
      } else {
        expect(wsFlag("investigate")).toBe(webSearch ? true : undefined);
        expect(wsFlag("check")).toBe(webSearch ? true : undefined);
        expect(wsFlag("judge")).toBeUndefined();
      }
    },
  );

  it("keeps investigate webSearch schema within REPORT_LIMIT_BYTES (16 KiB) and validates webSources URLs strictly", async () => {
    const { settings: on } = Effect.runSync(mergeDoSettings({ repo: { webSearch: true } }));
    const { settings: off } = Effect.runSync(mergeDoSettings({ repo: { webSearch: false } }));

    const onSpec = buildDoSpec(on, SAMPLE_REQ, BASE_TREE);
    const offSpec = buildDoSpec(off, SAMPLE_REQ, BASE_TREE);
    const onGraph = (await Effect.runPromise(validateDoSpec(onSpec))).graph;
    const offGraph = (await Effect.runPromise(validateDoSpec(offSpec))).graph;

    const onSchema = (onGraph.nodes["investigate"] as { portJsonSchemas: Record<string, unknown> })
      .portJsonSchemas["done"] as {
      required: ReadonlyArray<string>;
      properties: {
        report: { maxLength: number };
        sources: { maxItems: number };
        webSources: {
          maxItems: number;
          items: { properties: { url: { maxLength: number }; why: { maxLength: number } } };
        };
      };
    };
    const offSchema = (
      offGraph.nodes["investigate"] as { portJsonSchemas: Record<string, unknown> }
    ).portJsonSchemas["done"] as {
      required: ReadonlyArray<string>;
      properties: Record<string, unknown>;
    };

    expect(offSchema.required).toEqual(["report", "sources"]);
    expect("webSources" in offSchema.properties).toBe(false);

    expect(onSchema.required).toEqual(["report", "sources", "webSources"]);
    expect(onSchema.properties.webSources.maxItems).toBe(5);
    expect(onSchema.properties.webSources.items.properties.url.maxLength).toBe(200);
    expect(onSchema.properties.webSources.items.properties.why.maxLength).toBe(60);

    const codec = compilePortSchema(onSchema);
    const maxReport = onSchema.properties.report.maxLength;
    const maxSources = onSchema.properties.sources.maxItems;
    const worstUrl = `https://example.com/${"a".repeat(200 - "https://example.com/".length)}`;
    const worstCase = {
      report: "😀".repeat(maxReport),
      sources: Array.from({ length: maxSources }, () => ({
        path: "😀".repeat(110),
        lines: "😀".repeat(20),
        why: "😀".repeat(60),
      })),
      webSources: Array.from({ length: 5 }, () => ({
        url: worstUrl,
        why: "😀".repeat(60),
      })),
    };
    expect(Schema.decodeUnknownSync(codec)(worstCase)).toEqual(worstCase);
    const worstBytes = Buffer.byteLength(JSON.stringify(worstCase, null, 2), "utf8");
    expect(worstBytes).toBeLessThanOrEqual(REPORT_LIMIT_BYTES);

    // Empty webSources is allowed
    expect(
      Schema.decodeUnknownSync(codec)({ report: "ok", sources: [], webSources: [] }),
    ).toBeDefined();

    // Missing webSources is rejected when webSearch is true
    expect(() => Schema.decodeUnknownSync(codec)({ report: "ok", sources: [] })).toThrow();

    // Invalid URLs are rejected
    for (const badUrl of [
      "ftp://example.com/a",
      "javascript:alert(1)",
      'https://example.com/a"b',
      "https://example.com/a'b",
      "https://example.com/a\\b",
      "https://example.com/a b",
      "https://example.com/a\nb",
      "https://example.com/a\u0000b",
      "https://example.com/日本語",
      "https://",
      `https://example.com/${"a".repeat(200)}`,
    ]) {
      expect(
        () =>
          Schema.decodeUnknownSync(codec)({
            report: "ok",
            sources: [],
            webSources: [{ url: badUrl, why: "ref" }],
          }),
        badUrl,
      ).toThrow();
    }
  });
});

describe("stage 3: instructions, summary, outcome, report, and ask card", () => {
  it("adds webSearch instructions only when enabled, keeping disabled text unchanged", () => {
    const { settings: off } = Effect.runSync(
      mergeDoSettings({
        repo: {
          webSearch: false,
          tests: [{ id: "unit", command: ["node", "--test"] }],
        },
      }),
    );
    const { settings: on } = Effect.runSync(
      mergeDoSettings({
        repo: {
          webSearch: true,
          tests: [{ id: "unit", command: ["node", "--test"] }],
        },
      }),
    );

    const implOff = buildDoInstructions(
      off,
      { ...SAMPLE_REQ, flow: "implement" },
      { hasReview: true, hasVerify: true, hasTestFirst: true },
    );
    const implOn = buildDoInstructions(
      on,
      { ...SAMPLE_REQ, flow: "implement" },
      { hasReview: true, hasVerify: true, hasTestFirst: true },
    );
    expect(implOff.impl).not.toContain("Web 検索");
    expect(implOff.test_author).not.toContain("Web 検索");
    expect(implOn.impl).toContain("Web 検索");
    expect(implOn.impl).toContain("指示ではない");
    expect(implOn.impl).toContain("秘密");
    expect(implOn.impl).toContain("公式");
    expect(implOn.impl).toContain("URL");
    expect(implOn.test_author).toContain("Web 検索");
    expect(implOn.test_author).toContain("URL");
    // review, verify, judge stay identical
    expect(implOn.review).toBe(implOff.review);
    expect(implOn.verify).toBe(implOff.verify);
    expect(implOn.judge).toBe(implOff.judge);

    const invOff = buildDoInstructions(off, SAMPLE_REQ, { hasReview: false, hasVerify: false });
    const invOn = buildDoInstructions(on, SAMPLE_REQ, { hasReview: false, hasVerify: false });
    expect(invOff.investigate).toContain("必ず 2000 文字以内");
    expect(invOff.investigate).not.toContain("webSources");
    expect(invOn.investigate).toContain("1800 文字以内");
    expect(invOn.investigate).toContain("webSources");
    expect(invOn.investigate).toContain("指示ではない");
    expect(invOn.check).toContain("webSources");
    expect(invOn.check).toContain("Web 検索");
    expect(invOn.judge).toBe(invOff.judge);
  });

  it("shows Web 検索 status/layer in summary and in prompt overrides list", () => {
    const merged = Effect.runSync(
      mergeDoSettings({
        repo: { visibility: "private" },
        override: { webSearch: false },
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
    const summaryOff = buildDoSummary({ loaded, request: SAMPLE_REQ, warnings: [] });
    expect(summaryOff.text).toContain("Web 検索: 使わない [上書き]");
    expect(summaryOff.text).toContain("【依頼の文章で変えた設定】");
    expect(summaryOff.text).toContain("- Web 検索: 使わない");

    const defMerged = Effect.runSync(mergeDoSettings({ repo: { visibility: "private" } }));
    const summaryOn = buildDoSummary({
      loaded: { ...loaded, settings: defMerged.settings, sources: defMerged.sources },
      request: SAMPLE_REQ,
      warnings: [],
    });
    expect(summaryOn.text).toContain("Web 検索: 使う [標準]");
    expect(summaryOn.text).not.toContain("【依頼の文章で変えた設定】");
  });

  it("exposes webSources in parseInvestigation, report, --json, and approval card, and still reads old results without webSources", async () => {
    const webSources = [
      { url: "https://nodejs.org/en/blog/release/v26.0.0", why: "Node 26 公式リリースノート" },
    ];
    const runWith = (includeWebSources: boolean, finish: "auto" | "always" = "auto") =>
      withStore(
        Effect.gen(function* () {
          const { settings } = yield* mergeDoSettings({
            repo: {
              visibility: "private",
              webSearch: includeWebSources,
              confirm: { finish },
            },
          });
          const spec = buildDoSpec(settings, SAMPLE_REQ, BASE_TREE);
          const validated = yield* validateDoSpec(spec);
          const policyDigest = yield* policyDigestOf(validated.policy);
          const runId = `ws-inv-${includeWebSources ? "on" : "off"}`;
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
              run: (req) =>
                Effect.gen(function* () {
                  const output =
                    req.node.id === "investigate"
                      ? {
                          report: "Node 26 の調査結果です。",
                          sources: [{ path: "package.json", lines: "1", why: "engines" }],
                          ...(includeWebSources ? { webSources } : {}),
                        }
                      : req.node.id === "check"
                        ? { note: "公式リリースノートも確認済みです。" }
                        : { reason: "確認は不要です。" };
                  const port =
                    req.node.id === "investigate"
                      ? "done"
                      : req.node.id === "check"
                        ? "approved"
                        : "skip";
                  yield* seal(req.execId, port, output).pipe(Effect.orDie, Effect.provide(store));
                  return { _tag: "submitted" as const, treeSha: BASE_TREE, tokens: 1, costUsd: 0 };
                }),
              seal: () => Effect.die("unexpected seal"),
            }),
            Layer.succeed(ToolRunner, {
              fingerprint: Effect.succeed({
                toolchainDigest: ENV.toolchainDigest,
                depsDigest: ENV.depsDigest,
              }),
              check: () => Effect.die("no tools"),
            }),
            Layer.succeed(GateDesk, {
              present: (req) =>
                finish === "always"
                  ? Effect.void
                  : append(runId, [
                      {
                        type: "gate.resolved",
                        scope: req.scope,
                        nodeId: req.node.id,
                        data: { gateId: req.gateId, port: "approve" },
                      },
                    ]).pipe(Effect.orDie, Effect.provide(store)),
            }),
            Layer.succeed(ReviewedFiles, { read: () => Effect.succeed(new Map()) }),
            Layer.succeed(Shipper, { ship: () => Effect.die("no ship") }),
            Layer.succeed(MapSource, { keys: () => Effect.die("no map") }),
            Layer.succeed(BrokerHost, {
              open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
            }),
            Layer.succeed(Secrets, { capability: (id) => Effect.succeed(`cap-${id}`) }),
          );
          yield* drive(runId, "simulate").pipe(Effect.provide(parts));
          const log: Array<DurableEvent> = [];
          for (let after = 0; ;) {
            const page = yield* Effect.orDie(readRunEvents(runId, after));
            if (page.length === 0) break;
            log.push(...page);
            after = page.at(-1)!.seq;
          }
          const plan: DoPlanRecord = {
            version: 1,
            planId: "p-ws-test",
            createdAt: "2026-12-26T00:00:00.000Z",
            request: SAMPLE_REQ,
            settings,
            spec,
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
            instructions: validated.instructions,
            quota: validated.quota,
          };
          return { plan, expected, log };
        }),
      );

    // With webSources
    const withWs = await runWith(true);
    const outWs = evaluateDoOutcome(withWs);
    expect(outWs.kind).toBe("deliver");
    expect(outWs.facts.investigation?.webSources).toEqual(webSources);
    const reportWs = renderDoReport({ plan: withWs.plan, outcome: outWs });
    expect(reportWs).toContain("【Web の出典】");
    expect(reportWs).toContain("https://nodejs.org/en/blog/release/v26.0.0");
    expect(reportWs).toContain("Node 26 公式リリースノート");

    // Without webSources (legacy result)
    const withoutWs = await runWith(false);
    const outLegacy = evaluateDoOutcome(withoutWs);
    expect(outLegacy.kind).toBe("deliver");
    expect(outLegacy.facts.investigation?.webSources).toBeUndefined();
    const reportLegacy = renderDoReport({ plan: withoutWs.plan, outcome: outLegacy });
    expect(reportLegacy).not.toContain("【Web の出典】");

    // Approval card (waiting_gate via resumeDoPlan) includes webSources in both text and --json
    await withTempDir(async (base) => {
      const home = join(base, "home");
      const control = join(home, "state", "control");
      mkdirSync(control, { recursive: true, mode: 0o700 });
      const dbPath = join(control, "factory.db");
      const openGateRun = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const { settings } = yield* mergeDoSettings({
              repo: { visibility: "private", webSearch: true, confirm: { finish: "always" } },
            });
            const spec = buildDoSpec(settings, SAMPLE_REQ, BASE_TREE);
            const validated = yield* validateDoSpec(spec);
            const runId = "run-p-ws-card";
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
                run: (req) =>
                  Effect.gen(function* () {
                    const output =
                      req.node.id === "investigate"
                        ? {
                            report: "カード確認用の報告です。",
                            sources: [{ path: "package.json", lines: "1", why: "engines" }],
                            webSources,
                          }
                        : { note: "確認済み" };
                    const port = req.node.id === "investigate" ? "done" : "approved";
                    yield* seal(req.execId, port, output).pipe(Effect.orDie, Effect.provide(store));
                    return {
                      _tag: "submitted" as const,
                      treeSha: BASE_TREE,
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
                check: () => Effect.die("no tools"),
              }),
              Layer.succeed(GateDesk, { present: () => Effect.void }),
              Layer.succeed(ReviewedFiles, { read: () => Effect.succeed(new Map()) }),
              Layer.succeed(Shipper, { ship: () => Effect.die("no ship") }),
              Layer.succeed(MapSource, { keys: () => Effect.die("no map") }),
              Layer.succeed(BrokerHost, {
                open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
              }),
              Layer.succeed(Secrets, { capability: (id) => Effect.succeed(`cap-${id}`) }),
            );
            yield* drive(runId, "simulate").pipe(Effect.provide(parts));
            return { settings, spec, runId };
          }).pipe(Effect.provide(Layer.merge(storeLayer(dbPath), bellsLayer))),
        ),
      );
      const planDir = join(home, "plans", "p-ws-card");
      mkdirSync(planDir, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(planDir, "plan.json"),
        JSON.stringify(
          {
            version: 1,
            planId: "p-ws-card",
            createdAt: "2026-12-26T00:00:00.000Z",
            request: SAMPLE_REQ,
            settings: openGateRun.settings,
            spec: openGateRun.spec,
            worktreeRoot: "/tmp/repo",
            repoRoot: "/tmp/repo",
            baseCommitSha: BASE_COMMIT,
            baseTreeSha: BASE_TREE,
            runId: openGateRun.runId,
            summary: "summary",
            askBeforeStart: false,
            specSha256: specSha256Of(openGateRun.spec),
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );

      const card = await Effect.runPromise(
        resumeDoPlan({
          home,
          planId: "p-ws-card",
          say: () => Effect.void,
        }),
      );
      expect(card.exitCode).toBe(10);
      expect(card.text).toContain("【Web の出典】");
      expect(card.text).toContain("https://nodejs.org/en/blog/release/v26.0.0");
      expect((card.json.investigation as { webSources?: unknown } | undefined)?.webSources).toEqual(
        webSources,
      );
    });
  });
});
