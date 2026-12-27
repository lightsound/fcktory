/**
 * An independent reference for `reduceRun`: each field of the state is
 * recomputed from the whole log by its own rule, instead of being folded
 * event by event. Comparing it with the incremental fold on every prefix is
 * the "incremental equals recompute" relation.
 */
import type { DurableEvent, Seg } from "../../src/schema/types.ts";

type Json = any;

const canonSeg = (seg: Seg): Seg => {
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

const canon = (scope: ReadonlyArray<Seg>): ReadonlyArray<Seg> => scope.map(canonSeg);

const key = (scope: ReadonlyArray<Seg>, id: string) => JSON.stringify([canon(scope), id]);

/** The loop segment a `loop.iteration.started` event opens, or none. */
const opened = (event: DurableEvent) => {
  const last = event.scope.at(-1);
  return event.type === "loop.iteration.started" && last?.kind === "loop" ? last : undefined;
};

/** Whether `event` (a loop start) retires an instance living in `scope`. */
const retires = (event: DurableEvent, scope: ReadonlyArray<Seg>): boolean => {
  const loop = opened(event);
  if (loop === undefined) return false;
  const depth = event.scope.length - 1;
  const seg = scope[depth];
  return (
    seg !== undefined &&
    seg.kind === "loop" &&
    seg.node === loop.node &&
    seg.iteration < loop.iteration &&
    JSON.stringify(canon(scope.slice(0, depth))) ===
      JSON.stringify(canon(event.scope.slice(0, depth)))
  );
};

const RUN_STATUS: Record<string, string> = {
  "run.created": "created",
  "run.started": "running",
  "run.completed": "completed",
  "run.failed": "failed",
  "run.cancelled": "cancelled",
};

const NODE_STATUS: Record<string, string> = {
  "node.queued": "queued",
  "node.started": "running",
  "exec.sealing": "sealing",
  "exec.sealed": "sealed",
  "node.completed": "completed",
  "node.failed": "failed",
};

const lastOf = <A>(items: ReadonlyArray<A>): A | undefined => items[items.length - 1];

/** Whether any loop segment in `scope` is strictly behind `currentLoops`. */
const isStale = (
  currentLoops: Readonly<Record<string, number>>,
  scope: ReadonlyArray<Seg>,
): boolean =>
  scope.some((seg, index) => {
    if (seg.kind !== "loop") return false;
    const current = currentLoops[key(scope.slice(0, index), seg.node)];
    return current !== undefined && seg.iteration < current;
  });

const trackLoop = (currentLoops: Record<string, number>, event: DurableEvent): void => {
  const loop = opened(event);
  if (loop === undefined || isStale(currentLoops, event.scope)) return;
  currentLoops[key(event.scope.slice(0, -1), loop.node)] = loop.iteration;
};

const nodes = (log: ReadonlyArray<DurableEvent>) => {
  const result: Record<string, Json> = {};
  const keys = new Set(
    log.filter((e) => NODE_STATUS[e.type] !== undefined).map((e) => key(e.scope, e.nodeId ?? "")),
  );
  for (const k of keys) {
    let node: Json = undefined;
    const currentLoops: Record<string, number> = {};
    for (const event of log) {
      const own = key(event.scope, event.nodeId ?? "") === k;
      if (own && NODE_STATUS[event.type] !== undefined && !isStale(currentLoops, event.scope)) {
        const prevAttempt = node?.attempt ?? null;
        const prevExecId = node?.execId ?? null;
        const reset =
          NODE_STATUS[event.type] === "queued" ||
          (event.attempt !== undefined && event.attempt !== prevAttempt) ||
          (event.execId !== undefined && event.execId !== prevExecId);
        node = {
          scope: canon(event.scope),
          nodeId: event.nodeId ?? "",
          status: NODE_STATUS[event.type],
          execId: event.execId ?? prevExecId,
          attempt: event.attempt ?? prevAttempt,
          port: reset ? null : (node?.port ?? null),
          failure: reset ? null : (node?.failure ?? null),
          check: reset ? null : (node?.check ?? null),
        };
        if (event.type === "exec.sealing" || event.type === "node.completed") {
          node.port = event.data.port;
        }
        if (event.type === "node.failed") node.failure = event.data.failure;
      } else if (
        own &&
        event.type === "check.finished" &&
        node !== undefined &&
        !isStale(currentLoops, event.scope)
      ) {
        const reset =
          (event.attempt !== undefined && event.attempt !== node.attempt) ||
          (event.execId !== undefined && event.execId !== node.execId);
        node = {
          ...node,
          execId: event.execId ?? node.execId,
          attempt: event.attempt ?? node.attempt,
          port: reset ? null : node.port,
          failure: reset ? null : node.failure,
          check: event.data.status,
        };
      } else if (
        node !== undefined &&
        !isStale(currentLoops, event.scope) &&
        retires(event, node.scope)
      ) {
        node = { ...node, status: "superseded" };
      }
      trackLoop(currentLoops, event);
    }
    if (node !== undefined) result[k] = node;
  }
  return result;
};

const edges = (log: ReadonlyArray<DurableEvent>) => {
  const result: Record<string, Json> = {};
  const traversals = log.flatMap((e) => (e.type === "edge.traversed" ? [e] : []));
  for (const id of new Set(traversals.map((e) => e.data.edgeId))) {
    const mine = traversals.filter((e) => e.data.edgeId === id);
    const last = lastOf(mine)!;
    result[id] = {
      count: mine.length,
      lastTokenId: last.data.tokenId ?? null,
      isBackEdge: last.data.isBackEdge ?? false,
    };
  }
  return result;
};

const loops = (log: ReadonlyArray<DurableEvent>) => {
  const result: Record<string, Json> = {};
  const currentLoops: Record<string, number> = {};
  for (const event of log) {
    if (event.type !== "loop.iteration.started") continue;
    if (isStale(currentLoops, event.scope)) continue;
    const last = event.scope.at(-1);
    const parent = event.scope.slice(0, -1);
    if (last?.kind !== "loop") continue;
    currentLoops[key(parent, last.node)] = last.iteration;
    result[key(parent, last.node)] = {
      scope: canon(parent),
      node: last.node,
      iteration: last.iteration,
      humanRound: last.humanRound,
    };
  }
  return result;
};

const actors = (log: ReadonlyArray<DurableEvent>) => {
  const result: Record<string, Json> = {};
  for (const event of log) {
    const id = event.actorId ?? "";
    const actor = result[id];
    if (event.type === "actor.spawned") {
      result[id] = {
        role: event.data.role,
        harness: event.data.harness,
        nodeId: event.nodeId ?? null,
        parentActorId: event.parentActorId ?? null,
        toolKind: null,
        locations: [],
        handoffTo: null,
        active: true,
      };
    } else if (actor !== undefined && event.type === "actor.activity") {
      result[id] = {
        ...actor,
        toolKind: event.data.toolKind,
        locations: event.data.locations ?? [],
      };
    } else if (actor !== undefined && event.type === "actor.handoff") {
      result[id] = { ...actor, handoffTo: event.data.toActorId };
    } else if (actor !== undefined && event.type === "actor.finished") {
      result[id] = { ...actor, active: false };
    }
  }
  return result;
};

const isValidHumanAttestation = (att: Json, data: Json): boolean =>
  typeof att === "object" &&
  att !== null &&
  att.kind === "human_approval" &&
  att.gateId === data.gateId &&
  att.port === data.port &&
  att.selectedKey === data.selectedKey &&
  typeof att.policyDigest === "string" &&
  (att.sourceTreeSha === undefined || typeof att.sourceTreeSha === "string") &&
  (att.artifactDigest === undefined || typeof att.artifactDigest === "string");

const isValidMachineProofAttestation = (att: Json): boolean =>
  typeof att === "object" &&
  att !== null &&
  att.kind === "machine_proof" &&
  typeof att.checkId === "string" &&
  typeof att.checkSpecDigest === "string" &&
  typeof att.toolchainDigest === "string" &&
  typeof att.depsDigest === "string" &&
  typeof att.treeSha === "string" &&
  (att.treeKind === "source" || att.treeKind === "combined") &&
  att.status === "pass" &&
  Array.isArray(att.covers) &&
  att.covers.every((c: unknown) => typeof c === "string");

/** Gates and the attestations that depend on them evolve together. */
const gatesAndAttestations = (log: ReadonlyArray<DurableEvent>) => {
  const gates: Record<string, Json> = {};
  const currentLoops: Record<string, number> = {};
  let attestations: Array<Json> = [];
  for (const event of log) {
    if (event.type === "gate.opened" && !isStale(currentLoops, event.scope)) {
      const { gateId, options: _options, ...context } = event.data;
      gates[gateId] = {
        ...context,
        scope: canon(event.scope),
        nodeId: event.nodeId ?? null,
        status: "open",
        port: null,
        selectedKey: null,
      };
    } else if (event.type === "gate.resolved" && gates[event.data.gateId]?.status === "open") {
      gates[event.data.gateId] = {
        ...gates[event.data.gateId],
        status: "resolved",
        port: event.data.port,
        selectedKey: event.data.selectedKey ?? null,
      };
      const gate = gates[event.data.gateId]!;
      if (event.data.comment !== undefined) gate.comment = event.data.comment;
      const att: Json = event.data.attestation;
      if (isValidHumanAttestation(att, event.data)) {
        if (gate.sourceTreeSha !== undefined && att.sourceTreeSha !== undefined) {
          if (gate.sourceTreeSha !== att.sourceTreeSha) continue;
          if (gate.port === "approve")
            gate.approvedSource = { treeSha: att.sourceTreeSha, policyDigest: att.policyDigest };
        }
        attestations.push({ ...att, seq: event.seq });
      }
    } else if (event.type === "run.cancelled") {
      for (const [id, gate] of Object.entries(gates)) {
        if (gate.status === "open") gates[id] = { ...gate, status: "cancelled" };
      }
    } else if (
      event.type === "proof.issued" &&
      isValidMachineProofAttestation(event.data?.attestation)
    ) {
      attestations.push({ ...event.data.attestation, seq: event.seq });
    } else if (opened(event) !== undefined && !isStale(currentLoops, event.scope)) {
      trackLoop(currentLoops, event);
      for (const [id, gate] of Object.entries(gates)) {
        if (retires(event, gate.scope)) gates[id] = { ...gate, status: "superseded" };
      }
      attestations = attestations.filter(
        (a) => a.kind !== "human_approval" || gates[a.gateId]?.status !== "superseded",
      );
    }
  }
  return { gates, attestations };
};

/** What run.held still says: the last one's parts, less those a later event moved on. */
const heldOf = (log: ReadonlyArray<DurableEvent>): Json => {
  const at = log.findLastIndex((e) => e.type === "run.held");
  if (at < 0) return {};
  const said = log[at]!.data as Json;
  const currentLoops: Record<string, number> = {};
  for (const e of log.slice(0, at)) trackLoop(currentLoops, e);
  const later = log.slice(at + 1);
  if (later.some((e) => ["completed", "failed", "cancelled"].includes(RUN_STATUS[e.type]!)))
    return {};
  if (said.mode === "suspended" && later.some((e) => e.type === "node.queued")) return {};
  const parts = said.parts
    .map((p: Json) => ({ ...p, scope: canon(p.scope) }))
    .filter((p: Json) => !isStale(currentLoops, p.scope))
    .filter(
      (p: Json) =>
        !later.some(
          (e) =>
            (e.type === "node.queued" && key(e.scope, e.nodeId ?? "") === key(p.scope, p.nodeId)) ||
            (e.type === "join.resolved" &&
              // D6: a shadow runs on once the main line ended.
              !p.scope.slice(e.scope.length).some((s: Json) => s.shadow === true) &&
              p.scope[e.scope.length]?.kind === "par" &&
              key(p.scope.slice(0, e.scope.length), p.scope[e.scope.length].node) ===
                key(e.scope, e.nodeId ?? "")) ||
            retires(e, p.scope),
        ),
    );
  return parts.length === 0 && said.more === undefined ? {} : { held: { ...said, parts } };
};

export const recompute = (runId: string, log: ReadonlyArray<DurableEvent>): Json => {
  const runEvents = log.filter((e) => RUN_STATUS[e.type] !== undefined);
  const failed = lastOf(log.flatMap((e) => (e.type === "run.failed" ? [e] : [])));
  const usage = log.flatMap((e) => (e.type === "usage.reported" ? [e.data] : []));
  const { gates, attestations } = gatesAndAttestations(log);
  return {
    runId,
    asOfSeq: lastOf(log)?.seq ?? 0,
    status: runEvents.length === 0 ? "none" : RUN_STATUS[lastOf(runEvents)!.type],
    failure: failed?.data.failure ?? null,
    nodes: nodes(log),
    edges: edges(log),
    loops: loops(log),
    actors: actors(log),
    gates,
    attestations,
    artifacts: log.flatMap((e) => (e.type === "artifact.created" ? [e.data.artifact] : [])),
    usage: {
      tokens: usage.reduce((sum, u) => sum + u.tokens, 0),
      costUsd: usage.reduce((sum, u) => sum + u.costUsd, 0),
    },
    scores: log.flatMap((e) =>
      e.type === "score.recorded"
        ? [{ scorer: e.data.scorer, label: e.data.label, score: e.data.score }]
        : [],
    ),
    ...heldOf(log),
    ...log
      .flatMap((e) => (e.type === "run.created" && e.data.replay ? [e.data.replay] : []))
      .slice(-1)
      .map((replay) => ({ replay }))[0],
  };
};
