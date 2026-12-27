import type {
  Attestation,
  DurableEvent,
  EventEnvelope,
  RunHeld,
  HeldPart,
  Seg,
} from "../schema/types.ts";
import type { GateView, NodeStatus, NodeView, RunState } from "./types.ts";

/**
 * The pure fold shared by the server and every view (Chat, Canvas, Game).
 *
 * It imports nothing at run time, so a browser or a game engine can use it
 * without Effect. Folding every prefix of the log gives the state as of that
 * `seq`, which is what time-travel playback relies on.
 */

/** An event arrived after a hole in the `seq` sequence. */
export class SeqGapError extends Error {
  readonly expected: number;
  readonly actual: number;
  constructor(expected: number, actual: number) {
    super(`expected seq ${expected}, got ${actual}`);
    this.expected = expected;
    this.actual = actual;
  }
}

export const initialRunState = (runId: string): RunState => ({
  runId,
  asOfSeq: 0,
  status: "none",
  failure: null,
  nodes: {},
  edges: {},
  loops: {},
  actors: {},
  gates: {},
  attestations: [],
  artifacts: [],
  usage: { tokens: 0, costUsd: 0 },
  scores: [],
});

const canonicalSeg = (seg: Seg): Seg => {
  switch (seg.kind) {
    case "loop":
      return {
        kind: "loop",
        node: seg.node,
        iteration: seg.iteration,
        humanRound: seg.humanRound,
      };
    case "map":
      return { kind: "map", node: seg.node, key: seg.key };
    case "par":
      return seg.shadow === undefined
        ? { kind: "par", node: seg.node, branch: seg.branch }
        : { kind: "par", node: seg.node, branch: seg.branch, shadow: seg.shadow };
  }
};

/** Normalizes segment property insertion order so `JSON.stringify` keys match everywhere. */
export const canonicalScope = (scope: ReadonlyArray<Seg>): ReadonlyArray<Seg> =>
  scope.map(canonicalSeg);

/** The key of a node, a loop or a gate instance: its structured scope plus its graph id. */
export const nodeKey = (scope: ReadonlyArray<Seg>, nodeId: string): string =>
  JSON.stringify([canonicalScope(scope), nodeId]);

type Envelope = EventEnvelope<string, unknown>;

/** Whether `targetScope` belongs to an earlier iteration of `loop` at `(depth, parent)`. */
export const isSupersededByLoop = (
  loop: Extract<Seg, { readonly kind: "loop" }>,
  depth: number,
  parent: string,
  targetScope: ReadonlyArray<Seg>,
): boolean => {
  const seg = targetScope[depth];
  return (
    seg?.kind === "loop" &&
    seg.node === loop.node &&
    seg.iteration < loop.iteration &&
    JSON.stringify(canonicalScope(targetScope.slice(0, depth))) === parent
  );
};

const isLoopStale = (
  state: RunState,
  parent: ReadonlyArray<Seg>,
  seg: Extract<Seg, { readonly kind: "loop" }>,
): boolean => {
  const current = state.loops[nodeKey(parent, seg.node)];
  return current !== undefined && seg.iteration < current.iteration;
};

/** Whether any `loop` segment in `scope` belongs to an already-superseded iteration. */
export const isStaleScope = (state: RunState, scope: ReadonlyArray<Seg>): boolean =>
  scope.some((seg, index) => seg.kind === "loop" && isLoopStale(state, scope.slice(0, index), seg));

const setNode = (
  state: RunState,
  event: Envelope,
  status: NodeStatus,
  patch: Partial<NodeView> = {},
): RunState => {
  if (isStaleScope(state, event.scope)) return state;
  const nodeId = event.nodeId ?? "";
  const key = nodeKey(event.scope, nodeId);
  const previous: Omit<NodeView, "status"> = state.nodes[key] ?? {
    scope: event.scope,
    nodeId,
    execId: null,
    attempt: null,
    port: null,
    failure: null,
    check: null,
  };
  const reset =
    status === "queued" ||
    (event.attempt !== undefined && event.attempt !== previous.attempt) ||
    (event.execId !== undefined && event.execId !== previous.execId);
  const next: NodeView = {
    ...previous,
    ...(reset ? { port: null, failure: null, check: null } : {}),
    status,
    execId: event.execId ?? previous.execId,
    attempt: event.attempt ?? previous.attempt,
    ...patch,
  };
  return { ...state, nodes: { ...state.nodes, [key]: next } };
};

