import { describe, expect, it } from "@effect/vitest";
import { Clock, Context, Deferred, Effect, Exit, Fiber, PubSub } from "effect";
import { TestClock } from "effect/testing";
import { compileGraph, loop, map, on, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import type { Flow, StepDef } from "../../src/ir/types.ts";
import { QuotaLedger } from "../../src/quota/ledger.ts";
import type { DurableEvent } from "../../src/schema/types.ts";
import { append, Bells, bellsLayer } from "../../src/store/events.ts";
import { rejectSubmission, seal } from "../../src/store/executions.ts";
import { ReadSql, WriteSql } from "../../src/store/sql.ts";
import { startFor } from "../support/created.ts";
import { tool } from "../support/hand-log.ts";
import { instrument, withStore } from "../support/harness.ts";
import { customAi, NON_ANTHROPIC_CAST, STRICT_OBJ as S } from "../support/sim-plans.ts";
import { ended, logOf, makeStage, settle } from "../support/stage.ts";

/*
 * M4-1b-2: the driver running several parts at once (docs/design/m4-parallel.md §2-§6;
 * docs/design/m2-w0c-engine.md §4-1), over a real store. Parts wait for the test's commands
 * and the clock is the test's, so every order is scripted.
 */

const ai = (id: string, more: Partial<Extract<StepDef, { kind: "ai" }>> = {}) =>
  step({
    ...customAi(id, "@codex_dev"),
    workspace: "readonly",
    portJsonSchemas: { done: S, reject: S },
    ...more,
  } as StepDef);
const check = (id: string) =>
  step({
    ...(tool(id) as Extract<StepDef, { kind: "tool" }>),
    exitCodePortMap: { "0": "pass", "1": "fail" },
  });
const gate = step({
  kind: "gate",
  id: "g",
  label: "g",
  station: "control_tower",
  portJsonSchemas: { approve: S },
});

type Stage = Effect.Success<ReturnType<typeof makeStage>>;

/** Starts run r on `flow` and hands `use` its stage. */
const staged = <A, E>(
  flow: Flow,
  use: (stage: Stage) => Effect.Effect<A, E, WriteSql | ReadSql | Bells>,
  options: Parameters<typeof makeStage>[0] = {},
) =>
  withStore(
    Effect.gen(function* () {
      const graph = yield* Effect.orDie(compileGraph(flow));
      yield* startFor(graph, { cast: NON_ANTHROPIC_CAST });
      const stage = yield* makeStage(options);
      const out = yield* use(stage);
      expect(stage.faults).toEqual([]);
      return out;
    }),
  );

/** The log in short: `type:node`, with the failure or the port. */
const brief = (events: ReadonlyArray<DurableEvent>) =>
  events.map((e) => {
    const data = e.data as { failure?: string; port?: string };
    const more = data.failure ?? (e.type === "node.completed" ? data.port : undefined);
    return [e.type, e.nodeId, more].filter((x) => x !== undefined).join(":");
  });
const statusOf = (events: ReadonlyArray<DurableEvent>) => events.at(-1)!.type;
const at = (lines: ReadonlyArray<string>, line: string) => {
  expect(lines).toContain(line);
  return lines.indexOf(line);
};

const quotaOf = (admit: QuotaLedger["Service"]["admit"]) =>
  Context.make(QuotaLedger, {
    admit,
    observe: () => Effect.void,
    standing: () => Effect.succeed("go" as const),
  }) as Context.Context<never>;

describe("starts (§2)", () => {
  it("claims every part of the list in one append, then starts them all", async () => {
    await staged(par({ a: ai("pa"), b: check("pb"), c: ai("pc") }, { join: "all" }), (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive();
        expect(stage.names()).toEqual(["pa", "pb", "pc"]);
        const log = yield* logOf();
        const claims = log.filter((e) => e.type === "node.started");
        expect(claims.map((e) => e.nodeId)).toEqual(["pa", "pb", "pc"]);
        // One append: nothing between the first claim and the last.
        expect(log.slice(2).every((e) => /^(node|actor)\./.test(e.type))).toBe(true);
        expect(new Set(claims.flatMap((e) => e.execId ?? [])).size).toBe(2);
        for (const name of ["pc", "pa", "pb"]) stage.end(name);
        expect(Exit.isSuccess((yield* ended(fiber)) as never)).toBe(true);
        expect(statusOf(yield* logOf())).toBe("run.completed");
      }),
    );
  });

  it("writes what is decided before it starts more: a join stops the loser first", async () => {
    // Once pa is done the list holds the shadow's start and the join (with the cancel of pb).
    const flow = par({ a: seq(ai("pa"), shadow(ai("x"))), b: ai("pb") }, { id: "P", join: "any" });
    await staged(seq(flow, ai("z")), (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive();
        expect(stage.names()).toEqual(["pa", "pb"]);
        stage.end("pa");
        yield* settle;
        expect(stage.names()).toEqual(["x"]);
        const lines = brief(yield* logOf());
        expect(at(lines, "join.resolved:P")).toBeLessThan(at(lines, "node.started:x"));
        stage.end("x");
        yield* settle;
        stage.end("z");
        yield* ended(fiber);
        expect(statusOf(yield* logOf())).toBe("run.completed");
      }),
    );
  });

  it("opens the Gate only once every part is over", async () => {
    await staged(seq(par({ a: ai("pa"), b: ai("pb") }, { join: "all" }), gate), (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive();
        stage.end("pb");
        yield* settle;
        expect(brief(yield* logOf())).not.toContain("gate.opened:g");
        stage.end("pa");
        yield* ended(fiber);
        expect(statusOf(yield* logOf())).toBe("run.completed");
      }),
    );
  });

  it("does not take a part of its own for one a crash left", async () => {
    await staged(par({ a: ai("pa"), b: check("pb") }, { join: "all" }), (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive();
        // Each report wakes the driver, which finds both parts running in the log.
        for (let i = 0; i < 3; i += 1) {
          stage.tell("pa", { t: "activity" });
          yield* settle;
        }
        stage.tell("pa", { t: "submit", port: "done" });
        yield* settle;
        expect(stage.called).toEqual(["pa", "pb"]);
        stage.end("pa");
        stage.end("pb");
        yield* ended(fiber);
        expect(brief(yield* logOf()).filter((l) => l.startsWith("node.failed"))).toEqual([]);
        expect(statusOf(yield* logOf())).toBe("run.completed");
      }),
    );
  });

  it("after a crash ends or takes up each part under way once, and starts none meanwhile", async () => {
    const flow = par(
      { a: ai("pa"), b: check("pb"), c: ai("pc"), d: seq(check("d1"), ai("d2")) },
      { join: "all" },
    );
    await staged(flow, (stage) =>
      Effect.gen(function* () {
        const first = yield* stage.drive();
        stage.end("d1");
        stage.tell("pc", { t: "submit", port: "done" });
        yield* settle;
        yield* Fiber.interrupt(first);
        expect(stage.names()).toEqual([]);
        stage.called.length = 0;
        const second = yield* stage.drive();
        // pa and d2 had not submitted: both are lost, and the all-join with them.
        yield* ended(second);
        const lines = brief(yield* logOf());
        expect(lines.filter((l) => l.startsWith("node.failed")).toSorted()).toEqual([
          "node.failed:d2:lease_lost",
          "node.failed:pa:lease_lost",
          "node.failed:pb:cancelled",
        ]);
        expect(lines.filter((l) => l === "node.completed:pc:done")).toHaveLength(1);
        expect(stage.called.toSorted()).toEqual(["pb", "seal:pc"]);
        expect(stage.names()).toEqual([]);
        expect(lines.at(-1)).toBe("run.failed:lease_lost");
      }),
    );
  });
});

