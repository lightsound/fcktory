import { Effect, Result } from "effect";
import { describe, expect, it } from "vitest";
import { usesCommands } from "../../src/do/flows.ts";
import type { DoRequest } from "../../src/do/request.ts";
import {
  decodeSettingsLayer,
  mergeDoSettings,
  type OverrideSettings,
  type RepoSettings,
  type ResolvedDoSettings,
} from "../../src/do/settings.ts";
import { buildDoSpec, validateDoSpec } from "../../src/do/spec.ts";
import { buildDoSummary } from "../../src/do/summary.ts";
import type { Recipe } from "../../src/do/kit.ts";
import { FINDINGS_V2 } from "../../src/ir/findings.ts";
import { asMac } from "../support/as-mac.ts";

/*
 * Stage 6 ②: which AIs of a `fcktory do` run may run commands while they work, and what each is
 * told of it. The commands themselves are in test/tools/command-desk*.test.ts.
 */

asMac();

const TREE = "0".repeat(40);
const REQUEST: DoRequest = {
  request: "add を直して",
  flow: "implement",
  flowReason: "バグ修正",
  criteria: ["add(2, 3) が 5 を返す"],
  start: { ask: false, reason: "小規模" },
};
const INVESTIGATE: DoRequest = { ...REQUEST, flow: "investigate" };
const TESTS: RepoSettings = {
  visibility: "private",
  tests: [{ id: "unit", command: ["node", "--test", "a b.js"] }],
};
const merged = (repo: RepoSettings = {}, override?: OverrideSettings) =>
  Effect.runSync(
    mergeDoSettings({
      repo: { ...TESTS, ...repo },
      ...(override === undefined ? {} : { override }),
    }),
  );
const specOf = (settings: ResolvedDoSettings, request = REQUEST, recipe?: Recipe) =>
  buildDoSpec(settings, request, TREE, recipe);

describe("the setting `commands`", () => {
  it("is on by default, and the narrower layer wins", () => {
    const at = (layers: Parameters<typeof mergeDoSettings>[0]) => {
      const { settings, sources } = Effect.runSync(mergeDoSettings(layers));
      return [settings.commands, sources.commands];
    };
    const [global, repo, override] = [{ commands: false }, { commands: true }, { commands: false }];
    expect(at({})).toEqual([true, "default"]);
    expect(at({ global })).toEqual([false, "global"]);
    expect(at({ global, repo })).toEqual([true, "repo"]);
    expect(at({ global, repo, override })).toEqual([false, "override"]);
  });

  it.each(["global", "repo", "override"] as const)("takes a boolean alone (%s)", (layer) => {
    const read = (commands: unknown) =>
      Result.isSuccess(
        Effect.runSync(Effect.result(decodeSettingsLayer(layer, { commands }, "test"))),
      );
    expect([true, false, "true", 1, null, ["impl"]].map(read)).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
  });

  it("is for every AI but the one that judges whether to ask", () => {
    const steps = ["test_author", "impl", "review", "verify", "investigate", "check"] as const;
    for (const step of steps) {
      expect(usesCommands({ commands: true }, step), step).toBe(true);
      expect(usesCommands({ commands: false }, step), step).toBe(false);
      expect(usesCommands({}, step), step).toBe(false);
    }
    expect(usesCommands({ commands: true }, "judge")).toBe(false);
  });
});