const mapRecord = <A>(
  record: Readonly<Record<string, A>>,
  f: (value: A, key: string) => A,
): Readonly<Record<string, A>> =>
  Object.fromEntries(Object.entries(record).map(([key, value]) => [key, f(value, key)]));

/** Earlier iterations of one loop: `loop.iteration.started` supersedes everything in them. */
const startIteration = (state: RunState, event: Envelope): RunState => {
  if (isStaleScope(state, event.scope)) return state;
  const loop = event.scope.at(-1);
  if (loop?.kind !== "loop") return state;
  const depth = event.scope.length - 1;
  const parent = JSON.stringify(event.scope.slice(0, depth));
  const stale = (scope: ReadonlyArray<Seg>): boolean =>
    isSupersededByLoop(loop, depth, parent, scope);
  const gates = mapRecord(state.gates, (gate): GateView =>
    stale(gate.scope) ? { ...gate, status: "superseded" } : gate,
  );
  return {
    ...state,
    nodes: mapRecord(state.nodes, (node): NodeView =>
      stale(node.scope) ? { ...node, status: "superseded" } : node,
    ),
    gates,
    attestations: state.attestations.filter((attestation: Attestation) => {
      switch (attestation.kind) {
        case "machine_proof":
          return true;
        case "human_approval":
          return gates[attestation.gateId]!.status !== "superseded";
      }
    }),
    loops: {
      ...state.loops,
      [nodeKey(event.scope.slice(0, depth), loop.node)]: {
        scope: event.scope.slice(0, depth),
        node: loop.node,
        iteration: loop.iteration,
        humanRound: loop.humanRound,
      },
    },
  };
};

const withHeld = (state: RunState, held: RunHeld | undefined): RunState => {
  const { held: _, ...rest } = state;
  const none = held === undefined || (held.parts.length === 0 && held.more === undefined);
  return none ? rest : { ...rest, held };
};

/** The state without the held parts `gone` names. */
const release = (state: RunState, gone: (part: HeldPart) => boolean): RunState =>
  state.held === undefined
    ? state
    : withHeld(state, { ...state.held, parts: state.held.parts.filter((p) => !gone(p)) });

/** What an event says of the held parts: said anew, started, joined away, superseded, over. */
const stepHeld = (state: RunState, event: DurableEvent): RunState => {
  switch (event.type) {
    case "run.held":
      return withHeld(state, {
        ...event.data,
        parts: event.data.parts
          .map((part) => ({ ...part, scope: canonicalScope(part.scope) }))
          .filter((part) => !isStaleScope(state, part.scope)),
      });
    case "node.queued": {
      // A suspended run that starts anything was resumed.
      if (state.held?.mode === "suspended") return withHeld(state, undefined);
      const key = nodeKey(event.scope, event.nodeId ?? "");
      return release(state, (part) => nodeKey(part.scope, part.nodeId) === key);
    }
    case "join.resolved": {
      const depth = event.scope.length;
      const key = nodeKey(event.scope, event.nodeId ?? "");
      return release(state, ({ scope }) => {
        const seg = scope[depth];
        // A shadow, the par's or one inside a branch, may still run once the join is decided (D6).
        return (
          seg?.kind === "par" &&
          nodeKey(scope.slice(0, depth), seg.node) === key &&
          !scope.slice(depth).some((s) => s.kind === "par" && s.shadow === true)
        );
      });
    }
    case "loop.iteration.started":
      return release(state, (part) => isStaleScope(state, part.scope));
    case "run.completed":
    case "run.failed":
    case "run.cancelled":
      return withHeld(state, undefined);
    default:
      return state;
  }
};

