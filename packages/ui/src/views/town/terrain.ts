import { drawLighthouse } from "./houses.ts";
import { FOOT, type Point, ROOF, type Way, type WorldMap } from "./layout.ts";
import { type G, INK, makeLayer, noise, px } from "./pixels.ts";

const ROAD_HALF = 8;
const TRAIL_HALF = 3;

/** Coast position (x at the right, y when the sea lies below) at a point along the shore. */
export const shoreAt = (town: WorldMap, along: number): number =>
  town.coast + Math.round(Math.sin(along * 0.061) * 4 + Math.sin(along * 0.17 + 1) * 2);

/** How far a pixel lies into the water; negative on land. */
const depthAt = (town: WorldMap, x: number, y: number): number =>
  town.folded ? y - shoreAt(town, x) : x - shoreAt(town, y);

/** Marks every pixel within `half` of a path; `box` is the part of the map the mask covers. */
interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

const brush = (mask: Uint8Array, box: Box, path: ReadonlyArray<Point>, half: number): void => {
  for (const p of path) {
    const [cx, cy] = [Math.round(p.x) - box.x, Math.round(p.y) - box.y];
    for (let j = -half; j <= half; j += 1) {
      const y = cy + j;
      if (y < 0 || y >= box.h) continue;
      const reach = Math.floor(Math.sqrt(half * half - j * j));
      const from = Math.max(0, cx - reach);
      const to = Math.min(box.w - 1, cx + reach);
      if (from <= to) mask.fill(1, y * box.w + from, y * box.w + to + 1);
    }
  }
};

const halfOf = (way: Way) => (way.trail ? TRAIL_HALF : ROAD_HALF);

/** All roads together, `extra` pixels wider than they are drawn. */
const roadMask = (town: WorldMap, extra = 0): Uint8Array => {
  const mask = new Uint8Array(town.w * town.h);
  const box = { x: 0, y: 0, w: town.w, h: town.h };
  for (const way of town.roads) brush(mask, box, way.path, halfOf(way) + extra);
  return mask;
};

const grassColor = (x: number, y: number): string => {
  const patch = noise(x >> 4, y >> 4, 1) * 0.5 + noise((x + 5) >> 3, (y + 3) >> 3, 2) * 0.5;
  const n = noise(x, y, 4);
  if (n > 0.965) return "#9ad85c";
  if (n < 0.03) return "#3f8f44";
  if (patch > 0.62) return "#68bb4c";
  return patch < 0.36 ? "#52a548" : "#5cb04a";
};

const seaColor = (depth: number, x: number, y: number): string => {
  const d = depth + noise(x >> 1, y >> 1, 6) * 5;
  if (d < 7) return "#8fe0ea";
  if (d < 16) return "#5cc4e4";
  if (d < 34) return "#3f9fdc";
  return (y + (x >> 4)) % 9 === 0 ? "#3a86cc" : "#327cc4";
};

type Stones = readonly [light: string, mid: string, dark: string, seam: string, edge: string];

const DIM: Stones = ["#a9a48c", "#9a957e", "#8b8672", "#6f6a5a", "#5f6b48"];
const LIT: Stones = ["#ffeeb0", "#ffdf86", "#f5cc68", "#c08a3a", "#a86a24"];

/** Paves the pixels of `own` that lie in `box`; `all` tells where the road really ends. */
const cobble = (
  g: G,
  town: WorldMap,
  all: Uint8Array,
  own: Uint8Array,
  stones: Stones,
  box: Box,
): void => {
  const at = (x: number, y: number) =>
    x < 0 || y < 0 || x >= town.w || y >= town.h || all[y * town.w + x] === 1;
  for (let j = 0; j < box.h; j += 1) {
    for (let i = 0; i < box.w; i += 1) {
      if (own[j * box.w + i] !== 1) continue;
      const [x, y] = [box.x + i, box.y + j];
      const edge = !at(x - 2, y) || !at(x + 2, y) || !at(x, y - 2) || !at(x, y + 2);
      if (edge && noise(x >> 1, y >> 1, 7) > 0.78) continue;
      const row = Math.floor(y / 5);
      const cx = x + (row % 2) * 4;
      const [tx, ty] = [cx % 8, y % 5];
      const n = noise(Math.floor(cx / 8), row, 8);
      let c = n > 0.75 ? stones[0] : n > 0.3 ? stones[1] : stones[2];
      if (tx === 7 || ty === 4) c = stones[3];
      else if (ty === 0) c = stones[0];
      if (edge) c = stones[4];
      px(g, c, i, j);
    }
  }
};

