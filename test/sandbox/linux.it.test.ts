import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { linuxBwrapDriver } from "../../src/sandbox/linux/driver.ts";
import { acquireLinuxSandboxLock, LINUX_LOCK_WAIT_MS } from "../support/linux-it-lock.ts";
import { conformance } from "./conformance.ts";

/**
 * Real-process conformance of LinuxBwrapDriver; runs only inside the Lima VM
 * (scripts/lima/test.sh sets FCK_SANDBOX_IT=linux and runs as fck-control).
 */
if (process.env.FCK_SANDBOX_IT === "linux") {
  let releaseLinuxLock: (() => void) | undefined;
  beforeAll(async () => {
    releaseLinuxLock = await acquireLinuxSandboxLock();
  }, LINUX_LOCK_WAIT_MS);
  afterAll(() => {
    releaseLinuxLock?.();
  });
  conformance("linux-bwrap", (dialer) => ({
    layer: linuxBwrapDriver({ dialer }),
    layerFor: (controllerId) => linuxBwrapDriver({ dialer, controllerId }),
    leaselessLayer: linuxBwrapDriver({ dialer, leaseless: true }),
    base: "/srv/fck",
    node: "/opt/fck/node/bin/node",
    extraMounts: [],
    countProcesses: async (marker) => {
      try {
        return Number(execFileSync("pgrep", ["-c", "-f", marker], { encoding: "utf8" }).trim());
      } catch {
        return 0; // pgrep exits 1 when nothing matches
      }
    },
    findPid: async (marker) => {
      try {
        // The sh wrapper and both bwrap processes carry the marker too; only the boxed node starts with it.
        const pattern = `^/opt/fck/node/bin/node .*${marker}`;
        const pids = execFileSync("pgrep", ["-f", pattern], { encoding: "utf8" })
          .trim()
          .split("\n");
        return pids.length === 1 ? Number(pids[0]) : undefined;
      } catch {
        return undefined;
      }
    },
    makeStale: async (marker) => {
      const uid = execFileSync("id", ["-u", "fck-worker"], { encoding: "utf8" }).trim();
      execFileSync("sudo", [
        "-n",
        "-u",
        "fck-worker",
        "--",
        "/usr/bin/env",
        `XDG_RUNTIME_DIR=/run/user/${uid}`,
        "systemd-run",
        "--user",
        "--quiet",
        `--unit=fck-box-stale-${marker}.service`,
        "/bin/sleep",
        marker,
      ]);
      await new Promise((resolve) => setTimeout(resolve, 300));
    },
    driverModule: {
      path: join(import.meta.dirname, "../../src/sandbox/linux/driver.ts"),
      make: "linuxBwrapDriver",
    },
    reclaim: async (boxId) => {
      const uid = execFileSync("id", ["-u", "fck-worker"], { encoding: "utf8" }).trim();
      const systemctl = (...args: ReadonlyArray<string>) =>
        execFileSync(
          "sudo",
          [
            "-n",
            "-u",
            "fck-worker",
            "--",
            "/usr/bin/env",
            `XDG_RUNTIME_DIR=/run/user/${uid}`,
            "systemctl",
            "--user",
            ...args,
          ],
          { encoding: "utf8" },
        );
      const unit = systemctl("list-units", "--plain", "--no-legend", "fck-box-*")
        .split("\n")
        .map((line) => line.trim().split(/\s/)[0]!)
        .find((name) => name.endsWith(`-${boxId}.service`));
      if (unit === undefined) throw new Error(`no unit for ${boxId}`);
      try {
        systemctl("kill", "--signal=SIGKILL", unit);
      } catch {
        // systemd 255 reports EINVAL for the unit's other processes after killing them;
        // the sweep ignores it too. The box's exit (asserted by R1) is what counts.
      }
    },
    exposures: async (secret) => {
      const uid = execFileSync("id", ["-u", "fck-worker"], { encoding: "utf8" }).trim();
      const systemctl = (...args: ReadonlyArray<string>) =>
        execFileSync(
          "sudo",
          [
            "-n",
            "-u",
            "fck-worker",
            "--",
            "/usr/bin/env",
            `XDG_RUNTIME_DIR=/run/user/${uid}`,
            "systemctl",
            "--user",
            ...args,
          ],
          { encoding: "utf8" },
        );
      const commands = execFileSync("ps", ["-eo", "comm=,args="], { encoding: "utf8" })
        .split("\n")
        .filter((line) => line.includes(secret))
        .map((line) => `ps ${line.trim().split(/\s/)[0]}`);
      const units = systemctl("list-units", "--all", "--plain", "--no-legend", "fck-*")
        .split("\n")
        .map((line) => line.trim().split(/\s/)[0]!)
        .filter((unit) => unit !== "")
        .filter((unit) =>
          systemctl("show", "-p", "Description,ExecStart,Environment", unit).includes(secret),
        )
        .map((unit) => `unit ${unit}`);
      return [...commands, ...units];
    },
    brokerBox: () => "/run/fck/broker.sock",
    controlPaths: ["/var/lib/fck-control", "/srv/fck/src"],
    hostDirs: ["/home", "/var/log", "/var/lib"],
    expected: {
      syscallFilter: true,
      hidesHostServices: true,
      remapsPaths: true,
      memoryLimit: true,
      tasksLimit: true,
      reclaimsDetached: true,
      privateLoopback: true,
      freezesAll: true,
    },
  }));
} else {
  describe.skip("SandboxDriver conformance: linux-bwrap (set FCK_SANDBOX_IT=linux)", () => {
    it("runs in the Lima VM only", () => {});
  });
}
