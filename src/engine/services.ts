import { Context, Data, type Effect, type Scope } from "effect";
import type { ReviewV1 } from "../ir/findings.ts";
import type { MapIR, NodeIR, RoleBinding } from "../ir/types.ts";
import type {
  ArtifactRef,
  Attestation,
  DurableEvent,
  GateContext,
  GateRiskReport,
  ShipResult,
  FailureKind,
  QuotaObservation,
  RunHeld,
  Seg,
  ToolKind,
} from "../schema/types.ts";
import type { Plan } from "./plan.ts";
import type { EngineState } from "./trail.ts";

/*
 * The parts the driver calls out to (docs/design/m2-w0c-engine.md §4-2). A part answers
 * with values, a failed AI or check included; only the driver turns them into events. A
 * PartDefect is a defect of the part itself, which ends the run (E11). The
 * simulator's parts live in src/sim/script.ts; real ones (claude -p in a SandboxDriver box)
 * provide the same services.
 */

export class PartDefect extends Data.TaggedError("PartDefect")<{
  readonly reason: string;
  /**
   * What the log may say of it, for everybody to read (m4-quota-switch.md §3): the factory's own
   * words, with names and numbers of the manuscript alone. Never copied from `reason`, which may
   * hold what git, a Box or an AI printed.
   */
  readonly detail?: string;
}> {}

type Node<K extends NodeIR["kind"]> = Extract<NodeIR, { readonly kind: K }>;

interface At {
  readonly scope: ReadonlyArray<Seg>;
  readonly state: EngineState;
}

/**
 * The MCP endpoint an AI submits its port through (it writes exec.sealing): a handler in
 * this process, or for a boxed CLI the Unix socket it is served on (BoxSpec.broker.host).
 * §12-2 (REPORT 3a-4): the two kinds are two types, so a box always has its socket.
 */
type Broker =
  | { readonly handler: (request: Request) => Promise<Response> }
  | { readonly socketPath: string };

/** What an AI's CLI reports while it runs; the driver writes it (actor.activity, quota.observed). */
type AiObservation =
  | {
      readonly _tag: "activity";
      readonly toolKind: ToolKind;
      readonly gist80?: string;
    }
  | { readonly _tag: "quota"; readonly observation: QuotaObservation }
  /** §12-2 (REPORT 3a-2): usage as the CLI reports it, so a kill loses none of it. */
  | { readonly _tag: "usage"; readonly tokens: number; readonly costUsd: number };

/** A check's latest result, with its report when the runner gave one (§12-1). */
interface CheckInput {
  readonly nodeId: string;
  readonly scope: ReadonlyArray<Seg>;
  readonly checkId: string;
  readonly status: "pass" | "fail" | "inconclusive";
  readonly report?: ArtifactRef;
}

export interface GateInput {
  readonly gateId: string;
  readonly nodeId: string;
  readonly scope: ReadonlyArray<Seg>;
  readonly port: string;
  readonly selectedKey?: string;
  readonly comment?: string;
}

