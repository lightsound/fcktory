import { describe, expect, it } from "vitest";
import { assessGateRisk, isRunByClaude } from "../../src/gate/risk.ts";

describe("assessGateRisk", () => {
  it("classifies empty changes (no-op) as tier0", () => {
    expect(
      assessGateRisk({
        changes: [],
        protectedPaths: ["test/**"],
        apiChanges: [],
        changedLines: 0,
      }),
    ).toEqual({
      tier: "tier0",
      reasons: ["no file changes"],
      changedPaths: [],
      deletedPaths: [],
      protectedHits: [],
    });
  });

  it("classifies small docs/tests-only changes as tier0 up to boundary (10 files, 300 lines)", () => {
    const tenDocs = Array.from({ length: 10 }, (_, i) => ({
      status: "modified" as const,
      path: `docs/page-${i}.md`,
    }));
    const report = assessGateRisk({
      changes: tenDocs,
      protectedPaths: [],
      apiChanges: [],
      changedLines: 300,
      changedBytes: 65_536,
    });
    expect(report.tier).toBe("tier0");
    expect(report.protectedHits).toEqual([]);
    expect(report.changedPaths).toHaveLength(10);

    const testOnly = assessGateRisk({
      changes: [
        { status: "modified", path: "README.md" },
        { status: "added", path: "test/unit/helper.test.ts" },
        { status: "modified", path: "src/math.spec.ts" },
      ],
      protectedPaths: [],
      apiChanges: [{ path: "test/unit/helper.test.ts", name: "fixture", change: "added" }],
      changedLines: 40,
      changedBytes: 1024,
    });
    expect(testOnly.tier).toBe("tier0");
  });

  it("classifies docs/tests changes above size limits or normal code changes as tier1", () => {
    const elevenDocs = Array.from({ length: 11 }, (_, i) => ({
      status: "modified" as const,
      path: `docs/page-${i}.md`,
    }));
    expect(
      assessGateRisk({
        changes: elevenDocs,
        protectedPaths: [],
        apiChanges: [],
        changedLines: 50,
      }).tier,
    ).toBe("tier1");

    expect(
      assessGateRisk({
        changes: [{ status: "modified", path: "docs/big.md" }],
        protectedPaths: [],
        apiChanges: [],
        changedLines: 301,
      }).tier,
    ).toBe("tier1");

    expect(
      assessGateRisk({
        changes: [{ status: "modified", path: "docs/unknown.md" }],
        protectedPaths: [],
        apiChanges: [],
        changedLines: Number.NaN,
      }).tier,
    ).toBe("tier1");

    const normalCode = assessGateRisk({
      changes: [{ status: "modified", path: "src/math.ts" }],
      protectedPaths: ["test/**"],
      apiChanges: [],
      changedLines: 5,
    });
    expect(normalCode.tier).toBe("tier1");
    expect(normalCode.changedPaths).toEqual(["src/math.ts"]);
    expect(normalCode.deletedPaths).toEqual([]);
    expect(normalCode.protectedHits).toEqual([]);
  });

  it("escalates to tier2 when protectedPaths match added, modified, deleted, or renamed old/new paths", () => {
    const report = assessGateRisk({
      changes: [
        { status: "added", path: "test/new.test.ts" },
        { status: "deleted", path: "config/guard.json" },
        { status: "renamed", oldPath: "protected/old.ts", path: "src/moved-out.ts" },
        { status: "renamed", oldPath: "src/moved-in.ts", path: "protected/new.ts" },
      ],
      protectedPaths: ["test/**", "config/*.json", "protected/**"],
      apiChanges: [],
      changedLines: 20,
    });
    expect(report.tier).toBe("tier2");
    expect(report.protectedHits).toEqual([
      "config/guard.json",
      "protected/new.ts",
      "protected/old.ts",
      "test/new.test.ts",
    ]);
    expect(report.deletedPaths).toEqual([
      "config/guard.json",
      "protected/old.ts",
      "src/moved-in.ts",
    ]);
    expect(report.changedPaths).toEqual([
      "protected/new.ts",
      "src/moved-out.ts",
      "test/new.test.ts",
    ]);
    expect(report.reasons.some((r) => r.includes("protected"))).toBe(true);
  });

  it.each([
    { path: "Config/guard.json", matchPath: "other/name" },
    { path: "other/name", matchPath: "Config/guard.json" },
  ])("protects in any letter case, by the path and by its reading: $path", (named) => {
    const report = assessGateRisk({
      changes: [{ status: "modified", ...named }],
      protectedPaths: ["config"],
      apiChanges: [],
      changedLines: 1,
    });
    expect(report.protectedHits).toEqual([named.path]);
  });

  it.each([
    "package.json",
    "packages/web/package.json",
    "pnpm-lock.yaml",
    "package-lock.json",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
    "Cargo.lock",
    ".github/workflows/ci.yml",
    "infra/network.tf",
    "Dockerfile",
    "Dockerfile.prod",
    "Dockerfile-prod",
    "deploy/Dockerfile_gpu",
    "certs/ca.pem",
    "keys/signing.key",
  ])("escalates sensitive path %s to tier2", (path) => {
    const report = assessGateRisk({
      changes: [{ status: "modified", path }],
      protectedPaths: [],
      apiChanges: [],
      changedLines: 2,
    });
    expect(report.tier).toBe("tier2");
    expect(report.reasons.length).toBeGreaterThan(0);
  });

  it("escalates public API changes and source file deletions to tier2, but not doc deletions", () => {
    const apiRemoved = assessGateRisk({
      changes: [{ status: "modified", path: "src/api.ts" }],
      protectedPaths: [],
      apiChanges: [{ path: "src/api.ts", name: "run", change: "removed" }],
      changedLines: 3,
    });
    expect(apiRemoved.tier).toBe("tier2");
    expect(apiRemoved.reasons.some((r) => r.includes("public API"))).toBe(true);

    const srcDeleted = assessGateRisk({
      changes: [{ status: "deleted", path: "src/legacy.ts" }],
      protectedPaths: [],
      apiChanges: [],
      changedLines: 10,
    });
    expect(srcDeleted.tier).toBe("tier2");
    expect(srcDeleted.deletedPaths).toEqual(["src/legacy.ts"]);
    expect(srcDeleted.reasons.some((r) => r.includes("deleted"))).toBe(true);

    const docDeleted = assessGateRisk({
      changes: [{ status: "deleted", path: "docs/obsolete.md" }],
      protectedPaths: [],
      apiChanges: [],
      changedLines: 10,
      changedBytes: 100,
    });
    expect(docDeleted.tier).toBe("tier0");
    expect(docDeleted.deletedPaths).toEqual(["docs/obsolete.md"]);

    // #4 & #10: renamed production source file puts oldPath in deletedPaths and escalates to tier2
    const renamedToDoc = assessGateRisk({
      changes: [{ status: "renamed", oldPath: "src/auth.py", path: "docs/auth.md" }],
      protectedPaths: [],
      apiChanges: [],
      changedLines: 0,
    });
    expect(renamedToDoc.tier).toBe("tier2");
    expect(renamedToDoc.deletedPaths).toEqual(["src/auth.py"]);
    expect(renamedToDoc.changedPaths).toEqual(["docs/auth.md"]);

    // #5 & #11: unknown/binary changedLines on docs/tests must not classify as tier0
    const unknownLines = assessGateRisk({
      changes: [{ status: "added", path: "docs/payload.bin" }],
      protectedPaths: [],
      apiChanges: [],
      changedLines: undefined,
    });
    expect(unknownLines.tier).toBe("tier1");
  });

  it("deduplicates and sorts output arrays in deterministic code-unit order", () => {
    const report = assessGateRisk({
      changes: [
        { status: "modified", path: "src/z.ts" },
        { status: "modified", path: "src/A.ts" },
        { status: "modified", path: "src/a.ts" },
        { status: "modified", path: "src/z.ts" },
      ],
      protectedPaths: ["src/*"],
      apiChanges: [
        { path: "src/z.ts", name: "z", change: "removed" },
        { path: "src/A.ts", name: "A", change: "added" },
      ],
      changedLines: 5,
    });
    // Code-unit order: "A" (65) < "a" (97) < "z" (122)
    expect(report.changedPaths).toEqual(["src/A.ts", "src/a.ts", "src/z.ts"]);
    expect(report.protectedHits).toEqual(["src/A.ts", "src/a.ts", "src/z.ts"]);
    expect([...report.reasons]).toEqual(
      [...report.reasons].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });
});

describe("Codex audit regressions: B1, B3, B4, B5, B8, N1", () => {
  it("matches newline-containing paths against protectedPaths across all change kinds (B1)", () => {
    const report = assessGateRisk({
      changes: [
        { status: "added", path: "test/a\nb.md" },
        { status: "modified", path: "test/c\nd.md" },
        { status: "deleted", path: "test/e\nf.md" },
        { status: "renamed", oldPath: "test/g\nh.md", path: "docs/moved.md" },
        { status: "renamed", oldPath: "docs/src.md", path: "test/i\nj.md" },
        { status: "type_changed", path: "test/k\nl.md" },
      ],
      protectedPaths: ["test/**"],
      apiChanges: [],
      changedLines: 1,
      changedBytes: 10,
    });
    expect(report.tier).toBe("tier2");
    expect(report.protectedHits).toEqual([
      "test/a\nb.md",
      "test/c\nd.md",
      "test/e\nf.md",
      "test/g\nh.md",
      "test/i\nj.md",
      "test/k\nl.md",
    ]);
  });

  it("treats non-test helper modules under test/ (like test/lib.mjs) as source, not tier0 (B3)", () => {
    const deletedHelper = assessGateRisk({
      changes: [{ status: "deleted", path: "test/lib.mjs" }],
      protectedPaths: [],
      apiChanges: [],
      changedLines: 5,
      changedBytes: 100,
    });
    expect(deletedHelper.tier).toBe("tier2");

    const editedHelper = assessGateRisk({
      changes: [{ status: "modified", path: "test/lib.mjs" }],
      protectedPaths: [],
      apiChanges: [],
      changedLines: 5,
      changedBytes: 100,
    });
    expect(editedHelper.tier).toBe("tier1");
  });

  it("does not take a document in a dot-prefixed directory for one", () => {
    const { tier, reasons } = assessGateRisk({
      changes: [{ status: "added", path: ".x/pay.md" }],
      protectedPaths: [],
      apiChanges: [],
      changedLines: 1,
      changedBytes: 1,
    });
    expect([tier, ...reasons]).toEqual(["tier1", "code changes outside docs/tests"]);
  });

  describe("a test that is taken away", () => {
    const assess = (changes: Parameters<typeof assessGateRisk>[0]["changes"]) => {
      const { tier, reasons } = assessGateRisk({
        changes,
        protectedPaths: [],
        apiChanges: [],
        changedLines: 1,
        changedBytes: 1,
      });
      return [tier, ...reasons];
    };

    it("is tier2, by deletion or by a name that no longer runs", () => {
      expect(assess([{ status: "deleted", path: "src/pay.test.ts" }])).toEqual([
        "tier2",
        "test files removed or moved: src/pay.test.ts",
      ]);
      expect(
        assess([{ status: "renamed", oldPath: "src/pay.spec.ts", path: "docs/pay.md" }]),
      ).toEqual(["tier2", "test files removed or moved: src/pay.spec.ts"]);
      expect(
        assess([{ status: "renamed", oldPath: "src/pay.test.ts", path: ".old/pay.test.ts" }]),
      ).toEqual(["tier2", "test files removed or moved: src/pay.test.ts"]);
    });

    it("is named beside the code that is deleted with it", () => {
      expect(
        assess([
          { status: "deleted", path: "src/pay.ts" },
          { status: "deleted", path: "src/pay.test.ts" },
        ]),
      ).toEqual([
        "tier2",
        "source files deleted: src/pay.ts",
        "test files removed or moved: src/pay.test.ts",
      ]);
    });

    it("names every one of them once, however each went", () => {
      expect(
        assess([
          { status: "deleted", path: "src/b.test.ts" },
          { status: "deleted", path: "src/a.test.ts" },
          { status: "renamed", oldPath: "src/a.test.ts", path: "src/c.test.ts" },
          { status: "type_changed", path: "src/d.test.ts", replacedWithNonFile: true },
        ]),
      ).toEqual([
        "tier2",
        "symlink changed: src/d.test.ts",
        "test files removed or moved: src/a.test.ts, src/b.test.ts, src/d.test.ts",
      ]);
    });

    // Which names and places a runner looks at is the repository's own choice, and not known here.
    it.each([
      "test/pay.spec.ts",
      "test/pay.test.tsx",
      "test/pay.TEST.ts",
      "test/pay.test.TS",
      "test/.pay.test.ts",
      "test/old/pay.test.ts",
      "src/pay.test.ts",
      "node_modules/pay.test.ts",
    ])("is a test moved to %s, which may not be run", (path) => {
      expect(assess([{ status: "renamed", oldPath: "test/pay.test.ts", path }])).toEqual([
        "tier2",
        "test files removed or moved: test/pay.test.ts",
      ]);
    });

    it("is a test moved out of a directory that is itself named like one", () => {
      expect(
        assess([{ status: "renamed", oldPath: "b.test.d/a.spec.ts", path: "a.test.d/a.spec.ts" }]),
      ).toEqual(["tier2", "test files removed or moved: b.test.d/a.spec.ts"]);
    });

    it("is not a test given another name in its place, a document, nor an edited test", () => {
      const low = ["tier0", "small docs/tests-only change"];
      for (const [oldPath, path] of [
        ["test/pay.test.ts", "test/fee.test.ts"],
        ["pay.spec.mjs", "fee.spec.mjs"],
        ["src/pay.TEST.ts", "src/fee.TEST.ts"],
        ["docs/pay.md", "docs/fee.md"],
        ["docs/pay.md", "test/pay.test.ts"],
      ] as const) {
        expect(assess([{ status: "renamed", oldPath, path }])).toEqual(low);
      }
      expect(assess([{ status: "deleted", path: "docs/pay.md" }])).toEqual(low);
      // Only a rename takes its old path away.
      expect(
        assess([{ status: "added", oldPath: "test/pay.test.ts", path: "src/pay.test.ts" }]),
      ).toEqual(low);
      expect(assess([{ status: "modified", path: "src/pay.test.ts" }])).toEqual(low);
    });
  });

  it.each([
    "src/auth/login.ts",
    "src/oauth-client.ts",
    "src/security/policy.ts",
    "src/permissions/rbac.ts",
    "src/session-store.ts",
    "src/db/client.ts",
    "migrations/001_init.sql",
    "prisma/schema.prisma",
    "drizzle/0000_init.sql",
    "composer.lock",
    "flake.lock",
    "ios/Podfile.lock",
    "mix.lock",
    "gradle.lockfile",
    "Package.resolved",
  ])("escalates auth, DB/migration, and additional lockfile path %s to tier2 (B4)", (path) => {
    const report = assessGateRisk({
      changes: [{ status: "modified", path }],
      protectedPaths: [],
      apiChanges: [],
      changedLines: 2,
      changedBytes: 50,
    });
    expect(report.tier).toBe("tier2");
  });

  it("forbids tier0 for binary files, non-UTF-8 paths, and oversized/unknown byte changes (B5, B8, N1)", () => {
    const bin = assessGateRisk({
      changes: [{ status: "added", path: "docs/img.png", binary: true }],
      protectedPaths: [],
      apiChanges: [],
      changedLines: 0,
      changedBytes: 100,
    });
    expect(bin.tier).toBe("tier1");
    expect(bin.reasons.some((r) => r.includes("binary files changed"))).toBe(true);

    const nonUtf8 = assessGateRisk({
      changes: [
        {
          status: "deleted",
          path: "docs/x\uFFFD.md [hex:646f63732f78fe2e6d64]",
          nonUtf8Path: true,
        },
      ],
      protectedPaths: [],
      apiChanges: [],
      changedLines: 1,
      changedBytes: 10,
    });
    expect(nonUtf8.tier).toBe("tier2");
    expect(nonUtf8.reasons.some((r) => r.includes("non-UTF-8"))).toBe(true);

    const hugeDoc = assessGateRisk({
      changes: [{ status: "modified", path: "docs/giant.md" }],
      protectedPaths: [],
      apiChanges: [],
      changedLines: 1,
      changedBytes: 2 * 1024 * 1024,
    });
    expect(hugeDoc.tier).toBe("tier1");
    expect(hugeDoc.reasons.some((r) => r.includes("bytes"))).toBe(true);

    const unknownBytes = assessGateRisk({
      changes: [{ status: "modified", path: "docs/small.md" }],
      protectedPaths: [],
      apiChanges: [],
      changedLines: 1,
      changedBytes: undefined,
    });
    expect(unknownBytes.tier).toBe("tier1");
    expect(unknownBytes.reasons).toEqual(["docs/tests change has unknown byte size"]);
  });

  it("covers all sensitive globs, exact tier reasons, and zero/negative/boundary limits", () => {
    const manifestPaths = [
      "pnpm-workspace.yaml",
      "npm-shrinkwrap.json",
      "Cargo.toml",
      "go.mod",
      "go.sum",
      "Gemfile.lock",
      "poetry.lock",
      "uv.lock",
      "requirements-dev.txt",
    ];
    for (const path of manifestPaths) {
      const r = assessGateRisk({
        changes: [{ status: "modified", path }],
        protectedPaths: [],
        apiChanges: [],
        changedLines: 1,
        changedBytes: 10,
      });
      expect(r.tier).toBe("tier2");
      expect(r.reasons).toEqual([`dependency/manifest changed: ${path}`]);
    }

    const infraPaths = [
      ".github/actions/build/action.yml",
      ".gitlab-ci.yml",
      "terraform/main.json",
      "docker-compose.yml",
      "deploy/docker-compose.prod.yaml",
      "modules/net.tf",
      "modules/prod.tfvars",
      "certs/bundle.p12",
      "certs/bundle.pfx",
      "certs/root.crt",
      ".env",
      "apps/web/.env.local",
      "CODEOWNERS",
    ];
    for (const path of infraPaths) {
      const r = assessGateRisk({
        changes: [{ status: "modified", path }],
        protectedPaths: [],
        apiChanges: [],
        changedLines: 1,
        changedBytes: 10,
      });
      expect(r.tier).toBe("tier2");
      expect(r.reasons).toEqual([`ci/infra/security config changed: ${path}`]);
    }

    const authDbPaths = [
      "src/myauth.ts",
      "src/sessions/store.ts",
      "src/jwt-signer.ts",
      "src/rbac-rules.ts",
      "src/database/pool.ts",
      "src/query.sql",
      "src/drizzle/schema.ts",
    ];
    for (const path of authDbPaths) {
      const r = assessGateRisk({
        changes: [{ status: "modified", path }],
        protectedPaths: [],
        apiChanges: [],
        changedLines: 1,
        changedBytes: 10,
      });
      expect(r.tier).toBe("tier2");
      expect(r.reasons).toEqual([`auth/db/migration path changed: ${path}`]);
    }

    // Markdown is doc/test, zero lines and zero bytes stay tier0
    const md = assessGateRisk({
      changes: [{ status: "modified", path: "guide.md" }],
      protectedPaths: [],
      apiChanges: [],
      changedLines: 0,
      changedBytes: 0,
    });
    expect(md).toEqual({
      tier: "tier0",
      reasons: ["small docs/tests-only change"],
      changedPaths: ["guide.md"],
      deletedPaths: [],
      protectedHits: [],
    });

    // Exact tier2 reasons for uninspectedApiPaths (filtering doc/test), public API, deletion, non-UTF-8, protected
    const uninspected = assessGateRisk({
      changes: [{ status: "modified", path: "src/huge.ts" }],
      protectedPaths: [],
      apiChanges: [],
      uninspectedApiPaths: ["src/huge.ts", "docs/ignored.md"],
      changedLines: 1,
      changedBytes: 10,
    });
    expect(uninspected.tier).toBe("tier2");
    expect(uninspected.reasons).toEqual(["public API check skipped (uninspected): src/huge.ts"]);

    const docOnlyUninspected = assessGateRisk({
      changes: [{ status: "modified", path: "docs/note.md" }],
      protectedPaths: [],
      apiChanges: [],
      uninspectedApiPaths: ["docs/note.md"],
      changedLines: 1,
      changedBytes: 10,
    });
    expect(docOnlyUninspected.tier).toBe("tier0");

    // Exact tier1 reasons & negative/boundary checks
    expect(
      assessGateRisk({
        changes: [{ status: "modified", path: "src/code.ts" }],
        protectedPaths: [],
        apiChanges: [],
        changedLines: 500,
        changedBytes: 100_000,
      }).reasons,
    ).toEqual(["code changes outside docs/tests"]);

    expect(
      assessGateRisk({
        changes: Array.from({ length: 11 }, (_, i) => ({
          status: "modified" as const,
          path: `docs/p${i}.md`,
        })),
        protectedPaths: [],
        apiChanges: [],
        changedLines: 10,
        changedBytes: 100,
      }).reasons,
    ).toEqual(["docs/tests change exceeds 10 files"]);

    expect(
      assessGateRisk({
        changes: [{ status: "modified", path: "docs/a.md" }],
        protectedPaths: [],
        apiChanges: [],
        changedLines: -1,
        changedBytes: 10,
      }).reasons,
    ).toEqual(["docs/tests change has unknown line count"]);

    expect(
      assessGateRisk({
        changes: [{ status: "modified", path: "docs/a.md" }],
        protectedPaths: [],
        apiChanges: [],
        changedLines: 301,
        changedBytes: 10,
      }).reasons,
    ).toEqual(["docs/tests change exceeds 300 lines"]);

    expect(
      assessGateRisk({
        changes: [{ status: "modified", path: "docs/a.md" }],
        protectedPaths: [],
        apiChanges: [],
        changedLines: 1,
        changedBytes: -1,
      }).reasons,
    ).toEqual(["docs/tests change has unknown byte size"]);

    expect(
      assessGateRisk({
        changes: [{ status: "modified", path: "docs/a.md" }],
        protectedPaths: [],
        apiChanges: [],
        changedLines: 1,
        changedBytes: 65_537,
      }).reasons,
    ).toEqual(["docs/tests change exceeds 65536 bytes"]);

    expect(
      assessGateRisk({
        changes: [{ status: "added", path: "docs/pic.png", binary: true }],
        protectedPaths: [],
        apiChanges: [],
        changedLines: undefined,
        changedBytes: 100,
      }).reasons,
    ).toEqual(["binary files changed: docs/pic.png"]);

    // Kill remaining risk.ts mutants: unique glob matches, multi-item ", " joins, renamed without oldPath, replacedWithNonFile (#21)
    for (const [path, expectedPrefix] of [
      ["infra/deploy.yaml", "ci/infra/security config changed: "],
      ["src/auth/login.ts", "auth/db/migration path changed: "],
      ["src/permissions/check.ts", "auth/db/migration path changed: "],
      ["migrations/001.ts", "auth/db/migration path changed: "],
    ] as const) {
      const r = assessGateRisk({
        changes: [{ status: "modified", path }],
        protectedPaths: [],
        apiChanges: [],
        changedLines: 1,
        changedBytes: 10,
      });
      expect(r.tier).toBe("tier2");
      expect(r.reasons).toEqual([`${expectedPrefix}${path}`]);
    }

    const multiTier2 = assessGateRisk({
      changes: [
        { status: "modified", path: "package.json" },
        { status: "modified", path: "yarn.lock" },
        { status: "modified", path: "Dockerfile" },
        { status: "modified", path: ".env" },
        { status: "modified", path: "src/auth/a.ts" },
        { status: "modified", path: "src/db/b.ts" },
        { status: "deleted", path: "src/del1.ts" },
        { status: "deleted", path: "src/del2.ts" },
        { status: "modified", path: "x1 [hex:fe]", nonUtf8Path: true },
        { status: "modified", path: "x2 [hex:ff]", nonUtf8Path: true },
        { status: "renamed", path: "docs/no-old.md" },
      ],
      protectedPaths: ["package.json", "yarn.lock"],
      apiChanges: [
        { path: "src/a.ts", name: "a", change: "removed" },
        { path: "src/b.ts", name: "b", change: "added" },
      ],
      uninspectedApiPaths: ["src/u1.ts", "src/u2.ts"],
      changedLines: 1,
      changedBytes: 10,
    });
    expect(multiTier2.deletedPaths).toEqual(["src/del1.ts", "src/del2.ts"]);
    expect(multiTier2.reasons).toEqual([
      "auth/db/migration path changed: src/auth/a.ts, src/db/b.ts",
      "ci/infra/security config changed: .env, Dockerfile",
      "dependency/manifest changed: package.json, yarn.lock",
      "non-UTF-8 paths detected: x1 [hex:fe], x2 [hex:ff]",
      "protected paths touched: package.json, yarn.lock",
      "public API changed: src/a.ts#a(removed), src/b.ts#b(added)",
      "public API check skipped (uninspected): src/u1.ts, src/u2.ts",
      "source files deleted: src/del1.ts, src/del2.ts",
    ]);

    expect(
      assessGateRisk({
        changes: [
          { status: "added", path: "docs/a.png", binary: true },
          { status: "added", path: "docs/b.png", binary: true },
        ],
        protectedPaths: [],
        apiChanges: [],
        changedLines: undefined,
        changedBytes: 100,
      }).reasons,
    ).toEqual(["binary files changed: docs/a.png, docs/b.png"]);

    const symReplaced = assessGateRisk({
      changes: [{ status: "type_changed", path: "src/worker.py", replacedWithNonFile: true }],
      protectedPaths: [],
      apiChanges: [],
      changedLines: 1,
      changedBytes: 10,
    });
    expect(symReplaced.tier).toBe("tier2");
    expect(symReplaced.deletedPaths).toEqual(["src/worker.py"]);

    // Non-renamed entry carrying oldPath does not add oldPath to deletedPaths (kills risk.ts:127)
    const nonRenamedWithOld = assessGateRisk({
      changes: [{ status: "modified", path: "docs/a.md", oldPath: "docs/b.md" }],
      protectedPaths: [],
      apiChanges: [],
      changedLines: 1,
      changedBytes: 10,
    });
    expect(nonRenamedWithOld.deletedPaths).toEqual([]);

    // Codex R2 B3: executable code files under docs/ (e.g. docs/lib.mjs) are NOT tier0 docs
    const docsCodeModified = assessGateRisk({
      changes: [{ status: "modified", path: "docs/lib.mjs" }],
      protectedPaths: [],
      apiChanges: [],
      changedLines: 2,
      changedBytes: 40,
    });
    expect(docsCodeModified.tier).toBe("tier1");
    expect(docsCodeModified.reasons).toEqual(["code changes outside docs/tests"]);

    const docsCodeApiRemoved = assessGateRisk({
      changes: [{ status: "modified", path: "docs/lib.mjs" }],
      protectedPaths: [],
      apiChanges: [{ path: "docs/lib.mjs", name: "helper", change: "removed" }],
      changedLines: 2,
      changedBytes: 40,
    });
    expect(docsCodeApiRemoved.tier).toBe("tier2");
    expect(docsCodeApiRemoved.reasons).toEqual([
      "public API changed: docs/lib.mjs#helper(removed)",
    ]);

    // Codex R2 B1/B8: leading U+FEFF path matches ?test/**
    const bomHit = assessGateRisk({
      changes: [
        { status: "added", path: "\uFEFFtest/a.md" },
        { status: "added", path: "test/a.md" },
      ],
      protectedPaths: ["?test/**"],
      apiChanges: [],
      changedLines: 2,
      changedBytes: 20,
    });
    expect(bomHit.tier).toBe("tier2");
    expect(bomHit.protectedHits).toEqual(["\uFEFFtest/a.md"]);
    expect(bomHit.changedPaths).toEqual(["test/a.md", "\uFEFFtest/a.md"]);
  });

  it("handles review round 3 regressions (#6, #7, #9, #17, #18)", () => {
    // #6: executable scripts under docs/ or *.spec.sh must NOT be tier0
    for (const path of ["docs/build.mjs", "docs/conftest.py", "src/login.spec.sh"]) {
      const r = assessGateRisk({
        changes: [{ status: "modified", path }],
        protectedPaths: [],
        apiChanges: [],
        changedLines: 2,
        changedBytes: 40,
      });
      expect(r.tier).toBe("tier1");
      expect(r.reasons).toEqual(["code changes outside docs/tests"]);
    }

    // #7: case-insensitive matching for built-in tier2 manifest/CI/infra/auth/DB globs
    for (const path of [
      "PACKAGE.JSON",
      "Package.json",
      "dockerfile",
      ".GitHub/workflows/ci.yml",
      "SRC/AUTH/LOGIN.TS",
    ]) {
      const r = assessGateRisk({
        changes: [{ status: "modified", path }],
        protectedPaths: [],
        apiChanges: [],
        changedLines: 1,
        changedBytes: 10,
      });
      expect(r.tier).toBe("tier2");
    }

    // #9 & #17: any symlink addition, retargeting, or replacement escalates to tier2 (never tier0/tier1)
    const docSymAdded = assessGateRisk({
      changes: [{ status: "added", path: "docs/readme.md", symlink: true }],
      protectedPaths: [],
      apiChanges: [],
      changedLines: 1,
      changedBytes: 7,
    });
    expect(docSymAdded.tier).toBe("tier2");
    expect(docSymAdded.reasons).toEqual(["symlink changed: docs/readme.md"]);

    const docSymReplaced = assessGateRisk({
      changes: [
        {
          status: "type_changed",
          path: "docs/readme.md",
          replacedWithNonFile: true,
          symlink: true,
        },
      ],
      protectedPaths: [],
      apiChanges: [],
      changedLines: 1,
      changedBytes: 7,
    });
    expect(docSymReplaced.tier).toBe("tier2");
    expect(docSymReplaced.reasons).toEqual(["symlink changed: docs/readme.md"]);

    const srcSymRetargeted = assessGateRisk({
      changes: [{ status: "modified", path: "src/index.ts", symlink: true }],
      protectedPaths: [],
      apiChanges: [],
      changedLines: 1,
      changedBytes: 10,
    });
    expect(srcSymRetargeted.tier).toBe("tier2");
    expect(srcSymRetargeted.reasons).toEqual(["symlink changed: src/index.ts"]);

    // #18: non-UTF-8 path with matchPath still matches suffix protectedPaths and manifest globs
    const nonUtf8Protected = assessGateRisk({
      changes: [
        {
          status: "modified",
          path: "protected/guard_\uFFFD.ts [hex:70726f7465637465642f67756172645ffe2e7473]",
          matchPath: "protected/guard_\uFFFD.ts",
          nonUtf8Path: true,
        },
        {
          status: "modified",
          path: "dir_\uFFFD/package.json [hex:6469725ffe2f7061636b6167652e6a736f6e]",
          matchPath: "dir_\uFFFD/package.json",
          nonUtf8Path: true,
        },
      ],
      protectedPaths: ["protected/*.ts"],
      apiChanges: [],
      changedLines: 2,
      changedBytes: 20,
    });
    expect(nonUtf8Protected.tier).toBe("tier2");
    expect(nonUtf8Protected.protectedHits).toEqual([
      "protected/guard_\uFFFD.ts [hex:70726f7465637465642f67756172645ffe2e7473]",
    ]);
    expect(
      nonUtf8Protected.reasons.some((r) =>
        r.includes(
          "dependency/manifest changed: dir_\uFFFD/package.json [hex:6469725ffe2f7061636b6167652e6a736f6e]",
        ),
      ),
    ).toBe(true);
  });

  it("handles review round 4 regressions (#24 case-insensitive protectedPaths, #25 mdx and agent instruction md)", () => {
    // #24: case-insensitive protectedPaths matching
    const ciProtected = assessGateRisk({
      changes: [{ status: "modified", path: "SRC/Engine/decide.ts" }],
      protectedPaths: ["src/engine/**"],
      apiChanges: [],
      changedLines: 2,
      changedBytes: 20,
    });
    expect(ciProtected.tier).toBe("tier2");
    expect(ciProtected.protectedHits).toEqual(["SRC/Engine/decide.ts"]);

    // #25: executable .mdx and agent instruction Markdown (AGENTS.md, .claude/commands/*.md) must NOT be tier0
    for (const path of ["src/pages/index.mdx", "AGENTS.md", ".claude/commands/deploy.md"]) {
      const r = assessGateRisk({
        changes: [{ status: "modified", path }],
        protectedPaths: [],
        apiChanges: [],
        changedLines: 2,
        changedBytes: 40,
      });
      expect(r.tier).not.toBe("tier0");
    }
  });

  it("handles review round 5 regressions (#38 agent/dot-dir docs & tests, #46 U+0130 ? wildcard)", () => {
    // #38: variant agent instruction docs, skill/command docs, and dot-dir test files must NOT be tier0
    for (const path of [
      "CLAUDE.local.md",
      "AGENTS.override.md",
      "skills/deploy/SKILL.md",
      "commands/deploy.md",
      "src/instruction.md",
      "src/instructions.md",
      ".claude/hooks/pre.test.mjs",
      ".husky/pre-commit.test.js",
    ]) {
      const r = assessGateRisk({
        changes: [{ status: "modified", path }],
        protectedPaths: [],
        apiChanges: [],
        changedLines: 2,
        changedBytes: 20,
      });
      expect(r.tier).not.toBe("tier0");
    }

    // #46: U+0130 (İ) must still match single-char ? wildcard under case-insensitive protectedPaths
    const dottedI = assessGateRisk({
      changes: [{ status: "modified", path: "\u0130test/a.md" }],
      protectedPaths: ["?test/**"],
      apiChanges: [],
      changedLines: 1,
      changedBytes: 10,
    });
    expect(dottedI.tier).toBe("tier2");
    expect(dottedI.protectedHits).toEqual(["\u0130test/a.md"]);
  });

  it("takes a path for a document or a test by its whole ending, in any case", () => {
    const tierOf = (path: string) =>
      assessGateRisk({
        changes: [{ status: "modified", path }],
        protectedPaths: [],
        apiChanges: [],
        changedLines: 1,
        changedBytes: 10,
      }).tier;
    for (const path of [
      "src/a.test.cts",
      "src/a.TEST.TS",
      "docs/a.jpg",
      "docs/a.PNG",
      "DOCS/a.txt",
      "NOTES.MD",
      "docs/myagents.md",
    ]) {
      expect([path, tierOf(path)]).toEqual([path, "tier0"]);
    }
    for (const path of ["src/a.test.ts.sh", "src/a.spec.xts", "docs/a.txt.sh", "a.txt"]) {
      expect([path, tierOf(path)]).toEqual([path, "tier1"]);
    }
  });

  it("escalates a file replaced by something that is no file, a symlink or not", () => {
    const report = assessGateRisk({
      changes: [
        { status: "type_changed", path: "docs/b.md", replacedWithNonFile: true },
        { status: "modified", path: "docs/a.md", symlink: true },
      ],
      protectedPaths: [],
      apiChanges: [],
      changedLines: 1,
      changedBytes: 7,
    });
    expect(report.tier).toBe("tier2");
    expect(report.reasons).toEqual(["symlink changed: docs/a.md, docs/b.md"]);
  });

  it("reads protected paths as an owner writes them, in any letter case", () => {
    const hitsOf = (entry: string, path: string, matchPath?: string) =>
      assessGateRisk({
        changes: [{ status: "modified", path, matchPath }],
        protectedPaths: [entry],
        apiChanges: [],
      }).protectedHits;
    for (const [entry, path] of [
      ["Config", "config/a/b.md"],
      ["config/", "CONFIG/a.md"],
      ["./Notes.md", "notes.MD"],
      ["*.{MD,txt}", "a.md"],
      ["*.{md,txt}", "a.MD"],
      ["note.[M]d", "NOTE.md"],
      ["app/[ID]", "app/[id]/page.tsx"],
      [".", "a/b.md"],
    ] as const) {
      expect([entry, hitsOf(entry, path)]).toEqual([entry, [path]]);
    }
    expect(hitsOf("config", "configs/a.md")).toEqual([]);
    expect(hitsOf("config", "a/config/b.md")).toEqual([]);
    // Either name of a path that is not UTF-8 is enough.
    expect(hitsOf("config", "[hex:ff]x.md", "config/x.md")).toEqual(["[hex:ff]x.md"]);
    expect(hitsOf("shown", "shown/x.md", "raw/x.md")).toEqual(["shown/x.md"]);
  });

  const tierAndReasons = (path: string) => {
    const report = assessGateRisk({
      changes: [{ status: "modified", path }],
      protectedPaths: [],
      apiChanges: [],
      changedLines: 1,
      changedBytes: 7,
    });
    return [report.tier, ...report.reasons];
  };
  const DEPENDENCY = "dependency/manifest changed";
  const CI = "ci/infra/security config changed";

  it.each([
    "Gemfile",
    "gems.rb",
    "foo.gemspec",
    "pyproject.toml",
    "pdm.lock",
    "Pipfile",
    "Pipfile.lock",
    "requirements.in",
    "requirements-dev.in",
    "requirements.txt",
    "requirements-dev.txt",
    "dev-requirements.txt",
    "setup.py",
    "setup.cfg",
    "environment.yml",
    "environment.yaml",
    "pixi.toml",
    "pixi.lock",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "settings.gradle",
    "settings.gradle.kts",
    "gradle/libs.versions.toml",
    "gradle/wrapper/gradle-wrapper.properties",
    ".mvn/wrapper/maven-wrapper.properties",
    "build.sbt",
    "project/plugins.sbt",
    "composer.json",
    "deno.json",
    "deno.jsonc",
    "deno.lock",
    "go.work",
    "go.work.sum",
    "Package.swift",
    "Podfile",
    "pubspec.yaml",
    "pubspec.lock",
    "mix.exs",
    "rebar.config",
    "flake.nix",
    "foo.csproj",
    "foo.fsproj",
    "foo.vbproj",
    "Directory.Packages.props",
    "packages.config",
    "packages.lock.json",
    "nuget.config",
    "MODULE.bazel",
    "MODULE.bazel.lock",
    "WORKSPACE",
    "WORKSPACE.bazel",
    "vcpkg.json",
    "conanfile.txt",
    "conanfile.py",
    ".npmrc",
    ".yarnrc",
    ".yarnrc.yml",
    ".pnpmfile.cjs",
    "bunfig.toml",
    ".gitmodules",
    ".cargo/config.toml",
  ])("takes %s for a dependency file, at the root, in a package and in any letter case", (name) => {
    for (const path of [name, `packages/a/${name}`, name.toUpperCase()]) {
      expect(tierAndReasons(path)).toEqual(["tier2", `${DEPENDENCY}: ${path}`]);
    }
  });

  it.each([
    ".gitlab-ci.yml",
    ".gitlab-ci.yaml",
    ".travis.yml",
    "azure-pipelines.yml",
    "azure-pipelines-release.yml",
    "azure-pipelines.yaml",
    "bitbucket-pipelines.yml",
    "Jenkinsfile",
    "Jenkinsfile.release",
    ".drone.yml",
    ".woodpecker.yml",
    ".woodpecker.yaml",
    "cloudbuild.yaml",
    "cloudbuild.yml",
    "cloudbuild.json",
    "cloudbuild-prod.yaml",
    "buildspec.yml",
    "buildspec.yaml",
    "buildspec-test.yml",
    "appveyor.yml",
    ".appveyor.yml",
    ".cirrus.yml",
    "action.yml",
    "action.yaml",
    "renovate.json",
    "renovate.json5",
    ".renovaterc",
    ".renovaterc.json",
    ".husky/pre-commit",
    ".husky/_/husky.sh",
    "lefthook.yml",
    "lefthook.toml",
    ".lefthook.yml",
    ".pre-commit-config.yaml",
    "prod.Dockerfile",
    "Containerfile",
    "Containerfile.dev",
    "compose.yml",
    "compose.yaml",
    "compose.prod.yml",
    "compose.prod.yaml",
    ".devcontainer/devcontainer.json",
    ".devcontainer.json",
    ".devcontainer/setup.sh",
  ])(
    "takes %s for something run by itself, at the root, in a package and in any letter case",
    (name) => {
      for (const path of [name, `packages/a/${name}`, name.toUpperCase()]) {
        expect(tierAndReasons(path)).toEqual(["tier2", `${CI}: ${path}`]);
      }
    },
  );

  it.each([
    ".gitlab/ci/build.yml",
    ".gitlab/ci/jobs/test.sh",
    ".circleci/config.yml",
    ".azuredevops/x.yml",
    ".azure-pipelines/x.yml",
    ".buildkite/pipeline.yml",
    ".buildkite/hooks/pre-command",
    ".woodpecker/x.yml",
    ".teamcity/settings.kts",
    ".github/workflows/run.sh",
    ".github/actions/build/index.js",
    ".github/dependabot.yml",
    ".github/dependabot.yaml",
    ".forgejo/workflows/ci.yml",
    ".forgejo/actions/build/index.js",
    ".gitea/workflows/ci.yml",
    ".gitea/actions/build/index.js",
  ])("takes %s for something run by itself, at the root only", (path) => {
    expect(tierAndReasons(path)).toEqual(["tier2", `${CI}: ${path}`]);
    expect(tierAndReasons(path.toUpperCase())).toEqual(["tier2", `${CI}: ${path.toUpperCase()}`]);
    expect(tierAndReasons(`packages/a/${path}`)).toEqual([
      "tier1",
      "code changes outside docs/tests",
    ]);
  });

  it.each([
    ".claude/settings.json",
    ".claude/settings.local.json",
    ".claude/hooks/pre.sh",
    ".claude/hooks/README.md",
    ".claude/commands/deploy.md",
    ".claude/skills/deploy/SKILL.md",
    ".claude/agents/reviewer.md",
    ".claude/plugins/a/notes.md",
    ".claude/statusline.sh",
    ".claude/rules/check.sh",
    ".mcp.json",
    ".claude/rules/.claude/hooks/a.md",
    ".claude/hooks/a\nb.md",
    ".claude-plugin/plugin.json",
    ".claude-plugin/notes.md",
  ])("takes %j for what the next one's Claude runs, wherever it is", (name) => {
    for (const path of [name, `packages/a/${name}`, name.toUpperCase()]) {
      expect(tierAndReasons(path)).toEqual(["tier2", `Claude runs this by itself: ${path}`]);
      expect(isRunByClaude(path)).toBe(true);
    }
  });

  it("names each of what the next one's Claude runs", () => {
    const report = assessGateRisk({
      changes: [".mcp.json", ".claude/settings.json"].map((path) => ({ status: "modified", path })),
      protectedPaths: [],
      apiChanges: [],
      changedLines: 2,
      changedBytes: 14,
    });
    expect(report.reasons).toEqual([
      "Claude runs this by itself: .claude/settings.json, .mcp.json",
    ]);
  });

  it.each([
    ".claude/rules/style.md",
    ".claude/rules/web/commands.md",
    ".claude/CLAUDE.md",
    "packages/a/.claude/rules/style.md",
    "src/.claude-notes/settings.json",
    "src/claude/settings.json",
    "docs/mcp.json",
    ".claude/rules/.claude/style.md",
    "src/claude-plugin/plugin.json",
  ])("takes %s for no such thing", (path) => {
    expect(tierAndReasons(path)).toEqual(["tier1", "code changes outside docs/tests"]);
    expect(isRunByClaude(path)).toBe(false);
  });

  it.each([
    "src/action.ts",
    "src/actions/create.yml",
    "src/transaction.yml",
    "src/compose.ts",
    "src/composer.ts",
    "src/setup.ts",
    "src/setup.py.ts",
    "src/setup.json",
    "src/environment.ts",
    "src/environments.yml",
    "src/requirements.ts",
    "src/requirements.md.ts",
    "src/workspace.ts",
    "src/workspace/index.ts",
    "src/package.swift.ts",
    "src/pipeline.yml",
    "src/pipelines/a.yml",
    "src/renovate.ts",
    "src/husky/index.ts",
    "src/conanfile.ts",
    "src/deno.ts",
    "src/flake.ts",
    "src/build.ts",
    "src/plugins.sbt",
    "src/x.versions.toml",
    "src/config.toml",
    "config.yml",
    "config/app.yaml",
    "nuget.ts",
    "src/gemfile.ts",
    "src/foo.cs",
    "src/dockerfile-parser/index.ts",
    ".github/ISSUE_TEMPLATE/bug.yml",
    ".github/labels.yml",
    ".gitlab/issue_templates/bug.txt",
    ".forgejo/labels.yml",
    ".gitea/labels.yml",
    ".cargo/audit.toml",
    "vercel.json",
    "netlify.toml",
    "Makefile",
    ".vscode/settings.json",
    ".editorconfig",
    "id_rsa",
    ".netrc",
    "AGENTS.md",
    "CLAUDE.md",
  ])("leaves %s, which only looks like one of them, at tier1", (path) => {
    expect(tierAndReasons(path)).toEqual(["tier1", "code changes outside docs/tests"]);
  });
});
