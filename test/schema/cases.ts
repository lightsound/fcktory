/**
 * Independent fixtures for the wire schemas: the vocabularies are copied from
 * docs/architecture-blueprint.md §3-1 / §3-2 and the M1 Phase 2 brief §1-1,
 * not from production.
 */

const STATIONS = [
  "design_room",
  "forge",
  "lab_fast",
  "lab_deep",
  "council_room",
  "control_tower",
  "shipping_dock",
];

const FAILURES = [
  "timeout",
  "idle_stalled",
  "crash",
  "no_submit",
  "schema_unmet",
  "refusal",
  "sandbox_violation",
  "secret_detected",
  "cli_version_mismatch",
  "lease_lost",
  "auth_required",
  "rate_limited",
  "quota_exhausted",
  "budget_exceeded",
  "cancelled",
];

const TOOL_KINDS = [
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
];

const ARTIFACT_KINDS = [
  "git_diff",
  "html_mockup",
  "image",
  "preview_url",
  "check_report",
  "mutant_survivors",
  "formal_trace",
  "review_findings",
  "log",
];

const DURABLE_TYPES = [
  "run.created",
  "run.started",
  "run.completed",
  "run.failed",
  "run.cancelled",
  "map.expanded",
  "join.resolved",
  "node.queued",
  "node.started",
  "exec.sealing",
  "exec.sealed",
  "seal.drift",
  "node.completed",
  "node.failed",
  "proof.issued",
  "edge.traversed",
  "loop.iteration.started",
  "actor.spawned",
  "actor.activity",
  "actor.handoff",
  "actor.finished",
  "check.finished",
  "findings.reconciled",
  "gate.opened",
  "gate.resolved",
  "ship.completed",
  "artifact.created",
  "usage.reported",
  "score.recorded",
  "quota.observed",
  "run.held",
];

const EPHEMERAL_TYPES = [
  "message.delta",
  "tool.output_chunk",
  "advisory_check.output",
  "heartbeat",
];

type CodecName =
  | "StationKind"
  | "FailureKind"
  | "ToolKind"
  | "DurableEventType"
  | "Seg"
  | "ArtifactRef"
  | "Attestation"
  | "AttestationDraft"
  | "EventEnvelope"
  | "EphemeralEvent";

export interface SchemaCase {
  readonly codec: CodecName;
  readonly name: string;
  readonly value: unknown;
  readonly valid: boolean;
}

const ok = (codec: CodecName, name: string, value: unknown): SchemaCase => ({
  codec,
  name,
  value,
  valid: true,
});
const bad = (codec: CodecName, name: string, value: unknown): SchemaCase => ({
  codec,
  name,
  value,
  valid: false,
});

const loop = { kind: "loop", node: "fix", iteration: 2, humanRound: 1 };
const artifact = {
  artifactId: "a1",
  kind: "git_diff",
  title: "diff",
  mimeType: "text/x-diff",
  byteSize: 0,
  sha256: "ab",
  uri: "blob:ab",
};
const humanDraft = { kind: "human_approval", gateId: "g", port: "approve", policyDigest: "p" };
const human = { ...humanDraft, seq: 1 };
const proofDraft = {
  kind: "machine_proof",
  checkId: "lint",
  checkSpecDigest: "s",
  toolchainDigest: "t",
  depsDigest: "d",
  treeSha: "tree",
  treeKind: "source",
  status: "pass",
  covers: ["lint"],
};
const proof = { ...proofDraft, seq: 1 };
const envelope = {
  v: 1,
  runId: "r",
  seq: 1,
  gseq: 1,
  id: "00000000000000000000000001",
  ts: 0,
  type: "run.created",
  scope: [],
  data: null,
};
const ephemeral = { runId: "r", type: "heartbeat", ts: 0, scope: [], data: "x" };

