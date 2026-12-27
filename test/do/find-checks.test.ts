import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Layer } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectChecks, withOwnNames, type CheckCandidate } from "../../src/do/collect-checks.ts";
import { listOf, tryChecks } from "../../src/do/find-checks.ts";
import {
  CommandProber,
  FixProber,
  type probeFixes,
  type probeWorkflowCommands,
} from "../../src/do/find-tests.ts";
import { PathsChecker } from "../../src/do/paths/check.ts";
import { loadDoSettings, type RepoSettings } from "../../src/do/settings.ts";
import { asMac } from "../support/as-mac.ts";
import { invokeCli } from "../support/invoke-cli.ts";

/*
 * `fcktory do checks`: what a repository may be checked with, the list its owner chooses from,
 * and what is saved of it (docs/design/do-command.md, stage 6 ⑥).
 */

asMac();

const SHA = `sha512-${"A".repeat(86)}==`;
const lockOf = (tools: Readonly<Record<string, string>>) =>
  JSON.stringify({
    lockfileVersion: 1,
    configVersion: 1,
    workspaces: {
      "": {
        name: "r",
        devDependencies: Object.fromEntries(Object.values(tools).map((name) => [name, "^1.0.0"])),
      },
    },
    packages: Object.fromEntries(
      Object.entries(tools).map(([bin, name]) => [
        name,
        [`${name}@1.0.0`, "", { bin: { [bin]: `bin/${bin}` } }, SHA],
      ]),
    ),
  });
const LOCK = lockOf({
  biome: "@biomejs/biome",
  tsc: "typescript",
  fallow: "fallow",
  prettier: "prettier",
});
const collect = (
  scripts: Readonly<Record<string, string>>,
  more: { readonly paths?: ReadonlyArray<string>; readonly ci?: string } = {},
) =>
  collectChecks({
    packageJson: JSON.stringify({ scripts }),
    lockfile: LOCK,
    paths: more.paths ?? [],
    workflows: more.ci === undefined ? [] : [more.ci],
  });
const shownIn = (from: ReturnType<typeof collect>) =>
  from.found.map(({ kind, shown }) => `${kind}: ${shown}`);

