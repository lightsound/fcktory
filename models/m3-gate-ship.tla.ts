// fallow-ignore-file unused-file -- the tla checker loads it by path (scripts/check-models.ts)
/*
 * One run, one required check and one PR key. Each round has a review and a
 * final decision (send back or proceed). A review may approve only an artifact,
 * so reaching ship is not itself evidence of approval of the source tree.
 * A delayed card may name the same tree in a different round, or the wrong
 * tree with the current gateId. The store accepts only the open gateId.
 */
const RULES = {
  finalGate: true,
  matchGate: true,
  expireApproval: true,
  matchSource: true,
  requireApproval: true,
  requireProof: true,
  recheckCancel: true,
  upsertPR: true,
  terminalGuard: true,
};

type Round = 1 | 2 | 3;
type Tree = "A" | "B";
let round: Round = 1;
let tree: Tree = "A";
let phase: "work" | "open" | "reviewed" | "claim" | "dispatch" | "external" | "done" = "work";
let approvedRound: 0 | Round = 0;
let approvedTree: "none" | Tree = "none";
let proof: "none" | Tree = "none";
let veto = false;
let cancelled = false;
let dispatchedAfterCancel = false;
let prs: 0 | 1 | 2 = 0;

/** The last pass survives a failed check, but is useful only on its own tree. */
export const check = (pass: boolean) => {
  if (cancelled || phase !== "work") return;
  if (pass) proof = tree;
  phase = "open";
};

/** A previous gateId can arrive late, including after a no-change edit. */
export const answer = (gateId: Round, source: "A" | "B" | "none") => {
  if (cancelled || phase !== "open" || gateId > round) return;
  if (RULES.matchGate && gateId !== round) return;
  approvedRound = gateId;
  approvedTree = source;
  phase = "reviewed";
};

/** Both static back edges start a new round, even if the AI keeps the same tree. */
export const sendBack = (port: "pushback" | "amend", edited: Tree) => {
  if (cancelled || phase !== "reviewed") return;
  if (port !== "pushback" && port !== "amend") return;
  // Exhausting the human budget can route directly to ship, without a new round.
  if (round === 3) {
    veto = true;
    phase = "claim";
    return;
  }
  round = round === 1 ? 2 : 3;
  tree = edited;
  if (RULES.expireApproval) {
    approvedRound = 0;
    approvedTree = "none";
  }
  phase = "work";
};

export const claim = () => {
  if (cancelled || phase !== "reviewed") return;
  phase = "claim";
};

/** Last fold and authorization. A cancellation later than this may race the external call. */
export const dispatch = () => {
  if (phase !== "claim" || (RULES.recheckCancel && cancelled)) return;
  if (RULES.finalGate && veto) return;
  if (RULES.requireApproval && approvedTree === "none") return;
  if (RULES.matchSource && approvedTree !== "none" && approvedTree !== tree) return;
  if (RULES.requireProof && proof !== tree) return;
  dispatchedAfterCancel = cancelled;
  phase = "dispatch";
};

/** The remote operation is atomic per fcktory/<runId> (including concurrent retries). */
export const publish = () => {
  if (phase !== "dispatch") return;
  if (prs === 0) prs = 1;
  else if (!RULES.upsertPR) prs = 2;
  phase = "external";
};

/** After a crash the claim is durable, but the local receipt is not. */
export const crash = () => {
  if (phase !== "external" && phase !== "dispatch") return;
  phase = "claim";
};

export const complete = () => {
  if (phase !== "external" || (RULES.terminalGuard && cancelled)) return;
  phase = "done";
};

export const cancel = () => {
  if (phase === "done") return;
  cancelled = true;
};

export const noCarryOver = () =>
  phase !== "work" || (approvedRound === 0 && approvedTree === "none");
export const currentCard = () => prs === 0 || approvedRound === round;
export const sourceMatches = () => prs === 0 || approvedTree === "none" || approvedTree === tree;
export const hasApproval = () => prs === 0 || approvedTree !== "none";
export const checkedTree = () => prs === 0 || proof === tree;
export const noLateDispatch = () => !dispatchedAfterCancel;
export const singlePR = () => prs <= 1;
export const cancellationFinal = () => !cancelled || phase !== "done";
export const finalDecisionRespected = () => prs === 0 || !veto;
