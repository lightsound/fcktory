import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Effect, Option } from "effect";
import { Flag } from "effect/cli";
import { RunRefused } from "../engine/start.ts";
import type { Cast } from "../ir/types.ts";
import type { MachineSettings } from "../replay/show.ts";
import { ReadyGitleaks } from "../sandbox/ai/gitleaks.ts";
import { defaultTokenFile } from "../sandbox/claude/token.ts";
import { isCleanAbsolute } from "../sandbox/spec.ts";
import {
  CLAUDE_DEFAULTS,
  claimStore,
  defaultHome,
  type LiveConfig,
  prepareDirs,
} from "../run/live.ts";
import { bunMount } from "../run/runner-options.ts";
import { candidatesOf, type MachineInput, refuse } from "../spec/spec-parts.ts";

/*
 * The machine `fcktory run` and `fcktory replay` drive on: the flags that say where its CLIs,
 * logins and directories are, and the checks both go through before anything is started.
 */

export const optional = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional);

export const DEFAULT_STATE_DIR = ".fcktory";

export const machineFlags = {
  stateDir: Flag.String("state-dir").pipe(
    Flag.withDescription("Where the database, trees.git, work trees, HOMEs and sockets live"),
    Flag.withDefault(DEFAULT_STATE_DIR),
  ),
  db: optional("db", "The SQLite file (default <state-dir>/factory.db)"),
  workDir: optional("work-dir", "The AI work trees (default <state-dir>/work)"),
  homeDir: optional(
    "home-dir",
    "The throwaway HOMEs (default <state-dir>/homes; Linux /var/lib/fck/box-homes)",
  ),
  brokerDir: optional(
    "broker-dir",
    "The submit sockets (default <state-dir>/broker; short on a Mac)",
  ),
  driver: Flag.Literals("driver", ["auto", "mac", "linux"]).pipe(
    Flag.withDescription("The sandbox driver"),
    Flag.withDefault("auto" as const),
  ),
  claude: optional("claude", "The claude binary as the box sees it"),
  codexDir: optional(
    "codex-dir",
    "codex's install on this machine, bin/codex in it (Linux /opt/fck/vendors/codex)",
  ),
  codexHome: optional(
    "codex-home",
    "The factory's own CODEX_HOME, logged in once (default <state-dir>/codex-home; Linux /var/lib/fck/homes/codex)",
  ),
  agyDir: optional("agy-dir", "The folder of agy 1.6.2 on this machine, agy in it (Mac only)"),
  agyHome: optional(
    "agy-home",
    "The factory's own HOME for agy, logged in once (default <state-dir>/agy-home)",
  ),
  tokenFile: optional(
    "token-file",
    "The claude setup-token file, read by the control plane only (default on a Mac ~/.fcktory-claude/oauth-token, else /var/lib/fck-control/claude-oauth-token)",
  ),
  reserve: Flag.Finite("reserve").pipe(
    Flag.withDescription("The share of each quota window kept back (0 to 1)"),
    Flag.withDefault(0.2),
  ),
  leaseMs: Flag.Int("lease-ms").pipe(
    Flag.withDescription("How long this controller's drive lease lasts unrenewed"),
    Flag.withDefault(30_000),
  ),
};

/** The Linux claude install the VM provides (scripts/lima/provision.sh). */
const LINUX_CLAUDE = { host: "/opt/fck/vendors/claude", box: "/opt/vendors/claude" };

const LINUX_CODEX = { host: "/opt/fck/vendors/codex", box: "/opt/vendors/codex" };

const platformOf = (driver: "auto" | "mac" | "linux") =>
  driver !== "auto"
    ? Effect.succeed(driver)
    : process.platform === "darwin"
      ? Effect.succeed("mac" as const)
      : process.platform === "linux"
        ? Effect.succeed("linux" as const)
        : Effect.fail(refuse(`no sandbox driver for ${process.platform}`));

type Flags = {
  readonly [K in keyof typeof machineFlags]: (typeof machineFlags)[K] extends Flag.Flag<infer A>
    ? A
    : never;
};

const tokenFileOf = (platform: LiveConfig["platform"], given: Option.Option<string>) =>
  resolve(Option.getOrElse(given, () => defaultTokenFile(platform, homedir())));

/** claude's mounts: the default claude's install always comes with it (review #12). */
const claudeMounts = (
  platform: LiveConfig["platform"],
  claude: Flags["claude"],
  mounts: MachineInput["claude"]["mounts"] = [],
) => [
  // Once: a spec that mounts the same box path keeps its own (review #23).
  ...(platform === "linux" &&
  Option.isNone(claude) &&
  !mounts.some((m) => m.box === LINUX_CLAUDE.box)
    ? [LINUX_CLAUDE]
    : []),
  ...mounts,
];

