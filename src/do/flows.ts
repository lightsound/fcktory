import { candidatesOf } from "../spec/spec-parts.ts";
import { loop, on, par, seq, step } from "../ir/dsl.ts";
import type { Flow, JsonSchemaObject, RoleBinding } from "../ir/types.ts";
import type { AiStep, CommandStep, Recipe } from "./kit.ts";
import {
  beforeRoundsOf,
  commandTestIdCollision,
  recipeHasStep,
  resolveRecipe,
  roundsOf,
  stepAgentOf,
  stepUsesWebSearch,
} from "./recipe.ts";
import type { DoRequest } from "./request.ts";
import type { ResolvedDoSettings } from "./settings.ts";

/*
 * Pure workflow builder for `fcktory do` (docs/design/do-command.md):
 * `(settings, request, recipe?) => Flow`. When `recipe` includes `review` and reviewers are
 * configured, the flow emits `{"$review": true}` for existing `withReview` / `expandReview`.
 */

const REVIEW_MARK = { $review: true } as unknown as Flow;

const EMPTY_OBJ: JsonSchemaObject = {
  type: "object",
  properties: {},
  required: [],
  additionalProperties: false,
};

/**
 * What a step's AI is started again for, once. One cut off when its process lost the lease (a
 * machine too slow to renew it) starts anew when the run is taken on; but never one that may be
 * agy, for a prompt already sent to Google is not sent again by itself.
 */
const retryOf = (binding: RoleBinding) => ({
  max: 1,
  on: candidatesOf(binding).some(({ cli }) => cli === "agy")
    ? (["no_submit"] as const)
    : (["no_submit", "lease_lost"] as const),
});

/**
 * Forbids C0/C1 control characters (except `\n`/`\t` in multiline fields) and lone surrogates so
 * `JSON.stringify` never emits 6-byte `\uXXXX` escapes; every code point stays <= 4 UTF-8 bytes.
 */
const NO_CTRL_MULTILINE = "^(?:[^\\p{Cc}\\p{Cs}]|\\n|\\t)*$";
const NO_CTRL_INLINE = "^[^\\p{Cc}\\p{Cs}]*$";
/** Printable ASCII http/https URL without spaces, quotes, backslash, or control characters. */
const WEB_URL = "^https?://[\\x21\\x23-\\x26\\x28-\\x5B\\x5D-\\x7E]+$";

type DoStepId = "test_author" | "impl" | "review" | "verify" | "investigate" | "check" | "judge";

const WEB_SEARCH_STEPS: ReadonlySet<DoStepId> = new Set([
  "investigate",
  "check",
  "impl",
  "test_author",
]);

/**
 * Single pure rule deciding whether a `fcktory do` step may use web search.
 * Absent `webSearch` (saved plans from before stage 3) means disabled so old plans keep their spec.
 */
export const usesWebSearch = (
  settings: { readonly webSearch?: ResolvedDoSettings["webSearch"] },
  stepId: DoStepId,
): boolean => settings.webSearch === true && WEB_SEARCH_STEPS.has(stepId);

/**
 * Whether the AI of a step may run commands while it works (stage 6 ②): each but the one that
 * decides whether the owner is asked, and in a plan from before the setting none.
 */
export const usesCommands = (
  settings: { readonly commands?: ResolvedDoSettings["commands"] },
  stepId: DoStepId | `step_${string}`,
): boolean => settings.commands === true && stepId !== "judge";

/** Whether those that run commands have a browser too (stage 6 ③); in a plan without one, none. */
export const usesBrowser = (
  settings: Pick<ResolvedDoSettings, "commands" | "browserKit">,
): boolean => settings.commands === true && settings.browserKit !== undefined;

const IMPL_DONE_SCHEMA: JsonSchemaObject = {
  type: "object",
  properties: {
    summary: { type: "string", minLength: 1, maxLength: 4_000, pattern: NO_CTRL_MULTILINE },
  },
  required: ["summary"],
  additionalProperties: false,
};

