import { createHash } from "node:crypto";
import { inShadow, shipAttestations } from "../engine/attest.ts";
import { bindingOf } from "../engine/cut.ts";
import { missingAt } from "../engine/missing.ts";
import { planOf } from "../engine/plan.ts";
import { unresolvedAt } from "../engine/prior.ts";
import { councilsNow, findingsNow, reviewsOf, wordsOf } from "../engine/reviews.ts";
import { foldEvents } from "../engine/trail.ts";
import { treeFor } from "../engine/tree.ts";
import { doubtsOf } from "../engine/verify.ts";
import { canonicalJson } from "../ir/dsl.ts";
import type { SEVERITIES } from "../ir/findings.ts";
import { reviewIn } from "../ir/review-in.ts";
import type { Cast, GraphIR, Vendor } from "../ir/types.ts";
import { isStaleScope, nodeKey } from "../reducer/reduce-run.ts";
import type { DurableEvent, FailureKind, GateRiskReport, HeldPart, Seg } from "../schema/types.ts";
import { unsettledReason } from "../surface/dependencies.ts";
import { endOf, stopsOf, type Stop } from "../surface/stops.ts";
import type { DependencyNews } from "../tools/deps/plan.ts";
import { decideTestFirst } from "./flows.ts";
import type { AiStep, CommandStep, TestsStep } from "./kit.ts";
import type { DoExitAnswer, DoPlanRecord } from "./plan-store.ts";
import {
  BUILT_IN,
  commandStepsOf,
  customStepsOf,
  numberWorkflowSteps,
  recipeDigest,
  recipeProblems,
  roundsOf,
  withChecks,
} from "./recipe.ts";

/*
 * Pure exit evaluator for `fcktory do`: folds a Run's durable event log alongside the saved plan,
 * reuses engine/surface rules (attest, stops, missing, reviews, doubts), and decides one outcome.
 */

type RunCreatedData = Extract<DurableEvent, { readonly type: "run.created" }>["data"];
type Severity = (typeof SEVERITIES)[number];

export interface ExpectedRunSpec {
  readonly graph: GraphIR;
  readonly cast: Cast;
  readonly policyDigest: string;
  readonly review?: RunCreatedData["review"];
  readonly instructions?: RunCreatedData["instructions"];
  readonly quota?: RunCreatedData["quota"];
}

export type DoOutcomeKind =
  | "deliver"
  | "checks_failed"
  | "ask"
  | "discarded"
  | "empty"
  | "stopped"
  | "failed";
type AskTrigger = "protected_paths" | "exhausted" | "judge_failed" | "dependencies";

const GEMINI_HOME_BUSY_HINT =
  "同じログインを使う別の Gemini が動いているようです。終わってから、もう一度頼んでください";
const GEMINI_HOME_BUSY_RE = /\bagy:\s*(?:home:\s*[^\n]*(?:is not empty|cannot be emptied)|lock:)/i;

/** Appends a plain-Japanese explanation while keeping the original `agy` home/lock error text. */
export const withGeminiHomeBusyHint = (text: string): string =>
  GEMINI_HOME_BUSY_RE.test(text) && !text.includes(GEMINI_HOME_BUSY_HINT)
    ? `${text}（${GEMINI_HOME_BUSY_HINT}）`
    : text;

interface DoOutcomeStepFact {
  readonly id: string;
  readonly label: string;
  readonly summary?: string;
  readonly note?: string;
  readonly problems?: ReadonlyArray<string>;
}

interface DoOutcomeCommandFact {
  /** Its step's in the diagram; the tests of one `tests()` share it. */
  readonly number: number;
  readonly id: string;
  readonly checkId: string;
  readonly label: string;
  readonly kind: "command" | "test";
  readonly status: "passed" | "failed" | "unrunnable" | "not_run";
  readonly durationMs?: number;
  readonly failure?: FailureKind;
  readonly detail?: string;
  readonly reportId?: string;
  readonly reportUri?: string;
  readonly outputTail?: string;
}

interface DoOutcomeFacts {
  readonly unavailable?: true;
  readonly runId: string;
  readonly flow: "implement" | "investigate" | "checks";
  readonly workflow?: { readonly name: string };
  readonly steps?: ReadonlyArray<DoOutcomeStepFact>;
  readonly commands?: ReadonlyArray<DoOutcomeCommandFact>;
  readonly baseTreeSha: string;
  readonly lastTreeSha: string;
  readonly subjectSha: string;
  readonly policyDigest: string;
  readonly endedAt: number;
  readonly summary?: string;
  readonly testAuthor?: {
    readonly summary: string;
    readonly tests: ReadonlyArray<{
      readonly criteria: ReadonlyArray<number>;
      readonly path: string;
      readonly name: string;
    }>;
    readonly notCovered: ReadonlyArray<{
      readonly criteria: ReadonlyArray<number>;
      readonly reason: string;
    }>;
    readonly onlyTestChanges?: true;
  };
  readonly investigation?: {
    readonly report: string;
    readonly sources: ReadonlyArray<{
      readonly path: string;
      readonly lines: string;
      readonly why: string;
    }>;
    readonly webSources?: ReadonlyArray<{
      readonly url: string;
      readonly why: string;
    }>;
    readonly reportSha256: string;
    readonly check?: {
      readonly status: "approved" | "rejected";
      readonly note?: string;
      readonly problems?: ReadonlyArray<string>;
    };
  };
  readonly tests: {
    readonly configured: ReadonlyArray<string>;
    readonly passed: ReadonlyArray<string>;
    readonly failed: ReadonlyArray<string>;
    readonly notRun: ReadonlyArray<string>;
  };
  readonly review?: {
    readonly finalAnswers: ReadonlyArray<{
      readonly nodeId: string;
      readonly vendor: Vendor;
      readonly status: "approved" | "rejected" | "missing" | "failed";
      readonly findingsCount: number;
      readonly detail?: string;
    }>;
    readonly missing: ReadonlyArray<HeldPart>;
    readonly openFindings: ReadonlyArray<{
      readonly id: string;
      readonly severity: Severity;
      readonly path: string;
      readonly claim: string;
      readonly verification?: {
        readonly answers: ReadonlyArray<{
          readonly answer: "confirmed" | "refuted" | "unclear";
          readonly reason: string;
          readonly vendor: Vendor;
        }>;
        readonly unanswered?: string;
      };
    }>;
    readonly fixedCount: number;
    readonly unresolvedCounts?: Partial<Readonly<Record<Severity, number>>>;
    readonly resolvedByOther?: ReadonlyArray<{
      readonly found: Vendor;
      readonly by: Vendor;
      readonly count: number;
    }>;
  };
  readonly judge?: {
    readonly status: "ask" | "skip" | "failed";
    readonly reason?: string;
    readonly failure?: FailureKind;
    readonly detail?: string;
  };
  readonly human?: {
    readonly source: "gate" | "exit";
    readonly gateId?: string;
    readonly nodeId?: string;
    readonly port: "approve" | "discard";
    readonly comment?: string;
    readonly subjectSha?: string;
    readonly approvedFinal: boolean;
  };
  readonly pushbackCount: number;
  readonly approvalMode: "human_gate" | "human_exit" | "judge_skip" | "finish_never" | "none";
  readonly exhausted: boolean;
  readonly stops: ReadonlyArray<Stop>;
  readonly usedAis: ReadonlyArray<{
    readonly nodeId: string;
    readonly role: string;
    readonly vendor: Vendor;
    readonly model: string;
  }>;
  readonly risk?: GateRiskReport;
  /** Where the dependencies changed, or nobody can tell. */
  readonly dependencies?: DependencyNews;
}

