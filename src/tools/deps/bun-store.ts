import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect, type Scope, Semaphore } from "effect";
import { PartDefect } from "../../engine/services.ts";
import { redactStrings } from "../../sandbox/claude/secret-scan.ts";
import type { BoxExit, Mount, SandboxDriver } from "../../sandbox/types.ts";
import { howItEnded, runInBox } from "../box-run.ts";
import { checkBunLock, neededPackages } from "./bun-lock.ts";
import { notFetched } from "./fetched.ts";
import {
  type GivenFiles,
  type Kept,
  LOCKFILE,
  type planInstall,
  type planLockfile,
  type Written,
} from "./plan.ts";
import { type DatedChange, type PackageChange, packageChanges, whyUnresolved } from "./resolved.ts";
import { depsKeyOf, type InstallFacts, writtenKeyOf } from "./store-key.ts";

/*
 * The boxes that fetch and install a check's dependencies (docs/design/deps-store.md §12-8): what
 * a lockfile names is fetched once, into a store of that lockfile's own, by a box that has the
 * public registry and no source; and is installed anew into every check's work tree by a box that
 * has that store, read-only, and no network. No box runs a package's code but the check's.
 *
 * On disk: `<store>/<key>/cache`, whole from the moment it has that name; `uses.db`, who uses
 * which; and folders of one process's, named by `workName`: `staging-…` while a store is fetched,
 * the runner's own in its scratch, and `trash-…` in either while it is removed.
 */

// mutator-disable: real boxes and files only — covered by the Mac and Lima conformance suites

type Install = Extract<ReturnType<typeof planInstall>, { readonly kind: "install" }>;
type Write = Extract<ReturnType<typeof planLockfile>, { readonly kind: "write" }>;

interface StoreOptions {
  readonly driver: SandboxDriver["Service"];
  /** The bun that installs, as the box sees it, and the mounts and PATH it is seen by. */
  readonly bun: string;
  readonly mounts: ReadonlyArray<string>;
  readonly path: ReadonlyArray<string>;
  readonly facts: InstallFacts;
  /** A folder the box's user may write into, as `Options.scratch` of the runner. */
  readonly store: string;
  /** Where the runner's work trees go: what a process that died left there is removed. */
  readonly scratch: string;
  /** How many stores stay, the last used first (default three); one in use always does. */
  readonly keep?: number;
  readonly drainMs: number;
  /** Run in turn after each install, each program by its place in the box. */
  readonly afterInstall?: ReadonlyArray<{
    /** As its owner wrote it. */
    readonly command: string;
    readonly argv: readonly [string, ...Array<string>];
  }>;
}

const REGISTRY = "registry.npmjs.org";
const KEEP = 3;
const KEY = /^bun-[0-9a-f]{64}$/;
/** A folder one process made for a while; another's is removed once that process is gone. */
const WORK = /^(?:staging|trash|check|home|observe|probe)-(\d+)-[0-9a-f]+$/;
/** Of how many checks what was installed may wait for its removal, about 2 GB each on Linux, the one at it included. */
const MOST_TRASH = 2;
const MAX_OUTPUT = 256 << 10;
const LIMITS = { memoryMaxBytes: 4 * 2 ** 30, tasksMax: 512, cpuQuotaPercent: 400 };
const FETCH_SECONDS = 900;
const INSTALL_SECONDS = 300;
/** Of each command that runs once the packages are in. */
const AFTER_SECONDS = 300;
/** Bun goes on without an optional package it could not get, and exits 0. */
const NOT_GOT = /^(?:warn|error): .*tarball.*$/m;

/** No package's code runs, no .env of a tree is read, and bun prints lines alone. */
const QUIETLY = ["--ignore-scripts", "--no-progress", "--no-env-file"];
const WRITE_SECONDS = 300;
/**
 * How new a version may be: a day. In the settings of bun's own HOME, so that a repository's own
 * bunfig.toml goes before it (§12-8).
 */
