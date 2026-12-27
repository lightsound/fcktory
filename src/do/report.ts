import { isRunByClaude } from "../gate/risk.ts";
import { dependencyLines } from "../surface/dependencies.ts";
import { missingLines } from "../surface/held.ts";
import { inline, oneLine, PLAIN, unhidden, WEIGHT } from "../surface/name.ts";
import { byOtherLine, leftLine, stopLines } from "../surface/stops.ts";
import type { DoDeliveryResult } from "./deliver.ts";
import type { Recipe } from "./kit.ts";
import { CANCELLED, withGeminiHomeBusyHint, type DoOutcome } from "./outcome.ts";
import type { DoPlanRecord } from "./plan-store.ts";
import { customStepsOf } from "./recipe.ts";

/*
 * Plain-Japanese, mobile-friendly report for `fcktory do finish`. Pure.
 * Every AI-authored string and path is sanitized to strip/escape hidden and control characters.
 */

const REQUEST_SHORT_LIMIT = 200;
const FILES_SHOW_LIMIT = 20;

const safeMultiline = (text: string): string =>
  text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => unhidden(line))
    .join("\n");

const shortRequest = (text: string): string => {
  const flat = oneLine(text).trim();
  const chars = Array.from(flat);
  return chars.length > REQUEST_SHORT_LIMIT
    ? `${chars.slice(0, REQUEST_SHORT_LIMIT).join("")}…`
    : flat;
};

