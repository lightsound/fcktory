import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { Effect } from "effect";
import { commitLine, toolsHere, toolsThere } from "../../../src/do/cloud/tools.ts";
import { macGitShimDir, type ResolvedDoSettings } from "../../../src/do/settings.ts";
import { onPrepared } from "../../support/cloud/prepared.ts";
import { cloudWorld } from "../../support/cloud/world.ts";

/**
 * Which tools a plan has on the cloud machine (docs/design/cloud-vm.md §2-4): the versions that this
 * Mac uses, at the machine's own places. The buns are stand-ins that say which they are.
 */

const LOCK = JSON.stringify({
  lockfileVersion: 3,
  configVersion: 1,
  workspaces: { "": { name: "r", devDependencies: { typescript: "^6.0.0" } } },
  packages: {
    typescript: ["typescript@6.0.0", "", { bin: { tsc: "bin/tsc" } }, `sha512-${"A".repeat(86)}==`],
  },
});
const MANIFEST = { name: "r", devDependencies: { typescript: "^6.0.0" } };
const TSC = { id: "tsc", command: ["node", "node_modules/typescript/bin/tsc"] };
const NODE = process.versions.node;

interface Plan {
  readonly settings: {
    readonly dependencies?: unknown;
    readonly toolchain?: { readonly commands: unknown; readonly path: ReadonlyArray<string> };
    readonly fixes?: unknown;
  };
}

