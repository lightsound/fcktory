import { Effect } from "effect";
import { createHash } from "node:crypto";
import { startRun } from "../../src/engine/start.ts";
import type { Cast, GraphIR, RepoPolicy } from "../../src/ir/types.ts";
import type { EventDraft } from "../../src/schema/types.ts";
import { ENV } from "./hand-log.ts";

/*
 * The one place tests write run.created (docs/design/m2-contract.md §1, D17): the event
 * records what a restart needs to rebuild the Plan, so every test fills it the same way.
 */

/** A graph with no nodes: enough for tests of the store, the reducer and the stream. */
const EMPTY_GRAPH = {
  v: 1,
  entryNodeIds: [],
  nodes: {},
  edges: [],
  loops: {},
  pars: {},
  maps: {},
  graphDigest: "g",
};

export const CREATED_DATA = {
  graph: EMPTY_GRAPH as unknown,
  mode: "simulate" as const,
  cast: {},
  policy: { visibility: "private" as const },
  policyDigest: "p",
  env: { baseTreeSha: "base", toolchainDigest: "t", depsDigest: "d" },
};

/** A run.created draft, with the given fields over the defaults. */
export const created = (data: Partial<typeof CREATED_DATA> = {}): EventDraft =>
  ({ type: "run.created", scope: [], data: { ...CREATED_DATA, ...data } }) as EventDraft;

/** claude's binding, as a cast has it. */
export const CLAUDE_BINDING = {
  vendor: "anthropic",
  cli: "claude",
  accountId: "owner",
  model: "m",
  authProfile: "subscription",
};

/**
 * A run whose one AI node, `impl`, has a role bound to `binding` (what the broker reads), and
 * whatever else of a node `more` says.
 */
export const boundTo = (binding: unknown, more: object = {}) =>
  created({
    graph: { nodes: { impl: { kind: "ai", id: "impl", role: "@implementer", ...more } } },
    cast: { "@implementer": binding },
  });

/** Starts run `runId` on `graph` through the one entry, on the hand-log environment. */
export const startFor = (
  graph: GraphIR,
  options: {
    readonly cast?: Cast;
    readonly mode?: "simulate" | "live";
    readonly runId?: string;
    readonly quota?: Parameters<typeof startRun>[0]["quota"];
    readonly policy?: RepoPolicy;
    readonly replay?: Parameters<typeof startRun>[0]["replay"];
    readonly review?: Parameters<typeof startRun>[0]["review"];
  } = {},
) =>
  startRun({
    runId: options.runId ?? "r",
    graph,
    cast: options.cast ?? {},
    policy: options.policy ?? { visibility: "private" },
    mode: options.mode ?? "simulate",
    env: ENV,
    ...(options.quota === undefined ? {} : { quota: options.quota }),
    ...(options.replay === undefined ? {} : { replay: options.replay }),
    ...(options.review === undefined ? {} : { review: options.review }),
    instructions: instructionsFor(graph),
  }).pipe(Effect.orDie);

/** An instruction for every AI of `graph`, pinned by digest, as a live run needs (§12-1). */
export const instructionsFor = (graph: GraphIR) =>
  Object.fromEntries(
    Object.values(graph.nodes).flatMap((node) =>
      node.kind === "ai"
        ? [
            [
              node.executorId,
              {
                template: `instruction for ${node.executorId}`,
                digest: createHash("sha256")
                  .update(`instruction for ${node.executorId}`)
                  .digest("hex"),
              },
            ],
          ]
        : [],
    ),
  );