const LEAST_AGE = "[install]\nminimumReleaseAge = 86400\n";
/** The largest lockfile read back, as the runner reads one of a tree. */
const MAX_LOCK_BYTES = 16 << 20;
/** Of how many packages the day they were published is asked. */
const MOST_DATED = 200;
const DATE = /^\d{4}-\d\d-\d\dT[\d:.]+Z$/;
/** Prints when each version of FCK_ASK ({ name: versions }) was published, as far as it can. */
const DATES = `
const ask = Object.entries(JSON.parse(process.env.FCK_ASK));
const out = {};
await Promise.all(Array.from({ length: 8 }, async () => {
  for (let next = ask.pop(); next !== undefined; next = ask.pop()) {
    const [name, versions] = next;
    try {
      const reply = await fetch("https://${REGISTRY}/" + name.replace("/", "%2f"), { signal: AbortSignal.timeout(20000) });
      const { time } = await reply.json();
      out[name] = Object.fromEntries(versions.map((version) => [version, time[version]]));
    } catch {}
  }
}));
console.log(JSON.stringify(out));
`;

const WRITE_FAILED = "the lockfile of a change to the dependencies could not be written";
const FETCH_FAILED = "the dependencies of a check could not be fetched";
const INSTALL_FAILED = "the dependencies of a check could not be installed";

const shared = (dir: string) => {
  mkdirSync(dir);
  // The box's user reaches it through the group, whatever the umask.
  chmodSync(dir, 0o2770);
};

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code !== "ESRCH";
  }
};

export const workName = (
  what: "staging" | "trash" | "check" | "home" | "observe" | "probe",
  id = randomBytes(8).toString("hex"),
): string => `${what}-${process.pid}-${id}`;

/** Whether the process that made a folder of these names is gone. */
const isLeft = (name: string): boolean => {
  const pid = WORK.exec(name)?.[1];
  return pid !== undefined && !isAlive(Number(pid));
};

/** The C library this machine's programs are built for, as npm names it; none but on Linux. */
const libcOf = (): string | undefined => {
  if (process.platform !== "linux") return undefined;
  const { header } = process.report.getReport() as { header: { glibcVersionRuntime?: string } };
  return header.glibcVersionRuntime === undefined ? "musl" : "glibc";
};

/** The packages in a store of bun's, by their folders' names, the scope before each. */
const foldersIn = (cache: string): ReadonlyArray<string> =>
  readdirSync(cache).flatMap((name) =>
    name.startsWith("@")
      ? readdirSync(join(cache, name)).map((inner) => `${name}/${inner}`)
      : [name],
  );

/** The text of a plain file a box wrote, through one descriptor: no link is followed. */
const readPlain = (path: string, maxBytes: number): string => {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error(`${path} is no plain file`);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
};

/** What is on record of what bun wrote from `files`. */
const keptIn = (db: DatabaseSync, facts: InstallFacts, files: GivenFiles): Kept | undefined => {
  const row = db
    .prepare("SELECT record FROM written WHERE key = ?")
    .get(writtenKeyOf(facts, files));
  return row === undefined ? undefined : (JSON.parse(String(row["record"])) as Kept);
};

/** The same, of a store no one here installs with: read alone, and nothing where there is none. */
export const keptAt = (store: string, facts: InstallFacts, files: GivenFiles): Kept | undefined => {
  const file = join(store, "uses.db");
  if (!existsSync(file)) return undefined;
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
  try {
    return keptIn(db, facts, files);
  } finally {
    db.close();
  }
};

/** Empties `dir` by a box, for on Linux what a box wrote is its own user's, and removes it. */
export const emptyByBox = (
  driver: SandboxDriver["Service"],
  dir: string,
  drainMs: number,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (!existsSync(dir)) return;
    yield* runInBox(
      driver,
      {
        // What was locked is opened only when it must be: it takes as long as the removal.
        argv: [
          "/bin/sh",
          "-c",
          'cd "$1" && empty() { find . -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +; }; empty 2>/dev/null || { chmod -R u+rwX . 2>/dev/null; empty; }',
          "remove",
          dir,
        ],
        cwd: dir,
        mounts: [{ host: dir, box: dir, mode: "rw" }],
        env: { PATH: "/usr/bin:/bin", HOME: "/tmp" },
        network: { kind: "none" },
        limits: { ...LIMITS, runtimeMaxSec: INSTALL_SECONDS },
      },
      { what: "removal", maxBytes: MAX_OUTPUT, drainMs },
    );
    rmSync(dir, { recursive: true, force: true });
  }).pipe(
    // Left for a later removal (`tidy`), never the check's failure.
    Effect.catchCause(() => Effect.void),
  );

