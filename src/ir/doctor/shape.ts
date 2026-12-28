import type {
  ContainerRef,
  DoctorDiagnostic,
  EdgeIR,
  GraphIR,
  LoopIR,
  MapIR,
  NodeIR,
  ParIR,
} from "../types.ts";

export const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  const proto =
    typeof value === "object" && value !== null ? Object.getPrototypeOf(value) : undefined;
  return proto === Object.prototype || proto === null;
};

export const isStringArray = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const isPosInt = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 1;

const isNonEmptyStr = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const isNodeRefs = (
  value: unknown,
  hasNode: (id: unknown) => boolean,
  nonEmpty: boolean,
): boolean => isStringArray(value) && (!nonEmpty || value.length > 0) && value.every(hasNode);

const VALID_STATIONS = new Set([
  "design_room",
  "forge",
  "lab_fast",
  "lab_deep",
  "council_room",
  "control_tower",
  "shipping_dock",
]);

const VALID_WORKSPACES = new Set(["empty", "readonly", "isolated_write", "write_exclusive"]);

const isPosFinite = (value: unknown): boolean => Number.isFinite(value) && (value as number) > 0;

const isNonEmptyPlainObject = (value: unknown): value is Record<string, unknown> =>
  isPlainObject(value) && Object.keys(value).length > 0;

const isAiShapeValid = (node: Record<string, unknown>): boolean =>
  typeof node.executorId === "string" &&
  typeof node.executorDigest === "string" &&
  typeof node.role === "string" &&
  node.role.startsWith("@") &&
  VALID_WORKSPACES.has(node.workspace as string) &&
  isPlainObject(node.inputJsonSchema) &&
  isPlainObject(node.portJsonSchemas) &&
  isPosFinite(node.timeoutMs);

const isToolShapeValid = (node: Record<string, unknown>): boolean =>
  typeof node.checkId === "string" &&
  typeof node.checkSpecDigest === "string" &&
  isStringArray(node.command) &&
  (node.command as ReadonlyArray<string>).length > 0 &&
  isNonEmptyPlainObject(node.exitCodePortMap) &&
  Object.values(node.exitCodePortMap).every((v) => typeof v === "string") &&
  isStringArray(node.covers) &&
  (node.exclusiveResources === undefined || isStringArray(node.exclusiveResources)) &&
  isPosFinite(node.timeoutMs);

const isShipShapeValid = (node: Record<string, unknown>): boolean =>
  node.station === "shipping_dock" &&
  (node.action === "create_pr" || node.action === "enqueue_merge") &&
  Array.isArray(node.capabilities) &&
  node.capabilities.length === 1 &&
  node.capabilities[0] === "github_ship" &&
  isStringArray(node.requiredChecks) &&
  isPlainObject(node.portJsonSchemas);

const isNodeShapeValid = (key: string, node: unknown): node is NodeIR =>
  isPlainObject(node) &&
  node.id === key &&
  typeof node.label === "string" &&
  VALID_STATIONS.has(node.station as string) &&
  (node.kind === "ai"
    ? isAiShapeValid(node)
    : node.kind === "tool"
      ? isToolShapeValid(node)
      : node.kind === "gate"
        ? node.station === "control_tower" && isNonEmptyPlainObject(node.portJsonSchemas)
        : node.kind === "ship"
          ? isShipShapeValid(node)
          : false);

/** Takes one finding; `doctor` keeps them in the order they are given. */
export type Report = (diag: Omit<DoctorDiagnostic, "severity">) => void;

export type HasNode = (id: unknown) => id is string;

/** A loop, a par or a map, with every node it holds. */
interface Container {
  readonly kind: string;
  readonly c: LoopIR | ParIR | MapIR;
  readonly nodeIds: ReadonlyArray<string>;
}

/** How the loops, pars and maps hold one another. */
interface Nesting {
  readonly containers: ReadonlyArray<Container>;
  readonly parentMembers: (ref: ContainerRef) => ReadonlyArray<string> | undefined;
  readonly ancestorsOf: (x: Container) => ReadonlySet<string>;
}

