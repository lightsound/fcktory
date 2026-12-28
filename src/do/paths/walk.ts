import type { RunSpecInput } from "../../run/run-spec.ts";
import { decide, type Decision } from "../../engine/decide.ts";
import type { Plan } from "../../engine/plan.ts";
import { type EngineState, foldEngine, initialEngineState } from "../../engine/trail.ts";
import { portsOfNode } from "../../ir/ports.ts";
import type { GraphIR } from "../../ir/types.ts";
import { verifierOf } from "../../ir/verify.ts";
import { isStaleScope, nodeKey } from "../../reducer/reduce-run.ts";
import type { GateView, NodeView, RunState } from "../../reducer/types.ts";
import type {
  DurableEvent,
  EventDraft,
  FailureCause,
  FailureKind,
  Seg,
} from "../../schema/types.ts";
import { oneLine } from "../../surface/name.ts";
import type { RecipeKind } from "../kit.ts";

/*
 * Exhaustive state-space walker: drives real `decide` and `foldEngine` across every node outcome,
 * normalizes history-only fields, and builds a finite transition graph for minimization + TLA+.
 */

const MAX_STATES = 60_000;
const WALK_TIMEOUT_MS = 20_000;
const MAX_EMIT_CHAIN = 200;

export interface Action {
  readonly nodeId: string;
  readonly label: string;
  readonly outcome: string;
}

export interface Obs {
  readonly runStatus: RunState["status"];
  readonly failWhy: FailureCause["why"] | null;
  readonly implDone: boolean;
  readonly wroteEver: boolean;
  readonly testsPassed: number;
  readonly toolsRan?: number;
  readonly toolsRanTwice?: boolean;
  readonly reviewApproved: number;
  readonly reviewRejected: boolean;
  readonly canRejectApproved: number;
  readonly checkApproved: boolean;
  readonly judgeSkipped: boolean;
  readonly humanApproved: boolean;
  readonly decidedByLast: boolean;
}

export interface GraphMeta {
  readonly kind: RecipeKind;
  readonly finish: "auto" | "always" | "never";
  readonly testMask: number;
  readonly reviewMask: number;
  readonly canRejectMask: number;
}

export interface TransitionGraph {
  readonly states: ReadonlyArray<Obs>;
  readonly transitions: ReadonlyArray<ReadonlyArray<readonly [actionId: number, target: number]>>;
  readonly actions: ReadonlyArray<Action>;
  readonly meta: GraphMeta;
}

type WalkResult =
  | { readonly ok: true; readonly graph: TransitionGraph }
  | { readonly ok: false; readonly reason: string };

type StepOutcome =
  | { readonly kind: "port"; readonly port: string }
  | { readonly kind: "fail"; readonly failure: FailureKind };

interface NodeRoles {
  readonly writeIds: ReadonlySet<string>;
  readonly toolIndex: ReadonlyMap<string, number>;
  readonly reviewIndex: ReadonlyMap<string, number>;
  readonly canRejectIndex: ReadonlyMap<string, number>;
  readonly meta: GraphMeta;
}

export const extractGraphRoles = (
  graph: GraphIR,
  kind: RecipeKind,
  finish: "auto" | "always" | "never",
): NodeRoles => {
  const writeIds = new Set<string>();
  const toolIds: Array<string> = [];
  const reviewIds: Array<string> = [];
  const canRejectIds: Array<string> = [];
  for (const id of Object.keys(graph.nodes).toSorted()) {
    const node = graph.nodes[id]!;
    if (node.kind === "tool") toolIds.push(id);
    else if (node.kind === "ai") {
      if (node.workspace === "write_exclusive" || node.workspace === "isolated_write")
        writeIds.add(id);
      if (node.station === "council_room" && verifierOf(node) === undefined) reviewIds.push(id);
      else if (
        node.station !== "council_room" &&
        id !== "check" &&
        Object.hasOwn(node.portJsonSchemas, "rejected")
      )
        canRejectIds.push(id);
    }
  }
  const mask = (n: number) => (n === 0 ? 0 : (1 << n) - 1);
  return {
    writeIds,
    toolIndex: new Map(toolIds.map((id, i) => [id, i])),
    reviewIndex: new Map(reviewIds.map((id, i) => [id, i])),
    canRejectIndex: new Map(canRejectIds.map((id, i) => [id, i])),
    meta: {
      kind,
      finish,
      testMask: mask(toolIds.length),
      reviewMask: mask(reviewIds.length),
      canRejectMask: mask(canRejectIds.length),
    },
  };
};