describe("a restart (§2, §5)", () => {
  it("starts nothing while an AI a crash cut off may still settle the join", async () => {
    const flow = par({ a: ai("pa"), b: check("pb"), c: ai("pc") }, { join: "all" });
    // The first driver could not start pc; the second could.
    let asked = 0;
    const ledger = quotaOf(() =>
      Effect.sync(() => ((asked += 1) === 2 ? { waitMs: 5_000 } : ("go" as const))),
    );
    await staged(flow, (stage) =>
      Effect.gen(function* () {
        yield* Fiber.interrupt(yield* stage.drive("all", ledger));
        yield* ended(yield* stage.drive("all", ledger));
        const lines = brief(yield* logOf());
        expect(stage.called).toEqual(["pa", "pb", "pb"]);
        expect(lines.filter((l) => l.endsWith(":pc"))).toEqual([]);
        expect(lines.at(-1)).toBe("run.failed:lease_lost");
      }),
    );
  });
});

describe("audit of M4-1b-2, round 1", () => {
  /** A ledger that answers "go", the first time only once `answer` is there. */
  const slowLedger = (answer: Deferred.Deferred<void>) => {
    let asked = 0;
    return quotaOf(() =>
      Effect.suspend(() => {
        asked += 1;
        return asked === 1
          ? Effect.as(Deferred.await(answer), "go" as const)
          : Effect.succeed("go");
      }),
    );
  };
  const lastData = Effect.map(logOf(), (log) => log.at(-1)!.data);

  it("N1: starts no AI whose join was decided while the ledger answered", async () => {
    const flow = seq(
      par({ a: check("pa"), b: seq(check("b1"), ai("pb")) }, { id: "P", join: "any" }),
      check("z"),
    );
    await staged(flow, (stage) =>
      Effect.gen(function* () {
        const answer = yield* Deferred.make<void>();
        const fiber = yield* stage.drive("all", slowLedger(answer));
        stage.end("b1");
        yield* settle;
        stage.end("pa");
        yield* settle;
        yield* Deferred.succeed(answer, undefined);
        yield* settle;
        expect(stage.called).toEqual(["pa", "b1", "z"]);
        stage.end("z");
        yield* ended(fiber);
        const lines = brief(yield* logOf());
        expect(lines.filter((l) => l.endsWith(":pb"))).toEqual([]);
        expect(lines.at(-1)).toBe("run.completed");
      }),
    );
  });

  it("N1: starts an AI though the log moves on before every answer", async () => {
    const flow = par({ a: ai("pa"), c: ai("pc") }, { join: "all" });
    let asked = 0;
    let reports = 0;
    let stage!: Stage;
    // pa goes, pc waits; from then on the log moves on before every answer.
    const ledger = quotaOf(() =>
      Effect.gen(function* () {
        asked += 1;
        if (asked === 2) return { waitMs: 1_000 };
        if (asked > 2) {
          reports += 1;
          stage.tell("pa", { t: "activity" });
          yield* settle;
        }
        return "go" as const;
      }),
    );
    await staged(flow, (made) =>
      Effect.gen(function* () {
        stage = made;
        const fiber = yield* stage.drive("all", ledger);
        expect(stage.names()).toEqual(["pa"]);
        yield* TestClock.adjust(1_000);
        yield* settle;
        expect([stage.names(), reports]).toEqual([["pa", "pc"], 1]);
        const ids = (yield* logOf()).flatMap((e) => (e.type === "node.started" ? [e.execId] : []));
        expect(ids).toEqual(["r:x1:pa", "r:x2.2:pc"]);
        stage.end("pa");
        stage.end("pc");
        yield* ended(fiber);
        expect(statusOf(yield* logOf())).toBe("run.completed");
      }),
    );
  });

  it("N1: starts no AI once another part broke while the ledger answered", async () => {
    const flow = par({ a: check("pa"), b: seq(check("b1"), ai("pb")) }, { join: "all" });
    await staged(flow, (stage) =>
      Effect.gen(function* () {
        const answer = yield* Deferred.make<void>();
        const fiber = yield* stage.drive("all", slowLedger(answer));
        stage.end("b1");
        yield* settle;
        stage.tell("pa", { t: "defect" });
        yield* settle;
        yield* Deferred.succeed(answer, undefined);
        yield* ended(fiber);
        expect(stage.called).toEqual(["pa", "b1"]);
        expect(yield* lastData).toMatchObject({ failure: "crash", cause: { nodeId: "pa" } });
      }),
    );
  });

  it("N1: claims by the list as it is after the answer", async () => {
    const answer = await Effect.runPromise(Deferred.make<void>());
    let asked = 0;
    const ledger = quotaOf(() =>
      Effect.suspend(() =>
        (asked += 1) === 1
          ? Effect.succeed<"go" | { waitMs: number }>({ waitMs: 1_000 })
          : Effect.as(Deferred.await(answer), "go" as const),
      ),
    );
    await staged(par({ a: check("pa"), b: ai("pb") }, { join: "all" }), (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive("all", ledger);
        yield* TestClock.adjust(1_000);
        yield* settle;
        stage.end("pa");
        yield* settle;
        yield* Deferred.succeed(answer, undefined);
        yield* settle;
        const ids = (yield* logOf()).flatMap((e) => (e.type === "node.started" ? [e.execId] : []));
        // First in the list now that pa is over; it was second when the ledger was asked.
        expect([ids, asked]).toEqual([[undefined, "r:x1:pb"], 2]);
        stage.end("pb");
        yield* ended(fiber);
        expect(statusOf(yield* logOf())).toBe("run.completed");
      }),
    );
  });

  it("N2: starts nothing until every AI a crash cut off has failed", async () => {
    const flow = par({ a: ai("pa"), b: ai("pb"), y: ai("y") }, { join: "quorum", quorum: 2 });
    let asked = 0;
    const ledger = quotaOf(() =>
      Effect.sync(() => ((asked += 1) === 3 ? { waitMs: 5_000 } : ("go" as const))),
    );
    await staged(flow, (stage) =>
      Effect.gen(function* () {
        yield* Fiber.interrupt(yield* stage.drive("all", ledger));
        expect(stage.called).toEqual(["pa", "pb"]);
        const write = yield* WriteSql;
        const release = yield* Deferred.make<void>();
        let transactions = 0;
        // The lease, then the end of pa; the third, the end of pb, is held.
        const slow = new Proxy(write, {
          get: (target, key) =>
            key !== "withTransaction"
              ? Reflect.get(target, key)
              : <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                  Effect.suspend(() => {
                    transactions += 1;
                    const run = target.withTransaction(effect);
                    return transactions === 3 ? Effect.andThen(Deferred.await(release), run) : run;
                  }),
        });
        const context = Context.make(WriteSql, slow) as Context.Context<never>;
        const fiber = yield* stage.drive("all", Context.merge(ledger, context));
        const lost = Effect.map(logOf(), (log) =>
          brief(log).filter((l) => l.startsWith("node.failed")),
        );
        expect(yield* lost).toEqual(["node.failed:pa:lease_lost"]);
        expect(stage.called).toEqual(["pa", "pb"]);
        yield* Deferred.succeed(release, undefined);
        yield* ended(fiber);
        expect(yield* lost).toEqual(["node.failed:pa:lease_lost", "node.failed:pb:lease_lost"]);
        expect(stage.called).toEqual(["pa", "pb"]);
        expect(statusOf(yield* logOf())).toBe("run.failed");
      }),
    );
  });

  it("N3: a ledger that breaks is told by the AI it was asked about", async () => {
    let asked = 0;
    const ledger = quotaOf(() =>
      Effect.suspend(() =>
        (asked += 1) === 1 ? Effect.succeed({ waitMs: 5 }) : Effect.die(new Error("broken")),
      ),
    );
    // Its claim comes first, so a place left over would be that of b1.
    const flow = par({ b: check("b1"), a: ai("pa") }, { join: "all" });
    await staged(flow, (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive("all", ledger);
        yield* TestClock.adjust(5);
        yield* ended(fiber);
        expect(yield* lastData).toMatchObject({
          failure: "crash",
          cause: { nodeId: "pa", why: "defect" },
        });
        expect(stage.names()).toEqual([]);
      }),
    );
  });

  it("N3: a break of the loop itself, or of a claim of several, names no part", async () => {
    await staged(check("pa"), (stage) =>
      Effect.gen(function* () {
        let armed = false;
        const { context } = instrument(ReadSql, yield* ReadSql, () =>
          Effect.suspend(() => {
            if (!armed) return Effect.void;
            armed = false;
            return Effect.die(new Error("the read broke"));
          }),
        );
        const fiber = yield* stage.drive("all", context as never);
        armed = true;
        yield* PubSub.publish((yield* Bells).durable, { runId: "r", seq: 0, gseq: 0 });
        yield* ended(fiber);
        expect(yield* lastData).toEqual({ failure: "crash" });
        expect(stage.names()).toEqual([]);
      }),
    );
    await staged(par({ a: check("pa"), b: check("pb") }, { join: "all" }), (stage) =>
      Effect.gen(function* () {
        const write = yield* WriteSql;
        let transactions = 0;
        const broken = new Proxy(write, {
          get: (target, key) =>
            key !== "withTransaction"
              ? Reflect.get(target, key)
              : <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                  Effect.suspend(() =>
                    (transactions += 1) === 2
                      ? Effect.die(new Error("the claim broke"))
                      : target.withTransaction(effect),
                  ),
        });
        const context = Context.make(WriteSql, broken) as Context.Context<never>;
        yield* ended(yield* stage.drive("all", context));
        expect(yield* lastData).toEqual({ failure: "crash" });
        expect(stage.called).toEqual([]);
      }),
    );
  });
});

