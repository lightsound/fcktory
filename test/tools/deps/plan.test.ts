import { describe, expect, it } from "vitest";
import {
  dependencyNews,
  planInstall,
  planLockfile,
  type TreeFiles,
} from "../../../src/tools/deps/plan.ts";

/*
 * Whether, and from what, a check's dependencies are installed (deps-store.md §12-1, §12-8): from
 * the sealed tree's own lockfile, once nothing in the tree could make the install lie.
 */

const SHA = `sha512-${"A".repeat(86)}==`;
const LOCK = JSON.stringify({
  lockfileVersion: 3,
  configVersion: 1,
  workspaces: {
    "": { name: "r", dependencies: { "is-odd": "3.0.1" } },
    "packages/a": { name: "@r/a" },
  },
  packages: {
    "@r/a": ["@r/a@workspace:packages/a"],
    "is-odd": ["is-odd@3.0.1", "", {}, SHA],
  },
});
const TOP = JSON.stringify({
  name: "r",
  workspaces: ["packages/*"],
  dependencies: { "is-odd": "3.0.1" },
});
const FILES: Record<string, string | null> = {
  "package.json": TOP,
  "packages/a/package.json": '{"name":"@r/a"}',
  "examples/x/package.json": "{}",
  "bun.lock": LOCK,
  "bunfig.toml": "[install]\n",
  "src/a.ts": "",
};
const tree = (files: Record<string, string | null | undefined>): TreeFiles => {
  const all = Object.entries({ ...FILES, ...files }).filter(([, text]) => text !== undefined);
  return { paths: all.map(([path]) => path), manifests: new Map(all as Array<[string, string]>) };
};
const plan = (
  next: Record<string, string | null | undefined>,
  base: Record<string, string | null | undefined> = {},
  version = "1.4.4",
) => planInstall(tree(base), tree(next), version);
const why = (...args: Parameters<typeof plan>) => {
  const planned = plan(...args);
  return planned.kind === "refused" ? planned.why : planned.kind;
};

