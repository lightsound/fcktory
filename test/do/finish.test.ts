import { describe, expect, it } from "vitest";
import { Effect, Layer, Result } from "effect";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { withRules } from "../../src/run/repo-rules.ts";
import { instructionsWithRules } from "../../src/run/live-ship.ts";
import type { RunSpecInput } from "../../src/run/run-spec.ts";
import { captureDoBase } from "../../src/do/base.ts";
import { finishDoPlan } from "../../src/do/finish.ts";
import { prepareDoStateDirs } from "../../src/do/home.ts";
import { saveDoPlan, specSha256Of, type DoPlanRecord } from "../../src/do/plan-store.ts";
import type { DoRequest } from "../../src/do/request.ts";
import {
  mergeDoSettings,
  type RepoSettings,
  type ResolvedDoSettings,
} from "../../src/do/settings.ts";
import { buildDoSpec, validateDoSpec } from "../../src/do/spec.ts";
import { drive } from "../../src/engine/drive.ts";
import {
  AiExecutor,
  BrokerHost,
  GateDesk,
  MapSource,
  ReviewedFiles,
  Secrets,
  Shipper,
  ToolRunner,
} from "../../src/engine/services.ts";
import { startRun } from "../../src/engine/start.ts";
import type { ReviewV1 } from "../../src/ir/findings.ts";
import { bellsLayer } from "../../src/store/events.ts";
import { layer as storeLayer } from "../../src/store/sql.ts";
import { TreeStore, treeStoreLayer } from "../../src/tree/store.ts";
import { writtenKeyOf } from "../../src/tools/deps/store-key.ts";
import { ENV } from "../support/hand-log.ts";
import { invokeCli } from "../support/invoke-cli.ts";
import { asMac } from "../support/as-mac.ts";

