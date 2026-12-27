import { describe, expect, it } from "@effect/vitest";
import { Context, Deferred, Effect } from "effect";
import { TestClock } from "effect/testing";
import { compileGraph, par, seq, step } from "../../src/ir/dsl.ts";
import type { Cast, Flow, StepDef } from "../../src/ir/types.ts";
import { QuotaLedger, quotaLedgerLayer } from "../../src/quota/ledger.ts";
import { startFor } from "../support/created.ts";
import { tool } from "../support/hand-log.ts";
import { withStore } from "../support/harness.ts";
import { customAi, NON_ANTHROPIC_CAST, STRICT_OBJ as S } from "../support/sim-plans.ts";
import { ended, logOf, makeStage, settle } from "../support/stage.ts";

/*
 * M4-1b-3 audit F1: AIs of one account side by side (docs/design/m2-contract.md §17). The
 * ledger is told how many run, so the reserve holds before their reports are in; whoever
 * waits for them is asked again as soon as one reports or ends. The clock stands still
 * unless a test moves it, so what starts did not wait for a timer.
 */

const BINDING = NON_ANTHROPIC_CAST["@codex_dev"]!;
const CAST = {
  "@codex_dev": BINDING,
  "@same": { ...BINDING, model: "another-model" },
  "@other": { ...BINDING, accountId: "key-other", authProfile: "api_key" },
  "@vendor": { ...BINDING, vendor: "anthropic", cli: "claude" },
} as Cast;

const ai = (id: string, role = "@codex_dev") =>
  step({
    ...customAi(id, role as "@codex_dev"),
    workspace: "readonly",
    portJsonSchemas: { done: S, reject: S },
  } as StepDef);
const check = (id: string) =>
  step({
    ...(tool(id) as Extract<StepDef, { kind: "tool" }>),
    exitCodePortMap: { "0": "pass", "1": "fail" },
  });

type Stage = Effect.Success<ReturnType<typeof makeStage>>;
type Admit = QuotaLedger["Service"]["admit"];

/** Drives `flow` with the real ledger; `around` sees each question to it. */
const staged = (
  flow: Flow,
  use: (stage: Stage, asked: ReadonlyArray<string>) => Effect.Effect<unknown>,
  around: (admit: Admit, stage: Stage, asked: ReadonlyArray<string>) => Admit = (admit) => admit,
  /** What telling the ledger waits for, once the report is in the log. */
  telling: Effect.Effect<void> = Effect.void,
) =>
  withStore(
    Effect.gen(function* () {
      const graph = yield* Effect.orDie(compileGraph(flow));
      yield* startFor(graph, { cast: CAST });
      const stage = yield* makeStage();
      const real = yield* QuotaLedger.use(Effect.succeed).pipe(Effect.provide(quotaLedgerLayer()));
      const asked: Array<string> = [];
      const admit = around(real.admit, stage, asked);
      const ledger = Context.make(QuotaLedger, {
        observe: (seen) => Effect.andThen(telling, real.observe(seen)),
        standing: real.standing,
        admit: (binding, beside) =>
          Effect.suspend(() => {
            asked.push(`${binding.accountId}+${beside}`);
            return admit(binding, beside);
          }),
      }) as Context.Context<never>;
      const fiber = yield* stage.drive("all", ledger);
      yield* use(stage, asked);
      yield* ended(fiber);
      expect(stage.faults).toEqual([]);
      expect((yield* logOf()).at(-1)!.type).toBe("run.completed");
    }),
  );

const report = (stage: Stage, name: string, utilization?: number) =>
  Effect.suspend(() => {
    const seen = {
      status: "allowed" as const,
      resetsAt: 9e6,
      ...(utilization === undefined ? {} : { utilization }),
    };
    stage.tell(name, { t: "quota", seen });
    return settle;
  });
const end = (stage: Stage, ...names: ReadonlyArray<string>) =>
  Effect.forEach(names, (name) =>
    Effect.andThen(
      Effect.sync(() => stage.end(name)),
      settle,
    ),
  );

