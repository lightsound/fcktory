import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { Effect, Exit, Fiber, Stream } from "effect";
import { childExit, childStdio, closeStdio, startChild } from "../../src/sandbox/process.ts";

describe("childStdio (review #7)", () => {
  it("fails a write to a child that already exited, without an uncaught EPIPE", async () => {
    const child = spawn("/usr/bin/true", [], { stdio: "pipe" });
    await childExit(child);
    const stdio = childStdio(child);
    const exit = await Effect.runPromiseExit(
      Effect.andThen(stdio.writeStdin(Buffer.alloc(256 * 1024, 0x61)), stdio.closeStdin),
    );
    // Give a late 'error' event the chance to surface as an uncaught exception.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(Exit.isFailure(exit)).toBe(true);
  });
});

const node = (script: string) => spawn(process.execPath, ["-e", script], { stdio: "pipe" });
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sizeOf = (stream: Stream.Stream<Uint8Array, unknown>) =>
  Effect.runPromise(
    Stream.runFold(
      stream,
      () => 0,
      (size, chunk) => size + chunk.length,
    ),
  );

describe("childStdio and a reader that comes late (M4-2g)", () => {
  it("gives all a child wrote, though it ended before anyone read", async () => {
    const child = node('process.stdout.write("o".repeat(30000)); process.stderr.write("e\\n");');
    const stdio = childStdio(child);
    await childExit(child);
    // The exit makes Node let go of output that nobody listens to.
    await later(100);
    expect(await sizeOf(stdio.stdout)).toBe(30_000);
    expect(await sizeOf(stdio.stderr)).toBe(2);
  });

  it("gives all of more than a pipe holds, and keeps little of it until it is read", async () => {
    const child = node('process.stdout.write("o".repeat(20 * 2 ** 20));');
    const stdio = childStdio(child);
    await later(500);
    // The child waits, as for any slow reader.
    expect(child.exitCode).toBeNull();
    expect(child.stdout.readableLength).toBeLessThanOrEqual(256 * 1024);
    expect(await sizeOf(stdio.stdout)).toBe(20 * 2 ** 20);
  });

  it("fails, and does not just end, when some of the output was lost", async () => {
    const child = node('process.stdout.write("lost");');
    const stdio = childStdio(child);
    child.stdout.removeAllListeners("readable");
    child.stdout.resume();
    await childExit(child);
    await later(100);
    const exit = await Effect.runPromiseExit(Stream.runDrain(stdio.stdout));
    expect(JSON.stringify(exit)).toContain("stdout: Error: 4 bytes went unread");
  });

  it("fails the reader that comes after a pipe broke, and nothing before it", async () => {
    const child = node("setInterval(() => {}, 1000);");
    try {
      const stdio = childStdio(child);
      child.stdout.destroy(new Error("before reader"));
      child.stderr.destroy(new Error("before reader"));
      // An 'error' event without a listener would end this process.
      await later(50);
      for (const name of ["stdout", "stderr"] as const) {
        const error = await Effect.runPromise(Effect.flip(Stream.runDrain(stdio[name])));
        expect(error).toMatchObject({
          _tag: "SandboxError",
          kind: "LaunchFailed",
          message: `${name}: Error: before reader`,
        });
      }
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("lets go of the pipes, read or not, once told to", async () => {
    const child = node("setInterval(() => {}, 1000);");
    try {
      const stdio = childStdio(child);
      const reader = Effect.runFork(Stream.runDrain(stdio.stdout));
      await later(50);
      await Effect.runPromise(Fiber.interrupt(reader));
      closeStdio(child);
      await later(50);
      for (const stream of [child.stdin, child.stdout, child.stderr])
        expect(stream.closed).toBe(true);
    } finally {
      child.kill("SIGKILL");
    }
  });
});

describe("startChild (M4-2g audit)", () => {
  /** What spawn gives when the process has no descriptor left: no pid, and no pipe at all. */
  const withoutPipes = () =>
    Object.assign(new EventEmitter(), {
      pid: undefined,
      stdin: undefined,
      stdout: undefined,
      stderr: undefined,
    }) as unknown as ChildProcess;

  it.each([
    [
      "a child without pipes",
      () => {
        const child = withoutPipes();
        process.nextTick(() => child.emit("error", new Error("spawn EMFILE")));
        return child;
      },
    ],
    ["a program that is not there", () => spawn("/nonexistent/program", [], { stdio: "pipe" })],
    [
      "a spawn that throws",
      () => {
        throw new Error("spawn E2BIG");
      },
    ],
  ])("fails as LaunchFailed for %s, with no uncaught error", async (_, start) => {
    const error = await Effect.runPromise(Effect.flip(startChild(start)));
    expect(error).toMatchObject({ _tag: "SandboxError", kind: "LaunchFailed" });
    await later(50);
  });

  it("gives a child that started, and closeStdio passes over the pipes it has not", async () => {
    const child = await Effect.runPromise(
      startChild(() => spawn("/usr/bin/true", [], { stdio: ["pipe", "ignore", "ignore"] })),
    );
    expect(await childExit(child)).toEqual({ code: 0, signal: null });
    closeStdio(child);
    closeStdio(withoutPipes());
    expect(child.stdin?.destroyed).toBe(true);
  });
});
