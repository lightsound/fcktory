import { Graph, Option, Schema } from "effect";
import { FailureKind } from "../schema/event.ts";
import { checkSpecTable } from "./check-specs.ts";
import { freshChecks, isCouncil, needsEveryBranch } from "./fresh-checks.ts";
import { guaranteedChecks } from "./guaranteed-checks.ts";
import { reviewPairs } from "./independence.ts";
import { portSchemaError } from "./port-schema.ts";
import { isAdvancingPort, portsOfNode } from "./ports.ts";
import { answersAsVerifier, verifierOf } from "./verify.ts";
import type {
  Cast,
  CliKind,
  ContainerRef,
  DoctorDiagnostic,
  EdgeIR,
  GraphIR,
  LoopIR,
  MapIR,
  NodeIR,
  ParIR,
  RepoPolicy,
  RoleBinding,
  Vendor,
} from "./types.ts";

const VENDOR_CLI: Readonly<Record<Vendor, CliKind>> = {
  anthropic: "claude",
  openai: "codex",
  google: "agy",
  cognition: "devin",
};

const VALID_SCHEMA_TYPES = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);

const REF_ALLOWED_KEYS = new Set([
  "$ref",
  "description",
  "title",
  "default",
  "examples",
  "$comment",
  "deprecated",
  "readOnly",
  "writeOnly",
  "$defs",
  "definitions",
  "$schema",
  "$id",
  "$anchor",
]);

/** Gate ports that send work back: legal only as an outer loop's back edges (blueprint invariant 2). */
const REWORK_PORTS = new Set(["pushback", "amend"]);

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  const proto =
    typeof value === "object" && value !== null ? Object.getPrototypeOf(value) : undefined;
  return proto === Object.prototype || proto === null;
};

const isStringArray = (value: unknown): value is ReadonlyArray<string> =>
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

const lookupRefTarget = (
  ref: string,
  root: Record<string, unknown>,
): { readonly target?: unknown; readonly error?: string } => {
  for (const [prefix, key] of [
    ["#/$defs/", "$defs"],
    ["#/definitions/", "definitions"],
  ] as const) {
    if (!ref.startsWith(prefix)) continue;
    const name = ref.slice(prefix.length);
    const defs = root[key];
    if (name.length > 0 && isPlainObject(defs) && Object.hasOwn(defs, name)) {
      return { target: defs[name] };
    }
    return { error: "unresolved $ref" };
  }
  return { error: "unresolved $ref" };
};

const checkDirectRefCycle = (
  startRef: string,
  root: Record<string, unknown>,
): string | undefined => {
  const visited = new Set<string>();
  let curRef: string | undefined = startRef;
  while (curRef !== undefined) {
    if (curRef === "#") return undefined;
    if (visited.has(curRef)) return "unconditional $ref cycle";
    visited.add(curRef);
    const resolved = lookupRefTarget(curRef, root);
    if (resolved.error !== undefined) return resolved.error;
    const nextRef = (resolved.target as { readonly $ref?: unknown } | null | undefined)?.$ref;
    curRef = typeof nextRef === "string" ? nextRef : undefined;
  }
  return undefined;
};

const checkStrictType = (typeVal: unknown): string | undefined => {
  if (typeof typeVal === "string") {
    return VALID_SCHEMA_TYPES.has(typeVal) ? undefined : `invalid schema type '${typeVal}'`;
  }
  if (Array.isArray(typeVal)) {
    if (typeVal.length === 0) return "type array must not be empty";
    if (!typeVal.every((t) => VALID_SCHEMA_TYPES.has(t as string))) {
      return "type array must contain valid JSON Schema types";
    }
    if (new Set(typeVal).size !== typeVal.length) {
      return "type array must not contain duplicates";
    }
    return undefined;
  }
  return "type must be a string or array of strings";
};

