import { isCleanAbsolute } from "./spec.ts";

const MISSING: ReadonlySet<string | undefined> = new Set(["ENOENT", "ENOTDIR"]);

/**
 * The canonical spelling of a path that may not exist yet: the deepest
 * existing ancestor is resolved with `realpath` (symlinks such as macOS
 * `/tmp` → `/private/tmp`) and the missing tail is appended unchanged. Seatbelt
 * matches canonical paths, so rules for not-yet-created paths would otherwise
 * fail open (docs/technical-decisions.md §1 Mode A).
 */
export const canonicalizeWithMissingTail = (
  path: string,
  realpath: (path: string) => string,
): string => {
  if (!isCleanAbsolute(path)) throw new Error(`not a clean absolute path: ${path}`);
  const segments = path.slice(1).split("/");
  for (let keep = segments.length; keep >= 0; keep -= 1) {
    const ancestor = `/${segments.slice(0, keep).join("/")}`;
    try {
      const resolved = realpath(ancestor);
      const tail = segments.slice(keep);
      if (tail.length === 0) return resolved;
      return `${resolved === "/" ? "" : resolved}/${tail.join("/")}`;
    } catch (error) {
      if (!MISSING.has((error as { code?: string }).code)) throw error;
    }
  }
  return path;
};
