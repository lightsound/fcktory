import { NodeServices } from "@effect/platform-node";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Result } from "effect";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCaptureCase,
  captureRunToDirectory,
  verifyCaptureCase,
  verifyCaptureFile,
} from "../../src/capture/capture.ts";
import { compileGraph, par, seq, step } from "../../src/ir/dsl.ts";
import { append, bellsLayer } from "../../src/store/events.ts";
import { layer as storeLayer } from "../../src/store/sql.ts";
import { EMPTY_TREE, TreeStore, treeStoreLayer } from "../../src/tree/store.ts";
import { CREATED_DATA, created } from "../support/created.ts";
import { withStore } from "../support/harness.ts";
import { STRICT_OBJ } from "../support/sim-plans.ts";

let workDir = "";

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "fck-capture-test-"));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

const gitIn = (gitDir: string, args: ReadonlyArray<string>): string =>
  execFileSync("git", [`--git-dir=${gitDir}`, ...args], { encoding: "utf8" }).trim();

describe("fcktory capture core", () => {
  it("captures a failed run with checks, failureCause, and verifies integrity", async () => {
    const dbPath = join(workDir, "control", "factory.db");
    mkdirSync(join(workDir, "control"), { recursive: true });
    const outDir = join(workDir, "out-failed");

    const captured = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* append("run-fail-1", [
            created({
              env: { baseTreeSha: EMPTY_TREE, toolchainDigest: "tc-1", depsDigest: "dep-1" },
            }),
            { type: "run.started", scope: [], data: {} },
            { type: "node.queued", scope: [], nodeId: "chk", data: { station: "lab_fast" } },
            { type: "node.started", scope: [], nodeId: "chk", data: { station: "lab_fast" } },
            {
              type: "check.finished",
              scope: [],
              nodeId: "chk",
              data: { checkId: "unit-tests", status: "fail", covers: ["src/a.ts"] },
            },
            { type: "node.completed", scope: [], nodeId: "chk", data: { port: "fail" } },
            {
              type: "run.failed",
              scope: [],
              data: {
                failure: "check_inconclusive",
                cause: { nodeId: "chk", scope: [], why: "unwired_port", port: "fail" },
              },
            },
          ]);

          return yield* captureRunToDirectory({
            runId: "run-fail-1",
            outDir,
            bundle: false,
            capturedAt: "2026-12-21T01:00:00.000Z",
          });
        }).pipe(
          Effect.provide(
            Layer.mergeAll(storeLayer(dbPath, "linux"), bellsLayer, NodeServices.layer),
          ),
        ),
      ),
    );

    expect(captured.captureCase.v).toBe(1);
    expect(captured.captureCase.caseId).toBe("case-run-fail-1");
    expect(captured.captureCase.sourceRunId).toBe("run-fail-1");
    expect(captured.captureCase.classification).toBe("failed");
    expect(captured.captureCase.redacted).toBe(true);
    expect(captured.captureCase.observations.failure).toBe("check_inconclusive");
    expect(captured.captureCase.observations.failureCause).toEqual({
      nodeId: "chk",
      scope: [],
      why: "unwired_port",
      port: "fail",
    });
    expect(captured.captureCase.observations.checks).toEqual([
      { nodeId: "chk", checkId: "unit-tests", status: "fail", covers: ["src/a.ts"] },
    ]);
    expect(captured.captureCase.observations.finalStatus).toBe("failed");
    expect(captured.captureCase.integritySha256).toMatch(/^[0-9a-f]{64}$/);

    const raw = JSON.parse(readFileSync(captured.caseFile, "utf8")) as Record<string, unknown>;
    const verified = await Effect.runPromise(verifyCaptureCase(raw));
    expect(verified.caseId).toBe("case-run-fail-1");

    // 1-byte tamper detection
    const tampered = { ...raw, caseId: "case-run-fail-2" };
    const tamperRes = await Effect.runPromise(Effect.result(verifyCaptureCase(tampered)));
    expect(Result.isFailure(tamperRes)).toBe(true);
    if (Result.isFailure(tamperRes)) {
      expect(tamperRes.failure.kind).toBe("IntegrityMismatch");
    }
  });

  it("classifies pushback and human_overrule (amend) gates and excludes shadow seals from finalTreeSha", async () => {
    const baseSha = "a".repeat(40);
    const mainSha = "b".repeat(40);
    const shadowSha = "c".repeat(40);

    await withStore(
      Effect.gen(function* () {
        yield* append("run-pushback", [
          created({ env: { baseTreeSha: baseSha, toolchainDigest: "t", depsDigest: "d" } }),
          { type: "run.started", scope: [], data: {} },
          {
            type: "gate.opened",
            scope: [],
            nodeId: "review",
            data: {
              gateId: "g-1",
              sourceTreeSha: mainSha,
              risk: {
                tier: "tier1",
                reasons: ["api change"],
                changedPaths: ["src/a.ts"],
                deletedPaths: [],
                protectedHits: [],
              },
            },
          },
          {
            type: "gate.resolved",
            scope: [],
            nodeId: "review",
            data: { gateId: "g-1", port: "pushback", comment: "Please simplify" },
          },
          { type: "run.completed", scope: [], data: {} },
        ]);

        const pushbackOut = join(workDir, "out-pushback");
        const pb = yield* captureRunToDirectory({
          runId: "run-pushback",
          outDir: pushbackOut,
          bundle: false,
        }).pipe(Effect.provide(NodeServices.layer));
        expect(pb.captureCase.classification).toBe("pushback");
        expect(pb.captureCase.observations.gates).toEqual([
          {
            gateId: "g-1",
            nodeId: "review",
            port: "pushback",
            comment: "Please simplify",
            sourceTreeSha: mainSha,
            riskTier: "tier1",
          },
        ]);

        yield* append("run-amend", [
          created({ env: { baseTreeSha: baseSha, toolchainDigest: "t", depsDigest: "d" } }),
          { type: "run.started", scope: [], data: {} },
          { type: "node.queued", scope: [], nodeId: "impl", data: {} },
          { type: "node.started", scope: [], nodeId: "impl", execId: "ex-1", data: {} },
          {
            type: "exec.sealing",
            scope: [],
            nodeId: "impl",
            execId: "ex-1",
            data: { port: "done", output: {} },
          },
          {
            type: "exec.sealed",
            scope: [],
            nodeId: "impl",
            execId: "ex-1",
            data: { treeSha: mainSha },
          },
          {
            type: "node.completed",
            scope: [],
            nodeId: "impl",
            execId: "ex-1",
            data: { port: "done" },
          },
          {
            type: "node.queued",
            scope: [{ kind: "par", node: "p1", branch: "shadow", shadow: true }],
            nodeId: "alt",
            data: {},
          },
          {
            type: "node.started",
            scope: [{ kind: "par", node: "p1", branch: "shadow", shadow: true }],
            nodeId: "alt",
            execId: "ex-2",
            data: {},
          },
          {
            type: "exec.sealing",
            scope: [{ kind: "par", node: "p1", branch: "shadow", shadow: true }],
            nodeId: "alt",
            execId: "ex-2",
            data: { port: "done", output: {} },
          },
          {
            type: "exec.sealed",
            scope: [{ kind: "par", node: "p1", branch: "shadow", shadow: true }],
            nodeId: "alt",
            execId: "ex-2",
            data: { treeSha: shadowSha },
          },
          {
            type: "node.completed",
            scope: [{ kind: "par", node: "p1", branch: "shadow", shadow: true }],
            nodeId: "alt",
            execId: "ex-2",
            data: { port: "done" },
          },
          {
            type: "gate.opened",
            scope: [],
            nodeId: "gate",
            data: { gateId: "g-2", sourceTreeSha: mainSha },
          },
          {
            type: "gate.resolved",
            scope: [],
            nodeId: "gate",
            data: {
              gateId: "g-2",
              port: "amend",
              selectedKey: "opt-b",
              comment: "Override approach",
            },
          },
          { type: "run.completed", scope: [], data: {} },
        ]);

        const amendOut = join(workDir, "out-amend");
        const am = yield* captureRunToDirectory({
          runId: "run-amend",
          outDir: amendOut,
          bundle: false,
        }).pipe(Effect.provide(NodeServices.layer));
        expect(am.captureCase.classification).toBe("human_overrule");
        expect(am.captureCase.finalTreeSha).toBe(mainSha);
        expect(am.captureCase.observations.gates[0]?.selectedKey).toBe("opt-b");
      }),
    );
  });

  it("redacts secrets from instructions and gate comments by default", async () => {
    const fakeGh = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
    const fakeCap = "fck_cap_1234567890abcdefghijklmn";

    await withStore(
      Effect.gen(function* () {
        yield* append("run-secret", [
          {
            type: "run.created",
            scope: [],
            data: {
              ...CREATED_DATA,
              instructions: {
                coder: {
                  template: `Use token ${fakeGh} carefully`,
                  digest: "d".repeat(64),
                },
              },
            },
          },
          { type: "run.started", scope: [], data: {} },
          { type: "gate.opened", scope: [], nodeId: "g", data: { gateId: "g-sec" } },
          {
            type: "gate.resolved",
            scope: [],
            nodeId: "g",
            data: { gateId: "g-sec", port: "pushback", comment: `Leaked cap ${fakeCap}` },
          },
          { type: "run.completed", scope: [], data: {} },
        ]);

        const redactedOut = join(workDir, "out-redacted");
        const red = yield* captureRunToDirectory({
          runId: "run-secret",
          outDir: redactedOut,
          bundle: false,
        }).pipe(Effect.provide(NodeServices.layer));
        expect(red.captureCase.redacted).toBe(true);
        const text = readFileSync(red.caseFile, "utf8");
        expect(text).not.toContain(fakeGh);
        expect(text).not.toContain(fakeCap);
        expect(red.captureCase.instructions?.coder?.template).toContain("…");
        expect(red.captureCase.observations.gates[0]?.comment).toContain("…");

        const rawOut = join(workDir, "out-raw");
        const raw = yield* captureRunToDirectory({
          runId: "run-secret",
          outDir: rawOut,
          bundle: false,
          allowRaw: true,
        }).pipe(Effect.provide(NodeServices.layer));
        expect(raw.captureCase.redacted).toBe(false);
        expect(raw.captureCase.instructions?.coder?.template).toContain(fakeGh);
        expect(raw.captureCase.observations.gates[0]?.comment).toContain(fakeCap);
      }),
    );
  });

  it("pins base/final trees and creates a portable git bundle verifiable in another bare repo", async () => {
    const treesDir = join(workDir, "control", "trees.git");
    const scratchDir = join(workDir, "control", "scratch");
    const dbPath = join(workDir, "control", "factory.db");
    const srcWork = join(workDir, "src-work");
    mkdirSync(srcWork, { recursive: true });
    writeFileSync(join(srcWork, "hello.txt"), "base content\n");

    const trees = treeStoreLayer({ gitDir: treesDir, scratch: scratchDir });
    const { baseTreeSha, finalTreeSha } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* TreeStore;
          const base = yield* store.snapshot(srcWork, EMPTY_TREE);
          writeFileSync(join(srcWork, "hello.txt"), "final content\n");
          const final = yield* store.snapshot(srcWork, base);
          return { baseTreeSha: base, finalTreeSha: final };
        }).pipe(Effect.provide(trees)),
      ),
    );

    const outDir = join(workDir, "out-bundled");
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* append("run-git-1", [
            created({
              env: { baseTreeSha, toolchainDigest: "tc", depsDigest: "dep" },
            }),
            { type: "run.started", scope: [], data: {} },
            { type: "node.queued", scope: [], nodeId: "code", data: {} },
            { type: "node.started", scope: [], nodeId: "code", execId: "e1", data: {} },
            {
              type: "exec.sealing",
              scope: [],
              nodeId: "code",
              execId: "e1",
              data: { port: "ok", output: {} },
            },
            {
              type: "exec.sealed",
              scope: [],
              nodeId: "code",
              execId: "e1",
              data: { treeSha: finalTreeSha },
            },
            {
              type: "node.completed",
              scope: [],
              nodeId: "code",
              execId: "e1",
              data: { port: "ok" },
            },
            { type: "run.failed", scope: [], data: { failure: "crash" } },
          ]);

          return yield* captureRunToDirectory({
            runId: "run-git-1",
            treesDir,
            outDir,
            caseId: "case-git-1",
            bundle: true,
          });
        }).pipe(
          Effect.provide(
            Layer.mergeAll(storeLayer(dbPath, "linux"), bellsLayer, NodeServices.layer),
          ),
        ),
      ),
    );

    expect(result.captureCase.pinRefs).toEqual([
      { ref: "refs/fcktory/pins/case-git-1/1", treeSha: baseTreeSha },
      { ref: "refs/fcktory/pins/case-git-1/2", treeSha: finalTreeSha },
    ]);
    expect(gitIn(treesDir, ["rev-parse", "refs/fcktory/pins/case-git-1/1"])).toBe(baseTreeSha);
    expect(gitIn(treesDir, ["rev-parse", "refs/fcktory/pins/case-git-1/2"])).toBe(finalTreeSha);

    expect(result.captureCase.bundleFile).toBe("trees.bundle");
    expect(result.captureCase.bundleSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.bundlePath).toBe(join(outDir, "trees.bundle"));
    expect(existsSync(result.bundlePath!)).toBe(true);

    // Verify portability in a brand-new bare Git repository
    const otherBare = join(workDir, "other.git");
    execFileSync("git", ["init", "--bare", "--quiet", "--object-format=sha1", otherBare]);
    gitIn(otherBare, ["bundle", "verify", result.bundlePath!]);
    gitIn(otherBare, [
      "fetch",
      result.bundlePath!,
      "refs/fcktory/captures/*:refs/fcktory/captures/*",
    ]);
    expect(gitIn(otherBare, ["rev-parse", "refs/fcktory/captures/case-git-1/base^{tree}"])).toBe(
      baseTreeSha,
    );
    expect(gitIn(otherBare, ["rev-parse", "refs/fcktory/captures/case-git-1/final^{tree}"])).toBe(
      finalTreeSha,
    );
    expect(gitIn(otherBare, ["cat-file", "-p", `${baseTreeSha}:hello.txt`])).toBe("base content");
    expect(gitIn(otherBare, ["cat-file", "-p", `${finalTreeSha}:hello.txt`])).toBe("final content");

    // Verify file + bundle SHA-256 check
    const okVerify = await Effect.runPromise(
      verifyCaptureFile(result.caseFile).pipe(Effect.provide(NodeServices.layer)),
    );
    expect(okVerify.ok).toBe(true);
    expect(okVerify.bundleVerified).toBe(true);

    // Tamper 1 byte in trees.bundle and confirm BundleIntegrityMismatch
    const origBytes = readFileSync(result.bundlePath!);
    const modified = Buffer.from(origBytes);
    modified[modified.length - 1] = (modified[modified.length - 1]! ^ 0xff) & 0xff;
    writeFileSync(result.bundlePath!, modified);
    const badVerify = await Effect.runPromise(
      Effect.result(verifyCaptureFile(result.caseFile).pipe(Effect.provide(NodeServices.layer))),
    );
    expect(Result.isFailure(badVerify)).toBe(true);
    if (Result.isFailure(badVerify)) {
      expect(badVerify.failure.kind).toBe("BundleIntegrityMismatch");
    }
  });

  it("refuses overwriting an existing non-empty output directory", async () => {
    const outDir = join(workDir, "existing-out");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "keep.txt"), "do not touch");

    await withStore(
      Effect.gen(function* () {
        yield* append("run-overwrite", [
          created(),
          { type: "run.started", scope: [], data: {} },
          { type: "run.completed", scope: [], data: {} },
        ]);
        const res = yield* Effect.result(
          captureRunToDirectory({
            runId: "run-overwrite",
            outDir,
            bundle: false,
          }).pipe(Effect.provide(NodeServices.layer)),
        );
        expect(Result.isFailure(res)).toBe(true);
        if (Result.isFailure(res)) {
          expect(res.failure.kind).toBe("OutputExists");
        }
        expect(readFileSync(join(outDir, "keep.txt"), "utf8")).toBe("do not touch");
      }),
    );
  });

  it("rejects malformed capture case inputs in verifyCaptureCase and builds deterministic digests", async () => {
    const invalid = await Effect.runPromise(Effect.result(verifyCaptureCase({ v: 2 })));
    expect(Result.isFailure(invalid)).toBe(true);
    if (Result.isFailure(invalid)) {
      expect(invalid.failure.kind).toBe("InvalidCase");
    }

    const empty = await Effect.runPromise(
      Effect.result(
        buildCaptureCase({
          caseId: "case-empty",
          capturedAt: "2026-12-21T00:00:00.000Z",
          events: [],
          state: {
            runId: "missing",
            asOfSeq: 0,
            status: "none",
            failure: null,
            nodes: {},
            edges: {},
            loops: {},
            actors: {},
            gates: {},
            attestations: [],
            artifacts: [],
            usage: { tokens: 0, costUsd: 0 },
            scores: [],
          },
          pinRefs: [],
        }),
      ),
    );
    expect(Result.isFailure(empty)).toBe(true);
    if (Result.isFailure(empty)) {
      expect(empty.failure.kind).toBe("InvalidRunLog");
    }
  });

  it("classifies cancelled runs and reject gates, and rejects unsafe bundleFile paths", async () => {
    await withStore(
      Effect.gen(function* () {
        yield* append("run-cancel", [
          created(),
          { type: "run.started", scope: [], data: {} },
          { type: "run.cancelled", scope: [], data: {} },
        ]);
        const cancelled = yield* captureRunToDirectory({
          runId: "run-cancel",
          outDir: join(workDir, "out-cancel"),
          bundle: false,
        }).pipe(Effect.provide(NodeServices.layer));
        expect(cancelled.captureCase.classification).toBe("cancelled");

        yield* append("run-reject", [
          created(),
          { type: "run.started", scope: [], data: {} },
          { type: "gate.opened", scope: [], nodeId: "g", data: { gateId: "g-rej" } },
          {
            type: "gate.resolved",
            scope: [],
            nodeId: "g",
            data: { gateId: "g-rej", port: "reject", comment: "Rejected" },
          },
          {
            type: "run.failed",
            scope: [],
            data: {
              failure: "refusal",
              cause: { nodeId: "g", scope: [], why: "unwired_port", port: "reject" },
            },
          },
        ]);
        const rejected = yield* captureRunToDirectory({
          runId: "run-reject",
          outDir: join(workDir, "out-reject"),
          bundle: false,
        }).pipe(Effect.provide(NodeServices.layer));
        expect(rejected.captureCase.classification).toBe("human_overrule");

        // Craft a valid-integrity case with an unsafe traversal bundleFile
        const forged = yield* buildCaptureCase({
          caseId: "case-unsafe",
          capturedAt: "2026-12-21T00:00:00.000Z",
          events: [
            {
              v: 1,
              runId: "r-x",
              seq: 1,
              gseq: 1,
              id: "01J00000000000000000000001",
              ts: 0,
              type: "run.created",
              scope: [],
              data: CREATED_DATA,
            },
          ],
          state: {
            runId: "r-x",
            asOfSeq: 1,
            status: "completed",
            failure: null,
            nodes: {},
            edges: {},
            loops: {},
            actors: {},
            gates: {},
            attestations: [],
            artifacts: [],
            usage: { tokens: 0, costUsd: 0 },
            scores: [],
          },
          pinRefs: [],
          bundleFile: "../escape.bundle",
          bundleSha256: "a".repeat(64),
        });
        const unsafePath = join(workDir, "unsafe-case.json");
        writeFileSync(unsafePath, JSON.stringify(forged, null, 2));
        const res = yield* Effect.result(
          verifyCaptureFile(unsafePath).pipe(Effect.provide(NodeServices.layer)),
        );
        expect(Result.isFailure(res)).toBe(true);
        if (Result.isFailure(res)) {
          expect(res.failure.kind).toBe("InvalidCase");
        }
      }),
    );
  });

  it("handles EMPTY_TREE base/final in real trees.git without hanging (#1/#6)", async () => {
    const treesDir = join(workDir, "empty-trees.git");
    execFileSync("git", ["init", "--bare", "--quiet", "--object-format=sha1", treesDir]);
    const dbPath = join(workDir, "empty.db");
    const outDir = join(workDir, "out-empty-tree");

    const res = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* append("run-empty-tree", [
            created({ env: { baseTreeSha: EMPTY_TREE, toolchainDigest: "t", depsDigest: "d" } }),
            { type: "run.started", scope: [], data: {} },
            { type: "run.failed", scope: [], data: { failure: "crash" } },
          ]);
          return yield* captureRunToDirectory({
            runId: "run-empty-tree",
            treesDir,
            outDir,
            bundle: true,
          });
        }).pipe(
          Effect.provide(
            Layer.mergeAll(storeLayer(dbPath, "linux"), bellsLayer, NodeServices.layer),
          ),
        ),
      ),
    );
    expect(res.captureCase.pinRefs).toEqual([
      { ref: "refs/fcktory/pins/case-run-empty-tree/1", treeSha: EMPTY_TREE },
    ]);
    expect(existsSync(res.bundlePath!)).toBe(true);
  }, 5_000);

  it("rejects excess fields and __proto__ tampering, while preserving legitimate __proto__ keys (#4/#7)", async () => {
    const graphWithProto = JSON.parse(
      '{"v":1,"nodes":{"__proto__":{"id":"__proto__"}},"edges":[],"loops":{},"pars":{},"maps":{},"entryNodeIds":[],"graphDigest":"g"}',
    ) as Record<string, unknown>;
    const built = await Effect.runPromise(
      buildCaptureCase({
        caseId: "case-proto",
        capturedAt: "2026-12-21T00:00:00.000Z",
        events: [
          {
            v: 1,
            runId: "r-proto",
            seq: 1,
            gseq: 1,
            id: "01J00000000000000000000001",
            ts: 0,
            type: "run.created",
            scope: [],
            data: { ...CREATED_DATA, graph: graphWithProto },
          },
        ],
        state: {
          runId: "r-proto",
          asOfSeq: 1,
          status: "completed",
          failure: null,
          nodes: {},
          edges: {},
          loops: {},
          actors: {},
          gates: {},
          attestations: [],
          artifacts: [],
          usage: { tokens: 0, costUsd: 0 },
          scores: [],
        },
        pinRefs: [],
      }),
    );

    const serialized = JSON.stringify(built);
    expect(serialized).toContain('"__proto__"');
    const parsed = JSON.parse(serialized) as Record<string, unknown>;
    const ok = await Effect.runPromise(verifyCaptureCase(parsed));
    expect(Object.hasOwn((ok.graph as { nodes: Record<string, unknown> }).nodes, "__proto__")).toBe(
      true,
    );

    // Tamper by adding excess top-level and nested properties
    const withTopExtra = { ...parsed, extra: "x" };
    const topRes = await Effect.runPromise(Effect.result(verifyCaptureCase(withTopExtra)));
    expect(Result.isFailure(topRes)).toBe(true);

    const withNestedExtra = {
      ...parsed,
      observations: { ...(parsed.observations as Record<string, unknown>), injected: 1 },
    };
    const nestedRes = await Effect.runPromise(Effect.result(verifyCaptureCase(withNestedExtra)));
    expect(Result.isFailure(nestedRes)).toBe(true);

    // Tamper by injecting __proto__ into graph without updating integritySha256
    const injectedJson = serialized.replace('"graph":{', '"graph":{"__proto__":{"injected":true},');
    const protoRes = await Effect.runPromise(
      Effect.result(verifyCaptureCase(JSON.parse(injectedJson) as unknown)),
    );
    expect(Result.isFailure(protoRes)).toBe(true);
  });

  it("uses main-line treeFor semantics for finalTreeSha, ignoring isolated_write and readonly seals (#8)", async () => {
    const ai = (id: string, workspace: "write_exclusive" | "isolated_write" | "readonly") =>
      step({
        kind: "ai",
        id,
        label: id,
        role: "@coder",
        executorId: `exec-${id}`,
        executorDigest: "e".repeat(64),
        station: "forge",
        workspace,
        inputJsonSchema: STRICT_OBJ,
        portJsonSchemas: { ok: STRICT_OBJ },
        timeoutMs: 1_000,
      });

    const irSeq = await Effect.runPromise(
      compileGraph(seq(ai("impl", "write_exclusive"), ai("iso", "isolated_write"))),
    );
    const irPar = await Effect.runPromise(
      compileGraph(
        par(
          {
            writer: ai("w", "write_exclusive"),
            reader: ai("r", "readonly"),
          },
          { join: "all" },
        ),
      ),
    );

    const baseSha = "1".repeat(40);
    const mainSha = "2".repeat(40);
    const isoSha = "3".repeat(40);

    await withStore(
      Effect.gen(function* () {
        yield* append("run-iso", [
          created({
            graph: irSeq,
            env: { baseTreeSha: baseSha, toolchainDigest: "t", depsDigest: "d" },
          }),
          { type: "run.started", scope: [], data: {} },
          { type: "node.queued", scope: [], nodeId: "impl", data: {} },
          { type: "node.started", scope: [], nodeId: "impl", execId: "e1", data: {} },
          {
            type: "exec.sealing",
            scope: [],
            nodeId: "impl",
            execId: "e1",
            data: { port: "ok", output: {} },
          },
          {
            type: "exec.sealed",
            scope: [],
            nodeId: "impl",
            execId: "e1",
            data: { treeSha: mainSha },
          },
          { type: "node.completed", scope: [], nodeId: "impl", execId: "e1", data: { port: "ok" } },
          { type: "node.queued", scope: [], nodeId: "iso", data: {} },
          { type: "node.started", scope: [], nodeId: "iso", execId: "e2", data: {} },
          {
            type: "exec.sealing",
            scope: [],
            nodeId: "iso",
            execId: "e2",
            data: { port: "ok", output: {} },
          },
          {
            type: "exec.sealed",
            scope: [],
            nodeId: "iso",
            execId: "e2",
            data: { treeSha: isoSha },
          },
          { type: "node.completed", scope: [], nodeId: "iso", execId: "e2", data: { port: "ok" } },
          { type: "run.completed", scope: [], data: {} },
        ]);

        const capIso = yield* captureRunToDirectory({
          runId: "run-iso",
          outDir: join(workDir, "out-iso"),
          bundle: false,
        }).pipe(Effect.provide(NodeServices.layer));
        expect(capIso.captureCase.finalTreeSha).toBe(mainSha);

        const parId = Object.keys(irPar.pars)[0]!;
        yield* append("run-par-ro", [
          created({
            graph: irPar,
            env: { baseTreeSha: baseSha, toolchainDigest: "t", depsDigest: "d" },
          }),
          { type: "run.started", scope: [], data: {} },
          {
            type: "node.queued",
            scope: [{ kind: "par", node: parId, branch: "writer" }],
            nodeId: "w",
            data: {},
          },
          {
            type: "node.started",
            scope: [{ kind: "par", node: parId, branch: "writer" }],
            nodeId: "w",
            execId: "ew",
            data: {},
          },
          {
            type: "exec.sealing",
            scope: [{ kind: "par", node: parId, branch: "writer" }],
            nodeId: "w",
            execId: "ew",
            data: { port: "ok", output: {} },
          },
          {
            type: "exec.sealed",
            scope: [{ kind: "par", node: parId, branch: "writer" }],
            nodeId: "w",
            execId: "ew",
            data: { treeSha: mainSha },
          },
          {
            type: "node.completed",
            scope: [{ kind: "par", node: parId, branch: "writer" }],
            nodeId: "w",
            execId: "ew",
            data: { port: "ok" },
          },
          {
            type: "node.queued",
            scope: [{ kind: "par", node: parId, branch: "reader" }],
            nodeId: "r",
            data: {},
          },
          {
            type: "node.started",
            scope: [{ kind: "par", node: parId, branch: "reader" }],
            nodeId: "r",
            execId: "er",
            data: {},
          },
          {
            type: "exec.sealing",
            scope: [{ kind: "par", node: parId, branch: "reader" }],
            nodeId: "r",
            execId: "er",
            data: { port: "ok", output: {} },
          },
          {
            type: "exec.sealed",
            scope: [{ kind: "par", node: parId, branch: "reader" }],
            nodeId: "r",
            execId: "er",
            data: { treeSha: baseSha },
          },
          {
            type: "node.completed",
            scope: [{ kind: "par", node: parId, branch: "reader" }],
            nodeId: "r",
            execId: "er",
            data: { port: "ok" },
          },
          { type: "join.resolved", scope: [], nodeId: parId, data: { port: "done" } },
          { type: "run.completed", scope: [], data: {} },
        ]);

        const capPar = yield* captureRunToDirectory({
          runId: "run-par-ro",
          outDir: join(workDir, "out-par-ro"),
          bundle: false,
        }).pipe(Effect.provide(NodeServices.layer));
        expect(capPar.captureCase.finalTreeSha).toBe(mainSha);

        // Unjoined concurrent par must NOT leak into main-line finalTreeSha
        yield* append("run-par-unjoined", [
          created({
            graph: irPar,
            env: { baseTreeSha: baseSha, toolchainDigest: "t", depsDigest: "d" },
          }),
          { type: "run.started", scope: [], data: {} },
          {
            type: "node.queued",
            scope: [{ kind: "par", node: parId, branch: "writer" }],
            nodeId: "w",
            data: {},
          },
          {
            type: "node.started",
            scope: [{ kind: "par", node: parId, branch: "writer" }],
            nodeId: "w",
            execId: "ew2",
            data: {},
          },
          {
            type: "exec.sealing",
            scope: [{ kind: "par", node: parId, branch: "writer" }],
            nodeId: "w",
            execId: "ew2",
            data: { port: "ok", output: {} },
          },
          {
            type: "exec.sealed",
            scope: [{ kind: "par", node: parId, branch: "writer" }],
            nodeId: "w",
            execId: "ew2",
            data: { treeSha: mainSha },
          },
          {
            type: "node.completed",
            scope: [{ kind: "par", node: parId, branch: "writer" }],
            nodeId: "w",
            execId: "ew2",
            data: { port: "ok" },
          },
          { type: "run.failed", scope: [], data: { failure: "crash" } },
        ]);
        const capUnjoined = yield* captureRunToDirectory({
          runId: "run-par-unjoined",
          outDir: join(workDir, "out-par-unjoined"),
          bundle: false,
        }).pipe(Effect.provide(NodeServices.layer));
        expect(capUnjoined.captureCase.finalTreeSha).toBeUndefined();
      }),
    );
  });

  it("fails when finalTreeSha or explicit treesDir is missing, without leaving empty outDir (#2/#9)", async () => {
    const treesDir = join(workDir, "partial-trees.git");
    const scratchDir = join(workDir, "partial-scratch");
    const srcWork = join(workDir, "partial-work");
    mkdirSync(srcWork, { recursive: true });
    writeFileSync(join(srcWork, "a.txt"), "base\n");
    const baseTreeSha = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          return yield* (yield* TreeStore).snapshot(srcWork, EMPTY_TREE);
        }).pipe(Effect.provide(treeStoreLayer({ gitDir: treesDir, scratch: scratchDir }))),
      ),
    );
    const missingFinalSha = "f".repeat(40);

    await withStore(
      Effect.gen(function* () {
        yield* append("run-missing-final", [
          created({ env: { baseTreeSha, toolchainDigest: "t", depsDigest: "d" } }),
          { type: "run.started", scope: [], data: {} },
          { type: "node.queued", scope: [], nodeId: "c", data: {} },
          { type: "node.started", scope: [], nodeId: "c", execId: "e1", data: {} },
          {
            type: "exec.sealing",
            scope: [],
            nodeId: "c",
            execId: "e1",
            data: { port: "ok", output: {} },
          },
          {
            type: "exec.sealed",
            scope: [],
            nodeId: "c",
            execId: "e1",
            data: { treeSha: missingFinalSha },
          },
          { type: "node.completed", scope: [], nodeId: "c", execId: "e1", data: { port: "ok" } },
          { type: "run.failed", scope: [], data: { failure: "crash" } },
        ]);

        const outMissingFinal = join(workDir, "out-missing-final");
        const res = yield* Effect.result(
          captureRunToDirectory({
            runId: "run-missing-final",
            treesDir,
            treesDirExplicit: true,
            outDir: outMissingFinal,
            bundle: true,
          }).pipe(Effect.provide(NodeServices.layer)),
        );
        expect(Result.isFailure(res)).toBe(true);
        if (Result.isFailure(res)) expect(res.failure.kind).toBe("GitFailed");
        expect(existsSync(outMissingFinal)).toBe(false);

        const outBadTrees = join(workDir, "out-bad-trees");
        const resMissingDir = yield* Effect.result(
          captureRunToDirectory({
            runId: "run-missing-final",
            treesDir: join(workDir, "no-such-trees.git"),
            treesDirExplicit: true,
            outDir: outBadTrees,
            bundle: true,
          }).pipe(Effect.provide(NodeServices.layer)),
        );
        expect(Result.isFailure(resMissingDir)).toBe(true);
        if (Result.isFailure(resMissingDir)) expect(resMissingDir.failure.kind).toBe("GitFailed");
        expect(existsSync(outBadTrees)).toBe(false);
      }),
    );
  });

  it("refuses capturing a non-terminal (running) run without pinning or writing files (#3/#10)", async () => {
    const treesDir = join(workDir, "live-trees.git");
    execFileSync("git", ["init", "--bare", "--quiet", "--object-format=sha1", treesDir]);
    const outDir = join(workDir, "out-running");

    await withStore(
      Effect.gen(function* () {
        yield* append("run-running", [
          created({ env: { baseTreeSha: EMPTY_TREE, toolchainDigest: "t", depsDigest: "d" } }),
          { type: "run.started", scope: [], data: {} },
          { type: "gate.opened", scope: [], nodeId: "g", data: { gateId: "g-open" } },
        ]);
        const res = yield* Effect.result(
          captureRunToDirectory({
            runId: "run-running",
            treesDir,
            outDir,
            bundle: false,
          }).pipe(Effect.provide(NodeServices.layer)),
        );
        expect(Result.isFailure(res)).toBe(true);
        if (Result.isFailure(res)) expect(res.failure.kind).toBe("RunNotTerminal");
        expect(existsSync(outDir)).toBe(false);
        expect(gitIn(treesDir, ["for-each-ref"])).toBe("");
      }),
    );
  });

  it("redacts secrets in selectedKey and object keys, sets 0700/0600 modes, and rejects symlinked bundles (#11/#13)", async () => {
    const fakeKey = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
    const outDir = join(workDir, "out-sec-perm");

    await withStore(
      Effect.gen(function* () {
        yield* append("run-sec-keys", [
          created({ cast: { [`key-${fakeKey}`]: { role: "ok" } } }),
          { type: "run.started", scope: [], data: {} },
          { type: "gate.opened", scope: [], nodeId: "g", data: { gateId: "g-sk" } },
          {
            type: "gate.resolved",
            scope: [],
            nodeId: "g",
            data: { gateId: "g-sk", port: "amend", selectedKey: `sel-${fakeKey}` },
          },
          { type: "run.completed", scope: [], data: {} },
        ]);

        const cap = yield* captureRunToDirectory({
          runId: "run-sec-keys",
          outDir,
          bundle: false,
        }).pipe(Effect.provide(NodeServices.layer));

        const text = readFileSync(cap.caseFile, "utf8");
        expect(text).not.toContain(fakeKey);
        expect(statSync(outDir).mode & 0o777).toBe(0o700);
        expect(statSync(cap.caseFile).mode & 0o777).toBe(0o600);

        // Deterministic integrity digest regardless of key insertion order
        const a = yield* buildCaptureCase({
          caseId: "det-1",
          capturedAt: "2026-12-21T00:00:00.000Z",
          events: [
            {
              v: 1,
              runId: "r-det",
              seq: 1,
              gseq: 1,
              id: "01J00000000000000000000001",
              ts: 0,
              type: "run.created",
              scope: [],
              data: { ...CREATED_DATA, policy: { a: 1, b: 2 } },
            },
          ],
          state: {
            runId: "r-det",
            asOfSeq: 1,
            status: "completed",
            failure: null,
            nodes: {},
            edges: {},
            loops: {},
            actors: {},
            gates: {},
            attestations: [],
            artifacts: [],
            usage: { tokens: 0, costUsd: 0 },
            scores: [],
          },
          pinRefs: [],
        });
        const b = yield* buildCaptureCase({
          caseId: "det-1",
          capturedAt: "2026-12-21T00:00:00.000Z",
          events: [
            {
              v: 1,
              runId: "r-det",
              seq: 1,
              gseq: 1,
              id: "01J00000000000000000000001",
              ts: 0,
              type: "run.created",
              scope: [],
              data: { ...CREATED_DATA, policy: { b: 2, a: 1 } },
            },
          ],
          state: {
            runId: "r-det",
            asOfSeq: 1,
            status: "completed",
            failure: null,
            nodes: {},
            edges: {},
            loops: {},
            actors: {},
            gates: {},
            attestations: [],
            artifacts: [],
            usage: { tokens: 0, costUsd: 0 },
            scores: [],
          },
          pinRefs: [],
        });
        expect(a.integritySha256).toBe(b.integritySha256);

        // verifyCaptureCase alone rejects unsafe bundleFile and missing bundleSha256
        const badBundleOnly = yield* buildCaptureCase({
          caseId: "bad-b",
          capturedAt: "2026-12-21T00:00:00.000Z",
          events: [
            {
              v: 1,
              runId: "r-b",
              seq: 1,
              gseq: 1,
              id: "01J00000000000000000000001",
              ts: 0,
              type: "run.created",
              scope: [],
              data: CREATED_DATA,
            },
          ],
          state: {
            runId: "r-b",
            asOfSeq: 1,
            status: "completed",
            failure: null,
            nodes: {},
            edges: {},
            loops: {},
            actors: {},
            gates: {},
            attestations: [],
            artifacts: [],
            usage: { tokens: 0, costUsd: 0 },
            scores: [],
          },
          pinRefs: [],
          bundleFile: "../escape.bundle",
        });
        const badSingle = yield* Effect.result(verifyCaptureCase(badBundleOnly));
        expect(Result.isFailure(badSingle)).toBe(true);
        if (Result.isFailure(badSingle)) expect(badSingle.failure.kind).toBe("InvalidCase");

        // Symlink bundle is rejected by verifyCaptureFile
        const targetFile = join(workDir, "outside.bin");
        writeFileSync(targetFile, "outside-secret");
        const symDir = join(workDir, "sym-case");
        mkdirSync(symDir, { recursive: true });
        symlinkSync(targetFile, join(symDir, "trees.bundle"));
        const symCase = yield* buildCaptureCase({
          caseId: "sym-1",
          capturedAt: "2026-12-21T00:00:00.000Z",
          events: [
            {
              v: 1,
              runId: "r-sym",
              seq: 1,
              gseq: 1,
              id: "01J00000000000000000000001",
              ts: 0,
              type: "run.created",
              scope: [],
              data: CREATED_DATA,
            },
          ],
          state: {
            runId: "r-sym",
            asOfSeq: 1,
            status: "completed",
            failure: null,
            nodes: {},
            edges: {},
            loops: {},
            actors: {},
            gates: {},
            attestations: [],
            artifacts: [],
            usage: { tokens: 0, costUsd: 0 },
            scores: [],
          },
          pinRefs: [],
          bundleFile: "trees.bundle",
          bundleSha256: "a".repeat(64),
        });
        const symCasePath = join(symDir, "case.json");
        writeFileSync(symCasePath, JSON.stringify(symCase));
        const symRes = yield* Effect.result(
          verifyCaptureFile(symCasePath).pipe(Effect.provide(NodeServices.layer)),
        );
        expect(Result.isFailure(symRes)).toBe(true);
        if (Result.isFailure(symRes)) expect(symRes.failure.kind).toBe("InvalidCase");
      }),
    );
  });

  it("classifies engine-realistic gate reject (run.failed) as human_overrule and excludes shadow checks (#14/#19)", async () => {
    await withStore(
      Effect.gen(function* () {
        yield* append("run-reject-real", [
          created(),
          { type: "run.started", scope: [], data: {} },
          {
            type: "check.finished",
            scope: [{ kind: "par", node: "p1", branch: "shadow", shadow: true }],
            nodeId: "chk-shadow",
            data: { checkId: "shadow-lint", status: "fail" },
          },
          { type: "gate.opened", scope: [], nodeId: "g", data: { gateId: "g-r1" } },
          {
            type: "gate.resolved",
            scope: [],
            nodeId: "g",
            data: { gateId: "g-r1", port: "reject", comment: "Do not ship" },
          },
          {
            type: "run.failed",
            scope: [],
            data: {
              failure: "refusal",
              cause: { nodeId: "g", scope: [], why: "unwired_port", port: "reject" },
            },
          },
        ]);

        const cap = yield* captureRunToDirectory({
          runId: "run-reject-real",
          outDir: join(workDir, "out-reject-real"),
          bundle: false,
        }).pipe(Effect.provide(NodeServices.layer));
        expect(cap.captureCase.classification).toBe("human_overrule");
        expect(cap.captureCase.observations.finalStatus).toBe("failed");
        expect(cap.captureCase.observations.failure).toBe("refusal");
        expect(cap.captureCase.observations.checks).toEqual([]);
      }),
    );
  });

  it("preserves entries on redacted key collisions, redacts instructions keys and observations, and tightens existing empty outDir (#15/#21)", async () => {
    const k1 = "ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const k2 = "ghp_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const existingEmpty = join(workDir, "existing-0755");
    mkdirSync(existingEmpty, { mode: 0o755 });
    chmodSync(existingEmpty, 0o755);

    await withStore(
      Effect.gen(function* () {
        yield* append("run-r2-sec", [
          {
            type: "run.created",
            scope: [],
            data: {
              ...CREATED_DATA,
              cast: { [k1]: 1, "…": 2, [k2]: 3 },
              instructions: {
                [`exec-${k1}`]: { template: "hello", digest: "d".repeat(64) },
              },
            },
          },
          { type: "run.started", scope: [], data: {} },
          { type: "gate.opened", scope: [], nodeId: "g", data: { gateId: "g-s" } },
          {
            type: "gate.resolved",
            scope: [],
            nodeId: "g",
            data: { gateId: "g-s", port: `port-${k1}` },
          },
          {
            type: "run.failed",
            scope: [],
            data: {
              failure: "refusal",
              cause: {
                nodeId: "g",
                scope: [{ kind: "map", node: "m1", key: `map-${k2}` }],
                why: "unwired_port",
                port: `port-${k1}`,
              },
            },
          },
        ]);

        const cap = yield* captureRunToDirectory({
          runId: "run-r2-sec",
          outDir: existingEmpty,
          bundle: false,
        }).pipe(Effect.provide(NodeServices.layer));

        const text = readFileSync(cap.caseFile, "utf8");
        expect(text).not.toContain(k1);
        expect(text).not.toContain(k2);
        // All 3 cast entries survive without silent overwrite
        expect(
          Object.values(cap.captureCase.cast).toSorted((a, b) => Number(a) - Number(b)),
        ).toEqual([1, 2, 3]);
        expect(statSync(existingEmpty).mode & 0o777).toBe(0o700);
        expect(statSync(cap.caseFile).mode & 0o777).toBe(0o600);
      }),
    );
  });

  it("supports concurrent captures of the same run without temp ref races and tolerates malformed graph objects (#22/#23)", async () => {
    const treesDir = join(workDir, "conc-trees.git");
    const scratchDir = join(workDir, "conc-scratch");
    const srcWork = join(workDir, "conc-work");
    mkdirSync(srcWork, { recursive: true });
    writeFileSync(join(srcWork, "f.txt"), "v1\n");
    const { baseTreeSha, finalTreeSha } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* TreeStore;
          const base = yield* store.snapshot(srcWork, EMPTY_TREE);
          writeFileSync(join(srcWork, "f.txt"), "v2\n");
          const final = yield* store.snapshot(srcWork, base);
          return { baseTreeSha: base, finalTreeSha: final };
        }).pipe(Effect.provide(treeStoreLayer({ gitDir: treesDir, scratch: scratchDir }))),
      ),
    );

    await withStore(
      Effect.gen(function* () {
        yield* append("run-conc", [
          {
            type: "run.created",
            scope: [],
            data: {
              ...CREATED_DATA,
              // Incomplete graph missing `loops` and with `pars: null` (#23)
              graph: { nodes: { n1: { id: "n1", kind: "ai" } }, edges: [], pars: null, maps: {} },
              env: { baseTreeSha, toolchainDigest: "t", depsDigest: "d" },
            },
          },
          { type: "run.started", scope: [], data: {} },
          { type: "node.queued", scope: [], nodeId: "n1", data: {} },
          { type: "node.started", scope: [], nodeId: "n1", execId: "e1", data: {} },
          {
            type: "exec.sealing",
            scope: [],
            nodeId: "n1",
            execId: "e1",
            data: { port: "ok", output: {} },
          },
          {
            type: "exec.sealed",
            scope: [],
            nodeId: "n1",
            execId: "e1",
            data: { treeSha: finalTreeSha },
          },
          { type: "node.completed", scope: [], nodeId: "n1", execId: "e1", data: { port: "ok" } },
          { type: "run.completed", scope: [], data: {} },
        ]);

        const [c1, c2] = yield* Effect.all(
          [
            captureRunToDirectory({
              runId: "run-conc",
              treesDir,
              outDir: join(workDir, "conc-out-1"),
              bundle: true,
            }),
            captureRunToDirectory({
              runId: "run-conc",
              treesDir,
              outDir: join(workDir, "conc-out-2"),
              bundle: true,
            }),
          ],
          { concurrency: "unbounded" },
        ).pipe(Effect.provide(NodeServices.layer));

        expect(c1.captureCase.bundleSha256).toMatch(/^[0-9a-f]{64}$/);
        expect(c2.captureCase.bundleSha256).toMatch(/^[0-9a-f]{64}$/);
        expect(gitIn(treesDir, ["for-each-ref", "refs/fcktory/captures/"])).toBe("");
      }),
    );
  });

  it("preserves the winning capture when two concurrent captures target the same outDir (#24)", async () => {
    await withStore(
      Effect.gen(function* () {
        yield* append("run-same-out", [
          created(),
          { type: "run.started", scope: [], data: {} },
          { type: "run.completed", scope: [], data: {} },
        ]);

        for (let i = 0; i < 8; i += 1) {
          const sameOut = join(workDir, `race-out-${i}`);
          const [r1, r2] = yield* Effect.all(
            [
              Effect.result(
                captureRunToDirectory({
                  runId: "run-same-out",
                  outDir: sameOut,
                  bundle: false,
                }),
              ),
              Effect.result(
                captureRunToDirectory({
                  runId: "run-same-out",
                  outDir: sameOut,
                  bundle: false,
                }),
              ),
            ],
            { concurrency: "unbounded" },
          ).pipe(Effect.provide(NodeServices.layer));

          const successes = [r1, r2].filter(Result.isSuccess);
          const failures = [r1, r2].filter(Result.isFailure);
          expect(successes.length).toBe(1);
          expect(failures.length).toBe(1);
          expect(failures[0]!.failure.kind).toBe("OutputExists");
          expect(existsSync(join(sameOut, "case.json"))).toBe(true);
          const verified = yield* verifyCaptureFile(join(sameOut, "case.json")).pipe(
            Effect.provide(NodeServices.layer),
          );
          expect(verified.ok).toBe(true);
        }

        // Newly created intermediate parent directories must be 0700 (not 0755)
        const nestedOut = join(workDir, "fresh-parent", "captures", "case-nested");
        const nested = yield* captureRunToDirectory({
          runId: "run-same-out",
          outDir: nestedOut,
          bundle: false,
        }).pipe(Effect.provide(NodeServices.layer));
        expect(existsSync(nested.caseFile)).toBe(true);
        expect(statSync(join(workDir, "fresh-parent", "captures")).mode & 0o777).toBe(0o700);
        expect(statSync(nestedOut).mode & 0o777).toBe(0o700);
      }),
    );
  });
});
