import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { render, type JSX } from "@solidjs/web";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@ui-sdk/solid/select";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@ui-sdk/solid/slider";
import type { DurableEvent } from "../../../src/schema/types.ts";
import * as C from "./model/core.ts";
import * as F from "./model/flow.ts";
import { followRun, type LinkStatus } from "./model/live.ts";
import { FlowView } from "./views/FlowView.tsx";
import { GameFactoryView } from "./views/GameFactoryView.tsx";
import { RawSseView } from "./views/RawSseView.tsx";

type ViewMode = "sse" | "flow" | "game";

const initialViewFromUrl = (): ViewMode => {
  const v = new URLSearchParams(location.search).get("view");
  if (v === "sse" || v === "flow" || v === "game") return v;
  return "flow";
};

const [recs, setRecs] = createSignal<ReadonlyArray<C.RunRecord>>([]);
const [runList, setRunList] = createSignal<ReadonlyArray<C.RunListEntry>>([]);
const [dbPath, setDbPath] = createSignal("");
const [dbReady, setDbReady] = createSignal(true);
/** The server is there, but cannot read the records (503): what was listed stays. */
const [unreadable, setUnreadable] = createSignal(false);
const UNREADABLE = "記録を読めません。つなぎ直しています";
const [activeId, setActiveId] = createSignal("");
const [link, setLink] = createSignal<LinkStatus>("つなぎ中");
const [warning, setWarning] = createSignal<string | null>(null);
const [rawFrames, setRawFrames] = createSignal<ReadonlyArray<C.RawSseFrame>>([]);
const [viewMode, setViewMode] = createSignal<ViewMode>(initialViewFromUrl());

const LIVE = Infinity;
const [seqRaw, setSeqRaw] = createSignal<number>(LIVE);
const currentRec = () => recs().find((r) => r.id === activeId());
const currentSeq = () => Math.min(seqRaw(), currentRec()?.events.length ?? 0);

const [sel, setSel] = createSignal<{ readonly node: string; readonly key?: string } | null>(null);
const [playing, setPlaying] = createSignal(false);
const [speed, setSpeed] = createSignal(1);
const [phone, setPhone] = createSignal(innerWidth < 760);
addEventListener("resize", () => setPhone(innerWidth < 760));

const [handMoved, setHandMoved] = createSignal(false);
const [followSignal, setFollowSignal] = createSignal(0);
const [nowClock, setNowClock] = createSignal(Date.now());
const [requestedRun, setRequestedRun] = createSignal<string | null>(
  new URLSearchParams(location.search).get("run")?.trim() || null,
);
const [runsLoaded, setRunsLoaded] = createSignal(false);
const REQUESTED_WAIT_MS = 15_000;
const requestedSince = Date.now();
const requestedTimedOut = () =>
  requestedRun() !== null &&
  !activeId() &&
  runsLoaded() &&
  nowClock() - requestedSince >= REQUESTED_WAIT_MS;

/** Whether there is such a run, on the list of the latest ones or not. */
const hasRun = (runId: string): Promise<boolean> =>
  fetch(`/runs/${encodeURIComponent(runId)}/snapshot`, { signal: AbortSignal.timeout(5000) }).then(
    async (res) => {
      await res.body?.cancel();
      return res.ok;
    },
    () => false,
  );

let stopStream = () => {};
let knownRuns: ReadonlySet<string> | null = null;
let refreshing = false;