/**
 * Sized so even all-4-byte UTF-8 astral chars at full schema capacity (including full `criteria`
 * arrays of 2-digit numbers) stay under `REPORT_LIMIT_BYTES` (16 KiB) when rendered into
 * downstream impl/review/judge prompts:
 * (400 + 10*(160 + 60) + 6*100)*4 + 60 + (10*(76 + 12*10) - 1) + (6*(60 + 12*10) - 1)
 * = 12,800 + 3,098 = 15,898 <= 16,384.
 * Both `tests` (10 * 10 = 100 >= 30) and `notCovered` (6 * 10 = 60 >= 30) can cover all 30 criteria.
 */
const CRITERIA_LIST_SCHEMA: JsonSchemaObject = {
  type: "array",
  minItems: 1,
  maxItems: 10,
  items: { type: "integer", minimum: 1, maximum: 30 },
};

const TEST_AUTHOR_DONE_SCHEMA: JsonSchemaObject = {
  type: "object",
  properties: {
    summary: { type: "string", minLength: 1, maxLength: 400, pattern: NO_CTRL_MULTILINE },
    tests: {
      type: "array",
      maxItems: 10,
      items: {
        type: "object",
        properties: {
          criteria: CRITERIA_LIST_SCHEMA,
          path: { type: "string", minLength: 1, maxLength: 160, pattern: NO_CTRL_INLINE },
          name: { type: "string", minLength: 1, maxLength: 60, pattern: NO_CTRL_INLINE },
        },
        required: ["criteria", "path", "name"],
        additionalProperties: false,
      },
    },
    notCovered: {
      type: "array",
      maxItems: 6,
      items: {
        type: "object",
        properties: {
          criteria: CRITERIA_LIST_SCHEMA,
          reason: { type: "string", minLength: 1, maxLength: 100, pattern: NO_CTRL_MULTILINE },
        },
        required: ["criteria", "reason"],
        additionalProperties: false,
      },
    },
  },
  required: ["summary", "tests", "notCovered"],
  additionalProperties: false,
};

interface TestFirstDecision {
  readonly enabled: boolean;
  readonly reason: string;
  readonly kind:
    | "investigate"
    | "recipe_disabled"
    | "unset"
    | "never"
    | "no_tests"
    | "always"
    | "auto_default"
    | "auto_request_true"
    | "auto_request_false";
}

/**
 * Single pure rule deciding whether `test_author` runs before `do_loop`.
 * Shared by flow, spec, summary, and outcome so all layers agree.
 */
export const decideTestFirst = (
  settings: {
    readonly testFirst?: ResolvedDoSettings["testFirst"];
    readonly tests?: ResolvedDoSettings["tests"];
  },
  request: Pick<DoRequest, "flow" | "testFirst">,
  recipe?: Recipe,
): TestFirstDecision => {
  if (request.flow !== "implement") {
    return {
      enabled: false,
      reason: request.flow === "checks" ? "検査だけの工程のため" : "調査工程のため",
      kind: "investigate",
    };
  }
  if (recipe !== undefined && !recipeHasStep(recipe, "testFirst")) {
    return {
      enabled: false,
      reason: "この工程には testFirst が含まれていないため",
      kind: "recipe_disabled",
    };
  }
  if (settings.testFirst === undefined) {
    return {
      enabled: false,
      reason: "この計画は第 2 段の前に作られたため（testFirst 未設定）",
      kind: "unset",
    };
  }
  if (settings.testFirst === "never") {
    return { enabled: false, reason: "設定で never が指定されているため", kind: "never" };
  }
  if ((settings.tests ?? []).length === 0) {
    return { enabled: false, reason: "実行するテストが 0 件のため", kind: "no_tests" };
  }
  if (settings.testFirst === "always") {
    return { enabled: true, reason: "設定で always が指定されているため", kind: "always" };
  }
  if (request.testFirst === undefined) {
    return { enabled: true, reason: "依頼の指定がないため標準どおり作る", kind: "auto_default" };
  }
  return request.testFirst.write
    ? { enabled: true, reason: request.testFirst.reason, kind: "auto_request_true" }
    : { enabled: false, reason: request.testFirst.reason, kind: "auto_request_false" };
};

