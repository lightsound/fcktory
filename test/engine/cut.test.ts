import { describe, expect, it } from "@effect/vitest";
import { cutOf, lossOf, rejectedIn } from "../../src/engine/cut.ts";
import type { RoleBinding } from "../../src/ir/types.ts";
import type { DurableEvent, QuotaObservation } from "../../src/schema/types.ts";
import { log } from "../support/hand-log.ts";

/* What the log keeps of an AI its quota cut (docs/design/m4-quota-switch.md §3). */

const BINDING: RoleBinding = {
  vendor: "openai",
  cli: "codex",
  accountId: "a",
  model: "g",
  authProfile: "subscription",
};
const seen = (window: string, more: Partial<QuotaObservation> = {}, execId = "x:1") => ({
  type: "quota.observed" as const,
  scope: [],
  nodeId: "x",
  execId,
  data: { vendor: "openai", accountId: "a", window, status: "rejected", ...more },
});
const of = (...reports: ReadonlyArray<ReturnType<typeof seen>>) =>
  rejectedIn(log(reports) as ReadonlyArray<DurableEvent>, "x:1", BINDING);
const cut = (...reports: ReadonlyArray<ReturnType<typeof seen>>) =>
  cutOf(BINDING, "quota_exhausted", of(...reports));
const BASE = { vendor: "openai", accountId: "a", model: "g", why: "quota_exhausted" };

describe("cutOf", () => {
  it("names the account, the model and why, for the two failures of a quota alone", () => {
    expect(cut()).toStrictEqual(BASE);
    expect(cutOf(BINDING, "rate_limited", [])).toStrictEqual({ ...BASE, why: "rate_limited" });
    for (const failure of ["crash", "timeout", "lease_lost", "auth_required"] as const)
      expect(cutOf(BINDING, failure, of(seen("w", { resetsAt: 5 })))).toBe(undefined);
  });

  it("is back when the last of the rejected windows is, if each of them said when", () => {
    expect(cut(seen("w", { resetsAt: 5 }))).toStrictEqual({ ...BASE, resumeAt: 5 });
    expect(cut(seen("w", { resetsAt: 9 }), seen("v", { resetsAt: 5 }))).toStrictEqual({
      ...BASE,
      resumeAt: 9,
    });
    expect(cut(seen("w", { resetsAt: 5 }), seen("v", { resetsAt: 9 }))).toStrictEqual({
      ...BASE,
      resumeAt: 9,
    });
    expect(cut(seen("w", { resetsAt: 9 }), seen("v"))).toStrictEqual(BASE);
  });

  it("knows no reset that is not after its report, as the ledger", () => {
    const at = (ts: number, ...rest: Parameters<typeof seen>) => ({ ...seen(...rest), ts });
    expect(cut(at(5, "w", { resetsAt: 6 }))).toStrictEqual({ ...BASE, resumeAt: 6 });
    expect(cut(at(5, "w", { resetsAt: 5 }))).toStrictEqual(BASE);
    expect(cut(at(5, "w", { resetsAt: 4 }))).toStrictEqual(BASE);
    // One that nobody knows makes the whole unknown.
    expect(cut(at(5, "w", { resetsAt: 9 }), at(5, "v", { resetsAt: 4 }))).toStrictEqual(BASE);
    expect(cut(at(5, "v", { resetsAt: 4 }), at(5, "w", { resetsAt: 9 }))).toStrictEqual(BASE);
  });

  it("goes by the last word on each window that rejected", () => {
    expect(cut(seen("w"), seen("w", { resetsAt: 9 }))).toStrictEqual({ ...BASE, resumeAt: 9 });
    expect(cut(seen("w", { resetsAt: 9 }), seen("w", { resetsAt: 5 }))).toStrictEqual({
      ...BASE,
      resumeAt: 5,
    });
  });

  it("leaves out a window that is no reason, another execution's and another account's", () => {
    expect(
      cut(
        seen("w", { resetsAt: 5 }),
        seen("v", { status: "allowed", resetsAt: 9 }),
        seen("u", { status: "allowed_warning" }),
        seen("t", { resetsAt: 9 }, "x:2"),
        seen("s", { accountId: "b", resetsAt: 9 }),
        seen("r", { vendor: "google", resetsAt: 9 }),
      ),
    ).toStrictEqual({ ...BASE, resumeAt: 5 });
  });
});

describe("lossOf: an AI a crash cut off", () => {
  const loss = (...reports: ReadonlyArray<ReturnType<typeof seen>>) =>
    lossOf(log(reports) as ReadonlyArray<DurableEvent>, "x:1", BINDING);

  it("was cut by its quota if its account had rejected it, else its lease was lost", () => {
    expect(loss(seen("w"))).toBe("quota_exhausted");
    expect(loss(seen("w", { status: "allowed" }), seen("w", {}, "x:2"))).toBe("lease_lost");
    expect(loss(seen("w", { accountId: "b" }), seen("w", { vendor: "google" }))).toBe("lease_lost");
  });

  it("goes by the last word on each window", () => {
    for (const status of ["allowed", "allowed_warning"]) {
      const on = { status } as Partial<QuotaObservation>;
      expect(loss(seen("w"), seen("w", on))).toBe("lease_lost");
      expect(loss(seen("w", on), seen("w"))).toBe("quota_exhausted");
      expect(loss(seen("w"), seen("v", on))).toBe("quota_exhausted");
      expect(loss(seen("w"), seen("w", on, "x:2"))).toBe("quota_exhausted");
      expect(loss(seen("w"), seen("w", { ...on, accountId: "b" }))).toBe("quota_exhausted");
    }
    // Who says itself that its quota cut it is not doubted by this.
    expect(cut(seen("w", { resetsAt: 9 }), seen("w", { status: "allowed" }))).toStrictEqual({
      ...BASE,
      resumeAt: 9,
    });
  });
});
