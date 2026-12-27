import { bindingAt } from "../ir/cast.ts";
import type { Cast, NodeIR, RoleBinding } from "../ir/types.ts";
import type { DurableEvent, FailureKind, QuotaObservation } from "../schema/types.ts";
import type { EngineState } from "./trail.ts";

/*
 * What an execution ran on, and what the log keeps of one its quota cut
 * (docs/design/m4-quota-switch.md §3). Pure.
 */

type Failed = Extract<DurableEvent, { readonly type: "node.failed" }>["data"];

/**
 * The binding execution `execId` of `node` runs on: the candidate its node.started names, the
 * role's own where it names none or has not begun. None when the log points at no candidate.
 */
export const bindingOf = (
  { trail }: EngineState,
  cast: Cast,
  node: Extract<NodeIR, { readonly kind: "ai" }>,
  execId: string,
): RoleBinding | undefined => bindingAt(cast[node.role], trail.bindings[execId]);

/** What `execId` was told of the windows of its own account, in the order it was. */
const toldOf = (
  log: ReadonlyArray<DurableEvent>,
  execId: string,
  { vendor, accountId }: RoleBinding,
) =>
  log.flatMap((e) =>
    e.type === "quota.observed" &&
    e.execId === execId &&
    e.data.vendor === vendor &&
    e.data.accountId === accountId
      ? [{ seen: e.data, ts: e.ts }]
      : [],
  );

/**
 * The windows of its own account `execId` was told are rejected: the last such word on each.
 * A reset that is not after its report is none, as the ledger has it (quota/policy.ts).
 */
export const rejectedIn = (
  log: ReadonlyArray<DurableEvent>,
  execId: string,
  binding: RoleBinding,
): ReadonlyArray<QuotaObservation> => {
  const windows = new Map<string, QuotaObservation>();
  for (const { seen, ts } of toldOf(log, execId, binding)) {
    if (seen.status !== "rejected") continue;
    const { resetsAt, ...rest } = seen;
    windows.set(seen.window, resetsAt !== undefined && resetsAt > ts ? seen : rest);
  }
  return [...windows.values()];
};

/**
 * Why `execId` is over, that never said so, for its process went: by its quota if the last word
 * on some window of its account was a rejection. One let on again since cut nothing.
 */
export const lossOf = (
  log: ReadonlyArray<DurableEvent>,
  execId: string,
  binding: RoleBinding,
): FailureKind => {
  const last = new Map(
    toldOf(log, execId, binding).map(({ seen }) => [seen.window, seen.status] as const),
  );
  return [...last.values()].includes("rejected") ? "quota_exhausted" : "lease_lost";
};

/**
 * What node.failed says of the quota that cut an execution on `binding`; nothing of any other
 * failure. It is back when the last of the rejected windows is, which nobody knows when one of
 * them has no reset.
 */
export const cutOf = (
  { vendor, accountId, model }: RoleBinding,
  failure: FailureKind,
  rejected: ReadonlyArray<QuotaObservation>,
): Failed["quota"] => {
  if (failure !== "quota_exhausted" && failure !== "rate_limited") return undefined;
  const resets = rejected.flatMap(({ resetsAt }) => (resetsAt === undefined ? [] : [resetsAt]));
  const known = resets.length > 0 && resets.length === rejected.length;
  return {
    vendor,
    accountId,
    model,
    why: failure,
    ...(known ? { resumeAt: Math.max(...resets) } : {}),
  };
};
