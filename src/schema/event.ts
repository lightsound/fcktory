import { Schema } from "effect";
import { MAX_CANDIDATES } from "../ir/cast.ts";
import type * as T from "./types.ts";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const MAX_ULID_TS = 0xffff_ffff_ffff;

const encodeBase32 = (value: bigint, width: number): string => {
  let out = "";
  let remaining = value;
  for (let i = 0; i < width; i += 1) {
    out = CROCKFORD[Number(remaining & 31n)]! + out;
    remaining >>= 5n;
  }
  return out;
};

/**
 * Formats a deterministic 26-character Crockford Base32 ULID: 48-bit `ts`
 * (10 chars) followed by an 80-bit uniqueness part from `gseq` (16 chars).
 */
export const formatUlid = (ts: number, gseq: number): string => {
  if (!Number.isInteger(ts) || ts < 0 || ts > MAX_ULID_TS) {
    throw new RangeError(`ULID timestamp out of 48-bit range: ${ts}`);
  }
  if (!Number.isSafeInteger(gseq) || gseq < 1) {
    throw new RangeError(`ULID gseq must be a positive safe integer: ${gseq}`);
  }
  return encodeBase32(BigInt(ts), 10) + encodeBase32(BigInt(gseq), 16);
};

const STATION_KINDS = [
  "design_room",
  "forge",
  "lab_fast",
  "lab_deep",
  "council_room",
  "control_tower",
  "shipping_dock",
] as const satisfies ReadonlyArray<T.StationKind>;

export const StationKind: Schema.Codec<
  T.Exhaustive<T.StationKind, (typeof STATION_KINDS)[number]>
> = Schema.Literals(STATION_KINDS);

const FAILURE_KINDS = [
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
  "check_inconclusive",
  "check_unmapped_exit",
] as const satisfies ReadonlyArray<T.FailureKind>;

export const FailureKind: Schema.Codec<
  T.Exhaustive<T.FailureKind, (typeof FAILURE_KINDS)[number]>
> = Schema.Literals(FAILURE_KINDS);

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
] as const satisfies ReadonlyArray<T.ToolKind>;

export const ToolKind: Schema.Codec<T.Exhaustive<T.ToolKind, (typeof TOOL_KINDS)[number]>> =
  Schema.Literals(TOOL_KINDS);

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Position = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

export const Seg: Schema.Codec<T.Seg> = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("loop"),
    node: Schema.String,
    iteration: Count,
    humanRound: Count,
  }),
  Schema.Struct({ kind: Schema.Literal("map"), node: Schema.String, key: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("par"),
    node: Schema.String,
    branch: Schema.String,
    shadow: Schema.optional(Schema.Boolean),
  }),
]);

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
] as const satisfies ReadonlyArray<T.ArtifactKind>;

const ArtifactKind: Schema.Codec<T.Exhaustive<T.ArtifactKind, (typeof ARTIFACT_KINDS)[number]>> =
  Schema.Literals(ARTIFACT_KINDS);

export const ArtifactRef: Schema.Codec<T.ArtifactRef> = Schema.Struct({
  artifactId: Schema.String,
  kind: ArtifactKind,
  title: Schema.String,
  mimeType: Schema.String,
  byteSize: Count,
  sha256: Schema.String,
  uri: Schema.String,
  subjectTreeSha: Schema.optional(Schema.String),
  summary80: Schema.optional(Schema.String),
});

const RISK_TIERS = ["tier0", "tier1", "tier2"] as const satisfies ReadonlyArray<T.GateRiskTier>;
const GateRiskReport: Schema.Codec<T.GateRiskReport> = Schema.Struct({
  tier: Schema.Literals(RISK_TIERS),
  reasons: Schema.Array(Schema.String),
  changedPaths: Schema.Array(Schema.String),
  deletedPaths: Schema.Array(Schema.String),
  protectedHits: Schema.Array(Schema.String),
});

const HumanApprovalFields = {
  kind: Schema.Literal("human_approval"),
  gateId: Schema.String,
  port: Schema.String,
  selectedKey: Schema.optional(Schema.String),
  sourceTreeSha: Schema.optional(Schema.String),
  artifactDigest: Schema.optional(Schema.String),
  policyDigest: Schema.String,
};

const MachineProofFields = {
  kind: Schema.Literal("machine_proof"),
  checkId: Schema.String,
  checkSpecDigest: Schema.String,
  toolchainDigest: Schema.String,
  depsDigest: Schema.String,
  treeSha: Schema.String,
  treeKind: Schema.Literals(["source", "combined"]),
  status: Schema.Literal("pass"),
  covers: Schema.Array(Schema.String),
};

