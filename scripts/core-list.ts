import { dirname, matchesGlob } from "node:path/posix";

/*
 * Whether mutation-core.json says of every source beside the safety core what it is. In most
 * folders a file of the core is named by itself, so one cut out of it is in no list, and
 * `verify diff` passes it by without a word. Pure.
 */

/** The lists of mutation-core.json a source may be in: exactly one of them. */
export const LISTS = ["core", "coreNext", "auditOnly", "outside"] as const;
type List = (typeof LISTS)[number];
export type CoreLists = Readonly<Record<List, ReadonlyArray<string>>>;

const isGlob = (entry: string): boolean => entry.includes("*");

/** The folders in which a file of the core is named by itself: all under them is to be placed. */
export const watchedDirs = (core: ReadonlyArray<string>): ReadonlyArray<string> =>
  [...new Set(core.filter((entry) => !isGlob(entry)).map((entry) => dirname(entry)))].sort();

interface Misplaced {
  readonly path: string;
  /** None: no list names it. More than one: they do not agree. */
  readonly lists: ReadonlyArray<List>;
}

/** The sources under a watched folder that no list names, or more than one does. */
export const misplaced = (
  lists: CoreLists,
  sources: ReadonlyArray<string>,
): ReadonlyArray<Misplaced> => {
  const dirs = watchedDirs(lists.core);
  return sources
    .filter((path) => dirs.some((dir) => path.startsWith(`${dir}/`)))
    .map((path) => ({
      path,
      lists: LISTS.filter((list) => lists[list].some((entry) => matchesGlob(path, entry))),
    }))
    .filter((placed) => placed.lists.length !== 1);
};

/**
 * The entries outside the core that name no source: a file that went leaves its line behind.
 * The core itself may name a path that is not written yet.
 */
export const stale = (lists: CoreLists, sources: ReadonlyArray<string>): ReadonlyArray<string> =>
  LISTS.filter((list) => list !== "core")
    .flatMap((list) => lists[list])
    .filter((entry) => !sources.some((path) => matchesGlob(path, entry)));