const SIX = ["p1", "p2", "p3", "p4", "p5", "p6"];
const abreast = (names: ReadonlyArray<string>) =>
  par(Object.fromEntries(names.map((name) => [name, ai(name)])), { join: "all" });

describe("AIs of one account side by side (audit F1)", () => {
  it("at 79% used, 20% kept back, six run one after another", async () => {
    await staged(seq(ai("p0"), abreast(SIX)), (stage) =>
      Effect.gen(function* () {
        yield* report(stage, "p0", 0.79);
        yield* end(stage, "p0");
        for (const name of SIX) {
          expect(stage.names()).toEqual([name]);
          yield* end(stage, name);
        }
      }),
    );
  });

  it("one goes ahead while nothing is known, and its report lets the rest go", async () => {
    await staged(abreast(SIX), (stage) =>
      Effect.gen(function* () {
        expect(stage.names()).toEqual(["p1"]);
        yield* report(stage, "p1");
        expect(stage.names()).toEqual(SIX);
        yield* end(stage, ...SIX);
      }),
    );
  });

  it("starts as many as the reserve has room for, and the next once one ended", async () => {
    const names = [...SIX, "p7", "p8"];
    await staged(abreast(names), (stage) =>
      Effect.gen(function* () {
        yield* report(stage, "p1", 0.5);
        expect(stage.names()).toEqual(SIX);
        yield* end(stage, "p3");
        expect(stage.names()).toEqual(["p1", "p2", "p4", "p5", "p6", "p7"]);
        yield* end(stage, "p1", "p2", "p4", "p5", "p6", "p7", "p8");
      }),
    );
  });

  it("one goes ahead after a cooldown", async () => {
    await staged(seq(ai("p0"), abreast(SIX)), (stage) =>
      Effect.gen(function* () {
        stage.tell("p0", { t: "quota", seen: { status: "rejected" } });
        yield* settle;
        yield* end(stage, "p0");
        expect(stage.names()).toEqual([]);
        yield* TestClock.adjust(60_000);
        yield* settle;
        expect(stage.names()).toEqual(["p1"]);
        yield* end(stage, ...SIX);
      }),
    );
  });

  for (const [what, short] of [
    ["rejected", { status: "rejected" }],
    ["85% used", { status: "allowed", utilization: 0.85 }],
  ] as const) {
    it(`one goes ahead once a window ${what} cooled down, though the week is known (F1-b)`, async () => {
      await staged(seq(ai("p0"), abreast(SIX)), (stage) =>
        Effect.gen(function* () {
          const week = { status: "allowed", utilization: 0.1, resetsAt: 9e6 } as const;
          stage.tell("p0", { t: "quota", seen: week, window: "week" });
          stage.tell("p0", { t: "quota", seen: short });
          yield* settle;
          stage.end("p0");
          yield* settle;
          expect(stage.names()).toEqual([]);
          yield* TestClock.adjust(60_000);
          yield* settle;
          expect(stage.names()).toEqual(["p1"]);
          // The CLI may never name the short window again: the week's report is enough.
          stage.tell("p1", { t: "quota", seen: week, window: "week" });
          yield* settle;
          yield* settle;
          expect(stage.names()).toEqual(SIX);
          yield* end(stage, ...SIX);
        }),
      );
    });
  }

  it("holds back no other account, vendor or check; a role on another model is the same account", async () => {
    const flow = par(
      {
        a: ai("pa"),
        b: ai("pb", "@same"),
        c: ai("pc", "@other"),
        d: ai("pd", "@vendor"),
        e: check("pe"),
      },
      { join: "all" },
    );
    await staged(flow, (stage, asked) =>
      Effect.gen(function* () {
        expect(stage.names()).toEqual(["pa", "pc", "pd", "pe"]);
        const before = asked.length;
        // What another account reports, or a check's end, asks nothing again.
        yield* report(stage, "pc");
        yield* end(stage, "pe", "pd");
        expect(asked).toHaveLength(before);
        yield* end(stage, "pa", "pb", "pc");
      }),
    );
  });

  it("counts again once a join stopped the one it waited for", async () => {
    const flow = par(
      { x: par({ l: ai("pl"), w: check("w") }, { id: "Q", join: "any" }), b: ai("pb") },
      { join: "all" },
    );
    await staged(flow, (stage) =>
      Effect.gen(function* () {
        const first = stage.names().find((n) => n !== "w");
        expect(stage.names()).toHaveLength(2);
        expect(first).toBe("pl");
        yield* end(stage, "w");
        expect(stage.names()).toEqual(["pb"]);
        yield* end(stage, "pb");
      }),
    );
  });

  it("drops the wait of a branch whose join was decided", async () => {
    const flow = seq(
      par({ a: ai("pa"), b: ai("pb"), w: check("w") }, { id: "P", join: "any" }),
      check("z"),
    );
    await staged(flow, (stage) =>
      Effect.gen(function* () {
        expect(stage.names()).toEqual(["pa", "w"]);
        yield* end(stage, "w", "z");
        expect(stage.called).toEqual(["pa", "w", "z"]);
      }),
    );
  });

  it("asks again when the start it was counted beside never came to be", async () => {
    const answer = await Effect.runPromise(Deferred.make<void>());
    const flow = par(
      {
        x: par({ l: seq(check("l1"), ai("pl")), w: check("w") }, { id: "Q", join: "any" }),
        b: seq(check("b1"), ai("pb")),
      },
      { join: "all" },
    );
    await staged(
      flow,
      (stage) =>
        Effect.gen(function* () {
          stage.end("l1");
          stage.end("b1");
          yield* settle;
          // The ledger answers only once Q was won, so pl is let go and never starts.
          yield* end(stage, "w");
          yield* Deferred.succeed(answer, undefined);
          yield* settle;
          expect(stage.called).not.toContain("pl");
          expect(stage.names()).toEqual(["pb"]);
          yield* end(stage, "pb");
        }),
      (admit) => (binding, beside) =>
        Effect.andThen(Deferred.await(answer), admit(binding, beside)),
    );
  });

  it("misses no report that comes in while the ledger answers", async () => {
    let told = false;
    await staged(
      par({ a: ai("pa"), b: seq(check("b1"), ai("pb")) }, { join: "all" }),
      (stage) =>
        Effect.gen(function* () {
          yield* end(stage, "b1");
          yield* settle;
          expect(told).toBe(true);
          expect(stage.names()).toEqual(["pa", "pb"]);
          yield* end(stage, "pa", "pb");
        }),
      (admit, stage) => (binding, beside) =>
        Effect.tap(admit(binding, beside), (answer) => {
          if (answer === "go" || told) return Effect.void;
          told = true;
          return report(stage, "pa", 0.1);
        }),
    );
  });

  it("wakes for a report the ledger hears of long after the log did", async () => {
    await staged(
      abreast(["pa", "pb"]),
      (stage) =>
        Effect.gen(function* () {
          yield* report(stage, "pa", 0.1);
          for (let i = 0; i < 4; i += 1) yield* settle;
          expect(stage.names()).toEqual(["pa", "pb"]);
          yield* end(stage, "pa", "pb");
        }),
      undefined,
      Effect.andThen(settle, settle),
    );
  });

  it("asks once for a report, never by itself, and reports alone keep no start back", async () => {
    await staged(
      par({ a: ai("pa"), b: ai("pb") }, { join: "all" }),
      (stage, asked) =>
        Effect.gen(function* () {
          expect(asked).toHaveLength(2);
          yield* TestClock.adjust(4_000);
          yield* settle;
          expect(asked).toHaveLength(2);
          for (let i = 0; i < 3; i += 1) yield* report(stage, "pa", 0.79);
          expect(asked).toHaveLength(5);
          expect(stage.names()).toEqual(["pa"]);
          // From here pa reports before each answer, too.
          yield* report(stage, "pa", 0.1);
          yield* settle;
          expect(stage.names()).toEqual(["pa", "pb"]);
          expect(asked).toHaveLength(6);
          yield* end(stage, "pa", "pb");
        }),
      (admit, stage, asked) => (binding, beside) =>
        asked.length < 6
          ? admit(binding, beside)
          : Effect.andThen(report(stage, "pa", 0.1), admit(binding, beside)),
    );
  });
});
