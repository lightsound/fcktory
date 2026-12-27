import type { StationKind } from "../../../../../src/schema/types.ts";
import { type G, INK, makeLayer, noise, outlineOf, px, stamp } from "./pixels.ts";

/** Every house is drawn on its own layer, centered on HOUSE_CX with its front wall on HOUSE_BASE. */
export const HOUSE_CX = 56;
export const HOUSE_BASE = 90;
const HOUSE_W = 112;
const HOUSE_H = 106;

interface Tones {
  readonly d: string;
  readonly m: string;
  readonly l: string;
  readonly hi: string;
}

const mod = (a: number, n: number) => ((a % n) + n) % n;

/** Scalloped tile roof, `top` wide at the ridge and `bottom` wide at the eaves. */
const tileRoof = (
  g: G,
  cx: number,
  y: number,
  top: number,
  bottom: number,
  h: number,
  t: Tones,
  curve = 1,
): void => {
  for (let j = 0; j < h; j += 1) {
    const k = (j / Math.max(1, h - 1)) ** curve;
    const half = Math.round((top + (bottom - top) * k) / 2);
    for (let i = -half; i < half; i += 1) {
      const row = Math.floor(j / 5);
      const tx = mod(i + (row % 2) * 3, 6);
      const ty = j % 5;
      let c = t.m;
      if (ty === 4 || (ty === 3 && (tx === 0 || tx === 5))) c = t.d;
      else if (ty === 0 && tx > 0 && tx < 4) c = t.hi;
      else if (tx < 3) c = t.l;
      if (i > half * 0.62 && c !== t.d) c = c === t.hi ? t.l : t.m;
      if (i === -half || i === half - 1 || j === 0 || j === h - 1) c = INK;
      px(g, c, cx + i, y + j);
    }
  }
  px(g, t.hi, cx - Math.round(top / 2) + 1, y + 1, Math.max(1, top - 2), 1);
};

const brickWall = (
  g: G,
  x: number,
  y: number,
  w: number,
  h: number,
  t: Tones,
  bw = 7,
  bh = 4,
): void => {
  px(g, t.d, x, y, w, h);
  for (let r = 0; r * bh < h; r += 1) {
    for (let c = -1; c * bw < w; c += 1) {
      const bx = c * bw + (r % 2) * Math.floor(bw / 2);
      const from = Math.max(0, bx);
      const to = Math.min(w, bx + bw - 1);
      const high = Math.min(bh - 1, h - r * bh);
      if (to <= from || high <= 0) continue;
      const n = noise(x + bx, y + r, 3);
      px(g, n > 0.78 ? t.hi : n > 0.3 ? t.m : t.l, x + from, y + r * bh, to - from, high);
      px(g, t.hi, x + from, y + r * bh, to - from, 1);
    }
  }
  frame(g, x, y, w, h);
};

const frame = (g: G, x: number, y: number, w: number, h: number, c = INK): void => {
  px(g, c, x, y, w, 1);
  px(g, c, x, y + h - 1, w, 1);
  px(g, c, x, y, 1, h);
  px(g, c, x + w - 1, y, 1, h);
};

const timberWall = (g: G, x: number, y: number, w: number, h: number): void => {
  px(g, "#f6e6c2", x, y, w, h);
  for (let j = 0; j < h; j += 1) {
    for (let i = 0; i < w; i += 1) if (noise(x + i, y + j) > 0.9) px(g, "#e4cf9f", x + i, y + j);
  }
  px(g, "#d4b98a", x, y, w, 3);
  for (const bx of [0, Math.floor(w * 0.33), Math.floor(w * 0.66), w - 4]) {
    px(g, "#7a4a2c", x + bx, y, 4, h);
    px(g, "#a06a40", x + bx + 1, y, 1, h);
  }
  px(g, "#7a4a2c", x, y + h - 6, w, 3);
  px(g, "#8f97a4", x, y + h - 3, w, 3);
  frame(g, x, y, w, h);
};

