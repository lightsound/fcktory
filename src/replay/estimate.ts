import type { CaptureUsage, UsageTally } from "../capture/schema.ts";
import type { GraphIR, NodeIR } from "../ir/types.ts";
import { verifierOf } from "../ir/verify.ts";

/*
 * What a replay would start (docs/design/m4-council-replay.md §4), before it starts anything:
 * pure, from the recorded graph and the recorded usage. The usage is what the source run did,
 * never a forecast: vendors count tokens in ways of their own.
 */

type ToolNode = Extract<NodeIR, { readonly kind: "tool" }>;
type AiNode = Extract<NodeIR, { readonly kind: "ai" }>;

/** The nodes a run of `graph` can end before its first gate: a gate only opens. */
const endedBeforeGate = (graph: GraphIR): ReadonlySet<string> => {
  const next = new Map<string, Array<string>>();
  for (const { fromNodeId, toNodeId } of graph.edges)
    next.set(fromNodeId, [...(next.get(fromNodeId) ?? []), toNodeId]);
  const seen = new Set<string>();
  const queue = [...graph.entryNodeIds];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    // A replay ends where a human would answer; nothing after a gate is run.
    if (seen.has(id) || graph.nodes[id]?.kind === "gate") continue;
    seen.add(id);
    queue.push(...(next.get(id) ?? []));
  }
  return seen;
};

/** The AIs a `review` replay runs: every reviewer of the main line, no shadow and no verifier. */
export const reviewersOf = (graph: GraphIR): ReadonlyArray<AiNode> => {
  const shadowed = new Set(
    Object.values(graph.pars).flatMap((par) =>
      par.branches.flatMap((branch) => (branch.shadow ? branch.nodeIds : [])),
    ),
  );
  return Object.values(graph.nodes).filter(
    (node): node is AiNode =>
      node.kind === "ai" &&
      node.station === "council_room" &&
      verifierOf(node) === undefined &&
      !shadowed.has(node.id),
  );
};

const attemptsOf = (node: AiNode): number => 1 + (node.retry?.max ?? 0);

/**
 * The most starts of `node` before the first gate: its retries, in every round a loop around it
 * may go by itself, for every item a map around it may have. A loop only a gate's answer goes
 * round again makes one round here. A start again after a quota ran out is not in it (it is no retry of the graph's).
 */
const mostStarts = (graph: GraphIR, before: ReadonlySet<string>, node: AiNode): number =>
  [
    ...Object.values(graph.loops)
      .filter(({ nodeIds }) => nodeIds.includes(node.id))
      .map(({ id, maxAuto, maxTotal }) =>
        graph.edges.some((e) => e.isBackEdge && e.loopId === id && before.has(e.fromNodeId))
          ? Math.max(1, Math.min(maxAuto, maxTotal))
          : 1,
      ),
    ...Object.values(graph.maps)
      .filter(({ nodeIds }) => nodeIds.includes(node.id))
      .map(({ maxItems }) => maxItems),
  ].reduce((product, times) => product * times, attemptsOf(node));

const sum = (values: ReadonlyArray<number>) => values.reduce((total, value) => total + value, 0);

/** The usage of `nodes` before the first gate (or in all), added up; undefined when unknown. */
export const recordedOf = (
  usage: CaptureUsage | undefined,
  nodes: ReadonlySet<string>,
  part: "untilGate" | "whole",
): UsageTally | undefined => {
  if (usage === undefined) return undefined;
  const mine = usage.nodes.filter(({ nodeId }) => nodes.has(nodeId));
  // One the record leaves out may have started any number of times; one it has twice, either.
  if (mine.length !== nodes.size || new Set(mine.map(({ nodeId }) => nodeId)).size !== nodes.size)
    return undefined;
  const tallies = mine.map((node) => node[part]);
  const total = (key: keyof UsageTally) => sum(tallies.map((tally) => tally[key]));
  return {
    starts: total("starts"),
    tokens: total("tokens"),
    unknownTokens: total("unknownTokens"),
    costUsd: total("costUsd"),
    unknownCost: total("unknownCost"),
    switched: total("switched"),
  };
};

/** What one run of a replay starts. */
interface ScopeEstimate {
  readonly nodes: ReadonlyArray<AiNode>;
  /** The starts, but the verifiers', if it goes as the source run did; undefined when unknown. */
  readonly likeSource: number | undefined;
  /** The starts, but the verifiers', once every loop and retry is used up. */
  readonly most: number;
  /** Those of the verifiers, who may not start at all; absent when it has none. */
  readonly verifiers?: { readonly likeSource: number | undefined; readonly most: number };
}

/** `full`: all up to the first gate, from the base tree. */
export const fullEstimate = (graph: GraphIR, usage: CaptureUsage | undefined): ScopeEstimate => {
  const before = endedBeforeGate(graph);
  const nodes = Object.values(graph.nodes).filter(
    (node): node is AiNode => node.kind === "ai" && before.has(node.id),
  );
  const startsOf = (some: ReadonlyArray<AiNode>) => ({
    likeSource: recordedOf(usage, new Set(some.map(({ id }) => id)), "untilGate")?.starts,
    most: sum(some.map((node) => mostStarts(graph, before, node))),
  });
  const verifiers = nodes.filter((node) => verifierOf(node) !== undefined);
  return {
    nodes,
    ...startsOf(nodes.filter((node) => verifierOf(node) === undefined)),
    ...(verifiers.length === 0 ? {} : { verifiers: startsOf(verifiers) }),
  };
};

/** The checks a `full` replay may run: their commands are the case's, not this factory's. */
export const checksOf = (
  graph: GraphIR,
): ReadonlyArray<Pick<ToolNode, "checkId" | "command"> & { readonly nodeId: string }> => {
  const before = endedBeforeGate(graph);
  return Object.values(graph.nodes).flatMap((node) =>
    node.kind === "tool" && before.has(node.id)
      ? [{ nodeId: node.id, checkId: node.checkId, command: node.command }]
      : [],
  );
};

/** `review`: each reviewer once on one tree, whatever rounds the source run made. */
export const reviewEstimate = (graph: GraphIR): ScopeEstimate => {
  const nodes = reviewersOf(graph);
  return { nodes, likeSource: nodes.length, most: sum(nodes.map(attemptsOf)) };
};
