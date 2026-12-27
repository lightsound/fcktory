import { createHash } from "node:crypto";
import type { GivenFiles } from "./plan.ts";

/*
 * What a lockfile's own store is called, and what a proof says of how the dependencies of its
 * tree were installed (docs/design/deps-store.md §12-4, 2 and §12-8, 3). The lockfile itself is
 * in the tree a proof names, so the proof's digest need not hold it.
 */

/**
 * The version of the rules by which dependencies are fetched and installed: the commands, what
 * their boxes see, and what is refused first. Bump it whenever one of them changes: a store or a
 * proof made under others is never used again.
 */
const RULES_VERSION = "deps-4";

/** What installs, as measured. */
export interface InstallFacts {
  readonly manager: string;
  /** As the program itself says it. */
  readonly version: string;
  /** Of the program's bytes. */
  readonly sha256: string;
  readonly platform: string;
  readonly arch: string;
}

const hashOf = (facts: InstallFacts, ...more: ReadonlyArray<string>) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        RULES_VERSION,
        facts.manager,
        facts.version,
        facts.sha256,
        facts.platform,
        facts.arch,
        ...more,
      ]),
    )
    .digest("hex");

/**
 * The folder of what one lockfile fetched: never shared with another's (§12-7), nor, where that
 * was without its peers, with one that has them.
 */
export const depsKeyOf = (
  facts: InstallFacts,
  lockfile: Uint8Array,
  omitsPeers = false,
): string => {
  const of = createHash("sha256").update(lockfile).digest("hex");
  return `${facts.manager}-${hashOf(facts, of, ...(omitsPeers ? ["no peers"] : []))}`;
};

/** What bun was given to write a lockfile from: another file or bun asks anew. */
export const writtenKeyOf = (facts: InstallFacts, files: GivenFiles): string =>
  hashOf(facts, JSON.stringify(files.map(({ path, text }) => [path, text])));

/**
 * A runner's deps digest, where it installs what each tree's own lockfile says, and then runs
 * `afterInstall`: what those commands run of the tree's is in the tree a proof names.
 */
export const installDigestOf = (
  facts: InstallFacts,
  afterInstall: ReadonlyArray<ReadonlyArray<string>> = [],
): string =>
  `install-${hashOf(facts, ...(afterInstall.length === 0 ? [] : [JSON.stringify(afterInstall)]))}+${RULES_VERSION}`;