const windowPane = (g: G, x: number, y: number, w: number, h: number, lit: boolean): void => {
  px(g, INK, x, y, w, h);
  px(g, "#a06a40", x + 1, y + 1, w - 2, h - 2);
  px(g, lit ? "#ffcf4a" : "#4a6a9a", x + 2, y + 2, w - 4, h - 4);
  px(g, lit ? "#fff3b0" : "#8fb8e0", x + 2, y + 2, Math.max(1, (w - 4) >> 1), (h - 4) >> 1);
  px(g, "#7a4a2c", x + (w >> 1), y + 2, 1, h - 4);
  px(g, "#7a4a2c", x + 2, y + (h >> 1), w - 4, 1);
  px(g, "#c08a54", x - 1, y + h - 1, w + 2, 2);
};

const door = (g: G, x: number, y: number, w: number, h: number, wood = "#9a5a2c"): void => {
  px(g, INK, x, y, w, h);
  px(g, INK, x + 1, y - 1, w - 2, 1);
  px(g, wood, x + 1, y + 1, w - 2, h - 1);
  for (let i = 3; i < w - 2; i += 3) px(g, "#6e3a1c", x + i, y + 1, 1, h - 1);
  px(g, "#d9a05c", x + 1, y + 1, w - 2, 1);
  px(g, "#ffd84a", x + w - 4, y + (h >> 1), 1, 2);
};

const flowerBox = (g: G, x: number, y: number, w: number): void => {
  px(g, INK, x - 1, y - 1, w + 2, 5);
  px(g, "#9a5a2c", x, y + 1, w, 2);
  for (let i = 0; i < w; i += 1) {
    px(g, ["#4ab04a", "#ff6a8a", "#4ab04a", "#ffe27a"][i % 4]!, x + i, y - 1 + (i % 2), 1, 2);
  }
};

const barrel = (g: G, x: number, y: number): void => {
  px(g, INK, x, y + 1, 10, 11);
  px(g, INK, x + 1, y, 8, 13);
  px(g, "#a8683a", x + 1, y + 2, 8, 9);
  px(g, "#cf8f54", x + 2, y + 2, 2, 9);
  px(g, "#7a4526", x + 7, y + 2, 2, 9);
  px(g, "#8f97a4", x + 1, y + 4, 8, 1);
  px(g, "#8f97a4", x + 1, y + 9, 8, 1);
  px(g, "#d9a05c", x + 2, y + 1, 6, 1);
};

const crate = (g: G, x: number, y: number, s = 11): void => {
  px(g, INK, x, y, s, s);
  px(g, "#c08a54", x + 1, y + 1, s - 2, s - 2);
  px(g, "#8a5a30", x + 2, y + 3, s - 4, s - 6);
  for (let i = 0; i < s - 4; i += 1) px(g, "#d9a870", x + 2 + i, y + s - 3 - i);
  px(g, "#e6bd84", x + 1, y + 1, s - 2, 1);
};

/** Shop sign hanging from an iron bracket. */
const hangingSign = (g: G, x: number, y: number, map: ReadonlyArray<string>): void => {
  px(g, INK, x - 1, y - 3, 17, 1);
  px(g, INK, x + 2, y - 2, 1, 2);
  px(g, INK, x + 12, y - 2, 1, 2);
  px(g, INK, x, y, 15, 13);
  px(g, "#f3dcaa", x + 1, y + 1, 13, 11);
  px(g, "#d4b98a", x + 1, y + 11, 13, 1);
  stamp(g, map, { o: INK, b: "#3a6ad0", s: "#8f97a4", n: "#9a5a2c", r: "#d8433a" }, x + 2, y + 2);
};

const QUILL_SIGN = [
  "........bb.",
  ".......bbb.",
  "......bbb..",
  ".....bbb...",
  "....bbb....",
  "...bob.....",
  "...o.......",
  "..o...ooo..",
  ".oooooo....",
];
const HAMMER_SIGN = [
  "..ssssss...",
  "..ssssssso.",
  "..ssssss...",
  "....nn.....",
  "....nn.....",
  "....nn.....",
  "....nn.....",
  "....nn.....",
  "....nn.....",
];

