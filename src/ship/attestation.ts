import { Data, Effect } from "effect";
import { Digest } from "effect/crypto";
import { canonicalJson } from "../ir/dsl.ts";
import type { Attestation } from "../schema/types.ts";
import { isRefRunId } from "../engine/run-id.ts";
import { isTreeSha } from "../tree/git-args.ts";

/** Upper bound for serialized attestation note JSON, strictly below Git output limits. */
export const MAX_NOTE_BYTES = 8 * 1024 * 1024;

type ShipStampErrorCode =
  | "invalid_input"
  | "missing_approval"
  | "conflicting_approval"
  | "missing_proof"
  | "invalid_trailer"
  | "invalid_note"
  | "digest_mismatch"
  | "subject_mismatch"
  | "invalid_ref"
  | "invalid_object"
  | "git_failed";

/** Typed rejection for missing evidence, tampering, injection, or invalid Git stamp targets. */
export class ShipStampError extends Data.TaggedError("ShipStampError")<{
  readonly code: ShipStampErrorCode;
  readonly message: string;
}> {}

export interface ShipStampEnv {
  readonly baseTreeSha: string;
  readonly toolchainDigest: string;
  readonly depsDigest: string;
}

interface StampCore {
  readonly runId: string;
  readonly nodeId: string;
  readonly treeSha: string;
  readonly baseTreeSha: string;
  readonly policyDigest: string;
  readonly env: ShipStampEnv;
  readonly attestations: ReadonlyArray<Attestation>;
}

export interface BuildShipStampInput extends Omit<StampCore, "attestations"> {
  readonly requiredChecks: ReadonlyArray<string>;
  readonly checkSpecDigests: Readonly<Record<string, string>>;
  readonly attestations: ReadonlyArray<Attestation>;
  readonly title?: string;
}

interface VerifiedShipStamp extends StampCore {
  readonly attestationsDigest: string;
}

export interface ShipStamp extends VerifiedShipStamp {
  readonly commitMessage: string;
  readonly noteJson: string;
}

interface VerifyShipStampInput {
  readonly commitMessage: string;
  readonly noteJson: string;
  readonly expectedTreeSha: string;
  readonly expectedRunId?: string;
  readonly expectedPolicyDigest?: string;
  readonly expectedBaseTreeSha?: string;
  readonly expectedEnv?: ShipStampEnv;
  readonly expectedRequiredChecks?: ReadonlyArray<string>;
  readonly expectedCheckSpecDigests?: Readonly<Record<string, string>>;
}

type HumanApproval = Extract<Attestation, { readonly kind: "human_approval" }>;
type MachineProof = Extract<Attestation, { readonly kind: "machine_proof" }>;

const TRAILER_TOKEN = /^[!-~]+$/;
const TRAILER_KEY = /^[A-Za-z0-9-]+$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const SHA256_TRAILER = /^sha256:([0-9a-f]{64})$/;
const FCKTORY_TRAILER_PREFIX = /^\s*fcktory-(?:run|attestations|tree|policy)\s*:/i;

const REQUIRED_TRAILERS = [
  "Fcktory-Run",
  "Fcktory-Attestations",
  "Fcktory-Tree",
  "Fcktory-Policy",
] as const;
const NOTE_KEYS = [
  "attestations",
  "attestationsDigest",
  "baseTreeSha",
  "env",
  "nodeId",
  "policyDigest",
  "runId",
  "treeSha",
  "v",
] as const;
const ENV_KEYS = ["baseTreeSha", "depsDigest", "toolchainDigest"] as const;
const APPROVAL_KEYS = new Set([
  "kind",
  "gateId",
  "port",
  "selectedKey",
  "sourceTreeSha",
  "artifactDigest",
  "policyDigest",
  "seq",
]);
const PROOF_KEYS = new Set([
  "kind",
  "checkId",
  "checkSpecDigest",
  "toolchainDigest",
  "depsDigest",
  "treeSha",
  "treeKind",
  "status",
  "covers",
  "seq",
]);

