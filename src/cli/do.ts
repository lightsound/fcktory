import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { Console, Effect, Option, Result } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { agentIssues, defaultNotes, rolesOfCast, withUsableDefaults } from "../do/agent-choice.ts";
import { findAgents } from "../do/agents.ts";
import { captureDoBase } from "../do/base.ts";
import {
  baseLockfile,
  installProblem,
  lookAtDependencies,
  mayHaveScreen,
} from "../do/dependencies.ts";
import { isCloudPlanId } from "../do/cloud/protocol.ts";
import { finishDoPlan } from "../do/finish.ts";
import {
  commandNameProblem,
  CommandProber,
  FixProber,
  type FixProbeResult,
  probeTests,
  TestProber,
  TESTS_BUDGET_MS,
  probeFixes,
  computeDoToolchainDigest,
  discoverInitialTests,
  probeWorkflowCommands,
  saveRepoFindings,
  type TestDiscoveryResult,
} from "../do/find-tests.ts";
import { prepareDoStateDirs, resolveDoHome } from "../do/home.ts";
import { checkPaths, PathsChecker, shrinkSettingsForPaths } from "../do/paths/check.ts";
import {
  createPlanId,
  planWorkflowOf,
  readDoPlan,
  saveDoPlan,
  specSha256Of,
} from "../do/plan-store.ts";
import type { CommandStep, Recipe, RecipeKind } from "../do/kit.ts";
import {
  BUILT_IN,
  checksProblem,
  commandStepsOf,
  commandTestIdCollision,
  fixesOf,
  isValidCustomRecipeName,
  recipeHasStep,
  recipeWarnings,
  withChecks,
} from "../do/recipe.ts";
import { finalizeDoRequest, readDoPlanRequest } from "../do/request.ts";
import {
  answerDoPlan,
  cancelDoPlan,
  DoChecksFailed,
  DoRunFailed,
  DoWaitingHuman,
  resumeDoPlan,
  startDoPlan,
  statusDoPlans,
} from "../do/run.ts";
import {
  applyMachineDefaults,
  ensureMacGitShim,
  findClaudeOnPath,
  hasCltGit,
  loadDoSettings,
  settingsWithRecipe,
  type LoadedDoSettings,
  type SettingsLayer,
} from "../do/settings.ts";
import { buildDoSpec, shownDoSpec, validateDoSpec } from "../do/spec.ts";
import { buildDoSummary, showRuleFiles, whenOut } from "../do/summary.ts";
import { collectDoWarnings } from "../do/warnings.ts";
import { listRegisteredWorkflows, readRegisteredWorkflowOptional } from "../do/workflow-store.ts";
import type { RoleBinding } from "../ir/types.ts";
import { sayText } from "../surface/held.ts";
import { inline, oneLine, shownJson } from "../surface/name.ts";
import { BrowserKits } from "../tools/browser-kit.ts";
import { programPath } from "../tools/deps/bun-lock.ts";
import { agentsCommand } from "./do-agents.ts";
import { checksCommand } from "./do-checks.ts";
import { cloudCommand, cloudSideCommand } from "./do-cloud.ts";
import { flowCommand } from "./do-flow.ts";
import { RunSuspended } from "../run/quota.ts";
import { refuse } from "../spec/spec-parts.ts";

/*
 * `fcktory do` CLI surface: settings, plan, show, start, answer, resume, status, and finish.
 * Progress lines go to stderr; only the final result goes to stdout.
 */

const repoFlag = Flag.String("repo").pipe(
  Flag.withDescription("Target repository directory (defaults to current working directory)"),
  Flag.optional,
);

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit machine-readable JSON output"),
  Flag.withDefault(false),
);

const requestFlag = Flag.String("request").pipe(
  Flag.withDescription("Path to the structured JSON request file"),
);

const planIdArg = Argument.String("planId").pipe(Argument.withDescription("Saved plan identifier"));

const LAYER_LABEL: Readonly<Record<SettingsLayer, string>> = {
  default: "標準",
  global: "共通",
  repo: "リポ",
  recipe: "工程",
  override: "上書き",
};

const showBinding = (b: RoleBinding): string =>
  `${b.vendor}/${b.cli}/${inline(b.model)}${b.effort ? ` (${inline(b.effort)})` : ""}${whenOut(b, showBinding)}`;

const showFile = (file: { readonly path: string; readonly exists: boolean }): string =>
  `${oneLine(file.path)}${file.exists ? "" : "（まだない）"}`;

/** Why a command tried before the work keeps a plan from being made, with the end of its output. */
const refusedLine = (
  name: string,
  run: ReadonlyArray<string>,
  { reason, outputTail }: { readonly reason?: string; readonly outputTail?: string },
): string => {
  const head = `- ${name}（${run.map(inline).join(" ")}）: ${oneLine(reason ?? "動かせませんでした")}`;
  if (outputTail === undefined) return head;
  const tail = outputTail
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n");
  return `${head}\n  出力（末尾）:\n${tail}`;
};

