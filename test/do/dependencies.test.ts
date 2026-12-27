import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Layer } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureDoBase } from "../../src/do/base.ts";
import { findBun } from "../../src/do/dependencies.ts";
import {
  CommandProber,
  TestProber,
  discoverInitialTests,
  extractPackageTestCandidates,
  type probeWorkflowCommands,
} from "../../src/do/find-tests.ts";
import { prepareDoStateDirs } from "../../src/do/home.ts";
import { command, implement, rounds, tests, workflow, type Recipe } from "../../src/do/kit.ts";
import { PathsChecker } from "../../src/do/paths/check.ts";
import { readDoPlan } from "../../src/do/plan-store.ts";
import type { DoRequest } from "../../src/do/request.ts";
import { loadDoSettings, type RepoSettings } from "../../src/do/settings.ts";
import { asMac } from "../support/as-mac.ts";
import { invokeCli } from "../support/invoke-cli.ts";
import { registerWorkflow } from "../support/register-workflow.ts";

/*
 * `fcktory do` in a repository whose dependencies bun installs (docs/design/deps-store.md §15):
 * which bun, what is refused before anything runs, and what the AIs and the owner are told.
 */

asMac();

const SHA = `sha512-${"A".repeat(86)}==`;
const LOCK = JSON.stringify({
  lockfileVersion: 3,
  configVersion: 1,
  workspaces: { "": { name: "r", devDependencies: { typescript: "^6.0.0" } } },
  packages: { typescript: ["typescript@6.0.0", "", { bin: { tsc: "bin/tsc" } }, SHA] },
});
const MANIFEST = { name: "r", devDependencies: { typescript: "^6.0.0" } };
const REQUEST: DoRequest = {
  request: "割引に上限を付けて",
  flow: "implement",
  flowReason: "機能の追加",
  criteria: ["割引が価格を超えない"],
  start: { ask: false, reason: "小さい" },
};
const TSC = ["node", "node_modules/typescript/bin/tsc", "--noEmit"] as const;
const typed = (run: readonly [string, ...Array<string>]): Recipe =>
  workflow({
    name: "typed",
    kind: "implement",
    description: "型の検査付き",
    steps: [rounds([implement(), command({ id: "tsc", label: "型の検査", run }), tests()])],
  });

let base = "";
let home = "";
let repo = "";
let before: string | undefined;
beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "fck-dep-")));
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

/** A stand-in that says it is this version of bun, and notes that it was asked. */
const bunOf = (version: string, name = `bun-${version}`): string => {
  const dir = join(base, "tools", name);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "bun");
  writeFileSync(
    file,
    `#!/bin/sh\necho asked >> '${join(base, "asked")}'\necho '${JSON.stringify([file, version])}'\n`,
  );
  chmodSync(file, 0o755);
  return file;
};
const useBun = (bun: string) =>
  writeFileSync(join(home, "settings.json"), JSON.stringify({ machine: { bun } }));

const commit = (files: Readonly<Record<string, unknown>>) => {
  const git = (...args: ReadonlyArray<string>) =>
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], {
      cwd: repo,
    });
  git("init", "-q");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), typeof text === "string" ? text : JSON.stringify(text));
  }
  git("add", ".");
  git("commit", "-q", "-m", "init");
};
const settingsFile = () => Effect.runSync(loadDoSettings({ repoDir: repo })).files.repo.path;
const setRepo = (settings: RepoSettings) => {
  mkdirSync(join(home, "repos"), { recursive: true, mode: 0o700 });
  writeFileSync(settingsFile(), JSON.stringify(settings), { mode: 0o600 });
};
const repoSettings = () => JSON.parse(readFileSync(settingsFile(), "utf8")) as RepoSettings;

type Probed = Parameters<typeof probeWorkflowCommands>[0];
const plan = async (flow = "implement") => {
  const file = join(base, "request.json");
  writeFileSync(file, JSON.stringify({ ...REQUEST, flow }));
  const probed: Array<Probed> = [];
  const out = await Effect.runPromise(
    invokeCli(["do", "plan", "--repo", repo, "--request", file, "--json"]).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(PathsChecker, {
            check: () => Effect.succeed({ status: "ok", states: 1, merged: 1, seconds: 0 }),
          }),
          Layer.succeed(TestProber, {
            probe: ({ tests }) =>
              Effect.succeed(tests.map((test) => ({ test, status: "passed" as const }))),
          }),
          Layer.succeed(CommandProber, {
            probe: (options) =>
              Effect.sync(() => {
                probed.push(options);
                return options.commands.map((c) => ({ command: c, status: "passed" as const }));
              }),
          }),
        ),
      ),
    ),
  );
  const error = out.error as { readonly userMessage?: string } | undefined;
  if (!out.ok) return { why: String(error?.userMessage ?? out.error), probed };
  const { planId } = JSON.parse(out.stdout) as { planId: string };
  const saved = await Effect.runPromise(readDoPlan(home, planId));
  return { why: "", probed, saved, summary: saved.summary, spec: saved.spec };
};

