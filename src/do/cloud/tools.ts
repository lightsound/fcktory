import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import type { CliError } from "effect/cli";
import { boxToolchain, macNodeMounts } from "../../cli/runner-options.ts";
import { messageOf, refuse } from "../../spec/spec-parts.ts";
import { isWithin } from "../../sandbox/spec.ts";
import { inline, oneLine } from "../../surface/name.ts";
import { managerOf } from "../../tools/deps/manager.ts";
import { startedBy } from "../../tools/snapshot-runner.ts";
import { execGit, TARGET_GIT_ENV, targetGitArgs } from "../base.ts";
import { bunAt, bunsDir, findBun, isOf } from "../dependencies.ts";
import { CLT_USR, macGitShimDir, type ResolvedDoSettings } from "../settings.ts";
import { run } from "./child.ts";
import type { PlanOrder } from "./protocol.ts";

/*
 * The tools of a plan on the cloud machine (docs/design/cloud-vm.md §2-4): the Mac says which
 * version it uses of each, never where it is, and the machine uses that very version or none.
 */

type Tools = NonNullable<PlanOrder["tools"]>;

interface Here {
  readonly home: string;
  readonly repos: ReadonlyArray<string>;
  readonly settings: ResolvedDoSettings;
}

const git = (root: string, ...args: ReadonlyArray<string>) =>
  Effect.map(execGit(targetGitArgs(root, args), TARGET_GIT_ENV), ({ stdout }) => stdout);

const real = (path: string): string => {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
};

interface BunHere {
  readonly version: string;
  /** Where this Mac has it: none where it has another version, and could not install by it. */
  readonly bun?: string;
}

/** The bun that this Mac would install the dependencies of the commit with, if it does. */
export const bunHere = (
  { repos, settings }: Here,
  root: string,
  sha: string,
): Effect.Effect<BunHere | undefined, CliError.UserError> =>
  Effect.gen(function* () {
    const paths = (yield* git(root, "ls-tree", "-z", "--name-only", sha)).split("\0");
    const manifest = paths.includes("package.json")
      ? yield* git(root, "cat-file", "blob", `${sha}:package.json`)
      : undefined;
    const manager = managerOf(paths, manifest);
    if (manager.kind !== "bun") return undefined;
    const said = manager.version ?? settings.bun;
    // Where it is matters to the owner's own tools alone (toolsHere).
    if (said !== undefined && settings.toolchain === undefined) return { version: said };
    const configured = settings.machine?.bun;
    const found = yield* findBun({ wanted: said, configured, repos, platform: "mac" });
    if (!("why" in found)) return found;
    if (said === undefined)
      return yield* refuse(
        `このリポの Bun の版がどこにも書かれておらず、この Mac の版も決まりません: ${found.why}`,
      );
    return { version: said };
  }).pipe(
    Effect.mapError((error) =>
      "userMessage" in error
        ? error
        : refuse(`送るコミットの package.json を読めません: ${oneLine(error.message)}`),
    ),
  );

/** The version of a node, asked in an empty folder as a bun is: a shim picks one by where it is. */
const nodeVersion = (node: string): Effect.Effect<string, CliError.UserError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "fck-node-"))),
        (made) => Effect.sync(() => rmSync(made, { recursive: true, force: true })),
      );
      const env = { PATH: "/usr/bin:/bin" };
      return (yield* run(node, ["-p", "process.versions.node"], env, { cwd })).trim();
    }),
  );

