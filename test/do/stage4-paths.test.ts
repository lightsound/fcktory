import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { withReview } from "../../src/run/review.ts";
import {
  ai,
  implement,
  review,
  rounds,
  testFirst,
  tests,
  workflow,
  type Recipe,
} from "../../src/do/kit.ts";
import {
  checkGraphPaths,
  checkPaths,
  PathsChecker,
  runTlaCheck,
  shrinkSettingsForPaths,
  type PathsResult,
} from "../../src/do/paths/check.ts";
import { minimizeGraph } from "../../src/do/paths/merge.ts";
import { parseTlaOutput, renderTlaModel } from "../../src/do/paths/model.ts";
import {
  applyTransition,
  initialWalkState,
  nextDecisions,
  normalizeEngineState,
  possibleOutcomes,
  stepOutcome,
  walkGraph,
  type GraphMeta,
  type Obs,
  type TransitionGraph,
} from "../../src/do/paths/walk.ts";
import { BUILT_IN } from "../../src/do/recipe.ts";
import type { DoRequest } from "../../src/do/request.ts";
import { mergeDoSettings, type ResolvedDoSettings } from "../../src/do/settings.ts";
import { buildDoSpec, validateDoSpec } from "../../src/do/spec.ts";
import { decide, type Decision } from "../../src/engine/decide.ts";
import { planOf } from "../../src/engine/plan.ts";
import type { EngineState } from "../../src/engine/trail.ts";
import { compileGraph, loop, on, seq, step } from "../../src/ir/dsl.ts";
import type { Cast, Flow, JsonSchemaObject } from "../../src/ir/types.ts";
import { asMac } from "../support/as-mac.ts";
import { invokeCli } from "../support/invoke-cli.ts";

const EMPTY_OBJ: JsonSchemaObject = {
  type: "object",
  properties: {},
  required: [],
  additionalProperties: false,
};

const IMPL_REQ: DoRequest = {
  request: "エラー文言を日本語に改善してほしい",
  flow: "implement",
  flowReason: "実装変更のため",
  criteria: ["日本語メッセージが表示される", "既存テストが通る"],
  start: { ask: false, reason: "小さな変更" },
};

const INV_REQ: DoRequest = {
  request: "認証周りの処理の流れを調べてほしい",
  flow: "investigate",
  flowReason: "読み取り調査のため",
  criteria: ["認証経路とファイル位置が分かる"],
  start: { ask: false, reason: "読み取り専用" },
};

const CLAUDE_SONNET = {
  vendor: "anthropic",
  cli: "claude",
  accountId: "default",
  model: "claude-sonnet-5-6",
  authProfile: "subscription",
  effort: "low",
} as const;

const GPT_LUNA = {
  vendor: "openai",
  cli: "codex",
  accountId: "default",
  model: "gpt-6-luna",
  authProfile: "subscription",
  effort: "low",
} as const;

const GEMINI_HELIUM = {
  vendor: "google",
  cli: "agy",
  accountId: "default",
  model: "gemini-helium",
  authProfile: "subscription",
  effort: "low",
} as const;

const settingsWith = (
  patch: Partial<{
    tests: ResolvedDoSettings["tests"];
    confirm: Partial<ResolvedDoSettings["confirm"]>;
    testFirst: ResolvedDoSettings["testFirst"];
    review: ResolvedDoSettings["agents"]["review"];
    verify: ResolvedDoSettings["agents"]["verify"];
    rounds: Partial<ResolvedDoSettings["rounds"]>;
  }> = {},
): ResolvedDoSettings => {
  const base = Effect.runSync(
    mergeDoSettings({
      repo: {
        visibility: "private",
        tests: patch.tests ?? [{ id: "unit", command: ["node", "--test"] }],
      },
    }),
  ).settings;
  return {
    ...base,
    confirm: { ...base.confirm, ...patch.confirm },
    testFirst: patch.testFirst ?? base.testFirst,
    agents: {
      ...base.agents,
      review: patch.review ?? base.agents.review,
      verify: patch.verify ?? base.agents.verify,
    },
    rounds: { ...base.rounds, ...patch.rounds },
  };
};

