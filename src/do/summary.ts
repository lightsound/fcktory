import { RULE_FILES } from "../cli/repo-rules.ts";
import type { RoleBinding } from "../ir/types.ts";
import { inline, oneLine, unhidden } from "../surface/name.ts";
import { onCloud } from "./agents.ts";
import type { DoBaseCapture } from "./base.ts";
import type { DoInstalls } from "./dependencies.ts";
import type { FixProbeResult, TestDiscoveryResult } from "./find-tests.ts";
import { decideTestFirst, usesBrowser } from "./flows.ts";
import type { CommandStep, Recipe } from "./kit.ts";
import {
  BUILT_IN,
  commandStepsOf,
  customStepsOf,
  fixesOf,
  isBuiltInRecipe,
  isRepoCheck,
  numberWorkflowSteps,
  recipeHasStep,
  recipeWarnings,
  stepAgentOf,
} from "./recipe.ts";
import type { DoRequest } from "./request.ts";
import type {
  DoSettingsSources,
  LoadedDoSettings,
  ResolvedDoSettings,
  SettingsLayer,
} from "./settings.ts";

/*
 * Plain-Japanese, mobile-friendly summary for `fcktory do plan` and the decision of whether to
 * ask the owner before starting. Pure.
 */

const LAYER_LABEL: Readonly<Record<SettingsLayer, string>> = {
  default: "標準",
  global: "共通",
  repo: "リポ",
  recipe: "工程",
  override: "上書き",
};

const recipeAiMark = (layer: SettingsLayer): string => (layer === "recipe" ? "（工程で指定）" : "");

/** Which files every AI is told of as the repository's rules (docs/design/repo-rules.md). */
export const showRuleFiles = ({ rules }: ResolvedDoSettings): string =>
  rules === undefined
    ? `${RULE_FILES.join(", ")}（あるもの）`
    : rules.files.length === 0
      ? "なし（渡さない）"
      : rules.files.map(inline).join(", ");

const FLOW_LABEL = {
  implement: "実装",
  investigate: "調査",
  checks: "検査",
} as const;

const NOTES_SUMMARY_LIMIT = 300;

const safeMultiline = (text: string): string =>
  text
    .split("\n")
    .map((line) => unhidden(line))
    .join("\n");

const headNotes = (text: string, limit = NOTES_SUMMARY_LIMIT): string => {
  const chars = Array.from(text);
  const cut = chars.length > limit;
  const body = safeMultiline(cut ? chars.slice(0, limit).join("") : text);
  return cut ? `${body}\n…（長いので先頭 ${limit} 文字まで表示）` : body;
};

/** Whom `b` falls back to when its quota is out, and whom that one does, each as `show` says it. */
export const whenOut = (b: RoleBinding, show: (b: RoleBinding) => string): string =>
  b.fallback === undefined ? "" : `（枠切れのとき: ${show(b.fallback)}）`;

const showAi = (b: RoleBinding): string =>
  `${b.vendor} / ${inline(b.model)}（力の入れ具合: ${b.effort ? inline(b.effort) : "既定"}）${whenOut(b, showAi)}`;

const browserLine = (settings: ResolvedDoSettings): string =>
  usesBrowser(settings)
    ? "使う"
    : settings.browser !== true
      ? "使わない"
      : settings.commands !== true
        ? "使わない（仕事中のコマンドを使わないため）"
        : "使わない（画面を持つリポに見えないか、用意できなかったため）";

