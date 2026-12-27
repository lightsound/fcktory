/**
 * Wire types of the event log (docs/architecture-blueprint.md §3-1 / §3-2).
 *
 * This module is type-only on purpose: the zero-dependency reducer and any
 * non-Effect UI can import it without pulling in a single runtime module.
 * The runtime `Schema` codecs in `./event.ts` are checked against these types.
 */

import type { ToolKind as AcpToolKind } from "@agentclientprotocol/sdk";

/** `All` when `Listed` names every member of `All`, otherwise `never`. */
export type Exhaustive<All, Listed> = [All] extends [Listed] ? All : never;

export type StationKind =
  | "design_room"
  | "forge"
  | "lab_fast"
  | "lab_deep"
  | "council_room"
  | "control_tower"
  | "shipping_dock";

/** Infrastructure failures only: failing tests and review pushbacks are output ports. */
export type FailureKind =
  | "timeout"
  | "idle_stalled"
  | "crash"
  | "no_submit"
  | "schema_unmet"
  | "refusal"
  | "sandbox_violation"
  | "secret_detected"
  | "cli_version_mismatch"
  | "lease_lost"
  | "auth_required"
  | "rate_limited"
  | "quota_exhausted"
  | "budget_exceeded"
  | "cancelled"
  /** A check that ran but could not judge (its inconclusive port; D3, D4). */
  | "check_inconclusive"
  /** A check that exited with a code its exitCodePortMap does not declare (REPORT 3b-1). */
  | "check_unmapped_exit";

/** The ACP v1 `ToolKind` vocabulary, taken verbatim from `@agentclientprotocol/sdk`. */
export type ToolKind = AcpToolKind;

export type Seg =
  | {
      readonly kind: "loop";
      readonly node: string;
      /** 1 for a loop's first round (REPORT 他-1). */
      readonly iteration: number;
      readonly humanRound: number;
    }
  | { readonly kind: "map"; readonly node: string; readonly key: string }
  | {
      readonly kind: "par";
      readonly node: string;
      readonly branch: string;
      readonly shadow?: boolean | undefined;
    };

export type ArtifactKind =
  | "git_diff"
  | "html_mockup"
  | "image"
  | "preview_url"
  | "check_report"
  | "mutant_survivors"
  | "formal_trace"
  | "review_findings"
  | "log";

export interface ArtifactRef {
  readonly artifactId: string;
  readonly kind: ArtifactKind;
  readonly title: string;
  readonly mimeType: string;
  readonly byteSize: number;
  readonly sha256: string;
  readonly uri: string;
  readonly subjectTreeSha?: string | undefined;
  readonly summary80?: string | undefined;
}

export type GateRiskTier = "tier0" | "tier1" | "tier2";

export interface GateRiskReport {
  readonly tier: GateRiskTier;
  readonly reasons: ReadonlyArray<string>;
  readonly changedPaths: ReadonlyArray<string>;
  readonly deletedPaths: ReadonlyArray<string>;
  readonly protectedHits: ReadonlyArray<string>;
}

export interface GateContext {
  readonly sourceTreeSha?: string;
  readonly previousApprovedTreeSha?: string;
  readonly diffArtifact?: ArtifactRef;
  readonly risk?: GateRiskReport;
  readonly artifacts?: ReadonlyArray<ArtifactRef>;
  /** Who both made and reviewed what this Gate shows; absent when nobody did. */
  readonly sharedVendors?: ReadonlyArray<Vendor>;
  /** The main line's parts of this round that ended without a result for want of quota. */
  readonly missing?: HeldParts;
  /** What all the main line's councils of this round found, taken together. */
  readonly findings?: FindingsReconciled;
}

export interface ShipResult {
  readonly port: "shipped" | "conflict";
  readonly branch?: string;
  readonly commitSha?: string;
  readonly prUrl?: string;
  readonly prNumber?: number;
  readonly attestationsDigest?: string;
  readonly queued?: boolean;
}

/** Human approval and machine proof are independent certificates. */
export type Attestation =
  | {
      readonly kind: "human_approval";
      readonly gateId: string;
      readonly port: string;
      readonly selectedKey?: string | undefined;
      readonly sourceTreeSha?: string | undefined;
      readonly artifactDigest?: string | undefined;
      readonly policyDigest: string;
      readonly seq: number;
    }
  | {
      readonly kind: "machine_proof";
      readonly checkId: string;
      readonly checkSpecDigest: string;
      readonly toolchainDigest: string;
      readonly depsDigest: string;
      readonly treeSha: string;
      readonly treeKind: "source" | "combined";
      readonly status: "pass";
      readonly covers: ReadonlyArray<string>;
      readonly seq: number;
    };

