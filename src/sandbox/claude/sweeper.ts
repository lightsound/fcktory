import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Clock, Duration, Effect, Layer, Result } from "effect";
import { Controller } from "../../engine/services.ts";
import { sweepableExecs } from "../../store/executions.ts";
import { liveControllers } from "../../store/lease.ts";
import { ReadSql } from "../../store/sql.ts";
import type { TreeError } from "../../tree/store.ts";
import { removeTreeSync, takeAway, takenOf } from "../remove-tree.ts";
import { SandboxDriver } from "../types.ts";
import { execKey } from "./args.ts";
import type { HomeFs } from "./ephemeral-home.ts";

/*
 * The leftovers' sweep (docs/design/m2-sandbox.md §11, 3a-5): the boxes of controllers
 * whose lease is gone (`driver.sweep`), then the work trees and HOMEs of executions that
 * neither run nor wait for their seal. At start, then every third of the lease. Only names
 * an execution's key could have (`x` and 24 hex digits) are ever removed, only for an
 * execution of this sweep's store (another store's may be running, review #3), and only
 * once it stayed finished for `settleMs`: the box of a live controller may still be ending
 * on it (its drain and kill), and nothing is removed under a running box (review #6). One
 * that cannot be removed stays for the next sweep and stops none of the rest.
 */

interface Options {
  readonly workRoot: string;
  readonly homeRoot: string;
  readonly homeFs: HomeFs;
  /** Gives a work tree the box's UID wrote back first (Linux: `openForReadingAs`). */
  readonly openWork?: (dir: string) => Effect.Effect<void, TreeError>;
  /**
   * How long a finished execution's leftovers are left alone first (default 60 s, past
   * any box's drain and kill grace on a live controller; that controller's own stop or,
   * once its lease is gone, the driver's sweep ends the box before).
   */
  readonly settleMs?: number;
  /** Where the broker sockets are (`<dir>/<key>.sock`); a finished one's is removed. */
  readonly brokerDir?: string;
}

interface Swept {
  /** The boxes the driver reclaimed. */
  readonly reclaimed: ReadonlyArray<string>;
  /** The keys whose work tree went. */
  readonly works: ReadonlyArray<string>;
  /** The keys whose HOME went. */
  readonly homes: ReadonlyArray<string>;
}

const KEY = /^x[0-9a-f]{24}$/;

const TAKEN = takenOf("").length;
const isTaken = (name: string) => name.endsWith(takenOf(""));

const listWorks = (root: string) =>
  Effect.sync(() => {
    try {
      return readdirSync(root);
    } catch {
      return [];
    }
  });

/** A leftover work tree, even what its box locked (chmod 000); fails if any of it is left. */
const removeWork = (options: Options, dir: string) =>
  Effect.gen(function* () {
    if (options.openWork !== undefined) yield* options.openWork(dir);
    yield* Effect.try(() =>
      // Given back by openWork, the tree is ours to remove (rm walks a tree deeper than
      // PATH_MAX, audit 3a-5 B2); else removeTreeSync unlocks it.
      options.openWork === undefined
        ? removeTreeSync(dir)
        : execFileSync("rm", ["-rf", "--", dir], { stdio: "ignore" }),
    );
    // A dangling symlink is left too (audit 3a-5 N4): lstat, not exists.
    if (lstatSync(dir, { throwIfNoEntry: false }) !== undefined) return yield* Effect.fail("left");
  });

/** Removes each leftover, `remove` failing alone; the keys that went, in order. */
const removeEach = (
  keys: ReadonlyArray<string>,
  remove: (key: string) => Effect.Effect<void, unknown>,
) =>
  Effect.map(
    Effect.forEach(keys, (key) =>
      Effect.match(remove(key), { onFailure: () => [], onSuccess: () => [key] }),
    ),
    (removed) => removed.flat(),
  );

/**
 * One sweep. `firstSeen` (by key, kept between sweeps) is when each leftover was first
 * seen finished; a leftover goes once it stayed so for `settleMs`.
 */
