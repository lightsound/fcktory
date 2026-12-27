import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Result } from "effect";
import { describe, expect, it } from "vitest";
import { renderWorkflowMermaid } from "../../src/cli/do-flow.ts";
import { orderFrom } from "../../src/do/cloud/client.ts";
import { installProblem } from "../../src/do/dependencies.ts";
import { CommandProber, commandNameProblem } from "../../src/do/find-tests.ts";
import {
  ai,
  command,
  implement,
  review,
  rounds,
  tests,
  workflow,
  type Recipe,
} from "../../src/do/kit.ts";
import {
  checkPaths,
  PathsChecker,
  runsEachOnce,
  shrinkSettingsForPaths,
} from "../../src/do/paths/check.ts";
import { readDoPlan, specSha256Of } from "../../src/do/plan-store.ts";
import {
  BUILT_IN,
  checksProblem,
  commandTestIdCollision,
  withChecks,
} from "../../src/do/recipe.ts";
import type { DoRequest } from "../../src/do/request.ts";
import { startDoPlan } from "../../src/do/run.ts";
import {
  decodeResolvedDoSettings,
  decodeSettingsLayer,
  mergeDoSettings,
  type RepoSettings,
} from "../../src/do/settings.ts";
import { buildDoSpec, validateDoSpec } from "../../src/do/spec.ts";
import { drive } from "../../src/engine/drive.ts";
import {
  AiExecutor,
  BrokerHost,
  GateDesk,
  MapSource,
  ReviewedFiles,
  Secrets,
  Shipper,
  ToolRunner,
} from "../../src/engine/services.ts";
import { startRun } from "../../src/engine/start.ts";
import { bellsLayer } from "../../src/store/events.ts";
import { layer as storeLayer } from "../../src/store/sql.ts";
import { asMac } from "../support/as-mac.ts";
import { canStartMacBoxes } from "../support/seatbelt.ts";
import { ENV } from "../support/hand-log.ts";
import { invokeCli } from "../support/invoke-cli.ts";

/* The repository's own checks, the `checks` of its settings, which run where its tests do. */

asMac();

const TREE = "1".repeat(40);
const LINT = { id: "lint", label: "lint", run: ["node", "lint.mjs"] } as const;
const TYPES = {
  id: "types",
  label: "型",
  run: ["node", "types.mjs"],
  minutes: 9,
  failCodes: [1, 2],
} as const;
const I18N = { id: "i18n", label: "翻訳の抜け", run: ["bun", "./i18n.ts"] } as const;
const UNIT = { id: "unit", command: ["node", "--test"] } as const;
const REQUEST: DoRequest = {
  request: "ボタンを青に",
  flow: "implement",
  flowReason: "軽微",
  criteria: ["青い"],
  start: { ask: false, reason: "軽微" },
};
const settingsOf = (repo: RepoSettings) => Effect.runSync(mergeDoSettings({ repo })).settings;
const custom = (...steps: Parameters<typeof rounds>[0]): Recipe =>
  workflow({ name: "mine", kind: "implement", description: "私の工程", steps: [rounds(steps)] });
const toolsOf = (spec: { readonly flow: unknown }) =>
  [...JSON.stringify(spec.flow).matchAll(/"checkId":"(\w+)"/g)].map(([, id]) => id);

describe("the setting `checks`", () => {
  const decoded = (layer: "global" | "repo" | "override", checks: unknown) =>
    Result.isSuccess(
      Effect.runSync(Effect.result(decodeSettingsLayer(layer, { checks }, "s.json"))),
    );

  it("is the repository's alone, and is kept with a plan", () => {
    expect(decoded("repo", [LINT, TYPES])).toBe(true);
    expect(decoded("repo", [])).toBe(true);
    expect(decoded("global", [LINT])).toBe(false);
    expect(decoded("override", [LINT])).toBe(false);
    const settings = settingsOf({ checks: [LINT, TYPES] });
    expect(settings.checks).toEqual([LINT, TYPES]);
    expect(Effect.runSync(decodeResolvedDoSettings(settings, "plan"))).toEqual(settings);
    expect(settingsOf({ checks: [] }).checks).toEqual([]);
    expect(settingsOf({})).not.toHaveProperty("checks");
  });

  it("refuses what is no list of commands", () => {
    for (const bad of [
      [LINT, LINT],
      Array.from({ length: 17 }, (_, i) => ({ ...LINT, id: `c${i}` })),
      [{ ...LINT, id: "A b" }],
      [{ ...LINT, label: "" }],
      [{ ...LINT, run: [] }],
      [{ ...LINT, minutes: 31 }],
      [{ ...LINT, failCodes: [0] }],
      [{ ...LINT, step: "command" }],
    ])
      expect(decoded("repo", bad), JSON.stringify(bad)).toBe(false);
  });
});

