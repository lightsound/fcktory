import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import type { RoleBinding } from "../../src/ir/types.ts";
import { QuotaLedger, QuotaLedgerNoop, quotaLedgerLayer } from "../../src/quota/ledger.ts";
import type { QuotaObservation } from "../../src/schema/types.ts";
import { append, readFeed } from "../../src/store/events.ts";
import { created } from "../support/created.ts";
import { withStore } from "../support/harness.ts";
import { NON_ANTHROPIC_CAST } from "../support/sim-plans.ts";

/*
 * The quota ledger's Layer (docs/design/m2-contract.md §17): what it knows at start comes
 * from the quota.observed already in the log, in gseq order across runs, stamped with when
 * they were written; what it is told after, with the clock.
 */

const BINDING: RoleBinding = NON_ANTHROPIC_CAST["@codex_dev"]!;
const seen = (o: Partial<QuotaObservation> & Pick<QuotaObservation, "window" | "status">) => ({
  type: "quota.observed" as const,
  scope: [],
  nodeId: "x",
  execId: "e",
  data: { vendor: BINDING.vendor, accountId: BINDING.accountId, ...o },
});
const admit = <E, R>(layer: Layer.Layer<QuotaLedger, E, R>) =>
  QuotaLedger.use((ledger) => ledger.admit(BINDING)).pipe(Effect.provide(layer));