describe("which bun a plan installs with", () => {
  it("is the one packageManager names, for the trial runs and the run alike", async () => {
    commit({ "package.json": { ...MANIFEST, packageManager: "bun@1.4.4" }, "bun.lock": LOCK });
    const bun = bunOf("1.4.4");
    useBun(bun);
    setRepo({ tests: [], visibility: "private" });
    registerWorkflow(home, typed(TSC));
    const out = await plan("typed");
    expect(out.why).toBe("");
    expect(out.spec!.dependencies).toEqual({ bun, version: "1.4.4" });
    expect(out.probed.map(({ dependencies }) => dependencies)).toEqual([{ bun, version: "1.4.4" }]);
    expect(out.summary).toContain("Bun 1.4.4（package.json の packageManager）");
    expect(repoSettings()).toEqual({ tests: [], visibility: "private" });
  });

  it("comes with what the settings run after the install, for the trial runs and the run", async () => {
    commit({ "package.json": { ...MANIFEST, packageManager: "bun@1.4.4" }, "bun.lock": LOCK });
    const bun = bunOf("1.4.4");
    useBun(bun);
    registerWorkflow(home, typed(TSC));
    const afterInstall = [["bun", "scripts/overlay.ts", "a b"]] as const;
    setRepo({ tests: [], visibility: "private", afterInstall });
    const out = await plan("typed");
    expect(out.why).toBe("");
    expect(out.spec!.dependencies).toEqual({ bun, version: "1.4.4", afterInstall });
    expect(out.probed.map(({ dependencies }) => dependencies)).toEqual([out.spec!.dependencies]);
    expect(out.summary).toMatch(/^部品を入れた後に動かすもの: bun scripts\/overlay\.ts .?a b.?$/m);
    setRepo({ tests: [], visibility: "private", afterInstall: [["make", "x"]] });
    expect((await plan("typed")).why).toMatch(/部品を入れた後: make というコマンドは使えません/);
    setRepo({ tests: [], visibility: "private", afterInstall: [] });
    expect((await plan("typed")).spec!.dependencies).toEqual({ bun, version: "1.4.4" });
  });

  it("is this machine's where nothing names one, and that one from then on", async () => {
    commit({ "package.json": MANIFEST, "bun.lock": LOCK });
    useBun(bunOf("1.5.0"));
    setRepo({ tests: [], visibility: "private" });
    const first = await plan();
    expect(first.spec!.dependencies).toMatchObject({ version: "1.5.0" });
    expect(first.summary).toContain("Bun 1.5.0（この Mac の版。リポ設定に保存しました）");
    expect(repoSettings()).toEqual({ tests: [], visibility: "private", bun: "1.5.0" });
    expect((await plan()).summary).toContain("Bun 1.5.0（リポ設定）");

    // Another since: never in its place. Without a check that needs them the work goes on.
    useBun(bunOf("1.5.1"));
    const other = await plan();
    expect(other.why).toBe("");
    expect(other.spec!.dependencies).toBeUndefined();
    expect(other.summary).toMatch(/依存は入れません.*1\.5\.0.*1\.5\.1/);
    registerWorkflow(home, typed(TSC));
    const refused = await plan("typed");
    expect(refused.why).toMatch(/型の検査/);
    expect(refused.why).toMatch(/1\.5\.0.*1\.5\.1/);
    expect(refused.why).toContain("machine.bun");
    expect(refused.probed).toEqual([]);
    expect(repoSettings().bun).toBe("1.5.0");
  });

  it("is told of where there is none, or it is where no box may see it", async () => {
    const bun = bunOf("1.4.4");
    const on = (dir: string, wanted?: string) =>
      Effect.runPromise(
        findBun({
          env: { PATH: dir },
          wanted,
          configured: undefined,
          repos: [repo],
          platform: "mac",
        }),
      );
    expect(await on(dirname(bun))).toEqual({ bun, version: "1.4.4" });
    expect(await on(join(base, "nowhere"))).toMatchObject({
      why: expect.stringContaining("Bun が見つかりません") as unknown,
    });
    expect(await on(dirname(bun), "1.4.3")).toMatchObject({
      why: expect.stringMatching(/1\.4\.3.*1\.4\.4/) as unknown,
    });
    const inside = join(repo, "bin", "bun");
    mkdirSync(dirname(inside));
    writeFileSync(inside, `#!/bin/sh\necho '${JSON.stringify([inside, "1.4.4"])}'\n`);
    chmodSync(inside, 0o755);
    expect(await on(dirname(inside))).toHaveProperty("why");
    writeFileSync(bun, "#!/bin/sh\necho nonsense\n");
    expect(await on(dirname(bun))).toHaveProperty("why");
  });
});