describe("a workflow with the repository's checks", () => {
  const settings = settingsOf({ tests: [UNIT], checks: [LINT, TYPES] });

  it("has them right after the tests, in the built-in and the registered ones", () => {
    const own = custom(implement(), tests(), review());
    for (const recipe of [undefined, own]) {
      const spec = buildDoSpec(settings, REQUEST, TREE, recipe);
      expect(toolsOf(spec)).toEqual(["unit", "cmd_lint", "cmd_types"]);
      expect(JSON.stringify(spec.flow)).toContain(
        '"exitCodePortMap":{"0":"pass","1":"fail","2":"fail"}',
      );
      expect(JSON.stringify(spec.flow)).toContain('"timeoutMs":540000');
    }
    expect(toolsOf(buildDoSpec(settings, { ...REQUEST, flow: "checks" }, TREE))).toEqual([
      "unit",
      "cmd_lint",
      "cmd_types",
    ]);
    // Where there is no test yet, they run all the same.
    const alone = settingsOf({ tests: [], checks: [LINT] });
    expect(toolsOf(buildDoSpec(alone, REQUEST, TREE))).toEqual(["cmd_lint"]);
    expect(toolsOf(buildDoSpec(alone, { ...REQUEST, flow: "checks" }, TREE))).toEqual(["cmd_lint"]);
  });

  it("tells the AIs of them by their numbers", () => {
    const { instructions } = buildDoSpec(settings, REQUEST, TREE);
    expect(instructions.impl).toContain("4. lint（コマンド・自動実行）: node lint.mjs");
    expect(instructions.test_author).toContain("- 型: node types.mjs");
  });

  it("has none where the tests do not run", () => {
    expect(withChecks(BUILT_IN.investigate, settings)).toBe(BUILT_IN.investigate);
    const without = custom(implement(), review());
    expect(withChecks(without, settings)).toBe(without);
  });

  it("runs one that it has itself once, as it has it, and is made the same twice", () => {
    const own = custom(
      implement(),
      command({ id: "mine", label: "私の lint", run: [...LINT.run], minutes: 3 }),
      tests(),
    );
    const once = withChecks(own, settings);
    expect(toolsOf(buildDoSpec(settings, REQUEST, TREE, own))).toEqual([
      "cmd_mine",
      "unit",
      "cmd_types",
    ]);
    expect(withChecks(once, settings)).toBe(once);
    expect(buildDoSpec(settings, REQUEST, TREE, once)).toEqual(
      buildDoSpec(settings, REQUEST, TREE, own),
    );
  });

  it("is what it was where no check is written", () => {
    // Of 01e5f60, before there were any: a plan's spec, and with it the keys of its proofs.
    const plain = settingsOf({ visibility: "private", tests: [UNIT] });
    const own = custom(implement(), command({ ...LINT, run: [...LINT.run] }), tests(), review());
    // Since then a step cut off by a lost lease is done once more, and nothing else changed.
    const shaBefore = (spec: ReturnType<typeof buildDoSpec>) =>
      specSha256Of(
        JSON.parse(
          JSON.stringify(spec).replaceAll('"on":["no_submit","lease_lost"]', '"on":["no_submit"]'),
        ) as typeof spec,
      );
    for (const [flow, recipe, sha] of [
      ["implement", undefined, "722ac88ece66f859ec2a9eae7fed3bb54665bde17940f4bfda6c28dcfc1570b3"],
      [
        "investigate",
        undefined,
        "f74930bbeaf691f84f0ed7e9a0e52faf0a486ba3babc9f20671140c51b704027",
      ],
      ["checks", undefined, "a6cd2d242caac282e16cec4d5a48251a3c9cafc3158039b3e6fc95223b9602b4"],
      ["implement", own, "767856034291073b22b2583eb969333ecd5f1ef13f117fa580e6744f4e493799"],
    ] as const)
      for (const from of [plain, { ...plain, checks: [] }])
        expect(shaBefore(buildDoSpec(from, { ...REQUEST, flow }, TREE, recipe)), flow).toBe(sha);
  });

  it("is walked on every path, with two of them at most", async () => {
    const three = settingsOf({ tests: [UNIT], checks: [LINT, TYPES, I18N] });
    expect(shrinkSettingsForPaths(three, BUILT_IN.implement).note).toContain("コマンド 3→2 個");
    const out = await Effect.runPromise(checkPaths(BUILT_IN.implement, three, REQUEST));
    expect(out).toMatchObject({ status: "ok" });
    if (out.status === "ok") expect(out.states).toBeLessThan(4_000);
  });

  it("is walked with as many as there may be, each of which runs once", async () => {
    const many = Array.from({ length: 16 }, (_, i) => ({
      id: `c${i}`,
      label: `検査 ${i}`,
      run: ["node", `c${i}.mjs`] as const,
    }));
    const settings = settingsOf({ tests: [UNIT], checks: many });
    const own = workflow({
      name: "mine",
      kind: "checks",
      description: "私の検査",
      steps: many.map((one) => command({ ...one, run: [...one.run] })),
    });
    const ids = many.map(({ id }) => `cmd_${id}`);
    for (const [recipe, given, each] of [
      [BUILT_IN.checks, settings, ["unit", ...ids]],
      [own, settingsOf({ tests: [] }), ids],
    ] as const) {
      const request = { ...REQUEST, flow: "checks" } as const;
      expect(await Effect.runPromise(checkPaths(recipe, given, request))).toMatchObject({
        status: "ok",
      });
      // The walk is of fewer, so that none is left out is seen in the whole of it.
      const { graph } = await Effect.runPromise(
        validateDoSpec(buildDoSpec(given, request, TREE, recipe)),
      );
      expect(runsEachOnce(graph, each)).toBe(true);
      expect(runsEachOnce(graph, [...each, "cmd_more"])).toBe(false);
      expect(runsEachOnce(graph, each.slice(1))).toBe(false);
      const [id, all] = Object.entries(graph.pars)[0]!;
      for (const broken of [
        { ...all, join: "all" as const },
        { ...all, branches: all.branches.slice(1) },
        { ...all, branches: [...all.branches.slice(1), all.branches[1]!] },
      ])
        expect(runsEachOnce({ ...graph, pars: { [id]: broken } }, each)).toBe(false);
      const [one, ...rest] = all.branches;
      const withFirst = (more: object) => ({
        ...graph,
        pars: { [id]: { ...all, branches: [{ ...one!, ...more }, ...rest] } },
      });
      const nodeId = one!.nodeIds[0]!;
      for (const broken of [
        withFirst({ shadow: true }),
        withFirst({ entryNodeIds: [] }),
        withFirst({ exitNodeIds: [] }),
        { ...graph, entryNodeIds: [] },
        { ...graph, loops: { again: {} as never } },
        { ...graph, maps: { each: {} as never } },
        { ...graph, edges: [{ from: nodeId, to: nodeId } as never] },
      ])
        expect(runsEachOnce(broken, each)).toBe(false);
    }
    const built = await Effect.runPromise(checkPaths(BUILT_IN.implement, settings, REQUEST));
    expect(built).toMatchObject({ status: "ok" });
  }, 60_000);

  it("refuses one whose id is taken, or that is one too many", () => {
    const step = (id: string) => ai({ id, label: "見る", access: "read", instructions: "見て" });
    const withAi = custom(implement(), tests(), step("lint"));
    expect(checksProblem(withAi, settings)).toContain('手順の id "lint" が重複');
    const many = Array.from({ length: 16 }, (_, i) => ({
      ...LINT,
      id: `c${i}`,
      run: ["node", `${i}`] as const,
    }));
    expect(checksProblem(BUILT_IN.implement, { checks: many })).toBeUndefined();
    expect(checksProblem(withAi, { checks: many })).toContain("16 個まで");
    const taken = settingsOf({ tests: [{ ...UNIT, id: "cmd_lint" }], checks: [LINT] });
    expect(commandTestIdCollision(withChecks(BUILT_IN.checks, taken), taken)).toContain("cmd_lint");
    const why = Effect.runSync(
      Effect.flip(decodeSettingsLayer("repo", { checks: [LINT, TYPES, LINT] }, "s.json")),
    );
    expect(why.userMessage).toContain('"lint"');
  });

  it("has no test drawn that nobody will look for", () => {
    const none = settingsOf({ checks: [LINT] });
    const drawn = renderWorkflowMermaid(withChecks(BUILT_IN.checks, none), none);
    expect(drawn).toContain("① テスト（今の設定では動かない）");
    expect(drawn).toContain("② lint");
    expect(renderWorkflowMermaid(BUILT_IN.implement, none)).toContain("テスト不合格 → やり直し");
  });

  it("is looked at as its commands are, before a plan is made", () => {
    const recipe = withChecks(
      BUILT_IN.implement,
      settingsOf({ checks: [{ ...LINT, run: ["biome", "check"] }, I18N] }),
    );
    expect(commandNameProblem(recipe, {}, false)).toContain("- lint: biome というコマンド");
    expect(installProblem(recipe, {}, { kind: "unusable", why: "Bun がない" })).toContain(
      "- 翻訳の抜け: bun ./i18n.ts",
    );
  });
});

