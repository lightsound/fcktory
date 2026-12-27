import type {
  ArtifactRef,
  Attestation,
  FailureKind,
  GateContext,
  RunHeld,
  RunReplay,
  Location,
  Seg,
  ToolKind,
} from "../schema/types.ts";

/** Plain JSON views folded from the durable log; absent values are `null`, never `undefined`. */

export type NodeStatus =
  | "queued"
  | "running"
  | "sealing"
  | "sealed"
  | "completed"
  | "failed"
  | "superseded";

export interface NodeView {
  readonly scope: ReadonlyArray<Seg>;
  readonly nodeId: string;
  readonly status: NodeStatus;
  readonly execId: string | null;
  readonly attempt: number | null;
  readonly port: string | null;
  readonly failure: FailureKind | null;
  readonly check: "pass" | "fail" | "inconclusive" | null;
}

interface ActorView {
  readonly role: string;
  readonly harness: string;
  readonly nodeId: string | null;
  readonly parentActorId: string | null;
  readonly toolKind: ToolKind | null;
  readonly locations: ReadonlyArray<Location>;
  readonly handoffTo: string | null;
  readonly active: boolean;
}

export interface GateView extends GateContext {
  readonly comment?: string;
  /** Diff focus only. Never used to authorize a ship. */
  readonly approvedSource?: { readonly treeSha: string; readonly policyDigest: string };
  readonly scope: ReadonlyArray<Seg>;
  readonly nodeId: string | null;
  readonly status: "open" | "resolved" | "cancelled" | "superseded";
  readonly port: string | null;
  readonly selectedKey: string | null;
}

export interface RunState {
  readonly runId: string;
  /** The `seq` of the last folded event; 0 before the first one. */
  readonly asOfSeq: number;
  readonly status: "none" | "created" | "running" | "completed" | "failed" | "cancelled";
  readonly failure: FailureKind | null;
  /**
   * The parts that wait for quota (run.held), less those that moved on since; none listed
   * while `more` still counts some. Absent, not
   * null, when there are none, so a state without any is the one stored before M4-3a.
   */
  readonly held?: RunHeld;
  /** Set for good on a replay, which never ships; absent on every other run. */
  readonly replay?: RunReplay;
  /** Keyed by `nodeKey(scope, nodeId)`. */
  readonly nodes: Readonly<Record<string, NodeView>>;
  /** Every traversal counts; there is no cap. */
  readonly edges: Readonly<
    Record<
      string,
      { readonly count: number; readonly lastTokenId: string | null; readonly isBackEdge: boolean }
    >
  >;
  /** Keyed by `nodeKey(parentScope, loopNode)`. */
  readonly loops: Readonly<
    Record<
      string,
      {
        readonly scope: ReadonlyArray<Seg>;
        readonly node: string;
        readonly iteration: number;
        readonly humanRound: number;
      }
    >
  >;
  readonly actors: Readonly<Record<string, ActorView>>;
  readonly gates: Readonly<Record<string, GateView>>;
  readonly attestations: ReadonlyArray<Attestation>;
  readonly artifacts: ReadonlyArray<ArtifactRef>;
  readonly usage: { readonly tokens: number; readonly costUsd: number };
  readonly scores: ReadonlyArray<{
    readonly scorer: string;
    readonly label: string;
    readonly score: number;
  }>;
}
