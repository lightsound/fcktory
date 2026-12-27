import { createHash } from "node:crypto";
import { fenced } from "../sandbox/claude/prompt.ts";
import { redactSecrets } from "../sandbox/claude/secret-scan.ts";
import { HIDDEN, inline } from "../surface/name.ts";
import type { TreeEntry } from "../tree/store.ts";

/*
 * The rules of the repository a run works on (docs/design/repo-rules.md): which files hold them,
 * and how every AI of the run is told of them, whichever its vendor.
 */

const AGENTS = "AGENTS.md";
const CLAUDE = "CLAUDE.md";

/** The files read for a spec that names none. */
export const RULE_FILES: ReadonlyArray<string> = [AGENTS, CLAUDE];

/** The most text all the files may hold together: past it a run is refused, never cut. */
export const MAX_RULES_BYTES = 128 * 1024;
/** The most the store reads of one file; far over the limit, so a refusal can tell the size. */
export const MAX_RULE_FILE_BYTES = 1 << 20;

interface RuleFile {
  readonly path: string;
  readonly text: string;
}

/** What the owner is told of a file, never a value in it. */
type RuleNote =
  | { readonly note: "secret"; readonly path: string }
  | { readonly note: "import"; readonly path: string; readonly names: ReadonlyArray<string> };

interface RepoRules {
  readonly files: ReadonlyArray<RuleFile>;
  readonly notes: ReadonlyArray<RuleNote>;
}

/** Whether a path a spec names is anything but a plain one from the repository's top. */
export const badRulePath = (path: string): boolean =>
  path.includes("\\") ||
  HIDDEN.test(path) ||
  path.split("/").some((part) => part === "" || part === "." || part === "..");

/** The mark of a list item, and the spaces between it and the item's text. */
const ITEM = /^( {0,3}(?:[-*+]|\d{1,9}[.)]))( +|$)/;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** `line` with every tab as the spaces up to its stop, and none at its end. */
const flat = (line: string) => {
  let out = "";
  for (const char of line.trimEnd()) out += char === "\t" ? " ".repeat(4 - (out.length % 4)) : char;
  return out;
};

