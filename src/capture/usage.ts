import type { DurableEvent } from "../schema/types.ts";
import type { CaptureUsage, UsageTally } from "./schema.ts";

/** One start of an AI node, and what was reported from it until the node's next start. */
interface Start {
  readonly nodeId: string;
  readonly beforeGate: boolean;
  readonly switched: boolean;
  tokens: number;
  costUsd: number;
}

const tallyOf = (starts: ReadonlyArray<Start>): UsageTally => ({
  starts: starts.length,
  tokens: starts.reduce((sum, { tokens }) => sum + tokens, 0),
  unknownTokens: starts.filter(({ tokens }) => tokens === 0).length,
  costUsd: starts.reduce((sum, { costUsd }) => sum + costUsd, 0),
  unknownCost: starts.filter(({ costUsd }) => costUsd === 0).length,
  switched: starts.filter(({ switched }) => switched).length,
});

/**
 * What each AI node of a run used, from its log alone (M4-4c-2): no price list, no guess.
 * `roles` maps the graph's AI nodes to their roles. usage.reported names no execution, so a
 * report counts for the latest start of its node in its scope. Shadows cost as much as others.
 */
export const usageOf = (
  events: ReadonlyArray<DurableEvent>,
  roles: ReadonlyMap<string, string>,
): CaptureUsage => {
  const starts: Array<Start> = [];
  const latest = new Map<string, Start>();
  let gateReached = false;
  for (const event of events) {
    // Never a shadow's: doctor allows no gate there.
    if (event.type === "gate.opened") gateReached = true;
    const { nodeId } = event;
    if (nodeId === undefined || !roles.has(nodeId)) continue;
    const at = JSON.stringify([nodeId, event.scope]);
    if (event.type === "node.started") {
      // One that ended with nothing to do started no AI, and says so by naming no execution.
      if (event.execId === undefined) continue;
      const start: Start = {
        nodeId,
        beforeGate: !gateReached,
        switched: event.data.binding?.switched !== undefined,
        tokens: 0,
        costUsd: 0,
      };
      starts.push(start);
      latest.set(at, start);
    } else if (event.type === "usage.reported") {
      const start = latest.get(at);
      if (start === undefined) continue;
      start.tokens += Math.max(0, event.data.tokens);
      start.costUsd += Math.max(0, event.data.costUsd);
    }
  }
  return {
    gateReached,
    nodes: [...roles].map(([nodeId, role]) => {
      const mine = starts.filter((start) => start.nodeId === nodeId);
      return {
        nodeId,
        role,
        untilGate: tallyOf(mine.filter(({ beforeGate }) => beforeGate)),
        whole: tallyOf(mine),
      };
    }),
  };
};

/** The AI nodes of a recorded graph and their roles; a graph of another shape has none. */
export const aiRolesOf = (graph: unknown): ReadonlyMap<string, string> => {
  const nodes = (graph as { readonly nodes?: unknown } | null)?.nodes;
  if (typeof nodes !== "object" || nodes === null) return new Map();
  return new Map(
    Object.entries(nodes as Readonly<Record<string, unknown>>).flatMap(([id, node]) => {
      const { kind, role } = (node ?? {}) as { readonly kind?: unknown; readonly role?: unknown };
      return kind === "ai" && typeof role === "string" && role !== "" && id !== ""
        ? [[id, role] as const]
        : [];
    }),
  );
};
