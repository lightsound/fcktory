import { describe, expect, it } from "vitest";
import {
  dependencyChanges,
  isManifestPath,
  type Manifests,
} from "../../../src/tools/deps/changes.ts";

/*
 * Which changes to a repository's dependencies the factory may install by itself, and which go
 * back to the AI (deps-store.md §12-8, 5): only a plain name with a range of versions.
 */

const ROOT = {
  name: "r",
  workspaces: ["packages/*", "infra"],
  devDependencies: { vitest: "^5.1.0", vite: "npm:@v/core@8.4.0" },
  overrides: { chokidar: "4.0.1" },
};
const CLIENT = {
  name: "@r/client",
  version: "0.0.0",
  dependencies: { "@r/shared": "workspace:*", react: "^19.0.0" },
};
const BASE: Record<string, string | null> = {
  "package.json": JSON.stringify(ROOT),
  "packages/client/package.json": JSON.stringify(CLIENT),
  "packages/shared/package.json": '{"name":"@r/shared"}',
  "examples/a/package.json": '{"name":"example"}',
  "bunfig.toml": "[install]\nminimumReleaseAge = 86400\n",
  "bun.lock": "{}",
};
const map = (files: Record<string, string | null | undefined>): Manifests =>
  new Map(
    Object.entries(files).flatMap(([path, text]) => (text === undefined ? [] : [[path, text]])),
  );
const changed = (files: Record<string, string | null | undefined>) =>
  dependencyChanges(map(BASE), map({ ...BASE, ...files }));
const client = (edit: Record<string, unknown>) =>
  changed({ "packages/client/package.json": JSON.stringify({ ...CLIENT, ...edit }) });
const root = (edit: Record<string, unknown>) =>
  changed({ "package.json": JSON.stringify({ ...ROOT, ...edit }) });
const depends = (name: string, spec: unknown) =>
  client({ dependencies: { ...CLIENT.dependencies, [name]: spec } });

