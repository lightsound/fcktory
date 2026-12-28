import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { machineChecked, type MachineProof } from "../../src/engine/machine-checked.ts";
import { policyDigestOf } from "../../src/engine/plan.ts";
import { compileGraph, seq, shadow, step } from "../../src/ir/dsl.ts";
import type { Cast, Flow, StepDef } from "../../src/ir/types.ts";
import type { EventDraft, Seg } from "../../src/schema/types.ts";
import { append } from "../../src/store/events.ts";
import { recordProof } from "../../src/store/proof-cache.ts";
import { created } from "../support/created.ts";
import { ENV } from "../support/hand-log.ts";
import { withStore } from "../support/harness.ts";
import { ai, bind, check, G, together } from "../support/quota-world.ts";
import { customAi, customTool, STRICT_OBJ as S } from "../support/sim-plans.ts";
import { makeStage, settle } from "../support/stage.ts";

/*
 * What a review is told the machine has already checked (docs/design/m4-council-replay.md §2 ①):
 * passes of the very tree it reads, under this run's specs and tools, and only in a run that
 * recorded review settings.
 */

const PLAN = {
  mode: "live" as const,
  checkSpecDigests: { lint: "s-lint", unit: "s-unit" },
  env: { baseTreeSha: "base", toolchainDigest: "tc", depsDigest: "dp" },
};
const proof = (over: Partial<MachineProof> = {}): MachineProof => ({
  kind: "machine_proof",
  checkId: "lint",
  checkSpecDigest: "s-lint",
  toolchainDigest: "tc",
  depsDigest: "dp",
  treeSha: "abc1",
  treeKind: "source",
  status: "pass",
  covers: ["style"],
  ...over,
});
const item = (key: string): ReadonlyArray<Seg> => [{ kind: "map", node: "each", key }];
const passed = (by: MachineProof) => ({ checkId: by.checkId, status: "pass" as const, proof: by });
const told = (proofs: ReadonlyArray<MachineProof>, scope: ReadonlyArray<Seg> = []) =>
  machineChecked(PLAN, proofs.map(passed), scope, "abc1");

describe("machineChecked", () => {
  it("names a pass of the very tree, with what it covers", () => {
    expect(told([proof()])).toEqual([{ checkId: "lint", covers: ["style"], treeSha: "abc1" }]);
  });

  it.each([
    ["a tree one character off", { treeSha: "abc2" }],
    ["another spec", { checkSpecDigest: "s-unit" }],
    ["other tools", { toolchainDigest: "tc2" }],
    ["other dependencies", { depsDigest: "dp2" }],
    ["a check the run has not", { checkId: "gone" }],
    ["a check that covers nothing", { covers: [] }],
  ])("leaves out a pass of %s", (_, over) => {
    expect(told([proof(over)])).toEqual([]);
  });

  it("names no check that did not pass somewhere the review can see (audit K2)", () => {
    const unit = proof({ checkId: "unit", checkSpecDigest: "s-unit" });
    for (const status of ["fail", "inconclusive"] as const) {
      const other = { checkId: "lint", status };
      for (const results of [
        [passed(proof()), other, passed(unit)],
        [other, passed(unit), passed(proof())],
      ])
        expect(machineChecked(PLAN, results, [], "abc1").map((c) => c.checkId)).toEqual(["unit"]);
    }
  });

  it("takes a pass without a proof for none", () => {
    expect(machineChecked(PLAN, [{ checkId: "lint", status: "pass" }], [], "abc1")).toEqual([]);
  });

  it("names each check once, by name, whatever the order they passed in", () => {
    const unit = proof({ checkId: "unit", checkSpecDigest: "s-unit", covers: ["behavior"] });
    const expected = [
      { checkId: "lint", covers: ["style"], treeSha: "abc1" },
      { checkId: "unit", covers: ["behavior"], treeSha: "abc1" },
    ];
    expect(told([unit, proof(), unit])).toEqual(expected);
    expect(told([proof(), unit, proof()])).toEqual(expected);
  });

  it("tells an item of its own checks and the whole tree's, and nobody else of an item's", () => {
    const ofA = proof({ checkSpecDigest: 's-lint item "a.ts"' });
    const whole = { checkId: "lint", covers: ["style"], treeSha: "abc1" };
    expect(told([ofA], item("a.ts"))).toEqual([{ ...whole, itemOnly: true }]);
    expect(told([ofA], item("b.ts"))).toEqual([]);
    expect(told([ofA])).toEqual([]);
    for (const proofs of [[proof()], [proof(), ofA], [ofA, proof()]])
      expect(told(proofs, item("a.ts"))).toEqual([whole]);
  });
});

const CAST: Cast = { "@dev": bind("anthropic", "claude", "c"), "@rev": G };
const maker = (id: string) =>
  step({ ...customAi(id, "@dev"), portJsonSchemas: { done: S } } as StepDef);
const review = (id: string) => {
  const { def } = ai(id, "@rev") as Extract<Flow, { readonly _tag: "step" }>;
  return step({ ...def, station: "council_room" } as StepDef);
};
const REVIEW = { v: 1, reviewers: [{ role: "@rev" }], verify: false, stopWhenUnchanged: 2 };

