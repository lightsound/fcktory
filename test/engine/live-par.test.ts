import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { drive } from "../../src/engine/drive.ts";
import { simulator } from "../../src/engine/simulate.ts";
import { startRun } from "../../src/engine/start.ts";
import type { EngineState } from "../../src/engine/trail.ts";
import { compileGraph, loop, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import type { StepDef } from "../../src/ir/types.ts";
import { withStore } from "../support/harness.ts";
import { scriptedParts } from "../support/scripted.ts";
import { customAi, customTool, NON_ANTHROPIC_CAST, STRICT_OBJ } from "../support/sim-plans.ts";
import { logOf } from "../support/stage.ts";

/*
 * M4-1b-3: a live run of a par decides what a simulated one does. The simulator runs one
 * part at a time, a live drive all it can; both get the script's answers here, so the
 * order alone differs, and only the order of the log may.
 */

const ai = (id: string, more: object = {}) =>
  step({ ...customAi(id, "@codex_dev"), workspace: "readonly", ...more } as StepDef);

/** The check fails once, so the par runs twice; then a Gate and a ship. */
const FLOW = seq(
  loop(
    { id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 2 },
    seq(
      par(
        {
          w: ai("w", { workspace: "write_exclusive" }),
          r: seq(ai("r1"), ai("r2")),
          s: shadow(ai("s")),
        },
        { id: "P", join: "all" },
      ),
      step(customTool("t", "chk")),
    ),
    { repeatOn: ["fail"] },
  ),
  step({
    kind: "gate",
    id: "g",
    label: "g",
    station: "control_tower",
    portJsonSchemas: { approve: STRICT_OBJ },
  }),
  step({
    kind: "ship",
    id: "ship",
    label: "ship",
    station: "shipping_dock",
    action: "create_pr",
    capabilities: ["github_ship"],
    requiredChecks: ["chk"],
    portJsonSchemas: { shipped: STRICT_OBJ, conflict: STRICT_OBJ, blocked: STRICT_OBJ },
  }),
);

const POLICY = { visibility: "private" } as const;
const sorted = (value: object) =>
  Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1)));

/** What was decided, whatever the order: each part's end, the joins, the edges, the Gates. */
const decided = ({ run, trail }: EngineState) => ({
  status: run.status,
  nodes: sorted(
    Object.fromEntries(
      Object.entries(run.nodes).map(([key, n]) => [key, [n.status, n.port, n.attempt, n.failure]]),
    ),
  ),
  joined: sorted(trail.joined),
  traversed: Object.keys(trail.traversed).toSorted(),
  gates: Object.values(run.gates).map((g) => [g.nodeId, g.status, g.port, g.sourceTreeSha]),
  trees: Object.values(trail.sealed)
    .map((s) => [s.nodeId, s.treeSha].join())
    .toSorted(),
});

describe("a par, simulated and live", () => {
  it("is decided the same, though its branches run side by side live", async () => {
    const graph = await Effect.runPromise(compileGraph(FLOW));
    const simulated = await withStore(
      Effect.flatMap(simulator("r", graph, NON_ANTHROPIC_CAST, POLICY), ({ drive: run }) => run),
    );
    const launched: Array<string> = [];
    const { end: live, log } = await withStore(
      Effect.gen(function* () {
        const instructions = Object.fromEntries(
          Object.values(graph.nodes).flatMap((n) =>
            n.kind === "ai"
              ? [
                  [
                    n.executorId,
                    { template: "x", digest: createHash("sha256").update("x").digest("hex") },
                  ],
                ]
              : [],
          ),
        );
        yield* startRun({
          runId: "r",
          graph,
          cast: NON_ANTHROPIC_CAST,
          policy: POLICY,
          mode: "live",
          env: { baseTreeSha: "base-tree-0", toolchainDigest: "vp-1.10.0", depsDigest: "deps-v1" },
          instructions,
        });
        const parts = yield* scriptedParts("r", graph, POLICY, {
          launched: (id) => launched.push(id),
        });
        const end = yield* drive("r", "live").pipe(Effect.provide(parts));
        return { end, log: yield* logOf() };
      }),
    );
    // Live, r1 begins while w is under way.
    const at = (type: string, id: string) =>
      log.findIndex((e) => e.type === type && e.nodeId === id);
    expect(at("node.started", "r1")).toBeLessThan(at("exec.sealing", "w"));
    expect(launched).toHaveLength(8);
    expect(decided(live)).toEqual(decided(simulated));
    expect(decided(live)).toMatchObject({ status: "completed" });
    expect(Object.values(decided(live).joined)).toEqual(["all", "all"]);
  });
});
