/*
 * What the in-box file tools take and give back (docs/design/m4-adapters.md §5): the pure
 * part of `fs_read`, `fs_list` and `fs_search`, and of `fs_write`, `fs_edit` and `fs_delete`
 * for a run whose work the files are. tools.ts does the reading and the writing. Both run in
 * the box beside mcp-bridge.ts, so they import nothing but Node and each other.
 */
import { isUtf8 } from "node:buffer";

/** About what one reply says at most, in UTF-8 bytes (some 8 to 10 thousand tokens). */
export const REPLY_BYTES = 32 * 1024;
const MAX_DEPTH = 16;
const MAX_QUERY = 1000;
/** The largest file read, and the largest an edit makes, in bytes. */
export const MAX_FILE = 4 * 2 ** 20;
/**
 * The most one call that writes may say, in characters of JSON: codex says it again on a line
 * of its own, and one over its reader's bound (codex/stream.ts) would end the run. In UTF-8
 * it is under MAX_FILE.
 */
export const MAX_ARGS = 2 ** 20;
/** The longest path written, in bytes: no tree gets too deep for the seal to walk (PATH_MAX). */
const MAX_WRITTEN_PATH = 800;
/** Characters of one matching line that are shown, the match among them. */
const SHOWN_LINE = 200;

const PATH = { type: "string", description: "Relative to the top of the work tree" };
const AFTER = { type: "string", description: "Go on after this path (from a reply that was cut)" };
const whole = (description: string, maximum?: number) => ({
  type: "integer",
  minimum: 1,
  ...(maximum === undefined ? {} : { maximum }),
  description,
});
const tool = (
  name: string,
  description: string,
  required: ReadonlyArray<string>,
  properties: Readonly<Record<string, object>>,
  annotations: Readonly<Record<string, boolean>> = { readOnlyHint: true },
) => ({
  name,
  description,
  inputSchema: { type: "object", properties, required, additionalProperties: false },
  annotations,
});

/** The tools that read, as MCP lists them. */
export const FILE_TOOLS = [
  tool("fs_read", "Reads a text file of the work tree.", ["path"], {
    path: PATH,
    line: whole("First line to read (default 1)"),
    column: whole("First character of that line (default 1)"),
    lines: whole("How many lines at most (default: as many as fit)"),
  }),
  tool("fs_list", "Lists a directory of the work tree; directories end with a slash.", [], {
    path: { ...PATH, description: `${PATH.description} (default: the top)` },
    depth: whole("How many levels to list (default 1)", MAX_DEPTH),
    after: AFTER,
  }),
  tool(
    "fs_search",
    "Finds the lines that contain a string (not a pattern) in the text files under a path.",
    ["query"],
    {
      query: { type: "string", minLength: 1, maxLength: MAX_QUERY },
      path: { ...PATH, description: "A file or directory (default: the whole work tree)" },
      ignoreCase: { type: "boolean" },
      after: AFTER,
    },
  ),
];

const WRITES = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

/** The tools that write. `oldText`, not `old`: `new` alone is no variable of JavaScript. */
export const WRITE_TOOLS = [
  tool(
    "fs_write",
    `Writes a whole text file: a new one, or in place of what the file held. Directories that are not there are made. One call takes at most ${MAX_ARGS} characters of JSON.`,
    ["path", "content"],
    { path: PATH, content: { type: "string", description: "All the file is to hold" } },
    WRITES,
  ),
  tool(
    "fs_edit",
    "Replaces a string (not a pattern) in one text file. Nothing is changed when it is not there, or is there more than once without `all`.",
    ["path", "oldText", "newText"],
    {
      path: PATH,
      oldText: {
        type: "string",
        minLength: 1,
        description: "What to replace, exactly as the file has it, line ends included",
      },
      newText: { type: "string", description: "What to put there" },
      all: { type: "boolean", description: "Replace each one (default false)" },
    },
    WRITES,
  ),
  tool("fs_delete", "Deletes one file, never a directory.", ["path"], { path: PATH }, WRITES),
];