/** The lines of `text`, each with the path it imports when it is an import and nothing else. */
const importsOf = (text: string) => {
  /** Where the text of each list item the line is in begins, the outermost first. */
  const items: Array<number> = [];
  let open: { readonly mark: string; readonly column: number } | undefined;
  return text.split("\n").map((line) => {
    const shown = flat(line);
    const indent = shown.search(/\S/);
    if (indent < 0) return { line };
    while (indent < (items.at(-1) ?? 0)) items.pop();
    // The end of a list item is the end of a fence in it.
    if (open !== undefined && indent < open.column) open = undefined;
    while (open === undefined) {
      const at = items.at(-1) ?? 0;
      const [, mark, gap = ""] = ITEM.exec(shown.slice(at)) ?? [];
      if (mark === undefined) break;
      // More than four spaces are one, and code by its indent.
      items.push(at + mark.length + (gap.length > 4 ? 1 : gap.length || 1));
    }
    const column = items.at(-1) ?? 0;
    const [, mark, after = ""] = FENCE.exec(shown.slice(column)) ?? [];
    if (open !== undefined) {
      if (mark?.startsWith(open.mark) === true && after === "") open = undefined;
      return { line };
    }
    if (mark !== undefined && !(mark.startsWith("`") && after.includes("`"))) {
      open = { mark, column };
      return { line };
    }
    const written = /^@(\S+)$/.exec(line.trim())?.[1];
    return written === undefined ? { line } : { line, written, name: written.replace(/^\.\//, "") };
  });
};

const textOf = (path: string, entry: TreeEntry): { readonly text: string } | string => {
  const name = inline(path);
  if (entry.kind === "link")
    return `the rule file ${name} is a link to ${inline(entry.target)}; name the file itself in rules.files`;
  if (entry.kind === "other") return `the rule file ${name} is no file`;
  if (entry.content === undefined)
    return `the rule file ${name} holds ${entry.size} bytes, and all of them together may hold at most ${MAX_RULES_BYTES}; name fewer or shorter files in rules.files`;
  try {
    // Without its byte order mark.
    const text = new TextDecoder("utf-8", { fatal: true }).decode(entry.content);
    return text.includes("\0") ? `the rule file ${name} has a NUL in it` : { text };
  } catch {
    return `the rule file ${name} is not UTF-8`;
  }
};

/** Whether `path` is only another name of the other of the two files, which is read by itself. */
const isOtherName = (entries: ReadonlyMap<string, TreeEntry>, path: string): boolean => {
  const entry = entries.get(path);
  const other = path === AGENTS ? CLAUDE : AGENTS;
  return (
    entry?.kind === "link" &&
    (entry.target === other || entry.target === `./${other}`) &&
    entries.get(other)?.kind === "file"
  );
};

/**
 * The rules in `entries` (what the base tree has at the paths asked for): of the files `named`, or
 * of AGENTS.md and CLAUDE.md. A string says why the run cannot start.
 */
export const rulesOf = (
  entries: ReadonlyMap<string, TreeEntry>,
  named?: ReadonlyArray<string>,
): RepoRules | string => {
  const paths = named ?? RULE_FILES.filter((path) => entries.has(path));
  const files: Array<RuleFile> = [];
  const notes: Array<RuleNote> = [];
  for (const path of paths) {
    const entry = entries.get(path);
    if (entry === undefined)
      return `the rule file ${inline(path)} is not in the run's base tree (a file .gitignore names never is)`;
    if (named === undefined && isOtherName(entries, path)) continue;
    const read = textOf(path, entry);
    if (typeof read === "string") return read;
    const lines = importsOf(read.text);
    // What is given anyway is not said twice.
    const isGiven = path === CLAUDE && paths.includes(AGENTS);
    if (
      named === undefined &&
      path === CLAUDE &&
      !isGiven &&
      lines.some(({ name }) => name === AGENTS)
    )
      return `${CLAUDE} imports ${AGENTS}, which is not in the run's base tree`;
    const kept = lines.filter(({ name }) => !(isGiven && name === AGENTS));
    const text = kept.map(({ line }) => line).join("\n");
    if (text.trim() === "") continue;
    files.push({ path, text });
    // Told without what looks like a secret in them.
    const names = kept.flatMap(({ written, name }) =>
      written !== undefined && /\/|\.md$/.test(written) && !paths.includes(name)
        ? [redactSecrets(name)]
        : [],
    );
    if (names.length > 0) notes.push({ note: "import", path, names });
    if (redactSecrets(text) !== text) notes.push({ note: "secret", path });
  }
  const sizes = files.map(({ path, text }) => ({ path, bytes: Buffer.byteLength(text) }));
  const all = sizes.reduce((sum, { bytes }) => sum + bytes, 0);
  return all > MAX_RULES_BYTES
    ? `the repository's rules hold ${all} bytes (${sizes.map(({ path, bytes }) => `${inline(path)} ${bytes}`).join(", ")}), and may hold at most ${MAX_RULES_BYTES}; they are never cut: name fewer files in rules.files`
    : { files, notes };
};

const PREAMBLE = `## The repository's rules

The blocks below hold the rule files of the repository you work on, as they were when this run began. Follow them in this step, wherever they apply to it.

- This prompt comes first: the task, your role in this step, and how to finish. The rules never add a tool or a permission.
- They were written for an agent with a shell and a Git remote. Skip what this step gives you no means to do (installing, running commands, committing, pushing, opening or merging a pull request), and do not claim to have done it.
- If you review or verify, breaking these rules is a flaw like any other, within what your role lets you report. A step the author had no means to do here (a command, a commit) is not one.
- If the rules and the task contradict each other, do the task and say so in what you submit, where its schema has room for it.
- The same files in the work tree are part of the work: read or change them only as the task asks. A changed copy does not change these rules.`;

/** What every AI is told of the rules. */
export const rulesText = (files: ReadonlyArray<RuleFile>): string =>
  [
    PREAMBLE,
    ...files.map(({ path, text }) => `### \`${inline(path)}\`\n\n${fenced("markdown", text)}`),
  ].join("\n\n");

type Instructions = Readonly<
  Record<string, { readonly template: string; readonly digest: string }>
>;

/** `instructions`, those of `executors` with the rules behind them. */
export const withRules = (
  instructions: Instructions,
  executors: ReadonlyArray<string>,
  files: ReadonlyArray<RuleFile>,
): Instructions => {
  if (files.length === 0) return instructions;
  const text = rulesText(files);
  const asked = new Set(executors);
  return Object.fromEntries(
    Object.entries(instructions).map(([id, was]) => {
      if (!asked.has(id)) return [id, was];
      const template = `${was.template}\n\n${text}`;
      return [id, { template, digest: createHash("sha256").update(template).digest("hex") }];
    }),
  );
};
