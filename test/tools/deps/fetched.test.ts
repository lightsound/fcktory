import { describe, expect, it } from "vitest";
import { notFetched, omitsPeers } from "../../../src/tools/deps/fetched.ts";

/*
 * Whether bun's store has every package a lockfile needs here, by the names of its folders as bun
 * 1.4 writes them (deps-store.md §13): bun itself exits 0 without an optional one it did not get.
 */
const HASH = "c741c61626a2a7dd";
const FOLDERS = ["a@1.0.0@@@1", "@s/b@2.3.4@@@1", `c@1.0.0-${HASH}@@@1`, `d@1.0.0+ABC123@@@1`, "a"];
const missing = (...idents: ReadonlyArray<string>) =>
  notFetched(
    idents.map((ident) => {
      const cut = ident.indexOf("@", 1);
      return { name: ident.slice(0, cut), version: ident.slice(cut + 1) };
    }),
    FOLDERS,
  );

describe("notFetched", () => {
  it("is nothing where each has its folder", () => {
    expect(missing("a@1.0.0", "@s/b@2.3.4", "c@1.0.0-rc.1", "d@1.0.0+build.5")).toEqual([]);
    expect(missing()).toEqual([]);
  });

  it("names those without one", () => {
    expect(missing("a@1.0.1", "b@2.3.4", "c@1.0.0", "a@1.0.0-rc.1", "d@1.0.0", "a@1.0.0")).toEqual([
      "a@1.0.1",
      "b@2.3.4",
      "c@1.0.0",
      "a@1.0.0-rc.1",
      "d@1.0.0",
    ]);
  });

  it("takes no folder of another form for a package's", () => {
    const has = (folder: string, version = "1.0.0") =>
      notFetched([{ name: "a", version }], [folder]).length === 0;
    expect(has("a@1.0.0@@@1")).toBe(true);
    expect(has("a@10.20.30@@@12", "10.20.30")).toBe(true);
    for (const folder of [
      "a@1.0.0",
      "a@1.0.0@@@",
      "a@1.0.0@@@x",
      "a@1.0.0@@@1.tmp",
      "a@1.0.0-zz@@@1",
      "a@1x0.0@@@1",
      "a@1.0x0@@@1",
      "a@1.0@@@1",
      "@1.0.0@@@1",
      `a@1.0.0-${HASH}@@@1`,
      "a@1.0.0+ABC123@@@1",
    ]) {
      expect(has(folder), folder).toBe(false);
    }
    expect(has("a@1.0.0+ABC123@@@1", "1.0.0-rc.1")).toBe(false);
    expect(has(`a@1.0.0-${HASH}+ABC123@@@1`, "1.0.0-rc.1+b")).toBe(true);
    expect(has(`a@1.0.0-${HASH}+ABC123@@@1`, "1.0.0-rc.1")).toBe(false);
  });

  it("counts prereleases, of which a folder's name has a hash alone", () => {
    expect(missing("c@1.0.0-rc.1", "c@1.0.0-rc.2")).toEqual(["c@1.0.0-rc.1 or c@1.0.0-rc.2"]);
  });
});

describe("omitsPeers", () => {
  const MANY = 'coveragePathIgnorePatterns = [\n  "**/fixtures/**",\n]\n';

  /*
   * What bun 1.5.0 did with each as the bunfig.toml of a repository with a peer: `true` where it
   * fetched all but that.
   */
  it("reads the plain form as bun does", () => {
    for (const [text, omits] of [
      ["[install]\npeer = false\n", true],
      ["[install]\npeer = false", true],
      ["# x\r\n[install] # y\r\n\tpeer=false# z\r\n", true],
      [" [ install ] # y\npeer = false\n", true],
      ["install.peer = false\n", true],
      [
        '[test]\nroot = "x"\ncoverage = [ "a", "b" ]\n[install]\nexact = true # peer\npeer = false\n[run]\nbun = true\n',
        true,
      ],
      ["[install]\npeer = true\n", false],
      ["[test]\npeer = false\n", false],
      ["[test]\ninstall.peer = false\n", false],
      ["[install]\ninstall.peer = false\n", false],
      ["[install.cache]\npeer = false\n", false],
      ["peer = false\n", false],
      ["[install]\n# peer = false\n", false],
      // Tables of that name, and none of yes or no.
      ["[install.peer]\nx = false\n", false],
      ["install.peer.x = false\n", false],
      // The word, and no setting of that name (#54, Sol B1 of the second audit).
      [`[test]\nroot = "./peer-tests"\n${MANY}`, false],
      [`# peer = false\n[test]\n${MANY}`, false],
      ['[test]\ncoveragePathIgnorePatterns = [\n  "peer", # peer\n  "x-peer = 1",\n]\n', false],
    ] as const) {
      expect(omitsPeers(text), text).toBe(omits);
    }
    expect(omitsPeers(undefined)).toBe(false);
    // Whatever else is in one that has no word of peers is not looked at.
    expect(omitsPeers('install = { exact = true }\nx = """\n"""\n')).toBe(false);
    expect(omitsPeers('# peer\nx = """\n"""\n')).toBe(false);
  });

  it("says it cannot tell where it is written otherwise, whatever bun makes of it", () => {
    for (const text of [
      // Bun leaves the peers out by these,
      '[install]\n"peer" = false\n',
      "[install]\n'peer' = false\n",
      '["install"]\npeer = false\n',
      "install = { peer = false }\n",
      "install . peer = false\n",
      `[install]\npeer = false\n[test]\n${MANY}`,
      'install = { x = """\n# """, peer = false }\n',
      '[install]\n"\\u0070eer" = false\n',
      "[install]\nx = [\n[1]\n]\npeer = false\n",
      "\ufeff[install]\npeer = false\n",
      // not by these,
      '[test]\nroot = """\n[install]\npeer = false\n"""\n',
      "[test]\nroot = '''\n[install]\npeer = false\n'''\n",
      '[install]\npeer = "false"\n',
      "[install]\npeer = 0\n",
      "[install]\npeer = xfalse\n",
      "[install]\npeer = falsex\n",
      "[install] x\npeer = false\n",
      "install.peer.x = 1\n[install]\npeer = false\n",
      "[[install]]\npeer = false\n",
      // and stops at these.
      "[install]\npeer = true\npeer = false\n",
      "[install]\n# a\rpeer = false\n",
      "[install]\npeer = false, x\n",
    ]) {
      expect(omitsPeers(text), text).toBeUndefined();
    }
  });
});
