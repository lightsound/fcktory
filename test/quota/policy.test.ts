import { describe, expect, it } from "@effect/vitest";
import type { RoleBinding } from "../../src/ir/types.ts";
import {
  admitOf,
  EMPTY_QUOTA,
  policyOf,
  type QuotaState,
  record,
  standingOf,
} from "../../src/quota/policy.ts";
import type { QuotaObservation } from "../../src/schema/types.ts";
import { NON_ANTHROPIC_CAST } from "../support/sim-plans.ts";

/*
 * The quota ledger's judgment (docs/design/m2-contract.md §17): a binding waits while any
 * window of its account that has not reset is rejected or past the reserve, as long as the
 * longest such window asks, never longer than the cap.
 */

const BINDING: RoleBinding = NON_ANTHROPIC_CAST["@codex_dev"]!;
const POLICY = policyOf();
const window = (
  rest: Partial<QuotaObservation> & Pick<QuotaObservation, "window" | "status">,
): QuotaObservation => ({ vendor: BINDING.vendor, accountId: BINDING.accountId, ...rest });
const fold = (...seen: ReadonlyArray<readonly [QuotaObservation, number]>): QuotaState =>
  seen.reduce((state, [o, at]) => record(state, o, at), EMPTY_QUOTA);

describe("admitOf", () => {
  it("lets an account it has not seen go", () => {
    expect(admitOf(EMPTY_QUOTA, BINDING, 1_000, POLICY)).toBe("go");
  });

  it("holds a rejected window until it resets, and lets it go at its reset", () => {
    const state = fold([window({ window: "five_hour", status: "rejected", resetsAt: 60_000 }), 0]);
    expect(admitOf(state, BINDING, 10_000, POLICY)).toEqual({ waitMs: 50_000 });
    expect(admitOf(state, BINDING, 59_999, POLICY)).toEqual({ waitMs: 1 });
    expect(admitOf(state, BINDING, 60_000, POLICY)).toBe("go");
  });

  it("keeps windows apart, and a window of another account or vendor out", () => {
    const state = fold(
      [window({ window: "five_hour", status: "rejected", resetsAt: 60_000 }), 0],
      [window({ window: "seven_day", status: "allowed", utilization: 0.1, resetsAt: 9e6 }), 1],
      [{ ...window({ window: "x", status: "rejected", resetsAt: 9e6 }), accountId: "other" }, 2],
      [{ ...window({ window: "y", status: "rejected", resetsAt: 9e6 }), vendor: "google" }, 3],
    );
    // seven_day being fine does not lift five_hour; the other account's window does not hold.
    expect(admitOf(state, BINDING, 0, POLICY)).toEqual({ waitMs: 60_000 });
    expect(admitOf(state, BINDING, 60_000, POLICY)).toBe("go");
  });

  it("holds only the model whose own window it is, not the account's others", () => {
    const own = window({ window: `model:${BINDING.model}`, status: "rejected", resetsAt: 60_000 });
    const other = { ...BINDING, model: `${BINDING.model}-mini` };
    const state = fold([own, 0]);
    expect(admitOf(state, BINDING, 0, POLICY)).toEqual({ waitMs: 60_000 });
    expect(standingOf(state, BINDING, 0, POLICY)).toEqual({
      why: "quota_exhausted",
      resumeAt: 60_000,
    });
    expect(admitOf(state, other, 0, POLICY)).toBe("go");
    expect(standingOf(state, other, 0, POLICY)).toBe("go");
    // Nor is it a word on what the account has left: the next AI beside another waits for one.
    expect(admitOf(state, other, 0, POLICY, 1)).toEqual({ waitMs: POLICY.fallbackWaitMs });
    // The account's own window holds them all.
    const all = record(state, window({ window: "codex", status: "rejected", resetsAt: 9e4 }), 1);
    expect(admitOf(all, other, 1, POLICY)).toEqual({ waitMs: 89_999 });
  });

  it("waits for the longest of the windows that hold", () => {
    const state = fold(
      [window({ window: "a", status: "rejected", resetsAt: 30_000 }), 0],
      [window({ window: "b", status: "allowed_warning", utilization: 0.95, resetsAt: 90_000 }), 0],
      [window({ window: "c", status: "rejected", resetsAt: 50_000 }), 0],
    );
    expect(admitOf(state, BINDING, 0, POLICY)).toEqual({ waitMs: 90_000 });
    expect(admitOf(state, BINDING, 60_000, POLICY)).toEqual({ waitMs: 30_000 });
  });

  it("lifts a rejected window that reset, whatever other window is left (audit 3a-3 N2)", () => {
    const state = fold(
      [window({ window: "five_hour", status: "rejected", resetsAt: 10_000 }), 0],
      [window({ window: "seven_day", status: "allowed", utilization: 0.2, resetsAt: 9e6 }), 5],
    );
    expect(admitOf(state, BINDING, 10_000, POLICY)).toBe("go");
  });

  it("holds at the reserve's edge and not below it", () => {
    const at = (utilization: number, reserveRemaining?: number) =>
      admitOf(
        fold([window({ window: "w", status: "allowed", utilization, resetsAt: 5_000 }), 0]),
        BINDING,
        0,
        policyOf(reserveRemaining === undefined ? {} : { reserveRemaining }),
      );
    expect(at(0.8)).toEqual({ waitMs: 5_000 });
    expect(at(0.7999)).toBe("go");
    expect(at(0.5, 0.5)).toEqual({ waitMs: 5_000 });
    expect(at(0.4999, 0.5)).toBe("go");
    // No reserve: only a full window holds.
    expect(at(0.99, 0)).toBe("go");
    expect(at(1, 0)).toEqual({ waitMs: 5_000 });
    // allowed_warning alone does not hold.
    expect(
      admitOf(fold([window({ window: "w", status: "allowed_warning" }), 0]), BINDING, 0, POLICY),
    ).toBe("go");
  });

  it("holds at the edge for every whole percent of reserve, in decimal, not binary (audit 3c B3)", () => {
    const wrong: Array<string> = [];
    for (let left = 1; left <= 99; left++) {
      // The used share is written from its own integer, never as 1 - reserve.
      const reserveRemaining = left / 100;
      const at = (usedPercent: number) =>
        admitOf(
          fold([
            window({
              window: "w",
              status: "allowed",
              utilization: usedPercent / 100,
              resetsAt: 5_000,
            }),
            0,
          ]),
          BINDING,
          0,
          policyOf({ reserveRemaining }),
        );
      const edge = 100 - left;
      if (at(edge) === "go") wrong.push(`${left}% left, ${edge}% used: go`);
      if (at(edge - 1) !== "go") wrong.push(`${left}% left, ${edge - 1}% used: held`);
      if (at(edge + 1) === "go") wrong.push(`${left}% left, ${edge + 1}% used: go`);
    }
    expect(wrong).toEqual([]);
    // Just below the edge by a millionth goes; at it holds.
    const tight = (utilization: number) =>
      admitOf(
        fold([window({ window: "w", status: "allowed", utilization, resetsAt: 5_000 }), 0]),
        BINDING,
        0,
        policyOf({ reserveRemaining: 0.18 }),
      );
    expect(tight(0.819999)).toBe("go");
    expect(tight(0.82)).toEqual({ waitMs: 5_000 });
  });

  it("cools down a window that holds without a reset, from when it was seen", () => {
    const policy = policyOf({ fallbackWaitMs: 60_000 });
    const state = fold([window({ window: "w", status: "rejected" }), 1_000]);
    expect(admitOf(state, BINDING, 1_000, policy)).toEqual({ waitMs: 60_000 });
    expect(admitOf(state, BINDING, 31_000, policy)).toEqual({ waitMs: 30_000 });
    // The cooldown ends: the next start tries, and its CLI reports again.
    expect(admitOf(state, BINDING, 61_000, policy)).toBe("go");
    const over = fold([window({ window: "w", status: "allowed", utilization: 1 }), 0]);
    expect(admitOf(over, BINDING, 0, policy)).toEqual({ waitMs: 60_000 });
  });

  it("caps a reset too far away, from when it was seen, so no window holds for ever", () => {
    const policy = policyOf({ maxWaitMs: 86_400_000 });
    // Audit 3a-3 N2: a resetsAt in the year 5138.
    const state = fold([window({ window: "w", status: "rejected", resetsAt: 1e14 }), 1_000]);
    expect(admitOf(state, BINDING, 1_000, policy)).toEqual({ waitMs: 86_400_000 });
    expect(admitOf(state, BINDING, 1_000 + 86_400_000, policy)).toBe("go");
    // An observation stamped after now never asks past the cap either.
    const ahead = fold([window({ window: "w", status: "rejected", resetsAt: 1e14 }), 1e13]);
    expect(admitOf(ahead, BINDING, 0, policy)).toEqual({ waitMs: 86_400_000 });
  });

  it("reads a utilization or reset out of range on the safe side", () => {
    const at = (o: Partial<QuotaObservation>, now = 0) =>
      admitOf(
        fold([window({ window: "w", status: "allowed", ...o }), 0]),
        BINDING,
        now,
        policyOf({ fallbackWaitMs: 60_000 }),
      );
    // Over 1 is full, infinity too (audit 3c #11); below 0 is empty; not a number says
    // nothing new.
    expect(at({ utilization: 7, resetsAt: 5_000 })).toEqual({ waitMs: 5_000 });
    expect(at({ utilization: Number.POSITIVE_INFINITY, resetsAt: 5_000 })).toEqual({
      waitMs: 5_000,
    });
    expect(at({ utilization: -3, resetsAt: 5_000 })).toBe("go");
    expect(at({ utilization: Number.NaN, resetsAt: 5_000 })).toBe("go");
    // A reset that is no time (negative, not finite) is as absent: the cooldown, not "go".
    expect(at({ utilization: 0.9, resetsAt: -5 })).toEqual({ waitMs: 60_000 });
    expect(at({ utilization: 0.9, resetsAt: Number.NaN })).toEqual({ waitMs: 60_000 });
    expect(at({ utilization: 0.9, resetsAt: Number.POSITIVE_INFINITY })).toEqual({
      waitMs: 60_000,
    });
    // A reset not after the time it was seen (0, as a negative one is written; a clock
    // ahead of the vendor's) is as absent too: the cooldown, not "go" (audit 3c #4, #8).
    expect(at({ utilization: 0.9, resetsAt: 0 })).toEqual({ waitMs: 60_000 });
    expect(at({ status: "rejected", resetsAt: 0 })).toEqual({ waitMs: 60_000 });
    const late = fold([window({ window: "w", status: "rejected", resetsAt: 900 }), 1_000]);
    expect(admitOf(late, BINDING, 1_000, POLICY)).toEqual({ waitMs: 60_000 });
    // A utilization that is no number keeps the window's last one.
    const kept = fold(
      [window({ window: "w", status: "allowed", utilization: 0.95, resetsAt: 5_000 }), 0],
      [window({ window: "w", status: "allowed", utilization: Number.NaN, resetsAt: 5_000 }), 1],
    );
    expect(admitOf(kept, BINDING, 1, POLICY)).toEqual({ waitMs: 4_999 });
  });

  it("waits on a time that is no number, and reads a policy it was not given by policyOf", () => {
    const state = fold([window({ window: "w", status: "rejected", resetsAt: 5_000 }), 0]);
    expect(admitOf(state, BINDING, Number.NaN, POLICY)).toEqual({ waitMs: 60_000 });
    expect(admitOf(EMPTY_QUOTA, BINDING, Number.NaN, POLICY)).toEqual({ waitMs: 60_000 });
    const raw = {
      reserveRemaining: Number.NaN,
      maxWaitMs: -5,
      fallbackWaitMs: Number.NaN,
      perRunShare: Number.NaN,
    };
    expect(admitOf(state, BINDING, 0, raw)).toEqual({ waitMs: 5_000 });
    const cold = fold([window({ window: "w", status: "rejected" }), 0]);
    expect(admitOf(cold, BINDING, 0, raw)).toEqual({ waitMs: 60_000 });
  });

  it("never asks a wait shorter than 1 ms, nor one that is not a number", () => {
    const state = fold([window({ window: "w", status: "rejected", resetsAt: 1.25 }), 0]);
    expect(admitOf(state, BINDING, 1, POLICY)).toEqual({ waitMs: 1 });
    expect(admitOf(state, BINDING, 0.5, POLICY)).toEqual({ waitMs: 1 });
    const cold = fold([window({ window: "w", status: "rejected" }), 0]);
    for (const fallbackWaitMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const waited = admitOf(cold, BINDING, 0, policyOf({ fallbackWaitMs }));
      expect(waited).toEqual({ waitMs: policyOf().fallbackWaitMs });
    }
  });
});

