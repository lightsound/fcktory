import { redactSecrets } from "../../sandbox/claude/secret-scan.ts";

/*
 * Credentials written out in a package manager's settings (docs/design/deps-store.md §15). Those of
 * the base commit go into the box that fetches, which needs none: only the public registry is asked.
 * Read line by line and not as TOML or INI, comments too, so that no reading of ours has to agree
 * with bun's: rather one too many than one too few. What only names a variable of the environment
 * holds nothing, and no box has that variable. A name right after a "/" is part of a path.
 */

const NAMED =
  /(?<![\w/-])(_authToken|_auth|_password|token|password)(?:\[\])?["']?[ \t]*=[ \t]*(.*)/gi;
const IN_URL = /\/\/([^\s/?#"'<>]*)@/g;
const NPM_TOKEN = /\bnpm_[A-Za-z0-9]{36}/;
const VARIABLE = { npmrc: /\$\{\w+\??\}/g, bunfig: /\$\{\w+\??\}|\$[A-Za-z_]\w*/g };
/** A TOML value from its start: a text on one line, or up to where the next thing may begin. */
const TOML_VALUE = /^(?:"((?:[^"\\]|\\.)*)"(?!")|'([^']*)'(?!')|([^\s,}]*))/;

/** TOML, and a name in quotes in an .npmrc, may spell letters by their numbers. */
export const spelledOut = (line: string): string =>
  line.replace(/\\(?:x([\da-fA-F]{2})|u([\da-fA-F]{4})|U(00[01][\da-fA-F]{5}))/g, (all, ...by) => {
    const code = Number.parseInt((by as ReadonlyArray<string>).slice(0, 3).join(""), 16);
    return code > 0x10_ffff ? all : String.fromCodePoint(code);
  });

/** Each as its line and what it is called, never what it is. `path`: which of the settings. */
export const credentialsIn = (path: string, text: string): ReadonlyArray<string> => {
  const kind = path === ".npmrc" ? "npmrc" : "bunfig";
  const isWritten = (value: string) => value.replace(VARIABLE[kind], "") !== "";
  const valueOf = (rest: string): string => {
    if (kind === "bunfig") {
      const [, double, single, bare] = TOML_VALUE.exec(rest)!;
      return double ?? single ?? bare!;
    }
    const value = rest.replace(/[;#].*$/, "").trim();
    return /^(["']).*\1$/.exec(value) === null ? value : value.slice(1, -1);
  };
  return text.split(/\r\n|[\r\n]/).flatMap((raw, at) => {
    const line = spelledOut(raw);
    const found = new Set<string>();
    // Each is looked for from the end of the last one's name: a line may hold several.
    NAMED.lastIndex = 0;
    for (let match = NAMED.exec(line); match !== null; match = NAMED.exec(line)) {
      const [all, name, rest] = match as unknown as readonly [string, string, string];
      if (isWritten(valueOf(rest))) found.add(name);
      NAMED.lastIndex = match.index + all.length - rest.length;
    }
    for (const [, user] of line.matchAll(IN_URL)) {
      if (user!.split(":").some(isWritten)) found.add("URL");
    }
    if (found.size === 0 && (NPM_TOKEN.test(line) || redactSecrets(line) !== line)) {
      found.add("secret");
    }
    return [...found].map((name) => `line ${at + 1}: ${name}`);
  });
};
