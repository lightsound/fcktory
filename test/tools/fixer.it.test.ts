import { execFileSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import { runnerOptions } from "../../src/run/runner-options.ts";
import { ToolRunner } from "../../src/engine/services.ts";
import { linuxBwrapDriver } from "../../src/sandbox/linux/driver.ts";
import { macSeatbeltDriver } from "../../src/sandbox/mac/driver.ts";
import { SandboxDriver } from "../../src/sandbox/types.ts";
import { openLockWriter } from "../../src/tools/deps/lock-writer.ts";
import { type FixCommand, openFixer, settler } from "../../src/tools/fixer.ts";
import { snapshotToolRunnerLayer } from "../../src/tools/snapshot-runner.ts";
import { EMPTY_TREE, TreeDiff, TreeStore, treeStoreLayer } from "../../src/tree/store.ts";
import { acquireLinuxSandboxLock, LINUX_LOCK_WAIT_MS } from "../support/linux-it-lock.ts";

/** The commands that put an AI's work in order, in real boxes: FCK_SANDBOX_IT=mac or linux. */
const platform = process.env.FCK_SANDBOX_IT;
/** A bun itself (1.4), no link to it: then a command out of node_modules is run too. */
const bun = process.env.FCK_BUN;

type Files = Readonly<Record<string, string>>;
const BASE: Files = {
  "a.js": "ugly",
  "old.js": "ugly",
  "gone.js": "ugly",
  "src/b.js": "ugly",
  "fix.cjs": `
const fs = require("node:fs");
for (const file of ["a.js", "old.js", "src/b.js", "tool"]) fs.writeFileSync(file, "pretty");
fs.writeFileSync("new.js", "new");
fs.rmSync("gone.js");
fs.mkdirSync("cache/deep", { recursive: true });
fs.writeFileSync("cache/deep/x", "x");
fs.writeFileSync(process.env.HOME + "/x", "x");
let reached = "no";
try { fs.readFileSync(process.argv[2]); reached = "yes"; } catch {}
console.log("host file read: " + reached);
process.exit(1);
`,
  "link.cjs": `
const fs = require("node:fs");
fs.renameSync("src", "elsewhere");
fs.symlinkSync(process.argv[2], "src");
fs.rmSync("a.js");
fs.symlinkSync(process.argv[2] + "/b.js", "a.js");
`,
  "atomic.cjs": `
const fs = require("node:fs");
fs.writeFileSync("tmp", "pretty", { mode: 0o600 });
fs.renameSync("tmp", "a.js");
fs.rmSync("src/b.js");
require("node:child_process").execFileSync("/usr/bin/mkfifo", ["src/b.js"]);
`,
  "large.cjs": `
const fs = require("node:fs");
fs.writeFileSync("a.js", Buffer.alloc((8 << 20) + 1));
fs.writeFileSync("src/b.js", Buffer.alloc(8 << 20, "y"));
`,
  "much.cjs": `
const fs = require("node:fs");
for (const file of fs.readdirSync("many")) fs.writeFileSync("many/" + file, Buffer.alloc(7 << 20, "y"));
`,
  "slow.cjs": `
require("node:fs").writeFileSync("a.js", "half");
setInterval(() => {}, 1000);
`,
};
const MADE: Files = { ...BASE, "a.js": "ugly 2", "src/b.js": "ugly 2", tool: "ugly" };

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

if (platform === "mac" || platform === "linux") {
  describe(`the fixer in real boxes (${platform})`, { timeout: 120_000 }, () => {
    const isLinux = platform === "linux";
    const version =
      bun === undefined ? "" : execFileSync(bun, ["--version"], { encoding: "utf8" }).trim();
    let release: (() => void) | undefined;
    beforeAll(async () => {
      if (isLinux) release = await acquireLinuxSandboxLock();
    }, LINUX_LOCK_WAIT_MS);
    afterAll(() => release?.());

    /** What `commands` make of MADE, as the files of the tree, and what is left on the disk. */
    const fixed = async (
      commands: (outside: string) => ReadonlyArray<FixCommand>,
      more: Files = {},
      /** What the AI made besides; then the work is settled as a run's is, and checked. */
      asked: Files = {},
      /** Files put in its tree with no disk between, which may fold their names. */
      beside: Files = {},
    ) => {
      const root = realpathSync.native(
        mkdtempSync(isLinux ? "/srv/fck/work/fix-it-" : join(homedir(), ".cache", "fck-fix-it-")),
      );
      try {
        chmodSync(root, 0o2770);
        const dirs = {
          checks: join(root, "checks"),
          reports: join(root, "reports"),
          deps: join(root, "deps"),
        };
        const outside = join(root, "outside");
        for (const dir of [dirs.checks, dirs.deps, outside]) {
          mkdirSync(dir);
          chmodSync(dir, 0o2770);
        }
        writeFileSync(join(outside, "b.js"), "HOST");
        const layer = Layer.merge(
          isLinux ? linuxBwrapDriver() : macSeatbeltDriver(),
          treeStoreLayer({
            gitDir: join(root, "trees.git"),
            scratch: join(root, "scratch"),
            groupWritable: isLinux,
          }),
        );
        return await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const trees = yield* TreeStore;
              const { boxTools } = yield* SandboxDriver;
              const treeOf = (name: string, files: Files) => {
                const dir = join(root, name);
                for (const [path, text] of Object.entries(files)) {
                  mkdirSync(dirname(join(dir, path)), { recursive: true });
                  writeFileSync(join(dir, path), text);
                }
                if ("tool" in files) chmodSync(join(dir, "tool"), 0o755);
                return trees.snapshot(dir, EMPTY_TREE);
              };
              const base = yield* treeOf("base", { ...BASE, ...more });
              let made = yield* treeOf("made", { ...MADE, ...more, ...asked });
              for (const [path, text] of Object.entries(beside))
                made = yield* trees.withFile(made, path, text);
              const options = runnerOptions({
                platform,
                node: boxTools.node,
                toolchain: undefined,
                lockfile: null,
                ...(more["bun.lock"] === undefined ? {} : { dependencies: { bun: bun!, version } }),
                dirs,
              });
              const fixer = yield* openFixer(options);
              const out = yield* Object.keys(asked).length === 0
                ? fixer.fix(base, made, commands(outside))
                : Effect.gen(function* () {
                    const tree = yield* settler({
                      writer: yield* openLockWriter(options),
                      fixer,
                      fixes: commands(outside).map((fix) => ({ ...fix, nodeId: "impl" })),
                    }).settle(base, made, { nodeId: "impl", refuses: () => Effect.succeed(false) });
                    return { tree, results: [] };
                  });
              const check =
                Object.keys(asked).length === 0
                  ? undefined
                  : yield* ToolRunner.use((runner) =>
                      runner.check({
                        scope: [],
                        node: {
                          checkId: "unit",
                          command: ["node", "check.cjs"],
                          exitCodePortMap: { "0": "pass", "1": "fail" },
                          timeoutMs: 30_000,
                        },
                        treeSha: out.tree,
                        baseTreeSha: base,
                      } as never),
                    ).pipe(Effect.provide(snapshotToolRunnerLayer(options)));
              const diff = yield* TreeDiff;
              const texts = yield* diff.filesAt(out.tree, yield* diff.pathsOf(out.tree), {
                each: 1 << 20,
                all: 1 << 25,
              });
              const at = join(root, "out");
              yield* trees.materialize(out.tree, at);
              const files = Object.fromEntries(
                readdirSync(at, { recursive: true, encoding: "utf8" })
                  .filter((path) => !lstatSync(join(at, path)).isDirectory())
                  .map((path) => [path, readFileSync(join(at, path), "utf8")]),
              );
              const mode = lstatSync(join(at, "tool")).mode & 0o100;
              return { ...out, check, made, texts, files, mode, left: readdirSync(dirs.checks) };
            }),
          ).pipe(Effect.provide(layer)),
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    const node = (args: ReadonlyArray<string>, timeoutMs = 60_000): FixCommand => ({
      id: "fmt",
      label: "整形",
      command: ["node", ...args],
      timeoutMs,
    });

    it("takes what it made of the run's own files, their modes kept, and drops the rest", async () => {
      const out = await fixed((outside) => [node(["fix.cjs", join(outside, "b.js")])]);
      expect(out.results).toMatchObject([{ files: 3, exitCode: 1 }]);
      expect(out.results[0]!.output.toString()).toBe("host file read: no\n");
      const { "a.js": a, "src/b.js": b, tool, ...rest } = out.files;
      expect([a, b, tool]).toEqual(["pretty", "pretty", "pretty"]);
      const { "a.js": _a, "src/b.js": _b, tool: _tool, ...was } = MADE;
      expect(rest).toEqual(was);
      expect(out.mode).toBe(0o100);
      expect(out.left).toEqual([]);
    });

    it("lets nothing of the host in by a link in the place of a folder or a file", async () => {
      const out = await fixed((outside) => [node(["link.cjs", outside])]);
      expect(out.results).toMatchObject([{ files: 0, exitCode: 0 }]);
      expect(out.tree).toBe(out.made);
    });

    it("reads a file only its writer may, and passes over a FIFO", async () => {
      const out = await fixed(() => [node(["atomic.cjs"])]);
      expect(out.results).toMatchObject([{ files: 1, exitCode: 0 }]);
      expect(out.files).toEqual({ ...MADE, "a.js": "pretty" });
    });

    it("leaves out a file that is too large", async () => {
      const out = await fixed(() => [node(["large.cjs"])]);
      expect(out.results).toMatchObject([{ files: 1, exitCode: 0 }]);
      expect(out.files["a.js"]).toBe("ugly 2");
      expect(out.files["src/b.js"]).toHaveLength(8 << 20);
    });

    it("takes nothing of a command that made too much in all", async () => {
      const many = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`many/${n}`, "ugly"]));
      const out = await fixed(() => [node(["much.cjs"])], {}, {}, many);
      expect(out.results).toMatchObject([{ files: 0, why: "結果を取り込めない" }]);
      expect(out.tree).toBe(out.made);
    });

    it("leaves alone the files whose names a disk may take for one", async () => {
      const beside = { "A.js": "other", "SRC/c.js": "other" };
      const out = await fixed(() => [node(["fix.cjs", "none"])], {}, {}, beside);
      expect(out.results).toMatchObject([{ files: 1, exitCode: 1 }]);
      expect(Object.fromEntries(out.texts)).toEqual({ ...MADE, ...beside, tool: "pretty" });
    });

    it("leaves the tree as it was where the time ran out", async () => {
      const out = await fixed(() => [node(["slow.cjs"], 2000)]);
      expect(out.results).toMatchObject([{ files: 0, why: "時間切れ" }]);
      expect(out.tree).toBe(out.made);
    });

    it.runIf(bun !== undefined)(
      "gives a package.json that was put in order a lockfile its checks take",
      async () => {
        const out = await fixed(
          () => [node(["order.cjs"])],
          {
            "package.json": '{"name":"r"}',
            "bun.lock":
              '{"lockfileVersion":2,"configVersion":1,"workspaces":{"":{"name":"r"}},"packages":{}}',
            "order.cjs": `
const fs = require("node:fs");
fs.writeFileSync("package.json", JSON.stringify(JSON.parse(fs.readFileSync("package.json", "utf8")), null, 2) + "\\n");
`,
            "check.cjs": 'process.exit(require("is-odd")(3) ? 0 : 1);',
          },
          { "package.json": MANIFEST },
        );
        expect(out.files["package.json"]).toBe(
          `${JSON.stringify(JSON.parse(MANIFEST), null, 2)}\n`,
        );
        expect(out.files["bun.lock"]).toContain("is-odd@3.0.1");
        expect(out.check).toMatchObject({ _tag: "exited", port: "pass" });
      },
    );

    it.runIf(bun !== undefined)("runs a command out of the dependencies bun installs", async () => {
      const out = await fixed(() => [node(["dep.cjs"])], {
        "package.json": MANIFEST,
        "bun.lock": LOCK,
        "dep.cjs": `
if (require("is-odd")(3)) require("node:fs").writeFileSync("a.js", "pretty");
require("node:fs").writeFileSync("node_modules/new.js", "x");
`,
      });
      expect(out.results).toMatchObject([{ files: 1, exitCode: 0 }]);
      expect(out.files["a.js"]).toBe("pretty");
      expect(Object.keys(out.files).filter((path) => path.includes("node_modules"))).toEqual([]);
    });
  });
} else {
  describe.skip("the fixer in real boxes (FCK_SANDBOX_IT=mac or linux)", () => {
    it("runs there", () => {});
  });
}
