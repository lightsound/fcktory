import { isAdvancingPort } from "./ports.ts";
import type { EdgeIR, NodeIR, ParIR } from "./types.ts";

/*
 * Which checks have surely passed whenever a node is reached: doctor's rule for a ship's
 * required checks, and a live run's (src/engine/plan.ts), which counts fewer tools.
 */

const intersectSets = (sets: ReadonlyArray<ReadonlySet<string>>): Set<string> => {
  const [first, ...rest] = sets;
  const out = new Set<string>();
  for (const item of first!) {
    if (rest.every((s) => s.has(item))) out.add(item);
  }
  return out;
};

const unionSets = (sets: ReadonlyArray<ReadonlySet<string>>): Set<string> => {
  const out = new Set<string>();
  for (const s of sets) {
    for (const item of s) out.add(item);
  }
  return out;
};

const computeGuaranteedChecksIn = (
  incomingEdges: ReadonlyArray<EdgeIR>,
  edgeOutChecks: ReadonlyMap<string, ReadonlySet<string>>,
  allJoinPars: ReadonlyArray<ParIR>,
): Set<string> => {
  const combine = (
    edges: ReadonlyArray<EdgeIR>,
    remainingPars: ReadonlyArray<ParIR>,
  ): Set<string> => {
    const standalone: Array<ReadonlySet<string>> = [];
    const byPar = new Map<string, { par: ParIR; edges: Array<EdgeIR> }>();

    for (const edge of edges) {
      const enclosing = remainingPars.find((par) =>
        par.branches.some((b) => !b.shadow && b.nodeIds.includes(edge.fromNodeId)),
      );
      if (enclosing === undefined) {
        standalone.push(edgeOutChecks.get(edge.id) ?? new Set());
      } else {
        const group = byPar.get(enclosing.id) ?? { par: enclosing, edges: [] };
        group.edges.push(edge);
        byPar.set(enclosing.id, group);
      }
    }

    const groupSets: Array<ReadonlySet<string>> = [...standalone];
    for (const { par, edges: parEdges } of byPar.values()) {
      const innerPars = remainingPars.filter((p) => p.id !== par.id);
      const branchSets: Array<ReadonlySet<string>> = [];
      for (const branch of par.branches) {
        const branchEdges = parEdges.filter((e) => branch.nodeIds.includes(e.fromNodeId));
        if (branchEdges.length > 0) {
          branchSets.push(combine(branchEdges, innerPars));
        }
      }
      groupSets.push(unionSets(branchSets));
    }

    return intersectSets(groupSets);
  };

  const parSize = (p: ParIR): number => p.branches.reduce((n, br) => n + br.nodeIds.length, 0);
  const candidatePars = allJoinPars.toSorted((a, b) => parSize(b) - parSize(a));
  return combine(incomingEdges, candidatePars);
};

/**
 * The checks that passed on every way to each node, by node; one on or after a cycle has no
 * entry. `counts` says whether a tool's pass is evidence at all.
 */
export const guaranteedChecks = (
  nodes: Readonly<Record<string, NodeIR>>,
  edges: ReadonlyArray<EdgeIR>,
  entryNodeIds: ReadonlyArray<string>,
  pars: ReadonlyArray<ParIR>,
  counts: (toolId: string) => boolean,
): ReadonlyMap<string, ReadonlySet<string>> => {
  const forward = edges.filter((e) => !e.isBackEdge);
  const incoming = Map.groupBy(forward, (e) => e.toNodeId);
  const outgoing = Map.groupBy(forward, (e) => e.fromNodeId);
  const waiting = new Map([...incoming].map(([id, list]) => [id, list.length]));
  const order = Object.keys(nodes).filter((id) => !incoming.has(id));
  const allJoinPars = pars.filter((p) => p.join === "all");
  const guaranteed = new Map<string, ReadonlySet<string>>();
  const edgeOutChecks = new Map<string, ReadonlySet<string>>();
  for (const nodeId of order) {
    const inEdges = incoming.get(nodeId) ?? [];
    const checksIn =
      entryNodeIds.includes(nodeId) || inEdges.length === 0
        ? new Set<string>()
        : computeGuaranteedChecksIn(inEdges, edgeOutChecks, allJoinPars);
    guaranteed.set(nodeId, checksIn);
    const node = nodes[nodeId]!;
    for (const edge of outgoing.get(nodeId) ?? []) {
      const passed = node.kind === "tool" && isAdvancingPort(edge.fromPort) && counts(nodeId);
      edgeOutChecks.set(edge.id, passed ? new Set([...checksIn, node.checkId]) : checksIn);
      const left = waiting.get(edge.toNodeId)! - 1;
      waiting.set(edge.toNodeId, left);
      if (left === 0) order.push(edge.toNodeId);
    }
  }
  return guaranteed;
};
