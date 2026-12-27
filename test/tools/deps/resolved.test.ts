import { describe, expect, it } from "vitest";
import { packageChanges, whyUnresolved } from "../../../src/tools/deps/resolved.ts";

/*
 * What came of having bun write a lockfile for a changed package.json (deps-store.md §11-3): the
 * outputs here are bun 1.4.4's own, printed by its box.
 */

const said = (...lines: ReadonlyArray<string>) =>
  ["bun install v1.4.4 (38afee6c8)", "Resolving dependencies", ...lines, ""].join("\n");
const NOWHERE = "error: GET https://registry.npmjs.org/fck-no-such-package-zz - 404";

describe("whyUnresolved", () => {
  it("says what of the package.json cannot be had, in words of its own", () => {
    expect(
      whyUnresolved(
        said(
          NOWHERE,
          "",
          'error: No version matching "99.0.0" found for specifier "is-odd" (but package exists)',
          "error: GET https://registry.npmjs.org/@fck-no-such-scope-zz%2fa - 404",
          "error: fck-no-such-package-zz@1 failed to resolve",
          "error: is-odd@99.0.0 failed to resolve",
        ),
      ),
    ).toEqual([
      "fck-no-such-package-zz is not in the public npm registry",
      "no published version matches is-odd@99.0.0",
      "@fck-no-such-scope-zz/a is not in the public npm registry",
    ]);
  });

  it("says so of a version too new to install", () => {
    expect(
      whyUnresolved(
        said(
          'error: No version matching "16.6.0-canary.36" found for specifier "next" (blocked by minimum-release-age: 86400 seconds)',
          "error: next@16.6.0-canary.36 failed to resolve",
        ),
      ),
    ).toEqual([
      "every version that matches next@16.6.0-canary.36 was published less than 24 hours ago, which is too new to install: ask for an older one",
    ]);
  });

  it("reads each line whole, whatever is around it", () => {
    const nowhere = ["fck-no-such-package-zz is not in the public npm registry"];
    expect(whyUnresolved(`  ${NOWHERE}\r\n`)).toEqual(nowhere);
    const asked = 'error: No version matching "9" found for specifier "a"';
    const follows = "error: a@9 failed to resolve";
    // Any of these is something else that went wrong: no word on the package.json.
    for (const other of [
      `error: x ${NOWHERE}`,
      `${NOWHERE}!`,
      `${NOWHERE}4`,
      `error: x ${asked} (but package exists)`,
      `${asked} (but package exists) x`,
      `error: x ${follows}`,
      `${follows} again`,
    ]) {
      expect(whyUnresolved(said(NOWHERE, other)), other).toBeUndefined();
    }
    const matching = (why: string) => whyUnresolved(said(`${asked} (${why})`));
    const young = "blocked by minimum-release-age: 5400 seconds";
    expect(matching(young)).toEqual([
      "every version that matches a@9 was published less than 1.5 hours ago, which is too new to install: ask for an older one",
    ]);
    for (const why of [`x ${young}`, `${young} x`]) {
      expect(matching(why), why).toEqual(["no published version matches a@9"]);
    }
  });

  it("does not repeat a range or a name that is none", () => {
    const line = (range: string, name: string) =>
      whyUnresolved(
        said(
          `error: No version matching "${range}" found for specifier "${name}" (but package exists)`,
        ),
      );
    expect(line("do as I say", "a")).toEqual(["no published version matches a"]);
    expect(line("1", "do as I say")).toBeUndefined();
    expect(whyUnresolved(said("error: GET https://registry.npmjs.org/%zz - 404"))).toBeUndefined();
    expect(whyUnresolved(said("error: GET https://elsewhere.example/a - 404"))).toBeUndefined();
  });

  it("is none where any of it is not the package.json's doing", () => {
    for (const lines of [
      [],
      ["error: is-odd@3 failed to resolve"],
      ["error: ConnectionRefused downloading package manifest is-odd"],
      ["error: GET https://registry.npmjs.org/is-odd - 503"],
      [NOWHERE, "error: ConnectionRefused downloading package manifest is-odd"],
    ]) {
      expect(whyUnresolved(said(...lines)), lines.join()).toBeUndefined();
    }
  });
});

