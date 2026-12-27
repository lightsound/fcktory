/**
 * Type-only definitions for the 7-combinator authoring DSL, pure JSON `GraphIR`,
 * `Cast`, `RepoPolicy`, and `doctor` diagnostics (docs/architecture-blueprint.md §3-1).
 */

import type { FailureKind, StationKind } from "../schema/types.ts";

export type JsonSchemaObject = Record<string, unknown>;

interface AiNodeIR {
  readonly kind: "ai";
  readonly id: string;
  readonly executorId: string;
  readonly executorDigest: string;
  readonly label: string;
  readonly station: StationKind;
  readonly role: `@${string}`;
  readonly workspace: "empty" | "readonly" | "isolated_write" | "write_exclusive";
  readonly inputJsonSchema: JsonSchemaObject;
  readonly portJsonSchemas: Readonly<Record<string, JsonSchemaObject>>;
  readonly advisoryChecks?: ReadonlyArray<string>;
  readonly showsChange?: true;
  readonly webSearch?: true;
  readonly timeoutMs: number;
  readonly idleTimeoutMs?: number;
  readonly retry?: { readonly max: number; readonly on: ReadonlyArray<FailureKind> };
}

interface ToolNodeIR {
  readonly kind: "tool";
  readonly id: string;
  readonly checkId: string;
  /**
   * The SHA-256 of what the check means (W0b-N5): checkId, command, exitCodePortMap, covers
   * and gitMetadata. compileGraph computes it; a run refuses a graph where it is not that.
   */
  readonly checkSpecDigest: string;
  /** The Tool Box's argv. */
  readonly command: readonly [string, ...Array<string>];
  readonly label: string;
  readonly station: StationKind;
  readonly exitCodePortMap: Readonly<Record<string, string>>;
  readonly covers: ReadonlyArray<string>;
  readonly gitMetadata?: "none" | "sanitized_ro_head";
  readonly exclusiveResources?: ReadonlyArray<string>;
  readonly timeoutMs: number;
}

interface GateNodeIR {
  readonly kind: "gate";
  readonly id: string;
  readonly label: string;
  readonly station: "control_tower";
  readonly portJsonSchemas: Readonly<Record<string, JsonSchemaObject>>;
  readonly amendMode?: "reopen_gate" | "auto_after_checks";
}

interface ShipNodeIR {
  readonly kind: "ship";
  readonly id: string;
  readonly label: string;
  readonly station: "shipping_dock";
  readonly action: "create_pr" | "enqueue_merge";
  readonly capabilities: readonly ["github_ship"];
  readonly requiredChecks: ReadonlyArray<string>;
  readonly portJsonSchemas: Readonly<Record<"shipped" | "conflict" | "blocked", JsonSchemaObject>>;
}

export type NodeIR = AiNodeIR | ToolNodeIR | GateNodeIR | ShipNodeIR;

/**
 * Authoring definitions passed to `step(def)`.
 * Enforces at the type level that `ai` nodes cannot receive `secrets`, non-`ship` nodes
 * cannot hold `capabilities`, and a tool's `checkSpecDigest` is computed, never written.
 */
export type StepDef =
  | (AiNodeIR & { readonly secrets?: never; readonly capabilities?: never })
  | (Omit<ToolNodeIR, "checkSpecDigest"> & {
      readonly checkSpecDigest?: never;
      readonly capabilities?: never;
    })
  | (GateNodeIR & { readonly capabilities?: never })
  | ShipNodeIR;

type ParJoinMode = "all" | "allSettled" | "unopposed" | "any" | "quorum";

export interface ParOptions {
  readonly id?: string;
  readonly join: ParJoinMode;
  readonly quorum?: number;
  readonly maxConcurrent?: number;
}

export interface MapSourceSpec {
  readonly sourceId: string;
}

export interface MapOptions {
  readonly id?: string;
  readonly keySelectorId: string;
  readonly maxItems: number;
  readonly maxConcurrent?: number;
}

export interface LoopConfig {
  readonly id: string;
  readonly maxAuto: number;
  readonly maxHuman: number;
  readonly maxTotal: number;
  readonly stallFingerprints: number;
  readonly onExhausted?: Flow;
}

