import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Layer } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderWorkflowMermaid, renderWorkflowSteps } from "../../src/cli/do-flow.ts";
import type { executeLiveRun } from "../../src/run/execute.ts";
import { CommandProber, probeWorkflowCommands } from "../../src/do/find-tests.ts";
import {
  check,
  command,
  implement,
  investigate,
  review,
  rounds,
  testFirst,
  tests,
  workflow,
  type Recipe,
} from "../../src/do/kit.ts";
import { PathsChecker } from "../../src/do/paths/check.ts";
import { readDoPlan } from "../../src/do/plan-store.ts";
import { recipeDigest } from "../../src/do/recipe.ts";
import { renderOutcomeDetails } from "../../src/do/report.ts";
import type { DoRequest } from "../../src/do/request.ts";
import { resumeDoPlan, startDoPlan } from "../../src/do/run.ts";
import {
  loadDoSettings,
  mergeDoSettings,
  settingsWithRecipe,
  type LoadedDoSettings,
  type RepoSettings,
} from "../../src/do/settings.ts";
import { buildDoSpec } from "../../src/do/spec.ts";
import { buildDoSummary } from "../../src/do/summary.ts";
import { buildDoInstructions } from "../../src/do/words.ts";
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
import type { RoleBinding } from "../../src/ir/types.ts";
import { bellsLayer } from "../../src/store/events.ts";
import { layer as storeLayer } from "../../src/store/sql.ts";
import { asMac } from "../support/as-mac.ts";
import { ENV } from "../support/hand-log.ts";
import { invokeCli } from "../support/invoke-cli.ts";

/* What two other AIs found in stage 5: each case failed before its fix. */

const BASE_TREE = "1".repeat(40);
const NODE_MODULES_HINT = "`node node_modules/<パッケージ>/<実体>` の形で書いてください";
const INACTIVE = "（今の設定では動きません）";

const SONNET: RoleBinding = {
  vendor: "anthropic",
  cli: "claude",
  accountId: "default",
  model: "claude-sonnet-5-6",
  effort: "low",
  authProfile: "subscription",
};
const OPUS: RoleBinding = { ...SONNET, model: "claude-opus-5-6" };
const ASTRA: RoleBinding = { ...SONNET, vendor: "openai", cli: "codex", model: "gpt-6.3-astra" };
const WITH_FALLBACKS: RoleBinding = {
  ...OPUS,
  fallback: { ...ASTRA, fallback: SONNET },
};

const IMPL_REQ: DoRequest = {
  request: "割引に上限を付けて",
  flow: "implement",
  flowReason: "機能の追加",
  criteria: ["割引が価格を超えない"],
  start: { ask: false, reason: "小さい" },
};
const INV_REQ: DoRequest = { ...IMPL_REQ, flow: "investigate" };

const LINT = command({ id: "lint", label: "Lint 検査", run: ["node", "scripts/lint.mjs"] });
const FMT = command({ id: "fmt", label: "書式検査", run: ["node", "scripts/fmt.mjs"] });
const CHECKS: Recipe = workflow({
  name: "own-checks",
  kind: "checks",
  description: "検査だけの工程",
  steps: [LINT, FMT, tests()],
});

const FAST_PATHS = Layer.succeed(PathsChecker, {
  check: () => Effect.succeed({ status: "ok", states: 10, merged: 5, seconds: 0.01 }),
});

const loadedWith = (repo: RepoSettings): LoadedDoSettings => {
  const { settings, sources } = Effect.runSync(mergeDoSettings({ repo }));
  return {
    home: "/tmp/h",
    repoRoot: "/tmp/r",
    worktreeRoot: "/tmp/r",
    files: {
      global: { path: "/tmp/h/settings.json", exists: false },
      repo: { path: "/tmp/h/repos/r.json", exists: false },
    },
    repoSnapshot: { exists: false },
    settings,
    sources,
  };
};

const stepsOf = (recipe: Recipe, repo: RepoSettings): string => {
  const { settings, sources } = settingsWithRecipe(loadedWith(repo), recipe);
  return renderWorkflowSteps(recipe, settings, sources);
};

