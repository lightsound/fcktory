import { createEffect, createMemo, createSignal, For, onCleanup } from "solid-js";
import * as C from "../model/core.ts";
import * as F from "../model/flow.ts";
import {
  buildWorld,
  cursorOf,
  eventsToActOut,
  HARBOR,
  partyOf,
  type TownCursor,
} from "../model/station.ts";
import { adventureLog, type Beat, beatsOf, type LogEntry } from "../model/story.ts";
import { createTownScene } from "./town/scene.ts";
import { type Cue, playCue } from "./town/sound.ts";

interface GameFactoryViewProps {
  readonly m: () => C.RunModel;
  readonly phone: () => boolean;
  readonly selectedNode: () => string | undefined;
  readonly onSelectNode: (nodeId: string | null) => void;
  readonly onSeek: (seq: number) => void;
}

/** The one sound for a step of the story, the most important first. */
const cueOf = (
  beats: ReadonlyArray<Beat>,
  events: ReadonlyArray<C.RunRecord["events"][number]>,
  cleared: boolean,
): Cue | undefined => {
  if (events.some((e) => e.type === "run.completed")) return cleared ? "done" : "bounce";
  const scenes = beats.flatMap((b) => b.scenes);
  if (events.some((e) => e.type === "gate.opened")) return "gate";
  if (scenes.some((s) => s.kind === "lose")) return "bounce";
  return beats.length > 0 ? "step" : undefined;
};

/** Scrollable log of the adventure: a click jumps to that moment and opens its step. */
const AdventureLog = (props: {
  readonly entries: () => ReadonlyArray<LogEntry>;
  readonly onOpen: (entry: LogEntry) => void;
}) => {
  let list: HTMLOListElement | undefined;
  let following = true;
  createEffect(props.entries, () => {
    if (following && list !== undefined) list.scrollTop = list.scrollHeight;
  });
  return (
    <ol
      class="rpg-log"
      aria-label="冒険の記録"
      ref={(el) => {
        list = el;
      }}
      onScroll={() => {
        following = list!.scrollHeight - list!.scrollTop - list!.clientHeight < 12;
      }}
    >
      <For each={props.entries()} keyed={(e) => e.id}>
        {(e) => (
          <li>
            <button
              type="button"
              class={`tone-${e().tone}`}
              title={`${e().text}${e().detail ? `\n${e().detail}` : ""}`}
              onClick={() => {
                following = true;
                props.onOpen(e());
              }}
            >
              <time>{e().time}</time>
              <b>{e().stage}</b>
              <span>{e().text}</span>
              <small>{e().detail}</small>
            </button>
          </li>
        )}
      </For>
    </ol>
  );
};

/**
 * The workflow diagram as a 16-bit world map: one stage per node under its own name, one road per
 * edge, red lanes for the ways back, and adventurers wherever work is under way. Drawn from
 * `GraphIR` and `RunState` only.
 */