/** What an AI gets to work from, out of the log (§12-1). */
export interface AiInput {
  readonly gates: ReadonlyArray<GateInput>;
  /** Each node's last submitted port and value, earlier rounds included. */
  readonly ports: ReadonlyArray<{
    readonly nodeId: string;
    readonly scope: ReadonlyArray<Seg>;
    readonly port: string;
    readonly output: unknown;
  }>;
  /** Each check's last result. A sent-back AI reads why the check failed here. */
  readonly checks: ReadonlyArray<CheckInput>;
  /**
   * The AIs before it that gave no answer in this round for want of quota (m4-quota-switch.md
   * §5), which count as no approval; absent when there are none. What they said in an earlier
   * round is not among `ports`.
   */
  readonly missing?: Pick<RunHeld, "parts" | "more">;
  /**
   * For a review in a run that recorded review settings: the checks that passed on the very
   * tree it reads (m4-council-replay.md §2); absent when there are none.
   */
  readonly machineChecked?: ReadonlyArray<{
    readonly checkId: string;
    readonly covers: ReadonlyArray<string>;
    readonly treeSha: string;
    /** It looked at the review's own map item, and at nothing else of the tree. */
    readonly itemOnly?: true;
  }>;
  /**
   * What the councils before it found, set side by side (m4-council-replay.md §3), in a run that
   * recorded review settings; for no review, and absent when there is nothing to say.
   */
  readonly findings?: ComparedFindings;
  /** For a verifier alone: the findings it is to look at again, the gravest first. */
  readonly toVerify?: ReadonlyArray<
    Pick<ReviewV1["findings"][number], "path" | "lines" | "category" | "severity"> & {
      readonly id: string;
      /** What each that found it said. */
      readonly said: ReadonlyArray<{ readonly claim: string; readonly evidence: string }>;
      /** What others, that cleared that file of such, said. */
      readonly cleared: ReadonlyArray<Pick<ReviewV1["cleared"][number], "lines" | "reason">>;
    }
  >;
  /** For a review alone: what it found before and has not said to be mended, by its ids. */
  readonly prior?: ReadonlyArray<{
    readonly id: string;
    readonly finding: ReviewV1["findings"][number];
  }>;
  /** How many more there was no room to ask of. */
  readonly priorLeft?: number;
  /** For a review alone: the files that changed since the run began, or since it last read them. */
  readonly changed?: {
    readonly since: "run" | "review";
    readonly files: ReadonlyArray<ChangedFile>;
  };
  /** For a readonly AI with showsChange: the risk and bounded diff from baseTreeSha to its input tree. */
  readonly change?: ChangeView;
}

/** Deterministic risk and bounded UTF-8 unified diff from baseTreeSha to a tree. */
interface ChangeView {
  readonly risk: GateRiskReport;
  readonly diff: {
    readonly text: string;
    readonly isCut: boolean;
  };
}

/** A file that differs between two trees; `oldPath`, where it was before a rename. */
interface ChangedFile {
  readonly path: string;
  readonly status: "added" | "modified" | "deleted" | "renamed" | "type_changed";
  readonly oldPath?: string;
}

type Reconciled = Extract<DurableEvent, { readonly type: "findings.reconciled" }>["data"];

/** Reconciled findings with their words, each named by the step that found it and its number there. */
export interface ComparedFindings {
  readonly groups: ReadonlyArray<
    Omit<NonNullable<Reconciled["groups"]>[number], "members"> & {
      readonly members: ReadonlyArray<{
        readonly nodeId: string;
        readonly scope: ReadonlyArray<Seg>;
        readonly number: number;
        readonly finding: ReviewV1["findings"][number];
      }>;
    }
  >;
  readonly more?: number;
  /** What the settings make of a flaw from before the change; absent, where none is among them. */
  readonly preexisting?: "reject" | "note";
  readonly unread: NonNullable<Reconciled["unread"]>;
  readonly unstructured: NonNullable<Reconciled["unstructured"]>;
}

interface AiRequest extends At {
  readonly node: Node<"ai">;
  /** The instruction template the run recorded for this executor (none in a simulation). */
  readonly instruction: string | undefined;
  readonly input: AiInput;
  /** The role's binding in the run's cast: vendor, CLI, account, model. */
  readonly binding: RoleBinding;
  readonly timeoutMs: number;
  /** When that time is over (Unix ms): the broker takes nothing from then on. */
  readonly deadline: number;
  readonly execId: string;
  readonly inputTreeSha: string;
  readonly capability: string;
  readonly broker: Broker;
  readonly observe: (observation: AiObservation) => Effect.Effect<void>;
}

interface Usage {
  readonly tokens: number;
  readonly costUsd: number;
}

