import { NodeServices } from "@effect/platform-node";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeInTree } from "../../src/replay/trees.ts";
import { EMPTY_TREE, TreeStore, treeStoreLayer } from "../../src/tree/store.ts";

/* A case's tree from its bundle into this factory's trees.git (M4-4c-3): the tree named, or none. */

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fck-take-in-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const git = (gitDir: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", [`--git-dir=${gitDir}`, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();

/** A store holding one tree with `a.txt`, and that tree. */
const storeWith = async (name: string, content?: string) => {
  const gitDir = join(dir, name);
  const src = join(dir, `${name}-src`);
  mkdirSync(src);
  if (content !== undefined) writeFileSync(join(src, "a.txt"), content);
  const tree = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(TreeStore, (store) => store.snapshot(src, EMPTY_TREE)).pipe(
        Effect.provide(treeStoreLayer({ gitDir, scratch: join(dir, `${name}-s`) })),
      ),
    ),
  );
  return { gitDir, tree };
};

const REF = "refs/fcktory/captures/case-1/base";
const bundleOf = (gitDir: string, tree: string) => {
  git(gitDir, "update-ref", REF, git(gitDir, "commit-tree", tree, "-m", "base"));
  const file = join(dir, "trees.bundle");
  git(gitDir, "bundle", "create", file, REF);
  // What was checked is what is taken in, whatever the file is by then.
  const bytes = readFileSync(file);
  writeFileSync(file, "another");
  return bytes;
};

const take = (options: Parameters<typeof takeInTree>[0]) =>
  Effect.runPromise(Effect.result(takeInTree(options).pipe(Effect.provide(NodeServices.layer))));
const DIGEST = "a".repeat(64);

describe("taking a case's tree in", () => {
  it("brings it from the bundle, held by a ref so that it stays", async () => {
    const from = await storeWith("from.git", "hello\n");
    const to = await storeWith("to.git");
    const bytes = bundleOf(from.gitDir, from.tree);
    const options = {
      treesDir: to.gitDir,
      treeSha: from.tree,
      caseDigest: DIGEST,
      name: "base",
      bundle: { bytes, ref: REF },
    };
    expect(Result.isSuccess(await take(options))).toBe(true);
    expect(git(to.gitDir, "cat-file", "-p", `${from.tree}:a.txt`)).toBe("hello");
    expect(git(to.gitDir, "rev-parse", `refs/fcktory/replays/${DIGEST}/base^{tree}`)).toBe(
      from.tree,
    );
    // Once more, as after a restart.
    expect(Result.isSuccess(await take(options))).toBe(true);
  });

  it("refuses a bundle whose tree is not the one the case names, and keeps no ref", async () => {
    const from = await storeWith("from.git", "hello\n");
    const to = await storeWith("to.git");
    const out = await take({
      treesDir: to.gitDir,
      treeSha: "b".repeat(40),
      caseDigest: DIGEST,
      name: "base",
      bundle: { bytes: bundleOf(from.gitDir, from.tree), ref: REF },
    });
    expect(Result.isFailure(out)).toBe(true);
    expect(git(to.gitDir, "for-each-ref", "refs/fcktory/replays")).toBe("");
  });

  it("refuses a tree git finds unsound, such as one that writes into .git", async () => {
    const from = await storeWith("from.git", "hello\n");
    const to = await storeWith("to.git");
    const blob = git(from.gitDir, "rev-parse", `${from.tree}:a.txt`);
    const raw = join(dir, "tree");
    const entry = (mode: string, name: string, sha: string) =>
      Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(sha, "hex")]);
    writeFileSync(raw, entry("100644", "config", blob));
    const inner = git(from.gitDir, "hash-object", "-t", "tree", "-w", "--literally", raw);
    writeFileSync(raw, entry("40000", ".git", inner));
    const bad = git(from.gitDir, "hash-object", "-t", "tree", "-w", "--literally", raw);
    const out = await take({
      treesDir: to.gitDir,
      treeSha: bad,
      caseDigest: DIGEST,
      name: "base",
      bundle: { bytes: bundleOf(from.gitDir, bad), ref: REF },
    });
    expect(Result.isFailure(out)).toBe(true);
  });

  it("needs no bundle for a tree that is here, and says so when it is nowhere", async () => {
    const here = await storeWith("to.git", "here\n");
    const options = { treesDir: here.gitDir, caseDigest: DIGEST, name: "base" };
    expect(Result.isSuccess(await take({ ...options, treeSha: here.tree }))).toBe(true);
    // Held all the same: whatever held it until now may go.
    git(here.gitDir, "gc", "--quiet", "--prune=now");
    expect(git(here.gitDir, "cat-file", "-t", here.tree)).toBe("tree");
    expect(git(here.gitDir, "rev-parse", `refs/fcktory/replays/${DIGEST}/base^{tree}`)).toBe(
      here.tree,
    );
    expect(Result.isSuccess(await take({ ...options, treeSha: here.tree }))).toBe(true);
    expect(Result.isFailure(await take({ ...options, treeSha: "c".repeat(40) }))).toBe(true);
    // What is here by that name must be a tree.
    const blob = git(here.gitDir, "rev-parse", `${here.tree}:a.txt`);
    expect(Result.isFailure(await take({ ...options, treeSha: blob }))).toBe(true);
  });

  it("leaves neither a ref nor a copy of the bundle behind when it cannot", async () => {
    const from = await storeWith("from.git", "hello\n");
    const to = await storeWith("to.git");
    const blob = git(from.gitDir, "rev-parse", `${from.tree}:a.txt`);
    git(from.gitDir, "update-ref", REF, blob);
    const file = join(dir, "blob.bundle");
    git(from.gitDir, "bundle", "create", file, REF);
    const copies = () => readdirSync(tmpdir()).filter((name) => name.startsWith("fck-bundle-"));
    const before = copies();
    const out = await take({
      treesDir: to.gitDir,
      treeSha: "b".repeat(40),
      caseDigest: DIGEST,
      name: "base",
      bundle: { bytes: readFileSync(file), ref: REF },
    });
    expect(Result.isFailure(out)).toBe(true);
    expect(git(to.gitDir, "for-each-ref", "refs/fcktory/replays")).toBe("");
    expect(copies()).toEqual(before);
  });
});
