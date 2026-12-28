import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Context, Effect } from "effect";
import type { RunSpecInput } from "../../run/run-spec.ts";
import { messageOf } from "../../spec/spec-parts.ts";
import { planOf } from "../../engine/plan.ts";
import type { GraphIR } from "../../ir/types.ts";
import type { Recipe, RecipeKind } from "../kit.ts";
import { commandStepsOf, recipeHasStep, withChecks } from "../recipe.ts";
import type { DoRequest } from "../request.ts";
import type { ResolvedDoSettings } from "../settings.ts";
import { buildDoSpec, validateDoSpec } from "../spec.ts";
import { minimizeGraph } from "./merge.ts";
import { parseTlaOutput, renderTlaModel, type ParsedTlaOutput } from "./model.ts";
import { extractGraphRoles, walkGraph, type Action } from "./walk.ts";

/*
 * Exhaustive path checker for `fcktory do`: shrinks symmetric setting counts, validates via the
 * real spec pipeline, explores all outcomes with real `decide`, minimizes via bisimulation, and
 * spawns `tla-ts` directly with the current Node binary.
 */

const TLA_TIMEOUT_MS = 60_000;
const DUMMY_BASE_TREE = "0".repeat(40);

export type PathsResult =
  | {
      readonly status: "ok";
      readonly states: number;
      readonly merged: number;
      readonly seconds: number;
    }
  | { readonly status: "violated"; readonly rule: string; readonly path: ReadonlyArray<string> }
  | { readonly status: "unchecked"; readonly reason: string };

/** `recipe` with two at most of the commands that stand side by side. */
const withFewerCommands = (recipe: Recipe): Recipe => {
  const fewer = <S extends { readonly step: string }>(steps: ReadonlyArray<S>) => {
    let beside = 0;
    return steps.filter(({ step }) => {
      if (step === "command") beside += 1;
      else if (step !== "tests") beside = 0;
      return step !== "command" || beside <= 2;
    });
  };
  const steps = fewer(recipe.steps).map((s) =>
    s.step === "rounds" ? { ...s, steps: fewer(s.steps) } : s,
  );
  return { ...recipe, steps } as Recipe;
};

/**
 * Whether a checks-only workflow has just `checkIds`, each once, in branches that all are waited
 * for. Looked at in the whole of it: how each ends is one state more for every state before it,
 * so that the walk can be of a few alone, and sees no more than that such branches run once.
 */
export const runsEachOnce = (graph: GraphIR, checkIds: ReadonlyArray<string>): boolean => {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const { entryNodeIds, nodes, edges, loops, maps, pars } = graph;
  const [all, ...others] = Object.values(pars);
  if (all?.join !== "allSettled" || others.length > 0) return false;
  const ids = all.branches.flatMap(({ nodeIds }) => nodeIds);
  const inBranches = ids.map((id) => {
    const node = nodes[id];
    return node?.kind === "tool" ? node.checkId : "";
  });
  return (
    same([edges, loops, maps], [[], {}, {}]) &&
    same([entryNodeIds, all.entryNodeIds], [ids, ids]) &&
    all.branches.every(
      (b) =>
        !b.shadow &&
        b.nodeIds.length === 1 &&
        same([b.entryNodeIds, b.exitNodeIds], [b.nodeIds, b.nodeIds]),
    ) &&
    Object.keys(nodes).length === ids.length &&
    same(inBranches.toSorted(), checkIds.toSorted())
  );
};

/**
 * Shrinks symmetric counts while preserving control-flow behavior:
 * - tests: 2 (fewer stay) — all `do` tools share identical pass/fail/inconclusive wiring, and two
 *   are what it takes to have checks run side by side.
 * - commands: 2 of those side by side — alike in the same way; that a checks-only workflow runs
 *   each is seen by `runsEachOnce`.
 * - review: max 2 — covers single and multi-reviewer unopposed council paths; extra reviewers are symmetric.
 * - verify: max 1 — single-port non-blocking steps; 1 covers pass, retry, and fail-continue.
 * - rounds: auto <= 2, human <= 1 — exercises pass, auto-retry, pushback reset, and exhaustion.
 * - confirm and testFirst remain unchanged because they alter graph structure directly.
 */
