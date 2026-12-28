import { describe, expect, it } from "@effect/vitest";
import { Clock, Effect, Exit, Layer } from "effect";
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
import { compileGraph, step } from "../../src/ir/dsl.ts";
import type { Flow } from "../../src/ir/types.ts";
import type { DurableEvent } from "../../src/schema/types.ts";
import { append, type Bells, readRunEvents } from "../../src/store/events.ts";
import type { ReadSql, WriteSql } from "../../src/store/sql.ts";
import { startFor } from "../support/created.ts";
import { withStore } from "../support/harness.ts";
import { customAi, customTool, NON_ANTHROPIC_CAST } from "../support/sim-plans.ts";

/*
 * Rule (iii) (docs/design/m2-w0c-engine.md §4-1; contract audit H2): a write the store
 * refuses because another writer moved the run on (a cancel, a seal, a broker's failure) is
 * no defect. The driver folds the log again and decides again; it never writes
 * run.failed{crash} for it, and the run ends the way the other writer left it.
 */

type Store = WriteSql | ReadSql | Bells;

const cancel = (store: import("effect").Context.Context<Store>) =>
  append("r", [{ type: "run.cancelled", scope: [], data: {} }]).pipe(
    Effect.provide(store),
    Effect.orDie,
    Effect.asVoid,
  );

const partsWith = (
  store: import("effect").Context.Context<Store>,
  over: {
    readonly ai?: AiExecutor["Service"];
    readonly tool?: ToolRunner["Service"];
  },
) =>
  Layer.mergeAll(
    Layer.succeed(
      AiExecutor,
      over.ai ?? { run: () => Effect.die("not called"), seal: () => Effect.die("not called") },
    ),
    Layer.succeed(
      ToolRunner,
      over.tool ?? {
        check: () => Effect.succeed({ _tag: "exited" as const, port: "pass" }),
        fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
      },
    ),
    Layer.succeed(GateDesk, {
      present: ({ scope, node, gateId }) =>
        append("r", [
          { type: "gate.resolved", scope, nodeId: node.id, data: { gateId, port: "approve" } },
        ]).pipe(Effect.provide(store), Effect.orDie, Effect.asVoid),
    }),
    Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
    Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
    Layer.succeed(BrokerHost, {
      open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
    }),
    Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
  );

const runIt = (
  flow: Flow,
  parts: (store: import("effect").Context.Context<Store>) => Parameters<typeof partsWith>[1],
  clock?: (
    store: import("effect").Context.Context<Store>,
    real: Clock.Clock,
  ) => Clock.Clock["currentTimeMillis"],
) =>
  withStore(
    Effect.gen(function* () {
      const ir = yield* Effect.orDie(compileGraph(flow));
      yield* startFor(ir, { cast: NON_ANTHROPIC_CAST });
      const store = yield* Effect.context<Store>();
      const real = yield* Clock.Clock;
      const now = clock?.(store, real);
      const exit = yield* Effect.exit(
        drive("r", "simulate").pipe(
          Effect.provide(partsWith(store, parts(store))),
          Effect.provideService(
            Clock.Clock,
            now === undefined
              ? real
              : new Proxy(real, {
                  get: (target, key) =>
                    key === "currentTimeMillis" ? now : Reflect.get(target, key),
                }),
          ),
        ),
      );
      const log: ReadonlyArray<DurableEvent> = yield* Effect.orDie(readRunEvents("r", 0));
      return { ok: Exit.isSuccess(exit), types: log.map((e) => e.type), last: log.at(-1) };
    }),
  );

describe("rule (iii): a refused write is folded again, never a crash", () => {
  it("ends cancelled when the run is cancelled while an AI runs", async () => {
    const out = await runIt(step(customAi("x", "@codex_dev")), (store) => ({
      ai: {
        run: () =>
          cancel(store).pipe(
            Effect.as({
              _tag: "failed" as const,
              failure: "timeout" as const,
              tokens: 0,
              costUsd: 0,
            }),
          ),
        seal: () => Effect.die("not called"),
      },
    }));
    expect(out.ok).toBe(true);
    expect(out.types.at(-1)).toBe("run.cancelled");
    expect(out.types).not.toContain("run.failed");
  });

  it("ends cancelled when the run is cancelled while a check runs", async () => {
    const out = await runIt(step(customTool("t", "ct")), (store) => ({
      tool: {
        check: () => cancel(store).pipe(Effect.as({ _tag: "exited" as const, port: "pass" })),
        fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
      },
    }));
    expect(out.ok).toBe(true);
    expect(out.types.at(-1)).toBe("run.cancelled");
    expect(out.types).not.toContain("run.failed");
  });
});

