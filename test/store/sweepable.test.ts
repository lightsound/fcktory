import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { append } from "../../src/store/events.ts";
import {
  openExecution,
  rejectSubmission,
  seal,
  sweepableExecs,
} from "../../src/store/executions.ts";
import { created } from "../support/created.ts";
import { withStore } from "../support/harness.ts";

/*
 * sweepableExecs (3a-5, review #2, #8): the executions nothing will run or seal again, whose
 * leftovers the sweep may remove; exactly those.
 */

const SCHEMA = { type: "object", properties: {}, additionalProperties: true };

const claimed = (runId: string, nodeId: string, execId: string) =>
  Effect.gen(function* () {
    yield* append(runId, [
      { type: "node.queued", scope: [], nodeId, execId, attempt: 1, data: {} },
      { type: "node.started", scope: [], nodeId, execId, attempt: 1, data: {} },
    ]);
    yield* openExecution({
      execId,
      runId,
      nodeId,
      scope: [],
      ports: { done: SCHEMA },
      maxSchemaFailures: 1,
      expiresAt: 1_000_000,
    });
  });

describe("sweepableExecs", () => {
  it("is every execution done with: ended, or left running or sealing by a run that ended", async () => {
    const done = await withStore(
      Effect.gen(function* () {
        for (const runId of ["r1", "r2"])
          yield* append(runId, [created(), { type: "run.started", scope: [], data: {} }]);
        yield* claimed("r1", "live", "r1:x1:live");
        yield* claimed("r1", "sealing", "r1:x1:sealing");
        yield* claimed("r1", "failed", "r1:x1:failed");
        yield* claimed("r2", "left", "r2:x1:left");
        yield* claimed("r2", "sealed", "r2:x1:sealed");
        yield* seal("r1:x1:sealing", "done", {});
        yield* rejectSubmission("r1:x1:failed", ["no"]);
        yield* seal("r2:x1:sealed", "done", {});
        yield* append("r2", [{ type: "run.cancelled", scope: [], data: {} }]);
        return yield* sweepableExecs;
      }),
    );
    expect([...done].sort()).toEqual(["r1:x1:failed", "r2:x1:left", "r2:x1:sealed"]);
  });

  it("is nothing when every execution still runs", async () => {
    const done = await withStore(
      Effect.gen(function* () {
        yield* append("r1", [created(), { type: "run.started", scope: [], data: {} }]);
        yield* claimed("r1", "live", "r1:x1:live");
        return yield* sweepableExecs;
      }),
    );
    expect(done).toEqual([]);
  });
});
