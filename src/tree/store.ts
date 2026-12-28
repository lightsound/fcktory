import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Context, Data, Effect, Layer, Result } from "effect";
import { isRefRunId } from "../engine/run-id.ts";
import { EMPTY_TREE, gitCommand, isTreeSha, nestedGitEntries, newGitlinks } from "./git-args.ts";

/** The empty tree: the base for importing a directory that has no history yet. */
export { EMPTY_TREE };

export class TreeError extends Data.TaggedError("TreeError")<{
  readonly kind:
    | "BadRef"
    | "BadTree"
    | "NotEmpty"
    | "NestedRepository"
    | "SpecialFile"
    | "GitFailed"
    /** More entries, bytes or time than the store's limits allow (audit 3a-1 N3). */
    | "OverLimit";
  readonly message: string;
}> {}

/**
 * Trees in and out of work trees (docs/design/m2-sandbox.md §8), shared by the
 * AI executor and the tool runner: what a box starts from and what it sealed.
 */
export class TreeStore extends Context.Service<
  TreeStore,
  {
    readonly pin: (refName: string, treeSha: string) => Effect.Effect<void, TreeError>;
    /** Checks `tree` out into `dir`, which must be missing or empty. */
    readonly materialize: (tree: string, dir: string) => Effect.Effect<void, TreeError>;
    /**
     * The tree of `dir` as a change of `base`: starts from `base`'s index, so a
     * `.gitignore` the box wrote never drops a tracked file; untracked files it
     * ignores stay out. Call only once the box writing `dir` has stopped.
     */
    readonly snapshot: (dir: string, base: string) => Effect.Effect<string, TreeError>;
    /**
     * `tree` with `text` as its plain file `path`, or with nothing there (null), whatever was
     * there, a link or a folder too: made in the object store, so no work tree is written and no link followed.
     */
    readonly withFile: (
      tree: string,
      path: string,
      text: string | null,
    ) => Effect.Effect<string, TreeError>;
  }
>()("fcktory/tree/TreeStore") {}

/** One file entry changed between two trees (with rename detection, binary/UTF-8/symlink flags, and size/line counts). */
export interface TreeChange {
  readonly status: "added" | "modified" | "deleted" | "renamed" | "type_changed";
  readonly path: string;
  readonly oldPath?: string | undefined;
  readonly matchPath?: string | undefined;
  readonly oldMatchPath?: string | undefined;
  readonly oldBlob?: string | undefined;
  readonly newBlob?: string | undefined;
  readonly addedLines?: number | undefined;
  readonly deletedLines?: number | undefined;
  readonly binary: boolean;
  readonly byteSize?: number | undefined;
  readonly nonUtf8Path?: boolean | undefined;
  readonly replacedWithNonFile?: boolean | undefined;
  readonly symlink?: boolean | undefined;
}

/** What a path is in a tree; one that is not there is none of these. */
export type TreeEntry =
  /** `content`: none in a file past the limit. */
  | { readonly kind: "file"; readonly size: number; readonly content?: Buffer }
  | { readonly kind: "link"; readonly target: string }
  /** A folder, a submodule, or a link whose target is past the limit. */
  | { readonly kind: "other" };

/** What a sealed tree changed, read from the same object store (the secret scan's input). */
export class TreeDiff extends Context.Service<
  TreeDiff,
  {
    /**
     * The files `tree` adds or changes against `base`, read from the store (a symlink as
     * its target), as latin1 text so every ASCII run (a token) survives whatever the
     * bytes around it: what the secret scan reads. More than `maxBytes` fails.
     */
    readonly changedFiles: (
      base: string,
      tree: string,
      maxBytes: number,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly path: string; readonly content: string }>,
      TreeError
    >;
    /**
     * The text of each of `paths` that is a file of `tree`, as UTF-8, from the store alone: a
     * symlink or a directory is none. One over `maxBytes.each` is left out, and so is any there
     * is no room for in `maxBytes.all`, in the order of their paths.
     */
    readonly filesAt: (
      tree: string,
      paths: ReadonlyArray<string>,
      maxBytes: { readonly each: number; readonly all: number },
    ) => Effect.Effect<ReadonlyMap<string, string>, TreeError>;
    /**
     * What each of `paths` is in `tree`, from the store alone. Unlike `filesAt` it says why a
     * path has no text: one that is missing here is not in the tree, letter for letter.
     */
    readonly entriesAt: (
      tree: string,
      paths: ReadonlyArray<string>,
      maxBytesEach: number,
    ) => Effect.Effect<ReadonlyMap<string, TreeEntry>, TreeError>;
    /** Every path in `tree` but its folders', from the store alone: no disk folded two names into one. */
    readonly pathsOf: (tree: string) => Effect.Effect<ReadonlyArray<string>, TreeError>;
    /** The paths `tree` deletes from `base` (for the protected paths; audit 3a-4 N3). */
    readonly deletedPaths: (
      base: string,
      tree: string,
    ) => Effect.Effect<ReadonlyArray<string>, TreeError>;
    /** File-level changes from `fromTree` to `toTree` with `-M` rename detection and line counts. */
    readonly treeChanges: (
      fromTree: string,
      toTree: string,
    ) => Effect.Effect<ReadonlyArray<TreeChange>, TreeError>;
    /**
     * Reads UTF-8 blob texts for `shas`; entries larger than `maxBytesPerBlob` return `null`.
     */
    readonly readBlobs: (
      shas: ReadonlyArray<string>,
      maxBytesPerBlob: number,
    ) => Effect.Effect<ReadonlyMap<string, string | null>, TreeError>;
    /** Unified diff from `fromTree` to `toTree`, streamed with bounded memory up to `maxBytes`. */
    readonly unifiedDiff: (
      fromTree: string,
      toTree: string,
      maxBytes: number,
    ) => Effect.Effect<{ readonly bytes: Buffer; readonly truncated: boolean }, TreeError>;
  }