describe("cancels (§3)", () => {
  const race = seq(par({ a: check("pa"), b: ai("pb") }, { id: "P", join: "any" }), ai("z"));

  it("stops the loser's Box, which writes no end, and never brings it back (W0c-R1)", async () => {
    await staged(race, (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive();
        const loser = [...stage.open.keys()].find((h) => h.name === "pb")!;
        stage.end("pa");
        yield* settle;
        expect(stage.names()).toEqual(["z"]);
        expect(yield* Effect.orDie(seal(loser.execId!, "done", {}))).toEqual({
          accepted: false,
          reason: "not_running",
        });
        stage.end("z");
        yield* ended(fiber);
        const lines = brief(yield* logOf());
        expect(lines.filter((l) => /^(node\.(failed|completed)|exec).*:pb/.test(l))).toEqual([
          "node.failed:pb:cancelled",
        ]);
        expect(lines.filter((l) => l === "actor.finished:pb")).toHaveLength(1);
        expect(lines.at(-1)).toBe("run.completed");
      }),
    );
  });

  for (const first of ["pa", "pb"] as const) {
    it(`ends each part once when both end together, ${first} first`, async () => {
      await staged(race, (stage) =>
        Effect.gen(function* () {
          const fiber = yield* stage.drive();
          stage.end(first);
          stage.end(first === "pa" ? "pb" : "pa");
          yield* settle;
          stage.end("z");
          yield* ended(fiber);
          const lines = brief(yield* logOf());
          for (const id of ["pa", "pb"]) {
            const ends = lines.filter((l) =>
              new RegExp(`^node\\.(failed|completed):${id}`).test(l),
            );
            expect(ends).toHaveLength(1);
          }
          expect(lines.filter((l) => l === "actor.finished:pb")).toHaveLength(1);
          expect(lines.filter((l) => l === "join.resolved:P")).toHaveLength(1);
          expect(lines.at(-1)).toBe("run.completed");
        }),
      );
    });
  }

  it("a loser that fails as it is cancelled leaves one end and one actor.finished", async () => {
    await staged(race, (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive();
        stage.end("pa");
        stage.tell("pb", { t: "fail", failure: "timeout" });
        yield* settle;
        stage.end("z");
        yield* ended(fiber);
        const lines = brief(yield* logOf());
        expect(lines.filter((l) => l.startsWith("node.failed:pb"))).toHaveLength(1);
        expect(lines.filter((l) => l === "actor.finished:pb")).toHaveLength(1);
        expect(lines.at(-1)).toBe("run.completed");
      }),
    );
  });

  it("a loser that fails between the cancel and its interruption closes no actor twice", async () => {
    await staged(race, (stage) =>
      Effect.gen(function* () {
        const write = yield* WriteSql;
        const committed = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        // Holds the loop right after the commit that writes the cancel and the join.
        const isJoined = Effect.map(logOf(), (log) => log.at(-1)!.type === "join.resolved");
        const slow = new Proxy(write, {
          get: (target, key) =>
            key !== "withTransaction"
              ? Reflect.get(target, key)
              : <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                  Effect.tap(target.withTransaction(effect), () =>
                    isJoined.pipe(
                      Effect.flatMap((joined) =>
                        joined
                          ? Effect.andThen(
                              Deferred.succeed(committed, undefined),
                              Deferred.await(release),
                            )
                          : Effect.void,
                      ),
                    ),
                  ),
        });
        const context = Context.make(WriteSql, slow) as Context.Context<never>;
        const store = yield* Effect.context<ReadSql>();
        const fiber = yield* stage.drive("all", Context.merge(store, context));
        stage.end("pa");
        yield* Deferred.await(committed);
        stage.tell("pb", { t: "fail", failure: "timeout" });
        yield* settle;
        expect(stage.names()).toEqual([]);
        yield* Deferred.succeed(release, undefined);
        yield* settle;
        stage.end("z");
        yield* ended(fiber);
        const lines = brief(yield* logOf());
        expect(lines.filter((l) => l === "actor.finished:pb")).toHaveLength(1);
        expect(lines.at(-1)).toBe("run.completed");
      }),
    );
  });

  it("waits for a submission the store took, and joins after its seal", async () => {
    await staged(race, (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive();
        stage.tell("pb", { t: "submit", port: "done" });
        yield* settle;
        stage.end("pa");
        yield* settle;
        expect(stage.names()).toEqual(["pb"]);
        expect(brief(yield* logOf())).not.toContain("join.resolved:P");
        stage.end("pb");
        yield* settle;
        stage.end("z");
        yield* ended(fiber);
        const lines = brief(yield* logOf());
        expect(at(lines, "node.completed:pb:done")).toBeLessThan(at(lines, "join.resolved:P"));
        expect(lines.at(-1)).toBe("run.completed");
      }),
    );
  });

  it("a cancelled run stops every Box and writes nothing more", async () => {
    await staged(par({ a: ai("pa"), b: check("pb") }, { join: "all" }), (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive();
        yield* Effect.orDie(append("r", [{ type: "run.cancelled", scope: [], data: {} }]));
        yield* ended(fiber);
        expect(stage.names()).toEqual([]);
        expect(statusOf(yield* logOf())).toBe("run.cancelled");
      }),
    );
  });

  it("a broken part ends the run and stops every other Box", async () => {
    await staged(par({ a: ai("pa"), b: check("pb"), c: ai("pc") }, { join: "any" }), (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive();
        stage.tell("pb", { t: "defect" });
        const end = yield* ended(fiber);
        expect(end !== "stuck" && Exit.isFailure(end as never)).toBe(true);
        expect(stage.names()).toEqual([]);
        expect((yield* logOf()).at(-1)).toMatchObject({
          type: "run.failed",
          data: { failure: "crash", cause: { nodeId: "pb", why: "defect" } },
        });
      }),
    );
  });

  it("a driver that lost its lease stops every Box and writes no end", async () => {
    await staged(par({ a: ai("pa"), b: check("pb") }, { join: "all" }), (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive();
        const before = (yield* logOf()).length;
        const sql = yield* WriteSql;
        yield* Effect.orDie(sql`UPDATE drive_leases SET generation = generation + 1`);
        yield* TestClock.adjust(10_000);
        const end = yield* ended(fiber);
        expect(end !== "stuck" && Exit.isFailure(end as never)).toBe(true);
        expect(stage.names()).toEqual([]);
        expect(yield* logOf()).toHaveLength(before);
      }),
    );
  });

  it("stops looking for a map's items once the join is in", async () => {
    let stopped = false;
    const items = map({ sourceId: "files" }, ai("m"), {
      id: "M",
      keySelectorId: "path",
      maxItems: 4,
    });
    await staged(
      seq(par({ a: check("pa"), b: items }, { id: "P", join: "any" }), check("z")),
      (stage) =>
        Effect.gen(function* () {
          const fiber = yield* stage.drive();
          stage.end("pa");
          yield* settle;
          expect([stage.names(), stopped]).toEqual([["z"], true]);
          stage.end("z");
          yield* ended(fiber);
          const lines = brief(yield* logOf());
          expect(lines).not.toContain("map.expanded:M");
          expect(lines.at(-1)).toBe("run.completed");
        }),
      {
        expanding: Effect.never.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              stopped = true;
            }),
          ),
        ),
      },
    );
  });

  it("an attempt the broker failed is over before its retry starts", async () => {
    const retried = ai("pa", { retry: { max: 1, on: ["schema_unmet"] } });
    await staged(par({ a: retried, b: ai("pb") }, { join: "all" }), (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive();
        const { execId } = [...stage.open.keys()].find((h) => h.name === "pa")!;
        yield* Effect.orDie(rejectSubmission(execId!, ["bad"]));
        yield* Effect.orDie(rejectSubmission(execId!, ["bad"]));
        yield* settle;
        expect(stage.called).toEqual(["pa", "pb"]);
        stage.tell("pa", { t: "fail", failure: "no_submit" });
        yield* settle;
        expect(stage.called).toEqual(["pa", "pb", "pa"]);
        const log = yield* logOf();
        const own = brief(log.filter((e) => e.execId === execId));
        expect(own.slice(-2)).toEqual(["node.failed:pa:schema_unmet", "actor.finished:pa"]);
        // What the first attempt used still counts.
        expect(log.some((e) => e.type === "usage.reported" && e.nodeId === "pa")).toBe(true);
        stage.end("pa");
        stage.end("pb");
        yield* ended(fiber);
        expect(statusOf(yield* logOf())).toBe("run.completed");
      }),
    );
  });
});

