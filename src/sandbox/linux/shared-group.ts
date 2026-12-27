import { readFileSync } from "node:fs";

/** The group that fck-control shares with the boxes' user alone (scripts/lima/provision.sh). */
export const SHARED_GROUP = "fck-tree";

/** Its number on this machine; undefined on one that was not provisioned. */
export const sharedGid = (): number | undefined => {
  const line = readFileSync("/etc/group", "utf8")
    .split("\n")
    .find((entry) => entry.startsWith(`${SHARED_GROUP}:`));
  const gid = Number(line?.split(":")[2]);
  return Number.isSafeInteger(gid) ? gid : undefined;
};