>()("fcktory/tree/TreeDiff") {}

interface TreeStoreOptions {
  /** fcktory's bare object store; created on first use. */
  readonly gitDir: string;
  /** Where throwaway indexes go. */
  readonly scratch: string;
  /**
   * Run on a work tree before reading it. On Linux the box (another UID) owns
   * what it wrote; this gives the shared group read access again as that UID.
   */
  readonly openForReading?: (dir: string) => Effect.Effect<void, TreeError>;
  /** Make checked-out files group-writable, for a box of another UID in the group. */
  readonly groupWritable?: boolean;
  /** How long one git call may run before it is killed (default two minutes). */
  readonly gitTimeoutMs?: number;
  /**
   * What one snapshot takes at most (audit 3a-1 N3): entries below the work tree, bytes
   * of its files and symlinks, and time. Past one, it fails OverLimit.
   */
  readonly snapshotLimits?: {
    readonly maxEntries: number;
    readonly maxBytes: number;
    readonly maxMs: number;
  };
}

const SNAPSHOT_LIMITS = { maxEntries: 100_000, maxBytes: 2 ** 30, maxMs: 300_000 } as const;

/** The most a git call may print (a long ls-tree, a batch of blobs). */
const MAX_GIT_OUTPUT = 2 ** 31 - 1;

const failure = (kind: TreeError["kind"], message: string) => new TreeError({ kind, message });

/**
 * One git call, killed after `timeoutMs`. Where git reads a box's work tree
 * (`readsWorkTree`), its words stay out of the error: they can quote paths and
 * file contents from wherever the tree points (audit 3a-1 R2-B1).
 */
const gitBytes = (
  place: Parameters<typeof gitCommand>[0],
  args: ReadonlyArray<string>,
  timeoutMs: number,
  readsWorkTree = false,
  input?: string,
) =>
  Effect.callback<Buffer, TreeError>((resume) => {
    const command = gitCommand(place, args);
    const child = execFile(
      "git",
      [...command.args],
      {
        env: command.env,
        encoding: "buffer",
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: MAX_GIT_OUTPUT,
      },
      (error, stdout, stderr) => {
        if (error === null) return resume(Effect.succeed(stdout));
        const why = error.killed
          ? `stopped after ${timeoutMs} ms`
          : readsWorkTree
            ? `exit ${String(error.code)}`
            : stderr.toString("utf8").trim() || error.message;
        resume(Effect.fail(failure("GitFailed", `git ${args[0]}: ${why}`)));
      },
    );
    // git may exit before it reads its input (a failure); that write's EPIPE is no error.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input ?? "");
    // An interrupted call (the snapshot's time limit) kills its git.
    return Effect.sync(() => child.kill("SIGKILL"));
  });

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const splitNulBuffers = (buffer: Buffer): ReadonlyArray<Buffer> => {
  const parts: Array<Buffer> = [];
  let start = 0;
  for (let at = 0; at < buffer.length; at += 1) {
    if (buffer[at] === 0) {
      parts.push(buffer.subarray(start, at));
      start = at + 1;
    }
  }
  if (start < buffer.length) parts.push(buffer.subarray(start));
  return parts;
};

const decodePathBuffer = (
  raw: Buffer,
): {
  readonly path: string;
  readonly matchPath?: string | undefined;
  readonly nonUtf8: boolean;
  readonly key: string;
} => {
  const key = raw.toString("hex");
  try {
    return { path: STRICT_UTF8.decode(raw), nonUtf8: false, key };
  } catch {
    const rawUtf8 = raw.toString("utf8");
    return { path: `${rawUtf8} [hex:${key}]`, matchPath: rawUtf8, nonUtf8: true, key };
  }
};

/**
 * Streams a git call's stdout up to `maxBytes + 1` bytes, then terminates the child so
 * arbitrarily large diffs never exceed bounded memory (audit N2).
 */