describe("what a repository may be checked with", () => {
  it("is each part of its scripts, as a box runs it", () => {
    const from = collect(
      {
        check: "bun run lint && bun run typecheck && bun run i18n && fallow dead-code",
        lint: "biome check .",
        typecheck: "tsc --noEmit && tsc -p tsconfig.bun.json --noEmit",
        i18n: "bun run scripts/i18n.ts",
        test: "bun test",
        format: "biome format --write .",
      },
      { paths: ["scripts/i18n.ts"] },
    );
    expect(from.left).toEqual([]);
    const biome = "node_modules/@biomejs/biome/bin/biome";
    expect(from.found.map(({ kind, label, run }) => [kind, label, run])).toEqual([
      ["check", "lint", ["node", biome, "check", "."]],
      ["check", "型チェック", ["node", "node_modules/typescript/bin/tsc", "--noEmit"]],
      [
        "check",
        "型チェック（bun）",
        ["node", "node_modules/typescript/bin/tsc", "-p", "tsconfig.bun.json", "--noEmit"],
      ],
      ["check", "i18n", ["bun", "./scripts/i18n.ts"]],
      ["check", "使われていないコード", ["node", "node_modules/fallow/bin/fallow", "dead-code"]],
      ["test", "テスト", ["bun", "test"]],
      ["fix", "整形", ["node", biome, "format", "--write", "."]],
    ]);
    expect(from.found[1]!.failCodes).toEqual([1, 2]);
  });

  it("never is what fetches, publishes, makes or stays, whoever calls it", () => {
    const from = collect(
      {
        check: "bun run vendor:ensure && bun ./scripts/generate-api.ts && biome check .",
        "vendor:ensure": "bun ./scripts/vendor.ts",
        dev: "bun ./scripts/dev.ts",
        "build:mac": "bun ./scripts/pack.ts",
        "build:web": "tsc --noEmit",
        deploy: "bun ./scripts/check-and-deploy.ts",
        "test:watch": "vitest --watch",
        viz: "bun ./scripts/viz.ts",
        audit: "bun audit",
      },
      {
        paths: ["vendor", "generate-api", "dev", "pack", "check-and-deploy", "viz"].map(
          (name) => `scripts/${name}.ts`,
        ),
        ci: "    - run: bun run deploy\n    - run: bun ./scripts/viz.ts\n",
      },
    );
    expect(shownIn(from)).toEqual(["check: biome check ."]);
    expect(from.left).toEqual(
      expect.arrayContaining(["vendor:ensure", "dev", "build:*", "deploy", "viz", "audit"]),
    );
  });

  it("says why a line of a shell, or a file that is not there, cannot be run", () => {
    const from = collect({
      lint: "FOO=1 biome check . | tee out",
      typecheck: "tsc --noEmit || true",
      "check:links": "node scripts/links.mjs",
    });
    expect(from.found.map(({ run }) => run)).toEqual([undefined, undefined, undefined]);
    expect(from.found[0]!.why).toContain("シェルの書き方");
    expect(from.found[2]!.why).toContain("scripts/links.mjs が、コミットされた中にありません");
  });

  it("marks what the CI runs too, and has what only the CI runs", () => {
    const ci =
      "steps:\n  - run: bun run lint\n  - name: x\n    run: bunx prettier --check .\n  - run: bunx fallow dead-code --format github\n";
    const from = collect(
      { lint: "biome check .", typecheck: "tsc --noEmit", unused: "fallow dead-code" },
      { ci },
    );
    expect(from.found.map(({ shown, inCi }) => [shown, inCi])).toEqual([
      ["biome check .", true],
      ["prettier --check .", true],
      ["fallow dead-code", true],
      ["tsc --noEmit", false],
    ]);
  });

  it("is of a tool that is set up, where no script calls it", () => {
    expect(shownIn(collect({}, { paths: ["biome.json", "tsconfig.json"] }))).toEqual([
      "check: biome check .",
      "check: tsc --noEmit",
    ]);
    expect(
      collectChecks({ packageJson: "{", lockfile: undefined, paths: [], workflows: [] }),
    ).toEqual({ found: [], left: [], isCut: false });
  });

  it("has names that the settings take, and no two alike", () => {
    const one = (id: string, label: string): CheckCandidate => ({
      kind: "check",
      id,
      label,
      shown: id,
      inCi: false,
    });
    const named = withOwnNames(
      [
        one("lint", "lint"),
        one("LINT", "lint"),
        one("検査", "\n"),
        one("a".repeat(60), "x".repeat(60)),
      ],
      ["lint"],
    );
    expect(named.map(({ id }) => id)).toEqual(["lint_2", "lint_3", "check", "a".repeat(21)]);
    expect(named.map(({ label }) => label)).toEqual(["lint", "lint（2）", "検査", "x".repeat(34)]);
  });
});