describe("the spec of a run with commands", () => {
  const custom: Recipe = {
    version: 1,
    name: "with-docs",
    kind: "implement",
    description: "文書も直す",
    steps: [
      { step: "testFirst" },
      {
        step: "rounds",
        steps: [
          { step: "implement" },
          { step: "ai", id: "docs", label: "文書", instructions: "直す", access: "write" },
          { step: "tests" },
          { step: "review" },
          { step: "ai", id: "sec", label: "安全", instructions: "見る", access: "read" },
        ],
      },
    ],
  };

  it("names the AIs that may, the judge not among them, and is a valid one", async () => {
    const { settings } = merged({}, { testFirst: "always" });
    const spec = specOf(settings);
    const reviewers = settings.agents.review.map((_, i) => `review_${i + 1}`);
    expect(reviewers.length).toBeGreaterThan(1);
    expect(spec.commands).toEqual(["test_author", "impl", ...reviewers, "verify"]);
    expect(Object.keys(spec.instructions)).toContain("judge");
    expect((await Effect.runPromise(validateDoSpec(spec))).commands).toEqual(spec.commands);

    const inv = specOf(merged().settings, INVESTIGATE);
    expect(inv.commands).toEqual(["investigate", "check"]);
    expect((await Effect.runPromise(validateDoSpec(inv))).commands).toEqual(inv.commands);
  });

  it("names the steps of the owner's own, those that write and those that read", async () => {
    const { settings } = merged({}, { testFirst: "never" });
    const spec = specOf(settings, REQUEST, custom);
    expect(spec.commands).toEqual(expect.arrayContaining(["impl", "step_docs", "step_sec"]));
    expect((await Effect.runPromise(validateDoSpec(spec))).commands).toEqual(spec.commands);
  });

  it("is, without them, to the letter what a plan from before the setting has", () => {
    const { settings } = merged();
    const { commands: _, ...before } = settings;
    for (const request of [REQUEST, INVESTIGATE]) {
      const old = JSON.stringify(specOf(before, request));
      expect(JSON.stringify(specOf({ ...settings, commands: false }, request))).toBe(old);
      expect(old).not.toMatch(/run_command|"commands"/);
      expect(JSON.stringify(specOf(settings, request))).not.toBe(old);
    }
  });

  it("has none where no AI runs", () => {
    expect(specOf(merged().settings, { ...REQUEST, flow: "checks" }).commands).toBeUndefined();
  });

  it.each([
    ["an executor the flow has not", ["impl", "nobody"], /'nobody'/],
    ["one twice", ["impl", "impl"], /commands/],
    ["what is no list", true, /commands/],
  ])("is refused for %s", async (_, commands, why) => {
    const spec = { ...specOf(merged().settings), commands } as never;
    const read = await Effect.runPromise(Effect.result(validateDoSpec(spec)));
    expect(Result.isFailure(read) && read.failure.message).toMatch(why);
  });
});

describe("what the AIs are told of commands", () => {
  const { settings } = merged({}, { testFirst: "always" });
  const withPackages: ResolvedDoSettings = {
    ...settings,
    dependencies: { bun: "/opt/bun", version: "1.4.4" },
  };
  const told = (given: ResolvedDoSettings, request = REQUEST) =>
    specOf(given, request).instructions;

  it("says what there is in the box, to those that may alone", () => {
    const words = told(settings);
    for (const id of ["test_author", "impl", "review", "verify"]) {
      expect(words[id], id).toContain("## コマンドの使い方");
      expect(words[id], id).toContain("`run_command`");
    }
    expect(words.judge).not.toContain("run_command");
    const inv = told(settings, INVESTIGATE);
    expect(inv.investigate).toContain("## コマンドの使い方");
    expect(inv.check).toContain("## コマンドの使い方");
    expect(inv.judge).not.toContain("run_command");
  });

  it("gives the repository's checks as a shell takes them", () => {
    for (const id of ["test_author", "impl", "review", "verify"])
      expect(told(settings)[id], id).toContain("node --test 'a b.js'");
    const none = Effect.runSync(mergeDoSettings({})).settings;
    expect(told(none).impl).toContain("## コマンドの使い方");
    expect(told(none).impl).not.toContain("このリポの検査");
  });

  it("has who writes run them before it submits, and who reviews try what it claims", () => {
    const words = told(settings);
    expect(words.impl).toContain("提出の前に");
    expect(words.review).not.toContain("提出の前に");
    for (const id of ["review", "verify"]) expect(words[id], id).toContain("確かめられなければ");
    expect(words.impl).not.toContain("確かめられなければそう書く");
  });

  it("does not tell the author of the tests that it may be unable to run them", () => {
    const cannot = "自分ではテストを実行できないかもしれない";
    expect(told(settings).test_author).not.toContain(cannot);
    expect(told({ ...settings, commands: false }).test_author).toContain(cannot);
    const noMeans = "自分で動かす手段が無い";
    expect(told(settings).judge).not.toContain(noMeans);
    expect(told({ ...settings, commands: false }).judge).toContain(noMeans);
  });

  it("says of node_modules what is so: there as the step began, or not at all", () => {
    const absent = "node_modules は手元に無い";
    const stays = "この手順を始めたとき";
    expect(told(withPackages).impl).not.toContain(absent);
    expect(told(withPackages).impl).toContain(stays);
    expect(told(withPackages).review).toContain(stays);
    expect(told({ ...withPackages, commands: false }).impl).toContain(absent);
    expect(told(settings).impl).not.toContain(stays);
  });
});