const compileHandFlow = async (
  flow: Flow,
  options: {
    readonly hasReview?: boolean;
    readonly hasVerify?: boolean;
  } = {},
) => {
  const cast: Cast = {
    "@dev": CLAUDE_SONNET,
    "@investigate": CLAUDE_SONNET,
    "@check": GPT_LUNA,
    "@judge": GPT_LUNA,
    "@step_docs": CLAUDE_SONNET,
    "@step_sec": GPT_LUNA,
    "@step_edit": CLAUDE_SONNET,
    "@reviewer_1": GPT_LUNA,
    "@reviewer_2": GEMINI_HELIUM,
    "@verifier_1": GEMINI_HELIUM,
  };
  const reviewCfg =
    options.hasReview === true
      ? {
          reviewers: [{ role: "@reviewer_1" as const }, { role: "@reviewer_2" as const }],
          verify:
            options.hasVerify === false
              ? (false as const)
              : { roles: [{ role: "@verifier_1" as const }] },
        }
      : undefined;
  const reviewed = withReview({ flow, instructions: {}, cast }, reviewCfg);
  if (typeof reviewed === "string") throw new Error(reviewed);
  const graph = await Effect.runPromise(compileGraph(reviewed.flow));
  return { graph, review: reviewed.review };
};

const AI_RETRY = { max: 1, on: ["no_submit"] as const };

const mkAi = (
  id: string,
  label: string,
  opts: {
    readonly role: `@${string}`;
    readonly workspace: "readonly" | "write_exclusive";
    readonly ports?: Readonly<Record<string, JsonSchemaObject>>;
    readonly showsChange?: true;
  },
): Flow =>
  step({
    kind: "ai",
    id,
    executorId: id,
    executorDigest: "d",
    label,
    station: opts.workspace === "write_exclusive" ? "forge" : "lab_deep",
    role: opts.role,
    workspace: opts.workspace,
    ...(opts.showsChange ? { showsChange: true as const } : {}),
    inputJsonSchema: EMPTY_OBJ,
    portJsonSchemas: opts.ports ?? { done: EMPTY_OBJ },
    timeoutMs: 60_000,
    retry: AI_RETRY,
  });

const mkTool = (id = "unit"): Flow =>
  step({
    kind: "tool",
    id: `test_${id}`,
    checkId: id,
    command: ["node", "--test"],
    label: `テスト: ${id}`,
    station: "lab_fast",
    exitCodePortMap: { "0": "pass", "1": "fail" },
    covers: [],
    timeoutMs: 60_000,
  });

const mkGate = (id: "human" | "last"): Flow =>
  step({
    kind: "gate",
    id,
    label: id === "human" ? "完了の承認" : "上限到達の確認",
    station: "control_tower",
    portJsonSchemas:
      id === "human"
        ? { approve: EMPTY_OBJ, pushback: EMPTY_OBJ }
        : { approve: EMPTY_OBJ, discard: EMPTY_OBJ },
  });

const REVIEW_MARK = { $review: true } as unknown as Flow;

const LOOP_CFG = {
  id: "do_loop",
  maxAuto: 2,
  maxHuman: 1,
  maxTotal: 4,
  stallFingerprints: 2,
  onExhausted: mkGate("last"),
};

/** Strips ephemeral execId/treeSha fields from a Decision so structural moves can be compared. */
const structuralMove = (d: Decision): unknown => {
  switch (d._tag) {
    case "StartAi":
      return { _tag: d._tag, at: d.at, attempt: d.attempt };
    case "StartTool":
      return { _tag: d._tag, at: d.at, attempt: d.attempt };
    case "OpenGate":
      return { _tag: d._tag, at: d.at, options: d.options };
    case "Emit":
      return { _tag: d._tag, drafts: d.drafts };
    default:
      return d;
  }
};

/** Deterministic mulberry32 PRNG for reproducible normalization soundness tests. */
const prng = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