/** The parts of a GraphIR whose shape held: the checks after the shape read these alone. */
export interface Shaped extends Nesting {
  readonly validNodes: Readonly<Record<string, NodeIR>>;
  readonly validEntryNodeIds: ReadonlyArray<string>;
  readonly validEdges: ReadonlyArray<EdgeIR>;
  readonly validLoops: Readonly<Record<string, LoopIR>>;
  readonly validPars: Readonly<Record<string, ParIR>>;
  readonly validMaps: Readonly<Record<string, MapIR>>;
}

export const readNodes = (ir: GraphIR, add: Report): Record<string, NodeIR> => {
  const validNodes: Record<string, NodeIR> = Object.create(null);
  if (!isPlainObject(ir.nodes)) {
    add({ code: "MALFORMED_GRAPH_IR", message: "GraphIR.nodes must be an object" });
  } else {
    for (const [key, rawNode] of Object.entries(ir.nodes)) {
      // Round two R2-B1: an id SQLite's TEXT would change is no id the store can keep.
      if (key.isWellFormed() && isNodeShapeValid(key, rawNode)) {
        validNodes[key] = rawNode;
      } else {
        add({
          code: "MALFORMED_GRAPH_IR",
          message: `node '${key}' has malformed structure`,
          nodeId: key,
        });
      }
    }
  }
  return validNodes;
};

export const readEntries = (ir: GraphIR, hasNode: HasNode, add: Report): Array<string> => {
  const validEntryNodeIds: Array<string> = [];
  if (!Array.isArray(ir.entryNodeIds) || ir.entryNodeIds.length === 0) {
    add({
      code: "MALFORMED_GRAPH_IR",
      message: "GraphIR.entryNodeIds must be a non-empty array",
    });
  } else {
    for (const entryId of ir.entryNodeIds) {
      if (hasNode(entryId)) {
        validEntryNodeIds.push(entryId);
      } else {
        add({
          code: "MALFORMED_GRAPH_IR",
          message: "entryNodeId is missing from GraphIR.nodes",
          ...(typeof entryId === "string" ? { nodeId: entryId } : {}),
        });
      }
    }
  }
  return validEntryNodeIds;
};

/** `shapedEdges` have the fields of an edge; `validEdges` are those between two valid nodes. */
export const readEdges = (
  ir: GraphIR,
  hasNode: HasNode,
  add: Report,
): {
  readonly validEdges: Array<EdgeIR>;
  readonly shapedEdges: Array<EdgeIR>;
  readonly edgeIds: Set<string>;
  readonly duplicateEdgeIds: boolean;
} => {
  const validEdges: Array<EdgeIR> = [];
  const shapedEdges: Array<EdgeIR> = [];
  const edgeIds = new Set<string>();
  let duplicateEdgeIds = false;
  if (!Array.isArray(ir.edges)) {
    add({ code: "MALFORMED_GRAPH_IR", message: "GraphIR.edges must be an array" });
  } else {
    for (const rawEdge of ir.edges) {
      if (
        !isPlainObject(rawEdge) ||
        typeof rawEdge.id !== "string" ||
        typeof rawEdge.fromNodeId !== "string" ||
        typeof rawEdge.fromPort !== "string" ||
        typeof rawEdge.toNodeId !== "string" ||
        typeof rawEdge.isBackEdge !== "boolean"
      ) {
        add({ code: "MALFORMED_GRAPH_IR", message: "GraphIR.edges contains malformed edge entry" });
        continue;
      }
      const edge = rawEdge as unknown as EdgeIR;
      if (edgeIds.has(edge.id)) {
        duplicateEdgeIds = true;
        add({
          code: "MALFORMED_GRAPH_IR",
          message: `edge id '${edge.id}' is not unique`,
          edgeId: edge.id,
        });
      }
      edgeIds.add(edge.id);
      shapedEdges.push(edge);
      if (!hasNode(edge.fromNodeId) || !hasNode(edge.toNodeId)) {
        add({
          code: "MALFORMED_GRAPH_IR",
          message: `edge '${edge.id}' references missing node`,
          nodeId: !hasNode(edge.fromNodeId) ? edge.fromNodeId : edge.toNodeId,
          edgeId: edge.id,
        });
        continue;
      }
      validEdges.push(edge);
    }
  }
  return { validEdges, shapedEdges, edgeIds, duplicateEdgeIds };
};