/** `use` with a repository of these settings, and a home, of its own. */
const withRepo = async <A>(
  repoSettings: RepoSettings,
  use: (at: { readonly home: string; readonly repo: string; readonly base: string }) => Promise<A>,
): Promise<A> => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "fck-chk-")));
  const before = process.env.FCKTORY_HOME;
  try {
    const home = join(base, "home");
    const repo = join(base, "repo");
    mkdirSync(join(home, "repos"), { recursive: true });
    mkdirSync(repo);
    writeFileSync(join(repo, "a.mjs"), "1;\n");
    const git = (...args: ReadonlyArray<string>) =>
      execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], {
        cwd: repo,
      });
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    process.env.FCKTORY_HOME = home;
    const shown = await Effect.runPromise(invokeCli(["do", "settings", "--repo", repo, "--json"]));
    const { files } = JSON.parse(shown.stdout) as {
      readonly files: { readonly repo: { readonly path: string } };
    };
    writeFileSync(files.repo.path, JSON.stringify(repoSettings));
    return await use({ home, repo, base });
  } finally {
    if (before === undefined) delete process.env.FCKTORY_HOME;
    else process.env.FCKTORY_HOME = before;
    rmSync(base, { recursive: true, force: true });
  }
};

type Probed = Effect.Success<ReturnType<CommandProber["Service"]["probe"]>>[number];
const plan = async (
  at: { readonly home: string; readonly repo: string; readonly base: string },
  request: Partial<DoRequest> = {},
  tried: (one: Probed["command"]) => Probed = (one) => ({ command: one, status: "passed" }),
) => {
  const file = join(at.base, "request.json");
  writeFileSync(file, JSON.stringify({ ...REQUEST, ...request }));
  const probed: Array<string> = [];
  const out = await Effect.runPromise(
    invokeCli(["do", "plan", "--repo", at.repo, "--request", file, "--json"]).pipe(
      Effect.provide(
        Layer.merge(
          Layer.succeed(PathsChecker, {
            check: () => Effect.succeed({ status: "ok", states: 1, merged: 1, seconds: 0 }),
          }),
          Layer.succeed(CommandProber, {
            probe: ({ commands }) =>
              Effect.sync(() => {
                probed.push(...commands.map(({ id }) => id));
                return commands.map(tried);
              }),
          }),
        ),
      ),
    ),
  );
  if (!out.ok) return { probed, why: String((out.error as { userMessage?: string }).userMessage) };
  const { planId } = JSON.parse(out.stdout) as { readonly planId: string };
  return { probed, planId, saved: await Effect.runPromise(readDoPlan(at.home, planId)) };
};