const BLUE: Tones = { d: "#22407e", m: "#3262bc", l: "#4c84e0", hi: "#86b4ff" };
const CHAR: Tones = { d: "#3a2430", m: "#5c3a44", l: "#7a505a", hi: "#a07880" };
const JADE: Tones = { d: "#1f4048", m: "#2f626a", l: "#45868a", hi: "#7cbcb8" };
const VIOLET: Tones = { d: "#3f2278", m: "#6236b0", l: "#8656da", hi: "#b890ff" };
const RED: Tones = { d: "#7e1f2e", m: "#b8323e", l: "#dc5250", hi: "#ff9080" };
const STONE: Tones = { d: "#626a7c", m: "#a2abb8", l: "#8a94a4", hi: "#cbd2da" };
const PALE: Tones = { d: "#a39a8c", m: "#ece4d0", l: "#dcd2ba", hi: "#fffaea" };
const MOSS: Tones = { d: "#3c4658", m: "#6c7890", l: "#5a667e", hi: "#92a0b4" };
const BRICK: Tones = { d: "#5e2a26", m: "#b04e3a", l: "#983e30", hi: "#d07252" };

const guild = (g: G, cx: number, base: number, lit: boolean): void => {
  timberWall(g, cx - 38, base - 34, 76, 34);
  tileRoof(g, cx, base - 66, 52, 90, 36, BLUE);
  // Dormer window on the roof.
  px(g, "#f6e6c2", cx - 8, base - 54, 16, 14);
  frame(g, cx - 8, base - 54, 16, 14);
  windowPane(g, cx - 5, base - 52, 10, 11, lit);
  tileRoof(g, cx, base - 62, 4, 24, 10, BLUE);
  windowPane(g, cx - 33, base - 25, 14, 13, lit);
  windowPane(g, cx + 19, base - 25, 14, 13, lit);
  flowerBox(g, cx - 32, base - 11, 12);
  flowerBox(g, cx + 20, base - 11, 12);
  door(g, cx - 8, base - 20, 16, 20);
  px(g, "#cbd2da", cx - 10, base, 20, 2);
  hangingSign(g, cx + 34, base - 30, QUILL_SIGN);
  // Rolled drawings in a tub.
  barrel(g, cx - 50, base - 4);
  for (const [i, c] of ["#fff7e0", "#86b4ff", "#fff7e0"].entries()) {
    px(g, INK, cx - 49 + i * 3, base - 13 + (i % 2) * 2, 3, 11);
    px(g, c, cx - 48 + i * 3, base - 12 + (i % 2) * 2, 1, 9);
  }
};

const smithy = (g: G, cx: number, base: number, lit: boolean): void => {
  // Big chimney standing behind the roof.
  brickWall(g, cx + 14, base - 72, 18, 32, BRICK);
  px(g, INK, cx + 12, base - 75, 22, 5);
  px(g, "#cbd2da", cx + 13, base - 74, 20, 3);
  px(g, "#201418", cx + 17, base - 75, 12, 2);
  brickWall(g, cx - 40, base - 32, 80, 32, BRICK);
  tileRoof(g, cx, base - 60, 60, 92, 32, CHAR);
  // Open hearth.
  px(g, INK, cx - 14, base - 27, 28, 27);
  px(g, "#8f97a4", cx - 13, base - 26, 26, 26);
  px(g, INK, cx - 10, base - 23, 20, 23);
  px(g, lit ? "#5e1a14" : "#2e1c22", cx - 9, base - 22, 18, 22);
  px(g, "#3a2430", cx - 9, base - 5, 18, 5);
  for (let i = 0; i < 9; i += 1) {
    const hot = lit && i % 2 === 0;
    px(g, hot ? "#ff8a3a" : "#54404a", cx - 9 + i * 2, base - 6 + (i % 3 === 0 ? 0 : 1), 2, 2);
  }
  windowPane(g, cx - 34, base - 23, 13, 12, lit);
  // Finished blades on the wall.
  px(g, "#7a4a2c", cx + 19, base - 24, 17, 2);
  for (let i = 0; i < 3; i += 1) {
    px(g, INK, cx + 20 + i * 6, base - 22, 3, 13);
    px(g, "#e6eef6", cx + 21 + i * 6, base - 22, 1, 12);
    px(g, "#ffd84a", cx + 19 + i * 6, base - 21, 5, 1);
  }
  hangingSign(g, cx - 54, base - 30, HAMMER_SIGN);
  // Coal heap.
  for (let j = 0; j < 7; j += 1) {
    for (let i = -j; i <= j; i += 1) {
      px(g, noise(i, j, 5) > 0.6 ? "#5a5468" : "#2c2838", cx + 42 + i, base - 2 + j);
    }
  }
};

