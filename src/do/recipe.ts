import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import type { CliError } from "effect/cli";
import { Binding, Text, castProblem, refuse } from "../spec/spec-parts.ts";
import { canonicalJson } from "../ir/dsl.ts";
import type { RoleBinding } from "../ir/types.ts";
import { HIDDEN, inline, unhidden } from "../surface/name.ts";
import {
  check,
  implement,
  investigate,
  review,
  rounds,
  testFirst,
  tests,
  workflow,
  type AiStep,
  type CheckStep,
  type CommandStep,
  type ImplementStep,
  type InnerStep,
  type InvestigateStep,
  type JudgeConfig,
  type Recipe,
  type RecipeKind,
  type RecipeStep,
  type ReviewStep,
  type RoundsStep,
  type StepPrompt,
  type TestFirstStep,
  type TestsStep,
} from "./kit.ts";
import type { ResolvedDoSettings } from "./settings.ts";

/*
 * Strict JSON Schema, structural rules (`recipeProblems`), warnings, digest, and built-in
 * recipes for `fcktory do` workflows (docs/design/do-command.md, stage 4).
 */

const RESERVED_RECIPE_NAMES: ReadonlySet<string> = new Set([
  "implement",
  "investigate",
  "checks",
  "do",
  "default",
]);
const NAME_RE = /^[a-z][a-z0-9_-]{0,39}$/;
const STEP_ID_RE = /^[a-z][a-z0-9_-]{0,23}$/;
const MAX_CUSTOM_AI_STEPS = 8;
export const MAX_CUSTOM_TOTAL_STEPS = 16;

/** Whether `name` is a valid custom workflow name (lowercase, bounded, not reserved). */
export const isValidCustomRecipeName = (name: string): boolean =>
  NAME_RE.test(name) && !RESERVED_RECIPE_NAMES.has(name);

/** Whether `name` is either a built-in workflow (`implement`/`investigate`/`checks`) or a valid custom name. */
export const isValidWorkflowName = (name: string): boolean =>
  name === "implement" ||
  name === "investigate" ||
  name === "checks" ||
  isValidCustomRecipeName(name);

const hasHiddenInline = (value: string): boolean => HIDDEN.test(value);
const hasHiddenMultiline = (value: string): boolean => HIDDEN.test(value.replace(/[\n\t]/g, ""));

const RecipeNameSchema = Schema.String.check(
  Schema.makeFilter((s) =>
    !NAME_RE.test(s)
      ? "name は小文字英字で始まり、小文字英数字と - / _ の 40 文字以内にしてください"
      : RESERVED_RECIPE_NAMES.has(s)
        ? `name に "${s}" は使えません（内蔵の予約名です）`
        : undefined,
  ),
);

export const StepIdSchema = Schema.String.check(
  Schema.makeFilter((s) =>
    STEP_ID_RE.test(s)
      ? undefined
      : "id は小文字英字で始まり、小文字英数字と - / _ の 24 文字以内にしてください",
  ),
);

export const inlineText = (max: number, field: string) =>
  Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(max),
    Schema.makeFilter((s) =>
      s.trim().length === 0
        ? `${field} は空にできません`
        : hasHiddenInline(s)
          ? `${field} に制御文字や不可視文字・改行は使えません`
          : undefined,
    ),
  );

const InstructionsSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(8_000),
  Schema.makeFilter((s) =>
    s.trim().length === 0
      ? "instructions は空にできません"
      : hasHiddenMultiline(s)
        ? "instructions に改行・タブ以外の制御文字や不可視文字は使えません"
        : undefined,
  ),
);

const StepPromptSchema = Schema.Struct({
  text: InstructionsSchema,
  mode: Schema.Literals(["add", "replace"]),
});

/** Why an AI was chosen: for the owner, and in no instruction to an AI. */
const WhySchema = inlineText(200, "why");

const JudgeConfigSchema = Schema.Struct({
  agent: Schema.optional(Binding),
  why: Schema.optional(WhySchema),
  prompt: Schema.optional(StepPromptSchema),
});

const TestFirstStepSchema = Schema.Struct({
  step: Schema.Literal("testFirst"),
  agent: Schema.optional(Binding),
  why: Schema.optional(WhySchema),
  prompt: Schema.optional(StepPromptSchema),
});

const ImplementStepSchema = Schema.Struct({
  step: Schema.Literal("implement"),
  agent: Schema.optional(Binding),
  why: Schema.optional(WhySchema),
  prompt: Schema.optional(StepPromptSchema),
});

const TestsStepSchema = Schema.Struct({
  step: Schema.Literal("tests"),
});

const ReviewStepSchema = Schema.Struct({
  step: Schema.Literal("review"),
  agents: Schema.optional(
    Schema.Array(Binding).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  ),
  verify: Schema.optional(Schema.Array(Binding).check(Schema.isMaxLength(8))),
  why: Schema.optional(WhySchema),
  prompt: Schema.optional(StepPromptSchema),
});