const why = (error: unknown): string =>
  String((error as { readonly userMessage?: string } | undefined)?.userMessage ?? error);

let base = "";
let home = "";
let repo = "";
let prevHome: string | undefined;
beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "fck-s5f-")));
  home = join(base, "home");
  repo = join(base, "repo");
  prevHome = process.env.FCKTORY_HOME;
  process.env.FCKTORY_HOME = home;
});
afterEach(() => {
  if (prevHome === undefined) delete process.env.FCKTORY_HOME;
  else process.env.FCKTORY_HOME = prevHome;
  rmSync(base, { recursive: true, force: true });
});

const makeRepo = () => {
  mkdirSync(repo);
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", [...args], { cwd: repo });
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(repo, "index.mjs"), "export const x = 1;\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
};

const register = (recipe: Recipe) => {
  const source = "// test\n";
  mkdirSync(join(home, "workflows"), { recursive: true });
  writeFileSync(
    join(home, "workflows", `${recipe.name}.json`),
    JSON.stringify({
      version: 1,
      name: recipe.name,
      recipe,
      source,
      sourceDigest: createHash("sha256").update(source).digest("hex"),
      digest: recipeDigest(recipe),
      registeredAt: "2026-12-26T00:00:00.000Z",
    }),
  );
};

const planWith = (request: object, prober?: typeof probeWorkflowCommands) => {
  const file = join(base, "request.json");
  writeFileSync(file, JSON.stringify(request));
  return Effect.runPromise(
    invokeCli(["do", "plan", "--repo", repo, "--request", file, "--json"]).pipe(
      Effect.provide(
        Layer.merge(
          FAST_PATHS,
          Layer.succeed(CommandProber, {
            probe:
              prober ??
              (({ commands }) =>
                Effect.succeed(commands.map((c) => ({ command: c, status: "passed" as const })))),
          }),
        ),
      ),
    ),
  );
};

const UNIT = [{ id: "unit", command: ["node", "--test", "a.test.mjs"] as const }];
const setRepo = (settings: RepoSettings) => {
  const { files } = Effect.runSync(loadDoSettings({ repoDir: repo }));
  mkdirSync(join(home, "repos"), { recursive: true, mode: 0o700 });
  writeFileSync(files.repo.path, JSON.stringify(settings), { mode: 0o600 });
};

describe("stage 5 review 1: names no box has are refused by `do plan`", () => {
  asMac();

  it("refuses a checks workflow's command and a setting's test, with the names that may be used", async () => {
    makeRepo();
    register(
      workflow({
        name: "eslint-checks",
        kind: "checks",
        description: "eslint",
        steps: [
          command({ id: "es", label: "ESLint 検査", run: ["eslint", "."] }),
          command({ id: "bin", label: "型の検査", run: ["./node_modules/.bin/tsc"] }),
          command({ id: "mk", label: "Make 検査", run: ["make", "check"] }),
          tests(),
        ],
      }),
    );
    setRepo({ tests: [{ id: "unit", command: ["vitest", "run"] }] });
    const refused = await planWith({ request: "検査して", flow: "eslint-checks" });
    expect(refused.ok).toBe(false);
    const lines = why(refused.error).split("\n");
    const lineOf = (label: string) => lines.find((line) => line.includes(label)) ?? "";
    expect(lineOf("ESLint 検査")).toMatch(/eslint.*node_modules/);
    expect(lineOf("ESLint 検査")).toContain(NODE_MODULES_HINT);
    expect(lineOf("型の検査")).toContain(NODE_MODULES_HINT);
    expect(lineOf("Make 検査")).toContain("make");
    expect(lineOf("Make 検査")).not.toContain("node_modules");
    expect(lineOf("unit")).toContain(NODE_MODULES_HINT);
    expect(lineOf("使える名前")).toContain("node");
    expect(existsSync(join(home, "plans")) ? readdirSync(join(home, "plans")) : []).toEqual([]);
  });

  it("refuses it for an implement workflow before any box is started", async () => {
    makeRepo();
    register(
      workflow({
        name: "impl-eslint",
        kind: "implement",
        description: "eslint 付き",
        steps: [rounds([implement(), command({ id: "es", label: "ES", run: ["eslint", "."] })])],
      }),
    );
    let probed = 0;
    const refused = await planWith({ ...IMPL_REQ, flow: "impl-eslint" }, () => {
      probed += 1;
      return Effect.succeed([]);
    });
    expect(refused.ok).toBe(false);
    expect(why(refused.error)).toContain("使える名前");
    expect(probed).toBe(0);
  });
});

