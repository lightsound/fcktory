import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLinuxSandboxLock } from "../support/linux-it-lock.ts";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fck-lock-test-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("acquireLinuxSandboxLock", () => {
  it("serializes concurrent waiters and prevents stale release from deleting a newer holder", async () => {
    const lockDir = join(dir, "it.lock");
    const releaseA = await acquireLinuxSandboxLock({ lockDir, timeoutMs: 5_000 });
    expect(readdirSync(lockDir)).toHaveLength(1);

    let bAcquired = false;
    const bPromise = acquireLinuxSandboxLock({ lockDir, timeoutMs: 5_000 }).then((rel) => {
      bAcquired = true;
      return rel;
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(bAcquired).toBe(false);

    releaseA();
    const releaseB = await bPromise;
    expect(bAcquired).toBe(true);
    const holderB = readdirSync(lockDir);
    expect(holderB).toHaveLength(1);

    // Re-calling releaseA after B holds the lock must not touch B's owner entry or lockDir.
    releaseA();
    expect(readdirSync(lockDir)).toEqual(holderB);

    releaseB();
  });

  it("reclaims a dead entry without deleting a co-located live owner or lockDir", async () => {
    const lockDir = join(dir, "mixed.lock");
    const deadEntry = "owner-99999999-0123456789abcdef";
    const liveEntry = `owner-${process.pid}-fedcba9876543210`;
    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(join(lockDir, deadEntry), "", { mode: 0o600 });
    writeFileSync(join(lockDir, liveEntry), "", { mode: 0o600 });

    // A waiter encountering both a dead and live entry must unlink only the dead entry,
    // keep the live entry and lockDir intact (would fail if reclaim used rmSync recursive),
    // and time out without stealing the live lock.
    await expect(acquireLinuxSandboxLock({ lockDir, timeoutMs: 350 })).rejects.toThrow(liveEntry);
    expect(readdirSync(lockDir)).toEqual([liveEntry]);
  });

  it("enforces mutual exclusion across POLL_MS when reclaiming a dead-PID lock", async () => {
    const lockDir = join(dir, "stale.lock");
    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(join(lockDir, "owner-99999999-0123456789abcdef"), "", { mode: 0o600 });

    let active = 0;
    let maxActive = 0;
    const hold = async (): Promise<string> => {
      const release = await acquireLinuxSandboxLock({ lockDir, timeoutMs: 5_000 });
      active += 1;
      maxActive = Math.max(maxActive, active);
      const before = readdirSync(lockDir);
      expect(before).toHaveLength(1);
      // Hold longer than POLL_MS (200ms) so the second waiter polls while we hold the lock.
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(readdirSync(lockDir)).toEqual(before);
      expect(active).toBe(1);
      active -= 1;
      release();
      return before[0]!;
    };

    const [first, second] = await Promise.all([hold(), hold()]);
    expect(maxActive).toBe(1);
    expect(first).not.toBe(second);
  });

  it("reclaims a dead legacy owner.pid and reports leftover unknown entries on timeout", async () => {
    const legacyDir = join(dir, "legacy.lock");
    mkdirSync(legacyDir, { mode: 0o700 });
    writeFileSync(join(legacyDir, "owner.pid"), "99999999\n", { mode: 0o600 });

    const release = await acquireLinuxSandboxLock({ lockDir: legacyDir, timeoutMs: 2_000 });
    expect(readdirSync(legacyDir)).toHaveLength(1);
    expect(readdirSync(legacyDir)[0]).toMatch(/^owner-\d+-[0-9a-f]{16}$/);
    release();

    const strayDir = join(dir, "stray.lock");
    mkdirSync(strayDir, { mode: 0o700 });
    writeFileSync(join(strayDir, "unexpected.tmp"), "x", { mode: 0o600 });
    await expect(acquireLinuxSandboxLock({ lockDir: strayDir, timeoutMs: 300 })).rejects.toThrow(
      /entries: unexpected\.tmp/,
    );
  });
});