const fail = (code: ShipStampErrorCode, message: string) =>
  Effect.fail(new ShipStampError({ code, message }));

const hasControlChar = (value: string, allowLf = false): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (allowLf && code === 0x0a) continue;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

/** Linear-time trailing LF trim, avoiding catastrophic backtracking on long newline runs. */
const stripTrailingNewlines = (value: string): string => {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x0a) end -= 1;
  return end === value.length ? value : value.slice(0, end);
};

const GIT_SCISSORS_SUFFIX = " ------------------------ >8 ------------------------";

/** Git interpret-trailers treats `---` (patch divider) and `<comment> ---... >8 ---...` (scissors) as message end. */
const isDividerLine = (line: string): boolean =>
  line.startsWith("---") || line.endsWith(GIT_SCISSORS_SUFFIX);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const hasExactKeys = (obj: Record<string, unknown>, expected: ReadonlyArray<string>): boolean => {
  const keys = Object.keys(obj).toSorted();
  return keys.length === expected.length && keys.every((k, i) => k === expected[i]);
};
const isPosSafeInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
const isWellFormedString = (v: unknown): v is string => typeof v === "string" && v.isWellFormed();
const isSafeScalar = (v: unknown): v is string =>
  isWellFormedString(v) && v.length > 0 && !hasControlChar(v);
const isTrailerToken = (v: unknown): v is string => isWellFormedString(v) && TRAILER_TOKEN.test(v);

const sha256Canonical = (payload: StampCore & { readonly v: 1 }): Effect.Effect<string> =>
  Effect.gen(function* () {
    const digest = yield* Digest.Digest;
    return yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(canonicalJson(payload)));
  }).pipe(Effect.orDie, Effect.provide(Digest.layerWebCrypto));

const normalizeApproval = (a: HumanApproval): HumanApproval => ({
  kind: "human_approval",
  gateId: a.gateId,
  port: a.port,
  ...(a.selectedKey === undefined ? {} : { selectedKey: a.selectedKey }),
  ...(a.sourceTreeSha === undefined ? {} : { sourceTreeSha: a.sourceTreeSha }),
  ...(a.artifactDigest === undefined ? {} : { artifactDigest: a.artifactDigest }),
  policyDigest: a.policyDigest,
  seq: a.seq,
});

const normalizeProof = (p: MachineProof): MachineProof => ({
  kind: "machine_proof",
  checkId: p.checkId,
  checkSpecDigest: p.checkSpecDigest,
  toolchainDigest: p.toolchainDigest,
  depsDigest: p.depsDigest,
  treeSha: p.treeSha,
  treeKind: p.treeKind,
  status: "pass",
  covers: [...new Set(p.covers)].toSorted(),
  seq: p.seq,
});

const pickLatestBySeq = <T extends { readonly seq: number }>(
  items: ReadonlyArray<T>,
  code: ShipStampErrorCode,
  label: string,
): Effect.Effect<T, ShipStampError> => {
  let maxSeq = items[0]!.seq;
  for (const item of items.slice(1)) {
    if (item.seq > maxSeq) maxSeq = item.seq;
  }
  const latest = items.filter((item) => item.seq === maxSeq);
  const first = latest[0]!;
  const firstCanon = canonicalJson(first);
  for (const other of latest.slice(1)) {
    if (canonicalJson(other) !== firstCanon) {
      return fail(code, `conflicting ${label} share seq ${maxSeq}`);
    }
  }
  return Effect.succeed(first);
};

