import { randomBytes } from "node:crypto";
import { Effect, Fiber, Stream } from "effect";
import { PartDefect } from "../engine/services.ts";
import type { BoxExit, BoxSpec, SandboxDriver } from "../sandbox/types.ts";

/** What a command of the factory's own printed in its box, and how the box ended. */
interface BoxOutput {
  readonly exit: BoxExit;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  /** Whether it printed more than was kept. */
  readonly isCut: boolean;
}

/**
 * Runs a command of the factory's own (never a check's) in a box with nothing to read, and gives
 * back the first `maxBytes` of each stream once the box and both streams ended. `what` begins
 * every defect.
 */
export const runInBox = (
  driver: SandboxDriver["Service"],
  spec: Omit<BoxSpec, "id" | "hide">,
  options: { readonly what: string; readonly maxBytes: number; readonly drainMs: number },
): Effect.Effect<BoxOutput, PartDefect> => {
  const defect = (error: { readonly message: string }) =>
    new PartDefect({ reason: `${options.what}: ${error.message}` });
  return Effect.scoped(
    Effect.gen(function* () {
      const box = yield* driver
        .open({ ...spec, id: `tool-${randomBytes(6).toString("hex")}`, hide: [] })
        .pipe(Effect.mapError(defect));
      yield* box.closeStdin;
      let isCut = false;
      const keep = (stream: typeof box.stdout) => {
        const chunks: Array<Uint8Array> = [];
        let bytes = 0;
        return Effect.map(
          Effect.forkScoped(
            Stream.runForEach(stream, (chunk) =>
              Effect.sync(() => {
                const room = options.maxBytes - bytes;
                if (chunk.length > room) isCut = true;
                if (room > 0) chunks.push(chunk.subarray(0, room));
                bytes += chunk.length;
              }),
            ),
          ),
          (reader) => ({ reader, text: () => Buffer.concat(chunks) }),
        );
      };
      const stdout = yield* keep(box.stdout);
      const stderr = yield* keep(box.stderr);
      const exit = yield* box.exit.pipe(Effect.mapError(defect));
      yield* Effect.forEach([stdout, stderr], ({ reader }) =>
        Fiber.join(reader).pipe(Effect.mapError(defect)),
      ).pipe(
        Effect.timeoutOrElse({
          duration: options.drainMs,
          orElse: () =>
            Effect.fail(new PartDefect({ reason: `${options.what}: its output did not end` })),
        }),
      );
      return { exit, stdout: stdout.text(), stderr: stderr.text(), isCut };
    }),
  );
};

/** How a box that did not end well ended, in words. */
export const howItEnded = (exit: BoxExit): string =>
  exit.reason === "exited" ? `exited with ${exit.code}` : `ended by ${exit.reason}`;
