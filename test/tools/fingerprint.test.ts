import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { JUDGE_VERSION } from "../../src/tools/check-outcome.ts";
import {
  depsDigestOf,
  probeProblem,
  type ToolchainFacts,
  toolchainDigestOf,
  toolchainProblem,
} from "../../src/tools/fingerprint.ts";

/*
 * A runner's fingerprint from what it really runs with (REPORT 3b-2): each command's name,
 * path in the box and identity (the box's node as measured, a mounted file by its hash),
 * the box's PATH, its read-only mounts and the judging rules' version; the dependencies by
 * their lockfile. A proof made under any other toolchain is never reused.
 */

const FACTS = {
  driver: "linux-bwrap arm64",
  commands: {
    node: { path: "/opt/fck/node/bin/node", identity: 'node {"version":"v26.15.1"}' },
    sh: { path: "/bin/sh", identity: `sha256 ${"a".repeat(64)}` },
  },
  path: ["/opt/fck/node/bin", "/usr/bin", "/bin"],
  mounts: ["/bin"],
};
const digest = toolchainDigestOf(FACTS);

describe("toolchainDigestOf", () => {
  it("is a SHA-256 of the facts, with the judging rules' version kept in sight (R2-B4)", () => {
    expect(digest).toMatch(new RegExp(`^toolchain-[0-9a-f]{64}\\+${JUDGE_VERSION}$`));
    expect(JUDGE_VERSION).toBe("judge-6");
    expect(toolchainDigestOf(structuredClone(FACTS))).toBe(digest);
    const canonical = JSON.stringify({
      driver: FACTS.driver,
      commands: [
        ["node", FACTS.commands.node.path, FACTS.commands.node.identity],
        ["sh", FACTS.commands.sh.path, FACTS.commands.sh.identity],
      ],
      path: FACTS.path,
      mounts: FACTS.mounts,
    });
    expect(digest).toBe(
      `toolchain-${createHash("sha256").update(canonical).digest("hex")}+${JUDGE_VERSION}`,
    );
  });

  it("does not depend on the order the commands are listed in", () => {
    expect(
      toolchainDigestOf({
        ...FACTS,
        commands: { sh: FACTS.commands.sh, node: FACTS.commands.node },
      }),
    ).toBe(digest);
  });

  it("changes with the node's version, a file's hash, a name, a path, the PATH or a mount", () => {
    const variants: ReadonlyArray<ToolchainFacts> = [
      {
        ...FACTS,
        commands: {
          ...FACTS.commands,
          node: { ...FACTS.commands.node, identity: 'node {"version":"v26.16.0"}' },
        },
      },
      {
        ...FACTS,
        commands: {
          ...FACTS.commands,
          sh: { ...FACTS.commands.sh, identity: `sha256 ${"b".repeat(64)}` },
        },
      },
      { ...FACTS, commands: { node: FACTS.commands.node, bash: FACTS.commands.sh } },
      { ...FACTS, commands: { node: FACTS.commands.node } },
      {
        ...FACTS,
        commands: { ...FACTS.commands, sh: { ...FACTS.commands.sh, path: "/usr/bin/sh" } },
      },
      { ...FACTS, path: ["/usr/bin", "/opt/fck/node/bin", "/bin"] },
      { ...FACTS, path: [...FACTS.path, "/sbin"] },
      { ...FACTS, mounts: [] },
      // Audit 3b-2 #3: the driver and the host's arch, measured node or not.
      { ...FACTS, driver: "mac-seatbelt arm64" },
      { ...FACTS, driver: "linux-bwrap x64" },
      { ...FACTS, mounts: ["/bin", "/opt/fck/node"] },
    ];
    const digests = variants.map(toolchainDigestOf);
    expect(new Set([digest, ...digests]).size).toBe(variants.length + 1);
  });

  it("keeps the facts apart: one long PATH entry is not two", () => {
    expect(toolchainDigestOf({ ...FACTS, path: ["/usr/bin:/bin"] })).not.toBe(
      toolchainDigestOf({ ...FACTS, path: ["/usr/bin", "/bin"] }),
    );
  });
});

