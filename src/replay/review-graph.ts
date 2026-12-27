import { Effect } from "effect";
import { Digest } from "effect/crypto";
import { canonicalJson, compileGraph, par, seq, step } from "../ir/dsl.ts";
import { isAdvancingPort, portsOfNode } from "../ir/ports.ts";
import type { GraphIR } from "../ir/types.ts";
import { reviewersOf } from "./estimate.ts";

/*
 * The graph of a `review` replay (docs/design/m4-council-replay.md §4): the reviewers of a case
 * as they are in its graph, side by side, and the Gate its run ends at. Nothing in it writes,
 * checks or ships.
 */

/** A name none of `ids` has. */
const free = (name: string, ids: ReadonlySet<string>): string =>
  ids.has(name) ? free(`${name}_`, ids) : name;

const without = (ids: ReadonlySet<string>, one: string) => [...ids].filter((id) => id !== one);

/**
 * They are heard out whatever they say. The join goes on with one answer, a "no" first, and a
 * "no" leads to the Gate as a "yes" does, so that all of it is on record there.
 */
export const reviewGraph = (graph: GraphIR) =>
  Effect.gen(function* () {
    const found = reviewersOf(graph);
    const ids = new Set(found.map(({ id }) => id));
    const named = found.map(({ executorId }) => executorId);
    // An instruction is an executor's, and what one is told behind it is each reviewer's own.
    const isShared = (id: string) => named.indexOf(id) !== named.lastIndexOf(id);
    const reviewers = found.map((node) =>
      isShared(node.executorId)
        ? {
            ...node,
            executorId: free(node.id, new Set([...named, ...without(ids, node.id)])),
          }
        : node,
    );
    const gateId = free("reviewed", ids);
    const { graphDigest: _own, ...made } = yield* compileGraph(
      seq(
        par(Object.fromEntries(reviewers.map((node) => [node.id, step(node)])), {
          id: free("review", ids),
          join: "unopposed",
        }),
        step({
          kind: "gate",
          id: gateId,
          label: "review",
          station: "control_tower",
          portJsonSchemas: {
            seen: { type: "object", properties: {}, required: [], additionalProperties: false },
          },
        }),
      ),
    );
    const against = reviewers.flatMap((node) =>
      portsOfNode(node)
        .filter((port) => !isAdvancingPort(port))
        .map((port) => ({ fromNodeId: node.id, fromPort: port })),
    );
    const body = {
      ...made,
      edges: [
        ...made.edges,
        ...against.map((from, i) => ({
          id: `no${i + 1}`,
          ...from,
          toNodeId: gateId,
          isBackEdge: false,
        })),
      ],
    };
    const digest = yield* Digest.Digest;
    const graphDigest = yield* digest.digestHex(
      Digest.sha256,
      new TextEncoder().encode(canonicalJson(body)),
    );
    return { ...body, graphDigest } satisfies GraphIR;
  }).pipe(Effect.provide(Digest.layerWebCrypto));