const isOptionalString = (value: unknown): boolean =>
  value === undefined || typeof value === "string";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isValidHumanApproval = (
  att: unknown,
  data: { readonly gateId: string; readonly port: string; readonly selectedKey?: string },
): att is Extract<Attestation, { readonly kind: "human_approval" }> =>
  isRecord(att) &&
  att.kind === "human_approval" &&
  att.gateId === data.gateId &&
  att.port === data.port &&
  att.selectedKey === data.selectedKey &&
  typeof att.policyDigest === "string" &&
  isOptionalString(att.sourceTreeSha) &&
  isOptionalString(att.artifactDigest);

const isValidMachineProof = (
  att: unknown,
): att is Extract<Attestation, { readonly kind: "machine_proof" }> =>
  isRecord(att) &&
  att.kind === "machine_proof" &&
  typeof att.checkId === "string" &&
  typeof att.checkSpecDigest === "string" &&
  typeof att.toolchainDigest === "string" &&
  typeof att.depsDigest === "string" &&
  typeof att.treeSha === "string" &&
  (att.treeKind === "source" || att.treeKind === "combined") &&
  att.status === "pass" &&
  Array.isArray(att.covers) &&
  att.covers.every((item) => typeof item === "string");

const apply = (state: RunState, event: DurableEvent): RunState => {
  const actorId = event.actorId ?? "";
  const actor = state.actors[actorId];
  switch (event.type) {
    case "run.created":
      return {
        ...state,
        status: "created",
        ...(event.data.replay === undefined ? {} : { replay: event.data.replay }),
      };
    case "run.started":
      return { ...state, status: "running" };
    case "run.completed":
      return { ...state, status: "completed" };
    case "run.failed":
      return { ...state, status: "failed", failure: event.data.failure };
    case "run.cancelled":
      return {
        ...state,
        status: "cancelled",
        gates: mapRecord(state.gates, (gate): GateView =>
          gate.status === "open" ? { ...gate, status: "cancelled" } : gate,
        ),
      };
    case "node.queued":
      return setNode(state, event, "queued");
    case "node.started":
      return setNode(state, event, "running");
    case "exec.sealing":
      return setNode(state, event, "sealing", { port: event.data.port });
    case "exec.sealed":
      return setNode(state, event, "sealed");
    case "node.completed":
      return setNode(state, event, "completed", { port: event.data.port });
    case "node.failed":
      return setNode(state, event, "failed", { failure: event.data.failure });
    case "check.finished": {
      const node = state.nodes[nodeKey(event.scope, event.nodeId ?? "")];
      return node === undefined
        ? state
        : setNode(state, event, node.status, { check: event.data.status });
    }
    case "edge.traversed": {
      const edge = state.edges[event.data.edgeId];
      return {
        ...state,
        edges: {
          ...state.edges,
          [event.data.edgeId]: {
            count: (edge?.count ?? 0) + 1,
            lastTokenId: event.data.tokenId ?? null,
            isBackEdge: event.data.isBackEdge ?? false,
          },
        },
      };
    }
    case "loop.iteration.started":
      return startIteration(state, event);
    case "actor.spawned":
      return {
        ...state,
        actors: {
          ...state.actors,
          [actorId]: {
            role: event.data.role,
            harness: event.data.harness,
            nodeId: event.nodeId ?? null,
            parentActorId: event.parentActorId ?? null,
            toolKind: null,
            locations: [],
            handoffTo: null,
            active: true,
          },
        },
      };
    case "actor.activity":
      return actor === undefined
        ? state
        : {
            ...state,
            actors: {
              ...state.actors,
              [actorId]: {
                ...actor,
                toolKind: event.data.toolKind,
                locations: event.data.locations ?? [],
              },
            },
          };
    case "actor.handoff":
      return actor === undefined
        ? state
        : {
            ...state,
            actors: { ...state.actors, [actorId]: { ...actor, handoffTo: event.data.toActorId } },
          };
    case "actor.finished":
      return actor === undefined
        ? state
        : { ...state, actors: { ...state.actors, [actorId]: { ...actor, active: false } } };
    case "gate.opened":
      return isStaleScope(state, event.scope)
        ? state
        : {
            ...state,
            gates: {
              ...state.gates,
              [event.data.gateId]: {
                scope: event.scope,
                nodeId: event.nodeId ?? null,
                status: "open",
                ...(event.data.sourceTreeSha === undefined
                  ? {}
                  : { sourceTreeSha: event.data.sourceTreeSha }),
                ...(event.data.previousApprovedTreeSha === undefined
                  ? {}
                  : { previousApprovedTreeSha: event.data.previousApprovedTreeSha }),
                ...(event.data.diffArtifact === undefined
                  ? {}
                  : { diffArtifact: event.data.diffArtifact }),
                ...(event.data.risk === undefined ? {} : { risk: event.data.risk }),
                ...(event.data.artifacts === undefined ? {} : { artifacts: event.data.artifacts }),
                ...(event.data.sharedVendors === undefined
                  ? {}
                  : { sharedVendors: event.data.sharedVendors }),
                ...(event.data.missing === undefined ? {} : { missing: event.data.missing }),
                ...(event.data.findings === undefined ? {} : { findings: event.data.findings }),
                port: null,
                selectedKey: null,
              },
            },
          };
    case "gate.resolved": {
      const gate = state.gates[event.data.gateId];
      if (gate?.status !== "open") return state;
      const attestation = event.data.attestation;
      const validAttestation =
        isValidHumanApproval(attestation, event.data) &&
        (gate.sourceTreeSha === undefined ||
          attestation.sourceTreeSha === undefined ||
          attestation.sourceTreeSha === gate.sourceTreeSha);
      return {
        ...state,
        gates: {
          ...state.gates,
          [event.data.gateId]: {
            ...gate,
            status: "resolved",
            ...(event.data.comment === undefined ? {} : { comment: event.data.comment }),
            ...(validAttestation &&
            attestation.port === "approve" &&
            gate.sourceTreeSha !== undefined &&
            attestation.sourceTreeSha === gate.sourceTreeSha
              ? {
                  approvedSource: {
                    treeSha: gate.sourceTreeSha,
                    policyDigest: attestation.policyDigest,
                  },
                }
              : {}),
            port: event.data.port,
            selectedKey: event.data.selectedKey ?? null,
          },
        },
        attestations: validAttestation
          ? [...state.attestations, { ...attestation, seq: event.seq }]
          : state.attestations,
      };
    }
    case "proof.issued": {
      const attestation = event.data?.attestation;
      return isValidMachineProof(attestation)
        ? {
            ...state,
            attestations: [...state.attestations, { ...attestation, seq: event.seq }],
          }
        : state;
    }
    case "artifact.created":
      return { ...state, artifacts: [...state.artifacts, event.data.artifact] };
    case "usage.reported":
      return {
        ...state,
        usage: {
          tokens: state.usage.tokens + event.data.tokens,
          costUsd: state.usage.costUsd + event.data.costUsd,
        },
      };
    case "score.recorded":
      return {
        ...state,
        scores: [
          ...state.scores,
          { scorer: event.data.scorer, label: event.data.label, score: event.data.score },
        ],
      };
    default:
      return state;
  }
};

/**
 * Folds one durable event. An already folded `seq` is ignored, so replays are
 * idempotent; a `seq` past the next one throws `SeqGapError`.
 */
export const reduceRun = (state: RunState, event: DurableEvent): RunState => {
  if (event.seq <= state.asOfSeq) return state;
  if (event.seq !== state.asOfSeq + 1) throw new SeqGapError(state.asOfSeq + 1, event.seq);
  const normalized = { ...event, scope: canonicalScope(event.scope) } as DurableEvent;
  return { ...stepHeld(apply(state, normalized), normalized), asOfSeq: event.seq };
};
