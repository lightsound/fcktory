import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";

/**
 * Where a folder a box could write goes before the host reads or removes it, on a system where a
 * process may outlive its box (`reclaimsDetached`: a Mac's, once it left the process group).
 * Seatbelt judges by the path a file has now, so under another name such a process neither makes,
 * renames, links nor removes anything in it, by whatever way it is reached; what it holds open it
 * still writes (do-command.md, stage 6 ②; measured by command-desk.it.test.ts).
 */
export const takenOf = (path: string): string => `${path}.taken`;

/** Moves the folder at `path` there, unless that was done before, and says where it is. */
export const takeAway = (path: string): string => {
  const taken = takenOf(path);
  if (!existsSync(taken) && existsSync(path)) renameSync(path, taken);
  return taken;
};

// mutator-disable: real files only — covered by ephemeral-home.test.ts and the Mac conformance suite

/**
 * Removes the tree at `path`, if any, even what a box locked in it (`chmod 000`
 * directories): owner bits back on every directory first, parent first, never
 * through a symlink. macOS's `chmod -R -P` walks physically and changes entries
 * with fchmodat AT_SYMLINK_NOFOLLOW (3a-1 R2-N1), which Node cannot do for a 000
 * directory. Throws when it cannot.
 */
export const removeTreeSync = (path: string): void => {
  const unlock = (dir: string): void => {
    if (process.platform === "darwin") {
      execFileSync("/bin/chmod", ["-R", "-P", "u+rwx", dir], { stdio: "ignore" });
      return;
    }
    if (!lstatSync(dir).isSymbolicLink()) chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) unlock(join(dir, entry.name));
    }
  };
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return;
  if (!stat.isDirectory()) return unlinkSync(path);
  unlock(path);
  rmSync(path, { recursive: true, force: true });
};
// mutator-enable
