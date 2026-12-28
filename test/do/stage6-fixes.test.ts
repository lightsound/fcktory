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
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Layer, Result } from "effect";
import { describe, expect, it } from "vitest";
import { renderWorkflowMermaid, renderWorkflowSteps } from "../../src/cli/do-flow.ts";
import { validateRunSpec } from "../../src/run/run-spec.ts";
import { installProblem } from "../../src/do/dependencies.ts";
import { commandNameProblem, FixProber, readReportTail } from "../../src/do/find-tests.ts";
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
import { PathsChecker } from "../../src/do/paths/check.ts";
import { readDoPlan } from "../../src/do/plan-store.ts";
import { BUILT_IN } from "../../src/do/recipe.ts";
import type { DoRequest } from "../../src/do/request.ts";
import {
  decodeResolvedDoSettings,
  decodeSettingsLayer,
  mergeDoSettings,
  type RepoSettings,
} from "../../src/do/settings.ts";
import { buildDoSpec, validateDoSpec } from "../../src/do/spec.ts";
import { asMac } from "../support/as-mac.ts";
import { invokeCli } from "../support/invoke-cli.ts";

/* 第 6 段①: the commands of the settings' `fixes`, which put an AI's work in order. */

asMac();

const TREE = "1".repeat(40);
const VP = "node_modules/vite-plus/bin/vp";
const FMT = { id: "fmt", label: "整形", run: ["node", VP, "fmt", "--write"] } as const;
const LINT = { id: "lint", label: "lint", run: ["node", "lint.mjs", "--fix"], minutes: 2 } as const;
const NODE_TEST = { id: "unit", command: ["node", "--test"] } as const;
const REQUEST: DoRequest = {
  request: "ボタンを青に",
  flow: "implement",
  flowReason: "軽微",
  criteria: ["青い"],
  start: { ask: false, reason: "軽微" },
};
const settingsOf = (repo: RepoSettings) => Effect.runSync(mergeDoSettings({ repo })).settings;
const decoded = (layer: "global" | "repo" | "override", fixes: unknown) =>
  Effect.runSync(Effect.result(decodeSettingsLayer(layer, { fixes }, "s.json")));

const TIDY = ai({ id: "tidy", label: "整理", instructions: "整える", access: "write" });
const LOOK = ai({ id: "look", label: "見る", instructions: "見る", access: "read" });
const custom = (steps: Parameters<typeof rounds>[0]): Recipe =>
  workflow({ name: "mine", kind: "implement", description: "私の工程", steps: [rounds(steps)] });

describe("the setting `fixes`", () => {
  it("is taken by every layer, the last one's in the place of the others'", () => {
    for (const layer of ["global", "repo", "override"] as const)
      expect(Result.isSuccess(decoded(layer, [FMT, LINT])), layer).toBe(true);
    const { settings, sources } = Effect.runSync(
      mergeDoSettings({ global: { fixes: [FMT] }, repo: { fixes: [LINT] } }),
    );
    expect([settings.fixes, sources.fixes]).toEqual([[LINT], "repo"]);
    const none = Effect.runSync(
      mergeDoSettings({ repo: { fixes: [LINT] }, override: { fixes: [] } }),
    );
    expect([none.settings.fixes, none.sources.fixes]).toEqual([[], "override"]);
    expect(Effect.runSync(mergeDoSettings({})).settings).not.toHaveProperty("fixes");
    expect(Effect.runSync(decodeResolvedDoSettings(settings, "plan"))).toEqual(settings);
  });

  it("refuses what is no list of commands", () => {
    for (const bad of [
      [FMT, FMT],
      Array.from({ length: 9 }, (_, i) => ({ ...FMT, id: `f${i}` })),
      [{ ...FMT, run: [] }],
      [{ ...FMT, run: ["node", "a\u0000"] }],
      [{ ...FMT, minutes: 0 }],
      [{ ...FMT, minutes: 31 }],
      [{ ...FMT, minutes: 1.5 }],
      [{ ...FMT, id: "A b" }],
      [{ ...FMT, label: "" }],
      [{ ...FMT, label: "二\n行" }],
      [{ ...FMT, failCodes: [1] }],
    ])
      expect(Result.isFailure(decoded("repo", bad)), JSON.stringify(bad)).toBe(true);
  });

  it("is looked at with the checks, in work that writes alone", () => {
    const tsc = settingsOf({ fixes: [{ ...FMT, run: ["prettier", "--write"] }] });
    const said = commandNameProblem(BUILT_IN.implement, tsc, false);
    expect(said).toContain("自動修正 整形: prettier というコマンドは使えません");
    expect(said).toContain("node_modules");
    expect(commandNameProblem(BUILT_IN.investigate, tsc, false)).toBeUndefined();
    const unusable = { kind: "unusable", why: "Bun がない" } as const;
    const settings = settingsOf({ fixes: [FMT, LINT] });
    const why = installProblem(BUILT_IN.implement, settings, unusable);
    expect(why).toContain("自動修正 整形");
    expect(why).not.toContain("自動修正 lint");
    expect(installProblem(BUILT_IN.checks, settings, unusable)).toBeUndefined();
  });
});