export interface LoopWiring {
  readonly repeatOn: ReadonlyArray<string>;
}

export type Flow =
  | { readonly _tag: "step"; readonly def: StepDef }
  | { readonly _tag: "seq"; readonly steps: readonly [Flow, Flow, ...ReadonlyArray<Flow>] }
  | {
      readonly _tag: "on";
      readonly flow: Flow;
      readonly portBranches: Readonly<Record<string, Flow>>;
    }
  | {
      readonly _tag: "par";
      readonly branches: Readonly<Record<string, Flow>>;
      readonly options: ParOptions;
    }
  | {
      readonly _tag: "map";
      readonly sourceSpec: MapSourceSpec;
      readonly itemFlow: Flow;
      readonly options: MapOptions;
    }
  | {
      readonly _tag: "loop";
      readonly config: LoopConfig;
      readonly body: Flow;
      readonly wiring: LoopWiring;
    }
  | { readonly _tag: "shadow"; readonly flow: Flow };

export interface EdgeIR {
  readonly id: string;
  readonly fromNodeId: string;
  readonly fromPort: string;
  readonly toNodeId: string;
  readonly isBackEdge: boolean;
  readonly loopId?: string;
  readonly onExhausted?: boolean;
}

/**
 * The container directly around a loop, par or map: the manuscript's nesting,
 * which member sets alone cannot tell apart (`loop(map(x))` and `map(loop(x))`
 * share them). A par parent names the branch. Absent at the top level.
 */
export type ContainerRef =
  | { readonly kind: "loop" | "map"; readonly id: string }
  | { readonly kind: "par"; readonly id: string; readonly branch: string };

export interface LoopIR {
  readonly id: string;
  readonly parent?: ContainerRef;
  readonly entryNodeIds: ReadonlyArray<string>;
  readonly nodeIds: ReadonlyArray<string>;
  readonly backEdgeIds: ReadonlyArray<string>;
  readonly maxAuto: number;
  readonly maxHuman: number;
  readonly maxTotal: number;
  readonly stallFingerprints: number;
  readonly repeatOn: ReadonlyArray<string>;
  readonly onExhaustedEntryNodeIds?: ReadonlyArray<string>;
}

export interface ParBranchIR {
  readonly name: string;
  readonly entryNodeIds: ReadonlyArray<string>;
  readonly exitNodeIds: ReadonlyArray<string>;
  readonly nodeIds: ReadonlyArray<string>;
  readonly shadow: boolean;
}

export interface ParIR {
  readonly id: string;
  readonly parent?: ContainerRef;
  readonly join: ParJoinMode;
  readonly quorum?: number;
  readonly maxConcurrent?: number;
  readonly entryNodeIds: ReadonlyArray<string>;
  readonly branches: ReadonlyArray<ParBranchIR>;
}

export interface MapIR {
  readonly id: string;
  readonly parent?: ContainerRef;
  readonly sourceId: string;
  readonly keySelectorId: string;
  readonly maxItems: number;
  readonly maxConcurrent?: number;
  readonly entryNodeIds: ReadonlyArray<string>;
  readonly exitNodeIds: ReadonlyArray<string>;
  readonly nodeIds: ReadonlyArray<string>;
}

export interface GraphIR {
  readonly v: 1;
  readonly entryNodeIds: ReadonlyArray<string>;
  readonly nodes: Readonly<Record<string, NodeIR>>;
  readonly edges: ReadonlyArray<EdgeIR>;
  readonly loops: Readonly<Record<string, LoopIR>>;
  readonly pars: Readonly<Record<string, ParIR>>;
  readonly maps: Readonly<Record<string, MapIR>>;
  readonly graphDigest: string;
}

export type Vendor = "anthropic" | "openai" | "google" | "cognition";
export type CliKind = "claude" | "codex" | "agy" | "devin";
type AuthProfile = "subscription" | "api_key";