describe("a bun of the repository's own", () => {
  /** One that leaves a mark where it is run. */
  const marking = (file: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      `#!/bin/sh\necho ran >> '${join(base, "ran")}'\necho '${JSON.stringify([file, "1.4.4"])}'\n`,
    );
    chmodSync(file, 0o755);
    return file;
  };
  const find = (PATH: string, configured?: string, env: NodeJS.ProcessEnv = {}) =>
    Effect.runPromise(
      findBun({
        env: { ...env, PATH },
        wanted: undefined,
        configured,
        repos: [repo],
        platform: "mac",
      }),
    );
  const ran = () => existsSync(join(base, "ran"));

  it("is passed over in the PATH, by its place or by what its link leads to, and never run", async () => {
    const inside = dirname(marking(join(repo, "node_modules", ".bin", "bun")));
    const links = join(base, "links");
    mkdirSync(links);
    symlinkSync(join(inside, "bun"), join(links, "bun"));
    // A link in the repository to one outside is the repository's choice all the same.
    const chosen = join(repo, "bin");
    mkdirSync(chosen);
    symlinkSync(marking(join(base, "other", "bun")), join(chosen, "bun"));
    const to = join(base, "to-repo");
    symlinkSync(repo, to);
    const dirs = [inside, links, chosen, `${base}/x/../repo/bin`, join(to, "bin"), "", "."];
    expect(await find(dirs.join(":"))).toMatchObject({
      why: expect.stringContaining("Bun が見つかりません") as unknown,
    });
    const bun = bunOf("1.4.4");
    expect(await find([...dirs, dirname(bun)].join(":"))).toEqual({ bun, version: "1.4.4" });
    expect(ran()).toBe(false);
  });

  it("is refused where the settings name it, and not run", async () => {
    const inside = marking(join(repo, "bun"));
    const link = join(base, "bun-link");
    symlinkSync(inside, link);
    for (const configured of [inside, link]) {
      expect(await find("", configured)).toMatchObject({
        why: expect.stringContaining("リポの中にあります") as unknown,
      });
    }
    expect(ran()).toBe(false);
  });

  it("is no way in for the programs a bun outside starts, nor is the rest of the environment", async () => {
    const inside = dirname(marking(join(repo, "node_modules", ".bin", "helper")));
    const bun = bunOf("1.4.4");
    const said = join(base, "env");
    writeFileSync(
      bun,
      `#!/bin/sh\n/usr/bin/env > '${said}'\necho '${JSON.stringify([bun, "1.4.4"])}'\n`,
    );
    const path = [inside, dirname(bun), "/usr/bin", "/bin"].join(":");
    await find(path, undefined, { HOME: base, VP_HOME: "/vp", NODE_OPTIONS: "x", NPM_TOKEN: "s" });
    const seen = readFileSync(said, "utf8").split("\n");
    expect(seen).toContain(`PATH=${dirname(bun)}:/usr/bin:/bin`);
    expect(seen).toEqual(expect.arrayContaining([`HOME=${base}`, "VP_HOME=/vp"]));
    expect(seen.filter((line) => /^(?:NODE_OPTIONS|NPM_TOKEN)=/.test(line))).toEqual([]);
  });
});

