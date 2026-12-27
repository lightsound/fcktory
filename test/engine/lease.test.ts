import { describe, expect, it } from "@effect/vitest";
import { Cause, Clock, Effect, Exit, Layer, Option, Result } from "effect";
import { TestClock } from "effect/testing";
import { drive } from "../../src/engine/drive.ts";
import {
  AiExecutor,
  BrokerHost,
  Controller,
  GateDesk,
  MapSource,
  Secrets,
  Shipper,
  ToolRunner,
} from "../../src/engine/services.ts";
import { startRun } from "../../src/engine/start.ts";
import type { LeaseLate } from "../../src/engine/services.ts";
import { compileGraph, seq, step } from "../../src/ir/dsl.ts";
import type { Flow } from "../../src/ir/types.ts";
import type { DurableEvent } from "../../src/schema/types.ts";
import { append, bellsLayer, readRunEvents } from "../../src/store/events.ts";
import { openExecution, seal } from "../../src/store/executions.ts";
import {
  acquireDriveLease,
  DriveFence,
  liveControllers,
  releaseDriveLease,
  renewDriveLease,
} from "../../src/store/lease.ts";
import type { Bells } from "../../src/store/events.ts";
import { type ReadSql, ReadSql as ReadSqlTag, WriteSql } from "../../src/store/sql.ts";
import { ENV } from "../support/hand-log.ts";
import { instrument, withStore } from "../support/harness.ts";
import { customAi, customTool, NON_ANTHROPIC_CAST, STRICT_OBJ } from "../support/sim-plans.ts";

/*
 * The run's drive lease (docs/design/m2-contract.md §13; spike REPORT 4-1, 4-4): one control
 * process drives a run at a time, the next takes over once the lease expires, and the store
 * refuses the appends of a holder whose lease another took (fencing), so an old holder that
 * comes back neither claims a move nor ends the run.
 */

type Store = WriteSql | ReadSql | Bells;
const TTL = 30_000;
const tag = (r: Result.Result<unknown, unknown>) =>
  Result.isFailure(r) ? (r.failure as { _tag: string })._tag : "ok";

/** A run of two checks, driven with `check` as the tool runner and `id` as the controller. */
const setUpWith = (flow: Flow, runId = "r") =>
  Effect.gen(function* () {
    const graph = yield* Effect.orDie(compileGraph(flow));
    yield* startRun({
      runId,
      graph,
      cast: NON_ANTHROPIC_CAST,
      policy: { visibility: "private" },
      mode: "simulate",
      env: ENV,
    });
  });
const setUp = setUpWith(seq(step(customTool("a", "ca")), step(customTool("b", "cb"))));

const driveAs = (
  id: string,
  check: (checkId: string) => Effect.Effect<unknown, unknown, Store> = () => Effect.void,
  ai: AiExecutor["Service"] = {
    run: () => Effect.die("not called"),
    seal: () => Effect.die("not called"),
  },
  broker: BrokerHost["Service"] = { open: () => Effect.die("not called") },
  runId = "r",
  leaseMs = TTL,
  present: () => Effect.Effect<unknown, never, Store> = () => Effect.die("not called"),
  late?: (news: LeaseLate) => Effect.Effect<void>,
  after?: number,
) =>
  Effect.flatMap(Effect.context<Store>(), (store) =>
    drive(runId, "simulate").pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(Controller, {
            id,
            leaseMs,
            ...(late === undefined ? {} : { late }),
            ...(after === undefined ? {} : { after }),
          }),
          Layer.succeed(AiExecutor, ai),
          Layer.succeed(ToolRunner, {
            check: (req) =>
              check(req.node.checkId).pipe(
                Effect.provide(store),
                Effect.orDie,
                Effect.as({ _tag: "exited" as const, port: "pass" }),
              ),
            fingerprint: Effect.succeed({
              toolchainDigest: ENV.toolchainDigest,
              depsDigest: ENV.depsDigest,
            }),
          }),
          Layer.succeed(GateDesk, {
            present: () => present().pipe(Effect.provide(store), Effect.asVoid),
          }),
          Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
          Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
          Layer.succeed(BrokerHost, broker),
          Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
        ),
      ),
      Effect.result,
    ),
  );

