import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { enoughWithout } from "../../src/engine/council.ts";
import { doctor } from "../../src/ir/doctor.ts";
import { compileGraph, map, par, seq, shadow } from "../../src/ir/dsl.ts";
import type { Flow } from "../../src/ir/types.ts";
import { VERDICTS_V1, verify } from "../../src/ir/verify.ts";
import type { RunState } from "../../src/reducer/types.ts";
import { aiStep, CAST, gate, inCouncil, two } from "../support/council-world.ts";
import { crashed, movesOf } from "../support/hand-log.ts";

/* Where a verifier may stand, and that no other AI is taken for one (M4-4b-4 audit). */

const one = verify({ id: "v", roles: [{ role: "@vb" }], timeoutMs: 60_000 });
const like = (more: object): Flow =>
  aiStep("w", { portJsonSchemas: { checked: VERDICTS_V1 }, ...more });
const real = { station: "council_room", workspace: "readonly" };
const codesOf = async (flow: Flow) => {
  const graph = await Effect.runPromise(compileGraph(flow));
  const roles = new Set(Object.values(graph.nodes).map((n) => (n.kind === "ai" ? n.role : "")));
  const cast = Object.fromEntries(
    Object.entries(CAST).filter(([role]) => roles.has(role as never)),
  );
  return doctor(graph, cast, { visibility: "private" })
    .filter(({ code }) => code === "INVALID_VERIFIER")
    .map(({ nodeId }) => nodeId);
};
const { a, b } = inCouncil("c");
const council = (join: "allSettled" | "unopposed") => par({ a, b, v: one }, { id: "c", join });
const at = (branch: string) => [{ kind: "par" as const, node: "c", branch }];

describe("a verifier", () => {
  it("is refused in a par, a map or a shadow, however deep", async () => {
    const items = { id: "M", keySelectorId: "k", maxItems: 2, maxConcurrent: 1 };
    for (const flow of [
      council("allSettled"),
      council("unopposed"),
      map({ sourceId: "s" }, one, items),
      seq(aiStep("n"), shadow(one)),
      par(
        { a, b: par({ x: one, y: aiStep("y") }, { id: "Q", join: "all" }) },
        { id: "c", join: "all" },
      ),
    ])
      expect(await codesOf(seq(aiStep("m"), flow, gate))).toEqual(["v_1"]);
    expect(await codesOf(seq(aiStep("m"), two("c"), one, gate))).toEqual([]);
  });

  it("is refused where it looks like one and is none", async () => {
    for (const more of [
      { workspace: "readonly" },
      { ...real, workspace: "isolated_write" },
      { ...real, portJsonSchemas: { done: VERDICTS_V1 } },
      { ...real, portJsonSchemas: { checked: VERDICTS_V1, rechecked: VERDICTS_V1 } },
    ])
      expect(await codesOf(seq(like(more), gate))).toEqual(["w"]);
    expect(await codesOf(seq(like(real), gate))).toEqual([]);
  });

  it("alone is passed over when it fails: an AI that only answers in its form stops the run", async () => {
    const after = async (flow: Flow, id: string) =>
      (await movesOf(seq(flow, gate), crashed(id, []))).moves;
    expect(await after(like({}), "w")).toMatchObject([{ drafts: [{ type: "run.failed" }] }]);
    expect(await after(one, "v_1")).toMatchObject([{ drafts: [{ type: "edge.traversed" }] }]);
  });

  it("is no voice to go on by, nor one whose loss asks for another review", async () => {
    const branches = { a, v: one, n: aiStep("n") };
    const ir = await Effect.runPromise(compileGraph(par(branches, { id: "c", join: "any" })));
    const done = (nodeId: string, branch: string) =>
      ({ nodes: { x: { nodeId, status: "completed", scope: at(branch) } } }) as unknown as RunState;
    const without = (lost: string, nodeId: string, branch: string) =>
      enoughWithout(ir, done(nodeId, branch), [lost], [at(branch)]);
    expect(without("n", "v_1", "v")).toBe(false);
    expect(without("v_1", "n", "n")).toBe(true);
    expect([without("c_a", "n", "n"), without("n", "c_a", "a")]).toEqual([false, true]);
  });

  it.each(["allSettled", "unopposed"] as const)(
    "is no review in a council by %s, in a log no doctor saw",
    async (join) => {
      const joined = {
        type: "join.resolved",
        scope: [],
        nodeId: "c",
        data: { port: join },
      } as const;
      const { moves } = await movesOf(seq(council(join), gate), [
        ...crashed("c_a", at("a")),
        ...crashed("c_b", at("b")),
        ...crashed("v_1", at("v")),
        joined,
      ]);
      expect(moves).toMatchObject([{ drafts: [{ type: "run.failed" }] }]);
    },
  );
});