const formatSettingsText = (
  loaded: LoadedDoSettings,
  warnings: ReadonlyArray<string>,
  detectedClaude: string | undefined,
  workflowNames: ReadonlyArray<string>,
  agentNotes: ReadonlyArray<string>,
): string => {
  const { settings, sources, files } = loaded;
  const notesSource =
    sources.notes.length === 0
      ? LAYER_LABEL.default
      : sources.notes.map((l) => LAYER_LABEL[l]).join(" + ");

  const lines: Array<string> = [
    `置き場所: ${oneLine(loaded.home)}`,
    `対象リポ: ${oneLine(loaded.repoRoot)}`,
    ...(loaded.worktreeRoot === loaded.repoRoot ? [] : [`作業木: ${oneLine(loaded.worktreeRoot)}`]),
    `共通設定: ${showFile(files.global)}`,
    `リポ設定: ${showFile(files.repo)}`,
    "",
    `confirm.start: ${settings.confirm.start} [${LAYER_LABEL[sources.confirm.start]}]`,
    `confirm.finish: ${settings.confirm.finish} [${LAYER_LABEL[sources.confirm.finish]}]`,
    `testFirst: ${settings.testFirst ?? "未設定"} [${LAYER_LABEL[sources.testFirst]}]`,
    `webSearch: ${settings.webSearch === undefined ? "未設定" : settings.webSearch ? "使う" : "使わない"} [${LAYER_LABEL[sources.webSearch]}]`,
    `commands: ${settings.commands === undefined ? "未設定" : settings.commands ? "使う" : "使わない"} [${LAYER_LABEL[sources.commands]}]`,
    `browser: ${settings.browser === undefined ? "未設定" : settings.browser ? "使う" : "使わない"} [${LAYER_LABEL[sources.browser]}]`,
    `defaultFlow.implement: ${settings.defaultFlow?.implement ? inline(settings.defaultFlow.implement) : "implement（内蔵）"} [${LAYER_LABEL[sources.defaultFlow.implement]}]`,
    `defaultFlow.investigate: ${settings.defaultFlow?.investigate ? inline(settings.defaultFlow.investigate) : "investigate（内蔵）"} [${LAYER_LABEL[sources.defaultFlow.investigate]}]`,
    `defaultFlow.checks: ${settings.defaultFlow?.checks ? inline(settings.defaultFlow.checks) : "checks（内蔵）"} [${LAYER_LABEL[sources.defaultFlow.checks]}]`,
    `登録済みの工程: ${workflowNames.length === 0 ? "なし" : workflowNames.map(inline).join(", ")}`,
    `agents.implement: ${showBinding(settings.agents.implement)} [${LAYER_LABEL[sources.agents.implement]}]`,
    `agents.testAuthor: ${showBinding(settings.agents.testAuthor)} [${LAYER_LABEL[sources.agents.testAuthor]}]`,
    `agents.investigate: ${showBinding(settings.agents.investigate)} [${LAYER_LABEL[sources.agents.investigate]}]`,
    `agents.review: ${settings.agents.review.length === 0 ? "なし" : settings.agents.review.map(showBinding).join(", ")} [${LAYER_LABEL[sources.agents.review]}]`,
    `agents.verify: ${settings.agents.verify.length === 0 ? "なし" : settings.agents.verify.map(showBinding).join(", ")} [${LAYER_LABEL[sources.agents.verify]}]`,
    `agents.check: ${showBinding(settings.agents.check)} [${LAYER_LABEL[sources.agents.check]}]`,
    `agents.judge: ${showBinding(settings.agents.judge)} [${LAYER_LABEL[sources.agents.judge]}]`,
    ...agentNotes.map((note) => `※ ${oneLine(note)}`),
    "（工程に AI が書いてあれば、依頼の上書きの次にそちらが優先。`fcktory do flow show <工程名>` で確かめられます）",
    `rounds.auto: ${settings.rounds.auto} [${LAYER_LABEL[sources.rounds.auto]}]`,
    `rounds.human: ${settings.rounds.human} [${LAYER_LABEL[sources.rounds.human]}]`,
    `quota.switchAfterMinutes: ${settings.quota.switchAfterMinutes} [${LAYER_LABEL[sources.quota.switchAfterMinutes]}]`,
    `quota.waitUpToMinutes: ${settings.quota.waitUpToMinutes} [${LAYER_LABEL[sources.quota.waitUpToMinutes]}]`,
    `quota.onMissing: ${settings.quota.onMissing} [${LAYER_LABEL[sources.quota.onMissing]}]`,
    `notes: ${settings.notes.length === 0 ? "なし" : oneLine(settings.notes)} [${notesSource}]`,
    `visibility: ${settings.visibility ?? "未設定（最初に確かめる）"} [${LAYER_LABEL[sources.visibility]}]`,
    `protectedPaths: ${
      settings.protectedPaths === undefined
        ? "未設定"
        : settings.protectedPaths.length === 0
          ? "なし（空）"
          : settings.protectedPaths.map(inline).join(", ")
    } [${LAYER_LABEL[sources.protectedPaths]}]`,
    `rules.files: ${showRuleFiles(settings)} [${LAYER_LABEL[sources.rules]}]`,
    `tests: ${
      settings.tests === undefined || settings.tests.length === 0
        ? "なし"
        : settings.tests
            .map((t) => `${inline(t.id)}: ${t.command.map(inline).join(" ")}`)
            .join("; ")
    } [${LAYER_LABEL[sources.tests]}]`,
    ...(settings.checks === undefined
      ? []
      : [
          `checks: ${settings.checks.length === 0 ? "なし（空）" : settings.checks.map((c) => `${inline(c.id)}: ${c.run.map(inline).join(" ")}`).join("; ")} [${LAYER_LABEL.repo}]`,
        ]),
    `fixes: ${
      settings.fixes === undefined || settings.fixes.length === 0
        ? "なし"
        : settings.fixes.map((f) => `${inline(f.id)}: ${f.run.map(inline).join(" ")}`).join("; ")
    } [${LAYER_LABEL[sources.fixes]}]`,
    ...(settings.afterInstall ?? []).map(
      (run) => `afterInstall: ${run.map(inline).join(" ")} [${LAYER_LABEL.repo}]`,
    ),
    `bun: ${settings.bun ?? "未設定（package.json の packageManager、無ければこの機械の版）"} [${LAYER_LABEL[sources.bun]}]`,
  ];

  const machineShown =
    settings.machine !== undefined
      ? oneLine(shownJson(settings.machine))
      : detectedClaude !== undefined
        ? `既定（claude: ${oneLine(detectedClaude)}）`
        : "既定";
  lines.push(`machine: ${machineShown} [${LAYER_LABEL[sources.machine]}]`);

  if (settings.claude !== undefined) {
    lines.push(`claude: ${oneLine(shownJson(settings.claude))} [${LAYER_LABEL[sources.claude]}]`);
  }
  if (settings.toolchain !== undefined) {
    lines.push(
      `toolchain: ${oneLine(shownJson(settings.toolchain))} [${LAYER_LABEL[sources.toolchain]}]`,
    );
  }

  lines.push("");
  if (warnings.length === 0) {
    lines.push("警告: なし");
  } else {
    lines.push("警告:");
    for (const warning of warnings) lines.push(`- ${oneLine(warning)}`);
  }

  return lines.join("\n");
};