const checkStrictSubschema = (
  node: unknown,
  root: Record<string, unknown>,
  isRoot: boolean,
): string | undefined => {
  if (!isPlainObject(node)) return "schema must be an object";
  if (isRoot && node.type !== "object") return "root schema must have type: 'object'";
  if (node.patternProperties !== undefined) {
    return "patternProperties is not allowed in strict mode";
  }
  if (node.type !== undefined && node.anyOf !== undefined) {
    return "type and anyOf cannot be combined in strict mode";
  }
  if (node.oneOf !== undefined) return "oneOf is not allowed in strict mode";
  if (node.allOf !== undefined) return "allOf is not allowed in strict mode";
  if (node.not !== undefined) return "not is not allowed in strict mode";

  for (const key of ["$defs", "definitions"] as const) {
    const map = node[key];
    if (map === undefined) continue;
    if (!isPlainObject(map)) return `${key} must be an object`;
    for (const name of Object.keys(map).toSorted()) {
      const err = checkStrictSubschema(map[name], root, false);
      if (err !== undefined) return err;
    }
  }

  for (const key of ["anyOf", "prefixItems"] as const) {
    const list = node[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) return `${key} must be an array`;
    if (list.length === 0) return `${key} must not be empty`;
    for (const child of list) {
      const err = checkStrictSubschema(child, root, false);
      if (err !== undefined) return err;
    }
  }

  if (node.type !== undefined) {
    const typeErr = checkStrictType(node.type);
    if (typeErr !== undefined) return typeErr;
  }

  if (node.$ref !== undefined) {
    if (typeof node.$ref !== "string") return "unresolved $ref";
    for (const key of Object.keys(node).toSorted()) {
      if (!REF_ALLOWED_KEYS.has(key)) {
        return `$ref cannot coexist with sibling validation keyword '${key}'`;
      }
    }
    return checkDirectRefCycle(node.$ref, root);
  }

  const hasSpecifier =
    node.type !== undefined ||
    node.anyOf !== undefined ||
    Object.hasOwn(node, "enum") ||
    Object.hasOwn(node, "const");
  if (!hasSpecifier) {
    return "subschema must define type, anyOf, $ref, enum, or const";
  }

  if (Object.hasOwn(node, "enum")) {
    if (!Array.isArray(node.enum) || node.enum.length === 0) {
      return "enum must be a non-empty array";
    }
  }

  const isObjectSchema =
    node.type === "object" ||
    (Array.isArray(node.type) && node.type.includes("object")) ||
    node.properties !== undefined;
  if (isObjectSchema) {
    if (node.additionalProperties !== false) {
      return "object schema must set additionalProperties: false";
    }
    if (!isPlainObject(node.properties)) {
      return "properties must be an object";
    }
    if (node.required === undefined) return "object schema must define required";
    if (!isStringArray(node.required)) {
      return "required must be an array of strings";
    }
    const reqList = node.required;
    if (new Set(reqList).size !== reqList.length) {
      return "required must not contain duplicates";
    }
    const required = new Set(reqList);
    for (const propKey of Object.keys(node.properties).toSorted()) {
      const propSchema = node.properties[propKey];
      if (!required.has(propKey)) {
        return `property '${propKey}' must be listed in required`;
      }
      const err = checkStrictSubschema(propSchema, root, false);
      if (err !== undefined) return err;
    }
    for (const reqKey of reqList) {
      if (!Object.hasOwn(node.properties, reqKey)) {
        return `required key '${reqKey}' is not defined in properties`;
      }
    }
  } else if (node.additionalProperties !== undefined) {
    return "additionalProperties is only allowed on object schemas";
  }

  const isArraySchema =
    node.type === "array" ||
    (Array.isArray(node.type) && node.type.includes("array")) ||
    node.items !== undefined;
  if (isArraySchema) {
    if (node.items === undefined && node.prefixItems === undefined) {
      return "array schema must define items or prefixItems";
    }
    if (node.items !== undefined) {
      return checkStrictSubschema(node.items, root, false);
    }
  }

  return undefined;
};

/** Validates whether a JSON Schema satisfies OpenAI strict structured output rules. */
export const isStrictJsonSchema = (schema: unknown): string | undefined =>
  isPlainObject(schema) ? checkStrictSubschema(schema, schema, true) : "schema must be an object";

const flattenBindings = (
  binding?: RoleBinding,
  visited: Set<RoleBinding> = new Set(),
): ReadonlyArray<RoleBinding> => {
  if (!isPlainObject(binding) || visited.has(binding as unknown as RoleBinding)) return [];
  visited.add(binding);
  return [binding, ...flattenBindings(binding.fallback, visited)];
};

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

/** Takes one finding; `doctor` keeps them in the order they are given. */
type Report = (diag: Omit<DoctorDiagnostic, "severity">) => void;

type HasNode = (id: unknown) => id is string;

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
interface Shaped extends Nesting {
  readonly validNodes: Readonly<Record<string, NodeIR>>;
  readonly validEntryNodeIds: ReadonlyArray<string>;
  readonly validEdges: ReadonlyArray<EdgeIR>;
  readonly validLoops: Readonly<Record<string, LoopIR>>;
  readonly validPars: Readonly<Record<string, ParIR>>;
  readonly validMaps: Readonly<Record<string, MapIR>>;
}

