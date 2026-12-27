import type { FailureKind } from "../../schema/types.ts";
import type { BoxExit } from "../types.ts";
import type { Finding } from "./secret-scan.ts";
import type { StreamState } from "./stream.ts";

/** What the executor knows, whatever the CLI, once an AI's box has ended. */
export interface RunFacts {
  /**
   * What became of a submission: the tree taken from the stopped box, or why it was
   * refused (secrets in it, or a tree that is not plain files). Undefined: no submission.
   */
  readonly taken:
    | { readonly tree: string }
    | { readonly refused: "secret_detected" | "sandbox_violation" }
    | undefined;
  /**
   * Why the executor stopped the box, if it did: one of its limits, or the broker failing
   * the execution on its schema (the store's row, never the box's word).
   */
  readonly limit: "timeout" | "idle_stalled" | "schema_unmet" | undefined;
  readonly exit: BoxExit;
  /** The CLI used a tool it was not given (`AiSession.violated`). */
  readonly violated?: boolean;
  /**
   * The output that alone tells of a violation (`StreamJudged`) was not read to its end, so
   * none can be ruled out.
   */
  readonly unread?: boolean;
}

type Outcome =
  | { readonly _tag: "submitted"; readonly treeSha: string }
  | { readonly _tag: "failed"; readonly failure: FailureKind };

/**
 * What an adapter may say of a run's end (M4-2b): never what the common part decides (a
 * refused seal, a limit, an unmet schema), nor what is the engine's or a check's.
 */
export type AdapterFailure = Extract<
  FailureKind,
  | "crash"
  | "no_submit"
  | "refusal"
  | "cli_version_mismatch"
  | "lease_lost"
  | "auth_required"
  | "rate_limited"
  | "quota_exhausted"
>;

const failed = (failure: FailureKind): Outcome => ({ _tag: "failed", failure });

/**
 * How an AI's run ended (docs/design/m2-sandbox.md §11). A submission decides: the reason
 * it was refused, else a tool the run was not given, else its tree. Without one, the first
 * of: the executor's limits, the box's limits, and then what the CLI's adapter makes of the
 * end (`failureOf`). One whose output went `unread` submits nothing: a limit says why, else
 * it is lease_lost, as a resumed seal answers it (M4-2e audit N1).
 * Usage is not here: it is observed.
 */
export const settleOutcome = (
  facts: RunFacts,
  failureOf: (exit: BoxExit) => AdapterFailure,
): Outcome => {
  if (facts.taken !== undefined && "refused" in facts.taken) return failed(facts.taken.refused);
  if (facts.violated === true) return failed("sandbox_violation");
  if (facts.taken !== undefined && facts.unread !== true)
    return { _tag: "submitted", treeSha: facts.taken.tree };
  if (facts.limit !== undefined) return failed(facts.limit);
  if (facts.exit.reason === "timeout") return failed("timeout");
  if (facts.exit.reason === "oom") return failed("crash");
  if (facts.taken !== undefined) return failed("lease_lost");
  return failed(failureOf(facts.exit));
};

/**
 * Why a `claude -p` run ended that `settleOutcome` leaves to its adapter, the first of: an
 * exhausted quota window, the API's status (401/403 auth, 429 rate), a box another
 * controller reclaimed (lease_lost, retried as the draft says), a run that died before its
 * result line; else the AI answered without submitting.
 */
export const claudeFailure = (exit: BoxExit, stream: StreamState): AdapterFailure => {
  if (stream.quotaRejected) return "quota_exhausted";
  // Audit 3a-3 B3: claude writes one result line; with more, something in the box wrote
  // one, and no status in them decides (no retry on a forged 429, no hidden 401). What
  // the driver saw of the box itself (reclaimed) still does.
  const status = stream.results > 1 ? null : (stream.final?.apiErrorStatus ?? null);
  if (status === 401 || status === 403) return "auth_required";
  if (status === 429) return "rate_limited";
  // Another controller's sweep took the box: this controller's lease was gone (m2-contract §13).
  if (exit.reason === "reclaimed") return "lease_lost";
  if (stream.final === undefined && (exit.code !== 0 || exit.signal !== null)) return "crash";
  return "no_submit";
};

/**
 * Why the scan right after a seal refuses it, if it does: a secret in the work or the
 * submitted value, else a change to a protected path.
 */
export const refusalOf = (
  findings: ReadonlyArray<Finding>,
): "secret_detected" | "sandbox_violation" | undefined => {
  if (findings.some((finding) => finding.kind === "secret")) return "secret_detected";
  return findings.length > 0 ? "sandbox_violation" : undefined;
};
