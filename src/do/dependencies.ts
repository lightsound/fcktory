import { execFile } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Effect } from "effect";
import type { CliError } from "effect/cli";
import type { LiveConfig } from "../cli/live.ts";
import { BUN_VERSION, messageOf, mountable, refuse } from "../spec/spec-parts.ts";
import { isWithin } from "../sandbox/spec.ts";
import { reasonInJapanese } from "../surface/dependencies.ts";
import { inline, oneLine } from "../surface/name.ts";
import { managerOf } from "../tools/deps/manager.ts";
import { LOCKFILE, planInstall } from "../tools/deps/plan.ts";
import { filesOf } from "../tools/snapshot-runner.ts";
import { TreeDiff, treeStoreLayer } from "../tree/store.ts";
import { onCloud } from "./agents.ts";
import type { Recipe } from "./kit.ts";
import { commandStepsOf, fixesOf, recipeHasStep } from "./recipe.ts";
import type { ResolvedDoSettings } from "./settings.ts";

/*
 * What a plan installs the dependencies of its repository with (docs/design/deps-store.md §15):
 * bun, in the version the repository names, or else its settings do, or else this machine's own,
 * which is kept from then on. Never another in its place: what cannot be is told, and only a check
 * that needs the packages keeps the plan from being made.
 */

type Installed = NonNullable<ResolvedDoSettings["dependencies"]>;

export type DoInstalls =
  /** A repository that asks for nothing. */
  | { readonly kind: "none" }
  | { readonly kind: "unusable"; readonly why: string }
  | {
      readonly kind: "bun";
      readonly dependencies: Installed;
      /** What said which version it is to be. */
      readonly from: "packageManager" | "settings" | "machine";
      readonly lockfile: string;
    };

/** One that comes with a manager of versions may fetch the version asked for first. */
const ASK_MS = 180_000;
const ASK = "console.log(JSON.stringify([process.execPath, Bun.version]))";

/** Whether a path is in one of `repos`, by its own words or by where its links lead. */
export const isOf = (repos: ReadonlyArray<string>, path: string): boolean => {
  const real = (at: string) => {
    try {
      return realpathSync.native(at);
    } catch {
      return resolve(at);
    }
  };
  return repos.some((repo) =>
    [resolve(repo), real(repo)].some((root) =>
      [resolve(path), join(real(dirname(path)), basename(path)), real(path)].some((at) =>
        isWithin(at, root),
      ),
    ),
  );
};

/** The PATH's folders but for the repository's own, as of a `pnpm exec`, and those not absolute. */
const pathWithout = (repos: ReadonlyArray<string>, env: NodeJS.ProcessEnv) =>
  (env.PATH ?? "").split(":").filter((dir) => dir.startsWith("/") && !isOf(repos, dir));

const inPath = (dirs: ReadonlyArray<string>, repos: ReadonlyArray<string>): string | undefined =>
  dirs
    .map((dir) => join(dir, "bun"))
    .find((file) => {
      try {
        const stat = statSync(file);
        return stat.isFile() && (stat.mode & 0o111) !== 0 && !isOf(repos, file);
      } catch {
        return false;
      }
    });

/** What a bun, or what chooses one of its versions and may fetch it, is told of this machine. */
const TOLD = [
  "HOME",
  "TMPDIR",
  "VP_HOME",
  "VOLTA_HOME",
  "PROTO_HOME",
  "ASDF_DIR",
  "ASDF_DATA_DIR",
  "MISE_DATA_DIR",
  "MISE_CONFIG_DIR",
  "MISE_CACHE_DIR",
  "MISE_STATE_DIR",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
];
const toldOf = (env: NodeJS.ProcessEnv, path: ReadonlyArray<string>): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(
    TOLD.flatMap((name) => (env[name] === undefined ? [] : [[name, env[name]]])),
  ),
  PATH: path.join(":"),
});