const selectApproval = (
  attestations: ReadonlyArray<unknown>,
  treeSha: string,
  policyDigest: string,
): Effect.Effect<HumanApproval, ShipStampError> => {
  const approvals: Array<HumanApproval> = [];
  for (const raw of attestations) {
    if (!isRecord(raw)) return fail("invalid_input", "attestation entry must be an object");
    if (raw.kind !== "human_approval") continue;
    if (
      !isSafeScalar(raw.gateId) ||
      !isPosSafeInt(raw.seq) ||
      (raw.selectedKey !== undefined && !isWellFormedString(raw.selectedKey)) ||
      (raw.artifactDigest !== undefined && !isWellFormedString(raw.artifactDigest))
    ) {
      return fail("invalid_input", "malformed human_approval attestation");
    }
    if (
      raw.port !== "approve" ||
      raw.sourceTreeSha !== treeSha ||
      raw.policyDigest !== policyDigest
    ) {
      return fail(
        "conflicting_approval",
        "human approval must approve the exact target treeSha and policyDigest",
      );
    }
    approvals.push(normalizeApproval(raw as unknown as HumanApproval));
  }
  if (approvals.length === 0) return fail("missing_approval", `no human approval for ${treeSha}`);
  const base = approvals[0]!;
  if (
    approvals.some(
      (a) => a.selectedKey !== base.selectedKey || a.artifactDigest !== base.artifactDigest,
    )
  ) {
    return fail("conflicting_approval", "human approvals disagree on selectedKey/artifactDigest");
  }
  return pickLatestBySeq(approvals, "conflicting_approval", "human approvals");
};

const selectProofs = (
  input: BuildShipStampInput,
): Effect.Effect<ReadonlyArray<MachineProof>, ShipStampError> =>
  Effect.gen(function* () {
    for (const rawCheckId of input.requiredChecks as ReadonlyArray<unknown>) {
      if (!isWellFormedString(rawCheckId)) {
        return yield* fail("invalid_input", "requiredChecks must contain only well-formed strings");
      }
    }
    const proofs: Array<MachineProof> = [];
    for (const checkId of [...new Set(input.requiredChecks)].toSorted()) {
      const spec = Object.hasOwn(input.checkSpecDigests, checkId)
        ? input.checkSpecDigests[checkId]
        : undefined;
      if (!isSafeScalar(spec)) {
        return yield* fail("invalid_input", `missing checkSpecDigest for '${checkId}'`);
      }
      const matching: Array<MachineProof> = [];
      for (const raw of input.attestations as ReadonlyArray<unknown>) {
        if (!isRecord(raw)) {
          return yield* fail("invalid_input", "attestation entry must be an object");
        }
        if (
          raw.kind !== "machine_proof" ||
          raw.status !== "pass" ||
          raw.checkId !== checkId ||
          raw.treeSha !== input.treeSha ||
          raw.checkSpecDigest !== spec ||
          raw.toolchainDigest !== input.env.toolchainDigest ||
          raw.depsDigest !== input.env.depsDigest
        ) {
          continue;
        }
        if (
          !isPosSafeInt(raw.seq) ||
          (raw.treeKind !== "source" && raw.treeKind !== "combined") ||
          !Array.isArray(raw.covers) ||
          !raw.covers.every(isWellFormedString)
        ) {
          return yield* fail("invalid_input", `malformed machine_proof for '${checkId}'`);
        }
        matching.push(normalizeProof(raw as unknown as MachineProof));
      }
      if (matching.length === 0) {
        return yield* fail(
          "missing_proof",
          `missing passing machine_proof for '${checkId}' on tree ${input.treeSha}`,
        );
      }
      proofs.push(yield* pickLatestBySeq(matching, "invalid_input", `proofs for '${checkId}'`));
    }
    return proofs;
  });

/**
 * Validates human approval and every required machine proof, then produces a deterministic
 * `effect/crypto` SHA-256 attestation digest, Git commit message with trailers, and note JSON.
 */
