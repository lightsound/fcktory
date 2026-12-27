import { describe, expect, it } from "vitest";
import { checkBunLock, neededPackages, programPath } from "../../../src/tools/deps/bun-lock.ts";

/*
 * What of a bun.lock is let near the network and the checks (deps-store.md §12-8, 2): every
 * line a workspace, or a plain name and version of the public registry with its sha512 and no
 * address of its own. Any form not known here is refused.
 */

const SHA = `sha512-${"A".repeat(86)}==`;
const npm = (ident: string, info: object = {}) => [ident, "", info, SHA];
const LOCK = {
  lockfileVersion: 3,
  configVersion: 1,
  workspaces: {
    "": { name: "r", devDependencies: { vitest: "^5.1.0", vite: "npm:@v/core@8.4.0" } },
    "packages/client": {
      name: "@r/client",
      version: "0.0.0",
      dependencies: { "@r/shared": "workspace:*", react: "^19.0.0" },
    },
    "packages/shared": { name: "@r/shared" },
  },
  trustedDependencies: ["esbuild"],
  overrides: { chokidar: "4.0.1", "@a/utils": { chokidar: "^5.0.0" } },
  packages: {
    "@r/client": ["@r/client@workspace:packages/client"],
    "@r/shared": ["@r/shared@workspace:packages/shared"],
    vitest: npm("vitest@5.1.2", {
      dependencies: { chokidar: "^5.0.0" },
      // A peer takes what is there under its name, here the top workspace's.
      peerDependencies: { react: "*", vite: "^8.0.0", gone: "1" },
      optionalPeers: ["react", "gone"],
      bin: { vitest: "vitest.mjs" },
    }),
    "vitest/chokidar": npm("chokidar@5.0.0"),
    chokidar: npm("chokidar@4.0.1", { bin: "./bin/c.js", os: "darwin", cpu: ["x64", "arm64"] }),
    vite: npm("@v/core@8.4.0", { optionalDependencies: { "@v/bind": "1.0.0" }, libc: "musl" }),
    "@v/bind": npm("@v/bind@1.0.0-rc.2+build.5", { hasInstallScript: true, bundled: true }),
    react: npm("react@19.3.1"),
  },
};
type Lock = Record<string, unknown> & typeof LOCK;
/** The lock with `edit` made to a copy of it, as text. */
const text = (edit: (lock: Lock) => void = () => undefined) => {
  const lock = structuredClone(LOCK) as Lock;
  edit(lock);
  return JSON.stringify(lock);
};
const why = (given: string) => {
  const read = checkBunLock(given);
  return "why" in read ? read.why : "ok";
};
const withPackage = (key: string, line: unknown) =>
  why(text((lock) => Object.assign(lock.packages, { [key]: line })));