export const checkMixedPorts = (validEdges: ReadonlyArray<EdgeIR>, add: Report): void => {
  const edgesByFromPort = new Map<string, Array<EdgeIR>>();
  for (const edge of validEdges) {
    const key = JSON.stringify([edge.fromNodeId, edge.fromPort]);
    const list = edgesByFromPort.get(key) ?? [];
    list.push(edge);
    edgesByFromPort.set(key, list);
  }
  for (const group of edgesByFromPort.values()) {
    const hasBack = group.some((e) => e.isBackEdge);
    if (!hasBack) continue;
    for (const edge of group) {
      if (!edge.isBackEdge && edge.onExhausted !== true) {
        add({
          code: "MALFORMED_GRAPH_IR",
          message: `port '${edge.fromPort}' on '${edge.fromNodeId}' mixes back-edge and non-onExhausted forward edge`,
          nodeId: edge.fromNodeId,
          edgeId: edge.id,
        });
      }
    }
  }
};

export const readLoops = (
  ir: GraphIR,
  hasNode: HasNode,
  shapedEdges: ReadonlyArray<EdgeIR>,
  edgeIds: ReadonlySet<string>,
  add: Report,
): Record<string, LoopIR> => {
  const validLoops: Record<string, LoopIR> = Object.create(null);
  if (!isPlainObject(ir.loops)) {
    add({ code: "MALFORMED_GRAPH_IR", message: "GraphIR.loops must be an object" });
  } else {
    for (const [key, rawLoop] of Object.entries(ir.loops)) {
      if (!isPlainObject(rawLoop) || rawLoop.id !== key) {
        add({ code: "MALFORMED_GRAPH_IR", message: `loop '${key}' has malformed structure` });
        continue;
      }
      if (
        !isNodeRefs(rawLoop.entryNodeIds, hasNode, true) ||
        // Non-empty because the entries, checked below, must be members.
        !isStringArray(rawLoop.nodeIds) ||
        !rawLoop.nodeIds.every(hasNode) ||
        !isStringArray(rawLoop.backEdgeIds) ||
        !rawLoop.backEdgeIds.every((id) => edgeIds.has(id)) ||
        !isStringArray(rawLoop.repeatOn) ||
        (rawLoop.onExhaustedEntryNodeIds !== undefined &&
          !isNodeRefs(rawLoop.onExhaustedEntryNodeIds, hasNode, true))
      ) {
        add({
          code: "MALFORMED_GRAPH_IR",
          message: `loop '${key}' has invalid node or edge references`,
        });
        continue;
      }
      const members = rawLoop.nodeIds;
      if (
        !rawLoop.entryNodeIds.every((id) => members.includes(id)) ||
        rawLoop.onExhaustedEntryNodeIds?.some((id) => members.includes(id)) === true
      ) {
        add({
          code: "MALFORMED_GRAPH_IR",
          message: `loop '${key}' must enter at its own nodes and leave for onExhausted entries outside it`,
        });
        continue;
      }
      const boundBackEdgeIds = shapedEdges
        .filter((edge) => edge.isBackEdge && edge.loopId === key)
        .map((edge) => edge.id);
      const repeatOn = rawLoop.repeatOn;
      if (
        repeatOn.length === 0 ||
        new Set(repeatOn).size !== repeatOn.length ||
        rawLoop.backEdgeIds.length !== boundBackEdgeIds.length ||
        !boundBackEdgeIds.every((id) => rawLoop.backEdgeIds.includes(id)) ||
        !shapedEdges.every((edge) => edge.loopId !== key || repeatOn.includes(edge.fromPort))
      ) {
        add({
          code: "MALFORMED_GRAPH_IR",
          message: `loop '${key}' backEdgeIds or repeatOn disagree with the back edges bound to it`,
        });
        continue;
      }
      validLoops[key] = rawLoop as unknown as LoopIR;
    }
  }
  return validLoops;
};