const switchRun = (runId: string, title?: string | null) => {
  stopStream();
  let allEvents: Array<DurableEvent> = [];
  let allRaw: Array<C.RawSseFrame> = [];
  let name = title ?? null;
  const startOver = () => {
    allEvents = [];
    allRaw = [];
    setHandMoved(false);
    setRecs([]);
    setRawFrames([]);
    setSeqRaw(LIVE);
    setSel(null);
    setPlaying(false);
    setWarning(null);
  };
  startOver();
  setActiveId(runId);

  stopStream = followRun(runId, {
    onEvents: (batch) => {
      allEvents = [...allEvents, ...batch];
      setRecs([C.makeRunRecord(runId, name, allEvents)]);
    },
    onRawFrames: (batch) => {
      // The records themselves are in `allEvents`. All the others are kept, to be counted: a beat
      // comes every 15 seconds.
      const others = batch.filter((f) => f.event !== "message");
      if (others.length === 0) return;
      allRaw = [...allRaw, ...others];
      setRawFrames(allRaw);
    },
    onReset: () => {
      name = null;
      startOver();
      // Without this run in the new database there is nothing to come: another one is looked for.
      void hasRun(runId).then((there) => {
        if (there || activeId() !== runId || currentRec() !== undefined) return;
        stopStream();
        setActiveId("");
        setLink("つなぎ中");
        void refreshRuns();
      });
    },
    onLink: (st) => setLink(st),
    onWarning: (msg) => setWarning(msg),
  });
};

const refreshRuns = async () => {
  if (refreshing) return;
  refreshing = true;
  try {
    const res = await fetch("/runs", { signal: AbortSignal.timeout(5000) }).catch(() => undefined);
    if (res === undefined) return;
    if (res.status === 401) {
      setLink("ログインが必要");
      return;
    }
    setUnreadable(res.status === 503);
    if (!res.ok) return;
    const data = (await res.json()) as {
      dbPath?: string;
      ready?: boolean;
      runs?: ReadonlyArray<C.RunListEntry>;
    };
    if (typeof data.dbPath === "string") setDbPath(data.dbPath);
    setDbReady(data.ready !== false);
    setRunsLoaded(true);
    const runs = data.runs ?? [];
    setRunList(runs);
    const top = runs[0];
    const sawNew = top !== undefined && knownRuns !== null && !knownRuns.has(top.runId);
    knownRuns = new Set(runs.map((r) => r.runId));
    if (!activeId()) {
      const wanted = requestedRun();
      const target = await C.findInitialRun(runs, wanted, hasRun);
      // Somebody may have opened another one meanwhile.
      if (target !== undefined && !activeId() && requestedRun() === wanted)
        switchRun(target.runId, target.title);
    } else if (
      top !== undefined &&
      C.shouldAutoSwitchRun({
        sawNew,
        playing: playing(),
        atLive: seqRaw() === LIVE,
        hasSelection: sel() !== null,
        pinned: requestedRun() === activeId(),
        current: currentRec(),
      })
    ) {
      switchRun(top.runId, top.title);
    }
  } finally {
    refreshing = false;
  }
};

const seek = (n: number) => {
  setPlaying(false);
  const max = currentRec()?.events.length ?? 0;
  setSeqRaw(n >= max ? LIVE : Math.max(1, n));
};

const Badge = (p: { st: C.StepVisualState; children?: JSX.Element }) => (
  <span class={`badge s-${p.st}`}>
    <i>{C.ST[p.st].icon}</i>
    {p.children ?? C.ST[p.st].label}
  </span>
);

