/*
 * The file tools of an AI box, run in the box by mcp-bridge.ts for a CLI that has no way of
 * its own to read or write (docs/design/m4-adapters.md §5). The OS sandbox bounds what the box can
 * reach; these narrow it to the work tree, for the box also holds the CLI's HOME (its login
 * and the capability).
 *
 * Node has no openat, so a path is walked with chdir, one real directory at a time: each is
 * looked at first, and where chdir arrived is compared with it. A working directory is held
 * by the kernel, not by its name, so whatever is renamed or linked meanwhile, a name opened
 * in it without following a link lies in the work tree. Everything is synchronous: the
 * process has one working directory.
 *
 * No file that is there is ever opened to write: a new one is written beside it and renamed
 * over its name. So a link put in its place meanwhile is replaced, never written through, and
 * a file is whole at each moment.
 */
import { randomUUID } from "node:crypto";
import {
  accessSync,
  type BigIntStats,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import {
  cutLines,
  FILE_TOOLS,
  lineMatches,
  MAX_FILE,
  parseCall,
  replaceText,
  REPLY_BYTES,
  samePlace,
  shownName,
  textOf,
  visitOf,
} from "./policy.ts";

const MAX_ENTRIES = 1000;
const MAX_MATCHES = 200;
const MAX_MATCHES_PER_FILE = 20;
/** How long one call may walk, well under codex's limit for a tool. */
const WALK_MS = 10_000;

type Segments = ReadonlyArray<string>;
type Call = Exclude<NonNullable<ReturnType<typeof parseCall>>, { readonly problem: string }>;
type ListCall = Extract<Call, { readonly tool: "fs_list" }>;
type SearchCall = Extract<Call, { readonly tool: "fs_search" }>;

/** An MCP tool's answer. */
interface Answer {
  readonly isError: boolean;
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
}

/** Why a path is not read or changed, in our words. */
class Refused extends Error {}

const answer = (isError: boolean, ...texts: ReadonlyArray<string>): Answer => ({
  isError,
  content: texts.filter((text) => text !== "").map((text) => ({ type: "text", text })),
});
const show = (path: Segments) => (path.length === 0 ? "." : shownName(path.join("/")));
const goOn = (args: object) => `; go on with ${JSON.stringify(args)}`;

const look = (name: string) => lstatSync(name, { bigint: true });

/** A regular file in the working directory, looked at but not opened. */
const lookAtFile = (name: string): BigIntStats => {
  const seen = look(name);
  if (seen.isSymbolicLink())
    throw new Refused(`a symlink to ${shownName(readlinkSync(name))}; links are not followed`);
  if (seen.isDirectory()) throw new Refused("a directory: use fs_list");
  // Before it is opened: opening a FIFO or a device can wait, or do something.
  if (!seen.isFile()) throw new Refused("not a regular file");
  return seen;
};

/** The bytes of a regular file in the working directory, never through a link of any kind. */
const readFile = (name: string): Buffer => {
  lookAtFile(name);
  const fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) throw new Refused("not a regular file");
    // The factory writes every file anew, so another name of it may lie outside.
    if (stat.nlink !== 1n) throw new Refused("a hard link: not read");
    if (stat.size > MAX_FILE)
      throw new Refused(`too large: ${stat.size} bytes, over the limit of ${MAX_FILE}`);
    const buffer = Buffer.alloc(Number(stat.size));
    let [length, read] = [0, 0];
    // Nothing is read when the buffer is full, or when the file ends sooner than it did.
    do {
      read = readSync(fd, buffer, length, buffer.length - length, null);
      length += read;
    } while (read > 0);
    return buffer.subarray(0, length);
  } finally {
    closeSync(fd);
  }
};

/** A file in the working directory that may be changed: another name of it may lie outside. */
const changeable = (name: string): BigIntStats => {
  const seen = lookAtFile(name);
  if (seen.nlink !== 1n) throw new Refused("a hard link: not changed");
  return seen;
};

const codeOf = (error: unknown): unknown => (error as { readonly code?: unknown }).code;

