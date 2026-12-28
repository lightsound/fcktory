import { NodeHttpServer } from "@effect/platform-node";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir, loadavg, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { Context, Effect, Layer, PubSub, Option } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { drive } from "../engine/drive.ts";
import { Controller, PartDefect, Secrets, Shipper } from "../engine/services.ts";
import { RunRefused } from "../engine/start.ts";
import type { EngineState } from "../engine/trail.ts";
import { liveGateDeskLayer } from "../gate/desk.ts";
import type { Cast, GraphIR, RepoPolicy } from "../ir/types.ts";
import { quotaLedgerLayer } from "../quota/ledger.ts";
import { agyAdapter } from "../sandbox/agy/adapter.ts";
import { AGY_HOME } from "../sandbox/agy/policy.ts";
import { ask, hasLogin } from "../sandbox/ai/home.ts";
import { boxExecutorLayer } from "../sandbox/ai/box-executor.ts";
import { gitleaksFinds } from "../sandbox/ai/gitleaks.ts";
import { claudeAdapter } from "../sandbox/claude/adapter.ts";
import { newCapability, socketBrokerHostLayer } from "../sandbox/claude/broker-host.ts";
import { localHomeFs, workerHomeFs } from "../sandbox/claude/ephemeral-home.ts";
import { sweeperLayer } from "../sandbox/claude/sweeper.ts";
import { readClaudeToken } from "../sandbox/claude/token.ts";
import { codexAdapter } from "../sandbox/codex/adapter.ts";
import { CODEX_HOME } from "../sandbox/codex/policy.ts";
import { openCommandDesk } from "../tools/command-desk.ts";
import { linuxBwrapDriver } from "../sandbox/linux/driver.ts";
import { SHARED_GROUP, sharedGid } from "../sandbox/linux/shared-group.ts";
import { asWorker } from "../sandbox/linux/systemd-args.ts";
import { macSeatbeltDriver } from "../sandbox/mac/driver.ts";
import { MAC_LOCKS_DIR, MAC_RECORDS_DIR, macDiskPath } from "../sandbox/mac/own-dirs.ts";
import { SandboxDriver, SandboxError } from "../sandbox/types.ts";
import { Bells, bellsLayer, readRunEvents, readSnapshot } from "../store/events.ts";
import { layer as storeLayer, ReadSql, WriteSql } from "../store/sql.ts";
import { FACTORY_ROUTER_CONFIG, factoryApiLayer } from "../stream/server.ts";
import { openLockWriter } from "../tools/deps/lock-writer.ts";
import { openFixer, settler } from "../tools/fixer.ts";
import { snapshotToolRunnerLayer } from "../tools/snapshot-runner.ts";
import { changedFilesLayer } from "../tree/changed-paths.ts";
import { reviewedFilesLayer } from "../tree/reviewed-files.ts";
import { treeStoreLayer } from "../tree/store.ts";
import { openForReadingAs, openForReadingLocal } from "../tree/worker.ts";
import { inline } from "../surface/name.ts";
import { canonicalizeWithMissingTail } from "../sandbox/paths.ts";
import { isWithin } from "../sandbox/spec.ts";
import type { RunSpecInput } from "./run-spec.ts";
import { macNodeMounts, runnerOptions } from "./runner-options.ts";
import {
  candidatesOf,
  ciProblem,
  type MachineInput,
  refuse,
  resendingStep,
} from "../spec/spec-parts.ts";

/*
 * The production runtime behind `fcktory run` (docs/design/m2-contract.md §18): the M2
 * parts assembled once, as the 3a-5 acceptance does, over one SQLite file and one Bells
 * that drive, the broker and the HTTP/SSE server all share. A shell: its integration tests
 * (test/cli/run.it.test.ts) run it on the Mac and in the Lima VM with a fake claude.
 */

/** A CLI whose login lasts in a HOME of the factory's. */
interface LastingCli {
  readonly install: { readonly host: string; readonly box: string };
  readonly home: string;
}