describe("what is no check, though it is called one", () => {
  it("is what writes, by any name of it: a fix, or nothing", () => {
    const from = collect(
      {
        "lint:a": "biome check --apply-unsafe .",
        "lint:b": "biome lint --write .",
        "lint:c": "biome check --fix-dangerously .",
        "test:a": "bun test -u",
        "test:b": "bun test --update-snapshots",
        "check:a": "node check.js --write && node check.js --fix-all",
        "check:b": "node check.js --update",
        "check:c": "node check.js -u",
        "check:d": "fallow dead-code --fix",
        "check:e": "fallow --save-baseline=x",
        "check:f": "node check.js --fixAll",
        "lint:d": "biome check --fix-dry-run .",
      },
      { paths: ["check.js"] },
    );
    expect(shownIn(from)).toEqual([
      "fix: biome check --apply-unsafe .",
      "fix: biome lint --write .",
      "fix: biome check --fix-dangerously .",
    ]);
  });

  it("is what publishes, however it is written", () => {
    const names = ["Deploy", "redeploy", "prepublish", "checkAndPush", "postBuild", "RELEASE"];
    const from = collect(
      Object.fromEntries(names.map((name) => [`check:${name}x`.slice(0, -1), `node ./${name}.js`])),
      { paths: names.map((name) => `${name}.js`) },
    );
    expect(from.found).toEqual([]);
    const lint = collect(
      { lint: "node Deploy.js && node lintAll.js" },
      { paths: ["Deploy.js", "lintAll.js"] },
    );
    expect(shownIn(lint)).toEqual(["check: node ./lintAll.js"]);
    // What a check looks at may be called anything.
    const at = collect({ lint: "node lint.js src/generated/a.ts" }, { paths: ["lint.js"] });
    expect(shownIn(at)).toEqual(["check: node ./lint.js src/generated/a.ts"]);
  });

  it("is no name that every object has", () => {
    for (const word of ["toString", "constructor", "__proto__"])
      expect(collect({ check: `fallow ${word} && ${word} x`, lint: word }).found).toEqual([]);
  });

  it("is a test whose passed ones nobody counts", () => {
    const run = (bin: string) => {
      const lock = JSON.parse(lockOf({ vitest: "vitest" })) as {
        packages: Record<string, Array<unknown>>;
      };
      (lock.packages.vitest![2] as { bin: object }).bin = { vitest: bin };
      return collectChecks({
        packageJson: JSON.stringify({ scripts: { test: "vitest run" } }),
        lockfile: JSON.stringify(lock),
        paths: [],
        workflows: [],
      }).found[0]!;
    };
    expect(run("vitest.mjs").run).toEqual(["node", "node_modules/vitest/vitest.mjs", "run"]);
    expect(run("bin/vitest").run).toBeUndefined();
    expect(run("bin/vitest").why).toContain("数えられない");
    expect(collect({ test: "bun test --reporter=junit" }).found[0]!.why).toContain("数えられない");
  });
});

describe("scripts without an end", () => {
  it("are followed so far, and the list says so", () => {
    const chain = Object.fromEntries(
      Array.from({ length: 3_000 }, (_, i) => [`s${i}`, `bun run s${i + 1}`]),
    );
    const twice = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`s${i}`, `bun run s${i + 1} && bun run s${i + 1}`]),
    );
    const many = Object.fromEntries(
      Array.from({ length: 500 }, (_, i) => [`lint:${i}`, `biome check d${i}`]),
    );
    const execs = { lint: `${"bunx ".repeat(1_900)}biome` };
    for (const scripts of [chain, twice, many, execs]) {
      const started = performance.now();
      const { found, isCut } = collect({ ...scripts, check: "bun run s0" });
      expect(isCut).toBe(true);
      expect(found.length).toBeLessThanOrEqual(100);
      expect(performance.now() - started).toBeLessThan(10_000);
    }
    expect(collect({ lint: "biome check ." }).isCut).toBe(false);
    const { text } = listOf("r", [], { ...NONE, isCut: true }, { kind: "none" });
    expect(text).not.toContain("1 つも使えません");
    expect(text).toContain("全部は見切れませんでした");
  });
});

it("tells commands apart by their words", () => {
  const { found } = collect(
    { "check:a": "node c.js 'a b'", "check:b": "node c.js a b" },
    { paths: ["c.js"] },
  );
  expect(found.map(({ shown }) => shown)).toEqual(["node ./c.js 'a b'", "node ./c.js a b"]);
});

