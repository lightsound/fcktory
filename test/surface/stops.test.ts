import { describe, expect, it } from "@effect/vitest";
import { loop, seq } from "../../src/ir/dsl.ts";
import { sayText } from "../../src/surface/held.ts";
import { stopLines, stopsOf } from "../../src/surface/stops.ts";
import { formatGateCard } from "../../src/surface/types.ts";
import {
  aiStep,
  councilWorld,
  type End,
  gate,
  place,
  says,
  two,
} from "../support/council-world.ts";

/* Why the rounds that mend by themselves ended, for a person (m4-council-replay.md §2, 3). */

const scope = [{ kind: "map", node: "m", key: "a\u202eb.ts" }] as const;
const stop = (stall?: object) =>
  [{ loopId: "L", scope, rounds: 3, ...(stall && { stall }) }] as never;

describe("why a loop ended", () => {
  it("is said in words: nothing changed, a finding stayed, or no round was left", () => {
    const tree = stopLines(stop({ why: "tree", rounds: 2, ids: [] })).join("\n");
    expect(tree).toMatch(/2 回続けて.*ファイル.*同じ/);
    expect(tree).not.toContain("\u202e");
    const finding = stopLines(stop({ why: "finding", rounds: 2, ids: ["x#0", "y#1"] })).join("\n");
    expect(finding).toMatch(/2 回続けて.*残っています/);
    expect(finding).toContain("x#0");
    expect(stopLines(stop()).join("\n")).toMatch(/回数の上限/);
    expect(stopLines([])).toEqual([]);
  });

  it("is on the line of a run that failed for it", () => {
    const line = sayText({ event: "run.result", status: "failed", stops: stop() });
    expect(line).toContain("自動の直しが止まった理由=[繰り返し L");
    expect(line).toMatch(/回数の上限/);
  });

  it("is on the card of a Gate, with findings or none", () => {
    const card = {
      runId: "r",
      gateId: "g",
      nodeId: "g",
      scope: [],
      status: "open" as const,
      port: null,
      selectedKey: null,
    };
    expect(formatGateCard({ ...card, stops: stop() })).toContain("## 自動の直しが止まった理由");
    expect(formatGateCard(card)).not.toContain("止まった理由");
  });

  it("is the limit where the rounds ran out with each a change, and nothing where none did", async () => {
    const flow = loop(
      { id: "L", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1, onExhausted: gate },
      seq(aiStep("m"), two("c")),
      { repeatOn: ["rejected"] },
    );
    const ends = (port: string): ReadonlyArray<End> => [
      ["m"],
      ["c_a", port, says(port === "rejected" ? [place(1)] : [])],
      ["c_b", "approved", says([])],
    ];
    const spent = await councilWorld(flow, ends("rejected"));
    expect(stopsOf(spent.log)).toEqual([{ loopId: "L", scope: [], rounds: 1 }]);
    expect(stopsOf((await councilWorld(flow, ends("approved"))).log)).toEqual([]);
  });
});
