import { Graph, Option, Schema } from "effect";
import { FailureKind } from "../../schema/event.ts";
import { checkSpecTable } from "../check-specs.ts";
import { portsOfNode } from "../ports.ts";
import type { EdgeIR, LoopIR, NodeIR } from "../types.ts";
import type { Report, Shaped } from "./shape.ts";

/** Gate ports that send work back: legal only as an outer loop's back edges (blueprint invariant 2). */
const REWORK_PORTS = new Set(["pushback", "amend"]);

/** D3: the only ports a tool may have. */
const TOOL_PORTS: ReadonlySet<string> = new Set(["pass", "fail", "inconclusive"]);

const isFailures = Schema.is(Schema.Array(FailureKind));

/** W0c audit B4: a retry from JSON is a non-negative safe integer max and a list of failures. */
const validRetry = (retry: unknown): boolean => {
  if (retry === undefined) return true;
  // A string or a number has no max; only null needs a stand-in to read from.
  const { max, on } = (retry ?? {}) as { readonly max?: unknown; readonly on?: unknown };
  return Number.isSafeInteger(max) && (max as number) >= 0 && isFailures(on);
};

/** The graph of the edges that go on (no back edge), and where each node is in it. */
interface Forward {
  readonly nodeIndices: ReadonlyMap<string, Graph.NodeIndex>;
  readonly forwardGraph: Graph.DirectedGraph<string, EdgeIR>;
}

export const forwardOf = (
  validNodes: Readonly<Record<string, NodeIR>>,
  validEdges: ReadonlyArray<EdgeIR>,
): Forward => {
  const nodeIndices = new Map<string, Graph.NodeIndex>();
  const forwardGraph = Graph.directed<string, EdgeIR>((mutable) => {
    for (const nodeId of Object.keys(validNodes)) {
      nodeIndices.set(nodeId, Graph.addNode(mutable, nodeId));
    }
    for (const edge of validEdges) {
      if (edge.isBackEdge) continue;
      const from = nodeIndices.get(edge.fromNodeId)!;
      const to = nodeIndices.get(edge.toNodeId)!;
      Graph.addEdge(mutable, from, to, edge);
    }
  });
  return { nodeIndices, forwardGraph };
};

export const checkLoopBudgets = (
  validLoops: Readonly<Record<string, LoopIR>>,
  add: Report,
): void => {
  for (const loop of Object.values(validLoops)) {
    const validBudget =
      Number.isInteger(loop.maxAuto) &&
      loop.maxAuto >= 1 &&
      Number.isInteger(loop.maxHuman) &&
      loop.maxHuman >= 0 &&
      Number.isInteger(loop.maxTotal) &&
      loop.maxTotal >= loop.maxAuto &&
      Number.isInteger(loop.stallFingerprints) &&
      loop.stallFingerprints >= 1;
    if (!validBudget) {
      add({
        code: "INVALID_LOOP_BUDGET",
        message: `loop '${loop.id}' has invalid finite bounds`,
        nodeId: loop.entryNodeIds[0],
      });
    }
  }
};

/** The back edges that return to an entry of the loop they name, from inside it. */
export const bindBackEdges = ({ validEdges, validLoops }: Shaped, add: Report): Array<EdgeIR> => {
  const validBackEdges: Array<EdgeIR> = [];
  for (const edge of validEdges) {
    if (!edge.isBackEdge) continue;
    const loop =
      typeof edge.loopId === "string" && Object.hasOwn(validLoops, edge.loopId)
        ? validLoops[edge.loopId]
        : undefined;
    if (
      loop === undefined ||
      !loop.entryNodeIds.includes(edge.toNodeId) ||
      !loop.nodeIds.includes(edge.fromNodeId)
    ) {
      add({
        code: "ILLEGAL_CYCLE",
        message: `back-edge '${edge.id}' is not bound to a valid enclosing loop`,
        nodeId: edge.fromNodeId,
        edgeId: edge.id,
      });
    } else {
      validBackEdges.push(edge);
    }
  }
  return validBackEdges;
};

