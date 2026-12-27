import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import type { EventDraft } from "../../src/schema/types.ts";
import { append } from "../../src/store/events.ts";
import { created } from "../support/created.ts";
import { withStore } from "../support/harness.ts";

/*
 * What the store takes as the record of an AI a run goes on without (m4-quota-switch.md §5):
 * an attempt that ran on nothing, after one that was cut.
 */

const QUOTA = { vendor: "openai", accountId: "c", model: "m", why: "quota_exhausted" } as const;
const of = (attempt: number, execId?: string, nodeId = "a") => {
  const ids = { scope: [], nodeId, attempt, ...(execId === undefined ? {} : { execId }) };
  const fail = (quota: object | undefined): EventDraft =>
    ({
      type: "node.failed",
      ...ids,
      data: { failure: "quota_exhausted", ...(quota === undefined ? {} : { quota }) },
    }) as EventDraft;
  const begin = [
    { type: "node.queued", ...ids, data: { station: "forge" } },
    { type: "node.started", ...ids, data: { station: "forge" } },
  ] as unknown as ReadonlyArray<EventDraft>;
  return {
    begin,
    cut: fail(QUOTA),
    missed: fail({ ...QUOTA, missed: true }),
    bare: fail(undefined),
  };
};
/** Whether the store takes `drafts` once the first attempt of `a` was cut. */
const takes = (...appends: ReadonlyArray<ReadonlyArray<EventDraft>>) =>
  withStore(
    Effect.gen(function* () {
      const first = of(1, "e1");
      yield* append("r", [
        created(),
        { type: "run.started", scope: [], data: {} } as EventDraft,
        ...first.begin,
        first.cut,
      ]);
      for (const drafts of appends.slice(0, -1)) yield* append("r", drafts);
      const last = append("r", appends.at(-1)!);
      return yield* Effect.match(last, {
        onFailure: (error) => (error as { readonly _tag: string })._tag,
        onSuccess: () => "taken",
      });
    }),
  );

describe("the record of a missed AI", () => {
  it("is taken after an attempt that was cut", async () => {
    const { begin, missed } = of(2);
    expect(await takes([...begin, missed])).toBe("taken");
  });

  it("is taken of several AIs at once", async () => {
    const [a, b] = [of(2), of(1, undefined, "b")];
    expect(await takes([...a.begin, a.missed, ...b.begin, b.missed])).toBe("taken");
  });

  it("ends no attempt but the one it began itself, just before", async () => {
    const { begin, missed, cut, bare } = of(2);
    const run = of(2, "e2");
    const b = of(1, undefined, "b");
    // One that runs, whoever else says it is missed.
    expect(await takes(run.begin, [missed])).toBe("NodeNotRunning");
    expect(await takes([...run.begin, missed])).toBe("NodeNotRunning");
    expect(await takes(begin, [missed])).toBe("NodeNotRunning");
    // Another attempt's, another node's, or no missed one.
    expect(await takes([...begin, of(3).missed])).toBe("NodeNotRunning");
    expect(await takes([...begin, ...b.begin, missed])).toBe("NodeNotRunning");
    expect(await takes([...begin, cut])).toBe("NodeNotRunning");
    expect(await takes([...begin, bare])).toBe("NodeNotRunning");
    expect(await takes([...begin, of(2, "e3").missed])).toBe("NodeNotRunning");
    // Its two events are its own, a beginning and a start.
    expect(await takes([begin[1]!, begin[1]!, missed])).toBe("NodeNotRunning");
    expect(await takes([begin[0]!, of(3).begin[1]!, of(3).missed])).toBe("NodeNotRunning");
    const other = of(2, undefined, "b").begin[0]!;
    expect(await takes([other, begin[1]!, missed])).toBe("NodeNotRunning");
    // One of its two events is a running attempt's.
    expect(await takes([begin[0]!, run.begin[1]!, missed])).toBe("NodeNotRunning");
    expect(await takes([run.begin[0]!, begin[1]!, missed])).toBe("NodeNotRunning");
  });

  it("never ends or hides an attempt that runs, submitted or is done (audit 3a-3c B3)", async () => {
    const { begin, missed } = of(3);
    const ids = { scope: [], nodeId: "a", execId: "e2" };
    const run = of(2, "e2").begin;
    const sealing = { type: "exec.sealing", ...ids, data: { port: "done", output: {} } };
    const done = [
      { type: "exec.sealed", ...ids, data: { treeSha: "t" } },
      { type: "node.completed", ...ids, data: { port: "done" } },
    ];
    for (const now of [run, [...run, sealing], [...run, sealing, ...done]])
      expect(await takes(now as unknown as ReadonlyArray<EventDraft>, [...begin, missed])).toBe(
        "NodeNotRunning",
      );
    // Nor in the append that began it; and after another missed one it is taken.
    expect(await takes([...run, ...begin, missed])).toBe("NodeNotRunning");
    const second = of(2);
    expect(await takes([...second.begin, second.missed], [...begin, missed])).toBe("taken");
  });
});
