// fallow-ignore-file unused-file -- the tla checker loads it by path (scripts/check-models.ts)
/*
 * Several parts of one run under way at once (docs/design/m4-parallel.md). Unlike the other
 * models this one runs the real `decide` and the real fold: the actions only carry its moves
 * out in every order, as the driver of M4-1b-2 will, and the store's guards are written here.
 *
 * Pipeline: seq(par({ a: ai, b: ai, sh: shadow(ai) }, any), gate), or the par alone, so that
 * the main line ends beside the shadow (gated false). One crash at any step, or one cut of `a`
 * by its quota, after which the run may be suspended and resumed; never both, to keep the states
 * few: m4-quota.tla.ts has the two together. The branches are alike, so one is cut for both.
 *
 * To keep the states few, execIds are the node's own (decide's numbering has a test of its
 * own), a seal names no tree (nothing here writes) and seq starts again at every append.
 *
 * RULES switches each rule off for the counterexamples in scripts/check-models.ts; each must
 * stay true here.
 */
import { decide, type Decision } from "../src/engine/decide.ts";
import { regionIndex } from "../src/engine/region.ts";
import { type EngineState, foldEngine, initialEngineState } from "../src/engine/trail.ts";

const RULES = {
  /** §3-5 rule 5: a decided join cancels what still runs in it, in the append that records it. */
  cancelWithJoin: true,
  /** Rule (v): the store takes nothing more from an attempt that ended. */
  refuseLate: true,
  /** D7: a Gate opens only once nothing runs. */
  gateBarrier: true,
  /** §4-4: after a crash a part found running is ended or taken up, never started again. */
  resumeFromLog: true,
  /** m4-quota-switch.md §2: an AI its quota cut is tried again as another attempt. */
  cutTriesAnew: true,
  /** No rule: false leaves the Gate out, and the properties must hold all the same. */
  gated: true,
};

const ai = (id: string) => ({
  kind: "ai",
  id,
  label: id,
  station: "forge",
  role: "@a",
  workspace: "readonly",
  portJsonSchemas: { done: {} },
  timeoutMs: 1,
});
const gate = {
  kind: "gate",
  id: "g",
  label: "g",
  station: "control_tower",
  portJsonSchemas: { approve: {} },
};
const edge = (from: string, port: string, to: string) => ({
  id: `${from}-${to}`,
  fromNodeId: from,
  fromPort: port,
  toNodeId: to,
  isBackEdge: false,
});
const branch = (id: string, shadow: boolean) => ({
  name: id,
  entryNodeIds: [id],
  exitNodeIds: shadow ? [] : [id],
  nodeIds: [id],
  shadow,
});
const ir: any = {
  v: 1,
  entryNodeIds: ["a", "b", "s"],
  nodes: { a: ai("a"), b: ai("b"), s: ai("s"), ...(RULES.gated ? { g: gate } : {}) },
  edges: RULES.gated ? [edge("a", "done", "g"), edge("b", "done", "g")] : [],
  loops: {},
  maps: {},
  pars: {
    P: {
      id: "P",
      join: "any",
      entryNodeIds: ["a", "b", "s"],
      branches: [branch("a", false), branch("b", false), branch("s", true)],
    },
  },
};
const plan: any = {
  ir,
  index: regionIndex(ir),
  policyDigest: "p",
  env: { baseTreeSha: "base", toolchainDigest: "t", depsDigest: "d" },
  checkSpecDigests: {},
};

const draft = (state: EngineState, d: any): any => ({
  v: 1,
  runId: "r",
  seq: state.run.asOfSeq + 1,
  gseq: state.run.asOfSeq + 1,
  id: "e",
  ts: 0,
  data: {},
  ...d,
});
/** Folds the drafts, then forgets what decide does not read here: seq, and the order nodes came in. */
const fold = (state: EngineState, drafts: ReadonlyArray<any>): EngineState => {
  const next = drafts.reduce((s: EngineState, d: any) => foldEngine(s, draft(s, d)), state);
  const nodes: any = {};
  for (const id of ["a", "b", "s", "g"]) {
    for (const [key, view] of Object.entries(next.run.nodes)) {
      if (view.nodeId === id) nodes[key] = view;
    }
  }
  return { ...next, run: { ...next.run, asOfSeq: 0, nodes } };
};