/**
 * All of the flags and a spec that decides how the AIs and checks of a run are run, its defaults
 * filled in and what has no order sorted: paths and numbers, and nothing out of a file. It checks
 * nothing; prepareMachine does.
 */
export const machineSettings = (f: Flags, machine: MachineInput): MachineSettings => {
  const { tools = CLAUDE_DEFAULTS.tools, maxTurns = CLAUDE_DEFAULTS.maxTurns } = machine.claude;
  const driver =
    f.driver !== "auto" ? f.driver : process.platform === "linux" ? "linux" : ("mac" as const);
  const isLinux = driver === "linux";
  const state = resolve(f.stateDir);
  const homeOf = (cli: "codex" | "agy", home: Option.Option<string>) =>
    resolve(Option.getOrElse(home, () => defaultHome(driver, state, cli)));
  const { toolchain, lockfile, dependencies } = machine;
  return {
    driver,
    claude: {
      binary: Option.getOrElse(f.claude, () => (isLinux ? `${LINUX_CLAUDE.box}/bin/claude` : null)),
      tools: tools.toSorted(),
      maxTurns,
      mounts: claudeMounts(driver, f.claude, machine.claude.mounts)
        .map(({ host, box = host }) => ({ host, box }))
        .toSorted((a, b) => (a.box < b.box ? -1 : 1)),
      tokenFile: tokenFileOf(driver, f.tokenFile),
    },
    codex: {
      dir: Option.getOrElse(f.codexDir, () => (isLinux ? LINUX_CODEX.host : null)),
      home: homeOf("codex", f.codexHome),
    },
    agy: { dir: Option.getOrNull(f.agyDir), home: homeOf("agy", f.agyHome) },
    toolchain:
      toolchain === undefined
        ? null
        : {
            commands: toolchain.commands,
            path: toolchain.path,
            mounts: (toolchain.mounts ?? []).toSorted(),
          },
    lockfile,
    ...(dependencies === undefined ? {} : { dependencies }),
    reserve: f.reserve,
  };
};

/**
 * Why a part or the server stopped the run, never empty (review #3: a port in use fails
 * with a ServeError whose message is ""; its cause says why).
 */
export const whyOf = (error: unknown): string => {
  const e = error as { reason?: unknown; message?: unknown; _tag?: unknown; cause?: unknown };
  const own =
    typeof e.reason === "string" ? e.reason : typeof e.message === "string" ? e.message : "";
  if (own !== "") return own;
  const cause = e.cause === undefined ? "" : whyOf(e.cause);
  return (
    [typeof e._tag === "string" ? e._tag : "", cause].filter((w) => w !== "").join(": ") ||
    String(error)
  );
};

/** The same of a run taken back: what it runs with is in its spec, and not on its record. */
export const whyStopped = (
  error: unknown,
  { resume, hasSpec }: { readonly resume: boolean; readonly hasSpec: boolean },
): string =>
  resume && !hasSpec && error instanceof RunRefused && error.code === "toolchain_mismatch"
    ? `${whyOf(error)}; if it was started from a spec with toolchain, lockfile or dependencies, give that same --spec with --resume`
    : whyOf(error);

/**
 * Checks the flags against what is to run, claims the store for as long as the scope lives,
 * and makes the directories. Nothing is made before all that can refuse was looked at.
 */
