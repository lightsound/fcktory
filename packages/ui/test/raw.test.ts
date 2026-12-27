import { describe, expect, it } from "vitest";
import type { RawSseFrame } from "../src/model/core.ts";
import { rawRows } from "../src/model/raw.ts";
import { recordOf } from "./support.ts";

const { events } = recordOf(Array.from({ length: 2500 }, () => ["run.started"] as const));
const beat = (index: number, receivedAt: number): RawSseFrame => ({
  index,
  receivedAt,
  id: null,
  event: "beat",
  seq: null,
  type: "heartbeat",
  raw: "event: beat\ndata: 1",
});

describe("the raw records shown (C13)", () => {
  it("are the latest 1,000 up to the moment looked at, with how many were left out", () => {
    const { rows, omitted } = rawRows({ events, seq: 2400, others: [], pretty: false });
    expect([rows.length, omitted]).toEqual([1000, 1400]);
    expect([rows[0]!.seq, rows.at(-1)!.seq]).toEqual([1401, 2400]);
    expect(rows[0]!.text).toBe(`id: 1401\nevent: message\ndata: ${JSON.stringify(events[1400])}`);
  });

  it("are all of a short record", () => {
    const { rows, omitted } = rawRows({ events, seq: 1000, others: [], pretty: true });
    expect([rows.length, omitted]).toEqual([1000, 0]);
    expect(rows[0]!.text).toContain('\n  "v": 1,');
  });

  const beatAt = (index: number, after: number) => ({ ...beat(index, 0), after });
  const db = (index: number, after: number): RawSseFrame => ({
    ...beatAt(index, after),
    event: "db",
    type: "db",
    raw: "event: db\ndata: aa",
  });
  const at = (seq: number, others: ReadonlyArray<RawSseFrame>, of = events) => {
    const { rows, ...left } = rawRows({ events: of, seq, others, pretty: false });
    return { got: rows.map((r) => r.seq ?? r.key), rows, ...left };
  };

  it("have the other frames where they came, and only those of the time looked at (D2, E3)", () => {
    const few = events.slice(0, 4);
    const others = [db(1, 0), beatAt(2, 1), beatAt(4, 2), db(5, 2), beatAt(9, 3), db(12, 4)];
    const now = at(4, others, few);
    expect(now.got).toEqual(["db-1", 1, "beat-2", 2, "beat-4", "db-5", 3, "beat-9", 4, "db-12"]);
    expect([now.omitted, now.beatsOmitted]).toEqual([0, 0]);
    expect(now.rows[0]).toMatchObject({ kind: "db", type: "db", text: "event: db\ndata: aa" });
    // What came after record 3 is not of its time, nor is it said to be left out.
    const back = at(3, others, few);
    expect(back.got).toEqual(["db-1", 1, "beat-2", 2, "beat-4", "db-5", 3]);
    expect([back.omitted, back.beatsOmitted]).toEqual([0, 0]);
  });

  it("are never pushed out by beats, and every one left out is counted (E3)", () => {
    const later = Array.from({ length: 1000 }, (_, i) => beatAt(i + 9, 2500));
    const back = at(2400, [db(1, 0), beatAt(2, 1399), ...later]);
    expect([back.got.length, back.got[0], back.got.at(-1)]).toEqual([1000, 1401, 2400]);
    // Those 1,400 records, and the two frames that came among them.
    expect([back.omitted, back.beatsOmitted]).toEqual([1402, 0]);
    expect(at(2400, [beatAt(2, 1400)]).got[0]).toBe("beat-2");
    const now = at(2500, [...later, db(2000, 2500)]);
    expect(now.got.filter((k) => typeof k === "number")).toHaveLength(1000);
    expect(now.got.slice(-2)).toEqual(["beat-1008", "db-2000"]);
    expect([now.got[1000], now.got.length]).toEqual(["beat-909", 1101]);
    expect([now.omitted, now.beatsOmitted]).toEqual([1500, 900]);
  });
});
