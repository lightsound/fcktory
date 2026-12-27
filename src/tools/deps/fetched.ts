import { spelledOut } from "./credentials.ts";

/*
 * Whether bun's store has every package a lockfile needs (docs/design/deps-store.md §13): bun
 * exits 0 without an optional one it could not get, so its own word is not taken for it.
 */

/** The lines of a bunfig.toml of which it is sure what they say: a table, or one plain value. */
const TABLE = /^[ \t]*\[[ \t]*([\w-]+(?:\.[\w-]+)*)[ \t]*\][ \t]*(?:#.*)?$/;
const ONE = String.raw`(?:"[^"\\]*"|'[^']*'|[\w.+:-]+)`;
const SETTING = new RegExp(
  String.raw`^[ \t]*([\w-]+(?:\.[\w-]+)*)[ \t]*=[ \t]*(${ONE}|\[[ \t]*(?:${ONE}[ \t]*(?:,[ \t]*${ONE}[ \t]*)*,?[ \t]*)?\])[ \t]*(?:#.*)?$`,
);
const NO_SETTING = /^[ \t]*(?:#.*)?$/;
/** Where peer may be set: bun takes a key and its "=" on one line alone, blanks between them. */
const SETS_PEER = /(?<![\w-])peer["']?[ \t]*=/;
/** A text of several lines: one that looks like a comment may be in it, or end it. */
const LONG_TEXT = /"""|'''/;

/**
 * Whether a repository's bunfig.toml, if any, leaves out what only peers ask for (§16), or
 * undefined where that is not sure: a line may set it, and not all are plain ones. No reader of
 * TOML of our own has to agree with bun's that way.
 */
export const omitsPeers = (bunfig: string | undefined): boolean | undefined => {
  const text = bunfig ?? "";
  const lines = text.split(/\r?\n/);
  const isComment = (line: string) => NO_SETTING.test(line) && !LONG_TEXT.test(text);
  if (!lines.some((line) => !isComment(line) && SETS_PEER.test(spelledOut(line)))) return false;
  let table = "";
  const said: Array<string> = [];
  for (const line of lines) {
    if (NO_SETTING.test(line)) continue;
    const header = TABLE.exec(line)?.[1];
    if (header !== undefined) {
      table = `${header}.`;
      continue;
    }
    const [, key, value] = SETTING.exec(line) ?? [];
    if (key === undefined) return undefined;
    const at = `${table}${key}`;
    if (at === "install.peer") said.push(value!);
    // A table is no word of yes or no.
    if (at.startsWith("install.peer.")) return undefined;
  }
  if (said.length === 0) return false;
  return said.length === 1 && /^(?:true|false)$/.test(said[0]!) ? said[0] === "false" : undefined;
};

/** A folder of bun 1.4's store: of a prerelease and of a build its name has a hash alone. */
const FOLDER = /^(.+)@(\d+\.\d+\.\d+)(-[0-9a-f]+)?(\+[0-9A-Fa-f]+)?@@@\d+$/;

const kindOf = (name: string, core: string, isPre: boolean, isBuild: boolean) =>
  `${name}@${core}${isPre ? "-" : ""}${isBuild ? "+" : ""}`;

/**
 * Those of `needed` with no folder among `folders` (each as "name@version@@@1", its scope before
 * it): of versions a folder's name does not tell apart, all are named where one has none.
 */
export const notFetched = (
  needed: ReadonlyArray<{ readonly name: string; readonly version: string }>,
  folders: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const have = new Map<string, number>();
  for (const folder of folders) {
    const [, name, core, pre, build] = FOLDER.exec(folder) ?? [];
    if (name === undefined) continue;
    const kind = kindOf(name, core!, pre !== undefined, build !== undefined);
    have.set(kind, (have.get(kind) ?? 0) + 1);
  }
  const need = new Map<string, Array<string>>();
  for (const { name, version } of needed) {
    const [plain, build] = version.split("+", 2);
    const cut = plain!.indexOf("-");
    const core = cut === -1 ? plain! : plain!.slice(0, cut);
    const kind = kindOf(name, core, cut !== -1, build !== undefined);
    need.set(kind, [...(need.get(kind) ?? []), `${name}@${version}`]);
  }
  return [...need]
    .filter(([kind, idents]) => (have.get(kind) ?? 0) < idents.length)
    .map(([, idents]) => idents.join(" or "));
};