let state: EngineState = fold(initialEngineState("r"), [
  {
    type: "run.created",
    scope: [],
    data: { quota: { switchAfterMs: 0, waitUpToMs: 0, onMissing: "suspend" } },
  },
  { type: "run.started", scope: [] },
]);
type Part = "a" | "b" | "s";
/** The parts this process has under way, and whether it died once. */
let mine: Record<Part, boolean> = { a: false, b: false, s: false };
let crashed = false;
/** How often each attempt of each part was started: 2 means once too many. */
let starts: Record<Part, 0 | 1 | 2> = { a: 0, b: 0, s: 0 };
/** A Gate opened over a part under way; a cancelled part came back; the store refused decide. */
let cutOnce = false;
let gateOver = false;
let revived = false;
let refused = false;

const viewOf = (id: string): any => Object.values(state.run.nodes).find((n) => n.nodeId === id);
const underWay = () =>
  Object.values(state.run.nodes).some((n) => n.status === "running" || n.status === "sealing");

/** The driver carries out any one of decide's moves. */
export const move = (i: 0 | 1 | 2) => {
  const d = decide(plan, state)[i] as Decision | undefined;
  if (d === undefined || d._tag === "Await") return;
  if (d._tag === "Emit") {
    const all = d.drafts as ReadonlyArray<any>;
    const drafts = RULES.cancelWithJoin ? all : all.filter((x) => x.type !== "node.failed");
    for (const x of drafts) {
      if (x.type !== "node.failed") continue;
      if (viewOf(x.nodeId).status !== "running") refused = true;
      mine = { ...mine, [x.nodeId]: false };
    }
    state = fold(state, drafts);
    return;
  }
  if (d._tag === "StartAi") {
    const id = d.at.nodeId as Part;
    const attempt = RULES.cutTriesAnew ? d.attempt : 1;
    const at = { ...d.at, execId: attempt === 1 ? id : `${id}2`, attempt };
    starts = { ...starts, [id]: starts[id] === 0 ? 1 : 2 };
    mine = { ...mine, [id]: true };
    state = fold(state, [
      { type: "node.queued", ...at },
      { type: "node.started", ...at },
    ]);
    return;
  }
  if (d._tag === "OpenGate") {
    gateOver = gateOver || underWay();
    state = fold(state, [
      { type: "node.queued", ...d.at },
      { type: "node.started", ...d.at },
      { type: "gate.opened", ...d.at, data: { gateId: "g1", options: ["approve"] } },
    ]);
    return;
  }
  if (d._tag !== "Resume") return;
  const id = d.at.nodeId as Part;
  if (mine[id]) return;
  if (d.phase === "aiSealing") {
    mine = { ...mine, [id]: true };
  } else if (RULES.resumeFromLog) {
    state = fold(state, [
      { type: "node.failed", ...d.at, execId: d.execId, data: { failure: "lease_lost" } },
    ]);
  } else {
    starts = { ...starts, [id]: 2 };
    mine = { ...mine, [id]: true };
  }
};

/** Without the barrier the driver opens the Gate as soon as the join is in. */
export const openEarly = () => {
  if (RULES.gateBarrier || state.run.status !== "running") return;
  if (state.trail.joined[JSON.stringify([[], "P"])] === undefined || viewOf("g") !== undefined)
    return;
  gateOver = gateOver || underWay();
};

/** The broker takes a submission, even one of a part cancelled meanwhile (it comes late). */
export const submit = (id: Part) => {
  const v = viewOf(id);
  if (v === undefined || state.run.status !== "running") return;
  const late = v.status === "failed" && v.failure === "cancelled";
  if (!(v.status === "running" || (late && !RULES.refuseLate))) return;
  revived = revived || late;
  state = fold(state, [
    { type: "exec.sealing", scope: v.scope, nodeId: id, execId: v.execId, data: { port: "done" } },
  ]);
};