describe("checkBunLock", () => {
  it("reads the workspaces and the packages of a plain lock, commas before brackets too", () => {
    const read = checkBunLock(text().replace(/\}$/, ",}"));
    expect(read).toEqual({
      workspaces: [
        { path: "", name: "r" },
        { path: "packages/client", name: "@r/client" },
        { path: "packages/shared", name: "@r/shared" },
      ],
      packages: [
        { key: "vitest", name: "vitest", version: "5.1.2" },
        { key: "vitest/chokidar", name: "chokidar", version: "5.0.0" },
        { key: "chokidar", name: "chokidar", version: "4.0.1" },
        { key: "vite", name: "@v/core", version: "8.4.0" },
        { key: "@v/bind", name: "@v/bind", version: "1.0.0-rc.2+build.5" },
        { key: "react", name: "react", version: "19.3.1" },
      ],
    });
  });

  it("refuses a version it does not know, and a part it does not know", () => {
    for (const version of [1, 2]) {
      expect(why(text((lock) => Object.assign(lock, { lockfileVersion: version })))).toBe("ok");
    }
    for (const version of [0, 4, "1", "3", undefined]) {
      expect(why(text((lock) => Object.assign(lock, { lockfileVersion: version })))).toBe(
        `lockfileVersion ${JSON.stringify(version)} is not known`,
      );
    }
    expect(why(text((lock) => Object.assign(lock, { configVersion: 0 })))).toBe(
      "configVersion 0 is not known",
    );
    for (const part of ["patchedDependencies", "new"]) {
      expect(why(text((lock) => Object.assign(lock, { [part]: {} })))).toBe(
        `its part "${part}" is not supported`,
      );
    }
    expect(why("[]")).toBe("it is not an object");
    expect(why("{")).toMatch(/^not JSON/);
    for (const part of ["workspaces", "packages"]) {
      expect(why(text((lock) => Object.assign(lock, { [part]: [] })))).toBe(
        `its part "${part}" is not an object`,
      );
    }
    expect(why(text((lock) => Object.assign(lock, { trustedDependencies: {} })))).toBe(
      'its part "trustedDependencies" is not a list of names',
    );
    expect(why(text((lock) => Object.assign(lock, { overrides: { a: 1 } })))).toBe(
      'its part "overrides" is not a table of versions',
    );
  });

  it("lets through in the oldest form nothing that bun itself lets through there", () => {
    const first = (line: unknown) =>
      why(
        text((lock) => {
          lock.lockfileVersion = 1;
          Object.assign(lock.packages, { react: line });
        }),
      );
    const ident = "react@19.3.1";
    const elsewhere = "https://example.com/react.tgz";
    const at = 'package "react"';
    for (const [line, said] of [
      // Bun checks these from its form 2 on.
      [[ident, elsewhere, {}, ""], `${at} names an address of its own`],
      [[ident, elsewhere, {}, SHA], `${at} names an address of its own`],
      [[ident, "", {}, ""], `${at} has no sha512`],
      [[ident, "", {}, "sha512-short"], `${at} has no sha512`],
      [["react@git+https://example.com/r.git#../x", {}, "../x"], `${at} is of no form known here`],
      [["react@github:a/b#c", {}, "../x"], `${at} is of no form known here`],
      // A workspace with what it asks for, as in the form before.
      [["react@workspace:packages/react", {}], `${at} is of no form known here`],
    ] as const) {
      expect(first(line), JSON.stringify(line)).toBe(said);
    }
  });

  /** The lock with its react asked for by `spec`, `more` beside it, and `line` for it. */
  const asking = (spec: string, more: object, ident = "react@19.3.1", line?: unknown) =>
    why(
      text((lock) => {
        lock.workspaces["packages/client"].dependencies.react = spec;
        Object.assign(lock, more);
        Object.assign(lock.packages, { react: line ?? npm(ident) });
      }),
    );

  it("takes what a workspace asks for from a catalog for what the catalog has", () => {
    for (const [spec, more] of [
      ["catalog:", { catalog: { react: "^19.0.0" } }],
      ["catalog:default", { catalog: { react: "^19.0.0" } }],
      ["catalog:", { catalogs: { default: { react: "^19.0.0" } } }],
      ["catalog:", { catalog: { react: "^19.0.0" }, catalogs: { default: { a: "1" } } }],
      ["catalog:", { catalogs: { "": { react: "^19.0.0" } } }],
      ["catalog:ui", { catalogs: { ui: { react: "^19.0.0" } } }],
      [" \t catalog: \n u i \r ", { catalogs: { "u i": { react: "^19.0.0" } } }],
      // Not at its start, it is no word of a catalog.
      ["x catalog:", {}],
      [" catalog:\tui\n", { catalogs: { ui: { react: "^19.0.0" }, more: {} } }],
    ] as const) {
      expect(asking(spec, more), JSON.stringify([spec, more])).toBe("ok");
    }
    // Another's name only where the catalog itself gives it.
    const other = "preact@10.0.0";
    expect(asking("catalog:", { catalog: { react: "npm:preact@^10.0.0" } }, other)).toBe("ok");
    expect(asking("catalog:", { catalog: { react: "^19.0.0" } }, other)).toBe(
      'package "react" is preact, which "packages/client" did not ask for',
    );
    expect(asking("catalog:", { catalog: { react: "npm:preact@^10.0.0" } })).toBe(
      'package "react" is react, which "packages/client" did not ask for',
    );
    const elsewhere = { catalog: { react: "1" }, catalogs: { ui: { react: "npm:preact@1" } } };
    expect(asking("catalog:", elsewhere, other)).toMatch(/did not ask for$/);
  });

  it("refuses a catalog that does not have what is asked of it", () => {
    const none = '"packages/client" asks a catalog for "react", which it does not have';
    for (const [spec, more] of [
      ["catalog:", {}],
      ["catalog:", { catalog: {} }],
      [" \t catalog:", {}],
      ["catalog:\n ui", {}],
      ["catalog:", { catalog: { React: "1" } }],
      ["catalog:", { catalogs: { ui: { react: "1" } } }],
      ["catalog:ui", { catalog: { react: "1" } }],
      ["catalog:ui", { catalogs: { UI: { react: "1" }, " ui": { react: "1" } } }],
      ["catalog:ui\u00a0", { catalogs: { ui: { react: "1" } } }],
      ["catalog:toString", { catalog: { react: "1" } }],
      // One catalog does not send on to another.
      ["catalog:", { catalog: { react: "catalog:ui" }, catalogs: { ui: { react: "1" } } }],
    ] as const) {
      expect(asking(spec, more), JSON.stringify([spec, more])).toBe(none);
    }
    // Of one that nothing installs too.
    for (const field of ["optionalDependencies", "peerDependencies", "devDependencies"]) {
      const given = text((lock) =>
        Object.assign(lock.workspaces["packages/shared"], { [field]: { constructor: "catalog:" } }),
      );
      expect(why(given), field).toBe(
        '"packages/shared" asks a catalog for "constructor", which it does not have',
      );
    }
  });

  it("refuses by a catalog what it refuses without one", () => {
    for (const [spec, line] of [
      ["github:a/b", ["react@github:a/b#c", {}, "a-b-c"]],
      ["https://x/y.tgz", ["react@https://x/y.tgz", {}]],
      ["file:../react", ["react@file:../react", {}]],
    ] as const) {
      const direct = asking(spec, {}, undefined, line);
      expect(direct).toBe('package "react" is of no form known here');
      expect(asking("catalog:", { catalog: { react: spec } }, undefined, line)).toBe(direct);
    }
    expect(asking("catalog:", { catalog: { react: "workspace:*" } })).toBe(
      'package "react" is no workspace, which "packages/client" asked for',
    );
    const shared = text((lock) => {
      lock.workspaces["packages/client"].dependencies["@r/shared"] = "catalog:";
      Object.assign(lock, { catalog: { "@r/shared": "1.0.0" } });
    });
    expect(why(shared)).toBe(
      'package "@r/shared" is a workspace, which "packages/client" did not ask for',
    );
  });

  it("refuses a catalog of another form, or one name in both forms of the main one", () => {
    for (const value of [null, [], "x", { a: 1 }, { a: { b: "1" } }]) {
      expect(why(text((lock) => Object.assign(lock, { catalog: value })))).toBe(
        "its catalog is not a table of versions",
      );
      expect(why(text((lock) => Object.assign(lock, { catalogs: { x: value } })))).toBe(
        "its catalogs.x is not a table of versions",
      );
    }
    for (const value of [null, [], "x"]) {
      expect(why(text((lock) => Object.assign(lock, { catalogs: value })))).toBe(
        "its catalogs is not a table of catalogs",
      );
    }
    const both = { catalog: { react: "1" }, catalogs: { default: { react: "1" } } };
    expect(asking("catalog:", both)).toBe('its catalog and catalogs.default both have "react"');
  });

  it("takes an override from a catalog for what the catalog has", () => {
    const overriding = (overrides: object, catalog: object) =>
      asking("^19.0.0", { overrides, catalog }, "preact@10.0.0");
    const alias = { react: "npm:preact@10.0.0" };
    expect(overriding({ react: "catalog:" }, alias)).toBe("ok");
    expect(overriding({ "@a/utils": { react: "catalog:" } }, alias)).toBe("ok");
    expect(overriding({ react: "catalog:" }, { react: "19.3.1" })).toMatch(/did not ask for$/);
    for (const overrides of [{ react: "catalog:" }, { vitest: { react: "catalog:x" } }]) {
      expect(overriding(overrides, {})).toBe(
        'an override asks a catalog for "react", which it does not have',
      );
    }
    // Bun's own form of an override for some versions alone.
    const some = { "react@^18": { ".": "catalog:" } };
    expect(asking("^19.0.0", { overrides: some, catalog: { react: "19.3.1" } })).toBe("ok");
    expect(asking("^19.0.0", { overrides: some, catalog: { "react@^18": "1" } })).toMatch(
      /^an override asks a catalog for "react"/,
    );
  });

  it("refuses a package given twice: one parser would read one, another the other", () => {
    const twice = text().replace('"react":["react@19.3.1"', '"react":["react@19.0.0"],$&');
    expect(why(twice)).toBe('the name "react" is given twice');
  });

  it("refuses an address, a missing or weaker hash (the store a wrong lock can poison, §12-7)", () => {
    const address = "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz";
    expect(withPackage("react", ["react@19.3.1", address, {}, SHA])).toBe(
      'package "react" names an address of its own',
    );
    for (const hash of [
      "",
      "sha1-abc",
      SHA.slice(0, -3),
      `${SHA} sha1-x`,
      `x${SHA}`,
      `sha512-${"-".repeat(86)}==`,
      5,
    ]) {
      expect(withPackage("react", ["react@19.3.1", "", {}, hash]), String(hash)).toBe(
        'package "react" has no sha512',
      );
    }
  });

  it("refuses git, files, links, addresses and any other form of a line", () => {
    for (const line of [
      ["react@github:a/b#c", {}, "a-b-c"],
      ["react@git+https://x/y.git#c", {}, "c"],
      ["react@https://x/y.tgz", {}],
      ["react@file:../react", {}],
      ["react@link:react", {}],
      ["react@root:", {}],
      ["react@19.3.1", "", {}],
      ["react@19.3.1", "", {}, SHA, 1],
      ["react@19.3.1", "", null, SHA],
      ["react@19.3.1"],
      null,
      true,
      [],
      [5],
      "react",
      {},
    ]) {
      expect(withPackage("react", line), JSON.stringify(line)).toBe(
        'package "react" is of no form known here',
      );
    }
  });

  it("refuses a name or a version that is not plain", () => {
    for (const version of ["0.0.0", "10.20.30", "1.0.0-rc.1", "1.0.0+b.1"]) {
      expect(withPackage("react", npm(`react@${version}`)), version).toBe("ok");
    }
    for (const ident of [
      // A version alone, with no name before it.
      "1.0.0",
      "react@01.0.0",
      "react@1.01.0",
      "react@1.0.01",
      "react@v1.0.0",
      "react@1.0.0.0",
      "react@1x0.0",
      "react@1.0x0",
      "react@1.0.0-",
      "react@1.0.0+",
      "react@1.0.0-a_b",
      "react@1.0.0+a_b",
      "re act@1.0.0",
      "../x@1.0.0",
      "@a@1.0.0",
      "react@^19",
      "react@19",
      "react@latest",
      "react@",
      "react",
    ]) {
      expect(withPackage("react", npm(ident)), ident).toBe(
        'package "react" is of no form known here',
      );
    }
    for (const key of [
      "",
      "/react",
      "react/",
      "a//b",
      "@a",
      "@a/b/",
      "a/../b",
      "node_modules",
      "react\n",
    ]) {
      expect(withPackage(key, npm("react@19.3.1")), key).toBe(
        `package ${JSON.stringify(key)} is under a name that is not plain`,
      );
    }
  });

  it("refuses details it does not know, and a program outside its package", () => {
    const detail = (info: object) => withPackage("react", npm("react@19.3.1", info));
    for (const info of [
      { patched: true },
      { dependencies: ["a"] },
      { dependencies: { a: 1 } },
      { peerDependencies: { a: "1", b: 1 } },
      { optionalPeers: "a" },
      { os: 1 },
      { bundled: "yes" },
      { bin: 1 },
      { bin: "../../../packages/shared/fake.js" },
      { bin: { vitest: "a/../../b" } },
      { bin: { vitest: "/bin/true" } },
      { bin: { vitest: "a.js", other: "../b.js" } },
      { bin: { vitest: "a\\b" } },
      { bin: { "../vitest": "a.js" } },
      { bin: { "": "a.js" } },
      { bin: { "..": "a.js" } },
      { binDir: "../x" },
    ]) {
      expect(detail(info), JSON.stringify(info)).toMatch(/^package "react" has a detail/);
    }
    for (const info of [{ bin: { a: "./bin/a.js" } }, { binDir: "bin" }, { bundled: true }]) {
      expect(detail(info), JSON.stringify(info)).toBe("ok");
    }
  });

  it("refuses workspaces that are not plain, or whose line names another", () => {
    const withWorkspace = (path: string, value: unknown) =>
      why(text((lock) => Object.assign(lock.workspaces, { [path]: value })));
    for (const path of ["/abs", "../out", "a/../b", "a//b", "a/", ".", "node_modules/x", "a\\b"]) {
      expect(withWorkspace(path, { name: "w" }), path).toBe(
        `workspace ${JSON.stringify(path)} is not a plain path`,
      );
    }
    for (const value of [1, { name: 1 }, { name: "w", scripts: {} }, { dependencies: { a: 1 } }]) {
      expect(withWorkspace("packages/w", value), JSON.stringify(value)).toBe(
        'workspace "packages/w" is of no form known here',
      );
    }
    expect(why(text((lock) => Object.assign(lock.workspaces, { "": undefined })))).toBe(
      "it has no workspace at the top",
    );
    for (const [key, line] of [
      ["@r/shared", ["@r/shared@workspace:packages/client"]],
      ["@r/shared", ["@r/shared@workspace:elsewhere"]],
      ["@r/shared", ["@r/shared@workspace:"]],
      ["@r/shared", ["@r/shared@workspace_packages/shared"]],
      // The top is a workspace too, and no package.
      ["r", ["r@workspace:"]],
      ["vitest", ["@r/shared@workspace:packages/shared"]],
      ["@r/shared", ["@r/shared@workspace:packages/shared", {}]],
    ] as const) {
      expect(withPackage(key, line), JSON.stringify(line)).toBe(
        `package ${JSON.stringify(key)} is of no form known here`,
      );
    }
  });

  it("takes a package under another's name only where that is what was asked for", () => {
    // "vite" stands for @v/core because the top workspace says so.
    expect(why(text())).toBe("ok");
    expect(withPackage("vitest", npm("left-pad@1.3.0"))).toBe(
      'package "vitest" is left-pad, which "" did not ask for',
    );
    expect(withPackage("vite", npm("vite@8.0.0"))).toBe(
      'package "vite" is vite, which "" did not ask for',
    );
    // The nearest line counts: a package's own copy, then those above it.
    expect(withPackage("vitest/chokidar", npm("left-pad@1.3.0"))).toBe(
      'package "vitest/chokidar" is left-pad, which "vitest" did not ask for',
    );
    expect(withPackage("@r/client/react", npm("left-pad@1.3.0"))).toBe(
      'package "@r/client/react" is left-pad, which "packages/client" did not ask for',
    );
    // A peer alone asks for no other's package under its name.
    expect(
      why(
        text((lock) => {
          Object.assign(lock.packages.vitest[2] as object, { peerDependencies: { gone: "1" } });
          Object.assign(lock.packages, { gone: npm("left-pad@1.3.0") });
        }),
      ),
    ).toBe('package "gone" is left-pad, which nothing asked for');
    // An override may name another package.
    expect(
      why(
        text((lock) => {
          Object.assign(lock.overrides, { react: "npm:preact@10.0.0" });
          Object.assign(lock.packages, { react: npm("preact@10.0.0") });
        }),
      ),
    ).toBe("ok");
    expect(
      why(
        text((lock) => {
          Object.assign(lock.overrides, { "@a/utils": { react: "npm:preact@10.0.0" } });
          Object.assign(lock.packages, { react: npm("preact@10.0.0") });
        }),
      ),
    ).toBe("ok");
  });

  it("reads the other name a version may give, with a version after it or not", () => {
    const asks = (spec: string, name = "@v/core") =>
      why(
        text((lock) => {
          Object.assign(lock.workspaces[""].devDependencies, { vite: spec });
          Object.assign(lock.packages, { vite: npm(`${name}@8.4.0`) });
        }),
      );
    expect(asks("npm:@v/core")).toBe("ok");
    expect(asks("npm:core@8", "core")).toBe("ok");
    const other = 'package "vite" is @v/core, which "" did not ask for';
    for (const spec of ["xnpm:@v/core@8", "npm:@v/cor", "npm:@v/core2@8", "8.4.0"]) {
      expect(asks(spec), spec).toBe(other);
    }
  });

  it("tells a workspace without a name as one", () => {
    const read = checkBunLock(text((lock) => Object.assign(lock.workspaces, { infra: {} })));
    expect("why" in read ? read.why : read.workspaces.at(-1)).toStrictEqual({ path: "infra" });
  });

  it("refuses a workspace that stands in for a package asked of the registry", () => {
    const given = text((lock) => {
      Object.assign(lock.workspaces, { "packages/fake": { name: "react" } });
      Object.assign(lock.packages, { react: ["react@workspace:packages/fake"] });
    });
    expect(why(given)).toBe(
      'package "react" is a workspace, which "packages/client" did not ask for',
    );
  });

  it("refuses a package of the registry that stands in for a workspace", () => {
    expect(
      why(text((lock) => Object.assign(lock.packages, { "@r/shared": npm("@r/shared@1.0.0") }))),
    ).toBe('package "@r/shared" is no workspace, which "packages/client" asked for');
  });

  it("refuses two names a disk may take for one, and a part that is null", () => {
    expect(withPackage("React", npm("React@1.0.0"))).toBe(
      'package "React" is under a name a disk may take for another\'s',
    );
    expect(why(text((lock) => Object.assign(lock, { trustedDependencies: null })))).toBe(
      'its part "trustedDependencies" is not a list of names',
    );
    expect(why(text((lock) => Object.assign(lock, { overrides: null })))).toBe(
      'its part "overrides" is not a table of versions',
    );
  });

  it("refuses a lock with an asked-for package missing, but for a peer nobody installed", () => {
    expect(
      why(
        text((lock) => {
          Reflect.deleteProperty(lock.packages, "react");
        }),
      ),
    ).toBe('"packages/client" asks for "react", which it does not have');
  });
});