describe("do plan with the repository's checks", () => {
  it("tries them, and shows them by number; the workflow is on record as it was", async () => {
    await withRepo({ tests: [], checks: [LINT, TYPES] }, async (at) => {
      const { probed, saved } = await plan(at, {}, (one) => ({
        command: one,
        status: one.id === "types" ? "failed" : "passed",
      }));
      expect(probed).toEqual(["lint", "types"]);
      expect(saved!.summary).toMatch(
        /4\. lint（コマンド・自動実行・リポ設定の検査） \/ node lint\.mjs\n {2}5\. 型/,
      );
      expect(saved!.summary).toContain("【コマンドの検査】\n- lint: node lint.mjs");
      expect(saved!.summary).toContain("始める前から不合格の検査：型");
      expect(saved).not.toHaveProperty("workflow");
      expect(saved!.settings.checks).toEqual([LINT, TYPES]);
      const shown = await Effect.runPromise(invokeCli(["do", "settings", "--repo", at.repo]));
      expect(shown.stdout).toContain("checks: lint: node lint.mjs; types: node types.mjs [リポ]");
    });
  });

  it("says where one is written that cannot be run", async () => {
    await withRepo({ tests: [], checks: [LINT] }, async (at) => {
      const { why } = await plan(at, {}, (one) => ({
        command: one,
        status: "unrunnable",
        reason: "時間切れ",
      }));
      expect(why).toContain("lint");
      expect(why).toContain("時間切れ");
      expect(why).toContain("設定の `checks`");
      expect(why).toContain(join(at.home, "repos"));
    });
  });

  // Its workflow file is read in a box, and this file is `asMac`.
  it.skipIf(!canStartMacBoxes)(
    "makes none where a registered workflow has another command of that id",
    async () => {
      await withRepo({ tests: [], checks: [LINT] }, async (at) => {
        const file = join(at.base, "mine.ts");
        const steps = (id: string) =>
          `import { command, tests, workflow } from "./fcktory.ts";
export default workflow({ name: "mine", kind: "checks", description: "私の工程", steps: [command({ id: "${id}", label: "別の lint", run: ["node", "other.mjs"] }), tests()] });\n`;
        writeFileSync(file, steps("lint"));
        const clash = 'リポ設定の checks を工程 "mine" に入れられません: 手順の id "lint" が重複';
        const drawn = (...args: ReadonlyArray<string>) =>
          Effect.runPromise(invokeCli(["do", "flow", ...args, "--json"]));
        const refused = await drawn("check", file, "--repo", at.repo);
        expect(refused.ok).toBe(false);
        expect(refused.ok ? "" : String((refused.error as Error).message)).toContain(clash);

        writeFileSync(file, steps("other"));
        const made = await drawn("check", file, "--repo", at.repo);
        const {
          draftId,
          stepsText,
          diagram,
          recipe,
          steps: steps_,
        } = JSON.parse(made.stdout) as {
          readonly draftId: string;
          readonly stepsText: string;
          readonly diagram: string;
          readonly recipe: Recipe;
          readonly steps: ReadonlyArray<{ readonly repoCheck?: boolean }>;
        };
        expect(stepsText).toMatch(/^3\. lint/m);
        expect(diagram).toContain("③ lint");
        expect(stepsText).toMatch(/別の lint（other・コマンド）/);
        expect(stepsText).toMatch(/^3\. lint（lint・コマンド・リポ設定の検査）/m);
        expect(steps_.map(({ repoCheck }) => repoCheck)).toEqual([
          undefined,
          undefined,
          true,
          undefined,
        ]);
        // What is registered is the workflow's own.
        expect(JSON.stringify(recipe)).not.toContain("lint.mjs");
        await drawn("add", draftId, "--confirmed");
        const shown = await drawn("show", "mine", "--repo", at.repo);
        expect((JSON.parse(shown.stdout) as { stepsText: string }).stepsText).toBe(stepsText);

        const { saved } = await plan(at, { flow: "mine" as never });
        expect(saved!.summary).toMatch(/3\. lint（コマンド・自動実行・リポ設定の検査）/);
        expect(saved!.workflow!.recipe).toEqual(recipe);

        const path = join(at.home, "repos");
        const [name] = execFileSync("ls", [path], { encoding: "utf8" }).split("\n");
        const now = { ...LINT, id: "other" };
        writeFileSync(join(path, name!), JSON.stringify({ tests: [], checks: [now] }));
        // Shown as it is without them, and why.
        const alone = await drawn("show", "mine", "--repo", at.repo);
        const said = JSON.parse(alone.stdout) as {
          problems: ReadonlyArray<string>;
          stepsText: string;
        };
        expect(said.problems.join()).toContain(clash.replace('"lint"', '"other"'));
        expect(said.stepsText).not.toContain("リポ設定の検査");
        const { stdout } = await Effect.runPromise(
          invokeCli(["do", "flow", "show", "mine", "--repo", at.repo]),
        );
        expect(stdout).toContain(`※ ${clash.replace('"lint"', '"other"')}`);
        const { why } = await plan(at, { flow: "mine" as never });
        expect(why).toContain(clash.replace('"lint"', '"other"'));
        expect(readFileSync(join(path, name!), "utf8")).toContain("other");
      });
    },
  );
});