export const checkExhaustedEdges = (
  shapedEdges: ReadonlyArray<EdgeIR>,
  validLoops: Readonly<Record<string, LoopIR>>,
  add: Report,
): void => {
  const backEdgeKeys = new Set(
    shapedEdges
      .filter((edge) => edge.isBackEdge && typeof edge.loopId === "string")
      .map((edge) => JSON.stringify([edge.loopId, edge.fromNodeId, edge.fromPort])),
  );
  for (const edge of shapedEdges) {
    if (edge.onExhausted !== true) continue;
    const loopId: unknown = edge.loopId;
    const loop =
      typeof loopId === "string" && Object.hasOwn(validLoops, loopId)
        ? validLoops[loopId]
        : undefined;
    if (
      loop === undefined ||
      edge.isBackEdge ||
      !loop.nodeIds.includes(edge.fromNodeId) ||
      loop.onExhaustedEntryNodeIds?.includes(edge.toNodeId) !== true ||
      !backEdgeKeys.has(JSON.stringify([loopId, edge.fromNodeId, edge.fromPort]))
    ) {
      add({
        code: "MALFORMED_GRAPH_IR",
        message: `onExhausted edge '${edge.id}' does not stand beside a back edge of its loop, leaving it for its onExhausted entry`,
        edgeId: edge.id,
      });
    }
  }
};

export const readPars = (ir: GraphIR, hasNode: HasNode, add: Report): Record<string, ParIR> => {
  const validPars: Record<string, ParIR> = Object.create(null);
  if (!isPlainObject(ir.pars)) {
    add({ code: "MALFORMED_GRAPH_IR", message: "GraphIR.pars must be an object" });
  } else {
    for (const [key, rawPar] of Object.entries(ir.pars)) {
      if (
        !isPlainObject(rawPar) ||
        rawPar.id !== key ||
        (rawPar.join !== "all" &&
          rawPar.join !== "allSettled" &&
          rawPar.join !== "unopposed" &&
          rawPar.join !== "any" &&
          rawPar.join !== "quorum") ||
        !Array.isArray(rawPar.branches) ||
        rawPar.branches.length === 0
      ) {
        add({ code: "MALFORMED_GRAPH_IR", message: `par '${key}' has malformed structure` });
        continue;
      }
      const nonShadowCount = rawPar.branches.filter(
        (b) => isPlainObject(b) && b.shadow === false,
      ).length;
      const branchNames = rawPar.branches.map((br) => (isPlainObject(br) ? br.name : undefined));
      const branchesOk =
        new Set(branchNames).size === branchNames.length &&
        rawPar.branches.every(
          (br) =>
            isPlainObject(br) &&
            typeof br.name === "string" &&
            typeof br.shadow === "boolean" &&
            isNodeRefs(br.entryNodeIds, hasNode, true) &&
            isNodeRefs(br.exitNodeIds, hasNode, false) &&
            isNodeRefs(br.nodeIds, hasNode, true),
        );
      const quorumOk =
        rawPar.join === "quorum"
          ? isPosInt(rawPar.quorum) && rawPar.quorum <= nonShadowCount
          : rawPar.quorum === undefined;
      if (
        !isNodeRefs(rawPar.entryNodeIds, hasNode, true) ||
        !branchesOk ||
        (rawPar.maxConcurrent !== undefined && !isPosInt(rawPar.maxConcurrent)) ||
        !quorumOk
      ) {
        add({
          code: "MALFORMED_GRAPH_IR",
          message: `par '${key}' has invalid branches, references, or options`,
        });
        continue;
      }
      validPars[key] = rawPar as unknown as ParIR;
    }
  }
  return validPars;
};

export const readMaps = (ir: GraphIR, hasNode: HasNode, add: Report): Record<string, MapIR> => {
  const validMaps: Record<string, MapIR> = Object.create(null);
  if (!isPlainObject(ir.maps)) {
    add({ code: "MALFORMED_GRAPH_IR", message: "GraphIR.maps must be an object" });
  } else {
    for (const [key, rawMap] of Object.entries(ir.maps)) {
      if (!isPlainObject(rawMap) || rawMap.id !== key) {
        add({ code: "MALFORMED_GRAPH_IR", message: `map '${key}' has malformed structure` });
        continue;
      }
      if (
        !isNonEmptyStr(rawMap.sourceId) ||
        !isNonEmptyStr(rawMap.keySelectorId) ||
        !isPosInt(rawMap.maxItems) ||
        (rawMap.maxConcurrent !== undefined && !isPosInt(rawMap.maxConcurrent)) ||
        !isNodeRefs(rawMap.entryNodeIds, hasNode, true) ||
        !isNodeRefs(rawMap.exitNodeIds, hasNode, false) ||
        !isNodeRefs(rawMap.nodeIds, hasNode, true)
      ) {
        add({
          code: "MALFORMED_GRAPH_IR",
          message: `map '${key}' has invalid references or options`,
        });
        continue;
      }
      validMaps[key] = rawMap as unknown as MapIR;
    }
  }
  return validMaps;
};

