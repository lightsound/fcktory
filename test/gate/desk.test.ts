import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import { drive } from "../../src/engine/drive.ts";
import {
  AiExecutor,
  BrokerHost,
  GateDesk,
  MapSource,
  Secrets,
  Shipper,
  ToolRunner,
} from "../../src/engine/services.ts";
import { startRun } from "../../src/engine/start.ts";
import { liveGateDeskLayer } from "../../src/gate/desk.ts";
import { compileGraph, loop, seq, step } from "../../src/ir/dsl.ts";
import { readRunEvents } from "../../src/store/events.ts";
import { seal } from "../../src/store/executions.ts";
import { factoryApiLayer } from "../../src/stream/server.ts";
import { EMPTY_TREE, TreeStore, treeStoreLayer } from "../../src/tree/store.ts";
import { ENV } from "../support/hand-log.ts";
import { type Store, webHandler, withStore } from "../support/harness.ts";
import { customAi, NON_ANTHROPIC_CAST, STRICT_OBJ } from "../support/sim-plans.ts";

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const fresh = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fck-gate-desk-")));
  roots.push(root);
  return root;
};

const writeFiles = (dir: string, files: Readonly<Record<string, string>>) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
};

const snapshotDir = (
  gitDir: string,
  scratch: string,
  files: Readonly<Record<string, string>>,
  base = EMPTY_TREE,
  workDir?: string,
) => {
  const dir = workDir ?? mkdtempSync(join(scratch, "snap-"));
  writeFiles(dir, files);
  return Effect.runPromise(
    Effect.flatMap(TreeStore, (store) => store.snapshot(dir, base)).pipe(
      Effect.provide(treeStoreLayer({ gitDir, scratch })),
    ),
  );
};

const GATE_NODE = {
  kind: "gate" as const,
  id: "review",
  label: "review",
  station: "control_tower" as const,
  portJsonSchemas: { approve: STRICT_OBJ, pushback: STRICT_OBJ },
};

const FINDINGS = {
  v: 1,
  agreed: [],
  solo: ["x#0"],
  contested: [],
  groups: [{ kind: "solo", members: ["x#0"] }],
  unread: [],
  unstructured: [],
} as const;
const MISSING = {
  parts: [
    { nodeId: "review_b", scope: [], why: "quota_exhausted", vendor: "openai", model: "gpt" },
  ],
} as const;