/** An attestation as a writer supplies it: the store stamps `seq` with its event's. */
export type AttestationDraft = Attestation extends infer A
  ? A extends Attestation
    ? Omit<A, "seq">
    : never
  : never;

export interface Location {
  readonly path: string;
  readonly line?: number | undefined;
}

/** Why a run failed, as decide knew it when it ended the run (D4). */
export interface FailureCause {
  readonly nodeId: string;
  readonly scope: ReadonlyArray<Seg>;
  readonly why: "unwired_port" | "ship_blocked" | "node_failed" | "budget" | "defect";
  /** The port an unwired_port or ship_blocked end left by. */
  readonly port?: string;
  /** Why a part broke, in one printable line of the factory's own words (m4-quota-switch.md §3). */
  readonly detail?: string;
}

type Vendor = "anthropic" | "openai" | "google" | "cognition";

/** Why a binding cannot be used now: its quota ran out, a 429, or the reserve is reached. */
type QuotaWhy = "quota_exhausted" | "rate_limited" | "reserve";

/** One candidate of a role: 0 is its own binding, 1 that one's fallback, and so on. */
interface Candidate {
  readonly index: number;
  readonly vendor: Vendor;
  readonly model: string;
}

/**
 * The candidate an execution runs on. run.created's cast stays the only source of bindings:
 * this points at one, and a vendor or model that is not that one's makes it none.
 */
interface UsedBinding extends Candidate {
  readonly switched?: {
    readonly from: Candidate;
    readonly why: QuotaWhy;
    /** Unix ms. When `from` is expected back; absent when nobody said. */
    readonly resumeAt?: number;
  };
}

/** A part that cannot start for want of quota. */
export interface HeldPart {
  readonly nodeId: string;
  readonly scope: ReadonlyArray<Seg>;
  readonly why: QuotaWhy;
  readonly vendor: Vendor;
  readonly model: string;
  /** Unix ms; absent when nobody said. */
  readonly resumeAt?: number;
}

interface HeldParts {
  readonly parts: ReadonlyArray<HeldPart>;
  /** How many parts more there are than listed. */
  readonly more?: number;
}

/**
 * What a run waits on: it goes on by itself (waiting; no parts: nothing waits any more), or
 * once somebody resumes it.
 */
export interface RunHeld extends HeldParts {
  readonly mode: "waiting" | "suspended";
}

/**
 * What one vendor's CLI said about one quota window (technical-decisions QuotaLedger). A
 * claude rate_limit_event carries several windows (rate_limit_info.unifiedWindows), so it
 * becomes one observation per window, its resetsAt seconds turned to ms (REPORT 3c-1).
 */
export interface QuotaObservation {
  readonly vendor: Vendor;
  readonly accountId: string;
  readonly status: "allowed" | "allowed_warning" | "rejected";
  /** 0 to 1. */
  readonly utilization?: number;
  /** Unix ms. */
  readonly resetsAt?: number;
  /** The vendor's window name, such as seven_day. */
  readonly window: string;
}

/**
 * The review settings a run goes by (docs/design/m4-council-replay.md §7), its defaults filled
 * in, so that a later default changes no run already recorded.
 */
interface ReviewSettings {
  readonly v: 1;
  readonly reviewers: ReadonlyArray<{
    readonly role: string;
    /** What this one looks at besides what they all do. */
    readonly focus?: string;
  }>;
  /** Who checks a finding before a human sees it; false: nobody. */
  readonly verify:
    | false
    | {
        /** One or more, in the order they are asked; none of what its own company found. */
        readonly roles: ReadonlyArray<{ readonly role: string; readonly escalateTo?: string }>;
      };
  /** How many rounds in a row without a change end the loop. */
  readonly stopWhenUnchanged: number;
  /**
   * Whether a flaw that was there before the change is a reason to send it back, or only told of;
   * absent, of a run from before the setting: it is one.
   */
  readonly preexisting?: "reject" | "note";
}

/** What marks a run as a replay of a captured case, which never ships (§4 there). */
export interface RunReplay {
  readonly caseId: string;
  /** The run's parentRunId too. */
  readonly sourceRunId: string;
  readonly caseDigest: string;
  readonly scope: "full" | "review";
  /** Of a review, whose run begins from the change: the tree that change was made to. */
  readonly baseTreeSha?: string;
}

