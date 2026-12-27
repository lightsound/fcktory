import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import * as C from "../model/core.ts";
import { rawRows } from "../model/raw.ts";
import { createFrames } from "./lifecycle.ts";

interface RawSseViewProps {
  readonly rec: () => C.RunRecord;
  readonly seq: () => number;
  readonly rawFrames: () => ReadonlyArray<C.RawSseFrame>;
  readonly onSelectSeq: (seq: number) => void;
}

/**
 * Pure text SSE stream inspector:
 * Shows literal W3C SSE frames (`id: <seq>`, `event: message`, raw JSON) in real time,
 * synced with the global seekbar. Strictly text-node rendered (zero innerHTML).
 */
export const RawSseView = (props: RawSseViewProps) => {
  const [showBeats, setShowBeats] = createSignal(false);
  const [pretty, setPretty] = createSignal(false);
  const [autoScroll, setAutoScroll] = createSignal(true);
  let scroller: HTMLDivElement | undefined;
  const onFrame = createFrames();

  // The authoritative event log up to the seekbar's `seq`, with which database it came from, and
  // the live heartbeats among it when `showBeats` is on.
  const shown = createMemo(() =>
    rawRows({
      events: props.rec().events,
      seq: props.seq(),
      others: showBeats() ? props.rawFrames() : props.rawFrames().filter((f) => f.event === "db"),
      pretty: pretty(),
    }),
  );
  const rows = () => shown().rows;
  const firstSeq = () => rows().find((r) => r.seq !== null)?.seq ?? 1;

  createEffect(
    () => ({ len: rows().length, follow: autoScroll() }),
    ({ follow }) => {
      if (!follow || scroller === undefined) return;
      onFrame(() => {
        if (scroller !== undefined) scroller.scrollTop = scroller.scrollHeight;
      });
    },
  );

  const onScroll = () => {
    if (scroller === undefined) return;
    const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;
    if (!nearBottom && autoScroll()) setAutoScroll(false);
    if (nearBottom && !autoScroll()) setAutoScroll(true);
  };

  return (
    <section class="raw-view" aria-label="生 SSE ストリーム">
      <div class="raw-bar">
        <div class="raw-meta">
          <span class="raw-dot" />
          <code>GET /runs/{props.rec().id}/events</code>
          <small>
            表示 {rows().length} 件（seq {firstSeq()}〜{props.seq()}）
          </small>
        </div>
        <div class="raw-controls">
          <label class="raw-check">
            <input
              type="checkbox"
              checked={pretty()}
              onChange={(e) => setPretty(e.currentTarget.checked)}
            />
            JSON 整形
          </label>
          <label class="raw-check">
            <input
              type="checkbox"
              checked={showBeats()}
              onChange={(e) => setShowBeats(e.currentTarget.checked)}
            />
            heartbeat 表示
          </label>
          <Show when={!autoScroll()}>
            <button
              type="button"
              class="raw-follow"
              onClick={() => {
                setAutoScroll(true);
                if (scroller !== undefined) scroller.scrollTop = scroller.scrollHeight;
              }}
            >
              最新行へ追従 ↓
            </button>
          </Show>
        </div>
      </div>

      <div
        class="raw-log"
        ref={(el) => {
          scroller = el;
        }}
        onScroll={onScroll}
      >
        <Show when={shown().omitted > 0}>
          <small class="raw-omitted">
            ここより前の {shown().omitted.toLocaleString()} 件は省いています
          </small>
        </Show>
        <Show when={shown().beatsOmitted > 0}>
          <small class="raw-omitted">
            途中の heartbeat {shown().beatsOmitted.toLocaleString()} 件は省いています
          </small>
        </Show>
        <For each={rows()}>
          {(row) => (
            <div
              class={`raw-entry ${row.kind === "beat" ? "is-beat" : ""} ${
                row.seq === props.seq() ? "is-head" : ""
              }`}
              onClick={() => {
                if (row.seq !== null) props.onSelectSeq(row.seq);
              }}
            >
              <div class="raw-head">
                <span class="raw-seq">
                  {row.seq !== null ? `#${row.seq}` : row.kind.toUpperCase()}
                </span>
                <span class={`raw-type raw-t-${row.type.split(".")[0]}`}>{row.type}</span>
                <time>{C.hms(row.ts)}</time>
              </div>
              <pre class="raw-pre">{row.text}</pre>
            </div>
          )}
        </For>
      </div>
    </section>
  );
};