export interface DoOutcome {
  readonly kind: DoOutcomeKind;
  readonly reasons: ReadonlyArray<string>;
  readonly askTriggers?: ReadonlyArray<AskTrigger>;
  readonly mismatches?: ReadonlyArray<string>;
  readonly facts: DoOutcomeFacts;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const emptyFacts = (
  plan: Pick<DoPlanRecord, "runId" | "baseTreeSha" | "request" | "workflow">,
  policyDigest: string,
  endedAt: number,
): DoOutcomeFacts => ({
  unavailable: true,
  runId: plan.runId,
  flow: plan.request.flow,
  ...(plan.workflow === undefined ? {} : { workflow: { name: plan.workflow.name } }),
  baseTreeSha: plan.baseTreeSha,
  lastTreeSha: plan.baseTreeSha,
  subjectSha: plan.baseTreeSha,
  policyDigest,
  endedAt,
  tests: { configured: [], passed: [], failed: [], notRun: [] },
  pushbackCount: 0,
  approvalMode: "none",
  exhausted: false,
  stops: [],
  usedAis: [],
});

const finishModeFromGraph = (graph: GraphIR): "auto" | "always" | "never" =>
  graph.nodes["judge"] !== undefined
    ? "auto"
    : graph.nodes["human"] !== undefined
      ? "always"
      : "never";

const parseCriteriaNumbers = (raw: unknown): ReadonlyArray<number> | undefined => {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const nums = raw.filter(
    (c): c is number => typeof c === "number" && Number.isInteger(c) && c >= 1 && c <= 30,
  );
  return nums.length === raw.length ? nums : undefined;
};

const parseTestAuthor = (
  raw: unknown,
): Omit<NonNullable<DoOutcomeFacts["testAuthor"]>, "onlyTestChanges"> | undefined => {
  if (
    !isRecord(raw) ||
    typeof raw.summary !== "string" ||
    !Array.isArray(raw.tests) ||
    !Array.isArray(raw.notCovered)
  ) {
    return undefined;
  }
  const tests = raw.tests.flatMap((t) => {
    if (!isRecord(t) || typeof t.path !== "string" || typeof t.name !== "string") return [];
    const criteria = parseCriteriaNumbers(t.criteria);
    return criteria === undefined ? [] : [{ criteria, path: t.path, name: t.name }];
  });
  const notCovered = raw.notCovered.flatMap((n) => {
    if (!isRecord(n) || typeof n.reason !== "string") return [];
    const criteria = parseCriteriaNumbers(n.criteria);
    return criteria === undefined ? [] : [{ criteria, reason: n.reason }];
  });
  return { summary: raw.summary, tests, notCovered };
};

const failureLabelJa = (failure: FailureKind | undefined): string => {
  switch (failure) {
    case "timeout":
      return "時間切れ (timeout)";
    case "no_submit":
      return "結果を提出せずに終了 (no_submit)";
    case "crash":
      return "異常終了 (crash)";
    case "quota_exhausted":
      return "利用枠切れ (quota_exhausted)";
    case "rate_limited":
      return "レート制限 (rate_limited)";
    case "sandbox_violation":
      return "隔離ルール違反 (sandbox_violation)";
    case "secret_detected":
      return "秘密情報の検出 (secret_detected)";
    case "schema_unmet":
      return "出力の形式エラー (schema_unmet)";
    case "idle_stalled":
      return "応答停止 (idle_stalled)";
    case "refusal":
      return "AI が実行を拒否 (refusal)";
    case "auth_required":
      return "認証が必要 (auth_required)";
    default:
      return failure ?? "unknown";
  }
};

const parseInvestigation = (raw: unknown) => {
  if (!isRecord(raw) || typeof raw.report !== "string" || !Array.isArray(raw.sources))
    return undefined;
  const sources = raw.sources.flatMap((s) =>
    isRecord(s) &&
    typeof s.path === "string" &&
    typeof s.lines === "string" &&
    typeof s.why === "string"
      ? [{ path: s.path, lines: s.lines, why: s.why }]
      : [],
  );
  const webSources = Array.isArray(raw.webSources)
    ? raw.webSources.flatMap((s) =>
        isRecord(s) && typeof s.url === "string" && typeof s.why === "string"
          ? [{ url: s.url, why: s.why }]
          : [],
      )
    : undefined;
  const reportSha256 = createHash("sha256")
    .update(
      canonicalJson(
        webSources === undefined
          ? { report: raw.report, sources }
          : { report: raw.report, sources, webSources },
      ),
    )
    .digest("hex");
  return {
    report: raw.report,
    sources,
    ...(webSources === undefined ? {} : { webSources }),
    reportSha256,
  };
};

const parseCheck = (port: string, raw: unknown) => {
  if (port === "approved") {
    return {
      status: "approved" as const,
      ...(isRecord(raw) && typeof raw.note === "string" ? { note: raw.note } : {}),
    };
  }
  if (port === "rejected") {
    const problems =
      isRecord(raw) && Array.isArray(raw.problems)
        ? raw.problems.filter((p): p is string => typeof p === "string")
        : [];
    return { status: "rejected" as const, problems };
  }
  return undefined;
};

/** Why a run stopped that nobody can go on with. */
export const CANCELLED = "Run は取り消されました";

type SavedPlan = Pick<
  DoPlanRecord,
  "runId" | "baseTreeSha" | "baseCommitSha" | "request" | "settings" | "spec" | "workflow"
>;
type RunCreated = Extract<DurableEvent, { readonly type: "run.created" }>;

interface DoOutcomeInput {
  readonly plan: SavedPlan;
  readonly expected: ExpectedRunSpec;
  readonly log: ReadonlyArray<DurableEvent>;
  readonly risk?: GateRiskReport;
  readonly dependencies?: DependencyNews;
  readonly exitApproval?: DoExitAnswer;
  readonly reportTails?: ReadonlyMap<string, string>;
}

/** What the plan says the Run is, set beside what run.created recorded. */
const checkAgainstPlan = (plan: SavedPlan, expected: ExpectedRunSpec, first: RunCreated) => {
  // Verify run.created matches the saved plan + compiled spec before trusting any log facts.
  const mismatches: Array<string> = [];
  if (first.runId !== plan.runId) {
    mismatches.push(`runId が一致しません（plan: ${plan.runId}, log: ${first.runId}）`);
  }
  if (first.data.replay !== undefined) {
    mismatches.push("replay の Run は書き出せません");
  }
  if (plan.spec.baseTreeSha !== plan.baseTreeSha) {
    mismatches.push("plan の spec.baseTreeSha と baseTreeSha が一致しません");
  }
  if (first.data.env.baseTreeSha !== plan.baseTreeSha) {
    mismatches.push(
      `baseTreeSha が一致しません（plan: ${plan.baseTreeSha.slice(0, 12)}, log: ${first.data.env.baseTreeSha.slice(0, 12)}）`,
    );
  }
  if (canonicalJson(first.data.graph) !== canonicalJson(expected.graph)) {
    mismatches.push("plan の spec（graph）と run.created の記録が一致しません");
  }
  if (first.data.policyDigest !== expected.policyDigest) {
    mismatches.push("plan の policyDigest と run.created の記録が一致しません");
  }
  if (canonicalJson(first.data.cast) !== canonicalJson(expected.cast)) {
    mismatches.push("plan の cast と run.created の記録が一致しません");
  }
  if (canonicalJson(first.data.review ?? null) !== canonicalJson(expected.review ?? null)) {
    mismatches.push("plan の review 設定と run.created の記録が一致しません");
  }
  if (
    canonicalJson(first.data.instructions ?? null) !== canonicalJson(expected.instructions ?? null)
  ) {
    mismatches.push("plan の instructions と run.created の記録が一致しません");
  }
  if (canonicalJson(first.data.quota ?? null) !== canonicalJson(expected.quota ?? null)) {
    mismatches.push("plan の quota 設定と run.created の記録が一致しません");
  }
  const isChecks = plan.request.flow === "checks";
  const specFinishMode = finishModeFromGraph(expected.graph);
  if (!isChecks && plan.settings.confirm.finish !== specFinishMode) {
    mismatches.push(
      `plan の settings.confirm.finish (${plan.settings.confirm.finish}) と spec の承認設定 (${specFinishMode}) が一致しません`,
    );
  }
  const recipe = withChecks(plan.workflow?.recipe ?? BUILT_IN[plan.request.flow], plan.settings);
  if (plan.workflow !== undefined) {
    if (plan.workflow.name !== plan.workflow.recipe.name) {
      mismatches.push("plan の workflow.name と recipe.name が一致しません");
    }
    if (plan.workflow.recipe.kind !== plan.request.flow) {
      mismatches.push("plan の workflow.recipe.kind と request.flow が一致しません");
    }
    if (plan.workflow.digest !== recipeDigest(plan.workflow.recipe)) {
      mismatches.push("plan の workflow.digest が recipe の中身と一致しません");
    }
    const wfProblems = recipeProblems(plan.workflow.recipe);
    if (wfProblems.length > 0) {
      mismatches.push(`plan の workflow.recipe が不正です: ${wfProblems.join(" / ")}`);
    }
  }
  const customSteps = customStepsOf(recipe);
  const commandSteps = commandStepsOf(recipe);
  for (const s of customSteps) {
    if (expected.graph.nodes[`step_${s.id}`] === undefined) {
      mismatches.push(`plan の工程にある手順 step_${s.id} が spec のグラフに存在しません`);
    }
  }
  for (const c of commandSteps) {
    if (expected.graph.nodes[`cmd_${c.id}`] === undefined) {
      mismatches.push(`plan の工程にあるコマンド cmd_${c.id} が spec のグラフに存在しません`);
    }
  }
  const specHasTestAuthor = expected.graph.nodes["test_author"] !== undefined;
  const planWantsTestFirst = decideTestFirst(plan.settings, plan.request, recipe).enabled;
  if (planWantsTestFirst !== specHasTestAuthor) {
    mismatches.push(
      `plan の testFirst 判定 (${planWantsTestFirst ? "あり" : "なし"}) と spec の test_author (${specHasTestAuthor ? "あり" : "なし"}) が一致しません`,
    );
  }
  return { mismatches, isChecks, specFinishMode, recipe, customSteps, commandSteps };
};

/** What every part of the evaluation reads: the plan, the Run as recorded, and its fold. */
interface Reading {
  readonly plan: SavedPlan;
  readonly expected: ExpectedRunSpec;
  readonly log: ReadonlyArray<DurableEvent>;
  readonly first: RunCreated;
  readonly ir: GraphIR;
  readonly cast: Cast;
  readonly enginePlan: NonNullable<ReturnType<typeof planOf>>;
  readonly state: ReturnType<typeof foldEvents>;
  readonly isImpl: boolean;
  readonly isChecks: boolean;
  readonly specFinishMode: "auto" | "always" | "never";
  readonly recipe: ReturnType<typeof withChecks>;
  readonly lastTreeSha: string;
  readonly expectedShip: Parameters<typeof shipAttestations>[3];
}

/** The steps of the round that repeats, and where its last turn stands in the Run. */
const finalRoundOf = ({ recipe, ir, state, isImpl }: Reading) => {
  const workNodeId = isImpl ? "impl" : "investigate";
  const roundsSteps = roundsOf(recipe);
  const roundsCustomSteps = roundsSteps.filter((s): s is AiStep => s.step === "ai");
  const roundsWriters = roundsSteps.filter(
    (s): s is { readonly step: "implement" } | AiStep =>
      s.step === "implement" || (s.step === "ai" && s.access === "write"),
  );
  const roundsWriteIds = new Set(
    roundsWriters.map((w) => (w.step === "implement" ? "impl" : `step_${w.id}`)),
  );
  const roundsRejecters = roundsCustomSteps.filter((s) => s.canReject === true);
  const loopView =
    ir.loops["do_loop"] !== undefined ? state.run.loops[nodeKey([], "do_loop")] : undefined;
  const finalRoundScope: ReadonlyArray<Seg> =
    loopView === undefined
      ? []
      : [
          {
            kind: "loop",
            node: "do_loop",
            iteration: loopView.iteration,
            humanRound: loopView.humanRound,
          },
        ];
  const finalRoundKey = (nodeId: string) => nodeKey(finalRoundScope, nodeId);
  return {
    workNodeId,
    roundsCustomSteps,
    roundsWriters,
    roundsWriteIds,
    roundsRejecters,
    finalRoundKey,
  };
};
type Round = ReturnType<typeof finalRoundOf>;

/** One pass over the log for what the events alone tell: seals, failures, Gates, the AIs used. */
const scanLog = ({ log, state, ir, cast }: Reading, { workNodeId, roundsWriteIds }: Round) => {
  const sealingByExec = new Map<string, Extract<DurableEvent, { readonly type: "exec.sealing" }>>();
  const finalSealingByNode = new Map<
    string,
    Extract<DurableEvent, { readonly type: "exec.sealing" }>
  >();
  const finalSealedByNode = new Map<
    string,
    { readonly seq: number; readonly execId?: string; readonly treeSha?: string }
  >();
  const failedDetailByKey = new Map<
    string,
    { readonly failure: FailureKind; readonly detail?: string }
  >();
  const gateOpenedSeq = new Map<string, number>();
  const usedAiKeys = new Set<string>();
  const usedAis: Array<DoOutcomeFacts["usedAis"][number]> = [];
  let lastWorkSeq = 0;
  let lastWorkExecId: string | undefined;
  let lastImplSealed:
    | { readonly seq: number; readonly execId?: string; readonly treeSha?: string }
    | undefined;
  let lastTestAuthorSealed:
    | { readonly seq: number; readonly execId?: string; readonly treeSha?: string }
    | undefined;
  let traversedExhausted = false;
  let runFailedEvent: Extract<DurableEvent, { readonly type: "run.failed" }> | undefined;

  for (const e of log) {
    if (e.type === "exec.sealing" && e.execId !== undefined) {
      sealingByExec.set(e.execId, e);
      if (!inShadow(e.scope)) {
        if (e.nodeId !== undefined && !isStaleScope(state.run, e.scope)) {
          finalSealingByNode.set(e.nodeId, e);
        }
        if (e.nodeId === workNodeId) {
          lastWorkSeq = Math.max(lastWorkSeq, e.seq);
          lastWorkExecId = e.execId;
        } else if (e.nodeId !== undefined && roundsWriteIds.has(e.nodeId)) {
          lastWorkSeq = Math.max(lastWorkSeq, e.seq);
        }
      }
    }
    if (e.type === "exec.sealed" && !inShadow(e.scope)) {
      if (e.nodeId !== undefined && !isStaleScope(state.run, e.scope)) {
        finalSealedByNode.set(e.nodeId, {
          seq: e.seq,
          ...(e.execId === undefined ? {} : { execId: e.execId }),
          ...(e.data.treeSha === undefined ? {} : { treeSha: e.data.treeSha }),
        });
      }
      if (e.nodeId === workNodeId || (e.nodeId !== undefined && roundsWriteIds.has(e.nodeId))) {
        lastWorkSeq = Math.max(lastWorkSeq, e.seq);
      }
      if (e.nodeId === "impl") {
        lastImplSealed = {
          seq: e.seq,
          ...(e.execId === undefined ? {} : { execId: e.execId }),
          ...(e.data.treeSha === undefined ? {} : { treeSha: e.data.treeSha }),
        };
      }
      if (e.nodeId === "test_author") {
        lastTestAuthorSealed = {
          seq: e.seq,
          ...(e.execId === undefined ? {} : { execId: e.execId }),
          ...(e.data.treeSha === undefined ? {} : { treeSha: e.data.treeSha }),
        };
      }
    }
    if (e.type === "node.failed" && e.nodeId !== undefined) {
      failedDetailByKey.set(nodeKey(e.scope, e.nodeId), {
        failure: e.data.failure,
        ...(e.data.detail === undefined ? {} : { detail: e.data.detail }),
      });
    }
    if (e.type === "gate.opened") gateOpenedSeq.set(e.data.gateId, e.seq);
    if (e.type === "edge.traversed") {
      const edge = ir.edges.find((ed) => ed.id === e.data.edgeId);
      if (edge?.onExhausted === true && !isStaleScope(state.run, e.scope)) {
        traversedExhausted = true;
      }
    }
    if (e.type === "run.failed") runFailedEvent = e;
    if (e.type === "node.started" && e.nodeId !== undefined) {
      const node = ir.nodes[e.nodeId];
      if (node?.kind === "ai") {
        const used =
          e.data.binding ??
          (e.execId !== undefined ? bindingOf(state, cast, node, e.execId) : cast[node.role]);
        if (used !== undefined) {
          const k = `${e.nodeId}|${used.vendor}|${used.model}`;
          if (!usedAiKeys.has(k)) {
            usedAiKeys.add(k);
            usedAis.push({
              nodeId: e.nodeId,
              role: node.role,
              vendor: used.vendor,
              model: used.model,
            });
          }
        }
      }
    }
  }
  return {
    sealingByExec,
    finalSealingByNode,
    finalSealedByNode,
    failedDetailByKey,
    gateOpenedSeq,
    usedAis,
    lastWorkSeq,
    lastWorkExecId,
    lastImplSealed,
    lastTestAuthorSealed,
    traversedExhausted,
    runFailedEvent,
  };
};
type Scan = ReturnType<typeof scanLog>;

/** What the work handed in: its summary, the tests written first, each step's answer, the report. */
const workFactsOf = (
  { plan, log, isImpl, lastTreeSha }: Reading,
  scan: Scan,
  customSteps: ReturnType<typeof customStepsOf>,
) => {
  const { sealingByExec, finalSealingByNode, lastWorkSeq, lastWorkExecId } = scan;
  const { lastImplSealed, lastTestAuthorSealed } = scan;
  const lastWorkSealing =
    lastWorkExecId === undefined ? undefined : sealingByExec.get(lastWorkExecId);
  const summary =
    isImpl &&
    isRecord(lastWorkSealing?.data.output) &&
    typeof lastWorkSealing.data.output.summary === "string"
      ? lastWorkSealing.data.output.summary
      : undefined;

  const parsedTestAuthor =
    isImpl && lastTestAuthorSealed?.execId !== undefined
      ? parseTestAuthor(sealingByExec.get(lastTestAuthorSealed.execId)?.data.output)
      : undefined;
  const onlyTestChanges =
    isImpl &&
    lastTestAuthorSealed?.treeSha !== undefined &&
    lastImplSealed?.treeSha !== undefined &&
    lastImplSealed.treeSha === lastTestAuthorSealed.treeSha &&
    lastTreeSha === lastTestAuthorSealed.treeSha &&
    lastTreeSha !== plan.baseTreeSha;
  const testAuthor: DoOutcomeFacts["testAuthor"] =
    parsedTestAuthor === undefined
      ? undefined
      : { ...parsedTestAuthor, ...(onlyTestChanges ? { onlyTestChanges: true as const } : {}) };

  const stepFacts: Array<DoOutcomeStepFact> = [];
  for (const s of customSteps) {
    const sealing = finalSealingByNode.get(`step_${s.id}`);
    if (sealing === undefined) continue;
    if (s.canReject === true) {
      const parsed = parseCheck(sealing.data.port, sealing.data.output);
      if (parsed?.status === "approved") {
        stepFacts.push({
          id: s.id,
          label: s.label,
          ...(parsed.note === undefined ? {} : { note: parsed.note }),
        });
      } else if (parsed?.status === "rejected") {
        stepFacts.push({ id: s.id, label: s.label, problems: parsed.problems });
      }
    } else if (isRecord(sealing.data.output) && typeof sealing.data.output.summary === "string") {
      stepFacts.push({ id: s.id, label: s.label, summary: sealing.data.output.summary });
    }
  }

  let investigation: DoOutcomeFacts["investigation"];
  if (!isImpl) {
    const parsed = parseInvestigation(lastWorkSealing?.data.output);
    if (parsed !== undefined) {
      const lastCheck = [...log]
        .reverse()
        .find((e) => e.type === "exec.sealing" && e.nodeId === "check" && e.seq > lastWorkSeq);
      const check =
        lastCheck?.type === "exec.sealing"
          ? parseCheck(lastCheck.data.port, lastCheck.data.output)
          : undefined;
      investigation = { ...parsed, ...(check === undefined ? {} : { check }) };
    }
  }

  const subjectSha = isImpl ? lastTreeSha : (investigation?.reportSha256 ?? lastTreeSha);
  return { summary, testAuthor, stepFacts, investigation, subjectSha };
};

/** The reports made and the times of the starts after the last work, by node. */
const reportsOf = (log: ReadonlyArray<DurableEvent>, lastWorkSeq: number) => {
  const artifactUriById = new Map<string, string>();
  const lastArtifactByNode = new Map<string, { readonly id: string; readonly uri: string }>();
  const lastStartTsByNode = new Map<string, number>();
  for (const e of log) {
    if (e.type === "artifact.created") {
      artifactUriById.set(e.data.artifact.artifactId, e.data.artifact.uri);
      if (e.nodeId !== undefined && e.seq > lastWorkSeq) {
        lastArtifactByNode.set(e.nodeId, {
          id: e.data.artifact.artifactId,
          uri: e.data.artifact.uri,
        });
      }
    }
    if (e.type === "node.started" && e.nodeId !== undefined && e.seq > lastWorkSeq) {
      lastStartTsByNode.set(e.nodeId, e.ts);
    }
  }
  return { artifactUriById, lastArtifactByNode, lastStartTsByNode };
};

interface ToolSight {
  readonly reading: Reading;
  readonly scan: Scan;
  readonly reports: ReturnType<typeof reportsOf>;
  readonly reportTails: ReadonlyMap<string, string> | undefined;
  /** Filled as the checks are read: a check that passed on another tree alone, and that tree. */
  readonly otherTreeProofs: Map<string, string>;
}

/** How one check stands on the last tree. */
const toolFact = (
  { reading, scan, reports, reportTails, otherTreeProofs }: ToolSight,
  tool: Extract<GraphIR["nodes"][string], { readonly kind: "tool" }>,
  kind: "command" | "test",
  id: string,
  label: string,
): Omit<DoOutcomeCommandFact, "number"> => {
  const { state, enginePlan, first, lastTreeSha, log } = reading;
  const { lastWorkSeq, runFailedEvent } = scan;
  const { artifactUriById, lastArtifactByNode, lastStartTsByNode } = reports;
  const checkId = tool.checkId;
  const validProof = state.run.attestations.findLast(
    (att) =>
      att.kind === "machine_proof" &&
      att.checkId === checkId &&
      att.checkSpecDigest === enginePlan.checkSpecDigests[checkId] &&
      att.toolchainDigest === first.data.env.toolchainDigest &&
      att.depsDigest === first.data.env.depsDigest &&
      att.treeSha === lastTreeSha,
  );
  const lastCheckEvt = [...log]
    .reverse()
    .find(
      (e) =>
        e.seq > lastWorkSeq &&
        ((e.type === "check.finished" && e.data.checkId === checkId) ||
          (e.type === "node.failed" && e.nodeId === tool.id)),
    );
  const startTs = lastStartTsByNode.get(tool.id);
  const durationMs =
    startTs !== undefined && lastCheckEvt !== undefined
      ? Math.max(0, lastCheckEvt.ts - startTs)
      : undefined;
  const reportId =
    lastCheckEvt?.type === "check.finished" && lastCheckEvt.data.reportId !== undefined
      ? lastCheckEvt.data.reportId
      : lastArtifactByNode.get(tool.id)?.id;
  const reportUri =
    reportId !== undefined ? artifactUriById.get(reportId) : lastArtifactByNode.get(tool.id)?.uri;
  const outputTail =
    reportUri !== undefined
      ? reportTails?.get(reportUri)
      : reportId !== undefined
        ? reportTails?.get(reportId)
        : undefined;

  if (validProof !== undefined) {
    return {
      id,
      checkId,
      label,
      kind,
      status: "passed",
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(reportId === undefined ? {} : { reportId }),
      ...(reportUri === undefined ? {} : { reportUri }),
    };
  }
  const other = state.run.attestations.findLast(
    (att) => att.kind === "machine_proof" && att.checkId === checkId && att.treeSha !== lastTreeSha,
  );
  if (other?.kind === "machine_proof") otherTreeProofs.set(checkId, other.treeSha);

  if (lastCheckEvt?.type === "check.finished" && lastCheckEvt.data.status === "fail") {
    return {
      id,
      checkId,
      label,
      kind,
      status: "failed",
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(reportId === undefined ? {} : { reportId }),
      ...(reportUri === undefined ? {} : { reportUri }),
      ...(outputTail === undefined ? {} : { outputTail }),
    };
  }
  if (
    lastCheckEvt?.type === "node.failed" ||
    (lastCheckEvt?.type === "check.finished" && lastCheckEvt.data.status === "inconclusive")
  ) {
    const failure: FailureKind =
      lastCheckEvt.type === "node.failed" ? lastCheckEvt.data.failure : "check_inconclusive";
    const detail = lastCheckEvt.type === "node.failed" ? lastCheckEvt.data.detail : undefined;
    return {
      id,
      checkId,
      label,
      kind,
      status: "unrunnable",
      ...(durationMs === undefined ? {} : { durationMs }),
      failure,
      ...(detail === undefined ? {} : { detail }),
      ...(reportId === undefined ? {} : { reportId }),
      ...(reportUri === undefined ? {} : { reportUri }),
      ...(outputTail === undefined ? {} : { outputTail }),
    };
  }
  if (runFailedEvent?.data.cause?.nodeId === tool.id) {
    return {
      id,
      checkId,
      label,
      kind,
      status: "unrunnable",
      ...(durationMs === undefined ? {} : { durationMs }),
      failure: runFailedEvent.data.failure,
      ...(runFailedEvent.data.cause.detail === undefined
        ? {}
        : { detail: runFailedEvent.data.cause.detail }),
      ...(reportId === undefined ? {} : { reportId }),
      ...(reportUri === undefined ? {} : { reportUri }),
      ...(outputTail === undefined ? {} : { outputTail }),
    };
  }
  return { id, checkId, label, kind, status: "not_run" };
};

/** Tests & command steps on lastTreeSha (reusing attest.ts's machine_proof match criteria). */
const checkFactsOf = (
  reading: Reading,
  scan: Scan,
  commandSteps: ReturnType<typeof commandStepsOf>,
  reportTails: ReadonlyMap<string, string> | undefined,
) => {
  const { plan, log, ir, isChecks, recipe } = reading;
  const allToolNodes = Object.values(ir.nodes).filter(
    (n): n is Extract<GraphIR["nodes"][string], { readonly kind: "tool" }> => n.kind === "tool",
  );
  const commandByNodeId = new Map<string, (typeof commandSteps)[number]>(
    commandSteps.map((c) => [`cmd_${c.id}`, c] as const),
  );
  const testToolNodes = isChecks ? [] : allToolNodes.filter((n) => !commandByNodeId.has(n.id));
  const configuredTests = testToolNodes.map((n) => n.checkId);
  const passedTests: Array<string> = [];
  const failedTests: Array<string> = [];
  const notRunTests: Array<string> = [];
  const otherTreeProofs = new Map<string, string>();
  const sight: ToolSight = {
    reading,
    scan,
    reports: reportsOf(log, scan.lastWorkSeq),
    reportTails,
    otherTreeProofs,
  };

  for (const tool of testToolNodes) {
    const fact = toolFact(sight, tool, "test", tool.checkId, tool.label);
    if (fact.status === "passed") passedTests.push(tool.checkId);
    else if (fact.status === "failed" || fact.status === "unrunnable")
      failedTests.push(tool.checkId);
    else notRunTests.push(tool.checkId);
  }

  let commandFacts: Array<DoOutcomeCommandFact> | undefined;
  // A step that does not run keeps its number, so what runs makes no difference to these.
  const numbered = numberWorkflowSteps(recipe, {
    testFirstActive: true,
    hasTests: true,
    hasReview: true,
    finish: plan.settings.confirm.finish,
    fixes: plan.settings.fixes,
  });
  const numberOf = (step: CommandStep | TestsStep): number =>
    numbered.find((item) => "raw" in item && item.raw === step)!.number;
  if (isChecks) {
    commandFacts = [];
    const testsById = new Map(
      allToolNodes.filter((n) => n.id.startsWith("test_")).map((n) => [n.checkId, n] as const),
    );
    for (const s of recipe.steps) {
      if (s.step === "command") {
        const tool = ir.nodes[`cmd_${s.id}`];
        if (tool?.kind === "tool") {
          commandFacts.push({
            number: numberOf(s),
            ...toolFact(sight, tool, "command", s.id, s.label),
          });
        }
      } else if (s.step === "tests") {
        for (const t of plan.settings.tests ?? []) {
          const tool = testsById.get(t.id);
          if (tool !== undefined) {
            commandFacts.push({
              number: numberOf(s),
              ...toolFact(sight, tool, "test", t.id, tool.label),
            });
          }
        }
      }
    }
  } else if (commandSteps.length > 0) {
    commandFacts = [];
    for (const c of commandSteps) {
      const tool = ir.nodes[`cmd_${c.id}`];
      if (tool?.kind === "tool") {
        commandFacts.push({
          number: numberOf(c),
          ...toolFact(sight, tool, "command", c.id, c.label),
        });
      }
    }
  }
  const allCommandsPassed =
    commandFacts === undefined || commandFacts.every((c) => c.status === "passed");
  return {
    allToolNodes,
    configuredTests,
    passedTests,
    failedTests,
    notRunTests,
    otherTreeProofs,
    commandFacts,
    allCommandsPassed,
  };
};
type Checks = ReturnType<typeof checkFactsOf>;

/** What each reviewer of the councils answered last, or why it has no answer. */
const reviewAnswersOf = (
  { enginePlan, cast, state, log }: Reading,
  councils: ReturnType<typeof councilsNow>,
  missingKeys: ReadonlySet<string>,
  failedDetailByKey: Scan["failedDetailByKey"],
) => {
  const finalAnswers: Array<NonNullable<DoOutcomeFacts["review"]>["finalAnswers"][number]> = [];
  for (const council of reviewsOf(enginePlan, cast, state, log, councils)) {
    for (const { reviews } of council.peers) {
      for (const r of reviews) {
        if (r.submission !== undefined) {
          finalAnswers.push({
            nodeId: r.nodeId,
            vendor: r.vendor,
            status: r.submission.advances ? "approved" : "rejected",
            findingsCount: r.submission.review?.findings.length ?? 0,
          });
        } else {
          const key = nodeKey(r.scope, r.nodeId);
          const failInfo = failedDetailByKey.get(key);
          finalAnswers.push({
            nodeId: r.nodeId,
            vendor: r.vendor,
            status: missingKeys.has(key) ? "missing" : "failed",
            findingsCount: 0,
            ...(failInfo?.detail === undefined ? {} : { detail: failInfo.detail }),
          });
        }
      }
    }
  }
  return finalAnswers;
};

/** Review facts (reusing endOf, missingAt, findingsNow, reviewsOf, doubtsOf, unresolvedAt). */
const reviewFactsOf = (
  reading: Reading,
  { failedDetailByKey }: Scan,
  endSummary: ReturnType<typeof endOf>,
): DoOutcomeFacts["review"] => {
  const { first, ir, cast, enginePlan, state, log } = reading;
  let reviewFacts: DoOutcomeFacts["review"];
  if (first.data.review !== undefined) {
    const missing = missingAt(ir, state.run, log, undefined);
    const missingKeys = new Set(missing.map((m) => nodeKey(m.scope, m.nodeId)));
    const councils = councilsNow(ir, state.run, log, []);
    const found = findingsNow(ir, state.run, log);
    const doubts = new Map(
      doubtsOf(enginePlan, cast, state, log, found).map((d) => [d.asked.id, d]),
    );
    const wordOf = wordsOf(log);

    const finalAnswers = reviewAnswersOf(reading, councils, missingKeys, failedDetailByKey);

    const openIds = new Set<string>();
    const openFindings: Array<NonNullable<DoOutcomeFacts["review"]>["openFindings"][number]> = [];
    for (const group of found?.groups ?? []) {
      const id = group.members[0]!;
      const w = wordOf(id);
      if (w === undefined) continue;
      openIds.add(id);
      const doubt = doubts.get(id);
      openFindings.push({
        id,
        severity: w.finding.severity,
        path: w.finding.path,
        claim: w.finding.claim,
        ...(doubt === undefined
          ? {}
          : {
              verification: {
                answers: doubt.answers.map((a) => ({
                  answer: a.answer,
                  reason: a.reason,
                  vendor: a.by.vendor,
                })),
                ...(doubt.unanswered === undefined ? {} : { unanswered: doubt.unanswered }),
              },
            }),
      });
    }
    const stillOpenPrior = new Set<string>();
    for (const u of unresolvedAt(enginePlan, state)) {
      for (const o of u.open) {
        stillOpenPrior.add(o.id);
        if (!openIds.has(o.id)) {
          const w = wordOf(o.id);
          if (w !== undefined) {
            openIds.add(o.id);
            openFindings.push({
              id: o.id,
              severity: w.finding.severity,
              path: w.finding.path,
              claim: w.finding.claim,
            });
          }
        }
      }
    }
    const resolvedPrior = new Set<string>();
    for (const e of log) {
      if (e.type !== "exec.sealing" || inShadow(e.scope)) continue;
      const rev = reviewIn(e.data.output);
      if (rev === undefined) continue;
      for (const p of rev.prior) {
        if (p.state === "resolved" && !stillOpenPrior.has(p.id)) resolvedPrior.add(p.id);
      }
    }

    reviewFacts = {
      finalAnswers,
      missing,
      openFindings,
      fixedCount: resolvedPrior.size,
      ...(endSummary.unresolved === undefined ? {} : { unresolvedCounts: endSummary.unresolved }),
      ...(endSummary.resolvedByOther === undefined
        ? {}
        : { resolvedByOther: endSummary.resolvedByOther }),
    };
  }
  return reviewFacts;
};

/** Judge fact in the final round (after lastWorkSeq). */
const judgeOf = (
  log: ReadonlyArray<DurableEvent>,
  lastWorkSeq: number,
): DoOutcomeFacts["judge"] => {
  let judge: DoOutcomeFacts["judge"];
  const lastJudgeEvent = [...log]
    .reverse()
    .find(
      (e) =>
        e.nodeId === "judge" &&
        e.seq > lastWorkSeq &&
        (e.type === "exec.sealing" || e.type === "node.failed"),
    );
  if (lastJudgeEvent?.type === "exec.sealing") {
    const port = lastJudgeEvent.data.port;
    if (port === "ask" || port === "skip") {
      const reason =
        isRecord(lastJudgeEvent.data.output) &&
        typeof lastJudgeEvent.data.output.reason === "string"
          ? lastJudgeEvent.data.output.reason
          : undefined;
      judge = { status: port, ...(reason === undefined ? {} : { reason }) };
    }
  } else if (lastJudgeEvent?.type === "node.failed") {
    judge = {
      status: "failed",
      failure: lastJudgeEvent.data.failure,
      ...(lastJudgeEvent.data.detail === undefined ? {} : { detail: lastJudgeEvent.data.detail }),
    };
  }
  return judge;
};

/** Human Gates & exit approval (count pushbacks from raw log because later rounds supersede gates). */
const humanOf = (
  { expected, log, state, lastTreeSha, expectedShip }: Reading,
  { gateOpenedSeq, lastWorkSeq }: Scan,
  subjectSha: string,
  exitApproval: DoExitAnswer | undefined,
  mismatches: Array<string>,
) => {
  const pushbackCount = log.filter(
    (e) => e.type === "gate.resolved" && !inShadow(e.scope) && e.data.port === "pushback",
  ).length;
  const mainResolvedGates = Object.entries(state.run.gates).filter(
    ([, g]) => g.status === "resolved" && !inShadow(g.scope),
  );
  const finalGateEntry = mainResolvedGates.at(-1);

  let human: DoOutcomeFacts["human"];
  let humanApprovedInRun = false;
  if (finalGateEntry !== undefined) {
    const [gateId, gate] = finalGateEntry;
    const openedAt = gateOpenedSeq.get(gateId) ?? 0;
    if (gate.port === "discard" && openedAt > lastWorkSeq) {
      human = {
        source: "gate",
        gateId,
        ...(gate.nodeId === null ? {} : { nodeId: gate.nodeId }),
        port: "discard",
        ...(gate.comment === undefined ? {} : { comment: gate.comment }),
        ...(gate.sourceTreeSha === undefined ? {} : { subjectSha: gate.sourceTreeSha }),
        approvedFinal: false,
      };
    } else if (gate.port === "approve") {
      if (openedAt <= lastWorkSeq) {
        mismatches.push("承認された Gate の後に新しい変更が記録されています");
      } else {
        const verified = shipAttestations(state.run, [], lastTreeSha, expectedShip);
        if (verified !== undefined) {
          humanApprovedInRun = true;
          human = {
            source: "gate",
            gateId,
            ...(gate.nodeId === null ? {} : { nodeId: gate.nodeId }),
            port: "approve",
            ...(gate.comment === undefined ? {} : { comment: gate.comment }),
            subjectSha,
            approvedFinal: true,
          };
        } else {
          const att = state.run.attestations.find(
            (a) => a.kind === "human_approval" && a.gateId === gateId && a.port === "approve",
          );
          if (att?.kind !== "human_approval") {
            mismatches.push(`Gate ${gateId} の承認証跡（human_approval）がありません`);
          } else if (att.sourceTreeSha !== lastTreeSha) {
            mismatches.push(
              `承認された木 (${(att.sourceTreeSha ?? "none").slice(0, 12)}) と最後の木 (${lastTreeSha.slice(0, 12)}) が一致しません`,
            );
          } else {
            mismatches.push(`Gate ${gateId} の承認証跡の policyDigest が一致しません`);
          }
        }
      }
    }
  }

  if (exitApproval !== undefined) {
    if (exitApproval.subjectSha !== subjectSha) {
      mismatches.push(
        `出口承認の対象 (${exitApproval.subjectSha.slice(0, 12)}) が最後の結果 (${subjectSha.slice(0, 12)}) と一致しません`,
      );
    } else if (exitApproval.policyDigest !== expected.policyDigest) {
      mismatches.push("出口承認の policyDigest が現在の plan と一致しません");
    } else {
      human = {
        source: "exit",
        port: exitApproval.decision,
        ...(exitApproval.comment === undefined ? {} : { comment: exitApproval.comment }),
        subjectSha,
        approvedFinal: exitApproval.decision === "approve",
      };
    }
  }
  return { pushbackCount, human, humanApprovedInRun };
};

/** A Run that was cancelled, or has not ended: what it is waiting on. */
const unfinishedOutcome = (
  state: Reading["state"],
  facts: DoOutcomeFacts,
): DoOutcome | undefined => {
  if (state.run.status === "cancelled") {
    return { kind: "stopped", reasons: [CANCELLED], facts };
  }
  if (
    state.run.status === "running" ||
    state.run.status === "created" ||
    state.run.status === "none"
  ) {
    const openGate = Object.entries(state.run.gates).find(([, g]) => g.status === "open");
    if (openGate !== undefined) {
      return { kind: "stopped", reasons: [`Gate の回答待ちです（gateId: ${openGate[0]}）`], facts };
    }
    if (state.run.held !== undefined) {
      return {
        kind: "stopped",
        reasons: [
          `利用枠の回復待ちです（${state.run.held.mode === "suspended" ? "中断" : "待機"}: ${state.run.held.parts.length} 件）`,
        ],
        facts,
      };
    }
    return { kind: "stopped", reasons: ["Run はまだ完了していません"], facts };
  }
  return undefined;
};

/** The outcome of a `checks` flow that ended: every check ran and passed, or which did not. */
const checksOutcome = (
  { state }: Reading,
  { runFailedEvent }: Scan,
  commandFacts: Checks["commandFacts"],
  facts: DoOutcomeFacts,
): DoOutcome => {
  const items = commandFacts ?? [];
  const unrunnable = items.filter((c) => c.status === "unrunnable" || c.status === "not_run");
  const failed = items.filter((c) => c.status === "failed");
  if (unrunnable.length > 0) {
    return {
      kind: "failed",
      reasons: unrunnable.map((c) =>
        c.status === "not_run"
          ? `${c.label}: 実行されませんでした`
          : `${c.label}: 動かせませんでした（${failureLabelJa(c.failure)}${c.detail ? ` — ${c.detail}` : ""}）`,
      ),
      facts,
    };
  }
  if (failed.length > 0) {
    return {
      kind: "checks_failed",
      reasons: failed.map((c) => `${c.label}: 不合格`),
      facts,
    };
  }
  if (state.run.status === "failed") {
    return {
      kind: "failed",
      reasons: [
        `検査工程が失敗しました（${runFailedEvent?.data.failure ?? state.run.failure ?? "unknown"}）`,
      ],
      facts,
    };
  }
  return { kind: "deliver", reasons: [], facts };
};

/**
 * A Run that failed: the failure to report, or "judge_only" when the judge alone failed after
 * all before it went well, or nothing when the budget ran out (an exhausted Run is asked about).
 */
const failedRunOutcome = (
  { first, ir, state, isImpl, specFinishMode }: Reading,
  { runFailedEvent, failedDetailByKey }: Scan,
  { roundsCustomSteps }: Round,
  { allCommandsPassed, passedTests, configuredTests }: Checks,
  facts: DoOutcomeFacts,
): DoOutcome | "judge_only" | undefined => {
  const { judge } = facts;
  const cause = runFailedEvent?.data.cause;
  const failure = state.run.failure ?? runFailedEvent?.data.failure;
  const unsafeFailure =
    failure === "cancelled" || failure === "sandbox_violation" || failure === "secret_detected";

  // Only rescue a failed judge when every prior stage in its round succeeded cleanly.
  const reviewOk =
    !isImpl ||
    first.data.review === undefined ||
    Object.keys(ir.pars).every(
      (parId) => state.trail.joined[nodeKey(cause?.scope ?? [], parId)] !== undefined,
    );
  const roundsCustomOk = roundsCustomSteps.every((s) => {
    const v = state.run.nodes[nodeKey(cause?.scope ?? [], `step_${s.id}`)];
    return (
      v?.status === "completed" &&
      (s.canReject === true ? v.port === "approved" : v.port === "done")
    );
  });
  const isJudgeOnlyFailure =
    cause?.why === "node_failed" &&
    cause.nodeId === "judge" &&
    !unsafeFailure &&
    specFinishMode === "auto" &&
    judge?.status === "failed" &&
    roundsCustomOk &&
    allCommandsPassed &&
    (isImpl
      ? state.run.nodes[nodeKey(cause.scope, "impl")]?.status === "completed" &&
        passedTests.length === configuredTests.length &&
        reviewOk
      : state.run.nodes[nodeKey(cause.scope, "investigate")]?.status === "completed" &&
        state.run.nodes[nodeKey(cause.scope, "check")]?.port === "approved");

  if (isJudgeOnlyFailure) return "judge_only";
  if (cause?.why !== "budget") {
    const nodeLabel = cause?.nodeId ?? "unknown";
    const detail =
      cause?.detail ??
      (cause ? failedDetailByKey.get(nodeKey(cause.scope, cause.nodeId))?.detail : undefined);
    const reason = withGeminiHomeBusyHint(
      cause?.nodeId === "test_author"
        ? `テストを先に作る工程（test_author）が失敗しました（${failureLabelJa(failure)}${detail ? ` — ${detail}` : ""}）`
        : `工程が失敗しました（${nodeLabel}: ${failure ?? "unknown"}${detail ? ` — ${detail}` : ""}）`,
    );
    return { kind: "failed", reasons: [reason], facts };
  }
  return undefined;
};

/** The writers and the rejecting steps of the last round ended as a result to hand over needs. */
const roundMismatches = (
  { state, isImpl, lastTreeSha }: Reading,
  { finalSealedByNode, finalSealingByNode }: Scan,
  { roundsWriters, roundsRejecters, finalRoundKey }: Round,
  {
    exhausted,
    rescuedJudgeFailure,
  }: {
    readonly exhausted: boolean;
    readonly rescuedJudgeFailure: boolean;
  },
  mismatches: Array<string>,
): void => {
  // Require every writer in the final round to seal & complete, and match the last writer's tree.
  if (isImpl && (state.run.status === "completed" || rescuedJudgeFailure)) {
    for (const w of roundsWriters) {
      const nodeId = w.step === "implement" ? "impl" : `step_${w.id}`;
      const sealed = finalSealedByNode.get(nodeId);
      const view = state.run.nodes[finalRoundKey(nodeId)];
      if (sealed === undefined) {
        mismatches.push(
          w.step === "implement"
            ? "実装（impl）の完了記録（exec.sealed）がありません"
            : `手順「${w.label}」（${nodeId}）の完了記録（exec.sealed）がありません`,
        );
      } else if (view !== undefined && view.status !== "completed") {
        mismatches.push(
          w.step === "implement"
            ? "実装（impl）が最後の周回で完了していません"
            : `手順「${w.label}」（${nodeId}）が最後の周回で完了していません`,
        );
      }
    }
    const lastWriter = roundsWriters.at(-1);
    if (lastWriter !== undefined) {
      const lastWriterId = lastWriter.step === "implement" ? "impl" : `step_${lastWriter.id}`;
      const lastWriterSealed = finalSealedByNode.get(lastWriterId);
      if (
        lastWriterSealed !== undefined &&
        lastWriterSealed.treeSha !== undefined &&
        lastWriterSealed.treeSha !== lastTreeSha
      ) {
        mismatches.push(
          lastWriter.step === "implement"
            ? `最後の木 (${lastTreeSha.slice(0, 12)}) が実装（impl）の封印した木 (${lastWriterSealed.treeSha.slice(0, 12)}) と一致しません`
            : `最後の木 (${lastTreeSha.slice(0, 12)}) が最後に書き換えた手順「${lastWriter.label}」（${lastWriterId}）の封印した木 (${lastWriterSealed.treeSha.slice(0, 12)}) と一致しません`,
        );
      }
    }
  }

  // Require every canReject custom step to be approved in the final round (unless exhausted).
  if (!exhausted && (state.run.status === "completed" || rescuedJudgeFailure)) {
    for (const r of roundsRejecters) {
      const nodeId = `step_${r.id}`;
      const view = state.run.nodes[finalRoundKey(nodeId)];
      const sealing = finalSealingByNode.get(nodeId);
      if (
        view?.status !== "completed" ||
        view.port !== "approved" ||
        sealing?.data.port !== "approved"
      ) {
        mismatches.push(
          `手順「${r.label}」（${nodeId}）が最後の周回で合格（approved）していません`,
        );
      }
    }
  }
};

/** The proofs and the approval the facts need, when the Run did not run out of tries. */
const proofMismatches = (
  { plan, state, isImpl, specFinishMode, lastTreeSha, expectedShip }: Reading,
  { allToolNodes, configuredTests, passedTests, otherTreeProofs, commandFacts }: Checks,
  facts: DoOutcomeFacts,
  humanApprovedInRun: boolean,
  mismatches: Array<string>,
): void => {
  const { exhausted, judge, human, risk: effectiveRisk } = facts;
  // Verify evidence consistency on non-exhausted runs (reusing shipAttestations when gate-approved).
  if (!exhausted) {
    if (isImpl) {
      for (const checkId of configuredTests) {
        if (!passedTests.includes(checkId)) {
          const otherSha = otherTreeProofs.get(checkId);
          mismatches.push(
            otherSha !== undefined
              ? `テスト ${checkId} の合格証跡が別の木 (${otherSha.slice(0, 12)}) のもので、最後の木 (${lastTreeSha.slice(0, 12)}) と一致しません`
              : `テスト ${checkId} が最後の木 (${lastTreeSha.slice(0, 12)}) で通った証跡がありません`,
          );
        }
      }
    }
    for (const c of commandFacts ?? []) {
      if (c.status !== "passed") {
        const otherSha = otherTreeProofs.get(c.checkId);
        mismatches.push(
          otherSha !== undefined
            ? `コマンド「${c.label}」（${c.checkId}）の合格証跡が別の木 (${otherSha.slice(0, 12)}) のもので、最後の木 (${lastTreeSha.slice(0, 12)}) と一致しません`
            : `コマンド「${c.label}」（${c.checkId}）が最後の木 (${lastTreeSha.slice(0, 12)}) で通った証跡がありません`,
        );
      }
    }
    const allRequiredCheckIds = allToolNodes.map((n) => n.checkId);
    if (
      isImpl &&
      humanApprovedInRun &&
      shipAttestations(state.run, allRequiredCheckIds, lastTreeSha, expectedShip) === undefined
    ) {
      mismatches.push("shipAttestations による承認・テスト証跡の検証に通りませんでした");
    }
  }

  if (!exhausted && state.run.status === "completed") {
    if (specFinishMode === "always" && human?.approvedFinal !== true) {
      mismatches.push("confirm.finish=always ですが、最後の結果への人の承認がありません");
    }
    if (specFinishMode === "auto") {
      if (judge?.status === "ask" && human?.approvedFinal !== true) {
        mismatches.push("判断役が ask と答えましたが、最後の結果への人の承認がありません");
      } else if (judge === undefined && human?.approvedFinal !== true) {
        mismatches.push("判断役の答えがログに記録されていません");
      }
    }
  }

  if (isImpl && lastTreeSha !== plan.baseTreeSha && effectiveRisk === undefined) {
    mismatches.push("変更ファイルと危険度（protectedHits）の計算結果がありません");
  }
};

/** The outcome when the owner must be asked, or nothing when there is no reason to ask. */
const askOutcome = (
  { isImpl }: Reading,
  facts: DoOutcomeFacts,
  rescuedJudgeFailure: boolean,
  dependencies: DependencyNews | undefined,
): DoOutcome | undefined => {
  const { exhausted, judge, human, risk: effectiveRisk } = facts;
  // Exactly 4 mandatory ask triggers when the owner has not approved the final tree/report.
  if (human?.approvedFinal !== true) {
    const askTriggers: Array<AskTrigger> = [];
    const askReasons: Array<string> = [];
    if (isImpl && effectiveRisk !== undefined && effectiveRisk.protectedHits.length > 0) {
      askTriggers.push("protected_paths");
      askReasons.push(
        `触ってはいけない場所（protectedPaths）に変更があります: ${effectiveRisk.protectedHits.join(", ")}`,
      );
    }
    if (exhausted) {
      askTriggers.push("exhausted");
      askReasons.push("やり直しの上限まで試しても合格しませんでした");
    }
    if (rescuedJudgeFailure || judge?.status === "failed") {
      askTriggers.push("judge_failed");
      askReasons.push(
        withGeminiHomeBusyHint(
          `承認要否を判断する AI が失敗して答えがありません（${judge?.failure ?? "failed"}${judge?.detail ? `: ${judge.detail}` : ""}）`,
        ),
      );
    }
    // A workflow may have no check that would have found it.
    if (dependencies?.kind === "unsettled") {
      askTriggers.push("dependencies");
      askReasons.push(unsettledReason(dependencies.reasons));
    }
    if (askTriggers.length > 0) {
      return { kind: "ask", reasons: askReasons, askTriggers, facts };
    }
  }
  return undefined;
};

/** The risk of the change: the one handed in, or none at all for a tree that did not change. */
const riskOf = (
  { plan, isImpl, lastTreeSha }: Reading,
  risk: GateRiskReport | undefined,
): GateRiskReport | undefined =>
  isImpl
    ? (risk ??
      (lastTreeSha === plan.baseTreeSha
        ? {
            tier: "tier0",
            reasons: ["no file changes"],
            changedPaths: [],
            deletedPaths: [],
            protectedHits: [],
          }
        : undefined))
    : undefined;

const approvalModeOf = (
  human: DoOutcomeFacts["human"],
  judge: DoOutcomeFacts["judge"],
  specFinishMode: Reading["specFinishMode"],
): DoOutcomeFacts["approvalMode"] =>
  human?.approvedFinal === true
    ? human.source === "gate"
      ? "human_gate"
      : "human_exit"
    : judge?.status === "skip"
      ? "judge_skip"
      : specFinishMode === "never"
        ? "finish_never"
        : "none";

/** Decides the one outcome from the facts, once the Run is known to be the plan's own. */
const outcomeOf = (
  reading: Reading,
  scan: Scan,
  round: Round,
  checks: Checks,
  facts: DoOutcomeFacts,
  humanApprovedInRun: boolean,
  mismatches: Array<string>,
  dependencies: DependencyNews | undefined,
): DoOutcome => {
  const { plan, state, isImpl, isChecks, lastTreeSha } = reading;
  const { human, exhausted } = facts;
  const unfinished = unfinishedOutcome(state, facts);
  if (unfinished !== undefined) return unfinished;
  if (isChecks) return checksOutcome(reading, scan, checks.commandFacts, facts);

  const failedRun =
    state.run.status === "failed"
      ? failedRunOutcome(reading, scan, round, checks, facts)
      : undefined;
  if (failedRun !== undefined && failedRun !== "judge_only") return failedRun;
  const rescuedJudgeFailure = failedRun === "judge_only";

  // Discarded by human (at Gate last or exit).
  if (human?.port === "discard") {
    return { kind: "discarded", reasons: ["人が破棄を選びました"], facts };
  }

  roundMismatches(reading, scan, round, { exhausted, rescuedJudgeFailure }, mismatches);
  proofMismatches(reading, checks, facts, humanApprovedInRun, mismatches);

  if (mismatches.length > 0) {
    return { kind: "failed", reasons: mismatches, mismatches, facts };
  }

  const ask = askOutcome(reading, facts, rescuedJudgeFailure, dependencies);
  if (ask !== undefined) return ask;

  if (isImpl && lastTreeSha === plan.baseTreeSha) {
    return { kind: "empty", reasons: ["ファイルの変更が 1 つもありません"], facts };
  }

  return { kind: "deliver", reasons: [], facts };
};

/** Evaluates a Run's durable event log against its saved plan and returns a single exit outcome. */
export const evaluateDoOutcome = (input: DoOutcomeInput): DoOutcome => {
  const { plan, expected, log, risk, dependencies, exitApproval, reportTails } = input;
  const endedAt = log.at(-1)?.ts ?? 0;
  const [first] = log;
  const baseFail = (
    reasons: ReadonlyArray<string>,
    mismatches?: ReadonlyArray<string>,
  ): DoOutcome => ({
    kind: "failed",
    reasons,
    ...(mismatches === undefined ? {} : { mismatches }),
    facts: emptyFacts(plan, expected.policyDigest, endedAt),
  });

  if (first?.type !== "run.created") {
    return baseFail(["Run のログに run.created がありません"]);
  }

  const { mismatches, isChecks, specFinishMode, recipe, customSteps, commandSteps } =
    checkAgainstPlan(plan, expected, first);

  const ir = first.data.graph as GraphIR;
  const cast = first.data.cast as Cast;
  const enginePlan = planOf(ir, first.data.policyDigest, first.data.env, first.data.mode);
  if (enginePlan === undefined) {
    mismatches.push("run.created のグラフから検査計画（Plan）を組み立てられません");
  }
  if (mismatches.length > 0 || enginePlan === undefined) {
    return baseFail(mismatches, mismatches);
  }

  const state = foldEvents(first.runId, log);
  const isImpl = plan.request.flow === "implement";
  const lastTreeSha = treeFor(enginePlan, state, [], "main");
  const expectedShip = {
    policyDigest: expected.policyDigest,
    toolchainDigest: first.data.env.toolchainDigest,
    depsDigest: first.data.env.depsDigest,
    checkSpecDigests: enginePlan.checkSpecDigests,
  };

  const reading: Reading = {
    plan,
    expected,
    log,
    first,
    ir,
    cast,
    enginePlan,
    state,
    isImpl,
    isChecks,
    specFinishMode,
    recipe,
    lastTreeSha,
    expectedShip,
  };
  const round = finalRoundOf(reading);
  const scan = scanLog(reading, round);
  const { traversedExhausted, runFailedEvent, usedAis } = scan;
  const { summary, testAuthor, stepFacts, investigation, subjectSha } = workFactsOf(
    reading,
    scan,
    customSteps,
  );
  const checks = checkFactsOf(reading, scan, commandSteps, reportTails);
  const { configuredTests, passedTests, failedTests, notRunTests, commandFacts } = checks;
  const stops = stopsOf(log);
  const reviewFacts = reviewFactsOf(reading, scan, endOf(log));
  const judge = judgeOf(log, scan.lastWorkSeq);
  const { pushbackCount, human, humanApprovedInRun } = humanOf(
    reading,
    scan,
    subjectSha,
    exitApproval,
    mismatches,
  );

  const exhausted =
    stops.length > 0 || traversedExhausted || runFailedEvent?.data.cause?.why === "budget";
  const effectiveRisk = riskOf(reading, risk);
  const approvalMode = approvalModeOf(human, judge, specFinishMode);

  const facts: DoOutcomeFacts = {
    runId: plan.runId,
    flow: plan.request.flow,
    ...(plan.workflow === undefined ? {} : { workflow: { name: plan.workflow.name } }),
    ...(stepFacts.length === 0 ? {} : { steps: stepFacts }),
    ...(commandFacts === undefined ? {} : { commands: commandFacts }),
    baseTreeSha: plan.baseTreeSha,
    lastTreeSha,
    subjectSha,
    policyDigest: expected.policyDigest,
    endedAt,
    ...(summary === undefined ? {} : { summary }),
    ...(testAuthor === undefined ? {} : { testAuthor }),
    ...(investigation === undefined ? {} : { investigation }),
    tests: {
      configured: configuredTests,
      passed: passedTests,
      failed: failedTests,
      notRun: notRunTests,
    },
    ...(reviewFacts === undefined ? {} : { review: reviewFacts }),
    ...(judge === undefined ? {} : { judge }),
    ...(human === undefined ? {} : { human }),
    pushbackCount,
    approvalMode,
    exhausted,
    stops,
    usedAis,
    ...(effectiveRisk === undefined ? {} : { risk: effectiveRisk }),
    ...(dependencies === undefined || dependencies.kind === "none" ? {} : { dependencies }),
  };

  if (mismatches.length > 0) {
    return { kind: "failed", reasons: mismatches, mismatches, facts };
  }

  return outcomeOf(
    reading,
    scan,
    round,
    checks,
    facts,
    humanApprovedInRun,
    mismatches,
    dependencies,
  );
};
