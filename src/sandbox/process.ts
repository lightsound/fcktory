import {
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
  execFile,
} from "node:child_process";
import type { Socket } from "node:net";
import type { Readable } from "node:stream";
import { Effect, Stream } from "effect";
import { SandboxError } from "./types.ts";

// mutator-disable: real process only — covered by process.test.ts and the FCK_SANDBOX_IT conformance suite (Lima / macOS)

const failure = (kind: SandboxError["kind"], message: string) =>
  new SandboxError({ kind, message });

/** Runs a short helper command (systemctl, id) and returns its exit status and stdout. */
export const runCommand = (file: string, args: ReadonlyArray<string>) =>
  Effect.callback<{ readonly status: number; readonly stdout: string }>((resume) => {
    execFile(file, [...args], { encoding: "utf8", timeout: 30_000 }, (error, stdout) => {
      const status = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
      resume(Effect.succeed({ status, stdout }));
    });
  });

/**
 * All a child writes to `stream`, whenever the reading starts: once a child has ended, Node
 * reads on and drops what is left of an output that has no listener (M4-2g). A `readable`
 * listener is one, and `resume()` has no effect beside it; until the reader comes, only the
 * stream's own buffer fills, and then the pipe. Read less than came, the stream fails: an
 * output with a part missing must not pass for one read to its end. The chunks are bytes, as
 * the pipe gave them: after a `setEncoding` they would be text, and the count another.
 */
const outputOf = (stream: Readable, name: string) => {
  stream.on("readable", () => undefined);
  // A pipe that breaks before the reader comes: it hears of it then, and nobody else has to.
  stream.on("error", () => undefined);
  const all = async function* () {
    let read = 0;
    for await (const chunk of stream as AsyncIterable<Uint8Array>) {
      read += chunk.length;
      yield chunk;
    }
    const lost = (stream as Socket).bytesRead - read;
    if (lost !== 0) throw new Error(`${lost} bytes went unread`);
  };
  return Stream.fromAsyncIterable({ [Symbol.asyncIterator]: all }, (cause) =>
    failure("LaunchFailed", `${name}: ${String(cause)}`),
  );
};

/**
 * Starts a child, or fails as LaunchFailed: spawn throws for some reasons, and for others
 * gives a child without a pid whose 'error' comes later. With no descriptor left (EMFILE) that
 * one has no pipes either. A child given here has those it was asked for.
 */
export const startChild = <Child extends ChildProcess>(start: () => Child) =>
  Effect.try({
    try: () => {
      const child = start();
      child.on("error", () => undefined);
      if (child.pid !== undefined) return child;
      closeStdio(child);
      throw new Error("no process");
    },
    catch: (cause) => failure("LaunchFailed", `cannot start a process: ${String(cause)}`),
  });

/**
 * The stdio half of a `Box`, over a child whose stdio are all pipes. Called right after the
 * spawn, before anything is waited for: `outputOf` listens from here on. `closeStdio` ends it.
 */
export const childStdio = (child: ChildProcessWithoutNullStreams) => {
  // A child that exits before it reads its stdin makes a write fail with EPIPE: the write's
  // callback reports it; the stream's own 'error' event must not end the process (review #7).
  child.stdin.on("error", () => undefined);
  return {
    writeStdin: (chunk: Uint8Array) =>
      Effect.callback<void, SandboxError>((resume) => {
        child.stdin.write(chunk, (error) =>
          resume(
            error ? Effect.fail(failure("LaunchFailed", `stdin: ${error.message}`)) : Effect.void,
          ),
        );
      }),
    closeStdin: Effect.sync(() => {
      child.stdin.end();
    }),
    stdout: outputOf(child.stdout, "stdout"),
    stderr: outputOf(child.stderr, "stderr"),
  };
};

/** Lets go of the pipes a child has: an output that nobody reads would hold its own open. */
export const closeStdio = (child: ChildProcess) => {
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy();
};

/** Resolves once the child has exited (not merely closed its stdio). */
export const childExit = (child: ChildProcess) =>
  new Promise<{ readonly code: number | null; readonly signal: string | null }>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", () => resolve({ code: 127, signal: null }));
  });
// mutator-enable