export const GameFactoryView = (props: GameFactoryViewProps) => {
  const [soundOn, setSoundOn] = createSignal(false);
  const world = createMemo(() => buildWorld(props.m()));
  const party = createMemo(() => partyOf(props.m(), world()));
  const loops = createMemo(() => Object.keys(props.m().g.loops));
  const loopTexts = createMemo(() =>
    Object.fromEntries(
      loops().map((id) => {
        const { n, parts } = F.loopLines(props.m(), id);
        return [id, { n, text: parts.join("・") }];
      }),
    ),
  );
  const log = createMemo(() => adventureLog(props.m(), world()));
  const here = createMemo(() =>
    party()
      .map((id) => world().stops.find((s) => s.id === id)?.name ?? "")
      .join("・"),
  );

  let canvasEl: HTMLCanvasElement | undefined;
  let scene: ReturnType<typeof createTownScene> | undefined;
  let cursor: TownCursor | null = null;
  let rafId = 0;
  let last = performance.now();

  const tick = (now: number) => {
    rafId = requestAnimationFrame(tick);
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    const { g, s } = props.m();
    scene?.frame(
      {
        graph: g,
        world: world(),
        party: party(),
        loopTexts: loopTexts(),
        phone: props.phone(),
        selectedNode: props.selectedNode(),
        cleared: C.isCleared(props.m()),
        failed: s.status === "failed",
      },
      dt,
    );
  };
  rafId = requestAnimationFrame(tick);
  onCleanup(() => cancelAnimationFrame(rafId));

  createEffect(
    () => ({ m: props.m(), world: world(), sound: soundOn() }),
    ({ m, world: map, sound }) => {
      if (canvasEl === undefined) return;
      scene ??= createTownScene(canvasEl);
      const events = eventsToActOut(cursor, m);
      cursor = cursorOf(m);
      if (events === null) {
        scene.settle(C.isCleared(m));
        return;
      }
      const beats = beatsOf(m, map, events);
      scene.play(beats);
      const cue = cueOf(beats, events, C.isCleared(m));
      if (sound && cue !== undefined) playCue(cue);
    },
  );

  const hitAt = (ev: MouseEvent) => {
    const box = canvasEl!.getBoundingClientRect();
    const id = scene?.hit(ev.clientX - box.left, ev.clientY - box.top);
    return id === HARBOR ? undefined : id;
  };

  // Dragging looks around when the map is larger than the screen; a tap opens the node.
  let grip: { x: number; y: number; moved: boolean } | undefined;
  const onDrag = (ev: PointerEvent) => {
    if (grip === undefined) {
      canvasEl!.style.cursor = hitAt(ev) === undefined ? "default" : "pointer";
      return;
    }
    const [dx, dy] = [ev.clientX - grip.x, ev.clientY - grip.y];
    if (!grip.moved && Math.hypot(dx, dy) < 6) return;
    grip = { x: ev.clientX, y: ev.clientY, moved: true };
    scene?.pan(dx, dy);
  };
  const onRelease = (ev: PointerEvent) => {
    const tapped = grip?.moved === false;
    grip = undefined;
    if (!tapped) return;
    props.onSelectNode(hitAt(ev) ?? null);
  };

  return (
    <section class="rpg-shell" aria-label="RPG ワールドマップ ビュー">
      <div class="rpg-hud">
        <div class="rpg-hud-group">
          <span class="rpg-chip rpg-where">
            いま <b>{here()}</b>
          </span>
          <span class={`rpg-chip ${world().bounces > 0 ? "warn" : ""}`}>
            差し戻し <b>{world().bounces}</b>
          </span>
          <For each={loops()}>
            {(loopId) => (
              <span class="rpg-chip">
                {C.loopLabel(props.m().g, loopId)} <b>{C.roundText(props.m(), loopId)}</b>
              </span>
            )}
          </For>
        </div>
        <div class="rpg-hud-group">
          <For each={world().vendors}>
            {(v) => (
              <span class={`rpg-vendor ${v.active ? "is-active" : ""} ${v.held ? "is-held" : ""}`}>
                <i />
                {v.name}
                {v.held ? "（枠待ち）" : ""}
              </span>
            )}
          </For>
          <button
            type="button"
            class={`rpg-sound ${soundOn() ? "on" : ""}`}
            aria-pressed={soundOn() ? "true" : "false"}
            onClick={() => setSoundOn((v) => !v)}
          >
            {soundOn() ? "♪ 音 ON" : "♪ 音 OFF"}
          </button>
        </div>
      </div>

      <div class="rpg-stage">
        <canvas
          ref={(el) => {
            canvasEl = el;
          }}
          class="rpg-canvas"
          onPointerDown={(ev) => {
            grip = { x: ev.clientX, y: ev.clientY, moved: false };
            canvasEl!.setPointerCapture(ev.pointerId);
          }}
          onPointerMove={onDrag}
          onPointerUp={onRelease}
          onPointerCancel={() => {
            grip = undefined;
          }}
        />
      </div>

      <AdventureLog
        entries={log}
        onOpen={(entry) => {
          props.onSeek(entry.seq);
          if (entry.nodeId !== null) props.onSelectNode(entry.nodeId);
        }}
      />
    </section>
  );
};