const dojo = (g: G, cx: number, base: number, lit: boolean): void => {
  // White walls with dark posts and paper doors.
  px(g, "#f4efe0", cx - 40, base - 30, 80, 28);
  px(g, "#cdc4ac", cx - 40, base - 30, 80, 3);
  for (const x of [-40, -25, 22, 37]) px(g, "#4a3026", cx + x, base - 30, 3, 28);
  px(g, "#4a3026", cx - 40, base - 12, 80, 2);
  frame(g, cx - 40, base - 30, 80, 28);
  for (const side of [-1, 1]) {
    const x = side < 0 ? cx - 18 : cx + 1;
    px(g, INK, x, base - 25, 17, 23);
    px(g, lit ? "#ffe9a0" : "#eef0ea", x + 1, base - 24, 15, 21);
    for (let i = 5; i < 15; i += 5) px(g, "#8a5a30", x + i, base - 24, 1, 21);
    for (let j = 5; j < 20; j += 5) px(g, "#8a5a30", x + 1, base - 24 + j, 15, 1);
  }
  // Short split curtain over the doors.
  for (let i = 0; i < 4; i += 1) {
    px(g, INK, cx - 19 + i * 10, base - 26, 9, 9);
    px(g, "#2f6a78", cx - 18 + i * 10, base - 26, 7, 8);
    px(g, "#f4efe0", cx - 16 + i * 10, base - 24, 3, 3);
  }
  // Wooden deck.
  px(g, INK, cx - 44, base - 3, 88, 6);
  px(g, "#c08a54", cx - 43, base - 2, 86, 2);
  px(g, "#8a5a30", cx - 43, base, 86, 2);
  // Sweeping two-step roof with turned-up corners and gold ridge ends.
  tileRoof(g, cx, base - 46, 66, 98, 18, JADE, 1.7);
  px(g, INK, cx - 52, base - 33, 5, 4);
  px(g, JADE.l, cx - 51, base - 32, 3, 2);
  px(g, INK, cx + 47, base - 33, 5, 4);
  px(g, JADE.m, cx + 48, base - 32, 3, 2);
  px(g, "#f4efe0", cx - 20, base - 53, 40, 8);
  frame(g, cx - 20, base - 53, 40, 8);
  tileRoof(g, cx, base - 68, 34, 64, 17, JADE, 1.6);
  px(g, INK, cx - 21, base - 71, 42, 4);
  px(g, JADE.l, cx - 20, base - 70, 40, 2);
  for (const x of [-23, 18]) {
    px(g, INK, cx + x, base - 75, 5, 7);
    px(g, "#ffd84a", cx + x + 1, base - 74, 3, 5);
  }
  // Crossed swords crest.
  px(g, INK, cx - 7, base - 51, 14, 6);
  px(g, "#d8433a", cx - 6, base - 50, 12, 4);
  px(g, "#ffd84a", cx - 2, base - 50, 4, 4);
  // Straw target on a post.
  px(g, INK, cx - 50, base + 2, 5, 11);
  px(g, "#8a5a30", cx - 49, base + 2, 3, 10);
  px(g, INK, cx - 54, base - 9, 13, 13);
  px(g, "#f3dcaa", cx - 53, base - 8, 11, 11);
  px(g, "#d8433a", cx - 51, base - 6, 7, 7);
  px(g, "#fff7e0", cx - 50, base - 5, 5, 5);
  px(g, "#d8433a", cx - 48, base - 3, 1, 1);
};