const REASON_SCHEMA: JsonSchemaObject = {
  type: "object",
  properties: {
    reason: { type: "string", minLength: 1, maxLength: 1_000, pattern: NO_CTRL_MULTILINE },
  },
  required: ["reason"],
  additionalProperties: false,
};

/**
 * Sized so even all-4-byte UTF-8 astral chars at full schema capacity stay under
 * `REPORT_LIMIT_BYTES` (16 KiB) when rendered into downstream `check` and `judge` prompts:
 * (2000 + 10*(110 + 20 + 60))*4 + 696 = 16,296 <= 16,384.
 */
const INVESTIGATE_DONE_SCHEMA: JsonSchemaObject = {
  type: "object",
  properties: {
    report: { type: "string", minLength: 1, maxLength: 2_000, pattern: NO_CTRL_MULTILINE },
    sources: {
      type: "array",
      maxItems: 10,
      items: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1, maxLength: 110, pattern: NO_CTRL_INLINE },
          lines: { type: "string", minLength: 1, maxLength: 20, pattern: NO_CTRL_INLINE },
          why: { type: "string", minLength: 1, maxLength: 60, pattern: NO_CTRL_MULTILINE },
        },
        required: ["path", "lines", "why"],
        additionalProperties: false,
      },
    },
  },
  required: ["report", "sources"],
  additionalProperties: false,
};

/**
 * Web-search variant of `INVESTIGATE_DONE_SCHEMA`. Sized so even all-4-byte UTF-8 astral chars
 * (with 1-byte ASCII URLs, no quotes/backslashes/controls) stay under `REPORT_LIMIT_BYTES` (16 KiB):
 * (1800 + 8*(110 + 20 + 60) + 5*60)*4 + 5*200 + 817 = 14,480 + 1,000 + 817 = 16,297 <= 16,384.
 */
const INVESTIGATE_DONE_WEB_SCHEMA: JsonSchemaObject = {
  type: "object",
  properties: {
    report: { type: "string", minLength: 1, maxLength: 1_800, pattern: NO_CTRL_MULTILINE },
    sources: {
      type: "array",
      maxItems: 8,
      items: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1, maxLength: 110, pattern: NO_CTRL_INLINE },
          lines: { type: "string", minLength: 1, maxLength: 20, pattern: NO_CTRL_INLINE },
          why: { type: "string", minLength: 1, maxLength: 60, pattern: NO_CTRL_MULTILINE },
        },
        required: ["path", "lines", "why"],
        additionalProperties: false,
      },
    },
    webSources: {
      type: "array",
      maxItems: 5,
      items: {
        type: "object",
        properties: {
          url: { type: "string", minLength: 1, maxLength: 200, pattern: WEB_URL },
          why: { type: "string", minLength: 1, maxLength: 60, pattern: NO_CTRL_MULTILINE },
        },
        required: ["url", "why"],
        additionalProperties: false,
      },
    },
  },
  required: ["report", "sources", "webSources"],
  additionalProperties: false,
};

const CHECK_APPROVED_SCHEMA: JsonSchemaObject = {
  type: "object",
  properties: {
    note: { type: "string", minLength: 1, maxLength: 2_000, pattern: NO_CTRL_MULTILINE },
  },
  required: ["note"],
  additionalProperties: false,
};

/** Worst-case 4-byte UTF-8 JSON size: 10*400*4 + 101 = 16,101 <= 16,384 (`REPORT_LIMIT_BYTES`). */
const CHECK_REJECTED_SCHEMA: JsonSchemaObject = {
  type: "object",
  properties: {
    problems: {
      type: "array",
      minItems: 1,
      maxItems: 10,
      items: { type: "string", minLength: 1, maxLength: 400, pattern: NO_CTRL_MULTILINE },
    },
  },
  required: ["problems"],
  additionalProperties: false,
};