const InvestigateStepSchema = Schema.Struct({
  step: Schema.Literal("investigate"),
  agent: Schema.optional(Binding),
  why: Schema.optional(WhySchema),
  prompt: Schema.optional(StepPromptSchema),
});

const CheckStepSchema = Schema.Struct({
  step: Schema.Literal("check"),
  agent: Schema.optional(Binding),
  why: Schema.optional(WhySchema),
  prompt: Schema.optional(StepPromptSchema),
});

const AiStepSchema = Schema.Struct({
  step: Schema.Literal("ai"),
  id: StepIdSchema,
  label: inlineText(40, "label"),
  instructions: InstructionsSchema,
  access: Schema.Literals(["read", "write"]),
  canReject: Schema.optional(Schema.Literal(true)),
  webSearch: Schema.optional(Schema.Boolean),
  agent: Schema.optional(Binding),
  why: Schema.optional(WhySchema),
  minutes: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 60 })),
  ),
});

const CommandArg = Text.check(
  Schema.makeFilter((arg) =>
    arg.includes("\u0000") ? "コマンドの引数に NUL 文字は使えません" : undefined,
  ),
);

/** A command that judges: a step of a workflow, or one of a repository's own `checks`. */
export const CommandCheckSchema = Schema.Struct({
  id: StepIdSchema,
  label: inlineText(40, "label"),
  run: Schema.TupleWithRest(Schema.Tuple([CommandArg]), [CommandArg]),
  minutes: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 30 })),
  ),
  failCodes: Schema.optional(
    Schema.Array(
      Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 255 })),
    ).check(
      Schema.isMinLength(1),
      Schema.makeFilter((codes) =>
        new Set(codes).size === codes.length
          ? undefined
          : "failCodes に重複する終了コードは指定できません",
      ),
    ),
  ),
});

const CommandStepSchema = Schema.Struct({
  step: Schema.Literal("command"),
  ...CommandCheckSchema.fields,
});

const InnerStepSchema = Schema.Union([
  ImplementStepSchema,
  TestsStepSchema,
  ReviewStepSchema,
  InvestigateStepSchema,
  CheckStepSchema,
  AiStepSchema,
  CommandStepSchema,
]);

const RoundsStepSchema = Schema.Struct({
  step: Schema.Literal("rounds"),
  steps: Schema.Array(InnerStepSchema),
});

const RecipeStepSchema = Schema.Union([
  TestFirstStepSchema,
  RoundsStepSchema,
  AiStepSchema,
  CommandStepSchema,
  TestsStepSchema,
]);

const collectAllAiSteps = (steps: ReadonlyArray<RecipeStep>): ReadonlyArray<AiStep> => {
  const out: Array<AiStep> = [];
  for (const s of steps) {
    if (s.step === "ai") out.push(s);
    else if (s.step === "rounds") {
      for (const inner of s.steps) {
        if (inner.step === "ai") out.push(inner);
      }
    }
  }
  return out;
};

const collectAllCommandSteps = (steps: ReadonlyArray<RecipeStep>): ReadonlyArray<CommandStep> => {
  const out: Array<CommandStep> = [];
  for (const s of steps) {
    if (s.step === "command") out.push(s);
    else if (s.step === "rounds") {
      for (const inner of s.steps) {
        if (inner.step === "command") out.push(inner);
      }
    }
  }
  return out;
};

export const RecipeSchema = Schema.Struct({
  version: Schema.Literal(1),
  name: RecipeNameSchema,
  kind: Schema.Literals(["implement", "investigate", "checks"]),
  description: inlineText(400, "description"),
  steps: Schema.Array(RecipeStepSchema),
  judge: Schema.optional(JudgeConfigSchema),
}).check(
  Schema.makeFilter((recipe) => {
    const ais = collectAllAiSteps(recipe.steps);
    const cmds = collectAllCommandSteps(recipe.steps);
    if (ais.length > MAX_CUSTOM_AI_STEPS) {
      return `自由な手順は ${MAX_CUSTOM_AI_STEPS} 個までです（${ais.length} 個あります）`;
    }
    if (ais.length + cmds.length > MAX_CUSTOM_TOTAL_STEPS) {
      return `自由な手順とコマンド手順は合わせて ${MAX_CUSTOM_TOTAL_STEPS} 個までです（${ais.length + cmds.length} 個あります）`;
    }
    const seen = new Set<string>();
    for (const s of [...ais, ...cmds]) {
      if (seen.has(s.id)) return `手順の id "${s.id}" が重複しています`;
      seen.add(s.id);
    }
    return undefined;
  }),
);

