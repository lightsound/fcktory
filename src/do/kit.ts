/**
 * Standalone workflow kit copied into the sandbox as `fcktory.ts` (must have zero imports and
 * erasable TypeScript syntax only so Node runs it directly with type stripping).
 *
 * Example ("add a read-only security check after implementation"):
 * ```ts
 * import { ai, implement, review, rounds, testFirst, tests, workflow } from "./fcktory.ts";
 *
 * export default workflow({
 *   name: "impl-with-security",
 *   kind: "implement",
 *   description: "実装の後にセキュリティ観点だけの確認を挟む工程",
 *   steps: [
 *     testFirst(),
 *     rounds([
 *       implement(),
 *       ai({
 *         id: "security",
 *         label: "セキュリティ確認",
 *         instructions: "認証・認可の漏れ、入力検証の不備、秘密情報の露出がないかを確認する。",
 *         access: "read",
 *         canReject: true,
 *       }),
 *       tests(),
 *       review(),
 *     ]),
 *   ],
 * });
 * ```
 */

interface RecipeAgent {
  readonly vendor: "anthropic" | "openai" | "google" | "cognition";
  readonly cli: "claude" | "codex" | "agy" | "devin";
  readonly accountId: string;
  readonly model: string;
  readonly effort?: string;
  readonly authProfile: "subscription" | "api_key";
  readonly zdrVerified?: boolean;
  readonly reservePercent?: number;
  readonly fallback?: RecipeAgent;
}

export interface StepPrompt {
  readonly text: string;
  readonly mode: "add" | "replace";
}

interface AgentPromptOptions {
  readonly agent?: RecipeAgent;
  /** Why this AI was chosen for the step (one line, 200 letters): shown to the owner, never to an AI. */
  readonly why?: string;
  readonly prompt?: StepPrompt;
}

interface ReviewOptions {
  readonly agents?: ReadonlyArray<RecipeAgent>;
  readonly verify?: ReadonlyArray<RecipeAgent>;
  readonly why?: string;
  readonly prompt?: StepPrompt;
}

export interface JudgeConfig {
  readonly agent?: RecipeAgent;
  readonly why?: string;
  readonly prompt?: StepPrompt;
}

export type RecipeKind = "implement" | "investigate" | "checks";

export interface TestFirstStep {
  readonly step: "testFirst";
  readonly agent?: RecipeAgent;
  readonly why?: string;
  readonly prompt?: StepPrompt;
}

export interface ImplementStep {
  readonly step: "implement";
  readonly agent?: RecipeAgent;
  readonly why?: string;
  readonly prompt?: StepPrompt;
}

export interface TestsStep {
  readonly step: "tests";
}

export interface ReviewStep {
  readonly step: "review";
  readonly agents?: ReadonlyArray<RecipeAgent>;
  readonly verify?: ReadonlyArray<RecipeAgent>;
  readonly why?: string;
  readonly prompt?: StepPrompt;
}

export interface InvestigateStep {
  readonly step: "investigate";
  readonly agent?: RecipeAgent;
  readonly why?: string;
  readonly prompt?: StepPrompt;
}

export interface CheckStep {
  readonly step: "check";
  readonly agent?: RecipeAgent;
  readonly why?: string;
  readonly prompt?: StepPrompt;
}

export interface AiStep {
  readonly step: "ai";
  readonly id: string;
  readonly label: string;
  readonly instructions: string;
  readonly access: "read" | "write";
  readonly canReject?: true;
  readonly webSearch?: boolean;
  readonly agent?: RecipeAgent;
  readonly why?: string;
  readonly minutes?: number;
}

export interface CommandStep {
  readonly step: "command";
  readonly id: string;
  readonly label: string;
  readonly run: readonly [string, ...Array<string>];
  readonly minutes?: number;
  readonly failCodes?: ReadonlyArray<number>;
}

export type InnerStep =
  | ImplementStep
  | TestsStep
  | ReviewStep
  | InvestigateStep
  | CheckStep
  | AiStep
  | CommandStep;

export interface RoundsStep {
  readonly step: "rounds";
  readonly steps: ReadonlyArray<InnerStep>;
}