/** The file tools of a run that may read its work tree, or `writable`, change it too. */
export const fileToolsOf = (writable: boolean) =>
  writable ? [...FILE_TOOLS, ...WRITE_TOOLS] : FILE_TOOLS;

type Segments = ReadonlyArray<string>;

/** The names of a path below the work tree's top; undefined for one that could leave it. */
export const pathSegments = (path: string): Segments | undefined => {
  if (path.startsWith("/") || path.includes("\0")) return undefined;
  const segments = path.split("/").filter((segment) => segment !== "" && segment !== ".");
  return segments.includes("..") ? undefined : segments;
};

type Call =
  | {
      readonly tool: "fs_read";
      readonly segments: Segments;
      readonly line: number;
      readonly column: number;
      readonly lines: number;
    }
  | {
      readonly tool: "fs_list";
      readonly segments: Segments;
      readonly depth: number;
      readonly after?: Segments;
    }
  | {
      readonly tool: "fs_search";
      readonly segments: Segments;
      readonly query: string;
      readonly ignoreCase: boolean;
      readonly after?: Segments;
    }
  | { readonly tool: "fs_write"; readonly segments: Segments; readonly content: string }
  | ({ readonly tool: "fs_edit"; readonly segments: Segments } & Edit)
  | { readonly tool: "fs_delete"; readonly segments: Segments };

interface Edit {
  readonly oldText: string;
  readonly newText: string;
  readonly all: boolean;
}

/** A call as asked for, what is wrong with it, or undefined when the tool is none of ours. */
export const parseCall = (
  name: string,
  given: unknown,
  writable = false,
): Call | { readonly problem: string } | undefined => {
  const declared = fileToolsOf(writable).find((candidate) => candidate.name === name);
  if (declared === undefined) return undefined;
  const args = given === undefined ? {} : given;
  if (typeof args !== "object" || args === null || Array.isArray(args))
    return { problem: "arguments must be an object" };
  const values = new Map<string, unknown>(Object.entries(args));
  for (const key of values.keys())
    if (!Object.hasOwn(declared.inputSchema.properties, key))
      return { problem: `unknown argument ${JSON.stringify(key.slice(0, 80))}` };
  const writes = WRITE_TOOLS.some((candidate) => candidate.name === name);
  if (writes && JSON.stringify(args).length > MAX_ARGS)
    return {
      problem: `too large: the arguments are over the limit of ${MAX_ARGS} characters as JSON`,
    };

  const problems: Array<string> = [];
  const path = (key: string, fallback?: string): Segments | undefined => {
    const value = values.get(key) ?? fallback;
    const segments = typeof value === "string" ? pathSegments(value) : undefined;
    // Else it would name another file than the one asked for, U+FFFD in its place.
    if (typeof value === "string" && !value.isWellFormed())
      problems.push(`${key} must be a string without half a character`);
    else if (segments === undefined)
      problems.push(`${key} must be a path inside the work tree, relative to its top, without ..`);
    return segments;
  };
  const integer = (key: string, fallback: number, most = Number.MAX_SAFE_INTEGER): number => {
    const value = values.has(key) ? values.get(key) : fallback;
    if (value === fallback) return fallback;
    if (Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= most)
      return value as number;
    problems.push(`${key} must be a whole number from 1${most === MAX_DEPTH ? ` to ${most}` : ""}`);
    return fallback;
  };
  const flag = (key: string): boolean => {
    const value = values.has(key) ? values.get(key) : false;
    if (typeof value !== "boolean") problems.push(`${key} must be true or false`);
    return value === true;
  };
  const text = (key: string): string => {
    const value = values.get(key);
    // Half a character has no UTF-8: another would be written in its place, unsaid.
    if (typeof value === "string" && value.isWellFormed()) return value;
    problems.push(`${key} must be a string without half a character`);
    return key;
  };
  // Undefined only with a problem noted, and then no call is given.
  const segments = path("path", declared.inputSchema.required.includes("path") ? undefined : "")!;
  // To the OS `a/` is no file, and pathSegments makes it `a`: a file by that name is not meant.
  if (writes && /\/\.?$/.test(String(values.get("path"))))
    problems.push("path must name a file: it ends as a directory's does");
  if (writes && Buffer.byteLength(String(values.get("path"))) > MAX_WRITTEN_PATH)
    problems.push(`path must be at most ${MAX_WRITTEN_PATH} bytes`);
  const after = values.has("after") ? { after: path("after")! } : {};
  let call: Call;
  if (name === "fs_read") {
    const [line, column] = [integer("line", 1), integer("column", 1)];
    call = { tool: name, segments, line, column, lines: integer("lines", Infinity) };
  } else if (name === "fs_list") {
    call = { tool: name, segments, depth: integer("depth", 1, MAX_DEPTH), ...after };
  } else if (name === "fs_write") {
    call = { tool: name, segments, content: text("content") };
  } else if (name === "fs_edit") {
    const [oldText, newText] = [text("oldText"), text("newText")];
    if (oldText === "") problems.push("oldText must not be empty");
    if (oldText === newText) problems.push("newText is the same as oldText");
    call = { tool: name, segments, oldText, newText, all: flag("all") };
  } else if (name === "fs_delete") {
    call = { tool: name, segments };
  } else {
    const query = values.get("query");
    if (typeof query !== "string" || !/^[^\r\n]+$/.test(query) || query.length > MAX_QUERY)
      problems.push(`query must be a string of 1 to ${MAX_QUERY} characters on one line`);
    call = {
      tool: "fs_search",
      segments,
      query: String(query),
      ignoreCase: flag("ignoreCase"),
      ...after,
    };
  }
  return problems.length > 0 ? { problem: problems.join("; ") } : call;
};

