import { describe, expect, it } from "vitest";
import { planForkFromEvents } from "../../src/replay/fork.ts";
import type { DurableEvent } from "../../src/schema/types.ts";
import { created } from "../support/created.ts";

const makeEvent = (seq: number, draft: Record<string, unknown>): DurableEvent =>
  ({
    v: 1,
    runId: "parent-run-1",
    seq,
    gseq: seq,
    id: `01J0000000000000000000000${seq}`.slice(0, 26),
    ts: 1_766_800_000_000 + seq * 1000,
    ...draft,
  }) as unknown as DurableEvent;

describe("M5 Stage 3 fork checkpoint planner", () => {
  it("extracts latest sealed treeSha and applies cast overrides without mutating parent", () => {
    const init = created();
    const events: ReadonlyArray<DurableEvent> = [
      makeEvent(1, init as unknown as Record<string, unknown>),
      makeEvent(2, { type: "run.started", scope: [], data: {} }),
      makeEvent(3, {
        type: "node.queued",
        scope: [],
        nodeId: "implement",
        data: { station: "forge" },
      }),
      makeEvent(4, {
        type: "exec.sealed",
        scope: [],
        nodeId: "implement",
        data: { treeSha: "deadbeef1234567890abcdef1234567890abcdef", changedFiles: ["src/a.ts"] },
      }),
      makeEvent(5, {
        type: "node.queued",
        scope: [],
        nodeId: "review_a",
        data: { station: "council_room" },
      }),
    ];

    const early = planForkFromEvents({ events, forkSeq: 3 });
    expect(early.ok).toBe(true);
    if (early.ok) {
      expect(early.plan.targetNodeId).toBe("implement");
      expect(early.plan.baseTreeSha).toBe(
        (init.data as { env: { baseTreeSha: string } }).env.baseTreeSha,
      );
    }

    const afterSeal = planForkFromEvents({
      events,
      forkSeq: 5,
      castOverrides: { rev_a: { vendor: "google", model: "gemini-4-neon" } },
    });
    expect(afterSeal.ok).toBe(true);
    if (afterSeal.ok) {
      expect(afterSeal.plan.parentRunId).toBe("parent-run-1");
      expect(afterSeal.plan.forkSeq).toBe(5);
      expect(afterSeal.plan.targetNodeId).toBe("review_a");
      expect(afterSeal.plan.baseTreeSha).toBe("deadbeef1234567890abcdef1234567890abcdef");
      expect(afterSeal.plan.cast.rev_a).toEqual({ vendor: "google", model: "gemini-4-neon" });
    }
  });

  it("refuses out-of-range seq or checkpoints before any node is queued", () => {
    const events: ReadonlyArray<DurableEvent> = [
      makeEvent(1, created() as unknown as Record<string, unknown>),
    ];
    expect(planForkFromEvents({ events, forkSeq: 1 }).ok).toBe(false);
    expect(planForkFromEvents({ events, forkSeq: 99 }).ok).toBe(false);
  });
});