export interface LiveConfig {
  readonly platform: "mac" | "linux";
  readonly dirs: {
    readonly db: string;
    readonly trees: string;
    readonly scratch: string;
    readonly work: string;
    readonly homes: string;
    readonly broker: string;
    readonly checks: string;
    readonly reports: string;
    /** The packages the checks' lockfiles name, each lockfile's in a folder of its own. */
    readonly deps: string;
  };
  readonly controller: { readonly id: string; readonly leaseMs: number; readonly after?: number };
  /** The box user's UID (Linux), as prepareDirs found it. */
  readonly workerUid: number | undefined;
  readonly claude?: string;
  /** The gitleaks that searches what a box made, ready to run (`withGitleaks`); omitted for zero-AI runs. */
  readonly gitleaks?: string;
  /** codex's install and the factory's CODEX_HOME; none: no role can be bound to codex. */
  readonly codex?: LastingCli;
  /** agy's install and the factory's HOME for it, on a Mac; none: no role can be bound to agy. */
  readonly agy?: LastingCli;
  readonly tokenFile: string;
  readonly reserve: number;
  /** From the spec (or defaults on a resume without one). */
  readonly toolchain: MachineInput["toolchain"];
  readonly lockfile: string | null;
  readonly dependencies?: MachineInput["dependencies"];
  /** The commands that put the work of their steps in order before it is sealed. */
  readonly fixes?: RunSpecInput["fixes"];
  /** The executors whose AIs may run commands on their work. */
  readonly commands?: RunSpecInput["commands"];
  /** The browser those have, a whole kit. */
  readonly browser?: RunSpecInput["browser"];
  readonly claudeOptions: MachineInput["claude"];
  /** Says one line of what happens (a Gate to answer, the server's address). */
  readonly say: (line: Record<string, unknown>) => Effect.Effect<void>;
}

/** The Linux box user, as provisioned (scripts/lima/provision.sh). */
const WORKER = "fck-worker";
/** A Mac socket's path must stay under 104 bytes (sun_path). */
const MAC_SOCKET_MAX = 103;

/**
 * Makes `dir` and each missing parent one by one (review #21): a new parent gets
 * `parentMode`, the directory `mode`, both the shared group when given. A directory that
 * exists is left as its owner set it (review #5).
 */
const ensureDir = (dir: string, mode: number, parentMode: number, gid?: number) => {
  const missing: Array<string> = [];
  for (let at = dir; !existsSync(at); at = dirname(at)) missing.unshift(at);
  for (const made of missing) {
    mkdirSync(made);
    if (gid !== undefined) chownSync(made, -1, gid);
    chmodSync(made, made === dir ? mode : parentMode);
  }
};

/**
 * A path as the disk names it (review #16, #20): the deepest existing ancestor through
 * realpath, and on a Mac as `macDiskPath` has it.
 */
export const canonical = (platform: LiveConfig["platform"], path: string) => {
  if (platform === "mac") return macDiskPath(path);
  return canonicalizeWithMissingTail(path, (p) => realpathSync.native(p));
};

/** Those a run was given. */
export const lastingClis = ({
  codex,
  agy,
}: {
  readonly codex?: LastingCli | undefined;
  readonly agy?: LastingCli | undefined;
}) => [
  ...(codex === undefined ? [] : [{ cli: "codex" as const, ...codex }]),
  ...(agy === undefined ? [] : [{ cli: "agy" as const, ...agy }]),
];

/** What a box of theirs reads or writes. */
export const seenBy = (clis: ReturnType<typeof lastingClis>): ReadonlyArray<string> =>
  clis.flatMap(({ home, install }) => [home, install.host]);

/** Where a person's own logins lie under their HOME: never the factory's to use. */
const OWN_LOGINS = [".codex", ".gemini", ".claude"];

/** The HOME a CLI's login lasts in unless a run says another. */
/** What claude may use, and how far it may go, where a spec does not say. */
export const CLAUDE_DEFAULTS = {
  tools: ["Read", "Edit", "Write", "Glob", "Grep"],
  maxTurns: 12,
  /** Each command it runs is a turn, and so is each look at what it said. */
  maxTurnsWithCommands: 60,
} as const;

export const defaultHome = (
  platform: LiveConfig["platform"],
  state: string,
  cli: "codex" | "agy",
): string =>
  platform === "linux" && cli === "codex" ? "/var/lib/fck/homes/codex" : join(state, `${cli}-home`);

/** This user's own, whatever HOME, TMPDIR and the state directory say; no box sees it. */
const homeLocks = (platform: LiveConfig["platform"]) =>
  platform === "linux" ? "/var/lib/fck-control/codex-locks" : MAC_LOCKS_DIR;

/**
 * The lock on a CLI's lasting HOME: one per directory on the disk (its device and inode), however
 * its path is written.
 */
export const homeLockFile = (platform: LiveConfig["platform"], home: string) => {
  const found = statSync(home, { bigint: true, throwIfNoEntry: false });
  const same = found === undefined ? canonical(platform, home) : `${found.dev}:${found.ino}`;
  const name = createHash("sha256").update(same).digest("hex").slice(0, 32);
  return join(homeLocks(platform), `${name}.lock`);
};

/**
 * Makes the state directories (review #8). The control plane's own (the database,
 * trees.git, its scratch and the reports) are 0700; on Linux only the work trees, the
 * sockets and the checks' trees are shared with the box's UID, through the setgid fck-tree
 * group (2770), and the state directory itself only lets it pass (2750). Everything that
 * can refuse is looked at before anything is made (review #17, #22).
 */