/**
 * How an AI ended: it submitted and its work is the tree, or it failed. A submitted AI's
 * tree is the one at submit time: the part stops the exec's box first and takes the tree
 * outside the store's transactions (§12-2, REPORT 3a-1). A failure after a submission is
 * written only when it refuses the submission (secret_detected, sandbox_violation). The
 * usage in an outcome is what the part has not already observed.
 */
type AiOutcome =
  | ({ readonly _tag: "submitted"; readonly treeSha: string } & Usage)
  | ({
      readonly _tag: "failed";
      readonly failure: FailureKind;
      /**
       * How its CLI ended by itself, or where the secret is that its work was refused for, in words
       * of the factory's own: for the log and a person, never for an AI.
       */
      readonly detail?: string;
    } & Usage);

/** A seal the part refuses after looking at the work (§12-2, REPORT 3a-9). */
/**
 * Why a part refuses a sealed submission after looking at its work: a secret in it, a
 * sandbox violation, no work tree left to read (the box's host was lost; drive-cancel), or
 * no login to scan it with (the token it must look for cannot be read, 3a-5).
 */
type SealRejection = "secret_detected" | "sandbox_violation" | "lease_lost" | "auth_required";

/**
 * Runs an AI; `seal` only seals the work of an AI that submitted before a restart (§4-4).
 * `seal` may read the work only once the exec's box is stopped (REPORT 3a-8), and may
 * refuse it.
 */
export class AiExecutor extends Context.Service<
  AiExecutor,
  {
    /**
     * AIs of one lane run one at a time: the driver holds the next back, not begun and its
     * time not running, until the one before ended. None: any number at once.
     */
    readonly lane?: (binding: RoleBinding) => string | undefined;
    readonly run: (req: AiRequest) => Effect.Effect<AiOutcome, PartDefect>;
    readonly seal: (
      req: Omit<
        AiRequest,
        "capability" | "broker" | "deadline" | "observe" | "instruction" | "input"
      >,
    ) => Effect.Effect<
      | ({ readonly treeSha: string } & Usage)
      | { readonly rejected: SealRejection; readonly detail?: string },
      PartDefect
    >;
  }
>()("fcktory/engine/AiExecutor") {}

/** How a check ended: its exit code's port, or a failure to run it at all. */
type CheckOutcome =
  | {
      readonly _tag: "exited";
      readonly port: string;
      /** The check's output (its log), kept outside the log as an artifact (§12-1). */
      readonly report?: ArtifactRef;
    }
  | {
      readonly _tag: "failed";
      readonly failure: FailureKind;
      /** The output of a check that ran and then failed (timeout, crash...), when kept. */
      readonly report?: ArtifactRef;
    };

/** Runs checks on trees, and names the toolchain they run with. */
export class ToolRunner extends Context.Service<
  ToolRunner,
  {
    readonly check: (
      req: At & {
        readonly node: Node<"tool">;
        readonly treeSha: string;
        /** The tree a diff-based check compares against (part of the proof_cache key). */
        readonly baseTreeSha: string;
      },
    ) => Effect.Effect<CheckOutcome, PartDefect>;
    readonly fingerprint: Effect.Effect<{
      readonly toolchainDigest: string;
      readonly depsDigest: string;
    }>;
  }
>()("fcktory/engine/ToolRunner") {}

interface GateRequest extends At {
  readonly node: Node<"gate">;
  readonly gateId: string;
  readonly options: ReadonlyArray<string>;
  readonly sourceTreeSha: string;
  readonly previousApprovedTreeSha?: string;
  readonly policyDigest: string;
}

