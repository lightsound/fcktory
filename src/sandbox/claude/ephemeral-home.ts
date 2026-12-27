import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect, type Scope } from "effect";
import { removeTreeSync } from "../remove-tree.ts";
import { SandboxError } from "../types.ts";
import { homeSeed } from "./home.ts";

/** File operations as the user the box runs as (it must own the HOME it writes to). */
export interface HomeFs {
  /** Writes `content` mode 0600 through a temporary file and a rename, parents 0700. */
  readonly write: (path: string, content: string) => Effect.Effect<void, SandboxError>;
  /**
   * Removes the tree at `path`, if any, even what the box locked (`chmod 000`
   * directories), never following a symlink; fails if anything is left.
   */
  readonly remove: (path: string) => Effect.Effect<void, SandboxError>;
  /** The names in `root`, none if it is missing (the sweep's view of leftover HOMEs). */
  readonly list: (root: string) => Effect.Effect<ReadonlyArray<string>, SandboxError>;
}

const launchFailed = (message: string) => new SandboxError({ kind: "LaunchFailed", message });

/** This process's own files (Mac, where the box runs as the same user, and tests). */
export const localHomeFs: HomeFs = {
  list: (root) =>
    Effect.sync(() => {
      try {
        return readdirSync(root);
      } catch {
        return [];
      }
    }),
  write: (path, content) =>
    Effect.try({
      try: () => {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        // A name of our own (created exclusively), not one the box could have planted.
        const temporary = `${path}.${randomBytes(6).toString("hex")}`;
        try {
          writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
          renameSync(temporary, path);
        } catch (error) {
          // It may hold a run's capability: never left behind.
          rmSync(temporary, { force: true });
          throw error;
        }
      },
      catch: (cause) => launchFailed(`home: ${String(cause)}`),
    }),
  remove: (path) =>
    Effect.try({
      try: () => removeTreeSync(path),
      catch: (cause) => launchFailed(`home: cannot remove ${path}: ${String(cause)}`),
    }),
};

/** Runs `argv` (already wrapped to run as the worker), feeding `stdin`; resolves with its output. */
const run = (argv: ReadonlyArray<string>, stdin?: string) =>
  Effect.callback<{ readonly status: number; readonly stdout: string }>((resume) => {
    const [file, ...args] = argv;
    const child = spawn(file!, args, {
      stdio: ["pipe", "pipe", "ignore"],
      env: { PATH: "/usr/bin:/bin" },
    });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.on("error", () => resume(Effect.succeed({ status: 127, stdout })));
    child.on("close", (code) => resume(Effect.succeed({ status: code ?? 1, stdout })));
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin ?? "");
    // Nothing here should take long; a stuck helper is killed (exit status then non-zero).
    setTimeout(() => child.kill("SIGKILL"), 30_000).unref();
  });

/** The worker's files on Linux, through `asWorker` (sudo to the worker UID). */
export const workerHomeFs = (
  asWorker: (argv: ReadonlyArray<string>) => ReadonlyArray<string>,
): HomeFs => ({
  list: (root) =>
    Effect.flatMap(
      run(asWorker(["sh", "-c", 'if [ -d "$1" ]; then ls -A -- "$1"; fi', "sh", root])),
      ({ status, stdout }) =>
        status === 0
          ? Effect.succeed(stdout.split("\n").filter((name) => name !== ""))
          : Effect.fail(launchFailed(`home: cannot list ${root}`)),
    ),
  write: (path, content) =>
    Effect.flatMap(
      run(
        asWorker([
          "sh",
          "-c",
          'umask 077 && mkdir -p -- "$(dirname -- "$1")" && t=$(mktemp -- "$1.XXXXXX") && { cat > "$t" && mv -f -- "$t" "$1" || { rm -f -- "$t"; exit 1; }; }',
          "sh",
          path,
        ]),
        content,
      ),
      ({ status }) =>
        status === 0 ? Effect.void : Effect.fail(launchFailed(`home: cannot write ${path}`)),
    ),
  remove: (path) =>
    Effect.flatMap(
      run(
        asWorker([
          "sh",
          "-c",
          // A symlink or file goes as itself; a directory gets u+rwx back, parent first
          // (find -execdir ... ; runs before it enters, with `./name`: no path past
          // PATH_MAX, audit 3a-5 B2), then goes; nothing may be left.
          'if [ -d "$1" ] && [ ! -L "$1" ]; then find "$1" -type d -execdir chmod u+rwx -- {} \\; ; rm -rf -- "$1"; else rm -f -- "$1"; fi; [ ! -e "$1" ] && [ ! -L "$1" ]',
          "sh",
          path,
        ]),
      ),
      ({ status }) =>
        status === 0 ? Effect.void : Effect.fail(launchFailed(`home: cannot remove ${path}`)),
    ),
});

const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * A fresh HOME for one box at `<root>/<id>` (audit 8c): the onboarding mark and
 * the fixed settings only. The login reaches the box as `CLAUDE_CODE_OAUTH_TOKEN`
 * (`claudeEnv`), never as a file here. When the scope closes, the HOME is removed
 * with everything the run left in it; nothing in it is read.
 */
export const openEphemeralHome = (options: {
  readonly fs: HomeFs;
  readonly root: string;
  readonly id: string;
}): Effect.Effect<string, SandboxError, Scope.Scope> => {
  const { fs, root, id } = options;
  const home = join(root, id);
  return Effect.acquireRelease(
    Effect.gen(function* () {
      if (!ID.test(id)) return yield* Effect.fail(launchFailed(`home: bad box id ${id}`));
      // A leftover HOME that cannot be removed stops the box here (fail closed), never reused.
      yield* fs.remove(home);
      for (const file of homeSeed()) yield* fs.write(join(home, file.path), file.content);
      return home;
    }),
    // If this fails, the next box of this id refuses to start (above).
    () => Effect.ignore(fs.remove(home)),
  );
};