describe("dependencyChanges", () => {
  it("is nothing where nothing that is installed changed", () => {
    expect(changed({})).toEqual({ kind: "none" });
    // The order, the scripts, the exports, and the lockfile (the factory writes its own).
    expect(client({ scripts: { test: "echo ok" }, exports: "./a.js" })).toEqual({ kind: "none" });
    expect(changed({ "bun.lock": "{ }" })).toEqual({ kind: "none" });
    // A package.json of no workspace is not read by an install.
    expect(changed({ "examples/a/package.json": '{"dependencies":{"x":"git+x"}}' })).toEqual({
      kind: "none",
    });
    expect(changed({ "examples/b/package.json": "not JSON" })).toEqual({ kind: "none" });
    // The order of names, at any depth.
    const same = { kind: "none" };
    const [one, two] = [
      { a: "1", b: { c: "1", d: "2" } },
      { b: { d: "2", c: "1" }, a: "1" },
    ];
    const files = (overrides: object) =>
      map({ ...BASE, "package.json": JSON.stringify({ ...ROOT, overrides }) });
    expect(dependencyChanges(files(one), files(two))).toEqual(same);
    // What the base has wrong, and keeps, is no change of the AI's.
    for (const kept of [
      { "packages/client/package.json": "{,}" },
      { "packages/client/Package.json": "{}" },
      { "packages/client/package.json": JSON.stringify({ ...CLIENT, dependencies: ["a"] }) },
    ]) {
      const base = map({ ...BASE, ...kept });
      expect(dependencyChanges(base, base), JSON.stringify(kept)).toEqual(same);
    }
  });

  it("lists what was added, changed and removed, by file and name", () => {
    const out = changed({
      "packages/client/package.json": JSON.stringify({
        ...CLIENT,
        dependencies: { "@r/shared": "workspace:*", react: "^19.3.0", zod: "4.1.0" },
        optionalDependencies: { a: "1" },
        peerDependencies: { b: ">=1 <2" },
      }),
      "package.json": JSON.stringify({ ...ROOT, devDependencies: { vitest: "^5.1.0" } }),
    });
    expect(out).toEqual({
      kind: "installable",
      changes: [
        { path: "package.json", field: "devDependencies", name: "vite", from: "npm:@v/core@8.4.0" },
        {
          path: "packages/client/package.json",
          field: "dependencies",
          name: "react",
          from: "^19.0.0",
          to: "^19.3.0",
        },
        { path: "packages/client/package.json", field: "dependencies", name: "zod", to: "4.1.0" },
        { path: "packages/client/package.json", field: "optionalDependencies", name: "a", to: "1" },
        {
          path: "packages/client/package.json",
          field: "peerDependencies",
          name: "b",
          to: ">=1 <2",
        },
      ],
    });
  });

  it("tells a name every object has as added or taken away, like any other", () => {
    const bare = JSON.stringify({ ...CLIENT, dependencies: {} });
    const path = "packages/client/package.json";
    const named = JSON.stringify({ ...CLIENT, dependencies: { constructor: "1.0.0" } });
    const from = (text: string) => map({ ...BASE, [path]: text });
    const change = { path, field: "dependencies", name: "constructor" };
    expect(dependencyChanges(from(bare), from(named))).toStrictEqual({
      kind: "installable",
      changes: [{ ...change, to: "1.0.0" }],
    });
    expect(dependencyChanges(from(named), from(bare))).toStrictEqual({
      kind: "installable",
      changes: [{ ...change, from: "1.0.0" }],
    });
  });

  it("takes a range no longer than 256 letters", () => {
    expect(depends("zod", "1".repeat(256))).toMatchObject({ kind: "installable" });
    expect(depends("zod", "1".repeat(257))).toMatchObject({ kind: "refused" });
  });

  it("takes every plain range of versions", () => {
    for (const spec of [
      "1.2.3",
      "=1.2.3",
      "v1.2.3",
      "^1.2.3",
      "~1.2",
      "1",
      "1.x",
      "1.2.*",
      "*",
      ">=1.2.3 <2.0.0",
      ">= 1.2.3",
      "1.2.3 - 2.3.4",
      "^18.0.0 || ^19.0.0",
      "1.0.0-rc.1",
      "1.0.0+build.5",
    ]) {
      expect(depends("zod", spec), spec).toMatchObject({ kind: "installable" });
    }
  });

  it("sends back any other thing to install, and says where", () => {
    for (const spec of [
      "npm:left-pad@1.3.0",
      "https://x/y.tgz",
      "git+https://x/y.git",
      "github:a/b",
      "a/b",
      "file:../x",
      "link:x",
      "workspace:*",
      "latest",
      "next",
      "",
      " ",
      "1.2.3.4",
      "^",
      "1 ||",
      "../x",
      5,
      null,
      { a: "1" },
    ]) {
      expect(depends("zod", spec), JSON.stringify(spec)).toEqual({
        kind: "refused",
        reasons: [
          `packages/client/package.json: dependencies "zod" is not a plain range of versions`,
        ],
      });
    }
    for (const name of ["Zod", "../x", "a b", "@a", ".x", "_x", "node_modules", "x".repeat(215)]) {
      expect(depends(name, "1.0.0"), name).toMatchObject({ kind: "refused" });
    }
    // Under a workspace's name, the registry's package and the repository's are one word.
    expect(root({ devDependencies: { ...ROOT.devDependencies, "@r/client": "1.0.0" } })).toEqual({
      kind: "refused",
      reasons: ['package.json: devDependencies "@r/client" is the name of a workspace'],
    });
  });

  it("knows a workspace's name in any letter case (#52, Neon N4)", () => {
    const base = { ...BASE, "packages/shared/package.json": '{"name":"@R/Shared"}' };
    const next = {
      ...base,
      "package.json": JSON.stringify({ ...ROOT, dependencies: { "@r/shared": "1.0.0" } }),
    };
    expect(dependencyChanges(map(base), map(next))).toEqual({
      kind: "refused",
      reasons: ['package.json: dependencies "@r/shared" is the name of a workspace'],
    });
  });

  it("sends back a change to what decides how all is installed", () => {
    for (const [field, value] of Object.entries({
      name: "other",
      workspaces: ["packages/*"],
      overrides: {},
      resolutions: { a: "1" },
      patchedDependencies: { "a@1.0.0": "patches/a.patch" },
      trustedDependencies: ["a"],
      packageManager: "bun@1.0.0",
      bundledDependencies: ["a"],
      bundleDependencies: ["a"],
      peerDependenciesMeta: {},
    })) {
      expect(root({ [field]: value }), field).toEqual({
        kind: "refused",
        reasons: [`package.json: ${field} changed`],
      });
    }
    expect(root({ overrides: undefined })).toMatchObject({ kind: "refused" });
    expect(root({ devDependencies: ["a"] })).toEqual({
      kind: "refused",
      reasons: ["package.json: devDependencies is not a table"],
    });
  });

  describe("catalogs", () => {
    const TOP = {
      ...ROOT,
      catalog: { react: "19.3.1", vite: "npm:@v/core@8.4.0", ms: "2.1.3" },
      catalogs: { ui: { zod: "4.0.0" } },
      overrides: { ms: "catalog:" },
    };
    const MEMBER = {
      ...CLIENT,
      dependencies: { ...CLIENT.dependencies, react: "catalog:" },
      peerDependencies: { zod: "catalog:ui" },
    };
    const files = (top: object, member: object = MEMBER) =>
      map({
        ...BASE,
        "package.json": JSON.stringify(top),
        "packages/client/package.json": JSON.stringify(member),
      });
    const after = (top: object, member?: object) =>
      dependencyChanges(files(TOP), files({ ...TOP, ...top }, member));
    const reasons = (...given: ReadonlyArray<string>) => ({ kind: "refused", reasons: given });
    const at = { path: "package.json", field: "catalog" };

    it("lists a line of a catalog as any other change", () => {
      expect(
        after({
          catalog: { react: "^19.4.0", vite: "npm:@v/core@8.4.0", ms: "2.1.3", hono: "4.0.0" },
          catalogs: { ui: { zod: "4.0.0" }, more: { hono: "3.0.0" } },
        }),
      ).toEqual({
        kind: "installable",
        changes: [
          { ...at, name: "hono", to: "4.0.0" },
          { ...at, name: "react", from: "19.3.1", to: "^19.4.0" },
          { ...at, field: "catalogs.more", name: "hono", to: "3.0.0" },
        ],
      });
      expect(after({ catalog: { react: "19.3.1", ms: "2.1.3" } })).toEqual({
        kind: "installable",
        changes: [{ ...at, name: "vite", from: "npm:@v/core@8.4.0" }],
      });
    });

    it("takes no more by a catalog than without one", () => {
      for (const spec of [
        "npm:left-pad@1.3.0",
        "github:a/b",
        "https://x/y.tgz",
        "file:../x",
        "workspace:*",
        "latest",
      ]) {
        expect(after({ catalog: { ...TOP.catalog, react: spec } }), spec).toEqual(
          reasons('package.json: catalog "react" is not a plain range of versions'),
        );
        expect(after({ catalogs: { ui: { zod: spec } } }), spec).toEqual(
          reasons('package.json: catalogs.ui "zod" is not a plain range of versions'),
        );
      }
      // Of one that sends on to another, bun has nothing to give who asks either.
      expect(after({ catalog: { ...TOP.catalog, react: "catalog:ui" } })).toEqual(
        reasons(
          'package.json: catalog "react" is not a plain range of versions',
          'packages/client/package.json: dependencies asks a catalog for "react", which it does not have',
        ),
      );
      expect(after({ catalog: { ...TOP.catalog, "@r/shared": "1.0.0" } })).toEqual(
        reasons('package.json: catalog "@r/shared" is the name of a workspace'),
      );
      for (const [top, reason] of [
        [{ catalog: [] }, "its catalog is not a table of versions"],
        [{ catalogs: { ui: { zod: 4 } } }, "its catalogs.ui is not a table of versions"],
        [
          { catalogs: { ...TOP.catalogs, default: { react: "1" } } },
          'its catalog and catalogs.default both have "react"',
        ],
      ] as const) {
        expect(after(top)).toMatchObject({ kind: "refused" });
        expect(JSON.stringify(after(top))).toContain(JSON.stringify(reason).slice(1, -1));
      }
    });

    it("takes what a workspace asks of a catalog that has it, as the base has it or a range", () => {
      const asks = (name: string, spec: string, top: object = {}) =>
        after(top, { ...MEMBER, devDependencies: { [name]: spec } });
      const change = { path: "packages/client/package.json", field: "devDependencies" };
      expect(asks("vite", "catalog:")).toEqual({
        kind: "installable",
        changes: [{ ...change, name: "vite", to: "catalog:" }],
      });
      expect(asks("zod", "catalog:ui")).toMatchObject({ kind: "installable" });
      expect(asks("hono", "catalog:", { catalog: { ...TOP.catalog, hono: "4" } })).toMatchObject({
        kind: "installable",
        changes: [
          { ...at, name: "hono", to: "4" },
          { name: "hono", to: "catalog:" },
        ],
      });
      for (const [name, spec] of [
        ["zod", "catalog:"],
        ["react", "catalog:ui"],
        ["react", "catalog:none"],
        ["constructor", "catalog:"],
      ] as const) {
        expect(asks(name, spec), `${name} ${spec}`).toEqual(
          reasons(
            `packages/client/package.json: devDependencies asks a catalog for "${name}", which it does not have`,
          ),
        );
      }
      // Bun reads no catalog but the top's.
      expect(after({}, { ...MEMBER, catalog: { hono: "4" } })).toEqual(
        reasons("packages/client/package.json: catalog changed"),
      );
      expect(after({}, { ...MEMBER, catalogs: { ui: { hono: "4" } } })).toEqual(
        reasons("packages/client/package.json: catalogs changed"),
      );
      const named = { ...TOP, catalog: { ...TOP.catalog, "@r/shared": "1.0.0" } };
      const member = { ...MEMBER, devDependencies: { "@r/shared": "catalog:" } };
      expect(dependencyChanges(files(named), files(named, member))).toEqual(
        reasons(
          'packages/client/package.json: devDependencies "@r/shared" is the name of a workspace',
        ),
      );
    });

    it("takes the catalog without a name for the main one, as bun does", () => {
      const { react, ...rest } = TOP.catalog;
      // The same lines, elsewhere.
      expect(after({ catalog: rest, catalogs: { ...TOP.catalogs, "": { react } } })).toEqual({
        kind: "none",
      });
      expect(after({ catalogs: { ...TOP.catalogs, "": { hono: "4" } } })).toEqual({
        kind: "installable",
        changes: [{ ...at, name: "hono", to: "4" }],
      });
      for (const [catalogs, twice] of [
        [{ "": { react: "19.3.1" } }, 'catalog and catalogs[""]'],
        [{ default: { react: "19.3.1" } }, "catalog and catalogs.default"],
        [{ "": { hono: "4" }, default: { hono: "4" } }, 'catalogs[""] and catalogs.default'],
      ] as const) {
        const name = "react" in Object.values(catalogs)[0]! ? "react" : "hono";
        expect(after({ catalogs: { ...TOP.catalogs, ...catalogs } }), twice).toMatchObject({
          kind: "refused",
          reasons: [`package.json: its ${twice} both have "${name}"`],
        });
      }
    });

    it("sends back what is asked of a catalog where bun reads none, without workspaces", () => {
      const alone = { name: "r", dependencies: { ms: "2.1.3" } };
      const next = (more: object) =>
        dependencyChanges(
          map({ "package.json": JSON.stringify(alone) }),
          map({ "package.json": JSON.stringify({ ...alone, ...more }) }),
        );
      const catalog = { hono: "4" };
      const dependencies = { ...alone.dependencies, hono: "catalog:" };
      expect(next({ catalog, dependencies })).toEqual(
        reasons(
          'package.json: dependencies asks a catalog for "hono", but bun reads no catalog where the top package.json has no "workspaces": write the version itself',
        ),
      );
      expect(next({ catalog })).toEqual({ kind: "none" });
    });

    it("sends back a line taken away that is still asked for", () => {
      const { react, ms, ...rest } = TOP.catalog;
      expect(after({ catalog: { ...rest, ms } })).toEqual(
        reasons(
          'packages/client/package.json: dependencies asks a catalog for "react", which it does not have',
        ),
      );
      expect(after({ catalog: { ...rest, react } })).toEqual(
        reasons('package.json: overrides asks a catalog for "ms", which it does not have'),
      );
      const resolved = { ...TOP, resolutions: { vite: "catalog:" } };
      expect(
        dependencyChanges(files(resolved), files({ ...resolved, catalog: { react, ms } })),
      ).toEqual(
        reasons('package.json: resolutions asks a catalog for "vite", which it does not have'),
      );
      // Bun says nothing of a peer without one.
      expect(after({ catalogs: {} })).toEqual(
        reasons(
          'packages/client/package.json: peerDependencies asks a catalog for "zod", which it does not have',
        ),
      );
      // What the base has wrong, and keeps, is no change of the AI's.
      const wrong = { ...TOP, overrides: { gone: "catalog:" }, resolutions: { "a/b": "catalog:" } };
      const member = { ...MEMBER, optionalDependencies: { gone: "catalog:" } };
      expect(
        dependencyChanges(
          files(wrong, member),
          files({ ...wrong, catalog: { ...TOP.catalog, react: "20" } }, member),
        ),
      ).toMatchObject({ kind: "installable", changes: [{ name: "react" }] });
      const twice = { ...TOP, catalogs: { ...TOP.catalogs, default: { react: "1" } } };
      expect(
        dependencyChanges(
          files(twice),
          files(twice, { ...MEMBER, devDependencies: { hono: "4" } }),
        ),
      ).toMatchObject({ kind: "installable", changes: [{ name: "hono" }] });
    });

    it("reads them where bun does: inside workspaces, and then nowhere else", () => {
      const { catalog, catalogs, ...bare } = TOP;
      const inside = (more: object, top: object = {}) =>
        files({ ...bare, ...top, workspaces: { packages: ROOT.workspaces, ...more } });
      const both = inside({ catalog, catalogs });
      expect(
        dependencyChanges(both, inside({ catalog: { ...catalog, react: "20" }, catalogs })),
      ).toEqual({
        kind: "installable",
        changes: [{ ...at, name: "react", from: "19.3.1", to: "20" }],
      });
      // The same lines in the other place are the same to bun, and to its lockfile.
      expect(dependencyChanges(inside({}, { catalog, catalogs }), both)).toEqual({ kind: "none" });
      const { ui } = catalogs;
      expect(dependencyChanges(both, inside({ catalogs: { default: catalog, ui } }))).toEqual({
        kind: "none",
      });
      // One of the two there, and the top's are not read at all.
      expect(dependencyChanges(both, inside({ catalogs }, { catalog }))).toMatchObject({
        kind: "refused",
      });
      expect(dependencyChanges(both, inside({ catalog }, { catalogs }))).toEqual(
        reasons(
          'packages/client/package.json: peerDependencies asks a catalog for "zod", which it does not have',
        ),
      );
      expect(
        dependencyChanges(both, inside({ catalog, catalogs, packages: ["packages/*"] })),
      ).toEqual(reasons("package.json: workspaces changed"));
      expect(dependencyChanges(both, inside({ catalog, catalogs, nohoist: [] }))).toEqual(
        reasons("package.json: workspaces changed"),
      );
    });
  });

  it("sends back a change to the package manager's settings, or another lockfile", () => {
    for (const path of [
      "bunfig.toml",
      ".npmrc",
      "packages/client/.npmrc",
      "BUNFIG.toml",
      ".bunfig.toml",
    ]) {
      expect(changed({ [path]: "x" }), path).toEqual({
        kind: "refused",
        reasons: [`${path} changed`],
      });
    }
    expect(changed({ "bunfig.toml": undefined })).toEqual({
      kind: "refused",
      reasons: ["bunfig.toml changed"],
    });
    for (const path of ["bun.lockb", "pnpm-lock.yaml", "package-lock.json", "Bun.lock"]) {
      expect(changed({ [path]: "x" }), path).toEqual({
        kind: "refused",
        reasons: [`${path} changed`],
      });
    }
    // Further down it is another project's.
    expect(changed({ "examples/a/pnpm-lock.yaml": "x" })).toEqual({ kind: "none" });
  });

  it("sends back settings that are no file it can read, changed or not (#52, Neon N2)", () => {
    for (const path of ["bunfig.toml", ".npmrc", ".bunfig.toml"]) {
      const files = { ...BASE, [path]: null };
      expect(dependencyChanges(map(files), map(files)), path).toEqual({
        kind: "refused",
        reasons: [`${path} is not a file that can be read`],
      });
      // One of the two is enough.
      for (const [from, to] of [
        [null, ""],
        ["", null],
        [undefined, null],
      ] as const) {
        const given = [from, to].map((text) => map({ ...BASE, [path]: text }));
        expect(dependencyChanges(given[0]!, given[1]!), path).toEqual({
          kind: "refused",
          reasons: [`${path} is not a file that can be read`],
        });
      }
    }
  });

  it("sends back a workspace added, taken away, or no file any more", () => {
    expect(changed({ "packages/new/package.json": '{"name":"n"}' })).toEqual({
      kind: "refused",
      reasons: ["packages/new/package.json: a workspace was added"],
    });
    // One that is no file (a link) is told too.
    for (const text of ['{"name":"n"}', null]) {
      expect(changed({ "infra/package.json": text })).toEqual({
        kind: "refused",
        reasons: ["infra/package.json: a workspace was added"],
      });
    }
    for (const gone of [undefined, null]) {
      expect(changed({ "packages/client/package.json": gone })).toEqual({
        kind: "refused",
        reasons: ["packages/client/package.json: a workspace was taken away"],
      });
    }
    expect(changed({ "package.json": undefined })).toMatchObject({ kind: "refused" });
    expect(changed({ "packages/client/Package.json": "{}" })).toEqual({
      kind: "refused",
      reasons: [
        "packages/client/Package.json is not the name of a package.json, letter for letter",
      ],
    });
  });

  it("sends back what it cannot compare, for the base's part of it too", () => {
    const path = "packages/client/package.json";
    const from = (files: Record<string, string | null | undefined>) =>
      dependencyChanges(map({ ...BASE, ...files }), map(BASE));
    const reasons = (reason: string) => ({ kind: "refused", reasons: [reason] });
    expect(from({ [path]: "[]" })).toEqual(reasons(`${path} of the base: not an object`));
    expect(from({ "package.json": "{,}" })).toEqual(
      reasons("package.json of the base: not JSON at character 1"),
    );
    const bare = { "package.json": undefined, "bun.lock": "{}" };
    expect(dependencyChanges(map(bare), map({ ...bare, "package.json": "{}" }))).toEqual(
      reasons("package.json: a workspace was added"),
    );
    expect(changed({ [path]: "[]" })).toEqual(reasons(`${path}: not an object`));
  });

  it("sends back a package.json two readers may read differently", () => {
    for (const text of ['{"name":"@r/client","name":"x"}', "{} // c", "[]"]) {
      expect(changed({ "packages/client/package.json": text }), text).toMatchObject({
        kind: "refused",
      });
    }
  });

  it("knows workspaces in both forms, and takes a pattern with an exception for its whole", () => {
    const base = (workspaces: unknown) => ({
      ...BASE,
      "package.json": JSON.stringify({ workspaces }),
    });
    const added = (workspaces: unknown) =>
      dependencyChanges(
        map(base(workspaces)),
        map({ ...base(workspaces), "apps/web/package.json": "{}" }),
      ).kind;
    expect(added({ packages: ["apps/*"] })).toBe("refused");
    expect(added(["./apps/*"])).toBe("refused");
    expect(added(["apps/*/"])).toBe("refused");
    expect(added(["apps/**"])).toBe("refused");
    expect(added(["apps/*", "!apps/web"])).toBe("refused");
    expect(added(["Apps/*"])).toBe("refused");
    expect(added(["packages/*"])).toBe("none");
    expect(added({ packages: ["packages/*"] })).toBe("none");
    expect(added(["packages/*", 1])).toBe("refused");
    expect(added(undefined)).toBe("none");
    // Neither a list of names: nothing can be told, so nothing is let through.
    expect(added([1])).toBe("refused");
    expect(added("apps/*")).toBe("refused");
  });
});

describe("isManifestPath", () => {
  it("is every file dependencyChanges looks at, in any spelling", () => {
    for (const path of [
      "package.json",
      "a/b/Package.JSON",
      "bun.lock",
      "bunfig.toml",
      "a/.npmrc",
      "yarn.lock",
    ]) {
      expect(isManifestPath(path), path).toBe(true);
    }
    for (const path of ["package.json/a", "src/package.ts", "tsconfig.json"]) {
      expect(isManifestPath(path), path).toBe(false);
    }
  });
});