const foldDrafts = (state: EngineState, drafts: ReadonlyArray<EventDraft>): EngineState => {
  let next = state;
  for (const draft of drafts) {
    const seq = next.run.asOfSeq + 1;
    next = foldEngine(next, {
      v: 1,
      runId: next.run.runId,
      seq,
      gseq: seq,
      id: `e${seq}`,
      ts: 0,
      ...draft,
    } as DurableEvent);
  }
  return next;
};

const drainEmits = (plan: Plan, state: EngineState) => {
  let cur = state;
  let failWhy: FailureCause["why"] | null = null;
  for (let i = 0; i < MAX_EMIT_CHAIN; i += 1) {
    const moves = decide(plan, cur);
    if (moves.length !== 1 || moves[0]!._tag !== "Emit") return { state: cur, failWhy };
    for (const d of moves[0]!.drafts) {
      if (d.type === "run.failed" && d.data.cause !== undefined) failWhy = d.data.cause.why;
    }
    cur = foldDrafts(cur, moves[0]!.drafts);
  }
  throw new Error("decide emitted more than 200 consecutive internal transitions");
};

const sortRec = <A>(rec: Readonly<Record<string, A>>): Readonly<Record<string, A>> =>
  Object.fromEntries(
    Object.keys(rec)
      .toSorted()
      .map((k) => [k, rec[k]!]),
  );

const isStaleKey = (run: RunState, key: string): boolean =>
  isStaleScope(run, (JSON.parse(key) as [ReadonlyArray<Seg>, string])[0]);

/** Drops history-only fields `decide` never observes so equivalent engine states share one key. */
export const normalizeEngineState = (state: EngineState, keepStallHistory = false): EngineState => {
  const { run, trail } = state;
  // decide returns [] immediately once status !== "running", so terminal states need no log detail.
  if (run.status !== "running") {
    const empty = initialEngineState(run.runId);
    return { run: { ...empty.run, status: run.status, failure: run.failure }, trail: empty.trail };
  }
  const nodes: Record<string, NodeView> = {};
  for (const key of Object.keys(run.nodes).toSorted()) {
    const v = run.nodes[key]!;
    // evalNode/endParts/cutOff only inspect active scopes; superseded iterations are unreachable.
    if (v.status === "superseded") continue;
    // evalNode reads only status and port on completed nodes (never attempt, execId, or check).
    if (v.status === "completed") {
      nodes[key] = { ...v, execId: null, attempt: null, failure: null, check: null };
      continue;
    }
    // cuts is empty so decide never branches on execId; canonicalize to drop execCount history.
    nodes[key] = { ...v, execId: v.execId === null ? null : `${v.nodeId}@${v.attempt ?? 0}` };
  }
  const gates: Record<string, GateView> = {};
  for (const key of Object.keys(run.gates).toSorted()) {
    const g = run.gates[key]!;
    // evalNode returns before checking run.gates once the gate node completes; superseded gates never open.
    if (g.status === "superseded") continue;
    if (g.status !== "open" && run.nodes[nodeKey(g.scope, g.nodeId ?? "")]?.status === "completed")
      continue;
    gates[key] = g;
  }
  const dropStale = <A>(rec: Readonly<Record<string, A>>): Readonly<Record<string, A>> => {
    const out: Record<string, A> = {};
    for (const key of Object.keys(rec).toSorted()) {
      if (!keepStallHistory && isStaleKey(run, key)) continue;
      out[key] = rec[key]!;
    }
    return out;
  };
  return {
    run: {
      ...run,
      // decide never reads asOfSeq; foldDrafts always resumes from asOfSeq + 1.
      asOfSeq: 0,
      nodes,
      // decide reads trail.traversed, never run.edges.
      edges: {},
      loops: sortRec(run.loops),
      gates,
      // No ship nodes exist in `do` workflows; decide never reads attestations/artifacts/usage/scores.
      attestations: [],
      artifacts: [],
      usage: { tokens: 0, costUsd: 0 },
      scores: [],
    },
    trail: {
      ...trail,
      // evalRegion/evalLoop/evalPar only inspect active scopes unless stalledAt compares prior rounds.
      traversed: dropStale(trail.traversed),
      joined: dropStale(trail.joined),
      mapKeys: sortRec(trail.mapKeys),
      rounds: sortRec(trail.rounds),
      // No ship nodes and stall cannot fire under shrunk bounds, so decide never branches on treeSha.
      sealed: keepStallHistory ? sortRec(trail.sealed) : {},
      // execCount only numbers fresh execIds; decide never branches on its value.
      execCount: 0,
      // decide never reads gateCount; gate ids are ephemeral.
      gateCount: 0,
    },
  };
};