describe("neededPackages", () => {
  const lock = (packages: object, asks: object) =>
    JSON.stringify({
      ...LOCK,
      overrides: {},
      workspaces: { "": { name: "r", ...asks } },
      packages,
    });
  const needed = (given: string, system: Parameters<typeof neededPackages>[1]) =>
    neededPackages(given, system)
      .map(({ name, version }) => `${name}@${version}`)
      .toSorted();
  const MAC = { os: "darwin", cpu: "arm64" };

  it("is what this system installs: what a skipped package asks for is not", () => {
    const given = lock(
      {
        a: npm("a@1.0.0", {
          dependencies: { b: "1" },
          optionalDependencies: { mac: "1", linux: "1", musl: "1", gone: "1" },
          peerDependencies: { peer: "*" },
        }),
        b: npm("b@1.0.0"),
        "a/b": npm("b@1.5.0-rc.1"),
        mac: npm("mac@1.0.0", { os: "darwin", cpu: ["x64", "arm64"] }),
        linux: npm("linux@1.0.0", { os: "linux", dependencies: { deep: "1" } }),
        musl: npm("musl@1.0.0", { os: "linux", libc: "musl" }),
        deep: npm("deep@1.0.0"),
        peer: npm("peer@1.0.0", { os: ["!win32"], dependencies: { inside: "1" } }),
        inside: npm("inside@1.0.0", { bundled: true }),
        alone: npm("alone@1.0.0"),
      },
      { devDependencies: { a: "1" } },
    );
    expect(needed(given, MAC)).toEqual(["a@1.0.0", "b@1.5.0-rc.1", "mac@1.0.0", "peer@1.0.0"]);
    expect(needed(given, { os: "linux", cpu: "x64", libc: "glibc" })).toEqual([
      "a@1.0.0",
      "b@1.5.0-rc.1",
      "deep@1.0.0",
      "linux@1.0.0",
      "peer@1.0.0",
    ]);
    expect(needed(given, { os: "win32", cpu: "x64" })).toEqual(["a@1.0.0", "b@1.5.0-rc.1"]);
  });

  it("leaves out what only a peer asks for, where peers are not installed", () => {
    const given = lock(
      {
        a: npm("a@1.0.0", { peerDependencies: { peer: "*", b: "*" } }),
        b: npm("b@1.0.0"),
        peer: npm("peer@1.0.0", { dependencies: { deep: "1" } }),
        deep: npm("deep@1.0.0"),
        own: npm("own@1.0.0"),
      },
      { dependencies: { a: "1", b: "1" }, peerDependencies: { own: "1" } },
    );
    const names = (omitsPeers: boolean) =>
      neededPackages(given, MAC, omitsPeers).map(({ name }) => name);
    expect(names(false).toSorted()).toEqual(["a", "b", "deep", "own", "peer"]);
    expect(names(true).toSorted()).toEqual(["a", "b"]);
  });

  it("leaves out what is for another processor or C library, whatever its system", () => {
    const given = lock(
      {
        x64: npm("x64@1.0.0", { cpu: "x64" }),
        arm: npm("arm@1.0.0", { cpu: "arm64" }),
        musl: npm("musl@1.0.0", { libc: "musl" }),
        glibc: npm("glibc@1.0.0", { libc: ["glibc"] }),
        other: npm("other@1.0.0", { libc: ["!musl"] }),
      },
      { optionalDependencies: { x64: "1", arm: "1", musl: "1", glibc: "1", other: "1" } },
    );
    expect(needed(given, MAC)).toEqual(["arm@1.0.0", "other@1.0.0"]);
    expect(needed(given, { os: "linux", cpu: "x64", libc: "musl" })).toEqual([
      "musl@1.0.0",
      "x64@1.0.0",
    ]);
  });

  it("gives the top what is at the top, not what a name like its own has under it", () => {
    const given = lock({ a: npm("a@1.0.0"), "r/a": npm("a@2.0.0") }, { dependencies: { a: "1" } });
    expect(needed(given, MAC)).toEqual(["a@1.0.0"]);
  });

  it("goes round a circle once, and names a package once whatever it is called", () => {
    const given = lock(
      {
        a: npm("a@1.0.0", { dependencies: { b: "1" } }),
        b: npm("b@1.0.0", { dependencies: { a: "1" } }),
        other: npm("a@1.0.0", { dependencies: { b: "1" } }),
      },
      { dependencies: { a: "1", other: "npm:a@1" } },
    );
    expect(needed(given, MAC)).toEqual(["a@1.0.0", "b@1.0.0"]);
  });
});

