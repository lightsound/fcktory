import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "../../src/ir/dsl.ts";
import { append, bellsLayer } from "../../src/store/events.ts";
import { layer as storeLayer } from "../../src/store/sql.ts";
import { EMPTY_TREE, TreeStore, treeStoreLayer } from "../../src/tree/store.ts";
import { CREATED_DATA, created } from "../support/created.ts";
import { invokeCli } from "../support/invoke-cli.ts";

let workDir = "";

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "fck-capture-cli-"));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe("fcktory capture CLI", () => {
  it.effect("renders help for capture and capture verify", () =>
    Effect.gen(function* () {
      const root = yield* invokeCli(["--help"]);
      expect(root.ok).toBe(true);
      expect(root.stdout).toContain("capture");

      const capHelp = yield* invokeCli(["capture", "--help"]);
      expect(capHelp.ok).toBe(true);
      expect(capHelp.stdout).toContain("--state-dir");
      expect(capHelp.stdout).toContain("--out");
      expect(capHelp.stdout).toContain("--case-id");
      expect(capHelp.stdout).toContain("--json");
      expect(capHelp.stdout).toContain("verify");

      const verifyHelp = yield* invokeCli(["capture", "verify", "--help"]);
      expect(verifyHelp.ok).toBe(true);
      expect(verifyHelp.stdout).toContain("--json");
    }),
  );

  it.effect("refuses missing DB without creating state or output directories", () =>
    Effect.gen(function* () {
      const stateDir = join(workDir, "missing-state");
      const outDir = join(workDir, "missing-out");
      const res = yield* invokeCli([
        "capture",
        "run-missing",
        "--state-dir",
        stateDir,
        "--out",
        outDir,
      ]);
      expect(res.ok).toBe(false);
      expect((res.error as { _tag?: string } | undefined)?._tag).toBe("UserError");
      expect(existsSync(stateDir)).toBe(false);
      expect(existsSync(outDir)).toBe(false);
    }),
  );

  it("captures a simulated run with --json and verifies it with capture verify", async () => {
    const dbPath = join(workDir, "factory.db");
    const outDir = join(workDir, "sim-case");

    const sim = await Effect.runPromise(
      invokeCli(["simulate", "--json", "--db", dbPath, "--run-id", "sim-cap-1"]),
    );
    expect(sim.ok).toBe(true);

    const cap = await Effect.runPromise(
      invokeCli([
        "capture",
        "sim-cap-1",
        "--db",
        dbPath,
        "--out",
        outDir,
        "--case-id",
        "sim-fixture-1",
        "--no-bundle",
        "--json",
      ]),
    );
    expect(cap.ok).toBe(true);
    expect(cap.spans).toContain("fcktory.cli.capture");
    const summary = JSON.parse(cap.stdout) as {
      caseId: string;
      sourceRunId: string;
      classification: string;
      caseFile: string;
      integritySha256: string;
    };
    expect(summary.caseId).toBe("sim-fixture-1");
    expect(summary.sourceRunId).toBe("sim-cap-1");
    expect(summary.caseFile).toBe(join(outDir, "case.json"));
    expect(existsSync(summary.caseFile)).toBe(true);

    const ver = await Effect.runPromise(
      invokeCli(["capture", "verify", summary.caseFile, "--json"]),
    );
    expect(ver.ok).toBe(true);
    expect(ver.spans).toContain("fcktory.cli.capture.verify");
    const verJson = JSON.parse(ver.stdout) as { ok: boolean; caseId: string };
    expect(verJson.ok).toBe(true);
    expect(verJson.caseId).toBe("sim-fixture-1");
  }, 60_000);

  it("shows no character that hides or moves a cursor from a case somebody made up", async () => {
    const dbPath = join(workDir, "factory.db");
    const evil = "a\u001b[2J\u202e\u0085\nok: true";
    await Effect.runPromise(invokeCli(["simulate", "--json", "--db", dbPath, "--run-id", "s1"]));
    const args = ["capture", "s1", "--db", dbPath, "--no-bundle", "--out", join(workDir, "c")];
    expect((await Effect.runPromise(invokeCli(args))).ok).toBe(true);
    const caseFile = join(workDir, "c", "case.json");
    const { integritySha256: _old, ...body } = JSON.parse(readFileSync(caseFile, "utf8"));
    const verify = async (more: object, ...flags: ReadonlyArray<string>) => {
      const next = { ...body, ...more };
      const integritySha256 = createHash("sha256").update(canonicalJson(next)).digest("hex");
      writeFileSync(caseFile, JSON.stringify({ ...next, integritySha256 }));
      const res = await Effect.runPromise(invokeCli(["capture", "verify", caseFile, ...flags]));
      const said = [
        ...res.stdout.split("\n"),
        ...(res.ok ? [] : [(res.error as { userMessage: string }).userMessage]),
      ];
      for (const line of said) expect(line).not.toMatch(/[\p{Cc}\p{Cf}]/u);
      return { ...res, said };
    };
    const shown = await verify({ caseId: evil });
    expect(shown.ok).toBe(true);
    expect(shown.said.filter((line) => line.startsWith("ok: "))).toHaveLength(1);
    expect(JSON.parse((await verify({ caseId: evil }, "--json")).stdout).caseId).toBe(evil);
    expect((await verify({ [evil]: 1 })).ok).toBe(false);
  }, 60_000);

  it("captures with real trees.git bundle and rejects tampered case.json in capture verify", async () => {
    const stateDir = join(workDir, "state");
    const controlDir = join(stateDir, "control");
    const dbPath = join(controlDir, "factory.db");
    const treesDir = join(controlDir, "trees.git");
    const scratchDir = join(controlDir, "scratch");
    const srcDir = join(workDir, "repo");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, "file.txt"), "hello world\n");

    const baseTreeSha = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* TreeStore;
          return yield* store.snapshot(srcDir, EMPTY_TREE);
        }).pipe(Effect.provide(treeStoreLayer({ gitDir: treesDir, scratch: scratchDir }))),
      ),
    );

    await Effect.runPromise(
      Effect.scoped(
        append("run-cli-git", [
          created({ env: { baseTreeSha, toolchainDigest: "t", depsDigest: "d" } }),
          { type: "run.started", scope: [], data: {} },
          { type: "run.failed", scope: [], data: { failure: "timeout" } },
        ]).pipe(Effect.provide(Layer.merge(storeLayer(dbPath, "linux"), bellsLayer))),
      ),
    );

    const outDir = join(workDir, "cli-git-out");
    const cap = await Effect.runPromise(
      invokeCli(["capture", "run-cli-git", "--state-dir", stateDir, "--out", outDir, "--json"]),
    );
    expect(cap.ok).toBe(true);
    const out = JSON.parse(cap.stdout) as {
      caseFile: string;
      bundlePath?: string;
      classification: string;
    };
    expect(out.classification).toBe("failed");
    expect(out.bundlePath).toBe(join(outDir, "trees.bundle"));
    expect(existsSync(out.bundlePath!)).toBe(true);

    const verOk = await Effect.runPromise(invokeCli(["capture", "verify", out.caseFile, "--json"]));
    expect(verOk.ok).toBe(true);

    // Tamper 1 byte of case.json
    const doc = JSON.parse(readFileSync(out.caseFile, "utf8")) as Record<string, unknown>;
    doc.classification = "completed";
    writeFileSync(out.caseFile, JSON.stringify(doc, null, 2));

    const verBad = await Effect.runPromise(
      invokeCli(["capture", "verify", out.caseFile, "--json"]),
    );
    expect(verBad.ok).toBe(false);
    expect((verBad.error as { _tag?: string } | undefined)?._tag).toBe("UserError");
  });

  it("supports human-readable text output and rejects invalid --case-id or unknown runId", async () => {
    const dbPath = join(workDir, "text-factory.db");
    await Effect.runPromise(
      Effect.scoped(
        append("run-text-1", [
          created(),
          { type: "run.started", scope: [], data: {} },
          { type: "run.completed", scope: [], data: {} },
        ]).pipe(Effect.provide(Layer.merge(storeLayer(dbPath, "linux"), bellsLayer))),
      ),
    );

    const outDir = join(workDir, "text-out");
    const capText = await Effect.runPromise(
      invokeCli(["capture", "run-text-1", "--db", dbPath, "--out", outDir, "--no-bundle"]),
    );
    expect(capText.ok).toBe(true);
    expect(capText.stdout).toContain("caseId: case-run-text-1");
    expect(capText.stdout).toContain("classification: completed");

    const verText = await Effect.runPromise(
      invokeCli(["capture", "verify", join(outDir, "case.json")]),
    );
    expect(verText.ok).toBe(true);
    expect(verText.stdout).toContain("ok: true");
    expect(verText.stdout).toContain("bundleVerified: false");

    const badCaseId = await Effect.runPromise(
      invokeCli([
        "capture",
        "run-text-1",
        "--db",
        dbPath,
        "--out",
        join(workDir, "bad-id-out"),
        "--case-id",
        "bad/id",
      ]),
    );
    expect(badCaseId.ok).toBe(false);
    expect((badCaseId.error as { _tag?: string } | undefined)?._tag).toBe("UserError");

    const unknownRunOut = join(workDir, "unknown-run-out");
    const unknownRun = await Effect.runPromise(
      invokeCli(["capture", "no-such-run", "--db", dbPath, "--out", unknownRunOut]),
    );
    expect(unknownRun.ok).toBe(false);
    expect((unknownRun.error as { _tag?: string } | undefined)?._tag).toBe("UserError");
    expect(existsSync(unknownRunOut)).toBe(false);
  });

  it("handles long or dot-containing runIds without --case-id and defaults --out under --state-dir (#5/#11/#12)", async () => {
    const stateDir = join(workDir, "custom-state");
    const controlDir = join(stateDir, "control");
    const dbPath = join(controlDir, "factory.db");
    const treesDir = join(controlDir, "trees.git");
    const scratchDir = join(controlDir, "scratch");
    const srcDir = join(workDir, "src-special");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, "x.txt"), "hello\n");
    const baseTreeSha = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          return yield* (yield* TreeStore).snapshot(srcDir, EMPTY_TREE);
        }).pipe(Effect.provide(treeStoreLayer({ gitDir: treesDir, scratch: scratchDir }))),
      ),
    );

    const longRunId = "r".repeat(126);
    const specialIds = [longRunId, "fix..1", "run.", "build.lock"];
    await Effect.runPromise(
      Effect.scoped(
        Effect.forEach(specialIds, (id) =>
          append(id, [
            created({ env: { baseTreeSha, toolchainDigest: "t", depsDigest: "d" } }),
            { type: "run.started", scope: [], data: {} },
            { type: "run.completed", scope: [], data: {} },
          ]),
        ).pipe(Effect.provide(Layer.merge(storeLayer(dbPath, "linux"), bellsLayer))),
      ),
    );

    for (const id of specialIds) {
      const res = await Effect.runPromise(
        invokeCli(["capture", id, "--state-dir", stateDir, "--json"]),
      );
      expect(res.ok).toBe(true);
      const parsed = JSON.parse(res.stdout) as {
        caseId: string;
        caseFile: string;
        pinRefs: ReadonlyArray<{ ref: string; treeSha: string }>;
      };
      expect(parsed.caseId).toBe(`case-${id}`);
      expect(parsed.caseFile).toBe(join(stateDir, "captures", `case-${id}`, "case.json"));
      expect(existsSync(parsed.caseFile)).toBe(true);
      expect(parsed.pinRefs.length).toBe(1);
      expect(parsed.pinRefs[0]!.treeSha).toBe(baseTreeSha);
    }

    // Passing --db without --trees-dir resolves trees.git next to --db, and live mode without trees.git fails
    const isolatedDir = join(workDir, "live-no-trees");
    mkdirSync(isolatedDir, { recursive: true });
    const liveDb = join(isolatedDir, "factory.db");
    await Effect.runPromise(
      Effect.scoped(
        append("run-live-no-trees", [
          {
            type: "run.created",
            scope: [],
            data: {
              ...CREATED_DATA,
              mode: "live",
              env: { baseTreeSha: EMPTY_TREE, toolchainDigest: "t", depsDigest: "d" },
            },
          },
          { type: "run.started", scope: [], data: {} },
          { type: "run.failed", scope: [], data: { failure: "crash" } },
        ]).pipe(Effect.provide(Layer.merge(storeLayer(liveDb, "linux"), bellsLayer))),
      ),
    );
    const liveMissing = await Effect.runPromise(
      invokeCli([
        "capture",
        "run-live-no-trees",
        "--db",
        liveDb,
        "--out",
        join(workDir, "out-live-fail"),
      ]),
    );
    expect(liveMissing.ok).toBe(false);
    expect(existsSync(join(workDir, "out-live-fail"))).toBe(false);

    // #20(a): live run with --no-bundle still requires trees.git for pinning
    const liveNoBundle = await Effect.runPromise(
      invokeCli([
        "capture",
        "run-live-no-trees",
        "--db",
        liveDb,
        "--no-bundle",
        "--out",
        join(workDir, "out-live-nobundle"),
      ]),
    );
    expect(liveNoBundle.ok).toBe(false);
    expect(existsSync(join(workDir, "out-live-nobundle"))).toBe(false);

    // #20(c): explicit --state-dir + --db resolves trees.git under <state-dir>/control/trees.git (matching fcktory run)
    const customDb = join(workDir, "separate-custom.db");
    await Effect.runPromise(
      Effect.scoped(
        append("run-combo", [
          {
            type: "run.created",
            scope: [],
            data: {
              ...CREATED_DATA,
              mode: "live",
              env: { baseTreeSha, toolchainDigest: "t", depsDigest: "d" },
            },
          },
          { type: "run.started", scope: [], data: {} },
          { type: "run.completed", scope: [], data: {} },
        ]).pipe(Effect.provide(Layer.merge(storeLayer(customDb, "linux"), bellsLayer))),
      ),
    );
    const combo = await Effect.runPromise(
      invokeCli([
        "capture",
        "run-combo",
        "--state-dir",
        stateDir,
        "--db",
        customDb,
        "--out",
        join(workDir, "out-combo"),
        "--json",
      ]),
    );
    expect(combo.ok).toBe(true);
    const comboJson = JSON.parse(combo.stdout) as {
      pinRefs: ReadonlyArray<unknown>;
      bundlePath?: string;
    };
    expect(comboJson.pinRefs.length).toBe(1);
    expect(comboJson.bundlePath).toBe(join(workDir, "out-combo", "trees.bundle"));

    // #16/#20(b): simulate run without trees.git warns explicitly instead of silent skip
    const simDb = join(workDir, "sim-warn.db");
    const simRun = await Effect.runPromise(
      invokeCli(["simulate", "--json", "--db", simDb, "--run-id", "sim-warn-1"]),
    );
    expect(simRun.ok).toBe(true);
    const simCap = await Effect.runPromise(
      invokeCli([
        "capture",
        "sim-warn-1",
        "--db",
        simDb,
        "--out",
        join(workDir, "out-sim-warn"),
        "--json",
      ]),
    );
    expect(simCap.ok).toBe(true);
    expect(simCap.stderr).toContain("warning:");
    const simCapJson = JSON.parse(simCap.stdout) as { warnings?: ReadonlyArray<string> };
    expect((simCapJson.warnings ?? []).length).toBeGreaterThan(0);

    // #25: --db only (no --state-dir) falls back to default .fcktory/control/trees.git when sibling trees.git is absent
    const cwdDir = join(workDir, "cwd-default-state");
    const cwdTrees = join(cwdDir, ".fcktory", "control", "trees.git");
    const cwdScratch = join(cwdDir, ".fcktory", "control", "scratch");
    const cwdSrc = join(workDir, "cwd-src");
    mkdirSync(cwdSrc, { recursive: true });
    writeFileSync(join(cwdSrc, "f.txt"), "from cwd\n");
    const cwdTreeSha = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          return yield* (yield* TreeStore).snapshot(cwdSrc, EMPTY_TREE);
        }).pipe(Effect.provide(treeStoreLayer({ gitDir: cwdTrees, scratch: cwdScratch }))),
      ),
    );
    const externalDb = join(workDir, "external-only.db");
    await Effect.runPromise(
      Effect.scoped(
        append("run-db-only-cwd", [
          {
            type: "run.created",
            scope: [],
            data: {
              ...CREATED_DATA,
              mode: "live",
              env: { baseTreeSha: cwdTreeSha, toolchainDigest: "t", depsDigest: "d" },
            },
          },
          { type: "run.started", scope: [], data: {} },
          { type: "run.completed", scope: [], data: {} },
        ]).pipe(Effect.provide(Layer.merge(storeLayer(externalDb, "linux"), bellsLayer))),
      ),
    );
    const prevCwd = process.cwd();
    process.chdir(cwdDir);
    try {
      const dbOnlyRes = await Effect.runPromise(
        invokeCli([
          "capture",
          "run-db-only-cwd",
          "--db",
          externalDb,
          "--out",
          join(workDir, "out-db-only-cwd"),
          "--json",
        ]),
      );
      expect(dbOnlyRes.ok).toBe(true);
      const parsed = JSON.parse(dbOnlyRes.stdout) as {
        pinRefs: ReadonlyArray<unknown>;
        bundlePath?: string;
      };
      expect(parsed.pinRefs.length).toBe(1);
      expect(parsed.bundlePath).toBe(join(workDir, "out-db-only-cwd", "trees.bundle"));
    } finally {
      process.chdir(prevCwd);
    }
  });
});