const collectOverrideLines = (
  loaded: LoadedDoSettings,
  request: DoRequest,
): ReadonlyArray<string> => {
  const { settings, sources } = loaded;
  const out: Array<string> = [];
  if (sources.confirm.start === "override") {
    out.push(`- 始める前の確認: ${settings.confirm.start}`);
  }
  if (sources.confirm.finish === "override") {
    out.push(`- 完了時の承認: ${settings.confirm.finish}`);
  }
  if (sources.testFirst === "override") {
    out.push(`- テストを先に作る: ${settings.testFirst}`);
  }
  if (sources.webSearch === "override") {
    out.push(`- Web 検索: ${settings.webSearch === true ? "使う" : "使わない"}`);
  }
  if (sources.commands === "override") {
    out.push(`- 仕事中のコマンド: ${settings.commands === true ? "使う" : "使わない"}`);
  }
  if (sources.browser === "override") {
    // What was set, not whether it can be used: the line of its own says that.
    out.push(`- 仕事中のブラウザの設定: ${settings.browser === true}`);
  }
  if (
    sources.defaultFlow.implement === "override" &&
    settings.defaultFlow?.implement !== undefined
  ) {
    out.push(`- 既定の実装工程: ${inline(settings.defaultFlow.implement)}`);
  }
  if (
    sources.defaultFlow.investigate === "override" &&
    settings.defaultFlow?.investigate !== undefined
  ) {
    out.push(`- 既定の調査工程: ${inline(settings.defaultFlow.investigate)}`);
  }
  if (sources.defaultFlow.checks === "override" && settings.defaultFlow?.checks !== undefined) {
    out.push(`- 既定の検査工程: ${inline(settings.defaultFlow.checks)}`);
  }
  if (sources.agents.implement === "override") {
    out.push(`- 実装 AI: ${showAi(settings.agents.implement)}`);
  }
  if (sources.agents.testAuthor === "override") {
    out.push(`- テストを先に作る AI: ${showAi(settings.agents.testAuthor)}`);
  }
  if (sources.agents.investigate === "override") {
    out.push(`- 調査 AI: ${showAi(settings.agents.investigate)}`);
  }
  if (sources.agents.review === "override") {
    out.push(
      `- 審査 AI: ${settings.agents.review.length === 0 ? "なし" : settings.agents.review.map(showAi).join(" / ")}`,
    );
  }
  if (sources.agents.verify === "override") {
    out.push(
      `- 指摘の確かめ AI: ${settings.agents.verify.length === 0 ? "なし" : settings.agents.verify.map(showAi).join(" / ")}`,
    );
  }
  if (sources.agents.check === "override") {
    out.push(`- 根拠の確認 AI: ${showAi(settings.agents.check)}`);
  }
  if (sources.agents.judge === "override") {
    out.push(`- 承認の判断 AI: ${showAi(settings.agents.judge)}`);
  }
  if (sources.rounds.auto === "override") {
    out.push(`- AI だけで試す回数: 最大 ${settings.rounds.auto} 回`);
  }
  if (sources.rounds.human === "override") {
    out.push(`- 差し戻しの上限: ${settings.rounds.human} 回まで`);
  }
  if (sources.fixes === "override") {
    const labels = (settings.fixes ?? []).map(({ label }) => oneLine(label));
    out.push(`- 自動修正: ${labels.length === 0 ? "なし" : labels.join("、")}`);
  }
  if (sources.notes.includes("override")) {
    const noteText = request.overrides?.notes ?? settings.notes;
    out.push(`- 追加の注意（notes）: ${oneLine(headNotes(noteText, 120))}`);
  }
  return out;
};

interface DoSummary {
  readonly text: string;
  readonly askBeforeStart: boolean;
  readonly askReasons: ReadonlyArray<string>;
}

