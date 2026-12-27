// fallow-ignore-file unused-file -- the tla checker loads it by path (scripts/check-models.ts)
/*
 * A part cut by its quota and a process that dies, both in one run, in any order
 * (docs/design/m4-quota-switch.md §5, §6). As m4-parallel.tla.ts it runs the real `decide` and
 * the real fold; no shadow and no Gate, which that one has.
 *
 * Pipeline: par({ a: ai, b: ai }, allSettled) alone. `a` is cut once, for the branches are
 * alike; then it is tried again, the run is suspended and resumed, or it goes on without `a`.
 * The states are kept few in the same ways as there.
 */
import { decide, type Decision } from "../src/engine/decide.ts";
import { regionIndex } from "../src/engine/region.ts";
import { type EngineState, foldEngine, initialEngineState } from "../src/engine/trail.ts";

const RULES = {
  /** m4-parallel.md §4-4: a part found running after a crash is ended, never started again. */
  resumeFromLog: true,
  /** §2: an AI its quota cut is tried again as another attempt. */
  cutTriesAnew: true,
  /** §5: one is missed only where decide says that the rest is enough. */
  missWhenSettled: true,
  /** §5: that it is missed is in the log, so whoever resumes goes by it. */
  missOnRecord: true,
};

const IDS = ["a", "b"] as const;
type Part = (typeof IDS)[number];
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
const ir: any = {
  v: 1,
  entryNodeIds: ["a", "b"],
  nodes: { a: ai("a"), b: ai("b") },
  edges: [],
  loops: {},
  maps: {},
  pars: {
    P: {
      id: "P",
      join: "allSettled",
      entryNodeIds: ["a", "b"],
      branches: IDS.map((id) => ({
        name: id,
        entryNodeIds: [id],
        exitNodeIds: [id],
        nodeIds: [id],
        shadow: false,
      })),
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

/** Folds the drafts, then forgets what decide does not read here: seq, and the nodes' order. */
const fold = (state: EngineState, drafts: ReadonlyArray<any>): EngineState => {
  let next = state;
  for (const d of drafts) {
    const seq = next.run.asOfSeq + 1;
    next = foldEngine(next, { v: 1, runId: "r", seq, gseq: seq, id: "e", ts: 0, data: {}, ...d });
  }
  const views = Object.entries(next.run.nodes);
  const nodes = Object.fromEntries(
    IDS.flatMap((id) => views.filter(([, view]) => view.nodeId === id)),
  );
  return { ...next, run: { ...next.run, asOfSeq: 0, nodes } };
};

let state: EngineState = fold(initialEngineState("r"), [
  {
    type: "run.created",
    scope: [],
    data: { quota: { switchAfterMs: 0, waitUpToMs: 0, onMissing: "proceed" } },
  },
  { type: "run.started", scope: [] },
]);
/** The parts this process has under way, and whether it died once. */
let mine: Record<Part, boolean> = { a: false, b: false };
let crashed = false;
let cutOnce = false;
/** The run went on without `a`; it started again after that; it did so with no answer beside it. */
let missed = false;
let cameBack = false;
let missedAlone = false;
/** How often each attempt of each part was started: 2 means once too many. */
let starts: Record<Part, 0 | 1 | 2> = { a: 0, b: 0 };

const viewOf = (id: Part): any => Object.values(state.run.nodes).find((n) => n.nodeId === id);
const isOn = () => state.run.status === "running";
const underWay = () => IDS.some((id) => ["running", "sealing"].includes(viewOf(id)?.status));
const QUOTA = { vendor: "openai", accountId: "a", model: "m", why: "quota_exhausted" };

/** The driver carries out any one of decide's moves. */
export const move = (i: 0 | 1) => {
  const d = decide(plan, state)[i] as Decision | undefined;
  if (d?._tag === "Emit") {
    state = fold(state, d.drafts);
  } else if (d?._tag === "StartAi") {
    const id = d.at.nodeId as Part;
    const attempt = RULES.cutTriesAnew ? d.attempt : 1;
    const at = { ...d.at, execId: attempt === 1 ? id : `${id}2`, attempt };
    cameBack = cameBack || (missed && id === "a");
    starts = { ...starts, [id]: starts[id] === 0 ? 1 : 2 };
    mine = { ...mine, [id]: true };
    state = fold(state, [
      { type: "node.queued", ...at },
      { type: "node.started", ...at },
    ]);
  } else if (d?._tag === "Resume") {
    const id = d.at.nodeId as Part;
    if (mine[id]) return;
    if (d.phase === "aiSealing") {
      mine = { ...mine, [id]: true };
    } else if (RULES.resumeFromLog) {
      const data = { failure: "lease_lost" };
      state = fold(state, [{ type: "node.failed", ...d.at, execId: d.execId, data }]);
    } else {
      starts = { ...starts, [id]: 2 };
      mine = { ...mine, [id]: true };
    }
  }
};

/** The broker takes a submission of a part that runs, whether its process lives or not. */
export const submit = (id: Part) => {
  const v = viewOf(id);
  if (v?.status !== "running" || !isOn()) return;
  const at = { scope: v.scope, nodeId: id, execId: v.execId };
  state = fold(state, [{ type: "exec.sealing", ...at, data: { port: "done" } }]);
};

/** The driver seals a submission of a part it has under way. */
export const seal = (id: Part) => {
  const v = viewOf(id);
  if (v?.status !== "sealing" || !mine[id] || !isOn()) return;
  mine = { ...mine, [id]: false };
  const at = { scope: v.scope, nodeId: id, execId: v.execId };
  state = fold(state, [
    { type: "exec.sealed", ...at, data: {} },
    { type: "node.completed", ...at, data: { port: "done" } },
  ]);
};

/** `b` ends without a submission. */
export const fail = () => {
  const v = viewOf("b");
  if (v?.status !== "running" || !mine.b || !isOn()) return;
  mine = { ...mine, b: false };
  const at = { scope: v.scope, nodeId: "b", execId: v.execId };
  state = fold(state, [{ type: "node.failed", ...at, data: { failure: "crash" } }]);
};

/** `a` is cut by its quota: its next attempt is one that was never started. */
export const cut = () => {
  const v = viewOf("a");
  if (cutOnce || v?.status !== "running" || !mine.a || !isOn()) return;
  cutOnce = true;
  mine = { ...mine, a: false };
  if (RULES.cutTriesAnew) starts = { ...starts, a: 0 };
  const at = { scope: v.scope, nodeId: "a", execId: v.execId };
  const data = { failure: "quota_exhausted", quota: QUOTA };
  state = fold(state, [{ type: "node.failed", ...at, data }]);
};

/** The run goes on without `a`, cut or not begun: an attempt that ran on nothing. */
export const miss = () => {
  const d = decide(plan, state).find((x) => x._tag === "StartAi" && x.at.nodeId === "a");
  if (missed || d?._tag !== "StartAi") return;
  if (RULES.missWhenSettled && !(d.councils ?? []).some(({ settled }) => settled)) return;
  missed = true;
  missedAlone = viewOf("b")?.status !== "completed";
  const at = { ...d.at, attempt: d.attempt };
  const quota = RULES.missOnRecord ? { ...QUOTA, missed: true } : QUOTA;
  state = fold(state, [
    { type: "node.queued", ...at },
    { type: "node.started", ...at },
    { type: "node.failed", ...at, data: { failure: "quota_exhausted", quota } },
  ]);
};

/** With nothing under way the run is suspended; whoever resumes it has the log alone. */
export const suspend = () => {
  if (!cutOnce || missed || state.run.held !== undefined || !isOn() || underWay()) return;
  const v = viewOf("a");
  if (v?.failure !== "quota_exhausted") return;
  const { accountId: _, ...why } = QUOTA;
  const parts = [{ nodeId: "a", scope: v.scope, ...why }];
  state = fold(state, [{ type: "run.held", scope: [], data: { mode: "suspended", parts } }]);
};

/** The process dies with all it had under way; the next one has the log alone. */
export const crash = () => {
  if (crashed || !isOn()) return;
  crashed = true;
  mine = { a: false, b: false };
};

/** No attempt is started twice, whenever the process dies and whatever was cut. */
export const startedOnce = () => IDS.every((id) => starts[id] < 2);

/** One the run went on without never comes back. */
export const missedStays = () => !cameBack;

/** A run goes on without a part only beside one that gave its answer. */
export const missesBesideAnswer = () => !missedAlone;

/** No run is completed on missing parts alone, and none fails that has an answer. */
export const endFollowsAnswers = () => {
  const answers = IDS.filter((id) => viewOf(id)?.status === "completed").length;
  if (state.run.status === "completed") return answers > 0;
  return state.run.status !== "failed" || answers < 2;
};

/** A run that ended left nothing under way. */
export const endsClean = () => isOn() || !underWay();