export const buildShipStamp = (
  input: BuildShipStampInput,
): Effect.Effect<ShipStamp, ShipStampError> =>
  Effect.gen(function* () {
    if (
      !isRecord(input) ||
      typeof input.runId !== "string" ||
      !isRefRunId(input.runId) ||
      !isWellFormedString(input.nodeId) ||
      typeof input.treeSha !== "string" ||
      !isTreeSha(input.treeSha) ||
      typeof input.baseTreeSha !== "string" ||
      !isTreeSha(input.baseTreeSha) ||
      !isRecord(input.env) ||
      typeof input.env.baseTreeSha !== "string" ||
      !isTreeSha(input.env.baseTreeSha) ||
      input.env.baseTreeSha !== input.baseTreeSha ||
      !isSafeScalar(input.env.toolchainDigest) ||
      !isSafeScalar(input.env.depsDigest) ||
      !Array.isArray(input.requiredChecks) ||
      !isRecord(input.checkSpecDigests) ||
      !Array.isArray(input.attestations) ||
      (input.title !== undefined && typeof input.title !== "string")
    ) {
      return yield* fail("invalid_input", "invalid ship stamp identifiers, trees, env, or lists");
    }
    if (!isTrailerToken(input.policyDigest)) {
      return yield* fail("invalid_trailer", "policyDigest must be printable ASCII without spaces");
    }
    const title = input.title ?? `fcktory: ship ${input.runId}`;
    if (
      !isSafeScalar(title) ||
      title.trim().length === 0 ||
      title !== title.trim() ||
      FCKTORY_TRAILER_PREFIX.test(title) ||
      isDividerLine(title)
    ) {
      return yield* fail("invalid_trailer", "invalid, divider, or trailer-spoofing commit title");
    }
    const approval = yield* selectApproval(input.attestations, input.treeSha, input.policyDigest);
    const proofs = yield* selectProofs(input);
    const env: ShipStampEnv = {
      baseTreeSha: input.env.baseTreeSha,
      toolchainDigest: input.env.toolchainDigest,
      depsDigest: input.env.depsDigest,
    };
    const core: StampCore = {
      runId: input.runId,
      nodeId: input.nodeId,
      treeSha: input.treeSha,
      baseTreeSha: input.baseTreeSha,
      policyDigest: input.policyDigest,
      env,
      attestations: [approval, ...proofs],
    };
    const attestationsDigest = yield* sha256Canonical({ v: 1, ...core });
    const noteJson = canonicalJson({ v: 1, ...core, attestationsDigest });
    if (Buffer.byteLength(noteJson, "utf8") > MAX_NOTE_BYTES) {
      return yield* fail(
        "invalid_input",
        `serialized attestation note exceeds MAX_NOTE_BYTES (${MAX_NOTE_BYTES})`,
      );
    }
    const commitMessage = [
      title,
      "",
      `Fcktory-Run: ${core.runId}`,
      `Fcktory-Attestations: sha256:${attestationsDigest}`,
      `Fcktory-Tree: ${core.treeSha}`,
      `Fcktory-Policy: ${core.policyDigest}`,
      "",
    ].join("\n");
    return { ...core, attestationsDigest, commitMessage, noteJson };
  });

const parseTrailerLine = (
  line: string,
): { readonly key: string; readonly value: string } | undefined => {
  const sep = line.indexOf(": ");
  if (sep <= 0) return undefined;
  const key = line.slice(0, sep);
  const value = line.slice(sep + 2);
  if (!TRAILER_KEY.test(key) || value.length === 0 || value !== value.trim()) return undefined;
  return { key, value };
};