const settingsCommand = Command.make(
  "settings",
  { repo: repoFlag, json: jsonFlag },
  ({ repo, json }) =>
    Effect.gen(function* () {
      const written = yield* loadDoSettings(
        Option.isSome(repo) ? { repoDir: repo.value } : undefined,
      );
      const report = yield* findAgents({
        home: written.home,
        machine: written.settings.machine,
        repoRoot: written.repoRoot,
        worktreeRoot: written.worktreeRoot,
        mode: "saved",
      });
      const loaded = withUsableDefaults(written, report);
      const agentNotes = defaultNotes(loaded, report);
      const warnings = collectDoWarnings(loaded.settings, "implement");
      const detectedClaude = loaded.settings.machine?.claude ?? findClaudeOnPath();
      const registered = yield* listRegisteredWorkflows(loaded.home);
      const workflowNames = registered.map((w) => w.name);
      if (json) {
        const { repoSnapshot: _snap, ...rest } = loaded;
        yield* Console.log(
          shownJson(
            {
              ...rest,
              detectedClaude: detectedClaude ?? null,
              workflows: workflowNames,
              agentNotes,
              warnings,
            },
            2,
          ),
        );
      } else {
        yield* Console.log(
          formatSettingsText(loaded, warnings, detectedClaude, workflowNames, agentNotes),
        );
      }
    }).pipe(Effect.withSpan("fcktory.cli.do.settings")),
).pipe(Command.withDescription("Show effective `fcktory do` settings, sources, and warnings"));

const availableFlowsText = (home: string) =>
  listRegisteredWorkflows(home).pipe(
    Effect.map((list) => {
      const names = ["implement", "investigate", "checks", ...list.map((w) => w.name)];
      return names.map(inline).join(", ");
    }),
  );

const resolvePlanRecipe = (
  home: string,
  requestedFlow: string,
  defaultFlow: LoadedDoSettings["settings"]["defaultFlow"],
): Effect.Effect<Recipe, ReturnType<typeof refuse>> =>
  Effect.gen(function* () {
    const isBuiltInReq =
      requestedFlow === "implement" ||
      requestedFlow === "investigate" ||
      requestedFlow === "checks";
    if (isBuiltInReq) {
      const configured = defaultFlow?.[requestedFlow];
      if (configured === undefined || configured === requestedFlow) {
        return BUILT_IN[requestedFlow];
      }
      if (configured === "implement" || configured === "investigate" || configured === "checks") {
        return yield* refuse(
          `defaultFlow.${requestedFlow} に指定された工程 "${configured}" は種別が ${configured} のため ${requestedFlow} には使えません`,
        );
      }
      const found = isValidCustomRecipeName(configured)
        ? yield* readRegisteredWorkflowOptional(home, configured)
        : undefined;
      if (found === undefined) {
        const available = yield* availableFlowsText(home);
        return yield* refuse(
          `defaultFlow.${requestedFlow} に指定された工程 "${inline(configured)}" は登録されていません。使える工程: ${available}`,
        );
      }
      if (found.recipe.kind !== (requestedFlow as RecipeKind)) {
        return yield* refuse(
          `defaultFlow.${requestedFlow} に指定された工程 "${inline(configured)}" は種別が ${found.recipe.kind} のため ${requestedFlow} には使えません`,
        );
      }
      return found.recipe;
    }

    const found = isValidCustomRecipeName(requestedFlow)
      ? yield* readRegisteredWorkflowOptional(home, requestedFlow)
      : undefined;
    if (found === undefined) {
      const available = yield* availableFlowsText(home);
      return yield* refuse(
        `指定された工程 "${inline(requestedFlow)}" は見つかりません。使える工程: ${available}`,
      );
    }
    return found.recipe;
  });

