import type { StationKind } from "../../../../src/schema/types.ts";
import * as C from "./core.ts";
import { isInnerLoop, portsOf, stepOf } from "./flow.ts";

/** One stage of the world map: exactly one node of the workflow, or the harbor added at the end. */
export interface Stop {
  readonly id: string;
  /** The same name the workflow view shows. */
  readonly name: string;
  readonly station: StationKind;
  readonly kind: C.GraphNodeLike["kind"];
  /** Who works here, worded as in the workflow view. */
  readonly who: string;
  readonly st: C.StepVisualState;
  readonly visits: number;
  readonly talk: string | null;
  /** Somebody judges here and may send the work back. */
  readonly judges: boolean;
  /** A person decides here whether a result that did not pass is kept or thrown away. */
  readonly lastCall: boolean;
  /** The latest visit went through without calling any AI. */
  readonly quiet: boolean;
}

/** Every edge between the same two nodes, drawn as one road. */
interface Road {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly count: number;
  /** Taken in the latest step. */
  readonly hot: boolean;
}

interface ReturnRoad extends Road {
  readonly loopId: string;
  readonly inner: boolean;
}

export interface World {
  readonly stops: ReadonlyArray<Stop>;
  readonly roads: ReadonlyArray<Road>;
  readonly returns: ReadonlyArray<ReturnRoad>;
  /** The stop that is the harbor: the shipping node, or `HARBOR` when the graph has none. */
  readonly harborId: string;
  /** Whether a PR went out, so whether the ship carries one. */
  readonly shipped: boolean;
  readonly bounces: number;
  readonly vendors: ReadonlyArray<{
    readonly name: string;
    readonly active: boolean;
    readonly held: boolean;
  }>;
}

/** Id of the harbor of a run whose graph ships nothing by itself. */
export const HARBOR = "@harbor";

export const roadId = (from: string, to: string): string => `${from}->${to}`;

const RUNNING_TALK: Readonly<Record<StationKind, string> & Record<string, string | undefined>> = {
  design_room: "設計図を描いている",
  forge: "コードを鍛えている",
  lab_fast: "検査している",
  lab_deep: "じっくり調べている",
  council_room: "審査している",
  control_tower: "確かめている",
  shipping_dock: "積み込んでいる",
};
/** Of a kind of house this viewer does not know yet. */
const SOME_WORK = "作業している";

const TOOL_TALK: Readonly<Record<string, string>> = {
  edit: "を編集中",
  read: "を読んでいる",
  search: "を探している",
  execute: "を実行中",
};

/** Turns a raw tool gist (path tail, tool name or command) into something short to say. */
export const gistSubject = (gist: string | undefined): string | null => {
  if (gist === undefined) return null;
  const text = gist.trim();
  if (/^[\w.:-]*$/.test(text) && !/\.\w{1,5}$/.test(text)) return null;
  if (text.startsWith("fck.")) return null;
  const path = /^\S*\/(\S+)$/.exec(text);
  return path?.[1] ?? text;
};

const canDiscard = (node: C.GraphNodeLike) =>
  node.kind === "gate" && portsOf(node).includes("discard");
const canReject = (node: C.GraphNodeLike) => portsOf(node).some((p) => C.isNegativePort(p));

const talkOf = (
  m: C.RunModel,
  node: C.GraphNodeLike,
  x: C.ExecView | undefined,
  st: C.StepVisualState,
): string | null => {
  if (st === "gate") {
    if (!canDiscard(node)) return "承認を待っておるぞ！";
    return C.lastWayOut(m) === "limit"
      ? "上限に達したぞ。どう判断する？"
      : "この結果をどう判断する？";
  }
  if (x?.port === "discard") return "今回は見送りじゃ";
  if (st === "suspended") return "枠切れで中断…";
  if (st === "wait") return "枠の戻り待ち…";
  if (st === "failed") {
    if (x !== undefined && C.willRetry(m, x)) {
      return node.station === "council_room" && canReject(node)
        ? "鬼が仕切り直し！"
        : "応答なし… もう1回！";
    }
    return "失敗した…";
  }
  if (st !== "running") return null;
  if (node.kind === "tool") return "バグを探して検査中";
  if (node.station === "council_room" && !canReject(node)) return "内容を確かめている";
  const subject = gistSubject(x?.actorGist);
  const verb = TOOL_TALK[x?.actorTool ?? ""];
  return subject !== null && verb !== undefined
    ? `${subject} ${verb}`
    : (RUNNING_TALK[node.station] ?? SOME_WORK);
};

