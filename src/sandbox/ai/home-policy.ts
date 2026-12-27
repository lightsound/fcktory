import { posix } from "node:path";

/*
 * What stays in a CLI's lasting HOME between two runs (docs/design/m4-adapters.md §5, §7).
 * A box writes there: all but the login is removed before the CLI reads it again.
 */

export interface HomeLayout {
  /** The file that says a HOME is the factory's to empty: a person's own has none. */
  readonly mark: string;
  /** The login file, by its path from the HOME. */
  readonly login: string;
  /** Files kept besides, each of which may be missing. */
  readonly besides?: ReadonlyArray<string>;
}

const keptIn = ({ mark, login, besides = [] }: HomeLayout) => [mark, login, ...besides];

/** The folders under the HOME that hold what is kept, each after the one it is in. */
export const keptFolders = (layout: HomeLayout): ReadonlyArray<string> => {
  const folders = new Set<string>();
  for (const file of keptIn(layout)) {
    const parts = file.split("/").slice(0, -1);
    parts.forEach((_, depth) => folders.add(parts.slice(0, depth + 1).join("/")));
  }
  return [...folders];
};

/**
 * What to remove from a folder of the HOME ("" is the HOME itself) that holds these names:
 * everything but what is kept and the folders it is in. Undefined when a name is no plain
 * one: a planted name with a newline is listed as two, and one of them could be "..".
 */
export const staleEntries = (
  layout: HomeLayout,
  folder: string,
  names: ReadonlyArray<string>,
): ReadonlyArray<string> | undefined => {
  if (names.some((name) => name === "" || name === "." || name === ".." || name.includes("/")))
    return undefined;
  const kept = new Set([...keptIn(layout), ...keptFolders(layout)]);
  return names.filter((name) => !kept.has(posix.join(folder, name)));
};
