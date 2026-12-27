import { lstatSync, type Stats } from "node:fs";

/**
 * What is at a host path, a symlink not followed; `undefined` when nothing is there.
 * Throws when it cannot be looked at (a folder closed to the controller): a box opened as
 * if nothing were there would show what it was to hide, or follow a link nobody saw.
 */
const lookAt = (path: string): Stats | undefined => {
  try {
    return lstatSync(path);
  } catch (cause) {
    const { code } = cause as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw cause;
  }
};

export const isSymlink = (path: string): boolean => lookAt(path)?.isSymbolicLink() ?? false;

export const kindOf = (path: string): "dir" | "file" | undefined => {
  const found = lookAt(path);
  return found === undefined ? undefined : found.isDirectory() ? "dir" : "file";
};