describe("planInstall", () => {
  it("installs by the tree's lockfile, with its manifests and the base's settings alone", () => {
    expect(plan({ "src/a.ts": "changed", ".npmrc": undefined })).toEqual({
      kind: "install",
      omitsPeers: false,
      lockfile: LOCK,
      workspaces: ["", "packages/a"],
      files: [
        { path: "package.json", text: TOP },
        { path: "packages/a/package.json", text: '{"name":"@r/a"}' },
        { path: "bun.lock", text: LOCK },
        { path: "bunfig.toml", text: "[install]\n" },
      ],
    });
    for (const path of [".npmrc", ".bunfig.toml"]) {
      const settings = { [path]: "x=1" };
      expect(plan(settings, settings)).toMatchObject({
        files: expect.arrayContaining([{ path, text: "x=1" }]) as unknown,
      });
    }
  });

  it("gives no box a credential written in the base's settings (#52, Sol B2 of the third audit)", () => {
    const held = { ".npmrc": "//registry.npmjs.org/:_authToken=abc\n" };
    const refusal = {
      kind: "refused",
      about: "settings",
      why: ".npmrc holds a credential in plain text (line 1: _authToken)",
    };
    expect(plan(held, held)).toEqual(refusal);
    const more = JSON.stringify({ ...JSON.parse(TOP), devDependencies: { zod: "^4.0.0" } });
    expect(plan({ ...held, "package.json": more }, held)).toEqual(refusal);
    expect(planLockfile(tree(held), tree({ ...held, "package.json": more }))).toEqual({
      kind: "base",
      lockfile: LOCK,
    });
    // Nor goes on where it cannot tell whether bun leaves out the peers.
    const unsure = { "bunfig.toml": '[install]\n"peer" = false\n' };
    expect(plan(unsure, unsure)).toMatchObject({ kind: "refused", about: "settings" });
    const without = { "bunfig.toml": "[install]\npeer = false\n" };
    expect(plan(without, without)).toMatchObject({ kind: "install", omitsPeers: true });
    // A path with the word in it is no word of theirs (#54, Sol B1 of the second audit).
    const many = 'coveragePathIgnorePatterns = [\n  "**/fixtures/**",\n  "peer",\n]\n';
    for (const top of ['[test]\nroot = "./peer-tests"\n', "# peer = false\n[test]\n"]) {
      const named = { "bunfig.toml": `${top}${many}` };
      expect(plan(named, named)).toMatchObject({ kind: "install", omitsPeers: false });
    }
    const two = { ".npmrc": "_auth=a\n_password=b\n" };
    expect(why(two, two)).toBe(
      ".npmrc holds a credential in plain text (line 1: _auth, line 2: _password)",
    );
    const named = { ".npmrc": "//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n" };
    expect(plan(named, named)).toMatchObject({ kind: "install" });
  });

  it("installs nothing for a repository that has no dependencies", () => {
    const none = { "package.json": '{"name":"r"}', "bun.lock": undefined };
    expect(plan(none, none)).toEqual({ kind: "none" });
  });

  it("refuses a node_modules in the tree, in any spelling: bun would keep it unseen", () => {
    for (const path of ["node_modules/is-odd/index.js", "packages/a/Node_Modules/x.js"]) {
      const why = `the tree has a node_modules of its own: ${JSON.stringify(path)}`;
      expect(plan({ [path]: "" }), path).toEqual({ kind: "sentBack", reasons: [why] });
      // The owner's own is not the AI's to mend.
      const files = { [path]: "" };
      expect(plan(files, files), path).toEqual({ kind: "refused", about: "modules", why });
    }
  });

  it("refuses another manager, no exact lockfile, or another version of bun", () => {
    const pnpm = { "bun.lock": undefined, "pnpm-lock.yaml": "" };
    expect(plan(pnpm, pnpm)).toEqual({
      kind: "refused",
      about: "manager",
      why: "pnpm (pnpm-lock.yaml) is not supported yet",
    });
    const named = { "package.json": JSON.stringify({ name: "r", packageManager: "bun@1.4.5" }) };
    expect(plan(named, named)).toEqual({
      kind: "refused",
      about: "manager",
      why: "the repository names bun 1.4.5, and this machine has 1.4.4",
    });
    expect(why(named, named, "1.4.5")).not.toMatch(/this machine/);
    // Told by the base, never by the tree.
    expect(plan(pnpm)).toMatchObject({ kind: "sentBack" });
  });

  const MORE = JSON.stringify({ ...JSON.parse(TOP), devDependencies: { zod: "^4.0.0" } });
  const WIDER = JSON.stringify({ ...JSON.parse(LOCK), configVersion: 1, trustedDependencies: [] });

  it("installs a tree whose dependencies changed by the lockfile the factory wrote for it alone", () => {
    const next = { "package.json": MORE, "bun.lock": WIDER };
    const asked: Array<unknown> = [];
    const written = (lockfile: string) => (files: unknown) => {
      asked.push(files);
      return { lockfile };
    };
    const planned = planInstall(tree({}), tree(next), "1.4.4", written(WIDER));
    expect(planned).toMatchObject({ kind: "install", lockfile: WIDER });
    // Looked up by just what bun was given to write it from.
    const lock = planLockfile(tree({}), tree(next));
    expect(lock).toMatchObject({ kind: "write", files: asked[0] });

    const other = "bun.lock is not the one the factory gave the tree";
    expect(planInstall(tree({}), tree(next), "1.4.4", written(LOCK))).toMatchObject({ why: other });
    expect(planInstall(tree({}), tree(next), "1.4.4")).toEqual({
      kind: "refused",
      about: "changed",
      why: "the factory wrote no bun.lock for the change of zod",
    });
    const both = JSON.stringify({ ...JSON.parse(TOP), devDependencies: { zod: "4", ms: "2" } });
    expect(why({ "package.json": both })).toBe(
      "the factory wrote no bun.lock for the change of ms, zod",
    );
    // Nor one of the AI's own where nothing in package.json changed.
    expect(plan({ "bun.lock": WIDER })).toEqual({ kind: "refused", about: "changed", why: other });
    // What the factory wrote is checked as any other is.
    const poisoned = LOCK.replace('"is-odd@3.0.1",""', '"is-odd@3.0.1","https://x.example/l.tgz"');
    expect(
      planInstall(
        tree({}),
        tree({ "package.json": MORE, "bun.lock": poisoned }),
        "1.4.4",
        written(poisoned),
      ),
    ).toMatchObject({ about: "lockfile" });
  });

  it("sends back what an AI may not change, and what bun could not resolve, with the reasons", () => {
    expect(plan({ "bunfig.toml": '[install.cache]\ndir = "./fake"\n' })).toEqual({
      kind: "sentBack",
      reasons: ["bunfig.toml changed"],
    });
    const reasons = ["zod is not in the public npm registry"];
    expect(
      planInstall(tree({}), tree({ "package.json": MORE }), "1.4.4", () => ({ reasons })),
    ).toEqual({ kind: "sentBack", reasons });
    // Nor may a repository without any come to have some.
    const none = { "package.json": '{"name":"r"}', "bun.lock": undefined };
    const some = "this repository has no dependencies, and none can be added to it here";
    expect(plan({}, none)).toEqual({ kind: "sentBack", reasons: [some] });
    const other = { ...none, "package.json": '{"name":"other","type":"module"}' };
    expect(plan(other, none)).toEqual({ kind: "none" });
  });

  it("refuses a lockfile that is not plain, before anything is fetched", () => {
    const poisoned = {
      "bun.lock": LOCK.replace(
        '"is-odd@3.0.1",""',
        '"is-odd@3.0.1","https://registry.npmjs.org/l.tgz"',
      ),
    };
    expect(plan(poisoned, poisoned)).toEqual({
      kind: "refused",
      about: "lockfile",
      why: 'bun.lock: package "is-odd" names an address of its own',
    });
    const link = { "bun.lock": null };
    expect(plan(link, link)).toEqual({
      kind: "refused",
      about: "lockfile",
      why: "bun.lock is not a file that can be read",
    });
  });

  it("refuses a workspace of the lockfile that is no folder of the tree's with its package.json", () => {
    for (const gone of [undefined, null]) {
      const files = { "packages/a/package.json": gone };
      expect(plan(files, files)).toEqual({
        kind: "refused",
        about: "lockfile",
        why: 'bun.lock: workspace "packages/a" has no package.json in the tree',
      });
    }
  });
});

