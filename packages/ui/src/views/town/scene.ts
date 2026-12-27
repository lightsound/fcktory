import type { StationKind } from "../../../../../src/schema/types.ts";
import type { GraphLike, StepVisualState } from "../../model/core.ts";
import { createMarch, type Performer } from "../../model/march.ts";
import type { Stop, World } from "../../model/station.ts";
import { type Beat, foeOf, type Move } from "../../model/story.ts";
import {
  burst,
  drawBlade,
  drawBody,
  drawCampfire,
  drawCut,
  drawFight,
  drawFoe,
  drawForging,
  drawLightning,
  drawStars,
} from "./actors.ts";
import { drawQuay, HOUSE_BASE, HOUSE_CX, houseArt, SHIP_H, SHIP_W, shipArt } from "./houses.ts";
import {
  FOOT,
  layoutWorld,
  type Plot,
  type Point,
  pointOn,
  ROOF,
  type WorldMap,
} from "./layout.ts";
import { drawItem, PERSON_H, PERSON_W, personSprite } from "./people.ts";
import { drawGlow, type G, INK, makeLayer, noise, px, stamp } from "./pixels.ts";
import { hasLighthouse, type LitRoad, paintTerrain, shoreAt } from "./terrain.ts";

interface TownState {
  readonly graph: GraphLike;
  readonly world: World;
  /** Stops an adventurer belongs at now. */
  readonly party: ReadonlyArray<string>;
  /** What to write on the lane of each loop. */
  readonly loopTexts: Readonly<Record<string, { readonly n: number; readonly text: string }>>;
  readonly phone: boolean;
  readonly selectedNode: string | undefined;
  /** Ended with a result to ship; a run thrown away is not. */
  readonly cleared: boolean;
  readonly failed: boolean;
}

interface Words {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly color: string;
  readonly edge?: string;
}

interface SignText {
  readonly lines: ReadonlyArray<string>;
  readonly size: number;
}

const FONT = `"Hiragino Sans", "Noto Sans JP", "Yu Gothic UI", system-ui, sans-serif`;
/** Drawing board of one adventurer with a foe; the spot is at its middle, near the bottom. */
const STAGE_W = 170;
const STAGE_UP = 118;
const STAGE_H = 150;
const DEPART_SECONDS = 4.5;
const POP_LIFE = 1.9;
const HERO_X = -16;
const FOE_X = 17;

const STATE_COLOR: Readonly<Record<StepVisualState, string>> = {
  idle: "#8a8296",
  running: "#4ad0ff",
  done: "#5cd67a",
  past: "#5cd67a",
  no: "#ff6a6a",
  bad: "#ff6a6a",
  discarded: "#ff6a6a",
  failed: "#ff5a5a",
  gate: "#ffd84a",
  wait: "#b890ff",
  suspended: "#b890ff",
  cut: "#b890ff",
  stopped: "#8a8296",
};

const WHO_COLOR: Readonly<Record<string, string>> = {
  Claude: "#ff9d5c",
  Codex: "#5fe0a4",
  Gemini: "#8ab4ff",
  Devin: "#cfa0ff",
};

/** Light a house throws on its yard while work is under way, as "r, g, b". */
const WORK_LIGHT: Readonly<Record<StationKind, string> & Record<string, string | undefined>> = {
  design_room: "120, 180, 255",
  forge: "255, 150, 60",
  lab_fast: "120, 240, 255",
  lab_deep: "100, 255, 180",
  council_room: "210, 130, 255",
  control_tower: "255, 215, 90",
  shipping_dock: "255, 215, 90",
};
/** Of a kind of house this viewer does not know yet. */
const SOME_LIGHT = "255, 215, 90";

const isHeld = (st: StepVisualState) => st === "wait" || st === "suspended";
const isBusy = (st: StepVisualState) => st === "running" || st === "gate";
const isCleared = (st: StepVisualState) => st === "done" || st === "past";
const isRefused = (st: StepVisualState) => st === "no" || st === "bad" || st === "discarded";

/** Quest mark: a tapered bar and a round dot with open space between them. */
const QUEST = [
  "...oooooooo...",
  "..owwyyyyyyo..",
  ".owwyyyyyyyYo.",
  ".owwyyyyyyyYo.",
  ".owwyyyyyyyYo.",
  ".owwyyyyyyyYo.",
  "..owyyyyyyYo..",
  "..owyyyyyyYo..",
  "..owyyyyyyYo..",
  "...owyyyyYo...",
  "...owyyyyYo...",
  "...owyyyyYo...",
  "....owyyYo....",
  "....owyyYo....",
  "....oooooo....",
  "..............",
  "..............",
  "..............",
  "....oooooo....",
  "...owwyyyYo...",
  "...owyyyyYo...",
  "...oyyyyyYo...",
  "...oyyyyYYo...",
  "....oooooo....",
];
const ZED = ["ooooooo", "owwwwwo", "ooowwoo", ".owwoo.", "oowwooo", "owwwwwo", "ooooooo"];
const GLASS = ["ooooooo", "onnnnno", ".owswo.", "..oso..", ".owswo.", "onnnnno", "ooooooo"];

const PUFFS: Array<HTMLCanvasElement> = [];

/** Round smoke puff of radius `r`, painted once per size. */
const puffArt = (r: number): HTMLCanvasElement => {
  const hit = PUFFS[r];
  if (hit !== undefined) return hit;
  const { canvas, g } = makeLayer(r * 2 + 1, r * 2 + 1);
  for (let j = -r; j <= r; j += 1) {
    const half = Math.floor(Math.sqrt(r * r - j * j));
    px(g, "#8b8698", r - half, r + j, half * 2 + 1, 1);
    if (j < r - 1) px(g, "#f0edf4", r - half, r + j, Math.max(1, half + 1), 1);
  }
  PUFFS[r] = canvas;
  return canvas;
};

const SEGMENTS = new Intl.Segmenter("ja", { granularity: "word" });

/** Frames of the surf, one full swell. */
const SURF_FRAMES = 40;
const SURF_W = 26;

