import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Effect, Layer, Stream } from "effect";
import { linuxBwrapDriver } from "../../src/sandbox/linux/driver.ts";
import { asWorker } from "../../src/sandbox/linux/systemd-args.ts";
import { SandboxDriver } from "../../src/sandbox/types.ts";
import { EMPTY_TREE, TreeStore, treeStoreLayer } from "../../src/tree/store.ts";
import { openForReadingAs } from "../../src/tree/worker.ts";
import { acquireLinuxSandboxLock, LINUX_LOCK_WAIT_MS } from "../support/linux-it-lock.ts";

/**
 * TreeStore across the two UIDs (docs/design/m2-sandbox.md §8): fck-control
 * checks a tree out, a real box (fck-worker) rewrites it, and fck-control takes
 * the result back. Runs only inside the Lima VM (scripts/lima/test.sh).
 */
if (process.env.FCK_SANDBOX_IT === "linux") {
  const worker = "fck-worker";
  const uid = Number(execFileSync("id", ["-u", worker], { encoding: "utf8" }).trim());
  const root = mkdtempSync("/srv/fck/work/it-");
  // mkdtemp makes it 0700; the worker reaches the work trees through the shared group.
  chmodSync(root, 0o2770);
  let releaseLinuxLock: (() => void) | undefined;
  beforeAll(async () => {
    releaseLinuxLock = await acquireLinuxSandboxLock();
  }, LINUX_LOCK_WAIT_MS);
  afterAll(() => {
    try {
      // The worker's files are group-writable after openForReading, so fck-control can remove them.
      rmSync(root, { recursive: true, force: true });
    } finally {
      releaseLinuxLock?.();
    }
  });

  const layer = treeStoreLayer({
    gitDir: join(root, "trees.git"),
    scratch: join(root, "scratch"),
    groupWritable: true,
    openForReading: openForReadingAs(worker, (argv) => asWorker(worker, uid, argv)),
  });

  describe("TreeStore with a real box of another UID", { timeout: 60_000 }, () => {
    it("takes back what the box wrote, keeps tracked files, and opens what the box locked", async () => {
      const seed = join(root, "seed");
      mkdirSync(join(seed, "test"), { recursive: true });
      writeFileSync(join(seed, "math.js"), "broken\n");
      writeFileSync(join(seed, "test/math.test.js"), "test\n");
      const work = join(root, "work");
      const check = join(root, "check");
      const script = [
        "umask 077",
        "echo fixed > math.js",
        "mkdir -p fresh/deep && echo deep > fresh/deep/new.txt",
        "echo private > private.txt",
        "printf 'test/\\n' > .gitignore",
        // Locked three deep, owner bits included (audit 3a-1 B5).
        "mkdir -p locked/inner/deepest && echo secret > locked/inner/deepest/x.txt",
        "chmod 000 locked/inner/deepest/x.txt locked/inner/deepest && chmod 000 locked/inner && chmod 000 locked",
      ].join(" && ");
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* TreeStore;
          const base = yield* store.snapshot(seed, EMPTY_TREE);
          yield* store.materialize(base, work);
          const exit = yield* Effect.scoped(
            Effect.gen(function* () {
              const driver = yield* SandboxDriver;
              const box = yield* driver.open({
                id: `tree-${process.pid}`,
                argv: ["/bin/sh", "-c", script],
                cwd: work,
                mounts: [{ host: work, box: work, mode: "rw" }],
                hide: [],
                env: { PATH: "/usr/bin:/bin" },
                network: { kind: "none" },
                limits: {
                  memoryMaxBytes: 256 * 2 ** 20,
                  tasksMax: 32,
                  cpuQuotaPercent: 100,
                  runtimeMaxSec: 30,
                },
              });
              yield* box.closeStdin;
              yield* Stream.runDrain(box.stdout);
              return yield* box.exit;
            }),
          );
          const sealed = yield* store.snapshot(work, base);
          yield* store.materialize(sealed, check);
          return { exit, base, sealed };
        }).pipe(Effect.provide(Layer.merge(layer, linuxBwrapDriver()))),
      );
      expect(result.exit.code).toBe(0);
      expect(result.sealed).not.toBe(result.base);
      expect(readFileSync(join(check, "math.js"), "utf8")).toBe("fixed\n");
      expect(readFileSync(join(check, "fresh/deep/new.txt"), "utf8")).toBe("deep\n");
      expect(readFileSync(join(check, "private.txt"), "utf8")).toBe("private\n");
      expect(readFileSync(join(check, "test/math.test.js"), "utf8")).toBe("test\n");
      expect(readFileSync(join(check, "locked/inner/deepest/x.txt"), "utf8")).toBe("secret\n");
      // The control plane can clean the work tree up afterwards.
      expect(() => rmSync(work, { recursive: true, force: true })).not.toThrow();
      expect(existsSync(work)).toBe(false);
    });
  });
} else {
  describe.skip("TreeStore across UIDs (set FCK_SANDBOX_IT=linux)", () => {
    it("runs in the Lima VM only", () => {});
  });
}
