import "../support/own-tmpdir.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { captureDoBase } from "../../src/do/base.ts";
import { probeWorkflowCommands } from "../../src/do/find-tests.ts";
import { prepareDoStateDirs } from "../../src/do/home.ts";
import { command, workflow } from "../../src/do/kit.ts";
import { createPlanId, planWorkflowOf, saveDoPlan, specSha256Of } from "../../src/do/plan-store.ts";
import type { DoRequest } from "../../src/do/request.ts";
import { startDoPlan } from "../../src/do/run.ts";
import { applyMachineDefaults, ensureMacGitShim, loadDoSettings } from "../../src/do/settings.ts";
import { buildDoSpec } from "../../src/do/spec.ts";

/**
 * Real sandbox Tool Box integration test for stage 5 ②:
 * - pre-run command probing (`probeWorkflowCommands`)
 * - checks-only workflow (`kind: "checks"`) running end-to-end with zero AI CLIs configured
 * Runs only when `FCK_SANDBOX_IT=mac` or `FCK_SANDBOX_IT=linux`.
 */
const PLATFORM = process.env.FCK_SANDBOX_IT;

if (PLATFORM === "mac" || PLATFORM === "linux") {
  describe(`stage 5 ②: real ${PLATFORM} Tool Box for command probe & checks workflow (FCK_SANDBOX_IT=${PLATFORM})`, () => {
    it("probes commands and runs a checks-only workflow without any AI CLI installed", async () => {
      const base = realpathSync.native(mkdtempSync("/tmp/s5b-it-"));
      try {
        const home = join(base, "h");
        const repo = join(base, "r");
        mkdirSync(join(repo, "scripts"), { recursive: true });
        execFileSync("git", ["init", "-q"], { cwd: repo });
        execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
        writeFileSync(join(repo, "scripts", "pass.mjs"), 'console.log("PASS_OK");\n');
        writeFileSync(
          join(repo, "scripts", "fail2.mjs"),
          'console.error("TYPE_ERR_LINE"); process.exit(2);\n',
        );
        // Of a repository of its own: a status, as a tool that takes any word on stderr for a failure.
        writeFileSync(
          join(repo, "scripts", "git.mjs"),
          `import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const cwd = mkdtempSync(join(tmpdir(), "g-"));
writeFileSync(join(cwd, "a.txt"), "a");
const said = [["init", "-q"], ["add", "a.txt"], ["status", "--porcelain"], ["check-attr", "-a", "a.txt"]]
  .map((args) => spawnSync("git", args, { cwd, encoding: "utf8" }))
  .map(({ status, stderr }) => (status === 0 ? stderr : "exit " + status + stderr))
  .join("");
if (said !== "") { console.error(said); process.exit(1); }
`,
        );
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

        const prepared = Effect.runSync(prepareDoStateDirs({ home, platform: PLATFORM }));
        if (PLATFORM === "mac") Effect.runSync(ensureMacGitShim(home));
        const captured = await Effect.runPromise(
          captureDoBase({
            worktreeRoot: repo,
            treesDir: prepared.dirs.trees,
            pinRef: "refs/fcktory/plans/p-s5b-it/base",
          }),
        );
        const loaded = Effect.runSync(
          loadDoSettings({ repoDir: repo, env: { FCKTORY_HOME: home } }),
        );
        const settings = applyMachineDefaults(loaded.settings, {
          home,
          platform: PLATFORM,
          nodePath: realpathSync.native(process.execPath),
          claudePath: undefined,
          hasCltGit: PLATFORM === "mac",
        });

        const passCmd = command({ id: "ok", label: "正常検査", run: ["node", "scripts/pass.mjs"] });
        const failCmd = command({
          id: "tc",
          label: "型チェック",
          run: ["node", "scripts/fail2.mjs"],
          failCodes: [1, 2],
        });
        const gitCmd = command({ id: "git", label: "git", run: ["node", "scripts/git.mjs"] });
        const probed = await Effect.runPromise(
          probeWorkflowCommands({
            commands: [passCmd, failCmd, gitCmd],
            baseTreeSha: captured.baseTreeSha,
            toolchain: settings.toolchain,
            dirs: prepared.dirs,
            platform: PLATFORM,
          }),
        );
        expect(
          probed.map((p) => p.status),
          JSON.stringify(probed),
        ).toEqual(["passed", "failed", "passed"]);

        const checksRecipe = workflow({
          name: "it-checks",
          kind: "checks",
          description: "実箱の検査工程",
          steps: [failCmd, passCmd],
        });
        const request: DoRequest = {
          request: "検査を実行",
          flow: "checks",
          flowReason: "実箱検査",
          criteria: [],
          start: { ask: false, reason: "検査のみ" },
        };
        const planId = createPlanId();
        const spec = buildDoSpec(settings, request, captured.baseTreeSha, checksRecipe, planId);
        const runId = `run-${planId}`;
        const wf = planWorkflowOf(checksRecipe);
        Effect.runSync(
          saveDoPlan(home, {
            version: 1,
            planId,
            createdAt: new Date().toISOString(),
            request,
            settings,
            spec,
            ...(wf === undefined ? {} : { workflow: wf }),
            worktreeRoot: repo,
            repoRoot: repo,
            baseCommitSha: captured.baseCommitSha,
            baseTreeSha: captured.baseTreeSha,
            runId,
            summary: "実箱の検査要約",
            askBeforeStart: false,
            specSha256: specSha256Of(spec),
          }),
        );

        const out = await Effect.runPromise(
          startDoPlan({
            home,
            planId,
            confirmed: false,
            say: () => Effect.void,
            warn: () => Effect.void,
          }),
        );
        expect(out.exitCode).toBe(3);
        expect(out.text).toContain("型チェック");
        expect(out.text).toContain("TYPE_ERR_LINE");
        expect(out.text).toContain("正常検査");
        expect(out.text).toContain("合格");
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    }, 60_000);
  });
} else {
  describe.skip("stage 5 ②: real Tool Box integration test (set FCK_SANDBOX_IT=mac or linux)", () => {
    it("skipped without FCK_SANDBOX_IT", () => {});
  });
}
