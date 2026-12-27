export type G = CanvasRenderingContext2D;

export const INK = "#2a1c2e";

/** Fills one art-pixel rectangle. */
export const px = (g: G, color: string, x: number, y: number, w = 1, h = 1): void => {
  g.fillStyle = color;
  g.fillRect(Math.round(x), Math.round(y), w, h);
};

/** Stable pseudo-random number in 0..1 for a grid position, so scenery never flickers. */
export const noise = (x: number, y: number, salt = 0): number => {
  let n = Math.imul(x | 0, 374_761_393) + Math.imul(y | 0, 668_265_263) + salt * 974_711;
  n = Math.imul(n ^ (n >>> 13), 1_274_126_177);
  return ((n ^ (n >>> 16)) >>> 0) / 4_294_967_296;
};

export const makeLayer = (w: number, h: number): { canvas: HTMLCanvasElement; g: G } => {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, w);
  canvas.height = Math.max(1, h);
  const g = canvas.getContext("2d")!;
  g.imageSmoothingEnabled = false;
  return { canvas, g };
};

type Palette = Readonly<Record<string, string>>;

/** Draws a character map: one letter per art pixel, "." is transparent. */
export const stamp = (
  g: G,
  rows: ReadonlyArray<string>,
  palette: Palette,
  x: number,
  y: number,
): void => {
  rows.forEach((row, j) => {
    for (let i = 0; i < row.length; i += 1) {
      const color = palette[row[i]!];
      if (color !== undefined) px(g, color, x + i, y + j);
    }
  });
};

/** One-pixel silhouette of a sprite in a single color, used for selection outlines. */
export const outlineOf = (src: HTMLCanvasElement, color: string): HTMLCanvasElement => {
  const flat = makeLayer(src.width, src.height);
  flat.g.drawImage(src, 0, 0);
  flat.g.globalCompositeOperation = "source-in";
  px(flat.g, color, 0, 0, src.width, src.height);
  const out = makeLayer(src.width + 4, src.height + 4);
  for (const [dx, dy] of [
    [1, 2],
    [3, 2],
    [2, 1],
    [2, 3],
    [0, 2],
    [4, 2],
    [2, 0],
    [2, 4],
    [1, 1],
    [3, 1],
    [1, 3],
    [3, 3],
  ] as const) {
    out.g.drawImage(flat.canvas, dx, dy);
  }
  return out.canvas;
};

const glowCache = new Map<string, HTMLCanvasElement>();

/** Soft round light, painted once per color and size. */
const glowArt = (rgb: string, r: number): HTMLCanvasElement => {
  const key = `${rgb}:${r}`;
  const hit = glowCache.get(key);
  if (hit !== undefined) return hit;
  const { canvas, g } = makeLayer(r * 2, r * 2);
  const light = g.createRadialGradient(r, r, 0, r, r, r);
  light.addColorStop(0, `rgba(${rgb}, 0.85)`);
  light.addColorStop(0.35, `rgba(${rgb}, 0.42)`);
  light.addColorStop(0.7, `rgba(${rgb}, 0.12)`);
  light.addColorStop(1, `rgba(${rgb}, 0)`);
  g.fillStyle = light;
  g.fillRect(0, 0, r * 2, r * 2);
  glowCache.set(key, canvas);
  return canvas;
};

export const drawGlow = (
  g: G,
  rgb: string,
  x: number,
  y: number,
  r: number,
  strength: number,
): void => {
  g.globalAlpha = strength;
  g.drawImage(glowArt(rgb, r), Math.round(x - r), Math.round(y - r));
  g.globalAlpha = 1;
};