export const AttestationDraft: Schema.Codec<T.AttestationDraft> = Schema.Union([
  Schema.Struct(HumanApprovalFields),
  Schema.Struct(MachineProofFields),
]);

export const Attestation: Schema.Codec<T.Attestation> = Schema.Union([
  Schema.Struct({ ...HumanApprovalFields, seq: Position }),
  Schema.Struct({ ...MachineProofFields, seq: Position }),
]);

const DURABLE_EVENT_TYPES = [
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
] as const satisfies ReadonlyArray<T.DurableEventType>;

export const DurableEventType: Schema.Codec<
  T.Exhaustive<T.DurableEventType, (typeof DURABLE_EVENT_TYPES)[number]>
> = Schema.Literals(DURABLE_EVENT_TYPES);

const Location = Schema.Struct({
  path: Schema.String,
  line: Schema.optional(Schema.Finite),
});

const EmptyData = Schema.Struct({}).check(
  Schema.makeFilter((value) => typeof value === "object" && !Array.isArray(value)),
);

const Vendor = Schema.Literals(["anthropic", "openai", "google", "cognition"]);
const QuotaWhy = Schema.Literals(["quota_exhausted", "rate_limited", "reserve"]);

const CandidateFields = {
  index: Count.check(Schema.isLessThan(MAX_CANDIDATES)),
  vendor: Vendor,
  model: Schema.String,
};

/** The parts one list of them holds; `more` counts the rest. */
const LISTED_PARTS = 100;

/** Names are as long as the graph's are, as in every other event; who prints one cleans it. */
const HeldParts = {
  parts: Schema.Array(
    Schema.Struct({
      nodeId: Schema.String,
      scope: Schema.Array(Seg),
      why: QuotaWhy,
      vendor: Vendor,
      model: Schema.String,
      resumeAt: Schema.optional(Count),
    }),
  ).check(Schema.isMaxLength(LISTED_PARTS)),
  more: Schema.optional(Position),
};

const Held = Schema.Struct({
  mode: Schema.Literals(["waiting", "suspended"]),
  ...HeldParts,
}).check(
  // Only a wait can be said to be over: nothing listed, and nothing more.
  Schema.makeFilter(
    ({ mode, parts, more }) => parts.length > 0 || (mode === "waiting" && more === undefined),
  ),
);

/** One line a terminal shows as it is: no control, format (bidi, zero width) or lone surrogate. */
const Detail = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(500),
  Schema.isPattern(/^[^\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]*$/u),
);

/** A SHA-256 as the factory writes it. */
const Sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

const ReviewSettings = Schema.Struct({
  v: Schema.Literal(1),
  reviewers: Schema.Array(
    Schema.Struct({ role: Schema.String, focus: Schema.optional(Schema.String) }),
  ).check(Schema.isMinLength(1)),
  verify: Schema.Union([
    Schema.Literal(false),
    Schema.Struct({
      roles: Schema.Array(
        Schema.Struct({ role: Schema.String, escalateTo: Schema.optional(Schema.String) }),
      ).check(Schema.isMinLength(1)),
    }),
  ]),
  stopWhenUnchanged: Position,
  preexisting: Schema.optional(Schema.Literals(["reject", "note"])),
});

const ReviewRefs = Schema.Array(Schema.Struct({ nodeId: Schema.String, scope: Schema.Array(Seg) }));

const FindingsReconciled = Schema.Struct({
  agreed: Schema.Array(Schema.String),
  solo: Schema.Array(Schema.String),
  contested: Schema.Array(Schema.String),
  v: Schema.optional(Schema.Literal(1)),
  groups: Schema.optional(
    Schema.Array(
      Schema.Struct({
        kind: Schema.Literals(["agreed", "solo", "contested"]),
        members: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
        marks: Schema.optional(
          Schema.Array(Schema.Literals(["near", "same_vendor", "verdict_mismatch", "unplaced"])),
        ),
      }),
    ).check(Schema.isMaxLength(LISTED_PARTS)),
  ),
  more: Schema.optional(Position),
  unread: Schema.optional(ReviewRefs),
  unstructured: Schema.optional(ReviewRefs),
}).check(
  // Said by a rule, all of it is said, and no group is dropped uncounted or listed amiss.
  Schema.makeFilter(({ agreed, solo, contested, v, groups, more, unread, unstructured }) =>
    v === undefined
      ? [groups, more, unread, unstructured].every((field) => field === undefined)
      : groups !== undefined &&
        unread !== undefined &&
        unstructured !== undefined &&
        (more === undefined || groups.length === LISTED_PARTS) &&
        groups.length + (more ?? 0) === agreed.length + solo.length + contested.length &&
        groups.every(({ kind, members: [first] }) =>
          ({ agreed, solo, contested })[kind].includes(first!),
        ),
  ),
);