export const initialWalkState = (plan: Plan, review?: RunSpecInput["review"]): EngineState =>
  drainEmits(
    plan,
    foldDrafts(initialEngineState("r"), [
      {
        type: "run.created",
        scope: [],
        data: {
          graph: plan.ir,
          mode: plan.mode,
          cast: {},
          policy: { visibility: "private" },
          policyDigest: plan.policyDigest,
          env: plan.env,
          ...(review === undefined ? {} : { review }),
        },
      },
      { type: "run.started", scope: [], data: {} },
    ]),
  ).state;

/**
 * Takes head-first order for readonly parallel branches in a non-short-circuiting par (e.g. review
 * council): `joinDecided` waits for every branch, no tree is mutated, and `parExits` ignores order.
 * Explores all moves otherwise so exotic concurrent pars remain sound.
 */
export const nextDecisions = (plan: Plan, state: EngineState): ReadonlyArray<Decision> => {
  const moves = decide(plan, state);
  if (moves.length <= 1) return moves;
  const orderIndependent = moves.every((d) => {
    if (d._tag !== "StartAi") return false;
    const node = plan.ir.nodes[d.at.nodeId];
    if (node?.kind !== "ai" || node.workspace !== "readonly") return false;
    const parSeg = [...d.at.scope].reverse().find((seg) => seg.kind === "par");
    const par = parSeg?.kind === "par" ? plan.ir.pars[parSeg.node] : undefined;
    if (par === undefined || !["unopposed", "all", "allSettled"].includes(par.join)) return false;
    return par.branches.every((b) =>
      b.nodeIds.every((id) => {
        const n = plan.ir.nodes[id];
        return (
          n?.kind !== "ai" ||
          (n.workspace !== "write_exclusive" && n.workspace !== "isolated_write")
        );
      }),
    );
  });
  return orderIndependent ? [moves[0]!] : moves;
};

export const possibleOutcomes = (plan: Plan, move: Decision): ReadonlyArray<StepOutcome> => {
  if (move._tag === "StartAi") {
    return [
      ...portsOfNode(plan.ir.nodes[move.at.nodeId]!).map((port): StepOutcome => ({
        kind: "port",
        port,
      })),
      { kind: "fail", failure: "no_submit" },
      { kind: "fail", failure: "crash" },
    ];
  }
  if (move._tag === "StartTool") {
    return [...new Set([...portsOfNode(plan.ir.nodes[move.at.nodeId]!), "inconclusive"])]
      .toSorted()
      .map((port): StepOutcome => ({ kind: "port", port }));
  }
  if (move._tag === "OpenGate")
    return move.options.map((port): StepOutcome => ({ kind: "port", port }));
  return [];
};

