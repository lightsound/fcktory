import type { BoxExit } from "../types.ts";

/*
 * Why a CLI ended by itself, for the log (docs/design/m2-contract.md §2). What it printed may hold
 * a secret nobody here knows, or the box's files, so none of it is quoted: only names out of the
 * lists below leave this file, for what its last words are known to mean. No AI is told. Pure.
 */

const KEPT = 16 * 1024;
/** So many names at the most, the last ones. */
const NAMED = 3;

export const initialTail = "";
/** The end of what was printed, with `more`. */
export const keepTail = (tail: string, more: string): string => (tail + more).slice(-KEPT);

const CODES = [
  "EACCES",
  "EADDRINUSE",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "EEXIST",
  "EISDIR",
  "ELOOP",
  "EMFILE",
  "ENAMETOOLONG",
  "ENOENT",
  "ENOMEM",
  "ENOSPC",
  "ENOTDIR",
  "ENOTFOUND",
  "EPERM",
  "EPIPE",
  "EROFS",
  "ETIMEDOUT",
];
const CALLS = [
  "access",
  "chmod",
  "connect",
  "listen",
  "lstat",
  "mkdir",
  "open",
  "read",
  "realpath",
  "rename",
  "rmdir",
  "scandir",
  "spawn",
  "stat",
  "symlink",
  "unlink",
  "write",
];
/** What a CLI, its runtime or a shell says in words of its own, and the name of it here. */
const PHRASES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:unknown|unexpected|unrecognized) (?:option|argument|flag)/i, "unknown option"],
  [/\binvalid value\b/i, "invalid option value"],
  [/\bcannot find module\b/i, "module not found"],
  [/\bheap out of memory\b/i, "heap out of memory"],
  [/\bpanicked at\b/, "panicked"],
  [/: permission denied$/im, "EACCES"],
  [/: operation not permitted$/im, "EPERM"],
  [/: no such file or directory$/im, "ENOENT"],
];
/** Node's own form: the code, what it means, and the call. */
const THROWN = new RegExp(`\\b(${CODES.join("|")})\\b(?:: [a-z ]{1,60}, (${CALLS.join("|")})\\b)?`);

const all = (rule: RegExp) => new RegExp(rule.source, `g${rule.flags}`);

export const lastWords = ({ code, signal, reason }: BoxExit, tail: string): string => {
  const how = signal === null ? `exit code ${code ?? "unknown"}` : `signal ${signal}`;
  const ended = reason === "oom" ? `${how} (out of memory)` : how;
  const found = [
    ...[...tail.matchAll(all(THROWN))].map(({ index, 1: name, 2: call }) => ({
      index,
      name: call === undefined ? name! : `${name} (${call})`,
    })),
    ...PHRASES.flatMap(([rule, name]) =>
      [...tail.matchAll(all(rule))].map(({ index }) => ({ index, name })),
    ),
  ].toSorted((a, b) => b.index - a.index);
  const names = [...new Set(found.map(({ name }) => name))].slice(0, NAMED).toReversed();
  return names.length === 0 ? ended : `${ended}; stderr names: ${names.join(", ")}`;
};