const types = (log: ReadonlyArray<DurableEvent>) => log.map((e) => e.type);

describe("the run's drive lease (§13)", () => {
  it("refuses a second controller while the first holds the run, and writes nothing", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        yield* acquireDriveLease("r", "ctl-a", TTL);
        const second = yield* driveAs("ctl-b");
        expect(Result.isFailure(second) && second.failure).toMatchObject({ code: "lease_held" });
        return {
          second: Result.isFailure(second) ? second.failure.reason : "driven",
          log: types(yield* Effect.orDie(readRunEvents("r", 0))),
        };
      }),
    );
    expect(out).toEqual({
      second: "run 'r' is driven by controller 'ctl-a'",
      log: ["run.created", "run.started"],
    });
  });

  it("takes over a run whose holder died once its lease expires", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        yield* acquireDriveLease("r", "ctl-a", TTL);
        yield* TestClock.adjust(TTL + 1);
        const end = yield* driveAs("ctl-b");
        return Result.isSuccess(end) ? end.success.run.status : "refused";
      }),
    );
    expect(out).toBe("completed");
  });

  it("releases the lease when a drive ends, so the next controller needs no wait", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        const live: Array<ReadonlyArray<string>> = [];
        yield* driveAs("ctl-a", () =>
          Effect.flatMap(Effect.orDie(liveControllers), (ids) => Effect.sync(() => live.push(ids))),
        );
        const after = yield* Effect.orDie(liveControllers);
        const next = yield* Effect.result(acquireDriveLease("r", "ctl-b", TTL));
        return { live, after, next: Result.isSuccess(next) ? next.success.generation : 0 };
      }),
    );
    expect(out).toEqual({ live: [["ctl-a"], ["ctl-a"]], after: [], next: 2 });
  });

  it("stops a holder whose lease another took, without a claim or an end (4-4)", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        let takenAt = 0;
        const end = yield* driveAs("ctl-a", (checkId) =>
          checkId === "ca"
            ? Effect.uninterruptible(
                Effect.gen(function* () {
                  // ctl-a stalls past its lease (a sleep, a GC pause: its renewals stall too),
                  // and ctl-b takes the run.
                  takenAt = (yield* Effect.orDie(readRunEvents("r", 0))).length;
                  const sql = yield* WriteSql;
                  yield* Effect.orDie(sql`UPDATE drive_leases SET expires_at = 0`);
                  yield* acquireDriveLease("r", "ctl-b", TTL);
                }),
              )
            : Effect.void,
        );
        const log = yield* Effect.orDie(readRunEvents("r", 0));
        return {
          end: Result.isFailure(end) ? end.failure.reason : "driven",
          written: types(log.slice(takenAt)),
        };
      }),
    );
    expect(out).toEqual({
      end: "controller 'ctl-a' lost the lease of run 'r'",
      written: [],
    });
  });

  it("refuses at the store an append fenced with another generation", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        const first = yield* acquireDriveLease("r", "ctl-a", TTL);
        yield* releaseDriveLease("r", first.generation);
        const second = yield* acquireDriveLease("r", "ctl-b", TTL);
        const draft = { type: "node.queued" as const, scope: [], nodeId: "a", data: {} };
        const old = yield* Effect.result(
          append("r", [draft]).pipe(
            Effect.provideService(DriveFence, { runId: "r", generation: first.generation }),
          ),
        );
        const now = yield* Effect.result(
          append("r", [draft]).pipe(
            Effect.provideService(DriveFence, { runId: "r", generation: second.generation }),
          ),
        );
        return { old: tag(old), now: tag(now), generations: [first.generation, second.generation] };
      }),
    );
    expect(out).toEqual({ old: "LeaseLost", now: "ok", generations: [1, 2] });
  });
  it("refuses a second drive of the same controller while its first holds the run", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        yield* acquireDriveLease("r", "ctl-a", TTL);
        const second = yield* driveAs("ctl-a");
        return Result.isFailure(second) ? second.failure.reason : "driven";
      }),
    );
    expect(out).toBe("run 'r' is driven by controller 'ctl-a'");
  });

  it("renews the lease while a drive runs, and stops once it expired (audit B2)", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        const sql = yield* WriteSql;
        const seen: Array<number> = [];
        const first = yield* driveAs("ctl-a", (checkId) =>
          checkId === "ca"
            ? Effect.gen(function* () {
                // A part that runs past the lease's length: the renewals keep it.
                yield* TestClock.adjust(TTL);
                const [row] = yield* Effect.orDie(
                  sql<{ expiresAt: number }>`SELECT expires_at AS expiresAt FROM drive_leases`,
                );
                seen.push(row!.expiresAt);
              })
            : Effect.void,
        );
        yield* setUpWith(step(customTool("c", "cc")), "r2");
        const second = yield* driveAs(
          "ctl-a",
          () =>
            Effect.gen(function* () {
              // A sleep past the lease: the sweep may have taken the Boxes, so it stops.
              yield* Effect.orDie(sql`UPDATE drive_leases SET expires_at = 1`);
              yield* TestClock.adjust(TTL);
              return yield* Effect.never;
            }),
          undefined,
          undefined,
          "r2",
        );
        return {
          first: Result.isSuccess(first) ? first.success.run.status : "refused",
          seen,
          second: Result.isFailure(second) ? second.failure.reason : "driven",
        };
      }),
    );
    expect(out).toEqual({
      first: "completed",
      seen: [2 * TTL],
      second: "controller 'ctl-a' lost the lease of run 'r2'",
    });
  });

  /** The first drive of "r" ends as `during` makes it, its check running past every renewal. */
  const lostWhile = (during: (sql: WriteSql["Service"]) => Effect.Effect<unknown, unknown>) =>
    withStore(
      Effect.gen(function* () {
        yield* setUp;
        const sql = yield* WriteSql;
        const told: Array<LeaseLate> = [];
        const end = yield* driveAs(
          "ctl-a",
          () =>
            Effect.gen(function* () {
              yield* Effect.orDie(during(sql));
              yield* TestClock.adjust(TTL / 3 + 1);
              return yield* Effect.never;
            }),
          undefined,
          undefined,
          "r",
          TTL,
          undefined,
          (news) => Effect.sync(() => void told.push(news)),
        );
        const code =
          Result.isFailure(end) && end.failure._tag === "RunRefused" ? end.failure.code : "driven";
        return { code, told };
      }),
    );

  it("says that a lost lease only ran out, or that another took it", async () => {
    const ranOut = await lostWhile((sql) => sql`UPDATE drive_leases SET expires_at = 1`);
    expect(ranOut.code).toBe("lease_expired");
    expect(ranOut.told).toEqual([expect.objectContaining({ runId: "r", lost: true })]);
    const taken = await lostWhile(
      (sql) => sql`UPDATE drive_leases SET generation = generation + 1, holder = 'ctl-b'`,
    );
    expect(taken.code).toBeUndefined();
    expect(taken.told).toEqual([]);
  });

  /**
   * What the drive of "r" tells of its lease, and how it ends, while its first check does `during`.
   * `stand` makes the process stand still: it finds the clock moved on when its timer goes off at
   * last. `onRenew` runs as a renewal is written.
   */
  const toldOf = (
    during: (at: {
      readonly stand: (ms: number) => void;
      readonly pass: Effect.Effect<void>;
      readonly sql: WriteSql["Service"];
    }) => Effect.Effect<unknown, unknown>,
    onRenew: (stand: (ms: number) => void) => void = () => undefined,
  ) =>
    withStore(
      Effect.gen(function* () {
        yield* setUp;
        const told: Array<LeaseLate> = [];
        let stoodMs = 0;
        const stand = (ms: number) => void (stoodMs += ms);
        const clock = yield* Clock.Clock;
        const behind: Clock.Clock = Object.create(clock, {
          currentTimeMillis: { value: Effect.map(clock.currentTimeMillis, (ms) => ms + stoodMs) },
        });
        const sql = yield* WriteSql;
        const slow = new Proxy(sql, {
          apply: (target, self, args: [TemplateStringsArray, ...Array<never>]) => {
            const query = Reflect.apply(target, self, args) as Effect.Effect<unknown>;
            return /UPDATE drive_leases[^]*RETURNING/.test(args[0].join("?"))
              ? Effect.tap(query, () => Effect.sync(() => onRenew(stand)))
              : query;
          },
        });
        const pass = TestClock.adjust(TTL / 3).pipe(Effect.provideService(Clock.Clock, clock));
        const end = yield* driveAs(
          "ctl-a",
          (checkId) =>
            checkId === "ca" ? Effect.orDie(during({ stand, pass, sql })) : Effect.void,
          undefined,
          undefined,
          "r",
          TTL,
          undefined,
          (news) => Effect.sync(() => void told.push(news)),
        ).pipe(
          Effect.provideService(Clock.Clock, behind),
          Effect.provideService(WriteSql, slow as WriteSql["Service"]),
        );
        const code =
          Result.isFailure(end) && end.failure._tag === "RunRefused" ? end.failure.code : "driven";
        return { code, told };
      }),
    );

  it.each([
    [4_999, []],
    [5_000, [{ runId: "r", lateMs: 5_000, wakeMs: 5_000, writeMs: 0, lost: false }]],
    [12_000, [{ runId: "r", lateMs: 12_000, wakeMs: 12_000, writeMs: 0, lost: false }]],
  ])("tells how late a renewal was, and of none in time (%i ms)", async (ms, told) => {
    const out = await toldOf(({ stand, pass }) =>
      Effect.gen(function* () {
        yield* pass;
        stand(ms);
        yield* pass;
        yield* pass;
      }),
    );
    expect(out).toEqual({ code: "driven", told });
  });

  it("tells of a slow write once, not again of the renewal after it", async () => {
    let writes = 0;
    const out = await toldOf(
      ({ pass }) => Effect.andThen(Effect.andThen(pass, pass), pass),
      (stand) => {
        writes += 1;
        if (writes === 1) stand(12_000);
      },
    );
    expect(writes).toBe(3);
    expect(out).toEqual({
      code: "driven",
      told: [{ runId: "r", lateMs: 12_000, wakeMs: 0, writeMs: 12_000, lost: false }],
    });
  });

  it("tells how late it was as the loss was found, without what stopping took", async () => {
    const out = await toldOf(({ stand, pass }) =>
      Effect.gen(function* () {
        yield* pass;
        stand(40_000);
        yield* pass;
        return yield* Effect.never;
      }).pipe(Effect.onInterrupt(() => Effect.sync(() => stand(60_000)))),
    );
    // The drive looks at its lease each second: at 11 s and the 40, of a renewal due at 20.
    expect(out).toEqual({
      code: "lease_expired",
      told: [{ runId: "r", lateMs: 31_000, lost: true }],
    });
  });

  it("only ran out too when a write finds it so before any renewal", async () => {
    const out = await toldOf(({ sql }) => sql`UPDATE drive_leases SET expires_at = 0`);
    expect(out).toEqual({ code: "lease_expired", told: [{ runId: "r", lateMs: 0, lost: true }] });
  });

  it("is taken on only while nobody has taken it since", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        const before = types(yield* readRunEvents("r", 0));
        const goOn = (after: number) =>
          driveAs("ctl-a", undefined, undefined, undefined, "r", TTL, undefined, undefined, after);
        const never = yield* goOn(1);
        const first = yield* acquireDriveLease("r", "ctl-a", TTL);
        yield* releaseDriveLease("r", first.generation);
        const other = yield* acquireDriveLease("r", "ctl-b", TTL);
        const held = yield* goOn(first.generation);
        yield* releaseDriveLease("r", other.generation);
        const free = yield* goOn(first.generation);
        const log = types(yield* readRunEvents("r", 0));
        const last = yield* goOn(other.generation);
        const codeOf = (end: typeof never) =>
          Result.isFailure(end) && end.failure._tag === "RunRefused" ? end.failure.code : "driven";
        return {
          codes: [never, held, free, last].map(codeOf),
          isUntouched: log.length === before.length,
        };
      }),
    );
    expect(out).toEqual({
      codes: ["lease_taken", "lease_taken", "lease_taken", "driven"],
      isUntouched: true,
    });
  });

  it("says whose the lease is as it refuses a take, and that it was nobody's", async () => {
    const refusals = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        const nobody = yield* Effect.flip(acquireDriveLease("r", "ctl-b", TTL, 1));
        yield* acquireDriveLease("r", "ctl-a", TTL);
        const held = yield* Effect.flip(acquireDriveLease("r", "ctl-b", TTL, 1));
        const taken = yield* Effect.flip(acquireDriveLease("r", "ctl-b", TTL, 2));
        return [nobody, held, taken].map(({ runId, holder, expiresAt, isTaken }) => ({
          runId,
          holder,
          expiresAt,
          isTaken,
        }));
      }),
    );
    expect(refusals).toEqual([
      { runId: "r", holder: "", expiresAt: 0, isTaken: true },
      { runId: "r", holder: "ctl-a", expiresAt: TTL, isTaken: false },
      { runId: "r", holder: "ctl-a", expiresAt: TTL, isTaken: true },
    ]);
  });

  it("stops when a renewal finds the lease taken, while a part still runs", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        const sql = yield* WriteSql;
        const end = yield* driveAs("ctl-a", (checkId) =>
          checkId === "ca"
            ? Effect.gen(function* () {
                yield* Effect.orDie(sql`UPDATE drive_leases SET generation = generation + 1`);
                yield* TestClock.adjust(TTL / 3 + 1);
                return yield* Effect.never;
              })
            : Effect.void,
        );
        return Result.isFailure(end) ? end.failure.reason : "driven";
      }),
    );
    expect(out).toBe("controller 'ctl-a' lost the lease of run 'r'");
  });

  it("starts no AI once the lease is taken, and opens the broker without a fence", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUpWith(step(customAi("x", "@codex_dev")));
        const sql = yield* WriteSql;
        let runs = 0;
        const fenced: Array<boolean> = [];
        const end = yield* driveAs(
          "ctl-a",
          undefined,
          {
            run: () =>
              Effect.sync(() => {
                runs += 1;
                return {
                  _tag: "failed" as const,
                  failure: "crash" as const,
                  tokens: 0,
                  costUsd: 0,
                };
              }),
            seal: () => Effect.die("not called"),
          },
          {
            open: () =>
              Effect.gen(function* () {
                fenced.push(Option.isSome(yield* Effect.serviceOption(DriveFence)));
                // Another controller takes the run while the broker opens.
                yield* Effect.orDie(sql`UPDATE drive_leases SET generation = generation + 1`);
                return { handler: () => Promise.resolve(new Response()) };
              }),
          },
        );
        return { end: Result.isFailure(end) ? end.failure.reason : "driven", runs, fenced };
      }),
    );
    expect(out).toEqual({
      end: "controller 'ctl-a' lost the lease of run 'r'",
      runs: 0,
      fenced: [false],
    });
  });

  it("opens no execution under a lease another controller took", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUpWith(step(customAi("x", "@codex_dev")));
        const first = yield* acquireDriveLease("r", "ctl-a", TTL);
        yield* releaseDriveLease("r", first.generation);
        yield* acquireDriveLease("r", "ctl-b", TTL);
        const ids = { scope: [], nodeId: "x", execId: "r:x1:x", attempt: 1, data: {} };
        yield* Effect.orDie(
          append("r", [
            { type: "node.queued", ...ids },
            { type: "node.started", ...ids },
          ]),
        );
        return tag(
          yield* Effect.result(
            openExecution({
              execId: "r:x1:x",
              runId: "r",
              nodeId: "x",
              scope: [],
              ports: { done: { type: "object" } },
              maxSchemaFailures: 1,
              expiresAt: 10_000,
            }).pipe(
              Effect.provideService(DriveFence, { runId: "r", generation: first.generation }),
            ),
          ),
        );
      }),
    );
    expect(out).toBe("LeaseLost");
  });
  it("refuses a fence whose lease expired or was let go, though nobody took it (audit B2)", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        const draft = { type: "node.queued" as const, scope: [], nodeId: "a", data: {} };
        const under = (generation: number) =>
          Effect.result(
            append("r", [draft]).pipe(
              Effect.provideService(DriveFence, { runId: "r", generation }),
            ),
          );
        const first = yield* acquireDriveLease("r", "ctl-a", TTL);
        yield* releaseDriveLease("r", first.generation);
        const released = tag(yield* under(first.generation));
        const second = yield* acquireDriveLease("r", "ctl-a", TTL);
        yield* TestClock.adjust(TTL);
        const expired = tag(yield* under(second.generation));
        return { released, expired };
      }),
    );
    expect(out).toEqual({ released: "LeaseLost", expired: "LeaseLost" });
  });

  it("opens an execution and takes a submission only for the node's attempt (audit B3)", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUpWith(step(customAi("x", "@codex_dev")));
        const ids = { scope: [], nodeId: "x", execId: "r:x1:x", attempt: 1, data: {} };
        yield* Effect.orDie(
          append("r", [
            { type: "node.queued", ...ids },
            { type: "node.started", ...ids },
          ]),
        );
        const spec = {
          runId: "r",
          nodeId: "x",
          scope: [],
          ports: { done: { type: "object" } },
          maxSchemaFailures: 1,
          expiresAt: 10_000,
        };
        const other = tag(yield* Effect.result(openExecution({ ...spec, execId: "r:x1:old" })));
        const own = tag(yield* Effect.result(openExecution({ ...spec, execId: "r:x1:x" })));
        const sealing = tag(
          yield* Effect.result(
            append("r", [
              {
                type: "exec.sealing",
                ...ids,
                execId: "r:x1:old",
                data: { port: "done", output: {} },
              },
            ]),
          ),
        );
        return { other, own, sealing };
      }),
    );
    expect(out).toEqual({ other: "NodeNotRunning", own: "ok", sealing: "NodeNotRunning" });
  });

  it("calls no part once the lease is lost after the claim (audit B4)", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        const sql = yield* WriteSql;
        // The claim of the first check commits, and in its transaction the lease is taken.
        let commits = 0;
        const { context: counted } = instrument(WriteSql, sql, (statement) =>
          statement.startsWith("UPDATE runs SET last_seq") && ++commits === 1
            ? Effect.orDie(sql`UPDATE drive_leases SET generation = generation + 1`)
            : Effect.void,
        );
        const checks: Array<string> = [];
        const end = yield* driveAs("ctl-a", (checkId) =>
          Effect.sync(() => void checks.push(checkId)),
        ).pipe(Effect.provide(counted));
        return { end: Result.isFailure(end) ? end.failure.reason : "driven", checks };
      }),
    );
    expect(out).toEqual({ end: "controller 'ctl-a' lost the lease of run 'r'", checks: [] });
  });

  it("refuses a lease length that is not a positive number of ms (N2)", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        const reasons: Array<string> = [];
        for (const leaseMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
          const end = yield* driveAs("ctl-a", undefined, undefined, undefined, "r", leaseMs);
          reasons.push(Result.isFailure(end) ? end.failure.reason : "driven");
        }
        return reasons;
      }),
    );
    expect(out).toEqual(Array(4).fill("a controller's lease must last a positive number of ms"));
  });
  it("stops at the next move, not with the run's state, once the lease is taken (review #11)", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUpWith(
          step({
            kind: "gate",
            id: "g",
            label: "g",
            station: "control_tower",
            portJsonSchemas: { approve: STRICT_OBJ },
          }),
        );
        const sql = yield* WriteSql;
        const end = yield* driveAs(
          "ctl-a",
          undefined,
          undefined,
          undefined,
          "r",
          TTL,
          // The Gate is presented, and meanwhile another controller takes the run: the drive
          // would wait on the Gate and return, but it lost the lease first.
          () => Effect.orDie(sql`UPDATE drive_leases SET generation = generation + 1`),
        );
        return Result.isFailure(end) ? end.failure.reason : end.success.run.status;
      }),
    );
    expect(out).toBe("controller 'ctl-a' lost the lease of run 'r'");
  });

  it("stops as a lost lease when a part breaks after the lease was taken (review #14)", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        const sql = yield* WriteSql;
        const end = yield* driveAs("ctl-a", () =>
          Effect.gen(function* () {
            yield* Effect.orDie(sql`UPDATE drive_leases SET generation = generation + 1`);
            return yield* Effect.die("the part broke");
          }),
        );
        return Result.isFailure(end) ? end.failure.reason : "driven";
      }),
    );
    expect(out).toBe("controller 'ctl-a' lost the lease of run 'r'");
  });

  it("answers a lost lease before the run's state when it opens an execution (review #16)", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUpWith(step(customAi("x", "@codex_dev")));
        const first = yield* acquireDriveLease("r", "ctl-a", TTL);
        yield* releaseDriveLease("r", first.generation);
        yield* acquireDriveLease("r", "ctl-b", TTL);
        const ids = { scope: [], nodeId: "x", execId: "r:x2:x", attempt: 2, data: {} };
        yield* Effect.orDie(
          append("r", [
            { type: "node.queued", ...ids },
            { type: "node.started", ...ids },
          ]),
        );
        // The old holder opens its ended attempt: both the lease and the attempt refuse it.
        return tag(
          yield* Effect.result(
            openExecution({
              execId: "r:x1:x",
              runId: "r",
              nodeId: "x",
              scope: [],
              ports: { done: { type: "object" } },
              maxSchemaFailures: 1,
              expiresAt: 10_000,
            }).pipe(
              Effect.provideService(DriveFence, { runId: "r", generation: first.generation }),
            ),
          ),
        );
      }),
    );
    expect(out).toBe("LeaseLost");
  });

  it("refuses at the store a lease length that is not a positive number of ms (review #17)", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        const tags: Array<string> = [];
        for (const ttl of [0, -1, Number.NaN]) {
          const exit = yield* Effect.exit(acquireDriveLease("r", "ctl-a", ttl));
          tags.push(Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "taken");
        }
        return tags;
      }),
    );
    expect(out).toEqual([
      "Error: a lease must last a positive number of ms, not 0",
      "Error: a lease must last a positive number of ms, not -1",
      "Error: a lease must last a positive number of ms, not NaN",
    ]);
  });
  it("fences only the run the fence is for", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        // A stale fence of another run does not touch this run's appends.
        return tag(
          yield* Effect.result(
            append("r", [{ type: "node.queued", scope: [], nodeId: "a", data: {} }]).pipe(
              Effect.provideService(DriveFence, { runId: "other", generation: 99 }),
            ),
          ),
        );
      }),
    );
    expect(out).toBe("ok");
  });

  it("closes an ended attempt's execution, opens it never again, and takes no submission to an unclaimed node", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUpWith(seq(step(customAi("x", "@codex_dev")), step(customAi("y", "@codex_dev"))));
        const sql = yield* WriteSql;
        const spec = {
          runId: "r",
          scope: [],
          ports: { done: { type: "object" } },
          maxSchemaFailures: 1,
          expiresAt: 10_000,
        };
        const ids = { scope: [], nodeId: "x", execId: "r:x1:x", attempt: 1, data: {} };
        yield* Effect.orDie(
          append("r", [
            { type: "node.queued", ...ids },
            { type: "node.started", ...ids },
          ]),
        );
        yield* Effect.orDie(openExecution({ ...spec, nodeId: "x", execId: "r:x1:x" }));
        yield* Effect.orDie(
          append("r", [{ type: "node.failed", ...ids, data: { failure: "crash" } }]),
        );
        const [row] = yield* Effect.orDie(
          sql<{ status: string }>`SELECT status FROM executions WHERE exec_id = 'r:x1:x'`,
        );
        const reopened = tag(
          yield* Effect.result(openExecution({ ...spec, nodeId: "x", execId: "r:x1:x" })),
        );
        // y is not claimed: its execution opens, but a submission to it is not_running.
        yield* Effect.orDie(openExecution({ ...spec, nodeId: "y", execId: "r:y1:y" }));
        const submitted = yield* Effect.orDie(seal("r:y1:y", "done", {}));
        return { row: row!.status, reopened, submitted };
      }),
    );
    expect(out).toEqual({
      row: "closed",
      reopened: "NodeNotRunning",
      submitted: { accepted: false, reason: "not_running" },
    });
  });
  it("interrupts a running AI when the lease is lost, as a cancel does (drive-cancel)", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUpWith(step(customAi("x", "@codex_dev")));
        const sql = yield* WriteSql;
        let interrupted = false;
        const end = yield* driveAs(
          "ctl-a",
          undefined,
          {
            run: () =>
              Effect.gen(function* () {
                yield* Effect.orDie(sql`UPDATE drive_leases SET generation = generation + 1`);
                yield* TestClock.adjust(TTL / 3 + 1);
                return yield* Effect.never;
              }).pipe(Effect.onInterrupt(() => Effect.sync(() => (interrupted = true)))),
            seal: () => Effect.die("not called"),
          },
          { open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }) },
        );
        return { end: Result.isFailure(end) ? end.failure.reason : "driven", interrupted };
      }),
    );
    expect(out).toEqual({ end: "controller 'ctl-a' lost the lease of run 'r'", interrupted: true });
  });
  it("reads the log before it checks the lease, then presents the Gate (lease audit R2-N1, drive-cancel N3)", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUpWith(
          step({
            kind: "gate",
            id: "g",
            label: "g",
            station: "control_tower",
            portJsonSchemas: { approve: STRICT_OBJ },
          }),
        );
        const sql = yield* WriteSql;
        const reads = yield* ReadSqlTag;
        let presented = 0;
        // The lease is taken while the driver reads the page that holds its gate.opened: the
        // check that comes after this read must see it, so the Gate is never presented.
        let taken = false;
        const { context } = instrument(ReadSqlTag, reads, (_statement, rows) => {
          const first = (rows as ReadonlyArray<{ envelope?: string }>)[0]?.envelope;
          if (taken || first === undefined || !first.includes('"type":"gate.opened"')) {
            return Effect.void;
          }
          taken = true;
          return Effect.orDie(sql`UPDATE drive_leases SET generation = generation + 1`).pipe(
            Effect.asVoid,
          );
        });
        const end = yield* driveAs("ctl-a", undefined, undefined, undefined, "r", TTL, () =>
          Effect.sync(() => void (presented += 1)),
        ).pipe(Effect.provide(context));
        return {
          end: Result.isFailure(end) ? end.failure.reason : end.success.run.status,
          presented,
          taken,
        };
      }),
    );
    expect(out).toEqual({
      end: "controller 'ctl-a' lost the lease of run 'r'",
      presented: 0,
      taken: true,
    });
  });
  it("stops a drive whose run another server ended, at the next renewal, whatever part runs (drive-cancel B1)", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        const sql = yield* WriteSql;
        const reads = yield* ReadSqlTag;
        let interrupted = 0;
        const end = yield* driveAs("ctl-a", (checkId) =>
          checkId === "ca"
            ? Effect.gen(function* () {
                // Another server cancels: the same store, bells of its own.
                yield* append("r", [{ type: "run.cancelled", scope: [], data: {} }]).pipe(
                  Effect.provide(Layer.fresh(bellsLayer)),
                  Effect.provideService(WriteSql, sql),
                  Effect.provideService(ReadSqlTag, reads),
                  Effect.orDie,
                );
                yield* TestClock.adjust(TTL / 3 + 1);
                return yield* Effect.never;
              }).pipe(Effect.onInterrupt(() => Effect.sync(() => void (interrupted += 1))))
            : Effect.void,
        );
        return {
          end: Result.isSuccess(end) ? end.success.run.status : "refused",
          interrupted,
          last: (yield* Effect.orDie(readRunEvents("r", 0))).at(-1)?.type,
        };
      }),
    );
    expect(out).toEqual({ end: "cancelled", interrupted: 1, last: "run.cancelled" });
  });

  it("renews only a live lease of the same number, and says when it did not", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        const first = yield* acquireDriveLease("r", "ctl-a", TTL);
        const live = yield* renewDriveLease("r", first.generation, TTL);
        const other = yield* renewDriveLease("r", first.generation + 1, TTL);
        yield* TestClock.adjust(TTL);
        return { live, other, expired: yield* renewDriveLease("r", first.generation, TTL) };
      }),
    );
    expect(out).toEqual({ live: true, other: false, expired: false });
  });
});