/** Drives `flow`, ending each part in `ends` in turn; gives what `reader` was told. */
const readBy = (
  flow: Flow,
  ends: ReadonlyArray<string>,
  reader: string,
  options: {
    readonly review?: object;
    readonly before?: Effect.Effect<unknown, unknown, any>;
  } = {},
) =>
  withStore(
    Effect.gen(function* () {
      const graph = yield* Effect.orDie(compileGraph(flow));
      const policy = { visibility: "private" as const };
      const policyDigest = yield* policyDigestOf(policy);
      const start = created({ graph, cast: CAST, policy, policyDigest, env: ENV });
      yield* append("r", [
        {
          ...start,
          data: {
            ...(start.data as object),
            ...(options.review === undefined ? {} : { review: options.review }),
          },
        } as EventDraft,
        { type: "run.started", scope: [], data: {} },
      ]);
      yield* (options.before ?? Effect.void) as Effect.Effect<void>;
      const stage = yield* makeStage({
        tree: ({ nodeId }, input) => (nodeId.startsWith("r") ? input : `tree-${nodeId}`),
      });
      yield* stage.drive();
      for (const end of ends) {
        const [name, port] = end.split(":");
        stage.end(name!, port);
        yield* settle;
      }
      return { input: stage.asked.get(reader)!.input, called: stage.called };
    }),
  );

describe("a review's input", () => {
  const plain = seq(maker("a"), seq(check("t"), review("r")));
  const T = { checkId: "t", covers: ["lint"], treeSha: "tree-a" };

  it("says what passed on its tree, in a run that recorded review settings", async () => {
    const { input } = await readBy(plain, ["a", "t"], "r", { review: REVIEW });
    expect(input.machineChecked).toEqual([T]);
  });

  it("is what it was in a run that recorded none", async () => {
    const { input } = await readBy(plain, ["a", "t"], "r");
    expect(Object.keys(input)).toEqual(["ports", "checks", "gates"]);
    expect(input.checks).toHaveLength(1);
  });

  it("says nothing once the tree changed, and nothing to one that is no review", async () => {
    const flow = seq(maker("a"), seq(check("t"), seq(maker("b"), review("r"))));
    for (const [ends, reader] of [
      [["a", "t"], "b"],
      [["a", "t", "b"], "r"],
    ] as const) {
      const { input } = await readBy(flow, ends, reader, { review: REVIEW });
      expect(input).not.toHaveProperty("machineChecked");
      expect(input.checks).toHaveLength(1);
    }
  });

  it("says nothing of a check that only a shadow passed", async () => {
    const flow = seq(
      maker("a"),
      seq(together({ m: check("t"), s: shadow(check("u")) }), review("r")),
    );
    const { input } = await readBy(flow, ["a", "u", "t"], "r", { review: REVIEW });
    expect(input.machineChecked).toEqual([T]);
  });

  it("never says what a branch beside it passed, whichever ended first (audit B1)", async () => {
    const flow = seq(maker("a"), together({ x: seq(review("r0"), review("r")), y: check("t") }));
    const first = await readBy(flow, ["a", "t", "r0"], "r", { review: REVIEW });
    const last = await readBy(flow, ["a", "r0", "t"], "r", { review: REVIEW });
    expect(first.input).toEqual(last.input);
    expect(first.input).not.toHaveProperty("machineChecked");
    // Once they joined, whoever follows is told.
    const after = await readBy(seq(flow, review("r2")), ["a", "r0", "t", "r"], "r2", {
      review: REVIEW,
    });
    expect(after.input.machineChecked).toEqual([T]);
  });

  it("takes no proof of the same check beside it for its own", async () => {
    const same = step(customTool("u", "t"));
    const beside = together({ x: seq(review("r0"), review("r")), y: same });
    const flow = seq(maker("a"), seq(check("t"), seq(maker("b"), beside)));
    const { input } = await readBy(flow, ["a", "t", "b", "u", "r0"], "r", { review: REVIEW });
    expect(input.checks).toHaveLength(1);
    expect(input).not.toHaveProperty("machineChecked");
  });

  it("says its own branch's checks, not the same one's beside it", async () => {
    const own = together({ x: seq(check("t"), review("r")), y: check("u") });
    const { input } = await readBy(seq(maker("a"), own), ["a", "u", "t"], "r", { review: REVIEW });
    expect(input.machineChecked).toEqual([T]);
  });

  it("is told to no shadow and to no review that writes (audit B2)", async () => {
    const { def } = review("r") as Extract<Flow, { readonly _tag: "step" }>;
    const writes = step({ ...def, workspace: "write_exclusive" } as StepDef);
    // Nor to one that only reads and sits in no council.
    const elsewhere = step({ ...def, station: "lab_deep", workspace: "readonly" } as StepDef);
    for (const flow of [together({ m: review("r0"), s: shadow(review("r")) }), writes, elsewhere]) {
      const { input } = await readBy(seq(maker("a"), seq(check("t"), flow)), ["a", "t"], "r", {
        review: REVIEW,
      });
      expect(input).not.toHaveProperty("machineChecked");
    }
  });

  it("counts a pass taken from the cache", async () => {
    const graph = await Effect.runPromise(compileGraph(plain));
    const tool = graph.nodes.t as { readonly checkSpecDigest: string };
    const before = Effect.andThen(
      append("r0", [created()]),
      recordProof(
        "r0",
        {
          checkId: "t",
          checkSpecDigest: tool.checkSpecDigest,
          toolchainDigest: ENV.toolchainDigest,
          depsDigest: ENV.depsDigest,
          treeSha: "tree-a",
          baseTreeSha: ENV.baseTreeSha,
          mode: "simulate",
        },
        "source",
        ["lint"],
      ),
    );
    const { input, called } = await readBy(plain, ["a"], "r", { review: REVIEW, before });
    expect(called).toEqual(["a", "r"]);
    expect(input.machineChecked).toEqual([T]);
  });
});