export const sweepLeftovers = (
  options: Options,
  firstSeen: Map<string, number> = new Map(),
): Effect.Effect<Swept, never, SandboxDriver | ReadSql> =>
  Effect.gen(function* () {
    const driver = yield* SandboxDriver;
    const store = yield* Effect.context<ReadSql>();
    // A store that cannot be read sweeps nothing: no box nor tree is judged without it.
    const live = liveControllers.pipe(Effect.provideContext(store), Effect.orDie);
    const reclaimed = yield* driver
      .sweep(live)
      .pipe(Effect.catchDefect(() => Effect.succeed([] as ReadonlyArray<string>)));
    // Listed before the store is read (as the driver's sweep, audit 3a-2 N2): a tree made
    // after the list is not in it; one listed whose execution runs is kept.
    const names = yield* listWorks(options.workRoot);
    const works = [
      ...new Set(names.map((name) => (isTaken(name) ? name.slice(0, -TAKEN) : name))),
    ].filter((name) => KEY.test(name));
    const homes = (yield* Effect.orElseSucceed(
      options.homeFs.list(options.homeRoot),
      () => [],
    )).filter((name) => KEY.test(name));
    const sockets =
      options.brokerDir === undefined
        ? []
        : (yield* listWorks(options.brokerDir)).flatMap((name) =>
            name.endsWith(".sock") && KEY.test(name.slice(0, -5)) ? [name.slice(0, -5)] : [],
          );
    const execs = yield* Effect.result(
      sweepableExecs.pipe(Effect.catchDefect((defect) => Effect.fail(defect))),
    );
    if (execs._tag === "Failure") return { reclaimed, works: [], homes: [] };
    // Audit 3a-5 B1: a box that may still run keeps its work and HOME, whatever the store
    // says; a driver that cannot tell which do keeps everything.
    const alive =
      driver.alive === undefined ? Result.succeed([]) : yield* Effect.result(driver.alive);
    if (Result.isFailure(alive)) return { reclaimed, works: [], homes: [] };
    const busy = new Set(alive.success);
    const done = new Set(execs.success.map(execKey).filter((key) => !busy.has(key)));
    const now = yield* Clock.currentTimeMillis;
    // A key whose box still runs starts to settle only once the box is gone.
    for (const key of firstSeen.keys()) if (!done.has(key)) firstSeen.delete(key);
    for (const key of new Set([...works, ...homes, ...sockets]))
      if (done.has(key) && !firstSeen.has(key)) firstSeen.set(key, now);
    const settled = (key: string) =>
      firstSeen.has(key) && now - firstSeen.get(key)! >= (options.settleMs ?? 60_000);
    const removedWorks = yield* removeEach(works.filter(settled), (key) =>
      Effect.gen(function* () {
        const work = join(options.workRoot, key);
        // Of a box that ended, but on a Mac perhaps not all its processes.
        if (!driver.capabilities.reclaimsDetached) yield* Effect.try(() => takeAway(work));
        for (const dir of [work, takenOf(work)])
          if (lstatSync(dir, { throwIfNoEntry: false }) !== undefined)
            yield* removeWork(options, dir);
      }),
    );
    const removedHomes = yield* removeEach(homes.filter(settled), (key) =>
      options.homeFs.remove(join(options.homeRoot, key)),
    );
    // An earlier process's broker socket of a finished execution (audit 3a-5 N4).
    const removedSockets = yield* removeEach(sockets.filter(settled), (key) =>
      Effect.try(() => rmSync(join(options.brokerDir!, `${key}.sock`), { force: true })),
    );
    const left = new Set([
      ...works.filter((key) => !removedWorks.includes(key)),
      ...homes.filter((key) => !removedHomes.includes(key)),
      ...sockets.filter((key) => !removedSockets.includes(key)),
    ]);
    for (const key of firstSeen.keys()) if (!left.has(key)) firstSeen.delete(key);
    return { reclaimed, works: removedWorks, homes: removedHomes };
  });

/**
 * Sweeps once before the layer is built (a restart's leftovers), then every third of the
 * Controller's lease until its scope closes.
 */
export const sweeperLayer = (options: Options) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const { leaseMs } = yield* Controller;
      const firstSeen = new Map<string, number>();
      // A lease drive would refuse (not positive) never makes the sweep spin (review #12).
      const every = Number.isFinite(leaseMs) && leaseMs > 0 ? leaseMs / 3 : 10_000;
      yield* sweepLeftovers(options, firstSeen);
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.andThen(Effect.sleep(Duration.millis(every)), sweepLeftovers(options, firstSeen)),
        ),
      );
    }),
  );
