import { describe, expect, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { drive } from "../../src/engine/drive.ts";
import {
  AiExecutor,
  BrokerHost,
  GateDesk,
  MapSource,
  PartDefect,
  Secrets,
  Shipper,
  ToolRunner,
} from "../../src/engine/services.ts";
import { startRun } from "../../src/engine/start.ts";
import { compileGraph, step } from "../../src/ir/dsl.ts";
import { readRunEvents, readSnapshot } from "../../src/store/events.ts";
import { ReadSql, WriteSql } from "../../src/store/sql.ts";
import { ENV } from "../support/hand-log.ts";
import { instrument, type Store, withStore } from "../support/harness.ts";
import { customTool, NON_ANTHROPIC_CAST, STRICT_OBJ } from "../support/sim-plans.ts";

/*
 * drive-cancel round 2, R2-B1: a part that broke ends the run (run.failed, or run.cancelled
 * while a Gate waits) and the drive returns the part's cause. A lease renewal that runs
 * between that end and the return must not take the drive's own end for another writer's
 * and return it as a success.
 */

type Which = "tool" | "gate" | "die";

/**
 * "none": no renewal between the end and the return. "after": the renewal starts after the
 * end is committed. "during" (audit 3c B5): the renewal starts reading the snapshot before
 * the part breaks, and the read returns only after the end is committed.
 */
type When = "none" | "after" | "during";

const once = (which: Which, when: When) =>
  withStore(
    Effect.gen(function* () {
      const graph = yield* Effect.orDie(
        compileGraph(
          step(
            which === "gate"
              ? {
                  kind: "gate",
                  id: "g",
                  label: "g",
                  station: "control_tower",
                  portJsonSchemas: { approve: STRICT_OBJ },
                }
              : customTool("t", "ct"),
          ),
        ),
      );
      yield* startRun({
        runId: "r",
        graph,
        cast: NON_ANTHROPIC_CAST,
        policy: { visibility: "private" },
        mode: "live",
        env: ENV,
      });
      let armed = false;
      let hit = false;
      let renewed = 0;
      const release = yield* Deferred.make<void>();
      let reading = false;
      const reads = yield* ReadSql;
      // In "during", the first snapshot read after the part starts waits for the release.
      const slow = new Proxy(reads, {
        apply: (target, self, args) => {
          const read = Reflect.apply(target, self, args) as Effect.Effect<unknown>;
          const text = (args[0] as ReadonlyArray<string>).join("?");
          if (when !== "during" || !armed || reading || !text.includes("reduced_state_json")) {
            return read;
          }
          reading = true;
          return Effect.andThen(Deferred.await(release), read);
        },
      });
      // The part breaks just before the first renewal is due (the lease is 30 s).
      const broken = () =>
        Effect.gen(function* () {
          armed = true;
          yield* TestClock.adjust(when === "during" ? 10_000 : 9_999);
          return yield* which === "die"
            ? Effect.die("broken")
            : Effect.fail(new PartDefect({ reason: "broken" }));
        });
      const store = yield* Effect.context<Store>();
      // Once the run's end is committed, the next look at the lease moves the clock 1 ms:
      // the renewal runs once between the end and the return.
      const { context } = instrument(WriteSql, yield* WriteSql, (sql) =>
        Effect.gen(function* () {
          if (sql.includes("RETURNING generation")) renewed += 1;
          if (!armed || hit || !sql.includes("FROM drive_leases")) return;
          const status = Option.getOrThrow(
            yield* readSnapshot("r").pipe(Effect.provide(store), Effect.orDie),
          ).state.status;
          if (status !== "failed" && status !== "cancelled") return;
          hit = true;
          if (when === "after") yield* TestClock.adjust(1);
          if (when === "during") {
            yield* Deferred.succeed(release, undefined);
            for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
          }
        }),
      );
      const parts = Layer.mergeAll(
        Layer.succeed(AiExecutor, { run: broken, seal: broken }),
        Layer.succeed(ToolRunner, {
          check: broken,
          fingerprint: Effect.succeed({
            toolchainDigest: ENV.toolchainDigest,
            depsDigest: ENV.depsDigest,
          }),
        }),
        Layer.succeed(GateDesk, { present: broken }),
        Layer.succeed(Shipper, { ship: broken }),
        Layer.succeed(MapSource, { keys: broken }),
        Layer.succeed(BrokerHost, { open: () => Effect.die("not called") }),
        Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
      );
      const exit = yield* Effect.exit(
        drive("r", "live").pipe(
          Effect.provide(parts),
          Effect.provide(context),
          Effect.provideService(ReadSql, slow),
        ),
      );
      const log = yield* Effect.orDie(readRunEvents("r", 0));
      return {
        hit: hit && (when !== "during" || reading),
        renewed: renewed > 0,
        ret: Exit.isSuccess(exit)
          ? `success ${exit.value.run.status}`
          : exit.cause.reasons
              .map((r) =>
                Cause.isFailReason(r)
                  ? (r.error as { reason: string }).reason
                  : Cause.isDieReason(r)
                    ? String(r.defect)
                    : "interrupt",
              )
              .join(","),
        last: log.at(-1)!.type,
      };
    }),
  );

describe("R2-B1: a renewal never hides the drive's own end of a broken part", () => {
  for (const [which, last] of [
    ["tool", "run.failed"],
    ["gate", "run.cancelled"],
    ["die", "run.failed"],
  ] as const) {
    it(`returns the cause of a broken ${which}, with or without a renewal after the end`, async () => {
      const ret = "broken";
      expect(await once(which, "none")).toEqual({ hit: true, renewed: false, ret, last });
      expect(await once(which, "after")).toEqual({ hit: true, renewed: true, ret, last });
      // Audit 3c B5: the renewal's read of the snapshot began before the end.
      expect(await once(which, "during")).toEqual({ hit: true, renewed: true, ret, last });
    });
  }
});
