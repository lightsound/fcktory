import { Effect } from "effect";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { council } from "../../src/ir/council.ts";
import { doctor } from "../../src/ir/doctor.ts";
import { canonicalJson, compileGraph, loop, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import type { Flow, StepDef } from "../../src/ir/types.ts";
import { verify } from "../../src/ir/verify.ts";
import { reviewGraph } from "../../src/replay/review-graph.ts";
import { summaryOf } from "../../src/replay/summary.ts";
import {
  aiStep,
  CAST,
  councilWorld,
  type End,
  eventsOf,
  gate,
  place,
  says,
  two,
} from "../support/council-world.ts";
import { ENV } from "../support/hand-log.ts";
import { customTool } from "../support/sim-plans.ts";

/* The reviewers of a case by themselves, on one tree (M4-4c-4). */

const REPLAY = {
  caseId: "case-1",
  sourceRunId: "source",
  caseDigest: "a".repeat(64),
  scope: "review",
} as const;
const reviewer = (id: string, role: string) =>
  aiStep(id, { role, station: "council_room", workspace: "readonly" });
const ship = {
  kind: "ship",
  id: "s",
  label: "s",
  station: "shipping_dock",
  action: "create_pr",
  capabilities: ["github_ship"],
  requiredChecks: ["t"],
  portJsonSchemas: Object.fromEntries(
    ["shipped", "conflict", "blocked"].map((port) => [
      port,
      { type: "object", properties: {}, required: [], additionalProperties: false },
    ]),
  ),
} as unknown as StepDef;
const FULL = seq(
  loop(
    { id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 2 },
    seq(aiStep("m", { workspace: "write_exclusive" }), step(customTool("t", "t"))),
    { repeatOn: ["fail"] },
  ),
  two("c"),
  shadow(reviewer("aside", "@c")),
  verify({ id: "v", roles: [{ role: "@va" }], timeoutMs: 60_000 }),
  gate,
  step(ship),
);
const of = async (flow: Flow) =>
  Effect.runPromise(reviewGraph(await Effect.runPromise(compileGraph(flow))));

describe("the graph of a review replay", () => {
  it("has the reviewers as they were and a Gate, and nothing that writes, checks or ships", async () => {
    const full = await Effect.runPromise(compileGraph(FULL));
    const graph = await Effect.runPromise(reviewGraph(full));
    const [a, b, end, ...more] = Object.values(graph.nodes);
    expect([a, b]).toEqual([full.nodes.c_a, full.nodes.c_b]);
    expect(end!.kind).toBe("gate");
    expect(more).toEqual([]);
    const { graphDigest, ...body } = graph;
    expect(createHash("sha256").update(canonicalJson(body)).digest("hex")).toBe(graphDigest);
    const cast = { "@a": CAST["@a"]!, "@b": CAST["@b"]! };
    expect(doctor(graph, cast, { visibility: "private" })).toEqual([]);
  });

  it("gives each of two who go by one instruction its own, for they may be told other things", async () => {
    const same = (id: string, role: string) =>
      aiStep(id, { role, station: "council_room", workspace: "readonly", executorId: "y" });
    const graph = await of(
      par({ x: same("x", "@a"), y: same("y", "@b"), z: reviewer("z", "@c") }, { join: "all" }),
    );
    const ids = ["x", "y", "z"].map((id) => (graph.nodes[id] as { executorId: string }).executorId);
    expect(new Set(ids).size).toBe(3);
    expect(ids[2]).toBe("exec-z");
  });

  it("takes a node by the name it would have given its own", async () => {
    const graph = await of(
      par({ x: reviewer("review", "@a"), y: reviewer("reviewed", "@b") }, { join: "all" }),
    );
    expect(Object.keys(graph.nodes)).toHaveLength(3);
    expect(Object.values(graph.nodes).filter(({ kind }) => kind === "gate")).toHaveLength(1);
  });
});

describe("a review replay as it is driven", () => {
  const driven = async (
    ends: ReadonlyArray<End>,
    more: Parameters<typeof councilWorld>[2] = {},
    flow: Flow = FULL,
  ) => {
    const graph = await of(flow);
    const { log, stage } = await councilWorld(flow, ends, { graph, replay: REPLAY, ...more });
    return { log, stage, run: summaryOf(log)! };
  };
  const last = (log: Awaited<ReturnType<typeof driven>>["log"]) =>
    log.slice(-2).map(({ type }) => type);

  it("starts the reviewers alone, on the base tree of its run, and ends at its Gate", async () => {
    const { log, run } = await driven([
      ["c_a", "approved", says([place(3)])],
      ["c_b", "approved", says([])],
    ]);
    // The Gate has a start of its own, and no AI.
    expect(eventsOf(log, "node.started").map(({ nodeId }) => nodeId)).toEqual([
      "c_a",
      "c_b",
      "reviewed",
    ]);
    expect(eventsOf(log, "check.finished")).toEqual([]);
    expect(last(log)).toEqual(["gate.opened", "run.cancelled"]);
    expect(run.findings!.solo).toHaveLength(1);
  });

  it("tells them which files the change is of, though its run begins from the change", async () => {
    const changed = (from: string, to: string) => (from === to ? [] : [`${from}..${to}`]);
    const ends: ReadonlyArray<End> = [
      ["c_a", "approved", says([])],
      ["c_b", "approved", says([])],
    ];
    const replay = { ...REPLAY, baseTreeSha: "before" };
    const { stage } = await driven(ends, { changed, replay });
    for (const name of ["c_a", "c_b"]) {
      const { input } = stage.asked.get(name)!;
      expect(input.changed).toEqual({
        since: "run",
        files: [{ path: `before..${ENV.baseTreeSha}`, status: "modified" }],
      });
      // It is their first and only round.
      expect(input).not.toHaveProperty("prior");
      expect(input.ports).toEqual([]);
      expect(input.checks).toEqual([]);
      expect(input.gates).toEqual([]);
    }
  });

  it.each([
    ["one says no", "approved", "rejected"],
    ["all say no", "rejected", "rejected"],
  ])("hears every reviewer out: %s", async (_name, a, b) => {
    const { log, run } = await driven([
      ["c_a", a, says([place(3)])],
      ["c_b", b, says([place(3), place(8)])],
    ]);
    expect(last(log)).toEqual(["gate.opened", "run.cancelled"]);
    expect(run.reviews.map(({ outcome }) => outcome)).toEqual([a, b]);
    expect(run.findings!.agreed).toHaveLength(1);
    expect(run.findings!.solo).toHaveLength(1);
  });

  it.each(["approved", "rejected"])(
    "says who gave no answer where another did: %s",
    async (port) => {
      const { log, run } = await driven([["c_a", port, says([])], { fail: "c_b" }]);
      expect(last(log)).toEqual(["gate.opened", "run.cancelled"]);
      expect(run.findings!.unread).toMatchObject([{ nodeId: "c_b" }]);
      expect(run.reviews[1]).toMatchObject({ nodeId: "c_b", outcome: "timeout" });
    },
  );

  it("stops at a spent quota, and comes to no Gate without that review", async () => {
    const { log, run } = await driven([["c_b", "approved", says([])]], {
      quota: true,
      settings: { onMissing: "suspend" },
      spent: ["c"],
    });
    expect(eventsOf(log, "gate.opened")).toEqual([]);
    expect(run.end).toMatchObject({ _tag: "unfinished", held: { mode: "suspended" } });
  });

  it("works of one reviewer, and of one whose ports are its own", async () => {
    const alone = seq(aiStep("m"), reviewer("look", "@a"), gate);
    const { log, run } = await driven([["look"]], {}, alone);
    expect(last(log)).toEqual(["gate.opened", "run.cancelled"]);
    expect(run.findings!.unstructured).toMatchObject([{ nodeId: "look" }]);
  });

  it("is of every council of the case", async () => {
    const more = council({ id: "d", reviewers: { c: { role: "@c" } }, timeoutMs: 1000 });
    const graph = await of(seq(aiStep("m"), two("c"), more, gate));
    expect(Object.keys(graph.nodes).slice(0, 3)).toEqual(["c_a", "c_b", "d_c"]);
  });
});
