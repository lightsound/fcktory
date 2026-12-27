import { execFileSync } from "node:child_process";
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
import { dirname, join } from "node:path";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { messageOf } from "../../src/spec/spec-parts.ts";
import { PartDefect } from "../../src/engine/services.ts";
import { probeTests, probeWorkflowCommands, TestProber } from "../../src/do/find-tests.ts";
import { ai, command, implement, review, rounds, tests, workflow } from "../../src/do/kit.ts";
import { checkPaths, PathsChecker, shrinkSettingsForPaths } from "../../src/do/paths/check.ts";
import { renderOutcomeDetails } from "../../src/do/report.ts";
import type { DoRequest } from "../../src/do/request.ts";
import {
  type DoTestSpec,
  loadDoSettings,
  mergeDoSettings,
  type RepoSettings,
} from "../../src/do/settings.ts";
import { buildDoSpec, validateDoSpec } from "../../src/do/spec.ts";
import { ToolRunner } from "../../src/engine/services.ts";
import { NEVER_STARTED } from "../../src/tools/snapshot-runner.ts";
import { asMac } from "../support/as-mac.ts";
import { invokeCli } from "../support/invoke-cli.ts";

const TREE = "1".repeat(40);
const REQ: DoRequest = {
  request: "色を直して",
  flow: "implement",
  flowReason: "修正のため",
  criteria: ["青になる"],
  start: { ask: false, reason: "軽微" },
};
const settingsWith = (repo: RepoSettings) => Effect.runSync(mergeDoSettings({ repo })).settings;
const test = (id: string, more: Partial<DoTestSpec> = {}): DoTestSpec => ({
  id,
  command: ["node", "--test", `${id}.test.mjs`],
  ...more,
});
const lint = (id: string) => command({ id, label: id, run: ["node", `${id}.mjs`] });
const recipeOf = (...steps: Parameters<typeof rounds>[0]) =>
  workflow({ name: "w", kind: "implement", description: "d", steps: [rounds(steps)] });

describe("every check of a round", () => {
  const graphOf = async (recipe: ReturnType<typeof recipeOf>, repo: RepoSettings) =>
    (await Effect.runPromise(validateDoSpec(buildDoSpec(settingsWith(repo), REQ, TREE, recipe))))
      .graph;

  it("has the checks that stand side by side end together, and no more than two run at once", async () => {
    const read = ai({ id: "look", label: "見る", instructions: "見る", access: "read" });
    const { pars } = await graphOf(recipeOf(implement(), lint("a"), tests(), read, lint("b")), {
      tests: [test("u"), test("v")],
      agents: { review: [] },
    });
    expect(Object.values(pars)).toHaveLength(1);
    const [par] = Object.values(pars);
    expect(par).toMatchObject({ join: "all", maxConcurrent: 2 });
    expect(par!.branches.map(({ nodeIds }) => nodeIds)).toEqual([
      ["cmd_a"],
      ["test_u"],
      ["test_v"],
    ]);
  });

  it("leaves a check alone as it was", async () => {
    const { pars } = await graphOf(recipeOf(implement(), tests()), {
      tests: [test("u")],
      agents: { review: [] },
    });
    expect(pars).toEqual({});
  });

  it("finds every way of sixteen commands sound, tried on two of them", async () => {
    const recipe = recipeOf(
      implement(),
      ...Array.from({ length: 16 }, (_, i) => lint(`c${i}`)),
      tests(),
      review(),
    );
    const settings = settingsWith({ tests: [test("u"), test("v")] });
    expect(shrinkSettingsForPaths(settings, recipe).note).toContain("コマンド 16→2 個");
    const found = await Effect.runPromise(checkPaths(recipe, settings, REQ));
    expect(found).toMatchObject({ status: "ok" });
  }, 60_000);
});