// JSON keeps "0" apart from 0 and never calls toString, so any parent value is safe to key.
export const containerKey = (kind: unknown, id: unknown): string => JSON.stringify([kind, id]);

/**
 * A parent link whose kind and id are text, checked before they are serialized into a key
 * (a deeply nested value would overflow JSON.stringify); byKey and the branch lookup judge
 * the rest.
 */
export const isContainerRef = (ref: unknown): ref is ContainerRef =>
  isPlainObject(ref) && typeof ref.kind === "string" && typeof ref.id === "string";

export const nestingOf = (
  validLoops: Readonly<Record<string, LoopIR>>,
  validPars: Readonly<Record<string, ParIR>>,
  validMaps: Readonly<Record<string, MapIR>>,
): Nesting => {
  const containers: ReadonlyArray<Container> = [
    ...Object.values(validLoops).map((c) => ({ kind: "loop", c, nodeIds: c.nodeIds })),
    ...Object.values(validPars).map((c) => ({
      kind: "par",
      c,
      nodeIds: c.branches.flatMap((b) => b.nodeIds),
    })),
    ...Object.values(validMaps).map((c) => ({ kind: "map", c, nodeIds: c.nodeIds })),
  ];
  const byKey = new Map(containers.map((x) => [containerKey(x.kind, x.c.id), x]));
  const parentMembers = (ref: ContainerRef): ReadonlyArray<string> | undefined => {
    const parent = byKey.get(containerKey(ref.kind, ref.id));
    if (parent === undefined) return undefined;
    return ref.kind === "par"
      ? (parent.c as ParIR).branches.find((b) => b.name === ref.branch)?.nodeIds
      : parent.nodeIds;
  };
  const ancestorsOf = (x: Container): ReadonlySet<string> => {
    const seen = new Set<string>();
    let ref: unknown = x.c.parent;
    while (isContainerRef(ref) && !seen.has(containerKey(ref.kind, ref.id))) {
      seen.add(containerKey(ref.kind, ref.id));
      ref = byKey.get(containerKey(ref.kind, ref.id))?.c.parent;
    }
    return seen;
  };
  return { containers, parentMembers, ancestorsOf };
};

export const checkNesting = (
  { containers, parentMembers, ancestorsOf }: Nesting,
  add: Report,
): void => {
  for (const x of containers) {
    const parent = x.c.parent;
    if (parent === undefined) continue;
    const members = isContainerRef(parent) ? parentMembers(parent) : undefined;
    if (
      members === undefined ||
      !x.nodeIds.every((id) => members.includes(id)) ||
      ancestorsOf(x).has(containerKey(x.kind, x.c.id))
    ) {
      add({
        code: "MALFORMED_GRAPH_IR",
        message: `${x.kind} '${x.c.id}' has a missing, cyclic, or non-enclosing parent`,
        nodeId: x.nodeIds[0],
      });
    }
  }
  containers.forEach((x, i) => {
    for (const y of containers.slice(i + 1)) {
      const shared = x.nodeIds.find((id) => y.nodeIds.includes(id));
      if (
        shared !== undefined &&
        !ancestorsOf(x).has(containerKey(y.kind, y.c.id)) &&
        !ancestorsOf(y).has(containerKey(x.kind, x.c.id))
      ) {
        add({
          code: "MALFORMED_GRAPH_IR",
          message: `${x.kind} '${x.c.id}' and ${y.kind} '${y.c.id}' share nodes but neither encloses the other`,
          nodeId: shared,
        });
      }
    }
  });
};
