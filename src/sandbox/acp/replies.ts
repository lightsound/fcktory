import { Effect, Queue } from "effect";

/** The most answers, and characters of them, that wait for the box to read its stdin. */
export const REPLIES = 64;
export const REPLY_CHARS = 1 << 20;

/**
 * The lines on their way to an agent's stdin. A box that asks and never reads would fill the
 * factory's memory: `offer` takes no more than the bounds (false: the run is to be stopped).
 * An honest agent waits for its answer.
 */
export const makeReplies = Effect.map(
  Queue.unbounded<{ readonly line: string; readonly bounded: boolean }>(),
  (queue) => {
    let lines = 0;
    let chars = 0;
    return {
      offer: (line: string): boolean => {
        if (lines + 1 > REPLIES || chars + line.length > REPLY_CHARS) return false;
        lines += 1;
        chars += line.length;
        return Queue.offerUnsafe(queue, { line, bounded: true });
      },
      /** Queues a line of the factory's own, which the box did not ask for: it always fits. */
      send: (line: string): void => {
        Queue.offerUnsafe(queue, { line, bounded: false });
      },
      /** Writes them in order until it is interrupted, or a write fails: the box has ended. */
      pump: <E>(write: (text: string) => Effect.Effect<void, E>): Effect.Effect<void> =>
        Queue.take(queue).pipe(
          Effect.tap(({ line }) => write(`${line}\n`)),
          Effect.tap(({ line, bounded }) =>
            Effect.sync(() => {
              if (!bounded) return;
              lines -= 1;
              chars -= line.length;
            }),
          ),
          Effect.forever,
          Effect.ignore,
        ),
    };
  },
);
