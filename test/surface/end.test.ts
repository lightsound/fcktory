import { describe, expect, it } from "@effect/vitest";
import { loop, seq } from "../../src/ir/dsl.ts";
import { sayText } from "../../src/surface/held.ts";
import { endOf } from "../../src/surface/stops.ts";
import {
  aiStep,
  councilWorld,
  type End,
  eventsOf,
  gate,
  place,
  says,
  two,
} from "../support/council-world.ts";

/* What the last line of a run says of its reviews (docs/design/m4-council-replay.md §2, 3). */

const LOOP = { id: "L", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 9 };
const body = seq(aiStep("m"), two("c"));
const ends = (port: string, severity: "blocker" | "note"): ReadonlyArray<End> => [
  ["m"],
  ["c_a", port, says([place(1), place(5)], severity)],
  ["c_b", "approved", says([])],
];

describe("the last line of a run", () => {
  it("says why it stopped and what is left, though it completed with no Gate", async () => {
    const flow = loop({ ...LOOP, onExhausted: aiStep("x") }, body, { repeatOn: ["rejected"] });
    const { log } = await councilWorld(flow, [
      ...ends("rejected", "blocker"),
      ...ends("rejected", "note"),
      ["x"],
    ]);
    expect(eventsOf(log, "run.completed")).toHaveLength(1);
    const end = endOf(log);
    expect(end).toEqual({
      stops: [{ loopId: "L", scope: [], rounds: 2 }],
      unresolved: { blocker: 2, note: 2 },
    });
    const line = sayText({ event: "run.result", status: "completed", ...end });
    expect(line).toMatch(/止まった理由=\[繰り返し L.*回数の上限/);
    expect(line).toContain("直ったと確かめていない審査の指摘=[止めるべき 2 件 / 参考 2 件]");
    // A Gate counts what two reviews agree on once: here it is said how these are counted.
    expect(line).toContain(
      "参考 2 件]（審査役ごとに数えた件数。同じ問題を 2 つの審査役が挙げると 2 件）",
    );
  });

  it("says it of one that waits at a Gate too", async () => {
    const flow = loop({ ...LOOP, maxAuto: 1, onExhausted: gate }, body, { repeatOn: ["rejected"] });
    const once = ends("rejected", "blocker");
    const { log } = await councilWorld(flow, once);
    const until = log.slice(0, log.findIndex(({ type }) => type === "gate.opened") + 1);
    expect(endOf(until)).toMatchObject({ stops: [{ loopId: "L" }], unresolved: { blocker: 2 } });
  });

  it("says nothing where nothing is left, or in a run without review settings", async () => {
    const flow = seq(body, gate);
    const passed: ReadonlyArray<End> = [
      ["m"],
      ["c_a", "approved", says([])],
      ["c_b", "approved", says([])],
    ];
    expect(endOf((await councilWorld(flow, passed)).log)).toEqual({});
    const bare = await councilWorld(flow, ends("approved", "note"), { review: undefined });
    expect(endOf(bare.log)).toEqual({});
    expect(endOf([])).toEqual({});
  });
});
