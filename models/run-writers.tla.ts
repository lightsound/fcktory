// fallow-ignore-file unused-file -- the tla checker loads it by path (scripts/check-models.ts)
/*
 * The order in which the three writers of one Run append to its log (docs/design/m2-contract.md §4).
 * Writers: the driver (claims, AI and check results, the Gate, the end of the run), the broker
 * (an AI's MCP submission, exec.sealing) and the approval API (gate.resolved, run.cancelled).
 * The store is the single place that accepts or refuses an append; the model keeps its guards.
 *
 * Pipeline: par(main: impl -> check c -> gate -> ship, shadow: check c). impl is an AI
 * started at most twice: a reduction of the implementation's retry { max: 1, on: ["timeout"] }
 * (D16: max counts the starts after the first). Check c's port, pass or fail, leads to the
 * Gate either way, so a person decides with the report in front of them; ship requires a
 * machine proof of c and an approval of the tree it ships.
 *
 * RULES switches each rule off for the counterexamples in scripts/check-models.ts; each must stay true
 * here. Keep every variable a small union: a counter makes the state space infinite.
 */
const RULES = {
  /**
   * (ii) The log decides, at the store: node.failed is refused for a node the broker has
   * sealed. The driver's own check (fold, see running, then write) leaves a gap a
   * submission can land in, so the check must sit in the append itself.
   */
  logDecides: true,
  /** (iii) A refused append means fold again and decide again, never run.failed{crash}. */
  refoldOnRefusal: true,
  /** (v) node.failed and node.completed close the executions row in the same transaction. */
  closeRowWithNode: true,
  /** D7: no Gate opens while anything runs, shadows included. */
  gateBarrier: true,
  /** D6 / B5: a shadow's check issues no machine proof. */
  shadowIssuesNoProof: true,
  /** §3-7: ship reads the latest approval, and only if it approved the tree being shipped. */
  verdictReadsSource: true,
  /** D7's price: a shadow always ends (its timeoutMs), so the barrier cannot hold the Gate forever. */
  shadowEnds: true,
  /** RunMachine: a terminal Run accepts no further terminal event. */
  terminalGuard: true,
};

type Run = "running" | "waiting_gate" | "completed" | "failed" | "cancelled";
type Row = "none" | "running" | "sealing" | "closed";
type Attempt = 0 | 1 | 2;

/** Run status in the RunMachine snapshot. */
let run: Run = "running";
/** Terminal events in the log; 2 means one too many. */
let terminals: 0 | 1 | 2 = 0;
/** The main AI node impl as reduceRun folds it. */
let impl: {
  status: "idle" | "running" | "sealing" | "completed" | "failed";
  attempt: Attempt;
  execId: Attempt;
} = { status: "idle", attempt: 0, execId: 0 };
/** The executions table, keyed by execId (attempt n opens x<n>). */
let rows: { x1: Row; x2: Row } = { x1: "none", x2: "none" };
/** Check c on the main branch, and its machine proof. */
let mainCheck: "none" | "pass" | "fail" = "none";
/** Check c in the shadow branch. */
let shadow: "idle" | "running" | "hung" | "pass" | "fail" = "idle";
let shadowProof = false;
let gate: "none" | "open" | "resolved" = "none";
/** The latest human_approval: none, one whose sourceTreeSha is the head, or a stale one. */
let approval: "none" | "head" | "stale" = "none";
/** The end the driver decided on and has not appended yet (decide and append are two steps). */
let pending: "none" | "ship" | "blocked" = "none";
let shipped = false;
/** The store refused a node event while the Gate was open (E18). */
let nodeEventRefused = false;
/** The driver tried run.failed{crash} because an append was refused. */
let crashAttempted = false;
/** node.failed was written over a submission the broker had already sealed. */
let sealDiscarded = false;
/** The driver folded after the executor's timeout, saw impl running, and will write node.failed. */
let failing = false;

const isTerminal = () => run === "completed" || run === "failed" || run === "cancelled";
const rowOf = (execId: Attempt) => (execId === 1 ? rows.x1 : rows.x2);
const setRow = (execId: Attempt, value: Row) => {
  if (execId === 1) rows = { ...rows, x1: value };
  if (execId === 2) rows = { ...rows, x2: value };
};
const closeRunningRows = () => {
  if (rows.x1 === "running") rows = { ...rows, x1: "closed" };
  if (rows.x2 === "running") rows = { ...rows, x2: "closed" };
};
/** The store's append of a terminal event; false when RunMachine refuses it. */
const appendTerminal = (status: "completed" | "failed" | "cancelled") => {
  if (RULES.terminalGuard && isTerminal()) return false;
  if (terminals === 2) return false;
  run = status;
  terminals = terminals === 0 ? 1 : 2;
  closeRunningRows();
  return true;
};

/** Driver: claims impl (node.queued, node.started) and opens its executions row. */
/** @fair */
export const startImpl = () => {
  if (run !== "running") return;
  if (!(impl.status === "idle" || (impl.status === "failed" && impl.attempt === 1))) return;
  const attempt: Attempt = impl.attempt === 0 ? 1 : 2;
  impl = { status: "running", attempt, execId: attempt };
  setRow(attempt, "running");
};

/**
 * Driver: the executor reports a timeout. The driver folds and sees impl still running
 * (drive.ts startAi); the node.failed it then writes is a separate step (appendTimeout).
 */
/** @fair */
export const timeoutImpl = () => {
  if (run !== "running" || impl.status !== "running" || failing) return;
  failing = true;
};