const namedPlanFlag = Flag.String("plan-id").pipe(
  Flag.withDescription("Identifier for the new plan (made up when omitted)"),
  Flag.optional,
);

const planCommand = Command.make(
  "plan",
  { repo: repoFlag, request: requestFlag, named: namedPlanFlag, json: jsonFlag },
  ({ repo, request: requestFile, named, json }) =>
    Effect.gen(function* () {
      const planId = Option.getOrElse(named, createPlanId);
      if (Option.isSome(named)) {
        if (!isCloudPlanId(planId)) return yield* refuse(`不正な planId です: ${inline(planId)}`);
        if (existsSync(join(yield* resolveDoHome(), "plans", planId, "plan.json")))
          return yield* refuse(`plan ${planId} はもうあります`);
      }
      const rawRequest = yield* readDoPlanRequest(requestFile);
      const loaded = yield* loadDoSettings({
        ...(Option.isSome(repo) ? { repoDir: repo.value } : {}),
        ...(rawRequest.overrides === undefined ? {} : { override: rawRequest.overrides }),
      });
      const registered = yield* resolvePlanRecipe(
        loaded.home,
        rawRequest.flow,
        loaded.settings.defaultFlow,
      );
      const clash = checksProblem(registered, loaded.settings);
      if (clash !== undefined) return yield* refuse(clash);
      const recipe = withChecks(registered, loaded.settings);
      const agents =
        recipe.kind === "checks"
          ? undefined
          : yield* findAgents({
              home: loaded.home,
              machine: loaded.settings.machine,
              repoRoot: loaded.repoRoot,
              worktreeRoot: loaded.worktreeRoot,
              mode: "reuse",
            });
      const loadedWithRecipe = settingsWithRecipe(
        agents === undefined ? loaded : withUsableDefaults(loaded, agents),
        recipe,
      );
      const request = yield* finalizeDoRequest(
        rawRequest,
        recipe.kind,
        recipe.description,
        requestFile,
      );
      const platform: "mac" | "linux" =
        process.platform === "darwin"
          ? "mac"
          : process.platform === "linux"
            ? "linux"
            : yield* refuse(`no sandbox driver for ${process.platform}`);
      const stateDirs = yield* prepareDoStateDirs({
        home: loadedWithRecipe.home,
        platform,
        repoRoot: loadedWithRecipe.repoRoot,
      });

      const cltGit = platform === "mac" && hasCltGit();
      if (platform === "mac" && loadedWithRecipe.settings.toolchain === undefined && cltGit) {
        yield* ensureMacGitShim(loadedWithRecipe.home);
      }
      const nodePath = realpathSync.native(process.execPath);
      let effectiveSettings = applyMachineDefaults(loadedWithRecipe.settings, {
        home: loadedWithRecipe.home,
        platform,
        nodePath,
        claudePath: recipe.kind === "checks" ? undefined : findClaudeOnPath(),
        hasCltGit: cltGit,
      });
      let effectiveSources = loadedWithRecipe.sources;
      const currentToolchainDigest = computeDoToolchainDigest({
        platform,
        toolchain: effectiveSettings.toolchain,
        nodePath,
      });

      const runId = `run-${planId}`;
      const captureBase = captureDoBase({
        worktreeRoot: loadedWithRecipe.worktreeRoot,
        treesDir: stateDirs.dirs.trees,
        pinRef: `refs/fcktory/plans/${planId}/base`,
      });
      // Whether there is a bun is known further down: the name alone is no problem here.
      if (commandNameProblem(recipe, effectiveSettings, true) !== undefined) {
        // What to write in its place is in the lockfile of the base.
        const lockfile = yield* baseLockfile(stateDirs.dirs, (yield* captureBase).baseTreeSha);
        const nameProblem = commandNameProblem(
          recipe,
          effectiveSettings,
          lockfile !== undefined,
          (program) => (lockfile === undefined ? undefined : programPath(lockfile, program)),
        );
        return yield* refuse(nameProblem!);
      }
      const specOn = (treeSha: string) =>
        Effect.try({
          try: () => buildDoSpec(effectiveSettings, request, treeSha, recipe, planId),
          catch: (error) =>
            refuse(
              `仕様を組み立てられません: ${error instanceof Error ? error.message : String(error)}`,
              error,
            ),
        });
      const lookAtAgents = (used: ReturnType<typeof rolesOfCast>) =>
        Effect.gen(function* () {
          if (agents === undefined) return [];
          const { refusals, warnings } = agentIssues(agents, used);
          if (refusals.length > 0)
            return yield* refuse(
              `使えない AI が担当になっているため、計画を作れません:\n${refusals.map((r) => `- ${r}`).join("\n")}`,
            );
          return warnings;
        });
      // Before the tests are looked for: they are kept, and a refusal would not say which were
      // left out. The tree is not known yet, and the cast does not depend on it.
      yield* lookAtAgents(rolesOfCast((yield* specOn("0".repeat(40))).cast, recipe));
      const base = yield* captureBase;

      const installs = yield* lookAtDependencies({
        dirs: stateDirs.dirs,
        baseTreeSha: base.baseTreeSha,
        settings: effectiveSettings,
        repos: [loadedWithRecipe.repoRoot, loadedWithRecipe.worktreeRoot],
        platform,
      });
      const cannotInstall = installProblem(recipe, effectiveSettings, installs);
      if (cannotInstall !== undefined) return yield* refuse(cannotInstall);
      const lacksBun = commandNameProblem(recipe, effectiveSettings, installs.kind === "bun");
      if (lacksBun !== undefined) return yield* refuse(lacksBun);
      let { repoSnapshot } = loadedWithRecipe;
      if (installs.kind === "bun") {
        const { dependencies, from } = installs;
        const { version } = dependencies;
        effectiveSettings = { ...effectiveSettings, dependencies };
        if (from === "machine") {
          repoSnapshot = yield* saveRepoFindings(
            loadedWithRecipe.files.repo.path,
            { bun: version },
            repoSnapshot,
          );
          effectiveSettings = { ...effectiveSettings, bun: version };
          effectiveSources = { ...effectiveSources, bun: "repo" };
        }
      }

      const browserWarnings: Array<string> = [];
      if (
        recipe.kind !== "checks" &&
        effectiveSettings.commands === true &&
        effectiveSettings.browser === true &&
        (yield* mayHaveScreen(stateDirs.dirs, base.baseTreeSha))
      ) {
        const ensure = yield* BrowserKits;
        const toolsDir = join(loadedWithRecipe.home, "tools");
        const had = yield* Effect.result(ensure({ toolsDir, say: (text) => console.error(text) }));
        if (Result.isSuccess(had))
          effectiveSettings = { ...effectiveSettings, browserKit: had.success };
        else
          browserWarnings.push(
            `仕事中の AI が画面を確かめるブラウザを用意できなかったため、ブラウザなしで進みます（${oneLine(had.failure.message).slice(0, 300)}）。もう一度計画を作ると取り寄せ直します。要らなければ設定の browser を false にしてください。`,
          );
      }

      let testDiscovery: TestDiscoveryResult | undefined;
      if (
        recipe.kind === "implement" &&
        recipeHasStep(recipe, "tests") &&
        effectiveSettings.tests === undefined
      ) {
        testDiscovery = yield* discoverInitialTests({
          loaded: { ...loadedWithRecipe, settings: effectiveSettings, repoSnapshot },
          request,
          installs,
          baseTreeSha: base.baseTreeSha,
          dirs: stateDirs.dirs,
          platform,
          toolchainDigest: currentToolchainDigest,
        });
        if (testDiscovery.passed.length > 0) {
          effectiveSettings = {
            ...effectiveSettings,
            tests: testDiscovery.passed,
            testsToolchainDigest: currentToolchainDigest,
          };
          effectiveSources = { ...effectiveSources, tests: "repo" };
        }
      }

      const collision = commandTestIdCollision(recipe, effectiveSettings);
      if (collision !== undefined) return yield* refuse(collision);

      const boxContext = {
        baseTreeSha: base.baseTreeSha,
        toolchain: effectiveSettings.toolchain,
        ...(effectiveSettings.dependencies === undefined
          ? {}
          : { dependencies: effectiveSettings.dependencies }),
        dirs: stateDirs.dirs,
        platform,
      };
      const testWarnings: Array<string> = [];
      let triedTests: { readonly count: number; readonly seconds: number } | undefined;
      const configuredTests = effectiveSettings.tests ?? [];
      if (
        recipe.kind !== "checks" &&
        recipeHasStep(recipe, "tests") &&
        configuredTests.length > 0 &&
        // Those just found were tried as they were found.
        testDiscovery === undefined
      ) {
        const prober = Option.getOrUndefined(yield* Effect.serviceOption(TestProber));
        const started = performance.now();
        const probed = yield* (prober?.probe ?? probeTests)({
          ...boxContext,
          tests: configuredTests,
        });
        triedTests = {
          count: probed.filter((r) => r.status !== "untried").length,
          seconds: Math.round((performance.now() - started) / 1000),
        };
        const unrunnable = probed.filter((r) => r.status === "unrunnable");
        if (unrunnable.length > 0) {
          const details = unrunnable.map((r) =>
            refusedLine(`テスト ${inline(r.test.id)}`, r.test.command, r),
          );
          return yield* refuse(
            [
              "始める前の試しで動かせないテストがあるため、計画を作れません:",
              ...details,
              `設定の \`tests\`（${LAYER_LABEL[effectiveSources.tests]}。リポ設定は ${inline(loadedWithRecipe.files.repo.path)}）の command か timeoutMs を直すか、上の理由を取り除いてください`,
            ].join("\n"),
          );
        }
        for (const { test, status, outputTail } of probed) {
          const said = outputTail?.split("\n").at(-1);
          const name = `テスト ${inline(test.id)} は、`;
          if (status === "failed")
            testWarnings.push(
              `${name}始める前から落ちています${said === undefined ? "" : `: ${oneLine(said)}`}`,
            );
          if (status === "untried")
            testWarnings.push(
              `${name}時間の上限（合わせて ${TESTS_BUDGET_MS / 60_000} 分）までに試し切れなかったので、動くかどうかは確かめていません`,
            );
          if (status === "uncounted")
            testWarnings.push(
              `${name}始める前の試しで、通ったテストが 1 件も数えられませんでした。この仕事で足されなければ、検査の所で止まります`,
            );
        }
      }

      // Probe workflow `command` steps once on `baseTreeSha` (skipped for `checks`, which runs them directly).
      let preFailingCommands: Array<CommandStep> = [];
      const recipeCommands = commandStepsOf(recipe);
      if (recipe.kind !== "checks" && recipeCommands.length > 0) {
        const prober = Option.getOrUndefined(yield* Effect.serviceOption(CommandProber));
        const probed = yield* (prober?.probe ?? probeWorkflowCommands)({
          ...boxContext,
          commands: recipeCommands,
        });
        const unrunnable = probed.filter((r) => r.status === "unrunnable");
        if (unrunnable.length > 0) {
          const details = unrunnable.map((r) =>
            refusedLine(oneLine(r.command.label), r.command.run, r),
          );
          return yield* refuse(
            [
              "始める前の試しで動かせないコマンド検査があるため、計画を作れません:",
              ...details,
              ...(recipe === registered
                ? []
                : [
                    `リポの検査なら、設定の \`checks\`（リポ設定 ${inline(loadedWithRecipe.files.repo.path)}）を直してください`,
                  ]),
            ].join("\n"),
          );
        }
        preFailingCommands = probed.filter((r) => r.status === "failed").map((r) => r.command);
      }

      const fixes = fixesOf(recipe, effectiveSettings);
      let probedFixes: ReadonlyArray<FixProbeResult> = [];
      if (fixes.length > 0) {
        const prober = Option.getOrUndefined(yield* Effect.serviceOption(FixProber));
        probedFixes = yield* (prober?.probe ?? probeFixes)({ ...boxContext, fixes });
        const unrunnable = probedFixes.filter((r) => r.status === "unrunnable");
        if (unrunnable.length > 0) {
          const details = unrunnable.map((r) =>
            refusedLine(`自動修正「${oneLine(r.fix.label)}」`, r.fix.run, r),
          );
          return yield* refuse(
            `始める前の試しで動かせない自動修正があるため、計画を作れません:\n${details.join("\n")}`,
          );
        }
      }

      const spec = yield* specOn(base.baseTreeSha);
      const used = rolesOfCast(spec.cast, recipe);
      const agentWarnings = yield* lookAtAgents(used);
      yield* validateDoSpec(spec);

      const checker = Option.getOrUndefined(yield* Effect.serviceOption(PathsChecker));
      const pathsResult = yield* (checker?.check ?? checkPaths)(recipe, effectiveSettings, request);
      if (pathsResult.status === "violated") {
        const trace =
          pathsResult.path.length === 0 ? "" : `\n道筋: ${pathsResult.path.join(" → ")}`;
        return yield* refuse(`全部の道の検査で問題が見つかりました: ${pathsResult.rule}${trace}`);
      }
      if (pathsResult.status === "unchecked") {
        return yield* refuse(`全部の道の検査を完了できませんでした: ${pathsResult.reason}`);
      }
      const pathsCheck = {
        states: pathsResult.states,
        merged: pathsResult.merged,
        seconds: pathsResult.seconds,
        shrinkNote: shrinkSettingsForPaths(effectiveSettings, recipe).note,
      };

      const effectiveLoaded: LoadedDoSettings = {
        ...loadedWithRecipe,
        settings: effectiveSettings,
        sources: effectiveSources,
      };
      const warnings = [
        ...collectDoWarnings(effectiveSettings, request.flow),
        ...browserWarnings,
        ...testWarnings,
        ...agentWarnings,
      ];
      const agentNotes =
        agents === undefined
          ? []
          : defaultNotes(
              effectiveLoaded,
              agents,
              used.flatMap(({ role }) => (role === undefined ? [] : [role])),
            );
      const summary = buildDoSummary({
        loaded: effectiveLoaded,
        request,
        warnings,
        recipe,
        planId,
        base,
        currentToolchainDigest,
        pathsCheck,
        agentNotes,
        installs,
        ...(testDiscovery === undefined ? {} : { testDiscovery }),
        ...(triedTests === undefined ? {} : { triedTests }),
        ...(preFailingCommands.length === 0 ? {} : { preFailingCommands }),
        probedFixes,
      });

      const workflow = planWorkflowOf(registered);
      const specSha256 = specSha256Of(spec);
      yield* saveDoPlan(loaded.home, {
        version: 1,
        planId,
        createdAt: new Date().toISOString(),
        request,
        settings: effectiveSettings,
        spec,
        ...(workflow === undefined ? {} : { workflow }),
        worktreeRoot: loaded.worktreeRoot,
        repoRoot: loaded.repoRoot,
        baseCommitSha: base.baseCommitSha,
        baseTreeSha: base.baseTreeSha,
        runId,
        summary: summary.text,
        askBeforeStart: summary.askBeforeStart,
        specSha256,
      });

      const allWarnings = [...warnings, ...recipeWarnings(recipe)];
      if (json) {
        yield* Console.log(
          shownJson(
            {
              planId,
              runId,
              baseCommitSha: base.baseCommitSha,
              baseTreeSha: base.baseTreeSha,
              specSha256,
              ...(workflow === undefined
                ? {}
                : { workflow: { name: workflow.name, digest: workflow.digest } }),
              uncommitted: base.uncommitted,
              ...(testDiscovery === undefined ? {} : { testDiscovery }),
              summary: summary.text,
              askBeforeStart: summary.askBeforeStart,
              askReasons: summary.askReasons,
              agentNotes,
              spec: shownDoSpec(spec, planId),
              warnings: allWarnings,
            },
            2,
          ),
        );
      } else {
        yield* Console.log(summary.text);
      }
    }).pipe(Effect.withSpan("fcktory.cli.do.plan")),
).pipe(
  Command.withDescription("Build, validate, and save a `fcktory do` workflow plan and summary"),
);

