import type { StationKind } from "../../../../../src/schema/types.ts";
import type { GraphLike } from "../../model/core.ts";
import { layoutGraph } from "../../model/flow.ts";
import type { World } from "../../model/station.ts";

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Plot {
  readonly id: string;
  readonly station: StationKind;
  /** Center line of the building. */
  readonly cx: number;
  /** Ground line of the building's front wall. */
  readonly base: number;
  /** Where adventurers stand and roads meet. */
  readonly spot: Point;
}

export interface Way {
  readonly id: string;
  /** One point per art pixel walked, from the spot of one stage to the spot of the next. */
  readonly path: ReadonlyArray<Point>;
  /** A narrow trail that skips stages, instead of a paved road to a neighbor. */
  readonly trail: boolean;
}

interface LoopSign extends Point {
  readonly loopId: string;
}

export interface WorldMap {
  /** Device pixels per art pixel. */
  readonly scale: number;
  /** Size of the part shown at once, and of the whole map, in art pixels. */
  readonly viewW: number;
  readonly viewH: number;
  readonly w: number;
  readonly h: number;
  /** Phone maps run downward with the sea below; others run to the right with the sea there. */
  readonly folded: boolean;
  /** Shore line: x of the coast, or y of the coast when folded. */
  readonly coast: number;
  readonly quay: Point;
  /** Room one stage may use for its sign. */
  readonly cell: number;
  readonly plots: ReadonlyArray<Plot>;
  readonly roads: ReadonlyArray<Way>;
  readonly returns: ReadonlyArray<Way>;
  readonly loopSigns: ReadonlyArray<LoopSign>;
}

/** What a stage covers around its base line: roof above, yard and sign below, half the width. */
export const ROOF = 84;
export const FOOT = 78;
const HALF = 47;
const CELL = 94;
const STACK = 172;
const ROW = 200;
const SEA = 106;
const SEA_BELOW = 124;
const LANE = 15;
const BEND = 9;
const SPOT_DOWN = 18;

const smooth = (k: number) => k * k * (3 - 2 * k);

/** Rounds the corners of a polyline. */
const rounded = (corners: ReadonlyArray<Point>): ReadonlyArray<Point> =>
  corners.flatMap((p, i) => {
    const a = corners[i - 1];
    const b = corners[i + 1];
    if (a === undefined || b === undefined) return [p];
    const toward = (q: Point): Point => {
      const len = Math.hypot(q.x - p.x, q.y - p.y);
      const k = len === 0 ? 0 : Math.min(BEND, len / 2) / len;
      return { x: p.x + (q.x - p.x) * k, y: p.y + (q.y - p.y) * k };
    };
    const [from, to] = [toward(a), toward(b)];
    return Array.from({ length: 7 }, (_, j) => {
      const k = j / 6;
      const mix = (s: number, m: number, e: number) =>
        s * (1 - k) ** 2 + 2 * m * k * (1 - k) + e * k * k;
      return { x: mix(from.x, p.x, to.x), y: mix(from.y, p.y, to.y) };
    });
  });

/** Resamples a polyline so that index equals the distance walked. */
const paced = (points: ReadonlyArray<Point>): ReadonlyArray<Point> => {
  const out: Array<Point> = [points[0]!];
  let rest = 1;
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    let d = rest;
    for (; d <= len; d += 1) {
      out.push({ x: a.x + ((b.x - a.x) * d) / len, y: a.y + ((b.y - a.y) * d) / len });
    }
    rest = d - len;
  }
  return out;
};

const clamp = (v: number, low: number, high: number) => Math.max(low, Math.min(high, v));

const uniqueSorted = (values: ReadonlyArray<number>) =>
  [...new Set(values)].toSorted((a, b) => a - b);

/** Smallest distance between two entries of the same group, or undefined without any pair. */
const closest = (groups: Iterable<ReadonlyArray<number>>): number | undefined => {
  let least: number | undefined;
  for (const values of groups) {
    values
      .toSorted((a, b) => a - b)
      .forEach((v, i, all) => {
        const gap = v - (all[i - 1] ?? -Infinity);
        if (gap > 0 && gap < (least ?? Infinity)) least = gap;
      });
  }
  return least;
};

/**
 * Turns the workflow diagram into a world map: every node keeps the column, the order and the
 * relative height `layoutGraph` gives it, only stretched to fit houses, signs and the sea.
 */
