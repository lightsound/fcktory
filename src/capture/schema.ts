import { Schema } from "effect";
import { DurableEventData, FailureKind, Seg } from "../schema/event.ts";
import type { FailureCause, GateRiskTier } from "../schema/types.ts";

const SHA256_HEX = /^[0-9a-f]{64}$/;
const GIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const NonEmpty = Schema.String.check(Schema.isMinLength(1));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const CLASSIFICATIONS = ["failed", "human_overrule", "pushback", "completed", "cancelled"] as const;

const RISK_TIERS = ["tier0", "tier1", "tier2"] as const satisfies ReadonlyArray<GateRiskTier>;
const RUN_STATUSES = ["none", "created", "running", "completed", "failed", "cancelled"] as const;

const FailureCauseSchema: Schema.Codec<FailureCause> = Schema.Struct({
  nodeId: Schema.String,
  scope: Schema.Array(Seg),
  why: Schema.Literals(["unwired_port", "ship_blocked", "node_failed", "budget", "defect"]),
  port: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
});

const Amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * What the starts of one AI node used, as the source run's log has it. A start that reported
 * no tokens (or no cost) is counted as unknown: 0 is what a failed start writes, never a fact.
 */
const UsageTallySchema = Schema.Struct({
  starts: Count,
  tokens: Amount,
  /** Starts whose tokens are unknown. */
  unknownTokens: Count,
  costUsd: Amount,
  /** Starts whose cost is unknown. */
  unknownCost: Count,
  /** Starts that ran on a fallback. */
  switched: Count,
});

const CaptureUsageSchema = Schema.Struct({
  /** Whether the run opened a gate; if not, `untilGate` is the whole run. */
  gateReached: Schema.Boolean,
  nodes: Schema.Array(
    Schema.Struct({
      nodeId: NonEmpty,
      role: NonEmpty,
      untilGate: UsageTallySchema,
      whole: UsageTallySchema,
    }),
  ),
});

/** The tree of the first gate whose answer overruled the AIs (amend, reject, pushback). */
const CaptureOverruledSchema = Schema.Struct({
  gateId: NonEmpty,
  treeSha: Schema.String.check(Schema.isPattern(GIT_SHA)),
  /** Whether the bundle holds it; false when a secret was found in it, or it was gone. */
  bundled: Schema.Boolean,
});

const CapturePinRefSchema = Schema.Struct({
  ref: NonEmpty,
  treeSha: Schema.String.check(Schema.isPattern(GIT_SHA)),
});

const CaptureCheckObservationSchema = Schema.Struct({
  nodeId: Schema.String,
  checkId: Schema.String,
  status: Schema.Literals(["pass", "fail", "inconclusive"]),
  covers: Schema.optional(Schema.Array(Schema.String)),
});

const CaptureGateObservationSchema = Schema.Struct({
  gateId: NonEmpty,
  nodeId: Schema.NullOr(Schema.String),
  port: NonEmpty,
  selectedKey: Schema.optional(Schema.String),
  comment: Schema.optional(Schema.String),
  sourceTreeSha: Schema.optional(Schema.String),
  riskTier: Schema.optional(Schema.Literals(RISK_TIERS)),
});

/** Deterministic regression fixture schema (`case.json`) produced by `fcktory capture`. */
export const CaptureCaseSchema = Schema.Struct({
  v: Schema.Literal(1),
  caseId: NonEmpty,
  capturedAt: NonEmpty,
  sourceRunId: NonEmpty,
  classification: Schema.Literals(CLASSIFICATIONS),
  redacted: Schema.Boolean,
  baseTreeSha: NonEmpty,
  finalTreeSha: Schema.optional(Schema.String),
  pinRefs: Schema.Array(CapturePinRefSchema),
  bundleFile: Schema.optional(NonEmpty),
  bundleSha256: Schema.optional(Schema.String.check(Schema.isPattern(SHA256_HEX))),
  graph: Schema.Unknown,
  cast: Schema.Record(Schema.String, Schema.Unknown),
  policy: Schema.Record(Schema.String, Schema.Unknown),
  policyDigest: Schema.String,
  env: Schema.Struct({
    baseTreeSha: NonEmpty,
    toolchainDigest: Schema.String,
    depsDigest: Schema.String,
  }),
  instructions: Schema.optional(
    Schema.Record(Schema.String, Schema.Struct({ template: Schema.String, digest: Schema.String })),
  ),
  observations: Schema.Struct({
    failure: Schema.optional(FailureKind),
    failureCause: Schema.optional(FailureCauseSchema),
    checks: Schema.Array(CaptureCheckObservationSchema),
    gates: Schema.Array(CaptureGateObservationSchema),
    finalStatus: Schema.Literals(RUN_STATUSES),
    asOfSeq: Count,
  }),
  // What `fcktory replay` reads (M4-4c-2); absent from the cases captured before it.
  review: DurableEventData["run.created"].fields.review,
  usage: Schema.optional(CaptureUsageSchema),
  overruled: Schema.optional(CaptureOverruledSchema),
  integritySha256: Schema.String.check(Schema.isPattern(SHA256_HEX)),
});

export type CaptureClassification = (typeof CLASSIFICATIONS)[number];
export type CapturePinRef = typeof CapturePinRefSchema.Type;
export type UsageTally = typeof UsageTallySchema.Type;
export type CaptureUsage = typeof CaptureUsageSchema.Type;
export type CaptureOverruled = typeof CaptureOverruledSchema.Type;
export type CaptureCheckObservation = typeof CaptureCheckObservationSchema.Type;
export type CaptureGateObservation = typeof CaptureGateObservationSchema.Type;
export type CaptureCase = typeof CaptureCaseSchema.Type;
export type CaptureCaseBody = Omit<CaptureCase, "integritySha256">;
