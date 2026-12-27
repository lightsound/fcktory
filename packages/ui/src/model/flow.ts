import * as dagre from "@dagrejs/dagre";
import * as C from "./core.ts";

interface BoxPos {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export type LayoutPos = Readonly<Record<string, BoxPos>>;

export const portsOf = (n: C.GraphNodeLike): ReadonlyArray<string> => {
  if (n.kind === "ship") return ["shipped"];
  if (n.kind === "tool" && n.exitCodePortMap !== undefined) {
    return [...new Set(Object.values(n.exitCodePortMap))];
  }
  if (n.portJsonSchemas !== undefined) return Object.keys(n.portJsonSchemas);
  return ["done"];
};

/** Computes deterministic DAG layout for any GraphIR (desktop LR or phone TB). */
export const layoutGraph = (g: C.GraphLike, phone: boolean): LayoutPos => {
  const nodeList = Object.values(g.nodes);
  if (nodeList.length === 0) return {};
  const width = phone ? 112 : 156;
  const d = new dagre.graphlib.Graph();
  d.setGraph({
    rankdir: phone ? "TB" : "LR",
    nodesep: phone ? 12 : 28,
    ranksep: phone ? 36 : 48,
  });
  d.setDefaultEdgeLabel(() => ({}));
  const heightOf = (n: C.GraphNodeLike) =>
    phone ? 82 + 18 * Math.ceil(portsOf(n).length / 2) : 74 + 22 * Math.max(1, portsOf(n).length);
  for (const n of nodeList) d.setNode(n.id, { width, height: heightOf(n) });
  for (const e of g.edges) {
    if (!e.isBackEdge && g.nodes[e.fromNodeId] !== undefined && g.nodes[e.toNodeId] !== undefined) {
      d.setEdge(e.fromNodeId, e.toNodeId);
    }
  }
  dagre.layout(d);

  const mutable: Record<string, { x: number; y: number; w: number; h: number }> = {};
  for (const n of nodeList) {
    const p = d.node(n.id) as { x: number; y: number; width: number; height: number } | undefined;
    if (p === undefined) continue;
    mutable[n.id] = {
      x: p.x - p.width / 2,
      y: p.y - p.height / 2,
      w: p.width,
      h: p.height,
    };
  }

  // Keep parallel branch ordering matching GraphIR declaration order.
  const [main, side]: readonly ["y" | "x", "x" | "y"] = phone ? ["y", "x"] : ["x", "y"];
  for (const par of Object.values(g.pars)) {
    const ids = par.branches
      .map((b) => b.nodeIds[0])
      .filter((id): id is string => id !== undefined && mutable[id] !== undefined);
    if (ids.length < 2) continue;
    if (new Set(ids.map((id) => Math.round(mutable[id]![main]))).size > 1) continue;
    const slots = ids.map((id) => mutable[id]![side]).sort((a, b) => a - b);
    ids.forEach((id, idx) => {
      mutable[id]![side] = slots[idx]!;
    });
  }
  return mutable;
};

export const isInnerLoop = (g: C.GraphLike, loopId: string): boolean =>
  g.loops[loopId]?.parent !== undefined;

export const graphBounds = (pos: LayoutPos): { readonly R: number; readonly B: number } => {
  const boxes = Object.values(pos);
  if (boxes.length === 0) return { R: 320, B: 200 };
  return {
    R: Math.max(...boxes.map((b) => b.x + b.w)),
    B: Math.max(...boxes.map((b) => b.y + b.h)),
  };
};

/** Computes non-overlapping orthogonal lane offset for any loop back-edge in GraphIR. */
export const backLane = (
  g: C.GraphLike,
  pos: LayoutPos,
  phone: boolean,
  loopId: string,
): number => {
  const { R, B } = graphBounds(pos);
  const loop = g.loops[loopId];
  if (loop === undefined) return phone ? R + 18 : B + 36;
  const allLoops = Object.keys(g.loops);
  const innerList = allLoops.filter((id) => isInnerLoop(g, id));
  const outerList = allLoops.filter((id) => !isInnerLoop(g, id));
  const innerIdx = innerList.indexOf(loopId);
  const outerIdx = outerList.indexOf(loopId);
  const memberBoxes = loop.nodeIds.map((id) => pos[id]).filter((b): b is BoxPos => b !== undefined);
  const minX = memberBoxes.length > 0 ? Math.min(...memberBoxes.map((b) => b.x)) : 0;
  const minY = memberBoxes.length > 0 ? Math.min(...memberBoxes.map((b) => b.y)) : 0;

  if (phone) {
    return isInnerLoop(g, loopId)
      ? minX - 24 - Math.max(0, innerIdx) * 20
      : R + 16 + Math.max(0, outerIdx) * 20;
  }
  return isInnerLoop(g, loopId)
    ? minY - 34 - Math.max(0, innerIdx) * 26
    : B + 34 + Math.max(0, outerIdx) * 26;
};

export const fwdPath = (phone: boolean, x: number, y: number, X: number, Y: number): string =>
  phone
    ? `M${x},${y} C${x},${(y + Y) / 2} ${X},${(y + Y) / 2} ${X},${Y}`
    : `M${x},${y} C${(x + X) / 2},${y} ${(x + X) / 2},${Y} ${X},${Y}`;

export const backPath = (
  phone: boolean,
  laneCoord: number,
  x: number,
  y: number,
  X: number,
  Y: number,
): string =>
  phone
    ? `M${x},${y} V${y + 13} H${laneCoord} V${Y} H${X}`
    : `M${x},${y} H${x + 14} V${laneCoord} H${X} V${Y}`;

export const edgeCount = (m: C.RunModel, id: string): number => m.s.edges[id]?.count ?? 0;

export const isHotEdge = (m: C.RunModel, id: string): boolean => {
  const traversed = m.rec.events.slice(0, m.seq).filter((e) => e.type === "edge.traversed");
  const last = traversed.at(-1);
  return last !== undefined && traversed.some((e) => e.ts === last.ts && e.data.edgeId === id);
};

export const holdsLoopLabel = (g: C.GraphLike, edge: C.GraphEdgeLike): boolean =>
  edge.isBackEdge === true &&
  edge.loopId !== undefined &&
  g.edges.find((q) => q.isBackEdge === true && q.loopId === edge.loopId) === edge;

export const loopLines = (
  m: C.RunModel,
  loopId: string,
): { readonly n: number; readonly parts: ReadonlyArray<string> } => {
  const n = C.loopBacks(m, loopId);
  return {
    n,
    parts: [C.loopLabel(m.g, loopId), C.roundText(m, loopId), ...(n > 0 ? [`戻り${n}回`] : [])],
  };
};

/** The same words in short lines: on a phone there is little room between the steps and the lane. */
export const phoneLines = (parts: ReadonlyArray<string>): ReadonlyArray<string> =>
  parts.flatMap((part) => part.split(/ |(?<=差し戻し後)|(?=（通算)/));

export const stepOf = (m: C.RunModel, id: string) => {
  const n = m.g.nodes[id];
  const x = m.execs.findLast((y) => y.nodeId === id);
  const cast = C.castOf(m.rec);
  const roleVendor = n?.role !== undefined ? cast[n.role]?.vendor : undefined;
  const aiBase =
    n?.kind === "ai"
      ? C.vendorName(x?.binding?.vendor ?? roleVendor)
      : n?.kind === "gate"
        ? "人"
        : n?.kind === "ship"
          ? "出荷"
          : "機械";
  return {
    st: C.nodeState(m, id),
    port: x?.port,
    visits: C.visitsOf(m, id),
    name: C.nameOf(m.g, id),
    ai: aiBase + (x?.binding?.switched !== undefined ? "（交代）" : ""),
  };
};

const COVER_LABELS: Readonly<Record<string, string>> = {
  lint: "書き方",
  typecheck: "型",
  test: "試験",
  format: "整形",
};

const SEV_LABELS: Readonly<Record<string, string>> = {
  blocker: "止めるべき",
  major: "重い",
  minor: "軽い",
  note: "参考",
};

interface DetailRow {
  readonly t: string;
  readonly b?: string;
  readonly s?: string;
  readonly note?: string;
}

export const detailOf = (m: C.RunModel, nodeId: string, key?: string) => {
  const all = m.execs.filter((x) => x.nodeId === nodeId);
  const x = all.find((y) => y.key === key) ?? all.at(-1);
  const def = m.g.nodes[nodeId];
  const cast = C.castOf(m.rec);
  const role = def?.role !== undefined ? cast[def.role] : undefined;
  const b = x?.binding;
  // Before it starts, at first or in a later round, a node may already wait for its quota.
  const own = C.stepStateOf(m, x);
  const st = x === all.at(-1) ? C.nodeState(m, nodeId) : own;
  const held = st === own ? undefined : C.heldReason(m, nodeId);
  const rows: Array<DetailRow> = [];
  const vendor = b?.vendor ?? role?.vendor;

  if (def?.kind === "ai") {
    const sw = b?.switched;
    rows.push({
      t: "担当の AI",
      b: C.vendorName(vendor),
      s: b?.model ?? role?.model ?? "",
      ...(sw !== undefined
        ? {
            note: `${C.vendorName(sw.from.vendor)} が枠切れのため交代。${
              sw.resumeAt !== undefined ? `${C.hm(sw.resumeAt)} に戻る見込み` : ""
            }`,
          }
        : {}),
    });
  } else {
    rows.push({
      t: "担当",
      s:
        def?.kind === "gate"
          ? "人"
          : def?.kind === "ship"
            ? "工場（AI は使わない）"
            : "機械の検査（AI は使わない）",
    });
  }

  if (x !== undefined) {
    rows.push(
      (x.port ?? x.check) !== undefined
        ? { t: "結果", b: C.portLabel((x.port ?? x.check)!) }
        : {
            t: "結果",
            s: x.failure !== undefined || st === "stopped" ? "途中で終わった" : "まだ出ていない",
          },
      {
        t: "時間",
        s: `${C.hm(x.start)}〜${x.end !== undefined ? C.hm(x.end) : ""}（${C.formatDuration((x.end ?? m.ts) - x.start)}）`,
      },
    );
    const loopScopes = x.scope.filter((sg) => sg.kind === "loop");
    if (loopScopes.length > 0) {
      rows.push({
        t: "何周目",
        s: loopScopes.map((sg) => `${C.loopLabel(m.g, sg.node)} ${sg.iteration}周目`).join("・"),
      });
    }
    if (x.cost !== undefined && x.cost > 0) {
      rows.push({
        t: "使った量",
        s: `${(x.tokens ?? 0).toLocaleString()} トークン・$${x.cost.toFixed(2)}`,
      });
    }
    if (x.gate?.options !== undefined) {
      rows.push({
        t: "選べる答え",
        s:
          x.gate.options.map((o) => C.portLabel(o)).join("／") +
          (x.gatePort !== undefined ? `（答え：${C.portLabel(x.gatePort)}）` : ""),
      });
    }
    // A plan of checks marks its own (planMarkOf in src/do/flows.ts), which says nothing to a reader.
    const covers = x.covers?.filter((c) => !c.startsWith("do-plan:")) ?? [];
    if (covers.length > 0) {
      rows.push({
        t: "調べたこと",
        s: covers.map((c) => COVER_LABELS[c] ?? c).join("・"),
      });
    }
    if (x.actorGist !== undefined) {
      rows.push({ t: "直近の作業", s: x.actorGist });
    }
  }

  const finds =
    x?.findings && x.findings.length > 0
      ? x.findings.map((f) => ({
          b: SEV_LABELS[f.severity ?? ""] ?? f.severity ?? "",
          t: f.claim ?? "",
          s: f.evidence ?? "",
          at: f.path !== undefined ? `${f.path}:${f.lines?.from ?? ""}` : "",
        }))
      : x?.findings && x.cleared
        ? x.cleared.map((f) => ({
            b: "",
            t: f.reason ?? "",
            s: "",
            at: f.path !== undefined ? `${f.path}:${f.lines?.from ?? ""}` : "",
          }))
        : [];

  return {
    x,
    st,
    name: C.nameOf(m.g, nodeId),
    vendor,
    rows,
    finds,
    findHead:
      x?.findings !== undefined
        ? x.findings.length > 0
          ? `指摘 ${x.findings.length}件`
          : "指摘なし"
        : "",
    why: held ?? (x === undefined ? "この時点では、まだ始まっていません。" : C.reasonOf(m, x)),
    tries:
      all.length > 1
        ? all.map((y) => ({ key: y.key, n: y.n, st: C.stepStateOf(m, y), on: y === x }))
        : [],
  };
};