const showCommand = Command.make(
  "show",
  { planId: planIdArg, json: jsonFlag },
  ({ planId, json }) =>
    Effect.gen(function* () {
      const home = yield* resolveDoHome();
      const plan = yield* readDoPlan(home, planId);
      if (json) {
        yield* Console.log(shownJson({ ...plan, spec: shownDoSpec(plan.spec, plan.planId) }, 2));
      } else {
        yield* Console.log(plan.summary);
      }
    }).pipe(Effect.withSpan("fcktory.cli.do.show")),
).pipe(Command.withDescription("Show a saved `fcktory do` plan after verifying its integrity"));

const approveFlag = Flag.String("approve").pipe(
  Flag.withDescription(
    "Approve an exit ask by passing at least 12 hex chars of the tree/report SHA",
  ),
  Flag.optional,
);

const discardFlag = Flag.Boolean("discard").pipe(
  Flag.withDescription("Discard an exit ask without creating a branch"),
  Flag.withDefault(false),
);

const commentFlag = Flag.String("comment").pipe(
  Flag.withDescription("Optional comment to record with --approve or --discard"),
  Flag.optional,
);

const finishCommand = Command.make(
  "finish",
  {
    planId: planIdArg,
    approve: approveFlag,
    discard: discardFlag,
    comment: commentFlag,
    json: jsonFlag,
  },
  ({ planId, approve, discard, comment, json }) =>
    Effect.gen(function* () {
      const home = yield* resolveDoHome();
      const result = yield* finishDoPlan({
        home,
        planId,
        ...(Option.isSome(approve) ? { approve: approve.value } : {}),
        ...(discard ? { discard: true } : {}),
        ...(Option.isSome(comment) ? { comment: comment.value } : {}),
      });
      if (json) {
        yield* Console.log(shownJson(result, 2));
      } else {
        yield* Console.log(result.report.trimEnd());
      }
    }).pipe(Effect.withSpan("fcktory.cli.do.finish")),
).pipe(
  Command.withDescription(
    "Evaluate a completed `fcktory do` run, deliver its branch if allowed, and write its report",
  ),
);

