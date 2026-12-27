import { isAdvancingPort } from "../../../../src/ir/ports.ts";
import { initialRunState, nodeKey, reduceRun } from "../../../../src/reducer/reduce-run.ts";
import type { RunState } from "../../../../src/reducer/types.ts";
import type { DurableEvent, Seg, StationKind } from "../../../../src/schema/types.ts";

export interface RawSseFrame {
  readonly index: number;
  readonly receivedAt: number;
  readonly id: string | null;
  readonly event: string;
  readonly seq: number | null;
  readonly type: string | null;
  readonly raw: string;
  /** Of a frame that is no record: the `seq` of the last one there was when it came. */
  readonly after?: number;
}

export interface RunListEntry {
  readonly runId: string;
  readonly title: string | null;
  readonly status: string;
  readonly lastSeq: number;
  readonly startedAt: number | null;
  readonly updatedAt: number | null;
  readonly tokens: number;
  readonly costUsd: number;
  readonly parentRunId: string | null;
}

export interface GraphNodeLike {
  readonly id: string;
  readonly kind: "ai" | "tool" | "gate" | "ship";
  readonly label: string;
  readonly station: StationKind;
  readonly role?: string;
  readonly checkId?: string;
  readonly portJsonSchemas?: Readonly<Record<string, unknown>>;
  readonly exitCodePortMap?: Readonly<Record<string, string>>;
  readonly workspace?: string;
  readonly retry?: { readonly max: number; readonly on: ReadonlyArray<string> };
}

export interface GraphEdgeLike {
  readonly id: string;
  readonly fromNodeId: string;
  readonly fromPort: string;
  readonly toNodeId: string;
  readonly isBackEdge?: boolean;
  readonly loopId?: string;
  /** The way out of a loop that has used up its rounds. */
  readonly onExhausted?: boolean;
}

interface GraphLoopLike {
  readonly id: string;
  readonly nodeIds: ReadonlyArray<string>;
  readonly backEdgeIds: ReadonlyArray<string>;
  readonly maxAuto: number;
  readonly maxHuman?: number;
  readonly maxTotal?: number;
  readonly parent?: { readonly kind: string; readonly id: string; readonly branch?: string };
}

interface GraphParLike {
  readonly id: string;
  readonly branches: ReadonlyArray<{
    readonly name: string;
    readonly nodeIds: ReadonlyArray<string>;
    readonly shadow?: boolean;
  }>;
}

export interface GraphLike {
  readonly graphDigest?: string;
  readonly entryNodeIds: ReadonlyArray<string>;
  readonly nodes: Readonly<Record<string, GraphNodeLike>>;
  readonly edges: ReadonlyArray<GraphEdgeLike>;
  readonly loops: Readonly<Record<string, GraphLoopLike>>;
  readonly pars: Readonly<Record<string, GraphParLike>>;
}

export interface RunRecord {
  readonly id: string;
  readonly name: string;
  readonly events: ReadonlyArray<DurableEvent>;
  readonly now: number;
}

export interface ExecView {
  readonly key: string;
  readonly nodeId: string;
  readonly scope: ReadonlyArray<Seg>;
  readonly n: number;
  readonly attempt: number;
  readonly queued: number;
  start: number;
  end?: number;
  /** The record it ended with. */
  ended?: number;
  port?: string;
  failure?: string;
  /** Whether an AI was really called. */
  spawned?: true;
  quota?: { readonly vendor?: string; readonly resumeAt?: number; readonly missed?: boolean };
  binding?: {
    readonly vendor?: string;
    readonly model?: string;
    readonly switched?: {
      readonly from: { readonly vendor?: string; readonly model?: string };
      readonly why?: string;
      readonly resumeAt?: number;
    };
  };
  tokens?: number;
  cost?: number;
  findings?: ReadonlyArray<{
    readonly severity?: string;
    readonly claim?: string;
    readonly evidence?: string;
    readonly path?: string;
    readonly lines?: { readonly from?: number };
  }>;
  cleared?: ReadonlyArray<{
    readonly reason?: string;
    readonly path?: string;
    readonly lines?: { readonly from?: number };
  }>;
  check?: string;
  covers?: ReadonlyArray<string>;
  gate?: { readonly options?: ReadonlyArray<string> };
  gatePort?: string;
  actorTool?: string;
  actorGist?: string;
}

export type StepVisualState =
  | "idle"
  | "running"
  | "done"
  | "no"
  | "bad"
  | "discarded"
  | "gate"
  | "wait"
  | "suspended"
  | "failed"
  | "past"
  | "cut"
  | "stopped";