const parseTrailers = (commitMessage: string) => {
  if (
    typeof commitMessage !== "string" ||
    !commitMessage.isWellFormed() ||
    hasControlChar(commitMessage, true)
  ) {
    return fail("invalid_trailer", "commit message contains invalid control characters");
  }
  const paragraphs = stripTrailingNewlines(commitMessage).split(/\n{2,}/);
  if (paragraphs.length < 2 || paragraphs[0]!.trim().length === 0) {
    return fail("invalid_trailer", "commit message must have a subject and a trailer block");
  }
  for (const para of paragraphs.slice(0, -1)) {
    for (const line of para.split("\n")) {
      if (FCKTORY_TRAILER_PREFIX.test(line)) {
        return fail("invalid_trailer", "Fcktory-* trailer found outside the trailer block");
      }
      if (isDividerLine(line)) {
        return fail("invalid_trailer", "Git patch divider line '---' is forbidden before trailers");
      }
    }
  }
  const seen = new Map<string, { readonly key: string; readonly value: string }>();
  for (const line of paragraphs.at(-1)!.split("\n")) {
    if (isDividerLine(line)) {
      return fail("invalid_trailer", "Git patch divider line '---' is forbidden in trailer block");
    }
    const parsed = parseTrailerLine(line);
    if (parsed === undefined) {
      return fail("invalid_trailer", `malformed trailer line: ${JSON.stringify(line)}`);
    }
    const lower = parsed.key.toLowerCase();
    if (seen.has(lower)) return fail("invalid_trailer", `duplicate trailer '${parsed.key}'`);
    seen.set(lower, parsed);
  }
  for (const required of REQUIRED_TRAILERS) {
    const entry = seen.get(required.toLowerCase());
    if (entry?.key !== required) {
      return fail("invalid_trailer", `missing or mis-cased required trailer '${required}'`);
    }
  }
  const runId = seen.get("fcktory-run")!.value;
  const digestMatch = SHA256_TRAILER.exec(seen.get("fcktory-attestations")!.value);
  const treeSha = seen.get("fcktory-tree")!.value;
  const policyDigest = seen.get("fcktory-policy")!.value;
  if (!isRefRunId(runId) || !digestMatch || !isTreeSha(treeSha) || !isTrailerToken(policyDigest)) {
    return fail("invalid_trailer", "Fcktory-* trailer value failed strict validation");
  }
  return Effect.succeed({ runId, attestationsDigest: digestMatch[1]!, treeSha, policyDigest });
};

const parseNoteAttestations = (
  raw: unknown,
  treeSha: string,
  policyDigest: string,
  env: ShipStampEnv,
): Effect.Effect<ReadonlyArray<Attestation>, ShipStampError> => {
  if (!Array.isArray(raw) || raw.length === 0) {
    return fail("invalid_note", "note attestations must be a non-empty array");
  }
  const first = raw[0];
  if (
    !isRecord(first) ||
    !Object.keys(first).every((k) => APPROVAL_KEYS.has(k)) ||
    first.kind !== "human_approval" ||
    !isSafeScalar(first.gateId) ||
    first.port !== "approve" ||
    first.sourceTreeSha !== treeSha ||
    first.policyDigest !== policyDigest ||
    !isPosSafeInt(first.seq) ||
    (first.selectedKey !== undefined && !isWellFormedString(first.selectedKey)) ||
    (first.artifactDigest !== undefined && !isWellFormedString(first.artifactDigest))
  ) {
    return fail("invalid_note", "note must begin with a valid human_approval for tree and policy");
  }
  const proofs: Array<MachineProof> = [];
  let prevCheckId: string | undefined;
  for (const item of raw.slice(1)) {
    if (
      !isRecord(item) ||
      !Object.keys(item).every((k) => PROOF_KEYS.has(k)) ||
      item.kind !== "machine_proof" ||
      !isWellFormedString(item.checkId) ||
      !isSafeScalar(item.checkSpecDigest) ||
      item.toolchainDigest !== env.toolchainDigest ||
      item.depsDigest !== env.depsDigest ||
      item.treeSha !== treeSha ||
      (item.treeKind !== "source" && item.treeKind !== "combined") ||
      item.status !== "pass" ||
      !isPosSafeInt(item.seq) ||
      !Array.isArray(item.covers) ||
      !item.covers.every(isWellFormedString)
    ) {
      return fail("invalid_note", "note contains an invalid or mismatched machine_proof");
    }
    const covers = item.covers;
    const sortedCovers = [...new Set(covers)].toSorted();
    if (sortedCovers.length !== covers.length || sortedCovers.some((c, i) => c !== covers[i])) {
      return fail("invalid_note", "note machine_proof covers are not canonically sorted");
    }
    if (prevCheckId !== undefined && !(prevCheckId < item.checkId)) {
      return fail("invalid_note", "note machine_proofs must be strictly ordered by checkId");
    }
    prevCheckId = item.checkId;
    proofs.push(normalizeProof(item as unknown as MachineProof));
  }
  return Effect.succeed([normalizeApproval(first as unknown as HumanApproval), ...proofs]);
};

