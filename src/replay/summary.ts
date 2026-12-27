import type { UsageTally } from "../capture/schema.ts";
import { aiRolesOf, usageOf } from "../capture/usage.ts";
import { inShadow } from "../engine/attest.ts";
import type { GraphIR } from "../ir/types.ts";
import { verifierOf } from "../ir/verify.ts";
import type { Vendor } from "../ir/types.ts";
import type {
  DurableEvent,
  FailureKind,
  GateContext,
  HeldPart,
  RunHeld,
  Seg,
} from "../schema/types.ts";
import { type ToldFindings, toldAt } from "../surface/findings.ts";
import { itemGone } from "../engine/tree.ts";
import { missingCount } from "../surface/held.ts";
import { type Stop, stopsOf } from "../surface/stops.ts";
import { recordedOf } from "./estimate.ts";

/*
 * What a run came to by its first Gate (docs/design/m4-council-replay.md §4), read from its log
 * alone: the same of a replay and of the run it replays, whose rest a replay has nothing like.
 */

type Created = Extract<DurableEvent, { readonly type: "run.created" }>;

type RunEnd =
  | {
      readonly _tag: "gate";
      readonly nodeId: string;
      readonly tier?: string;
      /** The files changed and deleted; absent when nobody looked. */
      readonly changed?: ReadonlyArray<string>;
      /** How many AIs gave no answer for want of a quota, listed or not. */
      readonly missing?: number;
    }
  | {
      readonly _tag: "stopped";
      readonly status: "completed" | "failed" | "cancelled";
      readonly failure?: FailureKind;
      readonly nodeId?: string;
      readonly why?: string;
    }
  /** `held`: a quota stopped it, and somebody is to take it on. */
  | { readonly _tag: "unfinished"; readonly held?: RunHeld };

/**
 * What a cast's own work comes to, as opposed to a login, a quota, a tool or a box that broke:
 * another try there would say more of the cast.
 */
const OF_THE_CAST: ReadonlySet<FailureKind | undefined> = new Set<FailureKind>([
  "timeout",
  "idle_stalled",
  "no_submit",
  "schema_unmet",
  "refusal",
  "secret_detected",
  "budget_exceeded",
]);

/** Whether a run that is over came to that end by its cast: only then it is a result of it. */
export const isOwnEnd = (end: RunEnd): boolean =>
  end._tag === "gate" ||
  (end._tag === "stopped" &&
    (end.status === "completed" ||
      (end.status === "failed" && end.why !== "defect" && OF_THE_CAST.has(end.failure))));

type Started = Extract<DurableEvent, { readonly type: "node.started" }>["data"];

/** The AI that did what the role's own was to: the cast names another. */
export interface StandIn {
  readonly vendor: Vendor;
  readonly model: string;
}
export const standInOf = (binding: Started["binding"]): { readonly standIn?: StandIn } =>
  binding === undefined || binding.index === 0
    ? {}
    : { standIn: { vendor: binding.vendor, model: binding.model } };

/** The last word of an AI of a council. */
interface Word {
  readonly nodeId: string;
  readonly role: string;
  /** The item it looked at, in a map. */
  readonly item?: string;
  /** Its port, or how it failed; absent for one that is missing, or that said nothing of the tree asked for. */
  readonly outcome?: string;
  /** Why it gave no answer on what the Gate shows; one of an earlier round is not told. */
  readonly missing?: HeldPart["why"];
  /** Absent: the role's own AI gave it, or nobody did. */
  readonly standIn?: StandIn;
}