export const ST: Readonly<
  Record<StepVisualState, { readonly icon: string; readonly label: string }>
> = {
  idle: { icon: "", label: "まだ" },
  running: { icon: "▶", label: "動いている" },
  done: { icon: "✓", label: "済み" },
  no: { icon: "↩", label: "差し戻した" },
  bad: { icon: "×", label: "通らなかった" },
  discarded: { icon: "×", label: "破棄した" },
  gate: { icon: "!", label: "承認待ち" },
  wait: { icon: "◷", label: "枠の戻り待ち" },
  suspended: { icon: "‖", label: "枠切れで中断" },
  failed: { icon: "×", label: "失敗" },
  past: { icon: "✓", label: "前の周で済み" },
  cut: { icon: "‖", label: "枠切れ" },
  stopped: { icon: "■", label: "取りやめ" },
};

const PORT_LABELS: Readonly<Record<string, string>> = {
  done: "完了",
  pass: "合格",
  fail: "不合格",
  inconclusive: "判定不能",
  approved: "承認",
  rejected: "差し戻し",
  approve: "承認",
  reject: "差し戻し",
  pushback: "差し戻し",
  amend: "微修正",
  shipped: "出荷済み",
  checked: "確認済み",
  ask: "人の承認を仰ぐ",
  skip: "承認不要",
  discard: "破棄",
  conflict: "衝突",
  blocked: "停止",
};

export const portLabel = (port: string): string => PORT_LABELS[port] ?? port;

/** A port the engine does not advance on. */
export const isNegativePort = (port?: string): boolean =>
  port !== undefined && !isAdvancingPort(port);

/** A port that is no success: the engine ends a run on `discard` as on any that advances. */
export const isUnsuccessful = (port?: string): boolean =>
  port === "discard" || isNegativePort(port);

/**
 * The way out of a loop that has used up its rounds: the edge the graph marks. Only a graph that
 * marks none is guessed at, by a failure that goes forward although the same port also leads back.
 */
export const isOverLimit = (g: GraphLike, edge: GraphEdgeLike): boolean => {
  if (g.edges.some((e) => e.onExhausted !== undefined)) return edge.onExhausted === true;
  return (
    edge.isBackEdge !== true &&
    isNegativePort(edge.fromPort) &&
    g.edges.some(
      (e) =>
        e.isBackEdge === true && e.fromNodeId === edge.fromNodeId && e.fromPort === edge.fromPort,
    )
  );
};

const VENDOR_NAMES: Readonly<Record<string, string>> = {
  anthropic: "Claude",
  openai: "Codex",
  google: "Gemini",
  cognition: "Devin",
};

export const vendorName = (vendor?: string): string => VENDOR_NAMES[vendor ?? ""] ?? vendor ?? "";

const TERMINAL_EVENT = /^run\.(completed|failed|cancelled)$/;

export const isTerminalEvents = (events: ReadonlyArray<DurableEvent>): boolean => {
  const last = events.at(-1);
  return last !== undefined && TERMINAL_EVENT.test(last.type);
};

export const makeRunRecord = (
  id: string,
  title: string | null,
  events: ReadonlyArray<DurableEvent>,
): RunRecord => {
  const first = events[0];
  const last = events.at(-1);
  const createdTitle =
    first?.type === "run.created" &&
    typeof first.data.title === "string" &&
    first.data.title.trim() !== ""
      ? first.data.title.trim()
      : null;
  const fallback = first ? `${hm(first.ts)} ${id}` : id;
  const name = title ?? createdTitle ?? fallback;
  const now =
    last === undefined
      ? Date.now()
      : isTerminalEvents(events)
        ? last.ts
        : Math.max(Date.now(), last.ts);
  return { id, name, events, now };
};

const stateCache = new WeakMap<ReadonlyArray<DurableEvent>, ReadonlyArray<RunState>>();

/** Computes exact `reduceRun` state at `seq` (1-indexed event count), cached per immutable event array. */
export const stateAt = (rec: RunRecord, seq: number): RunState => {
  let states = stateCache.get(rec.events);
  if (states === undefined) {
    const built: Array<RunState> = [initialRunState(rec.id)];
    for (const ev of rec.events) {
      built.push(reduceRun(built.at(-1)!, ev));
    }
    states = built;
    stateCache.set(rec.events, states);
  }
  const clamped = Math.max(0, Math.min(seq, rec.events.length));
  return states[clamped]!;
};

const graphOf = (rec: RunRecord): GraphLike => {
  const first = rec.events[0];
  if (
    first?.type === "run.created" &&
    first.data.graph !== null &&
    typeof first.data.graph === "object"
  ) {
    return first.data.graph as GraphLike;
  }
  return { entryNodeIds: [], nodes: {}, edges: [], loops: {}, pars: {} };
};

