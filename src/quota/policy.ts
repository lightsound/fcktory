import { HashMap, Option } from "effect";
import type { RoleBinding } from "../ir/types.ts";
import type { QuotaObservation } from "../schema/types.ts";
import type { Standing } from "./choose.ts";
import { windowHolds } from "./window.ts";

/*
 * The quota ledger's judgment (docs/design/m2-contract.md §17; technical-decisions §4 #1):
 * the reserve the factory leaves for the owner's own use of a subscription. Pure: the newest
 * observation of each window of each account, and whether a binding may start now.
 */

/** What the ledger keeps of one window: the newest report, stamped with when it was seen. */
interface Seen {
  readonly status: QuotaObservation["status"];
  readonly utilization?: number;
  readonly resetsAt?: number;
  readonly observedAt: number;
}

/** Each account's windows, by account key (vendor and accountId), then by window name. */
export type QuotaState = HashMap.HashMap<string, HashMap.HashMap<string, Seen>>;

export const EMPTY_QUOTA: QuotaState = HashMap.empty();

export interface QuotaPolicy {
  /** The share of a window kept back: hold once utilization + reserveRemaining >= 1. */
  readonly reserveRemaining: number;
  /** The longest a window may hold, counted from when it was seen. */
  readonly maxWaitMs: number;
  /** How long a window that holds without a reset holds, counted from when it was seen. */
  readonly fallbackWaitMs: number;
  /** The share of a window one more AI may use before it reports: an estimate, per AI beside. */
  readonly perRunShare: number;
}

const DAY_MS = 86_400_000;
const DEFAULTS: QuotaPolicy = {
  reserveRemaining: 0.2,
  maxWaitMs: 14 * DAY_MS,
  fallbackWaitMs: 60_000,
  perRunShare: 0.05,
};

/**
 * A positive finite length in whole ms, at least 1 (a wait under 1 ms vanishes next to an
 * epoch-sized time, audit 3c B4), else the default.
 */
const lengthOr = (value: number | undefined, fallback: number) =>
  value !== undefined && Number.isFinite(value) && value > 0
    ? Math.max(1, Math.ceil(value))
    : fallback;

/** A share within 0..1; what is not a number is the default. */
const shareOr = (value: number | undefined, fallback: number) =>
  value === undefined || Number.isNaN(value) ? fallback : Math.min(1, Math.max(0, value));

/** Shares are compared in millionths, so 18% left and 82% used meet (audit 3c B3). */
const MILLION = 1_000_000;
const millionths = (share: number) => Math.round(share * MILLION);

/**
 * The policy out of the caller's options. A share that is not a number is the default,
 * else it is clamped to 0..1; a length that is not positive and finite is the default; the
 * cooldown is never longer than the cap.
 */
export const policyOf = (options: Partial<QuotaPolicy> = {}): QuotaPolicy => {
  const maxWaitMs = lengthOr(options.maxWaitMs, DEFAULTS.maxWaitMs);
  return {
    reserveRemaining: shareOr(options.reserveRemaining, DEFAULTS.reserveRemaining),
    maxWaitMs,
    fallbackWaitMs: Math.min(maxWaitMs, lengthOr(options.fallbackWaitMs, DEFAULTS.fallbackWaitMs)),
    perRunShare: shareOr(options.perRunShare, DEFAULTS.perRunShare),
  };
};

/** One key per account; JSON keeps "a","b" apart from "a\",\"b". */
export const accountKey = (vendor: string, accountId: string) =>
  JSON.stringify([vendor, accountId]);

/**
 * The state with `o` as its window's report, seen at `observedAt`. The caller records in
 * log order (gseq) and the later report wins, whatever its time says: a clock that went
 * back never makes a newer rejected look older (audit 3c #5, #9). A report seen at no time
 * changes nothing. A utilization that is not a number keeps the window's last one, else it
 * is clamped to 0..1 (an infinite one is full). A resetsAt that is not finite, or not after
 * the time it was seen (0 from a negative one, a clock ahead of the vendor's), is left out,
 * so the window holds for the cooldown (audit 3c #4, #8). Persistent maps: each report
 * costs a logarithm of the windows, not a copy of them (audit 3c #2).
 */
export const record = (state: QuotaState, o: QuotaObservation, observedAt: number): QuotaState => {
  if (!Number.isFinite(observedAt)) return state;
  const key = accountKey(o.vendor, o.accountId);
  const windows = Option.getOrElse(HashMap.get(state, key), () => HashMap.empty<string, Seen>());
  const utilization = Number.isNaN(o.utilization)
    ? Option.getOrUndefined(HashMap.get(windows, o.window))?.utilization
    : o.utilization;
  const seen: Seen = {
    status: o.status,
    observedAt,
    ...(utilization === undefined ? {} : { utilization: Math.min(1, Math.max(0, utilization)) }),
    ...(o.resetsAt !== undefined && Number.isFinite(o.resetsAt) && o.resetsAt > observedAt
      ? { resetsAt: o.resetsAt }
      : {}),
  };
  return HashMap.set(state, key, HashMap.set(windows, o.window, seen));
};

