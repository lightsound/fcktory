import { Data } from "effect";
import type { DurableEvent, Seg } from "../schema/types.ts";

class ForkNotAllowed extends Data.TaggedError("ForkNotAllowed")<{
  readonly reason: string;
}> {}

interface ForkPlan {
  readonly parentRunId: string;
  readonly forkSeq: number;
  readonly targetNodeId: string;
  readonly targetScope: ReadonlyArray<Seg>;
  readonly baseTreeSha: string;
  readonly graph: unknown;
  readonly policy: Readonly<Record<string, unknown>>;
  readonly policyDigest: string;
  readonly cast: Readonly<Record<string, unknown>>;
  readonly env: {
    readonly baseTreeSha: string;
    readonly toolchainDigest: string;
    readonly depsDigest: string;
  };
}

/**
 * Pure M5 Stage 3 fork-point extractor:
 * Given a run's durable events and a target `forkSeq`, computes the deterministic checkpoint
 * (latest sealed Git Tree SHA at or before `forkSeq`, or the run's initial `baseTreeSha`)
 * and applies optional per-role Cast overrides without ever mutating the parent run.
 */
export const planForkFromEvents = (options: {
  readonly events: ReadonlyArray<DurableEvent>;
  readonly forkSeq: number;
  readonly castOverrides?: Readonly<Record<string, unknown>>;
}):
  | { readonly ok: true; readonly plan: ForkPlan }
  | { readonly ok: false; readonly error: ForkNotAllowed } => {
  const { events, forkSeq, castOverrides } = options;
  const first = events[0];
  if (first === undefined || first.type !== "run.created") {
    return {
      ok: false,
      error: new ForkNotAllowed({ reason: "run log does not begin with run.created" }),
    };
  }
  if (!Number.isSafeInteger(forkSeq) || forkSeq < 1 || forkSeq > events.length) {
    return {
      ok: false,
      error: new ForkNotAllowed({
        reason: `forkSeq ${forkSeq} is out of range (1..${events.length})`,
      }),
    };
  }

  let baseTreeSha = first.data.env.baseTreeSha;
  let targetNodeId: string | undefined;
  let targetScope: ReadonlyArray<Seg> = [];

  for (const ev of events) {
    if (ev.seq > forkSeq) break;
    if (ev.type === "exec.sealed" && ev.data.treeSha !== undefined) {
      baseTreeSha = ev.data.treeSha;
    }
    if (ev.type === "node.queued" && ev.nodeId !== undefined) {
      targetNodeId = ev.nodeId;
      targetScope = ev.scope;
    }
  }

  if (targetNodeId === undefined) {
    return {
      ok: false,
      error: new ForkNotAllowed({
        reason: `no node execution queued at or before seq ${forkSeq}`,
      }),
    };
  }

  const mergedCast: Record<string, unknown> = {
    ...first.data.cast,
    ...castOverrides,
  };

  return {
    ok: true,
    plan: {
      parentRunId: first.runId,
      forkSeq,
      targetNodeId,
      targetScope,
      baseTreeSha,
      graph: first.data.graph,
      policy: first.data.policy,
      policyDigest: first.data.policyDigest,
      cast: mergedCast,
      env: {
        ...first.data.env,
        baseTreeSha,
      },
    },
  };
};