export const castOf = (
  rec: RunRecord,
): Readonly<Record<string, { readonly vendor?: string; readonly model?: string }>> => {
  const first = rec.events[0];
  if (
    first?.type === "run.created" &&
    first.data.cast !== null &&
    typeof first.data.cast === "object"
  ) {
    return first.data.cast as Readonly<
      Record<string, { readonly vendor?: string; readonly model?: string }>
    >;
  }
  return {};
};

const execsAt = (rec: RunRecord, seq: number): ReadonlyArray<ExecView> => {
  const list: Array<ExecView> = [];
  const lastByKey: Record<string, ExecView> = {};
  const countByNode: Record<string, number> = {};
  for (const e of rec.events) {
    if (e.seq > seq) break;
    if (!e.nodeId) continue;
    const k = nodeKey(e.scope, e.nodeId);
    const d = e.data as Record<string, unknown>;
    if (e.type === "node.queued") {
      countByNode[e.nodeId] = (countByNode[e.nodeId] ?? 0) + 1;
      const entry: ExecView = {
        key: `${e.nodeId}#${countByNode[e.nodeId]}`,
        nodeId: e.nodeId,
        scope: e.scope,
        n: countByNode[e.nodeId]!,
        attempt: e.attempt ?? 1,
        queued: e.seq,
        start: e.ts,
      };
      list.push(entry);
      lastByKey[k] = entry;
      continue;
    }
    const x = lastByKey[k];
    if (x === undefined) continue;
    if (e.type === "node.started") {
      x.start = e.ts;
      x.binding = d.binding as ExecView["binding"];
    } else if (e.type === "actor.spawned") {
      x.spawned = true;
    } else if (e.type === "actor.activity") {
      if (typeof d.toolKind === "string") x.actorTool = d.toolKind;
      if (typeof d.gist80 === "string") x.actorGist = d.gist80;
    } else if (e.type === "exec.sealing") {
      const output = d.output as Record<string, unknown> | undefined;
      if (Array.isArray(output?.findings)) x.findings = output.findings as ExecView["findings"];
      if (Array.isArray(output?.cleared)) x.cleared = output.cleared as ExecView["cleared"];
    } else if (e.type === "node.completed") {
      x.end = e.ts;
      x.ended = e.seq;
      x.port = typeof d.port === "string" ? d.port : undefined;
    } else if (e.type === "node.failed") {
      x.end = e.ts;
      x.ended = e.seq;
      x.failure = typeof d.failure === "string" ? d.failure : undefined;
      x.quota = d.quota as ExecView["quota"];
    } else if (e.type === "check.finished") {
      x.check = typeof d.status === "string" ? d.status : undefined;
      if (Array.isArray(d.covers)) x.covers = d.covers as ReadonlyArray<string>;
    } else if (e.type === "usage.reported") {
      x.tokens = typeof d.tokens === "number" ? d.tokens : undefined;
      x.cost = typeof d.costUsd === "number" ? d.costUsd : undefined;
    } else if (e.type === "gate.opened") {
      x.gate = d as ExecView["gate"];
    } else if (e.type === "gate.resolved") {
      x.gatePort = typeof d.port === "string" ? d.port : undefined;
    }
  }
  return list;
};

export interface RunModel {
  readonly rec: RunRecord;
  readonly seq: number;
  readonly s: RunState;
  readonly ts: number;
  readonly execs: ReadonlyArray<ExecView>;
  readonly live: boolean;
  readonly g: GraphLike;
}

export const modelAt = (rec: RunRecord, seq: number): RunModel => {
  const clamped = Math.max(1, Math.min(seq, rec.events.length));
  const live = clamped === rec.events.length;
  return {
    rec,
    seq: clamped,
    s: stateAt(rec, clamped),
    ts: live ? rec.now : rec.events[clamped - 1]!.ts,
    execs: execsAt(rec, clamped),
    live,
    g: graphOf(rec),
  };
};

const heldFor = (m: RunModel, x: ExecView) =>
  m.s.held?.parts.find((p) => nodeKey(p.scope, p.nodeId) === nodeKey(x.scope, x.nodeId));

const isLatest = (m: RunModel, x: ExecView): boolean =>
  m.execs.findLast((y) => y.nodeId === x.nodeId) === x;

const isOver = (m: RunModel): boolean =>
  m.s.status === "completed" || m.s.status === "failed" || m.s.status === "cancelled";

