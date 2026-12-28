import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { isWithin } from "../sandbox/spec.ts";
import type { RunnerOptions } from "../tools/snapshot-runner.ts";
import type { LiveConfig } from "./live.ts";
import type { MachineInput } from "../spec/spec-parts.ts";

/*
 * What the runner of checks is given, in a run and in what `fcktory do plan` tries out before one:
 * the same, so that a check that passed there sees the same in the run.
 */

/**
 * What a Mac Tool Box must read to run node (review #11, #19): its install, or all of
 * Homebrew for a Homebrew node (its dylibs live in other kegs), and nothing for one under
 * a path the driver reserves (Seatbelt lets every box read /usr).
 */
export const macNodeMounts = (node: string): ReadonlyArray<string> => {
  const prefix = dirname(dirname(node));
  // Review #28: the kegs, their links and OpenSSL's configuration (node reads it at
  // start), never the rest of Homebrew's var or etc (databases' data, other config).
  if (isWithin(prefix, "/opt/homebrew")) {
    const etc = "/opt/homebrew/etc";
    const openssl = existsSync(etc)
      ? readdirSync(etc)
          .filter((name) => name.startsWith("openssl"))
          .map((name) => join(etc, name))
      : [];
    return ["/opt/homebrew/Cellar", "/opt/homebrew/opt", "/opt/homebrew/lib", ...openssl].filter(
      (dir) => existsSync(dir),
    );
  }
  if (["/usr", "/bin", "/sbin", "/System"].some((dir) => isWithin(prefix, dir))) return [];
  return [prefix];
};

/** The folder a box sees the bun that installs by. */
export const bunMount = (dependencies: MachineInput["dependencies"]): ReadonlyArray<string> =>
  dependencies === undefined ? [] : [dirname(dependencies.bun)];

interface Given {
  readonly platform: LiveConfig["platform"];
  /** The driver's own node, for a toolchain nobody gave. */
  readonly node: string;
  readonly toolchain: MachineInput["toolchain"];
  readonly dependencies?: MachineInput["dependencies"];
}

/** The tools as the boxes have them: with all that is mounted, not only what the owner wrote. */
export const boxToolchain = (
  given: Given,
): Required<Pick<RunnerOptions, "toolchain" | "nodeMounts">> => {
  const { node, dependencies } = given;
  const toolchain = given.toolchain ?? {
    commands: { node },
    path: [dirname(node), "/usr/bin", "/bin"],
    // A Mac Tool Box reads only what is mounted: node's own install (review #11).
    ...(given.platform === "mac" ? { mounts: macNodeMounts(node) } : {}),
  };
  const mounts = toolchain.mounts ?? [];
  const more = bunMount(dependencies).filter((dir) => !mounts.some((m) => isWithin(dir, m)));
  return {
    // A folder goes before those within it.
    toolchain: more.length === 0 ? toolchain : { ...toolchain, mounts: [...more, ...mounts] },
    nodeMounts: given.platform === "mac" ? macNodeMounts(node) : [],
  };
};

export const runnerOptions = (
  given: Given & {
    readonly lockfile: string | null;
    readonly dirs: Pick<LiveConfig["dirs"], "checks" | "reports" | "deps">;
  },
): RunnerOptions => {
  const { dependencies, dirs } = given;
  return {
    ...boxToolchain(given),
    lockfile: given.lockfile,
    ...(dependencies === undefined ? {} : { dependencies: { ...dependencies, store: dirs.deps } }),
    scratch: dirs.checks,
    reports: dirs.reports,
  };
};