describe("do/paths: valid workflows pass exhaustive checking", () => {
  it("verifies built-in implement in few enough states for every plan to wait for", async () => {
    const res: PathsResult = await Effect.runPromise(
      checkPaths(BUILT_IN.implement, settingsWith(), IMPL_REQ),
    );
    expect(res.status).toBe("ok");
    if (res.status === "ok") {
      // Counted, not timed: a busy machine took over 5 s for what takes one. These are 1590 and
      // 133; walking one more pushback makes them 2814 and 178.
      expect(res.states).toBeGreaterThan(0);
      expect(res.states).toBeLessThan(2_000);
      expect(res.merged).toBeGreaterThan(0);
      expect(res.merged).toBeLessThan(160);
      expect(res.merged).toBeLessThanOrEqual(res.states);
      expect(res.seconds).toBeGreaterThan(0);
    }
  });

  it("verifies built-in investigate", async () => {
    const res = await Effect.runPromise(
      checkPaths(BUILT_IN.investigate, settingsWith({ tests: [] }), INV_REQ),
    );
    expect(res.status).toBe("ok");
  });

  it("verifies custom recipes: docs after implement, design before rounds, and canReject", async () => {
    const docsRecipe: Recipe = workflow({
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
            instructions: "文書を直す",
            access: "write",
          }),
          tests(),
          review(),
        ]),
      ],
    });

    const designFirstRecipe: Recipe = workflow({
      name: "design-first",
      kind: "implement",
      description: "先に設計を読んでから実装する工程",
      steps: [
        ai({
          id: "design",
          label: "設計を読む",
          instructions: "設計を読む",
          access: "read",
        }),
        rounds([implement(), tests(), review()]),
      ],
    });

    const canRejectRecipe: Recipe = workflow({
      name: "with-sec",
      kind: "implement",
      description: "差し戻せる安全確認を足した工程",
      steps: [
        rounds([
          implement(),
          tests(),
          review(),
          ai({
            id: "sec",
            label: "安全確認",
            instructions: "安全を確認する",
            access: "read",
            canReject: true,
          }),
        ]),
      ],
    });

    const s = settingsWith();
    for (const r of [docsRecipe, designFirstRecipe, canRejectRecipe]) {
      const res = await Effect.runPromise(checkPaths(r, s, IMPL_REQ));
      expect(res.status, r.name).toBe("ok");
    }
  });

  it("verifies variations: 0 tests, no review, 3 confirm.finish modes, testFirst on/off, and shrinking", async () => {
    const cases: ReadonlyArray<readonly [string, ResolvedDoSettings]> = [
      ["0 tests", settingsWith({ tests: [] })],
      ["no review", settingsWith({ review: [], verify: [] })],
      [
        "no tests, no review, finish=never (no loop)",
        settingsWith({ tests: [], review: [], verify: [], confirm: { finish: "never" } }),
      ],
      ["confirm.finish=always", settingsWith({ confirm: { finish: "always" } })],
      ["confirm.finish=never", settingsWith({ confirm: { finish: "never" } })],
      ["confirm.finish=auto", settingsWith({ confirm: { finish: "auto" } })],
      ["testFirst=always", settingsWith({ testFirst: "always" })],
      ["testFirst=never", settingsWith({ testFirst: "never" })],
      [
        "large settings shrunk",
        settingsWith({
          tests: [
            { id: "unit", command: ["node", "--test"] },
            { id: "lint", command: ["node", "--check"] },
            { id: "type", command: ["node", "-v"] },
          ],
          review: [GPT_LUNA, GEMINI_HELIUM, CLAUDE_SONNET],
          verify: [GEMINI_HELIUM, GPT_LUNA],
          rounds: { auto: 5, human: 4 },
        }),
      ],
    ];
    for (const [label, s] of cases) {
      const res = await Effect.runPromise(checkPaths(BUILT_IN.implement, s, IMPL_REQ));
      expect(res.status, label).toBe("ok");
    }

    const shrunk = shrinkSettingsForPaths(
      settingsWith({
        tests: [
          { id: "a", command: ["node", "-v"] },
          { id: "b", command: ["node", "-v"] },
          { id: "c", command: ["node", "-v"] },
        ],
        review: [GPT_LUNA, GEMINI_HELIUM, CLAUDE_SONNET],
        verify: [GEMINI_HELIUM, GPT_LUNA],
        rounds: { auto: 4, human: 3 },
      }),
    );
    expect(shrunk.shrunk).toBe(true);
    // Two, so that the checks that run side by side are seen to.
    expect(shrunk.settings.tests?.length).toBe(2);
    expect(shrunk.note).toContain("テスト 3→2 本");
    expect(shrunk.settings.agents.review.length).toBe(2);
    expect(shrunk.settings.agents.verify.length).toBe(1);
    expect(shrunk.settings.rounds).toEqual({ auto: 2, human: 1 });

    const zeroTests = shrinkSettingsForPaths(settingsWith({ tests: [] }));
    expect(zeroTests.settings.tests).toEqual([]);
  });
});

