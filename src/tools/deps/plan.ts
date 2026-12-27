import { checkBunLock } from "./bun-lock.ts";
import { type DependencyChange, dependencyChanges, type Manifests, SETTINGS } from "./changes.ts";
import { credentialsIn } from "./credentials.ts";
import { omitsPeers } from "./fetched.ts";
import { asksOf, managerOf } from "./manager.ts";
import { modulesPath } from "./names.ts";
import type { DatedChanges } from "./resolved.ts";

/*
 * Whether, and from what, the dependencies of a check are installed (docs/design/deps-store.md
 * §12-1, §12-8), and what lockfile a tree an AI made is sealed with: its base's, or the one the
 * factory has bun write for its package.json, never the AI's own.
 * Pure: the boxes that fetch and install are bun-store.ts and snapshot-runner.ts.
 */

/** What of a tree is looked at. */
export interface TreeFiles {
  /** Every path in it. */
  readonly paths: ReadonlyArray<string>;
  readonly manifests: Manifests;
}

/** What a box of bun's is given of a tree. */
export type GivenFiles = ReadonlyArray<{ readonly path: string; readonly text: string }>;

/**
 * What came of asking bun for a lockfile: it, null where nothing is asked for any more and bun
 * leaves none, or why there is none, for the AI to read.
 */
export type Written =
  | { readonly lockfile: string | null }
  | { readonly reasons: ReadonlyArray<string> };

/** The same as it is kept: with what changed by it. */
export type Kept =
  | Extract<Written, { readonly reasons: unknown }>
  | (Extract<Written, { readonly lockfile: unknown }> & { readonly changes: DatedChanges });

/** What an owner is told of the dependencies of what a run made. */
export type DependencyNews =
  | { readonly kind: "none" }
  | { readonly kind: "changed"; readonly changes: DatedChanges }
  /** Asked for in a package.json, and not in the lockfile: no install would bring it. */
  | { readonly kind: "unsettled"; readonly reasons: ReadonlyArray<string> }
  /** The lockfile is neither the base's nor one on record as the factory's. */
  | { readonly kind: "unknown" };

/** Not to be installed: by what the owner or the machine gave, or (`sentBack`) by what an AI did. */
type Refused =
  | {
      readonly kind: "refused";
      readonly about: "modules" | "manager" | "changed" | "lockfile" | "settings";
      readonly why: string;
    }
  | { readonly kind: "sentBack"; readonly reasons: ReadonlyArray<string> };

type InstallPlan =
  | Refused
  | { readonly kind: "none" }
  | {
      readonly kind: "install";
      readonly lockfile: string;
      /** The folder of each workspace, "" for the top. */
      readonly workspaces: ReadonlyArray<string>;
      /** All that the box with the network is given. */
      readonly files: GivenFiles;
      /** Whether bun leaves out what only peers ask for. */
      readonly omitsPeers: boolean;
    };

type LockPlan =
  | { readonly kind: "keep" }
  /** The base's own, whatever the tree has. */
  | { readonly kind: "base"; readonly lockfile: string }
  /** One bun is to write from the base's, by `files`. */
  | {
      readonly kind: "write";
      readonly base: string;
      readonly files: GivenFiles;
      readonly changes: ReadonlyArray<DependencyChange>;
      /** Whether a repository like this has no lockfile: bun may leave none. */
      readonly asksForNothing: boolean;
    };

export const LOCKFILE = "bun.lock";

const refused = (about: "modules" | "manager" | "changed" | "lockfile" | "settings", why: string) =>
  ({ kind: "refused", about, why }) as const;
const sentBack = (...reasons: ReadonlyArray<string>) => ({ kind: "sentBack", reasons }) as const;

const UNSURE_PEERS =
  'bunfig.toml sets "peer" in a form that is not read here: write peer = false (or true) on a line of its own under [install], and every other setting on one line';

/** `lockfile`, checked, with the manifests of `tree` it names and the settings of `base`. */
const filesFor = (lockfile: string, base: TreeFiles, tree: TreeFiles) => {
  const lock = checkBunLock(lockfile);
  if ("why" in lock) return refused("lockfile", `${LOCKFILE}: ${lock.why}`);
  const files: Array<GivenFiles[number]> = [];
  for (const { path } of lock.workspaces) {
    const manifest = path === "" ? "package.json" : `${path}/package.json`;
    const text = tree.manifests.get(manifest);
    if (typeof text !== "string") {
      return refused(
        "lockfile",
        `${LOCKFILE}: workspace ${JSON.stringify(path)} has no package.json in the tree`,
      );
    }
    files.push({ path: manifest, text });
  }
  files.push({ path: LOCKFILE, text: lockfile });
  for (const path of SETTINGS) {
    const text = base.manifests.get(path);
    if (typeof text !== "string") continue;
    const held = credentialsIn(path, text);
    if (held.length > 0) {
      const why = `${path} holds a credential in plain text (${held.join(", ")})`;
      return refused("settings", why);
    }
    files.push({ path, text });
  }
  const isWithout = omitsPeers(base.manifests.get("bunfig.toml") ?? undefined);
  if (isWithout === undefined) return refused("settings", UNSURE_PEERS);
  return {
    kind: "files",
    files,
    workspaces: lock.workspaces.map(({ path }) => path),
    omitsPeers: isWithout,
  } as const;
};

/** Whether `tree` has just this lockfile, or none for null. */
const hasLockfile = (tree: TreeFiles, lockfile: string | null): boolean =>
  lockfile === null ? !tree.manifests.has(LOCKFILE) : tree.manifests.get(LOCKFILE) === lockfile;

const notWritten = (changes: ReadonlyArray<DependencyChange>): string => {
  const names = new Set(changes.map(({ name }) => name));
  return `the factory wrote no ${LOCKFILE} for the change of ${[...names].join(", ")}`;
};

