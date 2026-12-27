import { describe, expect, it } from "vitest";
import { Effect, Result } from "effect";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureDoBase } from "../../src/do/base.ts";
import {
  buildDeliveryCommitMessage,
  deliverDoBranch,
  type DoDeliveryResult,
} from "../../src/do/deliver.ts";
import { TreeStore, treeStoreLayer } from "../../src/tree/store.ts";

const withTempDir = async <A>(fn: (dir: string) => Promise<A> | A): Promise<A> => {
  const realTmp = realpathSync.native(tmpdir());
  const dir = realpathSync.native(mkdtempSync(join(realTmp, "fck-deliver-")));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const git = (cwd: string, args: ReadonlyArray<string>): string =>
  execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      HOME: "/nonexistent",
    },
  });

const initRepo = (dir: string, withAuthor = true) => {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  if (withAuthor) {
    git(dir, ["config", "user.name", "Repo Owner"]);
    git(dir, ["config", "user.email", "owner@repo.example"]);
  }
  writeFileSync(join(dir, "README.md"), "# demo\n");
  writeFileSync(join(dir, "keep.txt"), "unchanged\n");
  git(dir, ["add", "."]);
  execFileSync("git", ["commit", "-q", "-m", "initial"], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      HOME: "/nonexistent",
      GIT_AUTHOR_NAME: "Init",
      GIT_AUTHOR_EMAIL: "init@example.com",
      GIT_COMMITTER_NAME: "Init",
      GIT_COMMITTER_EMAIL: "init@example.com",
    },
  });
};

const makeModifiedTree = async (
  treesDir: string,
  scratchDir: string,
  baseTreeSha: string,
  edit: (workDir: string) => void,
): Promise<string> => {
  const workDir = join(scratchDir, `work-${Math.random().toString(16).slice(2)}`);
  return await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* TreeStore;
      yield* store.materialize(baseTreeSha, workDir);
      edit(workDir);
      return yield* store.snapshot(workDir, baseTreeSha);
    }).pipe(Effect.provide(treeStoreLayer({ gitDir: treesDir, scratch: scratchDir }))),
  );
};

describe("unit 5: buildDeliveryCommitMessage", () => {
  it("keeps only sanitized subject and fcktory-run trailer without implementer summary body", () => {
    const longLine = "あ".repeat(90);
    const msg = buildDeliveryCommitMessage(`${longLine}\r\n詳細\u202e行\x00`, "run-abc-1");
    const lines = msg.split("\n");
    expect(Array.from(lines[0]!).length).toBeLessThanOrEqual(73);
    expect(lines[0]).toContain("…");
    expect(msg).not.toContain("\u202e");
    expect(msg).not.toContain("\x00");
    expect(msg).not.toContain("詳細");
    expect(lines).toEqual([lines[0], "", "fcktory-run: run-abc-1", ""]);
  });
});