const isProgram = (file: string): boolean => {
  try {
    const stat = statSync(file);
    return stat.isFile() && (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
};

const TOOLS = ["node", "bun"] as const;

/** What the settings' `toolchain` is here; what the machine could not have is refused by name. */
export const toolsHere = (
  { home, repos, settings: { toolchain } }: Here,
  installs: BunHere | undefined,
): Effect.Effect<Tools | undefined, CliError.UserError> =>
  Effect.gen(function* () {
    if (toolchain === undefined) return undefined;
    const { commands, path } = toolchain;
    // The driver's own node (mac/driver.ts), and what the runner of checks would mount here.
    const node = realpathSync(process.execPath);
    const { bun, version: installed } = installs ?? {};
    const boxes = boxToolchain({
      platform: "mac",
      node,
      toolchain,
      ...(bun === undefined ? {} : { dependencies: { bun, version: installed! } }),
    });
    const mounts = boxes.toolchain.mounts ?? [];
    const no = (what: string) =>
      refuse(`クラウドの機械では、設定の toolchain の ${what} を使えません`);
    const other = Object.keys(commands).filter((name) => name !== "node" && name !== "bun");
    if (other.length > 0)
      return yield* no(`${other.map(inline).join("・")}（使えるのは node と bun だけです）`);
    const programs = Object.values(commands).flatMap((at) => [at, real(at)]);
    // What fcktory itself would write there, and where the two are.
    const usual = new Set(
      [
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
        CLT_USR,
        `${CLT_USR}/bin`,
        macGitShimDir(home),
        ...programs.flatMap((at) => [at, dirname(at)]),
        ...(commands["node"] === undefined ? [] : macNodeMounts(real(commands["node"]))),
      ].map(real),
    );
    const more = [...path, ...(toolchain.mounts ?? [])].filter((at) => !usual.has(real(at)));
    if (more.length > 0) return yield* no(`場所 ${[...new Set(more)].map(inline).join("・")}`);
    const versionOf = (name: (typeof TOOLS)[number], at: string) =>
      Effect.gen(function* () {
        if (name === "node") {
          if (isOf(repos, at)) return yield* no(`node（リポの中にあります: ${inline(at)}）`);
          return yield* nodeVersion(at);
        }
        const found = yield* findBun({
          wanted: undefined,
          configured: at,
          repos,
          platform: "mac",
        });
        if ("why" in found) return yield* refuse(`設定の toolchain の bun: ${found.why}`);
        return found.version;
      });
    const seen = [...mounts, ...boxes.nodeMounts].map(real);
    const tools: { node?: string; bun?: string; byName: Array<(typeof TOOLS)[number]> } = {
      byName: [],
    };
    for (const name of TOOLS) {
      const at = commands[name];
      if (at !== undefined) {
        if (startedBy(at, node, mounts) === undefined)
          return yield* no(
            `${name}（${inline(at)}）。この Mac の検査の箱でも動かせない場所です。リンクでない実体の場所を書き、それがあるフォルダを mounts に入れてください`,
          );
        tools[name] = yield* versionOf(name, at);
      }
      const found = path
        .map((dir) => join(dir, name))
        .find((file) => isProgram(file) && seen.some((mount) => isWithin(real(file), mount)));
      if (found === undefined) continue;
      const version =
        at === undefined ? undefined : found === at ? tools[name] : yield* versionOf(name, found);
      if (version === undefined || version !== tools[name])
        return yield* no(
          `path にある ${name}（${inline(found)}）${at === undefined ? "。commands にもその名前で書いてください" : `。版が ${version} で、commands の ${tools[name]} と違います`}`,
        );
      tools.byName.push(name);
    }
    if (installed !== undefined && tools.bun !== undefined && tools.bun !== installed)
      return yield* refuse(
        `検査の Bun は ${tools.bun}（設定の toolchain）、依存を入れる Bun は ${installed} で、版が違います。クラウドの機械では、どちらも同じ版にしてください`,
      );
    return tools;
  });

/** Which commit goes over, and how old it is by what this repository knows of its origin. */
export const commitLine = (root: string, sha: string): Effect.Effect<string> =>
  Effect.gen(function* () {
    const [day, title] = (yield* git(root, "log", "-1", "--format=%cs%x00%s", sha)).split("\0");
    const letters = Array.from((title ?? "").trim());
    const short = `${oneLine(letters.slice(0, 100).join(""))}${letters.length > 100 ? "…" : ""}`;
    const name = `送るコミット: ${sha.slice(0, 12)}（${day}「${short}」）`;
    const refs = (yield* git(
      root,
      "for-each-ref",
      "--format=%(symref)%00%(refname)",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
      "refs/remotes/origin/master",
    ))
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => line.split("\0"));
    const known = refs.map(([to]) => to).find((to) => to !== "");
    const main = known ?? refs[0]?.[1];
    if (main === undefined)
      return `${name}。origin の記録がこの Mac に無いので、古いかは分かりません`;
    const behind = Number(yield* git(root, "rev-list", "--count", `${sha}..${main}`));
    const branch = oneLine(main.replace("refs/remotes/", ""));
    const by = `この Mac の記録で${known === undefined ? `。origin の既定ブランチは分からないので、${branch} と比べました` : ""}`;
    if (behind === 0) return `${name}。${branch} の最新を含みます（${by}）`;
    // Of a history that was cut off, neither the count nor what it has in common is known.
    if ((yield* git(root, "rev-parse", "--is-shallow-repository")).trim() !== "false")
      return `${name}。履歴が途中までしか無いので、${branch} より何コミット古いかは分かりません（${by}）`;
    return `${name}。${branch} より ${behind} コミット古い版です（${by}）`;
  }).pipe(
    Effect.catch(() =>
      Effect.succeed(`送るコミット: ${sha.slice(0, 12)}（日付と古さは読めませんでした）`),
    ),
  );

/** Linux boxes have this one node, by this name: not where it really is, as `execPath` has it. */
const nodeThere = () =>
  process.platform === "darwin" ? process.execPath : "/opt/fck/node/bin/node";

/** On the machine: its own places of the tools that were asked for, or why there are none. */
export const toolsThere = (
  order: Pick<PlanOrder, "settings" | "tools">,
  buns = bunsDir(),
): Effect.Effect<{ readonly toolchain?: ResolvedDoSettings["toolchain"] }, CliError.UserError> =>
  Effect.gen(function* () {
    const { settings, tools } = order;
    for (const version of [settings.bun, tools?.bun]) {
      if (version === undefined || existsSync(bunAt(version, buns))) continue;
      const has = yield* Effect.try({
        try: () => (existsSync(buns) ? readdirSync(buns) : []),
        catch: (error) =>
          refuse(`クラウドの機械の Bun の置き場 ${buns} を読めません: ${messageOf(error)}`),
      }).pipe(
        Effect.map((names) =>
          names.flatMap((name) =>
            name.startsWith("bun-") && existsSync(bunAt(name.slice(4), buns))
              ? [name.slice(4)]
              : [],
          ),
        ),
      );
      return yield* refuse(
        `クラウドの機械に Bun ${version} がありません（あるのは ${has.length === 0 ? "なし" : has.toSorted().join("・")}）。fcktory の scripts/lima/install-bun.sh の表に足して、機械の setup を動かす必要があります`,
      );
    }
    const node = process.versions.node;
    if (tools?.node !== undefined && tools.node !== node)
      return yield* refuse(
        `検査の node の版が違います。Mac の設定の toolchain は ${tools.node}、クラウドの機械は ${node} です。設定の toolchain の node を ${node} のものに変えるか、toolchain を外してください（外すと fcktory の node で動きます）`,
      );
    if (tools === undefined) return {};
    const at = nodeThere();
    const bun = tools.bun === undefined ? undefined : bunAt(tools.bun, buns);
    const places = { node: at, bun };
    // The table as it is there, an empty one too: without any, the checks would have a node.
    return {
      toolchain: {
        commands: {
          ...(tools.node === undefined ? {} : { node: at }),
          ...(bun === undefined ? {} : { bun }),
        },
        path: [
          ...tools.byName.flatMap((name) => {
            const place = places[name];
            return place === undefined ? [] : [dirname(place)];
          }),
          "/usr/bin",
          "/bin",
        ],
        mounts: [
          ...(process.platform === "darwin" ? macNodeMounts(at) : []),
          ...(bun === undefined ? [] : [dirname(bun)]),
        ],
      },
    };
  });