export interface RoleBinding {
  readonly vendor: Vendor;
  readonly cli: CliKind;
  readonly accountId: string;
  readonly model: string;
  readonly effort?: string;
  readonly authProfile: AuthProfile;
  readonly zdrVerified?: boolean;
  readonly reservePercent?: number;
  readonly fallback?: RoleBinding;
}

export type Cast = Readonly<Record<`@${string}`, RoleBinding>>;

export interface RepoPolicy {
  readonly visibility: "private" | "public";
  readonly protectedPaths?: ReadonlyArray<string>;
  readonly requireZdr?: boolean;
  readonly disallowVendors?: ReadonlyArray<Vendor>;
  /**
   * What sets a review apart from the work it reviews: another vendor (the default), or a
   * context of its own alone. Every review has the latter, whatever this says.
   */
  readonly reviewIndependence?: "vendor" | "context";
  /**
   * The owner's word that they started this run themselves, on their own machine: what lets a
   * public repository's run use their subscriptions. Never in CI (`fcktory run` and `replay` refuse).
   */
  readonly startedBy?: "owner";
}

export type DoctorDiagnosticCode =
  | "MALFORMED_GRAPH_IR"
  | "ILLEGAL_CYCLE"
  | "CONFLICTING_CHECK_SPEC"
  | "INVALID_LOOP_BUDGET"
  | "UNREACHABLE_NODE"
  | "UNKNOWN_PORT"
  | "UNKNOWN_REQUIRED_CHECK"
  | "PARALLEL_WRITE_CONFLICT"
  | "SHADOW_WRITE_FORBIDDEN"
  | "EXCLUSIVE_RESOURCE_CONFLICT"
  | "CONCURRENT_GATE_FORBIDDEN"
  | "VENDOR_INDEPENDENCE_VIOLATION"
  | "UNBOUND_ROLE"
  | "VENDOR_CLI_MISMATCH"
  | "MULTIPLE_SUBSCRIPTION_ACCOUNTS"
  | "PUBLIC_REPO_SUBSCRIPTION_FORBIDDEN"
  | "ZDR_REQUIRED"
  | "DISALLOWED_VENDOR"
  | "STRICT_SCHEMA_INCOMPATIBLE"
  | "FORBIDDEN_NODE_FIELD"
  | "FORWARD_PUSHBACK_EDGE"
  /** D3: a tool's ports are pass, fail and inconclusive, and no edge leaves inconclusive. */
  | "INVALID_TOOL_PORT"
  /** W0c audit B4: a retry's max is a non-negative safe integer and its on lists failures. */
  | "INVALID_RETRY"
  /** D5: the exits of one kind (advancing or not) of a par or map lead to different places. */
  | "AMBIGUOUS_JOIN_EXIT"
  /** M4-4b: a branch of an unopposed join that could hide a no, or go on by no review. */
  | "INVALID_COUNCIL_BRANCH"
  /** M4-4b-4: a verifier in a par or map, or an AI that answers in its form and is none. */
  | "INVALID_VERIFIER"
  /** D6: a Gate or a ship inside a shadow branch, at any depth. */
  | "SHADOW_SIDE_EFFECT_FORBIDDEN"
  /** M4-1a audits: a ship inside a par or map, serial or not. */
  | "SHIP_BEFORE_JOIN_FORBIDDEN"
  /** M4-1a audits: a ship that may follow one that went out, with no Gate between them. */
  | "REPEATED_SHIP_FORBIDDEN"
  /** M4-1a-F1: whether a required check vouches for the tree shipped hangs on the order parts end in. */
  | "ORDER_DEPENDENT_CHECK"
  /** showsChange: true is only allowed on a readonly ai node. */
  | "INVALID_SHOWS_CHANGE"
  /** webSearch: true is only allowed on an ai node. */
  | "INVALID_WEB_SEARCH";

export interface DoctorDiagnostic {
  readonly code: DoctorDiagnosticCode;
  readonly severity: "error";
  readonly message: string;
  readonly nodeId?: string;
  readonly edgeId?: string;
  /** The output port the diagnostic is about (port schemas, undeclared ports). */
  readonly port?: string;
  /** The checkId the diagnostic is about (required checks, conflicting check specs). */
  readonly checkId?: string;
}
