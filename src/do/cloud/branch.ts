import { spawn } from "node:child_process";
import { createReadStream, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import type { CliError } from "effect/cli";
import { messageOf, refuse } from "../../spec/spec-parts.ts";
import { assessTreeRisk } from "../../gate/desk.ts";
import { inline, oneLine } from "../../surface/name.ts";
import { nestedGitEntries } from "../../tree/git-args.ts";
import { TreeDiff, treeStoreLayer } from "../../tree/store.ts";
import { foldName } from "../../tools/deps/names.ts";
import { execGit, TARGET_GIT_ENV, targetGitArgs } from "../base.ts";
import { deliverDoBranch } from "../deliver.ts";
import { packOf, RESULT_REF, takePack } from "./pack.ts";

/*
 * The branch of a run on the cloud machine, made on the Mac (docs/design/cloud-vm.md §2-2). The
 * bundle is looked at in a repository of its own, which has the commit that the Mac sent and nothing
 * else; only files that pass go into the owner's, in a commit that is made here.
 */

/** As much as a run's whole tree may have, folders counted too (SNAPSHOT_LIMITS of src/tree/store.ts). */
const MAX_RESULT_BYTES = 2 ** 30;
const MAX_RESULT_ENTRIES = 100_000;
/** As a disk takes them: a name on Linux, where it was made, and a path on a Mac, less its end. */
const MAX_NAME_BYTES = 255;
const MAX_PATH_BYTES = 1_023;
/** What git says of an entry before its path is no longer than this. */
const MAX_HEAD_CHARS = 100;
const CHECK_MS = 600_000;
const BASE_REF = "refs/fcktory/base";
const KINDS: ReadonlySet<string> = new Set(["100644", "100755", "120000", "040000"]);

const no = (why: string) => refuse(`クラウドの機械の成果を受け取りませんでした: ${why}`);

interface Entry {
  readonly mode: string;
  readonly path: string;
  readonly bytes: number;
}

/**
 * Looks at each file and folder of a tree, however often the tree names the same one, as git tells of
 * it. Once `wrong` says what is wrong nothing more is read: a few objects can come to any number.
 */
const eachEntry = (
  store: string,
  treeSha: string,
  wrong: (entry: Entry) => string | undefined,
): Effect.Effect<void, CliError.UserError> =>
  Effect.callback((resume) => {
    const args = targetGitArgs(store, ["ls-tree", "-r", "-t", "-l", "-z", treeSha]);
    const child = spawn("git", args, { env: TARGET_GIT_ENV, stdio: ["ignore", "pipe", "pipe"] });
    let [rest, said, over] = ["", "", false];
    const fail = (why: string) => {
      over = true;
      child.kill("SIGKILL");
      resume(Effect.fail(no(why)));
    };
    child.stderr
      .setEncoding("utf8")
      .on("data", (chunk: string) => (said = (said + chunk).slice(-2_000)));
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (over) return;
      const parts = (rest + chunk).split("\0");
      rest = parts.pop()!;
      for (const part of parts) {
        const tab = part.indexOf("\t");
        if (tab < 0) return fail("木の一覧を読めません");
        const [mode = "", , , bytes = ""] = part.slice(0, tab).split(/ +/);
        const why = wrong({
          mode,
          path: part.slice(tab + 1),
          bytes: bytes === "-" ? 0 : Number(bytes),
        });
        if (why !== undefined) return fail(why);
      }
      if (rest.length > MAX_HEAD_CHARS + MAX_PATH_BYTES) fail("長すぎる名前があります");
    });
    child.on("error", (error) => fail(messageOf(error)));
    child.on("close", (code) => {
      if (over) return;
      if (code !== 0) return fail(oneLine(said));
      if (rest !== "") return fail("木の一覧が途中で切れています");
      resume(Effect.void);
    });
    return Effect.sync(() => child.kill("SIGKILL"));
  });

const isTooLong = (path: string): boolean =>
  Buffer.byteLength(path) > MAX_PATH_BYTES ||
  path.split("/").some((name) => Buffer.byteLength(name) > MAX_NAME_BYTES);

/** Refuses what a run cannot have left, and two names that are one on a Mac, unless `base` has both. */
const checkEntries = (store: string, treeSha: string, baseTreeSha: string) =>
  Effect.gen(function* () {
    let [count, bytes] = [0, 0];
    const names = new Map<string, Array<string>>();
    yield* eachEntry(store, treeSha, ({ mode, path, bytes: size }) => {
      count += 1;
      bytes += size;
      if (count > MAX_RESULT_ENTRIES)
        return `ファイルとフォルダが ${MAX_RESULT_ENTRIES} 個を超えます`;
      if (!(bytes <= MAX_RESULT_BYTES)) return `広げると ${MAX_RESULT_BYTES} バイトを超えます`;
      if (isTooLong(path)) return `長すぎる名前があります: ${inline(path)}`;
      if (!KINDS.has(mode))
        return `普通のファイルでもリンクでもないものがあります: ${inline(path)}`;
      // Below a folder of its own, for a `.git` at the root to count too.
      if (nestedGitEntries([`tree/${path}`]).length > 0)
        return `.git と読める名前があります: ${inline(path)}`;
      const folded = foldName(path);
      const same = names.get(folded);
      if (same === undefined) names.set(folded, [path]);
      else same.push(path);
      return undefined;
    });
    const twins = new Set([...names.values()].filter((same) => same.length > 1).flat());
    if (twins.size === 0) return;
    yield* eachEntry(store, baseTreeSha, ({ path }) => {
      twins.delete(path);
      return undefined;
    });
    if (twins.size > 0)
      return yield* no(
        `Mac では同じ名前になるものが新しくできています: ${[...twins].slice(0, 20).map(inline).join(", ")}`,
      );
  });