const chain = (steps: readonly [Flow, ...ReadonlyArray<Flow>]): Flow => {
  const [first, second, ...rest] = steps;
  return second === undefined ? first : seq(first, second, ...rest);
};

const humanGate = (): Flow =>
  step({
    kind: "gate",
    id: "human",
    label: "完了の承認",
    station: "control_tower",
    portJsonSchemas: { approve: EMPTY_OBJ, pushback: EMPTY_OBJ },
  });

const lastGate = (): Flow =>
  step({
    kind: "gate",
    id: "last",
    label: "上限到達の確認",
    station: "control_tower",
    portJsonSchemas: { approve: EMPTY_OBJ, discard: EMPTY_OBJ },
  });

const judgeStep = (settings: ResolvedDoSettings, showsChange: boolean): Flow =>
  step({
    kind: "ai",
    id: "judge",
    executorId: "judge",
    executorDigest: "do-judge-v1",
    label: "承認要否の判断",
    station: "lab_deep",
    role: "@judge",
    workspace: "readonly",
    ...(showsChange ? { showsChange: true as const } : {}),
    inputJsonSchema: EMPTY_OBJ,
    portJsonSchemas: { ask: REASON_SCHEMA, skip: REASON_SCHEMA },
    timeoutMs: 10 * 60_000,
    retry: retryOf(settings.agents.judge),
  });

const approvalPart = (settings: ResolvedDoSettings, showsChange: boolean): ReadonlyArray<Flow> => {
  const { finish } = settings.confirm;
  if (finish === "always") return [humanGate()];
  if (finish === "auto") return [on(judgeStep(settings, showsChange), { ask: humanGate() })];
  return [];
};

const loopConfigOf = (settings: ResolvedDoSettings) => ({
  id: "do_loop",
  maxAuto: settings.rounds.auto,
  maxHuman: settings.rounds.human,
  // Each human round (initial + `human` pushbacks) gets up to `auto` AI attempts (including the first).
  maxTotal: settings.rounds.auto * (settings.rounds.human + 1),
  stallFingerprints: 2,
  onExhausted: lastGate(),
});

const testAuthorStep = (settings: ResolvedDoSettings): Flow =>
  step({
    kind: "ai",
    id: "test_author",
    executorId: "test_author",
    executorDigest: "do-test-author-v1",
    label: "テストを先に作る",
    station: "forge",
    role: "@test_author",
    workspace: "write_exclusive",
    ...(usesWebSearch(settings, "test_author") ? { webSearch: true as const } : {}),
    inputJsonSchema: EMPTY_OBJ,
    portJsonSchemas: { done: TEST_AUTHOR_DONE_SCHEMA },
    timeoutMs: 15 * 60_000,
    retry: retryOf(settings.agents.testAuthor),
  });

const implStep = (settings: ResolvedDoSettings): Flow =>
  step({
    kind: "ai",
    id: "impl",
    executorId: "impl",
    executorDigest: "do-impl-v1",
    label: "実装",
    station: "forge",
    role: "@dev",
    workspace: "write_exclusive",
    ...(usesWebSearch(settings, "impl") ? { webSearch: true as const } : {}),
    inputJsonSchema: EMPTY_OBJ,
    portJsonSchemas: { done: IMPL_DONE_SCHEMA },
    timeoutMs: 30 * 60_000,
    retry: retryOf(settings.agents.implement),
  });

const commandStepFlow = (c: CommandStep, marks: ReadonlyArray<string> = []): Flow => {
  const exitCodePortMap: Record<string, string> = { "0": "pass" };
  for (const code of c.failCodes ?? [1]) {
    exitCodePortMap[String(code)] = "fail";
  }
  return step({
    kind: "tool",
    id: `cmd_${c.id}`,
    checkId: `cmd_${c.id}`,
    command: c.run,
    label: c.label,
    station: "lab_fast",
    exitCodePortMap,
    covers: marks,
    timeoutMs: (c.minutes ?? 5) * 60_000,
  });
};

