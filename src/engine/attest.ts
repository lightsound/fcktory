import type { RunState } from "../reducer/types.ts";
import type { Attestation, Seg } from "../schema/types.ts";

/** Whether work at `scope` is a shadow's: it is observed, and never evidence (§3-7, D6). */
export const inShadow = (scope: ReadonlyArray<Seg>): boolean =>
  scope.some((seg) => seg.kind === "par" && seg.shadow === true);

interface ExpectedShipAttestations {
  readonly policyDigest: string;
  readonly toolchainDigest: string;
  readonly depsDigest: string;
  readonly checkSpecDigests: Readonly<Record<string, string>>;
}

/**
 * The evidence with which a ship at `treeSha` may go out (docs/design/m2-w0c-engine.md §3-7): a main-line
 * human approval of that tree under this policy, and a machine proof of every required
 * check for that tree under its check spec and this toolchain. Approvals from Gates in a
 * shadow branch never count; earlier rounds' approvals are already dropped by the reducer.
 */
export const shipAttestations = (
  state: RunState,
  requiredChecks: ReadonlyArray<string>,
  treeSha: string,
  expected: ExpectedShipAttestations,
): ReadonlyArray<Attestation> | undefined => {
  // One Gate is open at a time. The final resolved main-line answer
  // vetoes all earlier approvals, including on an exhausted back edge.
  const final = Object.entries(state.gates).findLast(
    ([, g]) => g.status === "resolved" && !inShadow(g.scope),
  );
  if (final?.[1].port !== "approve") return undefined;
  const [lastGate] = final;
  const last = state.attestations.find(
    (att) => att.kind === "human_approval" && att.gateId === lastGate && att.port === "approve",
  );
  if (
    last?.kind !== "human_approval" ||
    last.sourceTreeSha !== treeSha ||
    last.policyDigest !== expected.policyDigest
  )
    return undefined;
  const selected: Attestation[] = [last];
  for (const checkId of new Set(requiredChecks)) {
    const proof = state.attestations.findLast(
      (att) =>
        att.kind === "machine_proof" &&
        att.checkId === checkId &&
        att.checkSpecDigest === expected.checkSpecDigests[checkId] &&
        att.toolchainDigest === expected.toolchainDigest &&
        att.depsDigest === expected.depsDigest &&
        att.treeSha === treeSha,
    );
    if (proof === undefined) return undefined;
    selected.push(proof);
  }
  return selected;
};

export const shipReady = (...args: Parameters<typeof shipAttestations>): boolean =>
  shipAttestations(...args) !== undefined;