export interface RunSummary {
  readonly runId: string;
  /** Unix ms. */
  readonly startedAt: number;
  readonly env: Created["data"]["env"];
  readonly end: RunEnd;
  /** Each check of the main line, its results in turn. */
  readonly checks: ReadonlyArray<{
    readonly checkId: string;
    readonly results: ReadonlyArray<"pass" | "fail" | "inconclusive">;
    /** Which of them, by their number, are a pass from before: nothing was run for them. */
    readonly reused?: ReadonlyArray<number>;
  }>;
  readonly rounds: ReadonlyArray<{ readonly loop: string; readonly rounds: number }>;
  /** Why its loops ended without passing; empty too where its reviews had no settings. */
  readonly stops: ReadonlyArray<Stop>;
  /** Each reviewer of the main line. */
  readonly reviews: ReadonlyArray<Word>;
  /** How many more are missing than the Gate had room to name. */
  readonly moreMissing?: number;
  /** Whatever AI began on a stand-in, by its role, each once; absent where none did. */
  readonly standIns?: ReadonlyArray<StandIn & { readonly role: string }>;
  /** Each verifier that was asked: it adds a word to a finding, and reviews nothing. */
  readonly verifiers: ReadonlyArray<Word>;
  /** How the reviews met, as its Gate has it; absent when nothing was put together. */
  readonly findings?: GateContext["findings"];
  /** The same in the reviews' own words. */
  readonly told?: ToldFindings;
  readonly usage: UsageTally;
  readonly elapsedMs: number;
  /** How much of it a quota was waited for. */
  readonly waitedMs: number;
  /** What the human said at that Gate; never of a replay, which asks nobody. */
  readonly answer?: { readonly port: string; readonly comment?: string };
}

const endOf = (events: ReadonlyArray<DurableEvent>): RunEnd => {
  const last = events.at(-1)!;
  switch (last.type) {
    case "gate.opened": {
      const { risk, missing } = last.data;
      return {
        _tag: "gate",
        nodeId: last.nodeId ?? "",
        ...(risk === undefined
          ? {}
          : { tier: risk.tier, changed: [...risk.changedPaths, ...risk.deletedPaths] }),
        ...(missing === undefined ? {} : { missing: missingCount(missing) }),
      };
    }
    case "run.completed":
      return { _tag: "stopped", status: "completed" };
    case "run.cancelled":
      return { _tag: "stopped", status: "cancelled" };
    case "run.failed": {
      const { failure, cause } = last.data;
      return {
        _tag: "stopped",
        status: "failed",
        failure,
        ...(cause === undefined ? {} : { nodeId: cause.nodeId, why: cause.why }),
      };
    }
    case "run.held":
      return last.data.mode === "suspended"
        ? { _tag: "unfinished", held: last.data }
        : { _tag: "unfinished" };
    default:
      return { _tag: "unfinished" };
  }
};

const itemOf = (scope: ReadonlyArray<Seg>): string =>
  scope.flatMap((seg) => (seg.kind === "map" ? [seg.key] : [])).join(" / ");
/** One reviewer, of one item. */
const placeOf = (nodeId: string, item: string): string => JSON.stringify([nodeId, item]);

interface Heard {
  readonly scope: ReadonlyArray<Seg>;
  readonly word: Word;
}

const push = <K, V>(map: Map<K, Array<V>>, key: K, value: V) =>
  map.set(key, [...(map.get(key) ?? []), value]);

/**
 * Of a whole log, its run.created first; undefined of anything else. `at`: up to that Gate, where
 * it is not the first that counts.
 */