/** Whether `scope` is `inner` itself or a scope around it. */
const isAround = (scope: ReadonlyArray<Seg>, inner: ReadonlyArray<Seg>): boolean =>
  scope.length <= inner.length && nodeKey(inner.slice(0, scope.length), "") === nodeKey(scope, "");

/** Whether `y` does over again what `x` did: another try, or a later round of a loop around it. */
const redoes = (y: ExecView, x: ExecView): boolean => {
  if (y.nodeId !== x.nodeId) return false;
  const i = y.scope.findIndex((_, at) => !isAround(y.scope.slice(0, at + 1), x.scope));
  const [a, b] = [y.scope[i], x.scope[i]];
  return i === -1 || (a?.kind === "loop" && b?.kind === "loop" && a.node === b.node);
};

/** The edge this execution's result has taken so far, and its record. */
const edgeTaken = (
  m: RunModel,
  x: ExecView,
): { readonly edge: GraphEdgeLike; readonly record: DurableEvent } | undefined => {
  const { ended } = x;
  if (ended === undefined || x.port === undefined) return undefined;
  const until = m.execs.find((y) => y.queued > ended && redoes(y, x))?.queued ?? m.seq + 1;
  for (const e of m.rec.events.slice(ended, until - 1)) {
    if (e.type !== "edge.traversed" || !isAround(e.scope, x.scope)) continue;
    const edge = m.g.edges.find((q) => q.id === e.data.edgeId);
    if (edge?.fromNodeId === x.nodeId && edge.fromPort === x.port) return { edge, record: e };
  }
  return undefined;
};

/** The way back that this execution's result has led to, by an edge or by the round after it. */
const wayBack = (m: RunModel, x: ExecView): GraphEdgeLike | undefined => {
  const taken = edgeTaken(m, x);
  if (taken !== undefined) return taken.edge.isBackEdge === true ? taken.edge : undefined;
  // Of parallel parts that send the work back together, only one has its edge recorded.
  return m.g.edges.find((e) => {
    if (e.isBackEdge !== true || e.fromNodeId !== x.nodeId || e.fromPort !== x.port) return false;
    const at = x.scope.findIndex((sg) => sg.kind === "loop" && sg.node === e.loopId);
    const seg = x.scope[at];
    if (seg?.kind !== "loop") return false;
    const loop = m.s.loops[nodeKey(x.scope.slice(0, at), seg.node)];
    return loop !== undefined && loop.iteration > seg.iteration;
  });
};

/** The round `loop` is in, counted anew each time a person sends the work back, as the engine does. */
const autoRound = (rec: RunRecord, seq: number, loop: RunState["loops"][string]): number => {
  const key = nodeKey(loop.scope, loop.node);
  const since = rec.events.slice(0, seq).flatMap((e) => {
    const seg = e.type === "loop.iteration.started" ? e.scope.at(-1) : undefined;
    return seg?.kind === "loop" &&
      seg.humanRound === loop.humanRound &&
      nodeKey(e.scope.slice(0, -1), seg.node) === key
      ? [seg.iteration]
      : [];
  });
  return loop.iteration - Math.min(loop.iteration, ...since) + 1;
};

/** Why a loop was left without passing; `open`: the record does not tell. */
type WayOut = "limit" | "standstill" | "open";

/**
 * Why the way out was taken that `ev` records; `undefined` if it records none. The engine takes it
 * in a round that is the last allowed, or when mending changes nothing any more (`evalLoop` in
 * `decide`): so where a round was left, it was the latter.
 */
export const wayOutBy = (m: RunModel, ev: DurableEvent): WayOut | undefined => {
  if (ev.type !== "edge.traversed") return undefined;
  const edge = m.g.edges.find((e) => e.id === ev.data.edgeId);
  if (edge === undefined || !isOverLimit(m.g, edge)) return undefined;
  // An edge without the mark names no loop: that is the one the way back beside it is of.
  const loopId =
    edge.loopId ??
    m.g.edges.find(
      (e) =>
        e.isBackEdge === true && e.fromNodeId === edge.fromNodeId && e.fromPort === edge.fromPort,
    )?.loopId;
  const def = m.g.loops[loopId ?? ""];
  const loop = stateAt(m.rec, ev.seq).loops[nodeKey(ev.scope, loopId ?? "")];
  if (def === undefined || loop === undefined) return "open";
  const byPerson = m.g.nodes[edge.fromNodeId]?.kind === "gate";
  const isLast = byPerson
    ? loop.humanRound >= (def.maxHuman ?? Infinity)
    : autoRound(m.rec, ev.seq, loop) >= def.maxAuto;
  if (isLast || loop.iteration >= (def.maxTotal ?? Infinity)) return "limit";
  return byPerson || edge.onExhausted !== true ? "open" : "standstill";
};

