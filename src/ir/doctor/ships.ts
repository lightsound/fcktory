import { freshChecks, isCouncil, needsEveryBranch } from "../fresh-checks.ts";
import { guaranteedChecks } from "../guaranteed-checks.ts";
import type { NodeIR, ParIR } from "../types.ts";
import { containerKey, type Report, type Shaped } from "./shape.ts";

/** The nodes of every shadow branch. */
export const shadowedNodes = (validPars: Readonly<Record<string, ParIR>>): ReadonlySet<string> =>
  new Set(
    Object.values(validPars).flatMap((p) => p.branches.flatMap((b) => (b.shadow ? b.nodeIds : []))),
  );

/** What the checks before this one found, for the ships to be judged by. */
export interface ShipFacts {
  readonly reachable: ReadonlySet<string>;
  readonly held: ReadonlySet<string>;
  readonly shadowed: ReadonlySet<string>;
  readonly duplicateEdgeIds: boolean;
}

export const checkShipChecks = (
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

// D6: a shadow only observes, so it holds no Gate and no ship, at any depth, serial or not.
export const checkShadowEffects = (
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
export const checkShipOrder = (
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
