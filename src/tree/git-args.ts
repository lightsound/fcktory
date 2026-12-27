/**
 * The pure half of the TreeStore (docs/design/m2-sandbox.md §8): how fcktory
 * calls git on its own object store, and what it checks in the trees it gets.
 */

/** The empty tree of a SHA-1 store (fcktory's store is created `--object-format=sha1`). */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** A git object name: SHA-1 (40) or SHA-256 (64) in lowercase hex, nothing else. */
export const isTreeSha = (value: string): boolean => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

/** Run ids used as a single Git ref component (pins and delivery branches). */
export const isRefRunId = (id: string): boolean =>
  /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(id) &&
  !id.includes("..") &&
  !/(?:\.|\.lock)$/i.test(id);

interface GitPlace {
  /** fcktory's bare object store, owned by the control plane. */
  readonly gitDir: string;
  /** A box's work tree; read by `add`, written by `checkout-index`. */
  readonly workTree?: string;
  /** A throwaway index, so concurrent snapshots never share one. */
  readonly index?: string;
}

/**
 * argv and environment for one git call. The work tree is the box's, so
 * nothing in it or in the caller's environment may configure git: no system or
 * global config, no hooks, no fsmonitor command, no line-ending rewrites, no
 * attributes (`--attr-source` is the empty tree, so a `.gitattributes` the box wrote
 * cannot rewrite eol, ident or encoding in or out of the store; nor can the
 * system's or a global one), and symlinks recorded as links. `safe.directory`
 * names only fcktory's store.
 */
export const gitCommand = (
  place: GitPlace,
  args: ReadonlyArray<string>,
): { readonly args: ReadonlyArray<string>; readonly env: Readonly<Record<string, string>> } => ({
  args: [
    "-c",
    `safe.directory=${place.gitDir}`,
    "-c",
    "core.hooksPath=/dev/null",
    // A waiting Run can still need an old, unpinned tree when another Run fetches.
    "-c",
    "gc.auto=0",
    "-c",
    "maintenance.auto=false",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.symlinks=true",
    "-c",
    "core.autocrlf=false",
    // --attr-source (git 2.40+) fails on an older git, where attr.tree would be ignored.
    `--attr-source=${EMPTY_TREE}`,
    "-c",
    "core.attributesFile=/dev/null",
    `--git-dir=${place.gitDir}`,
    ...(place.workTree === undefined ? [] : [`--work-tree=${place.workTree}`]),
    ...args,
  ],
  env: {
    PATH: "/usr/bin:/bin",
    ...(place.index === undefined ? {} : { GIT_INDEX_FILE: place.index }),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    HOME: "/nonexistent",
  },
});

/**
 * Paths (relative to the work tree, `/`-separated) of `.git` entries below its
 * root: a directory, file (`gitdir: …`) or symlink there makes git treat the
 * directory as another repository (refused before git reads it). The root's own
 * `.git` is a name git always ignores.
 */
export const nestedGitEntries = (paths: ReadonlyArray<string>): ReadonlyArray<string> =>
  paths.filter((path) => {
    const segments = path.split("/");
    return !isDotGit(segments[0]!) && segments.some(isDotGit);
  });

/** Code points HFS+ ignores in names (git's own is_hfs_dotgit list). */
const HFS_IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

/**
 * Whether a path segment may name `.git` on some filesystem: any case (APFS,
 * HFS+ and NTFS ignore it), with characters HFS+ ignores, with trailing dots or
 * spaces (NTFS drops them), or as the NTFS short name `git~1` (audit 3a-1 R2-B1).
 */
const isDotGit = (segment: string): boolean => {
  const name = segment
    .replace(HFS_IGNORED, "")
    .toLowerCase()
    .replace(/[. ]+$/, "");
  return name === ".git" || name === "git~1";
};

/** `path → "mode type sha"` of the gitlink (submodule) entries in `git ls-tree -r -z` output. */
const gitlinks = (lsTree: string): ReadonlyMap<string, string> =>
  new Map(
    lsTree
      .split("\0")
      .filter((entry) => entry.startsWith("160000 "))
      .map((entry) => [entry.slice(entry.indexOf("\t") + 1), entry] as const),
  );

/**
 * Gitlinks in `next` that `base` did not have as they are: a second line behind
 * `nestedGitEntries`, for a filesystem that takes yet another name for `.git`;
 * the files of such a "submodule" would vanish from the sealed tree.
 */
export const newGitlinks = (base: string, next: string): ReadonlyArray<string> => {
  const before = gitlinks(base);
  return [...gitlinks(next)]
    .filter(([path, entry]) => before.get(path) !== entry)
    .map(([path]) => path);
};