const NONE = { left: [], saved: [], isCut: false };
const INSTALLS = {
  kind: "bun",
  from: "settings",
  lockfile: "",
  dependencies: { bun: "/b", version: "1.5.0" },
} as const;
const candidate = (kind: CheckCandidate["kind"], shown: string, more = {}): CheckCandidate => ({
  kind,
  id: shown,
  label: shown,
  shown,
  run: ["node", shown],
  inCi: false,
  ...more,
});
type Command = Parameters<typeof probeWorkflowCommands>[0]["commands"][number];
type Fix = Parameters<typeof probeFixes>[0]["fixes"][number];
/** Boxes in which `bad…` fails, `odd…` cannot be run, and all else passes. */
const boxes = (asked: Array<string> = []) => {
  const ends = (what: string) => {
    asked.push(what);
    if (what.includes("odd"))
      return { status: "unrunnable" as const, reason: "時間切れになりました" };
    return what.includes("bad")
      ? { status: "failed" as const, outputTail: "one\nlast `line`\n\n" }
      : { status: "passed" as const };
  };
  const nameOf = (run: ReadonlyArray<string>) => run.slice(1).join(" ");
  return Layer.merge(
    Layer.succeed(CommandProber, {
      probe: ({ commands }) =>
        Effect.sync(() =>
          commands.map((command: Command) => ({ command, ...ends(nameOf(command.run)) })),
        ),
    }),
    Layer.succeed(FixProber, {
      probe: ({ fixes }) =>
        Effect.sync(() => fixes.map((fix: Fix) => ({ fix, ...ends(nameOf(fix.run)) }) as never)),
    }),
  );
};
const CTX = {
  baseTreeSha: "1".repeat(40),
  toolchain: undefined,
  dirs: {},
  platform: "mac",
} as never;

describe("the list", () => {
  it("is as the owner agreed to: by how each ended, with numbers and what is best", async () => {
    const found = [
      candidate("check", "good-1", { inCi: true }),
      candidate("check", "bad-1"),
      candidate("check", "good-2"),
      candidate("check", "odd-1"),
      candidate("check", "a | b", { run: undefined, why: "シェル" }),
      candidate("fix", "tidy"),
    ];
    const tried = await Effect.runPromise(
      tryChecks(found, CTX, INSTALLS).pipe(Effect.provide(boxes())),
    );
    const { text, picks } = listOf(
      "rere",
      tried,
      { left: ["dev"], saved: [], isCut: false },
      INSTALLS,
    );
    expect(text).toBe(
      `**rere の検査を探しました**（5 個を 1 回ずつ試しました）

**使える検査**（選ぶと、これからの仕事で毎周動きます）
1. ✅ good-1 … \`good-1\`（0 秒・CI にもある）
2. ✅ good-2 … \`good-2\`（0 秒）

**前から落ちているもの**（選ばないのがおすすめ。入れると、AI が頼んでいない所まで直そうとします）
3. ❌ bad-1 … \`bad-1\`：出力の最後の行：last 'line'

**使えないもの**
- \`odd-1\`：時間切れになりました
- \`a | b\`：シェル

**自動で直すもの**（検査ではなく、AI が書いた後に毎周かける整形）
4. 🔧 tidy … \`tidy\`

検査ではないか、知らない道具なので外したもの：dev

おすすめは **1〜2 と 4** です。これで保存しますか？（番号で足し引きできます）`,
    );
    expect(picks.map(({ id }) => id)).toEqual(["good-1", "good-2", "bad-1", "tidy"]);
  });

  it("tries nothing that needs packages where there are none, and says why once", async () => {
    const asked: Array<string> = [];
    const found = [
      candidate("check", "biome check .", { label: "lint", run: undefined }),
      candidate("check", "import-lint", { label: "lint", run: undefined }),
      candidate("test", "bun test", { label: "テスト", run: ["bun", "test"] }),
    ];
    const installs = { kind: "unusable", why: "pnpm にはまだ対応していません" } as const;
    const tried = await Effect.runPromise(
      tryChecks(found, CTX, installs).pipe(Effect.provide(boxes(asked))),
    );
    expect(asked).toEqual([]);
    const { text, picks } = listOf("sample-app", tried, NONE, installs);
    expect(picks).toEqual([]);
    expect(text).toBe(
      `**sample-app の検査を探しましたが、いまは 1 つも使えません**

部品（node_modules）か Bun が要るので、動かしていないもの：pnpm にはまだ対応していません
- lint … \`biome check .\`、\`import-lint\`
- テスト … \`bun test\`

保存するものはありません。`,
    );
  });

  it("gives no number to what there was no time for", async () => {
    const tried = await Effect.runPromise(
      tryChecks([candidate("check", "good")], CTX, INSTALLS, 0).pipe(Effect.provide(boxes())),
    );
    const { text, picks } = listOf("r", tried, NONE, INSTALLS);
    expect(picks).toEqual([]);
    expect(text).toContain("- `good`：時間の上限（合わせて 10 分）までに試し切れませんでした");
  });
});