export const prepareMachine = (
  f: Flags,
  need: {
    /** Whoever may be started: a CLI none of them names may be absent. */
    readonly casts: ReadonlyArray<Cast>;
    /** From the spec; defaults without one. */
    readonly machine: MachineInput | undefined;
    readonly repo: string | undefined;
    readonly resume: boolean;
    readonly shipPrivateKeyFile?: string | undefined;
    readonly reserve: number;
    readonly leaseMs: number;
    readonly say: LiveConfig["say"];
  },
) =>
  Effect.gen(function* () {
    const platform = yield* platformOf(f.driver);
    const claudeOptions = need.machine?.claude ?? {};
    if (Option.isSome(f.claude) && !isCleanAbsolute(f.claude.value)) {
      return yield* refuse(
        `--claude must be a clean absolute path (as the box sees it), not '${f.claude.value}'`,
      );
    }
    const mayRun = (cli: string) =>
      need.casts.some((cast) =>
        Object.values(cast).some((binding) =>
          candidatesOf(binding).some((candidate) => candidate.cli === cli),
        ),
      );
    const needsClaude = need.casts.length === 0 || mayRun("claude");
    const claude = Option.isSome(f.claude)
      ? f.claude.value
      : platform === "linux"
        ? `${LINUX_CLAUDE.box}/bin/claude`
        : needsClaude
          ? yield* refuse("--claude is needed on a Mac (the binary as the box sees it)")
          : undefined;
    const codexDir = Option.getOrUndefined(f.codexDir);
    if (codexDir !== undefined && !isCleanAbsolute(codexDir)) {
      return yield* refuse(`--codex-dir must be a clean absolute path, not '${codexDir}'`);
    }
    if (platform === "mac" && codexDir === undefined && mayRun("codex")) {
      return yield* refuse("--codex-dir is needed on a Mac for a role that may run codex");
    }
    const agyDir = Option.getOrUndefined(f.agyDir);
    const agyRole = mayRun("agy");
    if (platform === "linux" && (agyDir !== undefined || agyRole)) {
      return yield* refuse("fcktory run drives agy on a Mac only");
    }
    if (agyDir !== undefined && !isCleanAbsolute(agyDir)) {
      return yield* refuse(`--agy-dir must be a clean absolute path, not '${agyDir}'`);
    }
    if (agyDir === undefined && agyRole) {
      return yield* refuse("--agy-dir is needed for a role that may run agy");
    }
    const state = resolve(f.stateDir);
    const agy =
      agyDir === undefined
        ? undefined
        : {
            install: { host: agyDir, box: agyDir },
            home: resolve(Option.getOrElse(f.agyHome, () => defaultHome(platform, state, "agy"))),
          };
    const codex =
      platform === "mac" && codexDir === undefined
        ? undefined
        : {
            install:
              platform === "mac"
                ? { host: codexDir!, box: codexDir! }
                : { ...LINUX_CODEX, host: codexDir ?? LINUX_CODEX.host },
            home: resolve(
              Option.getOrElse(f.codexHome, () => defaultHome(platform, state, "codex")),
            ),
          };
    // The control plane's own, apart from what a box may reach (review #8).
    const control = join(state, "control");
    const dirs = {
      db: resolve(Option.getOrElse(f.db, () => join(control, "factory.db"))),
      trees: join(control, "trees.git"),
      scratch: join(control, "scratch"),
      work: resolve(Option.getOrElse(f.workDir, () => join(state, "work"))),
      homes: resolve(
        Option.getOrElse(f.homeDir, () =>
          platform === "linux" ? "/var/lib/fck/box-homes" : join(state, "homes"),
        ),
      ),
      broker: resolve(Option.getOrElse(f.brokerDir, () => join(state, "broker"))),
      checks: join(state, "checks"),
      reports: join(control, "reports"),
      deps: join(state, "deps"),
    };
    // Review #35: a Mac box sees each mount at its own host path.
    const remapped =
      platform === "mac" ? (claudeOptions.mounts ?? []).find((m) => m.box !== m.host) : undefined;
    if (remapped !== undefined) {
      return yield* refuse(
        `on a Mac a claude mount's box must be its host path (${remapped.host}, not ${remapped.box})`,
      );
    }
    // Review #15: one store per machine, claimed for as long as this run lives.
    yield* claimStore(platform, dirs.db);
    const { workerUid } = yield* prepareDirs({
      platform,
      state,
      dirs,
      codex,
      agy,
      repo: need.repo,
      resume: need.resume,
      shipPrivateKeyFile: need.shipPrivateKeyFile,
      extraBoxMounts: [
        ...(claudeOptions.mounts ?? []).map((m) => m.host),
        ...(need.machine?.toolchain?.mounts ?? []),
        ...bunMount(need.machine?.dependencies),
      ],
      tokenFile: tokenFileOf(platform, f.tokenFile),
    });
    const config: Omit<LiveConfig, "gitleaks"> = {
      platform,
      dirs,
      controller: { id: `ctl-${randomUUID()}`, leaseMs: need.leaseMs },
      workerUid,
      ...(claude === undefined ? {} : { claude }),
      ...(codex === undefined ? {} : { codex }),
      ...(agy === undefined ? {} : { agy }),
      tokenFile: tokenFileOf(platform, f.tokenFile),
      reserve: need.reserve,
      toolchain: need.machine?.toolchain,
      lockfile: need.machine?.lockfile ?? null,
      ...(need.machine?.dependencies === undefined
        ? {}
        : { dependencies: need.machine.dependencies }),
      claudeOptions: {
        ...claudeOptions,
        mounts: claudeMounts(platform, f.claude, claudeOptions.mounts),
      },
      say: need.say,
    };
    return config;
  });

/** `config` with gitleaks ready, downloaded if need be: the last thing before an AI is started. */
export const withGitleaks = <A extends object>(config: A) =>
  Effect.gen(function* () {
    const gitleaks = yield* yield* ReadyGitleaks;
    return { ...config, gitleaks };
  }).pipe(Effect.mapError((error) => refuse(error.message, error)));
