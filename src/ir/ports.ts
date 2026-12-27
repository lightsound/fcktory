import type { NodeIR } from "./types.ts";

/**
 * The output ports a node declares, each once, in code-unit order (the order
 * `canonicalJson` sorts keys in). Port tables carry no order (technical-decisions
 * W0b-5), so every walk over a node's ports goes through this list.
 */
export const portsOfNode = (node: NodeIR): ReadonlyArray<string> =>
  [
    ...new Set(
      node.kind === "tool"
        ? Object.values(node.exitCodePortMap)
        : Object.keys(node.portJsonSchemas),
    ),
  ].toSorted();

/**
 * Ports a run does not advance on: `seq` wires only the other ports to the next step,
 * doctor treats a tool edge on one of them as not passing, and the engine ends a region
 * on one of them. One set for all three (design m2-w0c §3-1).
 */
const NON_ADVANCING_PORTS: ReadonlySet<string> = new Set([
  "fail",
  "inconclusive",
  "reject",
  "rejected",
  "conflict",
  "blocked",
  "error",
  "amend",
  "pushback",
]);

export const isAdvancingPort = (port: string): boolean => !NON_ADVANCING_PORTS.has(port);