describe("depsDigestOf", () => {
  it("is the lockfile's SHA-256, or no-deps for a repository without one", () => {
    const lock = new TextEncoder().encode("lockfileVersion: '9.0'\n");
    expect(depsDigestOf(lock)).toBe(`lock-${createHash("sha256").update(lock).digest("hex")}`);
    expect(depsDigestOf(new TextEncoder().encode("lockfileVersion: '9.1'\n"))).not.toBe(
      depsDigestOf(lock),
    );
    expect(depsDigestOf(null)).toBe("no-deps");
    expect(depsDigestOf(new Uint8Array())).not.toBe("no-deps");
  });
});

describe("toolchainDigestOf, audit 3b-2 N3", () => {
  it("keeps the mounts in their order", () => {
    const two = { ...FACTS, mounts: ["/a", "/b"] };
    expect(toolchainDigestOf({ ...two, mounts: ["/b", "/a"] })).not.toBe(toolchainDigestOf(two));
  });

  it("counts a command named __proto__, and no inherited one", () => {
    const proto = Object.fromEntries([
      ...Object.entries(FACTS.commands),
      ["__proto__", { path: "/x/p", identity: "unusable" }],
    ]) as ToolchainFacts["commands"];
    expect(Object.keys(proto)).toContain("__proto__");
    expect(toolchainDigestOf({ ...FACTS, commands: proto })).not.toBe(digest);
    const inherited = Object.assign(
      Object.create({ extra: { path: "/x/e", identity: "unusable" } }) as object,
      FACTS.commands,
    ) as ToolchainFacts["commands"];
    expect(toolchainDigestOf({ ...FACTS, commands: inherited })).toBe(digest);
  });
});

describe("probeProblem (audit 3b-2 B5)", () => {
  const facts = {
    version: "v26.15.1",
    arch: "arm64",
    platform: "linux",
    versions: { node: "26.15.1", v8: "14.1" },
  };
  it("accepts what node -p prints of itself", () => {
    expect(probeProblem(JSON.stringify(facts))).toBeUndefined();
  });
  it("refuses anything else", () => {
    const bad: ReadonlyArray<[string, string]> = [
      ["not-json{", "its probe printed no JSON"],
      ["[]", "its probe printed no object"],
      ["null", "its probe printed no object"],
      ['"v26"', "its probe printed no object"],
      [JSON.stringify({ ...facts, version: "" }), "its probe printed no version"],
      [JSON.stringify({ ...facts, version: 26 }), "its probe printed no version"],
      [JSON.stringify({ ...facts, arch: undefined }), "its probe printed no arch"],
      [JSON.stringify({ ...facts, platform: "" }), "its probe printed no platform"],
      [JSON.stringify({ ...facts, versions: {} }), "its probe printed no versions"],
      [JSON.stringify({ ...facts, versions: [] }), "its probe printed no versions"],
      [JSON.stringify({ ...facts, versions: "x" }), "its probe printed no versions"],
      [JSON.stringify({ ...facts, versions: { v8: "14" } }), "its probe printed no versions"],
      [JSON.stringify({ ...facts, versions: { node: "" } }), "its probe printed no versions"],
      [
        JSON.stringify({ ...facts, versions: { node: "26", v8: 14 } }),
        "its probe printed no versions",
      ],
    ];
    for (const [text, why] of bad) expect([text, probeProblem(text)]).toEqual([text, why]);
  });
});

describe("toolchainProblem (audit 3b-2 B6)", () => {
  it("accepts a PATH of clean absolute entries and clean mounts", () => {
    expect(
      toolchainProblem(["/opt/fck/node/bin", "/usr/bin", "/"], ["/srv/tools"]),
    ).toBeUndefined();
    expect(toolchainProblem(["/usr/bin"], [])).toBeUndefined();
  });
  it("says why it refuses a PATH or a mount", () => {
    expect(toolchainProblem([], [])).toBe("the PATH is empty");
    for (const entry of ["", ".", "bin", "/usr/bin:", "/usr/../bin", "/usr/bin/"]) {
      expect(toolchainProblem(["/bin", entry], [])).toBe(
        `PATH entry ${JSON.stringify(entry)} is not a clean absolute path`,
      );
    }
    for (const mount of ["/", "tools", "/srv/./tools", "/srv/tools/"]) {
      expect(toolchainProblem(["/bin"], ["/srv", mount])).toBe(
        `mount ${JSON.stringify(mount)} is not a clean absolute path`,
      );
    }
  });
});