const wentOut = (m: RunModel, x: ExecView): WayOut | undefined => {
  const taken = edgeTaken(m, x);
  return taken === undefined ? undefined : wayOutBy(m, taken.record);
};

export const stepStateOf = (m: RunModel, x?: ExecView): StepVisualState => {
  if (x === undefined) return "idle";
  if (x.failure === "cancelled") return "stopped";
  if (x.failure !== undefined) {
    const h = isLatest(m, x) ? heldFor(m, x) : undefined;
    if (h !== undefined) return m.s.held?.mode === "suspended" ? "suspended" : "wait";
    return x.quota !== undefined ? "cut" : "failed";
  }
  const v = m.s.nodes[nodeKey(x.scope, x.nodeId)];
  if (x.end === undefined) {
    if (isNegativePort(x.check)) return "bad";
    if (isOver(m)) return "stopped";
    const openGate = Object.values(m.s.gates).some(
      (g) => g.status === "open" && g.nodeId === x.nodeId,
    );
    return openGate ? "gate" : "running";
  }
  if (x.port === "discard") return "discarded";
  if (isNegativePort(x.port)) {
    // A person's word sends the work back; what a check or a review said may lead elsewhere.
    const decided = m.g.nodes[x.nodeId]?.kind === "gate" && wentOut(m, x) === undefined;
    return decided || wayBack(m, x) !== undefined ? "no" : "bad";
  }
  return v?.status === "superseded" ? "past" : "done";
};

/** What a node waits for before it could start: `run.held` names it until it is queued. */
const heldNode = (m: RunModel, id: string) => m.s.held?.parts.find((p) => p.nodeId === id);

export const nodeState = (m: RunModel, id: string): StepVisualState => {
  const st = stepStateOf(
    m,
    m.execs.findLast((x) => x.nodeId === id),
  );
  if (st === "running" || st === "gate" || heldNode(m, id) === undefined) return st;
  return m.s.held?.mode === "suspended" ? "suspended" : "wait";
};

/** An AI step the factory passed by itself, because there was nothing to ask an AI about. */
export const isPassedThrough = (m: RunModel, x: ExecView): boolean =>
  m.g.nodes[x.nodeId]?.kind === "ai" &&
  x.port !== undefined &&
  x.binding === undefined &&
  x.spawned !== true;

/** Whether the engine tries this failed execution again by itself (its rule in `decide`). */
export const willRetry = (m: RunModel, x: ExecView): boolean => {
  const retry = m.g.nodes[x.nodeId]?.retry;
  return (
    x.failure !== undefined && retry?.on.includes(x.failure) === true && x.attempt <= retry.max
  );
};

/** The run came to its end because a person threw the result away. */
const endedByDiscard = (m: RunModel): boolean =>
  m.s.status === "completed" && m.execs.at(-1)?.port === "discard";

/**
 * The checks that did not pass, of a run that is nothing but checks: it goes through them all and
 * is complete whatever they say, so only they tell how it came out.
 */
export const failedChecks = (m: RunModel): ReadonlyArray<string> => {
  const nodes = Object.values(m.g.nodes);
  if (m.s.status !== "completed" || !isChecksOnly(m.g)) return [];
  return nodes
    .filter((n) => {
      const last = m.execs.findLast((x) => x.nodeId === n.id);
      return last !== undefined && (last.port === undefined || isNegativePort(last.port));
    })
    .map((n) => nameOf(m.g, n.id));
};

/** The run made a PR, or handed one over: only `ship.completed` says so. */
export const isShipped = (m: RunModel): boolean =>
  m.rec.events
    .slice(0, m.seq)
    .some((e) => e.type === "ship.completed" && e.data.port === "shipped");

/**
 * Whether the record tells of a change: the last tree written is another than the one the run
 * began on. A shadow's writes are none of the run's, nor is a copy that stays in its branch.
 */
export const hasChange = (m: RunModel): boolean => {
  const [first] = m.rec.events;
  const last = m.rec.events
    .slice(0, m.seq)
    .findLast(
      (e) =>
        e.type === "exec.sealed" &&
        e.data.treeSha !== undefined &&
        m.g.nodes[e.nodeId ?? ""]?.workspace === "write_exclusive" &&
        !e.scope.some((sg) => sg.kind === "par" && sg.shadow === true),
    );
  return (
    first?.type === "run.created" &&
    last?.type === "exec.sealed" &&
    last.data.treeSha !== first.data.env.baseTreeSha
  );
};