/** What the bundle has, once it is what a run on `baseCommitSha` may have made. */
const looked = (options: {
  readonly dir: string;
  readonly bundle: string;
  readonly worktreeRoot: string;
  readonly baseCommitSha: string;
  /** The tree that the machine says the run ended with. */
  readonly treeSha: string;
  readonly protectedPaths: ReadonlyArray<string>;
  /** What the owner approved on this Mac, and the protected places that they were shown with it. */
  readonly approved?: { readonly treeSha: string; readonly touched: ReadonlyArray<string> };
}) =>
  Effect.gen(function* () {
    const { dir, bundle, baseCommitSha } = options;
    const store = join(dir, "looked.git");
    const git = (args: ReadonlyArray<string>) =>
      execGit(targetGitArgs(store, args), TARGET_GIT_ENV).pipe(
        Effect.mapBoth({
          onSuccess: ({ stdout }) => stdout.trimEnd(),
          onFailure: (error) => no(oneLine(error.message).slice(0, 2_000)),
        }),
      );
    yield* Effect.try({
      try: () => mkdirSync(store),
      catch: (error) => refuse(`一時の置き場: ${messageOf(error)}`, error),
    });
    yield* git(["init", "-q", "--bare", "--template=", "--object-format=sha1"]);
    const pack = join(dir, "base.pack");
    yield* packOf(options.worktreeRoot, baseCommitSha, pack);
    // The history begins there: what is before it is not looked for.
    yield* Effect.sync(() => writeFileSync(join(store, "shallow"), `${baseCommitSha}\n`));
    yield* takePack(store, createReadStream(pack));
    yield* git(["update-ref", BASE_REF, baseCommitSha]);

    const heads = yield* git(["bundle", "list-heads", bundle]);
    if (!new RegExp(`^[0-9a-f]{40} ${RESULT_REF}$`).test(heads))
      return yield* no(`参照が ${RESULT_REF} の 1 つだけではありません`);
    yield* git([
      "-c",
      "fetch.fsckObjects=true",
      "-c",
      "fetch.unpackLimit=1",
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      bundle,
      `${RESULT_REF}:${RESULT_REF}`,
    ]);
    const came = ["--not", BASE_REF];
    const commits = yield* git(["rev-list", "--parents", RESULT_REF, ...came]);
    const commit = commits.slice(0, 40);
    if (commits !== `${commit} ${baseCommitSha}`)
      return yield* no("送った基準コミットに付けたコミット 1 つではありません");

    const [treeSha = "", baseTreeSha = "", at = "", summary = ""] = [
      ...(yield* git(["rev-parse", `${commit}^{tree}`, `${BASE_REF}^{tree}`])).split("\n"),
      ...(yield* git(["log", "-1", "--format=%ct%n%s", commit])).split("\n"),
    ];
    if (treeSha !== options.treeSha)
      return yield* no("ファイルの木が、クラウドの機械の言うものと違います");
    if (!/^\d{1,12}$/.test(at)) return yield* no("コミットの日時が読めません");
    // Before anything is written out of the pack that it came in.
    yield* checkEntries(store, treeSha, baseTreeSha);
    if (options.protectedPaths.length > 0) {
      const { risk } = yield* Effect.gen(function* () {
        const diff = yield* TreeDiff;
        return yield* assessTreeRisk(diff, baseTreeSha, treeSha, options.protectedPaths);
      }).pipe(
        Effect.provide(treeStoreLayer({ gitDir: store, scratch: join(dir, "scratch") })),
        Effect.mapError((error) =>
          no(oneLine("reason" in error ? error.reason : error.message).slice(0, 2_000)),
        ),
      );
      // As on the Mac, the owner's word for this very tree is enough: of what they saw, and no more.
      const shown = new Set(options.approved?.treeSha === treeSha ? options.approved.touched : []);
      const unseen = risk.protectedHits.filter((path) => !shown.has(path));
      if (unseen.length > 0)
        return yield* no(
          `触ってはいけない場所（protectedPaths）に、承認していない変更があります: ${unseen.slice(0, 20).map(inline).join(", ")}`,
        );
    }
    return { store, treeSha, baseTreeSha, endedAtMs: Number(at) * 1_000, summary };
  }).pipe(
    Effect.timeoutOrElse({
      duration: CHECK_MS,
      orElse: () => Effect.fail(no(`${CHECK_MS / 60_000} 分で確かめ終わりませんでした`)),
    }),
  );

/** Makes the branch of `runId` in the owner's repository, or finds the same one there. */
export const branchFrom = (
  options: Parameters<typeof looked>[0] & { readonly runId: string },
): Effect.Effect<{ readonly branch: string; readonly commitSha: string }, CliError.UserError> =>
  Effect.gen(function* () {
    const { store, ...result } = yield* looked(options);
    const { worktreeRoot, runId, baseCommitSha } = options;
    return yield* deliverDoBranch({
      ...result,
      worktreeRoot,
      treesDir: store,
      runId,
      baseCommitSha,
    });
  });
