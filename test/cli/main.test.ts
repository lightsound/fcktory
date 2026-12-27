import { spawn } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "../..");
const SIZE = 1_000_000;

/** A command that says SIZE letters and a line's end on stdout, and then does what `then` says. */
const says = (then: string) => [
  "--input-type=module",
  "-e",
  `import { Console, Effect, Runtime } from "effect";
   import { runMain } from ${JSON.stringify(join(ROOT, "src/cli/main.ts"))};
   class Failed extends Error { [Runtime.errorExitCode] = 10; [Runtime.errorReported] = false; }
   runMain(Effect.andThen(Console.log("x".repeat(${SIZE})), ${then}));`,
];
const FAILS = "Effect.fail(new Failed())";

/**
 * Runs it with a reader that begins after `delayMs`, one that is gone after the first bytes, or one
 * that never reads stdout and interrupts it once it says something on stderr.
 */
const run = (
  args: ReadonlyArray<string>,
  reader: { readonly delayMs?: number; readonly leaves?: boolean; readonly interrupts?: boolean },
) =>
  new Promise<{
    readonly code: number | null;
    readonly signal: string | null;
    readonly stdout: number;
    readonly stderr: number;
  }>((resolve) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    const got = { stdout: 0, stderr: 0 };
    for (const name of ["stdout", "stderr"] as const) {
      child[name].on("data", (chunk: Buffer) => {
        got[name] += chunk.length;
        if (reader.leaves === true) child[name].destroy();
      });
      child[name].pause();
      if (reader.interrupts !== true) setTimeout(() => child[name].resume(), reader.delayMs ?? 0);
    }
    if (reader.interrupts === true) {
      child.stderr.once("data", () => child.kill("SIGINT"));
      child.stderr.resume();
    }
    child.on("exit", (code, signal) => {
      if (reader.interrupts === true) resolve({ code, signal, ...got });
    });
    child.on("close", (code, signal) => resolve({ code, signal, ...got }));
  });

describe("the end of a command that fails", { timeout: 30_000 }, () => {
  it("waits for a slow reader to have all it said, and keeps its exit code", async () => {
    expect(await run(says(FAILS), { delayMs: 1500 })).toEqual({
      code: 10,
      signal: null,
      stdout: SIZE + 1,
      stderr: 0,
    });
  });

  it("does so for what fcktory itself says on stderr", async () => {
    const got = await run(["bin/fcktory.ts", "x".repeat(120_000)], { delayMs: 3000 });
    expect(got.code).toBe(1);
    expect(got.stderr).toBeGreaterThan(120_000);
  });

  it("does not wait for a reader that is gone", async () => {
    const got = await run(says(FAILS), { leaves: true });
    expect([got.code, got.signal]).toEqual([10, null]);
    expect(got.stdout).toBeLessThan(SIZE);
    const own = await run(["bin/fcktory.ts", "x".repeat(120_000)], { leaves: true });
    expect([own.code, own.signal]).toEqual([1, null]);
  });

  it("goes on, and fails in its own way, when its reader leaves before the end", async () => {
    const got = await run(says(`Effect.andThen(Effect.sleep(700), ${FAILS})`), { leaves: true });
    expect([got.code, got.signal]).toEqual([10, null]);
    // Nor is that a failure of one that does well.
    const well = await run(says("Effect.sleep(700)"), { leaves: true });
    expect([well.code, well.signal]).toEqual([0, null]);
  });

  it("outlives what is written past the console, too", async () => {
    const writes = 'Effect.sync(() => void process.stdout.write("x".repeat(1_000_000)))';
    const nap = "Effect.sleep(700)";
    const got = await run(
      says(
        `${writes}.pipe(Effect.andThen(${nap}), Effect.andThen(${writes}), Effect.andThen(${nap}), Effect.andThen(${FAILS}))`,
      ),
      { leaves: true },
    );
    expect([got.code, got.signal]).toEqual([10, null]);
  });

  it("does not hide another error of its output", async () => {
    const emits = `setImmediate(() => process.stdout.emit("error", Object.assign(new Error("disk"), { code: "EIO" })))`;
    const broken = `Effect.andThen(Effect.sync(() => void ${emits}), Effect.sleep(5000))`;
    const got = await run(says(broken), {});
    expect(got.code).not.toBe(0);
    expect(got.stderr).toBeGreaterThan(0);
  });

  it.each(["EPIPE", "ENOTCONN"])("takes %s for a reader that is gone", async (code) => {
    const emits = `process.stdout.emit("error", Object.assign(new Error("gone"), { code: "${code}" }))`;
    const got = await run(says(`Effect.sync(() => void setImmediate(() => ${emits}))`), {});
    expect([got.code, got.stderr]).toEqual([0, 0]);
  });

  it("does not wait for a reader when it is interrupted", async () => {
    const ready = 'Effect.sync(() => void process.stderr.write("ready"))';
    const got = await run(says(`Effect.andThen(${ready}, Effect.never)`), { interrupts: true });
    expect([got.code, got.signal]).toEqual([130, null]);
  });
});