const stepSummaryLines = (
  recipe: Recipe,
  settings: ResolvedDoSettings,
  sources: DoSettingsSources,
  testFirstEnabled: boolean,
): ReadonlyArray<string> => {
  const numbered = numberWorkflowSteps(recipe, {
    testFirstActive: testFirstEnabled,
    hasTests: (settings.tests ?? []).length > 0,
    hasReview: settings.agents.review.length > 0,
    finish: settings.confirm.finish,
    fixes: settings.fixes,
  });
  const out: Array<string> = [];
  for (const item of numbered) {
    switch (item.kind) {
      case "testFirst":
        out.push(
          `  ${item.number}. テストを先に作る（書き換え可・くり返しの前） / 担当: ${item.active ? `${showAi(settings.agents.testAuthor)}${recipeAiMark(sources.agents.testAuthor)}` : "今回は省く"}`,
        );
        break;
      case "implement":
        out.push(
          `  ${item.number}. 実装（書き換え可） / 担当: ${showAi(settings.agents.implement)}${recipeAiMark(sources.agents.implement)}`,
        );
        break;
      case "fixes":
        out.push(`  ${item.number}. ${oneLine(item.label)}（コマンド・自動実行）`);
        break;
      case "tests":
        out.push(
          `  ${item.number}. テスト（読み取り専用・自動実行） / ${(settings.tests ?? []).length} 件`,
        );
        break;
      case "command": {
        const c = item.raw;
        out.push(
          `  ${item.number}. ${oneLine(c.label)}（コマンド・自動実行${isRepoCheck(c) ? "・リポ設定の検査" : ""}） / ${c.run.map(inline).join(" ")}`,
        );
        break;
      }
      case "review":
        out.push(
          `  ${item.number}. 審査（読み取り専用・不合格あり） / 担当: ${settings.agents.review.length === 0 ? "なし" : `${settings.agents.review.map(showAi).join(" / ")}${recipeAiMark(sources.agents.review)}`}`,
        );
        break;
      case "investigate":
        out.push(
          `  ${item.number}. 調査（読み取り専用） / 担当: ${showAi(settings.agents.investigate)}${recipeAiMark(sources.agents.investigate)}`,
        );
        break;
      case "check":
        out.push(
          `  ${item.number}. 根拠の確認（読み取り専用・不合格あり） / 担当: ${showAi(settings.agents.check)}${recipeAiMark(sources.agents.check)}`,
        );
        break;
      case "ai": {
        const s = item.raw;
        const mode = s.access === "write" ? "書き換え可" : "読み取り専用";
        const reject = s.canReject === true ? "・不合格あり" : "";
        const before = item.phase === "before" ? "・くり返しの前" : "";
        const aiMark = s.agent !== undefined ? "（工程で指定）" : "";
        out.push(
          `  ${item.number}. ${oneLine(s.label)}（${mode}${reject}${before}） / 担当: ${showAi(stepAgentOf(settings, s))}${aiMark}`,
        );
        break;
      }
      case "judge":
        out.push(
          `  ${item.number}. 承認要否の判断（読み取り専用） / 担当: ${showAi(settings.agents.judge)}${recipeAiMark(sources.agents.judge)}`,
        );
        break;
      case "human":
        out.push(`  ${item.number}. 完了の承認（人）`);
        break;
      case "exhausted":
        out.push(`  ${item.number}. 上限到達の確認（人）`);
        break;
      case "done":
        out.push(`  ${item.number}. 完了`);
        break;
      case "discarded":
        out.push(`  ${item.number}. 破棄`);
        break;
    }
  }
  return out;
};

const FROM_LABEL = {
  packageManager: () => "package.json の packageManager",
  settings: () => (onCloud() ? "Mac と同じ版" : "リポ設定"),
  machine: () =>
    `${process.platform === "darwin" ? "この Mac の" : "この機械の"}版。リポ設定に保存しました`,
} as const;

const installLinesOf = (installs: DoInstalls): ReadonlyArray<string> =>
  installs.kind === "none"
    ? []
    : installs.kind === "unusable"
      ? [`検査のときの依存（node_modules）: 依存は入れません — ${oneLine(installs.why)}`]
      : [
          `検査のときの依存（node_modules）: Bun ${installs.dependencies.version}（${FROM_LABEL[installs.from]()}）で入れます`,
          ...(installs.dependencies.afterInstall ?? []).map(
            (run) => `部品を入れた後に動かすもの: ${run.map(inline).join(" ")}`,
          ),
        ];