describe("programPath", () => {
  it("is where a package the top workspace asks for has the program of that name", () => {
    const lock = text(({ workspaces, packages }) => {
      Object.assign(workspaces[""].devDependencies, {
        typescript: "^6.0.0",
        "@biomejs/biome": "2",
        named: "npm:other@1",
        // Neither has a program: a workspace, and one that is not there.
        "@r/shared": "workspace:*",
      });
      Object.assign(workspaces[""], { peerDependencies: { gone: "1" } });
      Object.assign(packages, {
        typescript: npm("typescript@6.0.0", {
          bin: { tsc: "bin/tsc", tsserver: "./bin/tsserver", odd: "lib./odd" },
        }),
        "@biomejs/biome": npm("@biomejs/biome@2.0.0", { bin: "bin/biome" }),
        named: npm("other@1.0.0", { bin: "o.js" }),
      });
    });
    expect(programPath(lock, "tsc")).toBe("node_modules/typescript/bin/tsc");
    expect(programPath(lock, "tsserver")).toBe("node_modules/typescript/bin/tsserver");
    expect(programPath(lock, "odd")).toBe("node_modules/typescript/lib./odd");
    expect(programPath(lock, "biome")).toBe("node_modules/@biomejs/biome/bin/biome");
    expect(programPath(lock, "vitest")).toBe("node_modules/vitest/vitest.mjs");
    // Its own name is the program's, its folder the name it was given.
    expect(programPath(lock, "other")).toBe("node_modules/named/o.js");
  });

  it("is not told where it is not known for sure", () => {
    // Only another package asks for it, no one has it, or two do.
    expect(programPath(text(), "chokidar")).toBeUndefined();
    expect(programPath(text(), "tsc")).toBeUndefined();
    const two = text(({ workspaces, packages }) => {
      Object.assign(workspaces[""].devDependencies, { fork: "1" });
      Object.assign(packages, { fork: npm("fork@1.0.0", { bin: { vitest: "v.js" } }) });
    });
    expect(programPath(two, "vitest")).toBeUndefined();
    expect(programPath("{", "vitest")).toBeUndefined();
  });
});