describe("the time there is", () => {
  it("is given in seconds, and what it cut short was not tried", async () => {
    const given: Array<number> = [];
    const slow = Layer.succeed(CommandProber, {
      probe: ({ commands }) =>
        Effect.sync(() =>
          commands.map((command: Command) => {
            given.push(command.minutes! * 60);
            return {
              command,
              status: "unrunnable" as const,
              reason: "時間切れになりました（上限）",
            };
          }),
        ),
    });
    const tryFor = (ms: number) =>
      Effect.runPromise(
        tryChecks([candidate("check", "x")], CTX, INSTALLS, ms).pipe(Effect.provide(slow)),
      );
    expect((await tryFor(900))[0]!.status).toBe("untried");
    expect(given).toEqual([]);
    expect((await tryFor(7_000))[0]!.status).toBe("untried");
    expect(given[0]).toBeCloseTo(7);
    expect((await tryFor(600_000))[0]!.status).toBe("unrunnable");
    expect(given[1]).toBe(300);
  });

  it("leaves a long line cut, and all of it for --json", () => {
    const long = `x${"y".repeat(300)}`;
    const one = candidate("check", long);
    const { text, items } = listOf("r", [{ one, status: "failed", said: long }], NONE, INSTALLS);
    expect(text).toContain("…（途中まで）");
    expect(text).not.toContain(long);
    expect(items).toEqual([{ number: 1, ...one, status: "failed", said: long }]);
  });
});

let base = "";
let home = "";
let repo = "";
let before: string | undefined;
beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "fck-find-")));
  home = join(base, "home");
  repo = join(base, "repo");
  mkdirSync(home);
  mkdirSync(repo);
  before = process.env.FCKTORY_HOME;
  process.env.FCKTORY_HOME = home;
});
afterEach(() => {
  if (before === undefined) delete process.env.FCKTORY_HOME;
  else process.env.FCKTORY_HOME = before;
  rmSync(base, { recursive: true, force: true });
});
const commit = (files: Readonly<Record<string, string>>) => {
  const git = (...args: ReadonlyArray<string>) =>
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], {
      cwd: repo,
    });
  git("init", "-q");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git("add", ".");
  git("commit", "-q", "-m", "init");
};
const settingsFile = () => Effect.runSync(loadDoSettings({ repoDir: repo })).files.repo.path;
const setRepo = (settings: RepoSettings) => {
  mkdirSync(join(home, "repos"), { recursive: true, mode: 0o700 });
  writeFileSync(settingsFile(), JSON.stringify(settings), { mode: 0o600 });
};
const saved = () => JSON.parse(readFileSync(settingsFile(), "utf8")) as RepoSettings;
const run = async (...args: ReadonlyArray<string>) => {
  const out = await Effect.runPromise(invokeCli(["do", ...args]).pipe(Effect.provide(boxes())));
  const error = out.error as { readonly userMessage?: string } | undefined;
  return { text: out.stdout, why: out.ok ? "" : String(error?.userMessage ?? out.error) };
};
const find = async () => {
  const { text, why } = await run("checks", "find", "--repo", repo, "--json");
  expect(why).toBe("");
  return JSON.parse(text) as { readonly findId: string; readonly list: string };
};
/** Scripts of its own alone, which need no packages. */
const OWN = {
  "package.json": JSON.stringify({
    scripts: {
      "check:good": "node good.mjs",
      "check:bad": "node bad.mjs",
      "check:types": "node types.mjs",
    },
  }),
  "good.mjs": "",
  "bad.mjs": "",
  "types.mjs": "",
};
const GOOD = { id: "check_good", label: "check:good", run: ["node", "./good.mjs"] } as const;
const TYPES = { id: "check_types", label: "check:types", run: ["node", "./types.mjs"] } as const;
const BAD = { id: "check_bad", label: "check:bad", run: ["node", "./bad.mjs"] } as const;

