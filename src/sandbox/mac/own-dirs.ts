import { realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { canonicalizeWithMissingTail } from "../paths.ts";
import { isWithin } from "../spec.ts";

/*
 * What the factory keeps for the whole machine on a Mac: this user's own, whatever HOME,
 * TMPDIR and the state directory say, so that every factory of the user sees the same.
 */

/** Where boxes are recorded for `sweep` and `alive` (one JSON file per open box). */
// mutator-disable-next-line: never run it — with "" the sweep takes the user's HOME for its records, and deletes the plain files in it (#32)
export const MAC_RECORDS_DIR = join(userInfo().homedir, ".fcktory-boxes");
/** The locks on the lasting HOMEs of codex and agy, and agy's stop marks. */
export const MAC_LOCKS_DIR = join(userInfo().homedir, ".fcktory-locks");

/**
 * A path as a Mac's disk names it: the deepest existing ancestor through realpath, folded
 * (its disks ignore case), and without the data volume's own name, which realpath keeps
 * though `/System/Volumes/Data/Users` is `/Users` (M4-2c audit 2, Opus R1).
 */
export const macDiskPath = (path: string): string =>
  canonicalizeWithMissingTail(path, (p) => realpathSync.native(p))
    .toLowerCase()
    .replace(/^\/system\/volumes\/data(?=\/)/, "");

/** The factory's own directory a box would reach through `path`, if any. */
export const ownDirWithin = (path: string): string | undefined =>
  [MAC_RECORDS_DIR, MAC_LOCKS_DIR].find((dir) => {
    const [own, shown] = [macDiskPath(dir), macDiskPath(path)];
    return isWithin(own, shown) || isWithin(shown, own);
  });