describe("the wake-up bell (§4-1 rule (iv))", () => {
  it("reads nothing while nothing happens, and hears a writer with bells of its own", async () => {
    await staged(par({ a: ai("pa"), b: ai("pb") }, { join: "all" }), (stage) =>
      Effect.gen(function* () {
        const { counter, context } = instrument(ReadSql, yield* ReadSql);
        const fiber = yield* stage.drive("all", context as never);
        const before = counter.statements;
        yield* settle;
        yield* settle;
        expect(counter.statements).toBe(before);
        yield* Effect.orDie(append("r", [{ type: "run.cancelled", scope: [], data: {} }])).pipe(
          Effect.provide(bellsLayer, { local: true }),
        );
        expect(yield* ended(fiber)).toBe("stuck");
        yield* TestClock.adjust(1000);
        expect(yield* ended(fiber)).not.toBe("stuck");
        expect(stage.names()).toEqual([]);
      }),
    );
  });

  it("misses no bell under a flood from other runs", async () => {
    await staged(par({ a: ai("pa"), b: ai("pb") }, { join: "all" }), (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive();
        const { durable } = yield* Bells;
        yield* Effect.orDie(append("r", [{ type: "run.cancelled", scope: [], data: {} }]));
        for (let i = 0; i < 600; i += 1) {
          yield* PubSub.publish(durable, { runId: "other", seq: i, gseq: i });
        }
        expect(yield* ended(fiber)).not.toBe("stuck");
      }),
    );
  });
});

