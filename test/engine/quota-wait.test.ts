import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer, Result } from "effect";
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
import { compileGraph, step } from "../../src/ir/dsl.ts";
import { QuotaLedger, quotaLedgerLayer } from "../../src/quota/ledger.ts";
import { append, readRunEvents } from "../../src/store/events.ts";
import { acquireDriveLease } from "../../src/store/lease.ts";
import { WriteSql } from "../../src/store/sql.ts";
import { ENV } from "../support/hand-log.ts";
import { type Store, withStore } from "../support/harness.ts";
import { customAi, NON_ANTHROPIC_CAST } from "../support/sim-plans.ts";

/*
 * The zero-slot wait (docs/design/m2-contract.md §17, §11 audit N4): while the ledger holds
 * an AI back, nothing is claimed and no box opens; the drive keeps its lease, starts the AI
 * once the ledger lets it go, and ends the run without starting it when the run is
 * cancelled meanwhile.
 */

const TTL = 30_000;
const BINDING = NON_ANTHROPIC_CAST["@codex_dev"]!;

const setUp = Effect.gen(function* () {
  const graph = yield* Effect.orDie(compileGraph(step(customAi("x", "@codex_dev"))));
  yield* startRun({
    runId: "r",
    graph,
    cast: NON_ANTHROPIC_CAST,
    policy: { visibility: "private" },
    mode: "simulate",
    env: ENV,
  });
});

type AiRequest = Parameters<AiExecutor["Service"]["run"]>[0];

/** Drives run r with `ledger`; the AI fails at once and counts its starts. */
const driving = (
  ledger: QuotaLedger["Service"],
  started: { n: number },
  act: (req: AiRequest) => Effect.Effect<void> = () => Effect.void,
) =>
  Effect.flatMap(Effect.context<Store>(), (store) =>
    drive("r", "simulate").pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(Controller, { id: "ctl-a", leaseMs: TTL }),
          Layer.succeed(QuotaLedger, ledger),
          Layer.succeed(AiExecutor, {
            run: (req) =>
              Effect.gen(function* () {
                started.n += 1;
                yield* act(req);
                return {
                  _tag: "failed" as const,
                  failure: "timeout" as const,
                  tokens: 0,
                  costUsd: 0,
                };
              }),
            seal: () => Effect.die("not called"),
          }),
          Layer.succeed(ToolRunner, {
            check: () => Effect.die("not called"),
            fingerprint: Effect.succeed({
              toolchainDigest: ENV.toolchainDigest,
              depsDigest: ENV.depsDigest,
            }),
          }),
          Layer.succeed(GateDesk, { present: () => Effect.die("not called") }),
          Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
          Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
          Layer.succeed(BrokerHost, {
            open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
          }),
          Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
        ),
      ),
      Effect.provide(store),
      Effect.result,
    ),
  );

/** Wraps `ledger` so the test learns each answer, and when the first wait was asked. */
const watched = (ledger: QuotaLedger["Service"]) =>
  Effect.gen(function* () {
    const held = yield* Deferred.make<void>();
    const answers: Array<unknown> = [];
    const service: QuotaLedger["Service"] = {
      observe: ledger.observe,
      standing: ledger.standing,
      admit: (binding) =>
        Effect.tap(ledger.admit(binding), (answer) => {
          answers.push(answer);
          return answer === "go" ? Effect.void : Deferred.succeed(held, undefined);
        }),
    };
    return { service, answers, held };
  });

/** Lets the forked drive reach its sleep before the clock moves. */
const settle = Effect.gen(function* () {
  for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
});

/** A real-time limit on a join, so a drive that never wakes fails the test, not the run. */
const joinWithin = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Effect.raceFirst(
    Fiber.join(fiber),
    Effect.promise(
      () => new Promise<"stuck">((resolve) => setTimeout(() => resolve("stuck"), 5_000)),
    ),
  );