describe("stage 5 review 2: a checks plan always runs its checks", () => {
  asMac();

  /** Drives the plan's own spec on a runner that records each call. */
  const driverOf =
    (ran: Array<string>, stopAt?: string): typeof executeLiveRun =>
    (options) =>
      Effect.gen(function* () {
        const { spec, runId, resume } = options;
        if (spec === undefined || !("treeSha" in spec.base)) return yield* Effect.die("no spec");
        const baseTreeSha = spec.base.treeSha;
        if (!resume) {
          yield* startRun({
            runId,
            graph: spec.graph,
            cast: spec.cast,
            policy: spec.policy,
            instructions: spec.instructions,
            quota: spec.quota,
            mode: "live",
            env: { ...ENV, baseTreeSha },
          });
        }
        const ended = yield* drive(runId, "live");
        return { status: ended.run.status, asOfSeq: ended.run.asOfSeq };
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            storeLayer(join(home, "state", "control", "factory.db")),
            bellsLayer,
            Layer.succeed(ToolRunner, {
              fingerprint: Effect.succeed({
                toolchainDigest: ENV.toolchainDigest,
                depsDigest: ENV.depsDigest,
              }),
              check: ({ node }) =>
                Effect.suspend(() => {
                  if (node.checkId === stopAt) return Effect.interrupt;
                  ran.push(node.checkId);
                  return Effect.succeed({ _tag: "exited" as const, port: "pass" as const });
                }),
            }),
            Layer.succeed(AiExecutor, {
              run: () => Effect.die("no AI"),
              seal: () => Effect.die("no AI"),
            }),
            Layer.succeed(GateDesk, {
              present: () => Effect.die("no Gate"),
              look: () => Effect.die("no Gate"),
            }),
            Layer.succeed(Shipper, { ship: () => Effect.die("unused") }),
            Layer.succeed(MapSource, { keys: () => Effect.die("unused") }),
            Layer.succeed(ReviewedFiles, { read: () => Effect.succeed(new Map()) }),
            Layer.succeed(BrokerHost, { open: () => Effect.die("unused") }),
            Layer.succeed(Secrets, { capability: (id) => Effect.succeed(id) }),
          ),
        ),
        Effect.orDie,
      );

  const newPlan = async (): Promise<string> => {
    const planned = await planWith({ request: "検査して", flow: CHECKS.name });
    expect(planned.ok, why(planned.error)).toBe(true);
    const { planId } = JSON.parse(planned.stdout) as { planId: string };
    // The ids themselves are shown; what marks the checks with one is not.
    expect(planned.stdout).not.toContain("do-plan:");
    return planId;
  };
  const start = (planId: string, driveLive: typeof executeLiveRun) =>
    startDoPlan({
      home,
      planId,
      confirmed: false,
      say: () => Effect.void,
      warn: () => Effect.void,
      driveLive,
    });

  it("calls the runner for the second plan on the same tree too, and shows no mark", async () => {
    makeRepo();
    register(CHECKS);
    setRepo({ tests: UNIT });
    const all = ["cmd_lint", "cmd_fmt", "unit"];
    const plans = [await newPlan(), await newPlan()];
    for (const planId of plans) {
      const ran: Array<string> = [];
      const out = await Effect.runPromise(start(planId, driverOf(ran)));
      expect(ran).toEqual(all);
      expect(out.exitCode).toBe(0);
      const shown = await Effect.runPromise(invokeCli(["do", "show", planId, "--json"]));
      const status = await Effect.runPromise(invokeCli(["do", "status", planId, "--json"]));
      for (const text of [out.text, JSON.stringify(out.json), shown.stdout, status.stdout]) {
        expect(text).not.toBe("");
        expect(text).not.toContain("do-plan:");
      }
    }
    const [one, two] = await Promise.all(
      plans.map((planId) => Effect.runPromise(readDoPlan(home, planId))),
    );
    expect(one!.specSha256).not.toBe(two!.specSha256);
  });

  it("does not run a check again that the same plan has finished", async () => {
    makeRepo();
    register(CHECKS);
    setRepo({ tests: UNIT });
    const planId = await newPlan();
    const ran: Array<string> = [];
    const stopped = await Effect.runPromise(Effect.exit(start(planId, driverOf(ran, "cmd_fmt"))));
    expect(stopped._tag).toBe("Failure");
    expect(ran).toEqual(["cmd_lint"]);
    const out = await Effect.runPromise(
      resumeDoPlan({ home, planId, say: () => Effect.void, driveLive: driverOf(ran) }),
    );
    expect(ran).toEqual(["cmd_lint", "cmd_fmt", "unit"]);
    expect(out.exitCode).toBe(0);
  });

  it("leaves the specs of implement and investigate as they were", () => {
    const { settings } = loadedWith({ tests: UNIT });
    for (const request of [IMPL_REQ, INV_REQ]) {
      expect(JSON.stringify(buildDoSpec(settings, request, BASE_TREE, undefined, "p-1-a"))).toBe(
        JSON.stringify(buildDoSpec(settings, request, BASE_TREE)),
      );
    }
  });
});

