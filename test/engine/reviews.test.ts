import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { drive } from "../../src/engine/drive.ts";
import { type Plan, policyDigestOf } from "../../src/engine/plan.ts";
import {
  begunIn,
  comparedFor,
  councilsAround,
  councilsUnder,
  reviewsOf,
} from "../../src/engine/reviews.ts";
import { type EngineState, foldEvents } from "../../src/engine/trail.ts";
import { regionIndex } from "../../src/engine/region.ts";
import { compileGraph, loop, map, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import type { Cast, Flow, StepDef } from "../../src/ir/types.ts";
import { nodeKey } from "../../src/reducer/reduce-run.ts";
import type { DurableEvent, EventDraft, Seg } from "../../src/schema/types.ts";
import { append } from "../../src/store/events.ts";
import { WriteSql } from "../../src/store/sql.ts";
import {
  CAST,
  REVIEW,
  aiStep,
  two,
  gate,
  inCouncil,
  place,
  says,
  councilWorld,
  eventsOf,
  idsOf,
  type Severity,
  type End,
} from "../support/council-world.ts";
import { toldAt } from "../../src/surface/findings.ts";
import { created } from "../support/created.ts";
import { ENV } from "../support/hand-log.ts";
import { withStore } from "../support/harness.ts";
import { customAi, STRICT_OBJ as S } from "../support/sim-plans.ts";
import { logOf, makeStage, settle } from "../support/stage.ts";

/*
 * What the driver records of a council's findings as it joins, and who is told of it
 * (docs/design/m4-council-replay.md §3), in a run that recorded review settings.
 */

const { "@c": _, ...CAST_TWO } = CAST;

/** The reviews of the council `c`, where the run is after `log`. */
const reviewsAt = (plan: Plan, cast: Cast, log: ReadonlyArray<DurableEvent>) =>
  reviewsOf(plan, cast, foldEvents("r", log), log, [{ scope: [], nodeId: "c" }]).flatMap(
    ({ peers }) => peers.flatMap(({ reviews }) => reviews),
  );

describe("a council that joins", () => {
  const flow = seq(aiStep("m"), two("c"), gate);

  it("records what its reviews found, with the join and of the tree they read", async () => {
    const { stage, log } = await councilWorld(flow, [
      ["m"],
      ["c_a", "approved", says([place(3)])],
      ["c_b", "approved", says([place(3), place(5)], "major", [place(1, { path: "b.ts" })])],
    ]);
    const [join] = eventsOf(log, "join.resolved");
    const [said, ...more] = eventsOf(log, "findings.reconciled");
    const [a, b] = [idsOf(log, "c_a")[0]!, idsOf(log, "c_b")[0]!];
    // Alike in all else, they stand in the order of their executions' ids.
    const both = [`${a}#0`, `${b}#0`].toSorted();
    expect(more).toEqual([]);
    expect(said).toMatchObject({ seq: join!.seq + 1, ts: join!.ts, scope: [], nodeId: "c" });
    expect(said!.data).toEqual({
      v: 1,
      agreed: both.slice(0, 1),
      solo: [`${b}#1`],
      contested: [],
      groups: [
        { kind: "solo", members: [`${b}#1`] },
        { kind: "agreed", members: both },
      ],
      unread: [],
      unstructured: [],
    });
    expect(stage.read).toEqual([{ treeSha: "tree-m0", paths: ["a.ts", "b.ts"] }]);
    expect(eventsOf(log, "gate.opened")[0]!.data.findings).toEqual(said!.data);
    expect(stage.shownFindings).toEqual([said!.data]);
  });

  it("records nothing, and is what it was, in a run without review settings", async () => {
    const ends: ReadonlyArray<End> = [
      ["m"],
      ["c_a", "approved", says([place(3)])],
      ["c_b", "approved", says([place(3)])],
    ];
    const { stage, log } = await councilWorld(flow, ends, { review: undefined });
    expect(eventsOf(log, "findings.reconciled")).toEqual([]);
    expect(eventsOf(log, "gate.opened")[0]!.data).not.toHaveProperty("findings");
    expect(stage.read).toEqual([]);
    const { log: other } = await councilWorld(flow, ends);
    const rest = other.filter((e) => e.type !== "findings.reconciled").map((e) => e.type);
    expect(log.map((e) => e.type)).toEqual(rest);
  });

  it("names a review that failed as unread, and one of another form", async () => {
    const other = step({
      ...customAi("free", "@b"),
      station: "council_room",
      workspace: "readonly",
      portJsonSchemas: { approved: S },
    } as StepDef);
    const mixed = par({ ...inCouncil("c"), f: other }, { id: "c", join: "allSettled" });
    const { log } = await councilWorld(seq(aiStep("m"), mixed, gate), [
      ["m"],
      { fail: "c_b" },
      // Words of the known form through a port of another are none.
      ["free", "approved", says([place(3)])],
      ["c_a", "approved", says([place(3)])],
    ]);
    const { data } = eventsOf(log, "findings.reconciled")[0]!;
    expect(data.unread).toEqual([
      { nodeId: "c_b", scope: [{ kind: "par", node: "c", branch: "b" }] },
    ]);
    expect(data.unstructured).toEqual([
      { nodeId: "free", scope: [{ kind: "par", node: "c", branch: "f" }] },
    ]);
    expect(data.solo).toHaveLength(1);
  });

  it("names one that never began, for what it waited for failed", async () => {
    const branches = {
      a: inCouncil("c").a,
      b: seq(aiStep("prep", { workspace: "readonly" }), inCouncil("c").b),
    };
    const { log } = await councilWorld(
      seq(aiStep("m"), par(branches, { id: "c", join: "allSettled" }), gate),
      [["m"], { fail: "prep" }, ["c_a", "approved", says([])]],
    );
    expect(eventsOf(log, "findings.reconciled")[0]!.data.unread).toEqual([
      { nodeId: "c_b", scope: [{ kind: "par", node: "c", branch: "b" }] },
    ]);
  });

  it("counts one that submitted and is not done as unread", async () => {
    const { log, graph } = await councilWorld(flow, [
      ["m"],
      ["c_a", "approved", says([])],
      ["c_b", "approved", says([place(3)])],
    ]);
    const plan = { ir: graph, index: regionIndex(graph) } as Plan;
    const known = (until: DurableEvent["type"]) => {
      const at = log.findIndex((e) => e.nodeId === "c_b" && e.type === until);
      return reviewsAt(plan, CAST, log.slice(0, at + 1)).map((r) => r.submission !== undefined);
    };
    expect(known("exec.sealing")).toEqual([true, false]);
    expect(known("node.completed")).toEqual([true, true]);
  });

  it("hears a review in a loop inside a branch once, in its last round", async () => {
    const { a, b } = inCouncil("c");
    const twice = loop({ id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 2 }, b, {
      repeatOn: ["rejected"],
    });
    const { log } = await councilWorld(
      seq(aiStep("m"), par({ a, b: twice }, { id: "c", join: "allSettled" }), gate),
      [
        ["m"],
        ["c_a", "approved", says([])],
        ["c_b", "rejected", says([place(3)])],
        ["c_b", "approved", says([place(4)])],
      ],
    );
    expect(eventsOf(log, "findings.reconciled").map((e) => e.data)).toMatchObject([
      { solo: [`${idsOf(log, "c_b")[1]}#0`], unread: [] },
    ]);
  });

  it("goes by the vendor a review ran on, not the one its role names first", async () => {
    const { log, graph } = await councilWorld(flow, [
      ["m"],
      ["c_a", "approved", says([])],
      ["c_b", "approved", says([])],
    ]);
    const plan = { ir: graph, index: regionIndex(graph) } as Plan;
    const cast = { ...CAST, "@b": { ...CAST["@b"]!, fallback: CAST["@a"]! } } as Cast;
    const binding = { index: 1, vendor: "anthropic", model: "m-c" };
    const moved = log.map((e) =>
      e.type === "node.started" && e.nodeId === "c_b" ? { ...e, data: { ...e.data, binding } } : e,
    ) as ReadonlyArray<DurableEvent>;
    const vendors = (of: ReadonlyArray<DurableEvent>) =>
      reviewsAt(plan, cast, of).map((r) => r.vendor);
    expect(vendors(log)).toEqual(["anthropic", "openai"]);
    expect(vendors(moved)).toEqual(["anthropic", "anthropic"]);
  });

  it("never sets reviews of two trees against each other", async () => {
    const { a, b } = inCouncil("c");
    const own = { a, b: seq(aiStep("mb", { workspace: "isolated_write" }), b) };
    const { stage, log } = await councilWorld(
      seq(aiStep("m"), par(own, { id: "c", join: "allSettled" }), gate),
      [["m"], ["mb"], ["c_a", "approved", says([place(3)])], ["c_b", "approved", says([place(3)])]],
    );
    const { data } = eventsOf(log, "findings.reconciled")[0]!;
    expect(data).toMatchObject({ agreed: [], contested: [] });
    expect(data.solo).toHaveLength(2);
    expect(stage.read.map((r) => r.treeSha).toSorted()).toEqual(["tree-m0", "tree-mb1"]);
  });

  it("leaves out a shadow, inside it and around it", async () => {
    const { a, b } = inCouncil("c");
    const inside = par({ a, s: shadow(b) }, { id: "c", join: "allSettled" });
    const { log } = await councilWorld(seq(aiStep("m"), inside, gate), [
      ["m"],
      ["c_b", "approved", says([place(3)])],
      ["c_a", "approved", says([place(3)])],
    ]);
    expect(eventsOf(log, "findings.reconciled").map((e) => e.data)).toMatchObject([
      { agreed: [], solo: [`${idsOf(log, "c_a")[0]}#0`], unread: [] },
    ]);
    const around = par({ m: aiStep("x"), s: shadow(two("c")) }, { id: "p", join: "all" });
    const { log: other } = await councilWorld(seq(around, gate), [
      ["c_a", "approved", says([place(3)])],
      ["c_b", "approved", says([place(3)])],
      ["x"],
    ]);
    expect(eventsOf(other, "gate.opened")).toHaveLength(1);
    expect(eventsOf(other, "findings.reconciled")).toEqual([]);
  });

  it("places nothing without a way to read the tree, and a live run stops there", async () => {
    const ends: ReadonlyArray<End> = [
      ["m"],
      ["c_a", "approved", says([place(3)])],
      ["c_b", "approved", says([])],
    ];
    const { log } = await councilWorld(flow, ends, { files: false });
    expect(eventsOf(log, "findings.reconciled")[0]!.data.groups).toMatchObject([
      { marks: ["unplaced"] },
    ]);
    const { log: live } = await councilWorld(flow, ends, { files: false, live: true });
    expect(eventsOf(live, "join.resolved")).toEqual([]);
    expect(eventsOf(live, "run.failed")).toHaveLength(1);
    expect(JSON.stringify(eventsOf(live, "run.failed")[0]!.data)).toContain("read the tree");
  });
});

const readonlyAi = (id: string) => aiStep(id, { workspace: "readonly" });
const each = (flow: Flow, more: object = {}) =>
  map({ sourceId: "s" }, flow, { id: "each", keySelectorId: "path", maxItems: 4, ...more });
const inKey = (key: string) => ({ kind: "map", node: "each", key });
const inBranch = (node: string, branch: string) => ({ kind: "par", node, branch });
/** Of each record: whose it is, and who gave nothing. */
const recorded = (log: ReadonlyArray<DurableEvent>) =>
  eventsOf(log, "findings.reconciled").map(({ nodeId, data }) => [
    nodeId,
    data.unread!.map((one) => one.nodeId),
  ]);

describe("a review that is due and did not come (M4-4b-2 audit)", () => {
  it("is named for each item of a map, though another item's came", async () => {
    const { a, b } = inCouncil("c");
    const flow = par({ a, b: each(seq(readonlyAi("prep"), b)) }, { id: "c", join: "allSettled" });
    const { log } = await councilWorld(seq(aiStep("m"), flow, gate), [
      ["m"],
      ["c_a", "approved", says([])],
      { fail: "prep@k1" },
      ["prep@k2"],
      ["c_b@k2", "approved", says([])],
    ]);
    expect(eventsOf(log, "gate.opened")[0]!.data.findings!.unread).toEqual([
      { nodeId: "c_b", scope: [inBranch("c", "b"), inKey("k1")] },
    ]);
  });

  it("is named with its whole council where that never began", async () => {
    const outer = par(
      { x: seq(readonlyAi("prep"), two("c")), y: two("d") },
      { id: "o", join: "allSettled" },
    );
    const { log } = await councilWorld(seq(aiStep("m"), outer, gate), [
      ["m"],
      { fail: "prep" },
      ["d_a", "approved", says([])],
      ["d_b", "approved", says([])],
    ]);
    expect(recorded(log)).toEqual([
      ["d", []],
      ["c", ["c_a", "c_b"]],
    ]);
    const { unread } = eventsOf(log, "gate.opened")[0]!.data.findings!;
    expect(unread).toEqual(
      ["a", "b"].map((name) => ({
        nodeId: `c_${name}`,
        scope: [inBranch("o", "x"), inBranch("c", name)],
      })),
    );
  });

  it("does not take with it what the others of its council submitted", async () => {
    const outer = par({ x: two("c"), y: readonlyAi("y") }, { id: "o", join: "any" });
    const { log } = await councilWorld(seq(aiStep("m"), outer, gate), [
      ["m"],
      ["c_a", "rejected", says([place(3)], "blocker")],
      ["y"],
    ]);
    const [said] = eventsOf(log, "findings.reconciled");
    expect(recorded(log)).toEqual([["c", ["c_b"]]]);
    expect(said!.seq).toBe(eventsOf(log, "join.resolved")[0]!.seq + 1);
    expect(eventsOf(log, "gate.opened")[0]!.data.findings).toEqual(said!.data);
    expect(said!.data.solo).toEqual([`${idsOf(log, "c_a")[0]}#0`]);
  });

  it("is recorded once, however many joins are around it", async () => {
    const inner = par({ x: two("c"), y: readonlyAi("y") }, { id: "i", join: "any" });
    const outer = par({ x: inner, z: readonlyAi("z") }, { id: "o", join: "all" });
    const { log } = await councilWorld(seq(aiStep("m"), outer, gate), [["m"], ["y"], ["z"]]);
    expect(eventsOf(log, "join.resolved").map((e) => e.nodeId)).toEqual(["i", "o"]);
    expect(recorded(log)).toEqual([["c", ["c_a", "c_b"]]]);
  });

  it("is named in each item of a map around its council, and once where none was named", async () => {
    const inMap = par(
      { x: each(seq(readonlyAi("prep"), two("c"))), y: readonlyAi("y") },
      { id: "o", join: "any" },
    );
    const { log } = await councilWorld(seq(aiStep("m"), inMap, gate), [["m"], ["prep@k1"], ["y"]]);
    expect(eventsOf(log, "findings.reconciled").map((e) => e.scope)).toEqual([
      [inBranch("o", "x"), inKey("k1")],
      [inBranch("o", "x"), inKey("k2")],
    ]);
    const before = par(
      { x: seq(readonlyAi("prep"), each(two("c"))), y: readonlyAi("y") },
      { id: "o", join: "any" },
    );
    const { log: early } = await councilWorld(seq(aiStep("m"), before, gate), [["m"], ["y"]]);
    expect(eventsOf(early, "findings.reconciled").map((e) => e.scope)).toEqual([
      [inBranch("o", "x")],
    ]);
  });

  it("is shown at a Gate inside the par it is in, with what was submitted there", async () => {
    const { a, b } = inCouncil("c");
    const flow = par({ a, g: gate, b }, { id: "c", join: "allSettled", maxConcurrent: 1 });
    const { log } = await councilWorld(seq(aiStep("m"), flow), [
      ["m"],
      ["c_a", "approved", says([place(3)], "blocker")],
      ["c_b", "approved", says([])],
    ]);
    expect(eventsOf(log, "gate.opened")[0]!.data.findings).toMatchObject({
      solo: [`${idsOf(log, "c_a")[0]}#0`],
      unread: [{ nodeId: "c_b" }],
    });
    expect(recorded(log)).toEqual([["c", []]]);
    // What a person is shown there has its words.
    const told = toldAt(log, eventsOf(log, "gate.opened")[0]!.data.gateId)!;
    expect(told.groups.map((g) => g.members[0]!.by.nodeId)).toEqual(["c_a"]);
    expect(told.unread.map((one) => one.nodeId)).toEqual(["c_b"]);
  });

  it("is no lack at a Gate that comes before its council", async () => {
    const flow = par({ g: gate, y: two("c") }, { id: "o", join: "allSettled", maxConcurrent: 1 });
    const { log } = await councilWorld(seq(aiStep("m"), flow), [["m"]]);
    expect(eventsOf(log, "gate.opened")[0]!.data).not.toHaveProperty("findings");
  });

  it("is named once where its council was in a loop that never began", async () => {
    const again = loop(
      { id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 2 },
      two("c"),
      { repeatOn: ["rejected"] },
    );
    const outer = par(
      { x: seq(readonlyAi("prep"), again), y: readonlyAi("y") },
      { id: "o", join: "any" },
    );
    const { log } = await councilWorld(seq(aiStep("m"), outer, gate), [["m"], ["y"]]);
    expect(recorded(log)).toEqual([["c", ["c_a", "c_b"]]]);
  });

  it("is named where a council around it joins without it", async () => {
    const { a, b } = inCouncil("c");
    const outer = par({ a, x: seq(readonlyAi("prep"), two("d")), b }, { id: "c", join: "any" });
    const { log } = await councilWorld(seq(aiStep("m"), outer, gate), [
      ["m"],
      ["c_a", "approved", says([])],
    ]);
    expect(recorded(log)).toEqual([
      ["c", ["c_b"]],
      ["d", ["d_a", "d_b"]],
    ]);
  });

  it("takes the place of what its council said in the round before", async () => {
    const inside = par(
      { x: seq(readonlyAi("prep"), each(two("c"))), y: two("d") },
      { id: "o", join: "allSettled" },
    );
    const flow = loop(
      { id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 2 },
      seq(aiStep("m"), inside, two("e")),
      { repeatOn: ["rejected"] },
    );
    const none = says([]);
    const { stage } = await councilWorld(seq(flow, aiStep("next"), gate), [
      ["m"],
      ["prep"],
      ...["c_a@k1", "c_b@k1", "c_a@k2", "c_b@k2"].map(
        (name) => [name, "approved", says([place(3)])] as const,
      ),
      ["d_a", "approved", none],
      ["d_b", "approved", none],
      ["e_a", "rejected", none],
      ["e_b", "rejected", none],
      ["m"],
      { fail: "prep" },
      ["d_a", "approved", none],
      ["d_b", "approved", none],
      ["e_a", "approved", none],
      ["e_b", "approved", none],
    ]);
    const { findings } = stage.asked.get("next")!.input;
    expect(findings!.groups).toEqual([]);
    expect(findings!.unread.map((one) => one.nodeId)).toEqual(["c_a", "c_b"]);
  });
});

describe("reviews of a map's items", () => {
  it("are set against each other only where they read the same item", async () => {
    const { a, b } = inCouncil("c");
    const flow = par({ a: each(seq(a, b)), w: readonlyAi("w") }, { id: "p", join: "allSettled" });
    const { log } = await councilWorld(seq(aiStep("m"), flow, gate), [
      ["m"],
      ["w"],
      ["c_a@k1", "approved", says([place(1), place(5)])],
      ["c_a@k2", "approved", says([])],
      ["c_b@k1", "approved", says([place(5)])],
      ["c_b@k2", "approved", says([place(1)])],
    ]);
    const { data } = eventsOf(log, "findings.reconciled")[0]!;
    expect(data.agreed).toHaveLength(1);
    expect(data.solo).toHaveLength(2);
  });

  it.each([{ sourceId: "t" }, { keySelectorId: "other" }])(
    "are of different things where two maps are not of the same files: %o",
    async (over) => {
      const { a, b } = inCouncil("c");
      const { sourceId = "s", ...more } = over as { sourceId?: string };
      const other = map({ sourceId }, b, {
        id: "other",
        keySelectorId: "path",
        maxItems: 4,
        ...more,
      });
      const flow = par({ a: each(a), b: other }, { id: "c", join: "allSettled" });
      const { log } = await councilWorld(
        seq(aiStep("m"), flow, gate),
        [["m"], ["c_a@k1", "approved", says([place(1)])], ["c_b@k1", "approved", says([place(1)])]],
        { keys: ["k1"] },
      );
      const { data } = eventsOf(log, "findings.reconciled")[0]!;
      expect(data.agreed).toEqual([]);
      expect(data.solo).toHaveLength(2);
    },
  );

  it("that gave none are named in the order of their places, not item by item", async () => {
    const { a, b } = inCouncil("c");
    const flow = par({ a: each(a), b: each(b, { id: "other" }) }, { id: "c", join: "allSettled" });
    const names = ["c_b@k2", "c_a@k2", "c_b@k1", "c_a@k1"];
    const { log } = await councilWorld(seq(aiStep("m"), flow, gate), [
      ["m"],
      ...names.map((fail) => ({ fail })),
    ]);
    const { unread } = eventsOf(log, "findings.reconciled")[0]!.data;
    expect(
      unread!.map(({ nodeId, scope }) => {
        const item = scope.at(-1)!;
        return `${nodeId}@${item.kind === "map" ? item.key : ""}`;
      }),
    ).toEqual(["c_a@k1", "c_a@k2", "c_b@k1", "c_b@k2"]);
  });

  it("are of the same item in two maps of the same files", async () => {
    const { a, b } = inCouncil("c");
    const flow = par({ a: each(a), b: each(b, { id: "other" }) }, { id: "c", join: "allSettled" });
    const { log } = await councilWorld(seq(aiStep("m"), flow, gate), [
      ["m"],
      ["c_a@k1", "approved", says([place(1)])],
      ["c_a@k2", "approved", says([])],
      ["c_b@k1", "approved", says([place(1)])],
      ["c_b@k2", "approved", says([place(1)])],
    ]);
    const { data } = eventsOf(log, "findings.reconciled")[0]!;
    expect(data.agreed).toHaveLength(1);
    expect(data.solo).toHaveLength(1);
  });
});

describe("the tree a council's quotes are looked for in", () => {
  const ends: ReadonlyArray<End> = [
    ["m"],
    ["c_a", "approved", says([place(3)])],
    ["c_b", "approved", says([])],
  ];
  const flow = seq(aiStep("m"), two("c"), gate);

  it("is the one a par before it wrote, once that par is over", async () => {
    const before = par(
      { w: aiStep("mw", { workspace: "write_exclusive" }), r: readonlyAi("r") },
      { id: "p", join: "all" },
    );
    const { stage } = await councilWorld(seq(before, two("c"), gate), [
      ["mw"],
      ["r"],
      ...ends.slice(1),
    ]);
    expect(stage.read.map((r) => r.treeSha)).toEqual(["tree-mw1"]);
  });

  it("is read once more, a little later, when it cannot be read", async () => {
    let tries = 0;
    const files = () => ((tries += 1) === 1 ? undefined : { "a.ts": "\n\nline 3;" });
    const { log } = await councilWorld(flow, [...ends, { ms: 1000 }], { files });
    expect(tries).toBe(2);
    expect(eventsOf(log, "findings.reconciled")[0]!.data.groups).toEqual([
      { kind: "solo", members: [`${idsOf(log, "c_a")[0]}#0`] },
    ]);
    expect(eventsOf(log, "run.completed")).toHaveLength(1);
  });

  it("stops the run where it cannot be read then either", async () => {
    let tries = 0;
    const files = () => {
      tries += 1;
      return undefined;
    };
    const { log } = await councilWorld(flow, [...ends, { ms: 60_000 }], { files });
    expect(tries).toBe(2);
    expect(eventsOf(log, "join.resolved")).toEqual([]);
    expect(eventsOf(log, "run.failed")).toHaveLength(1);
  });
});

describe("a Gate", () => {
  it("shows every council of its round, the gravest finding first", async () => {
    const flow = seq(aiStep("m"), two("c"), two("d"), gate);
    const { log } = await councilWorld(flow, [
      ["m"],
      ["c_a", "approved", says([place(1)], "minor")],
      ["c_b", "approved", says([], "minor", [place(1)])],
      { fail: "d_a" },
      ["d_b", "approved", says([place(2)], "blocker")],
    ]);
    const { findings } = eventsOf(log, "gate.opened")[0]!.data;
    const [c, d] = [idsOf(log, "c_a")[0], idsOf(log, "d_b")[0]];
    expect(findings).toEqual({
      v: 1,
      agreed: [],
      solo: [`${d}#0`],
      contested: [`${c}#0`],
      groups: [
        { kind: "solo", members: [`${d}#0`], marks: ["verdict_mismatch"] },
        { kind: "contested", members: [`${c}#0`] },
      ],
      unread: [{ nodeId: "d_a", scope: [{ kind: "par", node: "d", branch: "a" }] }],
      unstructured: [],
    });
  });

  it("shows what is contested before the rest as grave, else in the order of the flow", async () => {
    const both = par({ x: two("c"), y: two("d") }, { id: "p", join: "all" });
    const { log } = await councilWorld(seq(aiStep("m"), both, two("e"), gate), [
      ["m"],
      ["d_a", "approved", says([place(1)])],
      ["d_b", "approved", says([])],
      ["c_a", "approved", says([place(1)])],
      ["c_b", "approved", says([])],
      ["e_a", "approved", says([place(1)])],
      ["e_b", "approved", says([], "major", [place(1)])],
    ]);
    const { findings } = eventsOf(log, "gate.opened")[0]!.data;
    const [c, d, e] = ["c_a", "d_a", "e_a"].map((name) => `${idsOf(log, name)[0]}#0`);
    expect(findings!.groups!.map((g) => g.members)).toEqual([[e], [c], [d]]);
  });

  it("shows nothing of a round before its own but that its reviews have not looked again", async () => {
    const round = loop(
      { id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 2 },
      seq(aiStep("m"), gate, two("c")),
      { repeatOn: ["rejected"] },
    );
    const { log } = await councilWorld(round, [
      ["m"],
      ["c_a", "rejected", says([place(3)])],
      ["c_b", "rejected", says([place(3)])],
      ["m"],
    ]);
    expect(eventsOf(log, "findings.reconciled")).toHaveLength(1);
    const [first, second] = eventsOf(log, "gate.opened").map(({ data }) => data.findings);
    expect(first).toBeUndefined();
    // What they found is open still, and nobody is to approve unaware of it (M4-4a-3 audit, C1).
    expect(second).toMatchObject({ agreed: [], solo: [], contested: [], groups: [] });
    expect(second!.unread!.map(({ nodeId }) => nodeId)).toEqual(["c_a", "c_b"]);
  });

  it("shows those of each item of a map", async () => {
    const each = map({ sourceId: "s" }, two("c"), {
      id: "each",
      keySelectorId: "path",
      maxItems: 4,
    });
    const { log } = await councilWorld(seq(aiStep("m"), each, gate), [
      ["m"],
      ["c_a@k1", "approved", says([place(1)])],
      ["c_a@k2", "approved", says([place(1)])],
      ["c_b@k2", "approved", says([place(1)])],
      ["c_b@k1", "approved", says([])],
    ]);
    expect(eventsOf(log, "findings.reconciled")).toHaveLength(2);
    const { findings } = eventsOf(log, "gate.opened")[0]!.data;
    expect(findings).toMatchObject({ agreed: [expect.any(String)], solo: [expect.any(String)] });
  });

  it("lists 100 groups of several councils, and counts the rest", async () => {
    const flow = seq(aiStep("m"), two("c"), two("d"), gate);
    const whole = (n: number) => Array.from({ length: n }, () => place(1, { lines: null }));
    const { log } = await councilWorld(flow, [
      ["m"],
      ["c_a", "approved", says(whole(60))],
      ["c_b", "approved", says([])],
      ["d_a", "approved", says(whole(60), "blocker")],
      ["d_b", "approved", says([])],
    ]);
    const { findings } = eventsOf(log, "gate.opened")[0]!.data;
    expect(findings).toMatchObject({ more: 20 });
    expect(findings!.groups).toHaveLength(100);
    expect(findings!.solo).toHaveLength(120);
    const d = idsOf(log, "d_a")[0]!;
    expect(findings!.solo.slice(0, 60).every((id) => id.startsWith(`${d}#`))).toBe(true);
    expect(findings!.groups!.slice(0, 60).every((g) => g.members[0]!.startsWith(`${d}#`))).toBe(
      true,
    );
  });
});

describe("the next AI", () => {
  const again = loop(
    { id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 2 },
    seq(aiStep("m"), two("c")),
    { repeatOn: ["rejected"] },
  );

  it("is told in words, by the step and number of each, and only of the last round", async () => {
    const { stage, log } = await councilWorld(seq(again, aiStep("next"), gate), [
      ["m"],
      ["c_a", "rejected", says([place(3)])],
      ["c_b", "rejected", says([place(3)], "blocker")],
    ]);
    const member = (id: string, name: string, severity: Severity) => ({
      nodeId: id,
      scope: [
        expect.objectContaining({ kind: "loop", iteration: 1 }),
        { kind: "par", node: "c", branch: name },
      ],
      number: 0,
      finding: { ...place(3), severity, claim: "it breaks", evidence: "e" },
    });
    const { input } = stage.asked.get("m")!;
    expect(input.findings).toEqual({
      groups: [
        {
          kind: "agreed",
          members: [member("c_b", "b", "blocker"), member("c_a", "a", "major")],
        },
      ],
      unread: [],
      unstructured: [],
    });
    expect(eventsOf(log, "findings.reconciled")).toHaveLength(1);
  });

  it("is told of nothing older, and a Gate neither", async () => {
    const { stage, log } = await councilWorld(seq(again, aiStep("next"), gate), [
      ["m"],
      ["c_a", "rejected", says([place(3)])],
      ["c_b", "rejected", says([place(3)])],
      ["m"],
      ["c_a", "approved", says([place(4)])],
      ["c_b", "approved", says([])],
      ["next"],
    ]);
    const last = `${idsOf(log, "c_a")[1]}#0`;
    expect(stage.asked.get("next")!.input.findings!.groups).toMatchObject([
      { kind: "solo", members: [{ nodeId: "c_a", finding: { lines: { from: 4 } } }] },
    ]);
    expect(eventsOf(log, "gate.opened")[0]!.data.findings).toMatchObject({
      agreed: [],
      solo: [last],
    });
  });

  it("is told of no item its map has no more", async () => {
    const keys = ["k1", "k2"];
    const each = map({ sourceId: "s" }, two("c"), {
      id: "each",
      keySelectorId: "path",
      maxItems: 4,
    });
    const flow = loop(
      { id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 2 },
      seq(aiStep("m"), each),
      { repeatOn: ["rejected"] },
    );
    const { stage } = await councilWorld(
      seq(flow, aiStep("next"), gate),
      [
        ["m"],
        ["c_a@k1", "rejected", says([place(1)])],
        ["c_b@k1", "rejected", says([])],
        ["c_a@k2", "rejected", says([place(2)])],
        ["c_b@k2", "rejected", says([])],
        () => keys.shift(),
        ["m"],
        ["c_a@k2", "approved", says([place(3), place(4)])],
        ["c_b@k2", "approved", says([])],
      ],
      { keys },
    );
    const { groups } = stage.asked.get("next")!.input.findings!;
    expect(groups.map((g) => g.members.map((m) => m.finding.lines!.from))).toEqual([[3], [4]]);
  });

  it("is told of a review that gave none, though the rest found nothing", async () => {
    const { stage } = await councilWorld(seq(aiStep("m"), two("c"), aiStep("next")), [
      ["m"],
      ["c_a", "approved", says([])],
      { fail: "c_b" },
    ]);
    expect(stage.asked.get("next")!.input.findings).toMatchObject({
      groups: [],
      unread: [{ nodeId: "c_b" }],
    });
  });

  it("is told nothing when nothing was found, nor is a review, nor one beside", async () => {
    const quiet = await councilWorld(seq(aiStep("m"), two("c"), aiStep("next")), [
      ["m"],
      ["c_a", "approved", says([])],
      ["c_b", "approved", says([])],
    ]);
    expect(quiet.stage.asked.get("next")!.input).not.toHaveProperty("findings");
    const second = await councilWorld(seq(aiStep("m"), two("c"), two("d")), [
      ["m"],
      ["c_a", "approved", says([place(3)])],
      ["c_b", "approved", says([])],
    ]);
    expect(second.stage.asked.get("d_a")!.input).not.toHaveProperty("findings");
    const beside = par(
      {
        x: two("c"),
        y: seq(aiStep("w", { workspace: "readonly" }), aiStep("v", { workspace: "readonly" })),
      },
      { id: "p", join: "all" },
    );
    const third = await councilWorld(seq(aiStep("m"), beside), [
      ["m"],
      ["c_a", "approved", says([place(3)])],
      ["c_b", "approved", says([])],
      ["w"],
    ]);
    expect(eventsOf(third.log, "findings.reconciled")).toHaveLength(1);
    expect(third.stage.asked.get("v")!.input).not.toHaveProperty("findings");
  });
});

describe("a run that recorded no review settings", () => {
  it("tells nobody of findings its log has all the same", async () => {
    const seen = await withStore(
      Effect.gen(function* () {
        const graph = yield* Effect.orDie(
          compileGraph(seq(aiStep("m"), two("c"), aiStep("next"), gate)),
        );
        const policy = { visibility: "private", reviewIndependence: "context" } as const;
        const policyDigest = yield* policyDigestOf(policy);
        yield* append("r", [
          created({ graph, cast: CAST_TWO, policy, policyDigest, env: ENV }),
          { type: "run.started", scope: [], data: {} },
          {
            type: "findings.reconciled",
            scope: [],
            nodeId: "c",
            data: { agreed: [], solo: ["x#0"], contested: [] },
          } as EventDraft,
        ]);
        const stage = yield* makeStage();
        yield* stage.drive();
        for (const end of [["m"], ["c_a", "approved", says([])], ["c_b", "approved", says([])]]) {
          stage.end(...(end as [string, string, unknown]));
          yield* settle;
        }
        const { input } = stage.asked.get("next")!;
        stage.end("next");
        yield* settle;
        return { input, log: yield* logOf() };
      }),
    );
    expect(seen.input).not.toHaveProperty("findings");
    expect(eventsOf(seen.log, "gate.opened")[0]!.data).not.toHaveProperty("findings");
  });
});

describe("a run another version of the factory wrote", () => {
  const NONE = { agreed: [], solo: [], contested: [], groups: [], unread: [], unstructured: [] };
  const SAID = { type: "findings.reconciled", scope: [], nodeId: "c", data: { v: 1, ...NONE } };
  /** Resumes a run whose log has `known` written as another version would. */
  const resume = (known: string, written: string) =>
    withStore(
      Effect.gen(function* () {
        const graph = yield* Effect.orDie(compileGraph(seq(aiStep("m"), gate)));
        const policy = { visibility: "private" } as const;
        const policyDigest = yield* policyDigestOf(policy);
        const start = created({ graph, cast: CAST, policy, policyDigest, env: ENV });
        yield* append("r", [
          { ...start, data: { ...(start.data as object), review: REVIEW } } as EventDraft,
          { type: "run.started", scope: [], data: {} },
          SAID as EventDraft,
        ]);
        yield* WriteSql.use(
          (sql) =>
            sql`UPDATE events SET envelope_json = replace(envelope_json, ${known}, ${written})`,
        );
        const stage = yield* makeStage();
        const exit = yield* Effect.exit(drive("r", "simulate").pipe(Effect.provide(stage.parts)));
        return { exit: JSON.stringify(exit), called: stage.called };
      }),
    );

  it.each([
    ["its review settings", '"review":{"v":1', '"review":{"v":2'],
    ["what it found", '"v":1,"groups"', '"v":2,"groups"'],
    ["what it found, with no version", '"v":1,"groups"', '"groups"'],
  ])("is not gone on with, for %s are not known here", async (_, known, written) => {
    const { exit, called } = await resume(known, written);
    expect(exit).toContain("RunRefused");
    expect(exit).toContain("version");
    expect(called).toEqual([]);
  });
});

describe("which councils there are", () => {
  const planFor = async (flow: Flow) => {
    const ir = await Effect.runPromise(compileGraph(flow));
    return { ir, index: regionIndex(ir) } as Plan;
  };
  /** Where a run is that has these pars and maps joined, and came so far in its loops and maps. */
  const stateOf = (
    joined: Record<string, string>,
    { loops = {}, nodes = {}, mapKeys = {} }: Record<string, object> = {},
  ) =>
    ({
      run: { loops, nodes },
      trail: { joined, mapKeys, bindings: {} },
    }) as unknown as EngineState;

  const within = (council: string, branch: string, nodeId: string) =>
    nodeKey([inBranch(council, branch)] as ReadonlyArray<Seg>, nodeId);

  it("are pars with reviews, not one beside them in the same branch", async () => {
    const plain = par({ x: readonlyAi("x"), y: readonlyAi("y") }, { id: "p", join: "all" });
    const outer = par(
      { l: seq(plain, two("c")), r: readonlyAi("r") },
      { id: "o", join: "allSettled" },
    );
    const plan = await planFor(seq(outer, gate));
    expect(councilsUnder(plan, stateOf({}), { scope: [], nodeId: "o" })).toEqual([
      { scope: [inBranch("o", "l")], nodeId: "c" },
    ]);
  });

  it("have the reviews of a map in a branch, though it has the council's own name", async () => {
    const { a, b } = inCouncil("c");
    const flow = par({ a, b: each(b, { id: "c" }) }, { id: "c", join: "allSettled" });
    const plan = await planFor(seq(flow, gate));
    const state = stateOf({}, { mapKeys: { [within("c", "b", "c")]: ["k1", "k2"] } });
    const [council] = reviewsOf(plan, CAST, state, [], [{ scope: [], nodeId: "c" }]);
    const key = (name: string) => ({ kind: "map", node: "c", key: name });
    expect(council!.peers.flatMap(({ reviews }) => reviews.map(({ scope }) => scope))).toEqual([
      [inBranch("c", "a")],
      [inBranch("c", "b"), key("k1")],
      [inBranch("c", "b"), key("k2")],
    ]);
  });

  it("are on once one review has begun, in one item of a map alone", async () => {
    const { a, b } = inCouncil("c");
    const plan = await planFor(seq(par({ a, b: each(b) }, { id: "c", join: "allSettled" }), gate));
    const mapKeys = { [within("c", "b", "each")]: ["k1", "k2"] };
    const begun = [inBranch("c", "b"), { kind: "map", node: "each", key: "k1" }];
    const nodes = { [nodeKey(begun as ReadonlyArray<Seg>, "c_b")]: {} };
    const at = [inBranch("c", "a")] as ReadonlyArray<Seg>;
    expect(councilsAround(plan, stateOf({}, { mapKeys, nodes }), at)).toEqual([
      { scope: [], nodeId: "c" },
    ]);
    expect(councilsAround(plan, stateOf({}, { mapKeys }), at)).toEqual([]);
  });

  it("are not over because a map of the name of a loop around them is", async () => {
    const again = loop(
      { id: "k", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 2 },
      two("c"),
      { repeatOn: ["rejected"] },
    );
    const outer = par({ l: again, r: readonlyAi("r") }, { id: "o", join: "allSettled" });
    const plan = await planFor(seq(outer, gate));
    const round: Seg = { kind: "loop", node: "k", iteration: 1, humanRound: 0 };
    const around = [inBranch("o", "l"), round] as ReadonlyArray<Seg>;
    const key = within("o", "l", "k");
    const inside = [...around, inBranch("c", "a")] as ReadonlyArray<Seg>;
    const state = (joined: Record<string, string>) =>
      stateOf(joined, {
        loops: { [key]: { iteration: 1, humanRound: 0 } },
        nodes: { [nodeKey(inside, "c_a")]: {} },
      });
    const c = [{ scope: around, nodeId: "c" }];
    const at = { scope: [], nodeId: "o" };
    expect(councilsUnder(plan, state({}), at)).toEqual(c);
    expect(councilsUnder(plan, state({ [key]: "done" }), at)).toEqual(c);
    expect(councilsUnder(plan, state({ [nodeKey(around, "c")]: "approved" }), at)).toEqual([]);
    // A Gate there stands in the midst of the par that has not joined, whatever is around it.
    expect(councilsAround(plan, state({ [nodeKey([], "o")]: "done" }), inside)).toEqual(c);
  });

  it("knows an execution by its start alone, whatever is told of an older one later", () => {
    const at = { scope: [], nodeId: "x" };
    const log = [
      { type: "node.started", ...at, execId: "x1" },
      { type: "node.started", ...at, execId: "x2" },
      { type: "usage.reported", ...at, execId: "x1" },
    ] as unknown as ReadonlyArray<DurableEvent>;
    expect([...begunIn(log)]).toEqual([[nodeKey([], "x"), "x2"]]);
  });
});

describe("what an AI after the councils is told of them", () => {
  const start = { type: "run.created", scope: [], data: { review: REVIEW } };
  const ref = (nodeId: string) => ({ nodeId, scope: [] });
  const none = { v: 1, agreed: [], solo: [], contested: [], groups: [] };
  const word = (data: object, scope: ReadonlyArray<object> = []) => ({
    type: "findings.reconciled",
    scope,
    nodeId: "c",
    data: { ...none, unread: [], unstructured: [], ...data },
  });
  const toldOf = async (flow: Flow, ...words: ReadonlyArray<object>) =>
    comparedFor(
      await Effect.runPromise(compileGraph(flow)),
      [start, ...words] as unknown as ReadonlyArray<EventDraft>,
      [],
    );
  const flow = seq(two("c"), gate);
  const solo = (id: string) => ({ kind: "solo", members: [id] });

  it("is each kind there is, however many there are of the others", async () => {
    const [a, b] = [ref("c_a"), ref("c_b")];
    expect(await toldOf(flow, word({}))).toBeUndefined();
    for (const some of [
      { unread: [a], unstructured: [b] },
      { unread: [a] },
      { unstructured: [b] },
      { solo: ["x#0"], groups: [solo("x#0")], unread: [a] },
      { solo: ["x#0"], groups: [solo("x#0")], unstructured: [b] },
    ]) {
      const { unread = [], unstructured = [], groups = [] } = some;
      const told = await toldOf(flow, word(some));
      expect(told).toMatchObject({ unread, unstructured });
      expect(told!.groups).toHaveLength(groups.length);
    }
  });

  it("tells how to take what was there before, where but one of them was", async () => {
    const [now, old] = says([place(1), place(2)]).findings;
    const findings = [now!, { ...old!, origin: "preexisting" }];
    const sealing = {
      type: "exec.sealing",
      scope: [],
      nodeId: "c_a",
      execId: "x",
      data: { port: "approved", output: { ...says([]), findings } },
    };
    const of = (...ids: ReadonlyArray<string>) =>
      toldOf(flow, sealing, word({ solo: ids, groups: ids.map(solo) }));
    expect(await of("x#0", "x#1")).toHaveProperty("preexisting");
    expect(await of("x#0")).not.toHaveProperty("preexisting");
  });

  it("counts what is not listed, and says nothing of it where all is", async () => {
    const listed = { groups: [solo("x#0")] };
    expect(await toldOf(flow, word({ ...listed, solo: ["x#0", "x#1", "x#2"] }))).toMatchObject({
      more: 2,
    });
    expect(await toldOf(flow, word({ ...listed, solo: ["x#0"] }))).not.toHaveProperty("more");
  });

  it("is the last word alone, where a map in the item had not opened at the first", async () => {
    const nested = seq(each(each(two("c"), { id: "in" })), gate);
    const inner = { kind: "map", node: "in", key: "j" };
    const said = (nodeId: string, scope: ReadonlyArray<object>) =>
      word({ unread: [ref(nodeId)] }, scope);
    const unread = async (...words: ReadonlyArray<object>) =>
      (await toldOf(nested, ...words))!.unread.map(({ nodeId }) => nodeId);
    const first = said("c_a", [inKey("i")]);
    expect(await unread(first, said("c_b", [inKey("i"), inner]))).toEqual(["c_b"]);
    expect(await unread(first, said("c_b", [inKey("k"), inner]))).toEqual(["c_a", "c_b"]);
  });
});