/** Whether there is nothing in the run but checks. */
export const isChecksOnly = (g: GraphLike): boolean => {
  const nodes = Object.values(g.nodes);
  return nodes.length > 0 && nodes.every((n) => n.kind === "tool");
};

/** The run came to its end, and nothing in the record speaks against it. */
export const isCleared = (m: RunModel): boolean =>
  m.s.status === "completed" && !endedByDiscard(m) && failedChecks(m).length === 0;

export const visitsOf = (m: RunModel, id: string): number =>
  m.execs.filter((x) => x.nodeId === id).length;

export const hm = (ts: number): string => {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
};

export const hms = (ts: number): string => {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
};

const MIN = 60_000;

export const formatDuration = (ms: number): string => {
  const clamped = Math.max(0, ms);
  if (clamped < MIN) return `${Math.round(clamped / 1000)}秒`;
  const mins = Math.round(clamped / MIN);
  if (mins >= 60) return `${Math.floor(mins / 60)}時間${mins % 60}分`;
  return clamped % MIN !== 0 && mins < 10 ? `${(clamped / MIN).toFixed(1)}分` : `${mins}分`;
};

/** The loop as it runs now: within the current round of every loop around it. */
const currentLoop = (m: RunModel, loopId: string) =>
  Object.values(m.s.loops).findLast(
    (l) =>
      l.node === loopId &&
      l.scope.every(
        (sg, i) =>
          sg.kind !== "loop" ||
          m.s.loops[nodeKey(l.scope.slice(0, i), sg.node)]?.iteration === sg.iteration,
      ),
  );

const FRIENDLY_LOOP_NAMES: Readonly<Record<string, string>> = {
  dev_loop: "検査のやり直し",
  review_loop: "審査のやり直し",
  human_loop: "人からの差し戻し",
  fix_loop: "修正のやり直し",
};

/** Derives a human-readable label for ANY loop in GraphIR without hardcoding pipeline names. */
export const loopLabel = (g: GraphLike, loopId: string): string => {
  if (FRIENDLY_LOOP_NAMES[loopId] !== undefined) return FRIENDLY_LOOP_NAMES[loopId]!;
  const def = g.loops[loopId];
  if (def !== undefined && def.nodeIds.length > 0) {
    const first = nameOf(g, def.nodeIds[0]!);
    return `${first} ループ`;
  }
  return loopId;
};

export const roundText = (m: RunModel, loopId: string): string => {
  const max = m.g.loops[loopId]?.maxAuto ?? 0;
  const loop = currentLoop(m, loopId);
  if (loop === undefined) return `上限${max}周`;
  if (loop.humanRound === 0) return `${loop.iteration}周目／上限${max}`;
  const round = autoRound(m.rec, m.seq, loop);
  return `人の差し戻し後${round}周目／上限${max}（通算${loop.iteration}周目）`;
};

export const loopBacks = (m: RunModel, loopId: string): number => {
  const def = m.g.loops[loopId];
  if (def === undefined) return 0;
  return def.backEdgeIds.reduce((sum, edgeId) => sum + (m.s.edges[edgeId]?.count ?? 0), 0);
};

export const nameOf = (g: GraphLike, id: string): string =>
  (g.nodes[id]?.label ?? id)
    .replace(/^review_(.)$/, (_m, c: string) => `審査 ${c.toUpperCase()}`)
    .replace(/^(?:last|judge)_verify_(\d+)$/, "指摘の裏取り $1");

/** Why the run came to the confirmation it is at, by the latest way out up to `seq`. */
export const lastWayOut = (m: RunModel, seq = m.seq): WayOut | undefined => {
  for (const ev of m.rec.events.slice(0, seq).toReversed()) {
    const way = wayOutBy(m, ev);
    if (way !== undefined) return way;
  }
  return undefined;
};

/** The execution the run failed at: what `run.failed` names, or else the last one that broke. */
const failedAt = (m: RunModel): ExecView | undefined => {
  if (m.s.status !== "failed") return undefined;
  const end = m.rec.events.slice(0, m.seq).findLast((e) => e.type === "run.failed");
  const cause = end?.type === "run.failed" ? end.data.cause : undefined;
  if (cause !== undefined) {
    const key = nodeKey(cause.scope, cause.nodeId);
    return m.execs.findLast((x) => nodeKey(x.scope, x.nodeId) === key);
  }
  const broken = m.execs.findLast((x) => x.failure !== undefined && x.failure !== "cancelled");
  return broken ?? m.execs.at(-1);
};

