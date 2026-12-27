import type { FoeKind } from "../../model/story.ts";
import type { Point } from "./layout.ts";
import { MONSTER_H, MONSTER_W, monsterArt } from "./monsters.ts";
import { drawItem, PERSON_H, PERSON_W, personSprite } from "./people.ts";
import { drawGlow, type G, INK, noise, px, stamp } from "./pixels.ts";

/** Where and when an adventurer is drawn, and which one it is. */
interface Ink {
  readonly g: G;
  readonly clock: number;
  readonly who: string;
}

const HAMMER_UP = [".ooooo.", "osssSSo", "osssSSo", ".oonoo.", "..ono..", "..ono..", "..ooo.."];
const HAMMER_DOWN = [".....ooo", "oooooosso", "onnnnosso", "ooooooSSo", ".....oSSo", "......oo."];
const HAMMER_COLORS = { o: INK, s: "#c3cddb", S: "#78849a", n: "#b5743c" };

export const drawBody = (
  g: G,
  who: string,
  x: number,
  feet: number,
  look: {
    readonly dir: number;
    readonly pose: "stand" | "blink" | "sideA" | "sideB";
    readonly turn?: number;
  },
): void => {
  g.save();
  g.translate(Math.round(x), Math.round(feet - PERSON_H / 2));
  if (look.turn !== undefined) g.rotate(look.turn);
  if (look.dir < 0) g.scale(-1, 1);
  g.drawImage(personSprite(who, look.pose), -PERSON_W / 2, -PERSON_H / 2);
  g.restore();
};

export const drawBlade = (g: G, x: number, feet: number, dir: number, raise: number): void => {
  for (let k = 0; k < 13; k += 1) {
    const a = -1.25 + raise * 1.5;
    const bx = x + dir * (7 + Math.cos(a) * k);
    const by = feet - 8 + Math.sin(a) * k;
    px(g, INK, bx - 1, by - 1, 4, 4);
  }
  for (let k = 0; k < 13; k += 1) {
    const a = -1.25 + raise * 1.5;
    const c = k < 3 ? "#b5743c" : k === 3 ? "#ffd84a" : k % 2 === 0 ? "#ffffff" : "#bfe8ff";
    px(g, c, x + dir * (7 + Math.cos(a) * k), feet - 8 + Math.sin(a) * k, 2, 2);
  }
};

/** Crescent of a sword stroke or a claw. */
export const drawCut = (
  g: G,
  x: number,
  y: number,
  r: number,
  k: number,
  c: string,
  dir: number,
) => {
  for (let i = 0; i < 30; i += 1) {
    const t = i / 29;
    if (t > k * 1.7 || t < k * 1.7 - 0.8) continue;
    const a = -1.9 + t * 2.9;
    const thick = Math.round(Math.sin(t * Math.PI) * 4) + 1;
    const [cx, cy] = [x + Math.cos(a) * r * dir, y + Math.sin(a) * r];
    px(g, c, cx - 1, cy - 1, thick + 2, thick + 1);
    px(g, "#ffffff", cx, cy, thick, Math.max(1, thick - 1));
  }
};

export const burst = (
  g: G,
  x: number,
  y: number,
  k: number,
  colors: ReadonlyArray<string>,
  r = 26,
) => {
  for (let i = 0; i < 18; i += 1) {
    const a = (i / 18) * Math.PI * 2 + (i % 3) * 0.2;
    const d = (1 - (1 - k) ** 2) * r * (0.6 + noise(i, 3, 61) * 0.6);
    const size = k < 0.5 ? 3 : 2;
    px(
      g,
      colors[i % colors.length]!,
      x + Math.cos(a) * d,
      y + Math.sin(a) * d * 0.8 + k * k * 8,
      size,
      size,
    );
  }
};

export const drawFoe = (
  s: Ink,
  kind: FoeKind,
  x: number,
  feet: number,
  dir: number,
  look: { readonly white?: boolean; readonly alpha?: number } = {},
): void => {
  const { g, clock } = s;
  const squash = Math.floor(clock * 3.2) % 2 === 0 ? 0 : 1;
  px(g, "rgba(30,20,40,0.4)", x - 13, feet - 2, 26, 4);
  g.save();
  g.globalAlpha = look.alpha ?? 1;
  g.translate(Math.round(x), Math.round(feet));
  if (dir < 0) g.scale(-1, 1);
  g.drawImage(monsterArt(kind, squash, look.white === true), -MONSTER_W / 2, 1 - MONSTER_H);
  g.restore();
};

export const drawCampfire = (s: Ink, x: number, feet: number): void => {
  const { g, clock } = s;
  drawGlow(g, "255, 160, 60", x, feet - 6, 34, 0.75 + noise(Math.floor(clock * 8), 2, 62) * 0.2);
  px(g, INK, x - 8, feet - 3, 17, 4);
  px(g, "#9a5a2c", x - 7, feet - 2, 15, 2);
  px(g, "#c98a54", x - 4, feet - 3, 9, 1);
  for (let i = 0; i < 6; i += 1) {
    const tall = 5 + Math.floor(noise(i, Math.floor(clock * 10), 63) * 8) - Math.abs(i - 2.5);
    px(g, "#ff6a2a", x - 6 + i * 2, feet - 3 - tall, 2, tall);
    px(g, "#ffd84a", x - 6 + i * 2, feet - 3 - tall / 2, 2, Math.round(tall / 2));
  }
};

