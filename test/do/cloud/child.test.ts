import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { Effect, Fiber } from "effect";
import { run } from "../../../src/do/cloud/child.ts";

const sh = (script: string, limits: Parameters<typeof run>[3] = {}) =>
  Effect.runPromise(
    run("/bin/sh", ["-c", script], { PATH: "/usr/bin:/bin" }, limits).pipe(
      Effect.catch((error) => Effect.succeed({ failed: error.userMessage })),
    ),
  );
const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const killGroup = (pid: number) => {
  try {
    if (pid > 1) process.kill(-pid, "SIGKILL");
  } catch {
    // It is over.
  }
};

it("gives what a program printed, or why it failed", async () => {
  expect(await sh("echo one; echo two >&2")).toBe("one\n");
  expect(await sh("echo 'ERROR  why' >&2; exit 3")).toEqual({ failed: "why" });
  expect(await sh("exit 3")).toEqual({ failed: "/bin/sh: code 3" });
});

it("leaves nothing of a program that does not end in time, though it does not listen", async () => {
  const dir = mkdtempSync("/tmp/fck-child-");
  try {
    const began = Date.now();
    // The one it began holds its output open, and does not listen either.
    const script = `trap '' TERM; sleep 60 & echo $! > ${dir}/pid; wait; sleep 60`;
    const ended = await sh(script, { limit: 1_000, grace: 500 });
    expect(ended).toEqual({ failed: "1 分で終わらなかったので、打ち切りました" });
    expect(Date.now() - began).toBeLessThan(10_000);
    await sleep(200);
    expect(isAlive(Number(readFileSync(`${dir}/pid`, "utf8")))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  ["that ends when it is told to", "trap 'sleep 0.3; echo end >> $0/said; exit' TERM"],
  ["that does not listen", "trap '' TERM"],
])("is not over, when it is interrupted, before a program %s", async (_, trap) => {
  const dir = mkdtempSync("/tmp/fck-child-");
  try {
    const script = `${trap}; echo $$ > $0/pid; while :; do sleep 0.1; done`;
    const env = { PATH: "/usr/bin:/bin" };
    const going = Effect.runFork(run("/bin/sh", ["-c", script, dir], env, { grace: 1_000 }));
    await vi.waitFor(() => expect(readFileSync(`${dir}/pid`, "utf8")).toMatch(/\n/), 10_000);
    await Effect.runPromise(Fiber.interrupt(going));
    expect(isAlive(Number(readFileSync(`${dir}/pid`, "utf8")))).toBe(false);
    if (trap.includes("end")) expect(readFileSync(`${dir}/said`, "utf8")).toBe("end\n");
  } finally {
    // Whatever failed, nothing goes on after it.
    if (existsSync(`${dir}/pid`)) killGroup(Number(readFileSync(`${dir}/pid`, "utf8")));
    rmSync(dir, { recursive: true, force: true });
  }
});
