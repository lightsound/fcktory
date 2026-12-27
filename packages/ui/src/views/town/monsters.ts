import type { FoeKind } from "../../model/story.ts";
import { type G, INK, makeLayer, px } from "./pixels.ts";

export const MONSTER_W = 34;
export const MONSTER_H = 38;
const CX = 17;
const FLOOR = 37;

/** Filled ellipse with an ink rim and light from the upper left. */
const blob = (
  g: G,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  tones: readonly [dark: string, mid: string, light: string],
): void => {
  for (let j = -Math.ceil(ry); j <= ry; j += 1) {
    for (let i = -Math.ceil(rx); i <= rx; i += 1) {
      const r = Math.hypot(i / rx, j / ry);
      if (r > 1) continue;
      const rim = Math.hypot((Math.abs(i) + 1.1) / rx, (Math.abs(j) + 1.1) / ry) > 1.02;
      const light = -i / rx - (j / ry) * 1.3;
      const c = rim ? INK : light > 0.75 ? tones[2] : light > -0.6 ? tones[1] : tones[0];
      px(g, c, cx + i, cy + j);
    }
  }
};

const boxed = (g: G, c: string, x: number, y: number, w: number, h: number): void => {
  px(g, INK, x - 1, y - 1, w + 2, h + 2);
  px(g, c, x, y, w, h);
};

/** A bug slime: a drop of green jelly with feelers, little legs and a bad temper. */
const slime = (g: G, squash: number): void => {
  const top = 13 + squash;
  for (const side of [-1, 1]) {
    for (let k = 0; k < 3; k += 1) px(g, INK, CX + side * (7 + k * 3), FLOOR - 4 + k, 4, 2);
    for (let k = 0; k < 7; k += 1) {
      px(g, INK, CX + side * (3 + Math.floor(k * 0.7)), top - k + 1, 2, 2);
    }
    px(g, INK, CX + side * 8 - 2, top - 9, 5, 5);
    px(g, "#ffe14a", CX + side * 8 - 1, top - 8, 3, 3);
  }
  const height = FLOOR - top;
  for (let j = 0; j < height; j += 1) {
    const k = (j + 1) / height;
    const half = Math.round((14 + squash * 0.7) * Math.sin(Math.min(1, k * 1.12) * 1.62) ** 0.8);
    px(g, INK, CX - half, top + j, half * 2, 1);
    if (j === 0 || j === height - 1) continue;
    px(g, "#35a84a", CX - half + 1, top + j, half * 2 - 2, 1);
    px(g, "#7be85a", CX - half + 1, top + j, Math.max(1, Math.round(half * 1.2)), 1);
    if (k > 0.82) px(g, "#1f7a3e", CX - half + 1, top + j, half * 2 - 2, 1);
  }
  px(g, "#e4ffd0", CX - 7, top + 4, 4, 3);
  const eye = top + 9;
  for (const side of [-1, 1]) {
    px(g, "#ffffff", CX + side * 5 - 3, eye, 6, 6);
    px(g, "#c01f3a", CX + side * 5 - 2 + (side < 0 ? 0 : -1), eye + 2, 3, 4);
    for (let k = 0; k < 6; k += 1) px(g, INK, CX + side * (2 + k), eye - (k >> 1) + 1, 1, 2);
  }
  px(g, INK, CX - 6, eye + 8, 12, 3);
  px(g, "#ffffff", CX - 5, eye + 8, 2, 2);
  px(g, "#ffffff", CX + 3, eye + 8, 2, 2);
};

/** The red ogre of review findings, with a spiked club. */
const oni = (g: G, squash: number): void => {
  const y = 9 + squash;
  const red = ["#a01f34", "#e2404a", "#ff7a6a"] as const;
  boxed(g, "#c23040", CX - 8, FLOOR - 7, 6, 6);
  boxed(g, "#c23040", CX + 3, FLOOR - 7, 6, 6);
  blob(g, CX, y + 17, 11, 9, red);
  boxed(g, "#ffc23a", CX - 9, y + 20, 19, 6);
  for (let i = 0; i < 5; i += 1) px(g, INK, CX - 7 + i * 4, y + 20 + (i % 2) * 3, 2, 3);
  blob(g, CX - 11, y + 17, 4, 5, red);
  blob(g, CX + 12, y + 16, 4, 5, red);
  for (const side of [-1, 1]) {
    for (let k = 0; k < 8; k += 1) {
      const half = Math.max(1, 3 - (k >> 1));
      px(g, INK, CX + side * (6 + (k >> 2)) - half, y - k, half * 2 + 1, 1);
      if (k < 7) px(g, "#fff0b8", CX + side * (6 + (k >> 2)) - half + 1, y - k, half * 2 - 1, 1);
    }
  }
  blob(g, CX, y + 6, 10, 8, red);
  for (let i = 0; i < 7; i += 1) px(g, INK, CX - 7 + i * 2, y - 2 + (i % 2), 2, 3);
  for (const side of [-1, 1]) {
    px(g, "#ffffff", CX + side * 4 - 2, y + 5, 4, 3);
    px(g, INK, CX + side * 3 - 1, y + 5, 2, 3);
    for (let k = 0; k < 5; k += 1) px(g, INK, CX + side * (2 + k), y + 4 - (k >> 1), 1, 2);
  }
  px(g, INK, CX - 5, y + 10, 10, 3);
  px(g, "#ffffff", CX - 4, y + 9, 2, 3);
  px(g, "#ffffff", CX + 2, y + 9, 2, 3);
  // The club rests on the shoulder.
  boxed(g, "#6e6880", CX + 11, y - 6, 5, 18);
  for (let k = 0; k < 4; k += 1) px(g, "#dfe7f0", CX + 11 + (k % 2) * 3, y - 5 + k * 4, 2, 2);
};

const DRAW = { slime, oni } as const;
const cache = new Map<string, HTMLCanvasElement>();

/** Picture of a monster facing left; `white` is the flash of a hit. */
export const monsterArt = (kind: FoeKind, squash: 0 | 1, white: boolean): HTMLCanvasElement => {
  const key = `${kind}:${squash}:${white}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const { canvas, g } = makeLayer(MONSTER_W, MONSTER_H);
  DRAW[kind](g, squash);
  if (white) {
    g.globalCompositeOperation = "source-in";
    px(g, "#ffffff", 0, 0, MONSTER_W, MONSTER_H);
  }
  cache.set(key, canvas);
  return canvas;
};