const deepTower = (g: G, cx: number, base: number, lit: boolean): void => {
  const glow = lit ? "#7dffc0" : "#3a7a72";
  // Side wings.
  brickWall(g, cx - 40, base - 24, 80, 24, MOSS, 8, 5);
  for (const x of [-42, 22]) {
    px(g, INK, cx + x, base - 28, 20, 6);
    px(g, MOSS.hi, cx + x + 1, base - 27, 18, 2);
    px(g, MOSS.l, cx + x + 1, base - 25, 18, 2);
  }
  // Main keep, slightly wider at the foot.
  brickWall(g, cx - 21, base - 64, 42, 64, MOSS, 8, 5);
  brickWall(g, cx - 24, base - 12, 48, 12, MOSS, 8, 5);
  for (let i = 0; i < 5; i += 1) {
    px(g, INK, cx - 26 + i * 11, base - 76, 8, 9);
    px(g, MOSS.m, cx - 25 + i * 11, base - 75, 6, 8);
    px(g, MOSS.hi, cx - 25 + i * 11, base - 75, 6, 1);
  }
  px(g, INK, cx - 26, base - 68, 52, 7);
  px(g, MOSS.m, cx - 25, base - 67, 50, 5);
  px(g, MOSS.hi, cx - 25, base - 67, 50, 1);
  // Glowing arched windows and a magnifier rose window.
  for (let j = -8; j <= 8; j += 1) {
    for (let i = -8; i <= 8; i += 1) {
      const d = Math.hypot(i, j);
      if (d < 8.4) px(g, d > 7 ? INK : d > 5.6 ? "#d9a83a" : glow, cx + i, base - 47 + j);
    }
  }
  px(g, "#eafff4", cx - 3, base - 51, 3, 2);
  px(g, INK, cx - 5, base - 47, 11, 1);
  px(g, INK, cx, base - 52, 1, 11);
  for (const x of [-34, 29]) {
    px(g, INK, cx + x, base - 18, 7, 11);
    px(g, glow, cx + x + 1, base - 17, 5, 9);
    px(g, INK, cx + x + 3, base - 17, 1, 9);
  }
  // Iron gate.
  px(g, INK, cx - 9, base - 24, 18, 24);
  px(g, "#3a3450", cx - 8, base - 23, 16, 23);
  for (let i = 0; i < 4; i += 1) px(g, "#8f97a4", cx - 7 + i * 4, base - 23, 1, 23);
  px(g, "#8f97a4", cx - 8, base - 14, 16, 1);
  // Ivy.
  for (let k = 0; k < 60; k += 1) {
    const i = Math.floor(noise(k, 1) * 15);
    const j = Math.floor(noise(k, 2) ** 2 * 30);
    px(g, k % 3 === 0 ? "#6cc05a" : "#3a8a4a", cx + 38 - i, base - 3 - j + i, 2, 1);
  }
  // Flasks beside the gate.
  for (const [x, c] of [
    [-49, "#ff6ab0"],
    [-41, "#7dffc0"],
  ] as const) {
    px(g, INK, cx + x + 2, base - 1, 4, 5);
    px(g, INK, cx + x, base + 3, 8, 8);
    px(g, c, cx + x + 1, base + 5, 6, 5);
    px(g, "#ffffff", cx + x + 2, base + 5, 1, 2);
  }
};

const spire = (g: G, cx: number, base: number, w: number, h: number, roofH: number): void => {
  brickWall(g, cx - (w >> 1), base - h, w, h, PALE, 8, 5);
  tileRoof(g, cx, base - h - roofH + 2, 2, w + 8, roofH, VIOLET, 1.25);
  px(g, INK, cx - 1, base - h - roofH - 3, 2, 6);
  px(g, "#ffd84a", cx - 1, base - h - roofH - 3, 2, 3);
};

