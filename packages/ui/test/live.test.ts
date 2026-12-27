import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DurableEvent } from "../../../src/schema/types.ts";
import type { RawSseFrame } from "../src/model/core.ts";
import { followRun, type LinkStatus } from "../src/model/live.ts";

class FakeSource extends EventTarget {
  static all: Array<FakeSource> = [];
  closed = false;
  onopen: () => void = () => {};
  onerror: () => void = () => {};
  onmessage: (ev: MessageEvent) => void = () => {};
  readonly url: string;
  constructor(url: string) {
    super();
    this.url = url;
    FakeSource.all.push(this);
  }
  close() {
    this.closed = true;
  }
  say(seq: number, type = "run.started", v = 1) {
    const data = JSON.stringify({ v, seq, type, runId: "run-a", scope: [], data: {} });
    this.onmessage(new MessageEvent("message", { data, lastEventId: String(seq) }));
  }
  db(name: string) {
    this.dispatchEvent(new MessageEvent("db", { data: name }));
  }
  beat() {
    this.dispatchEvent(new MessageEvent("beat", { data: "1" }));
  }
}

const page = Object.assign(new EventTarget(), { hidden: false });
const turn = (hidden: boolean) => {
  page.hidden = hidden;
  page.dispatchEvent(new Event("visibilitychange"));
};
const newest = () => FakeSource.all.at(-1)!;
const open = () => FakeSource.all.filter((s) => !s.closed);
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

let status = 502;
let probe: () => Promise<Response>;
let stops: Array<() => void> = [];

const follow = (search = "", runId = "run-a") => {
  vi.stubGlobal("location", { search });
  const got = {
    seqs: [] as Array<number>,
    frames: [] as Array<RawSseFrame>,
    links: [] as Array<LinkStatus>,
    warnings: [] as Array<string | null>,
    resets: 0,
    stop: () => {},
  };
  got.stop = followRun(runId, {
    onEvents: (events: ReadonlyArray<DurableEvent>) => got.seqs.push(...events.map((e) => e.seq)),
    onRawFrames: (frames) => got.frames.push(...frames),
    onReset: () => {
      got.resets += 1;
      got.seqs = [];
      got.frames = [];
    },
    onLink: (link) => got.links.push(link),
    onWarning: (message) => got.warnings.push(message),
  });
  stops.push(got.stop);
  return got;
};