/** Prepare before gate.opened. On restart only present is repeated, from that record. */
export class GateDesk extends Context.Service<
  GateDesk,
  {
    readonly prepare?: (
      req: GateRequest & {
        readonly baseTreeSha: string;
        readonly protectedPaths: ReadonlyArray<string>;
      },
    ) => Effect.Effect<Pick<GateContext, "risk" | "diffArtifact" | "artifacts">, PartDefect>;
    readonly look?: (req: {
      readonly baseTreeSha: string;
      readonly sourceTreeSha: string;
      readonly protectedPaths: ReadonlyArray<string>;
    }) => Effect.Effect<ChangeView, PartDefect>;
    readonly present: (req: GateRequest & GateContext) => Effect.Effect<void, PartDefect>;
  }
>()("fcktory/engine/GateDesk") {}

/** Ships a tree the attestations allow. */
export class Shipper extends Context.Service<
  Shipper,
  {
    readonly ship: (
      req: At & {
        readonly runId: string;
        readonly node: Node<"ship">;
        readonly treeSha: string;
        readonly baseTreeSha: string;
        readonly attestations: ReadonlyArray<Attestation>;
        readonly policyDigest: string;
        readonly env: Plan["env"];
        readonly checkSpecDigests: Plan["checkSpecDigests"];
      },
    ) => Effect.Effect<ShipResult, PartDefect>;
  }
>()("fcktory/engine/Shipper") {}

/** The keys a map runs over, in any order: the driver sorts and counts them (m4-parallel.md §12). */
export class MapSource extends Context.Service<
  MapSource,
  {
    readonly keys: (
      req: At & {
        readonly mapId: string;
        readonly map: MapIR;
        /** The tree the items read, and the one the run started from. */
        readonly treeSha: string;
        readonly baseTreeSha: string;
      },
    ) => Effect.Effect<ReadonlyArray<string>, PartDefect>;
  }
>()("fcktory/engine/MapSource") {}

/** Reads files of a sealed tree itself, not of a work tree, for the reviews that quoted them. */
export class ReviewedFiles extends Context.Service<
  ReviewedFiles,
  {
    /** The text of each of `paths` that is a file there; one too big to read is left out. */
    readonly read: (
      treeSha: string,
      paths: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyMap<string, string>, PartDefect>;
    /** The files that differ between two sealed trees. */
    readonly changed?: (
      from: string,
      to: string,
    ) => Effect.Effect<ReadonlyArray<ChangedFile>, PartDefect>;
  }
>()("fcktory/engine/ReviewedFiles") {}

/** Opens the MCP endpoint of one execution for as long as the scope lives. */
export class BrokerHost extends Context.Service<
  BrokerHost,
  {
    readonly open: (
      execId: string,
      capability: string,
    ) => Effect.Effect<Broker, never, Scope.Scope>;
  }
>()("fcktory/engine/BrokerHost") {}

/** The capability (MCP bearer) of an execution; production never derives it from the id. */
export class Secrets extends Context.Service<
  Secrets,
  { readonly capability: (execId: string) => Effect.Effect<string> }
>()("fcktory/engine/Secrets") {}

/** A renewal of a run's lease that came late, or a lease that ran out for want of one. */
export interface LeaseLate {
  readonly runId: string;
  /** How long after it was due the lease was renewed, or found lost. */
  readonly lateMs: number;
  /** Of these, how long it came late to the write: it, or the machine, stood still. */
  readonly wakeMs?: number;
  /** And how long the write took: the database was slow, or held by another. */
  readonly writeMs?: number;
  readonly lost: boolean;
}

/**
 * The control process that drives (§13): its id names it in the runs' leases (and, in the
 * isolation lane, in its Boxes' names), and `leaseMs` is how long a lease lasts unrenewed.
 * Without one, each process is its own controller with a 30-second lease.
 */
export class Controller extends Context.Service<
  Controller,
  {
    readonly id: string;
    readonly leaseMs: number;
    /** The number of the lease it goes on from: it drives only while nobody has taken one since. */
    readonly after?: number;
    /** Told of each renewal that came late enough to matter. */
    readonly late?: (news: LeaseLate) => Effect.Effect<void>;
  }
>()("fcktory/engine/Controller") {}
