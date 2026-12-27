import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { uiProblems, type UiLock, type UiPackage } from "../../scripts/verify-ui.ts";

const read = (path: string): unknown =>
  JSON.parse(readFileSync(join(import.meta.dirname, "../..", path), "utf8"));
const pkg = read("packages/ui/package.json") as UiPackage;
const lock = read("packages/ui/package-lock.json") as UiLock;
const root = {
  vite: pkg.devDependencies!.vite,
  vitest: pkg.devDependencies!.vitest,
  "vite-plus": pkg.devDependencies!["vite-plus"],
};

const SRI = `sha512-${Buffer.alloc(64, 7).toString("base64")}`;

/** The lock with one of its packages changed. */
const locked = (path: string, change: UiLock["packages"][string]): UiLock => ({
  packages: { ...lock.packages, [path]: { ...lock.packages[path], ...change } },
});
const problems = (over: { pkg?: UiPackage; lock?: UiLock; root?: object } = {}) =>
  uiProblems({
    pkg: over.pkg ?? pkg,
    lock: over.lock ?? lock,
    root: { ...root, ...over.root },
    isForbidden: (name) => name === "left-pad",
  });

describe("uiProblems", () => {
  it("finds nothing wrong with what is committed", () => {
    expect(problems()).toEqual([]);
  });

  it("wants every locked package from the npm registry, with its integrity", () => {
    const deep = "node_modules/a/node_modules/@b/c";
    const good = { version: "1.0.0", integrity: SRI };
    for (const resolved of [
      undefined,
      "https://example.com/c.tgz",
      "http://registry.npmjs.org/c.tgz",
      "https://registry.npmjs.org.example.com/c.tgz",
      "git+ssh://git@github.com/b/c.git#1",
    ]) {
      expect(problems({ lock: locked(deep, { ...good, resolved }) })).toEqual([
        `packages/ui: ${deep} is not locked to registry.npmjs.org (${resolved})`,
      ]);
    }
    const resolved = "https://registry.npmjs.org/@b/c/-/c-1.0.0.tgz";
    expect(problems({ lock: locked(deep, { ...good, resolved }) })).toEqual([]);
    const digest = (bytes: number) => Buffer.alloc(bytes, 7).toString("base64");
    for (const integrity of [
      undefined,
      "",
      "invalid-but-present",
      "sha512-",
      "sha512-x",
      `sha512-${digest(63)}`,
      `sha512-${digest(65)}`,
      `sha512-${digest(66)}`,
      `sha1-${digest(20)}`,
      `sha256-${digest(64)}`,
      SRI.slice(0, -2),
      SRI.replace("H", "*"),
      SRI.replace(/.==$/, "x=="),
      ` ${SRI}`,
      `${SRI}\n`,
      `${SRI} ${SRI}`,
    ]) {
      expect(problems({ lock: locked(deep, { ...good, resolved, integrity }) })).toEqual([
        `packages/ui: ${deep} is locked without a sha512 integrity (${integrity})`,
      ]);
    }
  });

  it("wants what is depended on locked at the version it is pinned to", () => {
    expect(problems({ lock: locked("node_modules/solid-js", { version: "2.0.5" }) })).toEqual([
      "packages/ui: solid-js is locked at 2.0.5, not at the pinned 2.0.6",
    ]);
    const { "node_modules/solid-js": _, ...others } = lock.packages;
    expect(problems({ lock: { packages: others } })).toEqual([
      "packages/ui: solid-js is locked at undefined, not at the pinned 2.0.6",
    ]);
    // An alias is another package under the name: both have to be the pinned ones.
    expect(problems({ lock: locked("node_modules/vite", { version: "8.0.0" }) })).toHaveLength(1);
    expect(problems({ lock: locked("node_modules/vite", { name: "vite" }) })).toHaveLength(1);
  });

  it("wants vite, vitest and vite-plus to be the root's", () => {
    for (const name of ["vite", "vitest", "vite-plus"] as const) {
      expect(problems({ root: { [name]: "9.9.9" } })).toEqual([
        `packages/ui: ${name} must be the root's (9.9.9)`,
      ]);
    }
  });

  it("wants exact pins, no forbidden name, and a lock that says something", () => {
    const loose = { ...pkg, dependencies: { ...pkg.dependencies, "solid-js": "^2.0.6" } };
    expect(problems({ pkg: loose })).toContain("packages/ui: solid-js@^2.0.6 is not an exact pin");
    const bad = { resolved: "https://registry.npmjs.org/x.tgz", integrity: SRI };
    expect(problems({ lock: locked("node_modules/z/node_modules/left-pad", bad) })).toEqual([
      "packages/ui: forbidden package left-pad (docs/technical-decisions.md)",
    ]);
    expect(problems({ lock: locked("node_modules/z", { ...bad, name: "left-pad" }) })).toHaveLength(
      1,
    );
    expect(problems({ lock: { packages: {} } })).toContain(
      "packages/ui: no locked package was inspected",
    );
  });
});