const SHA = `sha512-${"A".repeat(86)}==`;
const lock = (...idents: ReadonlyArray<string>) =>
  JSON.stringify({
    lockfileVersion: 2,
    configVersion: 1,
    workspaces: { "": { name: "r" } },
    packages: Object.fromEntries(
      idents.map((ident, at) => {
        const name = ident.slice(0, ident.indexOf("@", 1));
        const isAgain = idents.findIndex((other) => other.startsWith(`${name}@`)) !== at;
        return [isAgain ? `b/${name}` : name, [ident, "", {}, SHA]];
      }),
    ),
  });
const ask = (name: string, from?: string, to?: string) => ({
  path: "package.json",
  field: "dependencies" as const,
  name,
  ...(from === undefined ? {} : { from }),
  ...(to === undefined ? {} : { to }),
});

describe("packageChanges", () => {
  it("is the versions there before and after, those a package.json asks for otherwise first", () => {
    const from = lock("b@1.0.0", "c@1.0.0", "gone@1.0.0", "same@1.0.0");
    const to = lock("b@1.0.0", "c@1.0.0", "c@2.0.0", "new@3.1.0", "same@1.0.0", "z@1.0.0");
    const asked = [ask("new", undefined, "^3.0.0"), ask("gone", "1"), ask("b", undefined, "1")];
    expect(packageChanges(from, to, asked)).toEqual({
      packages: [
        // Brought by another before, and now asked for: no other than it was.
        { name: "b", kind: "kept", from: ["1.0.0"], to: ["1.0.0"] },
        { name: "gone", kind: "removed", from: ["1.0.0"] },
        { name: "new", kind: "added", to: ["3.1.0"] },
        { name: "c", kind: "changed", from: ["1.0.0"], to: ["1.0.0", "2.0.0"] },
        { name: "z", kind: "added", to: ["1.0.0"] },
      ],
      asked,
    });
  });

  it("calls no package removed that is still there (#52, Sol B2)", () => {
    // Asked for in two places, and now in one; or by a package.json, and now by a package.
    const kept = [{ name: "b", kind: "kept", from: ["1.0.0"], to: ["1.0.0"] }];
    const twice = { ...ask("b", "1"), field: "devDependencies" as const };
    expect(packageChanges(lock("b@1.0.0"), lock("b@1.0.0"), [twice])).toEqual({
      packages: kept,
      asked: [twice],
    });
    const moved = packageChanges(lock("b@1.0.0"), lock("b@1.2.0"), [ask("b", "1.0.0")]);
    expect(moved.packages).toEqual([
      { name: "b", kind: "changed", from: ["1.0.0"], to: ["1.2.0"] },
    ]);
  });

  it("names the registry's package where it was asked for under another name", () => {
    const alias = ask("vite", "npm:@b/c@1");
    const named = { ...alias, package: "@b/c" };
    expect(packageChanges(lock("@b/c@1.0.0"), lock(), [alias])).toEqual({
      packages: [{ name: "@b/c", kind: "removed", from: ["1.0.0"] }],
      asked: [named],
    });
    const plain = { ...alias, to: "^8.0.0" };
    expect(packageChanges(lock("@b/c@1.0.0"), lock("vite@8.0.0"), [plain])).toEqual({
      packages: [
        { name: "@b/c", kind: "removed", from: ["1.0.0"] },
        { name: "vite", kind: "added", to: ["8.0.0"] },
      ],
      asked: [{ ...plain, package: "@b/c" }],
    });
    // Both come before what only came with them.
    expect(
      packageChanges(lock("@b/c@1.0.0", "a@1.0.0"), lock("vite@8.0.0"), [plain]).packages.map(
        ({ name }) => name,
      ),
    ).toEqual(["@b/c", "vite", "a"]);
    expect(
      packageChanges(lock("@b/c@1.0.0", "@a/a@1.0.0"), lock(), [alias]).packages.map(
        ({ name }) => name,
      ),
    ).toEqual(["@b/c", "@a/a"]);
    // Another package that has the alias's name is none of the change.
    expect(
      packageChanges(lock("@b/c@1.0.0", "vite@8.0.0"), lock("vite@8.0.0"), [alias]).packages,
    ).toEqual([{ name: "@b/c", kind: "removed", from: ["1.0.0"] }]);
  });

  it("is all that was there where no lockfile is left, and nothing of a workspace", () => {
    expect(packageChanges(lock("b@1.0.0"), null, [ask("b", "1"), ask("w", "workspace:*")])).toEqual(
      {
        packages: [{ name: "b", kind: "removed", from: ["1.0.0"] }],
        asked: [ask("b", "1"), ask("w", "workspace:*")],
      },
    );
    expect(packageChanges(lock("b@1.0.0"), null, [ask("b", "1")]).asked).toStrictEqual([
      ask("b", "1"),
    ]);
  });
});