export const schemaCases: ReadonlyArray<SchemaCase> = [
  ...STATIONS.map((value) => ok("StationKind", value, value)),
  bad("StationKind", "capitalised", "Forge"),
  bad("StationKind", "number", 1),
  ...FAILURES.map((value) => ok("FailureKind", value, value)),
  bad("FailureKind", "test failure is a port", "test_failed"),
  ...TOOL_KINDS.map((value) => ok("ToolKind", value, value)),
  bad("ToolKind", "write", "write"),
  ...DURABLE_TYPES.map((value) => ok("DurableEventType", value, value)),
  bad("DurableEventType", "ephemeral type", "message.delta"),
  ok("Seg", "loop", loop),
  ok("Seg", "loop at zero", { ...loop, iteration: 0, humanRound: 0 }),
  bad("Seg", "negative iteration", { ...loop, iteration: -1 }),
  bad("Seg", "negative human round", { ...loop, humanRound: -1 }),
  bad("Seg", "fractional iteration", { ...loop, iteration: 1.5 }),
  bad("Seg", "loop without node", { kind: "loop", iteration: 1, humanRound: 0 }),
  ok("Seg", "map", { kind: "map", node: "files", key: "a.ts" }),
  bad("Seg", "map without key", { kind: "map", node: "files" }),
  bad("Seg", "map with numeric key", { kind: "map", node: "files", key: 1 }),
  ok("Seg", "par", { kind: "par", node: "council", branch: "claude" }),
  ok("Seg", "shadow par", { kind: "par", node: "council", branch: "codex", shadow: true }),
  bad("Seg", "par with string shadow", { kind: "par", node: "c", branch: "b", shadow: "yes" }),
  bad("Seg", "par without branch", { kind: "par", node: "c" }),
  bad("Seg", "call segment", { kind: "call", node: "c" }),
  ...ARTIFACT_KINDS.map((kind) => ok("ArtifactRef", kind, { ...artifact, kind })),
  ok("ArtifactRef", "with optionals", { ...artifact, subjectTreeSha: "t", summary80: "s" }),
  bad("ArtifactRef", "unknown kind", { ...artifact, kind: "video" }),
  bad("ArtifactRef", "negative size", { ...artifact, byteSize: -1 }),
  bad("ArtifactRef", "numeric tree", { ...artifact, subjectTreeSha: 1 }),
  bad("ArtifactRef", "numeric summary", { ...artifact, summary80: 1 }),
  bad("ArtifactRef", "without uri", { ...artifact, uri: undefined }),
  ok("Attestation", "human approval", human),
  ok("Attestation", "human approval with optionals", {
    ...human,
    selectedKey: "b",
    sourceTreeSha: "t",
    artifactDigest: "a",
  }),
  bad("Attestation", "human approval at seq 0", { ...human, seq: 0 }),
  bad("Attestation", "human approval without policy", { ...human, policyDigest: undefined }),
  bad("Attestation", "numeric selected key", { ...human, selectedKey: 1 }),
  bad("Attestation", "numeric source tree", { ...human, sourceTreeSha: 1 }),
  bad("Attestation", "numeric artifact digest", { ...human, artifactDigest: 1 }),
  ok("Attestation", "machine proof", proof),
  ok("Attestation", "machine proof on a combined tree", { ...proof, treeKind: "combined" }),
  bad("Attestation", "failing proof", { ...proof, status: "fail" }),
  bad("Attestation", "unknown tree kind", { ...proof, treeKind: "base" }),
  bad("Attestation", "numeric covers", { ...proof, covers: [1] }),
  bad("Attestation", "proof without deps digest", { ...proof, depsDigest: undefined }),
  bad("Attestation", "unknown kind", { ...proof, kind: "ai_review" }),
  ok("AttestationDraft", "human approval draft", humanDraft),
  ok("AttestationDraft", "human approval draft with optionals", {
    ...humanDraft,
    selectedKey: "b",
    sourceTreeSha: "t",
    artifactDigest: "a",
  }),
  bad("AttestationDraft", "human approval draft without policy", {
    ...humanDraft,
    policyDigest: undefined,
  }),
  ok("AttestationDraft", "machine proof draft", proofDraft),
  ok("AttestationDraft", "machine proof draft combined", { ...proofDraft, treeKind: "combined" }),
  bad("AttestationDraft", "machine proof draft missing checkId", {
    ...proofDraft,
    checkId: undefined,
  }),
  bad("AttestationDraft", "machine proof draft bad status", { ...proofDraft, status: "fail" }),
  bad("AttestationDraft", "machine proof draft bad treeKind", { ...proofDraft, treeKind: "base" }),
  ok("EventEnvelope", "minimal", envelope),
  ok("EventEnvelope", "max 128-bit ulid id", {
    ...envelope,
    id: "7ZZZZZZZZZZZZZZZZZZZZZZZZZ",
  }),
  ok("EventEnvelope", "every optional field", {
    ...envelope,
    scope: [loop, { kind: "map", node: "m", key: "k" }],
    nodeId: "n",
    execId: "e",
    attempt: 1,
    actorId: "a",
    parentActorId: "p",
    causedBy: 1,
  }),
  ...DURABLE_TYPES.map((type) => ok("EventEnvelope", `type ${type}`, { ...envelope, type })),
  bad("EventEnvelope", "version 2", { ...envelope, v: 2 }),
  bad("EventEnvelope", "seq 0", { ...envelope, seq: 0 }),
  bad("EventEnvelope", "gseq 0", { ...envelope, gseq: 0 }),
  bad("EventEnvelope", "negative ts", { ...envelope, ts: -1 }),
  bad("EventEnvelope", "attempt 0", { ...envelope, attempt: 0 }),
  bad("EventEnvelope", "causedBy 0", { ...envelope, causedBy: 0 }),
  bad("EventEnvelope", "ephemeral type", { ...envelope, type: "heartbeat" }),
  bad("EventEnvelope", "bad scope", { ...envelope, scope: [{ kind: "loop", node: "x" }] }),
  bad("EventEnvelope", "numeric node", { ...envelope, nodeId: 1 }),
  bad("EventEnvelope", "numeric exec", { ...envelope, execId: 1 }),
  bad("EventEnvelope", "numeric actor", { ...envelope, actorId: 1 }),
  bad("EventEnvelope", "numeric parent actor", { ...envelope, parentActorId: 1 }),
  bad("EventEnvelope", "numeric run", { ...envelope, runId: 1 }),
  bad("EventEnvelope", "numeric id", { ...envelope, id: 1 }),
  bad("EventEnvelope", "non-ulid id", { ...envelope, id: "r:1" }),
  bad("EventEnvelope", "short ulid id", { ...envelope, id: "0000000000000000000000000" }),
  bad("EventEnvelope", "long ulid id", { ...envelope, id: "000000000000000000000000012" }),
  bad("EventEnvelope", "lowercase ulid id", { ...envelope, id: "0000000000000000000000000a" }),
  bad("EventEnvelope", "crockford I in id", { ...envelope, id: "0000000000000000000000000I" }),
  bad("EventEnvelope", "crockford L in id", { ...envelope, id: "0000000000000000000000000L" }),
  bad("EventEnvelope", "crockford O in id", { ...envelope, id: "0000000000000000000000000O" }),
  bad("EventEnvelope", "crockford U in id", { ...envelope, id: "0000000000000000000000000U" }),
  bad("EventEnvelope", "128-bit overflow ulid id (8)", {
    ...envelope,
    id: "80000000000000000000000000",
  }),
  bad("EventEnvelope", "128-bit overflow ulid id (Z)", {
    ...envelope,
    id: "ZZZZZZZZZZZZZZZZZZZZZZZZZZ",
  }),
  ...EPHEMERAL_TYPES.map((type) => ok("EphemeralEvent", type, { ...ephemeral, type })),
  ok("EphemeralEvent", "with owners", { ...ephemeral, nodeId: "n", execId: "e", actorId: "a" }),
  bad("EphemeralEvent", "durable type", { ...ephemeral, type: "run.created" }),
  bad("EphemeralEvent", "negative ts", { ...ephemeral, ts: -1 }),
  bad("EphemeralEvent", "bad scope", { ...ephemeral, scope: [1] }),
  bad("EphemeralEvent", "numeric node", { ...ephemeral, nodeId: 1 }),
  bad("EphemeralEvent", "numeric exec", { ...ephemeral, execId: 1 }),
  bad("EphemeralEvent", "numeric actor", { ...ephemeral, actorId: 1 }),
  bad("EphemeralEvent", "numeric run", { ...ephemeral, runId: 1 }),
];
