import { canonicalScope, initialRunState, nodeKey, reduceRun } from "../reducer/reduce-run.ts";
import type { RunState } from "../reducer/types.ts";
import type { DurableEvent, Seg } from "../schema/types.ts";
import { PREEXISTING } from "../ir/expand-review.ts";
import { priorLine, type ReviewV1 } from "../ir/findings.ts";
import { reviewIn } from "../ir/review-in.ts";
import type { Vendor } from "../ir/types.ts";
import type { AccountCut, QuotaSettings } from "../quota/choose.ts";
import { isModelWindow } from "../quota/window.ts";

/*
 * What the engine needs beyond RunState, folded from the durable log alone
 * (docs/design/m2-w0c-engine.md §2-2, D1, C5). Every entry is a raw fact of an
 * event; nothing here reads the GraphIR, so whether a seal was a write is decided
 * later, by `decide`, against the Plan.
 */

type Started = Extract<DurableEvent, { readonly type: "node.started" }>["data"];

interface Sealed {
  readonly scope: ReadonlyArray<Seg>;
  readonly nodeId: string;
  readonly treeSha: string;
  readonly seq: number;
}

/** An AI cut by its quota: what the choice of the next binding goes by. */
interface Cut extends AccountCut {
  /** `nodeKey(scope, nodeId)` of the node it was. */
  readonly key: string;
  /** The execution that was cut. */
  readonly execId?: string;
  readonly vendor: Vendor;
  readonly accountId: string;
  /** The one model it was of, where its account has more left for others. */
  readonly model?: string;
}

/** What a review said that the rounds after it go by. */
interface Said {
  readonly findings: ReadonlyArray<
    Pick<ReviewV1["findings"][number], "severity" | "origin" | "path" | "category" | "claim"> & {
      /** What it takes in the prompt of a review that is asked of it again. */
      readonly bytes: number;
    }
  >;
  readonly prior: ReadonlyArray<Pick<ReviewV1["prior"][number], "id" | "state">>;
}

interface Trail {
  /** Edges taken, keyed by `traversalKey(scope, edgeId)`. */
  readonly traversed: Readonly<Record<string, true>>;
  /** Joined pars, keyed by `nodeKey(scope, parId)`; the value is `join.resolved`'s port. */
  readonly joined: Readonly<Record<string, string>>;
  /** Expanded maps, keyed by `nodeKey(scope, mapId)`. */
  readonly mapKeys: Readonly<Record<string, ReadonlyArray<string>>>;
  /**
   * Per loop instance (`nodeKey(parentScope, loopId)`): the humanRound in force and the
   * iteration it began at, so the automatic repeats of the round are `iteration - start`.
   */
  readonly rounds: Readonly<
    Record<string, { readonly humanRound: number; readonly start: number }>
  >;
  /** Every `exec.sealed`, keyed by execId. */
  readonly sealed: Readonly<Record<string, Sealed>>;
  /** `node.started` events that carry an execId. */
  readonly execCount: number;
  /** `gate.opened` events. */
  readonly gateCount: number;
  /** What to do when a quota runs out; absent in a run that recorded nothing of it. */
  readonly quota?: QuotaSettings;
  /** Every time an AI was cut by its quota, in the order of the log. */
  readonly cuts: ReadonlyArray<Cut>;
  /** By execId, whether all the windows it was told are used up were one model's alone. */
  readonly modelOnly?: Readonly<Record<string, boolean>>;
  /** The nodes the run goes on without, keyed by `nodeKey(scope, nodeId)`. */
  readonly missed: Readonly<Record<string, true>>;
  /** What the run says of its reviews; absent in a run that recorded nothing of them. */
  readonly review?: {
    readonly stopWhenUnchanged: number;
    readonly preexisting: "reject" | "note";
  };
  /** What was submitted in the form of a review, by execId; only in a run with `review`. */
  readonly said?: Readonly<Record<string, Said>>;
  /** The candidate an execution runs on, by execId, where its node.started names one. */
  readonly bindings: Readonly<Record<string, Started["binding"]>>;
}

export interface EngineState {
  readonly run: RunState;
  readonly trail: Trail;
}

export const traversalKey = (scope: ReadonlyArray<Seg>, edgeId: string): string =>
  JSON.stringify([canonicalScope(scope), edgeId]);

const emptyTrail: Trail = {
  traversed: {},
  joined: {},
  mapKeys: {},
  rounds: {},
  sealed: {},
  execCount: 0,
  gateCount: 0,
  cuts: [],
  missed: {},
  bindings: {},
};

export const initialEngineState = (runId: string): EngineState => ({
  run: initialRunState(runId),
  trail: emptyTrail,
});