/** System paths readable by every macOS Seatbelt box (src/sandbox/mac/sbpl.ts SYSTEM). */
const MAC_SEATBELT_SYSTEM_READS = [
  "/usr",
  "/bin",
  "/sbin",
  "/System",
  "/private/var/db/dyld",
  "/private/var/db/timezone",
  "/private/var/select",
] as const;

/** Every implicit read-only path a macOS box receives: Seatbelt SYSTEM, NODE_PREFIX, and macNodeMounts. */
export const implicitMacBoxReads = (nodePath: string): ReadonlyArray<string> => [
  ...MAC_SEATBELT_SYSTEM_READS,
  dirname(dirname(nodePath)),
  ...macNodeMounts(nodePath),
];

export const prepareDirs = (config: {
  readonly platform: "mac" | "linux";
  readonly state: string;
  readonly dirs: LiveConfig["dirs"];
  readonly codex?: LiveConfig["codex"] | undefined;
  readonly agy?: LiveConfig["agy"] | undefined;
  readonly repo: string | undefined;
  readonly resume: boolean;
  readonly shipPrivateKeyFile?: string | undefined;
  readonly extraBoxMounts?: ReadonlyArray<string> | undefined;
  readonly tokenFile?: string | undefined;
}) =>
  Effect.try({
    try: () => {
      const { dirs, platform, state } = config;
      const control = [dirname(dirs.db), dirname(dirs.trees), dirs.scratch, dirs.reports];
      const shared = [dirs.work, dirs.broker, dirs.checks, dirs.deps];
      const at = (path: string) => canonical(platform, path);
      const clis = lastingClis(config);
      const seen = seenBy(clis);
      // Whichever CLIs this run was given: another run's login may be there (M4-2i-4 audit 1).
      const own = OWN_LOGINS.map((name) => join(homedir(), name));
      const defaults = (["codex", "agy"] as const).map((cli) => ({
        cli,
        home: defaultHome(platform, state, cli),
      }));
      const overlap = (a: string, b: string) => isWithin(at(a), at(b)) || isWithin(at(b), at(a));
      for (const { cli, home, install } of clis) {
        const others = clis.filter((other) => other.cli !== cli);
        // Each run empties the HOME, and a box writes there: never a person's login, nor
        // what another box or the control plane uses.
        const mine = own.find((dir) => overlap(home, dir));
        if (mine !== undefined) {
          throw `--${cli}-home ${home} must be the factory's, not your own ${mine}`;
        }
        const taken = [
          ...control,
          ...shared,
          dirs.homes,
          homeLocks(platform),
          ...[...others, ...defaults.filter((kept) => kept.cli !== cli)].map((kept) => kept.home),
        ];
        if (platform === "mac") taken.push(MAC_RECORDS_DIR);
        const near = [
          ...taken,
          install.host,
          ...others.map((other) => other.install.host),
          ...(config.extraBoxMounts ?? []),
        ].find((dir) => overlap(home, dir));
        if (near !== undefined || isWithin(at(state), at(home))) {
          throw `--${cli}-home ${home} must be apart from ${near ?? state}`;
        }
        if (config.repo !== undefined && isWithin(at(config.repo), at(home))) {
          throw `--${cli}-home ${home} must be apart from the spec's repo ${config.repo}`;
        }
        // The box reads its install, and no box may write it.
        const shown = [...taken, ...defaults.map((kept) => kept.home), ...own].find((dir) =>
          overlap(install.host, dir),
        );
        if (shown !== undefined) {
          throw `--${cli}-dir ${install.host} must be apart from ${shown}`;
        }
      }
      const { tokenFile } = config;
      if (tokenFile !== undefined) {
        const exposed = seen.find((dir) => isWithin(at(tokenFile), at(dir)));
        if (exposed !== undefined) throw `--token-file ${tokenFile} must not be inside ${exposed}`;
      }
      // A state inside the repository would be in its base tree (review #1, #9, #16, #20).
      if (config.repo !== undefined) {
        const repo = at(config.repo);
        const inside = [
          state,
          ...control,
          ...shared,
          dirs.homes,
          ...clis.map(({ home }) => home),
        ].find((dir) => isWithin(at(dir), repo));
        if (inside !== undefined) {
          throw `${inside} is inside the spec's repo ${config.repo}; put --state-dir (and the other directories) outside it`;
        }
        // Nor may what a box runs come from the repo, which a run's work changes.
        const within = clis.find(({ install }) => overlap(install.host, repo));
        if (within !== undefined) {
          throw `--${within.cli}-dir ${within.install.host} must be apart from the spec's repo ${config.repo}`;
        }
      }
      if (config.shipPrivateKeyFile !== undefined) {
        const key = at(config.shipPrivateKeyFile);
        // Include implicit read-only box mounts (Seatbelt SYSTEM, NODE_PREFIX, macNodeMounts / Linux claude).
        const implicitBoxMounts =
          platform === "mac"
            ? [
                ...implicitMacBoxReads(realpathSync(process.execPath)),
                ...implicitMacBoxReads(process.execPath),
              ]
            : ["/opt/fck/vendors/claude"];
        const exposed = [
          ...(config.repo === undefined ? [] : [config.repo]),
          ...shared,
          dirs.homes,
          ...seen,
          ...implicitBoxMounts,
          ...(config.extraBoxMounts ?? []),
        ].find((dir) => isWithin(key, at(dir)));
        if (exposed !== undefined) {
          throw `ship.privateKeyFile (${config.shipPrivateKeyFile}) must not be inside box-accessible path ${exposed}`;
        }
      }
      if (config.resume && !existsSync(dirs.db)) {
        throw `no database at ${dirs.db}: nothing to resume (pass the --state-dir or --db the run used)`;
      }
      // Review #18, #24, #30: the control plane's directories are its own: never the state
      // itself nor above it (its missing parents are made 2750 for the boxes to pass), and
      // neither in nor above a directory the boxes share or their HOMEs.
      const boxes = [...shared, dirs.homes].map(at);
      const exposed = control.find((dir) => {
        const c = at(dir);
        return isWithin(at(state), c) || boxes.some((b) => isWithin(c, b) || isWithin(b, c));
      });
      if (exposed !== undefined) {
        throw `${exposed} would be readable by the boxes; keep --db inside <state-dir>/control or another directory of this user's alone`;
      }
      if (platform === "mac") {
        // The socket path in UTF-8 bytes (review #22), as bound (the path as given, review
        // #26, #34) and as resolved.
        const name = "/x000000000000000000000000.sock";
        const resolved = canonicalizeWithMissingTail(dirs.broker, (p) => realpathSync.native(p));
        if (
          [dirs.broker, resolved].some(
            (dir) => Buffer.byteLength(`${dir}${name}`, "utf8") > MAC_SOCKET_MAX,
          )
        ) {
          throw `the broker directory ${dirs.broker} is too long for a Unix socket; pass a short --broker-dir`;
        }
        for (const dir of [state, ...control, ...shared]) ensureDir(dir, 0o700, 0o700);
        return { workerUid: undefined };
      }
      // The group as provision.sh made it: a local group, read from /etc/group.
      const gid = sharedGid();
      const workerUid = Number(execFileSync("id", ["-u", WORKER], { encoding: "utf8" }).trim());
      if (gid === undefined || !Number.isSafeInteger(workerUid)) {
        throw `no ${WORKER} user or ${SHARED_GROUP} group here (scripts/lima/provision.sh)`;
      }
      // Review #18: one that exists already must be this user's alone.
      const uid = process.getuid?.();
      const open = control.find((dir) => {
        if (!existsSync(dir)) return false;
        const stat = statSync(dir);
        return stat.uid !== uid || (stat.mode & 0o077) !== 0;
      });
      if (open !== undefined) {
        throw `${open} is not this user's alone (0700); the database and trees.git must not be readable by the boxes`;
      }
      // Review #21, #29, #36, before anything is made: the box's UID must write each shared
      // directory that exists, and pass to where a missing one will be made (it is made
      // 2770 with 2750 parents in fck-tree); it makes its HOMEs itself, so it must write
      // there or where they will be made.
      const workerCan = (write: boolean, dir: string) => {
        const test = write ? ["-w", dir, "-a", "-x", dir] : ["-x", dir];
        const [file, ...args] = asWorker(WORKER, workerUid, ["test", ...test]);
        try {
          execFileSync(file!, args, { stdio: "ignore" });
          return true;
        } catch {
          return false;
        }
      };
      const existing = (dir: string) => {
        let at = dir;
        while (!existsSync(at)) at = dirname(at);
        return at;
      };
      const unreachable = [
        ...shared.map((dir) =>
          existsSync(dir)
            ? { dir, ok: workerCan(true, dir) }
            : { dir, ok: workerCan(false, existing(dir)) },
        ),
        { dir: dirs.homes, ok: workerCan(true, existing(dirs.homes)) },
      ].find((check) => !check.ok);
      if (unreachable !== undefined) {
        throw `${WORKER} cannot reach ${unreachable.dir} (it needs the ${SHARED_GROUP} group's rwx on it, or x on the directory it will be made in, and x on its parents)`;
      }
      ensureDir(state, 0o2750, 0o2750, gid);
      for (const dir of control) ensureDir(dir, 0o700, 0o700);
      for (const dir of shared) ensureDir(dir, 0o2770, 0o2750, gid);
      return { workerUid };
    },
    catch: (error) =>
      refuse(
        typeof error === "string" ? error : `cannot make the state directories: ${String(error)}`,
        error,
      ),
  });