describe("rule (iii): only a refusal is folded again", () => {
  it("ends cancelled when the run is cancelled between an AI's claim and its execution's row", async () => {
    let runs = 0;
    let isCancelled = false;
    const out = await runIt(
      step(customAi("x", "@codex_dev")),
      () => ({
        ai: {
          run: () =>
            Effect.sync(() => {
              runs += 1;
              return {
                _tag: "failed" as const,
                failure: "timeout" as const,
                tokens: 0,
                costUsd: 0,
              };
            }),
          seal: () => Effect.die("not called"),
        },
      }),
      // The attempt's deadline is the first look at the clock once the claim is in the log.
      (store, real) =>
        Effect.gen(function* () {
          if (!isCancelled) {
            const log = yield* readRunEvents("r", 0).pipe(Effect.provide(store), Effect.orDie);
            if (log.some((e) => e.type === "node.started")) {
              isCancelled = true;
              yield* cancel(store);
            }
          }
          return yield* real.currentTimeMillis;
        }),
    );
    expect({ ...out, runs }).toMatchObject({ ok: true, runs: 0 });
    expect(out.types.at(-1)).toBe("run.cancelled");
    expect(out.types).not.toContain("run.failed");
  });

  it("stops with a defect when the store cannot take what an AI observed", async () => {
    const out = await runIt(step(customAi("x", "@codex_dev")), () => ({
      ai: {
        run: (req) =>
          req.observe({ _tag: "activity", toolKind: "nothing known" as never }).pipe(
            Effect.as({
              _tag: "failed" as const,
              failure: "timeout" as const,
              tokens: 0,
              costUsd: 0,
            }),
          ),
        seal: () => Effect.die("not called"),
      },
    }));
    // Dropped like a refusal, the attempt would end as the timeout the part answered with.
    expect(out.ok).toBe(false);
    expect(out.types).not.toContain("node.failed");
    expect(out.last).toMatchObject({ type: "run.failed", data: { failure: "crash" } });
  });
});

describe("rule (iii): the store and the driver after a cancel (review of m2-resume)", () => {
  it("writes nothing after the run is cancelled, observations and moves included", async () => {
    const out = await runIt(step(customAi("x", "@codex_dev")), (store) => ({
      ai: {
        run: (req) =>
          cancel(store).pipe(
            Effect.andThen(req.observe({ _tag: "activity", toolKind: "read" })),
            Effect.andThen(
              req.observe({
                _tag: "quota",
                observation: {
                  vendor: "openai",
                  accountId: "sub-openai",
                  window: "seven_day",
                  status: "allowed",
                },
              }),
            ),
            Effect.as({
              _tag: "failed" as const,
              failure: "timeout" as const,
              tokens: 0,
              costUsd: 0,
            }),
          ),
        seal: () => Effect.die("not called"),
      },
    }));
    expect(out.ok).toBe(true);
    expect(out.types.at(-1)).toBe("run.cancelled");
  });

  it("stops with a defect when the store refuses a move no other writer explains", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        const ir = yield* Effect.orDie(compileGraph(step(customAi("x", "@codex_dev"))));
        yield* startFor(ir, { cast: NON_ANTHROPIC_CAST });
        // A claim cut in half (queued only): decide resumes it, the store refuses the failure.
        yield* Effect.orDie(
          append("r", [
            { type: "node.queued", scope: [], nodeId: "x", execId: "r:x1:x", attempt: 1, data: {} },
          ]),
        );
        const store = yield* Effect.context<Store>();
        const exit = yield* Effect.exit(
          drive("r", "simulate").pipe(Effect.provide(partsWith(store, {}))),
        );
        const log: ReadonlyArray<DurableEvent> = yield* Effect.orDie(readRunEvents("r", 0));
        return { exit, last: log.at(-1) };
      }),
    );
    expect(Exit.isFailure(out.exit)).toBe(true);
    expect(out.last).toMatchObject({ type: "run.failed", data: { failure: "crash" } });
  });
});
