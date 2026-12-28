import { checkCast, checkReviewers } from "./doctor/cast.ts";
import {
  bindBackEdges,
  checkCycles,
  checkEdgePorts,
  checkLoopBudgets,
  checkReachable,
  checkRetriesAndTools,
  forwardOf,
} from "./doctor/flow.ts";
import {
  checkJoinExits,
  checkMapConflicts,
  checkParConflicts,
  checkUnopposedJoins,
  checkVerifiers,
  portEdgesOf,
} from "./doctor/joins.ts";
import { checkNodeFields } from "./doctor/node-fields.ts";
import {
  checkExhaustedEdges,
  checkMixedPorts,
  checkNesting,
  isPlainObject,
  nestingOf,
  readEdges,
  readEntries,
  readLoops,
  readMaps,
  readNodes,
  readPars,
  type HasNode,
  type Shaped,
} from "./doctor/shape.ts";
import {
  checkShadowEffects,
  checkShipChecks,
  checkShipOrder,
  shadowedNodes,
  type ShipFacts,
} from "./doctor/ships.ts";
import type { Cast, DoctorDiagnostic, GraphIR, RepoPolicy, RoleBinding } from "./types.ts";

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
