/*
 * Names as a disk may take them (docs/design/deps-store.md §10-1): a Mac's ignores case, and the
 * way a letter with a mark is written. Folded here further than any disk does, so that a name is
 * refused rather than missed.
 */

/** What no one sees in a name, and some disks leave out. */
const UNSEEN = /\p{Default_Ignorable_Code_Point}/gu;

/** The same text for any two names one disk may take for the same. */
export const foldName = (name: string): string =>
  name.normalize("NFKD").replace(UNSEEN, "").toUpperCase().toLowerCase().normalize("NFKD");

/**
 * The first of a tree's paths with a part named node_modules, in any spelling: Bun keeps one
 * that is already there without looking into it (§12-7), so none may come with a sealed tree.
 */
export const modulesPath = (paths: ReadonlyArray<string>): string | undefined =>
  paths.find((path) => path.split("/").some((part) => foldName(part) === "node_modules"));

/** A package's name as npm has long taken them, capitals included. */
const PACKAGE = /^(?:@[A-Za-z0-9~-][A-Za-z0-9._~-]*\/)?[A-Za-z0-9~-][A-Za-z0-9._~-]*$/;

export const isPackageName = (name: string): boolean =>
  name.length <= 214 && PACKAGE.test(name) && foldName(name) !== "node_modules";