const makeShortTempDir = (prefix = "f5-"): string => {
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

const initRepo = (dir: string) => {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.name", "Owner"]);
  git(dir, ["config", "user.email", "owner@example.com"]);
  writeFileSync(join(dir, "a.ts"), "export const x = 1;\n");
  writeFileSync(join(dir, "secret.env"), "TOKEN=old\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "init"]);
};

const CLEAN_REVIEW: ReviewV1 = { findings: [], cleared: [], prior: [] };

type Told = NonNullable<Parameters<typeof setupCompletedPlan>[0]["told"]>;
const setupCompletedPlan = async (options: {
  readonly root: string;
  readonly home?: string;
  readonly repo?: string;
  readonly planId: string;
  readonly repoSettings: RepoSettings;
  readonly editWorktree: (workDir: string) => void;
  /** What the run has on record that its AIs were told; the plan's own instructions if unsaid. */
  readonly told?: (
    spec: RunSpecInput,
    baseTreeSha: string,
    dirs: { readonly trees: string; readonly scratch: string },
  ) => Promise<RunSpecInput["instructions"]>;
  readonly dependencies?: ResolvedDoSettings["dependencies"];
  readonly judgeReply?:
    | { readonly port: "skip" | "ask"; readonly reason: string }
    | { readonly failed: "timeout" };
}) => {
  const repo = options.repo ?? join(options.root, "repo");
  const home = options.home ?? join(options.root, "home");
  if (!existsSync(join(repo, ".git"))) initRepo(repo);

  const platform = "mac" as const;
  const stateDirs = await Effect.runPromise(prepareDoStateDirs({ home, platform, repoRoot: repo }));
  const base = await Effect.runPromise(
    captureDoBase({
      worktreeRoot: repo,
      treesDir: stateDirs.dirs.trees,
      pinRef: `refs/fcktory/plans/${options.planId}/base`,
    }),
  );

  const request: DoRequest = {
    request: "変更を適用してほしい（この原文はコミットに入れない）",
    flow: "implement",
    flowReason: "実装のため",
    criteria: ["変更が反映されている"],
    start: { ask: false, reason: "小規模" },
  };
  const merged = await Effect.runPromise(mergeDoSettings({ repo: options.repoSettings }));
  const settings: ResolvedDoSettings = {
    ...merged.settings,
    ...(options.dependencies === undefined ? {} : { dependencies: options.dependencies }),
  };
  const spec = buildDoSpec(settings, request, base.baseTreeSha);
  const validated = await Effect.runPromise(validateDoSpec(spec));
  const runId = `run-${options.planId}`;
  const instructions =
    (await options.told?.(validated, base.baseTreeSha, stateDirs.dirs)) ?? validated.instructions;

  // Build real modified tree in trees.git.
  const workDir = join(stateDirs.dirs.scratch, `edit-${options.planId}`);
  const nextTreeSha = await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* TreeStore;
      yield* store.materialize(base.baseTreeSha, workDir);
      options.editWorktree(workDir);
      return yield* store.snapshot(workDir, base.baseTreeSha);
    }).pipe(
      Effect.provide(
        treeStoreLayer({ gitDir: stateDirs.dirs.trees, scratch: stateDirs.dirs.scratch }),
      ),
    ),
  );

  // Run the real engine against factory.db so the event log is genuine.
  const dbLayer = Layer.merge(storeLayer(stateDirs.dirs.db), bellsLayer);
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* startRun({
        runId,
        graph: validated.graph,
        cast: validated.cast,
        policy: validated.policy,
        instructions,
        ...(validated.review === undefined ? {} : { review: validated.review }),
        quota: validated.quota,
        mode: "simulate",
        env: { ...ENV, baseTreeSha: base.baseTreeSha },
      });

      const parts = Layer.mergeAll(
        Layer.succeed(AiExecutor, {
          run: (aiReq) =>
            Effect.gen(function* () {
              if (
                aiReq.node.id === "judge" &&
                options.judgeReply &&
                "failed" in options.judgeReply
              ) {
                return {
                  _tag: "failed" as const,
                  failure: options.judgeReply.failed,
                  detail: "judge timeout",
                  tokens: 1,
                  costUsd: 0,
                };
              }
              const { seal } = yield* Effect.promise(() => import("../../src/store/executions.ts"));
              if (aiReq.node.id === "impl") {
                yield* Effect.orDie(seal(aiReq.execId, "done", { summary: "a.ts を更新しました" }));
                return { _tag: "submitted" as const, treeSha: nextTreeSha, tokens: 1, costUsd: 0 };
              }
              if (aiReq.node.id.startsWith("review_")) {
                yield* Effect.orDie(seal(aiReq.execId, "approved", CLEAN_REVIEW));
                return {
                  _tag: "submitted" as const,
                  treeSha: aiReq.inputTreeSha,
                  tokens: 1,
                  costUsd: 0,
                };
              }
              if (aiReq.node.id === "judge") {
                const jr =
                  options.judgeReply && !("failed" in options.judgeReply)
                    ? options.judgeReply
                    : { port: "skip" as const, reason: "問題なし" };
                yield* Effect.orDie(seal(aiReq.execId, jr.port, { reason: jr.reason }));
                return {
                  _tag: "submitted" as const,
                  treeSha: aiReq.inputTreeSha,
                  tokens: 1,
                  costUsd: 0,
                };
              }
              return yield* Effect.die(`unexpected node ${aiReq.node.id}`);
            }).pipe(Effect.provide(dbLayer), Effect.orDie),
          seal: () => Effect.die("unexpected seal"),
        }),
        Layer.succeed(ToolRunner, {
          fingerprint: Effect.succeed({
            toolchainDigest: ENV.toolchainDigest,
            depsDigest: ENV.depsDigest,
          }),
          check: () => Effect.succeed({ _tag: "exited" as const, port: "pass" }),
        }),
        Layer.succeed(GateDesk, {
          present: () => Effect.void,
          look: () =>
            Effect.succeed({
              risk: {
                tier: "tier0",
                reasons: ["small"],
                changedPaths: ["a.ts"],
                deletedPaths: [],
                protectedHits: [],
              },
              diff: { text: "", isCut: false },
            }),
        }),
        Layer.succeed(ReviewedFiles, { read: () => Effect.succeed(new Map()) }),
        Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
        Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
        Layer.succeed(BrokerHost, {
          open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
        }),
        Layer.succeed(Secrets, { capability: (id) => Effect.succeed(`cap-${id}`) }),
      );

      yield* drive(runId, "simulate").pipe(Effect.provide(parts));
    }).pipe(Effect.provide(dbLayer)),
  );

  const plan: DoPlanRecord = {
    version: 1,
    planId: options.planId,
    createdAt: "2026-12-26T00:00:00.000Z",
    request,
    settings,
    spec,
    worktreeRoot: repo,
    repoRoot: repo,
    baseCommitSha: base.baseCommitSha,
    baseTreeSha: base.baseTreeSha,
    runId,
    summary: "summary",
    askBeforeStart: false,
    specSha256: specSha256Of(spec),
  };
  await Effect.runPromise(saveDoPlan(home, plan));

  return { repo, home, plan, nextTreeSha, dbPath: stateDirs.dirs.db };
};

asMac();