/** Built-in recipes representing the default implement, investigate, and checks workflows. */
export const BUILT_IN: Readonly<Record<RecipeKind, Recipe>> = {
  implement: workflow({
    name: "implement",
    kind: "implement",
    description: "テストを先に作り、実装・テスト・審査を通して仕上げる内蔵の実装工程",
    steps: [testFirst(), rounds([implement(), tests(), review()])],
  }),
  investigate: workflow({
    name: "investigate",
    kind: "investigate",
    description: "リポを調べ、根拠の確認を通して報告をまとめる内蔵の調査工程",
    steps: [rounds([investigate(), check()])],
  }),
  checks: workflow({
    name: "checks",
    kind: "checks",
    description:
      "AI を使わず、リポのテストとリポ設定の検査（checks）だけを動かして結果を報告する内蔵の検査工程",
    steps: [tests()],
  }),
};

/** Whether `recipe` is one of the built-in workflows. */
export const isBuiltInRecipe = (recipe: Recipe): boolean =>
  recipe.name === "implement" || recipe.name === "investigate" || recipe.name === "checks";

/** Resolves an optional recipe to its built-in counterpart and checks kind match. */
export const resolveRecipe = (kind: RecipeKind, recipe?: Recipe): Recipe => {
  const active = recipe ?? BUILT_IN[kind];
  if (active.kind !== kind) {
    throw new Error(`request.flow (${kind}) と工程の種別 (${active.kind}) が一致しません`);
  }
  const problems = recipeProblems(active);
  if (problems.length > 0) {
    throw new Error(`工程 "${active.name}" の形が不正です: ${problems.join(" / ")}`);
  }
  return active;
};

/** Canonical SHA-256 hex digest of a recipe. */
export const recipeDigest = (recipe: Recipe): string =>
  createHash("sha256").update(canonicalJson(recipe)).digest("hex");

/** All custom `ai` steps in execution order (before rounds, then inside rounds). */
export const customStepsOf = (recipe: Recipe): ReadonlyArray<AiStep> =>
  collectAllAiSteps(recipe.steps);

/** All `command` steps in execution order (top-level for checks, or inside rounds). */
export const commandStepsOf = (recipe: Recipe): ReadonlyArray<CommandStep> =>
  collectAllCommandSteps(recipe.steps);

/** Steps placed before `rounds`. */
export const beforeRoundsOf = (recipe: Recipe): ReadonlyArray<Exclude<RecipeStep, RoundsStep>> =>
  recipe.kind === "checks"
    ? []
    : recipe.steps.filter((s): s is Exclude<RecipeStep, RoundsStep> => s.step !== "rounds");

/** Steps inside the single `rounds` block (empty if missing). */
export const roundsOf = (recipe: Recipe): ReadonlyArray<InnerStep> => {
  const found = recipe.steps.find((s): s is RoundsStep => s.step === "rounds");
  return found === undefined ? [] : found.steps;
};

/** The commands of the settings that put the work of `recipe` in order: none where none is written. */
export const fixesOf = (
  recipe: Recipe,
  settings: { readonly fixes?: ResolvedDoSettings["fixes"] | undefined },
): NonNullable<ResolvedDoSettings["fixes"]> =>
  recipe.kind === "implement" ? (settings.fixes ?? []) : [];

/** The last step of the rounds that writes: what it leaves is the version that is looked at. */
export const lastWriterOf = (recipe: Recipe): ImplementStep | AiStep | undefined =>
  roundsOf(recipe).findLast(
    (s): s is ImplementStep | AiStep =>
      s.step === "implement" || (s.step === "ai" && s.access === "write"),
  );

/** Whether `recipe` contains the named built-in step. */
export const recipeHasStep = (recipe: Recipe, name: "testFirst" | "tests" | "review"): boolean =>
  name === "testFirst"
    ? recipe.steps.some((s) => s.step === "testFirst")
    : name === "tests"
      ? recipe.steps.some((s) => s.step === "tests") ||
        roundsOf(recipe).some((s) => s.step === "tests")
      : roundsOf(recipe).some((s) => s.step === name);

const fromSettings = new WeakSet<CommandStep>();
/** Whether `withChecks` put it in: it is written in the repository's settings, not the workflow. */
export const isRepoCheck = (step: CommandStep): boolean => fromSettings.has(step);

/**
 * `recipe` with the repository's own checks right after its tests, as commands of its own: none
 * where it has no tests, nor one that it runs already. The same again of what it gives back.
 */
