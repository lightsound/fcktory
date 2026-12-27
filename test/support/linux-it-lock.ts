import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const DEFAULT_LOCK_DIR = "/tmp/fck-linux-it.lock";
const OWNER_ENTRY = /^owner-(\d+)-[0-9a-f]{16}$/;
const LEGACY_PID_FILE = "owner.pid";
const LEGACY_EMPTY_GRACE_MS = 2_000;
const POLL_MS = 200;

/** Max wait across all serialized `FCK_SANDBOX_IT=linux` suites in one Vitest run. */
export const LINUX_LOCK_WAIT_MS = 900_000;

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
};

const isDeadLegacyPidFile = (filePath: string): boolean => {
  try {
    const raw = readFileSync(filePath, "utf8").trim();
    if (raw === "") {
      return Date.now() - statSync(filePath).mtimeMs > LEGACY_EMPTY_GRACE_MS;
    }
    const pid = Number(raw);
    return !Number.isSafeInteger(pid) || pid <= 0 || !isAlive(pid);
  } catch {
    return false;
  }
};

/**
 * Unlinks only dead `owner-<pid>-<nonce>` entries (or a dead legacy `owner.pid`) by exact
 * filename, then removes `lockDir` with `rmdirSync` (which the kernel rejects with ENOTEMPTY
 * if any live owner is present or raced into `lockDir`). Never recursively deletes `lockDir`.
 */
const reclaimDeadOwners = (lockDir: string): void => {
  let entries: ReadonlyArray<string>;
  try {
    entries = readdirSync(lockDir);
  } catch {
    return;
  }
  let unlinkedAny = false;
  for (const entry of entries) {
    const match = OWNER_ENTRY.exec(entry);
    if (match !== null) {
      const pid = Number(match[1]);
      if (!Number.isSafeInteger(pid) || pid <= 0 || !isAlive(pid)) {
        try {
          unlinkSync(join(lockDir, entry));
          unlinkedAny = true;
        } catch {
          // Another waiter already unlinked this exact dead entry.
        }
      }
      continue;
    }
    if (entry === LEGACY_PID_FILE) {
      const legacyPath = join(lockDir, entry);
      if (isDeadLegacyPidFile(legacyPath)) {
        try {
          unlinkSync(legacyPath);
          unlinkedAny = true;
        } catch {
          // Already removed.
        }
      }
    }
  }
  if (entries.length === 0 || unlinkedAny) {
    try {
      rmdirSync(lockDir);
    } catch {
      // Non-empty (a live waiter already took the lock) or already removed.
    }
  }
};

const describeLockContents = (lockDir: string): string => {
  try {
    const entries = readdirSync(lockDir);
    return entries.length === 0 ? "empty" : entries.join(", ");
  } catch {
    return "unreadable";
  }
};

/**
 * Serializes Linux sandbox integration test suites across parallel Vitest workers:
 * `LinuxBwrapDriver.sweep` inspects the VM-global `fck-worker` systemd user manager
 * and `/run/fck`, so two suites running boxes at once would kill each other's units.
 *
 * Publishes a pre-populated staging directory via POSIX `renameSync(stageDir, lockDir)`,
 * which atomically fails with EEXIST/ENOTEMPTY whenever `lockDir` holds a live owner entry.
 */
export const acquireLinuxSandboxLock = async (
  opts: { readonly lockDir?: string; readonly timeoutMs?: number } = {},
): Promise<() => void> => {
  const lockDir = opts.lockDir ?? DEFAULT_LOCK_DIR;
  const timeoutMs = opts.timeoutMs ?? LINUX_LOCK_WAIT_MS;
  const deadline = Date.now() + timeoutMs;
  const nonce = randomBytes(8).toString("hex");
  const ownerFile = `owner-${process.pid}-${nonce}`;
  const stageDir = `${lockDir}.stage-${process.pid}-${nonce}`;

  mkdirSync(dirname(lockDir), { recursive: true });
  mkdirSync(stageDir, { mode: 0o700 });
  writeFileSync(join(stageDir, ownerFile), "", { mode: 0o600 });

  let acquired = false;
  try {
    for (;;) {
      try {
        renameSync(stageDir, lockDir);
        acquired = true;
        return () => {
          try {
            unlinkSync(join(lockDir, ownerFile));
          } catch {
            // Already released.
          }
          try {
            rmdirSync(lockDir);
          } catch {
            // Non-empty (another waiter already replaced empty lockDir) or already gone.
          }
        };
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
        reclaimDeadOwners(lockDir);
        if (Date.now() > deadline) {
          throw new Error(
            `timed out waiting for Linux sandbox test lock at ${lockDir} (entries: ${describeLockContents(lockDir)}; remove it if no Linux sandbox test is running)`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
    }
  } finally {
    if (!acquired) {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }
};