const progressToStderr = (home: string) => {
  const stateDir = join(home, "state");
  return (line: Record<string, unknown>) => {
    const text = sayText(line, stateDir);
    return text === "" ? Effect.void : Console.error(text);
  };
};

const emitResultAndExit = (
  planId: string,
  json: boolean,
  out: {
    readonly exitCode: 0 | 1 | 3 | 10 | 75;
    readonly runId: string;
    readonly text: string;
    readonly json: Readonly<Record<string, unknown>>;
  },
) =>
  Effect.gen(function* () {
    yield* Console.log(json ? shownJson(out.json, 2) : out.text);
    if (out.exitCode === 3) return yield* new DoChecksFailed({ planId });
    if (out.exitCode === 10) return yield* new DoWaitingHuman({ planId });
    if (out.exitCode === 75) return yield* new RunSuspended({ runId: out.runId });
    if (out.exitCode === 1) return yield* new DoRunFailed({ planId });
  });

const confirmedFlag = Flag.Boolean("confirmed").pipe(
  Flag.withDescription("Confirm start when the plan has askBeforeStart=true"),
  Flag.withDefault(false),
);

const startCommand = Command.make(
  "start",
  { planId: planIdArg, confirmed: confirmedFlag, json: jsonFlag },
  ({ planId, confirmed, json }) =>
    Effect.gen(function* () {
      const home = yield* resolveDoHome();
      const out = yield* startDoPlan({
        home,
        planId,
        confirmed,
        say: progressToStderr(home),
        warn: (line) => Console.error(line),
      });
      yield* emitResultAndExit(planId, json, out);
    }).pipe(Effect.withSpan("fcktory.cli.do.start")),
).pipe(
  Command.withDescription(
    "Start a saved plan and wait until done or paused (exit codes: 0=done, 10=waiting human, 75=quota suspended/resumable, 1=failed, 3=checks failed)",
  ),
);