export const withChecks = (
  recipe: Recipe,
  settings: { readonly checks?: ResolvedDoSettings["checks"] | undefined },
): Recipe => {
  const own = new Set(commandStepsOf(recipe).map(({ run }) => JSON.stringify(run)));
  const added = (settings.checks ?? [])
    .filter(({ run }) => !own.has(JSON.stringify(run)))
    .map((check): CommandStep => {
      const step: CommandStep = { step: "command", ...check };
      fromSettings.add(step);
      return step;
    });
  if (added.length === 0 || !recipeHasStep(recipe, "tests")) return recipe;
  return {
    ...recipe,
    steps: recipe.steps.flatMap((s): ReadonlyArray<RecipeStep> => {
      if (s.step === "tests") return [s, ...added];
      if (s.step !== "rounds") return [s];
      return [
        {
          ...s,
          steps: s.steps.flatMap((one): ReadonlyArray<InnerStep> =>
            one.step === "tests" ? [one, ...added] : [one],
          ),
        },
      ];
    }),
  };
};

/** Why the repository's checks cannot be put in `recipe`, if they cannot. */
export const checksProblem = (
  recipe: Recipe,
  settings: Parameters<typeof withChecks>[1],
): string | undefined => {
  const both = withChecks(recipe, settings);
  const problems = both === recipe ? [] : recipeProblems(both);
  return problems.length === 0
    ? undefined
    : `リポ設定の checks を工程 "${recipe.name}" に入れられません: ${problems.join(" / ")}。checks か工程のどちらかを直してください`;
};

/** Returns a Japanese error if any repo `tests` id collides with a command step's `cmd_<id>` checkId. */
export const commandTestIdCollision = (
  recipe: Recipe,
  settings: { readonly tests?: ResolvedDoSettings["tests"] },
): string | undefined => {
  if (!recipeHasStep(recipe, "tests")) return undefined;
  const cmds = commandStepsOf(recipe);
  if (cmds.length === 0) return undefined;
  const cmdCheckIds = new Set(cmds.map((c) => `cmd_${c.id}`));
  const dup = (settings.tests ?? []).find((t) => cmdCheckIds.has(t.id));
  return dup === undefined
    ? undefined
    : `リポ設定のテスト id "${dup.id}" がコマンド手順 "${dup.id.slice("cmd_".length)}" の検査名（cmd_...）とぶつかっています`;
};

/** Resolves the AI binding for a custom step (explicit `agent`, or implement/check default). */
export const stepAgentOf = (settings: ResolvedDoSettings, s: AiStep): RoleBinding =>
  s.agent ?? (s.access === "write" ? settings.agents.implement : settings.agents.check);

/** Single rule for whether a custom AI step may use web search. */
export const stepUsesWebSearch = (
  settings: { readonly webSearch?: ResolvedDoSettings["webSearch"] },
  s: AiStep,
): boolean => settings.webSearch === true && s.webSearch !== false;

type BuiltInPromptRole = "testFirst" | "implement" | "review" | "investigate" | "check" | "judge";

/** Looks up an optional step-level prompt configured in `recipe` for a built-in role. */
export const stepPromptOf = (
  recipe: Recipe | undefined,
  role: BuiltInPromptRole,
): StepPrompt | undefined => {
  if (recipe === undefined) return undefined;
  if (role === "judge") return recipe.judge?.prompt;
  if (role === "testFirst") {
    const found = beforeRoundsOf(recipe).find((s): s is TestFirstStep => s.step === "testFirst");
    return found?.prompt;
  }
  const found = roundsOf(recipe).find((s) => s.step === role);
  if (
    found === undefined ||
    found.step === "tests" ||
    found.step === "ai" ||
    found.step === "command"
  )
    return undefined;
  return found.prompt;
};

const collectStepPrompts = (recipe: Recipe): ReadonlyArray<readonly [string, StepPrompt]> => {
  const out: Array<readonly [string, StepPrompt]> = [];
  for (const s of beforeRoundsOf(recipe)) {
    if (s.step === "testFirst" && s.prompt !== undefined) out.push(["テストを先に作る", s.prompt]);
  }
  for (const s of roundsOf(recipe)) {
    if (s.step === "implement" && s.prompt !== undefined) out.push(["実装", s.prompt]);
    else if (s.step === "review" && s.prompt !== undefined) out.push(["審査", s.prompt]);
    else if (s.step === "investigate" && s.prompt !== undefined) out.push(["調査", s.prompt]);
    else if (s.step === "check" && s.prompt !== undefined) out.push(["根拠の確認", s.prompt]);
  }
  if (recipe.judge?.prompt !== undefined) out.push(["承認要否の判断", recipe.judge.prompt]);
  return out;
};

/** Whether any built-in step or judge in `recipe` specifies a custom prompt. */
export const recipeHasPrompts = (recipe: Recipe): boolean => collectStepPrompts(recipe).length > 0;

/** Formats a 1-based step number as a circled digit (`①`..`㊿`, fallback `(n)`). */
const circledNumber = (n: number): string => {
  if (n >= 1 && n <= 20) return String.fromCodePoint(0x245f + n);
  if (n >= 21 && n <= 35) return String.fromCodePoint(0x3251 + (n - 21));
  if (n >= 36 && n <= 50) return String.fromCodePoint(0x32b1 + (n - 36));
  return `(${n})`;
};

