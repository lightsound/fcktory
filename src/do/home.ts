import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Effect } from "effect";
import type { CliError } from "effect/cli";
import { comesThrough } from "../cli/comes-through.ts";
import { prepareDirs, type LiveConfig } from "../cli/live.ts";
import { messageOf, refuse } from "../spec/spec-parts.ts";
import { canonicalizeWithMissingTail } from "../sandbox/paths.ts";
import { isWithin } from "../sandbox/spec.ts";
import { inline } from "../surface/name.ts";

/*
 * Where `fcktory do` keeps global and per-repo settings: outside the target repository so AIs
 * working in the repo cannot alter their own rules.
 */

interface DoHomePaths {
  readonly home: string;
  readonly repoRoot: string;
  readonly worktreeRoot: string;
  readonly globalSettingsPath: string;
  readonly repoSettingsPath: string;
}

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

const safeFolderName = (repoRoot: string): string => {
  const cleaned = basename(repoRoot)
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : "repo";
};

const canon = (path: string): string => {
  const real = canonicalizeWithMissingTail(path, (p) => realpathSync.native(p));
  return process.platform === "darwin" ? real.toLowerCase() : real;
};

/** Caller's env without GIT_* variables so git commands inspect only the requested repo. */
const cleanGitEnv = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
});

/** Whether `dir` lies inside a git work tree (ignoring caller GIT_* env). */
export const isInsideGitRepo = (dir: string): boolean => {
  try {
    const out = execFileSync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], {
      encoding: "utf8",
      env: cleanGitEnv(),
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim() === "true";
  } catch {
    return false;
  }
};

/**
 * Resolves a git repository's shared root via `--git-common-dir` so subfolders and linked
 * worktrees map to the same settings file; falls back to `realDir` outside git.
 */
const resolveGitRoots = (
  realDir: string,
): { readonly repoRoot: string; readonly worktreeRoot: string } => {
  try {
    const out = execFileSync(
      "git",
      ["-C", realDir, "rev-parse", "--git-common-dir", "--show-toplevel"],
      { encoding: "utf8", env: cleanGitEnv(), stdio: ["ignore", "pipe", "ignore"] },
    );
    const [commonRaw, toplevelRaw] = out.trim().split("\n");
    if (!commonRaw) return { repoRoot: realDir, worktreeRoot: realDir };
    const commonReal = realpathSync.native(resolve(realDir, commonRaw));
    const repoRoot = basename(commonReal) === ".git" ? dirname(commonReal) : commonReal;
    const worktreeRoot = toplevelRaw
      ? realpathSync.native(resolve(realDir, toplevelRaw))
      : repoRoot;
    return { repoRoot, worktreeRoot };
  } catch {
    return { repoRoot: realDir, worktreeRoot: realDir };
  }
};

const MAC_SOCKET_MAX = 103;
const MAC_SOCKET_SAMPLE = "/x000000000000000000000000.sock";

/** Resolves `FCKTORY_HOME` (default `~/.fcktory`) without requiring a target repository. */
export const resolveDoHome = (
  env: NodeJS.ProcessEnv = process.env,
): Effect.Effect<string, CliError.UserError> => {
  const rawHome = env.FCKTORY_HOME;
  if (rawHome !== undefined && hasControlChar(rawHome)) {
    return Effect.fail(refuse("FCKTORY_HOME contains control characters"));
  }
  return Effect.succeed(
    rawHome !== undefined && rawHome.length > 0 ? resolve(rawHome) : join(homedir(), ".fcktory"),
  );
};

/**
 * Resolves `FCKTORY_HOME` (default `~/.fcktory`), the canonical repo root, and both settings
 * file paths without touching the filesystem. Refuses a home inside the target repository.
 */
