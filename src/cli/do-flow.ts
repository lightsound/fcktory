import { Console, Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import type { CliError } from "effect/cli";
import {
  agentIssues,
  agentsOfRecipe,
  defaultNotes,
  rolesOfSteps,
  withUsableDefaults,
} from "../do/agent-choice.ts";
import { findAgents } from "../do/agents.ts";
import { decideTestFirst, usesWebSearch } from "../do/flows.ts";
import { isInsideGitRepo, resolveDoHome } from "../do/home.ts";
import type { AiStep, CommandStep, InnerStep, Recipe, RecipeStep, StepPrompt } from "../do/kit.ts";
import { checkPaths, PathsChecker, shrinkSettingsForPaths } from "../do/paths/check.ts";
import { readWorkflowFile } from "../do/read-workflow.ts";
import {
  beforeRoundsOf,
  BUILT_IN,
  checksProblem,
  commandTestIdCollision,
  decodeRecipe,
  numberWorkflowSteps,
  recipeDigest,
  recipeHasStep,
  recipeWarnings,
  roundsOf,
  stepAgentOf,
  stepUsesWebSearch,
  type NumberedStepItem,
  isRepoCheck,
  withChecks,
} from "../do/recipe.ts";
import type { DoRequest } from "../do/request.ts";
import {
  loadDoSettings,
  loadGlobalDoSettings,
  settingsWithRecipe,
  type DoSettingsSources,
  type ResolvedDoSettings,
} from "../do/settings.ts";
import { whenOut } from "../do/summary.ts";
import { buildDoInstructions } from "../do/words.ts";
import {
  createWorkflowDraftId,
  listRegisteredWorkflows,
  readRegisteredWorkflow,
  readRegisteredWorkflowOptional,
  readWorkflowDraft,
  registerWorkflowFromDraft,
  removeRegisteredWorkflow,
  saveWorkflowDraft,
  sourceDigest,
  undoRegisteredWorkflow,
} from "../do/workflow-store.ts";
import type { RoleBinding } from "../ir/types.ts";
import { inline, oneLine, shownJson, unhidden } from "../surface/name.ts";
import { refuse } from "../spec/spec-parts.ts";

/*
 * `fcktory do flow` CLI surface: check, add, list, show, remove, and undo, plus Mermaid diagram,
 * mobile-friendly Japanese step list, and structured diff against an existing registered workflow.
 */

const FLOW_LABEL = {
  implement: "実装",
  investigate: "調査",
  checks: "検査",
} as const;

const MERMAID_SAFE: Readonly<Record<string, string>> = {
  '"': "”",
  "[": "［",
  "]": "］",
  "<": "＜",
  ">": "＞",
  "|": "｜",
  "#": "＃",
  ";": "；",
  "{": "｛",
  "}": "｝",
  "`": "'",
};

const safeMermaid = (text: string): string =>
  unhidden(text.replace(/[\r\n]+/g, " "))
    .replaceAll("-->", "→")
    .replaceAll("<--", "←")
    .replace(/["[\]<>|#;{}'`]/g, (ch) => MERMAID_SAFE[ch] ?? ch);

const shortAi = (b: RoleBinding): string => `${b.model}${b.effort ? ` (${b.effort})` : ""}`;

/** For the step list, which has the room the diagram has not. */
const listedAi = (b: RoleBinding): string => `${shortAi(b)}${whenOut(b, listedAi)}`;

const formatFullAi = (b: RoleBinding): string => {
  const parts: Array<string> = [
    `${b.vendor}/${b.cli}/${inline(b.model)}`,
    `effort: ${b.effort === undefined ? "既定" : inline(b.effort)}`,
  ];
  if (b.accountId !== "default") parts.push(`accountId: ${inline(b.accountId)}`);
  if (b.authProfile !== "subscription") parts.push(`authProfile: ${b.authProfile}`);
  if (b.zdrVerified !== undefined) parts.push(`zdrVerified: ${String(b.zdrVerified)}`);
  if (b.reservePercent !== undefined) parts.push(`reservePercent: ${b.reservePercent}`);
  if (b.fallback !== undefined) parts.push(`fallback: [${formatFullAi(b.fallback)}]`);
  return parts.join(" / ");
};

const describeBindingDiff = (
  prev: RoleBinding,
  next: RoleBinding,
  prefix = "",
): ReadonlyArray<string> => {
  const p = (k: string) => (prefix === "" ? k : `${prefix}.${k}`);
  const out: Array<string> = [];
  if (prev.vendor !== next.vendor) out.push(`${p("vendor")}: ${prev.vendor} → ${next.vendor}`);
  if (prev.cli !== next.cli) out.push(`${p("cli")}: ${prev.cli} → ${next.cli}`);
  if (prev.accountId !== next.accountId) {
    out.push(`${p("accountId")}: ${inline(prev.accountId)} → ${inline(next.accountId)}`);
  }
  if (prev.model !== next.model) {
    out.push(`${p("model")}: ${inline(prev.model)} → ${inline(next.model)}`);
  }
  if (prev.effort !== next.effort) {
    out.push(
      `${p("effort")}: ${prev.effort === undefined ? "既定" : inline(prev.effort)} → ${next.effort === undefined ? "既定" : inline(next.effort)}`,
    );
  }
  if (prev.authProfile !== next.authProfile) {
    out.push(`${p("authProfile")}: ${prev.authProfile} → ${next.authProfile}`);
  }
  if (prev.zdrVerified !== next.zdrVerified) {
    out.push(
      `${p("zdrVerified")}: ${prev.zdrVerified === undefined ? "未指定" : String(prev.zdrVerified)} → ${next.zdrVerified === undefined ? "未指定" : String(next.zdrVerified)}`,
    );
  }
  if (prev.reservePercent !== next.reservePercent) {
    out.push(
      `${p("reservePercent")}: ${prev.reservePercent === undefined ? "未指定" : String(prev.reservePercent)} → ${next.reservePercent === undefined ? "未指定" : String(next.reservePercent)}`,
    );
  }
  if (prev.fallback === undefined && next.fallback !== undefined) {
    out.push(`${p("fallback")}: なし → [${formatFullAi(next.fallback)}]`);
  } else if (prev.fallback !== undefined && next.fallback === undefined) {
    out.push(`${p("fallback")}: [${formatFullAi(prev.fallback)}] → なし`);
  } else if (prev.fallback !== undefined && next.fallback !== undefined) {
    out.push(...describeBindingDiff(prev.fallback, next.fallback, p("fallback")));
  }
  return out;
};

const defaultRoleLabel = (access: AiStep["access"]): string =>
  access === "write" ? "標準の実装役と同じ" : "標準の根拠の確認役と同じ";

const defaultMinutesOf = (access: AiStep["access"]): number => (access === "write" ? 30 : 15);

const formatWebSearchMode = (s: AiStep, settings: ResolvedDoSettings | undefined): string => {
  const own =
    s.webSearch === undefined ? "設定の既定" : s.webSearch ? "手順指定: 許可" : "手順指定: 禁止";
  if (settings === undefined) return own;
  return `${stepUsesWebSearch(settings, s) ? "使う" : "使わない"}（${own}）`;
};

const formatStepAi = (s: AiStep, settings: ResolvedDoSettings | undefined): string => {
  if (s.agent !== undefined) return `${formatFullAi(s.agent)}（工程で指定）`;
  const fallbackNote = `既定・${defaultRoleLabel(s.access)}`;
  return settings === undefined
    ? fallbackNote
    : `${formatFullAi(stepAgentOf(settings, s))}（${fallbackNote}）`;
};

const formatPromptDetails = (prompt: StepPrompt, indent: string): ReadonlyArray<string> => {
  const modeLabel = prompt.mode === "add" ? "追加（add）" : "役割の置き換え（replace）";
  const textLines = safeMultiline(prompt.text)
    .split("\n")
    .map((line) => `${indent}  ${line}`);
  return [`${indent}指示の種別: ${modeLabel}`, `${indent}指示文:`, ...textLines];
};

const formatBuiltInAiLine = (binding: RoleBinding, fromRecipe: boolean): string =>
  fromRecipe ? `${formatFullAi(binding)}（工程で指定）` : listedAi(binding);

const formatBuiltInAiListLine = (
  bindings: ReadonlyArray<RoleBinding>,
  fromRecipe: boolean,
): string => {
  if (bindings.length === 0) return fromRecipe ? "なし（工程で指定）" : "なし";
  const body = fromRecipe
    ? bindings.map(formatFullAi).join(" / ")
    : bindings.map(listedAi).join(" / ");
  return fromRecipe ? `${body}（工程で指定）` : body;
};

/** The owner's or their AI's reason for the step's AI, when the workflow gives one. */
const whyLines = (why: string | undefined, indent: string): ReadonlyArray<string> =>
  why === undefined ? [] : [`${indent}選んだ理由: ${oneLine(why)}`];

/** What a workflow says of a step that does not run now, in full: a setting may bring it back. */
const formatInactiveDetails = (
  agents: ReadonlyArray<readonly [label: string, bindings: ReadonlyArray<RoleBinding> | undefined]>,
  prompt: StepPrompt | undefined,
  why: string | undefined,
): ReadonlyArray<string> => {
  const lines = [
    ...agents.flatMap(([label, bindings]) =>
      bindings === undefined ? [] : [`   ${label}: ${formatBuiltInAiListLine(bindings, true)}`],
    ),
    ...whyLines(why, "   "),
    ...(prompt === undefined ? [] : formatPromptDetails(prompt, "   ")),
  ];
  return lines.length === 0 ? [] : ["   工程に書いてある内容（今の設定では動きません）:", ...lines];
};

const safeMultiline = (text: string): string =>
  text
    .split("\n")
    .map((line) => unhidden(line))
    .join("\n");

const formatAiStepDetails = (
  s: AiStep,
  settings: ResolvedDoSettings | undefined,
  indent: string,
): ReadonlyArray<string> => {
  const mode = s.access === "write" ? "書き換え可" : "読み取り専用";
  const reject = s.canReject === true ? "あり（不合格でやり直し）" : "なし";
  const mins = s.minutes ?? defaultMinutesOf(s.access);
  const minsText = `${mins} 分${s.minutes === undefined ? "（既定）" : ""}`;
  const instLines = safeMultiline(s.instructions)
    .split("\n")
    .map((line) => `${indent}  ${line}`);
  return [
    `${indent}書き換え: ${mode} / 差し戻し: ${reject} / Web 検索: ${formatWebSearchMode(s, settings)} / 時間上限: ${minsText}`,
    `${indent}AI: ${formatStepAi(s, settings)}`,
    ...whyLines(s.why, indent),
    `${indent}指示文:`,
    ...instLines,
  ];
};

const formatCommandStepDetails = (c: CommandStep, indent: string): ReadonlyArray<string> => {
  const mins = c.minutes ?? 5;
  const minsText = `${mins} 分${c.minutes === undefined ? "（既定）" : ""}`;
  const codes = c.failCodes ?? [1];
  const codesText = `${codes.join(", ")}${c.failCodes === undefined ? "（既定）" : ""}`;
  return [
    `${indent}コマンド: ${c.run.map(inline).join(" ")}`,
    `${indent}時間上限: ${minsText} / 不合格とする終了コード: ${codesText}`,
  ];
};

const showReviewers = (settings: ResolvedDoSettings): string =>
  settings.agents.review.length === 0 ? "なし" : settings.agents.review.map(shortAi).join(" / ");

const webMark = (enabled: boolean): string => (enabled ? "・Web検索" : "");

const SYNTHETIC_FLOW_TEST = {
  id: "synthetic_test",
  command: ["node", "--version"] as const,
};

/**
 * Tests never set are looked for by the first plan of an implementation, so they are drawn there;
 * an empty list means none.
 */
const withTestsToBeFound = (
  { kind }: Pick<Recipe, "kind">,
  settings: ResolvedDoSettings,
): ResolvedDoSettings =>
  settings.tests === undefined && kind === "implement"
    ? { ...settings, tests: [SYNTHETIC_FLOW_TEST] }
    : settings;

/** The numbered steps of the diagram and the list, each with whether it runs as things are set. */
const numberedHere = (
  recipe: Recipe,
  settings: ResolvedDoSettings,
): ReadonlyArray<NumberedStepItem> =>
  numberWorkflowSteps(recipe, {
    testFirstActive: decideTestFirst(settings, { flow: recipe.kind }, recipe).enabled,
    hasTests: (settings.tests ?? []).length > 0,
    hasReview: settings.agents.review.length > 0,
    finish: settings.confirm.finish,
    fixes: settings.fixes,
  });

/** Renders a workflow recipe as a safe Mermaid `flowchart TD` diagram. */
export const renderWorkflowMermaid = (recipe: Recipe, given: ResolvedDoSettings): string => {
  const settings = withTestsToBeFound(recipe, given);
  const numbered = numberedHere(recipe, settings);
  const byKind = (kind: NumberedStepItem["kind"]): NumberedStepItem | undefined =>
    numbered.find((item) => item.kind === kind);

  const lines: Array<string> = ["flowchart TD", '  start(["開始"])'];
  let prev = "start";

  if (recipe.kind === "checks") {
    const checkItems = numbered.filter((item) => item.phase === "checks");
    checkItems.forEach((item, i) => {
      const id = `c${i + 1}`;
      const text =
        item.kind === "command"
          ? `${item.mark} ${item.raw.label}（コマンド: ${item.raw.run.join(" ")}）`
          : item.kind === "tests"
            ? item.active
              ? `${item.mark} テスト（読み取り専用・自動実行）`
              : `${item.mark} テスト（今の設定では動かない）`
            : "";
      lines.push(`  ${id}["${safeMermaid(text)}"]`);
      lines.push(i === 0 ? `  ${prev} --> ${id}` : `  ${prev} -->|"不合格でも続行"| ${id}`);
      prev = id;
    });
    const doneItem = byKind("done")!;
    lines.push(`  done(["${safeMermaid(`${doneItem.mark} 完了（結果の報告）`)}"])`);
    lines.push(`  ${prev} --> done`);
    return lines.join("\n");
  }

  const beforeItems = numbered.filter((item) => item.phase === "before");
  beforeItems.forEach((item, i) => {
    const id = `b${i + 1}`;
    const text =
      item.kind === "testFirst"
        ? item.active
          ? `${item.mark} テストを先に作る（書き換え可${webMark(usesWebSearch(settings, "test_author"))} / ${shortAi(settings.agents.testAuthor)}）`
          : `${item.mark} テストを先に作る（今の設定では動かない）`
        : item.kind === "ai"
          ? `${item.mark} ${item.raw.label}（読み取り専用${webMark(stepUsesWebSearch(settings, item.raw))} / ${shortAi(stepAgentOf(settings, item.raw))}）`
          : "";
    lines.push(`  ${id}["${safeMermaid(text)}"]`);
    lines.push(`  ${prev} --> ${id}`);
    prev = id;
  });

  const roundItems = numbered.filter((item) => item.phase === "rounds");
  const firstRoundId = "r1";
  let hasRetryEdge = false;
  lines.push(
    `  subgraph rounds["${safeMermaid(`くり返し（AI 最大 ${settings.rounds.auto} 回 / 差し戻し ${settings.rounds.human} 回）`)}"]`,
  );

  let roundPrev = prev;
  roundItems.forEach((item, i) => {
    const id = `r${i + 1}`;
    let label = "";
    let rejectReason: string | undefined;
    switch (item.kind) {
      case "implement":
        label = `${item.mark} 実装（書き換え可${webMark(usesWebSearch(settings, "impl"))} / ${shortAi(settings.agents.implement)}）`;
        break;
      case "fixes":
        label = `${item.mark} ${item.label}（コマンド・自動実行）`;
        break;
      case "tests":
        if (item.active) {
          label = `${item.mark} テスト（読み取り専用・自動実行）`;
          rejectReason = "テスト不合格 → やり直し";
        } else {
          label = `${item.mark} テスト（今の設定では動かない）`;
        }
        break;
      case "command":
        label = `${item.mark} ${item.raw.label}（コマンド: ${item.raw.run.join(" ")}）`;
        rejectReason = "不合格 → やり直し";
        break;
      case "review":
        if (item.active) {
          label = `${item.mark} 審査（読み取り専用 / ${showReviewers(settings)}）`;
          rejectReason = "審査不合格 → やり直し";
        } else {
          label = `${item.mark} 審査（今の設定では動かない）`;
        }
        break;
      case "investigate":
        label = `${item.mark} 調査（読み取り専用${webMark(usesWebSearch(settings, "investigate"))} / ${shortAi(settings.agents.investigate)}）`;
        break;
      case "check":
        label = `${item.mark} 根拠の確認（読み取り専用${webMark(usesWebSearch(settings, "check"))} / ${shortAi(settings.agents.check)}）`;
        rejectReason = "根拠に問題あり → やり直し";
        break;
      case "ai": {
        const s = item.raw;
        const mode = s.access === "write" ? "書き換え可" : "読み取り専用";
        label = `${item.mark} ${s.label}（${mode}${webMark(stepUsesWebSearch(settings, s))} / ${shortAi(stepAgentOf(settings, s))}）`;
        if (s.canReject === true) rejectReason = "不合格 → やり直し";
        break;
      }
    }
    lines.push(`    ${id}["${safeMermaid(label)}"]`);
    if (i > 0) lines.push(`    ${roundPrev} --> ${id}`);
    if (rejectReason !== undefined) {
      lines.push(`    ${id} -->|"${safeMermaid(rejectReason)}"| ${firstRoundId}`);
      hasRetryEdge = true;
    }
    roundPrev = id;
  });

  const judgeItem = byKind("judge");
  const humanItem = byKind("human");
  const exhaustedItem = byKind("exhausted");
  const doneItem = byKind("done")!;
  const discardedItem = byKind("discarded");

  if (settings.confirm.finish === "always" && humanItem !== undefined) {
    lines.push(`    human{"${safeMermaid(`${humanItem.mark} 完了の承認（人）`)}"}`);
    lines.push(`    ${roundPrev} --> human`);
    lines.push(`    human -->|"差し戻し → やり直し"| ${firstRoundId}`);
    hasRetryEdge = true;
  } else if (
    settings.confirm.finish === "auto" &&
    judgeItem !== undefined &&
    humanItem !== undefined
  ) {
    lines.push(
      `    judge["${safeMermaid(`${judgeItem.mark} 承認要否の判断（読み取り専用 / ${shortAi(settings.agents.judge)}）`)}"]`,
    );
    lines.push(`    human{"${safeMermaid(`${humanItem.mark} 完了の承認（人）`)}"}`);
    lines.push(`    ${roundPrev} --> judge`);
    lines.push('    judge -->|"確認が必要（ask）"| human');
    lines.push(`    human -->|"差し戻し → やり直し"| ${firstRoundId}`);
    hasRetryEdge = true;
  }
  lines.push("  end");

  lines.push(`  ${prev} --> ${firstRoundId}`);
  lines.push(`  done(["${safeMermaid(`${doneItem.mark} 完了`)}"])`);
  if (settings.confirm.finish === "always") {
    lines.push('  human -->|"承認"| done');
  } else if (settings.confirm.finish === "auto") {
    lines.push('  judge -->|"省略（skip）"| done');
    lines.push('  human -->|"承認"| done');
  } else {
    lines.push(`  ${roundPrev} --> done`);
  }

  if (hasRetryEdge && exhaustedItem !== undefined && discardedItem !== undefined) {
    lines.push(`  exhausted{"${safeMermaid(`${exhaustedItem.mark} 上限到達の確認（人）`)}"}`);
    lines.push(`  discarded(["${safeMermaid(`${discardedItem.mark} 破棄`)}"])`);
    lines.push('  rounds -.->|"上限切れ"| exhausted');
    lines.push('  exhausted -->|"承認して使う"| done');
    lines.push('  exhausted -->|"破棄"| discarded');
  }

  return lines.join("\n");
};

interface NumberedStepJson {
  /** None for a judge that does not run: it is no step of the diagram. */
  readonly number?: number;
  readonly mark?: string;
  readonly kind: NumberedStepItem["kind"];
  readonly id?: string;
  readonly label: string;
  readonly phase: NumberedStepItem["phase"];
  readonly active: boolean;
  /** Why its AI was chosen, as the workflow says it. */
  readonly why?: string;
  /** Written in the repository's settings, not in the workflow. */
  readonly repoCheck?: true;
  readonly text: string;
}

const buildWorkflowStepEntries = (
  recipe: Recipe,
  given: ResolvedDoSettings,
  sources?: DoSettingsSources,
): ReadonlyArray<NumberedStepJson> => {
  const settings = withTestsToBeFound(recipe, given);
  const numbered = numberedHere(recipe, settings);

  const isFromRecipe = (role: keyof DoSettingsSources["agents"], inRecipe: boolean): boolean =>
    sources !== undefined ? sources.agents[role] === "recipe" : inRecipe;

  const entries: Array<NumberedStepJson> = [];
  for (const item of numbered) {
    const lines: Array<string> = [];
    let label = "";
    let id: string | undefined;
    switch (item.kind) {
      case "testFirst": {
        label = "テストを先に作る";
        const fromRecipe = isFromRecipe("testAuthor", item.raw.agent !== undefined);
        lines.push(
          item.active
            ? `${item.number}. テストを先に作る（書き換え可・くり返しの前${webMark(usesWebSearch(settings, "test_author"))}） / AI: ${formatBuiltInAiLine(settings.agents.testAuthor, fromRecipe)}`
            : `${item.number}. テストを先に作る（今の設定では動かない）`,
        );
        if (!item.active) {
          const { agent, prompt } = item.raw;
          lines.push(...formatInactiveDetails([["AI", agent && [agent]]], prompt, item.raw.why));
        } else {
          lines.push(...whyLines(item.raw.why, "   "));
          if (item.raw.prompt !== undefined) {
            lines.push(...formatPromptDetails(item.raw.prompt, "   "));
          }
        }
        break;
      }
      case "implement": {
        label = "実装";
        const fromRecipe = isFromRecipe("implement", item.raw.agent !== undefined);
        lines.push(
          `${item.number}. 実装（書き換え可${webMark(usesWebSearch(settings, "impl"))}） / AI: ${formatBuiltInAiLine(settings.agents.implement, fromRecipe)}`,
        );
        lines.push(...whyLines(item.raw.why, "   "));
        if (item.raw.prompt !== undefined) {
          lines.push(...formatPromptDetails(item.raw.prompt, "   "));
        }
        break;
      }
      case "fixes":
        label = oneLine(item.label);
        lines.push(
          `${item.number}. ${label}（コマンド・自動実行）`,
          ...(settings.fixes ?? []).map(
            (fix) =>
              `   ${oneLine(fix.label)}: ${fix.run.map(inline).join(" ")}（時間上限: ${fix.minutes ?? 5} 分）`,
          ),
        );
        break;
      case "tests": {
        label = "テスト";
        lines.push(
          item.active
            ? item.phase === "checks"
              ? `${item.number}. テスト（自動実行・不合格でも続行）`
              : `${item.number}. テスト（自動実行・不合格でやり直し${given.tests === undefined ? "。どのテストかは最初の仕事のときに探す" : ""}）`
            : `${item.number}. テスト（今の設定では動かない）`,
        );
        break;
      }
      case "command": {
        const c = item.raw;
        label = oneLine(c.label);
        id = c.id;
        lines.push(
          `${item.number}. ${oneLine(c.label)}（${inline(c.id)}・コマンド${isRepoCheck(c) ? "・リポ設定の検査" : ""}）`,
          ...formatCommandStepDetails(c, "   "),
        );
        break;
      }
      case "review": {
        label = "審査";
        const reviewFromRecipe = isFromRecipe("review", item.raw.agents !== undefined);
        const verifyFromRecipe = isFromRecipe("verify", item.raw.verify !== undefined);
        lines.push(
          item.active
            ? `${item.number}. 審査（読み取り専用・不合格でやり直し） / AI: ${formatBuiltInAiListLine(settings.agents.review, reviewFromRecipe)}`
            : `${item.number}. 審査（今の設定では動かない）`,
        );
        if (item.active) {
          lines.push(
            `   指摘の確かめ AI: ${formatBuiltInAiListLine(settings.agents.verify, verifyFromRecipe)}`,
          );
          lines.push(...whyLines(item.raw.why, "   "));
          if (item.raw.prompt !== undefined) {
            lines.push(...formatPromptDetails(item.raw.prompt, "   "));
          }
        } else {
          const { agents, verify, prompt } = item.raw;
          lines.push(
            ...formatInactiveDetails(
              [
                ["AI", agents],
                ["指摘の確かめ AI", verify],
              ],
              prompt,
              item.raw.why,
            ),
          );
        }
        break;
      }
      case "investigate": {
        label = "調査";
        const fromRecipe = isFromRecipe("investigate", item.raw.agent !== undefined);
        lines.push(
          `${item.number}. 調査（読み取り専用${webMark(usesWebSearch(settings, "investigate"))}） / AI: ${formatBuiltInAiLine(settings.agents.investigate, fromRecipe)}`,
        );
        lines.push(...whyLines(item.raw.why, "   "));
        if (item.raw.prompt !== undefined) {
          lines.push(...formatPromptDetails(item.raw.prompt, "   "));
        }
        break;
      }
      case "check": {
        label = "根拠の確認";
        const fromRecipe = isFromRecipe("check", item.raw.agent !== undefined);
        lines.push(
          `${item.number}. 根拠の確認（読み取り専用・不合格でやり直し${webMark(usesWebSearch(settings, "check"))}） / AI: ${formatBuiltInAiLine(settings.agents.check, fromRecipe)}`,
        );
        lines.push(...whyLines(item.raw.why, "   "));
        if (item.raw.prompt !== undefined) {
          lines.push(...formatPromptDetails(item.raw.prompt, "   "));
        }
        break;
      }
      case "ai": {
        const s = item.raw;
        label = oneLine(s.label);
        id = s.id;
        const phaseNote = item.phase === "before" ? "・くり返しの前" : "";
        lines.push(
          `${item.number}. ${oneLine(s.label)}（${inline(s.id)}${phaseNote}）`,
          ...formatAiStepDetails(s, settings, "   "),
        );
        break;
      }
      case "judge": {
        label = "承認要否の判断";
        const fromRecipe = isFromRecipe("judge", item.raw?.agent !== undefined);
        lines.push(
          `${item.number}. 承認要否の判断（読み取り専用） / AI: ${formatBuiltInAiLine(settings.agents.judge, fromRecipe)}`,
        );
        lines.push(...whyLines(item.raw?.why, "   "));
        if (item.raw?.prompt !== undefined) {
          lines.push(...formatPromptDetails(item.raw.prompt, "   "));
        }
        break;
      }
      case "human":
        label = "完了の承認（人）";
        lines.push(`${item.number}. 完了の承認（人）（差し戻しでやり直し）`);
        break;
      case "exhausted":
        label = "上限到達の確認（人）";
        lines.push(`${item.number}. 上限到達の確認（人）（承認して使う / 破棄）`);
        break;
      case "done":
        label = "完了";
        lines.push(`${item.number}. 完了`);
        break;
      case "discarded":
        label = "破棄";
        lines.push(`${item.number}. 破棄`);
        break;
    }
    const why =
      "raw" in item && item.raw !== undefined && "why" in item.raw ? item.raw.why : undefined;
    entries.push({
      number: item.number,
      mark: item.mark,
      kind: item.kind,
      ...(id === undefined ? {} : { id }),
      label,
      phase: item.phase,
      active: item.active,
      ...(why === undefined ? {} : { why }),
      ...(item.kind === "command" && isRepoCheck(item.raw) ? { repoCheck: true } : {}),
      text: lines.join("\n"),
    });
  }
  const { judge } = recipe;
  if (judge !== undefined && !numbered.some(({ kind }) => kind === "judge")) {
    const details = formatInactiveDetails(
      [["AI", judge.agent && [judge.agent]]],
      judge.prompt,
      judge.why,
    );
    if (details.length > 0) {
      entries.push({
        kind: "judge",
        label: "承認要否の判断",
        phase: "finish",
        active: false,
        ...(judge.why === undefined ? {} : { why: judge.why }),
        text: ["- 承認要否の判断（今の設定では動かない）", ...details].join("\n"),
      });
    }
  }
  return entries;
};

/** Renders a numbered Japanese step list including full details of every custom and customized step. */
export const renderWorkflowSteps = (
  recipe: Recipe,
  given: ResolvedDoSettings,
  sources?: DoSettingsSources,
): string => {
  const settings = withTestsToBeFound(recipe, given);
  const entries = buildWorkflowStepEntries(recipe, given, sources);
  const out = entries.map((e) => e.text);
  if (recipe.kind !== "checks") {
    out.push(
      `やり直し上限: AI 最大 ${settings.rounds.auto} 回・差し戻し ${settings.rounds.human} 回`,
    );
  }
  return out.join("\n");
};

interface FlatStep {
  readonly key: string;
  readonly phase: "before" | "rounds" | "checks";
  readonly title: string;
  readonly raw: Exclude<RecipeStep, { readonly step: "rounds" }> | InnerStep;
}

const flattenSteps = (recipe: Recipe): ReadonlyArray<FlatStep> => {
  const titleOf = (s: FlatStep["raw"]): string => {
    switch (s.step) {
      case "testFirst":
        return "テストを先に作る（testFirst）";
      case "implement":
        return "実装（implement）";
      case "tests":
        return "テスト（tests）";
      case "review":
        return "審査（review）";
      case "investigate":
        return "調査（investigate）";
      case "check":
        return "根拠の確認（check）";
      case "ai":
        return `${oneLine(s.label)}（${inline(s.id)}）`;
      case "command":
        return `${oneLine(s.label)}（${inline(s.id)}）`;
    }
  };
  const keyOf = (s: FlatStep["raw"]): string =>
    s.step === "ai" ? `ai:${s.id}` : s.step === "command" ? `cmd:${s.id}` : s.step;
  if (recipe.kind === "checks") {
    return recipe.steps
      .filter((s): s is Exclude<RecipeStep, { readonly step: "rounds" }> => s.step !== "rounds")
      .map((raw) => ({
        key: keyOf(raw),
        phase: "checks" as const,
        title: titleOf(raw),
        raw,
      }));
  }
  return [
    ...beforeRoundsOf(recipe).map((raw) => ({
      key: keyOf(raw),
      phase: "before" as const,
      title: titleOf(raw),
      raw,
    })),
    ...roundsOf(recipe).map((raw) => ({
      key: keyOf(raw),
      phase: "rounds" as const,
      title: titleOf(raw),
      raw,
    })),
  ];
};

const describeCommandChanges = (
  prev: CommandStep,
  next: CommandStep,
  phaseChanged: boolean,
): ReadonlyArray<string> => {
  const notes: Array<string> = [];
  if (phaseChanged) notes.push("配置を変更");
  if (prev.label !== next.label) {
    notes.push(`表示名: ${oneLine(prev.label)} → ${oneLine(next.label)}`);
  }
  if (JSON.stringify(prev.run) !== JSON.stringify(next.run)) {
    notes.push(`コマンド: ${prev.run.map(inline).join(" ")} → ${next.run.map(inline).join(" ")}`);
  }
  if (prev.minutes !== next.minutes) {
    notes.push(
      `時間上限: ${prev.minutes ?? 5} 分${prev.minutes === undefined ? "（既定）" : ""} → ${next.minutes ?? 5} 分${next.minutes === undefined ? "（既定）" : ""}`,
    );
  }
  if (JSON.stringify(prev.failCodes ?? [1]) !== JSON.stringify(next.failCodes ?? [1])) {
    notes.push(
      `不合格コード: ${(prev.failCodes ?? [1]).join(", ")} → ${(next.failCodes ?? [1]).join(", ")}`,
    );
  }
  return notes;
};

const describeAiChanges = (
  prev: AiStep,
  next: AiStep,
  phaseChanged: boolean,
  settings?: ResolvedDoSettings,
): ReadonlyArray<string> => {
  const notes: Array<string> = [];
  if (phaseChanged) notes.push("配置（くり返しの前 / 中）を変更");
  if (prev.label !== next.label) {
    notes.push(`表示名: ${oneLine(prev.label)} → ${oneLine(next.label)}`);
  }
  if (prev.access !== next.access) {
    notes.push(
      `書き込み権限: ${prev.access === "write" ? "書き換え可" : "読み取り専用"} → ${next.access === "write" ? "書き換え可" : "読み取り専用"}`,
    );
  }
  if ((prev.canReject === true) !== (next.canReject === true)) {
    notes.push(
      `差し戻し: ${prev.canReject === true ? "あり" : "なし"} → ${next.canReject === true ? "あり" : "なし"}`,
    );
  }
  if (prev.webSearch !== next.webSearch) {
    notes.push(
      `Web 検索: ${formatWebSearchMode(prev, settings)} → ${formatWebSearchMode(next, settings)}`,
    );
  }
  if (prev.minutes !== next.minutes) {
    const prevMin =
      prev.minutes === undefined
        ? `${defaultMinutesOf(prev.access)} 分（既定）`
        : `${prev.minutes} 分`;
    const nextMin =
      next.minutes === undefined
        ? `${defaultMinutesOf(next.access)} 分（既定）`
        : `${next.minutes} 分`;
    notes.push(`時間上限: ${prevMin} → ${nextMin}`);
  }
  if (JSON.stringify(prev.agent ?? null) !== JSON.stringify(next.agent ?? null)) {
    if (prev.agent !== undefined && next.agent !== undefined) {
      const diffs = describeBindingDiff(prev.agent, next.agent);
      notes.push(
        `担当 AI を変更（${diffs.join(" / ")}）: ${formatFullAi(prev.agent)} → ${formatFullAi(next.agent)}`,
      );
    } else {
      notes.push(`担当 AI: ${formatStepAi(prev, settings)} → ${formatStepAi(next, settings)}`);
    }
  }
  notes.push(...describeWhyChange(prev.why, next.why));
  if (prev.instructions !== next.instructions) {
    notes.push(
      `指示文を変更:\n    前:\n${safeMultiline(prev.instructions)
        .split("\n")
        .map((l) => `      ${l}`)
        .join("\n")}\n    後:\n${safeMultiline(next.instructions)
        .split("\n")
        .map((l) => `      ${l}`)
        .join("\n")}`,
    );
  }
  return notes;
};

const describeWhyChange = (
  prev: string | undefined,
  next: string | undefined,
): ReadonlyArray<string> =>
  prev === next
    ? []
    : [`選んだ理由: ${oneLine(prev ?? "（なし）")} → ${oneLine(next ?? "（なし）")}`];

const describePromptChange = (
  prev: StepPrompt | undefined,
  next: StepPrompt | undefined,
): ReadonlyArray<string> => {
  if (JSON.stringify(prev ?? null) === JSON.stringify(next ?? null)) return [];
  const modeLabel = (m: StepPrompt["mode"]) =>
    m === "add" ? "追加（add）" : "役割の置き換え（replace）";
  const indentText = (text: string) =>
    safeMultiline(text)
      .split("\n")
      .map((l) => `      ${l}`)
      .join("\n");
  if (prev === undefined && next !== undefined) {
    return [`指示文を追加（${modeLabel(next.mode)}）:\n${indentText(next.text)}`];
  }
  if (prev !== undefined && next === undefined) {
    return [`指示文を削除（${modeLabel(prev.mode)}）:\n${indentText(prev.text)}`];
  }
  return [
    `指示文を変更（${modeLabel(prev!.mode)} → ${modeLabel(next!.mode)}）:\n    前:\n${indentText(prev!.text)}\n    後:\n${indentText(next!.text)}`,
  ];
};

const describeSingleAgentChange = (
  label: string,
  prev: RoleBinding | undefined,
  next: RoleBinding | undefined,
  defaultBinding: RoleBinding | undefined,
): ReadonlyArray<string> => {
  if (JSON.stringify(prev ?? null) === JSON.stringify(next ?? null)) return [];
  const showSide = (b: RoleBinding | undefined) =>
    b !== undefined
      ? `${formatFullAi(b)}（工程で指定）`
      : defaultBinding === undefined
        ? "既定"
        : `${formatFullAi(defaultBinding)}（既定）`;
  if (prev !== undefined && next !== undefined) {
    const diffs = describeBindingDiff(prev, next);
    return [
      `${label}を変更（${diffs.join(" / ")}）: ${formatFullAi(prev)} → ${formatFullAi(next)}`,
    ];
  }
  return [`${label}: ${showSide(prev)} → ${showSide(next)}`];
};

const describeAgentListChange = (
  label: string,
  prev: ReadonlyArray<RoleBinding> | undefined,
  next: ReadonlyArray<RoleBinding> | undefined,
  defaultBindings: ReadonlyArray<RoleBinding> | undefined,
): ReadonlyArray<string> => {
  if (JSON.stringify(prev ?? null) === JSON.stringify(next ?? null)) return [];
  const showList = (list: ReadonlyArray<RoleBinding> | undefined) => {
    if (list !== undefined) {
      return list.length === 0
        ? "なし（工程で指定）"
        : `${list.map(formatFullAi).join(" / ")}（工程で指定）`;
    }
    if (defaultBindings === undefined) return "既定";
    return defaultBindings.length === 0
      ? "なし（既定）"
      : `${defaultBindings.map(formatFullAi).join(" / ")}（既定）`;
  };
  return [`${label}: ${showList(prev)} → ${showList(next)}`];
};

const formatAddedBuiltInDetails = (
  raw: FlatStep["raw"],
  settings: ResolvedDoSettings | undefined,
  indent: string,
): ReadonlyArray<string> => {
  const out: Array<string> = [];
  if (
    raw.step === "testFirst" ||
    raw.step === "implement" ||
    raw.step === "investigate" ||
    raw.step === "check"
  ) {
    if (raw.agent !== undefined) out.push(`${indent}AI: ${formatFullAi(raw.agent)}（工程で指定）`);
    out.push(...whyLines(raw.why, indent));
    if (raw.prompt !== undefined) out.push(...formatPromptDetails(raw.prompt, indent));
  } else if (raw.step === "review") {
    if (raw.agents !== undefined) {
      out.push(`${indent}審査 AI: ${raw.agents.map(formatFullAi).join(" / ")}（工程で指定）`);
    }
    if (raw.verify !== undefined) {
      out.push(
        `${indent}指摘の確かめ AI: ${raw.verify.length === 0 ? "なし" : raw.verify.map(formatFullAi).join(" / ")}（工程で指定）`,
      );
    }
    out.push(...whyLines(raw.why, indent));
    if (raw.prompt !== undefined) out.push(...formatPromptDetails(raw.prompt, indent));
  } else if (raw.step === "ai") {
    out.push(...formatAiStepDetails(raw, settings, indent));
  } else if (raw.step === "command") {
    out.push(...formatCommandStepDetails(raw, indent));
  }
  return out;
};

const describeBuiltInChanges = (
  prev: FlatStep["raw"],
  next: FlatStep["raw"],
  phaseChanged: boolean,
  settings?: ResolvedDoSettings,
): ReadonlyArray<string> => {
  const notes: Array<string> = [];
  if (phaseChanged) notes.push("配置（くり返しの前 / 中）を変更");
  if (prev.step === "review" && next.step === "review") {
    notes.push(
      ...describeAgentListChange("審査 AI", prev.agents, next.agents, settings?.agents.review),
      ...describeAgentListChange(
        "指摘の確かめ AI",
        prev.verify,
        next.verify,
        settings?.agents.verify,
      ),
      ...describeWhyChange(prev.why, next.why),
      ...describePromptChange(prev.prompt, next.prompt),
    );
    return notes;
  }
  if (
    prev.step === next.step &&
    prev.step !== "tests" &&
    prev.step !== "ai" &&
    prev.step !== "command" &&
    prev.step !== "review" &&
    next.step !== "tests" &&
    next.step !== "ai" &&
    next.step !== "command" &&
    next.step !== "review"
  ) {
    const defaultBinding =
      prev.step === "testFirst"
        ? settings?.agents.testAuthor
        : prev.step === "implement"
          ? settings?.agents.implement
          : prev.step === "investigate"
            ? settings?.agents.investigate
            : settings?.agents.check;
    notes.push(
      ...describeSingleAgentChange("担当 AI", prev.agent, next.agent, defaultBinding),
      ...describeWhyChange(prev.why, next.why),
      ...describePromptChange(prev.prompt, next.prompt),
    );
  }
  return notes;
};

interface RecipeDiff {
  readonly isNew: boolean;
  readonly changed: boolean;
  readonly baseName: string;
  readonly added: ReadonlyArray<string>;
  readonly removed: ReadonlyArray<string>;
  readonly modified: ReadonlyArray<string>;
  readonly summary: string;
}

/** Compares a candidate recipe against an existing registered recipe (or same-kind built-in when new). */
export const diffRecipes = (
  existing: Recipe | undefined,
  next: Recipe,
  settings?: ResolvedDoSettings,
): RecipeDiff => {
  const isNew = existing === undefined;
  const base = existing ?? BUILT_IN[next.kind];
  if (!isNew && recipeDigest(base) === recipeDigest(next)) {
    return {
      isNew: false,
      changed: false,
      baseName: base.name,
      added: [],
      removed: [],
      modified: [],
      summary: "登録済みと同じ内容です（変更なし）",
    };
  }

  const lines: Array<string> = [];
  if (base.kind !== next.kind) {
    lines.push(`種別を変更: ${FLOW_LABEL[base.kind]} → ${FLOW_LABEL[next.kind]}`);
  }
  if (base.description !== next.description) {
    lines.push(`説明を変更: ${oneLine(base.description)} → ${oneLine(next.description)}`);
  }

  const oldSteps = flattenSteps(base);
  const newSteps = flattenSteps(next);
  const oldMap = new Map(oldSteps.map((s) => [s.key, s]));
  const newMap = new Map(newSteps.map((s) => [s.key, s]));

  const added: Array<string> = [];
  const addedLines: Array<string> = [];
  const removed: Array<string> = [];
  const modified: Array<string> = [];

  for (const s of newSteps) {
    if (!oldMap.has(s.key)) {
      added.push(s.title);
      const phaseNote = s.raw.step === "ai" && s.phase === "before" ? "（くり返しの前）" : "";
      addedLines.push(
        `- ${s.title}${phaseNote}`,
        ...formatAddedBuiltInDetails(s.raw, settings, "  "),
      );
    }
  }
  for (const s of oldSteps) {
    if (!newMap.has(s.key)) removed.push(s.title);
  }
  for (const s of newSteps) {
    const prev = oldMap.get(s.key);
    if (prev === undefined) continue;
    const phaseChanged = prev.phase !== s.phase;
    if (prev.raw.step === "ai" && s.raw.step === "ai") {
      const changes = describeAiChanges(prev.raw, s.raw, phaseChanged, settings);
      if (changes.length > 0) {
        modified.push(`${s.title}:\n${changes.map((c) => `  - ${c}`).join("\n")}`);
      }
    } else if (prev.raw.step === "command" && s.raw.step === "command") {
      const changes = describeCommandChanges(prev.raw, s.raw, phaseChanged);
      if (changes.length > 0) {
        modified.push(`${s.title}:\n${changes.map((c) => `  - ${c}`).join("\n")}`);
      }
    } else {
      const changes = describeBuiltInChanges(prev.raw, s.raw, phaseChanged, settings);
      if (changes.length > 0) {
        modified.push(`${s.title}:\n${changes.map((c) => `  - ${c}`).join("\n")}`);
      }
    }
  }
  const judgeChanges = [
    ...describeSingleAgentChange(
      "担当 AI",
      base.judge?.agent,
      next.judge?.agent,
      settings?.agents.judge,
    ),
    ...describeWhyChange(base.judge?.why, next.judge?.why),
    ...describePromptChange(base.judge?.prompt, next.judge?.prompt),
  ];
  if (judgeChanges.length > 0) {
    modified.push(`承認要否の判断（judge）:\n${judgeChanges.map((c) => `  - ${c}`).join("\n")}`);
  }

  const commonOld = oldSteps.filter((s) => newMap.has(s.key)).map((s) => s.key);
  const commonNew = newSteps.filter((s) => oldMap.has(s.key)).map((s) => s.key);
  const orderChanged = commonOld.some((k, i) => k !== commonNew[i]);

  if (addedLines.length > 0) {
    lines.push("足した手順:", ...addedLines);
  }
  if (removed.length > 0) {
    lines.push("消した手順:", ...removed.map((t) => `- ${t}`));
  }
  if (modified.length > 0) {
    lines.push("変えた手順:", ...modified.map((t) => `- ${t}`));
  }
  if (orderChanged) {
    lines.push("手順の順番が変わっています。");
  }

  const summary = isNew
    ? lines.length === 0
      ? `新規登録（手順と説明は標準の工程「${base.name}」と同じです）`
      : [`新規登録（標準の工程「${base.name}」との違い）`, ...lines].join("\n")
    : lines.join("\n");

  return {
    isNew,
    changed: true,
    baseName: base.name,
    added,
    removed,
    modified,
    summary,
  };
};

const BUILT_IN_TS: Readonly<Record<"implement" | "investigate" | "checks", string>> = {
  implement: [
    'import { implement, review, rounds, testFirst, tests, workflow } from "./fcktory.ts";',
    "",
    "export default workflow({",
    '  name: "implement",',
    '  kind: "implement",',
    `  description: ${JSON.stringify(BUILT_IN.implement.description)},`,
    "  steps: [testFirst(), rounds([implement(), tests(), review()])],",
    "});",
    "",
  ].join("\n"),
  investigate: [
    'import { check, investigate, rounds, workflow } from "./fcktory.ts";',
    "",
    "export default workflow({",
    '  name: "investigate",',
    '  kind: "investigate",',
    `  description: ${JSON.stringify(BUILT_IN.investigate.description)},`,
    "  steps: [rounds([investigate(), check()])],",
    "});",
    "",
  ].join("\n"),
  checks: [
    'import { tests, workflow } from "./fcktory.ts";',
    "",
    "export default workflow({",
    '  name: "checks",',
    '  kind: "checks",',
    `  description: ${JSON.stringify(BUILT_IN.checks.description)},`,
    "  steps: [tests()],",
    "});",
    "",
  ].join("\n"),
};

const syntheticRequest = (recipe: Recipe): DoRequest => ({
  request: recipe.description,
  flow: recipe.kind,
  flowReason: "工程の検査",
  criteria: ["手順どおり完了する"],
  start: { ask: false, reason: "検査用" },
});

const samplePromptRequest = (recipe: Recipe): DoRequest => ({
  request: "（ここに依頼の文章が入ります）",
  flow: recipe.kind,
  flowReason: "（この工程を選んだ理由が入ります）",
  criteria: ["（ここに合格条件が入ります）"],
  start: { ask: false, reason: "（確認要否の理由が入ります）" },
});

interface NumberedPromptEntry {
  readonly number: number;
  readonly mark: string;
  readonly step: string;
  readonly id?: string;
  readonly label: string;
  readonly executorId: string;
  readonly text: string;
  readonly verify?: string;
}

const buildWorkflowPrompts = (
  recipe: Recipe,
  given: ResolvedDoSettings,
): ReadonlyArray<NumberedPromptEntry> => {
  const settings = withTestsToBeFound(recipe, given);
  const testFirstActive = decideTestFirst(settings, { flow: recipe.kind }, recipe).enabled;
  const hasTests = (settings.tests ?? []).length > 0;
  const hasReview =
    recipe.kind === "implement" &&
    recipeHasStep(recipe, "review") &&
    settings.agents.review.length > 0;
  const hasVerify = hasReview && settings.agents.verify.length > 0;
  const numbered = numberWorkflowSteps(recipe, {
    testFirstActive,
    hasTests,
    hasReview,
    finish: settings.confirm.finish,
    fixes: settings.fixes,
  });
  const instructions = buildDoInstructions(settings, samplePromptRequest(recipe), {
    hasReview,
    hasVerify,
    hasTestFirst: testFirstActive,
    recipe,
  });

  const PROMPT_META = {
    testFirst: { label: "テストを先に作る", executorId: "test_author" },
    implement: { label: "実装", executorId: "impl" },
    review: { label: "審査", executorId: "review" },
    investigate: { label: "調査", executorId: "investigate" },
    check: { label: "根拠の確認", executorId: "check" },
    judge: { label: "承認要否の判断", executorId: "judge" },
  } as const;

  const out: Array<NumberedPromptEntry> = [];
  for (const item of numbered) {
    if (!item.active) continue;
    if (item.kind === "ai") {
      const execId = `step_${item.raw.id}`;
      const text = instructions[execId];
      if (text !== undefined) {
        out.push({
          number: item.number,
          mark: item.mark,
          step: "ai",
          id: item.raw.id,
          label: oneLine(item.raw.label),
          executorId: execId,
          text,
        });
      }
      continue;
    }
    if (item.kind in PROMPT_META) {
      const meta = PROMPT_META[item.kind as keyof typeof PROMPT_META];
      const text = instructions[meta.executorId];
      if (text !== undefined) {
        out.push({
          number: item.number,
          mark: item.mark,
          step: item.kind,
          label: meta.label,
          executorId: meta.executorId,
          text,
          ...(item.kind === "review" && instructions.verify !== undefined
            ? { verify: instructions.verify }
            : {}),
        });
      }
    }
  }
  return out;
};

const renderWorkflowPromptsText = (entries: ReadonlyArray<NumberedPromptEntry>): string =>
  entries
    .map((e) => {
      const head = `=== ${e.number}. ${e.label}（${e.mark}） ===`;
      const parts = [head, e.text];
      if (e.verify !== undefined) {
        parts.push("--- 指摘の確かめ（verify） ---", e.verify);
      }
      return parts.join("\n\n");
    })
    .join("\n\n");

/** The settings of `--repo`, or of the repository here; outside of one, the global ones. */
export const loadSettingsForFlow = (
  repo: Option.Option<string>,
): Effect.Effect<
  {
    readonly home: string;
    readonly settings: ResolvedDoSettings;
    readonly sources: DoSettingsSources;
    readonly repoRoot?: string;
    readonly worktreeRoot?: string;
  },
  CliError.UserError
> =>
  Effect.gen(function* () {
    if (Option.isSome(repo)) {
      return yield* loadDoSettings({ repoDir: repo.value });
    }
    if (isInsideGitRepo(process.cwd())) {
      return yield* loadDoSettings();
    }
    return yield* loadGlobalDoSettings();
  });

/** The settings a workflow would run with here, its AIs included, and what to say of those. */
const withAgentsHere = (
  loaded: Effect.Success<ReturnType<typeof loadSettingsForFlow>>,
  recipe: Recipe,
  mode: "reuse" | "saved",
) =>
  Effect.gen(function* () {
    if (recipe.kind === "checks") {
      const effective = settingsWithRecipe(loaded, recipe);
      return { standard: loaded.settings, effective, notes: [], warnings: [] };
    }
    const report = yield* findAgents({
      home: loaded.home,
      machine: loaded.settings.machine,
      repoRoot: loaded.repoRoot,
      worktreeRoot: loaded.worktreeRoot,
      mode,
    });
    const usable = withUsableDefaults(loaded, report);
    const effective = settingsWithRecipe(usable, recipe);
    const steps = numberedHere(recipe, withTestsToBeFound(recipe, effective.settings));
    const issues = agentIssues(report, agentsOfRecipe(recipe));
    return {
      /** Before the workflow's own word, which a change of it is told against. */
      standard: usable.settings,
      effective,
      notes: defaultNotes(effective, report, rolesOfSteps(steps)),
      warnings: [...issues.refusals, ...issues.warnings],
    };
  });

const settingsForFlowPathsCheck = (
  recipe: Recipe,
  settings: ResolvedDoSettings,
): { readonly settings: ResolvedDoSettings; readonly syntheticTestNote?: string } => {
  if (recipeHasStep(recipe, "tests") && (settings.tests ?? []).length === 0) {
    return {
      settings: { ...settings, tests: [SYNTHETIC_FLOW_TEST] },
      syntheticTestNote:
        "設定にテストがないため、テストの配線を確かめる目的で仮のテスト 1 本を入れて検査しました",
    };
  }
  return { settings };
};

const runPathsCheckOrRefuse = (own: Recipe, settings: ResolvedDoSettings) =>
  Effect.gen(function* () {
    const clash = checksProblem(own, settings);
    if (clash !== undefined) return yield* refuse(clash);
    const recipe = withChecks(own, settings);
    const collision = commandTestIdCollision(recipe, settings);
    if (collision !== undefined) return yield* refuse(collision);
    const { settings: checkSettings, syntheticTestNote } = settingsForFlowPathsCheck(
      recipe,
      settings,
    );
    const checker = Option.getOrUndefined(yield* Effect.serviceOption(PathsChecker));
    const res = yield* (checker?.check ?? checkPaths)(
      recipe,
      checkSettings,
      syntheticRequest(recipe),
    );
    if (res.status === "violated") {
      const trace = res.path.length === 0 ? "" : `\n道筋: ${res.path.join(" → ")}`;
      return yield* refuse(`全部の道の検査で問題が見つかりました: ${res.rule}${trace}`);
    }
    if (res.status === "unchecked") {
      return yield* refuse(`全部の道の検査を完了できませんでした: ${res.reason}`);
    }
    return {
      status: "ok" as const,
      states: res.states,
      merged: res.merged,
      seconds: res.seconds,
      shrinkNote: shrinkSettingsForPaths(checkSettings, recipe).note,
      ...(syntheticTestNote === undefined ? {} : { syntheticTestNote }),
    };
  });

const repoFlag = Flag.String("repo").pipe(
  Flag.withDescription("Target repository directory (uses global settings outside git)"),
  Flag.optional,
);
const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit machine-readable JSON output"),
  Flag.withDefault(false),
);
const confirmedFlag = Flag.Boolean("confirmed").pipe(
  Flag.withDescription("Confirm after the owner reviews the diagram and changes"),
  Flag.withDefault(false),
);
const promptsFlag = Flag.Boolean("prompts").pipe(
  Flag.withDescription("Show full AI prompt instructions for every numbered AI step"),
  Flag.withDefault(false),
);

const checkCommand = Command.make(
  "check",
  {
    file: Argument.String("file").pipe(Argument.withDescription("Path to workflow .ts file")),
    repo: repoFlag,
    json: jsonFlag,
  },
  ({ file, repo, json }) =>
    Effect.gen(function* () {
      const loaded = yield* loadSettingsForFlow(repo);
      const { home } = loaded;
      const { recipe, source, digest } = yield* readWorkflowFile(file);
      const {
        standard,
        effective,
        notes,
        warnings: agentWarnings,
      } = yield* withAgentsHere(loaded, recipe, "reuse");
      const ownWarnings = recipeWarnings(recipe);
      // Of this machine today, so not kept with the draft.
      const warnings = [...ownWarnings, ...agentWarnings, ...notes];
      const pathsCheck = yield* runPathsCheckOrRefuse(recipe, effective.settings);
      const existing = yield* readRegisteredWorkflowOptional(home, recipe.name);
      const diff = diffRecipes(existing?.recipe, recipe, standard);
      const draftId = createWorkflowDraftId();

      yield* saveWorkflowDraft(home, {
        version: 1,
        id: draftId,
        createdAt: new Date().toISOString(),
        recipe,
        source,
        sourceDigest: sourceDigest(source),
        digest,
        pathsCheck,
        warnings: ownWarnings,
        ...(existing === undefined ? {} : { existingDigest: existing.digest }),
      });

      const drawn = withChecks(recipe, effective.settings);
      const diagram = renderWorkflowMermaid(drawn, effective.settings);
      const stepsText = renderWorkflowSteps(drawn, effective.settings, effective.sources);
      const stepsJson = buildWorkflowStepEntries(drawn, effective.settings, effective.sources);

      if (json) {
        yield* Console.log(
          shownJson(
            {
              draftId,
              name: recipe.name,
              kind: recipe.kind,
              description: recipe.description,
              digest,
              recipe,
              diagram,
              steps: stepsJson,
              stepsText,
              warnings,
              pathsCheck,
              diff,
              ...(existing === undefined ? {} : { existingDigest: existing.digest }),
            },
            2,
          ),
        );
      } else {
        const out = [
          `下書き ID: ${draftId}（まだ登録していません）`,
          `工程名: ${inline(recipe.name)}（種別: ${FLOW_LABEL[recipe.kind]}）`,
          `説明: ${oneLine(recipe.description)}`,
          "",
          "【図（Mermaid）】",
          "```mermaid",
          diagram,
          "```",
          "",
          "【手順の一覧】",
          stepsText,
          "",
          "【全部の道の検査】",
          `合格（${pathsCheck.states} 通りの状態 / 縮約後 ${pathsCheck.merged} 通り / ${pathsCheck.seconds} 秒）`,
          `※ ${oneLine(pathsCheck.shrinkNote)}`,
          ...(pathsCheck.syntheticTestNote === undefined
            ? []
            : [`※ ${oneLine(pathsCheck.syntheticTestNote)}`]),
          "",
          existing === undefined ? "【標準の工程との違い】" : "【登録済みとの違い】",
          diff.summary,
          "",
          "【警告】",
          ...(warnings.length === 0 ? ["なし"] : warnings.map((w) => `- ${oneLine(w)}`)),
          "",
          `持ち主が確認して OK なら登録: fcktory do flow add ${draftId} --confirmed`,
        ];
        yield* Console.log(out.join("\n"));
      }
    }).pipe(Effect.withSpan("fcktory.cli.do.flow.check")),
).pipe(
  Command.withDescription(
    "Read a workflow .ts file in a sandbox, check all paths, and save a draft",
  ),
);

const addCommand = Command.make(
  "add",
  {
    draftId: Argument.String("draftId").pipe(
      Argument.withDescription("Draft ID from `do flow check`"),
    ),
    confirmed: confirmedFlag,
    repo: repoFlag,
    json: jsonFlag,
  },
  ({ draftId, confirmed, repo, json }) =>
    Effect.gen(function* () {
      if (!confirmed) {
        return yield* refuse(
          "--confirmed が必要です。持ち主が図と変更点を見て OK と言ったときだけ --confirmed を付けて登録してください",
        );
      }
      const loaded = yield* loadSettingsForFlow(repo);
      const { home } = loaded;
      const draft = yield* readWorkflowDraft(home, draftId);
      // Re-validate from the saved draft recipe right before registration (never re-run the TS file).
      const recipe = yield* decodeRecipe(draft.recipe, draft.id);
      const effective = settingsWithRecipe(loaded, recipe);
      yield* runPathsCheckOrRefuse(recipe, effective.settings);
      const { record, overwritten } = yield* registerWorkflowFromDraft(home, draftId);

      if (json) {
        yield* Console.log(
          shownJson(
            {
              registered: true,
              name: record.name,
              kind: record.recipe.kind,
              digest: record.digest,
              overwritten,
              registeredAt: record.registeredAt,
            },
            2,
          ),
        );
      } else {
        yield* Console.log(
          `工程 "${inline(record.name)}"（${FLOW_LABEL[record.recipe.kind]}）を${overwritten ? "上書き" : "新規"}登録しました（digest: ${record.digest.slice(0, 12)}）。`,
        );
      }
    }).pipe(Effect.withSpan("fcktory.cli.do.flow.add")),
).pipe(Command.withDescription("Register a checked workflow draft after owner confirmation"));

const listCommand = Command.make("list", { json: jsonFlag }, ({ json }) =>
  Effect.gen(function* () {
    const home = yield* resolveDoHome();
    const registered = yield* listRegisteredWorkflows(home);
    const items = [
      {
        name: BUILT_IN.implement.name,
        kind: BUILT_IN.implement.kind,
        description: BUILT_IN.implement.description,
        builtIn: true,
      },
      {
        name: BUILT_IN.investigate.name,
        kind: BUILT_IN.investigate.kind,
        description: BUILT_IN.investigate.description,
        builtIn: true,
      },
      {
        name: BUILT_IN.checks.name,
        kind: BUILT_IN.checks.kind,
        description: BUILT_IN.checks.description,
        builtIn: true,
      },
      ...registered.map((r) => ({
        name: r.name,
        kind: r.recipe.kind,
        description: r.recipe.description,
        builtIn: false,
        digest: r.digest,
        registeredAt: r.registeredAt,
      })),
    ];

    if (json) {
      yield* Console.log(shownJson({ workflows: items }, 2));
    } else {
      const lines = items.map(
        (w) =>
          `- ${inline(w.name)} [${FLOW_LABEL[w.kind]}${w.builtIn ? "・内蔵" : ""}]: ${oneLine(w.description)}`,
      );
      yield* Console.log(lines.join("\n"));
    }
  }).pipe(Effect.withSpan("fcktory.cli.do.flow.list")),
).pipe(Command.withDescription("List built-in and registered workflows"));

const showCommand = Command.make(
  "show",
  {
    name: Argument.String("name").pipe(Argument.withDescription("Workflow name")),
    repo: repoFlag,
    prompts: promptsFlag,
    json: jsonFlag,
  },
  ({ name, repo, prompts, json }) =>
    Effect.gen(function* () {
      const loaded = yield* loadSettingsForFlow(repo);
      const { home } = loaded;
      let recipe: Recipe;
      let source: string;
      let builtIn: boolean;
      let digest: string;
      let registeredAt: string | undefined;
      let hasPrevious = false;

      if (name === "implement" || name === "investigate" || name === "checks") {
        recipe = BUILT_IN[name];
        source = BUILT_IN_TS[name];
        builtIn = true;
        digest = recipeDigest(recipe);
      } else {
        const record = yield* readRegisteredWorkflow(home, name);
        recipe = record.recipe;
        source = record.source;
        builtIn = false;
        digest = record.digest;
        registeredAt = record.registeredAt;
        hasPrevious = record.previous !== undefined;
      }

      const { effective, notes } = yield* withAgentsHere(loaded, recipe, "saved");
      const both = withChecks(recipe, effective.settings);
      const clash = checksProblem(recipe, effective.settings);
      const problems = [clash, commandTestIdCollision(both, effective.settings)].filter(
        (one) => one !== undefined,
      );
      // Where they cannot be put in it, it is drawn as it is.
      const drawn = clash === undefined ? both : recipe;
      const diagram = renderWorkflowMermaid(drawn, effective.settings);
      const stepsText = renderWorkflowSteps(drawn, effective.settings, effective.sources);
      const stepsJson = buildWorkflowStepEntries(drawn, effective.settings, effective.sources);
      const promptEntries = prompts ? buildWorkflowPrompts(drawn, effective.settings) : undefined;

      if (json) {
        yield* Console.log(
          shownJson(
            {
              name: recipe.name,
              kind: recipe.kind,
              description: recipe.description,
              builtIn,
              digest,
              recipe,
              diagram,
              steps: stepsJson,
              stepsText,
              agentNotes: notes,
              ...(problems.length === 0 ? {} : { problems }),
              source,
              ...(promptEntries === undefined ? {} : { prompts: promptEntries }),
              ...(registeredAt === undefined ? {} : { registeredAt }),
              hasPrevious,
            },
            2,
          ),
        );
      } else {
        const lines = [
          `工程名: ${inline(recipe.name)}（種別: ${FLOW_LABEL[recipe.kind]}${builtIn ? "・内蔵" : ""}）`,
          `説明: ${oneLine(recipe.description)}`,
          "",
          builtIn ? "【内蔵の中身（正本・手順の一覧）】" : "【登録された中身（正本・手順の一覧）】",
          stepsText,
          ...[...problems, ...notes].map((note) => `※ ${oneLine(note)}`),
          "",
          "【図（Mermaid）】",
          "```mermaid",
          diagram,
          "```",
          ...(promptEntries === undefined
            ? []
            : ["", "【AI に渡す指示の全文】", renderWorkflowPromptsText(promptEntries)]),
          "",
          "【元の TypeScript（参考・実行時には使われません）】",
          "```ts",
          safeMultiline(source.trimEnd()),
          "```",
        ];
        yield* Console.log(lines.join("\n"));
      }
    }).pipe(Effect.withSpan("fcktory.cli.do.flow.show")),
).pipe(Command.withDescription("Show a workflow's diagram, steps, and TypeScript source"));

const removeCommand = Command.make(
  "remove",
  {
    name: Argument.String("name").pipe(Argument.withDescription("Registered workflow name")),
    confirmed: confirmedFlag,
    json: jsonFlag,
  },
  ({ name, confirmed, json }) =>
    Effect.gen(function* () {
      if (!confirmed) {
        return yield* refuse(
          "--confirmed が必要です。持ち主の了解を得てから --confirmed を付けて削除してください",
        );
      }
      const home = yield* resolveDoHome();
      yield* removeRegisteredWorkflow(home, name);
      if (json) {
        yield* Console.log(shownJson({ removed: true, name }, 2));
      } else {
        yield* Console.log(`工程 "${inline(name)}" を削除しました。`);
      }
    }).pipe(Effect.withSpan("fcktory.cli.do.flow.remove")),
).pipe(Command.withDescription("Remove a registered workflow"));

const undoCommand = Command.make(
  "undo",
  {
    name: Argument.String("name").pipe(Argument.withDescription("Registered workflow name")),
    confirmed: confirmedFlag,
    json: jsonFlag,
  },
  ({ name, confirmed, json }) =>
    Effect.gen(function* () {
      if (!confirmed) {
        return yield* refuse(
          "--confirmed が必要です。持ち主の了解を得てから --confirmed を付けて元に戻してください",
        );
      }
      const home = yield* resolveDoHome();
      const restored = yield* undoRegisteredWorkflow(home, name);
      if (json) {
        yield* Console.log(
          shownJson(
            {
              undone: true,
              name: restored.name,
              digest: restored.digest,
              registeredAt: restored.registeredAt,
            },
            2,
          ),
        );
      } else {
        yield* Console.log(
          `工程 "${inline(restored.name)}" を 1 つ前の版（digest: ${restored.digest.slice(0, 12)}）に戻しました。`,
        );
      }
    }).pipe(Effect.withSpan("fcktory.cli.do.flow.undo")),
).pipe(Command.withDescription("Restore the previous version of a registered workflow"));

export const flowCommand = Command.make("flow").pipe(
  Command.withDescription("Check, register, inspect, undo, and remove `fcktory do` workflows"),
  Command.withSubcommands([
    checkCommand,
    addCommand,
    listCommand,
    showCommand,
    removeCommand,
    undoCommand,
  ]),
);