/** The order of a walk: name by name, a directory before what is in it. */
export const comparePaths = (a: Segments, b: Segments): number => {
  for (const [index, name] of a.entries()) {
    const other = b[index];
    if (other === undefined) return 1;
    if (name < other) return -1;
    if (name > other) return 1;
  }
  return a.length - b.length;
};

/**
 * What a walk that goes on after `after` does with a path: `visit` it, `enter` it only (it
 * was visited, but not all that is in it), or `skip` it with all that is in it.
 */
export const visitOf = (
  path: Segments,
  after: Segments | undefined,
): "visit" | "enter" | "skip" => {
  if (after === undefined || comparePaths(path, after) > 0) return "visit";
  return path.every((name, index) => name === after[index]) ? "enter" : "skip";
};

interface Place {
  readonly dev: bigint;
  readonly ino: bigint;
}

/** Whether two looks saw the same thing: an inode's number is its own on one device alone. */
export const samePlace = (a: Place, b: Place): boolean => a.dev === b.dev && a.ino === b.ino;

/** The text of a file; undefined when it is not UTF-8 text. */
export const textOf = (bytes: Buffer): string | undefined =>
  bytes.includes(0) || !isUtf8(bytes) ? undefined : bytes.toString();

/** A text with a string replaced in it, or why it is left as it is. */
export const replaceText = (
  text: string,
  { oldText, newText, all }: Edit,
): { readonly text: string; readonly count: number } | { readonly problem: string } => {
  const at = text.indexOf(oldText);
  if (at < 0)
    return { problem: "oldText is not in the file: read it again, spaces and line ends count" };
  if (!all && text.includes(oldText, at + 1))
    return {
      problem: "oldText is there more than once: give more of what is around it, or all: true",
    };
  // Not by replace: `$&` in the new text would stand for the old one.
  const parts = text.split(oldText);
  const count = parts.length - 1;
  // Before it is made: a short string there often can make a text of any size.
  const size =
    Buffer.byteLength(text) + count * (Buffer.byteLength(newText) - Buffer.byteLength(oldText));
  if (size > MAX_FILE)
    return { problem: `too large: it would hold ${size} bytes, over the limit of ${MAX_FILE}` };
  return { text: parts.join(newText), count };
};