/** Builds the human-readable plan summary and computes whether confirmation is needed first. */
export const buildDoSummary = (input: {
  readonly loaded: LoadedDoSettings;
  readonly request: DoRequest;
  readonly warnings: ReadonlyArray<string>;
  readonly recipe?: Recipe;
  readonly planId?: string;
  readonly base?: DoBaseCapture;
  readonly testDiscovery?: TestDiscoveryResult;
  readonly currentToolchainDigest?: string;
  readonly pathsCheck?: {
    readonly states: number;
    readonly merged: number;
    readonly seconds: number;
    readonly shrinkNote: string;
  };
  readonly preFailingCommands?: ReadonlyArray<CommandStep>;
  /** The settings' tests that were tried before the work, and how long that took. */
  readonly triedTests?: { readonly count: number; readonly seconds: number } | undefined;
  /** How each of the settings' `fixes` ended when it was tried. */
  readonly probedFixes?: ReadonlyArray<FixProbeResult>;
  /** What the repository's dependencies are installed with. */
  readonly installs?: DoInstalls;
  /** Which standard AIs gave way to others (agent-choice.ts). */
  readonly agentNotes?: ReadonlyArray<string>;
}): DoSummary => {
  const {
    loaded,
    request,
    warnings,
    recipe,
    planId,
    base,
    testDiscovery,
    currentToolchainDigest,
    pathsCheck,
    preFailingCommands,
    triedTests,
    probedFixes = [],
    agentNotes = [],
    installs = { kind: "none" },
  } = input;
  const installLines = installLinesOf(installs);
  const { settings, sources } = loaded;
  const activeRecipe = recipe ?? BUILT_IN[request.flow];
  const isCustom = !isBuiltInRecipe(activeRecipe);
  const isImpl = request.flow === "implement";
  const isChecks = request.flow === "checks";
  const tests = settings.tests ?? [];
  const commands = commandStepsOf(activeRecipe);
  const hasTestsInRecipe = recipeHasStep(activeRecipe, "tests");
  const hasReviewInRecipe = recipeHasStep(activeRecipe, "review");
  const testFirstDecision = decideTestFirst(settings, request, activeRecipe);

  const askReasons: Array<string> = [];
  let askBeforeStart: boolean;
  if (isChecks) {
    askBeforeStart = false;
  } else if (settings.confirm.start === "always") {
    askBeforeStart = true;
    askReasons.push(
      `始める前の確認が always に設定されています（${LAYER_LABEL[sources.confirm.start]}）`,
    );
  } else if (settings.confirm.start === "never") {
    askBeforeStart = false;
  } else {
    if (request.start.ask) {
      askReasons.push(`AI の判断: 確認する（${oneLine(request.start.reason)}）`);
    }
    if (settings.visibility === undefined) {
      askReasons.push("対象リポの visibility が未設定のため（public 扱いで検査）");
    }
    if (isImpl && hasTestsInRecipe && tests.length === 0) {
      askReasons.push("実装工程ですが実行するテストが 0 件のため");
    }
    askBeforeStart = askReasons.length > 0;
  }

  if (isChecks) {
    const baseLines: Array<string> = [];
    if (base !== undefined) {
      baseLines.push(`基準コミット: ${base.baseCommitSha}（木: ${base.baseTreeSha}）`);
      if (base.uncommitted.count > 0) {
        const names = base.uncommitted.sample.map(inline).join(", ");
        const more =
          base.uncommitted.count > base.uncommitted.sample.length
            ? ` ほか ${base.uncommitted.count - base.uncommitted.sample.length} 件`
            : "";
        baseLines.push(
          `未コミットの変更: ${base.uncommitted.count} 件（${names}${more}）— 今回の実行では使いません（HEAD のコミットのみ使います）`,
        );
      }
    }
    const checkLines: Array<string> = [];
    for (const s of activeRecipe.steps) {
      if (s.step === "command") {
        checkLines.push(`- ${oneLine(s.label)}: ${s.run.map(inline).join(" ")}`);
      } else if (s.step === "tests") {
        for (const t of tests) {
          checkLines.push(`- テスト ${inline(t.id)}: ${t.command.map(inline).join(" ")}`);
        }
      }
    }
    const lines: Array<string> = [
      ...(planId === undefined ? [] : [`プラン ID: ${inline(planId)}`, ""]),
      "【元の文章】",
      safeMultiline(request.request),
      "",
      "【対象リポ】",
      `作業木: ${oneLine(loaded.worktreeRoot)}`,
      ...(loaded.worktreeRoot === loaded.repoRoot
        ? []
        : [`共有ルート: ${oneLine(loaded.repoRoot)}`]),
      ...baseLines,
      ...installLines,
      "",
      "【工程】",
      ...(isCustom
        ? [
            `工程: ${inline(activeRecipe.name)}（${oneLine(activeRecipe.description)}）`,
            `種別: ${FLOW_LABEL.checks}（checks）`,
          ]
        : [`${FLOW_LABEL.checks}（checks）`]),
      "手順の一覧:",
      ...stepSummaryLines(activeRecipe, settings, sources, false),
      ...(pathsCheck === undefined
        ? []
        : [
            `全部の道の検査: 合格（${pathsCheck.states} 通りの状態）`,
            `  ※ ${oneLine(pathsCheck.shrinkNote)}`,
          ]),
      "",
      "【走る検査】",
      ...(checkLines.length === 0 ? ["- なし"] : checkLines),
      "",
      "【確認と承認】",
      "AI は使わず、始める前の確認・完了時の承認なしで実行します（ブランチも作りません）。",
    ];
    return { text: lines.join("\n"), askBeforeStart: false, askReasons: [] };
  }

  const aiLines: Array<string> = [];
  if (isImpl) {
    if (testFirstDecision.enabled) {
      aiLines.push(
        `- テストを先に作る: ${showAi(settings.agents.testAuthor)}${recipeAiMark(sources.agents.testAuthor)}`,
      );
    }
    aiLines.push(
      `- 実装: ${showAi(settings.agents.implement)}${recipeAiMark(sources.agents.implement)}`,
    );
    if (!hasReviewInRecipe) {
      aiLines.push("- 審査: なし（この工程に含まれません）");
    } else if (settings.agents.review.length === 0) {
      aiLines.push("- 審査: なし");
    } else {
      settings.agents.review.forEach((b, i) =>
        aiLines.push(`- 審査 ${i + 1}: ${showAi(b)}${recipeAiMark(sources.agents.review)}`),
      );
      if (settings.agents.verify.length === 0) {
        aiLines.push(`- 指摘の確かめ: なし${recipeAiMark(sources.agents.verify)}`);
      } else {
        const verifyNote =
          settings.confirm.finish === "never" ? "（上限切れのときだけ動きます）" : "";
        settings.agents.verify.forEach((b, i) =>
          aiLines.push(
            `- 指摘の確かめ ${i + 1}${verifyNote}: ${showAi(b)}${recipeAiMark(sources.agents.verify)}`,
          ),
        );
      }
    }
  } else {
    aiLines.push(
      `- 調査: ${showAi(settings.agents.investigate)}${recipeAiMark(sources.agents.investigate)}`,
    );
    aiLines.push(
      `- 根拠の確認: ${showAi(settings.agents.check)}${recipeAiMark(sources.agents.check)}`,
    );
  }
  for (const s of customStepsOf(activeRecipe)) {
    const aiMark = s.agent !== undefined ? "（工程で指定）" : "";
    aiLines.push(`- ${oneLine(s.label)}: ${showAi(stepAgentOf(settings, s))}${aiMark}`);
  }
  if (settings.confirm.finish === "auto") {
    aiLines.push(
      `- 承認の判断: ${showAi(settings.agents.judge)}${recipeAiMark(sources.agents.judge)}`,
    );
  }

  const testLines: Array<string> = [];
  if (!isImpl) {
    testLines.push("- なし（調査工程ではテストを実行しません）");
  } else if (!hasTestsInRecipe) {
    testLines.push("- なし（この工程には tests が含まれていません）");
  } else if (testDiscovery !== undefined) {
    if (testDiscovery.passed.length > 0) {
      testLines.push("見つけて確かめたテスト（リポ設定に保存済み）:");
      for (const t of testDiscovery.passed) {
        testLines.push(`- ${inline(t.id)}: ${t.command.map(inline).join(" ")}`);
      }
    } else {
      testLines.push("- なし（初回テスト探しで見つかりませんでした）");
    }
    const nonPassing = testDiscovery.results.filter((r) => r.status !== "passed");
    if (nonPassing.length > 0) {
      testLines.push("落ちた・確かめられなかった・動かなかった候補:");
      for (const r of nonPassing) {
        const kind =
          r.status === "failed"
            ? "落ちた"
            : r.status === "unverified"
              ? "確かめられなかった"
              : "動かなかった";
        const why = r.reason === undefined ? "" : ` — ${oneLine(r.reason)}`;
        testLines.push(
          `- ${inline(r.candidate.id)}（${kind}）: ${r.candidate.command.map(inline).join(" ")}${why}`,
        );
      }
    }
    if (testDiscovery.passed.length === 0 || nonPassing.length > 0) {
      if (installs.kind !== "bun") {
        testLines.push(
          "※ 外から入れる部品（node_modules）が要るテストは、bun.lock をコミットした Bun のリポでだけ動かせます。",
        );
      }
    }
  } else if (tests.length === 0) {
    testLines.push("- なし（テスト未設定）");
  } else {
    for (const t of tests) {
      testLines.push(`- ${inline(t.id)}: ${t.command.map(inline).join(" ")}`);
    }
    if (
      settings.testsToolchainDigest !== undefined &&
      currentToolchainDigest !== undefined &&
      settings.testsToolchainDigest !== currentToolchainDigest
    ) {
      testLines.push("確かめたときと Node などが違います");
    }
    if (triedTests !== undefined) {
      testLines.push(`始める前の試し: テスト ${triedTests.count} 件（${triedTests.seconds} 秒）`);
    }
  }

  const tfLayer = LAYER_LABEL[sources.testFirst];
  const testFirstDetail =
    testFirstDecision.kind === "always" || testFirstDecision.kind === "never"
      ? `${settings.testFirst} [${tfLayer}]`
      : testFirstDecision.kind === "unset" || testFirstDecision.kind === "recipe_disabled"
        ? testFirstDecision.reason
        : testFirstDecision.kind === "auto_default"
          ? `auto [${tfLayer}] / ${testFirstDecision.reason}`
          : testFirstDecision.kind === "auto_request_true"
            ? `auto [${tfLayer}] / AI の判断: 作る / 理由: ${oneLine(testFirstDecision.reason)}`
            : testFirstDecision.kind === "auto_request_false"
              ? `auto [${tfLayer}] / AI の判断: 作らない / 理由: ${oneLine(testFirstDecision.reason)}`
              : `${testFirstDecision.reason} / 設定: ${settings.testFirst ?? "未設定"} [${tfLayer}]`;
  const testFirstLine = `テストを先に作る: ${testFirstDecision.enabled ? "はい" : "いいえ"}（${testFirstDetail}）`;

  const startDetail =
    settings.confirm.start === "auto"
      ? `auto [${LAYER_LABEL[sources.confirm.start]}]（AI の判断: ${request.start.ask ? "聞く" : "聞かずに進める"} / 理由: ${oneLine(request.start.reason)}）`
      : `${settings.confirm.start} [${LAYER_LABEL[sources.confirm.start]}]`;

  const finishNote =
    settings.confirm.finish === "always"
      ? "必ず人に確認する"
      : settings.confirm.finish === "auto"
        ? "判断役の AI が要否を決める"
        : "完了前の確認を省く（上限切れ時は人に確認）";

  const protectedText =
    settings.protectedPaths === undefined
      ? "未設定"
      : settings.protectedPaths.length === 0
        ? "なし（空）"
        : settings.protectedPaths.map(inline).join(", ");
  const overrideLines = collectOverrideLines(loaded, request);

  const baseLines: Array<string> = [];
  if (base !== undefined) {
    baseLines.push(`基準コミット: ${base.baseCommitSha}（木: ${base.baseTreeSha}）`);
    if (base.uncommitted.count > 0) {
      const names = base.uncommitted.sample.map(inline).join(", ");
      const more =
        base.uncommitted.count > base.uncommitted.sample.length
          ? ` ほか ${base.uncommitted.count - base.uncommitted.sample.length} 件`
          : "";
      baseLines.push(
        `未コミットの変更: ${base.uncommitted.count} 件（${names}${more}）— 今回の実行では使いません（HEAD のコミットのみ使います）`,
      );
    }
  }

  const allWarnings = [...warnings, ...recipeWarnings(activeRecipe)];

  const commandLines: Array<string> =
    commands.length === 0
      ? []
      : [
          "",
          "【コマンドの検査】",
          ...commands.map((c) => `- ${oneLine(c.label)}: ${c.run.map(inline).join(" ")}`),
          ...(preFailingCommands ?? []).map((c) => `始める前から不合格の検査：${oneLine(c.label)}`),
        ];

  // For a repository that has packages, until its owner has chosen; an empty list is a choice.
  if (isImpl && hasTestsInRecipe && settings.checks === undefined && installs.kind !== "none")
    commandLines.push("", "※ lint や型チェックは、まだ探していません（`fcktory do checks find`）");

  const fixes = fixesOf(activeRecipe, settings);
  const fixLines: Array<string> =
    fixes.length === 0
      ? []
      : [
          "",
          "【自動修正】",
          ...fixes.map((f) => `- ${oneLine(f.label)}: ${f.run.map(inline).join(" ")}`),
          ...probedFixes.flatMap(({ fix, exitCode, outputTail }) => {
            if (exitCode === undefined) return [];
            const said = outputTail?.split("\n").at(-1);
            return [
              `自動修正「${oneLine(fix.label)}」は、始める前の試しで終了コード ${exitCode} で終わりました${said === undefined ? "" : `: ${oneLine(said)}`}`,
            ];
          }),
        ];

  const lines: Array<string> = [
    ...(planId === undefined ? [] : [`プラン ID: ${inline(planId)}`, ""]),
    "【元の文章】",
    safeMultiline(request.request),
    "",
    "【合格条件】",
    ...request.criteria.map((c, i) => `${i + 1}. ${safeMultiline(c)}`),
    "",
    "【対象リポ】",
    `作業木: ${oneLine(loaded.worktreeRoot)}`,
    ...(loaded.worktreeRoot === loaded.repoRoot ? [] : [`共有ルート: ${oneLine(loaded.repoRoot)}`]),
    ...baseLines,
    ...installLines,
    `公開設定: ${settings.visibility ?? "未設定（public 扱いで検査）"} [${LAYER_LABEL[sources.visibility]}]`,
    `触ってはいけない場所: ${protectedText} [${LAYER_LABEL[sources.protectedPaths]}]`,
    `AI に渡すリポの決まり: ${showRuleFiles(settings)} [${LAYER_LABEL[sources.rules]}]`,
    "",
    "【工程】",
    ...(isCustom
      ? [
          `工程: ${inline(activeRecipe.name)}（${oneLine(activeRecipe.description)}）`,
          `種別: ${FLOW_LABEL[request.flow]}（${request.flow}）`,
          `選んだ理由: ${oneLine(request.flowReason)}`,
        ]
      : [
          `${FLOW_LABEL[request.flow]}（${request.flow}）`,
          `選んだ理由: ${oneLine(request.flowReason)}`,
        ]),
    "手順の一覧:",
    ...stepSummaryLines(activeRecipe, settings, sources, testFirstDecision.enabled),
    `やり直しの上限: AI だけで最大 ${settings.rounds.auto} 回、あなたの差し戻しは ${settings.rounds.human} 回まで`,
    `Web 検索: ${settings.webSearch === true ? "使う" : "使わない"} [${LAYER_LABEL[sources.webSearch]}]`,
    `仕事中のコマンド: ${settings.commands === true ? "使う" : "使わない"} [${LAYER_LABEL[sources.commands]}]`,
    `仕事中のブラウザ: ${browserLine(settings)} [${LAYER_LABEL[sources.browser]}]`,
    ...(pathsCheck === undefined
      ? []
      : [
          `全部の道の検査: 合格（${pathsCheck.states} 通りの状態）`,
          `  ※ ${oneLine(pathsCheck.shrinkNote)}`,
        ]),
    "",
    "【使う AI】",
    ...aiLines,
    ...agentNotes.map((note) => `※ ${oneLine(note)}`),
    "",
    "【走るテスト】",
    ...testLines,
    testFirstLine,
    ...commandLines,
    ...fixLines,
    "",
    "【確認と承認】",
    `始める前の確認: ${startDetail}`,
    `→ 始める前に人に聞く: ${askBeforeStart ? "はい" : "いいえ"}${askReasons.length > 0 ? `（${askReasons.join(" / ")}）` : ""}`,
    `完了時の承認: ${settings.confirm.finish} [${LAYER_LABEL[sources.confirm.finish]}]（${finishNote}）`,
    ...(overrideLines.length === 0 ? [] : ["", "【依頼の文章で変えた設定】", ...overrideLines]),
    ...(settings.notes.trim().length === 0
      ? []
      : ["", "【追加の注意（notes）】", headNotes(settings.notes)]),
    "",
    "【警告】",
    ...(allWarnings.length === 0 ? ["なし"] : allWarnings.map((w) => `- ${oneLine(w)}`)),
  ];

  return {
    text: lines.join("\n"),
    askBeforeStart,
    askReasons,
  };
};
