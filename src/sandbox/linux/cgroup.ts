/**
 * The `cgroup.procs` file of a box's unit, from `systemctl show -p ControlGroup
 * --value`; undefined unless that is the unit's own absolute cgroup. An unloaded
 * unit answers empty, which would otherwise name the root cgroup (audit R2-N1).
 */
export const cgroupProcsPath = (controlGroup: string, unit: string): string | undefined => {
  const group = controlGroup.trim();
  if (!group.startsWith("/") || !group.endsWith(`/${unit}`)) return undefined;
  if (group.split("/").some((segment) => segment === "." || segment === "..")) return undefined;
  return `/sys/fs/cgroup${group}/cgroup.procs`;
};