describe("liveGateDeskLayer with real bare TreeStore", () => {
  it("focuses diff on base in round 1 and on previousApprovedTreeSha in round 2 while assessing full risk", async () => {
    const root = fresh();
    const gitDir = join(root, "trees.git");
    const scratch = join(root, "scratch");
    const reportsDir = join(root, "reports");
    mkdirSync(scratch, { recursive: true });

    const base = await snapshotDir(gitDir, scratch, {
      "src/math.ts": "export function add(a: number, b: number) { return a - b; }\n",
      "docs/readme.md": "# Math\n",
    });
    const tree1 = await snapshotDir(gitDir, scratch, {
      "src/math.ts": "export function add(a: number, b: number) { return a + b; }\n",
      "docs/readme.md": "# Math\n",
    });
    const tree2 = await snapshotDir(gitDir, scratch, {
      "src/math.ts": "export function add(a: number, b: number) { return a + b; }\n",
      "docs/readme.md": "# Math\n\nUpdated docs.\n",
    });

    const lines: Array<Record<string, unknown>> = [];
    const layer = liveGateDeskLayer({
      reportsDir,
      say: (line) => Effect.sync(() => void lines.push(line)),
    }).pipe(Layer.provideMerge(treeStoreLayer({ gitDir, scratch })));

    const { round1, round1Again, round2 } = await Effect.runPromise(
      Effect.gen(function* () {
        const desk = yield* GateDesk;
        const fakeState = (asOfSeq: number) =>
          ({
            run: { runId: "gate-run-1", asOfSeq },
          }) as unknown as Parameters<NonNullable<GateDesk["Service"]["prepare"]>>[0]["state"];

        const req1 = {
          scope: [],
          state: fakeState(5),
          node: GATE_NODE,
          gateId: "gate_r1",
          options: ["approve", "pushback"],
          sourceTreeSha: tree1,
          policyDigest: "pol-1",
          baseTreeSha: base,
          protectedPaths: ["test/**"],
        };
        const round1 = yield* desk.prepare!(req1);
        // Idempotent prepare on retry before gate.opened
        const round1Again = yield* desk.prepare!(req1);

        const round2 = yield* desk.prepare!({
          scope: [],
          state: fakeState(12),
          node: GATE_NODE,
          gateId: "gate_r2",
          options: ["approve", "pushback"],
          sourceTreeSha: tree2,
          previousApprovedTreeSha: tree1,
          policyDigest: "pol-1",
          baseTreeSha: base,
          protectedPaths: ["test/**"],
        });

        yield* desk.present({
          scope: [],
          state: fakeState(13),
          node: GATE_NODE,
          gateId: "gate_r2",
          options: ["approve", "pushback"],
          sourceTreeSha: tree2,
          previousApprovedTreeSha: tree1,
          policyDigest: "pol-1",
          risk: round2.risk,
          sharedVendors: ["anthropic"],
          missing: MISSING,
          findings: FINDINGS,
          diffArtifact: round2.diffArtifact,
        });

        return { round1, round1Again, round2 };
      }).pipe(Effect.provide(layer)),
    );

    // Pin refs exist and match trees
    expect(
      execFileSync("git", ["--git-dir", gitDir, "rev-parse", "refs/fcktory/pins/gate-run-1/6"], {
        encoding: "utf8",
      }).trim(),
    ).toBe(tree1);
    expect(
      execFileSync("git", ["--git-dir", gitDir, "rev-parse", "refs/fcktory/pins/gate-run-1/13"], {
        encoding: "utf8",
      }).trim(),
    ).toBe(tree2);

    // Idempotent prepare produces identical output
    expect(round1Again).toEqual(round1);

    // Round 1: implementation-only change in src/math.ts -> tier1, base diff
    expect(round1.risk).toMatchObject({
      tier: "tier1",
      changedPaths: ["src/math.ts"],
      deletedPaths: [],
      protectedHits: [],
    });
    expect(round1.diffArtifact).toMatchObject({
      kind: "git_diff",
      mimeType: "text/x-diff",
      subjectTreeSha: tree1,
    });
    expect(round1.diffArtifact!.summary80).toContain("ベースからの差分");
    const diff1Path = fileURLToPath(round1.diffArtifact!.uri);
    const diff1Bytes = readFileSync(diff1Path);
    expect(diff1Bytes.length).toBe(round1.diffArtifact!.byteSize);
    expect(createHash("sha256").update(diff1Bytes).digest("hex")).toBe(round1.diffArtifact!.sha256);
    expect(diff1Bytes.toString("utf8")).toContain("src/math.ts");

    // Round 2: focus diff is ONLY tree1 -> tree2 (docs/readme.md), NOT src/math.ts!
    expect(round2.diffArtifact!.summary80).toContain("前回承認からの差分");
    expect(round2.diffArtifact!.subjectTreeSha).toBe(tree2);
    const diff2Text = readFileSync(fileURLToPath(round2.diffArtifact!.uri), "utf8");
    expect(diff2Text).toContain("docs/readme.md");
    expect(diff2Text).not.toContain("src/math.ts");
    // Risk still evaluates full base -> tree2 change (so src/math.ts keeps it tier1, not tier0)
    expect(round2.risk).toMatchObject({
      tier: "tier1",
      changedPaths: ["docs/readme.md", "src/math.ts"],
      deletedPaths: [],
      protectedHits: [],
    });

    // present emits all recorded card fields
    expect(lines).toHaveLength(1);
    // Before the risk, however low that is.
    const keys = Object.keys(lines[0]!);
    expect(keys.indexOf("missing")).toBeLessThan(keys.indexOf("risk"));
    expect(keys.indexOf("findings")).toBeLessThan(keys.indexOf("risk"));
    expect(lines[0]).toMatchObject({
      event: "gate.opened",
      runId: "gate-run-1",
      gateId: "gate_r2",
      nodeId: "review",
      options: ["approve", "pushback"],
      sourceTreeSha: tree2,
      previousApprovedTreeSha: tree1,
      policyDigest: "pol-1",
      risk: round2.risk,
      sharedVendors: ["anthropic"],
      missing: MISSING,
      findings: FINDINGS,
      diffArtifact: round2.diffArtifact,
    });
  });

  it("detects rename hits on protectedPaths (both old and new paths) and public API changes as tier2", async () => {
    const root = fresh();
    const gitDir = join(root, "trees.git");
    const scratch = join(root, "scratch");
    const reportsDir = join(root, "reports");
    mkdirSync(scratch, { recursive: true });

    const body = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`).join("\n") + "\n";
    const base = await snapshotDir(gitDir, scratch, {
      "protected/guard.ts": `${body}export const guard = 1;\n`,
      "src/api.ts": "export function compute(x: number) { return x * 2; }\n",
    });
    const renamed = await snapshotDir(gitDir, scratch, {
      "src/renamed-guard.ts": `${body}export const guard = 1;\n`,
      "src/api.ts": "export const compute = (x: number) => x * 2;\n",
    });

    const layer = liveGateDeskLayer({
      reportsDir,
      say: () => Effect.void,
    }).pipe(Layer.provideMerge(treeStoreLayer({ gitDir, scratch })));

    const prepared = await Effect.runPromise(
      Effect.flatMap(GateDesk, (desk) =>
        desk.prepare!({
          scope: [],
          state: { run: { runId: "rename-run", asOfSeq: 2 } } as unknown as Parameters<
            NonNullable<GateDesk["Service"]["prepare"]>
          >[0]["state"],
          node: GATE_NODE,
          gateId: "gate_r1",
          options: ["approve"],
          sourceTreeSha: renamed,
          policyDigest: "pol-2",
          baseTreeSha: base,
          protectedPaths: ["protected/**"],
        }),
      ).pipe(Effect.provide(layer)),
    );

    expect(prepared.risk!.tier).toBe("tier2");
    expect(prepared.risk!.protectedHits).toContain("protected/guard.ts");
    expect(prepared.risk!.reasons.some((r) => r.includes("public API"))).toBe(true);
    expect(
      prepared.risk!.reasons.some((r) => r.includes("protected/guard.ts#guard(removed)")),
    ).toBe(true);
    expect(
      prepared.risk!.reasons.some((r) => r.includes("src/api.ts#compute(signature_changed)")),
    ).toBe(true);
  });

  it("escalates renaming a public API source file into docs/tests to tier2 as removed public API", async () => {
    const root = fresh();
    const gitDir = join(root, "trees.git");
    const scratch = join(root, "scratch");
    const reportsDir = join(root, "reports");
    mkdirSync(scratch, { recursive: true });

    const body = `${Array.from({ length: 10 }, (_, i) => `const v${i} = ${i};`).join("\n")}\nexport const pub = 1;\n`;
    const base = await snapshotDir(gitDir, scratch, { "src/public.ts": body });
    const moved = await snapshotDir(gitDir, scratch, { "test/public.test.ts": body });

    const layer = liveGateDeskLayer({
      reportsDir,
      say: () => Effect.void,
    }).pipe(Layer.provideMerge(treeStoreLayer({ gitDir, scratch })));

    const prepared = await Effect.runPromise(
      Effect.flatMap(GateDesk, (desk) =>
        desk.prepare!({
          scope: [],
          state: { run: { runId: "rename-api-doc", asOfSeq: 1 } } as unknown as Parameters<
            NonNullable<GateDesk["Service"]["prepare"]>
          >[0]["state"],
          node: GATE_NODE,
          gateId: "gate_r1",
          options: ["approve"],
          sourceTreeSha: moved,
          policyDigest: "pol-2b",
          baseTreeSha: base,
          protectedPaths: [],
        }),
      ).pipe(Effect.provide(layer)),
    );

    expect(prepared.risk!.tier).toBe("tier2");
    expect(prepared.risk!.reasons.some((r) => r.includes("src/public.ts#pub(removed)"))).toBe(true);
  });

  it("escalates non-JS source rename to docs/junk as tier2 and binary docs/test changes as tier1 (#4, #5, #10, #11)", async () => {
    const root = fresh();
    const gitDir = join(root, "trees.git");
    const scratch = join(root, "scratch");
    const reportsDir = join(root, "reports");
    mkdirSync(scratch, { recursive: true });

    const pyBody = `${Array.from({ length: 12 }, (_, i) => `x_${i} = ${i}`).join("\n")}\n`;
    const base = await snapshotDir(gitDir, scratch, { "src/auth.py": pyBody });
    const movedToDoc = await snapshotDir(gitDir, scratch, { "docs/auth.md": pyBody });

    const binBase = await snapshotDir(gitDir, scratch, { "docs/keep.md": "ok\n" });
    const binDir = mkdtempSync(join(scratch, "bin-"));
    writeFiles(binDir, { "docs/keep.md": "ok\n" });
    writeFileSync(join(binDir, "docs/payload.bin"), Buffer.from([0, 1, 2, 3, 0xff, 0xfe, 0x00]));
    const binHead = await Effect.runPromise(
      Effect.flatMap(TreeStore, (store) => store.snapshot(binDir, binBase)).pipe(
        Effect.provide(treeStoreLayer({ gitDir, scratch })),
      ),
    );

    const layer = liveGateDeskLayer({
      reportsDir,
      say: () => Effect.void,
    }).pipe(Layer.provideMerge(treeStoreLayer({ gitDir, scratch })));

    const [renameRes, binRes] = await Effect.runPromise(
      Effect.flatMap(GateDesk, (desk) =>
        Effect.all([
          desk.prepare!({
            scope: [],
            state: { run: { runId: "py-rename", asOfSeq: 1 } } as unknown as Parameters<
              NonNullable<GateDesk["Service"]["prepare"]>
            >[0]["state"],
            node: GATE_NODE,
            gateId: "gate_r1",
            options: ["approve"],
            sourceTreeSha: movedToDoc,
            policyDigest: "pol-py",
            baseTreeSha: base,
            protectedPaths: [],
          }),
          desk.prepare!({
            scope: [],
            state: { run: { runId: "bin-doc", asOfSeq: 1 } } as unknown as Parameters<
              NonNullable<GateDesk["Service"]["prepare"]>
            >[0]["state"],
            node: GATE_NODE,
            gateId: "gate_r1",
            options: ["approve"],
            sourceTreeSha: binHead,
            policyDigest: "pol-bin",
            baseTreeSha: binBase,
            protectedPaths: [],
          }),
        ]),
      ).pipe(Effect.provide(layer)),
    );

    expect(renameRes.risk!.tier).toBe("tier2");
    expect(renameRes.risk!.deletedPaths).toContain("src/auth.py");
    expect(binRes.risk!.tier).toBe("tier1");
    expect(binRes.risk!.reasons.some((r) => r.includes("binary files changed"))).toBe(true);
    expect(binRes.diffArtifact!.summary80).toContain("binary");
  });

  it("handles B1/B3/B7/B8/N1/N3 end-to-end in real bare Git (non-UTF-8 paths, 10k-deep & 130k exports, 2 MiB doc, rename newPath hit)", async () => {
    const root = fresh();
    const gitDir = join(root, "trees.git");
    const scratch = join(root, "scratch");
    const reportsDir = join(root, "reports");
    mkdirSync(scratch, { recursive: true });

    const layer = liveGateDeskLayer({
      reportsDir,
      say: () => Effect.void,
    }).pipe(Layer.provideMerge(treeStoreLayer({ gitDir, scratch })));

    const runPrepare = (
      runId: string,
      baseTreeSha: string,
      sourceTreeSha: string,
      protectedPaths: ReadonlyArray<string> = [],
    ) =>
      Effect.runPromise(
        Effect.flatMap(GateDesk, (desk) =>
          desk.prepare!({
            scope: [],
            state: { run: { runId, asOfSeq: 1 } } as unknown as Parameters<
              NonNullable<GateDesk["Service"]["prepare"]>
            >[0]["state"],
            node: GATE_NODE,
            gateId: "gate_r1",
            options: ["approve"],
            sourceTreeSha,
            policyDigest: "pol-codex",
            baseTreeSha,
            protectedPaths,
          }),
        ).pipe(Effect.provide(layer)),
      );

    // N1: 2 MiB single-line Markdown must NOT be tier0
    const mdBase = await snapshotDir(gitDir, scratch, { "docs/big.md": "a\n" });
    const mdHead = await snapshotDir(gitDir, scratch, {
      "docs/big.md": `${"x".repeat(2 * 1024 * 1024)}\n`,
    });
    const mdRes = await runPrepare("n1-big-md", mdBase, mdHead);
    expect(mdRes.risk!.tier).toBe("tier1");

    // B7: 10k-deep destructuring and 130k export var must fail-closed to tier2 without RangeError
    const deepBase = await snapshotDir(gitDir, scratch, { "src/deep.ts": "export const x = 1;\n" });
    const deepHead = await snapshotDir(gitDir, scratch, {
      "src/deep.ts": `export const ${"{ a: ".repeat(10_000)}x${" }".repeat(10_000)} = obj;\n`,
    });
    const deepRes = await runPrepare("b7-deep", deepBase, deepHead);
    expect(deepRes.risk!.tier).toBe("tier2");

    const manyBase = await snapshotDir(gitDir, scratch, { "src/many.ts": "export var v0 = 1;\n" });
    const manyHead = await snapshotDir(gitDir, scratch, {
      "src/many.ts": `export var ${Array.from({ length: 130_000 }, (_, i) => `v${i}`).join(",")};\n`,
    });
    const manyRes = await runPrepare("b7-many", manyBase, manyHead);
    expect(manyRes.risk!.tier).toBe("tier2");

    // N3: rename where ONLY newPath matches protectedPaths
    const body = `${Array.from({ length: 12 }, (_, i) => `line_${i}`).join("\n")}\n`;
    const renBase = await snapshotDir(gitDir, scratch, { "docs/normal.md": body });
    const renHead = await snapshotDir(gitDir, scratch, { "protected/new-target.md": body });
    const renRes = await runPrepare("n3-ren-new", renBase, renHead, ["protected/**"]);
    expect(renRes.risk!.tier).toBe("tier2");
    expect(renRes.risk!.protectedHits).toEqual(["protected/new-target.md"]);
    expect(renRes.risk!.reasons.some((r) => r.includes("protected/new-target.md"))).toBe(true);

    // B8: two non-UTF-8 paths x<FE>.md and x<FF>.md created directly in bare Git via mktree -z
    const blobSha = execFileSync("git", ["--git-dir", gitDir, "hash-object", "-w", "--stdin"], {
      input: "hello\n",
      encoding: "utf8",
    }).trim();
    const mktreeInput = Buffer.concat([
      Buffer.from(`100644 blob ${blobSha}\t`),
      Buffer.from([0x78, 0xfe, 0x2e, 0x6d, 0x64, 0x00]),
      Buffer.from(`100644 blob ${blobSha}\t`),
      Buffer.from([0x78, 0xff, 0x2e, 0x6d, 0x64, 0x00]),
    ]);
    const nonUtf8Tree = execFileSync("git", ["--git-dir", gitDir, "mktree", "-z"], {
      input: mktreeInput,
      encoding: "utf8",
    }).trim();
    const nonUtf8Res = await runPrepare("b8-nonutf8", nonUtf8Tree, EMPTY_TREE);
    expect(nonUtf8Res.risk!.tier).toBe("tier2");
    expect(nonUtf8Res.risk!.deletedPaths).toHaveLength(2);
    expect(nonUtf8Res.risk!.reasons.some((r) => r.includes("non-UTF-8"))).toBe(true);

    // #21: replacing a regular production file with a symlink (mode 120000) escalates to tier2
    // and never reads symlink target text as JS/TS source code
    const symBase = await snapshotDir(gitDir, scratch, {
      "src/worker.py": "def run(): return True\n",
      "src/worker.ts": "export function verifyToken() { return true; }\n",
    });
    const symDir = mkdtempSync(join(scratch, "sym-"));
    mkdirSync(join(symDir, "src"), { recursive: true });
    const { symlinkSync } = await import("node:fs");
    symlinkSync("/nonexistent", join(symDir, "src/worker.py"));
    symlinkSync("export function verifyToken() {}", join(symDir, "src/worker.ts"));
    const symHead = await Effect.runPromise(
      Effect.flatMap(TreeStore, (store) => store.snapshot(symDir, symBase)).pipe(
        Effect.provide(treeStoreLayer({ gitDir, scratch })),
      ),
    );
    const symRes = await runPrepare("r2-21-symlink", symBase, symHead);
    expect(symRes.risk!.tier).toBe("tier2");
    expect(symRes.risk!.deletedPaths).toEqual(["src/worker.py", "src/worker.ts"]);
    expect(symRes.risk!.reasons.some((r) => r.includes("src/worker.ts#verifyToken(removed)"))).toBe(
      true,
    );

    // Codex R2 B1/B8: real Git leading U+FEFF path coexisting with non-BOM path hits ?test/**
    const docBlob = execFileSync("git", ["--git-dir", gitDir, "hash-object", "-w", "--stdin"], {
      input: "# doc\n",
      encoding: "utf8",
    }).trim();
    const subTree = execFileSync("git", ["--git-dir", gitDir, "mktree", "-z"], {
      input: Buffer.from(`100644 blob ${docBlob}\ta.md\0`),
      encoding: "utf8",
    }).trim();
    const bomTree = execFileSync("git", ["--git-dir", gitDir, "mktree", "-z"], {
      input: Buffer.concat([
        Buffer.from(`040000 tree ${subTree}\ttest\0`),
        Buffer.from(`040000 tree ${subTree}\t`),
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from("test\0"),
      ]),
      encoding: "utf8",
    }).trim();
    const bomRes = await runPrepare("r2-codex-bom", EMPTY_TREE, bomTree, ["?test/**"]);
    expect(bomRes.risk!.tier).toBe("tier2");
    expect(bomRes.risk!.changedPaths).toEqual(["test/a.md", "\uFEFFtest/a.md"]);
    expect(bomRes.risk!.protectedHits).toEqual(["\uFEFFtest/a.md"]);
    expect(bomRes.risk!.reasons).toEqual(["protected paths touched: \uFEFFtest/a.md"]);

    // Codex R2 B3: alias target swap, object return type change, and docs/lib.mjs export removal
    const b3Base = await snapshotDir(gitDir, scratch, {
      "src/alias.ts": "const a = 1; const c = 2;\nexport { a as b };\n",
      "src/ret.ts": "export function getUser(): { id: number } { return { id: 1 }; }\n",
      "index.mjs": 'export * from "./docs/lib.mjs";\n',
      "docs/lib.mjs": "export const helper = 1;\nexport const keep = 2;\n",
    });
    const b3AliasHead = await snapshotDir(gitDir, scratch, {
      "src/alias.ts": "const a = 1; const c = 2;\nexport { c as b };\n",
      "src/ret.ts": "export function getUser(): { id: number } { return { id: 1 }; }\n",
      "index.mjs": 'export * from "./docs/lib.mjs";\n',
      "docs/lib.mjs": "export const helper = 1;\nexport const keep = 2;\n",
    });
    const b3RetHead = await snapshotDir(gitDir, scratch, {
      "src/alias.ts": "const a = 1; const c = 2;\nexport { a as b };\n",
      "src/ret.ts": "export function getUser(): {} { return {}; }\n",
      "index.mjs": 'export * from "./docs/lib.mjs";\n',
      "docs/lib.mjs": "export const helper = 1;\nexport const keep = 2;\n",
    });
    const b3DocsLibHead = await snapshotDir(gitDir, scratch, {
      "src/alias.ts": "const a = 1; const c = 2;\nexport { a as b };\n",
      "src/ret.ts": "export function getUser(): { id: number } { return { id: 1 }; }\n",
      "index.mjs": 'export * from "./docs/lib.mjs";\n',
      "docs/lib.mjs": "export const keep = 2;\n",
    });

    const aliasRes = await runPrepare("r2-codex-alias", b3Base, b3AliasHead);
    expect(aliasRes.risk!.tier).toBe("tier2");
    expect(aliasRes.risk!.reasons).toEqual([
      "public API changed: src/alias.ts#b(signature_changed)",
    ]);

    const retRes = await runPrepare("r2-codex-ret", b3Base, b3RetHead);
    expect(retRes.risk!.tier).toBe("tier2");
    expect(retRes.risk!.reasons).toEqual([
      "public API changed: src/ret.ts#getUser(signature_changed)",
    ]);

    const docsLibRes = await runPrepare("r2-codex-docs-lib", b3Base, b3DocsLibHead);
    expect(docsLibRes.risk!.tier).toBe("tier2");
    expect(docsLibRes.risk!.reasons).toEqual(["public API changed: docs/lib.mjs#helper(removed)"]);

    // Review round 3 (#9, #17): symlink added under docs/, replaced under docs/, retargeted under src/
    const symDocBase = await snapshotDir(gitDir, scratch, { "docs/keep.md": "# keep\n" });
    const symDocAddDir = mkdtempSync(join(scratch, "sym-doc-add-"));
    writeFiles(symDocAddDir, { "docs/keep.md": "# keep\n" });
    symlinkSync("../.env", join(symDocAddDir, "docs/readme.md"));
    const symDocAddTree = await Effect.runPromise(
      Effect.flatMap(TreeStore, (store) => store.snapshot(symDocAddDir, symDocBase)).pipe(
        Effect.provide(treeStoreLayer({ gitDir, scratch })),
      ),
    );
    const symDocAddRes = await runPrepare("r3-17-doc-sym-add", symDocBase, symDocAddTree);
    expect(symDocAddRes.risk!.tier).toBe("tier2");
    expect(symDocAddRes.risk!.reasons).toEqual(["symlink changed: docs/readme.md"]);

    const symSrcBaseDir = mkdtempSync(join(scratch, "sym-src-base-"));
    mkdirSync(join(symSrcBaseDir, "src"), { recursive: true });
    symlinkSync("./a.ts", join(symSrcBaseDir, "src/index.ts"));
    const symSrcBase = await Effect.runPromise(
      Effect.flatMap(TreeStore, (store) => store.snapshot(symSrcBaseDir, EMPTY_TREE)).pipe(
        Effect.provide(treeStoreLayer({ gitDir, scratch })),
      ),
    );
    const symSrcHeadDir = mkdtempSync(join(scratch, "sym-src-head-"));
    mkdirSync(join(symSrcHeadDir, "src"), { recursive: true });
    symlinkSync("./b.ts", join(symSrcHeadDir, "src/index.ts"));
    const symSrcHead = await Effect.runPromise(
      Effect.flatMap(TreeStore, (store) => store.snapshot(symSrcHeadDir, symSrcBase)).pipe(
        Effect.provide(treeStoreLayer({ gitDir, scratch })),
      ),
    );
    const symSrcRetargetRes = await runPrepare("r3-9-src-sym-retarget", symSrcBase, symSrcHead);
    expect(symSrcRetargetRes.risk!.tier).toBe("tier2");
    expect(symSrcRetargetRes.risk!.reasons).toEqual(["symlink changed: src/index.ts"]);

    // Review round 3 (#18): non-UTF-8 path matches suffix protectedPaths ("protected/*.ts") and **/package.json
    const nonUtf8ProtSub = execFileSync("git", ["--git-dir", gitDir, "mktree", "-z"], {
      input: Buffer.concat([
        Buffer.from(`100644 blob ${blobSha}\tguard_`),
        Buffer.from([0xfe]),
        Buffer.from(".ts\0"),
      ]),
      encoding: "utf8",
    }).trim();
    const nonUtf8PkgSub = execFileSync("git", ["--git-dir", gitDir, "mktree", "-z"], {
      input: Buffer.from(`100644 blob ${blobSha}\tpackage.json\0`),
      encoding: "utf8",
    }).trim();
    const nonUtf8SuffixTree = execFileSync("git", ["--git-dir", gitDir, "mktree", "-z"], {
      input: Buffer.concat([
        Buffer.from(`040000 tree ${nonUtf8ProtSub}\tprotected\0`),
        Buffer.from(`040000 tree ${nonUtf8PkgSub}\tdir_`),
        Buffer.from([0xfe]),
        Buffer.from("\0"),
      ]),
      encoding: "utf8",
    }).trim();
    const nonUtf8SuffixRes = await runPrepare(
      "r3-18-nonutf8-suffix",
      EMPTY_TREE,
      nonUtf8SuffixTree,
      ["protected/*.ts"],
    );
    expect(nonUtf8SuffixRes.risk!.tier).toBe("tier2");
    expect(nonUtf8SuffixRes.risk!.protectedHits).toHaveLength(1);
    expect(nonUtf8SuffixRes.risk!.protectedHits[0]).toContain("protected/guard_");
    expect(
      nonUtf8SuffixRes.risk!.reasons.some((r) => r.includes("dependency/manifest changed:")),
    ).toBe(true);
  });

  it("truncates oversized unified diffs cleanly and records matching sha256 and byteSize", async () => {
    const root = fresh();
    const gitDir = join(root, "trees.git");
    const scratch = join(root, "scratch");
    const reportsDir = join(root, "reports");
    mkdirSync(scratch, { recursive: true });

    const base = await snapshotDir(gitDir, scratch, { "docs/a.md": "a\n" });
    const head = await snapshotDir(gitDir, scratch, {
      "docs/a.md": `a\n${"line of text 0123456789\n".repeat(40)}`,
    });

    const layer = liveGateDeskLayer({
      reportsDir,
      say: () => Effect.void,
      maxDiffBytes: 120,
    }).pipe(Layer.provideMerge(treeStoreLayer({ gitDir, scratch })));

    const prepared = await Effect.runPromise(
      Effect.flatMap(GateDesk, (desk) =>
        desk.prepare!({
          scope: [],
          state: { run: { runId: "trunc-run", asOfSeq: 1 } } as unknown as Parameters<
            NonNullable<GateDesk["Service"]["prepare"]>
          >[0]["state"],
          node: GATE_NODE,
          gateId: "gate_r1",
          options: ["approve"],
          sourceTreeSha: head,
          policyDigest: "pol-3",
          baseTreeSha: base,
          protectedPaths: [],
        }),
      ).pipe(Effect.provide(layer)),
    );

    const bytes = readFileSync(fileURLToPath(prepared.diffArtifact!.uri));
    expect(bytes.toString("utf8")).toContain("[fcktory: diff truncated");
    expect(bytes.length).toBe(prepared.diffArtifact!.byteSize);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(prepared.diffArtifact!.sha256);
    expect(prepared.diffArtifact!.summary80!.length).toBeLessThanOrEqual(80);
  });

  it("integrates with drive across two human rounds so round 2 uses previousApprovedTreeSha", async () => {
    const root = fresh();
    const gitDir = join(root, "trees.git");
    const scratch = join(root, "scratch");
    const reportsDir = join(root, "reports");
    mkdirSync(scratch, { recursive: true });

    const base = await snapshotDir(gitDir, scratch, {
      "src/app.ts": "export function v() { return 0; }\n",
      "docs/changelog.md": "# Log\n",
    });
    const round1Tree = await snapshotDir(gitDir, scratch, {
      "src/app.ts": "export function v() { return 1; }\n",
      "docs/changelog.md": "# Log\n",
    });
    const round2Tree = await snapshotDir(gitDir, scratch, {
      "src/app.ts": "export function v() { return 1; }\n",
      "docs/changelog.md": "# Log\n- v1\n",
    });

    const flow = loop(
      { id: "L", maxAuto: 1, maxHuman: 2, maxTotal: 4, stallFingerprints: 1 },
      seq(
        step(customAi("impl", "@codex_dev")),
        step({
          kind: "gate",
          id: "review",
          label: "review",
          station: "control_tower",
          portJsonSchemas: { approve: STRICT_OBJ, pushback: STRICT_OBJ },
        }),
        step({
          kind: "gate",
          id: "final",
          label: "final",
          station: "control_tower",
          portJsonSchemas: { approve: STRICT_OBJ, pushback: STRICT_OBJ },
        }),
      ),
      { repeatOn: ["pushback"] },
    );

    const trees = [round1Tree, round2Tree];
    const announced: Array<Record<string, unknown>> = [];

    const opened = await withStore(
      Effect.gen(function* () {
        const graph = yield* compileGraph(flow);
        const { plan } = yield* startRun({
          runId: "drive-gate-1",
          graph,
          policy: { visibility: "private", protectedPaths: ["test/**"] },
          cast: NON_ANTHROPIC_CAST,
          mode: "simulate",
          env: { ...ENV, baseTreeSha: base },
        });
        const store = yield* Effect.context<Store>();
        const web = yield* webHandler(factoryApiLayer("tok"));
        let aiCalls = 0;
        const parts = Layer.mergeAll(
          Layer.succeed(AiExecutor, {
            run: (req) =>
              Effect.gen(function* () {
                const treeSha = trees[aiCalls++]!;
                yield* seal(req.execId, "done", { ok: true }).pipe(
                  Effect.provide(store),
                  Effect.orDie,
                );
                return { _tag: "submitted" as const, treeSha, tokens: 0, costUsd: 0 };
              }),
            seal: () => Effect.die("unexpected"),
          }),
          Layer.succeed(ToolRunner, {
            fingerprint: Effect.succeed({ ...ENV, baseTreeSha: base }),
            check: () => Effect.die("no tool"),
          }),
          Layer.succeed(BrokerHost, {
            open: () => Effect.succeed({ handler: async () => new Response() }),
          }),
          Layer.succeed(MapSource, { keys: () => Effect.die("no map") }),
          Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
          Layer.succeed(Shipper, { ship: () => Effect.die("no ship") }),
          liveGateDeskLayer({
            reportsDir,
            say: (line) => Effect.sync(() => void announced.push(line)),
          }),
        ).pipe(Layer.provide(treeStoreLayer({ gitDir, scratch })));

        const answer = (gateId: string, port: string, sourceTreeSha: string, key: string) =>
          web(
            new Request(`http://fcktory/gates/${gateId}/answer`, {
              method: "POST",
              headers: {
                authorization: "Bearer tok",
                "content-type": "application/json",
                "idempotency-key": key,
              },
              body: JSON.stringify({
                runId: "drive-gate-1",
                port,
                sourceTreeSha,
                policyDigest: plan.policyDigest,
              }),
            }),
          );

        const resume = drive("drive-gate-1", "simulate").pipe(Effect.provide(parts));
        yield* resume; // opens review #1 (gate_r1)
        yield* answer("gate_r1", "approve", round1Tree, "k1");
        yield* resume; // opens final #1 (gate_r2)
        yield* answer("gate_r2", "pushback", round1Tree, "k2");
        yield* resume; // AI #2 -> opens review #2 (gate_r3) with previousApprovedTreeSha = round1Tree

        return (yield* readRunEvents("drive-gate-1", 0)).filter((e) => e.type === "gate.opened");
      }),
    );

    expect(opened).toHaveLength(3);
    const review2 = opened[2]!.data;
    expect(review2.sourceTreeSha).toBe(round2Tree);
    expect(review2.previousApprovedTreeSha).toBe(round1Tree);
    expect(review2.risk?.tier).toBe("tier1");
    expect(review2.diffArtifact?.summary80).toContain("前回承認からの差分");
    const diffText = readFileSync(fileURLToPath(review2.diffArtifact!.uri), "utf8");
    expect(diffText).toContain("docs/changelog.md");
    expect(diffText).not.toContain("src/app.ts");
  });

  it("look returns the same risk as prepare and a bounded UTF-8 unified diff", async () => {
    const root = fresh();
    const gitDir = join(root, "trees.git");
    const scratch = join(root, "scratch");
    const reportsDir = join(root, "reports");
    mkdirSync(scratch, { recursive: true });

    const base = await snapshotDir(gitDir, scratch, {
      "src/math.ts": "export function add(a: number, b: number) { return a - b; }\n",
      "docs/note.md": "# Note\n",
    });
    const next = await snapshotDir(gitDir, scratch, {
      "src/math.ts": "export function add(a: number, b: number) { return a + b; }\n",
      "docs/note.md": "# Updated\n",
    });

    const layer = liveGateDeskLayer({ reportsDir, say: () => Effect.void }).pipe(
      Layer.provide(treeStoreLayer({ gitDir, scratch })),
    );

    const { looked, prepared } = await Effect.runPromise(
      Effect.gen(function* () {
        const desk = yield* GateDesk;
        const protectedPaths = ["docs/**"];
        const looked = yield* desk.look!({
          baseTreeSha: base,
          sourceTreeSha: next,
          protectedPaths,
        });
        const prepared = yield* desk.prepare!({
          scope: [],
          state: { run: { runId: "look-compare", asOfSeq: 1 } } as unknown as Parameters<
            NonNullable<GateDesk["Service"]["prepare"]>
          >[0]["state"],
          node: GATE_NODE,
          gateId: "gate_r1",
          options: ["approve"],
          sourceTreeSha: next,
          policyDigest: "pol-look",
          baseTreeSha: base,
          protectedPaths,
        });
        return { looked, prepared };
      }).pipe(Effect.provide(layer)),
    );

    expect(looked.risk).toEqual(prepared.risk);
    expect(looked.risk.tier).toBe("tier2");
    expect(looked.risk.protectedHits).toEqual(["docs/note.md"]);
    expect(looked.diff.isCut).toBe(false);
    expect(looked.diff.text).toContain("src/math.ts");
    expect(looked.diff.text).toContain("docs/note.md");
  });

  it("look cuts diffs over 32 KiB without splitting a multi-byte UTF-8 character", async () => {
    const root = fresh();
    const gitDir = join(root, "trees.git");
    const scratch = join(root, "scratch");
    const reportsDir = join(root, "reports");
    mkdirSync(scratch, { recursive: true });

    const base = await snapshotDir(gitDir, scratch, { "docs/big.txt": "" });
    // Repeat 3-byte and 4-byte UTF-8 characters past 32 KiB so the byte limit lands mid-character.
    const next = await snapshotDir(gitDir, scratch, {
      "docs/big.txt": `${"あ🚀".repeat(6000)}\n`,
    });

    const layer = liveGateDeskLayer({ reportsDir, say: () => Effect.void }).pipe(
      Layer.provide(treeStoreLayer({ gitDir, scratch })),
    );

    const looked = await Effect.runPromise(
      Effect.gen(function* () {
        const desk = yield* GateDesk;
        return yield* desk.look!({
          baseTreeSha: base,
          sourceTreeSha: next,
          protectedPaths: [],
        });
      }).pipe(Effect.provide(layer)),
    );

    expect(looked.diff.isCut).toBe(true);
    const bytes = Buffer.byteLength(looked.diff.text, "utf8");
    expect(bytes).toBeGreaterThan(32 * 1024 - 4);
    expect(bytes).toBeLessThanOrEqual(32 * 1024);
    expect(looked.diff.text).not.toContain("\ufffd");
  });
});