const App = () => {
  const rec = createMemo(() => currentRec()!);
  const m = createMemo(() => C.modelAt(rec(), Math.min(currentSeq(), rec().events.length)));
  const runSummary = createMemo(() => C.runStatusSummary(m()));

  const Detail = (p: { node: string }) => {
    const d = createMemo(() => F.detailOf(m(), p.node, sel()?.key));
    return (
      <div class="detail">
        <h2>
          {d().name} <Badge st={d().st} />
        </h2>
        <Show when={d().tries.length > 0}>
          <div class="tries" role="group" aria-label="何回目を見るか">
            <For each={d().tries}>
              {(t) => (
                <button
                  type="button"
                  class={t.on ? "on" : ""}
                  aria-pressed={t.on ? "true" : "false"}
                  onClick={() => setSel({ node: p.node, key: t.key })}
                >
                  <span class={`t-${t.st}`}>{C.ST[t.st].icon}</span> {t.n}回目
                </button>
              )}
            </For>
          </div>
        </Show>
        <Show when={d().why}>
          <p class={`why s-${d().st}`}>{d().why}</p>
        </Show>
        <dl>
          <For each={d().rows}>
            {(r) => (
              <>
                <dt>{r.t}</dt>
                <dd>
                  <Show when={r.b}>
                    <b>{r.b}</b>{" "}
                  </Show>
                  {r.s}
                  <Show when={r.note}>
                    <div class="note">{r.note}</div>
                  </Show>
                </dd>
              </>
            )}
          </For>
        </dl>
        <Show when={d().findHead}>
          <section>
            <h3>{d().findHead}</h3>
            <For each={d().finds}>
              {(f) => (
                <div class="finding">
                  <Show when={f.b}>
                    <b>{f.b}</b>{" "}
                  </Show>
                  {f.t}
                  <Show when={f.s}>
                    <small>{f.s}</small>
                  </Show>
                  <Show when={f.at}>
                    <code>{f.at}</code>
                  </Show>
                </div>
              )}
            </For>
          </section>
        </Show>
      </div>
    );
  };

  const Player = () => {
    const stops = createMemo(() => C.stopsOf(rec()));
    const marks = createMemo(() => C.marksOf(rec()));
    const max = () => Math.max(1, rec().events.length);
    const nextStop = () => stops().find((s) => s > currentSeq());
    const prevStop = () => stops().findLast((s) => s < currentSeq());

    createEffect(
      () => ({ on: playing(), next: nextStop(), wait: 900 / speed() }),
      ({ on, next, wait }) => {
        if (!on) return;
        const t = setTimeout(() => {
          if (next === undefined) {
            setPlaying(false);
            setSeqRaw(LIVE);
          } else {
            setSeqRaw(next >= max() ? LIVE : next);
          }
        }, wait);
        return () => clearTimeout(t);
      },
    );

    const canFollowRestore = () => currentSeq() < max() || handMoved();

    return (
      <footer class="player">
        <div class="keys">
          <button
            type="button"
            aria-label="前へ"
            disabled={prevStop() === undefined}
            onClick={() => seek(prevStop()!)}
          >
            ◀
          </button>
          <button
            type="button"
            class="main"
            aria-label={playing() ? "止める" : "再生"}
            onClick={() => {
              if (!playing() && nextStop() === undefined) setSeqRaw(stops()[0] ?? 1);
              setPlaying(!playing());
            }}
          >
            {playing() ? "‖ 止める" : "▶ 再生"}
          </button>
          <button
            type="button"
            aria-label="次へ"
            disabled={nextStop() === undefined}
            onClick={() => seek(nextStop()!)}
          >
            ▶
          </button>
          <button
            type="button"
            class="speed"
            aria-label="再生の速さ"
            onClick={() => setSpeed(speed() === 4 ? 1 : speed() * 2)}
          >
            {speed()}倍
          </button>
        </div>

        <div class="bar">
          <div class="marks">
            <For each={marks()}>
              {(k) => (
                <button
                  type="button"
                  tabindex={-1}
                  title={k.text}
                  aria-label={k.text}
                  class={`t-${k.st}`}
                  style={{
                    left: `${max() <= 1 ? 0 : ((k.seq - 1) / (max() - 1)) * 100}%`,
                  }}
                  onClick={() => seek(k.seq)}
                >
                  {C.ST[k.st].icon}
                </button>
              )}
            </For>
          </div>
          <Slider value={currentSeq()} min={1} max={max()} onValueChange={(v) => seek(v as number)}>
            <SliderControl class="sl">
              <SliderTrack class="sl-track">
                <SliderIndicator class="sl-fill" />
                <SliderThumb class="sl-thumb" aria-label="時点" />
              </SliderTrack>
            </SliderControl>
          </Slider>
        </div>

        <div class="clock">
          <b>{C.hm(m().ts)}</b>
          <small>
            記録 {currentSeq()}／{max()}
          </small>
        </div>

        <button
          type="button"
          class="latest"
          disabled={!canFollowRestore()}
          onClick={() => {
            setHandMoved(false);
            setFollowSignal((n) => n + 1);
            seek(max());
          }}
        >
          {handMoved() && currentSeq() === max() ? "自動追従に戻す" : "最新へ"}
        </button>
      </footer>
    );
  };

  const sideNode = () =>
    viewMode() === "sse"
      ? undefined
      : (sel()?.node ?? (phone() ? undefined : m().execs.at(-1)?.nodeId));

  const showAside = () => viewMode() !== "sse" && (!phone() || sideNode() !== undefined);

  const selectItems = createMemo(() => {
    const listed = runList().map((r) => {
      const time = r.startedAt !== null ? `${C.hm(r.startedAt)} ` : "";
      const label = r.title ? `${time}${r.title} (${r.runId.slice(0, 10)})` : `${time}${r.runId}`;
      return { value: r.runId, label };
    });
    // The run shown may be older than the list goes back.
    const { id, name } = rec();
    return listed.some((r) => r.value === id) ? listed : [...listed, { value: id, label: name }];
  });

  const elapsedMs = () => {
    const cur = rec();
    const curM = m();
    const endTs =
      curM.live && !C.isTerminalEvents(cur.events) ? Math.max(curM.ts, nowClock()) : curM.ts;
    return Math.max(0, endTs - cur.events[0]!.ts);
  };

  return (
    <div class={`app ${phone() ? "phone" : "desk"}`}>
      <svg width="0" height="0" style={{ position: "absolute" }} aria-hidden="true">
        <defs>
          <For
            each={
              [
                ["mk-idle", "#b9c0c4"],
                ["mk-went", "#3f4b57"],
                ["mk-no", "#b4412f"],
              ] as const
            }
          >
            {([mkId, color]) => (
              <marker
                id={mkId}
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="11"
                markerHeight="11"
                markerUnits="userSpaceOnUse"
                orient="auto"
              >
                <path d="M0,0 L10,5 L0,10 z" fill={color} />
              </marker>
            )}
          </For>
        </defs>
      </svg>

      <header>
        <div class="title">
          <h1>{rec().name}</h1>
          <span class="clip" id="link">
            {link()}
          </span>
          <Show when={dbPath()}>
            <span class="db-pill" title={dbPath()}>
              DB: {dbPath().split("/").slice(-2).join("/")}
            </span>
          </Show>
        </div>

        <nav class="view-tabs" role="tablist" aria-label="表示切替">
          <button
            type="button"
            role="tab"
            aria-selected={viewMode() === "sse" ? "true" : "false"}
            class={viewMode() === "sse" ? "on" : ""}
            onClick={() => setViewMode("sse")}
          >
            生 SSE
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode() === "flow" ? "true" : "false"}
            class={viewMode() === "flow" ? "on" : ""}
            onClick={() => setViewMode("flow")}
          >
            ワークフロー図
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode() === "game" ? "true" : "false"}
            class={viewMode() === "game" ? "on" : ""}
            onClick={() => setViewMode("game")}
          >
            ゲーム工場
          </button>
        </nav>

        <div class="recs">
          <Select
            value={activeId()}
            onValueChange={(v) => {
              if (!v) return;
              const entry = runList().find((r) => r.runId === v);
              switchRun(v as string, entry?.title ?? null);
            }}
            items={selectItems()}
          >
            <SelectLabel>見る実行</SelectLabel>
            <SelectTrigger class="sel">
              <SelectValue /> ▾
            </SelectTrigger>
            <SelectContent class="sel-pop">
              <For each={runList()}>
                {(r) => (
                  <SelectItem class="sel-item" value={r.runId}>
                    {r.startedAt !== null ? `${C.hm(r.startedAt)} ` : ""}
                    {r.title ? `${r.title} ` : ""}
                    {r.runId}（{r.status}）
                  </SelectItem>
                )}
              </For>
            </SelectContent>
          </Select>
        </div>

        <div class="now" role="status">
          <Badge st={runSummary().st}>{runSummary().text}</Badge>
          <Show when={!m().live}>
            <span class="pastnote">{C.hm(m().ts)} の時点</span>
          </Show>
          <span class="sum">
            {C.formatDuration(elapsedMs())}・${m().s.usage.costUsd.toFixed(2)}
          </span>
        </div>
      </header>

      <Show when={unreadable() ? UNREADABLE : warning()}>
        {(msg) => (
          <div class="warn-banner" role="alert">
            {msg()}
          </div>
        )}
      </Show>

      <main>
        <Show when={viewMode() === "sse"}>
          <RawSseView
            rec={rec}
            seq={currentSeq}
            rawFrames={rawFrames}
            onSelectSeq={(s) => seek(s)}
          />
        </Show>

        <Show when={viewMode() === "flow"}>
          <FlowView
            m={m}
            phone={phone}
            selectedNode={() => sideNode()}
            onSelectNode={(nodeId) => setSel(nodeId === null ? null : { node: nodeId })}
            followSignal={followSignal}
            handMoved={handMoved}
            onHandMove={() => setHandMoved(true)}
          />
        </Show>

        <Show when={viewMode() === "game"}>
          <GameFactoryView
            m={m}
            phone={phone}
            selectedNode={() => sideNode()}
            onSelectNode={(nodeId) => setSel(nodeId === null ? null : { node: nodeId })}
            onSeek={seek}
          />
        </Show>

        <Show when={showAside()}>
          <aside aria-label="工程の中身">
            <Show when={phone()}>
              <button type="button" class="close" onClick={() => setSel(null)}>
                閉じる
              </button>
            </Show>
            <Show
              when={sideNode()}
              fallback={
                <div class="detail detail-empty">
                  <h2>工程の詳細</h2>
                  <p class="why">
                    工程をクリックすると詳細が表示されます。実行が始まると自動で表示します。
                  </p>
                </div>
              }
            >
              {(nodeId) => <Detail node={nodeId()} />}
            </Show>
          </aside>
        </Show>
      </main>

      <Player />
    </div>
  );
};

