import { describe, expect, it } from "vitest";
import { canonicalizeWithMissingTail } from "../../src/sandbox/paths.ts";

/** A fake file system: existing paths and their real paths (symlinks resolved). */
const fs = (real: Readonly<Record<string, string>>) => (path: string) => {
  const resolved = real[path];
  if (resolved === undefined) {
    throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
  }
  return resolved;
};

const MAC = fs({
  "/": "/",
  "/tmp": "/private/tmp",
  "/tmp/box": "/private/tmp/box",
  "/var": "/private/var",
  "/Users": "/Users",
  "/Users/me": "/Users/me",
  "/Users/me/link": "/Users/me/target",
});

describe("canonicalizeWithMissingTail", () => {
  it.each([
    ["/tmp/box", "/private/tmp/box"],
    ["/tmp/box/not/yet", "/private/tmp/box/not/yet"],
    ["/tmp/new", "/private/tmp/new"],
    ["/var/folders/x", "/private/var/folders/x"],
    ["/Users/me/link/missing", "/Users/me/target/missing"],
    ["/Users/me", "/Users/me"],
    ["/nope/deeper", "/nope/deeper"],
    ["/", "/"],
  ])("resolves %s to %s", (path, canonical) => {
    expect(canonicalizeWithMissingTail(path, MAC)).toBe(canonical);
  });

  it("propagates errors other than a missing path", () => {
    const denied = (path: string) => {
      if (path === "/") return "/";
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    };
    expect(() => canonicalizeWithMissingTail("/secret/x", denied)).toThrow("EACCES");
  });

  it("refuses a path that is not clean and absolute", () => {
    expect(() => canonicalizeWithMissingTail("tmp/x", MAC)).toThrow(/clean absolute/);
    expect(() => canonicalizeWithMissingTail("/tmp/../etc", MAC)).toThrow(/clean absolute/);
  });

  it("treats ENOTDIR like a missing path", () => {
    const real = (path: string) => {
      if (path === "/" || path === "/file") return path;
      throw Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" });
    };
    expect(canonicalizeWithMissingTail("/file/x/y", real)).toBe("/file/x/y");
  });
});

describe("canonicalizeWithMissingTail at the root", () => {
  it("resolves through the root itself when nothing below exists", () => {
    const rooted = fs({ "/": "/R" });
    expect(canonicalizeWithMissingTail("/x/y", rooted)).toBe("/R/x/y");
    expect(canonicalizeWithMissingTail("/", rooted)).toBe("/R");
  });
});