export const shrinkSettingsForPaths = (settings: ResolvedDoSettings, recipe?: Recipe) => {
  const full = recipe === undefined ? undefined : withChecks(recipe, settings);
  const fewer = full === undefined ? undefined : withFewerCommands(full);
  const origTests = settings.tests ?? [];
  const origReview = settings.agents.review;
  const origVerify = settings.agents.verify;
  const tests = origTests.length > 2 ? origTests.slice(0, 2) : settings.tests;
  const review = origReview.length > 2 ? origReview.slice(0, 2) : origReview;
  const verify = origVerify.length > 1 ? origVerify.slice(0, 1) : origVerify;
  const auto = Math.min(settings.rounds.auto, 2);
  const human = Math.min(settings.rounds.human, 1);

  const changes: Array<string> = [];
  if (origTests.length > 2) changes.push(`テスト ${origTests.length}→2 本`);
  if (full !== undefined && fewer !== undefined) {
    const [from, to] = [full, fewer].map((one) => commandStepsOf(one).length);
    if (from !== to) changes.push(`コマンド ${from}→${to} 個`);
  }
  if (origReview.length > 2) changes.push(`審査役 ${origReview.length}→2 人`);
  if (origVerify.length > 1) changes.push(`確かめ役 ${origVerify.length}→1 人`);
  if (settings.rounds.auto > 2) changes.push(`自動周回 ${settings.rounds.auto}→2 回`);
  if (settings.rounds.human > 1) changes.push(`差し戻し上限 ${settings.rounds.human}→1 回`);

  const shrunk = changes.length > 0;
  // Those are in the recipe by now, and would be put back in it.
  const { checks: _, ...others } = settings;
  const note = shrunk
    ? `検査用に縮めた設定で確かめました（${changes.join("・")}）`
    : "検査の上限（テスト 2 本・続くコマンド 2 個・審査 2 人・確かめ 1 人・周回 2×1）以内のため、縮めず設定どおりに確かめました";

  return {
    shrunk,
    note,
    recipe: fewer,
    settings: {
      ...others,
      ...(tests === undefined ? {} : { tests }),
      agents: { ...settings.agents, review, verify },
      rounds: { auto, human },
    },
  };
};

const resolveTlaCli = (): string | undefined => {
  try {
    const pkgUrl = import.meta.resolve(["tla", "package.json"].join("/"));
    const cli = join(dirname(fileURLToPath(pkgUrl)), "dist", "cli.js");
    if (existsSync(cli)) return cli;
  } catch {
    // Fall through to upward directory lookup.
  }
  for (let dir = import.meta.dirname; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", "tla", "dist", "cli.js");
    if (existsSync(candidate)) return candidate;
    if (dirname(dir) === dir) return undefined;
  }
};

/** Writes a 0700 disposable workdir, spawns `tla-ts` with `-noTE`, parses output, and cleans up. */
export const runTlaCheck = (
  tla: string,
  cfg: string,
  actions: ReadonlyArray<Action>,
  options: { readonly cliPath?: string; readonly timeoutMs?: number } = {},
): Effect.Effect<ParsedTlaOutput> =>
  Effect.promise(async () => {
    const cliPath = options.cliPath ?? resolveTlaCli();
    if (cliPath === undefined || !existsSync(cliPath)) {
      return {
        status: "unchecked",
        reason: `tla-ts の実行ファイルが見つかりません（${cliPath ?? "tla/dist/cli.js"}）`,
      };
    }
    const dir = mkdtempSync(join(tmpdir(), "fcktory-tla-"));
    try {
      chmodSync(dir, 0o700);
      const tlaFile = join(dir, "DoPaths.tla");
      writeFileSync(tlaFile, tla, { mode: 0o600 });
      writeFileSync(join(dir, "DoPaths.cfg"), cfg, { mode: 0o600 });
      const timeoutMs = options.timeoutMs ?? TLA_TIMEOUT_MS;
      const run = await new Promise<{
        readonly status: number | null;
        readonly signal: NodeJS.Signals | null;
        readonly timedOut: boolean;
        readonly stdout: string;
        readonly stderr: string;
        readonly error?: Error;
      }>((resolve) => {
        const child = spawn(process.execPath, [cliPath, "-noTE", tlaFile], {
          cwd: dir,
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
        });
        const outChunks: Array<Buffer> = [];
        const errChunks: Array<Buffer> = [];
        child.stdout.on("data", (c: Buffer) => outChunks.push(c));
        child.stderr.on("data", (c: Buffer) => errChunks.push(c));
        let timedOut = false;
        let killTimer: NodeJS.Timeout | undefined;
        const done = (status: number | null, signal: NodeJS.Signals | null, error?: Error) => {
          clearTimeout(timer);
          if (killTimer !== undefined) clearTimeout(killTimer);
          resolve({
            status,
            signal,
            timedOut,
            stdout: Buffer.concat(outChunks).toString("utf8"),
            stderr: Buffer.concat(errChunks).toString("utf8"),
            ...(error === undefined ? {} : { error }),
          });
        };
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
          killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000);
        }, timeoutMs);
        child.on("error", (error) => done(null, null, error));
        child.on("close", (status, signal) => done(status, signal));
      });
      if (run.error !== undefined) {
        return {
          status: "unchecked",
          reason: `tla-ts の起動に失敗しました: ${messageOf(run.error)}`,
        };
      }
      return parseTlaOutput(run, actions);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