const formatDuration = (ms: number | undefined): string => {
  if (ms === undefined) return "";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)} 秒`;
};

const COMMAND_STATUS_LABEL = {
  passed: "合格",
  failed: "不合格",
  unrunnable: "動かせず",
  not_run: "未実行",
} as const;

const headlineOf = (
  plan: DoPlanRecord,
  outcome: DoOutcome,
  delivery?: DoDeliveryResult,
): string => {
  if (outcome.kind === "stopped" && outcome.reasons.includes(CANCELLED))
    return "結論: 取り消されました（ブランチは作っていません）";
  if (plan.request.flow === "checks") {
    switch (outcome.kind) {
      case "deliver":
        return "結論: すべての検査に合格しました";
      case "checks_failed":
        return "結論: 検査に不合格がありました";
      case "stopped":
        return "結論: 途中で止まっています";
      default:
        return "結論: 動かせなかった検査があります";
    }
  }
  const isImpl = plan.request.flow === "implement";
  switch (outcome.kind) {
    case "deliver":
      if (!isImpl) return "結論: 調査が完了しました";
      if (delivery === undefined) return "結論: 書き出し可能です";
      return delivery.status === "existing"
        ? `結論: 完了しました（ブランチ ${inline(delivery.branch)} は作成済みです）`
        : `結論: 完了しました（ブランチ ${inline(delivery.branch)} を作成しました）`;
    case "checks_failed":
      return "結論: 検査に不合格がありました";
    case "ask":
      return isImpl
        ? "結論: 確認が必要です（ブランチはまだ作っていません）"
        : "結論: 確認が必要です（調査結果の確認待ち）";
    case "discarded":
      return "結論: 破棄しました（ブランチは作っていません）";
    case "empty":
      return "結論: 変更はありませんでした（ブランチは作っていません）";
    case "stopped":
      return "結論: 途中で止まっています（書き出していません）";
    case "failed":
      return "結論: 失敗しました（書き出していません）";
  }
};

const verdictLabel = (answer: "confirmed" | "refuted" | "unclear"): string =>
  answer === "confirmed" ? "裏付けあり" : answer === "refuted" ? "誤指摘" : "判断保留";

type RiskTier = NonNullable<DoOutcome["facts"]["risk"]>["tier"];

const RISK_TIER_LABEL: Readonly<Record<RiskTier, string>> = {
  tier0: "低い（小さな文書・テスト変更）",
  tier1: "中（通常のコード変更）",
  tier2: "高い（保護対象や影響の大きい変更）",
};

export const aiNodeLabel = (nodeId: string, recipe?: Recipe): string => {
  if (nodeId === "test_author") return "テストを先に作る";
  if (nodeId === "impl") return "実装";
  if (nodeId === "investigate") return "調査";
  if (nodeId === "check") return "根拠の確認";
  if (nodeId === "judge") return "承認の判断";
  const rev = /^review_(\d+)$/.exec(nodeId);
  if (rev !== null) return `審査 ${rev[1]}`;
  const ver = /^(?:.+_)?verify_(\d+)$/.exec(nodeId);
  if (ver !== null) return `指摘の確かめ ${ver[1]}`;
  if (recipe !== undefined && nodeId.startsWith("step_")) {
    const stepId = nodeId.slice("step_".length);
    const found = customStepsOf(recipe).find((s) => s.id === stepId);
    if (found !== undefined) return oneLine(found.label);
  }
  return inline(nodeId);
};

export const shellArg = (value: string): string => {
  const safe = oneLine(value);
  return PLAIN.test(safe) ? safe : `'${safe.replaceAll("'", "'\\''")}'`;
};

/** Renders changed-files/summary/tests/review (implement) or report/sources/check (investigate). */
export const renderOutcomeDetails = (
  facts: DoOutcome["facts"],
  options?: {
    readonly riskOverride?: DoOutcome["facts"]["risk"];
    readonly skipOpenFindings?: boolean;
  },
): ReadonlyArray<string> => {
  const unavailable = facts.unavailable === true;
  const isImpl = facts.flow === "implement";
  const risk = options?.riskOverride ?? facts.risk;
  const lines: Array<string> = [];

  if (facts.workflow !== undefined) {
    lines.push(`【工程：${inline(facts.workflow.name)}】`);
    for (const s of facts.steps ?? []) {
      if (s.summary !== undefined) {
        lines.push(`- ${oneLine(s.label)}：${safeMultiline(s.summary)}`);
      } else if (s.note !== undefined) {
        lines.push(`- ${oneLine(s.label)}：合格（${safeMultiline(s.note)}）`);
      } else if (s.problems !== undefined) {
        lines.push(`- ${oneLine(s.label)}：不合格（${s.problems.map(oneLine).join(" / ")}）`);
      }
    }
    lines.push("");
  }

  if (facts.flow === "checks") {
    lines.push("【検査の結果】");
    if (unavailable) {
      lines.push("確かめられませんでした");
      return lines;
    }
    const items = facts.commands ?? [];
    if (items.length === 0) {
      lines.push("実行された検査はありません");
      return lines;
    }
    items.forEach((c, i) => {
      const dur = formatDuration(c.durationMs);
      const extraParts: Array<string> = [];
      if (c.status === "unrunnable" && c.failure !== undefined) extraParts.push(c.failure);
      if (c.status === "unrunnable" && c.detail !== undefined) extraParts.push(oneLine(c.detail));
      if (dur !== "") extraParts.push(dur);
      const extra = extraParts.length > 0 ? `（${extraParts.join(" / ")}）` : "";
      const isTest = c.kind === "test";
      if (isTest && items[i - 1]?.number !== c.number) lines.push(`${c.number}. テスト`);
      const head = isTest ? `   - ${inline(c.id)}` : `${c.number}. ${oneLine(c.label)}`;
      const indent = isTest ? "     " : "   ";
      lines.push(`${head} — ${COMMAND_STATUS_LABEL[c.status]}${extra}`);
      if (c.status !== "passed" && c.outputTail !== undefined && c.outputTail.trim() !== "") {
        lines.push(`${indent}出力（末尾）:`);
        for (const tailLine of safeMultiline(c.outputTail).split("\n")) {
          lines.push(`${indent}  ${tailLine}`);
        }
      }
    });
    return lines;
  }

  if (isImpl) {
    lines.push("【変わったファイル】");
    if (risk !== undefined) {
      const allFiles = [...risk.changedPaths, ...risk.deletedPaths.map((p) => `${p} (削除)`)];
      lines.push(`合計: ${allFiles.length} 件 / 危険度: ${RISK_TIER_LABEL[risk.tier]}`);
      if (risk.protectedHits.length > 0) {
        lines.push(
          `触ってはいけない場所（protectedPaths）: ${risk.protectedHits.map(inline).join(", ")}`,
        );
      }
      const byClaude = [...new Set([...risk.changedPaths, ...risk.deletedPaths])].filter(
        isRunByClaude,
      );
      if (byClaude.length > 0) {
        lines.push(
          `次に開いた人の Claude で勝手に動きうる設定: ${byClaude.map(inline).join(", ")}`,
        );
      }
      for (const f of allFiles.slice(0, FILES_SHOW_LIMIT)) lines.push(`- ${inline(f)}`);
      if (allFiles.length > FILES_SHOW_LIMIT) {
        lines.push(`- ほか ${allFiles.length - FILES_SHOW_LIMIT} 件`);
      }
    } else {
      lines.push(unavailable ? "確かめられませんでした" : "情報なし");
    }
    if (facts.summary !== undefined) {
      lines.push("", "実装役の要約:", safeMultiline(facts.summary));
    }
    if (facts.dependencies !== undefined) lines.push("", ...dependencyLines(facts.dependencies));

    if (facts.testAuthor !== undefined) {
      lines.push("", "【先に作ったテスト】");
      lines.push(`要約: ${safeMultiline(facts.testAuthor.summary)}`);
      if (facts.testAuthor.tests.length === 0) {
        lines.push("作ったテスト: なし");
      } else {
        lines.push("作ったテスト:");
        for (const t of facts.testAuthor.tests) {
          lines.push(`- 条件 ${t.criteria.join(", ")}: ${inline(t.path)} — ${oneLine(t.name)}`);
        }
      }
      if (facts.testAuthor.notCovered.length > 0) {
        lines.push("自動テストにできなかった合格条件:");
        for (const nc of facts.testAuthor.notCovered) {
          lines.push(`- 条件 ${nc.criteria.join(", ")}: ${oneLine(nc.reason)}`);
        }
      }
      if (facts.testAuthor.onlyTestChanges === true) {
        lines.push(
          "※ 先にテストを作ったあと、実装役はファイルを変更していません（テストの変更のみです）。",
        );
      }
    }

    lines.push("", "【テスト】");
    if (unavailable) {
      lines.push("確かめられませんでした");
    } else if (facts.tests.configured.length === 0) {
      lines.push("設定なし");
    } else {
      if (facts.tests.passed.length > 0) {
        lines.push(`- 通過: ${facts.tests.passed.map(inline).join(", ")}`);
      }
      if (facts.tests.failed.length > 0) {
        lines.push(`- 失敗: ${facts.tests.failed.map(inline).join(", ")}`);
      }
      if (facts.tests.notRun.length > 0) {
        lines.push(`- 未実行: ${facts.tests.notRun.map(inline).join(", ")}`);
      }
    }

    if (facts.commands !== undefined && facts.commands.length > 0) {
      lines.push("", "【コマンドの検査】");
      for (const c of facts.commands) {
        const dur = formatDuration(c.durationMs);
        const durPart = dur === "" ? "" : `（${dur}）`;
        lines.push(
          `- ${c.number}. ${oneLine(c.label)}: ${COMMAND_STATUS_LABEL[c.status]}${durPart}`,
        );
      }
    }

    lines.push("", "【審査】");
    if (unavailable) {
      lines.push("確かめられませんでした");
    } else if (facts.review === undefined) {
      lines.push("なし（設定で省きました）");
    } else {
      const statusLabel = {
        approved: "合格",
        rejected: "不合格",
        missing: "欠け（利用枠のため結果なし）",
        failed: "失敗",
      } as const;
      for (const item of facts.review.finalAnswers) {
        const extra = item.detail ? ` — ${oneLine(withGeminiHomeBusyHint(item.detail))}` : "";
        lines.push(
          `- ${aiNodeLabel(item.nodeId)} (${item.vendor}): ${statusLabel[item.status]}${item.findingsCount > 0 ? `（指摘 ${item.findingsCount} 件）` : ""}${extra}`,
        );
      }
      if (facts.review.fixedCount > 0) {
        lines.push(`直った指摘: ${facts.review.fixedCount} 件`);
      }
      if (options?.skipOpenFindings !== true && facts.review.openFindings.length > 0) {
        lines.push("残っている指摘:");
        for (const f of facts.review.openFindings) {
          lines.push(`- 【${WEIGHT[f.severity]}】${inline(f.path)}: ${oneLine(f.claim)}`);
          if (f.verification !== undefined) {
            for (const a of f.verification.answers) {
              lines.push(
                `  - 確かめ (${a.vendor}): ${verdictLabel(a.answer)} — ${oneLine(a.reason)}`,
              );
            }
            if (f.verification.unanswered !== undefined) {
              lines.push(`  - 確かめ未完了: ${inline(f.verification.unanswered)}`);
            }
          }
        }
      }
      if (facts.review.resolvedByOther !== undefined && facts.review.resolvedByOther.length > 0) {
        lines.push(`別の会社が直ったと答えた指摘: ${byOtherLine(facts.review.resolvedByOther)}`);
      }
    }
  } else {
    lines.push("【調査報告】");
    if (unavailable) {
      lines.push("確かめられませんでした");
    } else if (facts.investigation === undefined) {
      lines.push("調査報告が記録されていません");
    } else {
      lines.push(safeMultiline(facts.investigation.report));
      lines.push("", "【根拠の場所】");
      if (facts.investigation.sources.length === 0) {
        lines.push("なし");
      } else {
        for (const s of facts.investigation.sources) {
          lines.push(`- ${inline(s.path)} (${inline(s.lines)}): ${oneLine(s.why)}`);
        }
      }
      if (facts.investigation.webSources !== undefined) {
        lines.push("", "【Web の出典】");
        if (facts.investigation.webSources.length === 0) {
          lines.push("なし");
        } else {
          for (const s of facts.investigation.webSources) {
            lines.push(`- ${inline(s.url)}: ${oneLine(s.why)}`);
          }
        }
      }
      if (facts.investigation.check !== undefined) {
        lines.push("", "【根拠の確認】");
        if (facts.investigation.check.status === "approved") {
          lines.push("合格");
          if (
            facts.investigation.check.note !== undefined &&
            facts.investigation.check.note.trim() !== ""
          ) {
            lines.push(`確認役の補足: ${safeMultiline(facts.investigation.check.note.trim())}`);
          }
        } else {
          lines.push("不合格:");
          for (const p of facts.investigation.check.problems ?? []) {
            lines.push(`- ${oneLine(p)}`);
          }
        }
      }
    }
    if (facts.commands !== undefined && facts.commands.length > 0) {
      lines.push("", "【コマンドの検査】");
      for (const c of facts.commands) {
        const dur = formatDuration(c.durationMs);
        const durPart = dur === "" ? "" : `（${dur}）`;
        lines.push(
          `- ${c.number}. ${oneLine(c.label)}: ${COMMAND_STATUS_LABEL[c.status]}${durPart}`,
        );
      }
    }
  }
  return lines;
};

/** Renders the complete mobile-friendly Japanese report for stdout and `plans/<planId>/report.md`. */
export const renderDoReport = (input: {
  readonly plan: DoPlanRecord;
  readonly outcome: DoOutcome;
  readonly delivery?: DoDeliveryResult;
  readonly diffFile?: { readonly path: string; readonly truncated: boolean };
}): string => {
  const { plan, outcome, delivery, diffFile } = input;
  const { facts } = outcome;
  const unavailable = facts.unavailable === true;
  const lines: Array<string> = [
    headlineOf(plan, outcome, delivery),
    ...(outcome.reasons.length === 0 ? [] : outcome.reasons.map((r) => `- ${oneLine(r)}`)),
    "",
    "【依頼】",
    shortRequest(plan.request.request),
    ...(plan.request.criteria.length === 0
      ? []
      : [
          "",
          "【合格条件】",
          ...plan.request.criteria.map((c, i) => `${i + 1}. ${safeMultiline(c)}`),
        ]),
    "",
    ...renderOutcomeDetails(facts),
  ];

  if (facts.flow === "checks") {
    return `${lines.join("\n")}\n`;
  }

  lines.push("", "【承認】");
  if (unavailable) {
    lines.push("確かめられませんでした");
  } else if (facts.approvalMode === "human_gate") {
    lines.push(
      `人が承認（Gate ${inline(facts.human?.nodeId ?? facts.human?.gateId ?? "gate")}）${facts.human?.comment ? ` / コメント: ${oneLine(facts.human.comment)}` : ""}`,
    );
  } else if (facts.approvalMode === "human_exit") {
    lines.push(
      `人が出口で承認（対象: ${facts.subjectSha.slice(0, 12)}）${facts.human?.comment ? ` / コメント: ${oneLine(facts.human.comment)}` : ""}`,
    );
  } else if (facts.approvalMode === "judge_skip") {
    lines.push(
      `AI が不要と判断（skip）${facts.judge?.reason ? `: ${oneLine(facts.judge.reason)}` : ""}`,
    );
  } else if (facts.approvalMode === "finish_never") {
    lines.push("設定（confirm.finish=never）により承認を省きました");
  } else {
    lines.push(outcome.kind === "discarded" ? "人が破棄を選択しました" : "未承認");
  }
  if (facts.pushbackCount > 0) {
    lines.push(`途中の差し戻し: ${facts.pushbackCount} 回`);
  }
  if (facts.usedAis.length > 0) {
    lines.push(
      `使った AI: ${facts.usedAis.map((a) => `${aiNodeLabel(a.nodeId, plan.workflow?.recipe)}=${a.vendor}/${inline(a.model)}`).join(", ")}`,
    );
  }

  // Always list unpassed / missing / mismatched items when any exist.
  const gaps: Array<string> = [];
  if (facts.tests.failed.length > 0) {
    gaps.push(`失敗したテスト: ${facts.tests.failed.map(inline).join(", ")}`);
  }
  if (facts.tests.notRun.length > 0) {
    gaps.push(`最後の木で未実行のテスト: ${facts.tests.notRun.map(inline).join(", ")}`);
  }
  for (const c of facts.commands ?? []) {
    if (c.status !== "passed") {
      gaps.push(`コマンド「${c.number}. ${oneLine(c.label)}」: ${COMMAND_STATUS_LABEL[c.status]}`);
    }
  }
  if (facts.exhausted) {
    gaps.push(
      ...(facts.stops.length > 0 ? stopLines(facts.stops) : ["繰り返し上限に到達しました"]),
    );
  }
  if (facts.review?.unresolvedCounts !== undefined) {
    gaps.push(`未解決の審査指摘: ${leftLine(facts.review.unresolvedCounts)}`);
  }
  if (facts.review !== undefined && facts.review.missing.length > 0) {
    gaps.push(...missingLines({ parts: facts.review.missing }));
  }
  if (facts.investigation?.check?.status === "rejected") {
    gaps.push("根拠の確認（check）が合格していません");
  }
  for (const s of facts.steps ?? []) {
    if (s.problems !== undefined) {
      gaps.push(`手順「${oneLine(s.label)}」が合格していません`);
    }
  }
  if (facts.judge?.status === "failed") {
    gaps.push(
      withGeminiHomeBusyHint(
        `承認要否の判断 AI が失敗しました（${facts.judge.failure ?? "failed"}${facts.judge.detail ? `: ${oneLine(facts.judge.detail)}` : ""}）`,
      ),
    );
  }
  if (facts.risk !== undefined && facts.risk.protectedHits.length > 0) {
    gaps.push(`保護対象ファイルへの変更: ${facts.risk.protectedHits.map(inline).join(", ")}`);
  }
  if (outcome.mismatches !== undefined && outcome.mismatches.length > 0) {
    for (const m of outcome.mismatches) gaps.push(`証拠の食い違い: ${oneLine(m)}`);
  }
  if (gaps.length > 0) {
    lines.push("", "【合格していないもの・欠けたもの】");
    for (const g of gaps) lines.push(g.startsWith("- ") ? g : `- ${g}`);
  }

  if (delivery !== undefined) {
    lines.push(
      "",
      "【ブランチと確認方法】",
      `ブランチ: ${inline(delivery.branch)}（コミット: ${delivery.commitSha.slice(0, 12)}）`,
      `差分を見る: git -C ${shellArg(plan.worktreeRoot)} diff ${plan.baseCommitSha.slice(0, 12)}..${inline(delivery.branch)}`,
    );
  } else if (outcome.kind === "ask") {
    const shortSha = facts.subjectSha.slice(0, 12);
    if (diffFile !== undefined) {
      lines.push(
        "",
        "【差分ファイル】",
        `場所: ${oneLine(diffFile.path)}`,
        ...(diffFile.truncated
          ? ["※ 差分が大きいため途中で切り詰めました（ファイル末尾にも記載があります）"]
          : []),
      );
    }
    lines.push(
      "",
      "【返答方法】",
      `承認する: fcktory do finish ${inline(plan.planId)} --approve ${shortSha}`,
      `破棄する: fcktory do finish ${inline(plan.planId)} --discard`,
    );
  }

  return `${lines.join("\n")}\n`;
};