export const drawFight = (s: Ink, kind: FoeKind, hero: Point, foe: Point, dir: number): void => {
  const { g, clock } = s;
  const beat = (clock * 0.62) % 1;
  const swing = beat < 0.3 ? beat / 0.3 : 0;
  const bite = beat > 0.5 && beat < 0.8 ? (beat - 0.5) / 0.3 : 0;
  const dash = Math.sin(swing * Math.PI) * 9;
  const lunge = Math.sin(bite * Math.PI) * 7;
  const [hx, fx] = [hero.x + dir * (dash - lunge * 0.4), foe.x - dir * (lunge - dash * 0.3)];
  drawFoe(s, kind, fx, foe.y, dir, { white: swing > 0.45 && swing < 0.7 });
  const pose = swing > 0 || bite > 0 ? "sideA" : "sideB";
  px(g, "rgba(30,20,40,0.4)", hx - 7, hero.y - 2, 14, 3);
  drawBody(g, s.who, hx, hero.y, { dir, pose });
  drawBlade(g, hx, hero.y, dir, swing > 0 ? swing : 0.1);
  if (swing > 0.15) {
    drawCut(g, fx - dir * 9, foe.y - 15, 15, swing, "#6ff2ff", dir);
    if (swing > 0.4)
      burst(g, fx - dir * 6, foe.y - 14, swing, ["#ffffff", "#ffe95a", "#ff9d3a"], 17);
  }
  if (kind === "oni" && beat > 0.42 && beat < 0.62) {
    // Boss magic: a bolt flies at the hero before the blow.
    const k = (beat - 0.42) / 0.2;
    const bx = foe.x + (hero.x - foe.x) * k;
    drawGlow(g, "255, 90, 60", bx, foe.y - 16, 11, 1);
    px(g, "#ffffff", bx - 2, foe.y - 18, 4, 4);
  }
  if (bite > 0.4) burst(g, hx + dir * 5, hero.y - 11, bite, ["#ff5a5a", "#ffb0a0"], 12);
};

export const drawForging = (
  s: Ink,
  hero: Point,
  dir: number,
  item: "sword" | "blueprint",
): void => {
  const { g, clock } = s;
  const beat = (clock * 1.5) % 1;
  const down = beat >= 0.55;
  const ax = hero.x + dir * 20;
  drawBody(g, s.who, hero.x, hero.y, { dir, pose: down ? "sideA" : "sideB" });
  if (item === "blueprint") {
    drawItem(g, "blueprint", hero.x + dir * 14 - 6, hero.y - 15 - Math.round(Math.sin(clock * 3)));
    return;
  }
  px(g, INK, ax - 8, hero.y - 8, 17, 5);
  px(g, INK, ax - 4, hero.y - 4, 9, 5);
  px(g, "#dfe7f0", ax - 7, hero.y - 7, 15, 1);
  px(g, "#8b97aa", ax - 7, hero.y - 6, 15, 2);
  px(g, "#ff8a3a", ax - 6, hero.y - 9, 12, 2);
  px(g, "#ffe27a", ax - 3, hero.y - 9, 6, 1);
  g.save();
  g.translate(Math.round(hero.x), Math.round(hero.y));
  g.scale(dir, 1);
  if (down) stamp(g, HAMMER_DOWN, HAMMER_COLORS, 9, -15);
  else stamp(g, HAMMER_UP, HAMMER_COLORS, 6, -26);
  g.restore();
  if (down) burst(g, ax, hero.y - 9, (beat - 0.55) / 0.45, ["#ffffff", "#ffe27a", "#ff8a3a"], 18);
};

export const drawStars = (g: G, x: number, y: number, clock: number): void => {
  for (let i = 0; i < 4; i += 1) {
    const a = clock * 6 + (i * Math.PI) / 2;
    const [sx, sy] = [x + Math.cos(a) * 11, y + Math.sin(a) * 4];
    px(g, INK, sx - 2, sy - 1, 5, 3);
    px(g, INK, sx - 1, sy - 2, 3, 5);
    px(g, "#ffe95a", sx - 1, sy, 3, 1);
    px(g, "#ffe95a", sx, sy - 1, 1, 3);
  }
  px(g, "#8adfff", x - 12, y + 7 + (Math.floor(clock * 8) % 3), 2, 3);
  px(g, "#8adfff", x + 11, y + 6 + (Math.floor(clock * 7) % 3), 2, 3);
};

export const drawLightning = (g: G, x: number, bottom: number, age: number): void => {
  const jag = Math.floor(age * 12);
  let cx = x + 8;
  for (let y = Math.max(0, bottom - 110); y < bottom - 8; y += 9) {
    const nx = x + Math.round((noise(y, jag, 64) - 0.5) * 26);
    for (let i = 0; i < 9; i += 1) {
      const lx = cx + ((nx - cx) * i) / 9;
      px(g, INK, lx - 3, y + i, 8, 1);
      px(g, "#ff3a5a", lx - 2, y + i, 6, 1);
      px(g, "#fff3b0", lx, y + i, 2, 1);
    }
    cx = nx;
  }
};