describe("do/paths: intentionally broken workflows are always caught", () => {
  const impl = mkAi("impl", "実装", { role: "@dev", workspace: "write_exclusive" });
  const docsWrite = mkAi("step_docs", "文書更新", {
    role: "@step_docs",
    workspace: "write_exclusive",
  });
  const secReject = mkAi("step_sec", "安全確認", {
    role: "@step_sec",
    workspace: "readonly",
    ports: { approved: EMPTY_OBJ, rejected: EMPTY_OBJ },
  });
  const judge = mkAi("judge", "承認要否の判断", {
    role: "@judge",
    workspace: "readonly",
    showsChange: true,
    ports: { ask: EMPTY_OBJ, skip: EMPTY_OBJ },
  });
  const inv = mkAi("investigate", "調査", { role: "@investigate", workspace: "readonly" });
  const chk = mkAi("check", "根拠の確認", {
    role: "@check",
    workspace: "readonly",
    ports: { approved: EMPTY_OBJ, rejected: EMPTY_OBJ },
  });
  const tool = mkTool("unit");
  const human = mkGate("human");

  const assertViolated = async (
    name: string,
    flow: Flow,
    opts: {
      readonly kind: "implement" | "investigate";
      readonly finish: "auto" | "always" | "never";
      readonly hasReview?: boolean;
    },
  ) => {
    const compiled = await compileHandFlow(flow, { hasReview: opts.hasReview ?? false });
    const res = await Effect.runPromise(
      checkGraphPaths({
        graph: compiled.graph,
        kind: opts.kind,
        finish: opts.finish,
        ...(compiled.review === undefined ? {} : { review: compiled.review }),
      }),
    );
    expect(res.status, name).toBe("violated");
    if (res.status === "violated") {
      expect(res.rule.length, `${name}: rule`).toBeGreaterThan(0);
      expect(res.path.length, `${name}: path`).toBeGreaterThan(0);
      expect(res.path.length, `${name}: path <= 12`).toBeLessThanOrEqual(12);
    }
  };

  it("catches write step after review", async () => {
    const flow = loop(
      LOOP_CFG,
      seq(impl, tool, REVIEW_MARK, docsWrite, on(judge, { ask: human })),
      {
        repeatOn: ["fail", "rejected", "pushback"],
      },
    );
    await assertViolated("write after review", flow, {
      kind: "implement",
      finish: "auto",
      hasReview: true,
    });
  });

  it("catches write step after tests", async () => {
    const flow = loop(
      LOOP_CFG,
      seq(impl, tool, docsWrite, REVIEW_MARK, on(judge, { ask: human })),
      {
        repeatOn: ["fail", "rejected", "pushback"],
      },
    );
    await assertViolated("write after tests", flow, {
      kind: "implement",
      finish: "auto",
      hasReview: true,
    });
  });

  it("catches test fail missing from repeatOn", async () => {
    const flow = loop(LOOP_CFG, seq(impl, tool, REVIEW_MARK, on(judge, { ask: human })), {
      repeatOn: ["rejected", "pushback"],
    });
    await assertViolated("test fail not in repeatOn", flow, {
      kind: "implement",
      finish: "auto",
      hasReview: true,
    });
  });

  it("catches review rejected missing from repeatOn", async () => {
    const flow = loop(LOOP_CFG, seq(impl, tool, REVIEW_MARK, on(judge, { ask: human })), {
      repeatOn: ["fail", "pushback"],
    });
    await assertViolated("review rejected not in repeatOn", flow, {
      kind: "implement",
      finish: "auto",
      hasReview: true,
    });
  });

  it("catches canReject rejected missing from repeatOn", async () => {
    const flow = loop(LOOP_CFG, seq(impl, tool, secReject, on(judge, { ask: human })), {
      repeatOn: ["fail", "pushback"],
    });
    await assertViolated("canReject rejected not in repeatOn", flow, {
      kind: "implement",
      finish: "auto",
    });
  });

  it("catches write step inside investigate workflow", async () => {
    const edit = mkAi("step_edit", "ファイル編集", {
      role: "@step_edit",
      workspace: "write_exclusive",
    });
    const flow = loop(LOOP_CFG, seq(inv, edit, chk, on(judge, { ask: human })), {
      repeatOn: ["rejected", "pushback"],
    });
    await assertViolated("write in investigate", flow, { kind: "investigate", finish: "auto" });
  });

  it("catches judge ask without human gate", async () => {
    const flow = loop(LOOP_CFG, seq(impl, tool, REVIEW_MARK, judge), {
      repeatOn: ["fail", "rejected"],
    });
    await assertViolated("judge ask without human gate", flow, {
      kind: "implement",
      finish: "auto",
      hasReview: true,
    });
  });

  it("catches removed onExhausted last gate", async () => {
    const noLastCfg = {
      id: "do_loop",
      maxAuto: 2,
      maxHuman: 1,
      maxTotal: 4,
      stallFingerprints: 2,
    };
    const flow = loop(noLastCfg, seq(impl, tool, REVIEW_MARK, on(judge, { ask: human })), {
      repeatOn: ["fail", "rejected", "pushback"],
    });
    await assertViolated("removed onExhausted gate", flow, {
      kind: "implement",
      finish: "auto",
      hasReview: true,
    });
  });
});

