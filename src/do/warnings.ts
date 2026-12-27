import type { DoWorkflow } from "./request.ts";
import type { ResolvedDoSettings } from "./settings.ts";

/*
 * Plain-Japanese notices when effective settings are weaker than the defaults. These are
 * warnings for the owner's summary, never refusals. Same-vendor/same-AI bindings are
 * intentionally not warned about (separate contexts still work: docs/design/do-command.md §10).
 */

/** Returns plain-Japanese warnings for settings that relax the default safeguards. */
export const collectDoWarnings = (
  settings: ResolvedDoSettings,
  workflow: DoWorkflow = "implement",
): ReadonlyArray<string> => {
  if (workflow === "checks") return [];
  const warnings: Array<string> = [];

  if (workflow === "implement") {
    if (settings.agents.review.length === 0) {
      warnings.push("審査役が設定されていないため、AI による審査は行われません。");
    } else if (settings.agents.verify.length === 0) {
      warnings.push(
        "指摘の確かめ役が設定されていないため、審査の指摘を別の AI で確かめずに進みます。",
      );
    }

    if (settings.tests === undefined || settings.tests.length === 0) {
      warnings.push("実行するテストが設定されていません（実装工程ではテストなしで進みます）。");
    }
  }

  if (settings.confirm.start === "never") {
    warnings.push("始める前の確認が never になっているため、開始前の確認を省いて進みます。");
  }

  if (settings.confirm.finish === "never") {
    warnings.push("完了時の承認が never になっているため、完了前の確認を省いて進みます。");
  }

  if (settings.protectedPaths !== undefined && settings.protectedPaths.length === 0) {
    warnings.push(
      "リポの設定で protectedPaths が空の配列になっているため、保護対象のパスは指定されていません。",
    );
  }

  if (settings.rules !== undefined && settings.rules.files.length === 0) {
    warnings.push(
      "リポの設定で rules.files が空の配列になっているため、AI にリポの決まり（AGENTS.md など）を渡しません。",
    );
  }

  return warnings;
};