const readNodes = (ir: GraphIR, add: Report): Record<string, NodeIR> => {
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

const readEntries = (ir: GraphIR, hasNode: HasNode, add: Report): Array<string> => {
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
const readEdges = (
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

const checkMixedPorts = (validEdges: ReadonlyArray<EdgeIR>, add: Report): void => {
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

const readLoops = (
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

const checkExhaustedEdges = (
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

const readPars = (ir: GraphIR, hasNode: HasNode, add: Report): Record<string, ParIR> => {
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

const readMaps = (ir: GraphIR, hasNode: HasNode, add: Report): Record<string, MapIR> => {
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
const containerKey = (kind: unknown, id: unknown): string => JSON.stringify([kind, id]);

/**
 * A parent link whose kind and id are text, checked before they are serialized into a key
 * (a deeply nested value would overflow JSON.stringify); byKey and the branch lookup judge
 * the rest.
 */
const isContainerRef = (ref: unknown): ref is ContainerRef =>
  isPlainObject(ref) && typeof ref.kind === "string" && typeof ref.id === "string";

const nestingOf = (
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

const checkNesting = ({ containers, parentMembers, ancestorsOf }: Nesting, add: Report): void => {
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

/** The graph of the edges that go on (no back edge), and where each node is in it. */
interface Forward {
  readonly nodeIndices: ReadonlyMap<string, Graph.NodeIndex>;
  readonly forwardGraph: Graph.DirectedGraph<string, EdgeIR>;
}

const forwardOf = (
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

const checkLoopBudgets = (validLoops: Readonly<Record<string, LoopIR>>, add: Report): void => {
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
const bindBackEdges = ({ validEdges, validLoops }: Shaped, add: Report): Array<EdgeIR> => {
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
const checkCycles = ({ nodeIndices, forwardGraph }: Forward, add: Report): ReadonlySet<string> => {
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

const checkReachable = (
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

const checkEdgePorts = ({ validNodes, validEdges }: Shaped, add: Report): void => {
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

const checkRetriesAndTools = ({ validNodes, validEdges }: Shaped, add: Report): void => {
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

/** The nodes of every shadow branch. */
const shadowedNodes = (validPars: Readonly<Record<string, ParIR>>): ReadonlySet<string> =>
  new Set(
    Object.values(validPars).flatMap((p) => p.branches.flatMap((b) => (b.shadow ? b.nodeIds : []))),
  );

/** What the checks before this one found, for the ships to be judged by. */
interface ShipFacts {
  readonly reachable: ReadonlySet<string>;
  readonly held: ReadonlySet<string>;
  readonly shadowed: ReadonlySet<string>;
  readonly duplicateEdgeIds: boolean;
}

const checkShipChecks = (
  {
    validNodes,
    validEdges,
    validEntryNodeIds,
    validPars,
    validMaps,
    containers,
    ancestorsOf,
  }: Shaped,
  { reachable, held, shadowed, duplicateEdgeIds }: ShipFacts,
  add: Report,
): void => {
  const guaranteedIn = guaranteedChecks(
    validNodes,
    validEdges.filter((e) => reachable.has(e.fromNodeId) && reachable.has(e.toNodeId)),
    validEntryNodeIds,
    Object.values(validPars),
    () => true,
  );

  const toolCheckIds = new Set(
    Object.values(validNodes)
      .filter((n): n is Extract<NodeIR, { readonly kind: "tool" }> => n.kind === "tool")
      .map((n) => n.checkId),
  );
  // M4-1a-F1: a concurrent any or quorum join may end before a branch's check has passed, and
  // so may a concurrent all-join that failed, which an any, a quorum or a council around it
  // takes. Such a raced check vouches for nothing, and a ship it leads to needs the check to
  // have passed on the last main-line tree without it.
  const raced = new Set(
    containers.flatMap((x) => {
      if (x.kind !== "par") return [];
      const par = x.c as ParIR;
      const taken = Object.values(validPars).some(
        (p) => !needsEveryBranch(p) && ancestorsOf(x).has(containerKey("par", p.id)),
      );
      const early = needsEveryBranch(par) ? taken : !isCouncil(par);
      return early && par.maxConcurrent !== 1 ? x.nodeIds : [];
    }),
  );
  const racedTools = Object.values(validNodes).filter(
    (n) => n.kind === "tool" && raced.has(n.id) && !shadowed.has(n.id),
  );
  const fresh =
    racedTools.length === 0
      ? undefined
      : freshChecks(
          validNodes,
          validEdges,
          validEntryNodeIds,
          Object.values(validPars),
          Object.values(validMaps),
          (id) => !raced.has(id) && !shadowed.has(id),
        );
  /**
   * Whether a raced run of `checkId` may come before `shipId`: along any edges, or in another
   * branch or item of a par or map on the way.
   */
  const racedBefore = (shipId: string, checkId: string): boolean => {
    const before = new Set([shipId]);
    for (const id of before) {
      for (const e of validEdges) if (e.toNodeId === id) before.add(e.fromNodeId);
      for (const x of containers) {
        if (x.kind !== "loop" && x.nodeIds.includes(id)) for (const n of x.nodeIds) before.add(n);
      }
    }
    return racedTools.some((t) => t.kind === "tool" && t.checkId === checkId && before.has(t.id));
  };

  for (const node of Object.values(validNodes)) {
    if (node.kind !== "ship" || duplicateEdgeIds) continue;
    // A ship on or after an illegal cycle (reachable or not) has no dominance order: judge it
    // as unreachable ships are (the check must exist), so the answer does not depend on edge
    // order.
    const isReachableShip = reachable.has(node.id) && !held.has(node.id);
    const guaranteed = guaranteedIn.get(node.id) ?? new Set<string>();
    for (const checkId of node.requiredChecks) {
      const satisfied = isReachableShip ? guaranteed.has(checkId) : toolCheckIds.has(checkId);
      if (!satisfied) {
        add({
          code: "UNKNOWN_REQUIRED_CHECK",
          message: `ship '${node.id}' requires checkId '${checkId}' which is not guaranteed before reaching it`,
          nodeId: node.id,
          checkId,
        });
      } else if (fresh?.get(node.id)!.has(checkId) === false && racedBefore(node.id, checkId)) {
        add({
          code: "ORDER_DEPENDENT_CHECK",
          message: `ship '${node.id}' requires checkId '${checkId}', whose run in a concurrent join may be cut off: run it again after the join and the last write, before any isolated write`,
          nodeId: node.id,
          checkId,
        });
      }
    }
  }
};

/** The edges out of each port that go on, keyed by node and port; an onExhausted edge is none. */
const portEdgesOf = (validEdges: ReadonlyArray<EdgeIR>): ReadonlyMap<string, Array<EdgeIR>> => {
  const portEdges = new Map<string, Array<EdgeIR>>();
  for (const edge of validEdges) {
    if (edge.onExhausted === true) continue;
    const key = JSON.stringify([edge.fromNodeId, edge.fromPort]);
    portEdges.set(key, [...(portEdges.get(key) ?? []), edge]);
  }
  return portEdges;
};

// D5: a join or a map leaves by exits of one kind (advancing or not) to one place, or its
// members' order would choose the way on.
const checkJoinExits = (
  { validNodes, containers, ancestorsOf }: Shaped,
  portEdges: ReadonlyMap<string, ReadonlyArray<EdgeIR>>,
  add: Report,
): void => {
  for (const x of containers) {
    if (x.kind === "loop") continue;
    const enclosing = ancestorsOf(x);
    const self = containerKey(x.kind, x.c.id);
    // Audit B2: an edge to a shadow below this container is no way on inside it.
    const observing = new Set(
      containers.flatMap((y) =>
        y.kind === "par" && ancestorsOf(y).has(self)
          ? (y.c as ParIR).branches.flatMap((b) => (b.shadow ? b.nodeIds : []))
          : [],
      ),
    );
    const members =
      x.kind === "par" ? (x.c as ParIR).branches.filter((b) => !b.shadow) : [x.c as MapIR];
    const firstWins =
      x.kind === "par" && ((x.c as ParIR).join === "any" || (x.c as ParIR).join === "quorum");
    for (const advancing of [true, false]) {
      const places = new Set<string>();
      const from: Array<string> = [];
      for (const member of members) {
        for (const nodeId of new Set(member.nodeIds)) {
          for (const port of portsOfNode(validNodes[nodeId]!)) {
            if (isAdvancingPort(port) !== advancing) continue;
            const edges = portEdges.get(JSON.stringify([nodeId, port])) ?? [];
            const out = edges.flatMap((e) =>
              e.isBackEdge
                ? typeof e.loopId === "string" && enclosing.has(containerKey("loop", e.loopId))
                  ? [JSON.stringify(["loop", e.loopId])]
                  : []
                : member.nodeIds.includes(e.toNodeId)
                  ? []
                  : [e.toNodeId],
            );
            // An any or quorum join may pass on one branch alone, so an exit that goes nowhere
            // is a place of its own there; every other join has all its exits to go by.
            const nowhere =
              firstWins &&
              advancing &&
              edges.every((e) => observing.has(e.toNodeId)) &&
              member.exitNodeIds.includes(nodeId);
            if (out.length === 0 && !nowhere) continue;
            places.add(JSON.stringify(out.toSorted()));
            from.push(nodeId);
          }
        }
      }
      if (places.size > 1) {
        add({
          code: "AMBIGUOUS_JOIN_EXIT",
          message: `${x.kind} '${x.c.id}' has ${advancing ? "advancing" : "failing"} exits to different places`,
          nodeId: from.toSorted()[0]!,
        });
      }
    }
  }
};

// M4-4b: an unopposed join goes on by a review and by no "no" hidden (§3-5 rule 8). So each of
// its main branches ends as its last review does: no map or other join in it may end on a stop
// or a quota before a no, or on no item at all, and nothing but a review leads on out of it.
const checkUnopposedJoins = (
  { validNodes, validEdges, containers, parentMembers, ancestorsOf }: Shaped,
  portEdges: ReadonlyMap<string, ReadonlyArray<EdgeIR>>,
  add: Report,
): void => {
  for (const x of containers) {
    if (x.kind !== "par" || (x.c as ParIR).join !== "unopposed") continue;
    const par = x.c as ParIR;
    const self = containerKey("par", par.id);
    const refuse = (nodeId: string | undefined, why: string) =>
      add({
        code: "INVALID_COUNCIL_BRANCH",
        message: `unopposed par '${par.id}' ${why}`,
        nodeId,
      });
    const inside = containers.filter((y) => ancestorsOf(y).has(self));
    const observing = new Set(
      [x, ...inside].flatMap((y) =>
        y.kind === "par" ? (y.c as ParIR).branches.flatMap((b) => (b.shadow ? b.nodeIds : [])) : [],
      ),
    );
    if (par.branches.every((b) => b.shadow)) refuse(par.entryNodeIds[0], "has shadows alone");
    for (const y of inside) {
      if (y.kind === "loop" || (y.kind === "par" && (y.c as ParIR).join === "unopposed")) continue;
      // A par of shadows alone, behind a step of the main line, is in the main line too.
      const at = y.c.parent;
      const holder = isContainerRef(at) ? (parentMembers(at) ?? []) : [];
      if (holder.every((id) => observing.has(id))) continue;
      refuse(y.nodeIds[0], `holds ${y.kind} '${y.c.id}', which may hide a rejection`);
    }
    const reviews = Object.keys(validNodes).filter((id) => {
      const node = validNodes[id]!;
      return !observing.has(id) && node.kind === "ai" && node.station === "council_room";
    });
    for (const { nodeIds } of par.branches) {
      for (const nodeId of nodeIds) {
        if (observing.has(nodeId)) continue;
        const isReview = reviews.includes(nodeId);
        for (const port of portsOfNode(validNodes[nodeId]!)) {
          // The loops of the branch it goes round, and whether it goes on in the branch at all.
          const edges = portEdges.get(JSON.stringify([nodeId, port])) ?? [];
          const rounds = inside.filter(
            (y) => y.kind === "loop" && edges.some((e) => e.isBackEdge && e.loopId === y.c.id),
          );
          const stays =
            rounds.length > 0 || edges.some((e) => !e.isBackEdge && nodeIds.includes(e.toNodeId));
          if (isAdvancingPort(port)) {
            if (!stays && !isReview) refuse(nodeId, `may go on by '${nodeId}', which is no review`);
          } else if (stays && isReview) {
            refuse(nodeId, `may go on in its branch after '${nodeId}' says no by '${port}'`);
            continue;
          }
          // Going round before any review has answered hides nothing: all of them are still ahead.
          if (rounds.length === 0) continue;
          const ahead = new Set<string>();
          const todo = [nodeId];
          for (const from of todo) {
            for (const e of validEdges) {
              if (e.isBackEdge || e.fromNodeId !== from || ahead.has(e.toNodeId)) continue;
              ahead.add(e.toNodeId);
              todo.push(e.toNodeId);
            }
          }
          if (rounds.some((y) => reviews.some((r) => y.nodeIds.includes(r) && !ahead.has(r)))) {
            refuse(nodeId, `may go back from '${nodeId}' over a review that has answered`);
          }
        }
      }
    }
  }
};

// M4-4b-4: a verifier is passed over when it fails, so no other AI may be taken for one, and in
// a par or a map, where that would be a voice or an item that passed, there is none.
const checkVerifiers = ({ validNodes, containers }: Shaped, add: Report): void => {
  const joinedIn = new Set(containers.flatMap((x) => (x.kind === "loop" ? [] : x.nodeIds)));
  for (const [nodeId, node] of Object.entries(validNodes)) {
    if (!answersAsVerifier(node)) continue;
    if (verifierOf(node) === undefined)
      add({
        code: "INVALID_VERIFIER",
        message: `AI '${nodeId}' answers in the form of a verifier, but is none: that is one readonly step of the council_room with the port checked or rechecked alone`,
        nodeId,
      });
    else if (joinedIn.has(nodeId))
      add({
        code: "INVALID_VERIFIER",
        message: `verifier '${nodeId}' cannot run inside a par, a map or a shadow`,
        nodeId,
      });
  }
};

// D6: a shadow only observes, so it holds no Gate and no ship, at any depth, serial or not.
const checkShadowEffects = (
  validNodes: Readonly<Record<string, NodeIR>>,
  shadowed: ReadonlySet<string>,
  add: Report,
): void => {
  for (const nodeId of [...shadowed].toSorted()) {
    const { kind } = validNodes[nodeId]!;
    if (kind === "gate" || kind === "ship") {
      add({
        code: "SHADOW_SIDE_EFFECT_FORBIDDEN",
        message: `${kind} '${nodeId}' cannot run inside a shadow branch`,
        nodeId,
      });
    }
  }
};

// One approval lets one ship out, and a run that shipped does not fail at a join. So a ship
// stands after the joins (a serial map would ship each item, a serial par could fail once
// its ship is out), and once a ship went out only a Gate leads to the next. A Gate in a par
// or map is no such Gate: an empty map or an absorbed failure passes it by.
const checkShipOrder = (
  { validNodes, validEdges, containers }: Shaped,
  { held, shadowed }: ShipFacts,
  add: Report,
): void => {
  const joined = new Set(containers.flatMap((x) => (x.kind === "loop" ? [] : x.nodeIds)));
  const afterShip = new Set<string>();
  const walk = validEdges.filter(
    (e) => validNodes[e.fromNodeId]!.kind === "ship" && e.fromPort === "shipped",
  );
  for (const { toNodeId } of walk) {
    if (afterShip.has(toNodeId)) continue;
    afterShip.add(toNodeId);
    if (validNodes[toNodeId]!.kind === "gate" && !joined.has(toNodeId)) continue;
    walk.push(...validEdges.filter((e) => e.fromNodeId === toNodeId));
  }
  for (const nodeId of Object.keys(validNodes).toSorted()) {
    if (validNodes[nodeId]!.kind !== "ship" || shadowed.has(nodeId)) continue;
    if (joined.has(nodeId)) {
      add({
        code: "SHIP_BEFORE_JOIN_FORBIDDEN",
        message: `ship '${nodeId}' cannot run inside a par or map: place it after the join`,
        nodeId,
      });
    } else if (afterShip.has(nodeId) && !held.has(nodeId)) {
      // A ship on or after an illegal cycle is refused for the cycle.
      add({
        code: "REPEATED_SHIP_FORBIDDEN",
        message: `ship '${nodeId}' may follow a ship that went out with no Gate between them`,
        nodeId,
      });
    }
  }
};

const checkParConflicts = ({ validNodes, validPars }: Shaped, add: Report): void => {
  for (const par of Object.values(validPars)) {
    const writeBranches: Array<ReadonlyArray<string>> = [];
    const resourceBranches = new Map<string, Array<{ branch: string; nodeId: string }>>();
    const serialPar = par.maxConcurrent === 1;
    // D5: the branch that wins an any or quorum join would choose the main-line tree.
    const firstWins = par.join === "any" || par.join === "quorum";

    for (const branch of par.branches) {
      const branchWriteNodes: Array<string> = [];
      for (const nodeId of branch.nodeIds) {
        const node = validNodes[nodeId]!;
        if (node.kind === "ai" && node.workspace === "write_exclusive") {
          if (branch.shadow) {
            add({
              code: "SHADOW_WRITE_FORBIDDEN",
              message: `shadow branch '${branch.name}' cannot use write_exclusive workspace`,
              nodeId,
            });
          } else if (!serialPar || firstWins) {
            branchWriteNodes.push(nodeId);
          }
        }
        if (serialPar) continue;
        if (node.kind === "gate") {
          add({
            code: "CONCURRENT_GATE_FORBIDDEN",
            message: `human gate '${nodeId}' cannot run inside parallel branch '${branch.name}'`,
            nodeId,
          });
        }
        if (node.kind === "tool" && node.exclusiveResources !== undefined) {
          for (const res of node.exclusiveResources) {
            const list = resourceBranches.get(res) ?? [];
            list.push({ branch: branch.name, nodeId });
            resourceBranches.set(res, list);
          }
        }
      }
      if (branchWriteNodes.length > 0) writeBranches.push(branchWriteNodes);
    }

    if (writeBranches.length > (firstWins ? 0 : 1)) {
      for (const nodeId of writeBranches.flat()) {
        add({
          code: "PARALLEL_WRITE_CONFLICT",
          message: firstWins
            ? `'${par.join}' group '${par.id}' cannot use write_exclusive workspace`
            : `parallel group '${par.id}' shares write_exclusive workspace across branches`,
          nodeId,
        });
      }
    }
    for (const [res, usages] of resourceBranches) {
      const distinctBranches = new Set(usages.map((u) => u.branch));
      if (distinctBranches.size > 1) {
        for (const usage of usages) {
          add({
            code: "EXCLUSIVE_RESOURCE_CONFLICT",
            message: `parallel group '${par.id}' contends for exclusive resource '${res}'`,
            nodeId: usage.nodeId,
          });
        }
      }
    }
  }
};

const checkMapConflicts = ({ validNodes, validMaps }: Shaped, add: Report): void => {
  for (const map of Object.values(validMaps)) {
    if (map.maxConcurrent === 1) continue;
    for (const nodeId of map.nodeIds) {
      const node = validNodes[nodeId]!;
      if (node.kind === "gate") {
        add({
          code: "CONCURRENT_GATE_FORBIDDEN",
          message: `human gate '${nodeId}' cannot run inside concurrent map '${map.id}'`,
          nodeId,
        });
      }
      if (node.kind === "ai" && node.workspace === "write_exclusive") {
        add({
          code: "PARALLEL_WRITE_CONFLICT",
          message: `concurrent map '${map.id}' cannot use write_exclusive workspace`,
          nodeId,
        });
      }
      if (node.kind === "tool" && (node.exclusiveResources?.length ?? 0) > 0) {
        add({
          code: "EXCLUSIVE_RESOURCE_CONFLICT",
          message: `concurrent map '${map.id}' cannot contend on exclusiveResources`,
          nodeId,
        });
      }
    }
  }
};

const checkCast = (
  safeCast: Readonly<Record<string, RoleBinding>>,
  safePolicy: RepoPolicy,
  add: Report,
): void => {
  const subAccountsByVendor = new Map<Vendor, Set<string>>();
  const disallowed = new Set<Vendor>(
    Array.isArray(safePolicy.disallowVendors) ? safePolicy.disallowVendors : undefined,
  );

  for (const [role, rootBinding] of Object.entries(safeCast)) {
    for (const binding of flattenBindings(rootBinding)) {
      if (VENDOR_CLI[binding.vendor] !== binding.cli) {
        add({
          code: "VENDOR_CLI_MISMATCH",
          message: `role '${role}' pairs vendor '${binding.vendor}' with cli '${binding.cli}'`,
        });
      }
      if (binding.authProfile === "subscription") {
        const accounts = subAccountsByVendor.get(binding.vendor) ?? new Set<string>();
        accounts.add(binding.accountId);
        subAccountsByVendor.set(binding.vendor, accounts);
        if (safePolicy.visibility === "public" && safePolicy.startedBy !== "owner") {
          add({
            code: "PUBLIC_REPO_SUBSCRIPTION_FORBIDDEN",
            message: `role '${role}' uses subscription authProfile on a public repo; if you, its owner, start this run yourself on your own machine, say so with policy.startedBy "owner"`,
          });
        }
      }
      if (safePolicy.requireZdr === true && binding.zdrVerified !== true) {
        add({
          code: "ZDR_REQUIRED",
          message: `role '${role}' (${binding.vendor}) lacks zdrVerified: true`,
        });
      }
      if (disallowed.has(binding.vendor)) {
        add({
          code: "DISALLOWED_VENDOR",
          message: `role '${role}' uses disallowed vendor '${binding.vendor}'`,
        });
      }
    }
  }

  for (const [vendor, accounts] of subAccountsByVendor) {
    if (accounts.size > 1) {
      add({
        code: "MULTIPLE_SUBSCRIPTION_ACCOUNTS",
        message: `vendor '${vendor}' has ${accounts.size} subscription accounts (1 vendor = 1 account)`,
      });
    }
  }
};

/** Every AI has a role in the cast, and no review shares a vendor with what it reviews. */
const checkReviewers = (
  { validNodes, validEdges, validLoops, validPars, validMaps }: Shaped,
  validBackEdges: ReadonlyArray<EdgeIR>,
  safeCast: Readonly<Record<string, RoleBinding>>,
  safePolicy: RepoPolicy,
  add: Report,
): void => {
  const aiNodes = Object.values(validNodes).filter(
    (n): n is Extract<NodeIR, { readonly kind: "ai" }> => n.kind === "ai",
  );
  for (const node of aiNodes) {
    if (!Object.hasOwn(safeCast, node.role)) {
      add({
        code: "UNBOUND_ROLE",
        message: `ai node '${node.id}' references unbound role '${node.role}'`,
        nodeId: node.id,
      });
    }
  }

  // Only the exact word loosens it: anything else asks for another vendor (m4-quota-switch.md §4).
  if (safePolicy.reviewIndependence !== "context") {
    const usable = validEdges.filter((e) => !e.isBackEdge || validBackEdges.includes(e));
    const around = {
      loops: Object.values(validLoops),
      pars: Object.values(validPars),
      maps: Object.values(validMaps),
    };
    for (const { producer, reviewer, inTurn, leftBy } of reviewPairs(aiNodes, usable, around)) {
      const makers = new Set(flattenBindings(safeCast[producer.role]).map((b) => b.vendor));
      const overlap = flattenBindings(safeCast[reviewer.role]).find((b) => makers.has(b.vendor));
      if (overlap !== undefined) {
        const maker = `'${producer.id}' (${producer.role})`;
        const council = `${reviewer.station === "council_room" ? "council" : "review"} '${reviewer.id}' (${reviewer.role})`;
        const part = (kind: "par" | "map") => (kind === "par" ? "branch" : "item");
        const how =
          inTurn !== undefined
            ? `${council} runs after ${maker} in ${inTurn.kind} '${inTurn.id}' (maxConcurrent 1: a later ${part(inTurn.kind)} reviews the files earlier ones wrote), and they `
            : leftBy !== undefined
              ? `${council} runs once ${leftBy.kind} '${leftBy.id}' is left by ${leftBy.kind === "par" ? "a" : "an"} ${part(leftBy.kind)} beside ${maker} and ${producer.workspace === "write_exclusive" ? "reviews the files it wrote" : "reads the answer it submitted"}, and they `
              : `upstream ${maker} and ${council} `;
        add({
          code: "VENDOR_INDEPENDENCE_VIOLATION",
          message: `${how}share vendor '${overlap.vendor}'`,
          nodeId: reviewer.id,
        });
      }
    }
  }
};

const checkNodeFields = (validNodes: Readonly<Record<string, NodeIR>>, add: Report): void => {
  for (const node of Object.values(validNodes)) {
    const raw = node as unknown as Record<string, unknown>;
    if (raw.secrets !== undefined) {
      add({
        code: "FORBIDDEN_NODE_FIELD",
        message: `node '${node.id}' must not contain secrets`,
        nodeId: node.id,
      });
    }
    if (node.kind !== "ship" && raw.capabilities !== undefined) {
      add({
        code: "FORBIDDEN_NODE_FIELD",
        message: `non-ship node '${node.id}' must not contain capabilities`,
        nodeId: node.id,
      });
    }
    if (
      raw.showsChange !== undefined &&
      (node.kind !== "ai" || node.workspace !== "readonly" || raw.showsChange !== true)
    ) {
      add({
        code: "INVALID_SHOWS_CHANGE",
        message: `node '${node.id}' may set showsChange: true only on a readonly ai node`,
        nodeId: node.id,
      });
    }
    if (raw.webSearch !== undefined && (node.kind !== "ai" || raw.webSearch !== true)) {
      add({
        code: "INVALID_WEB_SEARCH",
        message: `node '${node.id}' may set webSearch: true only on an ai node`,
        nodeId: node.id,
      });
    }
    if (node.kind === "ai") {
      const inputErr = isStrictJsonSchema(node.inputJsonSchema);
      if (inputErr !== undefined) {
        add({
          code: "STRICT_SCHEMA_INCOMPATIBLE",
          message: `node '${node.id}' inputJsonSchema is not OpenAI strict compatible: ${inputErr}`,
          nodeId: node.id,
        });
      }
    }
    if (node.kind !== "tool") {
      for (const port of portsOfNode(node)) {
        const schema: unknown = (node.portJsonSchemas as Readonly<Record<string, unknown>>)[port];
        const portErr = isStrictJsonSchema(schema);
        if (portErr !== undefined) {
          add({
            code: "STRICT_SCHEMA_INCOMPATIBLE",
            message: `node '${node.id}' port '${port}' schema is not OpenAI strict compatible: ${portErr}`,
            nodeId: node.id,
            port,
          });
          continue;
        }
        const compileErr = portSchemaError(schema);
        if (compileErr !== undefined) {
          add({
            code: "STRICT_SCHEMA_INCOMPATIBLE",
            message: `node '${node.id}' port '${port}' schema cannot be compiled for submissions: ${compileErr}`,
            nodeId: node.id,
            port,
          });
        }
      }
    }
  }
};

/**
 * Statically validates a compiled `GraphIR` against `Cast` and `RepoPolicy`
 * using `effect/Graph` for cycle, reachability, check dominance, and
 * upstream-to-downstream vendor-independence checks.
 */
export const doctor = (
  ir: GraphIR,
  cast: Cast,
  policy: RepoPolicy,
): ReadonlyArray<DoctorDiagnostic> => {
  const diagnostics: Array<DoctorDiagnostic> = [];
  const add = (diag: Omit<DoctorDiagnostic, "severity">): void => {
    diagnostics.push({ severity: "error", ...diag });
  };

  if (!isPlainObject(ir)) {
    add({ code: "MALFORMED_GRAPH_IR", message: "GraphIR must be a plain object" });
    return diagnostics;
  }

  const validNodes = readNodes(ir, add);
  const hasNode: HasNode = (id): id is string =>
    typeof id === "string" && Object.hasOwn(validNodes, id);
  const validEntryNodeIds = readEntries(ir, hasNode, add);
  const { validEdges, shapedEdges, edgeIds, duplicateEdgeIds } = readEdges(ir, hasNode, add);
  checkMixedPorts(validEdges, add);
  const validLoops = readLoops(ir, hasNode, shapedEdges, edgeIds, add);
  checkExhaustedEdges(shapedEdges, validLoops, add);
  const validPars = readPars(ir, hasNode, add);
  const validMaps = readMaps(ir, hasNode, add);
  const shaped: Shaped = {
    validNodes,
    validEntryNodeIds,
    validEdges,
    validLoops,
    validPars,
    validMaps,
    ...nestingOf(validLoops, validPars, validMaps),
  };
  checkNesting(shaped, add);
  const forward = forwardOf(validNodes, validEdges);

  // 1. Loop budgets & illegal cycles
  checkLoopBudgets(validLoops, add);
  const validBackEdges = bindBackEdges(shaped, add);
  const held = checkCycles(forward, add);

  // 2. Reachability, ports, and ship requiredChecks dominance
  const reachable = checkReachable(shaped, forward, add);
  checkEdgePorts(shaped, add);
  checkRetriesAndTools(shaped, add);
  const ships: ShipFacts = {
    reachable,
    held,
    shadowed: shadowedNodes(validPars),
    duplicateEdgeIds,
  };
  checkShipChecks(shaped, ships, add);
  const portEdges = portEdgesOf(validEdges);
  checkJoinExits(shaped, portEdges, add);
  checkUnopposedJoins(shaped, portEdges, add);
  checkVerifiers(shaped, add);
  checkShadowEffects(validNodes, ships.shadowed, add);
  checkShipOrder(shaped, ships, add);

  // 3. Parallel write conflicts, shadow writes, exclusive resources, concurrent gates
  checkParConflicts(shaped, add);
  checkMapConflicts(shaped, add);

  // 4 & 5. Cast, ToS guardrails, and vendor independence (including back-edges)
  const safeCast: Record<string, RoleBinding> = isPlainObject(cast) ? cast : {};
  const safePolicy: RepoPolicy = isPlainObject(policy) ? policy : ({} as RepoPolicy);
  checkCast(safeCast, safePolicy, add);
  checkReviewers(shaped, validBackEdges, safeCast, safePolicy, add);

  // 6. Strict JSON Schema & forbidden node fields
  checkNodeFields(validNodes, add);

  return diagnostics;
};
