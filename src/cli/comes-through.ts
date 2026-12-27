import { lstatSync, readlinkSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

/** As many links as a path may lead through before the system gives up on it. */
const MAX_LINKS = 40;

/**
 * Whether opening `path` reads anything of the folder `dir`: the file is in it, or a link on the
 * way there is. By the folder's own identity, for one name may be written in several ways. False
 * for what cannot be opened: opening it says so.
 */
export const comesThrough = (path: string, dir: string): boolean => {
  try {
    const { dev, ino } = statSync(dir, { bigint: true });
    const isInside = (at: string): boolean => {
      const one = lstatSync(at, { bigint: true });
      if (one.dev === dev && one.ino === ino) return true;
      const up = dirname(at);
      return up !== at && isInside(up);
    };
    const parts = (isAbsolute(path) ? path : `${process.cwd()}/${path}`).split("/");
    let at = "/";
    for (let links = 0; parts.length > 0 && links <= MAX_LINKS;) {
      const part = parts.shift()!;
      if (part === "" || part === ".") continue;
      const next = part === ".." ? dirname(at) : join(at, part);
      let isLink = false;
      if (part !== "..") {
        try {
          isLink = lstatSync(next).isSymbolicLink();
        } catch (error) {
          const code = (error as { readonly code?: string }).code;
          if (code === "ENOENT" || code === "ENOTDIR") return isInside(at);
          throw error;
        }
      }
      if (!isLink) {
        at = next;
        continue;
      }
      if (isInside(at)) return true;
      links += 1;
      const target = readlinkSync(next);
      if (isAbsolute(target)) at = "/";
      parts.unshift(...target.split("/"));
    }
    return isInside(at);
  } catch {
    return false;
  }
};