const toolsWorld = () => {
  const world = cloudWorld();
  mkdirSync(world.at("mac/home"), { mode: 0o700 });
  const program = (file: string, says: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `#!/bin/sh\necho '${says}'\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const bun = (file: string, version: string) =>
    program(world.at(file), JSON.stringify([world.at(file), version]));
  for (const version of ["1.4.4", "1.5.0"]) bun(`opt/bun-${version}/bin/bun`, version);
  const commit = (files: Readonly<Record<string, string>>) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(world.at("repo", name), text);
    world.git("add", ".");
    world.git("commit", "-qm", "with packages");
  };
  const packages = (more: object = {}) =>
    commit({ "package.json": JSON.stringify({ ...MANIFEST, ...more }), "bun.lock": LOCK });
  const plan = async (settings: object, more: object = {}) => {
    await world.tests([TSC], settings);
    return world.cloud("plan", "--json", "--request", world.request(more));
  };
  const made = async (settings: object, more: object = {}) => {
    const ended = await plan(settings, more);
    expect(ended, ended.err).toMatchObject({ code: 0 });
    const { planId, summary } = JSON.parse(ended.out) as Record<"planId" | "summary", string>;
    const file = world.at("m/home/plans", planId, "plan.json");
    return { summary, ...(JSON.parse(readFileSync(file, "utf8")) as Plan) };
  };
  const refused = async (settings: object, more: object = {}) => {
    const before = readdirSync(world.at("m/cloud"));
    const ended = await plan(settings, more);
    expect(ended.code).toBe(1);
    expect(readdirSync(world.at("m/cloud"))).toEqual(before);
    return ended.err;
  };
  return { ...world, bun, program, commit, packages, made, refused };
};

type Order = Parameters<typeof toolsThere>[0];

/** What the machine would make of the tools of these settings, or why there is no plan. */
const across = (
  world: ReturnType<typeof toolsWorld>,
  toolchain: object,
  buns = world.at("opt"),
) => {
  const settings = { bun: "1.5.0", toolchain } as unknown as ResolvedDoSettings;
  const here = { home: world.at("mac/home"), repos: [world.at("repo")], settings };
  return Effect.runPromise(
    toolsHere(here, { version: "1.5.0" }).pipe(
      Effect.flatMap((tools) => toolsThere({ settings: { bun: "1.5.0" }, tools } as Order, buns)),
      Effect.match({
        onFailure: (error) => ({ why: error.userMessage ?? "", toolchain: undefined }),
        onSuccess: ({ toolchain: made }) => ({ why: "", toolchain: made }),
      }),
    ),
  );
};
const REST = ["/usr/bin", "/bin"];

const test = it.extend<{ world: ReturnType<typeof toolsWorld> }>({
  // eslint-disable-next-line no-empty-pattern
  world: async ({}, use) => {
    const world = toolsWorld();
    await use(world);
    await world.remove();
  },
});

onPrepared("the tools of a plan on the cloud machine", { timeout: 120_000 }, () => {
  test("have the bun of the settings, or of package.json, at the machine's own place", async ({
    world,
  }) => {
    world.packages();
    const { settings, summary } = await world.made({ bun: "1.5.0" });
    const there = (version: string) => ({ bun: world.at(`opt/bun-${version}/bin/bun`), version });
    expect(settings.dependencies).toEqual(there("1.5.0"));
    expect(settings.toolchain?.commands ?? {}).not.toHaveProperty("bun");
    expect(summary).toContain("Bun 1.5.0（Mac と同じ版）");
    world.packages({ packageManager: "bun@1.4.4" });
    expect((await world.made({ bun: "1.5.0" })).settings.dependencies).toEqual(there("1.4.4"));
  });

  test("have the bun that this Mac would take where nobody named one, and it stays unwritten", async ({
    world,
  }) => {
    world.packages();
    const machine = { bun: world.bun("own/bun", "1.5.0") };
    world.set("mac/home/settings.json", JSON.stringify({ machine }));
    const { settings, summary } = await world.made({});
    expect(settings.dependencies).toMatchObject({ version: "1.5.0" });
    expect(summary).toContain("Bun 1.5.0（Mac と同じ版）");
    const [file] = readdirSync(world.at("mac/home/repos"));
    expect(readFileSync(world.at("mac/home/repos", file!), "utf8")).not.toContain("1.5.0");
    world.program(world.at("own/bun"), "no version");
    expect(await world.refused({})).toContain("この Mac の版も決まりません");
  });

  test("are not another version than the one that was asked for", async ({ world }) => {
    world.packages();
    const none = await world.refused({ bun: "1.5.1" });
    expect(none).toContain("Bun 1.5.1 がありません（あるのは 1.4.4・1.5.0）");
    const path = ["/usr/bin", "/bin"];
    const mounts = [world.at("own")];
    const node = world.program(world.at("own/node"), "24.0.0");
    const old = await world.refused({
      bun: "1.5.0",
      toolchain: { commands: { node }, path, mounts },
    });
    expect(old).toContain(`Mac の設定の toolchain は 24.0.0、クラウドの機械は ${NODE} です`);
    expect(old).toContain("toolchain を外してください");
    const bun = world.bun("own/bun", "1.4.4");
    const two = await world.refused({
      bun: "1.5.0",
      toolchain: { commands: { bun }, path, mounts },
    });
    expect(two).toContain("検査の Bun は 1.4.4");
    expect(two).toContain("依存を入れる Bun は 1.5.0");
  });

  test("are none where the machine has no place of them, or package.json names a range", async ({
    world,
  }) => {
    world.packages({ packageManager: "bun@^1.5.0" });
    expect(await world.refused({})).toContain("^1.5.0");
    writeFileSync(world.at("opt/file"), "");
    const none = { commands: {}, path: REST };
    expect((await across(world, none, world.at("opt/none"))).why).toContain("（あるのは なし）");
    expect((await across(world, none, world.at("opt/file"))).why).toContain("の Bun の置き場");
  });

  test("are the ones of the owner's table, and no other: an empty one has none", async ({
    world,
  }) => {
    world.packages();
    const bare = await world.refused({ bun: "1.5.0", toolchain: { commands: {}, path: REST } });
    expect(bare).toContain("node というコマンドは使えません");
    expect((await across(world, { commands: {}, path: REST })).toolchain?.commands).toEqual({});
    const bun = world.bun("own/bin/bun", "1.5.0");
    const only = await across(world, { commands: { bun }, path: REST, mounts: [dirname(bun)] });
    expect(only.toolchain?.commands).toEqual({ bun: world.at("opt/bun-1.5.0/bin/bun") });
  });

  test("are found by name there where they are here", async ({ world }) => {
    const node = world.program(world.at("node/bin/node"), NODE);
    const bun = world.bun("own/bin/bun", "1.5.0");
    const mounts = [dirname(dirname(node)), dirname(bun)];
    const both = { commands: { node, bun }, mounts };
    const there = [
      process.platform === "darwin" ? dirname(process.execPath) : "/opt/fck/node/bin",
      world.at("opt/bun-1.5.0/bin"),
    ];
    const all = await across(world, { ...both, path: [dirname(node), dirname(bun), ...REST] });
    expect(all.toolchain?.path).toEqual([...there, ...REST]);
    expect((await across(world, { ...both, path: REST })).toolchain?.path).toEqual(REST);

    // Beside the node that is named, but not named itself; and then of another version.
    world.bun("node/bin/bun", "1.4.4");
    const beside = { path: [dirname(node), ...REST], mounts: [dirname(dirname(node))] };
    expect((await across(world, { commands: { node }, ...beside })).why).toContain(
      "commands にもその名前で書いてください",
    );
    expect((await across(world, { ...both, path: beside.path })).why).toContain(
      "版が 1.4.4 で、commands の 1.5.0 と違います",
    );
  });

  test("have the bun that installs where the box here has it: its folder is mounted unasked", async ({
    world,
  }) => {
    world.packages();
    const bun = world.bun("own/bin/bun", "1.5.0");
    world.set("mac/home/settings.json", JSON.stringify({ machine: { bun } }));
    const toolchain = {
      commands: { node: realpathSync(process.execPath), bun },
      path: [dirname(bun), ...REST],
    };
    const { settings } = await world.made({ bun: "1.5.0", toolchain });
    expect(settings.toolchain?.path).toEqual([world.at("opt/bun-1.5.0/bin"), ...REST]);
    // By a bun that this Mac has not, nothing is installed here: nor is its folder mounted.
    world.bun("own/bin/bun", "1.4.4");
    expect(await world.refused({ bun: "1.5.0", toolchain })).toContain("検査の箱でも動かせない");
  });

  test("are none that no box here could start", async ({ world }) => {
    world.packages();
    const bun = world.bun("own/bin/bun", "1.5.0");
    const link = join(dirname(bun), "linked");
    symlinkSync(bun, link);
    const no = async (at: string, mounts: ReadonlyArray<string>) => {
      const toolchain = { commands: { bun: at }, path: REST, mounts };
      const why = await world.refused({ bun: "1.5.0", toolchain });
      expect(why).toContain(at);
      expect(why).toContain("この Mac の検査の箱でも動かせない場所です");
    };
    await no(link, [dirname(bun)]);
    await no(bun, []);
    await no(bun, [bun]);
  });

  test("have the version that a node says in an empty folder", async ({ world }) => {
    const node = world.program(world.at("own/node"), "");
    // As a shim that goes by the folder it is started in.
    writeFileSync(node, `#!/bin/sh\n[ -z "$(ls -A)" ] && echo ${NODE} || echo 1.0.0\n`);
    const { why, toolchain } = await across(world, {
      commands: { node },
      path: REST,
      mounts: [dirname(node)],
    });
    expect(why).toBe("");
    expect(toolchain?.commands).toHaveProperty("node");
  });

  test("of the settings go over by name and version, and not with anything more", async ({
    world,
  }) => {
    world.packages();
    const bun = world.bun("own/bun", "1.5.0");
    // The bun that installs as well: a box here has its folder, where the file alone is no mount.
    world.set("mac/home/settings.json", JSON.stringify({ machine: { bun } }));
    const node = world.program(world.at("node/bin/node"), NODE);
    const shims = macGitShimDir(world.at("mac/home"));
    mkdirSync(shims, { recursive: true });
    const toolchain = {
      commands: { node, bun },
      path: [shims, dirname(node), "/Library/Developer/CommandLineTools/usr/bin", "/usr/bin"],
      mounts: [dirname(dirname(node)), "/Library/Developer/CommandLineTools/usr", shims, bun],
    };
    const fixes = [{ id: "fmt", label: "整形", run: ["bun", "./fmt.ts"] }];
    const { settings } = await world.made({ bun: "1.5.0", toolchain, fixes });
    expect(settings.toolchain?.commands).toEqual({
      // The driver's own node, by the driver's name for it, or no check can use it.
      node: process.platform === "darwin" ? process.execPath : "/opt/fck/node/bin/node",
      bun: world.at("opt/bun-1.5.0/bin/bun"),
    });
    expect(JSON.stringify(settings)).not.toContain(world.at("own"));
    expect(settings.fixes).toEqual(fixes);

    const commands = { ...toolchain.commands, deno: world.at("own/deno") };
    const more = await world.refused({ bun: "1.5.0", toolchain: { ...toolchain, commands } });
    expect(more).toContain("deno");
    const place = world.at("own/lib");
    for (const own of [
      { ...toolchain, path: [...toolchain.path, place] },
      { ...toolchain, mounts: [...toolchain.mounts, place] },
    ])
      expect(await world.refused({ bun: "1.5.0", toolchain: own })).toContain(place);
    const inRepo = world.program(join(world.at("repo"), "node"), NODE);
    const its = { commands: { node: inRepo }, path: ["/usr/bin"], mounts: [dirname(inRepo)] };
    expect(await world.refused({ bun: "1.5.0", toolchain: its })).toContain("リポの中");
  });

  test("run after the packages what the settings say, unless it is of this Mac", async ({
    world,
  }) => {
    world.packages();
    const afterInstall = [["bun", "./overlay.ts"]];
    const { settings } = await world.made({ bun: "1.5.0", afterInstall });
    expect(settings.dependencies).toMatchObject({ version: "1.5.0", afterInstall });
    const own = "/opt/homebrew/bin/x.ts";
    expect(await world.refused({ bun: "1.5.0", afterInstall: [["bun", own]] })).toContain(own);
    // A machine set up before there was any knows no such setting.
    const none = await world.made({ bun: "1.5.0", afterInstall: [] });
    expect(none.settings).not.toHaveProperty("afterInstall");
  });

  test("are told of with the commit that goes over, and how old it is", async ({ world }) => {
    world.git("checkout", "-q", "--", ".");
    await world.tests([{ id: "ok", command: ["node", "-e", "0"] }]);
    const line = async () => {
      const ended = await world.cloud("plan", "--json", "--request", world.request());
      expect(ended, ended.err).toMatchObject({ code: 0 });
      return (JSON.parse(ended.out) as { readonly summary: string }).summary.split("\n")[0];
    };
    expect(await line()).toMatch(
      /^送るコミット: [0-9a-f]{12}（\d{4}-\d\d-\d\d「two」）。origin の/,
    );
    const tree = world.git("rev-parse", "HEAD^{tree}");
    const newer = world.git("commit-tree", tree, "-p", "HEAD", "-m", "three");
    world.git("update-ref", "refs/remotes/origin/trunk", newer);
    world.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    expect(await line()).toContain("origin/trunk より 1 コミット古い版です");
    world.git("symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
    world.git("update-ref", "refs/remotes/origin/main", "HEAD");
    const guessed = await line();
    expect(guessed).toContain("origin/main の最新を含みます");
    expect(guessed).toContain("既定ブランチは分からないので、origin/main と比べました");
    expect(guessed).not.toMatch(/古い版/);
  });

  test("are told of with no more than is known of the commit", async ({ world }) => {
    const root = world.at("repo");
    const line = (sha: string, at = root) => Effect.runPromise(commitLine(at, sha));
    const tree = world.git("rev-parse", "HEAD^{tree}");
    const titled = (title: string) =>
      world.git("commit-tree", tree, "-p", "HEAD", "-m", title).trim();
    expect(await line(titled("a\u001b[2J\u202eb"))).not.toMatch(/\p{Cc}|\p{Bidi_Control}/u);
    expect(await line(titled("😀".repeat(101)))).toContain(`「${"😀".repeat(100)}…」`);

    const newer = titled("three");
    world.git("update-ref", "refs/heads/trunk", newer);
    world.git("checkout", "-q", "--detach", "HEAD");
    world.git("update-ref", "refs/remotes/origin/main", newer);
    expect(await line(world.git("rev-parse", "HEAD").trim())).toContain("1 コミット古い版です");
    const shallow = world.at("shallow");
    const options = ["--depth=1", "--no-single-branch"];
    execFileSync("git", ["clone", "-q", ...options, `file://${realpathSync(root)}`, shallow]);
    const git = (...args: ReadonlyArray<string>) =>
      execFileSync("git", ["-C", shallow, ...args], { encoding: "utf8" }).trim();
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    const old = git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit-tree",
      "HEAD^{tree}",
      "-m",
      "apart",
    );
    expect(await line(old, shallow)).toContain("何コミット古いかは分かりません");
    expect(await line(git("rev-parse", "origin/trunk"), shallow)).toContain("最新を含みます");
  });
});