describe("stage 5 review 3: a crash in the trial run is told, not tried again", () => {
  it("runs the command once and refuses with the end of its output", async () => {
    const log = join(base, "crash.txt");
    writeFileSync(log, "FATAL: first crash\n");
    let calls = 0;
    const [result] = await Effect.runPromise(
      probeWorkflowCommands({
        commands: [LINT],
        baseTreeSha: BASE_TREE,
        toolchain: undefined,
        dirs: {} as never,
        platform: "mac",
        toolRunner: {
          fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
          check: () =>
            Effect.sync(() => {
              calls += 1;
              return calls > 1
                ? { _tag: "exited" as const, port: "pass" as const }
                : {
                    _tag: "failed" as const,
                    failure: "crash" as const,
                    report: {
                      artifactId: "r",
                      kind: "check_report" as const,
                      title: "cmd_lint",
                      mimeType: "text/plain",
                      byteSize: 19,
                      sha256: "a".repeat(64),
                      uri: pathToFileURL(log).href,
                    },
                  };
            }),
        },
      }),
    );
    expect(calls).toBe(1);
    expect(result).toMatchObject({
      status: "unrunnable",
      reason: "コマンドが異常終了しました",
      outputTail: "FATAL: first crash",
    });
  });
});

describe("stage 5 review 4: the owner is shown every model and prompt", () => {
  const REVIEWED = workflow({
    name: "reviewed",
    kind: "implement",
    description: "審査あり",
    steps: [rounds([implement(), tests(), review()])],
  });

  it("tells whom each AI falls back to, in the summary, the settings and the step list", async () => {
    const repoSettings: RepoSettings = {
      tests: UNIT,
      agents: { implement: WITH_FALLBACKS, review: [WITH_FALLBACKS], verify: [ASTRA] },
    };
    const loaded = loadedWith(repoSettings);
    const { text } = buildDoSummary({ loaded, request: IMPL_REQ, warnings: [], recipe: REVIEWED });
    const asShown =
      "anthropic / claude-opus-5-6（力の入れ具合: low）（枠切れのとき: openai / gpt-6.3-astra（力の入れ具合: low）（枠切れのとき: anthropic / claude-sonnet-5-6（力の入れ具合: low）））";
    expect(text).toContain(`- 実装: ${asShown}`);
    expect(text).toContain("- 指摘の確かめ 1: openai / gpt-6.3-astra（力の入れ具合: low）\n");

    const steps = stepsOf(REVIEWED, repoSettings);
    expect(steps).toContain(
      "claude-opus-5-6 (low)（枠切れのとき: gpt-6.3-astra (low)（枠切れのとき: claude-sonnet-5-6 (low)））",
    );

    makeRepo();
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, "settings.json"),
      JSON.stringify({ agents: { implement: WITH_FALLBACKS } }),
      { mode: 0o600 },
    );
    const settings = await Effect.runPromise(invokeCli(["do", "settings", "--repo", repo]));
    expect(settings.stdout).toContain(
      "agents.implement: anthropic/claude/claude-opus-5-6 (low)（枠切れのとき: openai/codex/gpt-6.3-astra (low)（枠切れのとき: anthropic/claude/claude-sonnet-5-6 (low)）） [共通]",
    );
  });

  it("lists who checks the findings even when the workflow does not say", async () => {
    expect(stepsOf(REVIEWED, { tests: UNIT, agents: { verify: [ASTRA] } })).toContain(
      "   指摘の確かめ AI: gpt-6.3-astra (low)",
    );
    const none = { tests: UNIT, agents: { review: [], verify: [ASTRA] } };
    expect(stepsOf(REVIEWED, none)).not.toContain("指摘の確かめ AI");
    makeRepo();
    const shown = await Effect.runPromise(
      invokeCli(["do", "flow", "show", "implement", "--repo", repo, "--json"]),
    );
    const { steps } = JSON.parse(shown.stdout) as { steps: Array<{ kind: string; text: string }> };
    expect(steps.find(({ kind }) => kind === "review")!.text).toContain("指摘の確かめ AI: ");
  });

  const TOLD = workflow({
    name: "told",
    kind: "implement",
    description: "全部に指定",
    steps: [
      testFirst({ agent: OPUS, prompt: { mode: "add", text: "先書きの追加\n二行目" } }),
      rounds([
        implement(),
        tests(),
        review({ verify: [ASTRA], prompt: { mode: "add", text: "審査の追加" } }),
      ]),
    ],
    judge: { agent: ASTRA, prompt: { mode: "replace", text: "判断の置き換え" } },
  });

  it.each(["always", "never"] as const)(
    "shows what a workflow says of steps that do not run now (confirm.finish %s)",
    async (finish) => {
      const off: RepoSettings = {
        tests: UNIT,
        testFirst: "never",
        agents: { review: [] },
        confirm: { finish },
      };
      const text = stepsOf(TOLD, off);
      const lines = text.split("\n");
      const blockOf = (head: string) => {
        const from = lines.findIndex((line) => line.includes(head));
        const to = lines.findIndex((line, i) => i > from && !line.startsWith("   "));
        return lines.slice(from, to).join("\n");
      };
      const first = blockOf("テストを先に作る");
      expect(first).toContain(INACTIVE);
      expect(first).toContain("anthropic/claude/claude-opus-5-6");
      expect(first).toContain("先書きの追加");
      expect(first).toContain("二行目");
      const reviewed = blockOf("審査（");
      expect(reviewed).toContain(INACTIVE);
      expect(reviewed).toContain("指摘の確かめ AI: openai/codex/gpt-6.3-astra");
      expect(reviewed).toContain("審査の追加");
      const judged = blockOf("承認要否の判断");
      expect(judged).toMatch(/^- 承認要否の判断/);
      expect(judged).toContain(INACTIVE);
      expect(judged).toContain("openai/codex/gpt-6.3-astra");
      expect(judged).toContain("判断の置き換え");
      // The last of the steps, and nowhere in the drawing.
      const { settings } = settingsWithRecipe(loadedWith(off), TOLD);
      expect(text.indexOf("承認要否の判断")).toBeGreaterThan(text.lastIndexOf(". 完了"));
      expect(renderWorkflowMermaid(TOLD, settings)).not.toContain("承認要否の判断");

      makeRepo();
      register(TOLD);
      setRepo(off);
      const shown = await Effect.runPromise(
        invokeCli(["do", "flow", "show", TOLD.name, "--repo", repo, "--json"]),
      );
      const { steps } = JSON.parse(shown.stdout) as { steps: Array<Record<string, unknown>> };
      expect(steps.at(-1)).toMatchObject({ kind: "judge", active: false });
      expect(steps.at(-1)).not.toHaveProperty("number");
      expect(steps.at(-1)).not.toHaveProperty("mark");
    },
  );

  it("adds no judge where the workflow says nothing of it", () => {
    expect(stepsOf(REVIEWED, { tests: UNIT, confirm: { finish: "never" } })).not.toContain(
      "承認要否の判断",
    );
  });
});

