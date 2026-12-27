import { describe, expect, it } from "vitest";
import { Deferred, Effect, Fiber } from "effect";
import { makeReplies, REPLIES, REPLY_CHARS } from "../../../src/sandbox/acp/replies.ts";

describe("makeReplies (M4-2i-2)", () => {
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

  it("writes each line in order, one at a time, each with its newline", () =>
    run(
      Effect.gen(function* () {
        const replies = yield* makeReplies;
        const written: Array<string> = [];
        for (const line of ["a", "b"]) expect(replies.offer(line)).toBe(true);
        const pump = yield* Effect.forkChild(
          replies.pump((text) => Effect.sync(() => void written.push(text))),
        );
        while (written.length < 2) yield* Effect.yieldNow;
        expect(replies.offer("c")).toBe(true);
        while (written.length < 3) yield* Effect.yieldNow;
        expect(written).toEqual(["a\n", "b\n", "c\n"]);
        yield* Fiber.interrupt(pump);
      }),
    ));

  it("takes no more lines than the box may leave unread", () =>
    run(
      Effect.gen(function* () {
        const replies = yield* makeReplies;
        for (let i = 0; i < REPLIES; i += 1) expect(replies.offer("x")).toBe(true);
        expect(replies.offer("x")).toBe(false);
      }),
    ));

  it("takes no more characters than that", () =>
    run(
      Effect.gen(function* () {
        const replies = yield* makeReplies;
        expect(replies.offer("x".repeat(REPLY_CHARS + 1))).toBe(false);
        expect(replies.offer("x".repeat(REPLY_CHARS - 1))).toBe(true);
        expect(replies.offer("xx")).toBe(false);
        expect(replies.offer("x")).toBe(true);
        expect(replies.offer("x")).toBe(false);
      }),
    ));

  it("counts a line until it is written, not until it is taken up", () =>
    run(
      Effect.gen(function* () {
        const replies = yield* makeReplies;
        const started = yield* Deferred.make<void>();
        const written = yield* Deferred.make<void>();
        expect(replies.offer("x".repeat(REPLY_CHARS))).toBe(true);
        const pump = yield* Effect.forkChild(
          replies.pump(() =>
            Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(written)),
          ),
        );
        yield* Deferred.await(started);
        expect(replies.offer("x")).toBe(false);
        yield* Deferred.succeed(written, undefined);
        while (!replies.offer("x")) yield* Effect.yieldNow;
        yield* Fiber.interrupt(pump);
      }),
    ));

  it("ends when a write fails: the box is gone", () =>
    run(
      Effect.gen(function* () {
        const replies = yield* makeReplies;
        replies.offer("x");
        yield* replies.pump(() => Effect.fail("gone"));
      }),
    ));

  it("sends the factory's own lines in the same order, outside the bounds", () =>
    run(
      Effect.gen(function* () {
        const replies = yield* makeReplies;
        const written: Array<string> = [];
        replies.send("x".repeat(REPLY_CHARS + 1));
        expect(replies.offer("y".repeat(REPLY_CHARS))).toBe(true);
        expect(replies.offer("y")).toBe(false);
        const pump = yield* Effect.forkChild(
          replies.pump((text) => Effect.sync(() => void written.push(text[0]!))),
        );
        while (written.length < 2) yield* Effect.yieldNow;
        expect(written).toEqual(["x", "y"]);
        // Writing ours made no room beyond the bound.
        expect(replies.offer("y".repeat(REPLY_CHARS + 1))).toBe(false);
        expect(replies.offer("y".repeat(REPLY_CHARS))).toBe(true);
        yield* Fiber.interrupt(pump);
      }),
    ));
});
