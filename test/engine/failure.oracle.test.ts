import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import { Effect, Layer } from "effect";
import fc from "fast-check";
import { drive } from "../../src/engine/drive.ts";
import {
  AiExecutor,
  BrokerHost,
  GateDesk,
  MapSource,
  Secrets,
  Shipper,
  PartDefect,
  ToolRunner,
} from "../../src/engine/services.ts";
import { compileGraph, loop, on, seq, step } from "../../src/ir/dsl.ts";
import type { StepDef } from "../../src/ir/types.ts";
import { readRunEvents } from "../../src/store/events.ts";
import { tool } from "../support/hand-log.ts";
import { NON_ANTHROPIC_CAST, STRICT_OBJ } from "../support/sim-plans.ts";
import { withStore } from "../support/harness.ts";
import { startFor } from "../support/created.ts";

/*
 * W0c stage 8 laws (docs/design/m2-w0c-engine.md §3-6, §3-8 E7 and E8; ledger B-B12,
 * B-N3): a loop of two checks followed by a check, with generated budgets, an optional
 * onExhausted check and generated check results, against a model of the rules.
 *
 * - environment-failure-stops (E7): a check that cannot judge (inconclusive) or cannot
 *   run (a failure) stops the run there: no later round, proof or check.
 * - loop-budgets-hold (E8): a loop runs at most min(maxTotal, maxAuto) rounds in its
 *   first human round, then takes onExhausted or fails with budget_exceeded.
 *
 * Limits: one loop with automatic repeats only (human repeats are fixed cases of
 * decide.test.ts); checks only, no AI.
 */

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

const OUTCOMES = ["pass", "fail", "inconclusive", "timeout"] as const;
type Outcome = (typeof OUTCOMES)[number];

interface FailureHistory {
  readonly maxAuto: number;
  readonly maxTotal: number;
  readonly handler: boolean;
  /** The results of the checks in the order they run, repeated as needed. */
  readonly outcomes: ReadonlyArray<Outcome>;
}

const historyArb: fc.Arbitrary<FailureHistory> = fc
  .record({
    maxAuto: fc.integer({ min: 1, max: 3 }),
    extra: fc.integer({ min: 0, max: 2 }),
    handler: fc.boolean(),
    outcomes: fc.array(fc.constantFrom(...OUTCOMES), { minLength: 1, maxLength: 8 }),
  })
  .map(
    // compileGraph wants maxTotal at least maxAuto.
    ({ maxAuto, extra, handler, outcomes }) => ({
      maxAuto,
      maxTotal: maxAuto + extra,
      handler,
      outcomes,
    }),
    (h) => {
      const v = h as FailureHistory;
      return {
        maxAuto: v.maxAuto,
        extra: v.maxTotal - v.maxAuto,
        handler: v.handler,
        outcomes: [...v.outcomes],
      };
    },
  );

interface Owed {
  readonly end: string;
  readonly rounds: number;
  readonly checks: number;
  readonly afterStop: number;
}

/** The rules, run by hand: the end, the rounds, the checks started, events past a stop. */
const owed = (h: FailureHistory): Owed => {
  let calls = 0;
  let starts = 0;
  // B12: no check here writes, so every check sees one tree, and a check that passed once
  // passes from the proof cache from then on without the runner being called.
  const passed = new Set<string>();
  const next = (id: string): Outcome => {
    starts += 1;
    if (passed.has(id)) return "pass";
    const o = h.outcomes[calls++ % h.outcomes.length]!;
    if (o === "pass") passed.add(id);
    return o;
  };
  // D4: a check that cannot judge fails the run as check_inconclusive.
  const ended = (o: Outcome) =>
    o === "timeout"
      ? "failed:timeout"
      : o === "inconclusive"
        ? "failed:check_inconclusive"
        : "failed:refusal";
  const finish = (end: string, rounds: number) => ({ end, rounds, checks: starts, afterStop: 0 });
  for (let round = 1; ; round += 1) {
    let repeat = false;
    for (let i = 0; i < 2 && !repeat; i += 1) {
      const o = next(i === 0 ? "p" : "q");
      if (o === "inconclusive" || o === "timeout") return finish(ended(o), round);
      repeat = o === "fail";
    }
    if (!repeat) {
      const z = next("z");
      return finish(z === "pass" ? "completed" : ended(z), round);
    }
    if (round < h.maxTotal && round < h.maxAuto) continue;
    if (!h.handler) return finish("failed:budget_exceeded", round);
    const x = next("x");
    if (x !== "pass") return finish(ended(x), round);
    const z = next("z");
    return finish(z === "pass" ? "completed" : ended(z), round);
  }
};