describe("do/paths: normalization soundness and bisimulation equivalence", () => {
  const verifyRandomPaths = (
    specInput: ReturnType<typeof validateDoSpec> extends Effect.Effect<infer A, unknown>
      ? A
      : never,
    normalizeFn: (s: EngineState) => EngineState,
    seed: number,
    runs: number,
  ): { readonly matched: boolean; readonly mismatch?: string } => {
    const plan = planOf(specInput.graph, "p", {
      baseTreeSha: "0".repeat(40),
      toolchainDigest: "",
      depsDigest: "",
    });
    if (plan === undefined) throw new Error("planOf failed");
    const rand = prng(seed);
    for (let r = 0; r < runs; r += 1) {
      let raw = initialWalkState(plan, specInput.review);
      let norm = normalizeFn(raw);
      for (let stepIdx = 0; stepIdx < 80; stepIdx += 1) {
        const rawMoves = nextDecisions(plan, raw);
        const normMoves = nextDecisions(plan, norm);
        if (
          JSON.stringify(rawMoves.map(structuralMove)) !==
          JSON.stringify(normMoves.map(structuralMove))
        ) {
          return {
            matched: false,
            mismatch: `run ${r} step ${stepIdx}: moves differ`,
          };
        }
        if (raw.run.status !== norm.run.status) {
          return { matched: false, mismatch: `run ${r} step ${stepIdx}: status differs` };
        }
        if (rawMoves.length === 0) break;
        const move = rawMoves[Math.floor(rand() * rawMoves.length)]!;
        const outcomes = possibleOutcomes(plan, move);
        const normOutcomes = possibleOutcomes(plan, normMoves[rawMoves.indexOf(move)]!);
        if (JSON.stringify(outcomes) !== JSON.stringify(normOutcomes)) {
          return { matched: false, mismatch: `run ${r} step ${stepIdx}: outcomes differ` };
        }
        const chosen = outcomes[Math.floor(rand() * outcomes.length)]!;
        const nextRaw = stepOutcome(plan, raw, move, chosen);
        const nextNorm = stepOutcome(plan, norm, normMoves[rawMoves.indexOf(move)]!, chosen);
        if (
          nextRaw.state.run.status !== nextNorm.state.run.status ||
          nextRaw.failWhy !== nextNorm.failWhy
        ) {
          return {
            matched: false,
            mismatch: `run ${r} step ${stepIdx}: transition result differs`,
          };
        }
        raw = nextRaw.state;
        norm = normalizeFn(nextNorm.state);
      }
    }
    return { matched: true };
  };

  it("matches unnormalized EngineState across many seeded random walks and catches over-dropping", async () => {
    const s = settingsWith();
    const spec = buildDoSpec(s, IMPL_REQ, "0".repeat(40), BUILT_IN.implement);
    const validated = await Effect.runPromise(validateDoSpec(spec));

    // Real normalization must match 100% across 80 random walks.
    const okCheck = verifyRandomPaths(validated, (st) => normalizeEngineState(st), 42, 80);
    expect(okCheck).toEqual({ matched: true });

    // Negative control: dropping `trail.rounds` (needed for maxAuto calculation after pushback)
    // or `run.loops` must cause the randomized check to fail!
    const brokenNormalize = (st: EngineState): EngineState => {
      const n = normalizeEngineState(st);
      return { ...n, run: { ...n.run, loops: {} } };
    };
    const badCheck = verifyRandomPaths(validated, brokenNormalize, 42, 80);
    expect(badCheck.matched).toBe(false);
  });

  it("bisimulation preserves pass/violation verdict identically vs unminimized graph", async () => {
    const impl = mkAi("impl", "実装", { role: "@dev", workspace: "write_exclusive" });
    const docsWrite = mkAi("step_docs", "文書更新", {
      role: "@step_docs",
      workspace: "write_exclusive",
    });
    const tool = mkTool("unit");
    const human = mkGate("human");

    const validFlow = loop(
      { ...LOOP_CFG, maxAuto: 2, maxHuman: 0, maxTotal: 2 },
      seq(impl, tool, human),
      { repeatOn: ["fail", "pushback"] },
    );
    const brokenFlow = loop(
      { ...LOOP_CFG, maxAuto: 2, maxHuman: 0, maxTotal: 2 },
      seq(impl, tool, docsWrite, human),
      { repeatOn: ["fail", "pushback"] },
    );

    const validGraph = (await compileHandFlow(validFlow)).graph;
    const validRaw = await Effect.runPromise(
      checkGraphPaths({ graph: validGraph, kind: "implement", finish: "always", minimize: false }),
    );
    const validMin = await Effect.runPromise(
      checkGraphPaths({ graph: validGraph, kind: "implement", finish: "always", minimize: true }),
    );
    expect(validRaw.status).toBe("ok");
    expect(validMin.status).toBe("ok");
    if (validMin.status === "ok") {
      expect(validMin.merged).toBeLessThan(validMin.states);
    }

    const brokenGraph = (await compileHandFlow(brokenFlow)).graph;
    const brokenRaw = await Effect.runPromise(
      checkGraphPaths({ graph: brokenGraph, kind: "implement", finish: "always", minimize: false }),
    );
    const brokenMin = await Effect.runPromise(
      checkGraphPaths({ graph: brokenGraph, kind: "implement", finish: "always", minimize: true }),
    );
    expect(brokenRaw.status).toBe("violated");
    expect(brokenMin.status).toBe("violated");
    if (brokenRaw.status === "violated" && brokenMin.status === "violated") {
      expect(brokenMin.rule).toBe(brokenRaw.rule);
    }

    // Exercise minimizeGraph directly too
    const plan = planOf(validGraph, "p", {
      baseTreeSha: "0".repeat(40),
      toolchainDigest: "",
      depsDigest: "",
    })!;
    const meta: GraphMeta = {
      kind: "implement",
      finish: "always",
      testMask: 1,
      reviewMask: 0,
      canRejectMask: 0,
    };
    const walked = walkGraph(plan, meta);
    expect(walked.ok).toBe(true);
    if (walked.ok) {
      const merged = minimizeGraph(walked.graph);
      expect(merged.states.length).toBeLessThanOrEqual(walked.graph.states.length);
      expect(merged.states[0]).toEqual(walked.graph.states[0]);
    }
    // Keep helper imports used cleanly
    expect(typeof applyTransition).toBe("function");
    expect(typeof decide).toBe("function");
  });
});