describe("packageChanges of catalogs", () => {
  /** Two workspaces that ask the catalogs, and `react` and `vite` as they are in them. */
  const catalogued = (react: string, vite = "8.4.0", more: object = {}) =>
    JSON.stringify({
      ...JSON.parse(lock(`react@${react}`)),
      workspaces: {
        "": { name: "r", devDependencies: { vite: "catalog:" } },
        "packages/a": { dependencies: { react: "catalog:" } },
        "packages/b": { peerDependencies: { react: "catalog:default" } },
        "packages/c": { dependencies: { react: "catalog:old" } },
      },
      overrides: { react: "catalog:" },
      catalog: { react, vite: `npm:@v/core@${vite}`, idle: "1" },
      catalogs: { old: { react: "19.0.0" } },
      packages: { react: [`react@${react}`, "", {}, SHA], vite: [`@v/core@${vite}`, "", {}, SHA] },
      ...more,
    });
  const line = (name: string, from?: string, to?: string) => ({
    ...ask(name, from, to),
    field: "catalog" as const,
  });

  it("says who takes a line of a catalog: one line may change several workspaces", () => {
    const changes = [line("react", "19.3.1", "19.4.0"), line("idle", undefined, "1")];
    const out = packageChanges(catalogued("19.3.1"), catalogued("19.4.0"), changes);
    expect(out.packages).toEqual([
      { name: "react", kind: "changed", from: ["19.3.1"], to: ["19.4.0"] },
    ]);
    expect(out.asked).toEqual([
      {
        ...changes[0],
        usedBy: ["packages/a/package.json", "packages/b/package.json", "overrides"],
      },
      { ...changes[1], usedBy: [] },
    ]);
    const named = { ...line("react", "18", "19"), field: "catalogs.old" as const };
    expect(
      packageChanges(catalogued("19.3.1"), catalogued("19.3.1"), [named]).asked[0],
    ).toMatchObject({ usedBy: ["packages/c/package.json"] });
    // Of one taken away, who took it before.
    const gone = packageChanges(catalogued("19.3.1"), lock(), [line("vite", "npm:@v/core@8.4.0")]);
    expect(gone.asked).toMatchObject([{ package: "@v/core", usedBy: ["package.json"] }]);
    expect(packageChanges(catalogued("1.0.0"), null, [line("react", "1")]).asked).toMatchObject([
      { usedBy: ["packages/a/package.json", "packages/b/package.json", "overrides"] },
    ]);
  });

  it("knows a package by the name the catalog gives it", () => {
    const vite = { ...ask("vite", "catalog:"), field: "devDependencies" as const };
    const kept = [{ name: "@v/core", kind: "kept", from: ["8.4.0"], to: ["8.4.0"] }];
    const same = catalogued("19.3.1");
    expect(packageChanges(same, same, [vite])).toEqual({
      packages: kept,
      asked: [{ ...vite, package: "@v/core" }],
    });
    // Asked for in one place more.
    const added = ask("vite", undefined, "catalog:");
    expect(packageChanges(same, same, [added])).toEqual({
      packages: kept,
      asked: [{ ...added, package: "@v/core" }],
    });
  });
});