describe("maxConcurrent (§6)", () => {
  it("runs as many branches of a par at once, and the shadow beside them", async () => {
    const flow = par(
      { a: ai("pa"), sh: shadow(ai("x")), b: ai("pb"), c: ai("pc") },
      { join: "all", maxConcurrent: 2 },
    );
    await staged(flow, (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive();
        expect(stage.names()).toEqual(["pa", "pb", "x"]);
        // The main line starts first.
        expect(stage.called.at(-1)).toBe("x");
        stage.end("x");
        yield* settle;
        expect(stage.names()).toEqual(["pa", "pb"]);
        stage.end("pb");
        yield* settle;
        expect(stage.names()).toEqual(["pa", "pc"]);
        stage.end("pa");
        stage.end("pc");
        yield* ended(fiber);
        expect(statusOf(yield* logOf())).toBe("run.completed");
      }),
    );
  });

  it("counts a map's items, not their parts, and finishes an item before it starts another", async () => {
    const flow = map(
      { sourceId: "files" },
      seq(ai("m1"), par({ a: ai("ma"), b: ai("mb") }, { join: "all" })),
      { id: "M", keySelectorId: "path", maxItems: 4, maxConcurrent: 2 },
    );
    await staged(
      flow,
      (stage) =>
        Effect.gen(function* () {
          const fiber = yield* stage.drive();
          expect(stage.names()).toEqual(["m1@k1", "m1@k2"]);
          stage.end("m1@k2");
          yield* settle;
          expect(stage.names()).toEqual(["m1@k1", "ma@k2", "mb@k2"]);
          stage.end("ma@k2");
          stage.end("mb@k2");
          yield* settle;
          expect(stage.names()).toEqual(["m1@k1", "m1@k3"]);
          for (const k of ["k1", "k3"]) {
            stage.end(`m1@${k}`);
            yield* settle;
            stage.end(`ma@${k}`);
            stage.end(`mb@${k}`);
            yield* settle;
          }
          yield* ended(fiber);
          expect(statusOf(yield* logOf())).toBe("run.completed");
        }),
      { keys: ["k1", "k2", "k3"] },
    );
  });
});