const stepTrail = (trail: Trail, event: DurableEvent): Trail => {
  switch (event.type) {
    case "edge.traversed":
      return {
        ...trail,
        traversed: { ...trail.traversed, [traversalKey(event.scope, event.data.edgeId)]: true },
      };
    case "join.resolved":
      return {
        ...trail,
        joined: { ...trail.joined, [nodeKey(event.scope, event.nodeId!)]: event.data.port },
      };
    case "map.expanded":
      return {
        ...trail,
        mapKeys: { ...trail.mapKeys, [nodeKey(event.scope, event.nodeId!)]: event.data.keys },
      };
    case "loop.iteration.started": {
      const seg = event.scope.at(-1);
      if (seg?.kind !== "loop") return trail;
      const key = nodeKey(event.scope.slice(0, -1), seg.node);
      const previous = trail.rounds[key];
      return previous?.humanRound === seg.humanRound
        ? trail
        : {
            ...trail,
            rounds: {
              ...trail.rounds,
              [key]: { humanRound: seg.humanRound, start: seg.iteration },
            },
          };
    }
    case "exec.sealed":
      return event.execId === undefined || event.data.treeSha === undefined
        ? trail
        : {
            ...trail,
            sealed: {
              ...trail.sealed,
              [event.execId]: {
                scope: event.scope,
                nodeId: event.nodeId!,
                treeSha: event.data.treeSha,
                seq: event.seq,
              },
            },
          };
    case "node.started":
      if (event.execId === undefined) return trail;
      return {
        ...trail,
        execCount: trail.execCount + 1,
        ...(event.data.binding === undefined
          ? {}
          : { bindings: { ...trail.bindings, [event.execId]: event.data.binding } }),
      };
    case "run.created": {
      const { quota, review } = event.data;
      return {
        ...trail,
        ...(quota === undefined ? {} : { quota }),
        ...(review === undefined
          ? {}
          : {
              review: {
                stopWhenUnchanged: review.stopWhenUnchanged,
                preexisting: review.preexisting ?? PREEXISTING,
              },
            }),
      };
    }
    case "exec.sealing": {
      const review = trail.review === undefined ? undefined : reviewIn(event.data.output);
      if (review === undefined) return trail;
      const said: Said = {
        findings: review.findings.map((finding, number) => ({
          severity: finding.severity,
          path: finding.path,
          category: finding.category,
          claim: finding.claim,
          bytes: Buffer.byteLength(priorLine(`${event.execId!}#${number}`, finding)) + 1,
          ...(finding.origin === undefined ? {} : { origin: finding.origin }),
        })),
        prior: review.prior.map(({ id, state }) => ({ id, state })),
      };
      return { ...trail, said: { ...trail.said, [event.execId!]: said } };
    }
    case "quota.observed": {
      const { execId, data } = event;
      if (trail.quota === undefined || execId === undefined || data.status !== "rejected")
        return trail;
      const isOne = trail.modelOnly?.[execId] !== false && isModelWindow(data.window);
      return { ...trail, modelOnly: { ...trail.modelOnly, [execId]: isOne } };
    }
    case "node.failed": {
      const { quota } = event.data;
      if (quota === undefined || trail.quota === undefined) return trail;
      const key = nodeKey(event.scope, event.nodeId!);
      if (quota.missed === true) return { ...trail, missed: { ...trail.missed, [key]: true } };
      const { vendor, accountId, model, why, resumeAt } = quota;
      const isOneModel = trail.modelOnly?.[event.execId ?? ""] === true;
      const again = trail.cuts.some(
        (cut) =>
          cut.why === "rate_limited" &&
          cut.suspended !== true &&
          cut.key === key &&
          cut.vendor === vendor &&
          cut.accountId === accountId,
      );
      const cut: Cut = {
        key,
        ...(event.execId === undefined ? {} : { execId: event.execId }),
        vendor,
        accountId,
        ...(isOneModel ? { model } : {}),
        at: event.ts,
        why,
        ...(resumeAt === undefined ? {} : { resumeAt }),
        ...(why === "rate_limited" && !again ? { first: true } : {}),
      };
      return { ...trail, cuts: [...trail.cuts, cut] };
    }
    case "run.held":
      // The counts begin anew with each resume, by the log alone (m4-quota-switch.md §2).
      return event.data.mode === "suspended"
        ? { ...trail, cuts: trail.cuts.map((cut): Cut => ({ ...cut, suspended: true })) }
        : trail;
    case "gate.opened":
      return { ...trail, gateCount: trail.gateCount + 1 };
    default:
      return trail;
  }
};

/** Folds one event; an event at or below the folded `seq` changes nothing. */
export const foldEngine = (state: EngineState, event: DurableEvent): EngineState =>
  event.seq <= state.run.asOfSeq
    ? state
    : { run: reduceRun(state.run, event), trail: stepTrail(state.trail, event) };

export const foldEvents = (runId: string, events: ReadonlyArray<DurableEvent>): EngineState =>
  events.reduce(foldEngine, initialEngineState(runId));
