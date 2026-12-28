import { isAdvancingPort, portsOfNode } from "../ports.ts";
import type { EdgeIR, MapIR, ParIR } from "../types.ts";
import { answersAsVerifier, verifierOf } from "../verify.ts";
import { containerKey, isContainerRef, type Report, type Shaped } from "./shape.ts";

/** The edges out of each port that go on, keyed by node and port; an onExhausted edge is none. */
export const portEdgesOf = (
  validEdges: ReadonlyArray<EdgeIR>,
): ReadonlyMap<string, Array<EdgeIR>> => {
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
export const checkJoinExits = (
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
export const checkUnopposedJoins = (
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
export const checkVerifiers = ({ validNodes, containers }: Shaped, add: Report): void => {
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

export const checkParConflicts = ({ validNodes, validPars }: Shaped, add: Report): void => {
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

export const checkMapConflicts = ({ validNodes, validMaps }: Shaped, add: Report): void => {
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