describe("a repository bun does not install", () => {
  it("is refused with where a credential is, and not what, where its settings hold one", async () => {
    commit({ "package.json": MANIFEST, "bun.lock": LOCK, ".npmrc": "x=1\n_authToken=s3cr3t\n" });
    useBun(bunOf("1.4.4"));
    registerWorkflow(home, typed(TSC));
    const { why } = await plan("typed");
    expect(why).toMatch(/\.npmrc.*認証情報.*line 2: _authToken/);
    expect(why).not.toContain("s3cr3t");
  });

  it("is as it was: no bun is asked, and neither spec nor words say anything of it", async () => {
    commit({ "index.mjs": "export const x = 1;\n", "package.json": { name: "r" } });
    useBun(bunOf("1.4.4"));
    setRepo({ tests: [], visibility: "private" });
    const out = await plan();
    expect(out.why).toBe("");
    expect(out.spec).not.toHaveProperty("dependencies");
    expect(out.summary).not.toMatch(/Bun|依存/);
    expect(JSON.stringify(out.spec!.instructions)).not.toContain("bun.lock");
    expect(existsSync(join(base, "asked"))).toBe(false);
  });

  it("is refused where something is to run after an install there is none of", async () => {
    commit({ "index.mjs": "export const x = 1;\n", "package.json": { name: "r" } });
    useBun(bunOf("1.4.4"));
    setRepo({ tests: [], visibility: "private", afterInstall: [["node", "a.mjs"]] });
    expect((await plan()).why).toMatch(/afterInstall.*入れる依存がありません/);
  });

  it("is refused by its manager's name only where a check needs the packages", async () => {
    commit({ "package.json": MANIFEST, "pnpm-lock.yaml": "" });
    useBun(bunOf("1.4.4"));
    setRepo({ tests: [], visibility: "private" });
    const out = await plan();
    expect(out.why).toBe("");
    expect(out.spec).not.toHaveProperty("dependencies");
    expect(out.summary).toMatch(/依存は入れません.*pnpm/);
    setRepo({ tests: [{ id: "types", command: TSC }], visibility: "private" });
    const refused = await plan();
    expect(refused.why).toMatch(/types/);
    expect(refused.why).toMatch(/pnpm.*対応していません/);
    expect(existsSync(join(base, "asked"))).toBe(false);
  });

  it("is refused where its lockfile cannot be installed from", async () => {
    const lock = LOCK.replace('"typescript@6.0.0",""', '"typescript@6.0.0","https://x.example/"');
    commit({ "package.json": MANIFEST, "bun.lock": lock });
    useBun(bunOf("1.4.4"));
    setRepo({ tests: [{ id: "types", command: TSC }], visibility: "private" });
    expect((await plan()).why).toMatch(/names an address of its own/);
    expect(repoSettings()).not.toHaveProperty("bun");
  });
});

describe("a command that is only a name", () => {
  it("is refused still, with what to write in its place where the lockfile tells", async () => {
    commit({ "package.json": MANIFEST, "bun.lock": LOCK });
    useBun(bunOf("1.4.4"));
    setRepo({ tests: [{ id: "lint", command: ["eslint", "."] }], visibility: "private" });
    registerWorkflow(home, typed(["tsc", "--noEmit"]));
    const { why, probed } = await plan("typed");
    const lineOf = (label: string) => why.split("\n").find((line) => line.includes(label)) ?? "";
    expect(lineOf("型の検査")).toContain(JSON.stringify(TSC));
    expect(lineOf("lint")).toContain("node node_modules/<パッケージ>/<実体>");
    expect(probed).toEqual([]);
  });
});

describe("a check that bun itself runs", () => {
  const TESTS: RepoSettings = {
    tests: [{ id: "unit", command: ["bun", "test"] }],
    visibility: "private",
  };

  it("is taken where bun installs the packages, but not as a fix", async () => {
    commit({ "package.json": MANIFEST, "bun.lock": LOCK });
    useBun(bunOf("1.4.4"));
    setRepo(TESTS);
    const { spec, why } = await plan();
    expect(why).toBe("");
    expect(JSON.stringify(spec)).toContain('["bun","test"]');
    setRepo({ ...TESTS, fixes: [{ id: "f", label: "整形", run: ["bun", "./fmt.ts"] }] });
    const refused = await plan();
    expect(refused.why).toContain("自動修正 整形: bun というコマンドは使えません");
    expect(refused.why).not.toContain("テスト unit");
  });

  it("is refused as the packages are, where that bun is not to be had", async () => {
    commit({ "package.json": { ...MANIFEST, packageManager: "bun@1.4.3" }, "bun.lock": LOCK });
    useBun(bunOf("1.4.4"));
    setRepo(TESTS);
    const { why } = await plan();
    expect(why).toContain("テスト unit: bun test");
    expect(why).toContain("1.4.3");
  });

  it("is told what it takes in a repository without packages", async () => {
    commit({ "a.test.ts": "" });
    setRepo(TESTS);
    const { why } = await plan();
    expect(why).toContain("bun.lock をコミットした Bun のリポでだけ");
    expect(why).toContain("依存が 1 つも無いリポでは使えません");
  });
});