describe("the tests of the settings, tried before the work", () => {
  asMac();

  const runner = (
    outcome: (checkId: string, timeoutMs: number) => object,
  ): ToolRunner["Service"] => ({
    fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
    check: ({ node }) => Effect.sync(() => outcome(node.checkId, node.timeoutMs) as never),
  });
  const tried = (
    list: ReadonlyArray<DoTestSpec>,
    outcome: Parameters<typeof runner>[0],
    budgetMs?: number,
  ) =>
    Effect.runPromise(
      probeTests({
        tests: list,
        baseTreeSha: TREE,
        toolchain: undefined,
        dirs: {} as never,
        platform: "mac",
        toolRunner: runner(outcome),
        ...(budgetMs === undefined ? {} : { budgetMs }),
      }),
    );
  const failed = (failure: string) => ({ _tag: "failed", failure });

  it("says why no box could be opened", () => {
    expect(messageOf(new PartDefect({ reason: "no such user: fck-box" }))).toBe(
      "no such user: fck-box",
    );
    expect(messageOf(new Error("said"))).toBe("said");
  });

  it("tells what fails, what cannot run and what counts no test apart", async () => {
    const got = await tried(
      ["ok", "red", "crash", "code", "none"].map((id) => test(id)),
      (id) =>
        ({
          cmd_ok: { _tag: "exited", port: "pass" },
          cmd_red: { _tag: "exited", port: "fail" },
          cmd_crash: failed("crash"),
          cmd_code: failed("check_unmapped_exit"),
          cmd_none: failed("check_inconclusive"),
        })[id]!,
    );
    expect(got.map(({ status }) => status)).toEqual([
      "passed",
      "failed",
      "unrunnable",
      "unrunnable",
      "uncounted",
    ]);
  });

  it("refuses by a test's own time, and only warns by what is left for all", async () => {
    const seen: Array<number> = [];
    const late = (_: string, timeoutMs: number) => {
      seen.push(timeoutMs);
      return failed("timeout");
    };
    const [own] = await tried([test("own", { timeoutMs: 2_000 })], late, 60_000);
    expect(own).toMatchObject({
      status: "unrunnable",
      reason: "時間切れになりました（上限 2 秒）",
    });
    const [cut] = await tried([test("cut", { timeoutMs: 90_000 })], late, 60_000);
    expect(cut!.status).toBe("untried");
    expect(seen[0]).toBe(2_000);
    expect(seen[1]).toBeLessThanOrEqual(60_000);
    const none = await tried([test("late")], late, 0);
    expect(none[0]!.status).toBe("untried");
    expect(seen).toHaveLength(2);
  });

  it("refuses the one that takes all the time there is for every test", async () => {
    const late = () => failed("timeout");
    // The usual five minutes of a test are the five of them all; less than a second is no less.
    for (const [own, budgetMs] of [
      [undefined, undefined],
      [300_000, undefined],
      [59_500, 59_500],
      [60_000, 59_500],
    ] as const) {
      const more = own === undefined ? {} : { timeoutMs: own };
      const [got] = await tried([test("own", more)], late, budgetMs);
      expect(got!.status, String(own)).toBe("unrunnable");
    }
    const [cut] = await tried([test("cut", { timeoutMs: 60_000 })], late, 58_999);
    expect(cut!.status).toBe("untried");
  });

  it("starts no test once the time for all is over, whatever took it", async () => {
    let calls = 0;
    const got = await tried(
      [test("slow"), test("next")],
      () => {
        calls += 1;
        // As the packages of the first would, which its own time does not count.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_250);
        return { _tag: "exited", port: "pass" };
      },
      1_100,
    );
    expect(got.map(({ status }) => status)).toEqual(["passed", "untried"]);
    expect(calls).toBe(1);
  });

  it("does not take one that never started for one that fails", async () => {
    const outcome = () => ({ _tag: "exited", port: "fail", ...NEVER_STARTED });
    const [one] = await tried([test("u")], outcome);
    const [step] = await Effect.runPromise(
      probeWorkflowCommands({
        commands: [lint("a")],
        baseTreeSha: TREE,
        toolchain: undefined,
        dirs: {} as never,
        platform: "mac",
        toolRunner: runner(outcome),
      }),
    );
    for (const got of [one, step])
      expect(got).toMatchObject({
        status: "unrunnable",
        reason: "依存を入れられないため、動かせませんでした",
      });
  });

  it("names no setting that a test does not have", async () => {
    const [got] = await tried([test("u")], () => failed("check_unmapped_exit"));
    expect(got!.reason).toBe("終了コードが 0 でも 1 でもありません");
  });

  const plan = async (
    repoSettings: RepoSettings,
    probe: TestProber["Service"]["probe"],
    flow = "implement",
  ) => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "fck-s6s-")));
    const before = process.env.FCKTORY_HOME;
    try {
      const home = join(base, "home");
      const repo = join(base, "repo");
      mkdirSync(repo);
      const git = (...args: ReadonlyArray<string>) =>
        execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
          cwd: repo,
        });
      git("init", "-q");
      writeFileSync(join(repo, "a.mjs"), "export {};\n");
      git("add", ".");
      git("commit", "-q", "-m", "init");
      process.env.FCKTORY_HOME = home;
      const settings = Effect.runSync(loadDoSettings({ repoDir: repo })).files.repo.path;
      mkdirSync(dirname(settings), { recursive: true });
      writeFileSync(settings, JSON.stringify(repoSettings), { mode: 0o600 });
      const request = join(base, "request.json");
      writeFileSync(request, JSON.stringify({ ...REQ, flow }));
      const said = await Effect.runPromise(
        invokeCli(["do", "plan", "--repo", repo, "--request", request, "--json"]).pipe(
          Effect.provide(
            Layer.merge(
              Layer.succeed(TestProber, { probe }),
              Layer.succeed(PathsChecker, {
                check: () => Effect.succeed({ status: "ok", states: 1, merged: 1, seconds: 0 }),
              }),
            ),
          ),
        ),
      );
      const plans = existsSync(join(home, "plans")) ? readdirSync(join(home, "plans")) : [];
      return { said, plans };
    } finally {
      if (before === undefined) delete process.env.FCKTORY_HOME;
      else process.env.FCKTORY_HOME = before;
      rmSync(base, { recursive: true, force: true });
    }
  };
  const TESTS = { tests: [test("u"), test("v")] };

  it("makes no plan where one cannot run, and says how to mend it", async () => {
    const { said, plans } = await plan(TESTS, (o) =>
      Effect.succeed(
        o.tests.map((one) => ({
          test: one,
          status: "unrunnable" as const,
          reason: "コマンドが異常終了しました",
          outputTail: "Segmentation fault",
        })),
      ),
    );
    expect(said.ok).toBe(false);
    const { userMessage } = said.error as { userMessage: string };
    expect(userMessage).toContain("始める前の試しで動かせないテストがあるため、計画を作れません");
    expect(userMessage).toContain("Segmentation fault");
    expect(userMessage).toContain("`tests`");
    expect(plans).toEqual([]);
  });

  it("warns of one that fails already and of one there was no time for", async () => {
    const { said } = await plan(TESTS, (o) =>
      Effect.succeed([
        { test: o.tests[0]!, status: "failed" as const, outputTail: "first\n1 failing" },
        { test: o.tests[1]!, status: "untried" as const },
      ]),
    );
    expect(said.ok).toBe(true);
    const { summary, warnings } = JSON.parse(said.stdout) as {
      summary: string;
      warnings: ReadonlyArray<string>;
    };
    expect(summary).toMatch(/始める前の試し: テスト 1 件（\d+ 秒）/);
    expect(warnings).toContain("テスト u は、始める前から落ちています: 1 failing");
    expect(warnings.some((w) => w.startsWith("テスト v は、時間の上限"))).toBe(true);
    expect(summary).toContain("始める前から落ちています");
  });

  it("does not try the tests of a workflow of checks alone", async () => {
    let calls = 0;
    const { said } = await plan(
      TESTS,
      () => {
        calls += 1;
        return Effect.succeed([]);
      },
      "checks",
    );
    expect(said.ok).toBe(true);
    expect(calls).toBe(0);
  });
});

describe("the repository's own .claude", () => {
  const LINE = "`.claude/`";

  it("is written by a command: the CLI's own tools refuse it", () => {
    const words = (commands: boolean) =>
      buildDoSpec(settingsWith({ tests: [test("u")], commands }), REQ, TREE).instructions;
    expect(words(true).impl).toContain(LINE);
    expect(words(true).review).not.toContain(LINE);
    expect(words(false).impl).not.toContain(LINE);
  });

  it("is named in what the owner reads, where the next Claude would run it", () => {
    const facts = {
      flow: "implement",
      risk: {
        tier: "tier2",
        reasons: [],
        changedPaths: [".claude/rules/a.md", ".claude/settings.json"],
        deletedPaths: [".claude/hooks/x.sh", ".claude/settings.json"],
        protectedHits: [],
      },
      tests: { configured: [], passed: [], failed: [], notRun: [] },
      usedAis: [],
      stops: [],
    } as unknown as Parameters<typeof renderOutcomeDetails>[0];
    expect(renderOutcomeDetails(facts)).toContain(
      "次に開いた人の Claude で勝手に動きうる設定: .claude/settings.json, .claude/hooks/x.sh",
    );
  });
});