const testStepsOf = (
  settings: ResolvedDoSettings,
  marks: ReadonlyArray<string> = [],
): ReadonlyArray<Flow> =>
  (settings.tests ?? []).map((t) =>
    step({
      kind: "tool",
      id: `test_${t.id}`,
      checkId: t.id,
      command: t.command,
      label: `テスト: ${t.id}`,
      station: "lab_fast",
      exitCodePortMap: { "0": "pass", "1": "fail" },
      covers: [...(t.covers ?? []), ...marks],
      timeoutMs: t.timeoutMs ?? 5 * 60_000,
    }),
  );

const investigateStep = (settings: ResolvedDoSettings): Flow => {
  const invWeb = usesWebSearch(settings, "investigate");
  return step({
    kind: "ai",
    id: "investigate",
    executorId: "investigate",
    executorDigest: "do-investigate-v1",
    label: "調査",
    station: "design_room",
    role: "@investigate",
    workspace: "readonly",
    ...(invWeb ? { webSearch: true as const } : {}),
    inputJsonSchema: EMPTY_OBJ,
    portJsonSchemas: { done: invWeb ? INVESTIGATE_DONE_WEB_SCHEMA : INVESTIGATE_DONE_SCHEMA },
    timeoutMs: 30 * 60_000,
    retry: retryOf(settings.agents.investigate),
  });
};

const checkStep = (settings: ResolvedDoSettings): Flow =>
  step({
    kind: "ai",
    id: "check",
    executorId: "check",
    executorDigest: "do-check-v1",
    label: "根拠の確認",
    station: "lab_deep",
    role: "@check",
    workspace: "readonly",
    ...(usesWebSearch(settings, "check") ? { webSearch: true as const } : {}),
    inputJsonSchema: EMPTY_OBJ,
    portJsonSchemas: { approved: CHECK_APPROVED_SCHEMA, rejected: CHECK_REJECTED_SCHEMA },
    timeoutMs: 15 * 60_000,
    retry: retryOf(settings.agents.check),
  });

const customAiStep = (settings: ResolvedDoSettings, s: AiStep): Flow => {
  const nodeId = `step_${s.id}`;
  const isWrite = s.access === "write";
  const isReject = s.canReject === true;
  const timeoutMinutes = s.minutes ?? (isWrite ? 30 : 15);
  return step({
    kind: "ai",
    id: nodeId,
    executorId: nodeId,
    executorDigest: "do-step-v1",
    label: s.label,
    station: isWrite ? "forge" : isReject ? "lab_deep" : "design_room",
    role: `@${nodeId}`,
    workspace: isWrite ? "write_exclusive" : "readonly",
    ...(stepUsesWebSearch(settings, s) ? { webSearch: true as const } : {}),
    inputJsonSchema: EMPTY_OBJ,
    portJsonSchemas: isReject
      ? { approved: CHECK_APPROVED_SCHEMA, rejected: CHECK_REJECTED_SCHEMA }
      : { done: IMPL_DONE_SCHEMA },
    timeoutMs: timeoutMinutes * 60_000,
    retry: retryOf(stepAgentOf(settings, s)),
  });
};

/**
 * What makes the checks of one checks-only plan its own. A pass is kept by what the check is, on
 * which tree, and would answer for the next plan's without running it: `covers` is part of that.
 */
export const planMarkOf = (planId: string): string => `do-plan:${planId}`;

/**
 * Checks of which each runs though another failed, so that whoever mends hears of them all; they
 * pass only if all do. Two at once, for a join of "all" in turn ends with the first that fails.
 */
const checksTogether = (id: string, checks: ReadonlyArray<Flow>): Flow =>
  par(Object.fromEntries(checks.map((flow, i) => [`s_${i + 1}`, flow])), {
    id,
    join: "all",
    maxConcurrent: 2,
  });