const gitBytesBounded = (
  place: Parameters<typeof gitCommand>[0],
  args: ReadonlyArray<string>,
  timeoutMs: number,
  maxBytes: number,
) =>
  Effect.callback<{ readonly bytes: Buffer; readonly truncated: boolean }, TreeError>((resume) => {
    const command = gitCommand(place, args);
    const child = spawn("git", [...command.args], {
      env: command.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: Array<Buffer> = [];
    const stderrChunks: Array<Buffer> = [];
    let buffered = 0;
    let stderrBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const finish = (
      effect: Effect.Effect<{ readonly bytes: Buffer; readonly truncated: boolean }, TreeError>,
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resume(effect);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return;
      const room = maxBytes - buffered;
      if (chunk.length <= room) {
        chunks.push(chunk);
        buffered += chunk.length;
      } else {
        if (room > 0) chunks.push(chunk.subarray(0, room));
        buffered = maxBytes;
        truncated = true;
        child.kill("SIGKILL");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= 16_384) return;
      const take = chunk.subarray(0, 16_384 - stderrBytes);
      stderrChunks.push(take);
      stderrBytes += take.length;
    });
    child.on("error", (error) => {
      finish(Effect.fail(failure("GitFailed", `git ${args[0]}: ${error.message}`)));
    });
    child.on("close", (code) => {
      if (truncated) {
        finish(Effect.succeed({ bytes: Buffer.concat(chunks), truncated: true }));
        return;
      }
      if (timedOut) {
        finish(Effect.fail(failure("GitFailed", `git ${args[0]}: stopped after ${timeoutMs} ms`)));
        return;
      }
      if (code === 0) {
        finish(Effect.succeed({ bytes: Buffer.concat(chunks), truncated: false }));
        return;
      }
      const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
      finish(
        Effect.fail(
          failure("GitFailed", `git ${args[0]}: ${stderrText || `exit ${String(code)}`}`),
        ),
      );
    });
    return Effect.sync(() => {
      clearTimeout(timer);
      child.kill("SIGKILL");
    });
  });

/** One git call whose output is object names or listings (read-tree, add and checkout-index print nothing). */
const git = (
  place: Parameters<typeof gitCommand>[0],
  args: ReadonlyArray<string>,
  timeoutMs: number,
  readsWorkTree = false,
  input?: string,
) =>
  Effect.map(gitBytes(place, args, timeoutMs, readsWorkTree, input), (out) => out.toString("utf8"));

class Over extends Error {}

/**
 * Every entry below `dir`, relative and `/`-separated, without following symlinks. With
 * `limits`, more entries, or more bytes of files and symlinks, than allowed throw Over.
 */
const walkTree = (
  dir: string,
  limits?: {
    readonly maxEntries: number;
    readonly maxBytes: number;
    readonly maxMs: number;
    /** Date.now() past which the walk stops (audit 3a-4 B6: a sync walk no timer stops). */
    readonly deadline: number;
  },
): ReadonlyArray<{ readonly path: string; readonly plain: boolean }> => {
  const entries: Array<{ readonly path: string; readonly plain: boolean }> = [];
  let bytes = 0;
  /** Audit 3a-4 B5, R2-N1: a path longer than the system can name is the box's doing. */
  const named = <A>(call: () => A): A => {
    try {
      return call();
    } catch (error) {
      if (limits !== undefined && (error as { code?: string }).code === "ENAMETOOLONG") {
        throw new Over("a path in the work tree is longer than the system allows");
      }
      throw error;
    }
  };
  const read = (prefix: string) =>
    named(() => readdirSync(join(dir, prefix), { withFileTypes: true }));
  const walk = (prefix: string) => {
    for (const entry of read(prefix)) {
      const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const plain = entry.isFile() || entry.isDirectory() || entry.isSymbolicLink();
      entries.push({ path, plain });
      if (limits !== undefined) {
        if (entries.length > limits.maxEntries) {
          throw new Over(`more than ${limits.maxEntries} entries in the work tree`);
        }
        if (entry.isFile() || entry.isSymbolicLink())
          bytes += named(() => lstatSync(join(dir, path))).size;
        if (bytes > limits.maxBytes) {
          throw new Over(`more than ${limits.maxBytes} bytes in the work tree`);
        }
        if (Date.now() > limits.deadline) {
          throw new Over(`the snapshot took longer than ${limits.maxMs} ms`);
        }
      }
      if (entry.isDirectory()) walk(path);
    }
  };
  walk("");
  return entries;
};

const listTree = (dir: string): ReadonlyArray<string> => walkTree(dir).map(({ path }) => path);

/** g+rw on every file and g+rwx on every directory below `dir`, symlinks untouched. */
const shareWithGroup = (dir: string) => {
  for (const relative of listTree(dir)) {
    const path = join(dir, relative);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) continue;
    // g+rwX: directories and what the owner may run get the group's x too.
    const group = stat.isDirectory() ? 0o2070 : (stat.mode & 0o100) !== 0 ? 0o070 : 0o060;
    chmodSync(path, (stat.mode & 0o7777) | group);
  }
};