const leadsOn = (g: C.GraphLike, id: string, port: string) =>
  g.edges.some((e) => e.fromNodeId === id && e.fromPort === port);

/** Every node a run can end at with a result, so each has its road to the harbor from the start. */
const exitsOf = (g: C.GraphLike): ReadonlyArray<string> => {
  const nodes = Object.values(g.nodes);
  const shadows = new Set(
    Object.values(g.pars).flatMap((p) =>
      p.branches.flatMap((b) => (b.shadow === true ? b.nodeIds : [])),
    ),
  );
  const exits = nodes.filter(
    (n) =>
      !shadows.has(n.id) && portsOf(n).some((p) => !C.isUnsuccessful(p) && !leadsOn(g, n.id, p)),
  );
  return (exits.length > 0 ? exits : nodes.slice(-1)).map((n) => n.id);
};

const lastTaken = (m: C.RunModel): ReadonlySet<string> => {
  const taken = new Set<string>();
  let ts: number | undefined;
  for (let i = m.seq - 1; i >= 0; i -= 1) {
    const ev = m.rec.events[i]!;
    if (ev.type !== "edge.traversed") continue;
    ts ??= ev.ts;
    if (ev.ts !== ts) break;
    taken.add(ev.data.edgeId);
  }
  return taken;
};

/** Projects a run onto the world map, node by node and edge by edge, for any `GraphIR`. */
export const buildWorld = (m: C.RunModel): World => {
  const { g } = m;
  const nodes = Object.values(g.nodes);
  const stops: Array<Stop> = nodes.map((node) => {
    const step = stepOf(m, node.id);
    const last = m.execs.findLast((x) => x.nodeId === node.id);
    return {
      id: node.id,
      name: step.name,
      station: node.station,
      kind: node.kind,
      who: step.ai,
      st: step.st,
      visits: step.visits,
      talk: talkOf(m, node, last, step.st),
      judges: canReject(node),
      lastCall: canDiscard(node),
      quiet: last !== undefined && C.isPassedThrough(m, last),
    };
  });

  const hot = lastTaken(m);
  const roads = new Map<string, Road>();
  const returns = new Map<string, ReturnRoad>();
  let bounces = 0;
  for (const e of g.edges) {
    if (g.nodes[e.fromNodeId] === undefined || g.nodes[e.toNodeId] === undefined) continue;
    const taken = m.s.edges[e.id]?.count ?? 0;
    const id = roadId(e.fromNodeId, e.toNodeId);
    const old = e.isBackEdge === true ? returns.get(id) : roads.get(id);
    const road = {
      id,
      from: e.fromNodeId,
      to: e.toNodeId,
      count: (old?.count ?? 0) + taken,
      hot: old?.hot === true || hot.has(e.id),
    };
    if (e.isBackEdge === true) {
      const loopId = e.loopId ?? "";
      returns.set(id, { ...road, loopId, inner: isInnerLoop(g, loopId) });
      bounces += taken;
    } else roads.set(id, road);
  }

  let harborId = nodes.find((n) => n.kind === "ship")?.id;
  if (harborId === undefined) {
    harborId = HARBOR;
    const cleared = C.isCleared(m);
    stops.push({
      id: HARBOR,
      name: "港",
      station: "shipping_dock",
      kind: "ship",
      who: "ゴール",
      st: cleared ? "done" : "idle",
      visits: 0,
      talk: null,
      judges: false,
      lastCall: false,
      quiet: false,
    });
    const last = m.execs.at(-1)?.nodeId;
    const exits = exitsOf(g);
    const ended = (id: string) => {
      const port = m.execs.findLast((x) => x.nodeId === id)?.port;
      return cleared && (id === last || (port !== undefined && !leadsOn(g, id, port)));
    };
    for (const from of new Set([...exits, ...(cleared && last !== undefined ? [last] : [])])) {
      const id = roadId(from, HARBOR);
      const used = ended(from);
      roads.set(id, { id, from, to: HARBOR, count: used ? 1 : 0, hot: used });
    }
  }

  const cast = C.castOf(m.rec);
  const vendors = new Map<string, { active: boolean; held: boolean }>();
  for (const node of nodes) {
    if (node.kind !== "ai") continue;
    const bound = m.execs.findLast((x) => x.nodeId === node.id)?.binding?.vendor;
    const name = C.vendorName(bound ?? cast[node.role ?? ""]?.vendor);
    if (name === "") continue;
    const st = C.nodeState(m, node.id);
    const cur = vendors.get(name) ?? { active: false, held: false };
    vendors.set(name, {
      active: cur.active || st === "running",
      held: cur.held || st === "wait" || st === "suspended",
    });
  }

  return {
    stops,
    roads: [...roads.values()],
    returns: [...returns.values()],
    harborId,
    shipped: C.isShipped(m),
    bounces,
    vendors: [...vendors].map(([name, info]) => ({ name, ...info })),
  };
};

