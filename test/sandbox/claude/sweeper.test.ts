import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  writeFileSync,
  readdirSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import { Controller } from "../../../src/engine/services.ts";
import { execKey } from "../../../src/sandbox/claude/args.ts";
import { type HomeFs, localHomeFs } from "../../../src/sandbox/claude/ephemeral-home.ts";
import { sweepLeftovers, sweeperLayer } from "../../../src/sandbox/claude/sweeper.ts";
import { removeTreeSync } from "../../../src/sandbox/remove-tree.ts";
import { SandboxDriver, SandboxError } from "../../../src/sandbox/types.ts";
import { append, bellsLayer } from "../../../src/store/events.ts";
import { openExecution, rejectSubmission, seal } from "../../../src/store/executions.ts";
import { acquireDriveLease } from "../../../src/store/lease.ts";
import { layer as sqlLayer } from "../../../src/store/sql.ts";
import { created } from "../../support/created.ts";

/*
 * The leftovers' sweep (3a-5, docs/design/m2-sandbox.md §11): the driver's sweep of the
 * boxes of dead controllers, then the work trees and HOMEs of executions that no longer
 * run nor wait for their seal.
 */

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    // A test locks a directory; removeTreeSync gives it back before it goes.
    removeTreeSync(root);
  }
});

const SCHEMA = { type: "object", properties: {}, additionalProperties: true };

const fakeDriver = (
  seen: Array<ReadonlyArray<string>>,
  alive?: Effect.Effect<ReadonlyArray<string>, SandboxError>,
) =>
  Layer.succeed(SandboxDriver, {
    name: "linux-bwrap",
    capabilities: {} as never,
    boxTools: { node: "/n", mcpBridge: "/b" },
    open: () => Effect.die("no box here"),
    sweep: (live) =>
      Effect.map(live, (controllers) => {
        seen.push(controllers);
        return ["fck-box-old"];
      }),
    ...(alive === undefined ? {} : { alive }),
  } as SandboxDriver["Service"]);

/**
 * Executions `live` (running), `sealing`, `failed` (schema_unmet) in run-1; `cancelled`
 * sealing in run-2, which was cancelled (its row stays sealing, review #2, #8); `gone` in
 * no store this sweep reads (another store's, review #3).
 */
const execs = {
  live: "run-1:x1:live",
  sealing: "run-1:x1:sealing",
  failed: "run-1:x1:failed",
  cancelled: "run-2:x1:cancelled",
  gone: "run-0:x1:gone",
} as const;

const setUp = () =>
  Effect.gen(function* () {
    const claims = Object.entries(execs)
      .filter(([name]) => name !== "gone" && name !== "cancelled")
      .flatMap(([nodeId, execId]) => [
        { type: "node.queued" as const, scope: [], nodeId, execId, attempt: 1, data: {} },
        { type: "node.started" as const, scope: [], nodeId, execId, attempt: 1, data: {} },
      ]);
    yield* append("run-1", [created(), { type: "run.started", scope: [], data: {} }, ...claims]);
    yield* append("run-2", [
      created(),
      { type: "run.started", scope: [], data: {} },
      {
        type: "node.queued",
        scope: [],
        nodeId: "cancelled",
        execId: execs.cancelled,
        attempt: 1,
        data: {},
      },
      {
        type: "node.started",
        scope: [],
        nodeId: "cancelled",
        execId: execs.cancelled,
        attempt: 1,
        data: {},
      },
    ]);
    for (const [nodeId, execId] of Object.entries(execs)) {
      if (nodeId === "gone") continue;
      yield* openExecution({
        execId,
        runId: nodeId === "cancelled" ? "run-2" : "run-1",
        nodeId,
        scope: [],
        ports: { done: SCHEMA },
        maxSchemaFailures: 1,
        expiresAt: Date.now() + 600_000,
      });
    }
    yield* seal(execs.sealing, "done", {});
    yield* seal(execs.cancelled, "done", {});
    yield* append("run-2", [{ type: "run.cancelled", scope: [], data: {} }]);
    yield* rejectSubmission(execs.failed, ["no"]);
    yield* acquireDriveLease("run-1", "ctl-a", 60_000);
  });

