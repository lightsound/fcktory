import { describe, expect, it } from "vitest";
import { foldName, isPackageName, modulesPath } from "../../../src/tools/deps/names.ts";

/*
 * Bun keeps a node_modules that is already there without looking into it, and a Mac's disk
 * takes many spellings for that name (deps-store.md §10-1, §12-7).
 */

describe("modulesPath", () => {
  it("finds the first path with a part named node_modules, at any depth", () => {
    expect(modulesPath(["src/a.ts", "packages/x/node_modules/y/index.js"])).toBe(
      "packages/x/node_modules/y/index.js",
    );
    expect(modulesPath(["node_modules"])).toBe("node_modules");
    expect(modulesPath(["a/node_modules/b", "node_modules/c"])).toBe("a/node_modules/b");
  });

  it("finds it in every spelling a disk may take for it", () => {
    for (const name of [
      "Node_Modules",
      "NODE_MODULES",
      "node_module\u017f", // the long s, an s to a disk that ignores case
      "node\u200b_modules", // a character no one sees
      "node_modules\ufeff",
      "\uff4eode_modules", // full width
    ]) {
      expect(modulesPath([`a/${name}/b.js`]), name).toBe(`a/${name}/b.js`);
    }
  });

  it("leaves other names alone", () => {
    expect(
      modulesPath(["node_modules.md", "docs/my_node_modules/a", "node-modules/a", "src/node.ts"]),
    ).toBeUndefined();
    expect(modulesPath([])).toBeUndefined();
  });
});

describe("isPackageName", () => {
  it("takes a name of 214 letters at most", () => {
    expect(isPackageName("a".repeat(214))).toBe(true);
    expect(isPackageName("a".repeat(215))).toBe(false);
  });
});

describe("foldName", () => {
  it("leaves out every letter no one sees, and folds one that is two in capitals", () => {
    expect(foldName("\u200ba\u200b\u2060b\u200b")).toBe("ab");
    expect(foldName("\u00df")).toBe("ss");
    expect(foldName("\u0390")).toBe(foldName("\u1fd3"));
  });

  it("is the same for names one disk may take for one, and another for others", () => {
    expect(foldName("Package.JSON")).toBe("package.json");
    expect(foldName("\u00e9")).toBe(foldName("e\u0301"));
    expect(foldName(".npmrc")).toBe(".npmrc");
    expect(foldName("npmrc")).not.toBe(foldName(".npmrc"));
  });
});