/** Reports a cycle no loop declares, and returns the nodes on or after one. */
export const checkCycles = (
  { nodeIndices, forwardGraph }: Forward,
  add: Report,
): ReadonlySet<string> => {
  // Report the smallest id on any cycle so the diagnostic does not depend on edge-list order.
  const cycleNodes = Graph.stronglyConnectedComponents(forwardGraph)
    .filter(
      (component) =>
        component.length > 1 ||
        Graph.neighbors(forwardGraph, component[0]!).includes(component[0]!),
    )
    .flat()
    .map((index) => Option.getOrUndefined(Graph.getNode(forwardGraph, index))!);
  if (cycleNodes.length > 0) {
    add({
      code: "ILLEGAL_CYCLE",
      message: "forward graph contains a cycle outside a declared loop",
      nodeId: cycleNodes.sort()[0],
    });
  }

  // Nodes on or after a cycle, anywhere in the forward graph: their ships' dominance is held.
  const held = new Set(
    Graph.values(Graph.dfs(forwardGraph, { start: cycleNodes.map((id) => nodeIndices.get(id)!) })),
  );
  return held;
};

export const checkReachable = (
  { validNodes, validEntryNodeIds, validPars }: Shaped,
  { nodeIndices, forwardGraph }: Forward,
  add: Report,
): ReadonlySet<string> => {
  const reachable = new Set<string>();
  const seeds = new Set<string>(validEntryNodeIds);
  for (let pass = 0; pass <= Object.keys(validPars).length; pass += 1) {
    const start = [...seeds].map((id) => nodeIndices.get(id)!);
    for (const id of Graph.values(Graph.dfs(forwardGraph, { start }))) {
      reachable.add(id);
    }
    for (const par of Object.values(validPars)) {
      if (par.entryNodeIds.some((id) => reachable.has(id))) {
        for (const id of par.entryNodeIds) {
          seeds.add(id);
        }
      }
    }
  }
  for (const nodeId of Object.keys(validNodes)) {
    if (!reachable.has(nodeId)) {
      add({
        code: "UNREACHABLE_NODE",
        message: `node '${nodeId}' is unreachable from entryNodeIds`,
        nodeId,
      });
    }
  }
  return reachable;
};

export const checkEdgePorts = ({ validNodes, validEdges }: Shaped, add: Report): void => {
  for (const edge of validEdges) {
    if (
      validNodes[edge.fromNodeId]!.kind === "gate" &&
      REWORK_PORTS.has(edge.fromPort) &&
      !edge.isBackEdge &&
      edge.onExhausted !== true
    ) {
      add({
        code: "FORWARD_PUSHBACK_EDGE",
        message: `gate '${edge.fromNodeId}' port '${edge.fromPort}' must return through an enclosing loop's back edge`,
        nodeId: edge.fromNodeId,
        edgeId: edge.id,
      });
    }
  }

  for (const edge of validEdges) {
    const fromNode = validNodes[edge.fromNodeId];
    if (fromNode !== undefined && !portsOfNode(fromNode).includes(edge.fromPort)) {
      add({
        code: "UNKNOWN_PORT",
        message: `node '${edge.fromNodeId}' does not declare output port '${edge.fromPort}'`,
        nodeId: edge.fromNodeId,
        edgeId: edge.id,
        port: edge.fromPort,
      });
    }
  }
};

export const checkRetriesAndTools = ({ validNodes, validEdges }: Shaped, add: Report): void => {
  for (const id of Object.keys(validNodes).toSorted()) {
    const node = validNodes[id]!;
    if (node.kind === "ai" && !validRetry(node.retry)) {
      add({ code: "INVALID_RETRY", message: `node '${id}' has a malformed retry`, nodeId: id });
    }
    if (
      node.kind === "tool" &&
      (Object.values(node.exitCodePortMap).some((port) => !TOOL_PORTS.has(port)) ||
        validEdges.some((e) => e.fromNodeId === id && e.fromPort === "inconclusive"))
    ) {
      add({
        code: "INVALID_TOOL_PORT",
        message: `tool '${id}' has a port other than pass, fail and inconclusive, or an edge out of inconclusive`,
        nodeId: id,
      });
    }
  }
  const checkSpecs = checkSpecTable(validNodes);
  if (!checkSpecs.ok) {
    for (const { checkId, nodeIds } of checkSpecs.conflicts) {
      for (const nodeId of nodeIds) {
        add({
          code: "CONFLICTING_CHECK_SPEC",
          message: `checkId '${checkId}' has differing checkSpecDigest, exitCodePortMap or covers across tools ${nodeIds.join(", ")}`,
          nodeId,
          checkId,
        });
      }
    }
  }
};