describe("stage 5 review 5: a replaced role leaves none of the standard one behind", () => {
  // As before stage 6 ②: the texts below are pinned.
  const { settings } = loadedWith({ tests: UNIT, commands: false });
  const told = (mode: "add" | "replace" | undefined) => {
    const prompt = mode === undefined ? {} : { prompt: { mode, text: "独自の指示。" } };
    const impl = workflow({
      name: "i",
      kind: "implement",
      description: "d",
      steps: [rounds([implement(), tests(), review()])],
      judge: prompt,
    });
    const inv = workflow({
      name: "v",
      kind: "investigate",
      description: "d",
      steps: [rounds([investigate(), check(prompt)])],
      judge: prompt,
    });
    const options = { hasReview: true, hasVerify: true };
    const a = buildDoInstructions(settings, IMPL_REQ, { ...options, recipe: impl });
    const b = buildDoInstructions(settings, INV_REQ, { ...options, recipe: inv });
    return { judge: a.judge!, invJudge: b.judge!, check: b.check! };
  };

  it("gives a replaced judge its answers and no standard bar", () => {
    const { judge, invJudge } = told("replace");
    for (const text of [judge, invJudge]) {
      expect(text).not.toContain("合格条件を満たすか確かめられないとき");
      expect(text).not.toContain("それ以外は skip");
      expect(text).toContain("ask（人に確認してもらう）");
      expect(text).toContain("skip（確認を省いて完了する）");
      expect(text).toContain("reason は、");
    }
  });

  it("points a replaced check at no list that is not there", () => {
    const text = told("replace").check;
    expect(text).not.toContain("上の不合格条件");
    expect(text).toContain("approved を提出し");
    expect(text).toContain("rejected（problems");
  });

  // Taken from the code before this change: not a character of these may move.
  it.each([
    [undefined, "813a4895e0f18c6e0b1b6a51c80148602b3323ce615a21d454f8d5290b49df8d"],
    ["add", "562c6c3a57cb30bc1ab6bd76ef2ee0fb253e345e5535703b1246193ed33888b4"],
  ] as const)("keeps every text as it was with prompt %s", (mode, sha) => {
    expect(
      createHash("sha256")
        .update(JSON.stringify(told(mode)))
        .digest("hex"),
    ).toBe(sha);
  });
});