/** One review of a council: the node, and the branch, round and item it ran in. */
interface ReviewRef {
  readonly nodeId: string;
  readonly scope: ReadonlyArray<Seg>;
}

/**
 * What a council's reviews said of the same places (docs/design/m4-council-replay.md §3). A
 * finding is named `<execId>#<number>`; its text stays in that execution's exec.sealing. It
 * decides nothing: the join's port alone says where the run goes.
 */
interface FindingsReconciled {
  /** Of each group of that kind, listed below or not, its first finding (members[0]). */
  readonly agreed: ReadonlyArray<string>;
  readonly solo: ReadonlyArray<string>;
  readonly contested: ReadonlyArray<string>;
  /**
   * The version of the rule that grouped them. With it come groups, unread and unstructured,
   * so that a review nobody read is never merely left unsaid; without it, none of them.
   */
  readonly v?: 1;
  readonly groups?: ReadonlyArray<{
    readonly kind: "agreed" | "solo" | "contested";
    readonly members: ReadonlyArray<string>;
    /**
     * near: another group has the place under another category, or is of the same file as a
     * whole. same_vendor: several found it, all of one vendor. verdict_mismatch: a blocker,
     * from a review that let the work pass.
     * unplaced: what it quotes is not in one place of the file, so nothing was compared with it.
     */
    readonly marks?: ReadonlyArray<"near" | "same_vendor" | "verdict_mismatch" | "unplaced">;
  }>;
  /** How many groups more there are than the 100 listed. */
  readonly more?: number;
  /** The reviews that gave no result: neither an agreement nor a pass. */
  readonly unread?: ReadonlyArray<ReviewRef>;
  /** The reviews whose result has another form, so that nothing was compared with it. */
  readonly unstructured?: ReadonlyArray<ReviewRef>;
}

