import { NodeRuntime } from "@effect/platform-node";
import { type Effect, Runtime } from "effect";

/** What a write to a reader that is gone ends with; a Mac says the second now and then. */
const GONE: ReadonlyArray<string | undefined> = ["EPIPE", "ENOTCONN"];

/** Whoever reads may have gone (`| head`): that is no failure of the command. */
const onOutputError = (error: NodeJS.ErrnoException) => {
  if (!GONE.includes(error.code)) throw error;
};

/** Calls `done` once the stream has given its reader all that was written, or has no reader left. */
const whenWritten = (stream: NodeJS.WriteStream, done: () => void) => {
  stream.write("", () => done());
};

/**
 * Runs a command as this process, with its exit code. One that fails ends by `process.exit`,
 * which throws away what a pipe has not taken yet (all but 64 KiB of it on a Mac): the end waits
 * for that. One that was interrupted waits for no reader.
 */
export const runMain = <A, E>(command: Effect.Effect<A, E>): void => {
  for (const stream of [process.stdout, process.stderr]) stream.on("error", onOutputError);
  NodeRuntime.runMain(command, {
    teardown: (exit, onExit) =>
      Runtime.defaultTeardown(exit, (code) => {
        if (code === 0 || code === 130) return onExit(code);
        whenWritten(process.stdout, () => whenWritten(process.stderr, () => onExit(code)));
      }),
  });
};
