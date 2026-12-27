import { describe, expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveDoPaths } from "../../src/do/home.ts";
import {
  decodeSettingsLayer,
  loadDoSettings,
  mergeDoSettings,
  type GlobalSettings,
  type OverrideSettings,
  type RepoSettings,
  type ResolvedDoSettings,
} from "../../src/do/settings.ts";
import { collectDoWarnings } from "../../src/do/warnings.ts";
import { invokeCli } from "../support/invoke-cli.ts";

const makeTempDir = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

const withTempDir = <A>(prefix: string, fn: (dir: string) => A): A => {
  const dir = makeTempDir(prefix);
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const initGitRepo = (dir: string) => {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# test\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
};

const CLAUDE_OPUS = {
  vendor: "anthropic",
  cli: "claude",
  accountId: "default",
  model: "claude-opus-5-6",
  authProfile: "subscription",
  effort: "low",
} as const;

const CLAUDE_SONNET = {
  vendor: "anthropic",
  cli: "claude",
  accountId: "default",
  model: "claude-sonnet-5-6",
  authProfile: "subscription",
  effort: "low",
} as const;

const GPT_LUNA = {
  vendor: "openai",
  cli: "codex",
  accountId: "default",
  model: "gpt-6-luna",
  authProfile: "subscription",
  effort: "low",
} as const;

const GEMINI_HELIUM = {
  vendor: "google",
  cli: "agy",
  accountId: "default",
  model: "gemini-helium",
  authProfile: "subscription",
  effort: "low",
} as const;

describe("do/home", () => {
  it("resolves the same repo settings path from root, subfolder, symlink, and linked worktree", () => {
    withTempDir("fck-do-home-", (base) => {
      const home = join(base, "home");
      const repo = join(base, "my repo!");
      const sub = join(repo, "packages", "sub");
      const link = join(base, "repo-link");
      const wt = join(base, "wt-branch");
      const wtSub = join(wt, "packages", "sub");
      mkdirSync(sub, { recursive: true });
      initGitRepo(repo);
      symlinkSync(repo, link);
      execFileSync("git", ["worktree", "add", "-q", "-b", "wt1", wt], { cwd: repo });
      mkdirSync(wtSub, { recursive: true });

      const env = { FCKTORY_HOME: home };
      const paths = [repo, sub, link, wt, wtSub].map((repoDir) =>
        Effect.runSync(resolveDoPaths({ repoDir, env })),
      );

      const expectedRepoFile = paths[0]!.repoSettingsPath;
      expect(expectedRepoFile).toMatch(/\/repos\/my_repo-[0-9a-f]{8}\.json$/);
      for (const p of paths) {
        expect(p.repoSettingsPath).toBe(expectedRepoFile);
        expect(p.repoRoot).toBe(paths[0]!.repoRoot);
        expect(p.globalSettingsPath).toBe(join(paths[0]!.home, "settings.json"));
      }
      // worktreeRoot tracks the invoked worktree while repoRoot stays the shared repo root.
      expect(paths[0]!.worktreeRoot).toBe(paths[0]!.repoRoot);
      expect(paths[1]!.worktreeRoot).toBe(paths[0]!.repoRoot);
      expect(paths[3]!.worktreeRoot).not.toBe(paths[0]!.repoRoot);
      expect(paths[4]!.worktreeRoot).toBe(paths[3]!.worktreeRoot);
      // Must not create home or repos dir
      expect(existsSync(home)).toBe(false);
    });
  });

  it("ignores caller GIT_DIR and GIT_WORK_TREE when resolving git roots", () => {
    withTempDir("fck-do-git-env-", (base) => {
      const home = join(base, "home");
      const repoA = join(base, "repo-a");
      const repoB = join(base, "repo-b");
      mkdirSync(repoA, { recursive: true });
      mkdirSync(repoB, { recursive: true });
      initGitRepo(repoA);
      initGitRepo(repoB);

      const clean = Effect.runSync(resolveDoPaths({ repoDir: repoA, env: { FCKTORY_HOME: home } }));
      const prevGitDir = process.env.GIT_DIR;
      const prevWorkTree = process.env.GIT_WORK_TREE;
      process.env.GIT_DIR = join(repoB, ".git");
      process.env.GIT_WORK_TREE = repoB;
      try {
        const polluted = Effect.runSync(
          resolveDoPaths({ repoDir: repoA, env: { FCKTORY_HOME: home } }),
        );
        expect(polluted.repoRoot).toBe(clean.repoRoot);
        expect(polluted.worktreeRoot).toBe(clean.worktreeRoot);
        expect(polluted.repoSettingsPath).toBe(clean.repoSettingsPath);
      } finally {
        if (prevGitDir === undefined) delete process.env.GIT_DIR;
        else process.env.GIT_DIR = prevGitDir;
        if (prevWorkTree === undefined) delete process.env.GIT_WORK_TREE;
        else process.env.GIT_WORK_TREE = prevWorkTree;
      }
    });
  });

  it("refuses FCKTORY_HOME inside the target repo, worktree, or symlink through repo", () => {
    withTempDir("fck-do-inside-", (base) => {
      const repo = join(base, "repo");
      const wt = join(base, "wt");
      const outside = join(base, "outside");
      mkdirSync(repo, { recursive: true });
      mkdirSync(outside, { recursive: true });
      initGitRepo(repo);
      execFileSync("git", ["worktree", "add", "-q", "-b", "wt1", wt], { cwd: repo });
      const linkInRepo = join(repo, "escape-link");
      symlinkSync(outside, linkInRepo);

      const badHomes = [
        { repoDir: repo, home: repo },
        { repoDir: repo, home: join(repo, ".fcktory") },
        { repoDir: repo, home: join(repo, "nested", "home") },
        { repoDir: wt, home: join(wt, ".fcktory") },
        { repoDir: wt, home: join(repo, ".fcktory") },
        { repoDir: repo, home: linkInRepo },
      ];

      for (const { repoDir, home } of badHomes) {
        const res = Effect.runSync(
          Effect.result(resolveDoPaths({ repoDir, env: { FCKTORY_HOME: home } })),
        );
        expect(Result.isFailure(res)).toBe(true);
      }
    });
  });

  it("refuses settings.json, repos/, or repo settings file symlinking into or through the repo", () => {
    withTempDir("fck-do-symlink-files-", (base) => {
      const repo = join(base, "repo");
      const wt = join(base, "wt");
      const outside = join(base, "outside");
      mkdirSync(repo, { recursive: true });
      mkdirSync(outside, { recursive: true });
      initGitRepo(repo);
      execFileSync("git", ["worktree", "add", "-q", "-b", "wt1", wt], { cwd: repo });

      writeFileSync(join(repo, "evil.json"), "{}");
      writeFileSync(join(wt, "wt-evil.json"), "{}");
      writeFileSync(join(outside, "real.json"), "{}");
      const repoLinkOut = join(repo, "link-out.json");
      symlinkSync(join(outside, "real.json"), repoLinkOut);

      // Compute the repo settings filename from a clean home first.
      const cleanHome = join(base, "clean-home");
      const clean = Effect.runSync(
        resolveDoPaths({ repoDir: repo, env: { FCKTORY_HOME: cleanHome } }),
      );
      const repoFileName = clean.repoSettingsPath.slice(join(cleanHome, "repos").length + 1);

      const makeHome = (name: string) => {
        const dir = join(base, name);
        mkdirSync(dir, { recursive: true });
        return dir;
      };

      // 1. settings.json -> existing file inside repo
      const h1 = makeHome("h1");
      symlinkSync(join(repo, "evil.json"), join(h1, "settings.json"));
      // 2. settings.json -> dangling target inside repo
      const h2 = makeHome("h2");
      symlinkSync(join(repo, "missing.json"), join(h2, "settings.json"));
      // 3. settings.json -> symlink inside repo pointing back outside
      const h3 = makeHome("h3");
      symlinkSync(repoLinkOut, join(h3, "settings.json"));
      // 4. repos/ -> target repo directory
      const h4 = makeHome("h4");
      symlinkSync(repo, join(h4, "repos"));
      // 5. repos/<repo>-<hash>.json -> file inside repo
      const h5 = makeHome("h5");
      mkdirSync(join(h5, "repos"), { recursive: true });
      symlinkSync(join(repo, "evil.json"), join(h5, "repos", repoFileName));
      // 6. settings.json -> file inside linked worktree
      const h6 = makeHome("h6");
      symlinkSync(join(wt, "wt-evil.json"), join(h6, "settings.json"));

      const cases = [
        { label: "settings.json -> repo file", repoDir: repo, home: h1 },
        { label: "settings.json -> dangling in repo", repoDir: repo, home: h2 },
        { label: "settings.json -> through repo", repoDir: repo, home: h3 },
        { label: "repos/ -> repo", repoDir: repo, home: h4 },
        { label: "repo settings -> repo file", repoDir: repo, home: h5 },
        { label: "settings.json -> linked worktree", repoDir: wt, home: h6 },
      ];

      for (const { label, repoDir, home } of cases) {
        const res = Effect.runSync(
          Effect.result(resolveDoPaths({ repoDir, env: { FCKTORY_HOME: home } })),
        );
        expect(Result.isFailure(res), label).toBe(true);
      }
    });
  });
});

describe("do/settings", () => {
  it("merges 4 layers with per-subfield merge, whole-field replace, notes concat, and provenance", () => {
    const global: GlobalSettings = {
      confirm: { start: "always" },
      agents: { implement: CLAUDE_OPUS, review: [GPT_LUNA] },
      rounds: { auto: 4 },
      quota: { switchAfterMinutes: 20, onMissing: "suspend" },
      claude: { maxTurns: 30 },
      notes: "global rule",
    };
    const repo: RepoSettings = {
      confirm: { finish: "never" },
      agents: { judge: GEMINI_HELIUM },
      rounds: { human: 3 },
      quota: { waitUpToMinutes: 120 },
      claude: { maxTurns: 10 },
      visibility: "private",
      protectedPaths: ["src/core/**"],
      rules: { files: ["docs/RULES.md"] },
      tests: [{ id: "unit", command: ["node", "test.mjs"] }],
      notes: "repo rule",
    };
    const override: OverrideSettings = {
      confirm: { start: "never" },
      agents: { review: [] },
      notes: "override rule",
    };

    const { settings, sources } = Effect.runSync(mergeDoSettings({ global, repo, override }));

    expect(settings.confirm).toEqual({ start: "never", finish: "never" });
    expect(sources.confirm).toEqual({ start: "override", finish: "repo" });

    expect(settings.agents.implement).toEqual(CLAUDE_OPUS);
    expect(settings.agents.investigate).toEqual(CLAUDE_SONNET);
    expect(settings.agents.review).toEqual([]);
    expect(settings.agents.verify).toEqual([GEMINI_HELIUM, GPT_LUNA]);
    expect(settings.agents.check).toEqual(GPT_LUNA);
    expect(settings.agents.judge).toEqual(GEMINI_HELIUM);
    expect(sources.agents).toEqual({
      implement: "global",
      testAuthor: "default",
      investigate: "default",
      review: "override",
      verify: "default",
      check: "default",
      judge: "repo",
    });

    expect(settings.rounds).toEqual({ auto: 4, human: 3 });
    expect(sources.rounds).toEqual({ auto: "global", human: "repo" });

    expect(settings.quota).toEqual({
      switchAfterMinutes: 20,
      waitUpToMinutes: 120,
      onMissing: "suspend",
    });
    expect(sources.quota).toEqual({
      switchAfterMinutes: "global",
      waitUpToMinutes: "repo",
      onMissing: "global",
    });

    expect(settings.claude).toEqual({ maxTurns: 10 });
    expect(sources.claude).toBe("repo");
    expect(settings.visibility).toBe("private");
    expect(sources.visibility).toBe("repo");
    expect(settings.protectedPaths).toEqual(["src/core/**"]);
    expect(sources.protectedPaths).toBe("repo");
    expect(settings.rules).toEqual({ files: ["docs/RULES.md"] });
    expect(sources.rules).toBe("repo");
    expect(settings.tests).toEqual([{ id: "unit", command: ["node", "test.mjs"] }]);
    expect(sources.tests).toBe("repo");

    expect(settings.notes).toBe("global rule\n\nrepo rule\n\noverride rule");
    expect(sources.notes).toEqual(["global", "repo", "override"]);
  });

  it.each([
    ["unknown key in global", "global", { bogus: 1 }],
    ["unknown key in repo", "repo", { bogus: 1 }],
    ["unknown key in override", "override", { bogus: 1 }],
    ["unknown nested key in confirm", "global", { confirm: { start: "auto", extra: true } }],
    [
      "unknown nested key in binding",
      "global",
      { agents: { implement: { ...CLAUDE_SONNET, extra: 1 } } },
    ],
    ["repo-only visibility in global", "global", { visibility: "private" }],
    ["repo-only protectedPaths in global", "global", { protectedPaths: ["a"] }],
    ["repo-only rules in global", "global", { rules: { files: [] } }],
    ["rules in override", "override", { rules: { files: [] } }],
    ["rules with a file that is no plain path", "repo", { rules: { files: ["../a.md"] } }],
    ["rules with an unknown key", "repo", { rules: { file: ["a.md"] } }],
    ["repo-only tests in global", "global", { tests: [{ id: "t", command: ["echo"] }] }],
    ["repo-only afterInstall in global", "global", { afterInstall: [["bun", "a.ts"]] }],
    ["afterInstall in override", "override", { afterInstall: [["bun", "a.ts"]] }],
    ["afterInstall with an empty command", "repo", { afterInstall: [[]] }],
    ["more than 8 afterInstall", "repo", { afterInstall: Array(9).fill(["bun", "a.ts"]) }],
    ["quota in override", "override", { quota: { waitUpToMinutes: 60 } }],
    ["claude in override", "override", { claude: { maxTurns: 10 } }],
    ["toolchain in override", "override", { toolchain: { commands: {}, path: ["/usr/bin"] } }],
    ["visibility in override", "override", { visibility: "public" }],
    ["rounds.auto out of range (0)", "global", { rounds: { auto: 0 } }],
    ["rounds.auto out of range (11)", "global", { rounds: { auto: 11 } }],
    ["rounds.human out of range (-1)", "global", { rounds: { human: -1 } }],
    ["review > 8 bindings", "global", { agents: { review: Array(9).fill(GPT_LUNA) } }],
    ["notes > 4000 chars", "global", { notes: "a".repeat(4001) }],
    ["protectedPaths with parent step", "repo", { protectedPaths: ["../secret"] }],
    ["protectedPaths with absolute path", "repo", { protectedPaths: ["/etc/passwd"] }],
    ["protectedPaths with a leading !", "repo", { protectedPaths: ["!docs"] }],
    ["protectedPaths with leading white space", "repo", { protectedPaths: [" docs"] }],
    ["protectedPaths with trailing white space", "repo", { protectedPaths: ["docs "] }],
    ["test id with invalid chars", "repo", { tests: [{ id: "bad id!", command: ["node"] }] }],
    [
      "duplicate test ids",
      "repo",
      {
        tests: [
          { id: "dup", command: ["node", "a.mjs"] },
          { id: "dup", command: ["node", "b.mjs"] },
        ],
      },
    ],
    [
      "relative claude.mounts host in global",
      "global",
      { claude: { mounts: [{ host: "./relative/path" }] } },
    ],
    [
      "relative claude.mounts host in repo",
      "repo",
      { claude: { mounts: [{ host: "relative/path" }] } },
    ],
    [
      "relative toolchain.mounts in global",
      "global",
      {
        toolchain: { commands: { node: "/usr/bin/node" }, path: ["/usr/bin"], mounts: ["./tools"] },
      },
    ],
    [
      "relative toolchain.mounts in repo",
      "repo",
      {
        toolchain: {
          commands: { node: "/usr/bin/node" },
          path: ["/usr/bin"],
          mounts: ["../tools"],
        },
      },
    ],
  ] as const)("refuses invalid settings: %s", (_label, layer, raw) => {
    const res = Effect.runSync(Effect.result(decodeSettingsLayer(layer, raw, "test-file")));
    expect(Result.isFailure(res)).toBe(true);
  });

  it("accepts absolute paths in claude.mounts and toolchain.mounts", () => {
    const res = Effect.runSync(
      decodeSettingsLayer(
        "global",
        {
          claude: { mounts: [{ host: "/opt/my-tools" }] },
          toolchain: {
            commands: { node: "/opt/my-tools/node" },
            path: ["/opt/my-tools"],
            mounts: ["/opt/my-tools"],
          },
        },
        "test-file",
      ),
    );
    expect(res.claude?.mounts).toEqual([{ host: "/opt/my-tools" }]);
    expect(res.toolchain?.mounts).toEqual(["/opt/my-tools"]);
  });

  it("refuses cross-layer quota where switchAfterMinutes > waitUpToMinutes", () => {
    const res = Effect.runSync(
      Effect.result(
        mergeDoSettings({
          global: { quota: { switchAfterMinutes: 60 } },
          repo: { quota: { waitUpToMinutes: 30 } },
        }),
      ),
    );
    expect(Result.isFailure(res)).toBe(true);
  });

  it("refuses non-regular settings file (directory/FIFO)", () => {
    withTempDir("fck-do-fifo-", (base) => {
      const home = join(base, "home");
      const repo = join(base, "repo");
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      initGitRepo(repo);
      // A directory at settings.json is not a regular file
      mkdirSync(join(home, "settings.json"));

      const res = Effect.runSync(
        Effect.result(loadDoSettings({ repoDir: repo, env: { FCKTORY_HOME: home } })),
      );
      expect(Result.isFailure(res)).toBe(true);
    });
  });
});

describe("do/warnings", () => {
  const baseSettings = (): ResolvedDoSettings =>
    Effect.runSync(
      mergeDoSettings({
        repo: {
          tests: [{ id: "check", command: ["node", "test.mjs"] }],
        },
      }),
    ).settings;

  it.each([
    ["default with tests (implement)", baseSettings(), "implement", 0, undefined],
    [
      "no tests on implement",
      Effect.runSync(mergeDoSettings({})).settings,
      "implement",
      1,
      "テスト",
    ],
    [
      "no tests on investigate",
      Effect.runSync(mergeDoSettings({})).settings,
      "investigate",
      0,
      undefined,
    ],
    [
      "no reviewers on implement",
      { ...baseSettings(), agents: { ...baseSettings().agents, review: [] } },
      "implement",
      1,
      "審査",
    ],
    [
      "no reviewers on investigate (irrelevant role suppressed)",
      { ...baseSettings(), agents: { ...baseSettings().agents, review: [], verify: [] } },
      "investigate",
      0,
      undefined,
    ],
    [
      "no verifiers on implement with reviewers",
      { ...baseSettings(), agents: { ...baseSettings().agents, verify: [] } },
      "implement",
      1,
      "確かめ",
    ],
    [
      "no reviewers and no verifiers on implement (warns review only)",
      { ...baseSettings(), agents: { ...baseSettings().agents, review: [], verify: [] } },
      "implement",
      1,
      "審査",
    ],
    [
      "no verifiers on investigate (irrelevant role suppressed)",
      { ...baseSettings(), agents: { ...baseSettings().agents, verify: [] } },
      "investigate",
      0,
      undefined,
    ],
    [
      "same vendor and same AI across review, verify, and judge (no warning per owner decision)",
      {
        ...baseSettings(),
        agents: {
          ...baseSettings().agents,
          review: [CLAUDE_SONNET, CLAUDE_OPUS],
          verify: [CLAUDE_SONNET],
          judge: CLAUDE_SONNET,
        },
      },
      "implement",
      0,
      undefined,
    ],
    [
      "confirm.start never on implement",
      { ...baseSettings(), confirm: { ...baseSettings().confirm, start: "never" } },
      "implement",
      1,
      "never",
    ],
    [
      "confirm.start never on investigate",
      { ...baseSettings(), confirm: { ...baseSettings().confirm, start: "never" } },
      "investigate",
      1,
      "never",
    ],
    [
      "confirm.finish never",
      { ...baseSettings(), confirm: { ...baseSettings().confirm, finish: "never" } },
      "implement",
      1,
      "never",
    ],
    [
      "protectedPaths explicitly empty array",
      { ...baseSettings(), protectedPaths: [] },
      "implement",
      1,
      "protectedPaths",
    ],
    [
      "rules.files explicitly empty array",
      { ...baseSettings(), rules: { files: [] } },
      "implement",
      1,
      "rules.files",
    ],
  ] as const)("warning case: %s", (_label, settings, workflow, expectedCount, expectedSubstr) => {
    const warnings = collectDoWarnings(settings, workflow);
    expect(warnings).toHaveLength(expectedCount);
    if (expectedSubstr !== undefined) {
      expect(warnings.some((w) => w.includes(expectedSubstr))).toBe(true);
    }
  });
});

describe("fcktory do settings CLI", () => {
  it("prints defaults, missing files, unset visibility, and writes nothing", () => {
    withTempDir("fck-do-cli-", (base) => {
      const home = join(base, "home-missing");
      const repo = join(base, "repo");
      mkdirSync(repo, { recursive: true });
      initGitRepo(repo);

      const prev = process.env.FCKTORY_HOME;
      process.env.FCKTORY_HOME = home;
      try {
        const text = Effect.runSync(invokeCli(["do", "settings", "--repo", repo]));
        expect(text.ok).toBe(true);
        expect(text.spans).toContain("fcktory.cli.do.settings");
        expect(text.stdout).toContain("まだない");
        expect(text.stdout).toContain("未設定（最初に確かめる）");
        expect(existsSync(home)).toBe(false);

        const json = Effect.runSync(invokeCli(["do", "settings", "--repo", repo, "--json"]));
        expect(json.ok).toBe(true);
        const parsed = JSON.parse(json.stdout) as {
          files: { global: { exists: boolean }; repo: { exists: boolean } };
          settings: ResolvedDoSettings;
          warnings: ReadonlyArray<string>;
        };
        expect(parsed.files.global.exists).toBe(false);
        expect(parsed.files.repo.exists).toBe(false);
        expect(parsed.settings.rounds).toEqual({ auto: 2, human: 1 });
        expect(parsed.warnings.length).toBeGreaterThan(0);
        expect(existsSync(home)).toBe(false);
      } finally {
        if (prev === undefined) delete process.env.FCKTORY_HOME;
        else process.env.FCKTORY_HOME = prev;
      }
    });
  });

  it("sanitizes hidden characters in settings output", () => {
    withTempDir("fck-do-sanitize-", (base) => {
      const home = join(base, "home");
      const repo = join(base, "repo");
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      initGitRepo(repo);
      writeFileSync(
        join(home, "settings.json"),
        JSON.stringify({ notes: "hello\u202Eworld\u001B[31mred" }),
      );

      const prev = process.env.FCKTORY_HOME;
      process.env.FCKTORY_HOME = home;
      try {
        const text = Effect.runSync(invokeCli(["do", "settings", "--repo", repo]));
        expect(text.ok).toBe(true);
        expect(text.stdout).not.toContain("\u202E");
        expect(text.stdout).not.toContain("\u001B");
        expect(text.stdout).toContain("\\u202e");

        const json = Effect.runSync(invokeCli(["do", "settings", "--repo", repo, "--json"]));
        expect(json.ok).toBe(true);
        expect(json.stdout).not.toContain("\u202E");
        expect(json.stdout).not.toContain("\u001B");
      } finally {
        if (prev === undefined) delete process.env.FCKTORY_HOME;
        else process.env.FCKTORY_HOME = prev;
      }
    });
  });
});