describe("the dependencies of what a run made (deps-store.md §15)", () => {
  const SHA = `sha512-${"A".repeat(86)}==`;
  const lockOf = (names: ReadonlyArray<string>) =>
    JSON.stringify({
      lockfileVersion: 3,
      configVersion: 1,
      workspaces: {
        "": { name: "r", dependencies: Object.fromEntries(names.map((n) => [n, "1"])) },
      },
      packages: Object.fromEntries(names.map((n) => [n, [`${n}@1.0.0`, "", {}, SHA]])),
    });
  const manifestOf = (names: ReadonlyArray<string>) =>
    JSON.stringify({ name: "r", dependencies: Object.fromEntries(names.map((n) => [n, "1"])) });
  const QUIET: RepoSettings = {
    visibility: "private",
    confirm: { finish: "never" },
    agents: { review: [] },
  };
  const makeRepo = (root: string) => {
    const repo = join(root, "repo");
    initRepo(repo);
    writeFileSync(join(repo, "package.json"), manifestOf(["ms"]));
    writeFileSync(join(repo, "bun.lock"), lockOf(["ms"]));
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "deps"]);
    return repo;
  };
  const statusOf = async (home: string, planId: string) => {
    const before = process.env.FCKTORY_HOME;
    process.env.FCKTORY_HOME = home;
    try {
      const out = await Effect.runPromise(invokeCli(["do", "status", planId, "--json"]));
      return JSON.parse(out.stdout) as { readonly status: string; readonly detail: string };
    } finally {
      if (before === undefined) delete process.env.FCKTORY_HOME;
      else process.env.FCKTORY_HOME = before;
    }
  };

  it("asks the owner, and makes no branch, where a change could not be installed and no check saw it", async () => {
    await withTempDir(async (root) => {
      const repo = makeRepo(root);
      const { home, plan, nextTreeSha } = await setupCompletedPlan({
        root,
        repo,
        planId: "p-dep",
        repoSettings: QUIET,
        editWorktree: (dir) => writeFileSync(join(dir, "package.json"), manifestOf(["ms", "zod"])),
      });
      const asked = await Effect.runPromise(finishDoPlan({ home, planId: plan.planId }));
      expect(asked.outcome.kind).toBe("ask");
      expect(asked.outcome.askTriggers).toEqual(["dependencies"]);
      expect(asked.report).toMatch(/依存の変更を入れられませんでした/);
      expect(asked.report).toContain("zod");
      expect(git(repo, ["branch", "--list", "fcktory/*"]).trim()).toBe("");
      expect(await statusOf(home, plan.planId)).toMatchObject({ status: "waiting_human" });
      const approved = await Effect.runPromise(
        finishDoPlan({ home, planId: plan.planId, approve: nextTreeSha.slice(0, 12) }),
      );
      expect(approved.outcome.kind).toBe("deliver");
      expect(approved.report).toMatch(/入れられませんでした/);
      expect(await statusOf(home, plan.planId)).toMatchObject({ status: "completed" });
    });
  });

  it("asks of the first dependency of a repository without any, whose plan installs nothing", async () => {
    await withTempDir(async (root) => {
      const repo = join(root, "repo");
      initRepo(repo);
      writeFileSync(join(repo, "package.json"), '{"name":"r"}');
      git(repo, ["add", "."]);
      git(repo, ["commit", "-q", "-m", "no deps"]);
      const { home, plan } = await setupCompletedPlan({
        root,
        repo,
        planId: "p-first",
        repoSettings: QUIET,
        editWorktree: (dir) => writeFileSync(join(dir, "package.json"), manifestOf(["zod"])),
      });
      const asked = await Effect.runPromise(finishDoPlan({ home, planId: plan.planId }));
      expect(asked.outcome.kind).toBe("ask");
      expect(asked.outcome.askTriggers).toEqual(["dependencies"]);
      expect(asked.report).toContain("このリポには依存がまだ無く、最初の 1 件はここでは足せません");
      expect(asked.report).not.toContain("元のまま");
    });
  });

  it("tells what was installed, by the record of the bun of the plan alone", async () => {
    await withTempDir(async (root) => {
      const repo = makeRepo(root);
      const bun = join(root, "bun");
      writeFileSync(bun, "bun's bytes");
      const { home, plan } = await setupCompletedPlan({
        root,
        repo,
        planId: "p-dep2",
        repoSettings: QUIET,
        dependencies: { bun, version: "1.4.4" },
        editWorktree: (dir) => {
          writeFileSync(join(dir, "package.json"), manifestOf(["ms", "zod"]));
          writeFileSync(join(dir, "bun.lock"), lockOf(["ms", "zod"]));
        },
      });
      const finish = () => Effect.runPromise(finishDoPlan({ home, planId: plan.planId }));
      // Nothing on record: that nobody knows is said, and keeps nothing back.
      const unknown = await finish();
      expect(unknown.outcome.kind).toBe("deliver");
      expect(unknown.report).toMatch(/依存の変更.*確かめられませんでした/s);

      const facts = {
        manager: "bun",
        version: "1.4.4",
        sha256: createHash("sha256").update("bun's bytes").digest("hex"),
        platform: process.platform,
        arch: process.arch,
      };
      const files = [
        { path: "package.json", text: manifestOf(["ms", "zod"]) },
        { path: "bun.lock", text: lockOf(["ms"]) },
      ];
      const store = join(home, "state", "deps");
      mkdirSync(store, { recursive: true });
      const db = new DatabaseSync(join(store, "uses.db"));
      db.exec("CREATE TABLE written (key TEXT PRIMARY KEY, record TEXT NOT NULL)");
      db.prepare("INSERT INTO written VALUES (?, ?)").run(
        writtenKeyOf(facts, files),
        JSON.stringify({
          lockfile: lockOf(["ms", "zod"]),
          changes: {
            asked: [{ path: "package.json", field: "dependencies", name: "zod", to: "1" }],
            packages: [
              {
                name: "zod",
                kind: "added",
                to: ["1.0.0"],
                published: { "1.0.0": "2026-01-02T00:00:00.000Z" },
              },
            ],
          },
        }),
      );
      db.close();
      const known = await finish();
      expect(known.outcome.kind).toBe("deliver");
      expect(known.report).toMatch(/足した: zod 1\.0\.0（2026-01-02 公開）/);
      // Another bun in its place wrote none of it.
      writeFileSync(bun, "other bytes");
      expect((await finish()).report).toMatch(/確かめられませんでした/);
    });
  });

  it("says nothing where no dependency changed", async () => {
    await withTempDir(async (root) => {
      const { home, plan } = await setupCompletedPlan({
        root,
        repo: makeRepo(root),
        planId: "p-dep3",
        repoSettings: QUIET,
        editWorktree: (dir) => writeFileSync(join(dir, "a.ts"), "export const x = 2;\n"),
      });
      const done = await Effect.runPromise(finishDoPlan({ home, planId: plan.planId }));
      expect(done.outcome.kind).toBe("deliver");
      expect(done.report).not.toContain("依存");
    });
  });
});

