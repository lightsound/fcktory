import { realpathSync } from "node:fs";
import { basename } from "node:path";
import { Console, Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { captureDoBase, releaseDoBase } from "../do/base.ts";
import { lookAtDependencies } from "../do/dependencies.ts";
import {
  candidatesIn,
  createFindId,
  listOf,
  saveFind,
  savePicked,
  tryChecks,
} from "../do/find-checks.ts";
import { prepareDoStateDirs, resolveDoHome } from "../do/home.ts";
import {
  applyMachineDefaults,
  ensureMacGitShim,
  hasCltGit,
  loadDoSettings,
} from "../do/settings.ts";
import { shownJson } from "../surface/name.ts";
import { refuse } from "../spec/spec-parts.ts";

/* `fcktory do checks`: what a repository may be checked with, and which of it always is. */

const findCommand = Command.make(
  "find",
  {
    repo: Flag.String("repo").pipe(
      Flag.withDescription("Target repository directory (defaults to the current directory)"),
      Flag.optional,
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDescription("Emit machine-readable JSON output"),
      Flag.withDefault(false),
    ),
  },
  ({ repo, json }) =>
    Effect.gen(function* () {
      const platform =
        process.platform === "darwin"
          ? "mac"
          : process.platform === "linux"
            ? "linux"
            : yield* refuse(`no sandbox driver for ${process.platform}`);
      const loaded = yield* loadDoSettings(Option.isSome(repo) ? { repoDir: repo.value } : {});
      const { home, repoRoot, worktreeRoot } = loaded;
      const { dirs } = yield* prepareDoStateDirs({ home, platform, repoRoot });
      const cltGit = platform === "mac" && hasCltGit();
      if (cltGit && loaded.settings.toolchain === undefined) yield* ensureMacGitShim(home);
      const settings = applyMachineDefaults(loaded.settings, {
        home,
        platform,
        nodePath: realpathSync.native(process.execPath),
        claudePath: undefined,
        hasCltGit: cltGit,
      });
      const findId = createFindId();
      yield* Effect.gen(function* () {
        const { baseTreeSha } = yield* captureDoBase({
          worktreeRoot,
          treesDir: dirs.trees,
          pinRef: `refs/fcktory/plans/${findId}/base`,
        });
        const installs = yield* lookAtDependencies({
          dirs,
          baseTreeSha,
          settings,
          repos: [repoRoot, worktreeRoot],
          platform,
        });
        const { found, ...others } = yield* candidatesIn(dirs, baseTreeSha, settings);
        const tried = yield* tryChecks(
          found,
          {
            baseTreeSha,
            toolchain: settings.toolchain,
            ...(installs.kind === "bun" ? { dependencies: installs.dependencies } : {}),
            dirs,
            platform,
          },
          installs,
        );
        const { text, picks, items } = listOf(basename(repoRoot), tried, others, installs);
        yield* saveFind(loaded, findId, baseTreeSha, picks);
        yield* Console.log(
          json
            ? shownJson({ findId, list: text, items }, 2)
            : `${text}\n\nfindId: ${findId}（まだ何も保存していません）`,
        );
      }).pipe(
        // Kept for the trials alone, however they end; the store may not be there before them.
        Effect.ensuring(Effect.ignore(Effect.suspend(() => releaseDoBase(dirs.trees, findId)))),
      );
    }).pipe(Effect.withSpan("fcktory.cli.do.checks.find")),
).pipe(
  Command.withDescription(
    "Find and try once what the repository may be checked with; save nothing",
  ),
);

const saveCommand = Command.make(
  "save",
  {
    findId: Argument.String("findId").pipe(Argument.withDescription("Id that `find` gave")),
    pick: Flag.String("pick").pipe(
      Flag.withDescription("Numbers of the list to save, as in 1,2,5"),
    ),
    confirmed: Flag.Boolean("confirmed").pipe(
      Flag.withDescription("Confirm after the owner saw the list and chose the numbers"),
      Flag.withDefault(false),
    ),
  },
  ({ findId, pick, confirmed }) =>
    Effect.gen(function* () {
      if (!confirmed)
        return yield* refuse(
          "持ち主に一覧を見せて番号の OK をもらってから、--confirmed を付けてください",
        );
      if (!/^\d{1,3}(?:,\d{1,3})*$/.test(pick))
        return yield* refuse("--pick は 1,2,5 のように、番号をカンマで並べてください");
      const home = yield* resolveDoHome();
      yield* Console.log(yield* savePicked(home, findId, pick.split(",").map(Number)));
    }).pipe(Effect.withSpan("fcktory.cli.do.checks.save")),
).pipe(Command.withDescription("Save the chosen numbers of a list to the repository's settings"));

export const checksCommand = Command.make("checks").pipe(
  Command.withDescription(
    "Find a repository's lint, type checks and the like, and save those chosen",
  ),
  Command.withSubcommands([findCommand, saveCommand]),
);