describe("what the AIs that write are told", () => {
  it("is to change package.json alone, and to say what they added and why", async () => {
    commit({ "package.json": MANIFEST, "bun.lock": LOCK });
    useBun(bunOf("1.4.4"));
    setRepo({ tests: [{ id: "types", command: TSC }], visibility: "private", testFirst: "always" });
    const { instructions } = (await plan()).spec!;
    for (const role of ["impl", "test_author"]) {
      expect(instructions[role], role).toContain("`package.json` だけを直す");
      expect(instructions[role], role).toContain("`bun.lock` は fcktory が書く");
      expect(instructions[role], role).toContain("足したパッケージとその理由");
    }
    for (const role of ["review", "judge"]) {
      expect(instructions[role], role).not.toContain("`package.json` だけを直す");
    }
  });
});

describe("the tests found in package.json", () => {
  const found = (test: string) =>
    extractPackageTestCandidates(JSON.stringify({ scripts: { test } })).map(({ command: c }) =>
      c.join(" "),
    );

  it("are vitest's and vp's too, run by their own files", () => {
    expect(found("vitest run")).toEqual(["node node_modules/vitest/vitest.mjs run"]);
    expect(found("vitest run --project unit test/a")).toEqual([
      "node node_modules/vitest/vitest.mjs run --project unit test/a",
    ]);
    expect(found("bun test")).toEqual(["bun test"]);
    expect(found("bun test src --timeout 9000")).toEqual(["bun test src --timeout 9000"]);
    expect(found("vp test run --no-isolate")).toEqual([
      "node node_modules/vite-plus/bin/vp test run --no-isolate",
    ]);
  });

  it("are not of any other form", () => {
    for (const test of [
      "vitest",
      "vitest watch",
      "vp test",
      "vp run test",
      "vp check",
      "npx vitest run",
      "CI=1 vitest run",
      "vitest run && node a.mjs",
      "bun run test",
      "bun test && bun run lint",
      "bun a.ts",
      "vitest run | tee out",
      "vitest run 'a b'",
      "jest",
    ]) {
      expect(found(test), test).toEqual([]);
    }
  });

  it("are told of and not run where the packages cannot be installed, and unnamed without any", async () => {
    commit({ "package.json": { ...MANIFEST, scripts: { test: "vitest run" } }, "a.lock": "" });
    const { dirs } = await Effect.runPromise(
      prepareDoStateDirs({ home, platform: "mac", repoRoot: repo }),
    );
    const { baseTreeSha } = await Effect.runPromise(
      captureDoBase({
        worktreeRoot: repo,
        treesDir: dirs.trees,
        pinRef: "refs/fcktory/plans/p-t/base",
      }),
    );
    let ran = 0;
    const discover = (installs: Parameters<typeof discoverInitialTests>[0]["installs"]) =>
      Effect.runPromise(
        discoverInitialTests({
          loaded: Effect.runSync(loadDoSettings({ repoDir: repo })),
          request: REQUEST,
          baseTreeSha,
          dirs,
          platform: "mac",
          installs,
          runCandidate: () => {
            ran += 1;
            return Effect.succeed({ status: "passed" });
          },
        }),
      );
    expect(await discover({ kind: "unusable", why: "Bun が見つかりません" })).toMatchObject({
      results: [{ status: "unrunnable", reason: "Bun が見つかりません" }],
      saved: false,
    });
    expect(await discover({ kind: "none" })).toMatchObject({ candidates: [] });
    expect(ran).toBe(0);
    const bun = { bun: "/b/bun", version: "1.4.4" };
    expect(
      await discover({ kind: "bun", dependencies: bun, from: "machine", lockfile: LOCK }),
    ).toMatchObject({ saved: true });
    expect(ran).toBe(1);
  });
});
