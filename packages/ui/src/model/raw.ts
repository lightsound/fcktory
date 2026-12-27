import type { DurableEvent } from "../../../../src/schema/types.ts";
import type { RawSseFrame } from "./core.ts";

/** How many records are shown at once: each is a piece of the page of its own. */
const RAW_LIMIT = 1000;
/** How many beats beside them: a run that waits for days has nothing else to say. */
const BEAT_LIMIT = 100;

interface RawRow {
  readonly key: string;
  readonly kind: "message" | "beat" | "db";
  readonly seq: number | null;
  readonly ts: number;
  readonly type: string;
  readonly text: string;
}

/**
 * The latest records up to `seq`, as the frames they came in, and the other frames where they came
 * among them. Looking back, those that came after `seq` are not of its time.
 */
export const rawRows = (input: {
  readonly events: ReadonlyArray<DurableEvent>;
  readonly seq: number;
  /** The frames that are no records, as they came: beats, and names of the database. */
  readonly others: ReadonlyArray<RawSseFrame>;
  readonly pretty: boolean;
}): {
  readonly rows: ReadonlyArray<RawRow>;
  /** How many frames came before the first row. */
  readonly omitted: number;
  /** How many beats were left out after it. */
  readonly beatsOmitted: number;
} => {
  const until = Math.min(input.seq, input.events.length);
  const first = Math.max(0, until - RAW_LIMIT);
  const isLatest = until === input.events.length;
  const afterOf = (frame: RawSseFrame) => frame.after ?? 0;
  const ofTime = input.others.filter((f) => isLatest || afterOf(f) < until);
  const near = ofTime.filter((f) => afterOf(f) >= first);
  const beats = near.filter((f) => f.event === "beat");
  const old = new Set(beats.slice(0, Math.max(0, beats.length - BEAT_LIMIT)));
  const others = near.filter((f) => !old.has(f));

  const rows: Array<RawRow> = [];
  let next = 0;
  const putOthers = (before: number) => {
    for (; next < others.length && afterOf(others[next]!) < before; next += 1) {
      const frame = others[next]!;
      const kind = frame.event === "db" ? "db" : "beat";
      rows.push({
        key: `${kind}-${frame.index}`,
        kind,
        seq: null,
        ts: frame.receivedAt,
        type: kind,
        text: frame.raw,
      });
    }
  };
  for (const ev of input.events.slice(first, until)) {
    putOthers(ev.seq);
    const json = input.pretty ? JSON.stringify(ev, null, 2) : JSON.stringify(ev);
    rows.push({
      key: `ev-${ev.seq}`,
      kind: "message",
      seq: ev.seq,
      ts: ev.ts,
      type: ev.type,
      text: `id: ${ev.seq}\nevent: message\ndata: ${json}`,
    });
  }
  putOthers(Infinity);
  return { rows, omitted: first + ofTime.length - near.length, beatsOmitted: old.size };
};