export type NumberedStepItem =
  | {
      readonly number: number;
      readonly mark: string;
      readonly phase: "before";
      readonly active: boolean;
      readonly kind: "testFirst";
      readonly raw: TestFirstStep;
    }
  | {
      readonly number: number;
      readonly mark: string;
      readonly phase: "before" | "rounds";
      readonly active: true;
      readonly kind: "ai";
      readonly raw: AiStep;
    }
  | {
      readonly number: number;
      readonly mark: string;
      readonly phase: "rounds";
      readonly active: true;
      readonly kind: "implement";
      readonly raw: ImplementStep;
    }
  | {
      readonly number: number;
      readonly mark: string;
      readonly phase: "rounds";
      readonly active: true;
      readonly kind: "fixes";
      /** What it is called, with what is run. */
      readonly label: string;
    }
  | {
      readonly number: number;
      readonly mark: string;
      readonly phase: "rounds" | "checks";
      readonly active: boolean;
      readonly kind: "tests";
      readonly raw: TestsStep;
    }
  | {
      readonly number: number;
      readonly mark: string;
      readonly phase: "rounds" | "checks";
      readonly active: true;
      readonly kind: "command";
      readonly raw: CommandStep;
    }
  | {
      readonly number: number;
      readonly mark: string;
      readonly phase: "rounds";
      readonly active: boolean;
      readonly kind: "review";
      readonly raw: ReviewStep;
    }
  | {
      readonly number: number;
      readonly mark: string;
      readonly phase: "rounds";
      readonly active: true;
      readonly kind: "investigate";
      readonly raw: InvestigateStep;
    }
  | {
      readonly number: number;
      readonly mark: string;
      readonly phase: "rounds";
      readonly active: true;
      readonly kind: "check";
      readonly raw: CheckStep;
    }
  | {
      readonly number: number;
      readonly mark: string;
      readonly phase: "finish";
      readonly active: true;
      readonly kind: "judge";
      readonly raw: JudgeConfig | undefined;
    }
  | {
      readonly number: number;
      readonly mark: string;
      readonly phase: "finish";
      readonly active: true;
      readonly kind: "human" | "exhausted" | "done" | "discarded";
    };

/**
 * Single pure step-numbering rule shared by Mermaid diagrams, step lists, `--json`, `do plan`
 * summaries, and AI instructions. Start is never numbered; skipped steps keep their number.
 */
export const numberWorkflowSteps = (
  recipe: Recipe,
  options: {
    readonly testFirstActive: boolean;
    readonly hasTests: boolean;
    readonly hasReview: boolean;
    readonly finish: "auto" | "always" | "never";
    /** What the settings have run after the last step that writes, a step of its own if any. */
    readonly fixes?: ResolvedDoSettings["fixes"] | undefined;
  },
): ReadonlyArray<NumberedStepItem> => {
  const out: Array<NumberedStepItem> = [];
  let n = 0;
  const next = () => {
    n += 1;
    return { number: n, mark: circledNumber(n) };
  };

  if (recipe.kind === "checks") {
    for (const s of recipe.steps) {
      if (s.step === "command") {
        out.push({ ...next(), phase: "checks", active: true, kind: "command", raw: s });
      } else if (s.step === "tests") {
        out.push({
          ...next(),
          phase: "checks",
          active: options.hasTests,
          kind: "tests",
          raw: s,
        });
      }
    }
    out.push({ ...next(), phase: "finish", active: true, kind: "done" });
    return out;
  }

  for (const s of beforeRoundsOf(recipe)) {
    if (s.step === "testFirst") {
      out.push({
        ...next(),
        phase: "before",
        active: options.testFirstActive,
        kind: "testFirst",
        raw: s,
      });
    } else if (s.step === "ai") {
      out.push({
        ...next(),
        phase: "before",
        active: true,
        kind: "ai",
        raw: s,
      });
    }
  }

  const fixes = fixesOf(recipe, options);
  const lastWriter = lastWriterOf(recipe);
  let hasRetryEdge = options.finish !== "never";
  for (const s of roundsOf(recipe)) {
    switch (s.step) {
      case "implement":
        out.push({ ...next(), phase: "rounds", active: true, kind: "implement", raw: s });
        break;
      case "tests":
        if (options.hasTests) hasRetryEdge = true;
        out.push({ ...next(), phase: "rounds", active: options.hasTests, kind: "tests", raw: s });
        break;
      case "command":
        hasRetryEdge = true;
        out.push({ ...next(), phase: "rounds", active: true, kind: "command", raw: s });
        break;
      case "review":
        if (options.hasReview) hasRetryEdge = true;
        out.push({
          ...next(),
          phase: "rounds",
          active: options.hasReview,
          kind: "review",
          raw: s,
        });
        break;
      case "investigate":
        out.push({ ...next(), phase: "rounds", active: true, kind: "investigate", raw: s });
        break;
      case "check":
        hasRetryEdge = true;
        out.push({ ...next(), phase: "rounds", active: true, kind: "check", raw: s });
        break;
      case "ai":
        if (s.canReject === true) hasRetryEdge = true;
        out.push({ ...next(), phase: "rounds", active: true, kind: "ai", raw: s });
        break;
    }
    if (s === lastWriter && fixes.length > 0) {
      const label = `自動修正：${fixes.map((fix) => fix.label).join("、")}`;
      out.push({ ...next(), phase: "rounds", active: true, kind: "fixes", label });
    }
  }

  if (options.finish === "auto") {
    out.push({ ...next(), phase: "finish", active: true, kind: "judge", raw: recipe.judge });
    out.push({ ...next(), phase: "finish", active: true, kind: "human" });
  } else if (options.finish === "always") {
    out.push({ ...next(), phase: "finish", active: true, kind: "human" });
  }

  if (hasRetryEdge) {
    out.push({ ...next(), phase: "finish", active: true, kind: "exhausted" });
  }
  out.push({ ...next(), phase: "finish", active: true, kind: "done" });
  if (hasRetryEdge) {
    out.push({ ...next(), phase: "finish", active: true, kind: "discarded" });
  }

  return out;
};

