import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { Clock, Effect, type Scope } from "effect";
import type { HomeFs } from "../claude/ephemeral-home.ts";
import { SandboxError } from "../types.ts";
import { type HomeLayout, keptFolders, staleEntries } from "./home-policy.ts";

/*
 * A CLI's lasting HOME of the factory's: the CLI renews its login in it, so it cannot be a
 * throwaway. The box writes there, so all but the login is made anew before each run.
 */

const launchFailed = (message: string) => new SandboxError({ kind: "LaunchFailed", message });

/** What a short command answered; `code` null when it was stopped or never started. */
interface Answer {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const ANSWER_CHARS = 4096;

/** Runs a short command with no environment, killed after `ms` or when interrupted. */
export const ask = (argv: ReadonlyArray<string>, ms: number): Effect.Effect<Answer> =>
  Effect.callback<Answer>((resume) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd: "/",
      env: { PATH: "/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const said = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"] as const)
      child[name].setEncoding("utf8").on("data", (chunk: string) => {
        said[name] = (said[name] + chunk).slice(0, ANSWER_CHARS);
      });
    child.on("error", () => resume(Effect.succeed({ code: null, ...said })));
    child.on("close", (code) => resume(Effect.succeed({ code, ...said })));
    return Effect.sync(() => child.kill("SIGKILL"));
  }).pipe(
    Effect.timeoutOrElse({
      duration: ms,
      orElse: () => Effect.succeed({ code: null, stdout: "", stderr: "" }),
    }),
  );

/**
 * A login file that is there (its owner's, plain, not empty; its content is not read), in a
 * HOME with the factory's mark. The folders on its way are no symlinks, nor are the files
 * kept besides it: a box could have planted one that leads to a person's own HOME.
 */
export const hasLogin = (home: string, layout: HomeLayout): ReadonlyArray<string> => {
  const checks: ReadonlyArray<readonly [path: string, check: (at: string) => string]> = [
    [layout.mark, (at) => `[ -e ${at} ]`],
    ...keptFolders(layout).map(
      (folder) => [folder, (at: string) => `[ -d ${at} ] && [ ! -L ${at} ]`] as const,
    ),
    [layout.login, (at) => `[ -f ${at} ] && [ ! -L ${at} ] && [ -s ${at} ] && [ -O ${at} ]`],
    ...(layout.besides ?? []).map(
      (file) =>
        [file, (at: string) => `[ ! -L ${at} ] && { [ ! -e ${at} ] || [ -f ${at} ]; }`] as const,
    ),
  ];
  return [
    "/bin/sh",
    "-c",
    checks.map(([, check], index) => check(`"\${${index + 1}}"`)).join(" && "),
    "sh",
    ...checks.map(([path]) => join(home, path)),
  ];
};

const SQLITE_BUSY = 5;
const LOCK_POLL_MS = 250;

const tryLock = (db: DatabaseSync): boolean => {
  try {
    db.exec("BEGIN EXCLUSIVE");
    return true;
  } catch (error) {
    if ((error as { errcode?: unknown }).errcode === SQLITE_BUSY) return false;
    throw error;
  }
};

const readIfAny = (file: string): string | undefined => {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return undefined;
    throw error;
  }
};

/**
 * Holds the HOME for the scope: a CLI's lock on renewing the login is within one process
 * only at best, and each run empties the HOME. An SQLite lock, which the system drops with a
 * process that dies. Its box may outlive that process (the sweep keeps one whose
 * controller's lease still runs, and a failed sweep stops nothing), so the last box is
 * noted beside the lock and must be gone too. False when `until` (Unix ms) came first, also while a look was under way.
 */
export const holdHome = (options: {
  readonly lockFile: string;
  /** This run's box. */
  readonly key: string;
  readonly aliveBoxes: Effect.Effect<ReadonlyArray<string>, SandboxError>;
  readonly until: number;
}): Effect.Effect<boolean, SandboxError, Scope.Scope> =>
  Effect.gen(function* () {
    const { lockFile, key } = options;
    const noted = `${lockFile}.box`;
    const attempt = <A>(body: () => A) =>
      Effect.try({ try: body, catch: (cause) => launchFailed(`lock: ${String(cause)}`) });
    const db = yield* Effect.acquireRelease(
      attempt(() => {
        mkdirSync(dirname(lockFile), { recursive: true, mode: 0o700 });
        return new DatabaseSync(lockFile, { timeout: 0 });
      }),
      (open) => Effect.sync(() => open.close()),
    );
    const poll = <E>(ready: Effect.Effect<boolean, E>) =>
      Effect.gen(function* () {
        for (;;) {
          const now = yield* ready;
          const left = options.until - (yield* Clock.currentTimeMillis);
          if (left <= 0) return false;
          if (now) return true;
          yield* Effect.sleep(Math.min(LOCK_POLL_MS, left));
        }
      });
    if (!(yield* poll(attempt(() => tryLock(db))))) return false;
    const last = yield* attempt(() => readIfAny(noted));
    if (last !== undefined) {
      const gone = Effect.map(options.aliveBoxes, (alive) => !alive.includes(last));
      // Boxes that cannot be listed may be alive.
      if (!(yield* poll(Effect.orElseSucceed(gone, () => false)))) return false;
    }
    yield* attempt(() => writeFileSync(noted, key, { mode: 0o600 }));
    return true;
  });

interface LastingHome {
  readonly fs: HomeFs;
  readonly home: string;
  readonly layout: HomeLayout;
  /** Runs a short command as the box's user. */
  readonly probe: (argv: ReadonlyArray<string>) => Effect.Effect<Answer>;
}

/**
 * Empties the HOME of what a run left (config, MCP servers, instructions, skills), what is
 * kept apart. No box may be in it (`holdHome`): a folder is looked at, then listed.
 */
export const emptyHome = (lasting: LastingHome): Effect.Effect<void, SandboxError> =>
  Effect.gen(function* () {
    const { fs, home, layout } = lasting;
    const folders = keptFolders(layout);
    // `list` follows a symlink: one in a folder's place would have a person's own files removed.
    if (folders.length > 0 && (yield* lasting.probe(hasLogin(home, layout))).code !== 0)
      return yield* launchFailed(`home: ${home} does not hold its login as it should`);
    for (const folder of ["", ...folders]) {
      const at = join(home, folder);
      const stale = Effect.flatMap(fs.list(at), (names) => {
        const marked = folder !== "" || names.includes(layout.mark);
        const found = marked ? staleEntries(layout, folder, names) : undefined;
        return found === undefined
          ? Effect.fail(launchFailed(`home: ${at} cannot be emptied`))
          : Effect.succeed(found);
      });
      for (const name of yield* stale) yield* fs.remove(join(at, name));
      if ((yield* stale).length > 0) return yield* launchFailed(`home: ${at} is not empty`);
    }
  });

/**
 * Empties the HOME and writes the factory's own files in it, in order; those for this run
 * alone (its capability) go when the scope closes.
 */
export const renewHome = (
  lasting: LastingHome,
  files: ReadonlyArray<{
    readonly path: string;
    readonly content: string;
    readonly thisRun?: boolean;
  }>,
): Effect.Effect<void, SandboxError, Scope.Scope> =>
  Effect.gen(function* () {
    const { fs, home } = lasting;
    yield* emptyHome(lasting);
    for (const { path, content, thisRun } of files) {
      const file = join(home, path);
      yield* thisRun === true
        ? Effect.acquireRelease(fs.write(file, content), () => Effect.ignore(fs.remove(file)))
        : fs.write(file, content);
    }
  });