const OUT_BECAUSE: Readonly<Record<WayOut, string>> = {
  limit: "やり直しの上限に達したので、確認へ進みました。",
  standstill: "やり直しても同じ問題が続いたので、確認へ進みました。",
  open: "確認へ進みました。",
};

/** Why the work did not go on from here, and where it went, as far as the record says. */
const refusalOf = (m: RunModel, x: ExecView): string | undefined => {
  const back = wayBack(m, x);
  const to = back === undefined ? undefined : nameOf(m.g, back.toNodeId);
  const way = wentOut(m, x);
  const out = way === undefined ? "" : OUT_BECAUSE[way];
  if (x.port === "fail" || (x.port === undefined && x.check === "fail")) {
    return to === undefined
      ? `機械の検査に通りませんでした。${out}`
      : `機械の検査に通らず、${to}へ差し戻しました。`;
  }
  if (x.port === "amend") {
    return to === undefined
      ? `人が微修正を選びました。${out}`
      : `微修正のため、${to}へ戻しました。`;
  }
  if (x.port !== "rejected" && x.port !== "pushback") return undefined;
  const claim = x.findings?.[0]?.claim;
  if (claim) return `「${claim}」${out}`;
  if (to !== undefined) return "差し戻しました。";
  return x.port === "pushback"
    ? `人が差し戻しを選びました。${out}`
    : `審査に通りませんでした。${out}`;
};

/** Why a node that never started waits. */
export const heldReason = (m: RunModel, id: string): string | undefined => {
  const part = heldNode(m, id);
  if (part === undefined) return undefined;
  const name = vendorName(part.vendor);
  const spent =
    part.why === "reserve"
      ? `${name} の枠が、残しておく分まで減りました。`
      : `${name} の枠を使い切りました。`;
  const back = part.resumeAt !== undefined ? `枠は ${hm(part.resumeAt)} に戻る見込みです。` : "";
  return m.s.held?.mode === "suspended"
    ? `${spent}始める前に中断しています。${back}`
    : `${spent}${back}戻ると自動で始まります。`;
};

export const reasonOf = (m: RunModel, x: ExecView): string | undefined => {
  const st = stepStateOf(m, x);
  if (st === "stopped") {
    return isOver(m)
      ? "実行が終わったので、途中で取りやめました。"
      : "ほかの工程の結果が決まったので、途中で取りやめました。";
  }
  if (st === "suspended") {
    const back =
      x.quota?.resumeAt !== undefined ? `枠は ${hm(x.quota.resumeAt)} に戻る見込みです。` : "";
    return `${vendorName(x.quota?.vendor)} の枠を使い切りました。代わりの AI が決まっていないため中断しています。${back}`;
  }
  if (st === "wait") {
    const back =
      x.quota?.resumeAt !== undefined
        ? `${hm(x.quota.resumeAt)} に戻る見込みなので`
        : "枠が戻るまで";
    return `${vendorName(x.quota?.vendor)} の枠を使い切りました。${back}待っています。戻ると自動で続きます。`;
  }
  if (x.quota !== undefined)
    return `${vendorName(x.quota.vendor)} の枠を使い切って、この回は途中で終わりました。`;
  if (st === "gate") return "人の承認を待っています。答えるまで先へ進みません。";
  if (x === failedAt(m)) return "この後で実行が失敗しました。";
  if (x.port === "discard") return "人が破棄を選びました。この結果は使われません。";
  return refusalOf(m, x);
};

export const runStatusSummary = (
  m: RunModel,
): { readonly st: StepVisualState; readonly text: string } => {
  const names = (pred: (x: ExecView) => boolean) =>
    [...new Set(m.execs.filter(pred).map((x) => nameOf(m.g, x.nodeId)))]
      .sort((a, b) => a.localeCompare(b, "ja"))
      .join("・");
  if (endedByDiscard(m)) return { st: "failed", text: "破棄で終了しました" };
  const unpassed = failedChecks(m);
  if (unpassed.length > 0) {
    return { st: "failed", text: `通らなかった検査：${unpassed.join("・")}` };
  }
  if (m.s.status === "completed") return { st: "done", text: "完了しました" };
  if (m.s.status === "failed") return { st: "failed", text: "失敗しました" };
  if (m.s.status === "cancelled") return { st: "failed", text: "中止されました" };
  // Named by what the run says it waits for: a part may be held before it ever starts.
  const more = m.s.held?.more === undefined ? "" : ` ほか${m.s.held.more}件`;
  const held = [...new Set(m.s.held?.parts.map((p) => nameOf(m.g, p.nodeId)))]
    .sort((a, b) => a.localeCompare(b, "ja"))
    .join("・");
  if (m.s.held?.mode === "suspended") {
    return { st: "suspended", text: `枠切れで中断：${held}${more}` };
  }
  const gate = names((x) => stepStateOf(m, x) === "gate");
  if (gate) return { st: "gate", text: `承認待ち：${gate}` };
  const running = names((x) => stepStateOf(m, x) === "running");
  if (running) return { st: "running", text: `${running} が動いています` };
  if (m.s.held !== undefined) {
    return { st: "wait", text: `${held}${more} が枠の戻りを待っています` };
  }
  return { st: "running", text: "次の工程へ進むところ" };
};