describe("quotaLedgerLayer", () => {
  it("says of an account whether it can be used, and when again, whoever runs beside", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        const ledger = yield* QuotaLedger.use(Effect.succeed).pipe(
          Effect.provide(quotaLedgerLayer({ reserveRemaining: 0.3 })),
        );
        yield* Effect.orDie(append("r1", [created()]));
        const free = yield* ledger.standing(BINDING);
        // Written since its last look: another drive's report counts at once.
        yield* Effect.orDie(
          append("r1", [
            seen({ window: "w", status: "allowed", utilization: 0.75, resetsAt: 90_000 }),
          ]),
        );
        const reserved = yield* ledger.standing(BINDING);
        const other = yield* ledger.standing({ ...BINDING, accountId: "another" });
        yield* TestClock.adjust(90_000);
        return { free, reserved, other, later: yield* ledger.standing(BINDING) };
      }),
    );
    expect(out).toEqual({
      free: "go",
      reserved: { why: "reserve", resumeAt: 90_000 },
      other: "go",
      later: "go",
    });
    const noop = QuotaLedger.use((ledger) => ledger.standing(BINDING));
    expect(await Effect.runPromise(noop.pipe(Effect.provide(QuotaLedgerNoop)))).toBe("go");
  });

  it("says too what it said of one at an earlier place in the log", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        const ledger = yield* QuotaLedger.use(Effect.succeed).pipe(
          Effect.provide(quotaLedgerLayer({ reserveRemaining: 0.3 })),
        );
        yield* Effect.orDie(append("r1", [created()]));
        // The log is read by the page, and its place is on a later one.
        const other = seen({ window: "w", status: "allowed", accountId: "another" });
        yield* Effect.orDie(
          append(
            "r1",
            Array.from({ length: 300 }, () => other),
          ),
        );
        const [cut] = yield* Effect.orDie(
          append("r1", [seen({ window: "w", status: "rejected", resetsAt: 90_000 })]),
        );
        yield* TestClock.adjust(10_000);
        const [free] = yield* Effect.orDie(
          append("r1", [seen({ window: "w", status: "allowed", resetsAt: 180_000 })]),
        );
        const at = (gseq: number, now: number) => ledger.standing(BINDING, { gseq, now });
        return {
          before: yield* at(cut!.gseq, 0),
          held: yield* at(free!.gseq, 10_000),
          // Its reset is past where one looks from.
          past: yield* at(free!.gseq, 90_000),
          after: yield* at(free!.gseq + 1, 10_000),
          now: yield* ledger.standing(BINDING),
        };
      }),
    );
    expect(out).toEqual({
      before: "go",
      held: { why: "quota_exhausted", resumeAt: 90_000 },
      past: "go",
      after: "go",
      now: "go",
    });
  });

  it("rebuilds what the log saw, across runs and pages, as a restart finds it", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* Effect.orDie(append("r1", [created()]));
        yield* Effect.orDie(append("r2", [created()]));
        yield* TestClock.adjust(1_000);
        yield* Effect.orDie(
          append("r1", [seen({ window: "five_hour", status: "rejected", resetsAt: 90_000 })]),
        );
        // More than a page of other windows, then the run r2 lifts five_hour later on.
        for (let i = 0; i < 3; i++) {
          yield* Effect.orDie(
            append(
              "r2",
              Array.from({ length: 100 }, (_, j) =>
                seen({ window: `w${i}-${j}`, status: "allowed", utilization: 0.1 }),
              ),
            ),
          );
        }
        const before = yield* admit(quotaLedgerLayer());
        yield* TestClock.adjust(1_000);
        yield* Effect.orDie(
          append("r2", [seen({ window: "seven_day", status: "allowed", utilization: 0.9 })]),
        );
        const reserved = yield* admit(quotaLedgerLayer({ fallbackWaitMs: 5_000 }));
        yield* Effect.orDie(
          append("r2", [
            seen({ window: "five_hour", status: "allowed", utilization: 0.1, resetsAt: 90_000 }),
            seen({ window: "seven_day", status: "allowed", utilization: 0.3 }),
          ]),
        );
        const lifted = yield* admit(quotaLedgerLayer());
        return { before, reserved, lifted };
      }),
    );
    expect(out).toEqual({
      before: { waitMs: 89_000 },
      // five_hour holds until 90 000; seven_day's cooldown ends at 7 000; the longer wins.
      reserved: { waitMs: 88_000 },
      lifted: "go",
    });
  });

  it("sees what was written after it was built, by any run, when it is asked or told", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* Effect.orDie(append("r1", [created()]));
        const ledger = yield* QuotaLedger.use(Effect.succeed).pipe(
          Effect.provide(quotaLedgerLayer()),
        );
        const first = yield* ledger.admit(BINDING);
        yield* TestClock.adjust(10_000);
        // Another drive (another ledger, another process) writes it; this one is not told.
        yield* Effect.orDie(
          append("r1", [seen({ window: "five_hour", status: "rejected", resetsAt: 70_000 })]),
        );
        const held = yield* ledger.admit(BINDING);
        yield* TestClock.adjust(60_000);
        const after = yield* ledger.admit(BINDING);
        return { first, held, after };
      }),
    );
    expect(out).toEqual({ first: "go", held: { waitMs: 60_000 }, after: "go" });
  });

  it("keeps log order when the clock goes back, and never stamps a report in the future", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* Effect.orDie(append("r1", [created()]));
        const ledger = yield* QuotaLedger.use(Effect.succeed).pipe(
          Effect.provide(quotaLedgerLayer({ maxWaitMs: 86_400_000 })),
        );
        // Audit 3c #9: the newer rejected is written at an earlier time; it still wins.
        yield* TestClock.setTime(100_000);
        yield* Effect.orDie(
          append("r1", [seen({ window: "w", status: "allowed", utilization: 0.1 })]),
        );
        yield* ledger.observe(seen({ window: "w", status: "allowed" }).data);
        yield* TestClock.setTime(98_500);
        yield* Effect.orDie(
          append("r1", [seen({ window: "w", status: "rejected", resetsAt: 200_000 })]),
        );
        yield* ledger.observe(seen({ window: "w", status: "rejected" }).data);
        const back = yield* ledger.admit(BINDING);
        // Audit 3c #10: a report written while the clock ran far ahead is seen at now when
        // read, so the cap counts from now and the wait ends.
        yield* TestClock.setTime(1e13);
        yield* Effect.orDie(
          append("r1", [seen({ window: "v", status: "rejected", resetsAt: 1e14 })]),
        );
        yield* TestClock.setTime(200_000);
        const restarted = yield* QuotaLedger.use(Effect.succeed).pipe(
          Effect.provide(quotaLedgerLayer({ maxWaitMs: 86_400_000 })),
        );
        const ahead = yield* restarted.admit(BINDING);
        yield* TestClock.adjust(86_400_000);
        const capped = yield* restarted.admit(BINDING);
        return { back, ahead, capped };
      }),
    );
    expect(out).toEqual({
      back: { waitMs: 101_500 },
      ahead: { waitMs: 86_400_000 },
      capped: "go",
    });
  });

  it("counts a cooldown from when the report was written, not when it was read (audit 3c N1)", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* Effect.orDie(append("r1", [created()]));
        yield* Effect.orDie(append("r2", [created()]));
        const policy = { fallbackWaitMs: 5_000 };
        const live = yield* QuotaLedger.use(Effect.succeed).pipe(
          Effect.provide(quotaLedgerLayer(policy)),
        );
        // Fill the log up to gseq 255, so the two reports straddle the first page's end.
        let last = 0;
        for (;;) {
          const page = yield* Effect.orDie(readFeed(last));
          if (page.length === 0) break;
          last = page.at(-1)!.gseq;
        }
        for (let gseq = last + 1; gseq <= 255; gseq++) {
          yield* Effect.orDie(append("r1", [seen({ window: `f${gseq}`, status: "allowed" })]));
        }
        yield* TestClock.setTime(1_000);
        yield* Effect.orDie(append("r1", [seen({ window: "w", status: "allowed" })]));
        yield* Effect.orDie(append("r2", [seen({ window: "w", status: "rejected" })]));
        const gseqs = (yield* Effect.orDie(readFeed(254))).map((e) => e.gseq);
        yield* TestClock.setTime(3_500);
        const restored = yield* QuotaLedger.use(Effect.succeed).pipe(
          Effect.provide(quotaLedgerLayer(policy)),
        );
        const now = { restored: yield* restored.admit(BINDING), live: yield* live.admit(BINDING) };
        yield* TestClock.setTime(6_000);
        const later = {
          restored: yield* restored.admit(BINDING),
          live: yield* live.admit(BINDING),
        };
        return { gseqs, now, later };
      }),
    );
    expect(out).toEqual({
      gseqs: [255, 256, 257],
      // Stamped with the restore's time, the window would hold 5 000 ms.
      now: { restored: { waitMs: 2_500 }, live: { waitMs: 2_500 } },
      later: { restored: "go", live: "go" },
    });
  });

  it("goes with the no-op ledger, whatever it is told", async () => {
    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const ledger = yield* QuotaLedger;
        yield* ledger.observe({
          vendor: BINDING.vendor,
          accountId: BINDING.accountId,
          window: "w",
          status: "rejected",
        });
        return yield* ledger.admit(BINDING);
      }).pipe(Effect.provide(QuotaLedgerNoop)),
    );
    expect(out).toBe("go");
  });
});