/** Puts a file in the working directory, whole or not at all; `seen` is the one it replaces. */
const putFile = (name: string, bytes: Buffer, seen: BigIntStats | undefined) => {
  const temporary = `.fck-${randomUUID()}`;
  // "wx": a new file or none, so a link planted there is not followed.
  const fd = openSync(temporary, "wx", 0o666);
  try {
    try {
      writeFileSync(fd, bytes);
      if (seen !== undefined) fchmodSync(fd, Number(seen.mode) & 0o777);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, name);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
};

const canEnter = (name: string): boolean => {
  try {
    accessSync(name, constants.R_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const UNREADABLE = " (unreadable)";

/** An entry as a line of a list, looked at in the working directory. */
const describe = (path: Segments, name: string, stat: BigIntStats): string => {
  const shown = show(path);
  if (stat.isDirectory()) return `${shown}/${canEnter(name) ? "" : UNREADABLE}`;
  if (stat.isSymbolicLink()) return `${shown} -> ${shownName(readlinkSync(name))}`;
  return `${shown} (${stat.isFile() ? `${stat.size} bytes` : "special"})`;
};

/** Makes a directory in the working directory, unless something has its name (a link too). */
const makeDirectory = (name: string) => {
  try {
    mkdirSync(name);
  } catch (error) {
    if (codeOf(error) !== "EEXIST") throw error;
  }
};

/**
 * The file tools of a work tree: a call's answer, or undefined for another tool. Those that
 * write are there only when it is `writable`.
 */
export const fileTools = (
  workTree: string,
  options: { readonly now?: () => number; readonly writable?: boolean } = {},
) => {
  const now = options.now ?? Date.now;
  // The walk moves the working directory, so a relative name would soon mean another place.
  const root = resolve(workTree);
  const top = statSync(root, { bigint: true });

  /** Makes a directory of the work tree the working directory; `make` makes what is not there. */
  const enter = (path: Segments, make = false) => {
    const arrive = (name: string, expected: BigIntStats) => {
      process.chdir(name);
      if (!samePlace(statSync(".", { bigint: true }), expected))
        throw new Refused("it changed while it was read; try again");
    };
    arrive(root, top);
    for (const name of path) {
      if (make) makeDirectory(name);
      const seen = look(name);
      if (seen.isSymbolicLink()) throw new Refused("it leads through a symlink: not followed");
      if (!seen.isDirectory()) throw new Refused("not a directory");
      arrive(name, seen);
    }
  };

  interface Entry {
    readonly path: Segments;
    readonly name: string;
    readonly stat: BigIntStats;
  }

  /**
   * What lies under a directory, in the order of `comparePaths`, going on after `after`.
   * At each entry given out, the working directory is the one that holds it. `missed` hears
   * of each one it could not look at, or not walk to its end.
   */
  function* walk(
    base: Segments,
    depth: number,
    after: Segments | undefined,
    missed: (path: Segments) => void,
  ): Generator<Entry, void> {
    enter(base);
    let here = true;
    for (const name of readdirSync(".").toSorted()) {
      const path = [...base, name];
      const visit = visitOf(path, after);
      if (visit === "skip") continue;
      if (!here) enter(base);
      here = true;
      let stat: BigIntStats;
      try {
        stat = look(name);
      } catch {
        missed(path); // Gone meanwhile, or a name that is not UTF-8.
        continue;
      }
      if (visit === "visit") yield { path, name, stat };
      if (!stat.isDirectory() || depth <= 1) continue;
      here = false;
      try {
        yield* walk(path, depth - 1, after, missed);
      } catch {
        missed(path); // Unreadable, or replaced meanwhile: the rest is still walked.
      }
    }
  }

  /** Walks until `take` has had enough or the time is up: the last path taken, if cut. */
  const takeFrom = (
    entries: Iterable<Entry>,
    full: () => boolean,
    take: (entry: Entry) => void,
  ): Segments | undefined => {
    const deadline = now() + WALK_MS;
    let last: Segments | undefined;
    for (const entry of entries) {
      // At least one is taken, so that going on gets further.
      if (last !== undefined && (full() || now() > deadline)) return last;
      take(entry);
      last = entry.path;
    }
    return undefined;
  };

  const list = ({ segments, depth, after }: ListCall): Answer => {
    const lines: Array<string> = [];
    let [size, unlisted] = [0, 0];
    const cut = takeFrom(
      walk(segments, depth, after, (path) => {
        if (lines.at(-1) !== `${show(path)}/${UNREADABLE}`) unlisted += 1;
      }),
      () => lines.length >= MAX_ENTRIES || size >= REPLY_BYTES,
      ({ path, name, stat }) => {
        const line = describe(path, name, stat);
        lines.push(line);
        size += Buffer.byteLength(line) + 1;
      },
    );
    const path = segments.join("/") || ".";
    const next = cut === undefined ? "" : goOn({ path, depth, after: cut.join("/") });
    const lost =
      unlisted === 0 ? "" : `; not listed: ${unlisted} (unreadable or changed meanwhile)`;
    return answer(
      false,
      `${show(segments)}: ${lines.length} entries${lost}${next}`,
      lines.join("\n"),
    );
  };

  /** The entries to search: the one file asked for, or all under a directory. */
  function* under(
    path: Segments,
    after: Segments | undefined,
    missed: () => void,
  ): Generator<Entry, void> {
    const name = path.at(-1);
    if (name !== undefined) {
      enter(path.slice(0, -1));
      const stat = look(name);
      if (stat.isFile()) return yield { path, name, stat };
    }
    yield* walk(path, Infinity, after, missed);
  }

  const search = ({ segments, query, ignoreCase, after }: SearchCall): Answer => {
    const lines: Array<string> = [];
    let [size, matches, files, unread] = [0, 0, 0, 0];
    const cut = takeFrom(
      under(segments, after, () => {
        unread += 1;
      }),
      () => matches >= MAX_MATCHES || size >= REPLY_BYTES,
      ({ path, name, stat }) => {
        if (!stat.isFile()) return;
        let text: string | undefined;
        try {
          text = textOf(readFile(name));
        } catch {
          // Counted below.
        }
        if (text === undefined) {
          unread += 1;
          return;
        }
        const { shown, more } = lineMatches(text, query, ignoreCase, MAX_MATCHES_PER_FILE);
        if (shown.length === 0) return;
        files += 1;
        matches += shown.length;
        const rest =
          more === undefined
            ? ""
            : ` (more in this file: go on with fs_read ${JSON.stringify({ path: path.join("/"), line: more })})`;
        const found = [`${show(path)}${rest}`, ...shown].join("\n");
        lines.push(found);
        size += Buffer.byteLength(found) + 1;
      },
    );
    const path = segments.join("/") || ".";
    const head = [
      matches === 0 ? "no match" : `${matches} matches in ${files} files`,
      unread === 0 ? "" : `; not searched: ${unread} (binary, too large or unreadable)`,
      cut === undefined ? "" : goOn({ query, path, ignoreCase, after: cut.join("/") }),
    ];
    return answer(false, head.join(""), lines.join("\n"));
  };

  /** Goes to the directory of a file: its name there. */
  const enterParent = (path: Segments, make = false): string => {
    const name = path.at(-1);
    if (name === undefined) throw new Refused("a directory: use fs_list");
    enter(path.slice(0, -1), make);
    return name;
  };

  const readText = (name: string): string => {
    const bytes = readFile(name);
    const text = textOf(bytes);
    if (text === undefined) throw new Refused(`a binary file of ${bytes.length} bytes`);
    return text;
  };

  const read = (call: Extract<Call, { readonly tool: "fs_read" }>): Answer => {
    const text = readText(enterParent(call.segments));
    const { text: part, last, total, next } = cutLines(text, call);
    if (total === 0 && call.line === 1)
      return answer(false, `${show(call.segments)}: an empty file`);
    if (call.line > total)
      throw new Refused(`line ${call.line} is past the end: the file has ${total} lines`);
    const more = next === undefined ? "" : goOn({ path: call.segments.join("/"), ...next });
    return answer(
      false,
      `${show(call.segments)}: lines ${call.line}-${last} of ${total}${more}`,
      part,
    );
  };

  const write = ({ segments, content }: Extract<Call, { readonly tool: "fs_write" }>): Answer => {
    const name = enterParent(segments, true);
    let seen: BigIntStats | undefined;
    try {
      seen = changeable(name);
    } catch (error) {
      if (codeOf(error) !== "ENOENT") throw error;
    }
    const bytes = Buffer.from(content);
    putFile(name, bytes, seen);
    const did = `${seen === undefined ? "created" : "replaced"}, ${bytes.length} bytes`;
    const was = seen === undefined ? "" : ` (before: ${seen.size} bytes)`;
    return answer(false, `${show(segments)}: ${did}${was}`);
  };

  const edit = (call: Extract<Call, { readonly tool: "fs_edit" }>): Answer => {
    const name = enterParent(call.segments);
    const seen = changeable(name);
    const edited = replaceText(readText(name), call);
    if ("problem" in edited) throw new Refused(edited.problem);
    const bytes = Buffer.from(edited.text);
    putFile(name, bytes, seen);
    return answer(
      false,
      `${show(call.segments)}: ${edited.count} replaced, now ${bytes.length} bytes`,
    );
  };

  const remove = ({ segments }: Extract<Call, { readonly tool: "fs_delete" }>): Answer => {
    const name = enterParent(segments);
    const { size } = changeable(name);
    unlinkSync(name);
    return answer(false, `${show(segments)}: deleted (${size} bytes)`);
  };

  const run = (call: Call): Answer => {
    switch (call.tool) {
      case "fs_read":
        return read(call);
      case "fs_list":
        return list(call);
      case "fs_search":
        return search(call);
      case "fs_write":
        return write(call);
      case "fs_edit":
        return edit(call);
      case "fs_delete":
        return remove(call);
    }
  };

  return (tool: string, args: unknown): Answer | undefined => {
    const call = parseCall(tool, args, options.writable);
    if (call === undefined) return undefined;
    if ("problem" in call) return answer(true, call.problem);
    try {
      return run(call);
    } catch (error) {
      const code = codeOf(error);
      const reads = FILE_TOOLS.some(({ name }) => name === call.tool);
      const why =
        error instanceof Refused
          ? error.message
          : code === "ENOENT"
            ? "no such file or directory"
            : `cannot be ${reads ? "read" : "written"} (${typeof code === "string" ? code : "error"})`;
      return answer(true, `${show(call.segments)}: ${why}`);
    }
  };
};