/** What `bun` says it is: its own file and version. Run in an empty folder, with no repository's settings. */
const askBun = (
  bun: string,
  wanted: string | undefined,
  env: NodeJS.ProcessEnv,
): Effect.Effect<Installed, string> =>
  Effect.scoped(
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "fck-bun-"))),
        (made) => Effect.sync(() => rmSync(made, { recursive: true, force: true })),
      );
      // A shim picks the version by this field.
      const manifest = wanted === undefined ? {} : { packageManager: `bun@${wanted}` };
      writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
      const said = yield* Effect.callback<string, string>((resume) => {
        const child = execFile(
          bun,
          ["--no-env-file", "-e", ASK],
          { cwd: dir, env, encoding: "utf8", timeout: ASK_MS },
          (error, stdout) =>
            resume(error === null ? Effect.succeed(stdout) : Effect.fail(messageOf(error))),
        );
        return Effect.sync(() => void child.kill());
      });
      const [path, version] = yield* Effect.try({
        try: () => JSON.parse(said) as ReadonlyArray<unknown>,
        catch: messageOf,
      });
      if (typeof path !== "string" || typeof version !== "string" || !BUN_VERSION.test(version)) {
        return yield* Effect.fail("it did not say what it is");
      }
      return yield* Effect.try({
        try: () => ({ bun: realpathSync.native(path), version }),
        catch: messageOf,
      });
    }),
  );

/** The bun to install with, or why there is none, and what to do. */
export const findBun = (options: {
  readonly wanted: string | undefined;
  /** `machine.bun` of the settings. */
  readonly configured: string | undefined;
  /** The folders of the repository: it may be a work tree of another. */
  readonly repos: ReadonlyArray<string>;
  readonly platform: LiveConfig["platform"];
  readonly env?: NodeJS.ProcessEnv;
}): Effect.Effect<Installed | { readonly why: string }> =>
  Effect.gen(function* () {
    const { wanted, configured, repos, platform, env = process.env } = options;
    const machine = platform === "mac" ? "この Mac" : "この機械";
    const which = wanted === undefined ? "Bun" : `Bun ${wanted}`;
    const set = `${which} を入れて、共通設定の machine.bun にその実体の場所を書いてください`;
    const path = pathWithout(repos, env);
    const program = configured ?? inPath(path, repos);
    if (program === undefined) return { why: `${machine}に Bun が見つかりません。${set}` };
    const own = (bun: string) => ({
      why: `Bun（${inline(bun)}）がリポの中にあります。リポの外のものを使ってください`,
    });
    // Before it is run: what is the repository's is run in boxes alone.
    if (isOf(repos, program)) return own(program);
    const asked = yield* Effect.result(askBun(program, wanted, toldOf(env, path)));
    if (asked._tag === "Failure") {
      const why = oneLine(asked.failure).slice(0, 300);
      return { why: `${inline(program)} が Bun として動きません（${why}）。${set}` };
    }
    const found = asked.success;
    if (wanted !== undefined && found.version !== wanted) {
      return {
        why: `このリポの Bun は ${wanted} に決まっていますが、${machine}の Bun は ${found.version} です（${inline(found.bun)}）。${set}（版を変えるなら、package.json の packageManager か、リポ設定の bun を直す）`,
      };
    }
    const dir = dirname(found.bun);
    // Every check may read all of the folder it is in, and an AI's work may not reach it.
    if (!mountable(dir) || isWithin(realpathSync.native(homedir()), dir)) {
      return {
        why: `Bun の置き場所 ${inline(dir)} は、検査の箱に見せられない場所です。別のフォルダに置き、共通設定の machine.bun にその場所を書いてください`,
      };
    }
    if (isOf(repos, found.bun)) return own(found.bun);
    return found;
  });

/** Where the cloud machine has its buns, each version in a folder of its own (install-bun.sh). */
export const bunsDir = () => process.env.FCKTORY_BUNS ?? "/opt";
export const bunAt = (version: string, buns = bunsDir()) =>
  join(buns, `bun-${version}`, "bin", "bun");

const readBase = (dirs: Pick<LiveConfig["dirs"], "trees" | "scratch">, baseTreeSha: string) =>
  TreeDiff.use((diff) => filesOf(diff, baseTreeSha)).pipe(
    Effect.provide(treeStoreLayer({ gitDir: dirs.trees, scratch: dirs.scratch })),
    Effect.mapError((error) =>
      refuse(`基準の木の package.json と lockfile を読めません: ${messageOf(error)}`, error),
    ),
  );

/** The lockfile of bun's at the top of the base commit, if it has one. */
export const baseLockfile = (...of: Parameters<typeof readBase>) =>
  Effect.map(readBase(...of), ({ manifests }) => manifests.get(LOCKFILE) ?? undefined);

/** Whether the base commit may be of an app that has a screen: a page, or a manifest of npm's. */
export const mayHaveScreen = (...of: Parameters<typeof readBase>) =>
  Effect.map(readBase(...of), ({ paths }) =>
    paths.some((path) => /(?:^|\/)package\.json$|\.html?$/i.test(path)),
  );