export const layoutWorld = (
  g: GraphLike,
  world: World,
  phone: boolean,
  deviceW: number,
  deviceH: number,
  dpr: number,
): WorldMap => {
  const boxes = layoutGraph(g, phone);
  const nodes = world.stops
    .filter((s) => boxes[s.id] !== undefined)
    .map((s) => {
      const b = boxes[s.id]!;
      const [x, y] = [Math.round(b.x + b.w / 2), Math.round(b.y + b.h / 2)];
      return { id: s.id, station: s.station, main: phone ? y : x, side: phone ? x : y };
    });
  const land = nodes.filter((n) => n.id !== world.harborId);
  const ranks = uniqueSorted(land.map((n) => n.main));
  const rankOf = (main: number) => {
    const at = ranks.indexOf(main);
    return at >= 0 ? at : ranks.length;
  };
  const sides = (land.length > 0 ? land : nodes).map((n) => n.side);
  const [low, high] = [Math.min(...sides), Math.max(...sides)];
  const range = high - low;
  const gap = closest(
    Map.groupBy(land, (n) => n.main)
      .values()
      .map((ns) => ns.map((n) => n.side)),
  );

  // Lanes beside the houses: trails and inner loops on the near side, outer loops on the far one.
  const ship = nodes.find((n) => n.id === world.harborId);
  const placed = new Map(nodes.map((n) => [n.id, rankOf(n.main)]));
  const rankAt = (id: string) => placed.get(id) ?? ranks.length;
  const between = (from: string, to: string) =>
    land.filter((n) => rankAt(n.id) > rankAt(from) && rankAt(n.id) < rankAt(to));
  const sideOf = (id: string) => nodes.find((n) => n.id === id)?.side;
  const blocked = (from: string, to: string) => {
    const [a, b] = [sideOf(from) ?? low, sideOf(to) ?? sideOf(from) ?? low];
    const [i, j] = [rankAt(from), rankAt(to)];
    const room = phone ? 70 : 130;
    return between(from, to).some((n) => {
      const y = a + ((b - a) * (rankAt(n.id) - i)) / Math.max(1, j - i);
      return Math.abs(n.side - y) < room;
    });
  };
  // The way to the harbor passes the stages before it on their own road.
  const trails = world.roads.filter((r) => r.to !== world.harborId && blocked(r.from, r.to));
  const near = [
    ...new Set([
      ...trails.map((r) => `to:${r.to}`),
      ...world.returns.filter((r) => r.inner).map((r) => `loop:${r.loopId}`),
    ]),
  ];
  const far = [...new Set(world.returns.filter((r) => !r.inner).map((r) => `loop:${r.loopId}`))];
  const nearRoom = near.length * LANE + 8;
  const farRoom = far.length * LANE + 10;

  const stretch = gap === undefined ? 0.9 : (phone ? CELL + 6 : STACK) / gap;
  const span = phone && gap === undefined ? Math.min(range * 0.6, 60) : range * stretch;
  const needW = phone ? nearRoom + farRoom + 2 * HALF + span : ranks.length * CELL + 12 + SEA;
  const needH = phone
    ? ranks.length * ROW + SEA_BELOW + 12
    : nearRoom + farRoom + ROOF + FOOT + (gap === undefined ? 0 : span);
  const fit = phone
    ? Math.min(deviceW / needW, dpr * 1.12)
    : Math.min(deviceW / needW, deviceH / needH);
  const scale = Math.max(Math.floor(clamp(fit, dpr * 0.6, dpr * 1.4) * 4) / 4, 1);
  const [viewW, viewH] = [Math.ceil(deviceW / scale), Math.ceil(deviceH / scale)];
  const w = Math.max(viewW, Math.ceil(needW));
  const h = Math.max(viewH, Math.ceil(needH));

  const coast = phone ? h - SEA_BELOW : w - Math.round(clamp(w * 0.13, SEA, 170));
  const cell = phone
    ? Math.min(150, w - nearRoom - farRoom)
    : (coast - 12) / Math.max(1, ranks.length);
  const row = (coast - 12) / Math.max(1, ranks.length);
  const spare = phone ? w - nearRoom - farRoom - 2 * HALF : h - nearRoom - farRoom - ROOF - FOOT;
  const used = Math.min(span * (gap === undefined ? 1 : phone ? 1.5 : 1.4), Math.max(0, spare));
  const start = (phone ? HALF : ROOF) + nearRoom + (spare - used) / 2;
  const across = (side: number) =>
    start + (range === 0 ? 0.5 * used : ((side - low) / range) * used);

  const plotAt = (id: string, station: StationKind, cx: number, base: number): Plot => {
    const [x, y] = [Math.round(cx), Math.round(base)];
    return { id, station, cx: x, base: y, spot: { x, y: y + SPOT_DOWN } };
  };
  const plots = land.map((n) => {
    const rank = rankOf(n.main);
    if (phone)
      return plotAt(
        n.id,
        n.station,
        across(n.side),
        8 + rank * row + (row - ROOF - FOOT) / 2 + ROOF,
      );
    // A row without branches still winds a little, like a path through hills.
    const sway = range === 0 ? (rank % 2 === 0 ? 12 : -12) : 0;
    return plotAt(n.id, n.station, 8 + cell * (rank + 0.5), across(n.side) + sway);
  });
  const plotOf = (id: string) => plots.find((p) => p.id === id);
  // Several stages may lead to the harbor; it lies level with the first approval among them.
  const exits = world.roads.filter((r) => r.to === world.harborId);
  const isGate = (id: string) => g.nodes[id]?.kind === "gate";
  const exit = exits.find((r) => isGate(r.from)) ?? exits.at(-1);
  const before = exit === undefined ? plots.at(-1) : plotOf(exit.from);
  const quay = phone
    ? { x: clamp(before?.cx ?? w / 2, 60, w - 150), y: coast + 30 }
    : {
        x: coast + 8,
        y: Math.round(
          clamp(
            ship === undefined ? (before?.spot.y ?? h / 2) : across(ship.side) + SPOT_DOWN,
            120,
            h - 66,
          ),
        ),
      };
  plots.push(plotAt(world.harborId, "shipping_dock", quay.x, quay.y - SPOT_DOWN));

  // Lanes run just outside the houses.
  const inland = plots.slice(0, -1);
  const edgeNear = Math.min(...inland.map((p) => (phone ? p.cx - HALF : p.base - ROOF)), Infinity);
  const edgeFar = Math.max(...inland.map((p) => (phone ? p.cx + HALF : p.base + FOOT)), -Infinity);
  const laneOf = (key: string): { readonly at: number; readonly near: boolean } => {
    const i = near.indexOf(key);
    if (i >= 0) return { at: edgeNear - 7 - i * LANE, near: true };
    return { at: edgeFar + 9 + far.indexOf(key) * LANE, near: false };
  };

  const sameRank = (p: Plot) =>
    inland.filter((q) => q !== p && (phone ? q.base === p.base : q.cx === p.cx));
  /** From the edge of a stage out to a lane, around a neighbor that stands in the way. */
  const connect = (p: Plot, lane: number, isNear: boolean, leaving: boolean): Array<Point> => {
    const inWay = sameRank(p).some((q) =>
      isNear ? (phone ? q.cx < p.cx : q.base < p.base) : phone ? q.cx > p.cx : q.base > p.base,
    );
    const way = leaving ? 1 : -1;
    if (phone) {
      const y = leaving ? p.base + 26 : p.base - 12;
      const edge = p.cx + (isNear ? -40 : 40);
      if (!inWay)
        return [
          { x: edge, y },
          { x: lane, y },
        ];
      const alley = leaving ? p.base + FOOT + 6 : p.base - ROOF - 6;
      return [
        { x: p.cx, y: leaving ? p.base + FOOT : p.base - ROOF },
        { x: p.cx, y: alley },
        { x: lane, y: alley },
      ];
    }
    const x = p.cx + (leaving ? 9 : -9);
    if (!inWay)
      return [
        { x, y: isNear ? p.base - ROOF + 8 : p.base + FOOT - 6 },
        { x, y: lane },
      ];
    const alley = p.cx + (way * cell) / 2;
    const y = p.base + 40;
    return [
      { x: p.cx + way * 40, y },
      { x: alley, y },
      { x: alley, y: lane },
    ];
  };

  /** A road that leaves and arrives straight and swings over in between. */
  const paved = (p: Point, q: Point): ReadonlyArray<Point> => {
    const length = phone ? q.y - p.y : q.x - p.x;
    const flat = Math.min(phone ? 60 : 32, length / 3);
    const steps = Math.max(2, Math.round(length));
    return Array.from({ length: steps + 1 }, (_, i) => {
      const d = (i / steps) * length;
      const k = smooth(clamp((d - flat) / Math.max(1, length - 2 * flat), 0, 1));
      return phone
        ? { x: p.x + (q.x - p.x) * k, y: p.y + d }
        : { x: p.x + d, y: p.y + (q.y - p.y) * k };
    });
  };

  /**
   * A path to the harbor that a plain road would lead through other stages or their signs: around
   * the stages in its way, or straight along the beach. Undefined when a plain road will do.
   */
  const harborWay = (a: Plot, b: Plot, from: string): ReadonlyArray<Point> | undefined => {
    const later = between(from, world.harborId).flatMap((n) => plotOf(n.id) ?? []);
    if (phone) {
      const inWay = later.filter((p) => Math.abs(p.cx - a.cx) < 2 * HALF - 14);
      if (inWay.length === 0) return undefined;
      const [first, last] = [inWay[0]!, inWay.at(-1)!];
      const beside = later.filter((p) => p.base >= first.base && p.base <= last.base);
      const left = Math.min(...inWay.map((p) => p.cx)) - HALF - 10;
      const right = Math.max(...inWay.map((p) => p.cx)) + HALF + 10;
      const free = (x: number) =>
        x > 6 && x < w - 6 && beside.every((p) => Math.abs(p.cx - x) > HALF);
      const x = free(right) ? right : free(left) ? left : clamp(right, 6, w - 6);
      const [y0, y1] = [a.base + FOOT + 8, last.base + FOOT + 8];
      return [a.spot, { x: a.spot.x, y: y0 }, { x, y: y0 }, ...paved({ x, y: y1 }, b.spot)];
    }
    const inWay = later.filter((p) => Math.abs(p.spot.y - a.spot.y) < ROOF);
    if (inWay.length > 0) {
      const top = Math.max(6, Math.min(...inWay.map((p) => p.base)) - ROOF - 6);
      const [x0, x1] = [a.cx + cell / 2, inWay.at(-1)!.cx + cell / 2];
      const low = inWay.at(-1)!.spot.y;
      return [
        a.spot,
        { x: x0, y: a.spot.y },
        { x: x0, y: top },
        { x: x1, y: top },
        ...paved({ x: x1, y: low }, b.spot),
      ];
    }
    if (rankAt(from) !== ranks.length - 1 || Math.abs(a.spot.y - b.spot.y) < FOOT) return undefined;
    const beach = a.cx + cell / 2;
    return [a.spot, { x: beach, y: a.spot.y }, { x: beach, y: b.spot.y }, b.spot];
  };

  const roads = world.roads.flatMap((r): ReadonlyArray<Way> => {
    const a = plotOf(r.from);
    const b = r.to === world.harborId ? plots.at(-1) : plotOf(r.to);
    if (a === undefined || b === undefined) return [];
    if (trails.includes(r)) {
      const lane = laneOf(`to:${r.to}`).at;
      const out = connect(a, lane, true, true);
      const back = connect(b, lane, true, false).toReversed();
      return [{ id: r.id, trail: true, path: paced(rounded([a.spot, ...out, ...back, b.spot])) }];
    }
    if (r.to === world.harborId) {
      const way = harborWay(a, b, r.from);
      if (way !== undefined) return [{ id: r.id, trail: true, path: paced(rounded(way)) }];
    }
    return [{ id: r.id, trail: false, path: paced(paved(a.spot, b.spot)) }];
  });

  const returns = world.returns.flatMap((r): ReadonlyArray<Way> => {
    const [a, b] = [plotOf(r.from), plotOf(r.to)];
    if (a === undefined || b === undefined) return [];
    const lane = laneOf(`loop:${r.loopId}`);
    const out = connect(a, lane.at, lane.near, true);
    const back = connect(b, lane.at, lane.near, false).toReversed();
    return [{ id: r.id, trail: true, path: paced(rounded([...out, ...back])) }];
  });

  const loopSigns = [...new Set(world.returns.map((r) => r.loopId))].flatMap((loopId) => {
    const own = world.returns.filter((r) => r.loopId === loopId);
    const target = plotOf(own[0]!.to);
    const sources = own.flatMap((r) => plotOf(r.from) ?? []);
    if (target === undefined || sources.length === 0) return [];
    const lane = laneOf(`loop:${loopId}`).at;
    if (phone) return [{ loopId, x: lane, y: target.base + 20 }];
    // On the first stretch no other source joins, so the sign covers none of them.
    const first = Math.min(...sources.map((s) => s.cx));
    return [{ loopId, x: (target.cx + Math.max(first, target.cx + cell)) / 2, y: lane }];
  });

  return {
    scale,
    viewW,
    viewH,
    w,
    h,
    folded: phone,
    coast,
    quay,
    cell,
    plots,
    roads,
    returns,
    loopSigns,
  };
};

/** Point after walking `distance` along a path, and which way the path goes there. */
export const pointOn = (
  path: ReadonlyArray<Point>,
  distance: number,
): Point & { readonly dx: number; readonly dy: number } => {
  const i = clamp(Math.round(distance), 0, path.length - 1);
  const a = path[Math.max(0, i - 3)]!;
  const b = path[Math.min(path.length - 1, i + 3)]!;
  const len = Math.max(0.01, Math.hypot(b.x - a.x, b.y - a.y));
  return { ...path[i]!, dx: (b.x - a.x) / len, dy: (b.y - a.y) / len };
};
