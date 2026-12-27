import { createHash } from "node:crypto";
import { isCleanAbsolute } from "../sandbox/spec.ts";
import { JUDGE_VERSION } from "./check-outcome.ts";

/*
 * A runner's fingerprint from what it really runs with (REPORT 3b-2;
 * docs/design/m2-contract.md §16). Pure: the shell that measures the box's node and reads
 * the files is src/tools/snapshot-runner.ts. A proof is reused only under the same
 * fingerprint (proof_cache), so anything that can change a check's outcome goes in.
 */

/** What a runner runs with, as measured. */
export interface ToolchainFacts {
  /**
   * The driver and the host's arch (audit 3b-2 #3): a toolchain whose commands are all
   * mounted files is not measured in a box, and is still not the same on another OS.
   */
  readonly driver: string;
  /**
   * argv[0] names to their path in the box and their identity: `node <what it printed>`
   * for the driver's node, measured in a box; `sha256 <hex>` for a file in the mounts;
   * `unusable` for one the runner refuses to run.
   */
  readonly commands: Readonly<Record<string, { readonly path: string; readonly identity: string }>>;
  /** The box's PATH, in order. */
  readonly path: ReadonlyArray<string>;
  /** The read-only mounts, in order. */
  readonly mounts: ReadonlyArray<string>;
}

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

/**
 * The SHA-256 of the facts as one JSON document (the names sorted, every list kept whole,
 * so no two sets of facts share one text), and the judging rules' version in sight: a
 * proof made under other rules is never reused (audit 3b-1 R2-B4).
 */
export const toolchainDigestOf = (facts: ToolchainFacts): string => {
  const commands = Object.keys(facts.commands)
    .toSorted()
    .map((name) => [name, facts.commands[name]!.path, facts.commands[name]!.identity]);
  const text = JSON.stringify({
    driver: facts.driver,
    commands,
    path: facts.path,
    mounts: facts.mounts,
  });
  return `toolchain-${sha256(text)}+${JUDGE_VERSION}`;
};

/** The dependencies by their lockfile's bytes, or `no-deps` for a repository with none. */
export const depsDigestOf = (lockfile: Uint8Array | null): string =>
  lockfile === null ? "no-deps" : `lock-${sha256(lockfile)}`;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown) => typeof value === "string" && value !== "";

/**
 * Why what the box's node printed of itself is not its facts (audit 3b-2 B5), or
 * undefined: a JSON object of a non-empty `version`, `arch` and `platform`, and
 * `versions` of strings naming at least `node`. A cut, a banner or a shim that ignores
 * `-p` is no node's fingerprint.
 */
export const probeProblem = (text: string): string | undefined => {
  let facts: unknown;
  try {
    facts = JSON.parse(text);
  } catch {
    return "its probe printed no JSON";
  }
  if (!isRecord(facts)) return "its probe printed no object";
  for (const key of ["version", "arch", "platform"]) {
    if (!isText(facts[key])) return `its probe printed no ${key}`;
  }
  const versions = facts["versions"];
  if (
    !isRecord(versions) ||
    !isText(versions["node"]) ||
    !Object.values(versions).every((value) => typeof value === "string")
  ) {
    return "its probe printed no versions";
  }
  return undefined;
};

/**
 * Why a toolchain's PATH or mounts cannot be used (audit 3b-2 B6), or undefined. Every
 * PATH entry is a clean absolute path with no ":", and there is one at least: an empty
 * entry, "." or a relative one searches the work tree the AI wrote. Every mount is a clean
 * absolute path other than "/".
 */
export const toolchainProblem = (
  path: ReadonlyArray<string>,
  mounts: ReadonlyArray<string>,
): string | undefined => {
  if (path.length === 0) return "the PATH is empty";
  const entry = path.find((dir) => !isCleanAbsolute(dir) || dir.includes(":"));
  if (entry !== undefined)
    return `PATH entry ${JSON.stringify(entry)} is not a clean absolute path`;
  const mount = mounts.find((dir) => !isCleanAbsolute(dir) || dir === "/");
  if (mount !== undefined) return `mount ${JSON.stringify(mount)} is not a clean absolute path`;
  return undefined;
};