describe("the zero-slot wait (§6)", () => {
  it("holds back one start and no other, and drops it when the join is in", async () => {
    const flow = seq(par({ a: ai("pa"), b: check("pb") }, { id: "P", join: "any" }), check("z"));
    let asked = 0;
    const ledger = quotaOf(() => Effect.sync(() => ((asked += 1), { waitMs: 30_000 })));
    await staged(flow, (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive("all", ledger);
        expect(stage.names()).toEqual(["pb"]);
        stage.end("pb");
        yield* settle;
        expect(stage.names()).toEqual(["z"]);
        yield* TestClock.adjust(60_000);
        yield* settle;
        expect(asked).toBe(1);
        stage.end("z");
        yield* ended(fiber);
        const lines = brief(yield* logOf());
        expect(lines.filter((l) => l.endsWith(":pa"))).toEqual([]);
        expect(lines.at(-1)).toBe("run.completed");
      }),
    );
  });

  it("asks again when the wait is over, not at each bell, and claims with a new execId", async () => {
    const flow = par({ a: ai("pa"), b: ai("pb"), c: check("pc") }, { join: "all" });
    let asked = 0;
    const ledger = quotaOf(() =>
      Effect.sync(() => {
        asked += 1;
        return asked === 1 ? { waitMs: 5_000 } : "go";
      }),
    );
    await staged(flow, (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive("all", ledger);
        expect(stage.names()).toEqual(["pb", "pc"]);
        stage.tell("pb", { t: "activity" });
        stage.end("pc");
        yield* TestClock.adjust(4_999);
        yield* settle;
        expect([stage.names(), asked]).toEqual([["pb"], 2]);
        yield* TestClock.adjust(1);
        yield* settle;
        expect([stage.names(), asked]).toEqual([["pa", "pb"], 3]);
        const ids = (yield* logOf()).flatMap((e) => (e.type === "node.started" ? [e.execId] : []));
        expect(ids).toEqual(["r:x1.2:pb", undefined, "r:x2:pa"]);
        stage.end("pa");
        stage.end("pb");
        yield* ended(fiber);
        expect(statusOf(yield* logOf())).toBe("run.completed");
      }),
    );
  });

  it("a waiting branch holds no slot of its par, and is asked about again once it has one", async () => {
    const flow = par(
      { a: ai("pa"), b: check("pb"), c: check("pc") },
      { join: "all", maxConcurrent: 2 },
    );
    let asked = 0;
    const ledger = quotaOf(() =>
      Effect.sync(() => ((asked += 1) === 1 ? { waitMs: 5_000 } : ("go" as const))),
    );
    await staged(flow, (stage) =>
      Effect.gen(function* () {
        const { counter, context } = instrument(ReadSql, yield* ReadSql);
        const fiber = yield* stage.drive("all", Context.merge(ledger, context as never));
        expect(stage.names()).toEqual(["pb", "pc"]);
        yield* TestClock.adjust(5_000);
        yield* settle;
        // Past its wait, but both slots are taken: nothing to ask, and nothing to look at.
        const before = counter.statements;
        yield* settle;
        expect([asked, counter.statements]).toEqual([1, before]);
        stage.end("pb");
        yield* settle;
        expect([stage.names(), asked]).toEqual([["pa", "pc"], 2]);
        stage.end("pa");
        stage.end("pc");
        yield* ended(fiber);
        expect(statusOf(yield* logOf())).toBe("run.completed");
      }),
    );
  });
});