const tree = (g: G, x: number, y: number, kind: number): void => {
  px(g, "rgba(20,50,30,0.35)", x - 9, y - 2, 20, 4);
  px(g, INK, x - 3, y - 8, 6, 9);
  px(g, "#8a5a30", x - 2, y - 8, 4, 8);
  px(g, "#5e3a1c", x + 1, y - 8, 1, 8);
  const [d, m, l, hi] =
    kind === 2
      ? ["#b04a72", "#e07ca0", "#f6a4c0", "#ffd4e2"]
      : ["#246a3c", "#38924a", "#58b454", "#9ade6c"];
  for (let j = -13; j <= 11; j += 1) {
    for (let i = -11; i <= 11; i += 1) {
      const lumps = Math.sin(Math.atan2(j, i) * 7) * 0.9;
      const r = kind === 1 ? Math.abs(i) * 1.7 - j * 0.55 + 4.5 : Math.hypot(i, j * 0.95) + lumps;
      const limit = kind === 1 ? 11 : 10.6;
      if (r > limit) continue;
      const light = (-i - j * 1.3) / 14 + (noise(x + (i >> 1), y + (j >> 1), 11) - 0.5) * 0.9;
      const shade = light > 0.75 ? hi! : light > 0.2 ? l! : light > -0.45 ? m! : d!;
      px(g, r > limit - 1.3 ? INK : shade, x + i, y - 17 + j);
    }
  }
};

const bush = (g: G, x: number, y: number): void => {
  for (let j = -4; j <= 4; j += 1) {
    for (let i = -7; i <= 7; i += 1) {
      const r = Math.hypot(i * 0.62, j);
      if (r > 4.6) continue;
      const c = r > 3.7 ? "#1f5a34" : j < -1 ? "#7ccc5c" : j < 2 ? "#4aa24c" : "#2f7c42";
      px(g, c, x + i, y + j);
    }
  }
  px(g, "#ff6a8a", x - 3, y - 1, 2, 2);
  px(g, "#ffe27a", x + 2, y - 2, 2, 2);
};

const flower = (g: G, x: number, y: number, c: string): void => {
  px(g, "#2f7c42", x + 1, y + 2, 1, 2);
  px(g, c, x, y + 1, 3, 1);
  px(g, c, x + 1, y, 1, 3);
  px(g, "#fff3b0", x + 1, y + 1);
};

const rock = (g: G, x: number, y: number): void => {
  px(g, INK, x, y + 1, 9, 5);
  px(g, INK, x + 2, y, 5, 7);
  px(g, "#8a94a4", x + 1, y + 1, 7, 4);
  px(g, "#cbd2da", x + 2, y + 1, 3, 2);
};

/** Scatters trees, bushes and flowers wherever no house, road or water is in the way. */
const plant = (g: G, town: WorldMap): void => {
  const road = roadMask(town, 3);
  const area = { x: 0, y: 0, w: town.w, h: town.h };
  for (const way of town.returns) brush(road, area, way.path, 5);
  const onRoad = (x: number, y: number) =>
    x >= 0 && y >= 0 && x < town.w && y < town.h && road[y * town.w + x] !== 0;
  const taken: Array<readonly [x: number, y: number, r: number]> = [];
  const free = (x: number, y: number, left: number, up: number, down: number) => {
    if (x < 2 || y < 4 || y > town.h + 8) return false;
    for (let j = -up; j <= down; j += 4) {
      for (let i = -left; i <= left; i += 4) {
        if (onRoad(x + i, y + j) || depthAt(town, x + i, y + j) > -14) return false;
      }
    }
    const blocked = town.plots.some(
      (p) =>
        Math.abs(x - p.cx) < 46 + left &&
        y - up < p.base + FOOT + 2 &&
        y + down > p.base - ROOF - 2,
    );
    return !blocked && !taken.some(([a, b, r]) => Math.hypot(a - x, (b - y) * 1.3) < r + left);
  };
  const spots: Array<readonly [number, number, number]> = [];
  const tries = Math.min(9000, Math.round((town.w * town.h) / 130));
  for (let k = 0; k < tries; k += 1) {
    const x = Math.floor(noise(k, 1, 21) * town.w);
    const y = Math.floor(noise(k, 2, 22) * (town.h + 16));
    if (k < tries * 0.4) {
      // Trees keep to a few groves, so roads and lanes stay the loudest thing on the meadow.
      const wood = noise(Math.floor(x / 74), Math.floor(y / 58), 25);
      if ((wood < 0.7 && k % 14 !== 0) || !free(x, y, 9, 24, 2)) continue;
      taken.push([x, y, 8]);
      spots.push([x, y, Math.floor(noise(k, 3, 23) * 14)]);
    } else if (k < tries * 0.6) {
      if (k % 5 !== 0 || !free(x, y, 7, 4, 4)) continue;
      taken.push([x, y, 9]);
      if (noise(k, 4, 24) > 0.25) bush(g, x, y);
      else rock(g, x - 4, y - 3);
    } else if (k % 2 === 0 && free(x, y, 2, 1, 4)) {
      taken.push([x, y, 3]);
      flower(g, x, y, ["#ff7a9a", "#ffffff", "#ffe27a", "#c79bff"][(k >> 1) % 4]!);
    }
  }
  for (const [x, y, kind] of spots.toSorted((a, b) => a[1] - b[1])) {
    tree(g, x, y, kind === 0 ? 2 : kind < 6 ? 1 : 0);
  }
};