export type RecipeStep = TestFirstStep | RoundsStep | AiStep | CommandStep | TestsStep;

export interface Recipe {
  readonly version: 1;
  readonly name: string;
  readonly kind: RecipeKind;
  readonly description: string;
  readonly steps: ReadonlyArray<RecipeStep>;
  readonly judge?: JudgeConfig;
}

export const workflow = (input: {
  readonly name: string;
  readonly kind: RecipeKind;
  readonly description: string;
  readonly steps: ReadonlyArray<RecipeStep>;
  readonly judge?: JudgeConfig;
}): Recipe => ({
  version: 1,
  name: input.name,
  kind: input.kind,
  description: input.description,
  steps: input.steps,
  ...(input.judge === undefined
    ? {}
    : {
        judge: {
          ...(input.judge.agent === undefined ? {} : { agent: input.judge.agent }),
          ...(input.judge.why === undefined ? {} : { why: input.judge.why }),
          ...(input.judge.prompt === undefined ? {} : { prompt: input.judge.prompt }),
        },
      }),
});

export const rounds = (steps: ReadonlyArray<InnerStep>): RoundsStep => ({
  step: "rounds",
  steps,
});

export const ai = (options: {
  readonly id: string;
  readonly label: string;
  readonly instructions: string;
  readonly access: "read" | "write";
  readonly canReject?: true;
  readonly webSearch?: boolean;
  readonly agent?: RecipeAgent;
  readonly why?: string;
  readonly minutes?: number;
}): AiStep => ({
  step: "ai",
  id: options.id,
  label: options.label,
  instructions: options.instructions,
  access: options.access,
  ...(options.canReject === undefined ? {} : { canReject: options.canReject }),
  ...(options.webSearch === undefined ? {} : { webSearch: options.webSearch }),
  ...(options.agent === undefined ? {} : { agent: options.agent }),
  ...(options.why === undefined ? {} : { why: options.why }),
  ...(options.minutes === undefined ? {} : { minutes: options.minutes }),
});

export const command = (options: {
  readonly id: string;
  readonly label: string;
  readonly run: readonly [string, ...Array<string>];
  readonly minutes?: number;
  readonly failCodes?: ReadonlyArray<number>;
}): CommandStep => ({
  step: "command",
  id: options.id,
  label: options.label,
  run: options.run,
  ...(options.minutes === undefined ? {} : { minutes: options.minutes }),
  ...(options.failCodes === undefined ? {} : { failCodes: options.failCodes }),
});

export const testFirst = (options?: AgentPromptOptions): TestFirstStep => ({
  step: "testFirst",
  ...(options?.agent === undefined ? {} : { agent: options.agent }),
  ...(options?.why === undefined ? {} : { why: options.why }),
  ...(options?.prompt === undefined ? {} : { prompt: options.prompt }),
});

export const implement = (options?: AgentPromptOptions): ImplementStep => ({
  step: "implement",
  ...(options?.agent === undefined ? {} : { agent: options.agent }),
  ...(options?.why === undefined ? {} : { why: options.why }),
  ...(options?.prompt === undefined ? {} : { prompt: options.prompt }),
});

export const tests = (): TestsStep => ({ step: "tests" });

export const review = (options?: ReviewOptions): ReviewStep => ({
  step: "review",
  ...(options?.agents === undefined ? {} : { agents: options.agents }),
  ...(options?.verify === undefined ? {} : { verify: options.verify }),
  ...(options?.why === undefined ? {} : { why: options.why }),
  ...(options?.prompt === undefined ? {} : { prompt: options.prompt }),
});

export const investigate = (options?: AgentPromptOptions): InvestigateStep => ({
  step: "investigate",
  ...(options?.agent === undefined ? {} : { agent: options.agent }),
  ...(options?.why === undefined ? {} : { why: options.why }),
  ...(options?.prompt === undefined ? {} : { prompt: options.prompt }),
});

export const check = (options?: AgentPromptOptions): CheckStep => ({
  step: "check",
  ...(options?.agent === undefined ? {} : { agent: options.agent }),
  ...(options?.why === undefined ? {} : { why: options.why }),
  ...(options?.prompt === undefined ? {} : { prompt: options.prompt }),
});