describe("the spec's `fixes`", () => {
  const made = (recipe: Recipe | undefined, repo: RepoSettings = { fixes: [FMT, LINT] }) =>
    buildDoSpec(settingsOf({ tests: [], ...repo }), REQUEST, TREE, recipe);

  it("names the last step of the rounds that writes", () => {
    const nodesOf = (recipe?: Recipe) => made(recipe).fixes!.map(({ nodeId }) => nodeId);
    expect(made(undefined).fixes).toEqual([
      { nodeId: "impl", id: "fmt", label: "整形", command: FMT.run, timeoutMs: 300_000 },
      { nodeId: "impl", id: "lint", label: "lint", command: LINT.run, timeoutMs: 120_000 },
    ]);
    expect(nodesOf(custom([implement(), LOOK, review()]))).toEqual(["impl", "impl"]);
    expect(nodesOf(custom([implement(), TIDY, LOOK, review()]))).toEqual([
      "step_tidy",
      "step_tidy",
    ]);
  });

  it("is not there where nothing is to be fixed, or nothing is written", () => {
    expect(made(undefined, { fixes: [] })).toEqual(made(undefined, {}));
    expect(made(undefined, {})).not.toHaveProperty("fixes");
    for (const flow of ["investigate", "checks"] as const) {
      const spec = buildDoSpec(
        settingsOf({ fixes: [FMT], tests: [NODE_TEST] }),
        { ...REQUEST, flow },
        TREE,
      );
      expect(spec).not.toHaveProperty("fixes");
    }
  });

  it("is checked by `fcktory run`, and given on", async () => {
    const spec = made(custom([implement(), LOOK, review()]));
    const read = await Effect.runPromise(validateDoSpec(spec));
    expect(read.fixes).toEqual(spec.fixes);
    const [fmt] = spec.fixes!;
    const why = (fixes: unknown) =>
      Effect.runPromise(Effect.flip(validateRunSpec({ ...spec, fixes }, { file: "/s.json" }))).then(
        ({ userMessage }) => String(userMessage),
      );
    expect(await why([{ ...fmt, nodeId: "nowhere" }])).toContain("'nowhere'");
    expect(await why([{ ...fmt, nodeId: "step_look" }])).toContain("'step_look'");
    expect(await why([{ ...fmt, command: ["tsc"] }])).toContain("'tsc'");
    expect(await why([{ ...fmt, command: ["toString"] }])).toContain("'toString'");
    expect(await why([fmt, fmt])).toContain("same id");
    expect(await why([{ ...fmt, more: 1 }])).toContain("fixes");
    const { fixes: _, ...without } = spec;
    expect(
      await Effect.runPromise(validateRunSpec(without, { file: "/s.json" })),
    ).not.toHaveProperty("fixes");
  });
});