describe("stage 5 review 6: a report's numbers are the diagram's", () => {
  const facts = (flow: "checks" | "implement" | "investigate", commands: ReadonlyArray<object>) =>
    ({
      flow,
      tests: { configured: [], passed: [], failed: [], notRun: [] },
      commands,
    }) as unknown as Parameters<typeof renderOutcomeDetails>[0];
  const lint = { number: 2, id: "lint", kind: "command", label: "Lint 検査", status: "passed" };

  it("puts each test under its step's number", () => {
    const text = renderOutcomeDetails(
      facts("checks", [
        lint,
        {
          number: 3,
          id: "pkg_test_1",
          kind: "test",
          label: "テスト: pkg_test_1",
          status: "passed",
        },
        {
          number: 3,
          id: "pkg_test_2",
          kind: "test",
          label: "テスト: pkg_test_2",
          status: "failed",
          outputTail: "not ok 1",
        },
        { ...lint, number: 4, id: "fmt", label: "書式検査" },
      ]),
    ).join("\n");
    expect(text).toContain(
      [
        "2. Lint 検査 — 合格",
        "3. テスト",
        "   - pkg_test_1 — 合格",
        "   - pkg_test_2 — 不合格",
        "     出力（末尾）:",
        "       not ok 1",
        "4. 書式検査 — 合格",
      ].join("\n"),
    );
  });

  it("numbers the commands of the other workflows too", () => {
    for (const flow of ["implement", "investigate"] as const) {
      expect(renderOutcomeDetails(facts(flow, [lint]))).toContain("- 2. Lint 検査: 合格");
    }
  });
});