/** A road as it looks once somebody has walked it. */
export interface LitRoad {
  readonly id: string;
  readonly canvas: HTMLCanvasElement;
  readonly x: number;
  readonly y: number;
}

const litRoad = (town: WorldMap, all: Uint8Array, way: Way): LitRoad => {
  const xs = way.path.map((p) => p.x);
  const ys = way.path.map((p) => p.y);
  const x = Math.max(0, Math.floor(Math.min(...xs)) - ROAD_HALF - 1);
  const y = Math.max(0, Math.floor(Math.min(...ys)) - ROAD_HALF - 1);
  const w = Math.min(town.w, Math.ceil(Math.max(...xs)) + ROAD_HALF + 2) - x;
  const h = Math.min(town.h, Math.ceil(Math.max(...ys)) + ROAD_HALF + 2) - y;
  const { canvas, g } = makeLayer(w, h);
  const own = new Uint8Array(w * h);
  brush(own, { x, y, w, h }, way.path, halfOf(way));
  cobble(g, town, all, own, LIT, { x, y, w, h });
  return { id: way.id, canvas, x, y };
};

/** Colors as the 32-bit words an ImageData buffer holds. */
const words = new Map<string, number>();
const wordOf = (hex: string): number => {
  let word = words.get(hex);
  if (word === undefined) {
    const n = Number.parseInt(hex.slice(1), 16);
    word = (0xff000000 | ((n & 0xff) << 16) | (n & 0xff00) | (n >> 16)) >>> 0;
    words.set(hex, word);
  }
  return word;
};

const groundColor = (town: WorldMap, x: number, y: number): string => {
  const depth = depthAt(town, x, y);
  if (depth >= 0) return seaColor(depth, x, y);
  if (depth > -4) return "#d8b878";
  if (depth > -13 + noise(x >> 1, y >> 1, 12) * 3) {
    return noise(x, y, 13) > 0.9 ? "#e2c68a" : "#f6e2ac";
  }
  return grassColor(x, y);
};

/** Paints everything that never moves, and apart from it every road as it shines once walked. */
export const paintTerrain = (
  town: WorldMap,
): { readonly ground: HTMLCanvasElement; readonly lit: ReadonlyArray<LitRoad> } => {
  const { canvas, g } = makeLayer(town.w, town.h);
  const image = g.createImageData(town.w, town.h);
  const pixels = new Uint32Array(image.data.buffer);
  for (let y = 0; y < town.h; y += 1) {
    for (let x = 0; x < town.w; x += 1) {
      pixels[y * town.w + x] = wordOf(groundColor(town, x, y));
    }
  }
  g.putImageData(image, 0, 0);
  for (const p of town.plots) {
    if (p.station === "shipping_dock") continue;
    // Trodden yard in front of each house.
    for (let j = -2; j < 32; j += 1) {
      for (let i = -42; i < 42; i += 1) {
        const soft = Math.abs(i) > 36 || j > 27 ? 0.45 : 0.08;
        if (noise((p.cx + i) >> 1, (p.base + j) >> 1, 14) < soft) continue;
        const n = noise(p.cx + i, p.base + j, 15);
        px(g, n > 0.92 ? "#f3dfae" : n < 0.08 ? "#b89a68" : "#d9bf8a", p.cx + i, p.base + j);
      }
    }
    px(g, "rgba(40,30,50,0.28)", p.cx - 42, p.base - 1, 86, 4);
  }
  const all = roadMask(town);
  cobble(g, town, all, all, DIM, { x: 0, y: 0, w: town.w, h: town.h });
  plant(g, town);
  if (hasLighthouse(town)) drawLighthouse(g, town.coast + 20, 76);
  return { ground: canvas, lit: town.roads.map((way) => litRoad(town, all, way)) };
};

/** The lighthouse needs open water above the harbor. */
export const hasLighthouse = (town: WorldMap): boolean => !town.folded && town.quay.y > 215;