/** The typed `data` of each durable event type. */
interface DurableEventData {
  /**
   * Everything a restart needs to rebuild the run's Plan, in this or another process
   * (D17): the graph, the mode the entry checked it for, the cast and policy themselves
   * (doctor checks them again), the policy's digest and the trees and tools it ran on.
   */
  readonly "run.created": {
    readonly graph: unknown;
    readonly title?: string;
    readonly parentRunId?: string;
    readonly mode: "simulate" | "live";
    readonly cast: Readonly<Record<string, unknown>>;
    readonly policy: Readonly<Record<string, unknown>>;
    readonly policyDigest: string;
    readonly env: {
      readonly baseTreeSha: string;
      readonly toolchainDigest: string;
      readonly depsDigest: string;
    };
    /** executorId -> its instruction template, pinned by the template's SHA-256 (§12-1). */
    readonly instructions?: Readonly<
      Record<string, { readonly template: string; readonly digest: string }>
    >;
    /** What a spent quota does (m4-quota-switch.md §2); without it, it fails the node. */
    readonly quota?: {
      readonly switchAfterMs: number;
      readonly waitUpToMs: number;
      /** A council's branch that nobody can take over: go on without it, or stop. */
      readonly onMissing: "proceed" | "suspend";
    };
    /** Without it, the run's reviews go as they did before M4-4. */
    readonly review?: ReviewSettings;
    readonly replay?: RunReplay;
  };
  readonly "run.started": {};
  readonly "run.completed": {};
  readonly "run.failed": { readonly failure: FailureKind; readonly cause?: FailureCause };
  readonly "run.cancelled": {};
  readonly "map.expanded": { readonly keys: ReadonlyArray<string> };
  readonly "join.resolved": { readonly port: string };
  readonly "node.queued": { readonly station?: StationKind; readonly viaEdgeId?: string };
  readonly "node.started": {
    readonly station?: StationKind;
    readonly binding?: UsedBinding;
    /** The SHA-256 of all a review was shown (m4-council-replay.md §2); a record, never a key. */
    readonly sourceFingerprint?: string;
  };
  readonly "exec.sealing": { readonly port: string; readonly output: unknown };
  readonly "exec.sealed": { readonly treeSha?: string };
  readonly "seal.drift": { readonly expected: string; readonly actual: string };
  readonly "node.completed": { readonly port: string };
  readonly "node.failed": {
    readonly failure: FailureKind;
    /** The part refused a sealed submission after looking for its work (§12-2, §15). */
    readonly sealRefused?: true;
    /** How an AI's CLI ended by itself, in one line of the factory's own words. */
    readonly detail?: string;
    /** On quota_exhausted and rate_limited only: the account, and when it is expected back. */
    readonly quota?: {
      readonly vendor: Vendor;
      readonly accountId: string;
      readonly model: string;
      readonly why: QuotaWhy;
      readonly resumeAt?: number;
      /** The run goes on without this part: it is not tried again. */
      readonly missed?: true;
    };
  };
  readonly "proof.issued": {
    readonly attestation: AttestationDraft;
    /** Where a cached pass came from, when the check was not run again (REPORT 3b-1). */
    readonly reusedFrom?: { readonly runId: string; readonly seq: number };
  };
  readonly "edge.traversed": {
    readonly edgeId: string;
    readonly fromPort: string;
    readonly toNodeId: string;
    readonly tokenId?: string;
    readonly isBackEdge?: boolean;
  };
  readonly "loop.iteration.started": {};
  readonly "actor.spawned": { readonly role: string; readonly harness: string };
  readonly "actor.activity": {
    readonly toolKind: ToolKind;
    readonly locations?: ReadonlyArray<Location>;
    readonly gist80?: string;
  };
  readonly "actor.handoff": { readonly toActorId: string; readonly gist80?: string };
  readonly "actor.finished": {};
  readonly "check.finished": {
    readonly checkId: string;
    readonly status: "pass" | "fail" | "inconclusive";
    readonly covers?: ReadonlyArray<string>;
    /** The artifactId of the check's report (an artifact.created in the same append). */
    readonly reportId?: string;
  };
  readonly "findings.reconciled": FindingsReconciled;
  readonly "gate.opened": GateContext & {
    readonly gateId: string;
    readonly options?: ReadonlyArray<unknown>;
  };
  readonly "gate.resolved": {
    readonly gateId: string;
    readonly port: string;
    readonly selectedKey?: string;
    readonly comment?: string;
    readonly attestation?: AttestationDraft;
  };
  readonly "ship.completed": ShipResult | { readonly port: "blocked" };
  readonly "artifact.created": { readonly artifact: ArtifactRef };
  readonly "usage.reported": {
    readonly tokens: number;
    readonly costUsd: number;
    readonly station?: StationKind;
  };
  readonly "score.recorded": {
    readonly scorer: string;
    readonly label: string;
    readonly score: number;
  };
  readonly "quota.observed": QuotaObservation;
  readonly "run.held": RunHeld;
}

export type DurableEventType = keyof DurableEventData;

export interface EventEnvelope<T extends string = DurableEventType, D = unknown> {
  readonly v: 1;
  readonly runId: string;
  /** Dense 1..N within the Run; never goes back, even across restarts. */
  readonly seq: number;
  /** Dense 1..M across every Run. */
  readonly gseq: number;
  readonly id: string;
  readonly ts: number;
  readonly type: T;
  readonly scope: ReadonlyArray<Seg>;
  readonly nodeId?: string | undefined;
  readonly execId?: string | undefined;
  readonly attempt?: number | undefined;
  readonly actorId?: string | undefined;
  readonly parentActorId?: string | undefined;
  readonly causedBy?: number | undefined;
  readonly data: D;
}

/** A durable event whose `data` is narrowed by its `type`. */
export type DurableEvent = {
  readonly [T in DurableEventType]: EventEnvelope<T, DurableEventData[T]>;
}[DurableEventType];

/** What a writer supplies; the store assigns `v`, `runId`, `seq`, `gseq`, `id` and `ts`. */
export type EventDraft = {
  readonly [T in DurableEventType]: Omit<
    EventEnvelope<T, DurableEventData[T]>,
    "v" | "runId" | "seq" | "gseq" | "id" | "ts"
  >;
}[DurableEventType];

export type EphemeralEventType =
  | "message.delta"
  | "tool.output_chunk"
  | "advisory_check.output"
  | "heartbeat";

/** Never stored and never replayed: it has no `seq` and no `id`. */
export interface EphemeralEvent {
  readonly runId: string;
  readonly type: EphemeralEventType;
  readonly ts: number;
  readonly scope: ReadonlyArray<Seg>;
  readonly nodeId?: string | undefined;
  readonly execId?: string | undefined;
  readonly actorId?: string | undefined;
  readonly data: unknown;
}