/** TreeStore and TreeDiff over one object store. */
export const treeStoreLayer = (options: TreeStoreOptions) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const { gitDir } = options;
      const timeoutMs = options.gitTimeoutMs ?? 120_000;
      const ready = yield* Effect.result(
        git({ gitDir }, ["rev-parse", "--is-bare-repository", "--show-object-format"], timeoutMs),
      );
      if (Result.isFailure(ready) || ready.success.trim() !== "true\nsha1") {
        yield* git(
          { gitDir },
          ["init", "--bare", "--quiet", "--object-format=sha1", gitDir],
          timeoutMs,
        );
      }
      /** A fresh index file for one call, removed afterwards whatever happens. */
      const withIndex = <A>(use: (index: string) => Effect.Effect<A, TreeError>) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            mkdirSync(options.scratch, { recursive: true });
            return join(options.scratch, `index-${randomBytes(8).toString("hex")}`);
          }),
          use,
          (index) => Effect.sync(() => rmSync(index, { force: true })),
        );
      const checkTree = (tree: string) =>
        isTreeSha(tree) ? Effect.void : Effect.fail(failure("BadTree", `not a tree name: ${tree}`));

      // Pins are immutable: a retry may confirm the same tree, never move the ref.
      const pin = (refName: string, treeSha: string) =>
        Effect.gen(function* () {
          const match = /^refs\/fcktory\/pins\/([^/]+)\/([1-9][0-9]*)$/.exec(refName);
          if (!match || !isRefRunId(match[1]!) || !Number.isSafeInteger(Number(match[2]))) {
            return yield* failure("BadRef", "invalid pin ref");
          }
          yield* checkTree(treeSha);
          // Git knows the empty tree even in a fresh store, but a ref needs the object on disk.
          if (treeSha === EMPTY_TREE) yield* git({ gitDir }, ["mktree"], timeoutMs);
          const type = yield* git({ gitDir }, ["cat-file", "-t", treeSha], timeoutMs);
          if (type.trim() !== "tree") return yield* failure("BadTree", "pin target is not a tree");
          yield* git(
            { gitDir },
            ["update-ref", "--no-deref", refName, treeSha, ""],
            timeoutMs,
          ).pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                const existing = yield* git(
                  { gitDir },
                  ["for-each-ref", "--format=%(refname)%00%(symref)%00%(objectname)", refName],
                  timeoutMs,
                ).pipe(Effect.mapError(() => error));
                // Compare the full direct ref, never the object reached through a symref.
                if (existing !== `${refName}\0\0${treeSha}\n`) return yield* error;
              }),
            ),
          );
        });

      const materialize = (tree: string, dir: string) =>
        Effect.gen(function* () {
          yield* checkTree(tree);
          const empty = yield* Effect.sync(() => {
            mkdirSync(dir, { recursive: true });
            return readdirSync(dir).length === 0;
          });
          if (!empty) return yield* Effect.fail(failure("NotEmpty", `${dir} is not empty`));
          yield* withIndex((index) =>
            Effect.gen(function* () {
              yield* git({ gitDir, index }, ["read-tree", tree], timeoutMs);
              yield* git(
                { gitDir, index, workTree: dir },
                ["checkout-index", "--all", "--force"],
                timeoutMs,
              );
            }),
          );
          if (options.groupWritable === true) {
            yield* Effect.sync(() => {
              chmodSync(dir, (lstatSync(dir).mode & 0o7777) | 0o2070);
              shareWithGroup(dir);
            });
          }
        });

      const limits = options.snapshotLimits ?? SNAPSHOT_LIMITS;
      const snapshot = (dir: string, base: string) =>
        Effect.gen(function* () {
          yield* checkTree(base);
          const deadline = Date.now() + limits.maxMs;
          if (options.openForReading !== undefined) yield* options.openForReading(dir);
          const entries = yield* Effect.try({
            try: () => walkTree(dir, { ...limits, deadline }),
            catch: (cause) =>
              cause instanceof Over
                ? failure("OverLimit", cause.message)
                : failure("GitFailed", `cannot read ${dir}: ${String(cause)}`),
          });
          // A FIFO (even named .gitignore), socket or device would hang or confuse git (R2-B3).
          const special = entries.filter(({ plain }) => !plain).map(({ path }) => path);
          if (special.length > 0) {
            return yield* Effect.fail(
              failure("SpecialFile", `not a file, directory or symlink: ${special.join(", ")}`),
            );
          }
          const planted = nestedGitEntries(entries.map(({ path }) => path));
          if (planted.length > 0) {
            return yield* Effect.fail(
              failure(
                "NestedRepository",
                `repositories inside the work tree: ${planted.join(", ")}`,
              ),
            );
          }
          const tree = yield* withIndex((index) =>
            Effect.gen(function* () {
              yield* git({ gitDir, index }, ["read-tree", base], timeoutMs);
              yield* git({ gitDir, index, workTree: dir }, ["add", "--all"], timeoutMs, true);
              return (yield* git({ gitDir, index }, ["write-tree"], timeoutMs)).trim();
            }),
          );
          const listing = (name: string) =>
            git({ gitDir }, ["ls-tree", "-r", "-z", name], timeoutMs);
          const nested = newGitlinks(yield* listing(base), yield* listing(tree));
          // mutator-disable: unreachable while nestedGitEntries holds — kept as a second line for names a filesystem may yet take for .git
          if (nested.length > 0) {
            return yield* Effect.fail(
              failure(
                "NestedRepository",
                `repositories inside the work tree: ${nested.join(", ")}`,
              ),
            );
          }
          // mutator-enable
          return tree;
        }).pipe(
          Effect.timeoutOrElse({
            duration: limits.maxMs,
            orElse: () =>
              Effect.fail(failure("OverLimit", `the snapshot took longer than ${limits.maxMs} ms`)),
          }),
        );

      const withFile = (tree: string, path: string, text: string | null) =>
        Effect.gen(function* () {
          yield* checkTree(tree);
          const blob = (yield* git(
            { gitDir },
            ["hash-object", "-w", "--no-filters", "--stdin"],
            timeoutMs,
            false,
            text ?? "",
          )).trim();
          return yield* withIndex((index) =>
            Effect.gen(function* () {
              yield* git({ gitDir, index }, ["read-tree", tree], timeoutMs);
              yield* git(
                { gitDir, index },
                ["update-index", "--add", "--replace", "--cacheinfo", "100644", blob, path],
                timeoutMs,
              );
              // The file first, in the place of a folder: mode 0 takes away files alone.
              if (text === null) {
                yield* git(
                  { gitDir, index },
                  ["update-index", "-z", "--index-info"],
                  timeoutMs,
                  false,
                  `0 ${"0".repeat(40)}\t${path}\0`,
                );
              }
              return (yield* git({ gitDir, index }, ["write-tree"], timeoutMs)).trim();
            }),
          );
        });

      const checkBlobSizes = (shas: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const checks = (yield* git(
            { gitDir },
            ["cat-file", "--batch-check"],
            timeoutMs,
            false,
            `${shas.join("\n")}\n`,
          ))
            .trimEnd()
            .split("\n");
          const sizes = checks.map((line, index) => {
            const [sha, type, size] = line.split(" ");
            const bytes = Number(size);
            return sha === shas[index] &&
              type === "blob" &&
              Number.isSafeInteger(bytes) &&
              bytes >= 0
              ? bytes
              : undefined;
          });
          if (checks.length !== shas.length || sizes.some((size) => size === undefined)) {
            return yield* Effect.fail(failure("GitFailed", "git cat-file: unexpected answers"));
          }
          return sizes as ReadonlyArray<number>;
        });

      const readBlobBytes = (
        items: ReadonlyArray<{ readonly sha: string; readonly size: number }>,
      ) =>
        Effect.gen(function* () {
          const batch = yield* gitBytes(
            { gitDir },
            ["cat-file", "--batch"],
            timeoutMs,
            false,
            `${items.map(({ sha }) => sha).join("\n")}\n`,
          );
          let at = 0;
          const blobs: Array<Buffer> = [];
          for (const { size } of items) {
            const header = batch.indexOf(0x0a, at);
            const start = header + 1;
            const end = start + size;
            if (header === -1 || end > batch.length) {
              return yield* Effect.fail(failure("GitFailed", "git cat-file: a short batch"));
            }
            blobs.push(batch.subarray(start, end));
            at = end + 1;
          }
          return blobs;
        });

      const readBlobBatch = (
        items: ReadonlyArray<{ readonly sha: string; readonly size: number }>,
        encoding: "latin1" | "utf8",
      ) => Effect.map(readBlobBytes(items), (all) => all.map((bytes) => bytes.toString(encoding)));

      const changedFiles = (base: string, tree: string, maxBytes: number) =>
        Effect.gen(function* () {
          yield* checkTree(base);
          yield* checkTree(tree);
          // -z: ":<old mode> <new mode> <old sha> <new sha> <status>" NUL "<path>" NUL, in path order.
          const fields = (yield* git(
            { gitDir },
            ["diff-tree", "-r", "-z", "--no-renames", "--diff-filter=AMT", base, tree],
            timeoutMs,
          )).split("\0");
          const changed: Array<{ readonly path: string; readonly blob: string }> = [];
          for (let at = 0; at + 1 < fields.length; at += 2) {
            const [, mode, , blob] = fields[at]!.split(" ");
            // A gitlink is no file (snapshot refuses new ones anyway).
            if (mode !== "160000") changed.push({ path: fields[at + 1]!, blob: blob! });
          }
          if (changed.length === 0) return [];
          const sizes = yield* checkBlobSizes(changed.map(({ blob }) => blob));
          const total = sizes.reduce((sum, size) => sum + size, 0);
          if (!(total <= maxBytes)) {
            return yield* Effect.fail(
              failure("OverLimit", `the changed files hold more than ${maxBytes} bytes`),
            );
          }
          const texts = yield* readBlobBatch(
            changed.map(({ blob }, index) => ({ sha: blob, size: sizes[index]! })),
            "latin1",
          );
          return changed.map(({ path }, index) => ({ path, content: texts[index]! }));
        });

      /** Those of `paths` that `tree` has, in path order; `size` is NaN where git gives none. */
      const listed = (tree: string, paths: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          yield* checkTree(tree);
          const wanted = new Set(paths);
          // -z -l: "<mode> <type> <sha> <size>\t<path>" NUL, each entry at any depth, in path order.
          // By bytes: a name that is no UTF-8 is none a review can write, so it is nobody's here.
          const entries = splitNulBuffers(
            yield* gitBytes(
              { gitDir },
              ["ls-tree", "-r", "-t", "-z", "-l", "--full-tree", tree],
              timeoutMs,
            ),
          );
          return entries.flatMap((entry) => {
            const cut = entry.indexOf("\t");
            const { path, nonUtf8 } = decodePathBuffer(entry.subarray(cut + 1));
            if (nonUtf8 || !wanted.has(path)) return [];
            const [mode, , sha, bytes] = entry.toString("latin1", 0, cut).split(/ +/);
            const isFile = mode === "100644" || mode === "100755";
            return [{ path, sha: sha!, size: Number(bytes), isFile }];
          });
        });

      const filesAt = (
        tree: string,
        paths: ReadonlyArray<string>,
        maxBytes: { readonly each: number; readonly all: number },
      ) =>
        Effect.gen(function* () {
          const chosen: Array<{ readonly path: string; readonly sha: string; size: number }> = [];
          let room = maxBytes.all;
          for (const { path, sha, size, isFile } of yield* listed(tree, paths)) {
            if (!isFile || !(size <= maxBytes.each && size <= room)) continue;
            room -= size;
            chosen.push({ path, sha, size });
          }
          const texts = yield* readBlobBatch(chosen, "utf8");
          return new Map(chosen.map(({ path }, i) => [path, texts[i]!]));
        });

      const entriesAt = (tree: string, paths: ReadonlyArray<string>, maxBytesEach: number) =>
        Effect.gen(function* () {
          const found = yield* listed(tree, paths);
          // Of a file or a link: a folder and a submodule have no size.
          const read = found.filter(({ size }) => size <= maxBytesEach);
          const blobs = yield* readBlobBytes(read);
          const contents = new Map(read.map(({ path }, i) => [path, blobs[i]!]));
          return new Map(
            found.map(({ path, size, isFile }): readonly [string, TreeEntry] => {
              const content = contents.get(path);
              if (isFile)
                return [
                  path,
                  { kind: "file", size, ...(content === undefined ? {} : { content }) },
                ];
              return [
                path,
                content === undefined
                  ? { kind: "other" }
                  : { kind: "link", target: content.toString("utf8") },
              ];
            }),
          );
        });

      const pathsOf = (tree: string) =>
        Effect.gen(function* () {
          yield* checkTree(tree);
          const names = yield* git(
            { gitDir },
            ["ls-tree", "-r", "-z", "--name-only", "--full-tree", tree],
            timeoutMs,
          );
          return names.split("\0").filter((path) => path !== "");
        });

      const deletedPaths = (base: string, tree: string) =>
        Effect.gen(function* () {
          yield* checkTree(base);
          yield* checkTree(tree);
          const out = yield* git(
            { gitDir },
            ["diff-tree", "-r", "-z", "--no-renames", "--name-only", "--diff-filter=D", base, tree],
            timeoutMs,
          );
          return out.split("\0").filter((path) => path !== "");
        });

      const treeChanges = (fromTree: string, toTree: string) =>
        Effect.gen(function* () {
          yield* checkTree(fromTree);
          yield* checkTree(toTree);
          if (fromTree === toTree) return [];
          const rawBuf = yield* gitBytes(
            { gitDir },
            ["diff-tree", "-r", "-z", "-M", "--no-commit-id", fromTree, toTree],
            timeoutMs,
          );
          if (rawBuf.length === 0) return [];
          const numstatBuf = yield* gitBytes(
            { gitDir },
            ["diff-tree", "-r", "-z", "-M", "--numstat", "--no-commit-id", fromTree, toTree],
            timeoutMs,
          );

          const stats = new Map<
            string,
            {
              readonly addedLines: number | undefined;
              readonly deletedLines: number | undefined;
              readonly binary: boolean;
            }
          >();
          const statFields = splitNulBuffers(numstatBuf);
          for (let at = 0; at < statFields.length;) {
            const entry = statFields[at]!;
            if (entry.length === 0) break;
            const firstTab = entry.indexOf(0x09);
            const secondTab = firstTab === -1 ? -1 : entry.indexOf(0x09, firstTab + 1);
            if (firstTab === -1 || secondTab === -1) break;
            const addedStr = entry.subarray(0, firstTab).toString("ascii");
            const deletedStr = entry.subarray(firstTab + 1, secondTab).toString("ascii");
            const restBuf = entry.subarray(secondTab + 1);
            const binary = addedStr === "-" || deletedStr === "-";
            const addedLines = binary ? undefined : Number(addedStr);
            const deletedLines = binary ? undefined : Number(deletedStr);
            if (restBuf.length === 0) {
              const newPathBuf = statFields[at + 2];
              if (newPathBuf !== undefined) {
                stats.set(newPathBuf.toString("hex"), { addedLines, deletedLines, binary });
              }
              at += 3;
            } else {
              stats.set(restBuf.toString("hex"), { addedLines, deletedLines, binary });
              at += 1;
            }
          }

          const fields = splitNulBuffers(rawBuf);
          const pending: Array<{
            readonly status: TreeChange["status"];
            readonly path: string;
            readonly key: string;
            readonly oldPath?: string | undefined;
            readonly matchPath?: string | undefined;
            readonly oldMatchPath?: string | undefined;
            readonly oldBlob?: string | undefined;
            readonly newBlob?: string | undefined;
            readonly sizeOldSha?: string | undefined;
            readonly sizeNewSha?: string | undefined;
            readonly nonUtf8Path: boolean;
            readonly replacedWithNonFile: boolean;
            readonly symlink: boolean;
          }> = [];
          const blobShas: Array<string> = [];
          const isRegularMode = (mode: string | undefined) =>
            mode === "100644" || mode === "100755";

          for (let at = 0; at < fields.length;) {
            const header = fields[at]!.toString("ascii");
            if (!header.startsWith(":")) break;
            const [oldMode, newMode, oldSha, newSha, rawStatus] = header.slice(1).split(" ");
            const code = rawStatus?.[0];
            const isPair = code === "R" || code === "C";
            const pathBuf = isPair ? fields[at + 2] : fields[at + 1];
            const oldPathBuf = isPair ? fields[at + 1] : undefined;
            at += isPair ? 3 : 2;
            if (pathBuf === undefined) break;
            const decodedPath = decodePathBuffer(pathBuf);
            const decodedOld = oldPathBuf === undefined ? undefined : decodePathBuffer(oldPathBuf);
            const status: TreeChange["status"] =
              code === "A" || code === "C"
                ? "added"
                : code === "D"
                  ? "deleted"
                  : code === "R"
                    ? "renamed"
                    : code === "T"
                      ? "type_changed"
                      : "modified";
            const hasOld = oldSha !== undefined && !/^0+$/.test(oldSha) && oldMode !== "160000";
            const hasNew = newSha !== undefined && !/^0+$/.test(newSha) && newMode !== "160000";
            // Symlink (120000) blobs hold link targets, never source file content (audit #21).
            const oldBlob = hasOld && isRegularMode(oldMode) ? oldSha : undefined;
            const newBlob = hasNew && isRegularMode(newMode) ? newSha : undefined;
            const sizeOldSha = hasOld ? oldSha : undefined;
            const sizeNewSha = hasNew ? newSha : undefined;
            if (sizeOldSha !== undefined) blobShas.push(sizeOldSha);
            if (sizeNewSha !== undefined) blobShas.push(sizeNewSha);
            pending.push({
              status,
              path: decodedPath.path,
              key: decodedPath.key,
              ...(decodedOld === undefined ? {} : { oldPath: decodedOld.path }),
              ...(decodedPath.matchPath === undefined ? {} : { matchPath: decodedPath.matchPath }),
              ...(decodedOld?.matchPath === undefined
                ? {}
                : { oldMatchPath: decodedOld.matchPath }),
              ...(oldBlob === undefined ? {} : { oldBlob }),
              ...(newBlob === undefined ? {} : { newBlob }),
              ...(sizeOldSha === undefined ? {} : { sizeOldSha }),
              ...(sizeNewSha === undefined ? {} : { sizeNewSha }),
              nonUtf8Path: decodedPath.nonUtf8 || decodedOld?.nonUtf8 === true,
              replacedWithNonFile:
                code === "T" && isRegularMode(oldMode) && !isRegularMode(newMode),
              symlink: oldMode === "120000" || newMode === "120000",
            });
          }

          const uniqueBlobs = [...new Set(blobShas)];
          const sizeMap = new Map<string, number>();
          if (uniqueBlobs.length > 0) {
            const sizes = yield* checkBlobSizes(uniqueBlobs);
            uniqueBlobs.forEach((sha, index) => sizeMap.set(sha, sizes[index]!));
          }

          return pending.map((item): TreeChange => {
            const counts = stats.get(item.key);
            const oldSize =
              item.sizeOldSha === undefined ? undefined : sizeMap.get(item.sizeOldSha);
            const newSize =
              item.sizeNewSha === undefined ? undefined : sizeMap.get(item.sizeNewSha);
            const byteSize =
              oldSize === undefined && newSize === undefined
                ? undefined
                : Math.max(oldSize ?? 0, newSize ?? 0);
            return {
              status: item.status,
              path: item.path,
              ...(item.oldPath === undefined ? {} : { oldPath: item.oldPath }),
              ...(item.matchPath === undefined ? {} : { matchPath: item.matchPath }),
              ...(item.oldMatchPath === undefined ? {} : { oldMatchPath: item.oldMatchPath }),
              ...(item.oldBlob === undefined ? {} : { oldBlob: item.oldBlob }),
              ...(item.newBlob === undefined ? {} : { newBlob: item.newBlob }),
              ...(counts?.addedLines === undefined ? {} : { addedLines: counts.addedLines }),
              ...(counts?.deletedLines === undefined ? {} : { deletedLines: counts.deletedLines }),
              binary: counts?.binary === true,
              ...(byteSize === undefined ? {} : { byteSize }),
              ...(item.nonUtf8Path ? { nonUtf8Path: true } : {}),
              ...(item.replacedWithNonFile ? { replacedWithNonFile: true } : {}),
              ...(item.symlink ? { symlink: true } : {}),
            };
          });
        });

      const readBlobs = (shas: ReadonlyArray<string>, maxBytesPerBlob: number) =>
        Effect.gen(function* () {
          const unique = [...new Set(shas)];
          for (const sha of unique) yield* checkTree(sha);
          if (!(Number.isSafeInteger(maxBytesPerBlob) && maxBytesPerBlob >= 0)) {
            return yield* Effect.fail(failure("OverLimit", "invalid blob byte limit"));
          }
          const result = new Map<string, string | null>();
          if (unique.length === 0) return result;
          const sizes = yield* checkBlobSizes(unique);
          const readable: Array<{ readonly sha: string; readonly size: number }> = [];
          for (let index = 0; index < unique.length; index += 1) {
            const sha = unique[index]!;
            const size = sizes[index]!;
            if (size > maxBytesPerBlob) result.set(sha, null);
            else readable.push({ sha, size });
          }
          if (readable.length === 0) return result;
          const texts = yield* readBlobBatch(readable, "utf8");
          readable.forEach(({ sha }, index) => result.set(sha, texts[index]!));
          return result;
        });

      const trimIncompleteUtf8 = (buffer: Buffer): Buffer => {
        if (buffer.length === 0) return buffer;
        let lead = buffer.length;
        while (lead > 0 && (buffer[lead - 1]! & 0xc0) === 0x80) lead -= 1;
        if (lead === 0) return Buffer.alloc(0);
        lead -= 1;
        const b = buffer[lead]!;
        const needed =
          b < 0x80
            ? 1
            : (b & 0xe0) === 0xc0
              ? 2
              : (b & 0xf0) === 0xe0
                ? 3
                : (b & 0xf8) === 0xf0
                  ? 4
                  : 1;
        return lead + needed <= buffer.length ? buffer : buffer.subarray(0, lead);
      };

      const unifiedDiff = (fromTree: string, toTree: string, maxBytes: number) =>
        Effect.gen(function* () {
          yield* checkTree(fromTree);
          yield* checkTree(toTree);
          if (!(Number.isSafeInteger(maxBytes) && maxBytes >= 0)) {
            return yield* Effect.fail(failure("OverLimit", "invalid diff byte limit"));
          }
          if (fromTree === toTree) {
            return { bytes: Buffer.alloc(0), truncated: false };
          }
          const raw = yield* gitBytesBounded(
            { gitDir },
            [
              "diff-tree",
              "-p",
              "-M",
              "--no-commit-id",
              "--no-color",
              "--no-ext-diff",
              fromTree,
              toTree,
            ],
            timeoutMs,
            maxBytes,
          );
          if (!raw.truncated) return raw;
          return { bytes: trimIncompleteUtf8(raw.bytes), truncated: true };
        });

      return Context.make(TreeStore, { materialize, snapshot, withFile, pin }).pipe(
        Context.add(TreeDiff, {
          changedFiles,
          filesAt,
          entriesAt,
          pathsOf,
          deletedPaths,
          treeChanges,
          readBlobs,
          unifiedDiff,
        }),
      );
    }),
  );