/** A character as an escape that shows it is there. */
const escaped = (char: string) => `\\u{${char.codePointAt(0)!.toString(16)}}`;

/**
 * A name in a reply: quoted when it could pass for something else there, such as a match
 * (`12: …`), a link (`a -> b`) or an entry's size (`a (2 bytes)`).
 */
export const shownName = (name: string): string =>
  /[\p{Cc}\p{Cf}\u2028\u2029"]|: | ->| \(/u.test(name)
    ? JSON.stringify(name).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, escaped)
    : name;

/** The lines of a text, each with its newline; the last may have none. */
const linesOf = (text: string): ReadonlyArray<string> => text.match(/[^\n]*\n|[^\n]+/g) ?? [];

/** The longest start of `text` within `limit` UTF-8 bytes, no character halved. */
const headWithin = (text: string, limit: number): string => {
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(limit));
  return text.slice(0, read);
};

interface Cut {
  readonly text: string;
  /** The last line the text holds some of. */
  readonly last: number;
  readonly total: number;
  /** Where the next read starts, when lines are left. */
  readonly next?: { readonly line: number; readonly column: number };
}

/** The part of a file one reply holds: whole lines, but for one too long for any reply. */
export const cutLines = (
  text: string,
  from: { readonly line: number; readonly column: number; readonly lines: number },
): Cut => {
  const all = linesOf(text);
  const total = all.length;
  let left = REPLY_BYTES;
  let out = "";
  let line = from.line;
  while (line <= total && line - from.line < from.lines) {
    const column = line === from.line ? from.column : 1;
    // A column from outside may halve a character; codex reads no JSON with half of one.
    const rest = all[line - 1]!.slice(column - 1).toWellFormed();
    const size = Buffer.byteLength(rest);
    if (size > left) {
      if (out !== "") break;
      const part = headWithin(rest, left);
      return { text: part, last: line, total, next: { line, column: column + part.length } };
    }
    out += rest;
    left -= size;
    line += 1;
  }
  return {
    text: out,
    last: line - 1,
    total,
    ...(line <= total ? { next: { line, column: 1 } } : {}),
  };
};

/** A part of a line, with nothing in it but tabs that may start another or move back. */
const shownLine = (part: string): string => part.replace(/(?!\t)[\p{Cc}\u2028\u2029]/gu, escaped);

/**
 * The lines of a text that contain `query`, at most `most`, each cut around its match;
 * `more` is the next line that does, when one was left out.
 */
export const lineMatches = (
  text: string,
  query: string,
  ignoreCase: boolean,
  most: number,
): { readonly shown: ReadonlyArray<string>; readonly more?: number } => {
  // Not by toLowerCase: it can change a text's length, and the match's place with it.
  const folded = ignoreCase ? new RegExp(RegExp.escape(query), "iu") : undefined;
  const shown: Array<string> = [];
  for (const [index, full] of linesOf(text).entries()) {
    const line = full.replace(/\r?\n/, "");
    const at = folded === undefined ? line.indexOf(query) : line.search(folded);
    if (at < 0) continue;
    if (shown.length === most) return { shown, more: index + 1 };
    if (line.length <= SHOWN_LINE) {
      shown.push(`${index + 1}: ${shownLine(line)}`);
      continue;
    }
    const start = Math.max(0, at - SHOWN_LINE / 4);
    const end = start + SHOWN_LINE;
    const part = shownLine(line.slice(start, end).toWellFormed());
    const where = start === 0 ? `${index + 1}` : `${index + 1}:${start + 1}`;
    shown.push(`${where}: ${start === 0 ? "" : "…"}${part}${end < line.length ? "…" : ""}`);
  }
  return { shown };
};
