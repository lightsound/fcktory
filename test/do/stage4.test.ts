import { describe, expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { captureDoBase } from "../../src/do/base.ts";
import {
  computeDoToolchainDigest,
  discoverInitialTests,
  extractPackageTestCandidates,
  saveRepoTests,
} from "../../src/do/find-tests.ts";
import { prepareDoStateDirs, resolveDoPaths } from "../../src/do/home.ts";
import { createPlanId, readDoPlan, saveDoPlan, specSha256Of } from "../../src/do/plan-store.ts";
import { decodeDoRequest, type DoRequest } from "../../src/do/request.ts";
import {
  applyMachineDefaults,
  decodeSettingsLayer,
  ensureMacGitShim,
  macGitShimDir,
  findClaudeOnPath,
  loadDoSettings,
  mergeDoSettings,
} from "../../src/do/settings.ts";
import { buildDoSpec, validateDoSpec } from "../../src/do/spec.ts";
import { buildDoSummary } from "../../src/do/summary.ts";
import { isRefRunId } from "../../src/engine/run-id.ts";
import { invokeCli } from "../support/invoke-cli.ts";
import { asMac } from "../support/as-mac.ts";

/** Short temp directory so macOS Unix socket paths (<home>/state/broker/...) stay <= 103 bytes. */
const makeShortTempDir = (prefix = "fd-"): string => {
  const realTmp = realpathSync.native(tmpdir());
  const base = Buffer.byteLength(realTmp, "utf8") <= 40 ? realTmp : "/tmp";
  return realpathSync.native(mkdtempSync(join(base, prefix)));
};

const withTempDir = async <A>(fn: (dir: string) => Promise<A> | A): Promise<A> => {
  const dir = makeShortTempDir();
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

const initGitRepo = (dir: string, extraArgs: ReadonlyArray<string> = []) => {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", ...extraArgs]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  writeFileSync(join(dir, "README.md"), "# test\n");
  writeFileSync(join(dir, "a.txt"), "hello\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "init"]);
};

const sha256File = (path: string): string =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

const SAMPLE_REQ: DoRequest = {
  request: "README の誤字を直してほしい",
  flow: "implement",
  flowReason: "コード変更を伴う実装のため",
  criteria: ["誤字が直っている", "テストが通る"],
  start: { ask: false, reason: "小規模な修正のため" },
};

asMac();

describe("unit 4: machine settings & defaults", () => {
  it("accepts machine in global settings only and refuses it in repo/override or with bad paths/reserve", () => {
    const ok = Effect.runSync(
      decodeSettingsLayer(
        "global",
        {
          machine: {
            claude: "/opt/claude/bin/claude",
            codexDir: "/opt/codex",
            codexHome: "/var/fck/codex-home",
            agyDir: "/opt/agy",
            agyHome: "/var/fck/agy-home",
            tokenFile: "/var/fck/token",
            reserve: 0.25,
          },
        },
        "global",
      ),
    );
    expect(ok.machine?.claude).toBe("/opt/claude/bin/claude");
    expect(ok.machine?.reserve).toBe(0.25);

    for (const [label, layer, raw] of [
      ["machine in repo", "repo", { machine: { reserve: 0.1 } }],
      ["machine in override", "override", { machine: { reserve: 0.1 } }],
      ["relative claude", "global", { machine: { claude: "./claude" } }],
      ["relative codexDir", "global", { machine: { codexDir: "codex" } }],
      ["relative tokenFile", "global", { machine: { tokenFile: "../token" } }],
      ["reserve < 0", "global", { machine: { reserve: -0.1 } }],
      ["reserve > 1", "global", { machine: { reserve: 1.1 } }],
      ["unknown machine key", "global", { machine: { bogus: "/x" } }],
    ] as const) {
      const res = Effect.runSync(Effect.result(decodeSettingsLayer(layer, raw, label)));
      expect(Result.isFailure(res), label).toBe(true);
    }
  });

  it("finds claude on PATH resolving symlinks and fills claude.mounts + macOS default toolchain", async () => {
    await withTempDir((base) => {
      const binDir = join(base, "bin");
      const realDir = join(base, "real");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(realDir, { recursive: true });
      const realClaude = join(realDir, "claude-real");
      writeFileSync(realClaude, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      symlinkSync(realClaude, join(binDir, "claude"));

      const found = findClaudeOnPath({ PATH: binDir });
      expect(found).toBe(realpathSync.native(realClaude));

      const merged = Effect.runSync(
        mergeDoSettings({ global: { claude: { maxTurns: 15 } } }),
      ).settings;
      const home = join(base, "home");

      const macWithGit = applyMachineDefaults(merged, {
        home,
        platform: "mac",
        nodePath: "/opt/node/26.15.1/bin/node",
        claudePath: found,
        hasCltGit: true,
      });
      expect(macWithGit.claude).toEqual({ maxTurns: 15, mounts: [{ host: found }] });
      expect(macWithGit.toolchain).toEqual({
        commands: { node: "/opt/node/26.15.1/bin/node" },
        path: [
          macGitShimDir(home),
          "/opt/node/26.15.1/bin",
          "/Library/Developer/CommandLineTools/usr/bin",
          "/usr/bin",
          "/bin",
        ],
        mounts: [
          "/opt/node/26.15.1",
          "/Library/Developer/CommandLineTools/usr",
          macGitShimDir(home),
        ],
      });

      // Without CLT git: git-less toolchain
      const macNoGit = applyMachineDefaults(merged, {
        home,
        platform: "mac",
        nodePath: "/opt/node/26.15.1/bin/node",
        claudePath: found,
        hasCltGit: false,
      });
      expect(macNoGit.toolchain).toEqual({
        commands: { node: "/opt/node/26.15.1/bin/node" },
        path: ["/opt/node/26.15.1/bin", "/usr/bin", "/bin"],
        mounts: ["/opt/node/26.15.1"],
      });

      // Explicit claude.mounts and toolchain are never overwritten
      const custom = Effect.runSync(
        mergeDoSettings({
          global: {
            claude: { mounts: [{ host: "/opt/custom-claude" }] },
            toolchain: {
              commands: { node: "/opt/custom/node" },
              path: ["/opt/custom"],
              mounts: ["/opt/custom"],
            },
          },
        }),
      ).settings;
      const kept = applyMachineDefaults(custom, {
        home,
        platform: "mac",
        nodePath: "/opt/node/26.15.1/bin/node",
        claudePath: found,
        hasCltGit: true,
      });
      expect(kept.claude?.mounts).toEqual([{ host: "/opt/custom-claude" }]);
      expect(kept.toolchain?.commands.node).toBe("/opt/custom/node");

      // Linux leaves toolchain undefined
      const linux = applyMachineDefaults(merged, {
        home,
        platform: "linux",
        nodePath: "/opt/fck/node/bin/node",
        claudePath: undefined,
        hasCltGit: false,
      });
      expect(linux.toolchain).toBeUndefined();

      // ensureMacGitShim creates a git of its own (0700) with exact wrapper content
      const shimPath = Effect.runSync(ensureMacGitShim(home));
      // Named by what it says, so that a check's proof is of the git it was run with.
      const named = createHash("sha256").update(readFileSync(shimPath)).digest("hex").slice(0, 12);
      expect(shimPath).toBe(join(home, "tools", `git-${named}`, "git"));
      expect(macWithGit.toolchain?.path[0]).toBe(dirname(shimPath));
      expect(macWithGit.toolchain?.mounts).toContain(dirname(shimPath));
      expect(readFileSync(shimPath, "utf8")).toBe(
        [
          "#!/bin/sh",
          "export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 XDG_CONFIG_HOME=/dev/null",
          'exec /Library/Developer/CommandLineTools/usr/bin/git "$@"',
          "",
        ].join("\n"),
      );
      expect(statSync(dirname(shimPath)).mode & 0o777).toBe(0o700);
      expect(statSync(shimPath).mode & 0o777).toBe(0o700);
    });
  });

  it("makes the git of the boxes anew where it is not the one its folder is named by", async () => {
    await withTempDir((home) => {
      const shimPath = Effect.runSync(ensureMacGitShim(home));
      const whole = readFileSync(shimPath, "utf8");
      const made = statSync(shimPath).ino;
      Effect.runSync(ensureMacGitShim(home));
      expect(statSync(shimPath).ino).toBe(made);
      const other = join(home, "other");
      writeFileSync(other, whole, { mode: 0o700 });
      for (const spoil of [
        () => writeFileSync(shimPath, ""),
        () => writeFileSync(shimPath, whole.replace("NOSYSTEM", "NOSYSTEN")),
        () => chmodSync(shimPath, 0o600),
        () => {
          rmSync(shimPath);
          symlinkSync(other, shimPath);
        },
      ]) {
        spoil();
        expect(Effect.runSync(ensureMacGitShim(home))).toBe(shimPath);
        expect(lstatSync(shimPath).isFile()).toBe(true);
        expect(statSync(shimPath).mode & 0o777).toBe(0o700);
        expect(readFileSync(shimPath, "utf8")).toBe(whole);
        expect(readdirSync(dirname(shimPath))).toEqual(["git"]);
      }
      // What cannot be put right is refused.
      rmSync(shimPath);
      mkdirSync(join(shimPath, "x"), { recursive: true });
      expect(Effect.runSyncExit(ensureMacGitShim(home))._tag).toBe("Failure");
    });
  });

  it("shows machine in `do settings` without writing to disk", async () => {
    await withTempDir((base) => {
      const home = join(base, "h");
      const repo = join(base, "r");
      mkdirSync(home, { recursive: true });
      initGitRepo(repo);
      writeFileSync(
        join(home, "settings.json"),
        JSON.stringify({ machine: { claude: "/opt/claude/bin/claude", reserve: 0.15 } }),
      );
      const prev = process.env.FCKTORY_HOME;
      process.env.FCKTORY_HOME = home;
      try {
        const res = Effect.runSync(invokeCli(["do", "settings", "--repo", repo]));
        expect(res.ok).toBe(true);
        expect(res.stdout).toContain("machine:");
        expect(res.stdout).toContain("/opt/claude/bin/claude");
        expect(existsSync(join(home, "tools"))).toBe(false);
        expect(existsSync(join(home, "state"))).toBe(false);
      } finally {
        if (prev === undefined) delete process.env.FCKTORY_HOME;
        else process.env.FCKTORY_HOME = prev;
      }
    });
  });
});

describe("unit 4: state dirs and macOS socket path limit", () => {
  it("refuses FCKTORY_HOME whose macOS socket path exceeds 103 UTF-8 bytes", async () => {
    await withTempDir((base) => {
      const longHome = join(base, "a".repeat(80));
      const res = Effect.runSync(
        Effect.result(prepareDoStateDirs({ home: longHome, platform: "mac" })),
      );
      expect(Result.isFailure(res)).toBe(true);
      if (Result.isFailure(res)) {
        expect(res.failure.userMessage).toContain("FCKTORY_HOME");
      }
      expect(existsSync(longHome)).toBe(false);
    });
  });

  it("creates state and plans directories with 0700 permissions", async () => {
    await withTempDir((base) => {
      const home = join(base, "h");
      const prepared = Effect.runSync(prepareDoStateDirs({ home, platform: "mac" }));
      expect(statSync(home).mode & 0o777).toBe(0o700);
      expect(statSync(prepared.state).mode & 0o777).toBe(0o700);
      expect(statSync(prepared.plans).mode & 0o777).toBe(0o700);
    });
  });
});

describe("unit 4: base commit import (src/do/base.ts)", () => {
  it("imports HEAD tree accurately without mixing uncommitted changes, leaves target repo untouched, and works for worktrees and subfolders", async () => {
    await withTempDir(async (base) => {
      const home = join(base, "h");
      const repo = join(base, "repo");
      const wt = join(base, "wt");
      initGitRepo(repo);
      const sub = join(repo, "sub", "dir");
      mkdirSync(sub, { recursive: true });
      writeFileSync(join(sub, "f.txt"), "committed\n");
      git(repo, ["add", "."]);
      git(repo, ["commit", "-q", "-m", "add sub"]);

      // Create linked worktree with its own commit
      git(repo, ["worktree", "add", "-q", "-b", "feat", wt]);
      writeFileSync(join(wt, "wt-only.txt"), "from wt\n");
      git(wt, ["add", "wt-only.txt"]);
      git(wt, ["commit", "-q", "-m", "wt commit"]);

      // Dirty the main repo: modified tracked, staged new, untracked file
      writeFileSync(join(repo, "a.txt"), "DIRTY UNSTAGED\n");
      writeFileSync(join(repo, "staged.txt"), "STAGED\n");
      git(repo, ["add", "staged.txt"]);
      writeFileSync(join(repo, "untracked.txt"), "UNTRACKED\n");

      const statusBefore = git(repo, ["status", "--porcelain=v1", "-uall"]);
      const indexHashBefore = sha256File(join(repo, ".git", "index"));
      const refsBefore = git(repo, ["for-each-ref"]);
      const configHashBefore = sha256File(join(repo, ".git", "config"));
      const expectedCommit = git(repo, ["rev-parse", "HEAD"]).trim();
      const expectedTree = git(repo, ["rev-parse", "HEAD^{tree}"]).trim();

      const prepared = Effect.runSync(prepareDoStateDirs({ home, platform: "mac" }));
      // Capture from a subfolder while polluting GIT_* env vars
      const prevGitDir = process.env.GIT_DIR;
      const prevWorkTree = process.env.GIT_WORK_TREE;
      process.env.GIT_DIR = join(wt, ".git");
      process.env.GIT_WORK_TREE = wt;
      let captured;
      try {
        captured = await Effect.runPromise(
          captureDoBase({
            worktreeRoot: sub,
            treesDir: prepared.dirs.trees,
            pinRef: "refs/fcktory/plans/p-test-1/base",
          }),
        );
      } finally {
        if (prevGitDir === undefined) delete process.env.GIT_DIR;
        else process.env.GIT_DIR = prevGitDir;
        if (prevWorkTree === undefined) delete process.env.GIT_WORK_TREE;
        else process.env.GIT_WORK_TREE = prevWorkTree;
      }

      expect(captured.baseCommitSha).toBe(expectedCommit);
      expect(captured.baseTreeSha).toBe(expectedTree);
      expect(captured.uncommitted.count).toBe(3);
      expect(captured.uncommitted.sample.length).toBeGreaterThan(0);

      // Imported tree in trees.git is pinned and has ONLY committed files
      const pinned = git(prepared.dirs.trees, [
        "--git-dir",
        prepared.dirs.trees,
        "rev-parse",
        "refs/fcktory/plans/p-test-1/base",
      ]).trim();
      expect(pinned).toBe(expectedTree);
      const lsImported = git(prepared.dirs.trees, [
        "--git-dir",
        prepared.dirs.trees,
        "ls-tree",
        "-r",
        "--name-only",
        captured.baseTreeSha,
      ]);
      expect(lsImported).toContain("a.txt");
      expect(lsImported).toContain("sub/dir/f.txt");
      expect(lsImported).not.toContain("staged.txt");
      expect(lsImported).not.toContain("untracked.txt");
      const importedA = git(prepared.dirs.trees, [
        "--git-dir",
        prepared.dirs.trees,
        "show",
        `${captured.baseTreeSha}:a.txt`,
      ]);
      expect(importedA).toBe("hello\n");

      // Target repo state is byte-for-byte identical before and after
      expect(git(repo, ["status", "--porcelain=v1", "-uall"])).toBe(statusBefore);
      expect(sha256File(join(repo, ".git", "index"))).toBe(indexHashBefore);
      expect(git(repo, ["for-each-ref"])).toBe(refsBefore);
      expect(sha256File(join(repo, ".git", "config"))).toBe(configHashBefore);

      // Capture from linked worktree gets wt's HEAD tree
      const wtCommit = git(wt, ["rev-parse", "HEAD"]).trim();
      const wtTree = git(wt, ["rev-parse", "HEAD^{tree}"]).trim();
      const wtCaptured = await Effect.runPromise(
        captureDoBase({
          worktreeRoot: wt,
          treesDir: prepared.dirs.trees,
          pinRef: "refs/fcktory/plans/p-test-wt/base",
        }),
      );
      expect(wtCaptured.baseCommitSha).toBe(wtCommit);
      expect(wtCaptured.baseTreeSha).toBe(wtTree);
      expect(wtCaptured.uncommitted.count).toBe(0);
    });
  });

  it("never executes repo hooks, fsmonitor, or clean filters configured in the target repo", async () => {
    await withTempDir(async (base) => {
      const home = join(base, "h");
      const repo = join(base, "repo");
      const marker = join(base, "PWNED");
      initGitRepo(repo);

      const evilScript = join(base, "evil.sh");
      writeFileSync(evilScript, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 0\n`, {
        mode: 0o755,
      });
      // Plant hooks, fsmonitor, and clean filter
      const hooksDir = join(repo, ".git", "hooks");
      mkdirSync(hooksDir, { recursive: true });
      for (const hook of ["pre-commit", "post-checkout", "fsmonitor-watchman"]) {
        writeFileSync(join(hooksDir, hook), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`, {
          mode: 0o755,
        });
      }
      git(repo, ["config", "core.fsmonitor", evilScript]);
      git(repo, ["config", "filter.evil.clean", evilScript]);
      writeFileSync(join(repo, ".gitattributes"), "*.txt filter=evil\n");
      writeFileSync(join(repo, "a.txt"), "trigger status filter\n");

      const prepared = Effect.runSync(prepareDoStateDirs({ home, platform: "mac" }));
      const captured = await Effect.runPromise(
        captureDoBase({
          worktreeRoot: repo,
          treesDir: prepared.dirs.trees,
          pinRef: "refs/fcktory/plans/p-safe/base",
        }),
      );
      expect(captured.baseCommitSha).toMatch(/^[0-9a-f]{40}$/);
      expect(existsSync(marker)).toBe(false);
    });
  });

  it("never executes clean/process filters referenced by .git/info/attributes", async () => {
    await withTempDir(async (base) => {
      const home = join(base, "h");
      const repo = join(base, "repo");
      const marker = join(base, "PWNED_INFO");
      initGitRepo(repo);

      const evilScript = join(base, "evil-info.sh");
      writeFileSync(evilScript, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\ncat\n`, {
        mode: 0o755,
      });
      git(repo, ["config", "filter.evil.info.clean", evilScript]);
      git(repo, ["config", "filter.evil.info.required", "true"]);
      git(repo, ["config", "filter.evilproc.process", evilScript]);
      git(repo, ["config", "filter.evilproc.required", "true"]);
      mkdirSync(join(repo, ".git", "info"), { recursive: true });
      writeFileSync(
        join(repo, ".git", "info", "attributes"),
        "*.txt filter=evil.info\n*.md filter=evilproc\n",
      );
      // Same byte length as committed blobs forces git status to hash via convert_to_git / filters.
      writeFileSync(join(repo, "a.txt"), "world\n");
      writeFileSync(join(repo, "README.md"), "# modi\n");

      const prepared = Effect.runSync(prepareDoStateDirs({ home, platform: "mac" }));
      const captured = await Effect.runPromise(
        captureDoBase({
          worktreeRoot: repo,
          treesDir: prepared.dirs.trees,
          pinRef: "refs/fcktory/plans/p-safe-info/base",
        }),
      );
      expect(captured.baseCommitSha).toMatch(/^[0-9a-f]{40}$/);
      expect(captured.uncommitted.count).toBeGreaterThanOrEqual(1);
      expect(existsSync(marker)).toBe(false);
    });
  });

  it("refuses non-git dir, repo with 0 commits, SHA-256 repo, submodule tree, and shallow clone with missing objects", async () => {
    await withTempDir(async (base) => {
      const home = join(base, "h");
      const prepared = Effect.runSync(prepareDoStateDirs({ home, platform: "mac" }));
      const tryCapture = (dir: string, id: string) =>
        Effect.runPromise(
          Effect.result(
            captureDoBase({
              worktreeRoot: dir,
              treesDir: prepared.dirs.trees,
              pinRef: `refs/fcktory/plans/${id}/base`,
            }),
          ),
        );

      // 1. Not a git repo
      const nonGit = join(base, "not-git");
      mkdirSync(nonGit);
      const r1 = await tryCapture(nonGit, "r1");
      expect(Result.isFailure(r1)).toBe(true);
      if (Result.isFailure(r1)) expect(r1.failure.userMessage).toMatch(/git/);

      // 2. Zero commits
      const emptyRepo = join(base, "empty-repo");
      mkdirSync(emptyRepo);
      git(emptyRepo, ["init", "-q"]);
      const r2 = await tryCapture(emptyRepo, "r2");
      expect(Result.isFailure(r2)).toBe(true);
      if (Result.isFailure(r2)) expect(r2.failure.userMessage).toMatch(/コミット/);

      // 3. SHA-256 repo
      const sha256Repo = join(base, "sha256-repo");
      initGitRepo(sha256Repo, ["--object-format=sha256"]);
      const r3 = await tryCapture(sha256Repo, "r3");
      expect(Result.isFailure(r3)).toBe(true);
      if (Result.isFailure(r3)) expect(r3.failure.userMessage).toMatch(/SHA-256/);

      // 4. Submodule (160000 gitlink) in HEAD tree
      const subParent = join(base, "sub-parent");
      initGitRepo(subParent);
      const dummySha = git(subParent, ["rev-parse", "HEAD"]).trim();
      git(subParent, ["update-index", "--add", "--cacheinfo", `160000,${dummySha},libs/sub`]);
      git(subParent, ["commit", "-q", "-m", "add gitlink"]);
      const r4 = await tryCapture(subParent, "r4");
      expect(Result.isFailure(r4)).toBe(true);
      if (Result.isFailure(r4)) expect(r4.failure.userMessage).toMatch(/submodule/);

      // 5. Shallow clone with missing object in HEAD tree
      const origin = join(base, "origin");
      initGitRepo(origin);
      writeFileSync(join(origin, "b.txt"), "second\n");
      git(origin, ["add", "b.txt"]);
      git(origin, ["commit", "-q", "-m", "second"]);
      const shallow = join(base, "shallow");
      execFileSync("git", ["clone", "--depth=1", `file://${origin}`, shallow], {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          HOME: "/nonexistent",
        },
        stdio: "ignore",
      });
      // Unpack packfile into loose objects and delete one blob from HEAD's tree
      const blobSha = git(shallow, ["rev-parse", "HEAD:b.txt"]).trim();
      const packDir = join(shallow, ".git", "objects", "pack");
      if (existsSync(packDir)) {
        const packs = execFileSync("ls", [packDir], { encoding: "utf8" })
          .trim()
          .split("\n")
          .filter((f) => f.endsWith(".pack"));
        for (const p of packs) {
          const buf = readFileSync(join(packDir, p));
          rmSync(join(packDir, p));
          rmSync(join(packDir, p.replace(/\.pack$/, ".idx")), { force: true });
          execFileSync("git", ["--git-dir", join(shallow, ".git"), "unpack-objects", "-q"], {
            input: buf,
          });
        }
      }
      unlinkSync(join(shallow, ".git", "objects", blobSha.slice(0, 2), blobSha.slice(2)));
      const r5 = await tryCapture(shallow, "r5");
      expect(Result.isFailure(r5)).toBe(true);
      if (Result.isFailure(r5)) expect(r5.failure.userMessage).toMatch(/浅い|欠けて/);
    });
  });
});

describe("unit 4: plan store (src/do/plan-store.ts)", () => {
  it("saves and reads back a plan, enforces permissions, and rejects tampered plans or bad ids", async () => {
    await withTempDir(async (base) => {
      const home = join(base, "h");
      const planId = createPlanId();
      expect(isRefRunId(planId)).toBe(true);
      expect(planId.length).toBeLessThanOrEqual(32);

      const { settings } = Effect.runSync(mergeDoSettings({ repo: { visibility: "private" } }));
      const baseTreeSha = "a".repeat(40);
      const baseCommitSha = "b".repeat(40);
      const spec = buildDoSpec(settings, SAMPLE_REQ, baseTreeSha);
      await Effect.runPromise(validateDoSpec(spec));

      const plan = {
        version: 1 as const,
        planId,
        createdAt: new Date().toISOString(),
        request: SAMPLE_REQ,
        settings,
        spec,
        worktreeRoot: "/tmp/wt",
        repoRoot: "/tmp/repo",
        baseCommitSha,
        baseTreeSha,
        runId: `run-${planId}`,
        summary: "テスト要約",
        askBeforeStart: true,
        specSha256: specSha256Of(spec),
      };

      const savedPath = Effect.runSync(saveDoPlan(home, plan));
      expect(savedPath).toBe(join(home, "plans", planId, "plan.json"));
      expect(statSync(join(home, "plans", planId)).mode & 0o777).toBe(0o700);
      expect(statSync(savedPath).mode & 0o777).toBe(0o600);

      const loaded = await Effect.runPromise(readDoPlan(home, planId));
      expect(loaded).toEqual(plan);

      // Tampering with spec is rejected via sha256 mismatch
      const raw = JSON.parse(readFileSync(savedPath, "utf8")) as typeof plan;
      writeFileSync(
        savedPath,
        JSON.stringify({ ...raw, spec: { ...raw.spec, policy: { visibility: "public" } } }),
      );
      const tampered = await Effect.runPromise(Effect.result(readDoPlan(home, planId)));
      expect(Result.isFailure(tampered)).toBe(true);

      // Traversal planId is rejected
      const traversal = await Effect.runPromise(Effect.result(readDoPlan(home, "../etc")));
      expect(Result.isFailure(traversal)).toBe(true);

      // Missing required settings fields are refused cleanly via Schema (never TypeError later)
      writeFileSync(savedPath, JSON.stringify({ ...raw, settings: {} }));
      const badSettings = await Effect.runPromise(Effect.result(readDoPlan(home, planId)));
      expect(Result.isFailure(badSettings)).toBe(true);
      if (Result.isFailure(badSettings)) {
        expect(badSettings.failure._tag).toBe("UserError");
        expect(badSettings.failure.userMessage).toContain("settings");
      }
    });
  });
});

describe("unit 4: initial test discovery (src/do/find-tests.ts)", () => {
  it("extracts safe node commands from package.json scripts.test and rejects shell symbols", () => {
    expect(
      extractPackageTestCandidates(JSON.stringify({ scripts: { test: "node --test" } })),
    ).toEqual([{ id: "pkg_test", command: ["node", "--test"] }]);

    expect(
      extractPackageTestCandidates(
        JSON.stringify({
          scripts: { test: "node --test test/a.test.js && node --test-concurrency=2 test/b.mjs" },
        }),
      ),
    ).toEqual([
      { id: "pkg_test_1", command: ["node", "--test", "test/a.test.js"] },
      { id: "pkg_test_2", command: ["node", "--test-concurrency=2", "test/b.mjs"] },
    ]);

    // The one program of node_modules it is known where to find (deps-store.md §15).
    for (const [script, file] of [
      ["vitest run --coverage", "node_modules/vitest/vitest.mjs"],
      ["vp test run --coverage", "node_modules/vite-plus/bin/vp"],
    ] as const) {
      const command = ["node", file, ...script.split(" ").slice(1)];
      expect(extractPackageTestCandidates(JSON.stringify({ scripts: { test: script } }))).toEqual([
        { id: "pkg_test", command },
      ]);
    }

    for (const bad of [
      "vitest",
      "vitest watch",
      "vp test",
      "vitest run && node --test",
      "node --test && vitest run",
      "vitest run $(whoami)",
      "tsc --noEmit",
      "node",
      "node --test; rm -rf /",
      "node --test | cat",
      "node --test &",
      "node --test &&& node --test",
      "node --test &&",
      "&& node --test",
      "node --test && echo done",
      "FOO=1 node --test",
      "node --test $(whoami)",
      "node --test `id`",
      "node --test test/*.test.js",
      'node --test "test/a.js"',
      "node --test 'test/a.js'",
      "node --test > out.txt",
      "node --test\necho hi",
    ]) {
      expect(extractPackageTestCandidates(JSON.stringify({ scripts: { test: bad } })), bad).toEqual(
        [],
      );
    }
  });

  it("validates request.testCandidates (up to 12) and refuses > 12", () => {
    const ok = Effect.runSync(
      decodeDoRequest({
        ...SAMPLE_REQ,
        testCandidates: [{ id: "u1", command: ["node", "--test"] }],
      }),
    );
    expect(ok.testCandidates).toHaveLength(1);

    const tooMany = Effect.runSync(
      Effect.result(
        decodeDoRequest({
          ...SAMPLE_REQ,
          testCandidates: Array.from({ length: 13 }, (_, i) => ({
            id: `t${i}`,
            command: ["node", "--test"],
          })),
        }),
      ),
    );
    expect(Result.isFailure(tooMany)).toBe(true);
  });

  it("reads package.json from imported tree (not dirty worktree), saves only passing tests preserving other settings, and refuses on concurrent modification", async () => {
    await withTempDir(async (base) => {
      const home = join(base, "h");
      const repo = join(base, "repo");
      initGitRepo(repo);
      writeFileSync(
        join(repo, "package.json"),
        JSON.stringify({ scripts: { test: "node --test test/good.test.js" } }),
      );
      git(repo, ["add", "package.json"]);
      git(repo, ["commit", "-q", "-m", "add package.json"]);

      // Uncommitted edit to package.json in worktree MUST NOT be used
      writeFileSync(
        join(repo, "package.json"),
        JSON.stringify({ scripts: { test: "node --test test/dirty.test.js" } }),
      );

      const prepared = Effect.runSync(prepareDoStateDirs({ home, platform: "mac" }));
      const captured = await Effect.runPromise(
        captureDoBase({
          worktreeRoot: repo,
          treesDir: prepared.dirs.trees,
          pinRef: "refs/fcktory/plans/p-find-1/base",
        }),
      );

      const paths = Effect.runSync(resolveDoPaths({ repoDir: repo, env: { FCKTORY_HOME: home } }));
      mkdirSync(join(home, "repos"), { recursive: true, mode: 0o700 });
      writeFileSync(
        paths.repoSettingsPath,
        JSON.stringify({ visibility: "private", notes: "keep me" }),
        { mode: 0o600 },
      );

      const loaded = Effect.runSync(loadDoSettings({ repoDir: repo, env: { FCKTORY_HOME: home } }));
      const ran: Array<ReadonlyArray<string>> = [];
      const discovery = await Effect.runPromise(
        discoverInitialTests({
          loaded,
          request: {
            ...SAMPLE_REQ,
            testCandidates: [
              { id: "bad", command: ["node", "--test", "test/bad.test.js"] },
              { id: "broken", command: ["missing-tool"] },
            ],
          },
          baseTreeSha: captured.baseTreeSha,
          dirs: prepared.dirs,
          platform: "mac",
          runCandidate: (candidate) => {
            ran.push(candidate.command);
            if (candidate.id === "bad") {
              return Effect.succeed({ status: "failed", reason: "exit 1" });
            }
            if (candidate.id === "broken") {
              return Effect.succeed({ status: "unrunnable", reason: "tool missing" });
            }
            return Effect.succeed({ status: "passed" });
          },
        }),
      );

      // Imported tree had good.test.js, NOT dirty.test.js; all 3 ran despite bad/broken failures
      expect(ran).toEqual([
        ["node", "--test", "test/bad.test.js"],
        ["missing-tool"],
        ["node", "--test", "test/good.test.js"],
      ]);
      expect(discovery.passed.map((t) => t.id)).toEqual(["pkg_test"]);
      expect(discovery.saved).toBe(true);
      expect(discovery.results).toHaveLength(3);

      // Repo settings saved with 0600 preserving visibility & notes
      expect(statSync(paths.repoSettingsPath).mode & 0o777).toBe(0o600);
      const savedRepoJson = JSON.parse(readFileSync(paths.repoSettingsPath, "utf8")) as Record<
        string,
        unknown
      >;
      expect(savedRepoJson.visibility).toBe("private");
      expect(savedRepoJson.notes).toBe("keep me");
      expect(savedRepoJson.tests).toEqual([
        { id: "pkg_test", command: ["node", "--test", "test/good.test.js"] },
      ]);
      expect(typeof savedRepoJson.testsToolchainDigest).toBe("string");
      expect((savedRepoJson.testsToolchainDigest as string).length).toBeGreaterThan(0);

      // Optimistic concurrency: modifying file after snapshot refuses save without overwriting
      writeFileSync(
        paths.repoSettingsPath,
        JSON.stringify({ visibility: "public", notes: "concurrent edit" }),
        { mode: 0o600 },
      );
      const conflict = Effect.runSync(
        Effect.result(
          saveRepoTests(
            paths.repoSettingsPath,
            [{ id: "new_t", command: ["node", "--test"] }],
            loaded.repoSnapshot,
          ),
        ),
      );
      expect(Result.isFailure(conflict)).toBe(true);
      expect(JSON.parse(readFileSync(paths.repoSettingsPath, "utf8"))).toEqual({
        visibility: "public",
        notes: "concurrent edit",
      });
    });
  });

  it("does not save repo settings when 0 candidates pass and reflects details in summary", async () => {
    await withTempDir(async (base) => {
      const home = join(base, "h");
      const repo = join(base, "repo");
      initGitRepo(repo);
      const prepared = Effect.runSync(prepareDoStateDirs({ home, platform: "mac" }));
      const captured = await Effect.runPromise(
        captureDoBase({
          worktreeRoot: repo,
          treesDir: prepared.dirs.trees,
          pinRef: "refs/fcktory/plans/p-find-0/base",
        }),
      );
      const loaded = Effect.runSync(loadDoSettings({ repoDir: repo, env: { FCKTORY_HOME: home } }));

      const discovery = await Effect.runPromise(
        discoverInitialTests({
          loaded,
          request: {
            ...SAMPLE_REQ,
            testCandidates: [{ id: "c1", command: ["node", "--test"] }],
          },
          baseTreeSha: captured.baseTreeSha,
          dirs: prepared.dirs,
          platform: "mac",
          runCandidate: () => Effect.succeed({ status: "failed", reason: "assertion failed" }),
        }),
      );
      expect(discovery.passed).toEqual([]);
      expect(discovery.saved).toBe(false);
      expect(existsSync(loaded.files.repo.path)).toBe(false);

      const summary = buildDoSummary({
        loaded,
        request: SAMPLE_REQ,
        warnings: [],
        planId: "p-demo-1",
        base: captured,
        testDiscovery: discovery,
      });
      expect(summary.askBeforeStart).toBe(true);
      expect(summary.text).toContain("p-demo-1");
      expect(summary.text).toContain("見つかりませんでした");
      expect(summary.text).toContain("assertion failed");
      expect(summary.text).toContain("node_modules");

      // Concurrent creation when file did not exist at read time must also be refused
      mkdirSync(join(home, "repos"), { recursive: true });
      writeFileSync(loaded.files.repo.path, JSON.stringify({ visibility: "private" }), {
        mode: 0o600,
      });
      const createdConflict = Effect.runSync(
        Effect.result(
          saveRepoTests(
            loaded.files.repo.path,
            [{ id: "t1", command: ["node", "--test"] }],
            loaded.repoSnapshot,
          ),
        ),
      );
      expect(Result.isFailure(createdConflict)).toBe(true);
    });
  });

  it("retries once when tool box stops without exit code, passes if retry passes, and marks as unverified (not failed) if it still has no exit code", async () => {
    await withTempDir(async (base) => {
      const home = join(base, "h");
      const repo = join(base, "repo");
      initGitRepo(repo);
      const prepared = Effect.runSync(prepareDoStateDirs({ home, platform: "mac" }));
      const captured = await Effect.runPromise(
        captureDoBase({
          worktreeRoot: repo,
          treesDir: prepared.dirs.trees,
          pinRef: "refs/fcktory/plans/p-retry/base",
        }),
      );
      const loaded = Effect.runSync(loadDoSettings({ repoDir: repo, env: { FCKTORY_HOME: home } }));
      const calls = new Map<string, number>();

      const discovery = await Effect.runPromise(
        discoverInitialTests({
          loaded,
          request: {
            ...SAMPLE_REQ,
            testCandidates: [
              { id: "flaky_kill", command: ["node", "--test", "a.test.js"] },
              { id: "always_kill", command: ["node", "--test", "b.test.js"] },
              { id: "real_fail", command: ["node", "--test", "c.test.js"] },
            ],
          },
          baseTreeSha: captured.baseTreeSha,
          dirs: prepared.dirs,
          platform: "mac",
          toolRunner: {
            fingerprint: Effect.succeed({
              toolchainDigest: "toolchain-test",
              depsDigest: "no-deps",
            }),
            check: ({ node }) => {
              const n = (calls.get(node.checkId) ?? 0) + 1;
              calls.set(node.checkId, n);
              if (node.checkId === "flaky_kill") {
                return Effect.succeed(
                  n === 1
                    ? ({ _tag: "failed", failure: "crash" } as const)
                    : ({ _tag: "exited", port: "pass" } as const),
                );
              }
              if (node.checkId === "always_kill") {
                return Effect.succeed({ _tag: "failed", failure: "crash" } as const);
              }
              return Effect.succeed({ _tag: "exited", port: "fail" } as const);
            },
          },
        }),
      );

      // flaky_kill retried once and passed; always_kill retried once -> unverified; real_fail NOT retried -> failed
      expect(calls.get("flaky_kill")).toBe(2);
      expect(calls.get("always_kill")).toBe(2);
      expect(calls.get("real_fail")).toBe(1);
      expect(discovery.passed.map((t) => t.id)).toEqual(["flaky_kill"]);
      const alwaysKill = discovery.results.find((r) => r.candidate.id === "always_kill");
      const realFail = discovery.results.find((r) => r.candidate.id === "real_fail");
      expect(alwaysKill?.status).toBe("unverified");
      expect(realFail?.status).toBe("failed");

      const summary = buildDoSummary({
        loaded,
        request: SAMPLE_REQ,
        warnings: [],
        planId: "p-retry",
        base: captured,
        testDiscovery: discovery,
      });
      expect(summary.text).toContain("always_kill（確かめられなかった）");
      expect(summary.text).toContain("real_fail（落ちた）");
    });
  });

  it("warns in summary when saved tests toolchain digest differs, and stays quiet when matching or absent", async () => {
    await withTempDir(async (base) => {
      const home = join(base, "h");
      const repo = join(base, "repo");
      initGitRepo(repo);
      const paths = Effect.runSync(resolveDoPaths({ repoDir: repo, env: { FCKTORY_HOME: home } }));
      mkdirSync(join(home, "repos"), { recursive: true, mode: 0o700 });

      // 1. Saved with a digest that differs from current toolchain -> emits 1 line without refusing
      writeFileSync(
        paths.repoSettingsPath,
        JSON.stringify({
          visibility: "private",
          tests: [{ id: "u1", command: ["node", "--test"] }],
          testsToolchainDigest: "toolchain-old-digest",
        }),
        { mode: 0o600 },
      );
      const loadedMismatch = Effect.runSync(
        loadDoSettings({ repoDir: repo, env: { FCKTORY_HOME: home } }),
      );
      const summaryMismatch = buildDoSummary({
        loaded: loadedMismatch,
        request: SAMPLE_REQ,
        warnings: [],
        currentToolchainDigest: "toolchain-new-digest",
      });
      expect(summaryMismatch.text).toContain("確かめたときと Node などが違います");

      // 2. Same digest -> quiet
      const summarySame = buildDoSummary({
        loaded: loadedMismatch,
        request: SAMPLE_REQ,
        warnings: [],
        currentToolchainDigest: "toolchain-old-digest",
      });
      expect(summarySame.text).not.toContain("確かめたときと Node などが違います");

      // 3. Old saved / human-written config without digest -> quiet
      writeFileSync(
        paths.repoSettingsPath,
        JSON.stringify({
          visibility: "private",
          tests: [{ id: "u1", command: ["node", "--test"] }],
        }),
        { mode: 0o600 },
      );
      const loadedNoDigest = Effect.runSync(
        loadDoSettings({ repoDir: repo, env: { FCKTORY_HOME: home } }),
      );
      const summaryNoDigest = buildDoSummary({
        loaded: loadedNoDigest,
        request: SAMPLE_REQ,
        warnings: [],
        currentToolchainDigest: "toolchain-new-digest",
      });
      expect(summaryNoDigest.text).not.toContain("確かめたときと Node などが違います");

      // 4. computeDoToolchainDigest changes when Node version changes
      const d1 = computeDoToolchainDigest({ platform: "mac", nodeVersion: "v26.15.1" });
      const d2 = computeDoToolchainDigest({ platform: "mac", nodeVersion: "v26.16.0" });
      expect(d1).not.toBe(d2);
    });
  });

  it("skips initial test discovery when tests is [] or flow is investigate", async () => {
    await withTempDir(async (base) => {
      const home = join(base, "h");
      const repo = join(base, "r");
      const reqFile = join(base, "req.json");
      initGitRepo(repo);
      writeFileSync(
        join(repo, "package.json"),
        JSON.stringify({ scripts: { test: "node --test test/missing.test.js" } }),
      );
      git(repo, ["add", "package.json"]);
      git(repo, ["commit", "-q", "-m", "add pkg"]);

      const paths = Effect.runSync(resolveDoPaths({ repoDir: repo, env: { FCKTORY_HOME: home } }));
      mkdirSync(join(home, "repos"), { recursive: true, mode: 0o700 });
      writeFileSync(paths.repoSettingsPath, JSON.stringify({ visibility: "private", tests: [] }), {
        mode: 0o600,
      });
      writeFileSync(reqFile, JSON.stringify(SAMPLE_REQ));

      const prev = process.env.FCKTORY_HOME;
      process.env.FCKTORY_HOME = home;
      try {
        const implRes = await Effect.runPromise(
          invokeCli(["do", "plan", "--repo", repo, "--request", reqFile, "--json"]),
        );
        expect(implRes.ok).toBe(true);
        const implJson = JSON.parse(implRes.stdout) as { testDiscovery?: unknown };
        expect(implJson.testDiscovery).toBeUndefined();

        // Remove tests: [] and run investigate -> still skips discovery
        writeFileSync(paths.repoSettingsPath, JSON.stringify({ visibility: "private" }), {
          mode: 0o600,
        });
        writeFileSync(reqFile, JSON.stringify({ ...SAMPLE_REQ, flow: "investigate" }));
        const invRes = await Effect.runPromise(
          invokeCli(["do", "plan", "--repo", repo, "--request", reqFile, "--json"]),
        );
        expect(invRes.ok).toBe(true);
        const invJson = JSON.parse(invRes.stdout) as { testDiscovery?: unknown };
        expect(invJson.testDiscovery).toBeUndefined();
      } finally {
        if (prev === undefined) delete process.env.FCKTORY_HOME;
        else process.env.FCKTORY_HOME = prev;
      }
    });
  });
});

describe("unit 4: CLI `do plan` and `do show <planId>`", () => {
  it("plans, pins HEAD, saves plan.json, prints planId, and shows saved summary via `do show`", async () => {
    await withTempDir(async (base) => {
      const home = join(base, "h");
      const repo = join(base, "r");
      const reqFile = join(base, "req.json");
      initGitRepo(repo);
      writeFileSync(join(repo, "dirty.txt"), "uncommitted\n");
      writeFileSync(reqFile, JSON.stringify(SAMPLE_REQ));

      const prev = process.env.FCKTORY_HOME;
      process.env.FCKTORY_HOME = home;
      try {
        const planned = await Effect.runPromise(
          invokeCli(["do", "plan", "--repo", repo, "--request", reqFile, "--json"]),
        );
        expect(planned.ok).toBe(true);
        const parsed = JSON.parse(planned.stdout) as {
          planId: string;
          baseCommitSha: string;
          baseTreeSha: string;
          specSha256: string;
          summary: string;
          spec: { baseTreeSha?: string; repo?: string };
        };
        expect(isRefRunId(parsed.planId)).toBe(true);
        expect(parsed.spec.baseTreeSha).toBe(parsed.baseTreeSha);
        expect(parsed.spec.repo).toBeUndefined();
        expect(parsed.summary).toContain(parsed.planId);
        expect(parsed.summary).toContain("使いません");
        expect(existsSync(join(home, "plans", parsed.planId, "plan.json"))).toBe(true);

        const shown = await Effect.runPromise(invokeCli(["do", "show", parsed.planId]));
        expect(shown.ok).toBe(true);
        expect(shown.stdout).toContain(parsed.planId);
        expect(shown.stdout).toContain(SAMPLE_REQ.request);
      } finally {
        if (prev === undefined) delete process.env.FCKTORY_HOME;
        else process.env.FCKTORY_HOME = prev;
      }
    });
  });
});
