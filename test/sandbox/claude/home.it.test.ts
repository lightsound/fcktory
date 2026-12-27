import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Effect, Stream } from "effect";
import { openEphemeralHome, workerHomeFs } from "../../../src/sandbox/claude/ephemeral-home.ts";
import { linuxBwrapDriver } from "../../../src/sandbox/linux/driver.ts";
import { asWorker } from "../../../src/sandbox/linux/systemd-args.ts";
import { SandboxDriver } from "../../../src/sandbox/types.ts";
import { acquireLinuxSandboxLock, LINUX_LOCK_WAIT_MS } from "../../support/linux-it-lock.ts";

/**
 * The throwaway HOME with the worker's own file operations and a real box
 * (audit 3a-1 B2, B6). Runs inside the Lima VM.
 */
if (process.env.FCK_SANDBOX_IT === "linux") {
  let releaseLinuxLock: (() => void) | undefined;
  beforeAll(async () => {
    releaseLinuxLock = await acquireLinuxSandboxLock();
  }, LINUX_LOCK_WAIT_MS);
  afterAll(() => {
    releaseLinuxLock?.();
  });
  const worker = "fck-worker";
  const uid = Number(execFileSync("id", ["-u", worker], { encoding: "utf8" }).trim());
  const fs = workerHomeFs((argv) => asWorker(worker, uid, argv));
  const root = "/var/lib/fck/box-homes";
  const id = `it-home-${process.pid}`;
  const exists = (path: string) => {
    try {
      execFileSync("sudo", ["-n", "-u", worker, "test", "-e", path]);
      return true;
    } catch {
      return false;
    }
  };

  /** Opens the HOME, runs `script` in a real box with it, and closes everything. */
  const runInHome = (script: string) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const home = yield* openEphemeralHome({ fs, root, id });
          const driver = yield* SandboxDriver;
          const box = yield* driver.open({
            id,
            argv: ["/bin/sh", "-c", script],
            cwd: home,
            mounts: [{ host: home, box: home, mode: "rw" }],
            hide: [],
            env: { PATH: "/usr/bin:/bin", HOME: home },
            network: { kind: "none" },
            limits: {
              memoryMaxBytes: 128 * 2 ** 20,
              tasksMax: 32,
              cpuQuotaPercent: 100,
              runtimeMaxSec: 30,
            },
          });
          yield* box.closeStdin;
          const out = yield* Stream.mkString(Stream.decodeText(box.stdout));
          yield* box.exit;
          return { home, out };
        }),
      ).pipe(Effect.provide(linuxBwrapDriver())),
    );

  describe("openEphemeralHome with workerHomeFs and a real box", { timeout: 60_000 }, () => {
    it("removes a HOME the box locked, plants a FIFO in or filled, and carries nothing over", async () => {
      const first = await runInHome(
        [
          "test ! -e .claude/.credentials.json",
          "mkdir -p .claude/projects/leak/inner",
          "echo carry > .claude/projects/leak/inner/MEMORY.md",
          "mkfifo .claude/.credentials.json",
          "chmod 000 .claude/projects/leak/inner && chmod 500 .claude/projects/leak && chmod 500 .claude/projects",
          "echo done",
        ].join(" && "),
      );
      expect(first.out.trim()).toBe("done");
      expect(exists(first.home)).toBe(false);
      const second = await runInHome("ls -A .claude; test ! -e .claude/projects && echo clean");
      expect(second.out).toContain("clean");
      expect(second.out).not.toContain("projects");
    });
  });
} else {
  describe.skip("openEphemeralHome with workerHomeFs (set FCK_SANDBOX_IT=linux)", () => {
    it("runs in the Lima VM only", () => {});
  });
}
