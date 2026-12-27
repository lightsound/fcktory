import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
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
import { startRun } from "../../src/engine/start.ts";
import { compileGraph, step } from "../../src/ir/dsl.ts";
import { readRunEvents, readSnapshot } from "../../src/store/events.ts";
import { rejectSubmission } from "../../src/store/executions.ts";
import { ReadSql } from "../../src/store/sql.ts";
import { ENV } from "../support/hand-log.ts";
import { instrument, type Store, withStore } from "../support/harness.ts";
import { customAi, NON_ANTHROPIC_CAST } from "../support/sim-plans.ts";

/*
 * drive-cancel round 2, R2-N1: the broker fails the attempt (schema_unmet) between the
 * driver's last read and its own failure. The store refuses that failure (NodeNotRunning);
 * the actor still ends, once, and the usage the AI returned still counts.
 */

const once = (late: boolean) =>
  withStore(
    Effect.gen(function* () {
      const graph = yield* Effect.orDie(compileGraph(step(customAi("x", "@codex_dev"))));
      yield* startRun({
        runId: "r",
        graph,
        cast: NON_ANTHROPIC_CAST,
        policy: { visibility: "private" },
        mode: "simulate",
        env: ENV,
      });
      const store = yield* Effect.context<Store>();
      let armed: string | undefined;
      let done = false;
      // The second rejection closes the attempt (schema_unmet, two at most): before the AI
      // returns, or on the empty page that ends the driver's last read after it.
      const reject = (execId: string) =>
        rejectSubmission(execId, ["bad"]).pipe(Effect.provide(store), Effect.orDie, Effect.asVoid);
      const { context } = instrument(ReadSql, yield* ReadSql, (_sql, rows) =>
        armed === undefined || done || !Array.isArray(rows) || rows.length > 0
          ? Effect.void
          : Effect.suspend(() => {
              done = true;
              return reject(armed!);
            }),
      );
      const parts = Layer.mergeAll(
        Layer.succeed(AiExecutor, {
          run: (req) =>
            Effect.gen(function* () {
              yield* reject(req.execId);
              if (late) armed = req.execId;
              else yield* reject(req.execId);
              return {
                _tag: "failed" as const,
                failure: "timeout" as const,
                tokens: 7,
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
      );
      yield* Effect.exit(
        drive("r", "simulate").pipe(Effect.provide(parts), Effect.provide(context)),
      );
      const log = yield* Effect.orDie(readRunEvents("r", 0));
      const state = Option.getOrThrow(yield* Effect.orDie(readSnapshot("r"))).state;
      return {
        hit: late ? done : true,
        failures: log
          .filter((e) => e.type === "node.failed")
          .map((e) => (e.data as { failure: string }).failure),
        finished: log.filter((e) => e.type === "actor.finished").length,
        active: Object.values(state.actors).some((a) => a.active),
        usage: log
          .filter((e) => e.type === "usage.reported")
          .map((e) => (e.data as { tokens: number }).tokens),
      };
    }),
  );

describe("R2-N1: the actor ends once when the broker fails the attempt late", () => {
  it("ends the actor once and counts the usage, whether the broker closed before or after the last read", async () => {
    const expected = {
      hit: true,
      failures: ["schema_unmet"],
      finished: 1,
      active: false,
      usage: [7],
    };
    expect(await once(false)).toEqual(expected);
    expect(await once(true)).toEqual(expected);
  });
});