describe("do/paths: tla-ts error handling and walker limits", () => {
  it("never returns ok on syntax error, missing cli, timeout, signal, or empty/unreadable output", async () => {
    // 1. Syntax error in TLA+ module
    const syntax = await Effect.runPromise(
      runTlaCheck(
        "---- MODULE Bad ----\nTHIS IS NOT VALID TLA+ !!!\n====",
        "SPECIFICATION Spec\n",
        [],
      ),
    );
    expect(syntax.status).toBe("unchecked");

    // 2. Missing tla CLI
    const missing = await Effect.runPromise(
      runTlaCheck("---- MODULE M ----\n====", "", [], { cliPath: "/nonexistent/path/tla-cli.js" }),
    );
    expect(missing.status).toBe("unchecked");

    // 3. Killed / interrupted / empty output / unreadable output via parser and fake scripts
    expect(
      parseTlaOutput({ status: 0, signal: null, timedOut: false, stdout: "", stderr: "" }, [])
        .status,
    ).toBe("unchecked");
    expect(
      parseTlaOutput(
        { status: 0, signal: null, timedOut: false, stdout: "weird gibberish\n", stderr: "" },
        [],
      ).status,
    ).toBe("unchecked");
    expect(
      parseTlaOutput(
        { status: null, signal: "SIGTERM", timedOut: false, stdout: "", stderr: "" },
        [],
      ).status,
    ).toBe("unchecked");
    expect(
      parseTlaOutput(
        { status: null, signal: "SIGKILL", timedOut: true, stdout: "", stderr: "" },
        [],
      ).status,
    ).toBe("unchecked");

    // 4. Fake CLI script that exits 0 with no output and one that hangs until timeout
    const tmp = mkdtempSync(join(tmpdir(), "fck-paths-fake-"));
    try {
      const silentCli = join(tmp, "silent.mjs");
      writeFileSync(silentCli, "process.exit(0);\n");
      const silentRes = await Effect.runPromise(
        runTlaCheck("---- MODULE M ----\n====", "", [], { cliPath: silentCli }),
      );
      expect(silentRes.status).toBe("unchecked");

      const slowCli = join(tmp, "slow.mjs");
      writeFileSync(slowCli, "setTimeout(() => {}, 10_000);\n");
      const timeoutRes = await Effect.runPromise(
        runTlaCheck("---- MODULE M ----\n====", "", [], { cliPath: slowCli, timeoutMs: 150 }),
      );
      expect(timeoutRes.status).toBe("unchecked");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    // 5. Long counterexample trace is truncated to the last 12 steps
    const manyActions = Array.from({ length: 15 }, (_, i) => ({
      nodeId: `n${i + 1}`,
      label: `手順${i + 1}`,
      outcome: "done",
    }));
    const fakeTrace = [
      "Error: Invariant TestsFresh is violated.",
      "State 1: <Initial predicate>\n/\\ act = 0\n/\\ s = 0",
      ...manyActions.map((_, i) => `State ${i + 2}: <Next>\n/\\ act = ${i + 1}\n/\\ s = ${i + 1}`),
    ].join("\n\n");
    const parsedLong = parseTlaOutput(
      { status: 12, signal: null, timedOut: false, stdout: fakeTrace, stderr: "" },
      manyActions,
    );
    expect(parsedLong.status).toBe("violated");
    if (parsedLong.status === "violated") {
      expect(parsedLong.path.length).toBe(12);
      expect(parsedLong.path[0]).toBe("手順4: done");
      expect(parsedLong.path[11]).toBe("手順15: done");
    }
  });

  it("catches deadlock and non-terminating cycles (even after bisimulation collapses a cycle)", async () => {
    const baseObs: Obs = {
      runStatus: "running",
      failWhy: null,
      implDone: true,
      wroteEver: true,
      testsPassed: 0,
      reviewApproved: 0,
      reviewRejected: false,
      canRejectApproved: 0,
      checkApproved: false,
      judgeSkipped: false,
      humanApproved: false,
      decidedByLast: false,
    };
    const doneObs: Obs = { ...baseObs, runStatus: "completed" };
    const meta: GraphMeta = {
      kind: "implement",
      finish: "never",
      testMask: 0,
      reviewMask: 0,
      canRejectMask: 0,
    };

    // Deadlock: non-terminal state 1 has no outgoing transitions
    const deadlockGraph: TransitionGraph = {
      states: [baseObs, baseObs],
      transitions: [[[1, 1]], []],
      actions: [{ nodeId: "impl", label: "実装", outcome: "done" }],
      meta,
    };
    const dlModel = renderTlaModel(deadlockGraph);
    const dlRes = await Effect.runPromise(
      runTlaCheck(dlModel.tla, dlModel.cfg, deadlockGraph.actions),
    );
    expect(dlRes.status).toBe("violated");
    if (dlRes.status === "violated") expect(dlRes.rule).toContain("デッドロック");

    // Non-termination: 2-state cycle 0 <-> 1 (with exit to terminal 2) collapses to 1-state self-loop
    const cycleGraph: TransitionGraph = {
      states: [baseObs, baseObs, doneObs],
      transitions: [
        [
          [1, 1],
          [2, 2],
        ],
        [
          [1, 0],
          [2, 2],
        ],
        [],
      ],
      actions: [
        { nodeId: "impl", label: "実装", outcome: "retry" },
        { nodeId: "impl", label: "実装", outcome: "done" },
      ],
      meta,
    };
    const minCycle = minimizeGraph(cycleGraph);
    expect(minCycle.states.length).toBe(2);
    const cyModel = renderTlaModel(minCycle);
    const cyRes = await Effect.runPromise(runTlaCheck(cyModel.tla, cyModel.cfg, minCycle.actions));
    expect(cyRes.status).toBe("violated");
    if (cyRes.status === "violated") expect(cyRes.rule).toContain("必ず終了");
  });

  it("refuses as unchecked when state limit or walk time limit is exceeded", async () => {
    const spec = buildDoSpec(settingsWith(), IMPL_REQ, "0".repeat(40), BUILT_IN.implement);
    const validated = await Effect.runPromise(validateDoSpec(spec));

    const tooMany = await Effect.runPromise(
      checkGraphPaths({
        graph: validated.graph,
        kind: "implement",
        finish: "auto",
        review: validated.review,
        maxStates: 5,
      }),
    );
    expect(tooMany.status).toBe("unchecked");

    const tooSlow = await Effect.runPromise(
      checkGraphPaths({
        graph: validated.graph,
        kind: "implement",
        finish: "auto",
        review: validated.review,
        walkTimeoutMs: 0,
      }),
    );
    expect(tooSlow.status).toBe("unchecked");
  });
});

describe("fcktory do plan integrates checkPaths", () => {
  asMac();

  const initGitRepo = (dir: string) => {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    writeFileSync(join(dir, "README.md"), "# test\n");
    execFileSync("git", ["add", "README.md"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  };

  it("shows paths check result in summary and refuses on violated/unchecked via PathsChecker", async () => {
    const realTmp = realpathSync.native(tmpdir());
    const tmpBase = Buffer.byteLength(realTmp, "utf8") <= 40 ? realTmp : "/tmp";
    const base = realpathSync.native(mkdtempSync(join(tmpBase, "fdpp-")));
    try {
      const home = join(base, "h");
      const repo = join(base, "r");
      const reqFile = join(base, "request.json");
      mkdirSync(repo, { recursive: true });
      initGitRepo(repo);
      writeFileSync(reqFile, JSON.stringify(INV_REQ));

      const prev = process.env.FCKTORY_HOME;
      process.env.FCKTORY_HOME = home;
      try {
        // Default real checker passes and appends summary lines
        const real = await Effect.runPromise(
          invokeCli(["do", "plan", "--repo", repo, "--request", reqFile]),
        );
        expect(real.ok).toBe(true);
        expect(real.stdout).toMatch(/全部の道の検査: 合格（\d+ 通りの状態）/);
        expect(real.stdout).toContain("縮め");

        // Injected violated checker refuses with Japanese message
        const violated = await Effect.runPromise(
          invokeCli(["do", "plan", "--repo", repo, "--request", reqFile]).pipe(
            Effect.provideService(PathsChecker, {
              check: () =>
                Effect.succeed({
                  status: "violated",
                  rule: "審査の後に書き換える手順があります",
                  path: ["実装: done", "審査: approved", "文書更新: done"],
                }),
            }),
          ),
        );
        expect(violated.ok).toBe(false);
        expect(String(violated.error)).toContain("審査の後に書き換える手順があります");

        // Injected unchecked checker refuses with Japanese message
        const unchecked = await Effect.runPromise(
          invokeCli(["do", "plan", "--repo", repo, "--request", reqFile]).pipe(
            Effect.provideService(PathsChecker, {
              check: () =>
                Effect.succeed({
                  status: "unchecked",
                  reason: "状態数が上限を超えました",
                }),
            }),
          ),
        );
        expect(unchecked.ok).toBe(false);
        expect(String(unchecked.error)).toContain("状態数が上限を超えました");
        expect(existsSync(home)).toBe(true);
      } finally {
        if (prev === undefined) delete process.env.FCKTORY_HOME;
        else process.env.FCKTORY_HOME = prev;
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