describe("the zero-slot wait (§17)", () => {
  it("holds the AI until the rejected window resets, keeping the lease, then starts it", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        yield* Effect.orDie(
          append("r", [
            {
              type: "quota.observed",
              scope: [],
              nodeId: "x",
              execId: "e0",
              data: {
                vendor: BINDING.vendor,
                accountId: BINDING.accountId,
                window: "five_hour",
                status: "rejected",
                resetsAt: 60_000,
              },
            },
          ]),
        );
        const real = yield* QuotaLedger.use(Effect.succeed).pipe(
          Effect.provide(quotaLedgerLayer()),
        );
        const { service, answers, held } = yield* watched(real);
        const started = { n: 0 };
        const fiber = yield* Effect.forkChild(driving(service, started));
        yield* Deferred.await(held);
        yield* settle;
        yield* TestClock.adjust(59_999);
        yield* settle;
        const during = {
          started: started.n,
          claimed: (yield* Effect.orDie(readRunEvents("r", 0))).some(
            (e) => e.type === "node.queued",
          ),
          // The lease was renewed while the drive waited (past one TTL).
          other: Result.isFailure(yield* Effect.result(acquireDriveLease("r", "ctl-b", TTL))),
        };
        yield* TestClock.adjust(1);
        const end = yield* joinWithin(fiber);
        return {
          during,
          answers,
          started: started.n,
          end: end === "stuck" ? end : Result.isSuccess(end) ? "driven" : "refused",
        };
      }),
    );
    expect(out).toEqual({
      during: { started: 0, claimed: false, other: true },
      answers: [{ waitMs: 60_000 }, "go"],
      started: 1,
      end: "driven",
    });
  });

  it("asks again after the wait, and waits again while the ledger still holds", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        let asked = 0;
        const { service, answers, held } = yield* watched({
          observe: () => Effect.void,
          standing: () => Effect.succeed("go"),
          admit: () => Effect.sync(() => (++asked < 3 ? { waitMs: 1_000 } : ("go" as const))),
        });
        const started = { n: 0 };
        const fiber = yield* Effect.forkChild(driving(service, started));
        yield* Deferred.await(held);
        yield* settle;
        yield* TestClock.adjust(1_000);
        yield* settle;
        const afterOne = started.n;
        yield* TestClock.adjust(1_000);
        const end = yield* joinWithin(fiber);
        return { afterOne, answers, started: started.n, stuck: end === "stuck" };
      }),
    );
    expect(out).toEqual({
      afterOne: 0,
      answers: [{ waitMs: 1_000 }, { waitMs: 1_000 }, "go"],
      started: 1,
      stuck: false,
    });
  });

  it("ends a run cancelled while it waits as cancelled, without ever starting the AI", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        const { service, held } = yield* watched({
          observe: () => Effect.void,
          standing: () => Effect.succeed("go"),
          admit: () => Effect.succeed({ waitMs: 3_600_000 }),
        });
        const started = { n: 0 };
        const fiber = yield* Effect.forkChild(driving(service, started));
        yield* Deferred.await(held);
        yield* settle;
        // POST /runs/:id/cancel appends run.cancelled; no clock moves.
        yield* Effect.orDie(append("r", [{ type: "run.cancelled", scope: [], data: {} }]));
        const end = yield* joinWithin(fiber);
        const log = yield* Effect.orDie(readRunEvents("r", 0));
        return {
          end: end === "stuck" ? end : Result.isSuccess(end) ? end.success.run.status : "refused",
          started: started.n,
          log: log.map((e) => e.type),
        };
      }),
    );
    expect(out).toEqual({
      end: "cancelled",
      started: 0,
      log: ["run.created", "run.started", "run.cancelled"],
    });
  });

  it("writes no reset for a negative one, and holds after the rejected report (audit 3c #8, B2)", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        const ledger = yield* QuotaLedger.use(Effect.succeed).pipe(
          Effect.provide(quotaLedgerLayer()),
        );
        const started = { n: 0 };
        yield* driving(ledger, started, (req) =>
          req.observe({
            _tag: "quota",
            observation: {
              vendor: BINDING.vendor,
              accountId: BINDING.accountId,
              window: "five_hour",
              status: "rejected",
              resetsAt: -5,
            },
          }),
        );
        const written = (yield* Effect.orDie(readRunEvents("r", 0)))
          .filter((e) => e.type === "quota.observed")
          .map((e) => e.data);
        return { started: started.n, written, next: yield* ledger.admit(BINDING) };
      }),
    );
    expect(out).toEqual({
      started: 1,
      written: [
        {
          vendor: BINDING.vendor,
          accountId: BINDING.accountId,
          window: "five_hour",
          status: "rejected",
        },
      ],
      next: { waitMs: 60_000 },
    });
  });

  it("asks again within a minute of a long wait, so a report that lifts it counts (audit 3c #6)", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* setUp;
        let lifted = false;
        const { service, answers, held } = yield* watched({
          observe: () => Effect.void,
          standing: () => Effect.succeed("go"),
          admit: () => Effect.sync(() => (lifted ? ("go" as const) : { waitMs: 5 * 3_600_000 })),
        });
        const started = { n: 0 };
        const fiber = yield* Effect.forkChild(driving(service, started));
        yield* Deferred.await(held);
        yield* settle;
        lifted = true;
        yield* TestClock.adjust(60_000);
        const end = yield* joinWithin(fiber);
        return { answers: answers.length, started: started.n, stuck: end === "stuck" };
      }),
    );
    expect(out).toEqual({ answers: 2, started: 1, stuck: false });
  });

  describe("audit 3c B1: the ledger holds after a rejected report the log has", () => {
    const rejected = (req: AiRequest, status: "allowed" | "rejected") =>
      req.observe({
        _tag: "quota",
        observation: {
          vendor: BINDING.vendor,
          accountId: BINDING.accountId,
          window: "w",
          status,
          resetsAt: 90_000,
        },
      });
    for (const order of ["cancel", "reverse", "other"] as const) {
      it(`holds when ${order === "cancel" ? "the run is cancelled right after the commit" : order === "reverse" ? "an earlier allowed is told after the rejected" : "another ledger wrote it"}`, async () => {
        const out = await withStore(
          Effect.gen(function* () {
            yield* setUp;
            const ledgerOf = QuotaLedger.use(Effect.succeed).pipe(
              Effect.provide(quotaLedgerLayer()),
            );
            // "other": built before the run, never told; the drive tells its own ledger.
            const other = yield* ledgerOf;
            const ledger = yield* ledgerOf;
            const write = yield* WriteSql;
            const committed = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            let armed = false;
            // The first commit after the AI starts reporting holds before the ledger is told.
            const held = new Proxy(write, {
              get: (target, key) =>
                key !== "withTransaction"
                  ? Reflect.get(target, key)
                  : <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                      Effect.tap(target.withTransaction(effect), () =>
                        armed
                          ? Effect.suspend(() => {
                              armed = false;
                              return Deferred.succeed(committed, undefined).pipe(
                                Effect.andThen(Deferred.await(release)),
                              );
                            })
                          : Effect.void,
                      ),
            });
            const started = { n: 0 };
            const fiber = yield* Effect.forkChild(
              driving(ledger, started, (req) =>
                Effect.gen(function* () {
                  if (order === "other") return yield* rejected(req, "rejected");
                  armed = true;
                  if (order === "cancel") return yield* rejected(req, "rejected");
                  const first = yield* Effect.forkChild(rejected(req, "allowed"));
                  yield* Deferred.await(committed);
                  yield* rejected(req, "rejected");
                  yield* Deferred.succeed(release, undefined);
                  yield* Fiber.join(first);
                }),
              ).pipe(Effect.provideService(WriteSql, held)),
            );
            if (order === "cancel") {
              yield* Deferred.await(committed);
              yield* Effect.orDie(append("r", [{ type: "run.cancelled", scope: [], data: {} }]));
            }
            const end = yield* joinWithin(fiber);
            const restored = yield* ledgerOf;
            return {
              stuck: end === "stuck",
              live: yield* ledger.admit(BINDING),
              other: yield* other.admit(BINDING),
              restored: yield* restored.admit(BINDING),
            };
          }),
        );
        expect(out).toEqual({
          stuck: false,
          live: { waitMs: 90_000 },
          other: { waitMs: 90_000 },
          restored: { waitMs: 90_000 },
        });
      });
    }
  });
});
