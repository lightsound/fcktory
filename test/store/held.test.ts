import { describe, expect, it } from "@effect/vitest";
import { Effect, Option, Result } from "effect";
import { append, readRunEvents, readSnapshot } from "../../src/store/events.ts";
import { WriteSql } from "../../src/store/sql.ts";
import type { EventDraft } from "../../src/schema/types.ts";
import { created } from "../support/created.ts";
import { withStore } from "../support/harness.ts";

/*
 * run.held in the store (docs/design/m4-quota-switch.md §3, §6): a run is suspended only
 * while none of its parts is under way, and logs written before M4-3a read as they were.
 */

const started: EventDraft = { type: "run.started", scope: [], data: {} };
const ids = { scope: [], nodeId: "impl", execId: "x1" };
const claim: ReadonlyArray<EventDraft> = [
  { type: "node.queued", ...ids, attempt: 1, data: {} },
  { type: "node.started", ...ids, attempt: 1, data: {} },
];
const held = (mode: "waiting" | "suspended"): EventDraft => ({
  type: "run.held",
  scope: [],
  data: {
    mode,
    parts: [{ nodeId: "b", scope: [], why: "reserve", vendor: "openai", model: "gpt" }],
  },
});
const sealing: EventDraft = {
  type: "exec.sealing",
  ...ids,
  data: { port: "done", output: {} },
};
const sealed: EventDraft = { type: "exec.sealed", ...ids, data: { treeSha: "t" } };
const failed: EventDraft = { type: "node.failed", ...ids, data: { failure: "quota_exhausted" } };
const done: EventDraft = { type: "node.completed", ...ids, data: { port: "done" } };

const tail = (before: ReadonlyArray<EventDraft>, last: EventDraft) =>
  withStore(
    Effect.gen(function* () {
      yield* append("r", [created(), ...before]);
      const out = yield* Effect.result(append("r", [last]));
      const { state } = Option.getOrThrow(yield* readSnapshot("r"));
      return {
        tag: Result.isFailure(out) ? (out.failure as { readonly _tag: string })._tag : "ok",
        held: state.held,
      };
    }),
  );

describe("run.held in the store", () => {
  it.each([
    ["running", claim],
    ["queued", claim.slice(0, 1)],
    ["sealing", [...claim, sealing]],
    ["sealed", [...claim, sealing, sealed]],
  ])("refuses a suspension while a part is %s, but not a wait", async (_, before) => {
    expect(await tail([started, ...before], held("suspended"))).toEqual({
      tag: "InvalidRunTransition",
      held: undefined,
    });
    expect((await tail([started, ...before], held("waiting"))).tag).toBe("ok");
  });

  it.each([
    ["nothing ran", []],
    ["the part failed", [...claim, failed]],
    ["the part completed", [...claim, sealing, sealed, done]],
  ])("takes a suspension once %s", async (_, before) => {
    const out = await tail([started, ...before], held("suspended"));
    expect(out).toEqual({ tag: "ok", held: held("suspended").data });
  });

  it.each([
    ["before the run started", []],
    ["while a Gate waits", [started, { type: "gate.opened", scope: [], data: { gateId: "g" } }]],
    ["after the run ended", [started, { type: "run.cancelled", scope: [], data: {} }]],
  ] as ReadonlyArray<[string, ReadonlyArray<EventDraft>]>)(
    "refuses either mode %s",
    async (_, before) => {
      expect((await tail(before, held("suspended"))).tag).toBe("InvalidRunTransition");
      expect((await tail(before, held("waiting"))).tag).toBe("InvalidRunTransition");
    },
  );
});

describe("run.held among the events of one append", () => {
  const together = (last: ReadonlyArray<EventDraft>) =>
    withStore(
      Effect.gen(function* () {
        yield* append("r", [created(), started, ...claim]);
        const out = yield* Effect.result(append("r", last));
        const { state } = Option.getOrThrow(yield* readSnapshot("r"));
        return {
          tag: Result.isFailure(out) ? (out.failure as { readonly _tag: string })._tag : "ok",
          seq: state.asOfSeq,
          held: state.held,
          node: Object.values(state.nodes)[0]!.status,
        };
      }),
    );
  const again: EventDraft = {
    type: "node.queued",
    scope: [],
    nodeId: "impl",
    execId: "x2",
    attempt: 2,
    data: {},
  };

  it("takes a suspension after the failure that leaves nothing under way", async () => {
    expect(await together([failed, held("suspended")])).toEqual({
      tag: "ok",
      seq: 6,
      held: held("suspended").data,
      node: "failed",
    });
    expect(await together([failed, held("suspended"), again])).toEqual({
      tag: "ok",
      seq: 7,
      held: undefined,
      node: "queued",
    });
  });

  it.each([
    ["before the failure", [held("suspended"), failed]],
    ["after the next attempt was queued", [failed, again, held("suspended")]],
    [
      "after the run ended",
      [failed, { type: "run.failed", scope: [], data: { failure: "crash" } }, held("suspended")],
    ],
  ] as ReadonlyArray<[string, ReadonlyArray<EventDraft>]>)(
    "refuses a suspension %s, and writes none of them",
    async (_, last) => {
      expect(await together(last)).toEqual({
        tag: "InvalidRunTransition",
        seq: 4,
        held: undefined,
        node: "running",
      });
    },
  );
});

describe("a log and a state written before M4-3a", () => {
  it("read as they were, and the run goes on", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* append("r", [created(), started, ...claim, failed]);
        const sql = yield* WriteSql;
        const [row] = yield* sql<{ readonly state: string }>`
          SELECT reduced_state_json AS state FROM runs WHERE run_id = 'r'`;
        yield* append("r", [
          { type: "node.queued", scope: [], nodeId: "impl", execId: "x2", attempt: 2, data: {} },
          { type: "run.failed", scope: [], data: { failure: "crash" } },
        ]);
        return { saved: row!.state, log: yield* readRunEvents("r", 0) };
      }),
    );
    expect(Object.keys(JSON.parse(out.saved))).not.toContain("held");
    expect(out.log.map((e) => e.data)).toEqual([
      created().data,
      {},
      {},
      {},
      { failure: "quota_exhausted" },
      {},
      { failure: "crash" },
    ]);
  });
});