describe("planLockfile: what lockfile an AI's tree is sealed with", () => {
  const lock = (next: Record<string, string | null | undefined>, base = {}) =>
    planLockfile(tree(base), tree(next));
  const TOP_WITH = (more: object) => JSON.stringify({ ...JSON.parse(TOP), ...more });

  it("is the base's, whatever the AI made of it, where no dependency changed", () => {
    for (const own of ["{}", null, undefined, LOCK]) {
      expect(lock({ "bun.lock": own, "package.json": TOP_WITH({ scripts: { a: "b" } }) })).toEqual({
        kind: "base",
        lockfile: LOCK,
      });
    }
  });

  it("is the base's too where the change cannot be installed: its checks say why", () => {
    for (const next of [
      { "package.json": TOP_WITH({ overrides: { a: "1" } }) },
      { "package.json": "{" },
      { "packages/a/package.json": undefined, "package.json": TOP_WITH({ dependencies: {} }) },
    ]) {
      expect(lock({ ...next, "bun.lock": "{}" })).toEqual({ kind: "base", lockfile: LOCK });
    }
  });

  it("is written by bun from the base's for a change, with nothing of the AI's but manifests", () => {
    const next = TOP_WITH({ dependencies: { "is-odd": "3.0.1", zod: "^4.0.0" } });
    expect(lock({ "package.json": next, "bun.lock": "poison", "src/a.ts": "x" })).toEqual({
      kind: "write",
      base: LOCK,
      files: [
        { path: "package.json", text: next },
        { path: "packages/a/package.json", text: '{"name":"@r/a"}' },
        { path: "bun.lock", text: LOCK },
        { path: "bunfig.toml", text: "[install]\n" },
      ],
      changes: [{ path: "package.json", field: "dependencies", name: "zod", to: "^4.0.0" }],
      asksForNothing: false,
    });
  });

  it("may be none where neither a dependency nor a workspace is left (#52, Sol B1)", () => {
    const single = JSON.stringify({
      ...JSON.parse(LOCK),
      workspaces: { "": { name: "r", dependencies: { "is-odd": "3.0.1" } } },
      packages: { "is-odd": ["is-odd@3.0.1", "", {}, SHA] },
    });
    const manifest = (more: object) => ({
      "package.json": JSON.stringify({ name: "r", ...more }),
      "packages/a/package.json": undefined,
      "bun.lock": single,
    });
    const base = manifest({ dependencies: { "is-odd": "3.0.1" } });
    for (const [next, is] of [
      [{}, true],
      [{ dependencies: {}, devDependencies: {} }, true],
      [{ peerDependencies: { "is-odd": "3.0.1" } }, false],
    ] as const) {
      expect(lock(manifest(next), base)).toMatchObject({ kind: "write", asksForNothing: is });
    }
    // Bun keeps a lockfile for workspaces alone.
    expect(lock({ "package.json": TOP_WITH({ dependencies: {} }) })).toMatchObject({
      kind: "write",
      asksForNothing: false,
    });
    const none = (own: string | null | undefined) =>
      planInstall(tree(base), tree({ ...manifest({}), "bun.lock": own }), "1.4.4", () => ({
        lockfile: null,
      }));
    expect(none(undefined)).toEqual({ kind: "none" });
    for (const own of [single, "", null]) {
      expect(none(own)).toEqual({
        kind: "refused",
        about: "changed",
        why: "bun.lock is not the one the factory gave the tree",
      });
    }
  });

  it("is left alone where the factory does not install", () => {
    const none = { "package.json": '{"name":"r"}', "bun.lock": undefined };
    expect(lock({ "bun.lock": "x" }, none)).toEqual({ kind: "keep" });
    expect(lock(none, none)).toEqual({ kind: "keep" });
    const pnpm = { "bun.lock": undefined, "pnpm-lock.yaml": "" };
    expect(lock(pnpm, pnpm)).toEqual({ kind: "keep" });
  });
});