export const resolveDoPaths = (options?: {
  readonly repoDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<DoHomePaths, CliError.UserError> =>
  Effect.gen(function* () {
    const home = yield* resolveDoHome(options?.env ?? process.env);

    const targetDir = resolve(options?.repoDir ?? process.cwd());
    const realDir = yield* Effect.try({
      try: () => {
        if (!statSync(targetDir).isDirectory()) throw new Error("not a directory");
        return realpathSync.native(targetDir);
      },
      catch: (error) =>
        refuse(`target repo ${inline(targetDir)} is not a directory: ${messageOf(error)}`, error),
    });

    const { repoRoot, worktreeRoot } = resolveGitRoots(realDir);
    const hash8 = createHash("sha256").update(repoRoot).digest("hex").slice(0, 8);
    const globalSettingsPath = join(home, "settings.json");
    const reposDir = join(home, "repos");
    const repoSettingsPath = join(reposDir, `${safeFolderName(repoRoot)}-${hash8}.json`);

    const roots = worktreeRoot === repoRoot ? [repoRoot] : [repoRoot, worktreeRoot];
    const checked = [
      { label: "FCKTORY_HOME", path: home },
      { label: "global settings", path: globalSettingsPath },
      { label: "repos directory", path: reposDir },
      { label: "repo settings", path: repoSettingsPath },
      { label: "workflows directory", path: join(home, "workflows") },
    ] as const;
    for (const { label, path: target } of checked) {
      const targetCanon = yield* Effect.try({
        try: () => canon(target),
        catch: (error) =>
          refuse(`cannot resolve ${label} ${inline(target)}: ${messageOf(error)}`, error),
      });
      for (const root of roots) {
        if (isWithin(targetCanon, canon(root)) || comesThrough(target, root)) {
          return yield* refuse(
            `${label} (${inline(target)}) must be outside the target repository (${inline(root)}); AIs working inside the repo could otherwise rewrite settings`,
          );
        }
      }
    }

    return {
      home,
      repoRoot,
      worktreeRoot,
      globalSettingsPath,
      repoSettingsPath,
    };
  });

const ensureDir0700 = (dir: string): void => {
  const missing: Array<string> = [];
  for (let at = dir; !existsSync(at); at = dirname(at)) missing.unshift(at);
  for (const made of missing) {
    mkdirSync(made);
    chmodSync(made, 0o700);
  }
};

interface DoStateDirs {
  readonly state: string;
  readonly plans: string;
  readonly dirs: LiveConfig["dirs"];
}

/**
 * Checks macOS Unix socket length before touching the disk, then creates `<home>/state` (via
 * `prepareDirs`) and `<home>/plans` with 0700 permissions.
 */
export const prepareDoStateDirs = (options: {
  readonly home: string;
  readonly platform?: LiveConfig["platform"];
  readonly repoRoot?: string;
  /** Looked at as a run's are: a HOME that is emptied must be the factory's own. */
  readonly codex?: LiveConfig["codex"];
  readonly agy?: LiveConfig["agy"];
}): Effect.Effect<DoStateDirs, CliError.UserError> =>
  Effect.gen(function* () {
    const platform: LiveConfig["platform"] =
      options.platform ??
      (process.platform === "darwin"
        ? "mac"
        : process.platform === "linux"
          ? "linux"
          : yield* refuse(`no sandbox driver for ${process.platform}`));
    const home = resolve(options.home);
    const state = join(home, "state");
    const plans = join(home, "plans");
    const control = join(state, "control");
    const dirs: LiveConfig["dirs"] = {
      db: join(control, "factory.db"),
      trees: join(control, "trees.git"),
      scratch: join(control, "scratch"),
      work: join(state, "work"),
      homes: platform === "linux" ? "/var/lib/fck/box-homes" : join(state, "homes"),
      broker: join(state, "broker"),
      checks: join(state, "checks"),
      reports: join(control, "reports"),
      deps: join(state, "deps"),
    };
    if (platform === "mac") {
      const resolvedBroker = canonicalizeWithMissingTail(dirs.broker, (p) =>
        realpathSync.native(p),
      );
      if (
        [dirs.broker, resolvedBroker].some(
          (dir) => Buffer.byteLength(`${dir}${MAC_SOCKET_SAMPLE}`, "utf8") > MAC_SOCKET_MAX,
        )
      ) {
        return yield* refuse(
          `FCKTORY_HOME (${inline(home)}) が長すぎるため macOS の Unix ソケット上限（${MAC_SOCKET_MAX} バイト）を超えます。FCKTORY_HOME を短いパスにしてください`,
        );
      }
    }
    yield* prepareDirs({
      platform,
      state,
      dirs,
      repo: options.repoRoot,
      resume: false,
      codex: options.codex,
      agy: options.agy,
    });
    yield* Effect.try({
      try: () => {
        ensureDir0700(home);
        ensureDir0700(plans);
      },
      catch: (error) =>
        refuse(`cannot prepare plans directory ${inline(plans)}: ${messageOf(error)}`, error),
    });
    return { state, plans, dirs };
  });
