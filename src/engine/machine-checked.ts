import type { AttestationDraft, Seg } from "../schema/types.ts";
import type { Plan } from "./plan.ts";
import type { AiInput } from "./services.ts";
import { checkSpecOf } from "./tree.ts";

export type MachineProof = Extract<AttestationDraft, { readonly kind: "machine_proof" }>;

/** A check's last result as the review may read it, and the proof a pass of it issued. */
interface CheckResult {
  readonly checkId: string;
  readonly status: "pass" | "fail" | "inconclusive";
  readonly proof?: MachineProof | undefined;
}

/**
 * What the machine has checked of the tree a review at `scope` reads (docs/design/
 * m4-council-replay.md §2 ①), by check: its passes on that very tree, under this run's spec,
 * tools and dependencies. `results` are those the review may read, so that nothing turns on
 * what ended beside it (m4-parallel.md §9); a check that did not pass in any of them is not
 * named. In a map, a pass of the review's own item is named as that alone, unless the whole
 * tree passed; another item's never is, nor any item's outside the map.
 */
export const machineChecked = (
  plan: Pick<Plan, "mode" | "checkSpecDigests" | "env">,
  results: ReadonlyArray<CheckResult>,
  scope: ReadonlyArray<Seg>,
  treeSha: string,
): NonNullable<AiInput["machineChecked"]> => {
  const broken = new Set(results.flatMap((r) => (r.status === "pass" ? [] : [r.checkId])));
  const byCheck = new Map<string, NonNullable<AiInput["machineChecked"]>[number]>();
  for (const { checkId, proof } of results) {
    if (
      proof === undefined ||
      broken.has(checkId) ||
      proof.treeSha !== treeSha ||
      proof.toolchainDigest !== plan.env.toolchainDigest ||
      proof.depsDigest !== plan.env.depsDigest ||
      proof.covers.length === 0
    )
      continue;
    const { checkSpecDigest, covers } = proof;
    if (checkSpecDigest === plan.checkSpecDigests[checkId])
      byCheck.set(checkId, { checkId, covers, treeSha });
    else if (checkSpecDigest === checkSpecOf(plan, checkId, scope) && !byCheck.has(checkId))
      byCheck.set(checkId, { checkId, covers, treeSha, itemOnly: true });
  }
  return [...byCheck.keys()].toSorted().map((checkId) => byCheck.get(checkId)!);
};