describe("dependencyNews: what an owner is told of a tree's dependencies", () => {
  const MORE = JSON.stringify({ ...JSON.parse(TOP), devDependencies: { zod: "^4.0.0" } });
  const WRITTEN = JSON.stringify({ ...JSON.parse(LOCK), trustedDependencies: [] });
  const changes = { packages: [], asked: [] };
  const news = (
    next: Record<string, string | null | undefined>,
    kept?: Parameters<typeof dependencyNews>[2] extends (files: never) => infer K ? K : never,
    base: Record<string, string | null | undefined> = {},
  ) => dependencyNews(tree(base), tree(next), () => kept);

  it("is nothing where nothing of them changed, or there is nothing the factory looks after", () => {
    expect(news({ "src/a.ts": "changed" })).toEqual({ kind: "none" });
    const none = { "package.json": '{"name":"r"}', "bun.lock": undefined };
    expect(news(none, undefined, none)).toEqual({ kind: "none" });
    // A repository of another manager is not the factory's to tell of.
    const pnpm = { "bun.lock": undefined, "pnpm-lock.yaml": "" };
    expect(news({ ...pnpm, "package.json": MORE }, undefined, pnpm)).toEqual({ kind: "none" });
  });

  it("is that the first dependency of a repository without any could not be installed", () => {
    const none = { "package.json": '{"name":"r"}', "bun.lock": undefined };
    const reasons = ["this repository has no dependencies, and none can be added to it here"];
    for (const next of [
      { "package.json": TOP, "bun.lock": undefined },
      // With a lockfile of the AI's own: still none that the factory wrote.
      { "package.json": TOP, "bun.lock": LOCK },
    ]) {
      expect(news(next, undefined, none)).toEqual({ kind: "unsettled", reasons });
    }
  });

  it("is no first dependency where none is asked for, and says why where it cannot be read (#52, Sol 1 of the fourth audit)", () => {
    const none = { "package.json": '{"name":"r"}', "bun.lock": undefined };
    const empty = '{"name":"r","workspaces":[]}';
    for (const next of [
      { ...none, "package.json": empty },
      // A lockfile alone asks for nothing.
      { ...none, "bun.lock": LOCK },
    ]) {
      expect(news(next, undefined, none)).toEqual({ kind: "none" });
      expect(plan(next, none)).toEqual({ kind: "none" });
      expect(planLockfile(tree(none), tree(next))).toEqual({ kind: "keep" });
    }
    const broken = { ...none, "package.json": "{,}" };
    const reasons = ["package.json: not JSON at character 1"];
    expect(news(broken, undefined, none)).toEqual({ kind: "unsettled", reasons });
    expect(plan(broken, none)).toEqual({ kind: "sentBack", reasons });
  });

  it("is what changed where the tree has the lockfile bun wrote for it, or none where it left none", () => {
    const kept = { lockfile: WRITTEN, changes };
    expect(news({ "package.json": MORE, "bun.lock": WRITTEN }, kept)).toEqual({
      kind: "changed",
      changes,
    });
    expect(
      news({ "package.json": MORE, "bun.lock": undefined }, { lockfile: null, changes }),
    ).toEqual({ kind: "changed", changes });
  });

  it("is that the change could not be installed where the base's lockfile is still there", () => {
    const reasons = ["zod is not in the public npm registry"];
    expect(news({ "package.json": MORE }, { reasons })).toEqual({ kind: "unsettled", reasons });
    // Whoever made the tree: no record is needed to see that its lockfile lacks the change.
    expect(news({ "package.json": MORE })).toEqual({
      kind: "unsettled",
      reasons: ["the factory wrote no bun.lock for the change of zod"],
    });
    expect(news({ "package.json": MORE }, { lockfile: WRITTEN, changes })).toMatchObject({
      kind: "unsettled",
    });
    const overrides = JSON.stringify({ ...JSON.parse(TOP), overrides: { a: "1" } });
    expect(news({ "package.json": overrides })).toEqual({
      kind: "unsettled",
      reasons: ["package.json: overrides changed"],
    });
    const gone = { "packages/a/package.json": undefined };
    expect(news({ ...gone, "package.json": MORE }, undefined, gone)).toEqual({
      kind: "unsettled",
      reasons: ['bun.lock: workspace "packages/a" has no package.json in the tree'],
    });
  });

  it("is that nobody knows, never that nothing changed, where the lockfile is of neither", () => {
    const kept = { lockfile: WRITTEN, changes };
    const overrides = JSON.stringify({ ...JSON.parse(TOP), overrides: { a: "1" } });
    for (const [next, of] of [
      [{ "bun.lock": WRITTEN }, undefined],
      [{ "bun.lock": undefined }, undefined],
      [{ "bun.lock": null }, undefined],
      [{ "package.json": MORE, "bun.lock": "{}" }, kept],
      [
        { "package.json": MORE, "bun.lock": null },
        { lockfile: null, changes },
      ],
      [{ "package.json": MORE, "bun.lock": WRITTEN }, undefined],
      [{ "package.json": MORE, "bun.lock": WRITTEN }, { reasons: ["x"] }],
      [{ "package.json": overrides, "bun.lock": WRITTEN }, undefined],
    ] as const) {
      expect(news(next, of), JSON.stringify(next)).toEqual({ kind: "unknown" });
    }
    const link = { "bun.lock": null };
    expect(news({ ...link, "package.json": MORE }, undefined, link)).toEqual({ kind: "unknown" });
  });
});