describe("a run with the repository's checks", () => {
  it("runs each, and reports which failed by its number", async () => {
    await withRepo({ tests: [UNIT], checks: [LINT, TYPES] }, async (at) => {
      const { planId, saved } = await plan(at, { flow: "checks" });
      expect(saved!.summary).toContain(
        "【走る検査】\n- テスト unit: node --test\n- lint: node lint.mjs\n- 型: node types.mjs",
      );
      // Changed since: the plan runs, and is told of, as it was made.
      const repos = join(at.home, "repos");
      const [name] = readdirSync(repos);
      writeFileSync(join(repos, name!), JSON.stringify({ tests: [], checks: [I18N] }));
      const spec = await Effect.runPromise(validateDoSpec(saved!.spec));
      mkdirSync(join(at.home, "state", "control"), { recursive: true });
      const store = Layer.merge(
        storeLayer(join(at.home, "state", "control", "factory.db")),
        bellsLayer,
      );
      const unused = () => Effect.die("unused");
      const parts = Layer.mergeAll(
        Layer.succeed(AiExecutor, { run: unused, seal: unused }),
        Layer.succeed(ToolRunner, {
          fingerprint: Effect.succeed(ENV),
          check: ({ node }) =>
            Effect.succeed({
              _tag: "exited" as const,
              port: node.checkId === "cmd_lint" ? "fail" : "pass",
            }),
        }),
        Layer.succeed(GateDesk, { present: unused, look: unused }),
        Layer.succeed(Shipper, { ship: unused }),
        Layer.succeed(MapSource, { keys: unused }),
        Layer.succeed(ReviewedFiles, { read: () => Effect.succeed(new Map()) }),
        Layer.succeed(BrokerHost, { open: unused }),
        Layer.succeed(Secrets, { capability: unused }),
      );
      const { exitCode, text } = await Effect.runPromise(
        startDoPlan({
          home: at.home,
          planId: planId!,
          confirmed: false,
          say: () => Effect.void,
          warn: () => Effect.void,
          driveLive: ({ runId }) =>
            Effect.gen(function* () {
              yield* startRun({
                ...spec,
                runId,
                mode: "live",
                env: { ...ENV, baseTreeSha: saved!.baseTreeSha },
              });
              const { run } = yield* drive(runId, "live");
              return { status: run.status, asOfSeq: run.asOfSeq };
            }).pipe(Effect.provide(Layer.merge(store, parts)), Effect.orDie),
        }),
      );
      expect(exitCode).toBe(3);
      expect(text).toMatch(/2\. lint.*不合格/);
      expect(text).toMatch(/3\. 型.*合格/);
      expect(text).not.toContain("翻訳の抜け");
    });
  });
});