const council = (g: G, cx: number, base: number, lit: boolean): void => {
  spire(g, cx - 30, base, 20, 32, 22);
  spire(g, cx + 30, base, 20, 32, 22);
  brickWall(g, cx - 24, base - 28, 48, 28, PALE, 8, 5);
  spire(g, cx, base, 32, 44, 34);
  // Star window.
  for (let j = -6; j <= 6; j += 1) {
    for (let i = -6; i <= 6; i += 1) {
      const d = Math.abs(i) + Math.abs(j);
      if (d < 8) px(g, d > 6 ? INK : lit ? "#ffcf4a" : "#5a4a9a", cx + i, base - 34 + j);
    }
  }
  px(g, lit ? "#fff7d0" : "#a890e8", cx - 1, base - 37, 2, 6);
  px(g, lit ? "#fff7d0" : "#a890e8", cx - 3, base - 35, 6, 2);
  for (const x of [-34, 27]) windowPane(g, cx + x, base - 23, 8, 12, lit);
  door(g, cx - 8, base - 21, 16, 21, "#6236b0");
  // Banners.
  for (const x of [-15, 11]) {
    px(g, INK, cx + x - 1, base - 25, 6, 15);
    px(g, VIOLET.l, cx + x, base - 24, 4, 13);
    px(g, "#ffd84a", cx + x + 1, base - 20, 2, 3);
  }
};

const palace = (g: G, cx: number, base: number, lit: boolean): void => {
  brickWall(g, cx - 34, base - 42, 68, 42, PALE, 9, 5);
  for (let i = 0; i < 6; i += 1) {
    px(g, INK, cx - 34 + i * 12, base - 49, 8, 8);
    px(g, PALE.m, cx - 33 + i * 12, base - 48, 6, 7);
  }
  // Corner towers.
  for (const side of [-1, 1]) {
    const x = cx + side * 38;
    brickWall(g, x - 11, base - 50, 22, 50, STONE, 8, 5);
    tileRoof(g, x, base - 72, 2, 30, 24, RED, 1.2);
    px(g, INK, x - 3, base - 40, 7, 12);
    px(g, lit ? "#ffcf4a" : "#4a6a9a", x - 2, base - 39, 5, 10);
    px(g, "#ffd84a", x - 1, base - 76, 2, 5);
  }
  // Golden gate house.
  px(g, INK, cx - 17, base - 56, 34, 56);
  px(g, PALE.m, cx - 16, base - 55, 32, 55);
  px(g, PALE.hi, cx - 16, base - 55, 3, 55);
  px(g, PALE.d, cx + 13, base - 55, 3, 55);
  tileRoof(g, cx, base - 72, 6, 42, 19, RED, 1);
  for (let j = 0; j < 30; j += 1) {
    const half = j < 8 ? Math.round(Math.sqrt(64 - (8 - j) ** 2) + 3) : 11;
    px(g, INK, cx - half - 1, base - 30 + j, half * 2 + 2, 1);
    px(g, j < 2 ? "#ffe27a" : "#7e1f2e", cx - half, base - 30 + j, half * 2, 1);
  }
  px(g, "#ffd84a", cx - 11, base - 22, 22, 1);
  // Crest.
  px(g, INK, cx - 6, base - 48, 12, 12);
  px(g, "#ffd84a", cx - 5, base - 47, 10, 10);
  px(g, "#d8433a", cx - 3, base - 45, 6, 6);
  px(g, "#ffd84a", cx - 1, base - 44, 2, 4);
  // Red carpet running out to the street.
  px(g, "#7e1f2e", cx - 11, base, 22, 16);
  px(g, "#d23a44", cx - 9, base, 18, 16);
  px(g, "#ffd84a", cx - 10, base, 1, 16);
  px(g, "#ffd84a", cx + 9, base, 1, 16);
  // Throne.
  px(g, INK, cx - 10, base - 18, 20, 26);
  px(g, "#ffd84a", cx - 9, base - 17, 18, 24);
  px(g, "#d99a1c", cx + 6, base - 17, 3, 24);
  px(g, "#b82a40", cx - 6, base - 13, 12, 20);
  px(g, INK, cx - 12, base - 21, 5, 5);
  px(g, INK, cx + 7, base - 21, 5, 5);
  px(g, "#ff5a5a", cx - 11, base - 20, 3, 3);
  px(g, "#ff5a5a", cx + 8, base - 20, 3, 3);
};