const layout = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fck-sweep-")));
  roots.push(root);
  const workRoot = join(root, "work");
  const homeRoot = join(root, "homes");
  for (const dir of [workRoot, homeRoot]) {
    mkdirSync(dir);
    for (const execId of Object.values(execs)) {
      mkdirSync(join(dir, execKey(execId)));
      writeFileSync(join(dir, execKey(execId), "f.txt"), "f\n");
    }
    // Not a work tree of ours: never touched.
    mkdirSync(join(dir, "it-exec-keep"));
  }
  // A box locked part of a finished work tree (chmod 000 under 500).
  const locked = join(workRoot, execKey(execs.failed), "d");
  mkdirSync(join(locked, "e"), { recursive: true });
  chmodSync(join(locked, "e"), 0o000);
  chmodSync(locked, 0o500);
  return { root, workRoot, homeRoot };
};

const storeLayer = (root: string) =>
  Layer.merge(sqlLayer(join(root, "factory.db"), "linux"), bellsLayer);

describe("sweepLeftovers", () => {
  it("sweeps the boxes, then removes the trees and HOMEs of executions done with them", async () => {
    const { root, workRoot, homeRoot } = layout();
    const seen: Array<ReadonlyArray<string>> = [];
    const report = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setUp();
        return yield* sweepLeftovers({ workRoot, homeRoot, homeFs: localHomeFs, settleMs: 0 });
      }).pipe(Effect.provide(Layer.merge(fakeDriver(seen), storeLayer(root)))),
    );
    expect(seen).toEqual([["ctl-a"]]);
    expect(report.reclaimed).toEqual(["fck-box-old"]);
    const done = [execKey(execs.failed), execKey(execs.cancelled)].sort();
    expect([...report.works].sort()).toEqual(done);
    expect([...report.homes].sort()).toEqual(done);
    for (const dir of [workRoot, homeRoot]) {
      expect(existsSync(join(dir, execKey(execs.live)))).toBe(true);
      expect(existsSync(join(dir, execKey(execs.sealing)))).toBe(true);
      expect(existsSync(join(dir, execKey(execs.failed)))).toBe(false);
      // Its run ended while it was sealing: nothing will seal it now.
      expect(existsSync(join(dir, execKey(execs.cancelled)))).toBe(false);
      // Not this store's: perhaps another store's running box.
      expect(existsSync(join(dir, execKey(execs.gone)))).toBe(true);
      expect(existsSync(join(dir, "it-exec-keep"))).toBe(true);
    }
  });

  it("removes a work tree that was moved to be taken, as the others (stage 6 ②)", async () => {
    const { root, workRoot, homeRoot } = layout();
    for (const id of [execs.failed, execs.sealing]) {
      const work = join(workRoot, execKey(id));
      renameSync(work, `${work}.taken`);
    }
    mkdirSync(join(workRoot, "other.taken"));
    const report = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setUp();
        return yield* sweepLeftovers({ workRoot, homeRoot, homeFs: localHomeFs, settleMs: 0 });
      }).pipe(Effect.provide(Layer.merge(fakeDriver([]), storeLayer(root)))),
    );
    expect([...report.works].sort()).toEqual(
      [execKey(execs.failed), execKey(execs.cancelled)].sort(),
    );
    expect(
      readdirSync(workRoot)
        .filter((name) => name.endsWith(".taken"))
        .toSorted(),
    ).toEqual(["other.taken", `${execKey(execs.sealing)}.taken`].toSorted());
  });

  it("never removes what a box the driver says is alive still uses, settled or not (audit 3a-5 B1)", async () => {
    const { root, workRoot, homeRoot } = layout();
    // schema_unmet ended the execution in the store, but its box is still being stopped.
    const alive = Effect.succeed([execKey(execs.failed)]);
    const report = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setUp();
        return yield* sweepLeftovers({ workRoot, homeRoot, homeFs: localHomeFs, settleMs: 0 });
      }).pipe(Effect.provide(Layer.merge(fakeDriver([], alive), storeLayer(root)))),
    );
    expect(report.works).toEqual([execKey(execs.cancelled)]);
    expect(report.homes).toEqual([execKey(execs.cancelled)]);
    expect(existsSync(join(workRoot, execKey(execs.failed)))).toBe(true);
    expect(existsSync(join(homeRoot, execKey(execs.failed)))).toBe(true);
  });

  it("removes nothing when the driver cannot say which boxes are alive (audit 3a-5 B1)", async () => {
    const { root, workRoot, homeRoot } = layout();
    const alive = Effect.fail(new SandboxError({ kind: "ReclaimFailed", message: "no list" }));
    const report = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setUp();
        return yield* sweepLeftovers({ workRoot, homeRoot, homeFs: localHomeFs, settleMs: 0 });
      }).pipe(Effect.provide(Layer.merge(fakeDriver([], alive), storeLayer(root)))),
    );
    expect(report).toEqual({ reclaimed: ["fck-box-old"], works: [], homes: [] });
  });

  it("removes a finished execution's broker socket an earlier process left (audit 3a-5 N4)", async () => {
    const { root, workRoot, homeRoot } = layout();
    const brokerDir = join(root, "brokers");
    mkdirSync(brokerDir);
    for (const execId of [execs.live, execs.cancelled])
      writeFileSync(join(brokerDir, `${execKey(execId)}.sock`), "");
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* setUp();
        return yield* sweepLeftovers({
          workRoot,
          homeRoot,
          homeFs: localHomeFs,
          settleMs: 0,
          brokerDir,
        });
      }).pipe(Effect.provide(Layer.merge(fakeDriver([]), storeLayer(root)))),
    );
    expect(existsSync(join(brokerDir, `${execKey(execs.live)}.sock`))).toBe(true);
    expect(existsSync(join(brokerDir, `${execKey(execs.cancelled)}.sock`))).toBe(false);
  });

  it("goes on past one that cannot be removed, and reports only what went", async () => {
    const { root, workRoot, homeRoot } = layout();
    const stuck = join(homeRoot, execKey(execs.failed));
    const homeFs: HomeFs = {
      ...localHomeFs,
      remove: (path) =>
        path === stuck
          ? Effect.fail(new SandboxError({ kind: "LaunchFailed", message: "stuck" }))
          : localHomeFs.remove(path),
    };
    const report = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setUp();
        return yield* sweepLeftovers({ workRoot, homeRoot, homeFs, settleMs: 0 });
      }).pipe(Effect.provide(Layer.merge(fakeDriver([]), storeLayer(root)))),
    );
    expect(report.homes).toEqual([execKey(execs.cancelled)]);
    expect(existsSync(stuck)).toBe(true);
    expect(existsSync(join(homeRoot, execKey(execs.cancelled)))).toBe(false);
  });

  it("removes a finished execution's tree only once it stayed finished for settleMs (review #6)", async () => {
    const { root, workRoot, homeRoot } = layout();
    const firstSeen = new Map<string, number>();
    const sweep = sweepLeftovers(
      { workRoot, homeRoot, homeFs: localHomeFs, settleMs: 200 },
      firstSeen,
    );
    const reports = await Effect.runPromise(
      Effect.gen(function* () {
        yield* setUp();
        const first = yield* sweep;
        const soon = yield* sweep;
        yield* Effect.sleep(250);
        const later = yield* sweep;
        return { first, soon, later };
      }).pipe(Effect.provide(Layer.merge(fakeDriver([]), storeLayer(root)))),
    );
    // A box of a live controller may still be ending: its tree is left alone at first.
    expect(reports.first.works).toEqual([]);
    expect(reports.soon.works).toEqual([]);
    expect([...reports.later.works].sort()).toEqual(
      [execKey(execs.failed), execKey(execs.cancelled)].sort(),
    );
    expect(firstSeen.size).toBe(0);
  });

  it("does nothing to the trees when the roots do not exist yet", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "fck-sweep-")));
    roots.push(root);
    const report = await Effect.runPromise(
      sweepLeftovers({
        workRoot: join(root, "none"),
        homeRoot: join(root, "none-either"),
        homeFs: localHomeFs,
        settleMs: 0,
      }).pipe(Effect.provide(Layer.merge(fakeDriver([]), storeLayer(root)))),
    );
    expect(report).toEqual({ reclaimed: ["fck-box-old"], works: [], homes: [] });
  });
});

describe("sweeperLayer", () => {
  it("sweeps at start, then every third of the lease, until its scope closes", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "fck-sweep-")));
    roots.push(root);
    const seen: Array<ReadonlyArray<string>> = [];
    const layer = sweeperLayer({
      workRoot: join(root, "work"),
      homeRoot: join(root, "homes"),
      homeFs: localHomeFs,
      settleMs: 0,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          fakeDriver(seen),
          storeLayer(root),
          Layer.succeed(Controller, { id: "ctl-a", leaseMs: 300 }),
        ),
      ),
    );
    const atStart = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(layer);
          const first = seen.length;
          yield* Effect.sleep(450);
          return first;
        }),
      ),
    );
    // The first sweep is done before the layer is built.
    expect(atStart).toBe(1);
    const whileOpen = seen.length;
    expect(whileOpen).toBeGreaterThanOrEqual(3);
    expect(whileOpen).toBeLessThanOrEqual(6);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(seen.length).toBe(whileOpen);
  });
});