/**
 * Pure structural validator returning owner-readable Japanese reasons for every broken rule.
 * Accepts both built-in and custom recipes (`BUILT_IN` always yields `[]`).
 */
export const recipeProblems = (recipe: Recipe): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  const allAis = collectAllAiSteps(recipe.steps);
  const allCmds = collectAllCommandSteps(recipe.steps);

  if (allAis.length > MAX_CUSTOM_AI_STEPS) {
    problems.push(`自由な手順は ${MAX_CUSTOM_AI_STEPS} 個までです（${allAis.length} 個あります）`);
  }
  if (allAis.length + allCmds.length > MAX_CUSTOM_TOTAL_STEPS) {
    problems.push(
      `自由な手順とコマンド手順は合わせて ${MAX_CUSTOM_TOTAL_STEPS} 個までです（${allAis.length + allCmds.length} 個あります）`,
    );
  }
  const seenIds = new Set<string>();
  const reportedDups = new Set<string>();
  for (const s of [...allAis, ...allCmds]) {
    if (seenIds.has(s.id) && !reportedDups.has(s.id)) {
      reportedDups.add(s.id);
      problems.push(`手順の id "${s.id}" が重複しています`);
    }
    seenIds.add(s.id);
  }

  for (const c of allCmds) {
    if (
      c.minutes !== undefined &&
      (!Number.isInteger(c.minutes) || c.minutes < 1 || c.minutes > 30)
    ) {
      problems.push(`コマンド手順 "${c.id}" の minutes は 1〜30 の整数にしてください`);
    }
    if (c.failCodes !== undefined) {
      if (c.failCodes.length === 0) {
        problems.push(`コマンド手順 "${c.id}" の failCodes は 1 個以上にしてください`);
      } else if (
        c.failCodes.some((n) => !Number.isInteger(n) || n < 1 || n > 255) ||
        new Set(c.failCodes).size !== c.failCodes.length
      ) {
        problems.push(
          `コマンド手順 "${c.id}" の failCodes は 1〜255 の重複しない整数にしてください`,
        );
      }
    }
  }

  if (recipe.kind === "checks") {
    if (recipe.judge !== undefined) {
      problems.push("検査だけの工程（checks）では judge を指定できません");
    }
    if (recipe.steps.length === 0) {
      problems.push("検査だけの工程（checks）には command または tests を 1 つ以上並べてください");
    }
    let testsCount = 0;
    for (const s of recipe.steps) {
      if (s.step === "tests") {
        testsCount += 1;
      } else if (s.step !== "command") {
        problems.push(
          `検査だけの工程（checks）では ${s.step} を使えません（command と tests だけです）`,
        );
      }
    }
    if (testsCount > 1) {
      problems.push(`検査だけの工程（checks）の tests は 1 つまでです（現在 ${testsCount} 個）`);
    }
    return problems;
  }

  const roundsIndices: Array<number> = [];
  let testFirstCount = 0;
  for (let i = 0; i < recipe.steps.length; i += 1) {
    const s = recipe.steps[i]!;
    if (s.step === "rounds") {
      roundsIndices.push(i);
    } else if (s.step === "testFirst") {
      testFirstCount += 1;
    } else if (s.step === "command" || s.step === "tests") {
      problems.push(`${s.step} は rounds の中に置いてください`);
    } else if (s.step === "ai") {
      if (s.access === "write") {
        problems.push(
          `rounds の前に置ける自由な手順は access: "read" だけです（${s.id} は write です）`,
        );
      }
      if (s.canReject === true) {
        problems.push(`rounds の前に置いた自由な手順（${s.id}）では canReject を使えません`);
      }
    }
  }

  if (roundsIndices.length === 0) {
    problems.push("rounds（くり返し）がちょうど 1 つ必要です");
  } else if (roundsIndices.length > 1) {
    problems.push(
      `rounds（くり返し）は 1 つだけにしてください（${roundsIndices.length} 個あります）`,
    );
  }
  if (roundsIndices.length > 0 && roundsIndices.at(-1) !== recipe.steps.length - 1) {
    problems.push("rounds（くり返し）は手順の最後に置いてください");
  }

  if (recipe.kind === "investigate" && testFirstCount > 0) {
    problems.push("調査工程（investigate）では testFirst を使えません");
  } else if (testFirstCount > 1) {
    problems.push(`testFirst は 1 つまでです（${testFirstCount} 個あります）`);
  }

  for (const s of allAis) {
    if (s.canReject === true && s.access !== "read") {
      problems.push(`canReject は access: "read" の手順でだけ使えます（${s.id} は write です）`);
    }
    if (s.agent !== undefined) {
      const agentErr = castProblem({ [`@step_${s.id}`]: s.agent });
      if (agentErr !== undefined) {
        problems.push(`手順 "${s.id}" の agent は使えません: ${agentErr}`);
      }
    }
  }

  const checkBinding = (where: string, role: `@${string}`, binding: RoleBinding) => {
    const err = castProblem({ [role]: binding });
    if (err !== undefined) problems.push(`${where} は使えません: ${err}`);
  };

  for (const s of beforeRoundsOf(recipe)) {
    if (s.step === "testFirst" && s.agent !== undefined) {
      checkBinding('手順 "testFirst" の agent', "@test_author", s.agent);
    }
  }
  if (recipe.judge?.agent !== undefined) {
    checkBinding("judge の agent", "@judge", recipe.judge.agent);
  }

  const innerSteps =
    roundsIndices.length > 0 ? (recipe.steps[roundsIndices[0]!] as RoundsStep).steps : undefined;

  for (const s of innerSteps ?? []) {
    if (s.step === "implement" && s.agent !== undefined) {
      checkBinding('手順 "implement" の agent', "@dev", s.agent);
    } else if (s.step === "investigate" && s.agent !== undefined) {
      checkBinding('手順 "investigate" の agent', "@investigate", s.agent);
    } else if (s.step === "check" && s.agent !== undefined) {
      checkBinding('手順 "check" の agent', "@check", s.agent);
    } else if (s.step === "review") {
      if (s.agents !== undefined) {
        if (s.agents.length === 0) {
          problems.push('手順 "review" の agents は 1 個以上にしてください');
        } else if (s.agents.length > 8) {
          problems.push(`手順 "review" の agents は 8 個までです（${s.agents.length} 個あります）`);
        }
        s.agents.forEach((b, i) =>
          checkBinding(`手順 "review" の agents[${i}]`, `@reviewer_${i + 1}`, b),
        );
      }
      if (s.verify !== undefined) {
        if (s.verify.length > 8) {
          problems.push(`手順 "review" の verify は 8 個までです（${s.verify.length} 個あります）`);
        }
        s.verify.forEach((b, i) =>
          checkBinding(`手順 "review" の verify[${i}]`, `@verifier_${i + 1}`, b),
        );
      }
    }
  }

  if (recipe.kind === "implement" && innerSteps !== undefined) {
    let implCount = 0;
    let testsCount = 0;
    let reviewCount = 0;
    let lastWriterIdx = -1;
    let firstCheckIdx = -1;

    for (let i = 0; i < innerSteps.length; i += 1) {
      const s = innerSteps[i]!;
      if (s.step === "implement") {
        implCount += 1;
        lastWriterIdx = i;
      } else if (s.step === "tests") {
        testsCount += 1;
        if (firstCheckIdx === -1) firstCheckIdx = i;
      } else if (s.step === "command") {
        if (firstCheckIdx === -1) firstCheckIdx = i;
      } else if (s.step === "review") {
        reviewCount += 1;
        if (firstCheckIdx === -1) firstCheckIdx = i;
      } else if (s.step === "investigate" || s.step === "check") {
        problems.push(`実装工程（implement）の rounds では ${s.step} を使えません`);
      } else if (s.step === "ai") {
        if (s.access === "write") lastWriterIdx = i;
        if (s.canReject === true && firstCheckIdx === -1) firstCheckIdx = i;
      }
    }

    if (implCount !== 1) {
      problems.push(
        `実装工程（implement）の rounds の中には implement がちょうど 1 つ必要です（現在 ${implCount} 個）`,
      );
    }
    if (testsCount > 1) {
      problems.push(`rounds の中の tests は 1 つまでです（現在 ${testsCount} 個）`);
    }
    if (reviewCount > 1) {
      problems.push(`rounds の中の review は 1 つまでです（現在 ${reviewCount} 個）`);
    }
    if (firstCheckIdx !== -1 && lastWriterIdx > firstCheckIdx) {
      problems.push(
        'rounds の中の書き換える手順（implement と access: "write"）は、tests・command・review・canReject の手順より前に置いてください',
      );
    }
  }

  if (recipe.kind === "investigate") {
    for (const s of innerSteps ?? []) {
      if (s.step === "ai" && s.access === "write") {
        problems.push(`調査工程（investigate）では access: "write" の手順は使えません（${s.id}）`);
      }
    }
    if (innerSteps !== undefined) {
      let invCount = 0;
      let checkCount = 0;
      let invIdx = -1;
      let checkIdx = -1;

      for (let i = 0; i < innerSteps.length; i += 1) {
        const s = innerSteps[i]!;
        if (s.step === "investigate") {
          invCount += 1;
          if (invIdx === -1) invIdx = i;
        } else if (s.step === "check") {
          checkCount += 1;
          if (checkIdx === -1) checkIdx = i;
        } else if (s.step === "implement" || s.step === "tests" || s.step === "review") {
          problems.push(`調査工程（investigate）の rounds では ${s.step} を使えません`);
        }
      }

      if (invCount !== 1) {
        problems.push(
          `調査工程（investigate）の rounds の中には investigate がちょうど 1 つ必要です（現在 ${invCount} 個）`,
        );
      }
      if (checkCount !== 1) {
        problems.push(
          `調査工程（investigate）の rounds の中には check がちょうど 1 つ必要です（現在 ${checkCount} 個）`,
        );
      }
      if (invIdx !== -1 && checkIdx !== -1 && checkIdx < invIdx) {
        problems.push("調査工程（investigate）では check を investigate より後に置いてください");
      }
      if (invIdx !== -1) {
        for (let i = 0; i < innerSteps.length; i += 1) {
          const s = innerSteps[i]!;
          if (s.step === "ai" && s.canReject === true && i < invIdx) {
            problems.push(
              `調査工程（investigate）では canReject の手順（${s.id}）を investigate より後に置いてください`,
            );
          } else if (s.step === "command" && i < invIdx) {
            problems.push(
              `調査工程（investigate）ではコマンド手順（${s.id}）を investigate より後に置いてください`,
            );
          }
        }
      }
    }
  }

  return problems;
};