/** Internal entry accepting a compiled `GraphIR` directly (used by tests for hand-crafted Flows). */
export const checkGraphPaths = (input: {
  readonly graph: GraphIR;
  readonly kind: RecipeKind;
  readonly finish: "auto" | "always" | "never";
  readonly review?: RunSpecInput["review"];
  readonly minimize?: boolean;
  readonly tlaCliPath?: string;
  readonly tlaTimeoutMs?: number;
  readonly maxStates?: number;
  readonly walkTimeoutMs?: number;
}): Effect.Effect<PathsResult> =>
  Effect.gen(function* () {
    const started = performance.now();
    const plan = planOf(input.graph, "0".repeat(64), {
      baseTreeSha: DUMMY_BASE_TREE,
      toolchainDigest: "",
      depsDigest: "",
    });
    if (plan === undefined)
      return { status: "unchecked", reason: "検査用の Plan を組み立てられませんでした" };
    const roles = extractGraphRoles(input.graph, input.kind, input.finish);
    const walked = walkGraph(plan, roles.meta, {
      ...(input.review === undefined ? {} : { review: input.review }),
      ...(input.maxStates === undefined ? {} : { maxStates: input.maxStates }),
      ...(input.walkTimeoutMs === undefined ? {} : { timeoutMs: input.walkTimeoutMs }),
    });
    if (!walked.ok) return { status: "unchecked", reason: walked.reason };
    const states = walked.graph.states.length;
    const checkedGraph = input.minimize === false ? walked.graph : minimizeGraph(walked.graph);
    const { tla, cfg } = renderTlaModel(checkedGraph);
    const parsed = yield* runTlaCheck(tla, cfg, checkedGraph.actions, {
      ...(input.tlaCliPath === undefined ? {} : { cliPath: input.tlaCliPath }),
      ...(input.tlaTimeoutMs === undefined ? {} : { timeoutMs: input.tlaTimeoutMs }),
    });
    if (parsed.status !== "ok") return parsed;
    return {
      status: "ok",
      states,
      merged: checkedGraph.states.length,
      seconds: Number(((performance.now() - started) / 1000).toFixed(3)),
    };
  });

/** Checks every reachable path of a workflow recipe under the given settings and request. */
export const checkPaths = (
  recipe: Recipe,
  settings: ResolvedDoSettings,
  request: DoRequest,
): Effect.Effect<PathsResult> =>
  Effect.gen(function* () {
    const { settings: shrunk, recipe: fewer } = shrinkSettingsForPaths(settings, recipe);
    const specOf = (from: ResolvedDoSettings, steps: Recipe | undefined) =>
      Effect.try({
        try: () => buildDoSpec(from, request, DUMMY_BASE_TREE, steps),
        catch: (error) => `仕様の組み立てに失敗しました: ${messageOf(error)}`,
      }).pipe(
        Effect.flatMap((spec) =>
          Effect.mapError(
            validateDoSpec(spec),
            (error) => `仕様の検証に失敗しました: ${error.userMessage ?? error.message}`,
          ),
        ),
        Effect.result,
      );
    if (recipe.kind === "checks") {
      const whole = yield* specOf(settings, recipe);
      if (whole._tag === "Failure") return { status: "unchecked", reason: whole.failure };
      const full = withChecks(recipe, settings);
      const ids = [
        ...(recipeHasStep(full, "tests") ? (settings.tests ?? []) : []).map(({ id }) => id),
        ...commandStepsOf(full).map(({ id }) => `cmd_${id}`),
      ];
      if (!runsEachOnce(whole.success.graph, ids))
        return {
          status: "violated",
          rule: "検査だけの工程で、1 回ずつ動く形になっていない検査があります",
          path: [],
        };
    }
    const validated = yield* specOf(shrunk, fewer);
    if (validated._tag === "Failure") return { status: "unchecked", reason: validated.failure };
    return yield* checkGraphPaths({
      graph: validated.success.graph,
      kind: recipe.kind,
      finish: recipe.kind === "checks" ? "never" : shrunk.confirm.finish,
      ...(validated.success.review === undefined ? {} : { review: validated.success.review }),
    });
  });

/** Optional service override for `fcktory do plan` tests; defaults to real `checkPaths`. */
export class PathsChecker extends Context.Service<
  PathsChecker,
  { readonly check: typeof checkPaths }
>()("fcktory/do/PathsChecker") {}
