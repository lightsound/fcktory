import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { Effect, Layer, Result, Stream } from "effect";
import { PartDefect, ToolRunner } from "../../../src/engine/services.ts";
import { validateSpec } from "../../../src/sandbox/spec.ts";
import {
  type BoxExit,
  type BoxSpec,
  SandboxDriver,
  SandboxError,
} from "../../../src/sandbox/types.ts";
import { openLockWriter } from "../../../src/tools/deps/lock-writer.ts";
import { dependencyNewsOf } from "../../../src/tools/deps/news.ts";
import { neverStarted, snapshotToolRunnerLayer } from "../../../src/tools/snapshot-runner.ts";
import { EMPTY_TREE, TreeDiff, TreeStore, treeStoreLayer } from "../../../src/tree/store.ts";

/*
 * The runner that installs a check's dependencies (deps-store.md §12) around stand-in boxes: what
 * each box is given, in what order, and what an install that fails is taken for. The real bun in
 * real boxes is bun-install.it.test.ts.
 */

const root = mkdtempSync(join(tmpdir(), "fck-deps-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const TOOLS = join(root, "tools");
const BUN = join(TOOLS, "bun");
mkdirSync(TOOLS);
writeFileSync(BUN, "bun's bytes");
chmodSync(BUN, 0o755);
const NODE = process.execPath;
const VP = "node_modules/vite-plus/bin/vp";

const lockOf = (version: string) =>
  JSON.stringify({
    lockfileVersion: 3,
    configVersion: 1,
    workspaces: {
      "": { name: "r", dependencies: { "is-odd": version } },
      "packages/a": { name: "@r/a" },
    },
    packages: {
      "@r/a": ["@r/a@workspace:packages/a"],
      "is-odd": [`is-odd@${version}`, "", {}, `sha512-${"A".repeat(86)}==`],
    },
  });
const repo = (version = "3.0.1"): Record<string, string> => ({
  "package.json": JSON.stringify({
    name: "r",
    workspaces: ["packages/*"],
    dependencies: { "is-odd": version },
  }),
  "packages/a/package.json": '{"name":"@r/a"}',
  "packages/a/src.ts": "secret source",
  "bun.lock": lockOf(version),
  "bunfig.toml": "[install]\n",
});

const JUNIT = (tests: number, skipped = 0) =>
  `<?xml version="1.0"?>\n<testsuites name="bun test" tests="${tests}" assertions="0" failures="0" skipped="${skipped}">\n</testsuites>\n`;

interface Script {
  readonly base?: Record<string, string>;
  readonly tree?: Record<string, string>;
  readonly command?: ReadonlyArray<string>;
  /** What the check's vitest writes to the runner's file. */
  readonly report?: string;
  /** What bun prints and how it exits, with the network and without. */
  readonly fetch?: {
    /** Done to the machine while the packages come. */
    readonly meanwhile?: () => void;
    readonly code?: number;
    readonly says?: string;
    readonly lock?: string;
    /** Bun leaves its store as it was given it. */
    readonly gets?: "nothing";
    /** The package it does not get, without a word. */
    readonly without?: string;
  };
  /** Has the factory write the tree's lockfile first, as before it is sealed; and what bun does. */
  readonly settles?: {
    readonly code?: number;
    readonly says?: string;
    /** null: bun takes it away. */
    readonly lock?: string | null;
    readonly dates?: string;
    readonly reason?: "timeout" | "oom";
  };
  readonly install?: { readonly code?: number; readonly says?: string };
  /** What runs after it, and what that does. */
  readonly after?: {
    readonly code?: number;
    readonly says?: string;
    readonly reason?: "timeout";
    readonly does?: (dir: string) => void;
  };
  readonly options?: Partial<Parameters<typeof snapshotToolRunnerLayer>[0]>;
  readonly version?: string;
  readonly ports?: Record<string, string>;
  readonly keep?: number;
  readonly driver?: "linux-bwrap";
  /** How many checks of the tree run at once (default one). */
  readonly checks?: number;
  /** Removals end only this long after they began, or once the checks have their results. */
  readonly removals?: number | "after";
}

let world = "";
beforeEach(() => {
  world = mkdtempSync(join(root, "world-"));
  for (const dir of ["checks", "deps"]) mkdirSync(join(world, dir));
});

type Kind = "resolve" | "dates" | "fetch" | "install" | "after" | "check" | "own";
const kindOf = (spec: BoxSpec): Kind =>
  spec.argv.includes("--lockfile-only")
    ? "resolve"
    : spec.argv.includes("-e")
      ? "dates"
      : spec.argv[0] === BUN && spec.argv[1] === "install"
        ? spec.network.kind === "proxy"
          ? "fetch"
          : "install"
        : spec.argv[0].startsWith("/bin/")
          ? "own"
          : spec.argv.includes("overlay.ts")
            ? "after"
            : "check";

/** Runs a check of `tree` on `base`, and gives back its boxes and what each saw on the disk. */
const run = async (script: Script = {}) => {
  const boxes: Array<{
    readonly kind: Kind;
    readonly spec: BoxSpec;
    readonly files: string;
    readonly modes: Readonly<Record<string, number>>;
  }> = [];
  const box = (code: number, says = "", reason: BoxExit["reason"] = "exited") => ({
    writeStdin: () => Effect.void,
    closeStdin: Effect.void,
    stdout: says === "" ? Stream.empty : Stream.make(Buffer.from(says)),
    stderr: Stream.empty,
    exit: Effect.succeed({ code, signal: null, reason }),
    terminate: () => Effect.die("not called"),
    freeze: Effect.die("not called"),
    thaw: Effect.die("not called"),
    status: Effect.succeed("exited" as const),
  });
  const results = Promise.withResolvers<void>();
  const removals = { now: 0, most: 0, waiting: 0 };
  const driver = Layer.succeed(SandboxDriver, {
    name: script.driver ?? "mac-seatbelt",
    capabilities: {} as never,
    boxTools: { node: NODE, mcpBridge: "" },
    sweep: () => Effect.succeed([]),
    open: (spec) => {
      const problems = validateSpec(spec);
      if (problems.length > 0) {
        return Effect.fail(new SandboxError({ kind: "InvalidSpec", message: problems.join("; ") }));
      }
      return Effect.sync(() => {
        if (spec.argv[1] === "--version") return box(0, `${script.version ?? "1.4.4"}\n`);
        if (spec.argv[1] === "-p") {
          return box(0, '{"version":"v26","arch":"a","platform":"p","versions":{"node":"26"}}');
        }
        const kind = kindOf(spec);
        const files = (readdirSync(spec.cwd, { recursive: true }) as Array<string>)
          .toSorted()
          .join(" ");
        const modes = Object.fromEntries(
          ["bun.lock", "packages/a/package.json"].flatMap((path) => {
            const stat = statSync(join(spec.cwd, path), { throwIfNoEntry: false });
            return stat === undefined ? [] : [[path, stat.mode & 0o777]];
          }),
        );
        boxes.push({ kind, spec, files, modes });
        if (kind === "own") {
          const own = box(
            spawnSync(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd }).status ?? 1,
          );
          if (script.removals === undefined || !/\/(trash-|staging-)/.test(spec.cwd)) return own;
          const { removals: until } = script;
          removals.now += 1;
          removals.most = Math.max(removals.most, removals.now);
          removals.waiting = Math.max(
            removals.waiting,
            readdirSync(join(world, "checks")).filter((name) => name.startsWith("trash-")).length,
          );
          return {
            ...own,
            exit: Effect.promise(() =>
              until === "after" ? results.promise : new Promise((done) => setTimeout(done, until)),
            ).pipe(
              Effect.tap(() => Effect.sync(() => (removals.now -= 1))),
              Effect.andThen(own.exit),
            ),
          };
        }
        const cache = spec.env["BUN_INSTALL_CACHE_DIR"];
        if (kind === "resolve") {
          if (script.settles?.lock === null) rmSync(join(spec.cwd, "bun.lock"));
          else if (script.settles?.lock !== undefined) {
            writeFileSync(join(spec.cwd, "bun.lock"), script.settles.lock);
          }
          return box(script.settles?.code ?? 0, script.settles?.says, script.settles?.reason);
        }
        if (kind === "dates") return box(0, script.settles?.dates);
        if (kind === "fetch") {
          script.fetch?.meanwhile?.();
          const { packages } = JSON.parse(readFileSync(join(spec.cwd, "bun.lock"), "utf8")) as {
            packages: Record<string, [string]>;
          };
          for (const [ident] of Object.values(packages)) {
            if (script.fetch?.gets === "nothing" || ident.includes("workspace:")) continue;
            if (script.fetch?.without === ident.slice(0, ident.indexOf("@", 1))) continue;
            mkdirSync(join(cache!, `${ident}@@@1`), { recursive: true });
          }
          mkdirSync(join(spec.cwd, "node_modules"));
          if (script.fetch?.lock !== undefined) {
            writeFileSync(join(spec.cwd, "bun.lock"), script.fetch.lock);
          }
          return box(script.fetch?.code ?? 0, script.fetch?.says);
        }
        if (kind === "install") {
          cpSync(cache!, join(spec.cwd, "node_modules"), { recursive: true });
          return box(script.install?.code ?? 0, script.install?.says);
        }
        if (kind === "after") {
          script.after?.does?.(spec.cwd);
          return box(script.after?.code ?? 0, script.after?.says, script.after?.reason);
        }
        const out = spec.argv.find((arg) => arg.startsWith("--outputFile.json="));
        if (out !== undefined) {
          writeFileSync(
            out.slice("--outputFile.json=".length),
            script.report ?? '{"success":true,"numPassedTests":2}',
          );
        }
        const junit = spec.argv.find((arg) => arg.startsWith("--reporter-outfile="));
        if (junit !== undefined) {
          writeFileSync(junit.slice("--reporter-outfile=".length), script.report ?? JUNIT(2));
        }
        return box(0);
      });
    },
  });
  const trees = treeStoreLayer({
    gitDir: join(world, "trees.git"),
    scratch: join(world, "scratch"),
  });
  const options: Parameters<typeof snapshotToolRunnerLayer>[0] = {
    toolchain: {
      commands: { node: NODE, bun: BUN },
      path: [dirname(NODE), "/usr/bin"],
      mounts: [TOOLS],
    },
    lockfile: null,
    dependencies: {
      bun: BUN,
      store: join(world, "deps"),
      ...(script.keep === undefined ? {} : { keep: script.keep }),
      ...(script.after === undefined ? {} : { afterInstall: [["bun", "overlay.ts", "x y"]] }),
    },
    scratch: join(world, "checks"),
    reports: join(world, "reports"),
    ...script.options,
  };
  const runner = snapshotToolRunnerLayer(options);
  const treeOf = (files: Record<string, string>) =>
    Effect.gen(function* () {
      const dir = mkdtempSync(join(world, "src-"));
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), text);
      }
      return yield* (yield* TreeStore).snapshot(dir, EMPTY_TREE);
    });
  const base = script.base ?? repo();
  return Effect.runPromise(
    Effect.gen(function* () {
      const tools = yield* ToolRunner;
      const baseTreeSha = yield* treeOf(base);
      let treeSha = yield* treeOf(script.tree ?? base);
      if (script.settles !== undefined) {
        const writer = yield* openLockWriter(options);
        treeSha = yield* writer.settle(baseTreeSha, treeSha);
      }
      const news = yield* dependencyNewsOf({
        installs: { bun: BUN, version: "1.4.4" },
        store: join(world, "deps"),
        base: baseTreeSha,
        tree: treeSha,
      });
      const lock = (yield* (yield* TreeDiff).filesAt(treeSha, ["bun.lock"], {
        each: 1 << 20,
        all: 1 << 20,
      })).get("bun.lock");
      const check = Effect.result(
        tools.check({
          scope: [],
          node: {
            checkId: "unit",
            command: script.command ?? ["node", VP, "test", "run", "-t", "x"],
            exitCodePortMap: script.ports ?? { "0": "pass", "1": "fail" },
            timeoutMs: 1000,
          },
          treeSha,
          baseTreeSha,
        } as never),
      );
      const [outcome] = yield* Effect.all(
        Array.from({ length: script.checks ?? 1 }, () => check),
        { concurrency: "unbounded" },
      );
      results.resolve();
      return {
        outcome: outcome!,
        boxes,
        lock,
        news,
        removals,
        fingerprint: yield* tools.fingerprint,
      };
    }).pipe(
      Effect.scoped,
      Effect.provide(runner.pipe(Layer.provideMerge(Layer.merge(driver, trees)))),
      Effect.catchTag("PartDefect", (error) =>
        Effect.succeed({
          outcome: Result.fail(error),
          boxes,
          lock: undefined,
          news: undefined,
          removals,
          fingerprint: undefined,
        }),
      ),
    ),
  );
};
type Run = Awaited<ReturnType<typeof run>>;
const kinds = ({ boxes }: Run) => boxes.map(({ kind }) => kind).filter((kind) => kind !== "own");
const defectOf = ({ outcome }: Run) => {
  if (Result.isSuccess(outcome)) throw new Error("the check ran");
  return outcome.failure as PartDefect;
};
const boxOf = ({ boxes }: Run, kind: Kind) => boxes.find((box) => box.kind === kind)!;
const stores = () => readdirSync(join(world, "deps")).filter((name) => name.startsWith("bun-"));