export const DurableEventData = {
  "run.created": Schema.Struct({
    graph: Schema.Unknown,
    title: Schema.optional(Schema.String),
    parentRunId: Schema.optional(Schema.String),
    mode: Schema.Literals(["simulate", "live"]),
    cast: Schema.Record(Schema.String, Schema.Unknown),
    policy: Schema.Record(Schema.String, Schema.Unknown),
    policyDigest: Schema.String,
    env: Schema.Struct({
      baseTreeSha: Schema.String,
      toolchainDigest: Schema.String,
      depsDigest: Schema.String,
    }),
    instructions: Schema.optional(
      Schema.Record(
        Schema.String,
        Schema.Struct({ template: Schema.String, digest: Schema.String }),
      ),
    ),
    quota: Schema.optional(
      Schema.Struct({
        switchAfterMs: Count,
        waitUpToMs: Count,
        onMissing: Schema.Literals(["proceed", "suspend"]),
      }),
    ),
    review: Schema.optional(ReviewSettings),
    replay: Schema.optional(
      Schema.Struct({
        caseId: Schema.String,
        sourceRunId: Schema.String,
        caseDigest: Sha256,
        scope: Schema.Literals(["full", "review"]),
        baseTreeSha: Schema.optional(Schema.String),
      }),
    ),
  }).check(
    // A replay's parent is the run it replays.
    Schema.makeFilter(
      ({ parentRunId, replay }) => replay === undefined || replay.sourceRunId === parentRunId,
    ),
  ),
  "run.started": EmptyData,
  "run.completed": EmptyData,
  "run.failed": Schema.Struct({
    failure: FailureKind,
    cause: Schema.optional(
      Schema.Struct({
        nodeId: Schema.String,
        scope: Schema.Array(Seg),
        why: Schema.Literals(["unwired_port", "ship_blocked", "node_failed", "budget", "defect"]),
        port: Schema.optional(Schema.String),
        detail: Schema.optional(Detail),
      }),
    ),
  }),
  "run.cancelled": EmptyData,
  "map.expanded": Schema.Struct({ keys: Schema.Array(Schema.String) }),
  "join.resolved": Schema.Struct({ port: Schema.String }),
  "node.queued": Schema.Struct({
    station: Schema.optional(StationKind),
    viaEdgeId: Schema.optional(Schema.String),
  }),
  "node.started": Schema.Struct({
    station: Schema.optional(StationKind),
    binding: Schema.optional(
      Schema.Struct({
        ...CandidateFields,
        switched: Schema.optional(
          Schema.Struct({
            from: Schema.Struct(CandidateFields),
            why: QuotaWhy,
            resumeAt: Schema.optional(Count),
          }),
        ),
      }),
    ),
    sourceFingerprint: Schema.optional(Sha256),
  }),
  "exec.sealing": Schema.Struct({ port: Schema.String, output: Schema.Unknown }),
  "exec.sealed": Schema.Struct({ treeSha: Schema.optional(Schema.String) }),
  "seal.drift": Schema.Struct({ expected: Schema.String, actual: Schema.String }),
  "node.completed": Schema.Struct({ port: Schema.String }),
  "node.failed": Schema.Struct({
    failure: FailureKind,
    sealRefused: Schema.optional(Schema.Literal(true)),
    detail: Schema.optional(Detail),
    quota: Schema.optional(
      Schema.Struct({
        vendor: Vendor,
        accountId: Schema.String,
        model: Schema.String,
        why: QuotaWhy,
        resumeAt: Schema.optional(Count),
        missed: Schema.optional(Schema.Literal(true)),
      }),
    ),
  }).check(
    Schema.makeFilter(
      ({ failure, quota }) =>
        quota === undefined || failure === "quota_exhausted" || failure === "rate_limited",
    ),
  ),
  "proof.issued": Schema.Struct({
    attestation: AttestationDraft,
    reusedFrom: Schema.optional(Schema.Struct({ runId: Schema.String, seq: Position })),
  }),
  "edge.traversed": Schema.Struct({
    edgeId: Schema.String,
    fromPort: Schema.String,
    toNodeId: Schema.String,
    tokenId: Schema.optional(Schema.String),
    isBackEdge: Schema.optional(Schema.Boolean),
  }),
  "loop.iteration.started": EmptyData,
  "actor.spawned": Schema.Struct({ role: Schema.String, harness: Schema.String }),
  "actor.activity": Schema.Struct({
    toolKind: ToolKind,
    locations: Schema.optional(Schema.Array(Location)),
    gist80: Schema.optional(Schema.String),
  }),
  "actor.handoff": Schema.Struct({
    toActorId: Schema.String,
    gist80: Schema.optional(Schema.String),
  }),
  "actor.finished": EmptyData,
  "check.finished": Schema.Struct({
    checkId: Schema.String,
    status: Schema.Literals(["pass", "fail", "inconclusive"]),
    covers: Schema.optional(Schema.Array(Schema.String)),
    reportId: Schema.optional(Schema.String),
  }),
  "findings.reconciled": FindingsReconciled,
  "gate.opened": Schema.Struct({
    gateId: Schema.String,
    options: Schema.optional(Schema.Array(Schema.Unknown)),
    sourceTreeSha: Schema.optional(Schema.String),
    previousApprovedTreeSha: Schema.optional(Schema.String),
    diffArtifact: Schema.optional(ArtifactRef),
    artifacts: Schema.optional(Schema.Array(ArtifactRef)),
    risk: Schema.optional(GateRiskReport),
    sharedVendors: Schema.optional(
      Schema.Array(Vendor).check(Schema.isMinLength(1), Schema.isUnique()),
    ),
    missing: Schema.optional(
      Schema.Struct(HeldParts).check(Schema.makeFilter(({ parts }) => parts.length > 0)),
    ),
    findings: Schema.optional(
      FindingsReconciled.check(Schema.makeFilter(({ v }) => v !== undefined)),
    ),
  }),
  "gate.resolved": Schema.Struct({
    gateId: Schema.String,
    port: Schema.String,
    selectedKey: Schema.optional(Schema.String),
    comment: Schema.optional(Schema.String),
    attestation: Schema.optional(AttestationDraft),
  }),
  "ship.completed": Schema.Union([
    Schema.Struct({ port: Schema.Literal("blocked") }),
    Schema.Struct({
      port: Schema.Literals(["shipped", "conflict"]),
      branch: Schema.optional(Schema.String),
      commitSha: Schema.optional(Schema.String),
      prUrl: Schema.optional(Schema.String),
      prNumber: Schema.optional(Position),
      attestationsDigest: Schema.optional(Schema.String),
      queued: Schema.optional(Schema.Boolean),
    }),
  ]),
  "artifact.created": Schema.Struct({ artifact: ArtifactRef }),
  "usage.reported": Schema.Struct({
    tokens: Schema.Finite,
    costUsd: Schema.Finite,
    station: Schema.optional(StationKind),
  }),
  "score.recorded": Schema.Struct({
    scorer: Schema.String,
    label: Schema.String,
    score: Schema.Finite,
  }),
  "quota.observed": Schema.Struct({
    vendor: Vendor,
    accountId: Schema.String,
    status: Schema.Literals(["allowed", "allowed_warning", "rejected"]),
    utilization: Schema.optional(
      Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1)),
    ),
    resetsAt: Schema.optional(Count),
    window: Schema.String,
  }),
  "run.held": Held,
} as const satisfies {
  readonly [K in T.DurableEventType]: Schema.Codec<
    Extract<T.DurableEvent, { readonly type: K }>["data"]
  >;
};

