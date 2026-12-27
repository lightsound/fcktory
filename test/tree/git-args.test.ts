import { describe, expect, it } from "vitest";
import { gitCommand, isTreeSha, nestedGitEntries, newGitlinks } from "../../src/tree/git-args.ts";

describe("isTreeSha", () => {
  it.each([
    ["4b825dc642cb6eb9a060e54bf8d69288fbee4904", true],
    ["a".repeat(64), true],
    ["A".repeat(40), false],
    ["a".repeat(39), false],
    ["a".repeat(41), false],
    ["-q", false],
    [`${"a".repeat(40)}\n`, false],
    ["HEAD", false],
  ])("%j → %s", (value, expected) => {
    expect(isTreeSha(value)).toBe(expected);
  });
});

describe("gitCommand", () => {
  const command = gitCommand({ gitDir: "/s/trees.git", workTree: "/w/x", index: "/s/i-1" }, [
    "add",
    "-A",
  ]);

  it("names the store, the work tree and the index explicitly, ignoring the caller's git settings", () => {
    expect(command.args).toEqual([
      "-c",
      "safe.directory=/s/trees.git",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "gc.auto=0",
      "-c",
      "maintenance.auto=false",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.symlinks=true",
      "-c",
      "core.autocrlf=false",
      "--attr-source=4b825dc642cb6eb9a060e54bf8d69288fbee4904",
      "-c",
      "core.attributesFile=/dev/null",
      "--git-dir=/s/trees.git",
      "--work-tree=/w/x",
      "add",
      "-A",
    ]);
    expect(command.env).toEqual({
      PATH: "/usr/bin:/bin",
      GIT_INDEX_FILE: "/s/i-1",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      HOME: "/nonexistent",
    });
  });

  it("leaves out the work tree and index when there is none", () => {
    const bare = gitCommand({ gitDir: "/s/trees.git" }, ["write-tree"]);
    expect(bare.args).not.toContain("--work-tree=/w/x");
    expect(bare.args.some((arg) => arg.startsWith("--work-tree"))).toBe(false);
    // Not even as undefined: child_process would pass the string "undefined".
    expect("GIT_INDEX_FILE" in bare.env).toBe(false);
  });
});

describe("nestedGitEntries", () => {
  it("finds .git below the root, not the root's own", () => {
    expect(
      nestedGitEntries([
        ".git",
        ".git/config",
        "a.txt",
        "sub/.git",
        "sub/.git/HEAD",
        "x/y/.git",
        "a.git",
        ".gitignore",
        "sub/.github",
      ]),
    ).toEqual(["sub/.git", "sub/.git/HEAD", "x/y/.git"]);
  });
});

describe("nestedGitEntries: names a filesystem may take for .git (audit 3a-1 R2-B1)", () => {
  it.each([".GIT", ".Git", ".git\u200c", "\u200d.git", ".git.", ".git ", "git~1", "GIT~1"])(
    "finds %j below the root",
    (name) => {
      expect(nestedGitEntries([`sub/${name}`])).toEqual([`sub/${name}`]);
    },
  );

  it.each([".gitx", "x.git", ".github", "git~2", ".gi t"])("leaves %j alone", (name) => {
    expect(nestedGitEntries([`sub/${name}`])).toEqual([]);
  });
});

describe("newGitlinks (kept as a second line behind nestedGitEntries)", () => {
  const entry = (mode: string, type: string, sha: string, path: string) =>
    `${mode} ${type} ${sha}\t${path}\0`;
  const commit = "2".repeat(40);

  it("finds submodule entries that are new or moved, paths kept whole", () => {
    const base = entry("160000", "commit", commit, "vendor/lib");
    expect(newGitlinks(base, base + entry("160000", "commit", commit, "a b\tc"))).toEqual([
      "a b\tc",
    ]);
    expect(newGitlinks(base, entry("160000", "commit", "3".repeat(40), "vendor/lib"))).toEqual([
      "vendor/lib",
    ]);
    expect(newGitlinks(base, base + entry("100644", "blob", commit, "x"))).toEqual([]);
  });
});

describe("nestedGitEntries: boundaries found by mutation", () => {
  it("strips every ignorable character and every trailing dot or space, not just one", () => {
    expect(nestedGitEntries(["sub/.g\u200ci\u200dt", "sub2/.git. .", "sub3/.git.."])).toEqual([
      "sub/.g\u200ci\u200dt",
      "sub2/.git. .",
      "sub3/.git..",
    ]);
  });
});