export const openBunStore = (options: StoreOptions) =>
  Effect.gen(function* () {
    const { driver, bun, store, facts } = options;
    const libc = libcOf();
    const system = {
      os: facts.platform,
      cpu: facts.arch,
      ...(libc === undefined ? {} : { libc }),
    };
    const env = {
      PATH: options.path.join(":"),
      LANG: "C.UTF-8",
      NO_COLOR: "1",
    };
    const tools = options.mounts.map((path): Mount => ({ host: path, box: path, mode: "ro" }));
    const failed = (detail: string) => (error: unknown) =>
      new PartDefect({
        reason: `${detail}: ${error instanceof PartDefect ? error.reason : String(error)}`,
        detail,
      });
    const db = yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          const opened = new DatabaseSync(join(store, "uses.db"), { timeout: 30_000 });
          opened.exec(
            `CREATE TABLE IF NOT EXISTS stores (key TEXT PRIMARY KEY, used INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS uses (dir TEXT PRIMARY KEY, key TEXT NOT NULL, pid INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS written (key TEXT PRIMARY KEY, record TEXT NOT NULL);`,
          );
          return opened;
        },
        catch: failed("the store of dependencies cannot be opened"),
      }),
      (opened) => Effect.sync(() => opened.close()),
    );
    /** With no other process at it: the lock of the database, which a process that dies lets go. */
    const alone = <A>(use: () => A): A => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const out = use();
        db.exec("COMMIT");
        return out;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    };
    /** Notes that `dir` uses the store of `key`, if it is there. */
    const use = (key: string, dir: string): boolean => {
      if (!existsSync(join(store, key, "cache"))) return false;
      db.prepare("INSERT OR REPLACE INTO stores VALUES (?, ?)").run(key, Date.now());
      db.prepare("INSERT OR REPLACE INTO uses VALUES (?, ?, ?)").run(dir, key, process.pid);
      return true;
    };

    const removing = yield* Semaphore.make(1);
    /** One at a time. */
    const removeAll = (dir: string): Effect.Effect<void> =>
      removing.withPermit(emptyByBox(driver, dir, options.drainMs));

    const trash = yield* Semaphore.make(MOST_TRASH);
    // What waits for its removal is gone when the store is closed.
    yield* Effect.addFinalizer(() => trash.take(MOST_TRASH));
    /** Has `removal` done after this returns; waits where too many wait already. */
    const later = (removal: Effect.Effect<void>): Effect.Effect<void> =>
      Effect.andThen(
        trash.take(1),
        removal.pipe(
          Effect.ensuring(trash.release(1)),
          Effect.forkDetach({ startImmediately: true }),
        ),
      ).pipe(Effect.asVoid, Effect.uninterruptible);
    /**
     * Removes the folders of a check later, under other names from now on: 50,000 files take
     * longer than most checks.
     */
    const discard = (dirs: ReadonlyArray<string>): Effect.Effect<void> =>
      later(
        Effect.forEach(
          dirs.filter((dir) => existsSync(dir)),
          (dir) => {
            const gone = join(dirname(dir), workName("trash"));
            return Effect.try(() => renameSync(dir, gone)).pipe(
              Effect.andThen(removeAll(gone)),
              Effect.ignore,
            );
          },
          { discard: true },
        ),
      );

    /** Removes the stores past `keep` that no one uses, and what dead processes left. */
    const tidy = Effect.gen(function* () {
      const left = yield* Effect.sync(() =>
        alone(() => {
          const gone: Array<string> = [];
          for (const { dir, pid } of db.prepare("SELECT dir, pid FROM uses").all()) {
            if (!isAlive(Number(pid))) db.prepare("DELETE FROM uses WHERE dir = ?").run(dir!);
          }
          const names = readdirSync(store);
          const usedAt = (key: string) =>
            Number(db.prepare("SELECT used FROM stores WHERE key = ?").get(key)?.["used"] ?? 0);
          const inUse = new Set(
            db
              .prepare("SELECT key FROM uses")
              .all()
              .map((row) => row["key"]),
          );
          const past = names
            .filter((name) => KEY.test(name))
            .toSorted((a, b) => usedAt(b) - usedAt(a))
            .slice(options.keep ?? KEEP)
            .filter((key) => !inUse.has(key));
          for (const key of past) {
            const old = join(store, workName("trash"));
            renameSync(join(store, key), old);
            db.prepare("DELETE FROM stores WHERE key = ?").run(key);
            gone.push(old);
          }
          for (const dir of [store, options.scratch]) {
            for (const name of readdirSync(dir).filter(isLeft)) {
              // Under another name first, as `discard` does: a process may have outlived its box.
              const old = join(dir, workName("trash"));
              renameSync(join(dir, name), old);
              gone.push(old);
            }
          }
          return gone;
        }),
      );
      yield* Effect.forEach(left, removeAll, { discard: true });
    }).pipe(Effect.catchCause(() => Effect.void));

    /** Runs bun with `args`; its output is words of bun's alone, for no script runs. */
    const runBun = (
      what: string,
      args: ReadonlyArray<string>,
      given: {
        readonly cwd: string;
        readonly home: string;
        readonly cache: string;
        readonly mounts: ReadonlyArray<Mount>;
        readonly online: boolean;
        readonly seconds: number;
        readonly env?: Readonly<Record<string, string>>;
      },
    ) =>
      runInBox(
        driver,
        {
          argv: [bun, ...args],
          cwd: given.cwd,
          mounts: [...tools, ...given.mounts],
          env: { ...env, ...given.env, HOME: given.home, BUN_INSTALL_CACHE_DIR: given.cache },
          network: given.online ? { kind: "proxy", allowHosts: [REGISTRY] } : { kind: "none" },
          limits: { ...LIMITS, runtimeMaxSec: given.seconds },
        },
        { what, maxBytes: MAX_OUTPUT, drainMs: options.drainMs },
      ).pipe(
        Effect.map((out) => ({
          ...out,
          isDone: out.exit.reason === "exited" && out.exit.code === 0,
          said: `${out.stdout.toString("utf8")}\n${out.stderr.toString("utf8")}`,
        })),
      );
    /** The end of what a box said. A cut leaves a part of a secret that nothing knows it by. */
    const endOf = (words: string, knownSecrets: ReadonlyArray<string>) =>
      redactStrings(words, knownSecrets).trim().slice(-2000);
    const failedRun = (
      what: string,
      exit: BoxExit,
      words: string,
      knownSecrets: ReadonlyArray<string> = [],
    ) =>
      new PartDefect({
        reason: `${what}: bun ${howItEnded(exit)}: ${endOf(words, knownSecrets)}`,
      });

    const install = (
      what: string,
      given: Parameters<typeof runBun>[2],
      knownSecrets?: ReadonlyArray<string>,
    ) =>
      Effect.gen(function* () {
        const { exit, isDone, said, isCut } = yield* runBun(
          what,
          [
            "install",
            "--frozen-lockfile",
            ...QUIETLY,
            // Named twice: a bunfig.toml in the tree could name another (§12-7).
            "--cache-dir",
            given.cache,
            // A copy, never a second name for a file of the store.
            ...(driver.name === "linux-bwrap" ? ["--backend=copyfile"] : []),
          ],
          given,
        );
        const missing = NOT_GOT.exec(said)?.[0];
        if (!isDone || missing !== undefined) {
          return yield* failedRun(what, exit, missing ?? said, knownSecrets);
        }
        if (isCut) {
          return yield* new PartDefect({
            reason: `${what}: bun printed more than ${MAX_OUTPUT} bytes`,
          });
        }
      });

    /** A folder of its own for a box with the network, `files` and nothing else in it. */
    const stage = (files: GivenFiles) =>
      Effect.gen(function* () {
        const staging = join(store, workName("staging"));
        const project = join(staging, "project");
        const home = join(staging, "home");
        const cache = join(staging, "cache");
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            // The cache too: bun makes none where it has nothing to put there (Sol B1).
            for (const path of [staging, project, home, cache]) shared(path);
            for (const { path, text } of files) {
              const file = join(project, path);
              mkdirSync(dirname(file), { recursive: true });
              writeFileSync(file, text, { flag: "wx" });
              chmodSync(file, 0o640);
              // Each workspace gets a node_modules of the box's.
              for (let at = dirname(file); at !== staging; at = dirname(at)) chmodSync(at, 0o2770);
            }
          }),
          () => removeAll(staging),
        );
        const mounts: ReadonlyArray<Mount> = [{ host: staging, box: staging, mode: "rw" }];
        return { staging, project, home, cache, mounts, online: true };
      });

    const fetching = yield* Semaphore.make(1);
    /** Fetches what `plan` names into a store of its own, unless another process was first. */
    const fetch = (key: string, plan: Install, dir: string) =>
      Effect.scoped(
        Effect.gen(function* () {
          const staged = yield* stage(plan.files);
          const { staging, project, home, cache } = staged;
          yield* install("fetch", { ...staged, cwd: project, seconds: FETCH_SECONDS });
          if (readFileSync(join(project, "bun.lock"), "utf8") !== plan.lockfile) {
            return yield* new PartDefect({ reason: "bun changed the lockfile" });
          }
          const needed = neededPackages(plan.lockfile, system, plan.omitsPeers);
          const missing = notFetched(needed, foldersIn(cache));
          if (missing.length > 0) {
            return yield* new PartDefect({
              reason: `bun went on without ${missing.slice(0, 20).join(", ")}`,
            });
          }
          // All but the packages leaves what becomes the store, and is removed later.
          const rest = [project, home].map((from) => ({
            from,
            gone: join(store, workName("trash")),
          }));
          yield* Effect.sync(() => {
            for (const { from, gone } of rest) renameSync(from, gone);
            writeFileSync(join(staging, "complete.json"), JSON.stringify({ key, ...facts }));
            alone(() => {
              // The first to be whole stays: a store is never written again.
              if (existsSync(join(store, key, "cache"))) return void use(key, dir);
              // One that lost its packages is no store.
              if (existsSync(join(store, key))) {
                renameSync(join(store, key), join(store, workName("trash")));
              }
              renameSync(staging, join(store, key));
              use(key, dir);
            });
          });
          return rest.map(({ gone }) => gone);
        }),
      );

    /** The folder of packages of `plan`'s lockfile, kept from removal while the scope is open. */
    const acquire = (
      plan: Install,
      dir: string,
    ): Effect.Effect<string, PartDefect, Scope.Scope> => {
      const key = depsKeyOf(facts, Buffer.from(plan.lockfile), plan.omitsPeers);
      const have = Effect.sync(() => alone(() => use(key, dir)));
      return Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.ignore(
            Effect.try(() => alone(() => db.prepare("DELETE FROM uses WHERE dir = ?").run(dir))),
          ),
        );
        if (!(yield* have)) {
          yield* fetching.withPermit(
            Effect.gen(function* () {
              if (yield* have) return;
              const rest = yield* fetch(key, plan, dir);
              const removal = Effect.forEach(rest, removeAll, { discard: true });
              yield* later(Effect.andThen(removal, tidy));
            }),
          );
        }
        return join(store, key, "cache");
      }).pipe(
        Effect.catchDefect((error) => Effect.fail(error)),
        Effect.mapError(failed(FETCH_FAILED)),
      );
    };

    /**
     * Runs the repository's own commands on the packages just installed (§20): they see what a
     * check does, and write into `modules` and a HOME of their own alone.
     */
    const runAfter = (
      dir: string,
      modules: ReadonlyArray<string>,
      knownSecrets: ReadonlyArray<string>,
    ) =>
      Effect.scoped(
        Effect.gen(function* () {
          const home = join(options.scratch, workName("home"));
          yield* Effect.acquireRelease(
            Effect.sync(() => shared(home)),
            () => discard([home]),
          );
          for (const { command, argv } of options.afterInstall ?? []) {
            const { exit, stdout, stderr, isCut } = yield* runInBox(
              driver,
              {
                argv,
                cwd: dir,
                mounts: [
                  ...tools,
                  { host: dir, box: dir, mode: "ro" },
                  ...[...modules, home].map((path): Mount => ({
                    host: path,
                    box: path,
                    mode: "rw",
                  })),
                ],
                env: { PATH: env.PATH, LANG: env.LANG, HOME: home },
                network: { kind: "none" },
                limits: { ...LIMITS, runtimeMaxSec: AFTER_SECONDS },
              },
              { what: "afterInstall", maxBytes: MAX_OUTPUT, drainMs: options.drainMs },
            );
            if (exit.reason === "exited" && exit.code === 0) continue;
            // The line a cut goes through may be the first part of a secret no rule knows it by.
            const words = [stdout, stderr]
              .map((said) => (isCut ? said.subarray(0, said.lastIndexOf("\n") + 1) : said))
              .join("\n");
            return yield* new PartDefect({
              reason: `afterInstall: ${redactStrings(command, knownSecrets)} ${howItEnded(exit)}: ${endOf(words, knownSecrets)}`,
            });
          }
        }),
      );

    /**
     * Installs into the work tree `dir` and gives back the folders below it a check may write
     * into: vite writes its settings there before it reads them, and what it bundled of the packages.
     * Why it could not holds none of `knownSecrets`.
     */
    const installInto = (
      plan: Install,
      dir: string,
      home: string,
      knownSecrets: ReadonlyArray<string> = [],
    ) =>
      Effect.gen(function* () {
        const cache = yield* acquire(plan, dir);
        const mounts: ReadonlyArray<Mount> = [
          { host: cache, box: cache, mode: "ro" },
          { host: dir, box: dir, mode: "rw" },
          { host: home, box: home, mode: "rw" },
        ];
        yield* install(
          "install",
          { cwd: dir, home, cache, mounts, online: false, seconds: INSTALL_SECONDS },
          knownSecrets,
        );
        const isFolder = (path: string) =>
          lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
        const modules = plan.workspaces
          .map((path) => join(dir, path, "node_modules"))
          .filter(isFolder);
        const writable = modules.flatMap((path) => [join(path, ".vite-temp"), join(path, ".vite")]);
        if (writable.length === 0) return writable;
        const made = yield* runInBox(
          driver,
          {
            argv: ["/bin/mkdir", "--", ...writable],
            cwd: dir,
            mounts: [{ host: dir, box: dir, mode: "rw" }],
            env: { PATH: "/usr/bin:/bin", HOME: home },
            network: { kind: "none" },
            limits: { ...LIMITS, runtimeMaxSec: 30 },
          },
          { what: "vite's folder", maxBytes: MAX_OUTPUT, drainMs: options.drainMs },
        );
        if (made.exit.reason !== "exited" || made.exit.code !== 0) {
          return yield* new PartDefect({ reason: `vite's folder: mkdir ${howItEnded(made.exit)}` });
        }
        if ((options.afterInstall ?? []).length === 0) return writable;
        yield* runAfter(dir, modules, knownSecrets);
        // A check writes into these: not to where a link left in their place leads.
        const isAsItWas = yield* Effect.try({
          try: () => [...modules, ...writable].every(isFolder),
          catch: failed(INSTALL_FAILED),
        });
        if (!isAsItWas) {
          return yield* new PartDefect({ reason: "afterInstall: it moved the packages' folders" });
        }
        return writable;
      }).pipe(
        Effect.mapError((error) =>
          error.detail === undefined ? failed(INSTALL_FAILED)(error) : error,
        ),
      );

    /**
     * Takes what an install that failed left of the packages out of `dir` again, and nothing that
     * is behind a link; fails where some of it stays.
     */
    const takeOut = (plan: Install, dir: string) =>
      Effect.gen(function* () {
        const left = () =>
          plan.workspaces
            .map((path) => join(dir, path, "node_modules"))
            .filter((path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined);
        const found = left();
        if (found.length === 0) return;
        const root = realpathSync.native(dir);
        const isBehindLink = (path: string) =>
          realpathSync.native(dirname(path)) !== join(root, relative(dir, dirname(path)));
        if (found.some(isBehindLink)) {
          return yield* new PartDefect({ reason: "a workspace is behind a link" });
        }
        const { exit } = yield* runInBox(
          driver,
          {
            argv: [
              "/bin/sh",
              "-c",
              'rm -rf -- "$@" 2>/dev/null || { chmod -R u+rwX "$@" 2>/dev/null; rm -rf -- "$@"; }',
              "remove",
              ...found,
            ],
            cwd: dir,
            mounts: [{ host: dir, box: dir, mode: "rw" }],
            env: { PATH: "/usr/bin:/bin", HOME: "/tmp" },
            network: { kind: "none" },
            limits: { ...LIMITS, runtimeMaxSec: INSTALL_SECONDS },
          },
          { what: "removal", maxBytes: MAX_OUTPUT, drainMs: options.drainMs },
        );
        if (left().length > 0) {
          return yield* new PartDefect({ reason: `the box that removes them ${howItEnded(exit)}` });
        }
      }).pipe(
        Effect.catchDefect((error) => Effect.fail(error)),
        Effect.mapError(failed("the packages could not be taken out again")),
      );

    const keptOf = (files: GivenFiles) => keptIn(db, facts, files);

    /** When each version `packages` came to was published, asked of the registry by a box. */
    const dated = (
      packages: ReadonlyArray<PackageChange>,
      staged: Effect.Success<ReturnType<typeof stage>>,
    ) =>
      Effect.gen(function* () {
        const ask = Object.fromEntries(
          packages
            .flatMap(({ name, to }) => (to === undefined ? [] : [[name, to]]))
            .slice(0, MOST_DATED),
        );
        // In the empty HOME: a bunfig.toml of the repository's could have bun run more.
        const out = yield* runBun("dates", ["--no-env-file", "-e", DATES], {
          ...staged,
          cwd: staged.home,
          seconds: 60,
          env: { FCK_ASK: JSON.stringify(ask) },
        }).pipe(
          Effect.map(
            ({ stdout }) =>
              JSON.parse(stdout.toString("utf8")) as Record<string, Record<string, unknown>>,
          ),
          // A day not known is told of as such, and keeps no work back.
          Effect.catchCause(() => Effect.succeed({} as Record<string, Record<string, unknown>>)),
        );
        return packages.map((change): DatedChange => {
          const days = Object.hasOwn(out, change.name) ? out[change.name] : undefined;
          const published = (change.to ?? []).flatMap((version) => {
            const day = days?.[version];
            return typeof day === "string" && DATE.test(day) ? [[version, day] as const] : [];
          });
          return { ...change, published: Object.fromEntries(published) };
        });
      });

    /** Has bun write the lockfile of `plan`, once: the same files get the same one ever after. */
    const write = (plan: Write): Effect.Effect<Written, PartDefect> =>
      Effect.gen(function* () {
        const had = keptOf(plan.files);
        if (had !== undefined && "lockfile" in had) return had;
        const kept = yield* Effect.scoped(
          Effect.gen(function* (): Effect.fn.Return<Kept, PartDefect, Scope.Scope> {
            const staged = yield* stage(plan.files);
            writeFileSync(join(staged.home, ".bunfig.toml"), LEAST_AGE);
            chmodSync(join(staged.home, ".bunfig.toml"), 0o640);
            const { exit, isDone, said, isCut } = yield* runBun(
              "resolve",
              ["install", "--lockfile-only", ...QUIETLY, "--cache-dir", staged.cache],
              { ...staged, cwd: staged.project, seconds: WRITE_SECONDS },
            );
            if (!isDone) {
              // One stopped had not said all, whatever it had (#52, Sol N1).
              const reasons = isCut || exit.reason !== "exited" ? undefined : whyUnresolved(said);
              if (reasons === undefined) return yield* failedRun("resolve", exit, said);
              return { reasons };
            }
            const path = join(staged.project, LOCKFILE);
            const isThere = lstatSync(path, { throwIfNoEntry: false }) !== undefined;
            // Bun takes away the lockfile of a repository that asks for nothing (#52, Sol B1).
            if (!isThere && plan.asksForNothing) {
              const { packages, asked } = packageChanges(plan.base, null, plan.changes);
              const changes = {
                packages: packages.map((one) => ({ ...one, published: {} })),
                asked,
              };
              return { lockfile: null, changes };
            }
            const lockfile = readPlain(path, MAX_LOCK_BYTES);
            const lock = checkBunLock(lockfile);
            if ("why" in lock) {
              return { reasons: [`what the change brings cannot be installed: ${lock.why}`] };
            }
            const { packages, asked } = packageChanges(plan.base, lockfile, plan.changes);
            return { lockfile, changes: { packages: yield* dated(packages, staged), asked } };
          }),
        );
        return alone((): Kept => {
          // The first stays, as a store does: a tree may be sealed with it already.
          const first = keptOf(plan.files);
          if (first !== undefined && "lockfile" in first) return first;
          db.prepare("INSERT OR REPLACE INTO written VALUES (?, ?)").run(
            writtenKeyOf(facts, plan.files),
            JSON.stringify(kept),
          );
          return kept;
        });
      }).pipe(
        Effect.catchDefect((error) => Effect.fail(error)),
        Effect.mapError(failed(WRITE_FAILED)),
        Effect.retry({ times: 1 }),
      );

    yield* tidy;
    return {
      installInto,
      takeOut,
      discard,
      write,
      writtenFor: (files: GivenFiles): Written | undefined => keptOf(files),
    };
  });
// mutator-enable