/** The Shipper of a run that has none: whatever asks it to ship breaks the run. */
export const noShipping = (reason: string): Layer.Layer<Shipper> =>
  Layer.succeed(Shipper, { ship: () => Effect.fail(new PartDefect({ reason })) });

/** The store and its Bells: all it takes to read a run's log. */
export const liveStore = ({ dirs }: Pick<LiveConfig, "dirs">) =>
  Layer.merge(storeLayer(dirs.db), bellsLayer);

/** Every part drive needs, over one store and one Bells; what ships is the caller's to say. */
export const livePartsLayer = (
  config: LiveConfig,
  shipper: Layer.Layer<Shipper, never, SandboxDriver>,
) => {
  const { dirs, platform } = config;
  // Seatbelt matches a socket's real path only: a box could not submit to one under a symlink
  // (`/tmp`; M4-2c audit 2, Opus R4). `prepareDirs` has looked at it as given.
  const broker = canonicalizeWithMissingTail(dirs.broker, (p) => realpathSync.native(p));
  const store = liveStore(config);
  const uid = config.workerUid;
  const linux =
    platform === "linux" && uid !== undefined
      ? (() => {
          const as = (argv: ReadonlyArray<string>) => asWorker(WORKER, uid, argv);
          return {
            homeFs: workerHomeFs(as),
            openWork: openForReadingAs(WORKER, as),
            // This user cannot kill a command of the worker's: it ends by itself in time.
            asBounded: (argv: ReadonlyArray<string>) =>
              as(["/usr/bin/timeout", "-k", "1", "10", ...argv]),
          };
        })()
      : undefined;
  const homeFs = linux?.homeFs ?? localHomeFs;
  const openWork = linux?.openWork ?? openForReadingLocal;
  // The boxes carry the controller's generation: its sweep must know them as its own.
  const driver =
    platform === "linux"
      ? linuxBwrapDriver({ controllerId: config.controller.id })
      : macSeatbeltDriver({ controllerId: config.controller.id });
  const trees = treeStoreLayer({
    gitDir: dirs.trees,
    scratch: dirs.scratch,
    groupWritable: platform === "linux",
    openForReading: openWork,
  });
  const controller = Layer.succeed(Controller, {
    ...config.controller,
    late: (news) => config.say({ event: "lease.late", ...news, load: loadavg()[0]! }),
  });
  const base = Layer.mergeAll(driver, trees, store, controller);
  const capabilities = new Map<string, string>();
  const sweepOptions = {
    workRoot: dirs.work,
    homeRoot: dirs.homes,
    homeFs,
    openWork,
    brokerDir: broker,
  };
  const parts = Layer.mergeAll(
    Layer.unwrap(
      Effect.gen(function* () {
        const { alive, boxTools } = yield* SandboxDriver;
        // By the options of the runner below: a check finds what was written for its tree.
        const writer =
          config.dependencies === undefined || config.gitleaks === undefined
            ? undefined
            : yield* openLockWriter(runnerOptions({ ...config, node: boxTools.node }));
        const { fixes = [] } = config;
        const fixer =
          fixes.length === 0
            ? undefined
            : yield* openFixer(runnerOptions({ ...config, node: boxTools.node }));
        const { commands: executors = [] } = config;
        const desk =
          executors.length === 0
            ? undefined
            : yield* openCommandDesk(
                runnerOptions({ ...config, node: boxTools.node }),
                config.browser,
              );
        const given = (config.claudeOptions.mounts ?? []).map((m) => ({
          host: m.host,
          box: m.box ?? m.host,
          mode: "ro" as const,
        }));
        // Review #33: on a Mac the AI Box runs the MCP bridge on this node too, so it reads
        // what the node needs (a Homebrew node's other kegs), unless the spec mounts it.
        const node =
          platform === "mac"
            ? macNodeMounts(boxTools.node)
                .filter((dir) => !given.some((m) => isWithin(dir, m.box)))
                .map((dir) => ({ host: dir, box: dir, mode: "ro" as const }))
            : [];
        const claude =
          config.claude === undefined
            ? undefined
            : claudeAdapter({
                claude: config.claude,
                mounts: [...node, ...given],
                tools: config.claudeOptions.tools ?? CLAUDE_DEFAULTS.tools,
                maxTurns: config.claudeOptions.maxTurns ?? CLAUDE_DEFAULTS.maxTurns,
                maxTurnsWithCommands:
                  config.claudeOptions.maxTurns ?? CLAUDE_DEFAULTS.maxTurnsWithCommands,
                homeRoot: dirs.homes,
                homeFs,
                tokenFile: config.tokenFile,
              });
        const aliveBoxes =
          alive ??
          Effect.fail(new SandboxError({ kind: "Unsupported", message: "cannot list the boxes" }));
        // One list: the broker looks for the secrets of the adapter that runs the box.
        const adapters = [
          ...(claude === undefined ? [] : [claude]),
          ...(config.codex === undefined
            ? []
            : [
                codexAdapter({
                  ...config.codex,
                  mounts: node,
                  homeFs,
                  lockFile: () => homeLockFile(platform, config.codex!.home),
                  aliveBoxes,
                  ...(linux === undefined ? {} : { as: linux.asBounded }),
                }),
              ]),
          ...(config.agy === undefined
            ? []
            : [
                agyAdapter({
                  ...config.agy,
                  mounts: node,
                  homeFs,
                  lockFile: () => homeLockFile(platform, config.agy!.home),
                  aliveBoxes,
                  // A Mac box sees each path as the disk has it.
                  realPath: (path) => realpathSync.native(path),
                }),
              ]),
        ];
        return Layer.merge(
          boxExecutorLayer({
            adapters,
            workRoot: dirs.work,
            openWork,
            limits: { memoryMaxBytes: 2 ** 31, tasksMax: 256, cpuQuotaPercent: 200 },
            ...(writer === undefined && fixer === undefined
              ? {}
              : settler({
                  fixes,
                  ...(writer === undefined ? {} : { writer }),
                  ...(fixer === undefined ? {} : { fixer }),
                })),
            ...(desk === undefined ? {} : { commands: { desk, executors } }),
            findsSecrets:
              config.gitleaks === undefined
                ? () => Effect.fail(new PartDefect({ reason: "gitleaks is not prepared" }))
                : gitleaksFinds(config.gitleaks),
          }),
          socketBrokerHostLayer({
            dir: broker,
            adapters,
            ...(desk === undefined ? {} : { commands: desk }),
          }),
        );
      }),
    ),
    Layer.unwrap(
      Effect.gen(function* () {
        const { boxTools } = yield* SandboxDriver;
        return snapshotToolRunnerLayer(runnerOptions({ ...config, node: boxTools.node }));
      }),
    ),
    // Pin the tree, assess risk, write the focused diff, and announce the Gate on stdout.
    liveGateDeskLayer({ reportsDir: dirs.reports, say: config.say }),
    shipper,
    changedFilesLayer,
    reviewedFilesLayer,
    Layer.succeed(Secrets, {
      capability: (execId) =>
        Effect.sync(() => {
          const known = capabilities.get(execId) ?? newCapability();
          capabilities.set(execId, known);
          return known;
        }),
    }),
    quotaLedgerLayer({ reserveRemaining: config.reserve }),
    // Review #15, #31: the driver's sweep reclaims every box whose controller holds no live
    // lease in this store (and with it a box's leftovers: Linux's options file, a failed
    // unit, a Mac record). One store per machine (§13), so claimStore refuses a second.
    sweeperLayer(sweepOptions),
  ).pipe(Layer.provideMerge(base));
  return parts;
};

