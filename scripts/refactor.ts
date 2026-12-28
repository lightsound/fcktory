import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { type Changed, judge } from "./refactor-kind.ts";

/*
 * Says of the commits since a base what kind of tidying they are (AGENTS.md「動きを変えない整理」):
 *
 *   node scripts/refactor.ts [<base>]     the base is origin/main when none is given
 *
 * Ends with 0 for a move or a split, with 1 for neither, with 2 when git has no such base. It reads
 * what is committed.
 */

const SAYS = {
  move: "移動だけ（A）：定義の中身は前後で同じです。監査とミューテーションは要りません。型検査と CI を通してください。",
  split:
    "分割（B の前提を満たす）：試験と、変異の対象外・受け入れ済みの印は変わっていません。書き換えた定義が純関数なら、新旧を並べて動かして結果を比べ、中核なら `verify diff` を通してください。監査は要りません。",
  neither: "どちらでもない：今の手順（中核なら監査とミューテーション）で進めてください。",
  none: "src の変更がありません。",
} as const;
const SHOWN = 40;

/** The kind of what `HEAD` of the repository at `root` did since it left `base`, and the lines that say so. */
export const kindSince = (
  root: string,
  base: string,
): { readonly kind: keyof typeof SAYS; readonly lines: ReadonlyArray<string> } => {
  const git = (...args: ReadonlyArray<string>): string =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 256 * 2 ** 20,
      stdio: ["ignore", "pipe", "ignore"],
    });
  const at = (ref: string, path: string): string | undefined => {
    try {
      return git("show", `${ref}:${path}`);
    } catch {
      return undefined;
    }
  };
  const from = git("merge-base", base, "HEAD").trim();
  const changes = git("diff", "--name-only", "--no-renames", "-z", from, "HEAD")
    .split("\0")
    .filter((path) => path !== "")
    .map((path): Changed => ({ path, before: at(from, path), after: at("HEAD", path) }));
  if (!changes.some(({ path }) => path.startsWith("src/")))
    return { kind: "none", lines: [SAYS.none] };

  const lists = JSON.parse(at("HEAD", "mutation-core.json") ?? "{}") as {
    readonly core?: ReadonlyArray<string>;
  };
  const { kind, why } = judge(changes, lists.core ?? []);
  const more = why.length > SHOWN ? [`  ほか ${why.length - SHOWN} 件`] : [];
  return { kind, lines: [SAYS[kind], ...why.slice(0, SHOWN).map((line) => `  ${line}`), ...more] };
};

if (import.meta.main) {
  const base = process.argv[2] ?? "origin/main";
  try {
    const { kind, lines } = kindSince(join(import.meta.dirname, ".."), base);
    console.log(lines.join("\n"));
    process.exitCode = kind === "neither" ? 1 : 0;
  } catch {
    console.error(`base（${base}）と HEAD を git で読めません。`);
    process.exitCode = 2;
  }
}