/** Builds the unexpanded workflow `Flow` purely from resolved settings, request, and recipe. */
export const buildDoFlow = (
  settings: ResolvedDoSettings,
  request: Pick<DoRequest, "flow" | "testFirst">,
  recipe?: Recipe,
  planId?: string,
): Flow => {
  const active = resolveRecipe(request.flow, recipe);
  const collision = commandTestIdCollision(active, settings);
  if (collision !== undefined) throw new Error(collision);

  if (active.kind === "checks") {
    const marks = planId === undefined ? [] : [planMarkOf(planId)];
    const checkFlows: Array<Flow> = [];
    for (const s of active.steps) {
      if (s.step === "command") {
        checkFlows.push(commandStepFlow(s, marks));
      } else if (s.step === "tests") {
        checkFlows.push(...testStepsOf(settings, marks));
      }
    }
    if (checkFlows.length === 0) {
      throw new Error("実行する検査が 0 件です（リポの設定にテスト（tests）が登録されていません）");
    }
    // `allSettled` + `maxConcurrent: 1` runs every check sequentially in order without stopping on fail/stop.
    const branches = Object.fromEntries(checkFlows.map((flow, i) => [`s_${i + 1}`, flow]));
    return par(branches, { id: "checks_par", join: "allSettled", maxConcurrent: 1 });
  }

  const beforeFlows: Array<Flow> = [];
  for (const s of beforeRoundsOf(active)) {
    if (s.step === "testFirst") {
      if (decideTestFirst(settings, request, active).enabled) {
        beforeFlows.push(testAuthorStep(settings));
      }
    } else if (s.step === "ai") {
      beforeFlows.push(customAiStep(settings, s));
    }
  }

  const bodySteps: Array<Flow> = [];
  // The checks since the last step of another kind.
  let checks: Array<Flow> = [];
  let groups = 0;
  const endChecks = () => {
    if (checks.length === 1) bodySteps.push(checks[0]!);
    else if (checks.length > 1) {
      groups += 1;
      bodySteps.push(checksTogether(`checks_${groups}`, checks));
    }
    checks = [];
  };
  let hasFailCheck = false;
  let hasReview = false;
  let hasCanReject = false;

  for (const s of roundsOf(active)) {
    if (s.step !== "tests" && s.step !== "command") endChecks();
    switch (s.step) {
      case "implement":
        bodySteps.push(implStep(settings));
        break;
      case "tests": {
        const tools = testStepsOf(settings);
        if (tools.length > 0) {
          checks.push(...tools);
          hasFailCheck = true;
        }
        break;
      }
      case "command":
        checks.push(commandStepFlow(s));
        hasFailCheck = true;
        break;
      case "review":
        if (settings.agents.review.length > 0) {
          bodySteps.push(REVIEW_MARK);
          hasReview = true;
        }
        break;
      case "investigate":
        bodySteps.push(investigateStep(settings));
        break;
      case "check":
        bodySteps.push(checkStep(settings));
        hasCanReject = true;
        break;
      case "ai":
        bodySteps.push(customAiStep(settings, s));
        if (s.canReject === true) hasCanReject = true;
        break;
    }
  }

  endChecks();
  const approval = approvalPart(settings, active.kind === "implement");
  bodySteps.push(...approval);

  const repeatOn: Array<string> = [
    ...(hasFailCheck ? ["fail"] : []),
    ...(hasReview || hasCanReject ? ["rejected"] : []),
    ...(settings.confirm.finish !== "never" ? ["pushback"] : []),
  ];

  const body = chain(bodySteps as unknown as readonly [Flow, ...ReadonlyArray<Flow>]);
  const main = repeatOn.length === 0 ? body : loop(loopConfigOf(settings), body, { repeatOn });
  return beforeFlows.length === 0
    ? main
    : chain([...beforeFlows, main] as unknown as readonly [Flow, ...ReadonlyArray<Flow>]);
};