/**
 * The FactoryApi on `host:port` over the store and Bells already built (drive's own), for
 * as long as the scope lives. Returns the address it listens on.
 */
export const serveHere = (host: string, port: number, ownerToken: string) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<WriteSql | ReadSql | Bells>();
    const server = createServer();
    const built = yield* Layer.build(
      // No request or listen logs: with --json, stdout is one JSON object per line (review #2).
      HttpRouter.serve(factoryApiLayer(ownerToken), {
        routerConfig: FACTORY_ROUTER_CONFIG,
        disableLogger: true,
        disableListenLog: true,
      }).pipe(
        Layer.provide(Layer.succeedContext(context)),
        Layer.provideMerge(NodeHttpServer.layer(() => server, { host, port })),
      ),
    );
    // Audit B4: an SSE stream never ends by itself, and server.close() waits for every
    // connection. Added after the build, this runs first when the scope closes: a short
    // grace for the last frames, then every connection is cut so close() can finish.
    yield* Effect.addFinalizer(() =>
      Effect.andThen(
        Effect.sleep(SSE_CLOSE_GRACE_MS),
        Effect.sync(() => server.closeAllConnections()),
      ),
    );
    const address = Context.get(built, HttpServer.HttpServer).address as {
      readonly hostname?: string;
      readonly port?: number;
    };
    return { host: address.hostname ?? host, port: address.port ?? port };
  });