/** Non-blocking warnings when a recipe omits implement safeguards or replaces standard prompts. */
export const recipeWarnings = (recipe: Recipe): ReadonlyArray<string> => {
  const warnings: Array<string> = [];
  if (recipe.kind === "implement") {
    if (!recipeHasStep(recipe, "tests")) {
      const cmdCount = commandStepsOf(recipe).length;
      warnings.push(
        cmdCount > 0
          ? `リポの設定のテスト（tests）は含まれていません（コマンドの検査は ${cmdCount} 個）`
          : "この工程にはテスト（tests）が含まれていません。",
      );
    }
    if (!recipeHasStep(recipe, "review")) {
      warnings.push("この工程には審査（review）が含まれていません。");
    }
    if (!recipeHasStep(recipe, "testFirst")) {
      warnings.push("この工程にはテスト先書き（testFirst）が含まれていません。");
    }
  }
  for (const [label, prompt] of collectStepPrompts(recipe)) {
    if (prompt.mode === "replace") {
      warnings.push(`${label}: 標準の役割の指示を置き換えています。`);
    }
  }
  return warnings;
};

/** Strictly decodes a custom recipe JSON object (unknown keys refused) and checks `recipeProblems`. */
export const decodeRecipe = (
  raw: unknown,
  where = "recipe",
): Effect.Effect<Recipe, CliError.UserError> =>
  Effect.gen(function* () {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return yield* refuse(`${inline(where)} は JSON オブジェクトである必要があります`);
    }
    const decoded = yield* Schema.decodeUnknownEffect(RecipeSchema, {
      onExcessProperty: "error",
    })(raw).pipe(
      Effect.mapError((error) =>
        refuse(
          `${inline(where)} の形式が不正です: ${error.message}`
            .split("\n")
            .map(unhidden)
            .join("\n"),
          error,
        ),
      ),
    );
    const problems = recipeProblems(decoded);
    if (problems.length > 0) {
      return yield* refuse(
        `${inline(where)} の手順に問題があります:\n${problems.map((p) => `- ${p}`).join("\n")}`,
      );
    }
    return decoded;
  });
