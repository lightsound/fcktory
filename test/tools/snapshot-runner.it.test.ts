import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import { drive } from "../../src/engine/drive.ts";
import {
  AiExecutor,
  BrokerHost,
  GateDesk,
  MapSource,
  Secrets,
  Shipper,
  ToolRunner,
} from "../../src/engine/services.ts";
import { runnerEnv, startRun } from "../../src/engine/start.ts";
import { compileGraph, step } from "../../src/ir/dsl.ts";
import { linuxBwrapDriver } from "../../src/sandbox/linux/driver.ts";
import { asWorker } from "../../src/sandbox/linux/systemd-args.ts";
import { SandboxDriver } from "../../src/sandbox/types.ts";
import { bellsLayer, readRunEvents } from "../../src/store/events.ts";
import { layer as storeLayer } from "../../src/store/sql.ts";
import { depsDigestOf, toolchainDigestOf } from "../../src/tools/fingerprint.ts";
import { snapshotToolRunnerLayer } from "../../src/tools/snapshot-runner.ts";
import { EMPTY_TREE, TreeStore, treeStoreLayer } from "../../src/tree/store.ts";
import { openForReadingAs } from "../../src/tree/worker.ts";
import { withTempDb } from "../support/harness.ts";
import { acquireLinuxSandboxLock, LINUX_LOCK_WAIT_MS } from "../support/linux-it-lock.ts";

/**
 * The real ToolRunner (REPORT 3b-1) in the Lima VM: a toy repository's tree is checked out
 * and `node --test` runs on it in a Tool Box of another UID with no network.
 */
