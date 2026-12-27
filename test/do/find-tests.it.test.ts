import "../support/own-tmpdir.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import { captureDoBase } from "../../src/do/base.ts";
import { discoverInitialTests, probeTests } from "../../src/do/find-tests.ts";
import { prepareDoStateDirs } from "../../src/do/home.ts";
import type { DoRequest } from "../../src/do/request.ts";
import { localHomeFs } from "../../src/sandbox/claude/ephemeral-home.ts";
import { sweepLeftovers } from "../../src/sandbox/claude/sweeper.ts";
import { macSeatbeltDriver } from "../../src/sandbox/mac/driver.ts";
import { layer as storeLayer } from "../../src/store/sql.ts";
import { applyMachineDefaults, ensureMacGitShim, loadDoSettings } from "../../src/do/settings.ts";

/**
 * Real macOS Seatbelt Tool Box integration test for initial test discovery.
 * Runs only when `FCK_SANDBOX_IT=mac`.
 */
if (process.env.FCK_SANDBOX_IT === "mac") {
  describe("do/find-tests real macOS Tool Box (FCK_SANDBOX_IT=mac)", () => {
    it("runs candidates in a read-only network-free Tool Box and saves only passing tests", async () => {
      const base = realpathSync.native(mkdtempSync("/tmp/fd-it-"));
      try {
        const home = join(base, "h");
        const repo = join(base, "r");
        mkdirSync(join(repo, "test"), { recursive: true });
        execFileSync("git", ["init", "-q"], { cwd: repo });
        execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
        writeFileSync(
          join(repo, "package.json"),
          JSON.stringify({ scripts: { test: "node --test test/pass.test.mjs" } }),
        );
        writeFileSync(
          join(repo, "test", "pass.test.mjs"),
          'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => assert.equal(1 + 1, 2));\n',
        );
        writeFileSync(
          join(repo, "test", "fail.test.mjs"),
          'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("ng", () => assert.equal(1 + 1, 3));\n',
        );
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

        const prepared = Effect.runSync(prepareDoStateDirs({ home, platform: "mac" }));
        Effect.runSync(ensureMacGitShim(home));
        const captured = await Effect.runPromise(
          captureDoBase({
            worktreeRoot: repo,
            treesDir: prepared.dirs.trees,
            pinRef: "refs/fcktory/plans/p-it-1/base",
          }),
        );
        const loaded = Effect.runSync(
          loadDoSettings({ repoDir: repo, env: { FCKTORY_HOME: home } }),
        );
        const settings = applyMachineDefaults(loaded.settings, {
          home,
          platform: "mac",
          nodePath: realpathSync.native(process.execPath),
          claudePath: undefined,
          hasCltGit: true,
        });
        const request: DoRequest = {
          request: "テストを探す",
          flow: "implement",
          flowReason: "実装テスト確認",
          criteria: ["テストが通る"],
          start: { ask: false, reason: "テスト用" },
          testCandidates: [{ id: "failing", command: ["node", "--test", "test/fail.test.mjs"] }],
        };

        const discovery = await Effect.runPromise(
          discoverInitialTests({
            loaded: { ...loaded, settings },
            request,
            baseTreeSha: captured.baseTreeSha,
            dirs: prepared.dirs,
            platform: "mac",
          }),
        );

        expect(discovery.passed).toEqual([
          { id: "pkg_test", command: ["node", "--test", "test/pass.test.mjs"] },
        ]);
        expect(discovery.saved).toBe(true);
        const failingResult = discovery.results.find((r) => r.candidate.id === "failing");
        expect(failingResult?.status).toBe("failed");

        const saved = JSON.parse(readFileSync(loaded.files.repo.path, "utf8")) as {
          tests: ReadonlyArray<{ id: string }>;
        };
        expect(saved.tests.map((t) => t.id)).toEqual(["pkg_test"]);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    }, 60_000);

    it("tries a test to its end while a run that goes on sweeps the boxes", async () => {
      const base = realpathSync.native(mkdtempSync("/tmp/fd-it-"));
      try {
        const { dirs } = Effect.runSync(
          prepareDoStateDirs({ home: join(base, "h"), platform: "mac" }),
        );
        const repo = join(base, "r");
        mkdirSync(repo);
        writeFileSync(join(repo, "a.txt"), "a\n");
        const git = ["-c", "user.email=t@example.com", "-c", "user.name=t"];
        for (const args of [
          ["init", "-q"],
          ["add", "."],
          [...git, "commit", "-qm", "a"],
        ])
          execFileSync("git", args, { cwd: repo });
        const { baseTreeSha } = await Effect.runPromise(
          captureDoBase({
            worktreeRoot: repo,
            treesDir: dirs.trees,
            pinRef: "refs/fcktory/plans/p-it-2/base",
          }),
        );
        const store = join(base, "store");
        mkdirSync(store);
        let swept = 0;
        const sweeps = sweepLeftovers({
          workRoot: join(store, "work"),
          homeRoot: join(store, "homes"),
          homeFs: localHomeFs,
        }).pipe(
          Effect.tap(() => Effect.sync(() => (swept += 1))),
          Effect.andThen(Effect.sleep(200)),
          Effect.forever,
          Effect.provide(
            Layer.merge(
              storeLayer(join(store, "t.db")),
              macSeatbeltDriver({ controllerId: "ctl-of-a-run" }),
            ),
          ),
          Effect.scoped,
        );
        const command = ["node", "-e", "setTimeout(() => {}, 3_000)"] as const;
        const probed = await Effect.runPromise(
          Effect.raceFirst(
            probeTests({
              baseTreeSha,
              toolchain: undefined,
              dirs,
              platform: "mac",
              tests: [{ id: "slow", command }],
            }),
            sweeps,
          ),
        );
        expect(probed).toMatchObject([{ status: "passed" }]);
        expect(swept).toBeGreaterThan(3);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    }, 60_000);
  });
} else {
  describe.skip("do/find-tests real macOS Tool Box (set FCK_SANDBOX_IT=mac)", () => {
    it("skipped without FCK_SANDBOX_IT=mac", () => {});
  });
}