export const stepOutcome = (
  plan: Plan,
  state: EngineState,
  move: Decision,
  outcome: StepOutcome,
) => {
  const drafts: Array<EventDraft> = [];
  if (move._tag === "StartAi") {
    const node = plan.ir.nodes[move.at.nodeId]!;
    const ids = { scope: move.at.scope, nodeId: move.at.nodeId, execId: move.execId };
    drafts.push(
      { type: "node.queued", ...ids, attempt: move.attempt, data: { station: node.station } },
      { type: "node.started", ...ids, attempt: move.attempt, data: { station: node.station } },
    );
    if (outcome.kind === "port") {
      const writes =
        node.kind === "ai" &&
        (node.workspace === "write_exclusive" || node.workspace === "isolated_write");
      drafts.push(
        { type: "exec.sealing", ...ids, data: { port: outcome.port, output: {} } },
        {
          type: "exec.sealed",
          ...ids,
          data: {
            treeSha: writes ? `t-${state.run.asOfSeq + 1}-${move.execId}` : move.inputTreeSha,
          },
        },
        { type: "node.completed", ...ids, data: { port: outcome.port } },
      );
    } else {
      drafts.push({ type: "node.failed", ...ids, data: { failure: outcome.failure } });
    }
  } else if (move._tag === "StartTool" && outcome.kind === "port") {
    const node = plan.ir.nodes[move.at.nodeId]!;
    const ids = { scope: move.at.scope, nodeId: move.at.nodeId };
    drafts.push(
      { type: "node.queued", ...ids, attempt: move.attempt, data: { station: node.station } },
      { type: "node.started", ...ids, attempt: move.attempt, data: { station: node.station } },
      {
        type: "check.finished",
        ...ids,
        data: {
          checkId: node.kind === "tool" ? node.checkId : move.at.nodeId,
          status: outcome.port as "pass" | "fail" | "inconclusive",
          covers: node.kind === "tool" ? node.covers : [],
        },
      },
      { type: "node.completed", ...ids, data: { port: outcome.port } },
    );
  } else if (move._tag === "OpenGate" && outcome.kind === "port") {
    const gateId = `g-${state.trail.gateCount + 1}`;
    const ids = { scope: move.at.scope, nodeId: move.at.nodeId };
    drafts.push(
      { type: "node.queued", ...ids, data: { station: "control_tower" } },
      { type: "node.started", ...ids, data: { station: "control_tower" } },
      { type: "gate.opened", ...ids, data: { gateId, sourceTreeSha: move.sourceTreeSha } },
      { type: "gate.resolved", ...ids, data: { gateId, port: outcome.port } },
    );
  }
  return drainEmits(plan, foldDrafts(state, drafts));
};

export const applyTransition = (
  obs: Obs,
  roles: NodeRoles,
  move: Decision,
  outcome: StepOutcome,
  nextRun: RunState,
  failWhy: FailureCause["why"] | null,
): Obs => {
  const next = { ...obs };
  const reset = () => {
    next.testsPassed = 0;
    next.reviewApproved = 0;
    next.reviewRejected = false;
    next.canRejectApproved = 0;
    next.checkApproved = false;
    next.judgeSkipped = false;
    next.humanApproved = false;
    next.decidedByLast = false;
  };
  if (move._tag === "StartAi") {
    const id = move.at.nodeId;
    if (roles.writeIds.has(id)) {
      next.wroteEver = true;
      if (outcome.kind === "port") {
        if (id === "impl") next.implDone = true;
        reset();
      }
    } else if (outcome.kind === "port") {
      if (id === "investigate") reset();
      else if (id === "check") next.checkApproved = outcome.port === "approved";
      else if (roles.reviewIndex.has(id)) {
        const bit = 1 << roles.reviewIndex.get(id)!;
        if (outcome.port === "approved") next.reviewApproved |= bit;
        else {
          next.reviewApproved &= ~bit;
          next.reviewRejected = true;
        }
      } else if (roles.canRejectIndex.has(id)) {
        const bit = 1 << roles.canRejectIndex.get(id)!;
        next.canRejectApproved =
          outcome.port === "approved"
            ? next.canRejectApproved | bit
            : next.canRejectApproved & ~bit;
      } else if (id === "judge") next.judgeSkipped = outcome.port === "skip";
    }
  } else if (move._tag === "StartTool" && outcome.kind === "port") {
    const idx = roles.toolIndex.get(move.at.nodeId);
    if (idx !== undefined) {
      const bit = 1 << idx;
      next.testsPassed = outcome.port === "pass" ? next.testsPassed | bit : next.testsPassed & ~bit;
      if (roles.meta.kind === "checks") {
        const ran = next.toolsRan ?? 0;
        if ((ran & bit) !== 0) next.toolsRanTwice = true;
        next.toolsRan = ran | bit;
      }
    }
  } else if (move._tag === "OpenGate" && outcome.kind === "port") {
    if (move.at.nodeId === "human") {
      next.humanApproved = outcome.port === "approve";
      if (outcome.port === "pushback") next.judgeSkipped = false;
    } else if (move.at.nodeId === "last") {
      next.decidedByLast = outcome.port === "approve" || outcome.port === "discard";
    }
  }
  return {
    ...next,
    runStatus: nextRun.status,
    failWhy: nextRun.status === "failed" ? failWhy : null,
  };
};