/**
 * Verifies commit trailers and `refs/notes/fcktory` JSON against `expectedTreeSha` (and
 * optional run/policy/check expectations), recomputing the `effect/crypto` SHA-256 digest.
 */
export const verifyShipStamp = (
  input: VerifyShipStampInput,
): Effect.Effect<VerifiedShipStamp, ShipStampError> =>
  Effect.gen(function* () {
    if (
      !isRecord(input) ||
      typeof input.expectedTreeSha !== "string" ||
      !isTreeSha(input.expectedTreeSha)
    ) {
      return yield* fail("invalid_input", "expectedTreeSha must be a valid Git tree SHA");
    }
    const trailers = yield* parseTrailers(input.commitMessage);
    if (typeof input.noteJson !== "string" || !input.noteJson.isWellFormed()) {
      return yield* fail("invalid_note", "noteJson must be a well-formed string");
    }
    // Git notes show may append a single trailing LF; anything else must match canonical JSON byte-for-byte.
    const normalizedNote = input.noteJson.endsWith("\n")
      ? input.noteJson.slice(0, -1)
      : input.noteJson;
    if (Buffer.byteLength(normalizedNote, "utf8") > MAX_NOTE_BYTES) {
      return yield* fail("invalid_note", `noteJson exceeds MAX_NOTE_BYTES (${MAX_NOTE_BYTES})`);
    }
    let rawNote: unknown;
    try {
      rawNote = JSON.parse(normalizedNote);
    } catch {
      return yield* fail("invalid_note", "noteJson is not valid JSON");
    }
    if (
      !isRecord(rawNote) ||
      !hasExactKeys(rawNote, NOTE_KEYS) ||
      rawNote.v !== 1 ||
      typeof rawNote.runId !== "string" ||
      !isRefRunId(rawNote.runId) ||
      !isWellFormedString(rawNote.nodeId) ||
      typeof rawNote.treeSha !== "string" ||
      !isTreeSha(rawNote.treeSha) ||
      typeof rawNote.baseTreeSha !== "string" ||
      !isTreeSha(rawNote.baseTreeSha) ||
      !isTrailerToken(rawNote.policyDigest) ||
      typeof rawNote.attestationsDigest !== "string" ||
      !SHA256_HEX.test(rawNote.attestationsDigest) ||
      !isRecord(rawNote.env) ||
      !hasExactKeys(rawNote.env, ENV_KEYS) ||
      rawNote.env.baseTreeSha !== rawNote.baseTreeSha ||
      !isSafeScalar(rawNote.env.toolchainDigest) ||
      !isSafeScalar(rawNote.env.depsDigest)
    ) {
      return yield* fail("invalid_note", "noteJson does not match the v1 attestation note schema");
    }
    const env: ShipStampEnv = {
      baseTreeSha: rawNote.env.baseTreeSha as string,
      toolchainDigest: rawNote.env.toolchainDigest,
      depsDigest: rawNote.env.depsDigest,
    };
    const attestations = yield* parseNoteAttestations(
      rawNote.attestations,
      rawNote.treeSha,
      rawNote.policyDigest,
      env,
    );
    const core: StampCore = {
      runId: rawNote.runId,
      nodeId: rawNote.nodeId,
      treeSha: rawNote.treeSha,
      baseTreeSha: rawNote.baseTreeSha,
      policyDigest: rawNote.policyDigest,
      env,
      attestations,
    };
    const recomputed = yield* sha256Canonical({ v: 1, ...core });
    if (recomputed !== rawNote.attestationsDigest || recomputed !== trailers.attestationsDigest) {
      return yield* fail("digest_mismatch", "recomputed attestationsDigest does not match stamp");
    }
    if (normalizedNote !== canonicalJson({ v: 1, ...core, attestationsDigest: recomputed })) {
      return yield* fail(
        "invalid_note",
        "noteJson must match canonical JSON byte-for-byte (rejecting duplicate keys or rounding)",
      );
    }
    if (
      trailers.runId !== core.runId ||
      trailers.treeSha !== core.treeSha ||
      trailers.policyDigest !== core.policyDigest ||
      core.treeSha !== input.expectedTreeSha ||
      (input.expectedRunId !== undefined && core.runId !== input.expectedRunId) ||
      (input.expectedPolicyDigest !== undefined &&
        core.policyDigest !== input.expectedPolicyDigest) ||
      (input.expectedBaseTreeSha !== undefined && core.baseTreeSha !== input.expectedBaseTreeSha) ||
      (input.expectedEnv !== undefined &&
        (!isRecord(input.expectedEnv) ||
          env.baseTreeSha !== input.expectedEnv.baseTreeSha ||
          env.toolchainDigest !== input.expectedEnv.toolchainDigest ||
          env.depsDigest !== input.expectedEnv.depsDigest))
    ) {
      return yield* fail("subject_mismatch", "stamp subject does not match trailers or target");
    }
    if (
      input.expectedRequiredChecks !== undefined ||
      input.expectedCheckSpecDigests !== undefined
    ) {
      if (
        input.expectedRequiredChecks !== undefined &&
        (!Array.isArray(input.expectedRequiredChecks) ||
          !(input.expectedRequiredChecks as ReadonlyArray<unknown>).every(isWellFormedString))
      ) {
        return yield* fail(
          "invalid_input",
          "expectedRequiredChecks must be an array of well-formed strings",
        );
      }
      if (
        input.expectedCheckSpecDigests !== undefined &&
        !isRecord(input.expectedCheckSpecDigests)
      ) {
        return yield* fail("invalid_input", "expectedCheckSpecDigests must be an object");
      }
      const proofs = new Map(
        attestations
          .filter((a): a is MachineProof => a.kind === "machine_proof")
          .map((p) => [p.checkId, p] as const),
      );
      if (input.expectedRequiredChecks !== undefined) {
        for (const checkId of new Set(input.expectedRequiredChecks)) {
          const proof = proofs.get(checkId);
          if (proof === undefined) {
            return yield* fail("missing_proof", `verified stamp lacks required check '${checkId}'`);
          }
          if (input.expectedCheckSpecDigests !== undefined) {
            const expectedSpec = Object.hasOwn(input.expectedCheckSpecDigests, checkId)
              ? input.expectedCheckSpecDigests[checkId]
              : undefined;
            if (typeof expectedSpec !== "string" || proof.checkSpecDigest !== expectedSpec) {
              return yield* fail(
                "missing_proof",
                `verified stamp check '${checkId}' has mismatched checkSpecDigest`,
              );
            }
          }
        }
        // Any optional proof present in the note must still match checkSpecDigests when listed.
        if (input.expectedCheckSpecDigests !== undefined) {
          for (const [checkId, proof] of proofs) {
            if (!Object.hasOwn(input.expectedCheckSpecDigests, checkId)) continue;
            const expectedSpec = input.expectedCheckSpecDigests[checkId];
            if (typeof expectedSpec !== "string" || proof.checkSpecDigest !== expectedSpec) {
              return yield* fail(
                "missing_proof",
                `verified stamp check '${checkId}' has mismatched checkSpecDigest`,
              );
            }
          }
        }
      } else if (input.expectedCheckSpecDigests !== undefined) {
        // When expectedRequiredChecks is omitted, enforce every digest entry and every proof in the note.
        const checksToVerify = new Set<string>([
          ...Object.keys(input.expectedCheckSpecDigests),
          ...proofs.keys(),
        ]);
        for (const checkId of checksToVerify) {
          const proof = proofs.get(checkId);
          if (proof === undefined) {
            return yield* fail("missing_proof", `verified stamp lacks required check '${checkId}'`);
          }
          const expectedSpec = Object.hasOwn(input.expectedCheckSpecDigests, checkId)
            ? input.expectedCheckSpecDigests[checkId]
            : undefined;
          if (typeof expectedSpec !== "string" || proof.checkSpecDigest !== expectedSpec) {
            return yield* fail(
              "missing_proof",
              `verified stamp check '${checkId}' has mismatched checkSpecDigest`,
            );
          }
        }
      }
    }
    return { ...core, attestationsDigest: recomputed };
  });