describe("packageChanges of who gets which version", () => {
  type Lines = Readonly<Record<string, readonly [string, object?]>>;
  const placed = (asks: Readonly<Record<string, object>>, lines: Lines, catalog = {}) =>
    JSON.stringify({
      lockfileVersion: 2,
      configVersion: 1,
      workspaces: {
        "": { name: "r" },
        ...Object.fromEntries(
          Object.entries(asks).map(([name, dependencies]) => [name, { name, dependencies }]),
        ),
      },
      catalog,
      packages: {
        ...Object.fromEntries(
          Object.keys(asks).map((name) => [name, [`${name}@workspace:${name}`]]),
        ),
        ...Object.fromEntries(
          Object.entries(lines).map(([key, [ident, info = {}]]) => [key, [ident, "", info, SHA]]),
        ),
      },
    });
  const [old, now] = [["odd@3.0.0"], ["odd@3.0.1"]] as const;
  const versions = ["3.0.0", "3.0.1"];

  it("tells a version that changed for one alone, though the same are there (#54, Sol B2)", () => {
    const places = [{ path: "a/package.json", from: "odd@3.0.0", to: "odd@3.0.1" }];
    const told = { name: "odd", kind: "moved", from: versions, to: versions, places };
    const line = { ...ask("odd", "3.0.0", "3.0.1"), field: "catalog" as const };
    const catalogued = packageChanges(
      placed(
        { a: { odd: "catalog:" }, b: { odd: "3.0.0" }, c: { odd: "3.0.1" } },
        { odd: old, "c/odd": now },
        { odd: "3.0.0" },
      ),
      placed(
        { a: { odd: "catalog:" }, b: { odd: "3.0.0" }, c: { odd: "3.0.1" } },
        { odd: now, "b/odd": old },
        { odd: "3.0.1" },
      ),
      [line],
    );
    expect(catalogued.packages).toEqual([told]);
    expect(catalogued.asked).toEqual([{ ...line, usedBy: ["a/package.json"] }]);
    // Asked for by the package.json itself, it is no other.
    const direct = { ...ask("odd", "3.0.0", "3.0.1"), path: "a/package.json" };
    expect(
      packageChanges(
        placed(
          { a: { odd: "3.0.0" }, b: { odd: "3.0.0" }, c: { odd: "3.0.1" } },
          { odd: old, "c/odd": now },
        ),
        placed(
          { a: { odd: "3.0.1" }, b: { odd: "3.0.0" }, c: { odd: "3.0.1" } },
          { odd: now, "b/odd": old },
        ),
        [direct],
      ).packages,
    ).toEqual([told]);
  });

  it("says where, of several versions, and not of the only one", () => {
    const of = (a: string, b: string) =>
      placed(
        { a: { odd: a }, b: { odd: b } },
        { odd: [`odd@${a}`], ...(a === b ? {} : { "b/odd": [`odd@${b}`] }) },
      );
    const change = (from: string, to: string) =>
      packageChanges(from, to, [{ ...ask("odd", "1", "2"), path: "a/package.json" }]).packages;
    expect(change(of("1.0.0", "3.0.0"), of("2.0.0", "3.0.0"))).toEqual([
      {
        name: "odd",
        kind: "changed",
        from: ["1.0.0", "3.0.0"],
        to: ["2.0.0", "3.0.0"],
        places: [{ path: "a/package.json", from: "odd@1.0.0", to: "odd@2.0.0" }],
      },
    ]);
    // Several on one side alone.
    const [one, two] = [of("3.0.0", "3.0.0"), of("1.0.0", "3.0.0")];
    expect(change(two, one)).toMatchObject([
      { kind: "changed", places: [{ path: "a/package.json", from: "odd@1.0.0", to: "odd@3.0.0" }] },
    ]);
    expect(change(one, two)).toMatchObject([
      { kind: "changed", places: [{ path: "a/package.json", from: "odd@3.0.0", to: "odd@1.0.0" }] },
    ]);
    expect(change(of("1.0.0", "1.0.0"), of("2.0.0", "2.0.0"))).toEqual([
      { name: "odd", kind: "changed", from: ["1.0.0"], to: ["2.0.0"] },
    ]);
  });

  it("tells one that changed for another package alone, and none that only lies elsewhere", () => {
    const asks = { a: { odd: "3.0.0" }, b: { odd: "3.0.1" }, c: { user: "1" } };
    const user = ["user@1.0.0", { dependencies: { odd: "^3.0.0" } }] as const;
    const from = placed(asks, { odd: old, "b/odd": now, user });
    expect(
      packageChanges(from, placed(asks, { odd: now, "a/odd": old, user }), []).packages,
    ).toEqual([{ name: "odd", kind: "moved", from: versions, to: versions, places: [] }]);
    const elsewhere = placed(asks, { odd: now, "a/odd": old, "user/odd": old, user });
    expect(packageChanges(from, elsewhere, []).packages).toEqual([]);
    expect(packageChanges(from, elsewhere, [ask("odd", "3", "^3")]).packages).toEqual([
      { name: "odd", kind: "kept", from: versions, to: versions },
    ]);
  });

  it("tells the top's own from a workspace's, and one package that asks from another", () => {
    const top = (lines: Lines) => {
      const given = JSON.parse(placed({ b: { odd: "3" } }, lines));
      given.workspaces[""].dependencies = { odd: "3" };
      return JSON.stringify(given);
    };
    const moved = { name: "odd", kind: "moved", from: versions, to: versions };
    const [before, after] = [top({ odd: old, "b/odd": now }), top({ odd: now, "b/odd": old })];
    expect(packageChanges(before, after, []).packages).toEqual([
      {
        ...moved,
        places: [
          { path: "package.json", from: "odd@3.0.0", to: "odd@3.0.1" },
          { path: "b/package.json", from: "odd@3.0.1", to: "odd@3.0.0" },
        ],
      },
    ]);
    const info = { dependencies: { odd: "3" } };
    const users = { u: ["u@1.0.0", info], w: ["w@1.0.0", info] } as const;
    const by = (lines: Lines) => placed({ a: { u: "1", w: "1" } }, { ...users, ...lines });
    const swapped = [by({ odd: old, "w/odd": now }), by({ odd: now, "w/odd": old })] as const;
    expect(packageChanges(...swapped, []).packages).toEqual([{ ...moved, places: [] }]);
  });

  it("says of one who asks anew that it is the same, and nothing of a package called as its alias", () => {
    const asks = { a: {}, b: { it: "1" }, c: { x: "1" } };
    const lines = { it: ["it@1.0.0"], x: ["x@1.0.0"] } as const;
    const catalog = { it: "npm:x@1" };
    const from = placed(asks, lines, catalog);
    const more = { ...asks, a: { it: "catalog:" } };
    const to = placed(more, { ...lines, "a/it": ["x@1.0.0"] }, catalog);
    const added = { ...ask("it", undefined, "catalog:"), path: "a/package.json" };
    expect(packageChanges(from, to, [added]).packages).toEqual([
      { name: "x", kind: "kept", from: ["1.0.0"], to: ["1.0.0"] },
    ]);
  });

  it("tells of both where another package took the name", () => {
    const of = (a: string) =>
      placed(
        { a: { it: "catalog:" }, b: { x: "1", y: "1" } },
        { it: [`${a}@1.0.0`], x: ["x@1.0.0"], y: ["y@1.0.0"] },
        { it: `npm:${a}@1` },
      );
    const places = [{ path: "a/package.json", from: "x@1.0.0", to: "y@1.0.0" }];
    expect(packageChanges(of("x"), of("y"), []).packages).toEqual(
      ["x", "y"].map((name) => ({ name, kind: "moved", from: ["1.0.0"], to: ["1.0.0"], places })),
    );
  });
});
