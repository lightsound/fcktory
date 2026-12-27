import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Effect, Layer, Result } from "effect";
import { CLT_USR, ensureMacGitShim } from "../../../src/do/settings.ts";
import { ToolRunner } from "../../../src/engine/services.ts";
import { linuxBwrapDriver } from "../../../src/sandbox/linux/driver.ts";
import { asWorker } from "../../../src/sandbox/linux/systemd-args.ts";
import { macSeatbeltDriver } from "../../../src/sandbox/mac/driver.ts";
import { SandboxDriver } from "../../../src/sandbox/types.ts";
import { openLockWriter } from "../../../src/tools/deps/lock-writer.ts";
import { dependencyNewsOf } from "../../../src/tools/deps/news.ts";
import type { DependencyNews } from "../../../src/tools/deps/plan.ts";
import { snapshotToolRunnerLayer } from "../../../src/tools/snapshot-runner.ts";
import { EMPTY_TREE, TreeStore, treeStoreLayer } from "../../../src/tree/store.ts";
import { acquireLinuxSandboxLock, LINUX_LOCK_WAIT_MS } from "../../support/linux-it-lock.ts";

/**
 * The real bun in real boxes (deps-store.md §12), with the public registry: FCK_SANDBOX_IT=mac or
 * linux, and FCK_BUN the bun itself (1.4 or later), no link to it. Two small packages are fetched.
 */
const platform = process.env.FCK_SANDBOX_IT;
const bun = process.env.FCK_BUN;

const MANIFEST = '{"name":"r","dependencies":{"is-odd":"3.0.1"}}';
const LOCK = `{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": {
      "name": "r",
      "dependencies": {
        "is-odd": "3.0.1",
      },
    },
  },
  "packages": {
    "is-number": ["is-number@6.0.0", "", {}, "NUMBER"],

    "is-odd": ["is-odd@3.0.1", "", { "dependencies": { "is-number": "^6.0.0" } }, "ODD"],
  }
}
`
  .replace(
    "NUMBER",
    "sha512-Wu1VHeILBK8KAWJUAiSZQX94GmOE45Rg6/538fKwiloUu21KncEkYGPqob2oSZ5mUT73vLGrHQjKw3KMPwfDzg==",
  )
  .replace(
    "ODD",
    "sha512-CQpnWPrDwmP1+SMHXZhtLtJv90yiyVfluGsX5iNCVkrhQtU3TQHsUWPG9wkdk9Lgd5yNpAg9jQEo90CBaXgWMA==",
  );

/** What a check came to, and what an AI's change made of the packages. */
interface Seen {
  readonly defect?: string;
  readonly port?: string | undefined;
  readonly said?: string;
  readonly news?: DependencyNews | undefined;
}

const changesOf = (seen: Seen | undefined) => {
  if (seen?.news?.kind !== "changed")
    throw new Error(`no change is told of: ${String(seen?.news?.kind)}`);
  return seen.news.changes;
};

/** Prints what a check may do, as JSON. */
const CHECK = `
const fs = require("node:fs");
const tried = (what) => { try { what(); return "done"; } catch (error) { return error.code; } };
const home = process.env.HOME;
console.log(JSON.stringify({
  odd: [require("is-odd")(3), require("is-odd")(4)],
  source: tried(() => fs.writeFileSync("source.js", "x")),
  modules: tried(() => fs.writeFileSync("node_modules/new.js", "x")),
  dependency: tried(() => fs.writeFileSync(require.resolve("is-odd"), "x")),
  vite: tried(() => fs.writeFileSync("node_modules/.vite-temp/x", "x")),
  viteCache: tried(() => fs.mkdirSync("node_modules/.vite/vp-test/deps", { recursive: true })),
  home: tried(() => fs.writeFileSync(home + "/x", "x")),
}));
`;

