import type { DurableEvent } from "../../../../src/schema/types.ts";
import { isTerminalEvents, type RawSseFrame } from "./core.ts";

export type LinkStatus =
  | "つなぎ中"
  | "つながっている"
  | "完了（受信終了）"
  | "一時停止（タブ非表示）"
  | "切れた・つなぎ直し中"
  | "ログインが必要"
  | "停止（未対応の形式）";

interface StreamCallbacks {
  readonly onEvents: (events: ReadonlyArray<DurableEvent>) => void;
  readonly onRawFrames: (frames: ReadonlyArray<RawSseFrame>) => void;
  /** The records are from another database now: all that was passed on before is void. */
  readonly onReset: () => void;
  readonly onLink: (status: LinkStatus, tries: number) => void;
  readonly onWarning: (message: string | null) => void;
}

const SILENT_MS = 40_000;
/** The longest wait a timer can take; it goes off at once for more. */
const TIMER_MAX = 2 ** 31 - 1;

/** `?silent=` in milliseconds; whatever is no length of time is as if it were not there. */
const silentFrom = (search: string): number => {
  const ms = Number(new URLSearchParams(search).get("silent"));
  return ms > 0 && ms <= TIMER_MAX ? ms : SILENT_MS;
};

/**
 * Resilient SSE subscriber for `/runs/:id/events`:
 * - Uses named `event: beat` heartbeats to detect silent stalls
 * - Distinguishes 401 vs transient network/502 errors via `/runs` probe
 * - Stops polling when the run completes or the tab is hidden (m5-viewer-plan.md §4)
 * - Stays stopped, whatever the tab does, where only the reader can mend it (401, unknown `v`)
 * - Says which database its records are from (`event: db`) when it connects again, and starts over
 *   when that is another one now
 * - Emits both parsed events and raw wire frames for the Raw SSE View
 */
export const followRun = (runId: string, cb: StreamCallbacks): (() => void) => {
  const silentMs = silentFrom(location.search);
  let lastSeq = 0;
  /** The database `lastSeq` is a place in. */
  let database: string | undefined;
  let frameIndex = 0;
  let tries = 0;
  let es: EventSource | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  /** Followed to its end, halted or let go: nothing connects again. */
  let over = false;
  /** Counts the connections: whatever an earlier one left to come is no longer listened to. */
  let generation = 0;
  let evBuf: Array<DurableEvent> = [];
  let rawBuf: Array<RawSseFrame> = [];

  const flush = () => {
    flushTimer = undefined;
    if (evBuf.length > 0) {
      const batch = evBuf;
      evBuf = [];
      cb.onEvents(batch);
    }
    if (rawBuf.length > 0) {
      const batch = rawBuf;
      rawBuf = [];
      cb.onRawFrames(batch);
    }
  };

  const scheduleFlush = () => {
    if (flushTimer === undefined) {
      flushTimer = setTimeout(flush, 16);
    }
  };

  const closeSource = () => {
    generation += 1;
    es?.close();
    es = undefined;
    clearTimeout(watchdog);
    clearTimeout(retryTimer);
  };

  const armWatchdog = () => {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      void reconnect("無音が続いたため再接続");
    }, silentMs);
  };

  const reconnect = async (why: string) => {
    if (over) return;
    closeSource();
    const mine = generation;
    cb.onLink("切れた・つなぎ直し中", tries);
    const waitMs = Math.min(30_000, 1000 * 2 ** tries);
    tries += 1;
    const status = await fetch("/runs", { signal: AbortSignal.timeout(5000) }).then(
      (r) => r.status,
      () => 0,
    );
    if (mine !== generation) return;
    if (status === 401) {
      over = true;
      cb.onLink("ログインが必要", tries);
      cb.onWarning("セッションが切れました。端末のログインリンクから開き直してください。");
      return;
    }
    if (why.includes("番号が飛")) {
      cb.onWarning(why);
    }
    retryTimer = setTimeout(open, waitMs);
  };

  const open = () => {
    if (over || document.hidden) return;
    closeSource();
    const mine = generation;
    const from = `after=${lastSeq}${database === undefined ? "" : `&db=${encodeURIComponent(database)}`}`;
    es = new EventSource(`/runs/${encodeURIComponent(runId)}/events?${from}`);
    armWatchdog();

    es.onopen = () => {
      if (mine !== generation) return;
      cb.onLink("つながっている", tries);
      cb.onWarning(null);
      armWatchdog();
    };

    es.addEventListener("db", (m) => {
      if (mine !== generation) return;
      armWatchdog();
      const named = String((m as MessageEvent).data);
      if (database !== undefined && database !== named) {
        evBuf = [];
        rawBuf = [];
        lastSeq = 0;
        cb.onReset();
      }
      database = named;
      rawBuf.push({
        index: ++frameIndex,
        receivedAt: Date.now(),
        id: null,
        event: "db",
        seq: null,
        type: "db",
        raw: `event: db\ndata: ${named}`,
        after: lastSeq,
      });
      scheduleFlush();
    });

    es.addEventListener("beat", (m) => {
      if (mine !== generation) return;
      tries = 0;
      armWatchdog();
      const data = typeof (m as MessageEvent).data === "string" ? (m as MessageEvent).data : "";
      rawBuf.push({
        index: ++frameIndex,
        receivedAt: Date.now(),
        id: null,
        event: "beat",
        seq: null,
        type: "heartbeat",
        raw: `event: beat\ndata: ${data}`,
        after: lastSeq,
      });
      scheduleFlush();
    });

    es.onmessage = (m) => {
      if (mine !== generation) return;
      armWatchdog();
      tries = 0;
      let parsed: DurableEvent;
      try {
        parsed = JSON.parse(m.data) as DurableEvent;
      } catch {
        cb.onWarning("受信したイベント JSON の読み取りに失敗しました。");
        return;
      }
      if (parsed.v !== 1) {
        cb.onWarning(
          `未対応のイベント形式（v=${String((parsed as { v?: unknown }).v)}）を受信したため停止しました。`,
        );
        over = true;
        closeSource();
        cb.onLink("停止（未対応の形式）", 0);
        return;
      }
      if (parsed.seq <= lastSeq) return;
      if (parsed.seq !== lastSeq + 1) {
        void reconnect(
          `イベント番号が飛びました（期待 ${lastSeq + 1} / 受信 ${parsed.seq}）。再取得します…`,
        );
        return;
      }
      lastSeq = parsed.seq;
      evBuf.push(parsed);
      rawBuf.push({
        index: ++frameIndex,
        receivedAt: Date.now(),
        id: m.lastEventId || String(parsed.seq),
        event: "message",
        seq: parsed.seq,
        type: parsed.type,
        raw: `id: ${parsed.seq}\nevent: message\ndata: ${m.data}`,
      });
      if (isTerminalEvents([parsed])) {
        over = true;
        flush();
        closeSource();
        cb.onLink("完了（受信終了）", 0);
        return;
      }
      scheduleFlush();
    };

    es.onerror = () => {
      if (mine === generation) void reconnect("接続が切れました");
    };
  };

  const onVisibility = () => {
    if (over) return;
    if (document.hidden) {
      closeSource();
      cb.onLink("一時停止（タブ非表示）", 0);
    } else {
      cb.onLink("つなぎ中", 0);
      open();
    }
  };
  document.addEventListener("visibilitychange", onVisibility);

  cb.onLink("つなぎ中", 0);
  open();

  return () => {
    over = true;
    document.removeEventListener("visibilitychange", onVisibility);
    closeSource();
    clearTimeout(flushTimer);
  };
};