type ToolDef = Extract<StepDef, { readonly kind: "tool" }>;
const check = (id: string): StepDef => ({
  ...(tool(id) as ToolDef),
  exitCodePortMap: { "0": "pass", "1": "fail", "2": "inconclusive" },
});

const never = () => Effect.fail(new PartDefect({ reason: "not called" }));

/** Runs the history with a ToolRunner that answers its results in order. */
const runHistory = (h: FailureHistory) =>
  withStore(
    Effect.gen(function* () {
      const flow = seq(
        loop(
          {
            id: "L",
            maxAuto: h.maxAuto,
            maxHuman: 0,
            maxTotal: h.maxTotal,
            stallFingerprints: 1,
            ...(h.handler ? { onExhausted: step(check("x")) } : {}),
          },
          seq(step(check("p")), step(check("q"))),
          { repeatOn: ["fail"] },
        ),
        step(check("z")),
      );
      const ir = yield* Effect.orDie(compileGraph(flow));
      yield* startFor(ir);
      let calls = 0;
      const parts = Layer.mergeAll(
        Layer.succeed(AiExecutor, { run: never, seal: never }),
        Layer.succeed(ToolRunner, {
          check: () => {
            const o = h.outcomes[calls++ % h.outcomes.length]!;
            return Effect.succeed(
              o === "timeout"
                ? { _tag: "failed" as const, failure: "timeout" as const }
                : { _tag: "exited" as const, port: o },
            );
          },
          fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
        }),
        Layer.succeed(GateDesk, { present: never }),
        Layer.succeed(Shipper, { ship: never }),
        Layer.succeed(MapSource, { keys: never }),
        Layer.succeed(BrokerHost, { open: () => Effect.die("not called") }),
        Layer.succeed(Secrets, { capability: (execId) => Effect.succeed(execId) }),
      );
      yield* drive("r", "simulate").pipe(Effect.provide(parts));
      return yield* Effect.orDie(readRunEvents("r", 0));
    }),
  );

const observed = async (h: FailureHistory): Promise<Owed> => {
  const events = await runHistory(h);
  const last = events.at(-1)!;
  const stop = events.findIndex(
    (e) =>
      e.type === "node.failed" || (e.type === "node.completed" && e.data.port === "inconclusive"),
  );
  return {
    end:
      last.type === "run.failed"
        ? `failed:${last.data.failure}`
        : last.type === "run.completed"
          ? "completed"
          : last.type,
    rounds: events.filter((e) => e.type === "loop.iteration.started").length,
    checks: events.filter((e) => e.type === "node.started").length,
    afterStop:
      stop < 0
        ? 0
        : events
            .slice(stop + 1)
            .filter(
              (e) =>
                e.type === "loop.iteration.started" ||
                e.type === "proof.issued" ||
                e.type === "node.started",
            ).length,
  };
};

oracleProperty({
  id: "environment-failure-stops",
  law: {
    statement:
      "A check that cannot judge (inconclusive) or cannot run (a timeout) stops the run where it happens: the run fails (check_inconclusive or the failure's kind) with no later round, proof or check; a check that fails (fail) repeats the loop while its budget lasts; the run ends exactly as a hand run of these rules says.",
    authority:
      "docs/architecture-blueprint.md invariant 5; docs/design/m2-w0c-engine.md §3-6, §3-8 E7, D3; ledger B-B12",
    limits:
      "One loop of two checks with automatic repeats, an optional onExhausted check and a check after it; results generated in run order; every check sees one tree, so a check that passed once passes from the proof cache (B12).",
  },
  histories: { arbitrary: historyArb, runs: 120, fixedSeeds: [20261220] },
  model: (h) => ({ end: owed(h).end, checks: owed(h).checks, afterStop: 0 }),
  driver: async (h, observe) => {
    const o = await observed(h);
    observe("stop", { end: o.end, checks: o.checks, afterStop: o.afterStop });
  },
  check: (_h, trace, expected) =>
    differs("stop", "environment-stop", valueAt(trace, "stop"), expected) ?? pass,
  owns: ["src/engine/decide.ts#decide", "src/engine/drive.ts#drive"],
});

oracleProperty({
  id: "loop-budgets-hold",
  law: {
    statement:
      "A loop that keeps failing runs at most min(maxTotal, maxAuto) rounds in its first human round; when its budget is spent it takes its onExhausted flow, or the run fails with budget_exceeded.",
    authority:
      "docs/architecture-blueprint.md invariant 2; docs/technical-decisions.md v4 #1; docs/design/m2-w0c-engine.md §3-8 E8; ledger B-N3",
    limits: "Automatic repeats only; maxAuto 1 to 3 and maxTotal up to 2 more.",
  },
  histories: { arbitrary: historyArb, runs: 120, fixedSeeds: [20261220] },
  model: (h) => ({ end: owed(h).end, rounds: owed(h).rounds }),
  driver: async (h, observe) => {
    const o = await observed(h);
    observe("budget", { end: o.end, rounds: o.rounds });
  },
  check: (_h, trace, expected) =>
    differs("budget", "loop-budget", valueAt(trace, "budget"), expected) ?? pass,
  owns: ["src/engine/decide.ts#decide"],
});