const answerPortFlag = Flag.Literals("port", ["approve", "pushback", "discard"]).pipe(
  Flag.withDescription("Answer port: approve, pushback (requires --comment), or discard"),
);

const treeFlag = Flag.String("tree").pipe(
  Flag.withDescription(
    "Required 12+ hex prefix of the shown tree SHA (or report SHA for investigate)",
  ),
);

const answerCommand = Command.make(
  "answer",
  {
    planId: planIdArg,
    port: answerPortFlag,
    tree: treeFlag,
    comment: commentFlag,
    json: jsonFlag,
  },
  ({ planId, port, tree, comment, json }) =>
    Effect.gen(function* () {
      const home = yield* resolveDoHome();
      const out = yield* answerDoPlan({
        home,
        planId,
        port,
        tree,
        ...(Option.isSome(comment) ? { comment: comment.value } : {}),
        say: progressToStderr(home),
      });
      yield* emitResultAndExit(planId, json, out);
    }).pipe(Effect.withSpan("fcktory.cli.do.answer")),
).pipe(
  Command.withDescription(
    "Answer an open Gate or exit ask and continue running (exit codes: 0=done, 10=waiting human, 75=quota suspended/resumable, 1=failed)",
  ),
);

const resumeCommand = Command.make(
  "resume",
  { planId: planIdArg, json: jsonFlag },
  ({ planId, json }) =>
    Effect.gen(function* () {
      const home = yield* resolveDoHome();
      const out = yield* resumeDoPlan({
        home,
        planId,
        say: progressToStderr(home),
      });
      yield* emitResultAndExit(planId, json, out);
    }).pipe(Effect.withSpan("fcktory.cli.do.resume")),
).pipe(
  Command.withDescription(
    "Resume a suspended or crashed plan, or re-run exit delivery if finished (exit codes: 0=done, 10=waiting human, 75=quota suspended/resumable, 1=failed, 3=checks failed)",
  ),
);