/** What `tree` makes of the dependencies of `base`, its lockfile not looked at. */
const compare = (base: TreeFiles, tree: TreeFiles) => {
  const manager = managerOf(base.paths, base.manifests.get("package.json") ?? undefined);
  if (manager.kind === "refused") return refused("manager", manager.why);
  if (manager.kind === "none") {
    // By its package.json alone: a lockfile with nothing asked for brings nothing.
    const now = asksOf(tree.manifests.get("package.json") ?? undefined);
    if (now.kind === "nothing") return { kind: "none" } as const;
    return sentBack(
      now.kind === "refused"
        ? now.why
        : "this repository has no dependencies, and none can be added to it here",
    );
  }
  const lockfile = base.manifests.get(LOCKFILE);
  if (typeof lockfile !== "string") {
    return refused("lockfile", `${LOCKFILE} is not a file that can be read`);
  }
  const changed = dependencyChanges(base.manifests, tree.manifests);
  if (changed.kind === "refused") return { ...sentBack(...changed.reasons), lockfile };
  return {
    kind: "bun",
    version: manager.version,
    lockfile,
    changes: changed.kind === "none" ? [] : changed.changes,
  } as const;
};

/** What the tree an AI made is to have as its lockfile before it is sealed. */
export const planLockfile = (base: TreeFiles, tree: TreeFiles): LockPlan => {
  const seen = compare(base, tree);
  if (seen.kind === "sentBack" && "lockfile" in seen) {
    return { kind: "base", lockfile: seen.lockfile };
  }
  if (seen.kind !== "bun") return { kind: "keep" };
  const { lockfile, changes } = seen;
  if (changes.length === 0) return { kind: "base", lockfile };
  const given = filesFor(lockfile, base, tree);
  // Not to be installed either way: `planInstall` says why.
  if (given.kind === "refused") return { kind: "base", lockfile };
  // Told as of a base commit, which this tree is to become.
  const next = asksOf(tree.manifests.get("package.json") ?? undefined);
  const asksForNothing = next.kind === "nothing";
  return { kind: "write", base: lockfile, files: given.files, changes, asksForNothing };
};

/**
 * `version`: of the bun that would install. `written`: what the factory had bun write for a tree
 * whose dependencies changed, by the files bun was given (`planLockfile`), or undefined.
 */
export const planInstall = (
  base: TreeFiles,
  tree: TreeFiles,
  version: string,
  written: (files: GivenFiles) => Written | undefined = () => undefined,
): InstallPlan => {
  const seen = compare(base, tree);
  if (seen.kind === "sentBack") return sentBack(...seen.reasons);
  if (seen.kind !== "bun") return seen;
  if (seen.version !== undefined && seen.version !== version) {
    return refused(
      "manager",
      `the repository names bun ${seen.version}, and this machine has ${version}`,
    );
  }
  const modules = modulesPath(tree.paths);
  if (modules !== undefined) {
    const why = `the tree has a node_modules of its own: ${JSON.stringify(modules)}`;
    return modulesPath(base.paths) === undefined ? sentBack(why) : refused("modules", why);
  }
  let lockfile: string | null = seen.lockfile;
  if (seen.changes.length > 0) {
    const given = filesFor(lockfile, base, tree);
    if (given.kind === "refused") return given;
    const own = written(given.files);
    if (own === undefined) return refused("changed", notWritten(seen.changes));
    if ("reasons" in own) return sentBack(...own.reasons);
    ({ lockfile } = own);
  }
  if (!hasLockfile(tree, lockfile))
    return refused("changed", `${LOCKFILE} is not the one the factory gave the tree`);
  if (lockfile === null) return { kind: "none" };
  const given = filesFor(lockfile, base, tree);
  if (given.kind === "refused") return given;
  const { files, workspaces, omitsPeers: isWithout } = given;
  return { kind: "install", lockfile, workspaces, files, omitsPeers: isWithout };
};

/**
 * What came of the dependencies of `base` in `tree`, by the lockfile it was sealed with. Whatever
 * a package.json asks for is in bun's lockfile too, so one that is still the base's after a change
 * lacks it, whoever made the tree. `keptOf`: as `written` of `planInstall`, with what changed.
 */
export const dependencyNews = (
  base: TreeFiles,
  tree: TreeFiles,
  keptOf: (files: GivenFiles) => Kept | undefined,
): DependencyNews => {
  const seen = compare(base, tree);
  if (seen.kind === "none") return seen;
  const none = { kind: "none" } as const;
  const unknown = { kind: "unknown" } as const;
  // Of another manager's repository nothing was ever told.
  if (seen.kind === "refused") return seen.about === "manager" ? none : unknown;
  // Asked for where the base asked for nothing: no lockfile in the tree is the factory's.
  if (!("lockfile" in seen)) return { kind: "unsettled", reasons: seen.reasons };
  const isBase = hasLockfile(tree, seen.lockfile);
  const unsettled = (reasons: ReadonlyArray<string>): DependencyNews =>
    isBase ? { kind: "unsettled", reasons } : unknown;
  if (seen.kind === "sentBack") return unsettled(seen.reasons);
  if (seen.changes.length === 0) return isBase ? none : unknown;
  const given = filesFor(seen.lockfile, base, tree);
  if (given.kind === "refused") return unsettled([given.why]);
  const kept = keptOf(given.files);
  if (kept !== undefined && "lockfile" in kept && hasLockfile(tree, kept.lockfile)) {
    return { kind: "changed", changes: kept.changes };
  }
  return unsettled(
    kept !== undefined && "reasons" in kept ? kept.reasons : [notWritten(seen.changes)],
  );
};