describe("do checks", () => {
  it("finds without saving, then saves the numbers the owner chose beside what is there", async () => {
    commit(OWN);
    setRepo({ tests: [], notes: "x" });
    const { findId, list } = await find();
    expect(list).toContain("2. ✅ check:types");
    expect(list).toContain("3. ❌ check:bad");
    expect(saved()).toEqual({ tests: [], notes: "x" });
    const record = join(home, "checks", `${findId}.json`);
    expect(statSync(record).mode & 0o777).toBe(0o600);

    const unsure = await run("checks", "save", findId, "--pick", "1");
    expect(unsure.why).toContain("--confirmed");
    for (const pick of ["0", "4", "1,9", "1-2", "", "x"])
      expect(
        (await run("checks", "save", findId, "--pick", pick, "--confirmed")).why,
        pick,
      ).toMatch(/番号/);
    expect(saved()).toEqual({ tests: [], notes: "x" });

    const { text, why } = await run("checks", "save", findId, "--pick", "2,1,1", "--confirmed");
    expect(why).toBe("");
    expect(text).toContain("repo に検査 2 個を保存しました。次の仕事から毎周動きます。");
    expect(text).toContain("「repo の検査から check:types を外して」");
    expect(saved()).toEqual({ tests: [], notes: "x", checks: [TYPES, GOOD] });

    // The list is of the settings as they were.
    const again = await run("checks", "save", findId, "--pick", "3", "--confirmed");
    expect(again.why).toContain("もう一度");
    const next = await find();
    expect(next.list).toContain("もう保存してあるので、試さなかったもの：`node ./good.mjs`");
    expect(next.list).toContain("1. ❌ check:bad");
    await run("checks", "save", next.findId, "--pick", "1", "--confirmed");
    expect(saved().checks).toEqual([TYPES, GOOD, BAD]);
  });

  it("saves nothing once the repository, or any setting, is another", async () => {
    commit(OWN);
    const { findId } = await find();
    const save = () => run("checks", "save", findId, "--pick", "1", "--confirmed");
    writeFileSync(join(home, "settings.json"), JSON.stringify({ notes: "new" }));
    expect((await save()).why).toContain("設定が変わっています");
    rmSync(join(home, "settings.json"));
    commit({ "good.mjs": "2" });
    expect((await save()).why).toContain("リポの中身が変わっています");
    expect(existsSync(settingsFile())).toBe(false);
  });

  it("gives and saves no id that a test has with cmd_ before it", async () => {
    commit(OWN);
    setRepo({ tests: [{ id: "cmd_check_good", command: ["node", "--test"] }] });
    const { findId } = await find();
    const record = join(home, "checks", `${findId}.json`);
    const text = readFileSync(record, "utf8");
    expect(text).toContain('"check_good_2"');
    writeFileSync(record, text.replace('"check_good_2"', '"check_good"'));
    const { why } = await run("checks", "save", findId, "--pick", "1", "--confirmed");
    expect(why).toContain("cmd_check_good");
    expect(saved().checks).toBeUndefined();
  });

  it("has nothing to save of a list without numbers, and lets go of the tree it tried", async () => {
    commit({ "a.txt": "1" });
    const { findId } = await find();
    const { why } = await run("checks", "save", findId, "--pick", "1", "--confirmed");
    expect(why).toContain("保存できるものがありません");
    const refs = () =>
      execFileSync(
        "git",
        ["--git-dir", join(home, "state", "control", "trees.git"), "for-each-ref"],
        { encoding: "utf8" },
      );
    expect(refs()).toBe("");
    // Nor is it kept where a trial breaks off, or is broken off.
    commit(OWN);
    for (const probe of [() => Effect.die("broken"), () => Effect.interrupt]) {
      const exit = await Effect.runPromiseExit(
        invokeCli(["do", "checks", "find", "--repo", repo]).pipe(
          Effect.provide(Layer.succeed(CommandProber, { probe })),
        ),
      );
      expect(JSON.stringify(exit)).not.toContain("findId");
      expect(refs()).toBe("");
    }
  });

  it("keeps the fixes of every repository, in the place of which the saved ones stand", async () => {
    const tidy = { id: "tidy", label: "整形", run: ["node", "tidy.mjs"] };
    writeFileSync(join(home, "settings.json"), JSON.stringify({ fixes: [tidy] }));
    commit({ "package.json": "{}" });
    const { findId } = await find();
    const record = join(home, "checks", `${findId}.json`);
    const now = JSON.parse(readFileSync(record, "utf8")) as Record<string, unknown>;
    const mine = { id: "mine", label: "私", run: ["node", "mine.mjs"] };
    const unit = { id: "unit", command: ["bun", "test"] };
    writeFileSync(
      record,
      JSON.stringify({ ...now, picks: [{ fixes: [mine] }, { tests: [unit] }] }),
    );
    const { text } = await run("checks", "save", findId, "--pick", "1,2", "--confirmed");
    expect(text).toContain("テスト 1 個と自動修正 1 個を保存しました");
    expect(saved()).toEqual({ tests: [unit], fixes: [tidy, mine] });
  });

  it("takes no id but its own, and no record that was made otherwise", async () => {
    commit(OWN);
    for (const id of ["../settings", "find-a-1", "x"])
      expect((await run("checks", "save", id, "--pick", "1", "--confirmed")).why).toContain(
        "findId",
      );
    const { findId } = await find();
    writeFileSync(join(home, "checks", `${findId}.json`), '{"version":1}');
    const { why } = await run("checks", "save", findId, "--pick", "1", "--confirmed");
    expect(why).toContain("一覧を読めません");
    expect(existsSync(settingsFile())).toBe(false);
  });

  it("leaves the repository, and the version of bun, as they are", async () => {
    commit(OWN);
    const status = () =>
      execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" });
    await find();
    expect(status()).toBe("");
    expect(readdirSync(repo).toSorted()).toEqual([".git", ...Object.keys(OWN)].toSorted());
    expect(existsSync(settingsFile())).toBe(false);
  });
});