describe("unit 5: deliverDoBranch (real git repos)", () => {
  it("creates branch with exact tree & parent, preserves worktree/index/HEAD/config, skips hooks, and is idempotent", async () => {
    await withTempDir(async (root) => {
      const repo = join(root, "repo");
      const treesDir = join(root, "trees.git");
      const scratchDir = join(root, "scratch");
      mkdirSync(scratchDir, { recursive: true });
      initRepo(repo, true);

      // Install a hook that would write a marker if ever executed.
      const hookMarker = join(root, "hook-ran");
      const hooksDir = join(repo, ".git", "hooks");
      mkdirSync(hooksDir, { recursive: true });
      for (const name of ["pre-commit", "post-commit", "reference-transaction", "post-checkout"]) {
        const p = join(hooksDir, name);
        writeFileSync(p, `#!/bin/sh\necho ran > "${hookMarker}"\nexit 1\n`, { mode: 0o755 });
      }
      // Enable commit.gpgsign=true in repo config to verify signing is never invoked.
      git(repo, ["config", "commit.gpgsign", "true"]);

      const captured = await Effect.runPromise(
        captureDoBase({
          worktreeRoot: repo,
          treesDir,
          pinRef: "refs/fcktory/plans/p-1/base",
        }),
      );

      // Dirty worktree and staged index before delivery.
      writeFileSync(join(repo, "dirty.txt"), "untracked\n");
      writeFileSync(join(repo, "README.md"), "# dirty staged\n");
      git(repo, ["add", "README.md"]);
      writeFileSync(join(repo, "README.md"), "# dirty unstaged\n");

      const headBefore = git(repo, ["rev-parse", "HEAD"]).trim();
      const symBefore = git(repo, ["symbolic-ref", "HEAD"]).trim();
      const statusBefore = git(repo, ["status", "--porcelain=v1"]);
      const configBefore = readFileSync(join(repo, ".git", "config"), "utf8");
      const indexBefore = readFileSync(join(repo, ".git", "index"));

      const nextTree = await makeModifiedTree(treesDir, scratchDir, captured.baseTreeSha, (w) => {
        writeFileSync(join(w, "feature.txt"), "new feature\n");
      });

      // Pollute process.env with GIT_* to verify deliver ignores inherited GIT_* variables.
      const prevGitDir = process.env.GIT_DIR;
      const prevAuthor = process.env.GIT_AUTHOR_NAME;
      process.env.GIT_DIR = "/nonexistent/bogus.git";
      process.env.GIT_AUTHOR_NAME = "Polluted";
      let first: DoDeliveryResult;
      let second: DoDeliveryResult;
      try {
        first = await Effect.runPromise(
          deliverDoBranch({
            worktreeRoot: repo,
            treesDir,
            runId: "run-p-1",
            baseCommitSha: captured.baseCommitSha,
            baseTreeSha: captured.baseTreeSha,
            treeSha: nextTree,
            endedAtMs: 1_766_700_000_000,
            summary: "ボタンを青に変更\n\nCSS を更新しました。",
          }),
        );
        second = await Effect.runPromise(
          deliverDoBranch({
            worktreeRoot: repo,
            treesDir,
            runId: "run-p-1",
            baseCommitSha: captured.baseCommitSha,
            baseTreeSha: captured.baseTreeSha,
            treeSha: nextTree,
            endedAtMs: 1_766_700_000_000,
            summary: "ボタンを青に変更\n\nCSS を更新しました。",
          }),
        );
      } finally {
        if (prevGitDir === undefined) delete process.env.GIT_DIR;
        else process.env.GIT_DIR = prevGitDir;
        if (prevAuthor === undefined) delete process.env.GIT_AUTHOR_NAME;
        else process.env.GIT_AUTHOR_NAME = prevAuthor;
      }

      expect(first.status).toBe("created");
      expect(second.status).toBe("existing");
      expect(second.commitSha).toBe(first.commitSha);
      expect(first.branch).toBe("fcktory/run-p-1");
      expect(git(repo, ["rev-parse", "refs/heads/fcktory/run-p-1^{tree}"]).trim()).toBe(nextTree);
      expect(git(repo, ["rev-parse", "refs/heads/fcktory/run-p-1^"]).trim()).toBe(
        captured.baseCommitSha,
      );

      // Author/committer from repo config, deterministic timestamp, unsigned, proper message.
      const rawCommit = git(repo, ["cat-file", "-p", first.commitSha]);
      expect(rawCommit).toContain("author Repo Owner <owner@repo.example> 1766700000 +0000");
      expect(rawCommit).toContain("committer Repo Owner <owner@repo.example> 1766700000 +0000");
      expect(rawCommit).not.toContain("gpgsig");
      expect(rawCommit).toContain("ボタンを青に変更");
      expect(rawCommit).not.toContain("CSS を更新しました。");
      expect(rawCommit).toContain("fcktory-run: run-p-1");

      // Worktree, index, HEAD, config, hooks untouched.
      expect(existsSync(hookMarker)).toBe(false);
      expect(git(repo, ["rev-parse", "HEAD"]).trim()).toBe(headBefore);
      expect(git(repo, ["symbolic-ref", "HEAD"]).trim()).toBe(symBefore);
      expect(git(repo, ["status", "--porcelain=v1"])).toBe(statusBefore);
      expect(readFileSync(join(repo, ".git", "config"), "utf8")).toBe(configBefore);
      expect(readFileSync(join(repo, ".git", "index")).equals(indexBefore)).toBe(true);
    });
  });

  it("refuses ref collision when branch already points to a different commit", async () => {
    await withTempDir(async (root) => {
      const repo = join(root, "repo");
      const treesDir = join(root, "trees.git");
      const scratchDir = join(root, "scratch");
      mkdirSync(scratchDir, { recursive: true });
      initRepo(repo, false);

      const captured = await Effect.runPromise(
        captureDoBase({
          worktreeRoot: repo,
          treesDir,
          pinRef: "refs/fcktory/plans/p-col/base",
        }),
      );
      git(repo, ["branch", "fcktory/run-col", "HEAD"]);
      const nextTree = await makeModifiedTree(treesDir, scratchDir, captured.baseTreeSha, (w) => {
        writeFileSync(join(w, "x.txt"), "conflict\n");
      });

      const res = await Effect.runPromise(
        Effect.result(
          deliverDoBranch({
            worktreeRoot: repo,
            treesDir,
            runId: "run-col",
            baseCommitSha: captured.baseCommitSha,
            baseTreeSha: captured.baseTreeSha,
            treeSha: nextTree,
            endedAtMs: 1_766_700_000_000,
          }),
        ),
      );
      expect(Result.isFailure(res)).toBe(true);
    });
  });

  it("falls back to fcktory <fcktory@localhost>, works when main advanced, in linked worktree, and preserves mode/symlink/Japanese paths", async () => {
    await withTempDir(async (root) => {
      const repo = join(root, "repo");
      const linked = join(root, "linked");
      const treesDir = join(root, "trees.git");
      const scratchDir = join(root, "scratch");
      mkdirSync(scratchDir, { recursive: true });
      initRepo(repo, false);

      // Create linked worktree on a separate branch.
      git(repo, ["worktree", "add", "-q", "-b", "topic", linked]);

      const captured = await Effect.runPromise(
        captureDoBase({
          worktreeRoot: linked,
          treesDir,
          pinRef: "refs/fcktory/plans/p-link/base",
        }),
      );

      // Advance main ahead of baseCommitSha!
      writeFileSync(join(repo, "ahead.txt"), "main moved on\n");
      git(repo, ["add", "ahead.txt"]);
      execFileSync("git", ["commit", "-q", "-m", "advance main"], {
        cwd: repo,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          HOME: "/nonexistent",
          GIT_AUTHOR_NAME: "Other",
          GIT_AUTHOR_EMAIL: "other@example.com",
          GIT_COMMITTER_NAME: "Other",
          GIT_COMMITTER_EMAIL: "other@example.com",
        },
      });
      const mainAfterAdvance = git(repo, ["rev-parse", "main"]).trim();
      expect(mainAfterAdvance).not.toBe(captured.baseCommitSha);

      // Produce a tree with executable bit, symlink, and Japanese filename.
      const nextTree = await makeModifiedTree(treesDir, scratchDir, captured.baseTreeSha, (w) => {
        const script = join(w, "run.sh");
        writeFileSync(script, "#!/bin/sh\necho ok\n");
        chmodSync(script, 0o755);
        symlinkSync("README.md", join(w, "doc-link"));
        writeFileSync(join(w, "日本語ファイル.txt"), "こんにちは\n");
      });

      // Isolate from host ~/.gitconfig so fallback to fcktory is tested deterministically.
      const emptyGlobal = join(root, "empty-global.gitconfig");
      const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
      process.env.GIT_CONFIG_GLOBAL = emptyGlobal;
      let delivered: DoDeliveryResult;
      try {
        delivered = await Effect.runPromise(
          deliverDoBranch({
            worktreeRoot: linked,
            treesDir,
            runId: "run-link",
            baseCommitSha: captured.baseCommitSha,
            baseTreeSha: captured.baseTreeSha,
            treeSha: nextTree,
            endedAtMs: 1_766_700_123_000,
            summary: "実行スクリプトとリンクと日本語ファイルを追加",
          }),
        );
      } finally {
        if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
      }

      expect(delivered.status).toBe("created");
      expect(git(repo, ["rev-parse", "refs/heads/fcktory/run-link^"]).trim()).toBe(
        captured.baseCommitSha,
      );
      expect(git(repo, ["rev-parse", "main"]).trim()).toBe(mainAfterAdvance);

      const rawCommit = git(repo, ["cat-file", "-p", delivered.commitSha]);
      expect(rawCommit).toContain("author fcktory <fcktory@localhost> 1766700123 +0000");

      const ls = git(repo, ["-c", "core.quotePath=false", "ls-tree", "-r", "fcktory/run-link"]);
      expect(ls).toMatch(/^100755 blob [0-9a-f]{40}\trun\.sh$/m);
      expect(ls).toMatch(/^120000 blob [0-9a-f]{40}\tdoc-link$/m);
      expect(ls).toMatch(/^100644 blob [0-9a-f]{40}\t日本語ファイル\.txt$/m);
    });
  });

  it("falls back to owner's global git config (~/.gitconfig or GIT_CONFIG_GLOBAL) when repo config is unset", async () => {
    await withTempDir(async (root) => {
      const repo = join(root, "repo");
      const treesDir = join(root, "trees.git");
      const scratchDir = join(root, "scratch");
      const fakeHome = join(root, "fake-home");
      mkdirSync(scratchDir, { recursive: true });
      mkdirSync(fakeHome, { recursive: true });
      initRepo(repo, false);

      writeFileSync(
        join(fakeHome, ".gitconfig"),
        "[user]\n\tname = Global Owner\n\temail = global@example.test\n",
      );

      const captured = await Effect.runPromise(
        captureDoBase({
          worktreeRoot: repo,
          treesDir,
          pinRef: "refs/fcktory/plans/p-glob/base",
        }),
      );
      const nextTree = await makeModifiedTree(treesDir, scratchDir, captured.baseTreeSha, (w) => {
        writeFileSync(join(w, "g.txt"), "hello\n");
      });

      const prevHome = process.env.HOME;
      const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
      process.env.HOME = fakeHome;
      delete process.env.GIT_CONFIG_GLOBAL;
      try {
        const res = await Effect.runPromise(
          deliverDoBranch({
            worktreeRoot: repo,
            treesDir,
            runId: "run-glob",
            baseCommitSha: captured.baseCommitSha,
            baseTreeSha: captured.baseTreeSha,
            treeSha: nextTree,
            endedAtMs: 1_766_700_200_000,
            summary: "global author test",
          }),
        );
        const rawCommit = git(repo, ["cat-file", "-p", res.commitSha]);
        expect(rawCommit).toContain("author Global Owner <global@example.test> 1766700200 +0000");

        // Local repo config takes precedence over global config.
        git(repo, ["config", "user.name", "Local Only"]);
        const resLocal = await Effect.runPromise(
          deliverDoBranch({
            worktreeRoot: repo,
            treesDir,
            runId: "run-local-mix",
            baseCommitSha: captured.baseCommitSha,
            baseTreeSha: captured.baseTreeSha,
            treeSha: nextTree,
            endedAtMs: 1_766_700_201_000,
            summary: "mixed author test",
          }),
        );
        const rawLocal = git(repo, ["cat-file", "-p", resLocal.commitSha]);
        expect(rawLocal).toContain("author Local Only <global@example.test> 1766700201 +0000");
      } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
      }
    });
  });
});