describe("unit 5: finishDoPlan & CLI fcktory do finish", () => {
  it("delivers a run told of the repository's rules as the plan's commit has them, and of no others", async () => {
    await withTempDir(async (root) => {
      const repo = join(root, "repo");
      initRepo(repo);
      writeFileSync(join(repo, "AGENTS.md"), "No comments.\n");
      git(repo, ["add", "."]);
      git(repo, ["commit", "-q", "-m", "rules"]);
      const asPlanned: Told = async (spec, treeSha, dirs) =>
        (await Effect.runPromise(instructionsWithRules(spec, treeSha, dirs))).instructions;
      const ended = async (planId: string, told?: Told) => {
        const { home, plan } = await setupCompletedPlan({
          root,
          repo,
          planId,
          repoSettings: { visibility: "private", confirm: { finish: "auto" } },
          editWorktree: (dir) => writeFileSync(join(dir, "a.ts"), "export const x = 2;\n"),
          ...(told === undefined ? {} : { told }),
        });
        // What the work tree says by now is not what the run was told.
        writeFileSync(join(repo, "AGENTS.md"), "Others.\n");
        return (await Effect.runPromise(finishDoPlan({ home, planId: plan.planId }))).outcome;
      };
      expect((await ended("p-rules", asPlanned)).kind).toBe("deliver");
      // One from before there were rules.
      expect((await ended("p-before")).kind).toBe("deliver");
      const other = await ended("p-other", async (spec) =>
        withRules(spec.instructions!, Object.keys(spec.instructions!), [
          { path: "AGENTS.md", text: "Others.\n" },
        ]),
      );
      expect(other.kind).toBe("failed");
      expect(other.mismatches).toEqual([
        "plan の instructions と run.created の記録が一致しません",
      ]);
    });
  });

  it("asks on protectedHits, refuses wrong tree SHA, delivers on --approve <12+ hex>, and is idempotent", async () => {
    await withTempDir(async (root) => {
      const { repo, home, plan, nextTreeSha, dbPath } = await setupCompletedPlan({
        root,
        planId: "p-prot",
        repoSettings: {
          visibility: "private",
          confirm: { finish: "auto" },
          protectedPaths: ["*.env"],
          agents: { review: [] },
        },
        editWorktree: (w) => {
          writeFileSync(join(w, "secret.env"), "TOKEN=new\n");
        },
        judgeReply: { port: "skip", reason: "軽微と判断" },
      });

      const dbBefore = readFileSync(dbPath);

      // 1st finish: must ask because *.env was touched, no branch created yet.
      const asked = await Effect.runPromise(finishDoPlan({ home, planId: plan.planId }));
      expect(asked.outcome.kind).toBe("ask");
      expect(asked.delivery).toBeUndefined();
      expect(git(repo, ["branch", "--list", `fcktory/${plan.runId}`]).trim()).toBe("");
      expect(statSync(asked.reportPath).mode & 0o777).toBe(0o600);
      expect(existsSync(join(home, "plans", plan.planId, "exit.json"))).toBe(true);
      // Fix 5: ask report writes 0600 diff file inside plan dir and references it in report.
      expect(asked.diffPath).toBeDefined();
      expect(asked.diffPath!.startsWith(join(home, "plans", plan.planId))).toBe(true);
      expect(statSync(asked.diffPath!).mode & 0o777).toBe(0o600);
      expect(readFileSync(asked.diffPath!, "utf8")).toContain("TOKEN=new");
      expect(asked.report).toContain(asked.diffPath!);

      // Wrong tree prefix must be refused.
      const badPrefix = await Effect.runPromise(
        Effect.result(
          finishDoPlan({
            home,
            planId: plan.planId,
            approve: "0".repeat(12),
          }),
        ),
      );
      expect(Result.isFailure(badPrefix)).toBe(true);

      // Too-short prefix (< 12 chars) must be refused.
      const shortPrefix = await Effect.runPromise(
        Effect.result(
          finishDoPlan({
            home,
            planId: plan.planId,
            approve: nextTreeSha.slice(0, 11),
          }),
        ),
      );
      expect(Result.isFailure(shortPrefix)).toBe(true);

      // Approve via CLI with 12-char prefix + comment.
      const prevHome = process.env.FCKTORY_HOME;
      process.env.FCKTORY_HOME = home;
      try {
        const cliRes = await Effect.runPromise(
          invokeCli([
            "do",
            "finish",
            plan.planId,
            "--approve",
            nextTreeSha.slice(0, 12),
            "--comment",
            "env 更新を承認",
            "--json",
          ]),
        );
        expect(cliRes.ok).toBe(true);
        const parsed = JSON.parse(cliRes.stdout) as {
          readonly outcome: { readonly kind: string };
          readonly delivery: { readonly commitSha: string; readonly branch: string };
        };
        expect(parsed.outcome.kind).toBe("deliver");
        expect(parsed.delivery.branch).toBe(`fcktory/${plan.runId}`);

        // Repeat finish with no flags: identical result and same commit SHA!
        const again = await Effect.runPromise(finishDoPlan({ home, planId: plan.planId }));
        expect(again.outcome.kind).toBe("deliver");
        expect(again.delivery?.commitSha).toBe(parsed.delivery.commitSha);
        expect(again.delivery?.status).toBe("existing");
        expect(again.report).toContain("env 更新を承認");

        // Commit message must never contain owner's original request text.
        const commitBody = git(repo, ["cat-file", "-p", parsed.delivery.commitSha]);
        expect(commitBody).not.toContain("この原文はコミットに入れない");
        expect(commitBody).toContain(`fcktory-run: ${plan.runId}`);
      } finally {
        if (prevHome === undefined) delete process.env.FCKTORY_HOME;
        else process.env.FCKTORY_HOME = prevHome;
      }

      // Run's SQLite event log was never rewritten.
      expect(readFileSync(dbPath).equals(dbBefore)).toBe(true);
    });
  });

  it("supports --discard on exit ask without creating a branch or modifying factory.db", async () => {
    await withTempDir(async (root) => {
      const { repo, home, plan, dbPath } = await setupCompletedPlan({
        root,
        planId: "p-disc",
        repoSettings: {
          visibility: "private",
          confirm: { finish: "auto" },
          agents: { review: [] },
        },
        editWorktree: (w) => {
          writeFileSync(join(w, "a.ts"), "export const x = 2;\n");
        },
        judgeReply: { failed: "timeout" },
      });

      const dbBefore = readFileSync(dbPath);
      const discarded = await Effect.runPromise(
        finishDoPlan({ home, planId: plan.planId, discard: true, comment: "やり直す" }),
      );
      expect(discarded.outcome.kind).toBe("discarded");
      expect(discarded.delivery).toBeUndefined();
      expect(git(repo, ["branch", "--list", `fcktory/${plan.runId}`]).trim()).toBe("");

      // Repeating finish stays discarded.
      const again = await Effect.runPromise(finishDoPlan({ home, planId: plan.planId }));
      expect(again.outcome.kind).toBe("discarded");
      expect(readFileSync(dbPath).equals(dbBefore)).toBe(true);
    });
  });

  it("refuses a tampered plan.json and never creates a branch", async () => {
    await withTempDir(async (root) => {
      const { repo, home, plan } = await setupCompletedPlan({
        root,
        planId: "p-tamp",
        repoSettings: {
          visibility: "private",
          confirm: { finish: "never" },
          agents: { review: [] },
        },
        editWorktree: (w) => {
          writeFileSync(join(w, "a.ts"), "export const x = 3;\n");
        },
      });

      // Rewrite plan.json with altered spec (recomputing specSha256 so it even passes readDoPlan,
      // catching the mismatch against run.created!).
      const tamperedSpec = {
        ...plan.spec,
        policy: { ...plan.spec.policy, visibility: "public" as const },
      };
      const tamperedPlan: DoPlanRecord = {
        ...plan,
        spec: tamperedSpec,
        specSha256: specSha256Of(tamperedSpec),
      };
      await Effect.runPromise(saveDoPlan(home, tamperedPlan));

      const res = await Effect.runPromise(finishDoPlan({ home, planId: plan.planId }));
      expect(res.outcome.kind).toBe("failed");
      expect(res.delivery).toBeUndefined();
      expect(git(repo, ["branch", "--list", `fcktory/${plan.runId}`]).trim()).toBe("");
    });
  });

  it("handles investigate exit ask bound to report SHA and delivers report without creating a git branch", async () => {
    await withTempDir(async (root) => {
      const repo = join(root, "repo");
      const home = join(root, "home");
      initRepo(repo);

      const platform = "mac" as const;
      const stateDirs = await Effect.runPromise(
        prepareDoStateDirs({ home, platform, repoRoot: repo }),
      );
      const base = await Effect.runPromise(
        captureDoBase({
          worktreeRoot: repo,
          treesDir: stateDirs.dirs.trees,
          pinRef: "refs/fcktory/plans/p-inv/base",
        }),
      );
      const request: DoRequest = {
        request: "x の定義場所を調べてほしい",
        flow: "investigate",
        flowReason: "調査のため",
        criteria: ["ファイルと行番号が分かる"],
        start: { ask: false, reason: "読み取り専用" },
      };
      const { settings } = await Effect.runPromise(
        mergeDoSettings({ repo: { visibility: "private", confirm: { finish: "auto" } } }),
      );
      const spec = buildDoSpec(settings, request, base.baseTreeSha);
      const validated = await Effect.runPromise(validateDoSpec(spec));
      const runId = "run-p-inv";
      const dbLayer = Layer.merge(storeLayer(stateDirs.dirs.db), bellsLayer);
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* startRun({
            runId,
            graph: validated.graph,
            cast: validated.cast,
            policy: validated.policy,
            instructions: validated.instructions,
            quota: validated.quota,
            mode: "simulate",
            env: { ...ENV, baseTreeSha: base.baseTreeSha },
          });
          const parts = Layer.mergeAll(
            Layer.succeed(AiExecutor, {
              run: (aiReq) =>
                Effect.gen(function* () {
                  if (aiReq.node.id === "judge") {
                    return {
                      _tag: "failed" as const,
                      failure: "timeout" as const,
                      detail: "judge timeout",
                      tokens: 1,
                      costUsd: 0,
                    };
                  }
                  const { seal } = yield* Effect.promise(
                    () => import("../../src/store/executions.ts"),
                  );
                  if (aiReq.node.id === "investigate") {
                    yield* Effect.orDie(
                      seal(aiReq.execId, "done", {
                        report: "x は a.ts の 1 行目で定義されています",
                        sources: [{ path: "a.ts", lines: "1", why: "export const x = 1" }],
                      }),
                    );
                  } else if (aiReq.node.id === "check") {
                    yield* Effect.orDie(seal(aiReq.execId, "approved", { note: "確認済み" }));
                  }
                  return {
                    _tag: "submitted" as const,
                    treeSha: aiReq.inputTreeSha,
                    tokens: 1,
                    costUsd: 0,
                  };
                }).pipe(Effect.provide(dbLayer), Effect.orDie),
              seal: () => Effect.die("unexpected"),
            }),
            Layer.succeed(ToolRunner, {
              fingerprint: Effect.succeed({
                toolchainDigest: ENV.toolchainDigest,
                depsDigest: ENV.depsDigest,
              }),
              check: () => Effect.die("no tools"),
            }),
            Layer.succeed(GateDesk, { present: () => Effect.void }),
            Layer.succeed(ReviewedFiles, { read: () => Effect.succeed(new Map()) }),
            Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
            Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
            Layer.succeed(BrokerHost, {
              open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
            }),
            Layer.succeed(Secrets, { capability: (id) => Effect.succeed(`cap-${id}`) }),
          );
          yield* drive(runId, "simulate").pipe(Effect.provide(parts));
        }).pipe(Effect.provide(dbLayer)),
      );
      await Effect.runPromise(
        saveDoPlan(home, {
          version: 1,
          planId: "p-inv",
          createdAt: "2026-12-26T00:00:00.000Z",
          request,
          settings,
          spec,
          worktreeRoot: repo,
          repoRoot: repo,
          baseCommitSha: base.baseCommitSha,
          baseTreeSha: base.baseTreeSha,
          runId,
          summary: "summary",
          askBeforeStart: false,
          specSha256: specSha256Of(spec),
        }),
      );

      const asked = await Effect.runPromise(finishDoPlan({ home, planId: "p-inv" }));
      expect(asked.outcome.kind).toBe("ask");
      expect(asked.outcome.facts.subjectSha).not.toBe(base.baseTreeSha);

      const delivered = await Effect.runPromise(
        finishDoPlan({
          home,
          planId: "p-inv",
          approve: asked.outcome.facts.subjectSha.slice(0, 12),
        }),
      );
      expect(delivered.outcome.kind).toBe("deliver");
      expect(delivered.delivery).toBeUndefined();
      expect(delivered.report).toContain("x は a.ts の 1 行目");
      expect(delivered.report).toContain("a.ts (1)");
      expect(git(repo, ["branch", "--list", `fcktory/${runId}`]).trim()).toBe("");
    });
  });

  it("keeps protectedPaths guard even when plan.json settings.protectedPaths is tampered to []", async () => {
    await withTempDir(async (root) => {
      const { repo, home, plan } = await setupCompletedPlan({
        root,
        planId: "p-prot-tamp",
        repoSettings: {
          visibility: "private",
          confirm: { finish: "never" },
          protectedPaths: ["*.env"],
          agents: { review: [] },
        },
        editWorktree: (w) => {
          writeFileSync(join(w, "secret.env"), "TOKEN=tampered\n");
        },
      });

      // Tamper only plan.settings.protectedPaths -> [] (spec & specSha256 remain valid).
      const tamperedPlan: DoPlanRecord = {
        ...plan,
        settings: { ...plan.settings, protectedPaths: [] },
      };
      await Effect.runPromise(saveDoPlan(home, tamperedPlan));

      const res = await Effect.runPromise(finishDoPlan({ home, planId: plan.planId }));
      expect(res.outcome.kind).toBe("ask");
      expect(res.outcome.askTriggers).toContain("protected_paths");
      expect(res.delivery).toBeUndefined();
      expect(git(repo, ["branch", "--list", `fcktory/${plan.runId}`]).trim()).toBe("");
    });
  });

  it("notes truncation in both diff file and report when implement ask diff exceeds maxDiffBytes", async () => {
    await withTempDir(async (root) => {
      const { home, plan } = await setupCompletedPlan({
        root,
        planId: "p-bigdiff",
        repoSettings: {
          visibility: "private",
          confirm: { finish: "auto" },
          protectedPaths: ["*.env"],
          agents: { review: [] },
        },
        editWorktree: (w) => {
          writeFileSync(join(w, "secret.env"), `TOKEN=${"x".repeat(400)}\n`);
        },
        judgeReply: { port: "skip", reason: "軽微" },
      });

      const asked = await Effect.runPromise(
        finishDoPlan({
          home,
          planId: plan.planId,
          maxDiffBytes: 120,
        }),
      );
      expect(asked.outcome.kind).toBe("ask");
      expect(asked.diffPath).toBeDefined();
      expect(asked.diffTruncated).toBe(true);
      expect(statSync(asked.diffPath!).mode & 0o777).toBe(0o600);
      expect(readFileSync(asked.diffPath!, "utf8")).toContain("diff truncated");
      expect(asked.report).toContain(asked.diffPath!);
      expect(asked.report).toContain("切り");
    });
  });

  it("M1/B2: runs two finishDoPlan calls concurrently in the same home without crashing and writes delivered.json", async () => {
    await withTempDir(async (root) => {
      const home = join(root, "home");
      const repo = join(root, "repo");
      const a = await setupCompletedPlan({
        root,
        home,
        repo,
        planId: "p-par-a",
        repoSettings: {
          visibility: "private",
          confirm: { finish: "auto" },
          agents: { review: [] },
        },
        editWorktree: (w) => writeFileSync(join(w, "a.ts"), "export const x = 11;\n"),
        judgeReply: { port: "skip", reason: "OK" },
      });
      const b = await setupCompletedPlan({
        root,
        home,
        repo,
        planId: "p-par-b",
        repoSettings: {
          visibility: "private",
          confirm: { finish: "auto" },
          agents: { review: [] },
        },
        editWorktree: (w) => writeFileSync(join(w, "a.ts"), "export const x = 22;\n"),
        judgeReply: { port: "skip", reason: "OK" },
      });

      const [resA, resB] = await Promise.all([
        Effect.runPromise(finishDoPlan({ home, planId: a.plan.planId })),
        Effect.runPromise(finishDoPlan({ home, planId: b.plan.planId })),
      ]);
      expect(resA.outcome.kind).toBe("deliver");
      expect(resB.outcome.kind).toBe("deliver");
      expect(resA.delivery?.branch).toBe(`fcktory/${a.plan.runId}`);
      expect(resB.delivery?.branch).toBe(`fcktory/${b.plan.runId}`);

      const deliveredFile = join(home, "plans", a.plan.planId, "delivered.json");
      expect(existsSync(deliveredFile)).toBe(true);
      expect(statSync(deliveredFile).mode & 0o777).toBe(0o600);
      const delivered = JSON.parse(readFileSync(deliveredFile, "utf8")) as {
        readonly planId: string;
        readonly runId: string;
        readonly subjectSha: string;
      };
      expect(delivered.planId).toBe(a.plan.planId);
      expect(delivered.runId).toBe(a.plan.runId);
      expect(delivered.subjectSha).toBe(a.nextTreeSha);
    });
  });

  it("M2: serializes concurrent conflicting exit answers and does not hang on a dead process's SQLite lock file", async () => {
    await withTempDir(async (root) => {
      const { home, plan, nextTreeSha } = await setupCompletedPlan({
        root,
        planId: "p-lock",
        repoSettings: {
          visibility: "private",
          confirm: { finish: "auto" },
          protectedPaths: ["*.env"],
          agents: { review: [] },
        },
        editWorktree: (w) => writeFileSync(join(w, "secret.env"), "TOKEN=locked\n"),
        judgeReply: { port: "skip", reason: "軽微" },
      });

      // Spawn a child holding BEGIN EXCLUSIVE on .exit.lock, then SIGKILL it without removing the file.
      const lockFile = join(home, "plans", plan.planId, ".exit.lock");
      const holder = spawn(
        process.execPath,
        [
          "-e",
          `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(${JSON.stringify(lockFile)}); db.exec("BEGIN EXCLUSIVE"); process.stdout.write("LOCKED\\n"); setInterval(() => {}, 1000);`,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      try {
        await new Promise<void>((resolveReady, rejectReady) => {
          holder.stdout.on("data", (chunk: Buffer) => {
            if (chunk.toString("utf8").includes("LOCKED")) resolveReady();
          });
          holder.on("error", rejectReady);
          holder.on("close", () => rejectReady(new Error("holder exited early")));
        });
      } finally {
        holder.kill("SIGKILL");
      }
      await new Promise<void>((resolveClosed) => {
        if (holder.exitCode !== null || holder.signalCode !== null) resolveClosed();
        else holder.on("close", () => resolveClosed());
      });
      expect(existsSync(lockFile)).toBe(true);

      // Concurrent conflicting answers on the same plan must serialize cleanly without manual lock cleanup.
      const [approveRes, discardRes] = await Promise.all([
        Effect.runPromise(
          Effect.result(
            finishDoPlan({ home, planId: plan.planId, approve: nextTreeSha.slice(0, 12) }),
          ),
        ),
        Effect.runPromise(
          Effect.result(finishDoPlan({ home, planId: plan.planId, discard: true })),
        ),
      ]);
      const successes = [approveRes, discardRes].filter(Result.isSuccess);
      const failures = [approveRes, discardRes].filter(Result.isFailure);
      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(1);
      expect(failures[0]!.failure.userMessage).toContain("すでに回答済み");
    });
  });

  it("8c: does not write an empty diff file when implement has 0 changed files", async () => {
    await withTempDir(async (root) => {
      const { home, plan } = await setupCompletedPlan({
        root,
        planId: "p-empty-diff",
        repoSettings: {
          visibility: "private",
          confirm: { finish: "never" },
          agents: { review: [] },
        },
        editWorktree: () => {
          // No file changes.
        },
      });
      const res = await Effect.runPromise(
        finishDoPlan({ home, planId: plan.planId, writeDiff: true }),
      );
      expect(res.outcome.kind).toBe("empty");
      expect(res.diffPath).toBeUndefined();
    });
  });
});