/** How long open streams get to take their last frames when the server stops. */
const SSE_CLOSE_GRACE_MS = 200;

/** Where each running fcktory run says which store it drives (one file per process). */
const STORES_DIR = join(realpathSync(tmpdir()), "fck-stores");

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
};

/**
 * Review #15: the driver's sweep sees every box on the machine but only this store's
 * leases, so a second store's run would have its boxes reclaimed. M2 runs one store per
 * machine (§13): a run refuses to start while a run of another store is alive, and says
 * which store it drives for as long as its scope lives.
 */
export const claimStore = (platform: LiveConfig["platform"], db: string) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const mine = canonical(platform, db);
        mkdirSync(STORES_DIR, { recursive: true, mode: 0o700 });
        for (const name of readdirSync(STORES_DIR)) {
          const pid = Number(name.replace(/\.json$/, ""));
          if (!Number.isSafeInteger(pid) || pid === process.pid) continue;
          if (!isRunning(pid)) {
            rmSync(join(STORES_DIR, name), { force: true });
            continue;
          }
          const other = (() => {
            try {
              return (JSON.parse(readFileSync(join(STORES_DIR, name), "utf8")) as { db?: unknown })
                .db;
            } catch {
              return undefined;
            }
          })();
          if (typeof other === "string" && other !== mine) {
            throw `another fcktory run (pid ${pid}) drives the store ${other}; M2 runs one store per machine, so wait for it or use its --state-dir`;
          }
        }
        const file = join(STORES_DIR, `${process.pid}.json`);
        writeFileSync(file, JSON.stringify({ db: mine }), { mode: 0o600 });
        return file;
      },
      catch: (error) =>
        refuse(
          typeof error === "string" ? error : `cannot claim the store: ${String(error)}`,
          error,
        ),
    }),
    (file) => Effect.sync(() => rmSync(file, { force: true })),
  );