const Root = () => (
  <Show
    when={currentRec() !== undefined}
    fallback={
      <div class="empty-state">
        <h1>fcktory 実行ビューア</h1>
        <p id="link">
          {link()}：
          {unreadable()
            ? UNREADABLE
            : !dbReady()
              ? "まだ実行データベースがありません。fcktory が動き始めると自動で表示します。"
              : requestedRun() !== null && !activeId()
                ? requestedTimedOut()
                  ? `実行 ${requestedRun()} がまだ見つかりません（起動準備中か、開始前に中断した可能性があります）。そのまま待つか、下のボタンから最新の実行を開けます。`
                  : `実行 ${requestedRun()} の開始を待っています…`
                : activeId() || "実行を探しています…"}
        </p>
        <Show when={requestedRun() !== null && !activeId() && runList()[0] !== undefined}>
          <button
            type="button"
            class="latest"
            onClick={() => {
              setRequestedRun(null);
              const top = runList()[0];
              if (top !== undefined) switchRun(top.runId, top.title);
            }}
          >
            最新の実行を見る
          </button>
        </Show>
        <Show when={dbPath()}>
          <code>{dbPath()}</code>
        </Show>
      </div>
    }
  >
    <App />
  </Show>
);

void refreshRuns();
setInterval(() => {
  void refreshRuns();
}, 3000);
setInterval(() => {
  setNowClock(Date.now());
  if (!activeId() && requestedRun() !== null && !requestedTimedOut()) void refreshRuns();
}, 1000);

render(() => <Root />, document.getElementById("root")!);