describe("record", () => {
  it("keeps the later report of a window in log order, whatever its time says", () => {
    // Audit 3c #5, #9: a clock that went back stamps the newer rejected earlier; it still wins.
    const state = fold(
      [window({ window: "w", status: "allowed", utilization: 0.1, resetsAt: 9e6 }), 2_000],
      [window({ window: "w", status: "rejected", resetsAt: 9e6 }), 1_000],
    );
    expect(admitOf(state, BINDING, 3_000, POLICY)).toEqual({ waitMs: 9e6 - 3_000 });
    // The same time: the later one (log order) wins.
    const tie = fold(
      [window({ window: "w", status: "allowed", utilization: 0.1, resetsAt: 9e6 }), 2_000],
      [window({ window: "w", status: "rejected", resetsAt: 9e6 }), 2_000],
    );
    expect(admitOf(tie, BINDING, 3_000, POLICY)).not.toBe("go");
    // A newer one replaces: the window is lifted by an allowed report.
    const lifted = fold(
      [window({ window: "w", status: "rejected", resetsAt: 9e6 }), 1_000],
      [window({ window: "w", status: "allowed", utilization: 0.1, resetsAt: 9e6 }), 2_000],
    );
    expect(admitOf(lifted, BINDING, 3_000, POLICY)).toBe("go");
  });

  it("drops an observation seen at no time, and leaves the state it was given alone", () => {
    const before = fold([window({ window: "w", status: "allowed" }), 0]);
    const after = record(before, window({ window: "w", status: "rejected" }), Number.NaN);
    expect(after).toBe(before);
    const next = record(before, window({ window: "v", status: "rejected" }), 5);
    expect(admitOf(before, BINDING, 5, POLICY)).toBe("go");
    expect(admitOf(next, BINDING, 5, POLICY)).not.toBe("go");
  });

  it("folds many window names without copying them each time (audit 3c #2)", () => {
    const started = performance.now();
    let state = EMPTY_QUOTA;
    for (let i = 0; i < 50_000; i++) {
      state = record(state, window({ window: `w${i}`, status: "allowed" }), i);
    }
    state = record(state, window({ window: "last", status: "rejected" }), 50_000);
    expect(admitOf(state, BINDING, 50_000, POLICY)).toEqual({ waitMs: 60_000 });
    // A copy per report took 17.7 s for 20 000 names; a persistent map takes well under 1 s.
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("keeps an account named like another's key apart", () => {
    const state = fold([
      { vendor: "openai", accountId: 'sub-openai","x', window: "w", status: "rejected" },
      0,
    ]);
    expect(admitOf(state, BINDING, 0, POLICY)).toBe("go");
  });
});

describe("policyOf", () => {
  it("never lets a length under 1 ms through, so an epoch-sized time still waits (audit 3c B4)", () => {
    expect(policyOf({ maxWaitMs: 0.5 }).maxWaitMs).toBe(1);
    expect(policyOf({ maxWaitMs: 0.00001 }).maxWaitMs).toBe(1);
    expect(policyOf({ fallbackWaitMs: 0.5 }).fallbackWaitMs).toBe(1);
    expect(policyOf({ maxWaitMs: 2.5, fallbackWaitMs: 1.5 })).toMatchObject({
      maxWaitMs: 3,
      fallbackWaitMs: 2,
    });
    const now = 1_800_000_000_000;
    for (const maxWaitMs of [0.5, 0.00001]) {
      const policy = policyOf({ maxWaitMs });
      const rejected = fold([
        window({ window: "w", status: "rejected", resetsAt: now + 90_000 }),
        now,
      ]);
      expect(admitOf(rejected, BINDING, now, policy)).toEqual({ waitMs: 1 });
      const cold = fold([window({ window: "w", status: "rejected" }), now]);
      expect(admitOf(cold, BINDING, now, policy)).toEqual({ waitMs: 1 });
      expect(admitOf(rejected, BINDING, now + 1, policy)).toBe("go");
    }
    const small = fold([window({ window: "w", status: "rejected", resetsAt: 1e9 }), 100]);
    expect(admitOf(small, BINDING, 100, policyOf({ maxWaitMs: 0.5 }))).toEqual({ waitMs: 1 });
  });

  it("reads the reserve, the cap and the cooldown, out of range on the safe side", () => {
    expect(policyOf()).toEqual({
      reserveRemaining: 0.2,
      maxWaitMs: 14 * 86_400_000,
      fallbackWaitMs: 60_000,
      perRunShare: 0.05,
    });
    expect(policyOf({ reserveRemaining: 2 }).reserveRemaining).toBe(1);
    expect(policyOf({ reserveRemaining: -1 }).reserveRemaining).toBe(0);
    expect(policyOf({ reserveRemaining: Number.NaN }).reserveRemaining).toBe(0.2);
    expect(policyOf({ maxWaitMs: 0 }).maxWaitMs).toBe(14 * 86_400_000);
    expect(policyOf({ maxWaitMs: Number.POSITIVE_INFINITY }).maxWaitMs).toBe(14 * 86_400_000);
    expect(policyOf({ maxWaitMs: 1_000, fallbackWaitMs: 5_000 })).toEqual({
      reserveRemaining: 0.2,
      maxWaitMs: 1_000,
      fallbackWaitMs: 1_000,
      perRunShare: 0.05,
    });
  });
});

describe("admitOf beside AIs of the same account (M4-1b-3 audit F1)", () => {
  const wait = (state: QuotaState, beside: number, options = {}, now = 0) =>
    admitOf(state, BINDING, now, policyOf(options), beside);
  const used = (utilization: number) =>
    fold([window({ window: "w", status: "allowed", utilization, resetsAt: 90_000 }), 0]);

  it("waits while no window that has not ended was reported: one AI goes ahead alone", () => {
    expect(wait(EMPTY_QUOTA, 0)).toBe("go");
    expect(wait(EMPTY_QUOTA, 1)).toEqual({ waitMs: 60_000 });
    expect(wait(EMPTY_QUOTA, 1, { fallbackWaitMs: 5_000 })).toEqual({ waitMs: 5_000 });
    // Reset, and a rejected one whose cooldown is over.
    expect(wait(used(0.1), 1, {}, 89_999)).toBe("go");
    expect(wait(used(0.1), 1, {}, 90_000)).toEqual({ waitMs: 60_000 });
    const cold = fold([window({ window: "w", status: "rejected" }), 0]);
    expect(wait(cold, 0, {}, 60_000)).toBe("go");
    expect(wait(cold, 1, {}, 60_000)).toEqual({ waitMs: 60_000 });
    // Another account's report says nothing of this one.
    const other = fold([
      { ...window({ window: "w", status: "allowed", resetsAt: 90_000 }), accountId: "other" },
      0,
    ]);
    expect(wait(other, 1)).toEqual({ waitMs: 60_000 });
  });

  it("counts a share for each AI beside it, and waits at the reserve exactly", () => {
    // 0.5 used, 0.2 kept back: five more fit beside the first, the seventh meets the limit.
    expect([0, 1, 5].map((n) => wait(used(0.5), n))).toEqual(["go", "go", "go"]);
    expect(wait(used(0.5), 6)).toEqual({ waitMs: 90_000 });
    expect([wait(used(0.79), 0), wait(used(0.79), 1)]).toEqual(["go", { waitMs: 90_000 }]);
    // In millionths: in binary fractions 0.1 + 0.2 + 7 * 0.1 is under 1.
    expect(wait(used(0.1), 7, { perRunShare: 0.1 })).toEqual({ waitMs: 90_000 });
    expect(wait(used(0.1), 6, { perRunShare: 0.1 })).toBe("go");
  });

  it("waits when one window of several is short, and only while that one lasts", () => {
    const state = fold(
      [window({ window: "a", status: "allowed", utilization: 0.79, resetsAt: 1_000 }), 0],
      [window({ window: "b", status: "allowed", utilization: 0.1, resetsAt: 90_000 }), 0],
    );
    expect(wait(state, 1)).toEqual({ waitMs: 1_000 });
    expect(wait(state, 1, {}, 1_000)).toBe("go");
  });

  it("goes when a window that has not ended names no utilization", () => {
    expect(wait(fold([window({ window: "w", status: "allowed", resetsAt: 9_000 }), 0]), 9)).toBe(
      "go",
    );
  });

  describe("a window that ended before its reset is unknown (audit F1-b)", () => {
    const week = (observedAt = 0, resetsAt = 9e9) =>
      [
        window({ window: "week", status: "allowed", utilization: 0.1, resetsAt }),
        observedAt,
      ] as const;
    const hours = (rest: Partial<QuotaObservation>) =>
      [window({ window: "hours", status: "allowed", ...rest }), 0] as const;

    it.each<[string, Partial<QuotaObservation>, number]>([
      ["rejected, its cooldown over", { status: "rejected" }, 60_000],
      ["85% used, its cooldown over", { utilization: 0.85 }, 60_000],
      ["10% used, its cooldown over", { utilization: 0.1 }, 60_000],
      ["allowed with no utilization, its cooldown over", {}, 60_000],
    ])("%s: one goes ahead, though the week is known", (_, rest, ends) => {
      const state = fold(hours(rest), week());
      expect(wait(state, 0, {}, ends)).toBe("go");
      expect(wait(state, 1, {}, ends)).toEqual({ waitMs: 60_000 });
      expect(wait(state, 5, {}, ends + 1e6)).toEqual({ waitMs: 60_000 });
    });

    it("any report seen since it ended settles it, at that very time too", () => {
      const ended = hours({ status: "rejected" });
      expect(wait(fold(ended, week(59_999)), 1, {}, 70_000)).toEqual({ waitMs: 60_000 });
      expect(wait(fold(ended, week(60_000)), 1, {}, 70_000)).toBe("go");
      // The report must be of a window that still lasts.
      expect(wait(fold(ended, week(60_000, 65_000)), 1, {}, 70_000)).toEqual({ waitMs: 60_000 });
    });

    it("the last of several to end counts, and the last report, whatever their names", () => {
      const cold = (name: string, at: number) =>
        [window({ window: name, status: "rejected" }), at] as const;
      const good = (name: string, at: number) =>
        [window({ window: name, status: "allowed", utilization: 0.1, resetsAt: 9e9 }), at] as const;
      // The windows are read in an order of their names' own: each pair both ways round.
      for (const [a, b] of [
        ["a", "b"],
        ["b", "a"],
      ] as const) {
        const ended = [cold(a, 0), cold(b, 10_000)] as const;
        expect(wait(fold(...ended, good("w", 65_000)), 1, {}, 80_000)).toEqual({ waitMs: 60_000 });
        expect(wait(fold(...ended, good("w", 70_000)), 1, {}, 80_000)).toBe("go");
        const seen = [good(a, 0), good(b, 60_000)] as const;
        expect(wait(fold(cold("w", 0), ...seen), 1, {}, 80_000)).toBe("go");
      }
    });

    it("a window past its reset is back, and asks for no report", () => {
      const state = fold(hours({ status: "rejected", resetsAt: 50_000 }), week());
      expect(wait(state, 1, {}, 50_000)).toBe("go");
      // The cap ended it first: unknown until its reset.
      const capped = fold(hours({ status: "rejected", resetsAt: 50_000 }), week(15_000));
      const at = (now: number) => wait(capped, 1, { maxWaitMs: 40_000 }, now);
      expect(at(40_000)).toEqual({ waitMs: 40_000 });
      expect(at(49_999)).toEqual({ waitMs: 40_000 });
      expect(at(50_000)).toBe("go");
    });

    it("waits as long as another window that holds asks", () => {
      const state = fold(hours({ status: "rejected" }), [
        window({ window: "week", status: "rejected", resetsAt: 900_000 }),
        0,
      ]);
      expect(wait(state, 1, {}, 60_000)).toEqual({ waitMs: 840_000 });
    });
  });

  it("reads the share of a run: 0.05 unless a number, kept in 0..1", () => {
    expect(policyOf().perRunShare).toBe(0.05);
    expect(policyOf({ perRunShare: Number.NaN }).perRunShare).toBe(0.05);
    expect(policyOf({ perRunShare: -1 }).perRunShare).toBe(0);
    expect(policyOf({ perRunShare: 2 }).perRunShare).toBe(1);
    expect(wait(used(0.79), 5, { perRunShare: 0 })).toBe("go");
  });
});