if (process.env.FCK_SANDBOX_IT === "linux") {
  const worker = "fck-worker";
  const uid = Number(execFileSync("id", ["-u", worker], { encoding: "utf8" }).trim());
  const root = mkdtempSync("/srv/fck/work/tools-it-");
  chmodSync(root, 0o2770);
  let releaseLinuxLock: (() => void) | undefined;
  beforeAll(async () => {
    releaseLinuxLock = await acquireLinuxSandboxLock();
  }, LINUX_LOCK_WAIT_MS);
  afterAll(() => {
    try {
      rmSync(root, { recursive: true, force: true });
    } finally {
      releaseLinuxLock?.();
    }
  });

  const trees = treeStoreLayer({
    gitDir: join(root, "trees.git"),
    scratch: join(root, "scratch"),
    groupWritable: true,
    openForReading: openForReadingAs(worker, (argv) => asWorker(worker, uid, argv)),
  });
  const driver = linuxBwrapDriver();

  /** The spike's toy repository: add() and its test, `add` as given. */
  const repo = (name: string, add: string, test: "run" | "none" | "skip" = "run") => {
    const dir = join(root, name);
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(join(dir, "math.js"), `exports.add = ${add};\n`);
    if (test !== "none") {
      writeFileSync(
        join(dir, "test/math.test.js"),
        [
          'const test = require("node:test");',
          'const assert = require("node:assert");',
          'const { add } = require("../math.js");',
          `test("adds", ${test === "skip" ? "{ skip: true }, " : ""}() => assert.strictEqual(add(2, 3), 5));`,
          "",
        ].join("\n"),
      );
    }
    return dir;
  };

  const tool = {
    kind: "tool" as const,
    id: "t",
    checkId: "unit",
    command: ["node", "--test"],
    checkSpecDigest: "d",
    label: "t",
    station: "lab_fast" as const,
    exitCodePortMap: { "0": "pass", "1": "fail" },
    covers: ["unit"],
    timeoutMs: 30_000,
    portJsonSchemas: {},
  };

  describe("SnapshotToolRunner in a real Tool Box", { timeout: 120_000 }, () => {
    it("passes a right tree, fails a wrong one, cannot judge one without tests", async () => {
      // The scratch is the box's group's before the runner is built (it measures its node there).
      mkdirSync(join(root, "checks"), { recursive: true });
      chmodSync(join(root, "checks"), 0o2770);
      const out = await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* TreeStore;
          const runner = yield* ToolRunner;
          const check = (name: string, add: string, test: "run" | "none" | "skip" = "run") =>
            Effect.gen(function* () {
              const treeSha = yield* store.snapshot(repo(name, add, test), EMPTY_TREE);
              return yield* runner.check({
                scope: [],
                nodeId: "t",
                node: tool as never,
                treeSha,
                baseTreeSha: EMPTY_TREE,
                state: undefined as never,
              } as never);
            });
          return {
            right: yield* check("right", "(a, b) => a + b"),
            wrong: yield* check("wrong", "(a, b) => a - b"),
            none: yield* check("none", "(a, b) => a + b", "none"),
            skipped: yield* check("skipped", "(a, b) => a - b", "skip"),
          };
        }).pipe(
          Effect.provide(
            Layer.unwrap(
              Effect.gen(function* () {
                const { boxTools } = yield* SandboxDriver;
                return snapshotToolRunnerLayer({
                  toolchain: {
                    commands: { node: boxTools.node },
                    path: [dirname(boxTools.node), "/usr/bin", "/bin"],
                  },
                  lockfile: null,
                  scratch: join(root, "checks"),
                  reports: join(root, "reports"),
                });
              }),
            ).pipe(Layer.provideMerge(Layer.merge(trees, driver))),
          ),
        ),
      );
      const reportOf = (o: { readonly report?: { readonly uri: string } }) =>
        readFileSync(fileURLToPath(o.report!.uri), "utf8");
      expect(out.right).toMatchObject({ _tag: "exited", port: "pass" });
      expect(reportOf(out.right as never)).toMatch(/^ℹ pass 1$/m);
      expect(out.wrong).toMatchObject({ _tag: "exited", port: "fail" });
      expect(reportOf(out.wrong as never)).toMatch(/^ℹ fail 1$/m);
      // No test, or only a skipped one, passed: the check cannot judge (its map has no
      // inconclusive port, so it fails as check_inconclusive).
      expect(out.none).toMatchObject({ _tag: "failed", failure: "check_inconclusive" });
      expect(out.skipped).toMatchObject({ _tag: "failed", failure: "check_inconclusive" });
      // The throwaway work trees are gone.
      expect(existsSync(join(root, "checks")) && readdirSync(join(root, "checks"))).toEqual([]);
    });

    it("fingerprints the box's real node, reuses a pass on the same toolchain, never on another (REPORT 3b-2, 3b-3)", async () => {
      const { boxTools } = await Effect.runPromise(
        Effect.gen(function* () {
          return yield* SandboxDriver;
        }).pipe(Effect.provide(driver)),
      );
      const lock1 = join(root, "lock-1.yaml");
      const lock2 = join(root, "lock-2.yaml");
      writeFileSync(lock1, "lockfileVersion: '9.0'\n");
      writeFileSync(lock2, "lockfileVersion: '9.1'\n");
      mkdirSync(join(root, "flow"), { recursive: true });
      chmodSync(join(root, "flow"), 0o2770);
      const toolchain = {
        commands: { node: boxTools.node },
        path: [dirname(boxTools.node), "/usr/bin", "/bin"],
      };
      const runnerOf = (lockfile: string, path = toolchain.path) =>
        Layer.fresh(
          snapshotToolRunnerLayer({
            toolchain: { ...toolchain, path },
            lockfile,
            scratch: join(root, "flow"),
            reports: join(root, "reports"),
          }).pipe(Layer.provide(Layer.merge(trees, driver))),
        );
      const others = Layer.mergeAll(
        Layer.succeed(AiExecutor, {
          run: () => Effect.die("not called"),
          seal: () => Effect.die("not called"),
        }),
        Layer.succeed(GateDesk, { present: () => Effect.die("not called") }),
        Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
        Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
        Layer.succeed(BrokerHost, { open: () => Effect.die("not called") }),
        Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
      );
      const graph = await Effect.runPromise(
        compileGraph(
          step({
            kind: "tool",
            id: tool.id,
            checkId: tool.checkId,
            command: ["node", "--test"],
            label: tool.label,
            station: tool.station,
            exitCodePortMap: tool.exitCodePortMap,
            covers: tool.covers,
            timeoutMs: tool.timeoutMs,
          }),
        ),
      );
      const base = await Effect.runPromise(
        Effect.gen(function* () {
          return yield* (yield* TreeStore).snapshot(
            repo("flow-repo", "(a, b) => a + b"),
            EMPTY_TREE,
          );
        }).pipe(Effect.provide(trees)),
      );
      // A real clock (not withStore's TestClock): the box's own waits must pass.
      const out = await withTempDb((filename) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const go = (runId: string, runner: ReturnType<typeof runnerOf>) =>
              Effect.gen(function* () {
                const env = yield* runnerEnv(base);
                yield* startRun({
                  runId,
                  graph,
                  cast: {},
                  policy: { visibility: "private" },
                  mode: "live",
                  env,
                });
                yield* drive(runId, "live");
                const log = yield* Effect.orDie(readRunEvents(runId, 0));
                const proof = log.find((e) => e.type === "proof.issued");
                return {
                  env,
                  last: log.at(-1)!.type,
                  seq: proof?.seq,
                  reusedFrom: (proof?.data as { reusedFrom?: unknown } | undefined)?.reusedFrom,
                  reported: log.some((e) => e.type === "artifact.created"),
                };
              }).pipe(Effect.provide(Layer.merge(runner, others)));
            return {
              one: yield* go("one", runnerOf(lock1)),
              two: yield* go("two", runnerOf(lock1)),
              deps: yield* go("deps", runnerOf(lock2)),
              table: yield* go(
                "table",
                runnerOf(lock1, ["/usr/bin", "/bin", dirname(boxTools.node)]),
              ),
            };
          }).pipe(Effect.provide(Layer.merge(storeLayer(filename), bellsLayer))),
        ),
      );
      // The digest names the node the box really runs: the same node, asked on this host.
      const measured = execFileSync(
        boxTools.node,
        [
          "-p",
          "JSON.stringify({version:process.version,arch:process.arch,platform:process.platform,versions:process.versions})",
        ],
        { encoding: "utf8" },
      ).trim();
      expect(out.one.env).toEqual({
        baseTreeSha: base,
        toolchainDigest: toolchainDigestOf({
          driver: `linux-bwrap ${process.arch}`,
          commands: { node: { path: boxTools.node, identity: `node ${measured}` } },
          path: toolchain.path,
          mounts: [],
        }),
        depsDigest: depsDigestOf(readFileSync(lock1)),
      });
      expect(out.one).toMatchObject({
        last: "run.completed",
        reusedFrom: undefined,
        reported: true,
      });
      // The second run on the same tree and toolchain is not checked again.
      expect(out.two).toMatchObject({
        last: "run.completed",
        reusedFrom: { runId: "one", seq: out.one.seq },
        reported: false,
      });
      // Another lockfile or another PATH: checked again in a box.
      for (const other of [out.deps, out.table]) {
        expect(other).toMatchObject({
          last: "run.completed",
          reusedFrom: undefined,
          reported: true,
        });
      }
    });
  });
} else {
  describe.skip("SnapshotToolRunner in a real Tool Box (set FCK_SANDBOX_IT=linux)", () => {
    it("runs in the Lima VM only", () => {});
  });
}
