import { describe, expect, it } from "vitest";
import { cgroupProcsPath } from "../../../src/sandbox/linux/cgroup.ts";

describe("cgroupProcsPath (audit R2-N1)", () => {
  const unit = "fck-box-a1.service";
  const group = "/user.slice/user-1001.slice/user@1001.service/app.slice/fck-box-a1.service";

  it("reads the unit's own cgroup", () => {
    expect(cgroupProcsPath(`${group}\n`, unit)).toBe(`/sys/fs/cgroup${group}/cgroup.procs`);
  });

  it.each([
    ["", "an unloaded unit"],
    ["/", "the root cgroup"],
    ["user.slice/fck-box-a1.service", "a relative path"],
    ["/user.slice/fck-box-other.service", "another unit"],
    ["/user.slice/xfck-box-a1.service", "a unit whose name only ends the same"],
    ["/user.slice/fck-box-a1.service/../..", "a path that climbs out"],
  ])("reads nothing for %j (%s)", (controlGroup) => {
    expect(cgroupProcsPath(controlGroup, unit)).toBeUndefined();
  });
});