/** Whether a living process says that it drives the store `db`, whichever run of it. */
export const isStoreClaimed = (db: string): boolean => {
  const own = canonical(process.platform === "darwin" ? "mac" : "linux", db);
  return (existsSync(STORES_DIR) ? readdirSync(STORES_DIR) : []).some((name) => {
    const pid = Number(name.replace(/\.json$/, ""));
    if (!Number.isSafeInteger(pid) || !isRunning(pid)) return false;
    try {
      const said = readFileSync(join(STORES_DIR, name), "utf8");
      return (JSON.parse(said) as { db?: unknown }).db === own;
    } catch {
      // It is being written, or was just taken away.
      return true;
    }
  });
};

/**
 * A run's status as the CLI reports it: a running run whose Gate is open waits on it, and one
 * that stopped for a quota is suspended.
 */
export const statusOf = ({ run }: EngineState) => {
  if (run.status !== "running") return run.status;
  if (Object.values(run.gates).some((gate) => gate.status === "open")) return "waiting_gate";
  return run.held?.mode === "suspended" ? "suspended" : run.status;
};

/**
 * drive, waiting first for a lease another controller still holds (a killed one's runs
 * out within its length): until `waitMs` has passed, a refusal for that reason is tried
 * again a second later.
 */
export const driveWhenFree = (runId: string, waitMs: number, say: LiveConfig["say"]) =>
  Effect.gen(function* () {
    const deadline = Date.now() + waitMs;
    let told = false;
    for (;;) {
      const result = yield* Effect.result(drive(runId, "live"));
      if (result._tag === "Success") return result.success;
      const error = result.failure;
      if (!(error instanceof RunRefused && error.code === "lease_held" && Date.now() < deadline)) {
        return yield* Effect.fail(error);
      }
      if (!told) yield* say({ event: "lease.waiting", runId, reason: error.reason });
      told = true;
      yield* Effect.sleep(1000);
    }
  });

/** When the run's drive lease runs out (0 if it has none), for --resume's wait (review #4). */
export const leaseExpiry = (runId: string) =>
  Effect.gen(function* () {
    const sql = yield* ReadSql;
    const rows = yield* sql<{ readonly expiresAt: number }>`SELECT expires_at AS expiresAt
      FROM drive_leases WHERE run_id = ${runId}`;
    return rows[0]?.expiresAt ?? 0;
  }).pipe(Effect.orDie);

/** Waits until the run's log moves past `asOfSeq` (a bell, or a look each second). */
export const untilLogMoves = (runId: string, asOfSeq: number) =>
  Effect.scoped(
    Effect.gen(function* () {
      const bell = yield* PubSub.subscribe((yield* Bells).durable);
      for (;;) {
        const page = yield* Effect.orDie(readRunEvents(runId, asOfSeq));
        if (page.length > 0) return;
        yield* Effect.raceFirst(Effect.asVoid(PubSub.take(bell)), Effect.sleep(1000));
      }
    }),
  );

/**
 * Why the recorded run may not be taken back with the CLIs this one was given, as a new run's
 * spec is looked at: a step that would send agy its prompt again, or a role that may run a CLI
 * that is not there. Nor may a replay, nor in CI what only its owner may start.
 */