const cancelCommand = Command.make(
  "cancel",
  { planId: planIdArg, json: jsonFlag },
  ({ planId, json }) =>
    Effect.gen(function* () {
      const home = yield* resolveDoHome();
      yield* Console.error("取り消しています。動いているものは、止まるまで 10 秒ほどかかります");
      const { isCancelled, ...said } = yield* cancelDoPlan({ home, planId });
      yield* Console.log(json ? shownJson(said.json, 2) : said.text);
      if (!isCancelled) return yield* new DoRunFailed({ planId });
    }).pipe(Effect.withSpan("fcktory.cli.do.cancel")),
).pipe(
  Command.withDescription(
    "Cancel a plan, running or not (exit codes: 0=nothing of it goes on and no branch comes of it, 1=it had ended with a result, or that could not be told)",
  ),
);

const optionalPlanIdArg = Argument.String("planId").pipe(
  Argument.withDescription("Optional plan identifier (omit to list recent plans)"),
  Argument.optional,
);

const statusCommand = Command.make(
  "status",
  { planId: optionalPlanIdArg, json: jsonFlag },
  ({ planId, json }) =>
    Effect.gen(function* () {
      const home = yield* resolveDoHome();
      const out = yield* statusDoPlans({
        home,
        ...(Option.isSome(planId) ? { planId: planId.value } : {}),
      });
      yield* Console.log(json ? shownJson(out.json, 2) : out.text);
    }).pipe(Effect.withSpan("fcktory.cli.do.status")),
).pipe(
  Command.withDescription("Show read-only status of one plan or recent plans without modifying DB"),
);

export const doCommand = Command.make("do").pipe(
  Command.withDescription(
    "Run and inspect natural-language `fcktory do` workflows (exit codes: 0=done, 10=waiting human, 75=quota suspended, 1=failed, 3=checks failed)",
  ),
  Command.withSubcommands([
    settingsCommand,
    agentsCommand,
    planCommand,
    showCommand,
    startCommand,
    answerCommand,
    resumeCommand,
    cancelCommand,
    statusCommand,
    finishCommand,
    flowCommand,
    checksCommand,
    cloudCommand,
    cloudSideCommand,
  ]),
);