describe("a slot that frees up (§6)", () => {
  it("goes to a branch already begun before one that waited for quota", async () => {
    const flow = par(
      { a: ai("pa"), b: seq(check("b1"), check("b2")), c: check("pc") },
      { join: "all", maxConcurrent: 2 },
    );
    let asked = 0;
    const ledger = quotaOf(() =>
      Effect.sync(() => ((asked += 1) === 1 ? { waitMs: 5_000 } : ("go" as const))),
    );
    await staged(flow, (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive("all", ledger);
        yield* TestClock.adjust(5_000);
        stage.end("b1");
        yield* settle;
        expect(stage.names()).toEqual(["b2", "pc"]);
        stage.end("b2");
        yield* settle;
        expect(stage.names()).toEqual(["pa", "pc"]);
        stage.end("pa");
        stage.end("pc");
        yield* ended(fiber);
        expect(statusOf(yield* logOf())).toBe("run.completed");
      }),
    );
  });
});

describe("what an AI is told of the branches beside it (§9)", () => {
  /** What `name` was given to read: `node.port` of each answer and `node=status` of each check. */
  const told = (stage: Stage, name: string) => {
    const { ports, checks, gates } = stage.asked.get(name)!.input;
    const round = (scope: ReadonlyArray<{ readonly kind: string; readonly iteration?: number }>) =>
      scope.flatMap((s) => (s.kind === "loop" ? [`#${s.iteration}`] : [])).join("");
    return [
      ...ports.map((p) => `${p.nodeId}.${p.port}${round(p.scope)}`),
      ...checks.map((c) => `${c.nodeId}=${c.status}${round(c.scope)}`),
      ...gates.map((g) => `${g.nodeId}:${g.port}${round(g.scope)}`),
    ].toSorted();
  };

  for (const maxConcurrent of [undefined, 1] as const) {
    it(`no answer nor check of another branch, until the join (maxConcurrent ${maxConcurrent})`, async () => {
      const flow = seq(
        ai("p0"),
        par(
          { a: seq(ai("a1"), check("a2")), b: seq(check("b1"), ai("b2")) },
          { join: "all", ...(maxConcurrent === undefined ? {} : { maxConcurrent }) },
        ),
        ai("z"),
      );
      await staged(flow, (stage) =>
        Effect.gen(function* () {
          const fiber = yield* stage.drive();
          for (const name of ["p0", "a1", "a2", "b1", "b2"]) {
            stage.end(name);
            yield* settle;
          }
          expect(told(stage, "b2")).toEqual(["b1=pass", "p0.done"]);
          expect(told(stage, "z")).toEqual(["a1.done", "a2=pass", "b1=pass", "b2.done", "p0.done"]);
          stage.end("z");
          yield* ended(fiber);
          expect(statusOf(yield* logOf())).toBe("run.completed");
        }),
      );
    });
  }

  it("nothing of another item of a map, nor of the branches around it", async () => {
    const items = map({ sourceId: "files" }, seq(ai("m1"), ai("m2")), {
      id: "M",
      keySelectorId: "path",
      maxItems: 4,
    });
    await staged(par({ a: items, b: ai("pb") }, { join: "all" }), (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive();
        stage.end("pb");
        stage.end("m1@k1");
        yield* settle;
        stage.end("m1@k2");
        yield* settle;
        const read = stage.asked.get("m2@k2")!.input.ports;
        expect(read.map((p) => [p.nodeId, p.scope.at(-1)])).toEqual([
          ["m1", { kind: "map", node: "M", key: "k2" }],
        ]);
        for (const name of ["m2@k1", "m2@k2"]) stage.end(name);
        yield* ended(fiber);
        expect(statusOf(yield* logOf())).toBe("run.completed");
      }),
    );
  });

  for (const order of [
    ["a1", "a2", "b1", "b2", "c1"],
    ["c1", "b1", "b2", "a1", "a2"],
  ]) {
    it(`the branches in the spec's order, whoever ended first (${order.join()})`, async () => {
      const flow = seq(
        ai("p0"),
        par(
          { b: seq(ai("b1"), check("b2")), a: seq(ai("a1"), check("a2")), c: ai("c1") },
          { join: "all" },
        ),
        ai("z"),
      );
      await staged(flow, (stage) =>
        Effect.gen(function* () {
          const fiber = yield* stage.drive();
          for (const name of ["p0", ...order]) {
            stage.end(name);
            yield* settle;
          }
          const { ports, checks } = stage.asked.get("z")!.input;
          expect(ports.map((p) => p.nodeId)).toEqual(["p0", "b1", "a1", "c1"]);
          expect(checks.map((c) => c.nodeId)).toEqual(["b2", "a2"]);
          stage.end("z");
          yield* ended(fiber);
        }),
      );
    });
  }

  it("the last round's answers of every branch, though a branch beside answered in this one", async () => {
    const flow = loop(
      { id: "L", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 2 },
      seq(par({ a: ai("a1"), b: ai("b1") }, { join: "all", maxConcurrent: 1 }), check("t")),
      { repeatOn: ["fail"] },
    );
    await staged(flow, (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive();
        stage.end("a1");
        yield* settle;
        expect(told(stage, "b1")).toEqual([]);
        stage.end("b1");
        yield* settle;
        stage.end("t", "fail");
        yield* settle;
        expect(told(stage, "a1")).toEqual(["a1.done#1", "b1.done#1", "t=fail#1"]);
        stage.end("a1");
        yield* settle;
        expect(told(stage, "b1")).toEqual(["a1.done#1", "b1.done#1", "t=fail#1"]);
        stage.end("b1");
        yield* settle;
        stage.end("t");
        yield* ended(fiber);
        expect(statusOf(yield* logOf())).toBe("run.completed");
      }),
    );
  });

  it("a shadow reads what came before it, not the branches it runs beside", async () => {
    const flow = par(
      { a: seq(ai("a1"), shadow(ai("x"))), b: ai("b1"), c: ai("c1") },
      { join: "all" },
    );
    await staged(flow, (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive();
        for (const name of ["b1", "a1"]) {
          stage.end(name);
          yield* settle;
        }
        expect(told(stage, "x")).toEqual(["a1.done"]);
        for (const name of ["x", "c1"]) stage.end(name);
        yield* ended(fiber);
        expect(statusOf(yield* logOf())).toBe("run.completed");
      }),
    );
  });
});