/*
 * Audit B1: a stop never takes an edge, even from a port named like its failure. An AI
 * declares a port named after the failure it keeps failing with, wired back (a loop),
 * forward (on) or not at all, with or without a retry of that failure.
 */
const STOP_FAILURES = ["timeout", "no_submit", "lease_lost", "crash"] as const;

interface StopHistory {
  readonly failure: (typeof STOP_FAILURES)[number];
  readonly wiring: "back" | "forward" | "none";
  /** The retry's max, and whether it lists this failure; null for no retry. */
  readonly retry: { readonly max: number; readonly listed: boolean } | null;
}

const stopArb: fc.Arbitrary<StopHistory> = fc.record({
  failure: fc.constantFrom(...STOP_FAILURES),
  wiring: fc.constantFrom("back" as const, "forward" as const, "none" as const),
  retry: fc.option(fc.record({ max: fc.integer({ min: 0, max: 2 }), listed: fc.boolean() }), {
    nil: null,
  }),
});

const S = STRICT_OBJ;

const runStop = (h: StopHistory) =>
  withStore(
    Effect.gen(function* () {
      const other = h.failure === "timeout" ? "no_submit" : "timeout";
      const x = step({
        kind: "ai",
        id: "x",
        executorId: "e",
        executorDigest: "d",
        label: "x",
        station: "forge",
        role: "@codex_dev",
        workspace: "readonly",
        inputJsonSchema: S,
        portJsonSchemas: { [h.failure]: S, done: S },
        timeoutMs: 1000,
        ...(h.retry === null
          ? {}
          : { retry: { max: h.retry.max, on: [h.retry.listed ? h.failure : other] } }),
      });
      const flow =
        h.wiring === "back"
          ? loop({ id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 1 }, x, {
              repeatOn: [h.failure],
            })
          : h.wiring === "forward"
            ? on(x, { [h.failure]: step(check("t")) })
            : x;
      const ir = yield* Effect.orDie(compileGraph(flow));
      yield* startFor(ir, { cast: NON_ANTHROPIC_CAST });
      const parts = Layer.mergeAll(
        Layer.succeed(AiExecutor, {
          run: () => Effect.succeed({ _tag: "failed", failure: h.failure, tokens: 0, costUsd: 0 }),
          seal: never,
        }),
        Layer.succeed(ToolRunner, {
          check: never,
          fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
        }),
        Layer.succeed(GateDesk, { present: never }),
        Layer.succeed(Shipper, { ship: never }),
        Layer.succeed(MapSource, { keys: never }),
        Layer.succeed(BrokerHost, {
          open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
        }),
        Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
      );
      yield* Effect.exit(drive("r", "simulate").pipe(Effect.provide(parts)));
      return yield* Effect.orDie(readRunEvents("r", 0));
    }),
  );

oracleProperty({
  id: "stops-take-no-edge",
  law: {
    statement:
      "An AI that keeps failing starts once plus as many retries as its retry lists that failure for, then the run fails with that failure; no edge is taken and no loop round starts after the first, even when the AI declares a port named like the failure and wires it back or forward.",
    authority: "docs/design/m2-w0c-engine.md §3-6, §4-4, D16; Codex audit 2026-12-20 (round 1) B1",
    limits:
      "One AI, alone, in a loop or before a check; four failure kinds; retry max 0 to 2, listing the failure or another one. The resumed lease_lost case is a fixed case (audit-w0c.test.ts).",
  },
  histories: { arbitrary: stopArb, runs: 60, fixedSeeds: [20261220] },
  model: (h) => ({
    starts: 1 + (h.retry?.listed === true ? h.retry.max : 0),
    edges: 0,
    rounds: h.wiring === "back" ? 1 : 0,
    end: `failed:${h.failure}`,
  }),
  driver: async (h, observe) => {
    const events = await runStop(h);
    const last = events.at(-1)!;
    observe("stop", {
      starts: events.filter((e) => e.type === "node.started").length,
      edges: events.filter((e) => e.type === "edge.traversed").length,
      rounds: events.filter((e) => e.type === "loop.iteration.started").length,
      end: last.type === "run.failed" ? `failed:${last.data.failure}` : last.type,
    });
  },
  check: (_h, trace, expected) =>
    differs("stop", "stop-takes-no-edge", valueAt(trace, "stop"), expected) ?? pass,
  owns: ["src/engine/decide.ts#decide"],
});