describe("a check with dependencies", () => {
  it("fetches with the network and no source, installs with the source and no network, then checks", async () => {
    const out = await run();
    expect(kinds(out)).toEqual(["fetch", "install", "check"]);
    expect(Result.getOrThrow(out.outcome)).toMatchObject({ _tag: "exited", port: "pass" });

    const fetch = boxOf(out, "fetch");
    expect(fetch.files).toBe(
      "bun.lock bunfig.toml package.json packages packages/a packages/a/package.json",
    );
    expect(fetch.spec.network).toEqual({ kind: "proxy", allowHosts: ["registry.npmjs.org"] });
    const staging = dirname(fetch.spec.cwd);
    expect(dirname(staging)).toBe(join(world, "deps"));
    expect(fetch.spec.mounts).toEqual([
      { host: TOOLS, box: TOOLS, mode: "ro" },
      { host: staging, box: staging, mode: "rw" },
    ]);

    const [key] = stores();
    const cache = join(world, "deps", key!, "cache");
    const install = boxOf(out, "install");
    expect(install.files).toContain("packages/a/src.ts");
    expect(install.spec.network).toEqual({ kind: "none" });
    expect(install.spec.mounts).toContainEqual({ host: cache, box: cache, mode: "ro" });
    expect(install.spec.mounts.filter(({ mode }) => mode === "rw").map(({ host }) => host)).toEqual(
      [install.spec.cwd, install.spec.env["HOME"]],
    );

    for (const [{ spec }, at] of [
      [fetch, join(staging, "cache")],
      [install, cache],
    ] as const) {
      expect(spec.argv).toEqual([
        BUN,
        "install",
        "--frozen-lockfile",
        "--ignore-scripts",
        "--no-progress",
        "--no-env-file",
        "--cache-dir",
        at,
      ]);
      expect(spec.env).toEqual({
        PATH: `${dirname(NODE)}:/usr/bin`,
        LANG: "C.UTF-8",
        NO_COLOR: "1",
        HOME: spec.env["HOME"],
        BUN_INSTALL_CACHE_DIR: at,
      });
    }
  });

  it("shows the check its work tree read-only, but for its HOME and vite's own folder", async () => {
    const out = await run();
    const { spec } = boxOf(out, "check");
    const dir = spec.cwd;
    const observed = spec.mounts.at(-1)!.box;
    expect(observed).toMatch(/\/observe-\d+-[0-9a-f]{16}\/vitest\.json$/);
    expect(spec.argv).toEqual([
      NODE,
      VP,
      "test",
      "run",
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${observed}`,
      "-t",
      "x",
    ]);
    const home = spec.env["HOME"]!;
    expect(home).toBe(dir.replace("check-", "home-"));
    expect(spec.mounts).toEqual([
      { host: TOOLS, box: TOOLS, mode: "ro" },
      { host: dir, box: dir, mode: "ro" },
      // Only where bun made a node_modules: packages/a has none here.
      { host: `${dir}/node_modules/.vite-temp`, box: `${dir}/node_modules/.vite-temp`, mode: "rw" },
      { host: `${dir}/node_modules/.vite`, box: `${dir}/node_modules/.vite`, mode: "rw" },
      { host: home, box: home, mode: "rw" },
      { host: observed, box: observed, mode: "rw" },
    ]);
    expect(spec.network).toEqual({ kind: "none" });
    expect(readdirSync(join(world, "checks"))).toEqual([]);
  });

  it("does not pass vitest without one passed test, whatever its exit code", async () => {
    for (const report of [
      '{"success":true,"numPassedTests":0}',
      "",
      '{"success":false,"numPassedTests":3}',
    ]) {
      const { outcome } = await run({ report });
      expect(Result.getOrThrow(outcome), report).toMatchObject({
        _tag: "failed",
        failure: "check_inconclusive",
      });
    }
  });

  it("fetches a lockfile once, and another's into a store of its own", async () => {
    expect(kinds(await run())).toEqual(["fetch", "install", "check"]);
    expect(kinds(await run())).toEqual(["install", "check"]);
    expect(stores()).toHaveLength(1);
    expect(kinds(await run({ base: repo("3.0.0") }))).toEqual(["fetch", "install", "check"]);
    expect(stores()).toHaveLength(2);
    // Another version of bun shares neither, and its proofs are not the other's.
    const one = await run();
    const other = await run({ version: "1.4.5" });
    expect(kinds(other)).toEqual(["fetch", "install", "check"]);
    expect(one.fingerprint!.depsDigest).toMatch(/^install-[0-9a-f]{64}\+deps-4$/);
    expect(other.fingerprint!.depsDigest).not.toBe(one.fingerprint!.depsDigest);
  });

  it("has a store even where the lockfile names no package of the registry (#52, Sol B1)", async () => {
    const base = {
      ...repo(),
      "package.json": '{"name":"r","workspaces":["packages/*"]}',
      "bun.lock": JSON.stringify({
        lockfileVersion: 2,
        configVersion: 1,
        workspaces: { "": { name: "r" }, "packages/a": { name: "@r/a" } },
        packages: { "@r/a": ["@r/a@workspace:packages/a"] },
      }),
    };
    expect(kinds(await run({ base }))).toEqual(["fetch", "install", "check"]);
    const cache = join(world, "deps", stores()[0]!, "cache");
    expect(readdirSync(cache)).toEqual([]);
    // One that is there without it is fetched again.
    rmSync(cache, { recursive: true });
    expect(kinds(await run({ base }))).toEqual(["fetch", "install", "check"]);
    expect(existsSync(cache)).toBe(true);
  });

  it("copies on Linux, never a second name for a file of the store", async () => {
    const out = await run({ driver: "linux-bwrap" });
    for (const kind of ["fetch", "install"] as const) {
      expect(boxOf(out, kind).spec.argv.at(-1)).toBe("--backend=copyfile");
    }
  });

  it("fetches a lockfile once for checks at once", async () => {
    const out = await run({ checks: 3 });
    expect(kinds(out).toSorted()).toEqual([
      "check",
      "check",
      "check",
      "fetch",
      "install",
      "install",
      "install",
    ]);
    expect(stores()).toHaveLength(1);
    expect(readdirSync(join(world, "checks"))).toEqual([]);
  });

  it("gives its result before what it fetched by and installed is removed, which is gone at the end", async () => {
    const out = await run({ removals: "after" });
    expect(Result.getOrThrow(out.outcome)).toMatchObject({ port: "pass" });
    expect(out.removals.most).toBe(1);
    expect(readdirSync(join(world, "checks"))).toEqual([]);
    expect(readdirSync(join(world, "deps")).toSorted()).toEqual([...stores(), "uses.db"]);
  });

  it("removes one at a time, and lets no more than a few wait", async () => {
    const { removals } = await run({ checks: 6, removals: 30 });
    expect(removals.most).toBe(1);
    expect(removals.waiting).toBeLessThanOrEqual(2);
    expect(readdirSync(join(world, "checks"))).toEqual([]);
  });

  it("gives the box's user the manifests to read, whatever the umask", async () => {
    const umask = process.umask(0o077);
    try {
      const fetch = boxOf(await run(), "fetch");
      expect(fetch.modes).toEqual({ "bun.lock": 0o640, "packages/a/package.json": 0o640 });
    } finally {
      process.umask(umask);
    }
  });

  it("fetches again what was removed", async () => {
    await run();
    rmSync(join(world, "deps", stores()[0]!), { recursive: true });
    expect(kinds(await run())).toEqual(["fetch", "install", "check"]);
  });

  it("keeps nothing of a fetch that failed, or went on without a package", async () => {
    for (const fetch of [
      { code: 1, says: "error: nope" },
      { says: "warn: DNSResolveFailed downloading tarball @esbuild/darwin-arm64@0.25.0\n" },
      { lock: "{}" },
      // Not by bun's words alone (#52, Sol N1, Neon N1).
      { gets: "nothing" as const },
      { says: "x".repeat(300 << 10) },
    ]) {
      const out = await run({ fetch });
      expect(kinds(out)).toEqual(["fetch"]);
      expect(defectOf(out).detail).toBe("the dependencies of a check could not be fetched");
      expect(readdirSync(join(world, "deps"))).toEqual(["uses.db"]);
    }
  });

  it("does without the peers a repository says not to install, in a store of its own", async () => {
    const lock = JSON.parse(lockOf("3.0.1")) as {
      packages: Record<string, [string, string, object, string]>;
    };
    lock.packages["is-odd"]![2] = { peerDependencies: { react: "*" } };
    lock.packages["react"] = ["react@19.0.0", "", {}, lock.packages["is-odd"]![3]];
    const base = (bunfig: string) => ({
      ...repo(),
      "bun.lock": JSON.stringify(lock),
      "bunfig.toml": bunfig,
    });
    const fetch = { without: "react" };
    const asked = await run({ base: base("[install]\n"), fetch });
    expect(defectOf(asked).reason).toContain("bun went on without react@19.0.0");
    const omitted = await run({ base: base("[install]\npeer = false\n"), fetch });
    expect(kinds(omitted)).toEqual(["fetch", "install", "check"]);
    // Where it cannot be told, no box is opened.
    const unsure = await run({ base: base('[install]\n"peer" = false\n') });
    expect(kinds(unsure)).toEqual([]);
    expect(defectOf(unsure).reason).toContain('bunfig.toml sets "peer" in a form');
    // What lacks them is no store for who wants them.
    expect(kinds(await run({ base: base("[install]\n") }))).toEqual(["fetch", "install", "check"]);
  });

  it("tells an install that failed from a check that failed", async () => {
    for (const install of [
      { code: 1, says: "error: lockfile had changes, but lockfile is frozen" },
      { says: "warn: DNSResolveFailed downloading tarball a@1.0.0\n" },
    ]) {
      const out = await run({ install });
      expect(kinds(out).at(-1)).toBe("install");
      const defect = defectOf(out);
      expect(defect.detail).toBe("the dependencies of a check could not be installed");
      expect(defect.reason).toContain(install.says.trim());
      expect(readdirSync(join(world, "checks"))).toEqual([]);
    }
  });

  it("runs what is to run after the install, which may write the packages alone", async () => {
    const out = await run({ after: {} });
    expect(kinds(out)).toEqual(["fetch", "install", "after", "check"]);
    expect(Result.getOrThrow(out.outcome)).toMatchObject({ port: "pass" });
    const { spec } = boxOf(out, "after");
    const check = boxOf(out, "check").spec;
    const dir = check.cwd;
    const home = spec.env["HOME"]!;
    expect(spec.argv).toEqual([BUN, "overlay.ts", "x y"]);
    expect(spec.cwd).toBe(dir);
    expect(spec.network).toEqual({ kind: "none" });
    // Its own HOME: nothing of it is in the check's.
    expect(home).not.toBe(check.env["HOME"]);
    expect(spec.env).toEqual({ ...check.env, HOME: home });
    expect(spec.mounts).toEqual([
      { host: TOOLS, box: TOOLS, mode: "ro" },
      { host: dir, box: dir, mode: "ro" },
      { host: `${dir}/node_modules`, box: `${dir}/node_modules`, mode: "rw" },
      { host: home, box: home, mode: "rw" },
    ]);
    expect(readdirSync(join(world, "checks"))).toEqual([]);
    const without = await run();
    expect(kinds(without)).not.toContain("after");
    expect(out.fingerprint!.depsDigest).not.toBe(without.fingerprint!.depsDigest);
  });

  it("runs it by the tools that were measured, whatever becomes of the options later", async () => {
    const tool = join(TOOLS, "tool");
    writeFileSync(tool, "a tool", { mode: 0o755 });
    const commands: Record<string, string> = { node: NODE, tool };
    const out = await run({
      // Asked of the box once the options are given.
      get version() {
        commands["tool"] = BUN;
        return "1.4.4";
      },
      options: {
        toolchain: { commands, path: [dirname(NODE), "/usr/bin"], mounts: [TOOLS] },
        dependencies: {
          bun: BUN,
          store: join(world, "deps"),
          afterInstall: [["tool", "overlay.ts"]],
        },
      },
    });
    expect(boxOf(out, "after").spec.argv).toEqual([tool, "overlay.ts"]);
  });

  it("takes one that did not end well for an install that failed, and says which and why", async () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const cases = [
      [
        { code: 3, says: `x ${token}\nno overlay` },
        /afterInstall: bun overlay\.ts x y exited with 3: x …\nno overlay$/,
      ],
      [{ reason: "timeout" }, /overlay\.ts x y ended by timeout/],
      [
        {
          does: (dir: string) => {
            rmSync(join(dir, "node_modules/.vite"), { recursive: true });
            symlinkSync(TOOLS, join(dir, "node_modules/.vite"));
          },
        },
        /moved the packages' folders/,
      ],
    ] as const;
    for (const [after, why] of cases) {
      const out = await run({ after });
      expect(kinds(out).at(-1)).toBe("after");
      expect(defectOf(out).reason).toMatch(why);
      expect(defectOf(out).detail).toBe("the dependencies of a check could not be installed");
    }
  });

  it("opens no box for a tree it refuses, and says why in words of its own", async () => {
    const cases: ReadonlyArray<readonly [Script, string]> = [
      [
        { base: { ...repo(), "packages/a/Node_Modules/x.js": "" } },
        "a check's tree has a node_modules of its own",
      ],
      // A lockfile of the AI's own, that no one had the factory write.
      [
        { tree: { ...repo(), "bun.lock": lockOf("3.0.0") } },
        "the lockfile of a check's tree is not the factory's own",
      ],
      [{ tree: repo("3.0.0") }, "the lockfile of a check's tree is not the factory's own"],
      // No port of the check's says that it failed.
      [
        { tree: { ...repo(), "bunfig.toml": "" }, ports: { "0": "pass" } },
        "a check's dependencies cannot be installed, and it has no port for that",
      ],
      [
        { base: { ...repo(), "yarn.lock": "" } },
        "the dependencies of this repository cannot be installed here",
      ],
      [
        { base: { ...repo(), "bun.lock": "{}" } },
        "the lockfile of a check's tree cannot be installed from",
      ],
    ];
    for (const [script, detail] of cases) {
      const out = await run(script);
      expect(out.boxes, detail).toEqual([]);
      expect(defectOf(out).detail).toBe(detail);
    }
  });

  it("fails the check of a tree whose change cannot be installed, and says why in its report", async () => {
    const out = await run({
      tree: {
        ...repo(),
        "bunfig.toml": '[install.cache]\ndir = "./fake"\n',
        "node_modules/x.js": "",
      },
    });
    expect(out.boxes).toEqual([]);
    const outcome = Result.getOrThrow(out.outcome);
    expect(outcome).toMatchObject({ _tag: "exited", port: "fail" });
    expect(neverStarted(outcome)).toBe(true);
    const said = readFileSync(fileURLToPath(outcome.report!.uri), "utf8");
    expect(said).toMatch(/^This check did not run: [^\n]+\n- bunfig\.toml changed\n\nTo add, /);
  });

  it("installs nothing for a repository without dependencies", async () => {
    const out = await run({ base: { "a.js": "" }, command: ["node", "a.js"] });
    expect(kinds(out)).toEqual(["check"]);
    expect(boxOf(out, "check").spec.env["HOME"]).toBe("/tmp");
  });

  it("refuses commands that go by a name in package.json, before anything is fetched", async () => {
    for (const command of [
      ["node", VP, "run", "test"],
      ["bun", "run", "test"],
      ["bun", "test", "--reporter=dots"],
    ]) {
      const out = await run({ command });
      expect(out.boxes).toEqual([]);
      expect(defectOf(out).reason).toMatch(/^check 'unit': /);
    }
    const file = await run({ command: ["bun", "./scripts/a.mjs"] });
    expect(boxOf(file, "check").spec.argv).toEqual([BUN, "./scripts/a.mjs"]);
  });

  it("has bun run its own tests with the bun that installs, and counts what passed", async () => {
    // As `fcktory do` has it: no command of the toolchain's is named so.
    const toolchain = { commands: { node: NODE }, path: [dirname(NODE)], mounts: [TOOLS] };
    const command = ["bun", "test", "src", "-t", "x"];
    const out = await run({ command, options: { toolchain } });
    expect(kinds(out)).toEqual(["fetch", "install", "check"]);
    const { argv, mounts } = boxOf(out, "check").spec;
    expect(argv).toEqual([
      BUN,
      "test",
      "--reporter=junit",
      expect.stringMatching(/^--reporter-outfile=\/.*\/junit\.xml$/),
      "src",
      "-t",
      "x",
    ]);
    const file = argv[3]!.slice("--reporter-outfile=".length);
    expect(mounts).toContainEqual({ host: file, box: file, mode: "rw" });
    expect(Result.getOrThrow(out.outcome)).toMatchObject({ _tag: "exited", port: "pass" });

    for (const report of ["", JUNIT(0), JUNIT(3, 3)]) {
      const none = await run({ command, options: { toolchain }, report });
      expect(Result.getOrThrow(none.outcome)).toMatchObject({
        _tag: "failed",
        failure: "check_inconclusive",
      });
    }
    // The key of a proof is as it was: the bun is in that of the dependencies.
    const plain = await run({ command: ["node", "a.js"], options: { toolchain } });
    expect(out.fingerprint).toEqual(plain.fingerprint);
  });

  it("counts for a bun of the same bytes, wherever it is, and for no other", async () => {
    const at = (path: string, bytes: string) => {
      mkdirSync(dirname(path));
      writeFileSync(path, bytes);
      chmodSync(path, 0o755);
      return { commands: { node: NODE, bun: path }, path: [dirname(NODE)], mounts: [TOOLS] };
    };
    const script = { command: ["bun", "test"], report: JUNIT(3, 3) };
    const same = await run({
      ...script,
      options: { toolchain: at(join(TOOLS, "same", "bun"), "bun's bytes") },
    });
    expect(Result.getOrThrow(same.outcome)).toMatchObject({ failure: "check_inconclusive" });
    const other = await run({
      ...script,
      options: { toolchain: at(join(TOOLS, "other", "bun"), "another's bytes") },
    });
    expect(boxOf(other, "check").spec.argv).toEqual([join(TOOLS, "other", "bun"), "test"]);
    expect(Result.getOrThrow(other.outcome)).toMatchObject({ port: "pass" });
  });

  it("runs no bun that was changed while the packages came", async () => {
    const toolchain = { commands: { node: NODE }, path: [dirname(NODE)], mounts: [TOOLS] };
    const out = await run({
      command: ["bun", "test"],
      options: { toolchain },
      fetch: { meanwhile: () => writeFileSync(BUN, "a newer bun's") },
    }).finally(() => writeFileSync(BUN, "bun's bytes"));
    expect(kinds(out)).toEqual(["fetch", "install"]);
    expect(defectOf(out).reason).toMatch(/^check 'unit': .* neither the driver's node nor/);
  });

  it("knows no bun where the packages are not installed by one", async () => {
    const toolchain = { commands: { node: NODE }, path: [dirname(NODE)], mounts: [TOOLS] };
    const out = await run({
      command: ["bun", "test"],
      base: { "a.js": "" },
      options: { toolchain, dependencies: undefined as never },
    });
    expect(out.boxes).toEqual([]);
    expect(defectOf(out).reason).toBe("check 'unit': the toolchain has no command 'bun'");
  });

  it("is not built with a bun that is a link or outside the mounts, nor with a lockfile too", async () => {
    const store = join(world, "deps");
    for (const [options, why] of [
      [{ dependencies: { bun: NODE, store } }, /^dependencies: bun is no executable file/],
      [{ lockfile: BUN }, /takes no lockfile of the host's$/],
    ] as const) {
      expect(defectOf(await run({ options })).reason).toMatch(why);
    }
    expect(defectOf(await run({ version: "bun, of a kind" })).reason).toBe(
      "the box's bun: its probe printed no version",
    );
  });
});

describe("the bun a plan was made with", () => {
  it("is the one that installs, or nothing is", async () => {
    const dependencies = { bun: BUN, store: join(world, "deps") };
    const planned = (version: string) =>
      run({ options: { dependencies: { ...dependencies, version } } });
    expect(kinds(await planned("1.4.4"))).toContain("check");
    const other = await planned("1.5.0");
    expect(kinds(other)).toEqual([]);
    expect(defectOf(other).reason).toMatch(/1\.4\.4.*1\.5\.0|1\.5\.0.*1\.4\.4/);
  });
});

describe("a change to package.json by an AI", () => {
  const tree = { ...repo("^3.0.0"), "bun.lock": "the AI's own" };
  const lock = lockOf("3.0.0").replace('"is-odd":"3.0.0"', '"is-odd":"^3.0.0"');
  const dates = '{"is-odd":{"3.0.0":"2018-05-30T18:00:55.554Z"}}';

  it("has its lockfile written by bun from the base's, and is checked by that", async () => {
    const out = await run({ tree, settles: { lock, dates } });
    expect(kinds(out)).toEqual(["resolve", "dates", "fetch", "install", "check"]);
    expect(Result.getOrThrow(out.outcome)).toMatchObject({ port: "pass" });
    expect(out.lock).toBe(lock);
    const { spec, files } = boxOf(out, "resolve");
    expect(files).toBe(
      "bun.lock bunfig.toml package.json packages packages/a packages/a/package.json",
    );
    expect(spec.argv).toEqual([
      BUN,
      "install",
      "--lockfile-only",
      "--ignore-scripts",
      "--no-progress",
      "--no-env-file",
      "--cache-dir",
      spec.env["BUN_INSTALL_CACHE_DIR"],
    ]);
    expect(spec.network).toEqual({ kind: "proxy", allowHosts: ["registry.npmjs.org"] });
    const staging = dirname(spec.cwd);
    expect(spec.mounts.filter(({ mode }) => mode === "rw").map(({ host }) => host)).toEqual([
      staging,
    ]);
    // The dates are asked for where no bunfig.toml of the repository's is read.
    expect(boxOf(out, "dates").spec.cwd).toBe(join(staging, "home"));
    expect(existsSync(staging)).toBe(false);
    const packages = [
      {
        name: "is-odd",
        kind: "changed",
        from: ["3.0.1"],
        to: ["3.0.0"],
        published: { "3.0.0": "2018-05-30T18:00:55.554Z" },
      },
    ];
    const asked = [
      { path: "package.json", field: "dependencies", name: "is-odd", from: "3.0.1", to: "^3.0.0" },
    ];
    expect(out.news).toEqual({ kind: "changed", changes: { packages, asked } });
  });

  it("is resolved once: the same package.json gets the same lockfile ever after", async () => {
    await run({ tree, settles: { lock, dates } });
    const again = await run({ tree, settles: { lock: "another" } });
    expect(kinds(again)).toEqual(["install", "check"]);
    expect(again.lock).toBe(lock);
  });

  it("goes back with the reason where bun cannot resolve it, and is asked anew the next time", async () => {
    const says = "error: GET https://registry.npmjs.org/is-odd - 404\n";
    const out = await run({ tree, settles: { code: 1, says } });
    expect(kinds(out)).toEqual(["resolve"]);
    expect(out.lock).toBe(lockOf("3.0.1"));
    const outcome = Result.getOrThrow(out.outcome);
    expect(outcome).toMatchObject({ _tag: "exited", port: "fail" });
    expect(readFileSync(fileURLToPath(outcome.report!.uri), "utf8")).toContain(
      "- is-odd is not in the public npm registry\n",
    );
    expect(out.news).toEqual({
      kind: "unsettled",
      reasons: ["is-odd is not in the public npm registry"],
    });
    expect(kinds(await run({ tree, settles: { lock, dates } }))).toContain("check");
  });

  it("goes back where what it brings is none the factory installs", async () => {
    const poisoned = lock.replace('"is-odd@3.0.0",""', '"is-odd@3.0.0","https://x.example/a.tgz"');
    const out = await run({ tree, settles: { lock: poisoned } });
    expect(out.lock).toBe(lockOf("3.0.1"));
    expect(
      readFileSync(fileURLToPath(Result.getOrThrow(out.outcome).report!.uri), "utf8"),
    ).toContain('package "is-odd" names an address of its own');
  });

  it("is no fault of the AI's where the registry cannot be had, after a second try", async () => {
    const says = "error: ConnectionRefused downloading package manifest is-odd\n";
    const out = await run({ tree, settles: { code: 1, says } });
    expect(kinds(out)).toEqual(["resolve", "resolve"]);
    expect(defectOf(out).detail).toBe(
      "the lockfile of a change to the dependencies could not be written",
    );
  });

  it("loses what the AI made of the lockfile alone, and asks no one", async () => {
    const out = await run({ tree: { ...repo(), "bun.lock": "the AI's own" }, settles: {} });
    expect(kinds(out)).toEqual(["fetch", "install", "check"]);
    expect(out.lock).toBe(lockOf("3.0.1"));
    expect(out.news).toEqual({ kind: "none" });
  });

  it("is sealed without a lockfile once nothing is asked for, and checked so (#52, Sol B1)", async () => {
    const base = {
      "package.json": '{"name":"r","dependencies":{"is-odd":"3.0.1"}}',
      "bun.lock": JSON.stringify({
        lockfileVersion: 2,
        configVersion: 1,
        workspaces: { "": { name: "r", dependencies: { "is-odd": "3.0.1" } } },
        packages: { "is-odd": ["is-odd@3.0.1", "", {}, `sha512-${"A".repeat(86)}==`] },
      }),
    };
    const none = { "package.json": '{"name":"r","dependencies":{}}', "bun.lock": "the AI's own" };
    const command = ["node", "a.js"];
    const out = await run({ base, tree: none, settles: { lock: null }, command });
    expect(Result.getOrThrow(out.outcome)).toMatchObject({ port: "pass" });
    expect(kinds(out)).toEqual(["resolve", "check"]);
    expect(out.lock).toBeUndefined();
    const packages = [{ name: "is-odd", kind: "removed", from: ["3.0.1"], published: {} }];
    const asked = [{ path: "package.json", field: "dependencies", name: "is-odd", from: "3.0.1" }];
    expect(out.news).toEqual({ kind: "changed", changes: { packages, asked } });
    // The lockfile of the AI's own is still none of the factory's.
    expect(defectOf(await run({ base, tree: none, command })).detail).toBe(
      "the lockfile of a check's tree is not the factory's own",
    );
  });

  it("is the factory's fault where a lockfile is missing that something asks for", async () => {
    const out = await run({ tree, settles: { lock: null } });
    expect(kinds(out)).toEqual(["resolve", "resolve"]);
    expect(defectOf(out).detail).toBe(
      "the lockfile of a change to the dependencies could not be written",
    );
  });

  it("is the factory's fault where bun was stopped, whatever it had printed", async () => {
    const says = "error: GET https://registry.npmjs.org/is-odd - 404\n";
    for (const reason of ["timeout", "oom"] as const) {
      const out = await run({ tree, settles: { code: 1, says, reason } });
      expect(kinds(out), reason).toEqual(["resolve", "resolve"]);
      expect(defectOf(out).detail).toBe(
        "the lockfile of a change to the dependencies could not be written",
      );
    }
  });

  it("is told of for the tree the factory gave that lockfile alone (#52, Sol N2)", async () => {
    const newsOf = async (given: Record<string, string>) => (await run({ tree: given })).news;
    // No one had it written yet.
    const wants = { ...tree, "bun.lock": lockOf("3.0.1") };
    const lacks = ["the factory wrote no bun.lock for the change of is-odd"];
    expect(await newsOf(wants)).toEqual({ kind: "unsettled", reasons: lacks });
    await run({ tree, settles: { lock, dates } });
    expect(await newsOf(wants)).toEqual({ kind: "unsettled", reasons: lacks });
    expect(await newsOf({ ...repo(), "bun.lock": "the AI's own" })).toEqual({ kind: "unknown" });
    expect(await newsOf(tree)).toEqual({ kind: "unknown" });
    expect(await newsOf({ ...tree, "bun.lock": lock })).toMatchObject({
      kind: "changed",
      changes: { packages: [{ name: "is-odd", kind: "changed" }] },
    });
  });
});

describe("the stores past those kept", () => {
  it("go, the longest unused first, but never one in use", async () => {
    await run({ keep: 1 });
    const [first] = stores();
    await run({ base: repo("3.0.0"), keep: 1 });
    expect(stores()).toHaveLength(1);
    expect(stores()).not.toContain(first);
    const [second] = stores();
    // Another process, alive, is at a check with the second.
    const db = new DatabaseSync(join(world, "deps", "uses.db"));
    db.prepare("INSERT INTO uses VALUES (?, ?, ?)").run(
      "/elsewhere/check-1",
      second!,
      process.ppid,
    );
    await run({ keep: 1 });
    expect(stores()).toHaveLength(2);
    db.prepare("DELETE FROM uses").run();
    db.close();
    await run({ base: repo("2.0.0"), keep: 1 });
    expect(stores()).toHaveLength(1);
  });

  it("go with what a process that died left: half a fetch, and the work tree of its check", async () => {
    await run();
    const dead = spawnSync(NODE, ["-e", ""]).pid;
    const half = join(world, "deps", `staging-${dead}-abc123`);
    const [work, home, observed, trash] = ["check", "home", "observe", "trash"].map((what) =>
      join(world, "checks", `${what}-${dead}-${"a".repeat(16)}`),
    ) as [string, string, string, string];
    const other = join(world, "checks", "not-the-runner's");
    for (const dir of [half, work, home, observed, trash, other]) {
      mkdirSync(join(dir, "x"), { recursive: true });
      writeFileSync(join(dir, "x", "y"), "");
    }
    chmodSync(join(half, "x"), 0o500);
    const mine = join(world, "deps", `staging-${process.pid}-abc123`);
    mkdirSync(mine);
    const db = new DatabaseSync(join(world, "deps", "uses.db"));
    db.prepare("INSERT INTO uses VALUES (?, ?, ?)").run(work, stores()[0]!, dead);
    await run();
    expect(db.prepare("SELECT dir FROM uses").all()).toEqual([]);
    db.close();
    // Those without a record of use too (#52, Sol N2).
    for (const dir of [half, work, home, observed, trash]) expect(existsSync(dir), dir).toBe(false);
    for (const dir of [other, mine]) expect(existsSync(dir), dir).toBe(true);
    expect(
      JSON.parse(readFileSync(join(world, "deps", stores()[0]!, "complete.json"), "utf8")),
    ).toMatchObject({
      key: stores()[0],
      version: "1.4.4",
    });
  });
});