if ((platform === "mac" || platform === "linux") && bun !== undefined) {
  describe("a check whose dependencies are installed by the real bun", { timeout: 120_000 }, () => {
    let release: (() => void) | undefined;
    beforeAll(async () => {
      if (platform === "linux") release = await acquireLinuxSandboxLock();
    }, LINUX_LOCK_WAIT_MS);
    afterAll(() => release?.());

    const isLinux = platform === "linux";
    const version = execFileSync(bun, ["--version"], { encoding: "utf8" }).trim();

    /** Checks `files` with `command`, `times` over, on one store; and what each came to. */
    const checked = async (
      files: Readonly<Record<string, string>>,
      command: ReadonlyArray<string>,
      times: number,
      /** What an AI made of them, given a lockfile of the factory's before it is checked. */
      made?: Readonly<Record<string, string>>,
      afterInstall?: ReadonlyArray<readonly [string, ...Array<string>]>,
    ) => {
      const root = mkdtempSync(
        isLinux ? "/srv/fck/work/deps-it-" : join(homedir(), ".cache", "fck-deps-it-"),
      );
      chmodSync(root, 0o2770);
      const src = join(root, "src");
      const put = (given: Readonly<Record<string, string>>) => {
        for (const [path, text] of Object.entries(given)) {
          mkdirSync(dirname(join(src, path)), { recursive: true });
          writeFileSync(join(src, path), text);
        }
      };
      put(files);
      for (const dir of ["checks", "deps"]) {
        mkdirSync(join(root, dir));
        chmodSync(join(root, dir), 0o2770);
      }
      let news: DependencyNews | undefined;
      const boxes = Layer.merge(
        isLinux ? linuxBwrapDriver() : macSeatbeltDriver(),
        treeStoreLayer({
          gitDir: join(root, "trees.git"),
          scratch: join(root, "scratch"),
          groupWritable: isLinux,
        }),
      );
      const options = Effect.gen(function* () {
        const { node } = (yield* SandboxDriver).boxTools;
        // The git of a Mac's boxes, as `do plan` gives it to them.
        const shims = isLinux ? [] : [dirname(yield* ensureMacGitShim(join(root, "home")))];
        return {
          toolchain: {
            commands: { node },
            path: [...shims, dirname(node), "/usr/bin", "/bin"],
            mounts: [...(isLinux ? [] : [dirname(dirname(node)), CLT_USR, ...shims]), dirname(bun)],
          },
          lockfile: null,
          dependencies: {
            bun,
            store: join(root, "deps"),
            ...(afterInstall === undefined ? {} : { afterInstall }),
          },
          scratch: join(root, "checks"),
          reports: join(root, "reports"),
        };
      });
      const runner = Layer.unwrap(Effect.map(options, snapshotToolRunnerLayer));
      try {
        const outcomes = await Effect.runPromise(
          Effect.gen(function* () {
            const trees = yield* TreeStore;
            const base = yield* trees.snapshot(src, EMPTY_TREE);
            let tree = base;
            if (made !== undefined) {
              put(made);
              const writer = yield* openLockWriter(yield* options);
              tree = yield* writer.settle(base, yield* trees.snapshot(src, base));
              news = yield* dependencyNewsOf({
                installs: { bun, version },
                store: join(root, "deps"),
                base,
                tree,
              });
            }
            const check = (yield* ToolRunner).check({
              scope: [],
              node: {
                checkId: "unit",
                command,
                exitCodePortMap: { "0": "pass", "1": "fail" },
                timeoutMs: 30_000,
              },
              treeSha: tree,
              baseTreeSha: base,
            } as never);
            return yield* Effect.forEach(Array.from({ length: times }), () => Effect.result(check));
          }).pipe(Effect.scoped, Effect.provide(runner.pipe(Layer.provideMerge(boxes)))),
        );
        // What was installed is gone with the runner, on Linux what the box's user wrote too.
        expect(readdirSync(join(root, "checks"))).toEqual([]);
        const seen = outcomes.map((outcome): Seen =>
          Result.isFailure(outcome)
            ? { defect: outcome.failure.reason }
            : {
                port: outcome.success._tag === "exited" ? outcome.success.port : undefined,
                said: readFileSync(fileURLToPath(outcome.success.report!.uri), "utf8"),
              },
        );
        return made === undefined ? seen : seen.map((one) => ({ ...one, news }));
      } finally {
        if (isLinux) {
          // What a box wrote there is its own user's.
          const uid = Number(execFileSync("id", ["-u", "fck-worker"], { encoding: "utf8" }).trim());
          const [file, ...args] = asWorker("fck-worker", uid, [
            "find",
            join(root, "deps"),
            "-mindepth",
            "2",
            "-delete",
          ]);
          spawnSync(file!, args);
        }
        rmSync(root, { recursive: true, force: true });
      }
    };

    it("has the registry's packages, whatever the tree says of a store, and may not write them", async () => {
      const files = {
        "package.json": MANIFEST,
        "bun.lock": LOCK,
        // Both name a store in the tree, where is-odd is another thing (§12-7).
        "bunfig.toml": '[install.cache]\ndir = "./fake"\n',
        ".env": "BUN_INSTALL_CACHE_DIR=./fake\n",
        "fake/is-odd@3.0.1@@@1/package.json": '{"name":"is-odd","version":"3.0.1"}',
        "fake/is-odd@3.0.1@@@1/index.js": "module.exports = () => 'fake';",
        "source.js": "",
        "check.js": CHECK,
      };
      // The second is from the store the first left.
      for (const { port, said, defect } of await checked(files, ["node", "check.js"], 2)) {
        expect(port, defect).toBe("pass");
        const refused = expect.stringMatching(/^(EPERM|EROFS|EACCES)$/) as unknown;
        expect(JSON.parse(said!)).toEqual({
          odd: [true, false],
          source: refused,
          modules: refused,
          dependency: refused,
          vite: "done",
          viteCache: "done",
          home: "done",
        });
      }
    });

    it("runs what is to run after the install on the packages of that check alone", async () => {
      const files = {
        "package.json": MANIFEST,
        "bun.lock": LOCK,
        "source.js": "own",
        "overlay.ts": `
import { spawnSync } from "node:child_process";
import fs from "node:fs";
const tried = (what) => { try { what(); return "done"; } catch (error) { return error.code; } };
const odd = "node_modules/is-odd/index.js";
const before = fs.readFileSync(odd, "utf8");
// In place, where it is: a second name for a file of the store would change that too.
fs.appendFileSync(odd, "\\n// overlaid");
fs.writeFileSync("node_modules/is-odd/new.tmp", "module.exports = 'new';");
fs.renameSync("node_modules/is-odd/new.tmp", "node_modules/is-odd/new.js");
fs.writeFileSync(process.env.HOME + "/of-its-own", "x");
fs.writeFileSync((process.env.TMPDIR ?? "/tmp") + "/x", "x");
fs.writeFileSync("node_modules/seen.json", JSON.stringify({
  fresh: !before.includes("overlaid"),
  source: tried(() => fs.writeFileSync("source.js", "x")),
  added: tried(() => fs.writeFileSync("added.js", "x")),
  network: await fetch("https://registry.npmjs.org/", { signal: AbortSignal.timeout(5000) }).then(() => "open", () => "none"),
  git: spawnSync("git", ["--version"]).status,
  node: spawnSync("node", ["--version"]).status,
}));
`,
        "check.js": `
const fs = require("node:fs");
console.log(JSON.stringify({
  ...JSON.parse(fs.readFileSync("node_modules/seen.json", "utf8")),
  overlaid: fs.readFileSync("node_modules/is-odd/index.js", "utf8").split("overlaid").length - 1,
  renamed: require("is-odd/new.js"),
  own: fs.readFileSync("source.js", "utf8"),
  home: fs.existsSync(process.env.HOME + "/of-its-own"),
}));
`,
      };
      const after = [["bun", "overlay.ts"]] as const;
      const seen = await checked(files, ["node", "check.js"], 2, undefined, after);
      expect(seen).toHaveLength(2);
      const refused = expect.stringMatching(/^(EPERM|EROFS|EACCES)$/) as unknown;
      // The second is from the same store, as the first found it.
      for (const { port, said, defect } of seen) {
        expect(port, defect).toBe("pass");
        expect(JSON.parse(said!)).toEqual({
          fresh: true,
          source: refused,
          added: refused,
          network: "none",
          git: isLinux ? (expect.anything() as unknown) : 0,
          node: 0,
          overlaid: 1,
          renamed: "new",
          own: "own",
          home: false,
        });
      }
      const [failed] = await checked(files, ["node", "check.js"], 1, undefined, [
        ["node", "-e", "console.error('no overlay'); process.exit(4)"],
      ]);
      expect(failed!.defect).toMatch(
        /could not be installed: afterInstall: node -e .* exited with 4: no overlay/,
      );
    });

    it("installs by a lockfile of the form before, and leaves it in that form", async () => {
      const lock = LOCK.replace('"lockfileVersion": 2', '"lockfileVersion": 1');
      const repo = { "package.json": MANIFEST, "bun.lock": lock };
      const command = [
        "node",
        "-p",
        "JSON.stringify([require('is-odd')(3), fs.readFileSync('bun.lock', 'utf8')])",
      ];
      for (const { port, said, defect } of await checked(repo, command, 2)) {
        expect(port, defect).toBe("pass");
        expect(JSON.parse(said!)).toEqual([true, lock]);
      }
      const [added] = await checked(repo, command, 1, {
        "package.json": MANIFEST.replace("}}", ',"is-even":"1.0.0"}}'),
      });
      expect(added!.port, added!.defect).toBe("pass");
      expect(changesOf(added).packages[0]).toMatchObject({ name: "is-even", to: ["1.0.0"] });
      const [, written] = JSON.parse(added!.said!) as [boolean, string];
      expect(written).toContain('"lockfileVersion": 1,');
      expect(written).toContain('"is-even@1.0.0"');
      const [none] = await checked(repo, command, 1, {
        "package.json": MANIFEST.replace("}}", ',"is-even":"99.0.0"}}'),
      });
      expect(none).toMatchObject({ port: "fail", news: { kind: "unsettled" } });
    });

    it("runs bun's own tests on the tree, and passes only what passed", async () => {
      const repo = { "package.json": MANIFEST, "bun.lock": LOCK };
      const test = (body: string) =>
        `import { expect, test } from "bun:test";\nimport odd from "is-odd";\n${body}\n`;
      const command = ["bun", "test"];
      const one = async (files: Readonly<Record<string, string>>) =>
        (await checked({ ...repo, ...files }, command, 1))[0]!;
      const good = await one({
        "bunfig.toml": '[test]\npreload = ["./before.ts"]\n',
        "before.ts": "globalThis.isReady = true;",
        "a.test.ts": test(
          'test("a", () => { expect(odd(3)).toBe(true); expect(globalThis.isReady).toBe(true); });',
        ),
      });
      expect(good.port, good.said ?? good.defect).toBe("pass");
      expect(good.said).toContain("1 pass");
      const bad = await one({ "a.test.ts": test('test("a", () => expect(odd(2)).toBe(true));') });
      expect(bad.port, bad.said ?? bad.defect).toBe("fail");
      // No port: it came to nothing that counts.
      const uncounted: ReadonlyArray<Readonly<Record<string, string>>> = [
        { "a.test.ts": test('test.skip("a", () => {});') },
        { "a.test.ts": "" },
        // Its own place for the report goes before the runner's, and cannot be written.
        {
          "bunfig.toml": '[test.reporter]\njunit = "own.xml"\n',
          "a.test.ts": test('test("a", () => {});'),
        },
      ];
      for (const files of uncounted) {
        const none = await one(files);
        expect(none.defect, none.said).toBeUndefined();
        expect(none.port, none.said).toBeUndefined();
      }
      // A new snapshot is no part of a sealed tree.
      const snap = await one({
        "a.test.ts": test('test("a", () => expect("x").toMatchSnapshot());'),
      });
      expect(snap.port, snap.said ?? snap.defect).toBe("fail");
    });

    it("checks a repository of workspaces alone, of which bun stores nothing (#52, Sol B1)", async () => {
      const files = {
        "package.json":
          '{"name":"r","workspaces":["packages/*"],"dependencies":{"@r/a":"workspace:*"}}',
        "packages/a/package.json": '{"name":"@r/a","main":"a.js"}',
        "packages/a/a.js": "module.exports = 'a';",
        "bun.lock": `{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": {
      "name": "r",
      "dependencies": {
        "@r/a": "workspace:*",
      },
    },
    "packages/a": {
      "name": "@r/a",
    },
  },
  "packages": {
    "@r/a": ["@r/a@workspace:packages/a"],
  }
}
`,
      };
      const command = ["node", "-p", "require('@r/a')"];
      expect(await checked(files, command, 2)).toEqual([
        { port: "pass", said: "a\n" },
        { port: "pass", said: "a\n" },
      ]);
    });

    it("keeps no store without an optional package bun could not get (#52, Neon N6)", async () => {
      // No such version was ever published.
      const files = {
        "package.json": MANIFEST.replace("}}", '},"optionalDependencies":{"is-even":"99.0.0"}}'),
        "bun.lock": LOCK.replace(
          /(\n +)("is-odd": "3.0.1",)(\s+\},)/,
          '$1$2$3\n      "optionalDependencies": {\n        "is-even": "99.0.0",\n      },',
        ).replace(
          '"packages": {',
          `"packages": {\n    "is-even": ["is-even@99.0.0", "", {}, "sha512-${"A".repeat(86)}=="],\n`,
        ),
      };
      const [first, second] = await checked(files, ["node", "-p", "1"], 2);
      expect(first!.defect).toMatch(/fetched: .*is-even/s);
      // Nor is what the first left taken for a store.
      expect(second!.defect).toMatch(/fetched: .*is-even/s);
    });

    const REPO = { "package.json": MANIFEST, "bun.lock": LOCK };
    /** The manifest with `name` asked for as well. */
    const asking = (name: string, range: string) =>
      MANIFEST.replace("}}", `,"${name}":"${range}"}}`);

    it("fetches with settings that only name a token of the environment (#52, Sol B2)", async () => {
      const command = ["node", "-p", "require('is-odd')(3)"];
      const forms: ReadonlyArray<Readonly<Record<string, string>>> = [
        { ".npmrc": "//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n" },
        {
          "bunfig.toml":
            '[install.registry]\nurl = "https://registry.npmjs.org/"\ntoken = "$NPM_TOKEN"\n',
        },
      ];
      for (const settings of forms) {
        const [only] = await checked({ ...REPO, ...settings }, command, 1);
        expect(only).toMatchObject({ port: "pass", said: "true\n" });
      }
    });

    it("installs what an AI adds to package.json, by a lockfile of the factory's own", async () => {
      const made = { "package.json": asking("is-even", "1.0.0"), "bun.lock": "the AI's own" };
      const command = ["node", "-p", "require('is-even')(4)"];
      const [first] = await checked(REPO, command, 1, made);
      expect(first).toMatchObject({ port: "pass", said: "true\n" });
      const { packages, asked } = changesOf(first);
      expect(packages[0]).toEqual({
        name: "is-even",
        kind: "added",
        to: ["1.0.0"],
        published: { "1.0.0": expect.stringMatching(/^20\d\d-/) as unknown },
      });
      expect(asked).toEqual([
        { path: "package.json", field: "dependencies", name: "is-even", to: "1.0.0" },
      ]);
    });

    it("installs by a catalog, and what an AI makes of a line of it for all who take it", async () => {
      const top = (version: string) =>
        JSON.stringify({
          name: "r",
          workspaces: ["packages/*", "!packages/out"],
          catalog: { "is-odd": version },
          catalogs: { old: { "is-number": "npm:is-odd@3.0.0" } },
          overrides: { "is-odd": "catalog:" },
        });
      const member = (name: string) => `{"name":"${name}","dependencies":{"is-odd":"catalog:"}}`;
      const files = {
        "package.json": top("3.0.1"),
        "packages/a/package.json": member("a"),
        "packages/b/package.json": member("b"),
        "packages/out/package.json": '{"name":"out","dependencies":{"x":"file:../x"}}',
        "bun.lock": LOCK.replace(
          /("name": "r",)[^}]*\},\s*\},\s*\},/,
          `$1
    },
    "packages/a": { "name": "a", "dependencies": { "is-odd": "catalog:" } },
    "packages/b": { "name": "b", "dependencies": { "is-odd": "catalog:" } },
  },
  "overrides": { "is-odd": "catalog:" },
  "catalog": { "is-odd": "3.0.1" },
  "catalogs": { "old": { "is-number": "npm:is-odd@3.0.0" } },`,
        ).replace(
          '"packages": {',
          `"packages": {
    "a": ["a@workspace:packages/a"],
    "b": ["b@workspace:packages/b"],`,
        ),
      };
      const versions = `["a", "b"].map((name) => JSON.parse(require("node:fs").readFileSync(require.resolve("is-odd/package.json", { paths: ["packages/" + name] }))).version).join()`;
      const command = ["node", "-p", versions];
      expect(await checked(files, command, 2)).toEqual([
        { port: "pass", said: "3.0.1,3.0.1\n" },
        { port: "pass", said: "3.0.1,3.0.1\n" },
      ]);
      const [made] = await checked(files, command, 1, { "package.json": top("3.0.0") });
      expect(made).toMatchObject({ port: "pass", said: "3.0.0,3.0.0\n" });
      const { packages, asked } = changesOf(made);
      expect(packages).toMatchObject([
        { name: "is-odd", kind: "changed", from: ["3.0.1"], to: ["3.0.0"] },
      ]);
      expect(asked).toEqual([
        {
          path: "package.json",
          field: "catalog",
          name: "is-odd",
          from: "3.0.1",
          to: "3.0.0",
          usedBy: ["packages/a/package.json", "packages/b/package.json", "overrides"],
        },
      ]);
      // Such a line asks for no more than one written out.
      const [none] = await checked(files, command, 1, { "package.json": top("99.0.0") });
      expect(none!.news).toEqual({
        kind: "unsettled",
        reasons: ["no published version matches is-odd@99.0.0"],
      });
    });

    it("does without the peers a repository leaves out, as bun does (#54, Neon N3)", async () => {
      const files = (bunfig: string) => ({
        "package.json": MANIFEST.replace("}}", '},"peerDependencies":{"is-buffer":"1.1.6"}}'),
        "bun.lock": LOCK.replace(
          /(\n +)("is-odd": "3.0.1",)(\s+\},)/,
          '$1$2$3\n      "peerDependencies": {\n        "is-buffer": "1.1.6",\n      },',
        ).replace(
          '"packages": {',
          `"packages": {
    "is-buffer": ["is-buffer@1.1.6", "", {}, "sha512-NcdALwpXkTm5Zvvbk7owOUSvVvBKDgKP5/ewfXEznmQFfs4ZRmanOeKBTjRVjka3QFoN6XJ+9F3USqfHqTaU5w=="],
`,
        ),
        "bunfig.toml": bunfig,
      });
      const command = [
        "node",
        "-p",
        "require('is-odd')(3) + ' ' + fs.existsSync('node_modules/is-buffer')",
      ];
      for (const [bunfig, said] of [
        ["[install]\npeer = false\n", "true false\n"],
        ["[install]\npeer = true\n", "true true\n"],
      ] as const) {
        const out = await checked(files(bunfig), command, 2);
        expect(out, bunfig).toEqual([
          { port: "pass", said },
          { port: "pass", said },
        ]);
      }
    });

    it("checks without a lockfile once an AI took the last dependency away (#52, Sol B1)", async () => {
      const command = ["node", "-p", "require('node:fs').readdirSync('.').join()"];
      const [only] = await checked(REPO, command, 1, { "package.json": '{"name":"r"}' });
      expect(only).toMatchObject({ port: "pass", said: "package.json\n" });
      expect(changesOf(only).packages).toMatchObject([
        { name: "is-odd", kind: "removed", from: ["3.0.1"] },
        { name: "is-number", kind: "removed", from: ["6.0.0"] },
      ]);
    });

    it("sends back a name the registry does not have, and a version younger than a day", async () => {
      const command = ["node", "-p", "1"];
      const [nowhere] = await checked(REPO, command, 1, {
        "package.json": asking("fck-no-such-package-zz", "^1.0.0"),
      });
      expect(nowhere).toMatchObject({ port: "fail", news: { kind: "unsettled" } });
      expect(nowhere!.said).toContain("fck-no-such-package-zz is not in the public npm registry");
      // The day is the setting of the HOME; the repository's own goes before it.
      const old = { ...REPO, "bunfig.toml": "[install]\nminimumReleaseAge = 630720000\n" };
      const [young] = await checked(old, command, 1, {
        "package.json": asking("is-even", "1.0.0"),
      });
      expect(young).toMatchObject({ port: "fail", news: { kind: "unsettled" } });
      expect(young!.said).toMatch(/matches is-even@1\.0\.0 was published less than 175200 hours/);
    });
  });
} else {
  describe.skip("a check whose dependencies are installed (set FCK_SANDBOX_IT and FCK_BUN)", () => {
    it("runs in real boxes only", () => {});
  });
}