interface LookOptions {
  readonly dirs: Pick<LiveConfig["dirs"], "trees" | "scratch">;
  readonly baseTreeSha: string;
  readonly settings: Pick<ResolvedDoSettings, "bun" | "machine" | "afterInstall">;
  readonly repos: ReadonlyArray<string>;
  readonly platform: LiveConfig["platform"];
}

const look = (options: LookOptions): Effect.Effect<DoInstalls, CliError.UserError> =>
  Effect.gen(function* () {
    const { dirs, settings, repos, platform } = options;
    const base = yield* readBase(dirs, options.baseTreeSha);
    const unusable = (why: string) => ({ kind: "unusable", why }) as const;
    const manager = managerOf(base.paths, base.manifests.get("package.json") ?? undefined);
    if (manager.kind === "none") return manager;
    if (manager.kind === "refused") return unusable(reasonInJapanese(manager.why));
    const wanted = manager.version ?? settings.bun;
    // None of the cloud machine's own is taken for one that nobody named: it could be another there.
    if (onCloud() && wanted === undefined)
      return unusable("このリポの Bun の版が、Mac から届いていません");
    const configured = onCloud() ? bunAt(wanted!) : settings.machine?.bun;
    const found = yield* findBun({ wanted, configured, repos, platform });
    if ("why" in found) return unusable(found.why);
    const planned = planInstall(base, base, found.version);
    if (planned.kind !== "install") {
      const why =
        planned.kind === "refused"
          ? planned.why
          : planned.kind === "sentBack"
            ? planned.reasons.join(" / ")
            : `${LOCKFILE} names nothing`;
      return unusable(reasonInJapanese(why));
    }
    return {
      kind: "bun",
      dependencies: found,
      from:
        manager.version !== undefined
          ? "packageManager"
          : settings.bun !== undefined
            ? "settings"
            : "machine",
      lockfile: planned.lockfile,
    } as const;
  });

/** What the dependencies of the base commit are installed with, and what runs after them. */
export const lookAtDependencies = (
  options: LookOptions,
): Effect.Effect<DoInstalls, CliError.UserError> =>
  Effect.gen(function* () {
    const found = yield* look(options);
    const { afterInstall = [] } = options.settings;
    if (afterInstall.length === 0) return found;
    if (found.kind !== "bun") {
      const why = found.kind === "none" ? "このリポには入れる依存がありません" : found.why;
      return yield* refuse(
        `リポ設定の afterInstall（部品を入れた後に動かすもの）は、fcktory が Bun で依存を入れるリポでしか使えません: ${why}`,
      );
    }
    return { ...found, dependencies: { ...found.dependencies, afterInstall } };
  });

/** Whether a command runs something out of node_modules. */
export const needsModules = (run: ReadonlyArray<string>): boolean =>
  run.some((arg) => /(?:^|\/)node_modules(?:\/|$)/.test(arg));

/** Whether a command is of no use without the bun that installs: it runs that, or what it installs. */
export const needsBun = (
  run: ReadonlyArray<string>,
  toolchain: ResolvedDoSettings["toolchain"],
): boolean =>
  needsModules(run) || (run[0] === "bun" && !Object.hasOwn(toolchain?.commands ?? {}, "bun"));

/** Every check and fix a workflow runs, by the label its owner knows it by. */
export const checksOf = (recipe: Recipe, settings: Pick<ResolvedDoSettings, "tests" | "fixes">) => [
  ...commandStepsOf(recipe).map(({ label, run }) => ({ label, run })),
  ...(recipeHasStep(recipe, "tests") ? (settings.tests ?? []) : []).map((t) => ({
    label: `テスト ${t.id}`,
    run: t.command,
  })),
  ...fixesOf(recipe, settings).map(({ label, run }) => ({
    label: `自動修正 ${label}`,
    run,
    isFix: true,
  })),
];

/** Why no plan is made: a check needs packages that cannot be installed here. */
export const installProblem = (
  recipe: Recipe,
  settings: Pick<ResolvedDoSettings, "tests" | "fixes" | "toolchain">,
  installs: DoInstalls,
): string | undefined => {
  if (installs.kind !== "unusable") return undefined;
  const needing = checksOf(recipe, settings).filter(({ run }) => needsBun(run, settings.toolchain));
  if (needing.length === 0) return undefined;
  return [
    "node_modules か Bun が要る検査がありますが、依存を入れられないため、計画を作れません:",
    ...needing.map(({ label, run }) => `- ${oneLine(label)}: ${run.map(inline).join(" ")}`),
    `理由: ${installs.why}`,
  ].join("\n");
};
