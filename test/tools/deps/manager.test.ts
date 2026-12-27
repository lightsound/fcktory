import { describe, expect, it } from "vitest";
import { managerOf } from "../../../src/tools/deps/manager.ts";

/*
 * Which package manager installs a repository's dependencies (deps-store.md §12-9): told by the
 * lockfile at the top of the base commit alone. Only Bun has an inside; the rest is refused by
 * name, never installed by another.
 */

const PACKAGE = JSON.stringify({ name: "r", dependencies: { a: "1.0.0" } });
const why = (paths: ReadonlyArray<string>, manifest?: string) => {
  const found = managerOf(paths, manifest);
  return found.kind === "refused" ? found.why : found.kind;
};

describe("managerOf", () => {
  it("is bun for a bun.lock at the top", () => {
    expect(managerOf(["bun.lock", "package.json", "src/a.ts"], PACKAGE)).toEqual({ kind: "bun" });
    // Without a package.json too: what is wrong with that is told later, not taken for no use.
    expect(managerOf(["bun.lock"], undefined)).toEqual({ kind: "bun" });
  });

  it("carries the version the packageManager field names, without its hash", () => {
    const named = (packageManager: unknown) =>
      managerOf(["bun.lock"], JSON.stringify({ packageManager }));
    expect(named("bun@1.4.4")).toEqual({ kind: "bun", version: "1.4.4" });
    expect(named("bun@1.4.5-canary.2")).toEqual({ kind: "bun", version: "1.4.5-canary.2" });
    expect(named("bun@1.4.4+sha512.abc")).toEqual({ kind: "bun", version: "1.4.4" });
    expect(named("bun@1.10.23")).toEqual({ kind: "bun", version: "1.10.23" });
    expect(named("bun@10.1.1")).toEqual({ kind: "bun", version: "10.1.1" });
    for (const bad of [
      "xbun@1.4.4",
      "bun@1.4.4 x",
      "bun@1.4.4.1",
      "bun@1x4.4",
      "bun@1.4x4",
      "bun@1.4.4-",
      "bun@1.4.4+",
      "bun@1.4.4-a_b",
      "bun@1.4.4+a_b",
      "pnpm@12.0.0",
      "bun",
      "bun@^1.4.0",
      "bun@1.4",
      "bun@latest",
      3,
      null,
    ]) {
      expect(named(bad), String(bad)).toMatchObject({ kind: "refused" });
    }
    expect(why(["bun.lock"], JSON.stringify({ packageManager: "pnpm@12.0.0" }))).toBe(
      'packageManager is "pnpm@12.0.0", which does not name an exact version of bun',
    );
  });

  it("is none where nothing is to be installed", () => {
    expect(why(["src/a.ts"])).toBe("none");
    expect(why(["package.json"], '{"name":"r","scripts":{}}')).toBe("none");
    expect(why(["package.json"], '{"dependencies":{}}')).toBe("none");
    for (const empty of ["[]", "{}", '{"packages":[]}', '{"packages":[],"catalog":{"a":"1"}}'])
      expect(why(["package.json"], `{"workspaces":${empty}}`), empty).toBe("none");
    // A lockfile further down is another project's.
    expect(why(["examples/a/pnpm-lock.yaml"])).toBe("none");
  });

  it("refuses dependencies, or workspaces, without a lockfile", () => {
    for (const manifest of [
      PACKAGE,
      '{"devDependencies":{"a":"1"}}',
      '{"optionalDependencies":{"a":"1"}}',
      '{"peerDependencies":{"a":"1"}}',
      '{"workspaces":["packages/*"]}',
      '{"workspaces":{"packages":["packages/*"]}}',
      '{"workspaces":"packages/*"}',
    ]) {
      expect(why(["package.json"], manifest)).toBe("there are dependencies but no lockfile");
    }
  });

  it("refuses the managers with no inside yet, by name", () => {
    expect(why(["pnpm-lock.yaml"])).toBe("pnpm (pnpm-lock.yaml) is not supported yet");
    expect(why(["package-lock.json"])).toBe("npm (package-lock.json) is not supported yet");
    expect(why(["npm-shrinkwrap.json"])).toBe("npm (npm-shrinkwrap.json) is not supported yet");
    expect(why(["yarn.lock"])).toBe("yarn (yarn.lock) is not supported yet");
    expect(why(["bun.lockb"])).toBe("bun's binary lockfile (bun.lockb) is not supported yet");
  });

  it("guesses nothing between two lockfiles, or at a name that is nearly one", () => {
    expect(why(["bun.lock", "pnpm-lock.yaml"])).toBe(
      "more than one lockfile: bun.lock, pnpm-lock.yaml",
    );
    expect(why(["bun.lock", "bun.lockb"])).toBe("more than one lockfile: bun.lock, bun.lockb");
    expect(why(["Bun.lock"])).toBe('"Bun.lock" is not the name of a lockfile, letter for letter');
  });

  it("refuses a package.json it cannot read", () => {
    expect(why(["bun.lock", "package.json"], "{,}")).toBe("package.json: not JSON at character 1");
    for (const text of ["[]", "null", "1"]) {
      expect(why(["bun.lock", "package.json"], text)).toBe("package.json: not an object");
      expect(why(["package.json"], text)).toBe("package.json: not an object");
    }
  });
});