interface TimelineMark {
  readonly seq: number;
  readonly st: StepVisualState;
  readonly text: string;
}

export const marksOf = (rec: RunRecord): ReadonlyArray<TimelineMark> => {
  const m = modelAt(rec, rec.events.length);
  const { g } = m;
  const raw: Array<TimelineMark> = [];
  let lastPort: string | undefined;
  for (const e of rec.events) {
    if (e.type === "node.completed") lastPort = e.data.port;
    const at = `${hm(e.ts)} ${e.nodeId ? nameOf(g, e.nodeId) : ""}`.trim();
    if (e.type === "node.failed") {
      raw.push({ seq: e.seq, st: "suspended", text: `${at} 失敗/枠切れ` });
    } else if (e.type === "node.completed" && isNegativePort(e.data.port)) {
      const st = stepStateOf(
        m,
        m.execs.find((x) => x.ended === e.seq),
      );
      raw.push({
        seq: e.seq,
        st: st === "no" ? "no" : "bad",
        text: `${at} ${portLabel(e.data.port)}`,
      });
    } else if (e.type === "gate.opened") {
      raw.push({ seq: e.seq, st: "gate", text: `${at} 承認待ち` });
    } else if (e.type === "run.failed") {
      raw.push({ seq: e.seq, st: "failed", text: `${at} 失敗` });
    } else if (e.type === "run.cancelled") {
      raw.push({ seq: e.seq, st: "stopped", text: `${at} 中止` });
    } else if (e.type === "run.completed") {
      const discarded = lastPort === "discard";
      const unpassed = failedChecks(modelAt(rec, e.seq)).length > 0;
      raw.push({
        seq: e.seq,
        st: discarded || unpassed ? "failed" : "done",
        text: `${at} ${discarded ? "破棄で終了" : unpassed ? "通らなかった検査あり" : "完了"}`,
      });
    }
  }
  return raw.filter((k, i, a) => a[i + 1] === undefined || a[i + 1]!.seq - k.seq > 2);
};

export const stopsOf = (rec: RunRecord): ReadonlyArray<number> => {
  const out: Array<number> = [];
  for (let i = 0; i < rec.events.length; i += 1) {
    const cur = rec.events[i]!;
    const next = rec.events[i + 1];
    if (next === undefined || next.ts !== cur.ts) out.push(cur.seq);
  }
  return out.length > 0 ? out : rec.events.length > 0 ? [rec.events.length] : [];
};

/** Only auto-switch to a newly arrived run when the viewer is idle at the end of a finished run. */
export const shouldAutoSwitchRun = (input: {
  readonly sawNew: boolean;
  readonly playing: boolean;
  readonly atLive: boolean;
  readonly hasSelection: boolean;
  /** The run shown is the one that `?run=` names. */
  readonly pinned: boolean;
  readonly current: RunRecord | undefined;
}): boolean =>
  input.sawNew &&
  !input.playing &&
  input.atLive &&
  !input.hasSelection &&
  !input.pinned &&
  input.current !== undefined &&
  isTerminalEvents(input.current.events);

/** Picks which run to open first from the list: only the one `?run=` names, if it names one. */
export const pickInitialRun = (
  runs: ReadonlyArray<RunListEntry>,
  requested: string | null,
): RunListEntry | undefined => {
  const wanted = requested?.trim() ?? "";
  if (wanted !== "") return runs.find((r) => r.runId === wanted);
  return runs[0];
};

/**
 * The run to open first. The list has only the latest runs, so one that `?run=` names and the list
 * does not is asked for by its id; `undefined` is to wait for it.
 */
export const findInitialRun = async (
  runs: ReadonlyArray<RunListEntry>,
  requested: string | null,
  has: (runId: string) => Promise<boolean>,
): Promise<Pick<RunListEntry, "runId" | "title"> | undefined> => {
  const listed = pickInitialRun(runs, requested);
  const wanted = requested?.trim() ?? "";
  if (listed !== undefined || wanted === "") return listed;
  return (await has(wanted)) ? { runId: wanted, title: null } : undefined;
};