/**
 * Nodes an adventurer stands at, for any `seq`, by replaying who was handed the work. Parallel
 * branches have one each until they join. Never empty, so nobody can vanish from the map.
 */
export const partyOf = (m: C.RunModel, world: World): ReadonlyArray<string> => {
  if (C.isCleared(m)) return [world.harborId];
  const { g } = m;
  const pars = Object.values(g.pars).map((p) => new Set(p.branches.flatMap((b) => b.nodeIds)));
  const party = new Set<string>(g.entryNodeIds.filter((id) => g.nodes[id] !== undefined));
  const rested = new Set<string>();
  for (const ev of m.rec.events.slice(0, m.seq)) {
    if (ev.type === "edge.traversed") {
      const edge = g.edges.find((e) => e.id === ev.data.edgeId);
      if (edge === undefined) continue;
      party.delete(edge.fromNodeId);
      // Leaving a parallel section takes everyone along who had finished there.
      for (const inside of pars) {
        if (!inside.has(edge.fromNodeId) || inside.has(edge.toNodeId)) continue;
        for (const id of inside) if (rested.has(id)) party.delete(id);
      }
      party.add(edge.toNodeId);
      rested.delete(edge.toNodeId);
    } else if (ev.nodeId === undefined || g.nodes[ev.nodeId] === undefined) {
      continue;
    } else if (ev.type === "node.queued") {
      party.add(ev.nodeId);
      rested.delete(ev.nodeId);
    } else if (ev.type === "node.completed") {
      const { nodeId } = ev;
      rested.add(nodeId);
      const inside = pars.find((p) => p.has(nodeId));
      const leftAlone = !g.edges.some((e) => e.fromNodeId === nodeId);
      if (inside !== undefined && leftAlone && [...party].some((id) => !inside.has(id))) {
        party.delete(nodeId);
      }
    }
  }
  return party.size > 0 ? [...party] : [world.stops[0]!.id];
};

/** Where the viewer was the last time the town was synchronized. */
export interface TownCursor {
  readonly runId: string;
  readonly seq: number;
  readonly eventCount: number;
}

export const cursorOf = (m: C.RunModel): TownCursor => ({
  runId: m.rec.id,
  seq: m.seq,
  eventCount: m.rec.events.length,
});

/** Live batches larger than this are history being loaded, not something that just happened. */
const LIVE_BATCH_LIMIT = 24;

/**
 * Events to act out when the viewer moves from `prev` to `m`: those of one playback step
 * forward, or a small live batch. Going back, jumping ahead, or opening a run gives `null`
 * and the town only takes the new state.
 */
export const eventsToActOut = (
  prev: TownCursor | null,
  m: C.RunModel,
): ReadonlyArray<C.RunRecord["events"][number]> | null => {
  if (prev === null || prev.runId !== m.rec.id || m.seq < prev.seq) return null;
  if (m.seq === prev.seq) return [];
  const { events } = m.rec;
  const wasLive = prev.seq === prev.eventCount;
  const grewLive = m.live && wasLive && m.seq - prev.seq <= LIVE_BATCH_LIMIT;
  const step = events.slice(prev.seq, m.seq);
  const oneStep = step.every((e) => e.ts === step[0]!.ts);
  return oneStep || grewLive ? step : null;
};