type HouseOf = (g: G, cx: number, base: number, lit: boolean) => void;
const HOUSES: Readonly<
  Record<Exclude<StationKind, "shipping_dock">, HouseOf> & Record<string, HouseOf | undefined>
> = {
  design_room: guild,
  forge: smithy,
  lab_fast: dojo,
  lab_deep: deepTower,
  council_room: council,
  control_tower: palace,
};

interface HouseArt {
  readonly body: HTMLCanvasElement;
  readonly outline: HTMLCanvasElement;
}

const cache = new Map<string, HouseArt>();

/** Finished art of one house, with its lamps on or off; a kind nobody knows gets the guild's. */
export const houseArt = (
  station: Exclude<StationKind, "shipping_dock">,
  lit: boolean,
): HouseArt => {
  const key = `${station}:${lit}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const layer = makeLayer(HOUSE_W, HOUSE_H);
  (HOUSES[station] ?? guild)(layer.g, HOUSE_CX, HOUSE_BASE, lit);
  const art = { body: layer.canvas, outline: outlineOf(layer.canvas, "#ffe95a") };
  cache.set(key, art);
  return art;
};

/** Lighthouse on its rock; the lamp itself is animated by the scene. */
export const drawLighthouse = (g: G, cx: number, base: number): void => {
  for (let j = 0; j < 9; j += 1) {
    const half = 11 + j;
    px(g, INK, cx - half - 1, base - 3 + j, half * 2 + 2, 1);
    for (let i = -half; i < half; i += 1) {
      const n = noise(cx + i, base + j, 9);
      px(g, n > 0.7 ? "#b4bcc8" : n > 0.3 ? "#8a94a4" : "#6a7488", cx + i, base - 3 + j);
    }
  }
  for (let j = 0; j < 40; j += 1) {
    const half = 6 + Math.floor(j / 13);
    const red = Math.floor(j / 8) % 2 === 1;
    px(g, INK, cx - half - 1, base - 42 + j, half * 2 + 2, 1);
    px(g, red ? "#dc5250" : "#fffaea", cx - half, base - 42 + j, half * 2, 1);
    px(g, red ? "#ff9080" : "#ffffff", cx - half, base - 42 + j, 3, 1);
    px(g, red ? "#a82c3a" : "#cdc4b4", cx + half - 3, base - 42 + j, 3, 1);
  }
  px(g, INK, cx - 9, base - 45, 18, 4);
  px(g, "#cbd2da", cx - 8, base - 44, 16, 2);
  px(g, INK, cx - 6, base - 54, 12, 10);
  px(g, "#ffe27a", cx - 5, base - 53, 10, 8);
  px(g, INK, cx - 1, base - 53, 2, 8);
  tileRoof(g, cx, base - 62, 2, 18, 9, RED);
  px(g, INK, cx - 3, base - 12, 7, 10);
  px(g, "#7a4a2c", cx - 2, base - 11, 5, 9);
};

/** Stone quay with a wooden pier reaching `length` pixels into the water. */
export const drawQuay = (g: G, x: number, y: number, length: number): void => {
  px(g, "rgba(20,50,90,0.35)", x + 20, y + 10, length, 5);
  for (let i = 0; i < length; i += 1) {
    const plank = i % 6;
    const c = plank === 0 ? "#6e4424" : plank === 1 ? "#d9a870" : "#b47c48";
    px(g, c, x + 20 + i, y - 8, 1, 16);
  }
  px(g, INK, x + 20, y - 9, length, 1);
  px(g, INK, x + 20, y + 8, length, 1);
  px(g, "#80481f", x + 20, y + 6, length, 2);
  for (let i = 14; i <= length; i += 18) {
    px(g, INK, x + 18 + i, y + 5, 5, 11);
    px(g, "#8a5a30", x + 19 + i, y + 5, 3, 9);
    px(g, INK, x + 18 + i, y - 13, 5, 7);
    px(g, "#c08a54", x + 19 + i, y - 12, 3, 5);
  }
  brickWall(g, x - 16, y - 13, 38, 28, STONE, 9, 6);
  px(g, STONE.hi, x - 15, y - 12, 36, 2);
  crate(g, x + 8, y - 24);
  crate(g, x - 3, y - 22, 10);
  crate(g, x + 4, y - 33, 10);
  barrel(g, x - 14, y - 22);
};

const sail = (g: G, x: number, y: number, w: number, h: number): void => {
  for (let j = 0; j < h; j += 1) {
    const bulge = Math.round(Math.sin(((j + 1) / (h + 1)) * Math.PI) * 3);
    px(g, INK, x - 1, y + j, w + bulge + 2, 1);
    px(g, "#fffaea", x, y + j, w + bulge, 1);
    px(g, "#e4d8c0", x + w + bulge - 4, y + j, 4, 1);
    if (j % 6 === 5) px(g, "#efe4cc", x, y + j, w + bulge - 4, 1);
  }
  px(g, INK, x - 3, y - 1, w + 6, 2);
  px(g, "#9a5a2c", x - 2, y - 1, w + 4, 1);
  px(g, INK, x - 1, y + h, w + 2, 1);
};

const shipCache = new Map<boolean, HouseArt>();
export const SHIP_W = 80;
export const SHIP_H = 78;

/** Two-masted sailing ship; the main sail carries the PR mark if the ship carries a PR. */
export const shipArt = (withPr: boolean): HouseArt => {
  const hit = shipCache.get(withPr);
  if (hit !== undefined) return hit;
  const { canvas, g } = makeLayer(SHIP_W, SHIP_H);
  for (const [x, top] of [
    [28, 8],
    [52, 16],
  ] as const) {
    px(g, INK, x - 2, top, 5, 50);
    px(g, "#9a5a2c", x - 1, top + 1, 3, 49);
    px(g, "#c98a54", x - 1, top + 1, 1, 49);
  }
  sail(g, 42, 21, 19, 12);
  sail(g, 40, 36, 24, 15);
  sail(g, 16, 13, 22, 13);
  sail(g, 13, 29, 28, 20);
  const mark: Readonly<Record<string, string>> = withPr ? { g: "#2a9a5c" } : {};
  stamp(
    g,
    [
      "gggg..gggg.",
      "gg.gg.gg.gg",
      "gg.gg.gg.gg",
      "gggg..gggg.",
      "gg....gg.gg",
      "gg....gg.gg",
      "gg....gg.gg",
    ],
    mark,
    21,
    35,
  );
  // Jib and bowsprit.
  for (let i = 0; i < 13; i += 1) px(g, "#80481f", 62 + i, 55 - (i >> 1), 2, 2);
  for (let j = 0; j < 18; j += 1) {
    px(g, INK, 64, 32 + j, Math.floor(j / 2) + 2, 1);
    px(g, "#fff3d6", 64, 32 + j, Math.floor(j / 2), 1);
  }
  // Hull with a raised stern and gold trim.
  for (let j = 0; j < 20; j += 1) {
    const left = 6 + Math.floor(j * j * 0.022) + (j < 6 ? 0 : 1);
    const right = 72 - Math.floor(j * 0.85);
    px(g, INK, left - 1, 54 + j, right - left + 2, 1);
    px(g, j < 3 ? "#ffd84a" : j % 5 === 0 ? "#6a3818" : "#a0602e", left, 54 + j, right - left, 1);
    if (j > 3 && j % 5 === 1) px(g, "#c98a54", left + 1, 54 + j, right - left - 4, 1);
  }
  px(g, INK, 4, 44, 19, 12);
  px(g, "#b8743a", 5, 45, 17, 9);
  px(g, "#ffd84a", 5, 45, 17, 1);
  px(g, "#ffcf4a", 8, 48, 4, 4);
  px(g, "#ffcf4a", 15, 48, 4, 4);
  for (let i = 0; i < 4; i += 1) {
    px(g, INK, 24 + i * 10, 61, 5, 5);
    px(g, "#ffcf4a", 25 + i * 10, 62, 3, 3);
  }
  px(g, INK, 12, 73, 44, 1);
  const art = { body: canvas, outline: outlineOf(canvas, "#ffe95a") };
  shipCache.set(withPr, art);
  return art;
};