/** When a window no longer holds: its reset, or a cooldown after it was seen; the cap at most. */
const endOf = (seen: Seen, policy: QuotaPolicy): number =>
  Math.min(
    seen.resetsAt ?? seen.observedAt + policy.fallbackWaitMs,
    seen.observedAt + policy.maxWaitMs,
  );

/** The share of every window that is not to be used: the reserve, and that of the AIs beside. */
const spokenFor = (policy: QuotaPolicy, beside: number): number =>
  millionths(policy.reserveRemaining) + beside * millionths(policy.perRunShare);

const holds = (seen: Seen, spoken: number): boolean =>
  seen.status === "rejected" ||
  (seen.utilization !== undefined && millionths(seen.utilization) + spoken >= MILLION);

/** The windows that have a say on `binding`: its account's, but for those of another model. */
const windowsFor = (
  state: QuotaState,
  { vendor, accountId, model }: Pick<RoleBinding, "vendor" | "accountId" | "model">,
): ReadonlyArray<Seen> => {
  const windows = HashMap.get(state, accountKey(vendor, accountId));
  return Option.isNone(windows)
    ? []
    : [...HashMap.entries(windows.value)].flatMap(([window, seen]) =>
        windowHolds(window, model) ? [seen] : [],
      );
};

/**
 * Why `binding` cannot start at `now` and when it can again, for the choice between waiting and
 * another binding (m4-quota-switch.md §2): as admitOf, but for AIs beside it, which are no
 * reason to switch. A window without a reset has only its cooldown (`retryAt`), which is no
 * promise: with one of those, nobody knows when.
 */
export const standingOf = (
  state: QuotaState,
  binding: Pick<RoleBinding, "vendor" | "accountId" | "model">,
  now: number,
  options: QuotaPolicy,
): Standing => {
  const policy = policyOf(options);
  const held = windowsFor(state, binding).filter(
    (seen) => endOf(seen, policy) > now && holds(seen, spokenFor(policy, 0)),
  );
  if (held.length === 0) return "go";
  const why = held.some(({ status }) => status === "rejected") ? "quota_exhausted" : "reserve";
  const open = held.filter(({ resetsAt }) => resetsAt === undefined);
  const latest = Math.max(...(open.length > 0 ? open : held).map((seen) => endOf(seen, policy)));
  return open.length > 0 ? { why, retryAt: latest } : { why, resumeAt: latest };
};

/**
 * "go", or how long `binding` waits at `now`. A window holds while it has not ended and
 * it is rejected or its utilization reached the reserve. It ends at its reset, or a
 * cooldown after it was seen when it has none, and never later than the cap after it was
 * seen (a reset in the year 5138, audit 3a-3 N2): a window that ended holds nothing, so
 * a rejected window left from an earlier report never locks the account for ever. The
 * wait is the longest any window asks, at least 1 ms and at most the cap. A time that is
 * no number waits the cooldown; the policy is read through policyOf (audit 3c #11).
 *
 * `beside` AIs of the account run already, and what they use is not in the reports yet
 * (M4-1b-3 audit F1). Each counts as a perRunShare more of every window. And while the account
 * is unknown the next waits (a cooldown) for the first one's report: no window that lasts was
 * reported, or none since another ended by its cooldown or the cap, not by its reset (F1-b).
 * A report of any window will do, as a CLI may never name the ended one again.
 */
export const admitOf = (
  state: QuotaState,
  binding: Pick<RoleBinding, "vendor" | "accountId" | "model">,
  now: number,
  options: QuotaPolicy,
  beside = 0,
): "go" | { readonly waitMs: number } => {
  const policy = policyOf(options);
  if (!Number.isFinite(now)) return { waitMs: policy.fallbackWaitMs };
  const spoken = spokenFor(policy, beside);
  let until = now;
  // When the newest report of a window that lasts was seen, and when the last one ran out.
  let fresh = Number.NEGATIVE_INFINITY;
  let lapsed = Number.NEGATIVE_INFINITY;
  for (const seen of windowsFor(state, binding)) {
    const ends = endOf(seen, policy);
    if (ends <= now) {
      const reset = seen.resetsAt !== undefined && seen.resetsAt <= now;
      if (!reset) lapsed = Math.max(lapsed, ends);
      continue;
    }
    fresh = Math.max(fresh, seen.observedAt);
    if (holds(seen, spoken)) until = Math.max(until, ends);
  }
  const known = Number.isFinite(fresh) && fresh >= lapsed;
  if (beside > 0 && !known) until = Math.max(until, now + policy.fallbackWaitMs);
  return until > now
    ? { waitMs: Math.min(policy.maxWaitMs, Math.max(1, Math.ceil(until - now))) }
    : "go";
};