export const summaryOf = (
  log: ReadonlyArray<DurableEvent>,
  at?: string,
): RunSummary | undefined => {
  const [created] = log;
  if (created?.type !== "run.created") return undefined;
  const gateAt = log.findIndex(
    (e) => e.type === "gate.opened" && (at === undefined || e.data.gateId === at),
  );
  const events = gateAt === -1 ? log : log.slice(0, gateAt + 1);
  const { nodes } = created.data.graph as GraphIR;
  const order = Object.keys(nodes);
  const roles = aiRolesOf(created.data.graph);

  const checks = new Map<string, Array<"pass" | "fail" | "inconclusive">>();
  const reused = new Map<string, Array<number>>();
  const rounds = new Map<string, number>();
  const ranOn = new Map<string, Started["binding"]>();
  const standIns = new Map<string, StandIn & { readonly role: string }>();
  const reviews = new Map<string, Heard>();
  const verifiers = new Map<string, Heard>();
  let waitedMs = 0;
  events.forEach((e, i) => {
    if (e.type === "run.held" && (e.data.parts.length > 0 || e.data.mode === "suspended"))
      waitedMs += (events[i + 1]?.ts ?? e.ts) - e.ts;
    if (e.type === "node.started") {
      const { standIn } = standInOf(e.data.binding);
      const role = roles.get(e.nodeId!);
      if (standIn !== undefined && role !== undefined)
        standIns.set(JSON.stringify([role, standIn]), { role, ...standIn });
    }
    if (inShadow(e.scope)) return;
    for (const seg of e.scope)
      if (seg.kind === "loop")
        rounds.set(seg.node, Math.max(rounds.get(seg.node) ?? 0, seg.iteration));
    if (e.type === "check.finished") {
      const { checkId, status } = e.data;
      push(checks, checkId, status);
      // Its proof is written at once with it (runTool).
      const next = events[i + 1];
      if (next?.type === "proof.issued" && next.data.reusedFrom !== undefined)
        push(reused, checkId, checks.get(checkId)!.length - 1);
    }
    if (e.type === "node.started" && e.execId !== undefined) ranOn.set(e.execId, e.data.binding);
    // What was said of an item that is gone is no answer on what the Gate shows.
    if (e.type === "map.expanded")
      for (const words of [reviews, verifiers])
        for (const [place, { scope }] of words)
          if (itemGone(scope, e.nodeId!, e.scope, e.data.keys)) words.delete(place);
    if (e.type !== "node.completed" && e.type !== "node.failed") return;
    const nodeId = e.nodeId!;
    const role = roles.get(nodeId);
    if (role === undefined || nodes[nodeId]?.station !== "council_room") return;
    const isVerifier = verifierOf(nodes[nodeId]) !== undefined;
    // One with nothing to look at is passed over, and no AI is started.
    if (isVerifier && e.type === "node.completed" && e.execId === undefined) return;
    const item = itemOf(e.scope);
    (isVerifier ? verifiers : reviews).set(placeOf(nodeId, item), {
      scope: e.scope,
      word: {
        nodeId,
        role,
        ...(item === "" ? {} : { item }),
        outcome: e.type === "node.completed" ? e.data.port : e.data.failure,
        ...standInOf(ranOn.get(e.execId ?? "")),
      },
    });
  });
  const opened = log[gateAt];
  const { gateId, findings, missing } = opened?.type === "gate.opened" ? opened.data : {};
  // What one said of an earlier tree is no answer on the tree the Gate shows.
  for (const { nodeId, scope, why } of missing?.parts ?? []) {
    const role = roles.get(nodeId);
    if (role === undefined || nodes[nodeId]?.station !== "council_room") continue;
    const item = itemOf(scope);
    reviews.set(placeOf(nodeId, item), {
      scope,
      word: { nodeId, role, ...(item === "" ? {} : { item }), missing: why },
    });
  }
  const told = findings === undefined ? undefined : toldAt(log, gateId!);
  const answer = log.find(
    (e): e is Extract<DurableEvent, { readonly type: "gate.resolved" }> =>
      e.type === "gate.resolved" && e.data.gateId === gateId,
  );
  return {
    runId: created.runId,
    startedAt: created.ts,
    env: created.data.env,
    end: endOf(events),
    checks: [...checks].map(([checkId, results]) => ({
      checkId,
      results,
      ...(reused.has(checkId) ? { reused: reused.get(checkId)! } : {}),
    })),
    stops: stopsOf(events),
    rounds: [...rounds].map(([loop, count]) => ({ loop, rounds: count })),
    // As the graph has them, so that the runs of a comparison say them in one order.
    reviews: [...reviews.values()]
      .map(({ word }) => word)
      .toSorted((a, b) => order.indexOf(a.nodeId) - order.indexOf(b.nodeId)),
    ...(missing?.more === undefined ? {} : { moreMissing: missing.more }),
    ...(standIns.size === 0 ? {} : { standIns: [...standIns.values()] }),
    verifiers: [...verifiers.values()].map(({ word }) => word),
    ...(findings === undefined ? {} : { findings }),
    ...(told === undefined ? {} : { told }),
    usage: recordedOf(usageOf(events, roles), new Set(roles.keys()), "whole")!,
    elapsedMs: events.at(-1)!.ts - created.ts,
    waitedMs,
    ...(answer === undefined
      ? {}
      : {
          answer: {
            port: answer.data.port,
            ...(answer.data.comment === undefined ? {} : { comment: answer.data.comment }),
          },
        }),
  };
};
