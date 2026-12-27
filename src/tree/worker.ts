import { execFile } from "node:child_process";
import { Effect } from "effect";
import { TreeError } from "./store.ts";

/**
 * The two `find` runs, as the box's UID, that give a work tree back to the
 * control plane before a snapshot (audit 3a-1 B5). Directories first, each
 * before find reads it (`-exec … ;` runs in pre-order), owner and group:
 * a `chmod 000` directory is opened before find enters it, at any depth.
 * Then every file the box owns. `find` never follows symlinks (-P).
 */
export const openForReadingCommands = (
  dir: string,
  worker: string,
): ReadonlyArray<ReadonlyArray<string>> => [
  // -t: a sticky directory of the box's would keep the control plane from removing what
  // is in it (review #9). Below the top, -execdir: chmod gets `./name` from its own
  // directory, so a tree deeper than PATH_MAX is opened too and the snapshot can call it
  // OverLimit (audit 3a-5 B2). The top itself (a short path) gets -exec: BSD find runs a
  // start point's -execdir from the wrong directory.
  [
    "find",
    dir,
    "-maxdepth",
    "0",
    "-user",
    worker,
    "-type",
    "d",
    "-exec",
    "chmod",
    "u+rwx,g+rwX,-t",
    "{}",
    ";",
  ],
  [
    "find",
    dir,
    "-mindepth",
    "1",
    "-user",
    worker,
    "-type",
    "d",
    "-execdir",
    "chmod",
    "u+rwx,g+rwX,-t",
    "{}",
    ";",
  ],
  [
    "find",
    dir,
    "-maxdepth",
    "0",
    "-user",
    worker,
    "!",
    "-type",
    "l",
    "-exec",
    "chmod",
    "u+rw,g+rwX",
    "{}",
    "+",
  ],
  [
    "find",
    dir,
    "-mindepth",
    "1",
    "-user",
    worker,
    "!",
    "-type",
    "l",
    "-execdir",
    "chmod",
    "u+rw,g+rwX",
    "{}",
    "+",
  ],
];

/**
 * `openForReading` for `treeStoreLayer` on Linux: runs the commands through
 * `asWorker` (sudo to the worker UID); any failure leaves the snapshot undone.
 */
export const openForReadingAs =
  (worker: string, asWorker: (argv: ReadonlyArray<string>) => ReadonlyArray<string>) =>
  (dir: string): Effect.Effect<void, TreeError> =>
    Effect.forEach(
      openForReadingCommands(dir, worker),
      (argv) =>
        Effect.callback<void, TreeError>((resume) => {
          const [file, ...args] = asWorker(argv);
          // stdout and stderr arrive as utf8 strings, execFile's default.
          const child = execFile(file!, args, (error, _stdout, stderr) =>
            resume(
              error === null
                ? Effect.void
                : Effect.fail(
                    new TreeError({
                      kind: "GitFailed",
                      message: `reopen ${dir}: ${stderr.trim() || error.message}`,
                    }),
                  ),
            ),
          );
          // Review #12: a snapshot past its time (or interrupted) stops its find; sudo
          // passes SIGTERM on to it.
          return Effect.sync(() => child.kill("SIGTERM"));
        }),
      { discard: true },
    );

/**
 * `openForReading` where the box runs as this user (the Mac): owner rwX back on
 * everything below `dir`, never through a symlink (`chmod -R` walks physically and
 * opens a `chmod 000` directory before it enters it). A box that locked its work no
 * longer turns its seal into the part's defect (review #2).
 */
export const openForReadingLocal = (dir: string): Effect.Effect<void, TreeError> =>
  Effect.callback<void, TreeError>((resume) => {
    // GNU chmod has no -P: its -R never follows symlinks anyway.
    const flags = process.platform === "darwin" ? ["-R", "-P"] : ["-R"];
    const child = execFile("chmod", [...flags, "u+rwX", dir], (error, _stdout, stderr) =>
      resume(
        error === null
          ? Effect.void
          : Effect.fail(
              new TreeError({
                kind: "GitFailed",
                message: `reopen ${dir}: ${stderr.trim() || error.message}`,
              }),
            ),
      ),
    );
    return Effect.sync(() => child.kill("SIGKILL"));
  });