describe("the step it is shown as", () => {
  const recipe = custom([
    implement(),
    LOOK,
    command({ id: "types", label: "型", run: ["node", "types.mjs"] }),
    tests(),
    review(),
  ]);
  const on = settingsOf({ fixes: [FMT, LINT], tests: [] });
  const off = settingsOf({ tests: [] });

  it("is numbered right after the last that writes, and is none without fixes", () => {
    const steps = renderWorkflowSteps(recipe, on);
    expect(steps).toMatch(/^1\. 実装/m);
    expect(steps).toContain("2. 自動修正：整形、lint");
    expect(steps).toMatch(/^3\. 見る/m);
    const diagram = renderWorkflowMermaid(recipe, on);
    expect(diagram).toMatch(/r2\["② 自動修正：整形、lint/);
    expect(diagram).toContain("r1 --> r2");
    for (const text of [renderWorkflowSteps(recipe, off), renderWorkflowMermaid(recipe, off)])
      expect(text).not.toContain("自動修正");
    expect(renderWorkflowSteps(recipe, settingsOf({ tests: [], fixes: [] }))).toBe(
      renderWorkflowSteps(recipe, off),
    );
    expect(renderWorkflowSteps(BUILT_IN.investigate, on)).not.toContain("自動修正");
  });

  it("is told to the AI that implements, and to the others by the same numbers", () => {
    const { instructions } = buildDoSpec(on, REQUEST, TREE, recipe);
    expect(instructions.impl).toContain(
      "この後 fcktory が次を自動で動かすので、整形だけの直しに手間をかけなくてよい：整形、lint",
    );
    expect(instructions.review).toContain("2. 自動修正：整形、lint");
    expect(instructions.review).toMatch(/^3\. 見る/m);
    expect(JSON.stringify(buildDoSpec(off, REQUEST, TREE, recipe))).not.toMatch(
      /自動修正|この後 fcktory/,
    );
  });
});

describe("the end of an output that is shown", () => {
  const shown = (text: string) => {
    const dir = mkdtempSync(join(tmpdir(), "fck-tail-"));
    try {
      writeFileSync(join(dir, "out"), text);
      return readReportTail(pathToFileURL(join(dir, "out")).href);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const key = (lines: number) => ({
    begin: "-----BEGIN RSA PRIVATE KEY-----\n",
    body: `${"QUJD".repeat(16)}\n`.repeat(lines),
    end: "-----END RSA PRIVATE KEY-----\n",
  });

  it("has no line of a private key, wherever its first line is", () => {
    for (const lines of [3, 2000]) {
      const { begin, body, end } = key(lines);
      expect(shown(`before\n${begin}${body}${end}after\n`)).toBe("before\n…\nafter");
      expect(shown(`before\n${begin}${body}`)).toBe("before\n…");
      expect(shown(`${body}${end}after\n`)).toBe("…\nafter");
    }
    expect(shown("one\r\ntwo\n\n")).toBe("one\ntwo");
  });
});

describe("do plan with fixes", () => {
  type Probed = Effect.Success<ReturnType<FixProber["Service"]["probe"]>>[number];
  const planned = async (result: (one: Probed["fix"]) => Probed, flow = "implement") => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "fck-s6-")));
    const before = process.env.FCKTORY_HOME;
    try {
      const home = join(base, "home");
      const repo = join(base, "repo");
      mkdirSync(repo);
      writeFileSync(join(repo, "a.mjs"), "1;\n");
      const git = (...args: ReadonlyArray<string>) =>
        execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], {
          cwd: repo,
        });
      git("init", "-q");
      git("add", ".");
      git("commit", "-q", "-m", "init");
      mkdirSync(home);
      writeFileSync(join(home, "settings.json"), JSON.stringify({ fixes: [LINT] }));
      const file = join(base, "request.json");
      writeFileSync(file, JSON.stringify({ ...REQUEST, flow }));
      process.env.FCKTORY_HOME = home;
      let asked = 0;
      const out = await Effect.runPromise(
        invokeCli(["do", "plan", "--repo", repo, "--request", file, "--json"]).pipe(
          Effect.provide(
            Layer.merge(
              Layer.succeed(PathsChecker, {
                check: () => Effect.succeed({ status: "ok", states: 1, merged: 1, seconds: 0 }),
              }),
              Layer.succeed(FixProber, {
                probe: ({ fixes }) => Effect.sync(() => ((asked += 1), fixes.map(result))),
              }),
            ),
          ),
        ),
      );
      const shown = await Effect.runPromise(invokeCli(["do", "settings", "--repo", repo]));
      if (!out.ok) {
        const plans = join(home, "plans");
        const kept = existsSync(plans) ? readdirSync(plans) : [];
        const { userMessage } = out.error as { readonly userMessage?: string };
        return { asked, why: String(userMessage), kept, shown: shown.stdout };
      }
      const { planId } = JSON.parse(out.stdout) as { planId: string };
      const saved = await Effect.runPromise(readDoPlan(home, planId));
      return { asked, summary: saved.summary, spec: saved.spec, shown: shown.stdout };
    } finally {
      if (before === undefined) delete process.env.FCKTORY_HOME;
      else process.env.FCKTORY_HOME = before;
      rmSync(base, { recursive: true, force: true });
    }
  };

  it("makes none where one cannot be run, and says why", async () => {
    const out = await planned((fix) => ({
      fix,
      status: "unrunnable",
      reason: "時間切れ",
      outputTail: "still at it",
    }));
    expect(out.why).toContain("自動修正「lint」");
    expect(out.why).toContain("時間切れ");
    expect(out.why).toContain("still at it");
    expect(out.kept).toEqual([]);
  });

  it("tells of one that ended with another code than 0, and makes the plan", async () => {
    const out = await planned((fix) => ({
      fix,
      status: "failed",
      exitCode: 3,
      outputTail: "first\n2 problems left",
    }));
    expect(out.summary).toContain(
      "自動修正「lint」は、始める前の試しで終了コード 3 で終わりました: 2 problems left",
    );
    expect(out.summary).toMatch(/2\. 実装.*\n {2}3\. 自動修正：lint/);
    expect(out.spec!.fixes).toMatchObject([{ nodeId: "impl", id: "lint" }]);
    expect(out.shown).toContain("fixes: lint: node lint.mjs --fix [共通]");
  });

  it("tries none in work that only looks", async () => {
    const out = await planned((fix) => ({ fix, status: "passed" }), "investigate");
    expect(out.asked).toBe(0);
    expect(out.summary).not.toContain("自動修正");
  });
});