describe("the plan of a repository whose checks were never looked for", () => {
  const summary = async (settings: RepoSettings, flow = "implement") => {
    setRepo({ tests: [], visibility: "private", ...settings });
    const file = join(base, "request.json");
    writeFileSync(
      file,
      JSON.stringify({
        request: "青に",
        flow,
        flowReason: "軽微",
        criteria: ["青い"],
        start: { ask: false, reason: "軽微" },
      }),
    );
    const out = await Effect.runPromise(
      invokeCli(["do", "plan", "--repo", repo, "--request", file]).pipe(
        Effect.provide(
          Layer.merge(
            boxes(),
            Layer.succeed(PathsChecker, {
              check: () => Effect.succeed({ status: "ok", states: 1, merged: 1, seconds: 0 }),
            }),
          ),
        ),
      ),
    );
    expect(out.ok, String(out.error)).toBe(true);
    return out.stdout;
  };
  const LINE = "lint や型チェックは、まだ探していません（`fcktory do checks find`）";

  it("says so in a line, until some are saved or none is wanted", async () => {
    commit({ "package.json": "{}", "package-lock.json": "{}" });
    expect(await summary({})).toContain(LINE);
    expect(await summary({ checks: [] })).not.toContain(LINE);
    expect(await summary({ checks: [GOOD] })).not.toContain(LINE);
    expect(await summary({}, "investigate")).not.toContain(LINE);
  });

  it("says nothing where there are no packages to have such checks of", async () => {
    commit({ "a.txt": "1" });
    expect(await summary({})).not.toContain(LINE);
  });
});