beforeEach(() => {
  vi.useFakeTimers();
  FakeSource.all = [];
  page.hidden = false;
  status = 502;
  probe = () => Promise.resolve(new Response(null, { status }));
  vi.stubGlobal("EventSource", FakeSource);
  vi.stubGlobal("document", page);
  vi.stubGlobal("fetch", () => probe());
});
afterEach(() => {
  for (const stop of stops) stop();
  stops = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("following a run", () => {
  it("passes each record on once, in order, with its frame and the beats", async () => {
    const got = follow();
    newest().onopen();
    newest().say(1);
    newest().say(1);
    newest().beat();
    newest().say(2);
    await wait(20);
    expect(got.seqs).toEqual([1, 2]);
    expect(got.frames.map((f) => [f.event, f.seq])).toEqual([
      ["message", 1],
      ["beat", null],
      ["message", 2],
    ]);
    expect(got.frames[1]!.after).toBe(1);
    expect(got.links).toEqual(["つなぎ中", "つながっている"]);
  });

  it("fetches again from the last record it has when a number is missing", async () => {
    const got = follow();
    newest().say(1);
    newest().say(3);
    await wait(0);
    expect(got.warnings.at(-1)).toContain("期待 2 / 受信 3");
    expect(open()).toEqual([]);
    await wait(1000);
    expect(newest().url).toBe("/runs/run-a/events?after=1");
    newest().say(2);
    newest().say(3);
    await wait(20);
    expect(got.seqs).toEqual([1, 2, 3]);
  });

  it("waits longer after each failure, and from the start again once something came", async () => {
    follow();
    for (const [ms, count] of [
      [1000, 2],
      [2000, 3],
      [4000, 4],
    ] as const) {
      newest().onerror();
      await wait(ms - 1);
      expect(FakeSource.all).toHaveLength(count - 1);
      await wait(1);
      expect(FakeSource.all).toHaveLength(count);
    }
    newest().beat();
    newest().onerror();
    await wait(1000);
    expect(FakeSource.all).toHaveLength(5);
  });

  it("stops at the end of the run, for good", async () => {
    const got = follow();
    newest().say(1, "run.completed");
    expect(got.seqs).toEqual([1]);
    expect(got.links.at(-1)).toBe("完了（受信終了）");
    turn(true);
    turn(false);
    await wait(120_000);
    expect(FakeSource.all).toHaveLength(1);
    expect(open()).toEqual([]);
  });

  it("leaves nothing behind when the viewer goes to another run", async () => {
    const old = follow();
    const [first] = FakeSource.all;
    first!.say(1);
    old.stop();
    const next = follow("", "run-b");
    first!.say(2);
    first!.onerror();
    await wait(50);
    turn(true);
    turn(false);
    await wait(120);
    expect(old.seqs).toEqual([]);
    expect(first!.closed).toBe(true);
    expect(FakeSource.all.slice(1).every((s) => s.url.startsWith("/runs/run-b/"))).toBe(true);
    expect(open()).toHaveLength(1);
    next.stop();
    expect(open()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no timer when it is stopped while it waits to try again", async () => {
    const got = follow();
    newest().onerror();
    await wait(10);
    got.stop();
    await wait(60_000);
    expect(FakeSource.all).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a tab hidden and shown again (C7)", () => {
  it("keeps its new connection when an old retry was still to come", async () => {
    const got = follow();
    newest().onerror();
    await wait(10);
    turn(true);
    expect(got.links.at(-1)).toBe("一時停止（タブ非表示）");
    turn(false);
    const fresh = newest();
    fresh.onopen();
    await wait(5000);
    expect(fresh.closed).toBe(false);
    expect(FakeSource.all).toHaveLength(2);
    expect(got.links.at(-1)).toBe("つながっている");
  });

  it("keeps its new connection when an old question is answered late", async () => {
    for (const late of [502, 401]) {
      FakeSource.all = [];
      let answer: (r: Response) => void = () => {};
      probe = () =>
        new Promise((resolve) => {
          answer = resolve;
        });
      const got = follow();
      newest().onerror();
      turn(true);
      turn(false);
      const fresh = newest();
      fresh.onopen();
      answer(new Response(null, { status: late }));
      await wait(5000);
      expect(fresh.closed).toBe(false);
      expect(FakeSource.all).toHaveLength(2);
      expect(got.links.at(-1)).toBe("つながっている");
      got.stop();
    }
  });

  it("does not connect while it is hidden", async () => {
    follow();
    newest().onerror();
    await wait(10);
    turn(true);
    await wait(60_000);
    expect(FakeSource.all).toHaveLength(1);
  });
});

describe("a stop that only the reader can mend (C7)", () => {
  it("stays logged out when the tab is shown again", async () => {
    status = 401;
    const got = follow();
    newest().onerror();
    await wait(10);
    expect(got.links.at(-1)).toBe("ログインが必要");
    turn(true);
    turn(false);
    await wait(60_000);
    expect(got.links.at(-1)).toBe("ログインが必要");
    expect(FakeSource.all).toHaveLength(1);
  });

  it("stays stopped at a record of a form it does not know", async () => {
    const got = follow();
    newest().onopen();
    newest().say(1, "run.started", 2);
    expect(got.warnings.at(-1)).toContain("v=2");
    expect(got.links.at(-1)).toBe("停止（未対応の形式）");
    turn(true);
    turn(false);
    await wait(60_000);
    expect(FakeSource.all).toHaveLength(1);
    expect(got.warnings.at(-1)).toContain("v=2");
    expect(got.links.at(-1)).toBe("停止（未対応の形式）");
  });
});

describe("silence (C7)", () => {
  it("ends a connection after ?silent= milliseconds, and any news puts that off", async () => {
    follow("?silent=300");
    await wait(200);
    newest().beat();
    await wait(200);
    expect(open()).toHaveLength(1);
    await wait(100);
    expect(open()).toEqual([]);
  });

  it.each(["", "abc", "0", "-5", "Infinity", "1e99", "NaN"])(
    "takes the usual 40 seconds for ?silent=%s",
    async (value) => {
      follow(`?silent=${value}`);
      await wait(39_999);
      expect(open()).toHaveLength(1);
      await wait(1);
      expect(open()).toEqual([]);
    },
  );
});

describe("which database the records are from (D2)", () => {
  /** Lets the connection there is fail, and waits for the next one. */
  const again = async () => {
    newest().onerror();
    await wait(30_000);
  };

  it("is said when it connects again, and in the same one it goes on", async () => {
    const got = follow();
    expect(newest().url).toBe("/runs/run-a/events?after=0");
    newest().db("aa");
    newest().say(1);
    await again();
    expect(newest().url).toBe("/runs/run-a/events?after=1&db=aa");
    newest().db("aa");
    newest().say(2);
    await wait(20);
    expect([got.seqs, got.resets]).toEqual([[1, 2], 0]);
    expect(got.frames.map((f) => [f.event, f.after ?? f.seq])).toEqual([
      ["db", 0],
      ["message", 1],
      ["db", 1],
      ["message", 2],
    ]);
    expect(got.frames[0]!.raw).toBe("event: db\ndata: aa");
  });

  it("starts over in another one, with nothing of the old one, not even what was on its way", async () => {
    const got = follow();
    newest().db("aa");
    newest().say(1);
    newest().say(2);
    await wait(20);
    expect(got.seqs).toEqual([1, 2]);
    newest().say(3);
    // The file came while the stream was waiting for one: the same connection says it.
    newest().db("bb");
    newest().say(1);
    await wait(20);
    expect([got.seqs, got.resets]).toEqual([[1], 1]);
    expect(got.frames.map((f) => [f.event, f.after ?? f.seq])).toEqual([
      ["db", 0],
      ["message", 1],
    ]);
    await again();
    expect(newest().url).toBe("/runs/run-a/events?after=1&db=bb");
    newest().db("cc");
    await wait(20);
    expect([got.seqs, got.resets]).toEqual([[], 2]);
  });

  it("is not taken from a connection that is over", async () => {
    const got = follow();
    const [first] = FakeSource.all;
    first!.db("aa");
    first!.say(1);
    await again();
    first!.db("bb");
    await wait(20);
    expect([got.seqs, got.resets]).toEqual([[1], 0]);
    await again();
    expect(newest().url).toContain("after=1&db=aa");
  });
});