/** Owns the canvas: keeps the map and the running story, and paints one frame at a time. */
export const createTownScene = (canvas: HTMLCanvasElement) => {
  const screen = canvas.getContext("2d", { alpha: false })!;
  let scale = 1;
  let cssPerPx = 1;
  let town: WorldMap | undefined;
  let terrain: HTMLCanvasElement | undefined;
  let lit: ReadonlyArray<LitRoad> = [];
  let quay: HTMLCanvasElement | undefined;
  let surf: Array<HTMLCanvasElement | undefined> = [];
  let layer = makeLayer(1, 1);
  const actor = makeLayer(STAGE_W, STAGE_H);
  let layoutKey = "";
  let words: Array<Words> = [];
  let signs = new Map<string, SignText>();
  const march = createMarch();
  let pops: Array<{ text: string; color: string; x: number; y: number; age: number }> = [];
  let shake = 0;
  let voyage = 0;
  let clock = 0;
  let camX = 0;
  let camY = 0;
  let camReady = false;
  /** Set while the viewer looks around by hand; the next event takes the camera back. */
  let handHeld = false;

  const ensureLayout = (state: TownState): WorldMap => {
    // Plain screens get a double-size picture too, so the art can use quarter steps there.
    const dpr = Math.max(2, window.devicePixelRatio || 1);
    const deviceW = Math.max(1, Math.round(canvas.clientWidth * dpr));
    const deviceH = Math.max(1, Math.round(canvas.clientHeight * dpr));
    const { roads, stops } = state.world;
    const shape = `${stops.map((s) => s.id).join()}|${roads.map((r) => r.id).join()}`;
    const key = `${deviceW}x${deviceH}@${dpr}|${state.phone}|${shape}`;
    if (town !== undefined && key === layoutKey) return town;
    layoutKey = key;
    canvas.width = deviceW;
    canvas.height = deviceH;
    town = layoutWorld(state.graph, state.world, state.phone, deviceW, deviceH, dpr);
    scale = town.scale;
    cssPerPx = scale / dpr;
    ({ ground: terrain, lit } = paintTerrain(town));
    const pier = makeLayer(town.w, town.h);
    const length = town.folded ? 26 : Math.min(84, town.w - town.quay.x - 22);
    drawQuay(pier.g, town.quay.x, town.quay.y, length);
    quay = pier.canvas;
    surf = [];
    signs = new Map();
    pops = [];
    camReady = false;
    layer = makeLayer(town.viewW, town.viewH);
    return town;
  };

  const nameSize = () => Math.max(11.5, Math.min(15, 14.5 * cssPerPx));
  const smallSize = () => Math.max(9.5, nameSize() - 2.5);
  const setFont = (size: number) => {
    screen.font = `700 ${size * (scale / cssPerPx)}px ${FONT}`;
  };
  const widthOf = (text: string, size: number): number => {
    setFont(size);
    return screen.measureText(text).width / scale;
  };
  const fit = (text: string, size: number, max: number): string => {
    if (widthOf(text, size) <= max) return text;
    const letters = Array.from(text);
    while (letters.length > 1 && widthOf(`${letters.join("")}…`, size) > max) letters.pop();
    return `${letters.join("")}…`;
  };

  /** The name on one line, or on two of similar length broken between words. */
  const signText = (name: string, max: number): SignText => {
    const old = signs.get(name);
    if (old !== undefined) return old;
    let size = nameSize();
    let lines: ReadonlyArray<string> = [name];
    if (widthOf(name, size) > max) {
      const parts = [...SEGMENTS.segment(name)].map((s) => s.segment);
      let best = Infinity;
      for (let i = 1; i < parts.length; i += 1) {
        const pair = [parts.slice(0, i).join("").trim(), parts.slice(i).join("").trim()];
        const wide = Math.max(...pair.map((p) => widthOf(p, size)));
        // Never start a line with a mark or leave a number alone on it.
        if (/^[:：・）)\d]/.test(pair[1]!)) continue;
        // Best right after a particle, where a reader would pause.
        const score = wide * (/[のをにへとはがで:：]$/.test(pair[0]!) && wide <= max ? 0.6 : 1);
        if (score < best) [best, lines] = [score, pair];
      }
      // A long word gets smaller letters before any of it is cut off.
      const widest = Math.max(...lines.map((l) => widthOf(l, size)));
      size = Math.max(9.5, Math.min(size, (size * max) / widest));
      lines = lines.map((l) => fit(l, size, max + 1));
    }
    const text = { lines, size };
    signs.set(name, text);
    return text;
  };

  const panel = (
    g: G,
    x: number,
    y: number,
    w: number,
    h: number,
    fill: string,
    edge: string,
  ): void => {
    px(g, INK, x, y - 1, w, h + 2);
    px(g, INK, x - 1, y, w + 2, h);
    px(g, edge, x, y, w, h);
    px(g, fill, x + 1, y + 1, w - 2, h - 2);
  };

  /** Sign of a stage: the workflow's own name for it, who works there and how it stands. */
  const drawSign = (g: G, stop: Stop, plot: Plot, selected: boolean): void => {
    const small = smallSize();
    const dock = stop.station === "shipping_dock";
    const max = (dock ? 100 : town!.cell) - 6;
    const { lines, size } = signText(stop.name, max);
    const lineH = Math.ceil((size * 1.12) / cssPerPx);
    const smallH = Math.ceil((small * 1.15) / cssPerPx);
    const who = `${stop.who}${stop.visits > 1 ? ` ${stop.visits}回` : ""}`;
    const inner = Math.max(widthOf(who, small) + 8, ...lines.map((l) => widthOf(l, size)));
    const w = Math.ceil(inner) + 6;
    const h = lines.length * lineH + smallH + 5;
    const y = plot.base + 32;
    // The harbor's sign hangs over the water, clear of the last stage on land.
    const left = dock && !town!.folded ? town!.coast - 1 : plot.cx - w / 2;
    const x = Math.round(Math.min(town!.w - w - 2, Math.max(2, left)));
    const busy = isBusy(stop.st) && Math.floor(clock * 3) % 2 === 0;
    const edge = selected ? "#ffe95a" : busy ? "#ffffff" : STATE_COLOR[stop.st];
    panel(g, x, y, w, h, selected ? "#5a4210" : stop.st === "idle" ? "#3a3044" : "#2a1f3c", edge);
    lines.forEach((text, i) => {
      const at = { x: x + w / 2, y: y + 2.5 + lineH * (i + 0.5) };
      words.push({ text, ...at, size, color: selected ? "#fff3a0" : "#ffffff" });
    });
    const base = y + 2.5 + lines.length * lineH + smallH / 2;
    const whoW = widthOf(who, small);
    px(g, STATE_COLOR[stop.st], x + w / 2 - whoW / 2 - 5, base - 2, 4, 4);
    words.push({
      text: who,
      x: x + w / 2 + 2,
      y: base,
      size: small,
      color: WHO_COLOR[stop.who.replace("（交代）", "")] ?? "#e6dcc4",
    });
  };

  const drawBubble = (g: G, stop: Stop, x0: number, tip: number): void => {
    if (stop.talk === null) return;
    const size = Math.max(10.5, nameSize() - 1);
    const held = isHeld(stop.st);
    const icon = held ? 10 : 0;
    const text = fit(stop.talk, size, stop.kind === "gate" ? 260 : 170);
    const w = Math.ceil(widthOf(text, size)) + 9 + icon;
    const h = Math.max(held ? 11 : 0, Math.ceil(size / cssPerPx) + 5);
    const x = Math.max(camX + 2, Math.min(camX + town!.viewW - w - 3, Math.round(x0 - w / 2)));
    const y = Math.round(tip - h - 4);
    panel(g, x, y, w, h, "#fffdf4", stop.st === "gate" ? "#ffd84a" : held ? "#d8c4ff" : "#ffffff");
    for (let j = 0; j < 4; j += 1) px(g, INK, x0 - 4 + j, y + h + j, 9 - j * 2, 1);
    for (let j = 0; j < 3; j += 1) px(g, "#fffdf4", x0 - 3 + j, y + h - 1 + j, 7 - j * 2, 1);
    if (held) {
      const colors = { o: INK, n: "#ff9d3a", w: "#cfeaff", s: "#ffc21a" };
      stamp(g, GLASS, colors, x + 3, y + Math.round((h - GLASS.length) / 2));
    }
    const color = stop.st === "failed" ? "#b01f2c" : "#2a1c2e";
    words.push({ text, x: x + (w + icon) / 2, y: y + h / 2 + 0.3, size, color });
  };

  const drawSmoke = (g: G, plot: Plot): void => {
    for (let i = 0; i < 9; i += 1) {
      const k = (clock * 0.3 + i / 9) % 1;
      const r = 2 + Math.floor(k * 7);
      const x = Math.round(plot.cx + 23 + Math.sin(clock * 0.9 + i * 2) * 2 + k * 22);
      const y = Math.round(plot.base - 77 - k * 32);
      g.globalAlpha = Math.min(1, (1 - k) * 1.6) * 0.9;
      g.drawImage(puffArt(r), x - r, y - r);
    }
    g.globalAlpha = 1;
  };

  const drawHouse = (g: G, stop: Stop, plot: Plot, selected: boolean, night: boolean): void => {
    if (stop.station === "shipping_dock") return;
    const { cx, base } = plot;
    const art = houseArt(stop.station, night || isBusy(stop.st));
    const [x, y] = [cx - HOUSE_CX, base - HOUSE_BASE];
    if (selected) g.drawImage(art.outline, x - 2, y - 2);
    g.drawImage(art.body, x, y);
    if (stop.st === "running") {
      const flicker = stop.station === "forge" ? noise(Math.floor(clock * 9), 1, 36) * 0.25 : 0;
      const strength = 0.7 + Math.sin(clock * 3.2) * 0.14 + flicker;
      drawGlow(g, WORK_LIGHT[stop.station] ?? SOME_LIGHT, cx, base - 8, 60, strength);
      if (stop.station === "forge") {
        for (let i = 0; i < 9; i += 1) {
          const tall = 4 + Math.floor(noise(i, Math.floor(clock * 11), 31) * 9);
          px(g, "#ff6a2a", cx - 9 + i * 2, base - 5 - tall, 2, tall);
          px(g, "#ffc23a", cx - 9 + i * 2, base - 5 - (tall >> 1), 2, tall >> 1);
        }
        drawSmoke(g, plot);
      }
    }
    if (stop.station === "control_tower") {
      for (const side of [-1, 1]) {
        for (let i = 0; i < 12; i += 1) {
          const wave = Math.round(Math.sin(clock * 5 + i * 0.7) * 1.3 * (i / 12));
          const at = cx + side * 38 + 1 + i;
          px(g, INK, at, base - 77 + wave, 1, 8);
          px(g, i > 9 ? "#b82a40" : "#ff5a5a", at, base - 76 + wave, 1, 6);
        }
      }
    }
    if (isCleared(stop.st)) {
      // A little victory flag tells cleared stages apart at a glance.
      px(g, INK, cx - 45, base - 18, 3, 34);
      px(g, "#fff6e0", cx - 44, base - 17, 1, 32);
      for (let i = 0; i < 13; i += 1) {
        const wave = Math.round(Math.sin(clock * 4 + i * 0.6 + cx) * (i / 9));
        px(g, INK, cx - 42 + i, base - 19 + wave, 1, 11);
        px(g, "#3fc46a", cx - 42 + i, base - 18 + wave, 1, 9);
      }
      stamp(g, ["....w", "w..w.", ".ww.."], { w: "#ffffff" }, cx - 39, base - 15);
    }
  };

  /** One frame of the surf along the whole beach; `k` runs 0..1 over a swell. */
  const paintSurf = (t: WorldMap, k: number): HTMLCanvasElement => {
    const length = t.folded ? t.w : t.h;
    const strip = t.folded ? makeLayer(length, SURF_W) : makeLayer(SURF_W, length);
    for (let s = 0; s < length; s += 1) {
      const shore = shoreAt(t, s) - t.coast + 10;
      const reach = Math.round(Math.sin(k * Math.PI * 2 + s * 0.045) * 2.5) - 1;
      const spot = (c: string, d: number, len: number) =>
        t.folded ? px(strip.g, c, s, shore + d, 1, len) : px(strip.g, c, shore + d, s, len, 1);
      spot("#8fe0ea", Math.min(0, reach), Math.max(0, -reach) + 1);
      spot("#ffffff", reach, 2);
      if (noise(s >> 2, Math.floor(k * 5), 41) > 0.35) spot("#d4f6fa", reach + 6, 1);
    }
    return strip.canvas;
  };

  const drawSea = (g: G, t: WorldMap): void => {
    const phase = Math.floor(((clock * 0.2) % 1) * SURF_FRAMES);
    surf[phase] ??= paintSurf(t, phase / SURF_FRAMES);
    if (t.folded) g.drawImage(surf[phase], 0, t.coast - 10);
    else g.drawImage(surf[phase], t.coast - 10, 0);
    const [x0, y0] = t.folded ? [0, t.coast] : [t.coast, 0];
    for (let i = 0; i < 60; i += 1) {
      const blink = (clock * 0.45 + noise(i, 0, 42)) % 1;
      const turn = Math.floor(clock * 0.45 + noise(i, 0, 42));
      const x = x0 + 16 + Math.floor(noise(i, turn, 43) * (t.w - x0));
      const y = y0 + 10 + Math.floor(noise(i, turn, 44) * (t.h - y0));
      const len = Math.round(Math.sin(blink * Math.PI) * 6);
      if (len > 0) px(g, i % 4 === 0 ? "#ffffff" : "#86c8f0", x - (len >> 1), y, len, 1);
    }
  };

  const shipRock = () => Math.round(Math.sin(clock * 1.6) * 1.4);

  const shipAt = (t: WorldMap) => {
    const ease = voyage * voyage * (3 - 2 * voyage);
    if (t.folded) {
      const right = t.quay.x + 44;
      const x = right + SHIP_W < t.w ? right : t.quay.x - SHIP_W - 22;
      return { x: x + Math.round(ease * 10), y: t.coast + 84 - SHIP_H, ease };
    }
    const x = Math.min(t.quay.x + 24, t.w - SHIP_W - 1);
    const dockY = t.quay.y - 6 - SHIP_H;
    const farY = Math.max(24, dockY - 95);
    return { x, y: Math.round(dockY + (farY - dockY) * ease), ease };
  };

  /** White wake opening behind the ship, then slow ripples around it at anchor. */
  const drawWake = (g: G, t: WorldMap, x: number, y: number): void => {
    if (voyage === 0) return;
    const trail = t.folded ? 12 : Math.round((t.quay.y - 6 - SHIP_H - y) * 0.95);
    const calm = Math.max(0, (voyage - 0.8) / 0.2);
    for (let d = 0; d < trail; d += 3) {
      const spread = 20 + d * 0.22;
      const drift = Math.round(Math.sin(d * 0.35 - clock * 4) * 2);
      const len = 3 + Math.floor(noise(d, Math.floor(clock * 3), 45) * 5);
      g.globalAlpha = (1 - d / trail) * (1 - calm * 0.45);
      px(g, "#ffffff", x + 36 - spread + drift, y + 78 + d, len, 1);
      px(g, "#ffffff", x + 33 + spread - drift, y + 78 + d, len, 1);
      if (d % 6 === 0) px(g, "#c4ecfa", x + 26 + drift * 2, y + 78 + d, 18, 1);
    }
    for (let ring = 0; ring < 3; ring += 1) {
      const k = (clock * 0.22 + ring / 3) % 1;
      g.globalAlpha = (1 - k) * 0.7 * calm;
      for (let i = 0; i < 40; i += 1) {
        const a = (i / 40) * Math.PI * 2;
        const [rx, ry] = [32 + k * 22, 5 + k * 9];
        px(g, "#d4f6fa", x + 35 + Math.cos(a) * rx, y + 75 + Math.sin(a) * ry, 3, 1);
      }
    }
    g.globalAlpha = 1;
  };

  /** Gulls circling over the harbor. */
  const drawGulls = (g: G, t: WorldMap): void => {
    for (let i = 0; i < 3; i += 1) {
      const a = clock * (0.28 + i * 0.05) + i * 2.1;
      const middle = t.folded ? t.w * 0.7 : (t.coast + t.w) / 2 + 6;
      const x = Math.round(middle + Math.cos(a) * (26 + i * 8));
      const height = t.folded ? t.coast + 24 : t.h * (0.34 + i * 0.07);
      const y = Math.round(height + Math.sin(a * 1.3) * 16);
      const flap = Math.floor(clock * 5 + i) % 4;
      const wing = flap === 0 ? -2 : flap === 2 ? 1 : 0;
      px(g, "rgba(20,50,90,0.3)", x - 3, y + 18, 7, 1);
      for (const side of [-1, 1]) {
        px(g, "#ffffff", x + side * 2 - (side < 0 ? 1 : 0), y - 1, 2, 2);
        px(g, "#ffffff", x + side * 4 - (side < 0 ? 1 : 0), y - 1 + wing, 2, 1);
        px(g, "#5a6074", x + side * 6, y - 1 + wing, 1, 1);
      }
      px(g, "#ffffff", x - 1, y, 3, 2);
      px(g, "#ffa04a", x, y + 2, 1, 1);
    }
  };

  /** Cherry petals drifting over the road. */
  const drawPetals = (g: G, t: WorldMap): void => {
    const span = (t.folded ? t.w : t.coast) + 20;
    for (let i = 0; i < 22; i += 1) {
      const fall = clock * (7 + noise(i, 1, 81) * 7) + noise(i, 2, 82) * t.h;
      const y = fall % (t.h + 10);
      const slide = clock * 9 + noise(i, 3, 83) * span + Math.sin(clock * 1.4 + i) * 7;
      const x = slide % span;
      const turned = Math.floor(clock * 3 + i) % 2 === 0;
      px(g, i % 3 === 0 ? "#ffffff" : "#ffb4d0", x, y, turned ? 3 : 2, turned ? 1 : 2);
    }
  };

  const drawShip = (g: G, t: WorldMap, selected: boolean, withPr: boolean): void => {
    const { x, y } = shipAt(t);
    const rock = shipRock();
    px(g, "rgba(20,50,90,0.4)", x + 8, y + 72, 58, 5);
    if (selected) g.drawImage(shipArt(withPr).outline, x - 2, y + rock - 2);
    g.drawImage(shipArt(withPr).body, x, y + rock);
    for (let i = 0; i < 11; i += 1) {
      const wave = Math.round(Math.sin(clock * 2.2 + i * 1.4));
      px(g, i % 3 === 0 ? "#d4f6fa" : "#86c8f0", x + 6 + i * 5, y + 73 + wave, 4, 2);
    }
    for (let i = 0; i < 11; i += 1) {
      const wave = Math.round(Math.sin(clock * 5 + i * 0.6) * (i / 7));
      px(g, INK, x + 30 + i, y + 2 + rock + wave, 1, 7);
      px(g, voyage > 0 ? "#5cd67a" : "#4ab0ff", x + 30 + i, y + 3 + rock + wave, 1, 5);
    }
  };

  const drawLamp = (g: G, t: WorldMap): void => {
    if (!hasLighthouse(t)) return;
    const [x, y] = [t.coast + 20, 27];
    const turn = Math.sin(clock * 0.9);
    const reach = Math.round(66 * Math.abs(turn));
    g.globalAlpha = 0.25;
    for (let i = 6; i < reach; i += 1) {
      const half = Math.floor(i * 0.18) + 1;
      px(g, "#fff3b0", turn > 0 ? x + i : x - i, y - half, 1, half * 2);
    }
    g.globalAlpha = 1;
  };

  const drawFireworks = (g: G, map: WorldMap): void => {
    const colors = ["#ffe95a", "#ff6a8a", "#6ae0ff", "#7dffa0", "#e4a0ff", "#ffa04a"];
    for (let slot = 0; slot < 6; slot += 1) {
      const time = clock * 0.55 + slot / 6;
      const shot = Math.floor(time);
      const k = time - shot;
      const x = camX + map.viewW * (0.08 + 0.84 * noise(shot, slot, 51));
      const y = camY + 26 + noise(shot, slot, 52) * Math.min(60, map.viewH * 0.2);
      const color = colors[Math.floor(noise(shot, slot, 53) * colors.length)]!;
      if (k < 0.25) {
        const rise = k / 0.25;
        px(g, "#fff3b0", x, y + (1 - rise) * 70, 2, 4);
        px(g, color, x, y + (1 - rise) * 70 + 4, 2, 5);
        continue;
      }
      const b = (k - 0.25) / 0.75;
      const spread = 1 - (1 - b) ** 3;
      g.globalAlpha = b > 0.65 ? (1 - b) / 0.35 : 1;
      for (let ring = 1; ring <= 3; ring += 1) {
        const count = 5 + ring * 5;
        for (let i = 0; i < count; i += 1) {
          const a = (i / count) * Math.PI * 2 + ring;
          // A bright head with a short tail that shrinks as the burst slows down.
          for (let tail = 3; tail >= 0; tail -= 1) {
            const r = Math.max(0, spread * ring * 12 - tail * 3 * (1 - b));
            const c = tail === 0 ? "#ffffff" : ring === 2 ? "#fff3b0" : color;
            const fy = y + Math.sin(a) * r + b * b * 14;
            px(g, c, x + Math.cos(a) * r, fy, tail === 0 ? 2 : 1, tail === 0 ? 2 : 1);
          }
          if (b > 0.3)
            px(
              g,
              color,
              x + Math.cos(a) * spread * ring * 12,
              y + Math.sin(a) * spread * ring * 12 + b * b * 14,
              2,
              2,
            );
        }
      }
      g.globalAlpha = 1;
    }
  };

  /** Night falls over the finished town so its lamps and the fireworks stand out. */
  const drawNight = (g: G, t: WorldMap, shipSelected: boolean, withPr: boolean): void => {
    const dusk = Math.min(1, voyage * 2.5);
    g.globalAlpha = 0.5 * dusk;
    px(g, "#181048", 0, 0, t.w, t.h);
    g.globalAlpha = 1;
    // Stars overhead, denser over the open sea where they mirror in the water.
    for (let i = 0; i < 90; i += 1) {
      const sea = i % 3 !== 0;
      const x = noise(i, 1, 91) * t.w;
      const y = sea && !t.folded ? noise(i, 2, 92) * t.h * 0.3 : noise(i, 2, 92) * t.h;
      const twinkle = Math.sin(clock * (1.2 + noise(i, 3, 93) * 2) + i);
      g.globalAlpha = dusk * (0.45 + twinkle * 0.45);
      const c = i % 5 === 0 ? "#ffe9a0" : "#ffffff";
      px(g, c, x, y);
      if (i % 6 === 0 && twinkle > 0.2) {
        px(g, c, x - 1, y, 3, 1);
        px(g, c, x, y - 1, 1, 3);
      }
    }
    for (const p of t.plots) {
      if (p.station === "shipping_dock") continue;
      drawGlow(g, "255, 180, 80", p.cx, p.base - 14, 46, 0.7 * dusk);
    }
    const ship = shipAt(t);
    const sway = Math.sin(clock * 1.8) * 0.08;
    drawGlow(g, "255, 190, 90", ship.x + 36, ship.y + 50, 74, (0.62 + sway) * dusk);
    drawWake(g, t, ship.x, ship.y);
    // The ship keeps its own light, and its lanterns shimmer in the water.
    g.globalAlpha = 0.72 * dusk;
    if (shipSelected) g.drawImage(shipArt(withPr).outline, ship.x - 2, ship.y + shipRock() - 2);
    g.drawImage(shipArt(withPr).body, ship.x, ship.y + shipRock());
    g.globalAlpha = 1;
    for (const [x, y] of [
      [10, 48],
      [36, 6],
      [66, 52],
    ] as const) {
      const [lx, ly] = [ship.x + x, ship.y + y + shipRock()];
      drawGlow(g, "255, 220, 130", lx, ly, 12, (0.85 + sway) * dusk);
      px(g, "#fff7d0", lx - 1, ly - 1, 2, 2);
    }
    for (let i = 0; i < 14; i += 1) {
      const len = 3 + Math.round(noise(i, Math.floor(clock * 4), 94) * 9);
      g.globalAlpha = dusk * (0.8 - i * 0.05);
      const x = ship.x + 36 - (len >> 1) + Math.sin(clock * 2 + i * 1.7) * (5 + i);
      px(g, "#ffd88a", x, ship.y + 79 + i * 2, len, 1);
    }
    g.globalAlpha = 1;
  };

  const drawBoard = (g: G, text: string, x: number, y: number, hot: boolean): void => {
    const size = smallSize() + (hot ? 1 : 0);
    const w = Math.ceil(widthOf(text, size)) + 7;
    const h = Math.ceil(size / cssPerPx) + 4;
    const left = Math.round(Math.max(2, Math.min(town!.w - w - 2, x - w / 2)));
    const top = Math.round(Math.max(2, Math.min(town!.h - h - 2, y - h / 2)));
    panel(g, left, top, w, h, hot ? "#c01f38" : "#4a1c2c", hot ? "#ffd0d0" : "#d86a76");
    const color = hot ? "#ffffff" : "#ffd4d4";
    words.push({ text, x: left + w / 2, y: top + h / 2 + 0.3, size, color });
  };

  const drawWords = (): void => {
    screen.textAlign = "center";
    screen.textBaseline = "middle";
    screen.lineJoin = "round";
    for (const word of words) {
      setFont(word.size);
      if (word.edge !== undefined) {
        screen.strokeStyle = word.edge;
        screen.lineWidth = Math.max(3, word.size * 0.3) * (scale / cssPerPx);
        screen.strokeText(word.text, (word.x - camX) * scale, (word.y - camY) * scale);
      }
      screen.fillStyle = word.color;
      screen.fillText(word.text, (word.x - camX) * scale, (word.y - camY) * scale);
    }
  };

  const wayOf = (id: string) =>
    town!.roads.find((r) => r.id === id) ?? town!.returns.find((r) => r.id === id);

  const secondsFor = (move: Move): number => {
    const length = wayOf(move.road)?.path.length ?? 60;
    if (move.back) return Math.max(1.5, Math.min(2.4, length / 420));
    return Math.max(0.5, Math.min(2, length / 125));
  };

  /** Golden where somebody walked, glowing on the road just taken, plain stone elsewhere. */
  const drawRoads = (g: G, t: WorldMap, world: World): void => {
    const pulse = 0.5 + 0.5 * Math.sin(clock * 5);
    const countOf = (id: string) => world.roads.find((r) => r.id === id)?.count ?? 0;
    for (const road of lit) {
      const info = world.roads.find((r) => r.id === road.id);
      if (info === undefined || info.count === 0) continue;
      g.drawImage(road.canvas, road.x, road.y);
      if (!info.hot) continue;
      g.globalCompositeOperation = "lighter";
      g.globalAlpha = pulse * 0.4;
      g.drawImage(road.canvas, road.x, road.y);
      g.globalCompositeOperation = "source-over";
      g.globalAlpha = 1;
    }
    const drawn: Array<Point> = [];
    // Trails share lanes and parts of roads, so roads and walked trails go first and an arrow is never put next to another.
    const byUse = t.roads.toSorted(
      (a, b) => Number(a.trail) - Number(b.trail) || countOf(b.id) - countOf(a.id),
    );
    for (const way of byUse) {
      const info = world.roads.find((r) => r.id === way.id);
      const walked = info !== undefined && info.count > 0;
      const step = way.trail ? 64 : 22;
      const from = t.folded && !way.trail ? FOOT - 18 : 38;
      const until = way.path.length - (t.folded && !way.trail ? ROOF + 22 : 34);
      const flow = info?.hot === true ? (clock * 22) % step : step / 2;
      for (let d = from + flow; d < until; d += step) {
        const at = pointOn(way.path, d);
        if (way.trail && drawn.some((q) => Math.hypot(q.x - at.x, q.y - at.y) < 40)) continue;
        drawn.push(at);
        drawArrow(g, at, walked ? "#fffbe0" : "#e2dcc6", way.trail ? 3 : 4);
      }
    }
  };

  const drawArrow = (
    g: G,
    o: Point & { readonly dx: number; readonly dy: number },
    fill: string,
    size: number,
  ): void => {
    for (const [c, grow] of [
      [INK, 1],
      [fill, 0],
    ] as const) {
      for (let k = 0; k <= size; k += 1) {
        for (const side of [-1, 1]) {
          const x = o.x + o.dx * (size - 1 - k) - o.dy * k * side;
          const y = o.y + o.dy * (size - 1 - k) + o.dx * k * side;
          px(g, c, x - 1 - grow, y - 1 - grow, 3 + grow * 2, 2 + grow * 2);
        }
      }
    }
  };

  /** Red dotted lanes: where a failure at each stage leads back to, as in the workflow view. */
  const drawReturns = (g: G, t: WorldMap, state: TownState, flying: ReadonlySet<string>): void => {
    const ordered = t.returns
      .map((way) => ({ way, info: state.world.returns.find((r) => r.id === way.id) }))
      .toSorted((a, b) => (a.info?.count ?? 0) - (b.info?.count ?? 0));
    for (const { way, info } of ordered) {
      const hot = flying.has(way.id) || info?.hot === true;
      const used = (info?.count ?? 0) > 0;
      const c = hot ? "#ff3a4a" : used ? "#ff5a66" : "#f08a94";

      for (let d = hot ? (clock * 40) % 8 : 0; d < way.path.length - 5; d += 8) {
        const p = way.path[Math.floor(d)]!;
        px(g, used ? INK : "#8a2c3c", p.x - 2, p.y - 2, used ? 6 : 4, used ? 5 : 3);
        px(g, c, p.x - (used ? 1 : 2), p.y - (used ? 1 : 2), used ? 4 : 3, used ? 3 : 2);
      }
      drawArrow(g, pointOn(way.path, way.path.length - 3), c, 4);
    }
    for (const { way, info } of ordered) {
      if (info === undefined || info.count === 0) continue;
      const corner = way.path[Math.min(way.path.length - 1, t.folded ? 26 : 30)]!;
      const y = t.folded ? corner.y - 12 : info.inner ? corner.y - 2 : corner.y + 4;
      drawBoard(g, `×${info.count}`, corner.x, y, info.hot);
    }
    for (const sign of t.loopSigns) {
      const label = state.loopTexts[sign.loopId];
      if (label === undefined) continue;
      if (t.folded) drawBoard(g, `↩${label.n > 0 ? label.n : ""}`, sign.x, sign.y + 14, false);
      else drawBoard(g, `↩ ${label.text}`, sign.x, sign.y, false);
    }
  };

  const zoomOf = () => Math.max(1.1, Math.min(1.65, 1.38 / cssPerPx));

  /** Puts what `draw` paints around the origin on the screen, enlarged around the feet. */
  const perform = (at: Point, draw: (g: G) => void): void => {
    const { g } = actor;
    g.clearRect(0, 0, STAGE_W, STAGE_H);
    g.save();
    g.translate(STAGE_W / 2, STAGE_UP);
    draw(g);
    g.restore();
    const zoom = zoomOf() * scale;
    screen.drawImage(
      actor.canvas,
      Math.round((at.x - camX) * scale - (STAGE_W / 2) * zoom),
      Math.round((at.y - camY) * scale - STAGE_UP * zoom),
      Math.round(STAGE_W * zoom),
      Math.round(STAGE_H * zoom),
    );
  };

  const shadow = (g: G, x: number, y: number) => px(g, "rgba(30,20,40,0.4)", x - 7, y - 2, 14, 3);

  /** Golden pointer over the head, so nobody has to search for the adventurers. */
  const drawPointer = (g: G, x: number, feet: number): void => {
    drawGlow(g, "255, 240, 150", x, feet - 8, 22, 0.45 + Math.sin(clock * 3) * 0.12);
    const y = feet - 32 - Math.round(Math.abs(Math.sin(clock * 3.4)) * 3);
    for (let k = 0; k < 5; k += 1) px(g, INK, x - 5 + k, y + k, 11 - k * 2, 2);
    for (let k = 0; k < 4; k += 1) px(g, "#ffd21f", x - 4 + k, y + 1 + k, 9 - k * 2, 1);
  };

  const drawAtStop = (
    p: Extract<Performer, { at: "stop" }>,
    stop: Stop,
    plot: Plot,
    state: TownState,
    who: string,
  ): void => {
    const foeKind = foeOf(stop);
    const { scene, k } = p;
    perform({ x: plot.spot.x, y: plot.spot.y + 6 }, (g) => {
      const s = { g, clock, who };
      const hero: Point = { x: HERO_X, y: 0 };
      const foe: Point = { x: FOE_X, y: 1 };
      if (scene?.kind === "win" && foeKind !== undefined) {
        if (k < 0.4) {
          drawFoe(s, foeKind, foe.x + k * 8, foe.y, 1, { white: Math.floor(k * 14) % 2 === 0 });
        } else {
          const q = (k - 0.4) / 0.6;
          drawGlow(g, "255, 240, 160", foe.x, foe.y - 14, 44, (1 - q) * 0.9);
          burst(g, foe.x, foe.y - 14, q, ["#ffffff", "#ffe95a", "#7dffa0", "#6ae0ff"], 34);
        }
        drawCut(g, foe.x - 8, foe.y - 15, 21, Math.min(1, k * 1.8), "#ffe95a", 1);
        const reach = Math.sin(Math.min(1, k * 1.6) * Math.PI) * 12;
        shadow(g, hero.x, 0);
        drawBody(g, who, hero.x + reach, 0, { dir: 1, pose: "sideA" });
        drawBlade(g, hero.x + reach, 0, 1, 0.9);
        return;
      }
      if (scene?.kind === "lose") {
        if (foeKind !== undefined) {
          drawFoe(s, foeKind, foe.x - Math.sin(Math.min(1, k * 2) * Math.PI) * 17, foe.y, 1);
        }
        const thrown = Math.min(1, Math.max(0, k - 0.2) * 1.6);
        const [x, y] = [hero.x - thrown * 13, -Math.sin(thrown * Math.PI) * 10];
        drawBody(g, who, x, y, { dir: 1, pose: "blink", turn: -thrown * 0.9 });
        drawStars(g, x, y - 25, clock);
        if (k >= 0.75) return;
        if (foeKind === "slime") {
          drawCut(g, hero.x - 4, -10, 22, Math.min(1, k * 1.7), "#ff2a4a", -1);
          drawCut(g, hero.x + 4, -6, 16, Math.min(1, k * 1.5), "#ff2a4a", 1);
        } else drawLightning(g, hero.x, 0, k);
        burst(g, hero.x, -10, k / 0.75, ["#ff5a5a", "#ffe95a", "#ffffff"], 30);
        return;
      }
      if (state.failed) {
        drawBody(g, who, hero.x, 4, { dir: 1, pose: "blink", turn: -Math.PI / 2 });
        drawStars(g, hero.x - 8, -16, clock);
        return;
      }
      if (isHeld(stop.st)) {
        drawCampfire(s, foe.x, 0);
        drawBody(g, who, hero.x, 1, { dir: 1, pose: "blink" });
        for (let i = 0; i < 3; i += 1) {
          const wave = Math.sin(clock * 2.4 - i * 0.9);
          g.globalAlpha = 0.55 + 0.45 * Math.max(0, wave);
          const y = -24 - i * 3 + Math.round(wave * 1.2);
          stamp(g, ZED, { w: "#ffffff", o: "#6236b0" }, hero.x - 14 - i * 8, y);
        }
        g.globalAlpha = 1;
        return;
      }
      if (foeKind !== undefined && stop.st === "running") {
        drawPointer(g, hero.x, 0);
        drawFight(s, foeKind, hero, foe, 1);
        return;
      }
      if (stop.st === "running" && stop.kind === "ai") {
        drawPointer(g, hero.x + 4, 0);
        const item = stop.station === "forge" ? "sword" : "blueprint";
        drawForging(s, { x: hero.x + 4, y: 0 }, 1, item);
        return;
      }
      if (stop.kind === "ship" && state.cleared) {
        const hop = Math.abs(Math.sin(clock * 5)) * 6;
        drawPointer(g, 0, 0);
        shadow(g, 0, 0);
        drawBody(g, who, 0, -hop, { dir: 1, pose: "stand" });
        drawBlade(g, 0, -hop, 1, -0.15);
        burst(g, 0, -22, (clock * 0.8) % 1, ["#ffe95a", "#ffffff", "#ff9ac0"], 20);
        return;
      }
      // Waiting for a turn: whoever comes next already faces the foe.
      const waiting = foeKind !== undefined && !isCleared(stop.st) && !isRefused(stop.st);
      if (waiting && foeKind !== undefined) drawFoe(s, foeKind, foe.x, foe.y, 1);
      const gate = stop.kind === "gate";
      drawPointer(g, hero.x, 0);
      shadow(g, hero.x, 0);
      const pose = clock % 3.4 < 0.13 ? "blink" : gate || waiting ? "sideB" : "stand";
      drawBody(g, who, hero.x, gate ? 2 : 0, { dir: 1, pose });
      if (gate) drawItem(g, "parcel", hero.x + 7, -14);
    });
  };

  const drawOnRoad = (p: Extract<Performer, { at: "road" }>, who: string): Point | undefined => {
    const way = wayOf(p.move.road);
    if (way === undefined) return undefined;
    if (!p.move.back) {
      const d = p.k * (way.path.length - 1);
      const at = pointOn(way.path, d);
      const step = Math.floor(d / 7) % 2 === 0;
      const dir = at.dx >= -0.2 ? 1 : -1;
      // Walks from the hero's usual side of the first stage to that of the next.
      const x = at.x + HERO_X * zoomOf() * (Math.abs(p.k - 0.5) * 2) ** 3;
      perform({ x, y: at.y + 6 }, (g) => {
        for (let i = 0; i < 5; i += 1) {
          const k = (clock * 2.6 + i / 5) % 1;
          g.globalAlpha = (1 - k) * 0.85;
          px(g, "#fff3d6", -dir * (5 + k * 15) - 2, -2 - k * 4, 4, 3);
        }
        g.globalAlpha = 1;
        drawPointer(g, 0, 0);
        shadow(g, 0, 0);
        drawBody(g, who, 0, step ? -1 : 0, { dir, pose: step ? "sideA" : "sideB" });
        drawItem(g, "parcel", dir * 9 - 6, -13);
      });
      return at;
    }
    // Blown away: out to the red lane, tumbling along it, and down at the earlier stage.
    const from = town!.plots.find((q) => q.id === p.move.from)!.spot;
    const to = town!.plots.find((q) => q.id === p.move.to)!.spot;
    const k = p.k * p.k * (3 - 2 * p.k);
    const mix = (a: Point, b: Point, q: number) => ({
      x: a.x + (b.x - a.x) * q,
      y: a.y + (b.y - a.y) * q,
    });
    const at =
      k < 0.12
        ? mix(from, way.path[0]!, k / 0.12)
        : k > 0.9
          ? mix(way.path.at(-1)!, to, (k - 0.9) / 0.1)
          : way.path[Math.round(((k - 0.12) / 0.78) * (way.path.length - 1))]!;
    perform({ x: at.x, y: at.y + 14 }, (g) => {
      drawGlow(g, "255, 70, 80", 0, -12, 34, 0.9);
      const turn = -(Math.floor(p.k * 20) * Math.PI) / 4;
      drawBody(g, who, 0, 0, { dir: -1, pose: "blink", turn });
      drawStars(g, 0, -26, clock);
    });
    const y = at.y - 34 < camY + 8 ? at.y + 30 : at.y - 34;
    say("うわぁ！", at.x, y, "#ffd0d0", 1.15);
    return at;
  };

  const say = (text: string, x: number, y: number, color: string, grow: number): void => {
    const size = nameSize() * grow;
    const half = widthOf(text, size) / 2 + 3;
    const at = Math.max(camX + half, Math.min(camX + town!.viewW - half, x));
    words.push({ text, x: at, y, size, color, edge: INK });
  };

  /** Keeps the adventurers in view on maps larger than the screen. */
  const moveCamera = (t: WorldMap, focus: ReadonlyArray<Point>, dt: number): void => {
    const limit = (v: number, max: number) => Math.max(0, Math.min(max, v));
    if (!handHeld && focus.length > 0) {
      const mean = (pick: (p: Point) => number) =>
        focus.reduce((sum, p) => sum + pick(p), 0) / focus.length;
      const x = limit(mean((p) => p.x) - t.viewW / 2, t.w - t.viewW);
      const y = limit(mean((p) => p.y) - t.viewH * 0.56, t.h - t.viewH);
      const ease = camReady ? Math.min(1, dt * 5) : 1;
      camX += (x - camX) * ease;
      camY += (y - camY) * ease;
      camReady = true;
    }
    camX = Math.round(limit(camX, t.w - t.viewW) * scale) / scale;
    camY = Math.round(limit(camY, t.h - t.viewH) * scale) / scale;
  };

  const whereIs = (t: WorldMap, p: Performer): Point | undefined => {
    if (p.at === "stop") return t.plots.find((q) => q.id === p.stop)?.spot;
    const path = wayOf(p.move.road)?.path;
    return path?.[Math.round(p.k * (path.length - 1))];
  };

  const frame = (state: TownState, dt: number): void => {
    if (canvas.clientWidth === 0 || canvas.clientHeight === 0) return;
    if (state.world.stops.length === 0) return;
    const t = ensureLayout(state);
    const { g } = layer;
    const { world } = state;
    clock += dt;
    words = [];
    const spotOf = (id: string) => t.plots.find((p) => p.id === id)?.spot;
    for (const scene of march.update(dt, secondsFor)) {
      const spot = spotOf(scene.stop);
      if (spot === undefined) continue;
      const color =
        scene.kind === "lose" ? "#ff6a6a" : scene.kind === "say" ? "#ffe95a" : "#8dff8a";
      // A new word takes the place of an older one at the same stage.
      pops = pops.filter((p) => p.x !== spot.x || p.y !== spot.y - 58);
      pops = [...pops, { text: scene.text, color, x: spot.x, y: spot.y - 58, age: 0 }].slice(-4);
      if (scene.kind === "lose") shake = 0.45;
    }
    shake = Math.max(0, shake - dt);
    pops = pops.filter((p) => (p.age += dt) < POP_LIFE);
    // The ship waits for the hero to reach the harbor.
    if (!state.cleared) voyage = 0;
    else if (march.resting()) voyage = Math.min(1, voyage + dt / DEPART_SECONDS);

    const cast = march.performers(state.party, secondsFor);
    moveCamera(
      t,
      cast.flatMap((p) => whereIs(t, p) ?? []),
      dt,
    );
    const flying = new Set(cast.flatMap((p) => (p.at === "road" ? [p.move.road] : [])));

    g.setTransform(1, 0, 0, 1, 0, 0);
    g.drawImage(terrain!, -Math.round(camX), -Math.round(camY));
    g.translate(-Math.round(camX), -Math.round(camY));
    drawRoads(g, t, world);
    drawSea(g, t);
    drawLamp(g, t);
    g.drawImage(quay!, 0, 0);
    const selected = (id: string) => state.selectedNode === id;
    drawShip(g, t, selected(world.harborId), world.shipped);
    if (!state.cleared) drawPetals(g, t);
    drawReturns(g, t, state, flying);
    const visible = t.plots
      .filter((p) => p.base + FOOT > camY - 10 && p.base - ROOF - 40 < camY + t.viewH)
      .toSorted((a, b) => a.base - b.base)
      .flatMap((plot) => {
        const stop = world.stops.find((s) => s.id === plot.id);
        return stop === undefined ? [] : [{ plot, stop }];
      });
    for (const { plot, stop } of visible) {
      drawHouse(g, stop, plot, selected(stop.id), state.cleared);
      if (stop.station === "shipping_dock") {
        g.drawImage(personSprite("出荷", "stand"), plot.cx + 24, plot.spot.y - PERSON_H + 2);
      }
    }
    if (state.cleared) {
      drawNight(g, t, selected(world.harborId), world.shipped);
      drawFireworks(g, t);
    } else drawGulls(g, t);
    for (const { plot, stop } of visible) drawSign(g, stop, plot, selected(stop.id));
    const onStage = new Set(cast.flatMap((p) => (p.at === "stop" ? [p.stop] : [])));
    for (const { plot, stop } of visible) {
      if (!onStage.has(stop.id)) continue;
      // The word for what just happened takes the bubble's place while it shows.
      const popping = pops.some((p) => p.x === plot.spot.x && p.y === plot.spot.y - 58);
      if (!popping)
        drawBubble(g, stop, plot.cx, plot.spot.y + 6 - (stop.st === "gate" ? 36 : 40) * zoomOf());
      if (stop.st !== "gate") continue;
      const hop = Math.round(Math.abs(Math.sin(clock * 4)) * 5);
      const colors = { o: INK, y: "#ffd21f", Y: "#e08a10", w: "#fff7c0" };
      const y = plot.base - ROOF - 10 - hop;
      drawGlow(g, "255, 225, 90", plot.cx, y + 12, 26, 0.75);
      stamp(g, QUEST, colors, plot.cx - 7, y);
    }

    screen.imageSmoothingEnabled = false;
    const jolt = shake > 0 ? Math.round(Math.sin(shake * 70) * 3 * (shake / 0.45)) : 0;
    screen.drawImage(layer.canvas, jolt * scale, 0, t.viewW * scale, t.viewH * scale);
    for (const { plot, stop } of visible) {
      if (stop.kind !== "gate") continue;
      perform({ x: plot.spot.x, y: plot.spot.y + 6 }, (on) => {
        shadow(on, FOE_X, 0);
        const pose = (clock + plot.cx) % 3.1 < 0.13 ? "blink" : "stand";
        on.drawImage(personSprite("人", pose), FOE_X - PERSON_W / 2, -PERSON_H);
      });
    }
    for (const p of cast) {
      if (p.at === "road") {
        drawOnRoad(p, "hero");
        continue;
      }
      const stop = world.stops.find((s) => s.id === p.stop);
      const plot = t.plots.find((q) => q.id === p.stop);
      if (stop !== undefined && plot !== undefined) {
        drawAtStop(p, stop, plot, state, "hero");
      }
    }
    for (const p of pops) {
      say(p.text, p.x, Math.max(camY + 12, p.y - Math.min(1, p.age * 6) * 8), p.color, 1.5);
    }
    // What everyone is doing, for checks from the browser.
    canvas.dataset.party = cast
      .map((p) =>
        p.at === "stop" ? `${p.stop}${p.scene ? `:${p.scene.kind}` : ""}` : `~${p.move.road}`,
      )
      .join(" ");
    drawWords();
  };

  return {
    frame,
    /** Plays what just happened, beat by beat. */
    play: (beats: ReadonlyArray<Beat>): void => {
      if (beats.length > 0) handHeld = false;
      march.play(beats);
    },
    /** Drops every one-time effect and shows the current state as if it had always been so. */
    settle: (cleared: boolean): void => {
      march.settle();
      pops = [];
      shake = 0;
      handHeld = false;
      voyage = cleared ? 1 : 0;
    },
    /** Looks around a map larger than the screen; distances are CSS pixels. */
    pan: (dx: number, dy: number): void => {
      handHeld = true;
      camX -= dx / cssPerPx;
      camY -= dy / cssPerPx;
    },
    /** Node under a point given in CSS pixels. */
    hit: (cssX: number, cssY: number): string | undefined => {
      if (town === undefined) return undefined;
      const [x, y] = [cssX / cssPerPx + camX, cssY / cssPerPx + camY];
      const ship = shipAt(town);
      return town.plots.find((p) => {
        if (Math.abs(x - p.cx) < 46 && y > p.base - ROOF && y < p.base + FOOT) return true;
        if (p.station !== "shipping_dock") return false;
        return x > ship.x && x < ship.x + SHIP_W && y > ship.y && y < ship.y + SHIP_H;
      })?.id;
    },
  };
};