describe("AIs that run one at a time (§10)", () => {
  const lane = () => "one";

  it("holds the next one back unclaimed, and nothing else, with no clock", async () => {
    const flow = par(
      { a: ai("pa"), b: ai("pb"), c: check("pc"), d: check("pd") },
      { join: "all", maxConcurrent: 2 },
    );
    let asked = 0;
    const ledger = quotaOf(() => Effect.sync(() => ((asked += 1), "go" as const)));
    await staged(
      flow,
      (stage) =>
        Effect.gen(function* () {
          const fiber = yield* stage.drive("all", ledger);
          // pb takes no slot of the par, is not in the log, and its quota is not asked about.
          expect([stage.names(), asked]).toEqual([["pa", "pc"], 1]);
          expect(brief(yield* logOf()).filter((l) => l.endsWith(":pb"))).toEqual([]);
          stage.end("pc");
          yield* settle;
          expect(stage.names()).toEqual(["pa", "pd"]);
          yield* TestClock.adjust(4_000);
          stage.end("pa");
          yield* settle;
          expect([stage.names(), asked]).toEqual([["pb", "pd"], 2]);
          // Its time began now, not with pa's.
          const left = (name: string) => stage.asked.get(name)!.deadline;
          expect(left("pb") - left("pa")).toBe(4_000);
          for (const name of ["pb", "pd"]) stage.end(name);
          yield* ended(fiber);
          expect(statusOf(yield* logOf())).toBe("run.completed");
        }),
      { lane },
    );
  });

  it("goes to the main line before a shadow", async () => {
    const flow = par({ s: shadow(ai("x")), a: ai("pa") }, { join: "all" });
    await staged(
      flow,
      (stage) =>
        Effect.gen(function* () {
          const fiber = yield* stage.drive();
          expect(stage.names()).toEqual(["pa"]);
          stage.end("pa");
          yield* ended(fiber);
          // The main line is over: the shadow never starts (§3).
          expect(stage.called).toEqual(["pa"]);
          expect(statusOf(yield* logOf())).toBe("run.completed");
        }),
      { lane },
    );
  });

  it("is free once the AI that held it was cancelled, and one held back is dropped with its join", async () => {
    const race = par({ a: ai("pa"), b: ai("pb"), c: check("pc") }, { id: "P", join: "any" });
    await staged(
      seq(race, ai("z")),
      (stage) =>
        Effect.gen(function* () {
          const fiber = yield* stage.drive();
          expect(stage.names()).toEqual(["pa", "pc"]);
          stage.end("pc");
          yield* settle;
          expect(stage.names()).toEqual(["z"]);
          stage.end("z");
          yield* ended(fiber);
          expect(stage.called).toEqual(["pa", "pc", "z"]);
          expect(statusOf(yield* logOf())).toBe("run.completed");
        }),
      { lane },
    );
  });
});

describe("an AI's deadline (§11)", () => {
  it("is one instant: the store takes no submission from it on, and the part is told it", async () => {
    await staged(ai("pa"), (stage) =>
      Effect.gen(function* () {
        // A clock that has moved on at each look.
        const real = yield* Clock.Clock;
        let now = 1_000;
        const ticking = new Proxy(real, {
          get: (target, key) =>
            key === "currentTimeMillis"
              ? Effect.sync(() => (now += 10))
              : key === "currentTimeMillisUnsafe"
                ? () => (now += 10)
                : Reflect.get(target, key),
        });
        const fiber = yield* stage.drive("all", Context.make(Clock.Clock, ticking) as never);
        const [row] = yield* Effect.orDie(
          (yield* ReadSql)<{ readonly at: number }>`SELECT expires_at AS at FROM executions`,
        );
        expect(stage.asked.get("pa")!.deadline).toBe(row!.at);
        stage.end("pa");
        yield* ended(fiber);
      }),
    );
  });
});

describe("the head move alone", () => {
  it("starts what heads the list, though a join further on is decided", async () => {
    const flow = par({ a: seq(ai("pa"), shadow(ai("x"))), b: ai("pb") }, { join: "any" });
    await staged(flow, (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive("head");
        stage.end("pa");
        yield* settle;
        expect(stage.names()).toEqual(["x"]);
        stage.end("x");
        yield* ended(fiber);
        expect(stage.called).toEqual(["pa", "x"]);
        expect(statusOf(yield* logOf())).toBe("run.completed");
      }),
    );
  });

  it("runs one part at a time, in the list's order", async () => {
    const flow = on(par({ a: ai("pa"), b: check("pb"), c: ai("pc") }, { join: "all" }), {
      reject: ai("z"),
    });
    await staged(flow, (stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive("head");
        for (const name of ["pa", "pb", "pc"]) {
          expect(stage.names()).toEqual([name]);
          stage.end(name);
          yield* settle;
        }
        yield* ended(fiber);
        expect(statusOf(yield* logOf())).toBe("run.completed");
      }),
    );
  });
});