const Scope = Schema.Array(Seg);

export const EventEnvelope: Schema.Codec<T.EventEnvelope> = Schema.Struct({
  v: Schema.Literal(1),
  runId: Schema.String,
  seq: Position,
  gseq: Position,
  id: Schema.String.check(Schema.isPattern(ULID)),
  ts: Count,
  type: DurableEventType,
  scope: Scope,
  nodeId: Schema.optional(Schema.String),
  execId: Schema.optional(Schema.String),
  attempt: Schema.optional(Position),
  actorId: Schema.optional(Schema.String),
  parentActorId: Schema.optional(Schema.String),
  causedBy: Schema.optional(Position),
  data: Schema.Unknown,
});

const EPHEMERAL_EVENT_TYPES = [
  "message.delta",
  "tool.output_chunk",
  "advisory_check.output",
  "heartbeat",
] as const satisfies ReadonlyArray<T.EphemeralEventType>;

const EphemeralEventType: Schema.Codec<
  T.Exhaustive<T.EphemeralEventType, (typeof EPHEMERAL_EVENT_TYPES)[number]>
> = Schema.Literals(EPHEMERAL_EVENT_TYPES);

export const EphemeralEvent: Schema.Codec<T.EphemeralEvent> = Schema.Struct({
  runId: Schema.String,
  type: EphemeralEventType,
  ts: Count,
  scope: Scope,
  nodeId: Schema.optional(Schema.String),
  execId: Schema.optional(Schema.String),
  actorId: Schema.optional(Schema.String),
  data: Schema.Unknown,
});