/** Driver: appends node.failed{timeout}, or run.failed when spent; the store may refuse it. */
/** @fair */
export const appendTimeout = () => {
  if (!failing) return;
  failing = false;
  if (run !== "running") return;
  if (impl.status === "sealing" && RULES.logDecides) return;
  if (impl.status !== "running" && impl.status !== "sealing") return;
  if (impl.status === "sealing") sealDiscarded = true;
  if (RULES.closeRowWithNode) setRow(impl.attempt, "closed");
  impl = { ...impl, status: "failed" };
  if (impl.attempt === 2) appendTerminal("failed");
};

/** Broker: an MCP submission for execId; seal() takes it while the row is running. */
export const submit = (execId: 1 | 2) => {
  if (rowOf(execId) !== "running") return;
  if (run !== "running") {
    if (run === "waiting_gate") nodeEventRefused = true;
    return;
  }
  setRow(execId, "sealing");
  impl = { ...impl, status: "sealing", execId };
};

/** Driver: exec.sealed and node.completed in one append (§4-4). */
/** @fair */
export const sealImpl = () => {
  if (run !== "running" || impl.status !== "sealing") return;
  setRow(impl.execId, "closed");
  impl = { ...impl, status: "completed" };
};

/** Driver: check c on the main head; check.finished, proof.issued on pass, node.completed. */
/** @fair */
export const checkMain = (port: "pass" | "fail") => {
  if (run !== "running" || impl.status !== "completed" || mainCheck !== "none") return;
  mainCheck = port;
};

/** Driver: the shadow branch starts with the par, before the Gate. */
export const startShadow = () => {
  if (run !== "running" || shadow !== "idle" || gate !== "none") return;
  shadow = "running";
};

/** Driver: the shadow's check ends; its result is observation only under D6. */
/** @fair */
export const finishShadow = (port: "pass" | "fail") => {
  if (shadow !== "running" || isTerminal()) return;
  if (run === "waiting_gate") {
    nodeEventRefused = true;
    return;
  }
  shadow = port;
  if (port === "pass" && !RULES.shadowIssuesNoProof) shadowProof = true;
};

/** A shadow without a time limit stops answering; it never ends. */
export const hangShadow = () => {
  if (RULES.shadowEnds || shadow !== "running") return;
  shadow = "hung";
};

/** Driver: gate.opened once the main branch reached the Gate. */
/** @fair */
export const openGate = () => {
  if (run !== "running" || mainCheck === "none" || gate !== "none") return;
  if (RULES.gateBarrier && (shadow === "running" || shadow === "hung")) return;
  gate = "open";
  run = "waiting_gate";
};

/** Approval API: POST /gates/:id/answer with approve; the card may carry a stale sourceTreeSha. */
export const answerGate = (source: "head" | "stale") => {
  if (gate !== "open" || run !== "waiting_gate") return;
  gate = "resolved";
  approval = source;
  run = "running";
};

/** Approval API: POST /runs/:id/cancel. */
export const cancel = () => {
  if (!RULES.terminalGuard || run === "running" || run === "waiting_gate") {
    appendTerminal("cancelled");
  }
};

/** Driver: decides how the run ends from its last fold (the append comes in a later step). */
/** @fair */
export const decideEnd = () => {
  if (run !== "running" || gate !== "resolved" || pending !== "none") return;
  if (shadow === "running" || shadow === "hung") return;
  const proof = mainCheck === "pass" || shadowProof;
  const approved = RULES.verdictReadsSource ? approval === "head" : approval !== "none";
  pending = proof && approved ? "ship" : "blocked";
};

/** Driver: appends what it decided; the store may refuse it if another writer ended the run. */
/** @fair */
export const appendEnd = () => {
  if (pending === "none") return;
  const decided = pending;
  pending = "none";
  if (appendTerminal(decided === "ship" ? "completed" : "failed")) {
    shipped = decided === "ship";
    return;
  }
  if (!RULES.refoldOnRefusal) crashAttempted = true;
};

/** W0c-R1: a sealing or completed node carries the execId of its current attempt. */
export const noRevival = () =>
  !(impl.status === "sealing" || impl.status === "completed") || impl.execId === impl.attempt;

/** A submission sealed by the broker is never thrown away by a later node.failed. */
export const sealedWorkKept = () => !sealDiscarded;

/** Exactly one terminal event, part 1: never two. */
export const atMostOneTerminal = () => terminals <= 1;

/** E18: the driver never has a node event refused while the Gate is open. */
export const noNodeEventRefusedAtGate = () => !nodeEventRefused;

/**
 * Rule (iii): a refused append never turns into run.failed{crash}. This only shows that a
 * refusal is reachable (a cancel between decideEnd and appendEnd) and what the driver does
 * then; it does not check the refold-and-decide-again loop, which no action models.
 */
export const noCrashOnRefusal = () => !crashAttempted;

/** A shadow's result never ships the main branch: shipping needs the main check's pass. */
export const shipNeedsMainProof = () => !shipped || mainCheck === "pass";

/** Only the latest approval counts, and only if it approved the tree being shipped. */
export const shipNeedsLatestApproval = () => !shipped || approval === "head";

/** A terminal Run leaves no running executions row. */
export const noOpenRowAtTerminal = () =>
  !isTerminal() || (rows.x1 !== "running" && rows.x2 !== "running");

/** Exactly one terminal event, part 2: a running Run always reaches the Gate or its end. */
const _settled = () => run === "waiting_gate" || isTerminal();
/** @leadsTo _settled */
export const isRunning = () => run === "running";