export const walkGraph = (
  plan: Plan,
  meta: GraphMeta,
  options: {
    readonly review?: RunSpecInput["review"];
    readonly maxStates?: number;
    readonly timeoutMs?: number;
  } = {},
): WalkResult => {
  const maxStates = options.maxStates ?? MAX_STATES;
  const timeoutMs = options.timeoutMs ?? WALK_TIMEOUT_MS;
  const roles = extractGraphRoles(plan.ir, meta.kind, meta.finish);
  const keepStall =
    options.review !== undefined &&
    Object.values(plan.ir.loops).some((l) => l.maxAuto > options.review!.stopWhenUnchanged);
  const deadline = performance.now() + timeoutMs;

  const initEngine = normalizeEngineState(initialWalkState(plan, options.review), keepStall);
  const initObs: Obs = {
    runStatus: initEngine.run.status,
    failWhy: null,
    implDone: false,
    wroteEver: false,
    testsPassed: 0,
    toolsRan: 0,
    toolsRanTwice: false,
    reviewApproved: 0,
    reviewRejected: false,
    canRejectApproved: 0,
    checkApproved: false,
    judgeSkipped: false,
    humanApproved: false,
    decidedByLast: false,
  };

  const stateIds = new Map<string, number>();
  const queue: Array<{ readonly engine: EngineState; readonly obs: Obs }> = [];
  const states: Array<Obs> = [];
  const transitions: Array<Array<readonly [number, number]>> = [];
  const actionIds = new Map<string, number>();
  const actions: Array<Action> = [];

  const internAction = (nodeId: string, outcome: string): number => {
    const key = `${nodeId}\0${outcome}`;
    const found = actionIds.get(key);
    if (found !== undefined) return found;
    actions.push({ nodeId, label: oneLine(plan.ir.nodes[nodeId]?.label ?? nodeId), outcome });
    // Action ids are 1-based in the TLA+ model (0 = init, -1 = terminal self-loop).
    const id = actions.length;
    actionIds.set(key, id);
    return id;
  };

  const internState = (engine: EngineState, obs: Obs): number | undefined => {
    const key = JSON.stringify([engine, obs]);
    const found = stateIds.get(key);
    if (found !== undefined) return found;
    if (states.length >= maxStates) return undefined;
    const id = states.length;
    stateIds.set(key, id);
    states.push(obs);
    transitions.push([]);
    queue.push({ engine, obs });
    return id;
  };

  internState(initEngine, initObs);

  for (let head = 0; head < queue.length; head += 1) {
    if ((head & 63) === 0 && performance.now() >= deadline) {
      return {
        ok: false,
        reason: `探索が制限時間（${Math.round(timeoutMs / 1000)} 秒）を超えたため確かめきれませんでした`,
      };
    }
    const { engine, obs } = queue[head]!;
    if (obs.runStatus !== "running") continue;

    const seenEdge = new Set<string>();
    for (const move of nextDecisions(plan, engine)) {
      if (move._tag === "Emit" || move._tag === "Await" || move._tag === "Resume") continue;
      const nodeId = "at" in move ? move.at.nodeId : move.mapId;
      for (const outcome of possibleOutcomes(plan, move)) {
        const stepped = stepOutcome(plan, engine, move, outcome);
        const nextNorm = normalizeEngineState(stepped.state, keepStall);
        const nextObs = applyTransition(obs, roles, move, outcome, nextNorm.run, stepped.failWhy);
        const target = internState(nextNorm, nextObs);
        if (target === undefined) {
          return {
            ok: false,
            reason: `状態数が上限（${maxStates.toLocaleString("en-US")}）を超えたため確かめきれませんでした`,
          };
        }
        const actId = internAction(
          nodeId,
          outcome.kind === "port" ? outcome.port : outcome.failure,
        );
        const edgeKey = `${actId}:${target}`;
        if (!seenEdge.has(edgeKey)) {
          seenEdge.add(edgeKey);
          transitions[head]!.push([actId, target]);
        }
      }
    }
  }

  return { ok: true, graph: { states, transitions, actions, meta } };
};