/** The driver seals a submission of a part it has under way. */
export const seal = (id: Part) => {
  const v = viewOf(id);
  if (v?.status !== "sealing" || !mine[id] || state.run.status !== "running") return;
  mine = { ...mine, [id]: false };
  const at = { scope: v.scope, nodeId: id, execId: v.execId };
  state = fold(state, [
    { type: "exec.sealed", ...at, data: {} },
    { type: "node.completed", ...at, data: { port: "done" } },
  ]);
};

/** A main part ends without a submission; the shadow does so only after a crash. */
export const fail = (id: "a" | "b") => {
  const v = viewOf(id);
  if (v?.status !== "running" || !mine[id] || state.run.status !== "running") return;
  mine = { ...mine, [id]: false };
  state = fold(state, [
    {
      type: "node.failed",
      scope: v.scope,
      nodeId: id,
      execId: v.execId,
      data: { failure: "crash" },
    },
  ]);
};

/** A main part is cut by its quota: its next attempt is one that was never started. */
export const cut = () => {
  const id = "a";
  const v = viewOf(id);
  if (cutOnce || crashed || v?.status !== "running" || !mine[id] || state.run.status !== "running")
    return;
  cutOnce = true;
  mine = { ...mine, [id]: false };
  if (RULES.cutTriesAnew) starts = { ...starts, [id]: 0 };
  const quota = { vendor: "openai", accountId: "a", model: "m", why: "quota_exhausted" };
  state = fold(state, [
    {
      type: "node.failed",
      scope: v.scope,
      nodeId: id,
      execId: v.execId,
      data: { failure: "quota_exhausted", quota },
    },
  ]);
};

/** With nothing under way the run is suspended; whoever resumes it has the log alone. */
export const suspend = () => {
  if (!cutOnce || state.run.held !== undefined || state.run.status !== "running") return;
  if (viewOf("a")?.failure !== "quota_exhausted" || underWay()) return;
  const part = { nodeId: "a", scope: viewOf("a").scope, why: "quota_exhausted" };
  state = fold(state, [
    {
      type: "run.held",
      scope: [],
      data: { mode: "suspended", parts: [{ ...part, vendor: "openai", model: "m" }] },
    },
  ]);
};

export const answer = () => {
  const gates = Object.values(state.run.gates);
  if (!gates.some((x) => x.status === "open")) return;
  state = fold(state, [
    { type: "gate.resolved", scope: [], nodeId: "g", data: { gateId: "g1", port: "approve" } },
  ]);
};

/** The process dies with all it had under way; the next one has the log alone. */
export const crash = () => {
  if (crashed || cutOnce || state.run.status !== "running") return;
  crashed = true;
  mine = { a: false, b: false, s: false };
};

/** ② No part is started twice, whenever the process dies. */
export const startedOnce = () => Object.values(starts).every((n) => n < 2);

/** ③ No Gate opens while anything runs. */
export const gateAlone = () => !gateOver;

/** ① A cancelled part never comes back. */
export const noComeback = () => !revived;

/** ① Once a join is recorded, none of its main branches runs on. */
export const joinSettles = () =>
  !state.run.nodes ||
  state.trail.joined[JSON.stringify([[], "P"])] === undefined ||
  ["a", "b"].every((id) => {
    const status = viewOf(id)?.status;
    return status !== "running" && status !== "sealing";
  });

/** decide never asks for an end the store refuses. */
export const cancelsTaken = () => !refused;

/** ① The run fails only when both main branches did of themselves: no order, shadow or cancel fails it. */
export const endFollowsResults = () =>
  state.run.status !== "failed" ||
  ["a", "b"].every((id) => viewOf(id)?.status === "failed" && viewOf(id)?.failure !== "cancelled");

/** A run that ended left nothing under way. */
export const endsClean = () => state.run.status === "running" || !underWay();