describe("the cloud", () => {
  it("is sent them with the tests, but for a place of this Mac", async () => {
    await withRepo({ tests: [UNIT], checks: [LINT] }, async ({ base, repo }) => {
      const request = join(base, "request.json");
      writeFileSync(request, JSON.stringify({ request: "検査", flow: "checks" }));
      const { order } = await Effect.runPromise(orderFrom({ request, repo }));
      expect(order.settings).toMatchObject({ tests: [UNIT], checks: [LINT] });
    });
    // A machine set up before there were any refuses the word itself.
    await withRepo({ tests: [UNIT], checks: [] }, async ({ base, repo }) => {
      const request = join(base, "request.json");
      writeFileSync(request, JSON.stringify({ request: "検査", flow: "checks" }));
      const { order } = await Effect.runPromise(orderFrom({ request, repo }));
      expect(order.settings).not.toHaveProperty("checks");
    });
    const away = { ...LINT, run: ["node", "/Users/me/lint.mjs"] } as const;
    await withRepo({ tests: [UNIT], checks: [away] }, async ({ base, repo }) => {
      const request = join(base, "request.json");
      writeFileSync(request, JSON.stringify({ request: "検査", flow: "checks" }));
      const { userMessage } = await Effect.runPromise(Effect.flip(orderFrom({ request, repo })));
      expect(userMessage).toContain("/Users/me/lint.mjs");
    });
  });
});