export const recordedProblem = (runId: string, missing: ReadonlyArray<string>) =>
  Effect.map(Effect.orDie(readRunEvents(runId, 0)), ([first]) => {
    if (first?.type !== "run.created") return undefined;
    // This would build the parts that ship; a replay's own entry has none (m4-council-replay.md §4).
    if (first.data.replay !== undefined)
      return `run '${runId}' is a replay: only fcktory replay goes on with it`;
    const cast = first.data.cast as Cast;
    const inCi = ciProblem(cast, first.data.policy as unknown as RepoPolicy);
    if (inCi !== undefined) return `run '${runId}' cannot be resumed: ${inCi}`;
    const resending = resendingStep(first.data.graph as GraphIR, cast);
    if (resending !== undefined) {
      return `run '${runId}' cannot be resumed: ${resending}, and start a new run from that spec`;
    }
    for (const cli of missing) {
      const role = Object.entries(cast).find(([, binding]) =>
        candidatesOf(binding).some((candidate) => candidate.cli === cli),
      )?.[0];
      if (role !== undefined) {
        const flags =
          cli === "claude" ? "--claude" : `--${cli}-dir (and the --${cli}-home it used)`;
        return `run '${runId}' may run ${inline(role)} on ${cli}; pass ${flags} when resuming`;
      }
    }
    return undefined;
  });

/**
 * What a run recorded of who runs it, and what it does when a quota runs out; `isOver`: it has
 * ended, so none of them is started again.
 */
export const recordedSettings = (runId: string) =>
  Effect.gen(function* () {
    const [first] = yield* Effect.orDie(readRunEvents(runId, 0));
    if (first?.type !== "run.created") return undefined;
    const { graph, cast, quota, review } = first.data;
    const found = Option.getOrUndefined(yield* Effect.orDie(readSnapshot(runId)));
    const status = found?.state.status ?? "running";
    return {
      graph: graph as GraphIR,
      cast: cast as Cast,
      quota,
      review,
      isOver: status !== "running" && status !== "none",
    };
  });

const LOGIN_CHECK_MS = 10_000;

/** One this user may not look at is left for the box to find. */
const isFile = (path: string): boolean => {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
  } catch (error) {
    return (error as { code?: unknown }).code === "EACCES";
  }
};

/**
 * Why a CLI some AI of the run may be started on, its role's fallbacks too, could not run: its
 * install or its login is not there. Looked at before the run starts, for a switch may come
 * hours later with nobody watching. No CLI is run and no login's content told.
 */
export const loginProblem = (
  { graph, cast }: { readonly graph: GraphIR; readonly cast: Cast },
  config: Pick<
    LiveConfig,
    "claude" | "claudeOptions" | "tokenFile" | "codex" | "agy" | "workerUid"
  >,
) =>
  Effect.gen(function* () {
    const used = new Set(
      Object.values(graph.nodes).flatMap((node) => {
        const binding = node.kind === "ai" ? cast[node.role] : undefined;
        return binding === undefined ? [] : candidatesOf(binding).map(({ cli }) => cli);
      }),
    );
    if (used.has("claude")) {
      const { claude } = config;
      if (claude === undefined)
        return "--claude is needed on a Mac (the binary as the box sees it)";
      const mount = (config.claudeOptions.mounts ?? []).findLast(({ box }) =>
        isWithin(claude, box ?? ""),
      );
      const host =
        mount === undefined ? claude : join(mount.host, relative(mount.box ?? "", claude));
      if (!isFile(host)) return `--claude ${claude}: no claude there, and a role may run it`;
      const token = yield* Effect.result(readClaudeToken(config.tokenFile));
      if (token._tag === "Failure")
        return `a role may run claude, whose login is not usable (--token-file): ${token.failure.message}`;
    }
    const { workerUid } = config;
    for (const { cli, install, home } of lastingClis(config)) {
      if (!used.has(cli)) continue;
      const { file, layout } = LASTING[cli];
      if (!isFile(join(install.host, file)))
        return `--${cli}-dir ${install.host}: no ${file} there, and a role may run ${cli}`;
      const look = hasLogin(home, layout);
      const { code } = yield* ask(
        workerUid === undefined ? look : asWorker(WORKER, workerUid, look),
        LOGIN_CHECK_MS,
      );
      if (code !== 0)
        return `a role may run ${cli}, but the factory's login for it is not in --${cli}-home ${home}`;
    }
    return undefined;
  });

/** Where each CLI is in its install, and what its HOME keeps. */
const LASTING = {
  codex: { file: join("bin", "codex"), layout: CODEX_HOME },
  agy: { file: "agy", layout: AGY_HOME },
} as const;