describe("the summary of a plan", () => {
  const textOf = (repo: RepoSettings, override?: OverrideSettings) => {
    const loaded = {
      ...merged(repo, override),
      files: { global: undefined, repo: undefined },
      repoRoot: "/r",
      worktreeRoot: "/r",
    } as unknown as Parameters<typeof buildDoSummary>[0]["loaded"];
    return buildDoSummary({ loaded, request: REQUEST, warnings: [] }).text;
  };
  it("says whether they are used, and whether the request says so", () => {
    expect(textOf({})).toMatch(/^仕事中のコマンド: 使う \[標準\]$/m);
    expect(textOf({ commands: false })).toMatch(/^仕事中のコマンド: 使わない \[リポ/m);
    expect(textOf({})).not.toContain("- 仕事中のコマンド");
    expect(textOf({}, { commands: false })).toContain("- 仕事中のコマンド: 使わない");
    expect(textOf({}, { commands: true })).toContain("- 仕事中のコマンド: 使う");
  });
});

describe("the browser of those commands (stage 6 ③)", () => {
  const KIT = "/f/tools/browser-1";
  const { settings } = merged();
  const withKit = { ...settings, browserKit: KIT };

  it("is on by default, a boolean, and the narrower layer wins", () => {
    const at = (layers: Parameters<typeof mergeDoSettings>[0]) => {
      const { settings: got, sources } = Effect.runSync(mergeDoSettings(layers));
      return [got.browser, sources.browser];
    };
    const [global, repo, override] = [{ browser: false }, { browser: true }, { browser: false }];
    expect(at({})).toEqual([true, "default"]);
    expect(at({ global })).toEqual([false, "global"]);
    expect(at({ global, repo })).toEqual([true, "repo"]);
    expect(at({ global, repo, override })).toEqual([false, "override"]);
    for (const layer of ["global", "repo", "override"] as const) {
      const read = (raw: object) =>
        Result.isSuccess(Effect.runSync(Effect.result(decodeSettingsLayer(layer, raw, "test"))));
      expect([{ browser: false }, { browser: "no" }, { browserKit: KIT }].map(read)).toEqual([
        true,
        false,
        false,
      ]);
    }
  });

  it("is in the spec of a plan that has it, and all else is as without the setting", async () => {
    const { browser: _, ...before } = settings;
    const plain = specOf(before);
    expect(plain).not.toHaveProperty("browser");
    expect(specOf(settings)).toEqual(plain);
    expect(specOf({ ...settings, browser: false })).toEqual(plain);
    expect(specOf({ ...withKit, commands: false })).toEqual(specOf({ ...before, commands: false }));
    const spec = specOf(withKit);
    expect({ ...spec, instructions: plain.instructions }).toEqual({ ...plain, browser: KIT });
    expect(await Effect.runPromise(validateDoSpec(spec))).toMatchObject({ browser: KIT });
    expect(await Effect.runPromise(validateDoSpec(plain))).not.toHaveProperty("browser");
    const { commands: __, ...alone } = spec;
    expect(await Effect.runPromise(validateDoSpec(alone))).not.toHaveProperty("browser");
    const refused = await Effect.runPromise(
      Effect.result(validateDoSpec({ ...spec, browser: "/usr/x" })),
    );
    expect(Result.isFailure(refused)).toBe(true);
  });

  it("is told of to those that have it: how an app stays, and what to say of what was not seen", () => {
    const { instructions } = specOf(withKit);
    const stays = "背景に残したプロセスは、この手順が終わるまで動き続ける";
    for (const id of ["test_author", "impl", "review", "verify"]) {
      expect(instructions[id], id).toContain("`playwright-cli`");
      expect(instructions[id], id).toContain(stays);
      expect(specOf(settings).instructions[id], id).toContain(stays);
      expect(specOf(settings).instructions[id], id).not.toContain("playwright");
    }
    expect(instructions.verify).toContain("「未確認」と書く");
    expect(instructions.review).toContain("変わった所を必ず見る");
    // What was not seen is no `cleared` (ir/expand-review.ts): it is a finding, that rejects nothing.
    const unseen = instructions.review!.split("\n").find((line) => line.includes("画面は未確認"))!;
    expect(unseen).toMatch(/見た所と結果は cleared の reason に/);
    expect(unseen).toMatch(/見ていなければ、cleared には書かず、findings に 1 件書く/);
    const asked = Object.fromEntries(
      [...unseen.matchAll(/(severity|origin|category) は (\w+)/g)].map(([, key, value]) => [
        key,
        value,
      ]),
    );
    expect(asked).toEqual({ severity: "note", origin: "change", category: "other" });
    const { properties } = FINDINGS_V2 as unknown as {
      readonly properties: {
        readonly findings: {
          readonly items: { readonly properties: Record<string, { readonly enum: Array<string> }> };
        };
      };
    };
    for (const [key, value] of Object.entries(asked))
      expect(properties.findings.items.properties[key]!.enum).toContain(value);
    expect(instructions.verify).not.toContain("必ず見る");
    expect(specOf(settings).instructions.review).not.toContain("画面");
    expect(instructions.impl).toContain("画面は未確認");
    expect(instructions.test_author).not.toContain("未確認");
    expect(instructions.judge).toBe(specOf(settings).instructions.judge);
  });

  it("is in the summary with what keeps it from being used", () => {
    const textOf = (more: object, override?: OverrideSettings) => {
      const { settings: got, sources } = merged({}, override);
      const loaded = {
        settings: { ...got, ...more },
        sources,
        files: { global: undefined, repo: undefined },
        repoRoot: "/r",
        worktreeRoot: "/r",
      } as unknown as Parameters<typeof buildDoSummary>[0]["loaded"];
      return buildDoSummary({ loaded, request: REQUEST, warnings: [] }).text;
    };
    expect(textOf({ browserKit: KIT })).toMatch(/^仕事中のブラウザ: 使う \[標準\]$/m);
    expect(textOf({})).toMatch(/^仕事中のブラウザ: 使わない（画面を持つリポに見えないか、/m);
    expect(textOf({ commands: false, browserKit: KIT })).toMatch(
      /^仕事中のブラウザ: 使わない（仕事中のコマンドを使わないため）/m,
    );
    expect(textOf({}, { browser: false })).toMatch(/^仕事中のブラウザ: 使わない \[/m);
    expect(textOf({}, { browser: false })).toContain("- 仕事中のブラウザの設定: false");
    expect(textOf({}, { browser: true })).toContain("- 仕事中のブラウザの設定: true");
    const off = textOf({ browserKit: KIT }, { browser: true, commands: false });
    expect(off).toContain("- 仕事中のコマンド: 使わない");
    expect(off).toContain("- 仕事中のブラウザの設定: true");
    expect(off).toMatch(/^仕事中のブラウザ: 使わない（仕事中のコマンドを使わないため）/m);
    expect(textOf({})).not.toContain("- 仕事中のブラウザ");
  });
});
