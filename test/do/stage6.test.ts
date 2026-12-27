import { describe, expect, it } from "vitest";
import { Effect, Layer, Result, Runtime } from "effect";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { finishDoPlan } from "../../src/do/finish.ts";
import { answerDoPlan, resumeDoPlan, statusDoPlans } from "../../src/do/run.ts";
import { RunRefused } from "../../src/engine/start.ts";
import { refuse } from "../../src/spec/spec-parts.ts";
import { bellsLayer, readRunEvents } from "../../src/store/events.ts";
import { layer as storeLayer } from "../../src/store/sql.ts";
import { invokeCli } from "../support/invoke-cli.ts";
import { asMac } from "../support/as-mac.ts";
import { createPlanFixture, git } from "../support/do-plan.ts";

const makeShortTempDir = (prefix = "f6-"): string => {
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

const withHome = async <A>(home: string, fn: () => Promise<A>): Promise<A> => {
  const prev = process.env.FCKTORY_HOME;
  process.env.FCKTORY_HOME = home;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.FCKTORY_HOME;
    else process.env.FCKTORY_HOME = prev;
  }
};

const exitCodeOf = (res: { readonly ok: boolean; readonly error?: unknown }): number => {
  if (res.ok) return 0;
  const err = res.error as Record<PropertyKey, unknown> | undefined;
  const code = err?.[Runtime.errorExitCode];
  return typeof code === "number" ? code : 1;
};

const errorReportedOf = (error: unknown): boolean | undefined => {
  const err = error as Record<PropertyKey, unknown> | undefined;
  const val = err?.[Runtime.errorReported];
  return typeof val === "boolean" ? val : undefined;
};

asMac();

describe("unit 6: fcktory do start / answer / resume / status", () => {
  it("M4: documents exact exit code mappings in --help", async () => {
    const rootHelp = await Effect.runPromise(invokeCli(["do", "--help"]));
    expect(rootHelp.ok).toBe(true);
    expect(rootHelp.stdout).toContain("0=done, 10=waiting human, 75=quota suspended, 1=failed");

    for (const sub of ["start", "answer", "resume"] as const) {
      const res = await Effect.runPromise(invokeCli(["do", sub, "--help"]));
      expect(res.ok).toBe(true);
      expect(res.stdout).toContain(
        "0=done, 10=waiting human, 75=quota suspended/resumable, 1=failed",
      );
    }
  });

  it("refuses `do start` when askBeforeStart is true and --confirmed is missing", async () => {
    await withTempDir(async (root) => {
      const { home, plan } = await createPlanFixture({
        root,
        planId: "p-confirm",
        askBeforeStart: true,
      });
      await withHome(home, async () => {
        const res = await Effect.runPromise(invokeCli(["do", "start", plan.planId]));
        expect(res.ok).toBe(false);
        expect(exitCodeOf(res)).toBe(1);
        expect(String((res.error as { userMessage?: string }).userMessage)).toMatch(/--confirmed/);
      });
    });
  });

  it("refuses duplicate `do start` on an existing Run and guides to `do resume`", async () => {
    await withTempDir(async (root) => {
      const { home, plan } = await createPlanFixture({
        root,
        planId: "p-dup",
        run: {
          editWorktree: (w) => writeFileSync(join(w, "a.ts"), "export const x = 2;\n"),
          judgeReply: { port: "skip", reason: "問題なし" },
        },
      });
      await withHome(home, async () => {
        const res = await Effect.runPromise(invokeCli(["do", "start", plan.planId]));
        expect(res.ok).toBe(false);
        expect(exitCodeOf(res)).toBe(1);
        expect(String((res.error as { userMessage?: string }).userMessage)).toContain(
          `do resume ${plan.planId}`,
        );
      });
    });
  });

  it("refuses `do start` in CI for public repo subscription runs via ciProblem", async () => {
    await withTempDir(async (root) => {
      const { home, plan } = await createPlanFixture({
        root,
        planId: "p-ci",
        repoSettings: {
          visibility: "public",
          confirm: { finish: "never" },
          agents: { review: [] },
        },
      });
      const prevCi = process.env.CI;
      process.env.CI = "true";
      try {
        await withHome(home, async () => {
          const res = await Effect.runPromise(invokeCli(["do", "start", plan.planId]));
          expect(res.ok).toBe(false);
          expect(exitCodeOf(res)).toBe(1);
          expect(String((res.error as { userMessage?: string }).userMessage)).toMatch(/CI/);
        });
      } finally {
        if (prevCi === undefined) delete process.env.CI;
        else process.env.CI = prevCi;
      }
    });
  });

  it("shows mobile-friendly Japanese ask card + exit 10 on open Gate (implement) and structured --json", async () => {
    await withTempDir(async (root) => {
      const { home, plan, nextTreeSha } = await createPlanFixture({
        root,
        planId: "p-gate-impl",
        run: {
          editWorktree: (w) => writeFileSync(join(w, "a.ts"), "export const x = 42;\n"),
          judgeReply: { port: "ask", reason: "定数の変更なので確認してください" },
        },
      });
      await withHome(home, async () => {
        const textRes = await Effect.runPromise(invokeCli(["do", "resume", plan.planId]));
        expect(exitCodeOf(textRes)).toBe(10);
        expect(errorReportedOf(textRes.error)).toBe(false);
        expect(textRes.stdout).toContain("定数の変更なので確認してください");
        expect(textRes.stdout).toContain("a.ts");
        expect(textRes.stdout).toContain("a.ts の値を更新しました");
        expect(textRes.stdout).toContain(
          `fcktory do answer ${plan.planId} --port approve --tree ${nextTreeSha.slice(0, 12)}`,
        );
        expect(textRes.stdout).toContain(
          `fcktory do answer ${plan.planId} --port pushback --tree ${nextTreeSha.slice(0, 12)}`,
        );

        const jsonRes = await Effect.runPromise(invokeCli(["do", "resume", plan.planId, "--json"]));
        expect(exitCodeOf(jsonRes)).toBe(10);
        const parsed = JSON.parse(jsonRes.stdout) as {
          readonly exitCode: number;
          readonly status: string;
          readonly source: string;
          readonly treePrefix: string;
          readonly diffPath?: string;
          readonly why: ReadonlyArray<string>;
          readonly allowedPorts: ReadonlyArray<string>;
          readonly answerCommands: { readonly approve?: string; readonly pushback?: string };
        };
        expect(parsed.exitCode).toBe(10);
        expect(parsed.status).toBe("waiting_human");
        expect(parsed.source).toBe("gate");
        expect(parsed.treePrefix).toBe(nextTreeSha.slice(0, 12));
        expect(parsed.diffPath).toBeDefined();
        expect(existsSync(parsed.diffPath!)).toBe(true);
        expect(statSync(parsed.diffPath!).mode & 0o777).toBe(0o600);
        expect(parsed.why.join(" ")).toContain("定数の変更なので確認してください");
        expect(parsed.allowedPorts).toEqual(["approve", "pushback"]);
        expect(parsed.answerCommands.approve).toContain(nextTreeSha.slice(0, 12));
      });
    });
  });

  it("shows full investigation report on open Gate (investigate) and binds --tree to report SHA", async () => {
    await withTempDir(async (root) => {
      const { home, plan } = await createPlanFixture({
        root,
        planId: "p-gate-inv",
        flow: "investigate",
        run: {
          judgeReply: { port: "ask", reason: "調査結果を確認してください" },
        },
      });
      await withHome(home, async () => {
        const res = await Effect.runPromise(invokeCli(["do", "resume", plan.planId, "--json"]));
        expect(exitCodeOf(res)).toBe(10);
        const parsed = JSON.parse(res.stdout) as {
          readonly treeSha: string;
          readonly treePrefix: string;
          readonly text: string;
          readonly investigation: { readonly report: string };
        };
        expect(parsed.investigation.report).toContain("調査本文: x は a.ts の 1 行目");
        expect(parsed.text).toContain("調査本文: x は a.ts の 1 行目");
        // For investigate, treeSha is the report SHA-256, not the unchanged baseTreeSha.
        expect(parsed.treeSha).not.toBe(plan.baseTreeSha);

        // Passing baseTreeSha instead of reportSha256 must be refused!
        const badTree = await Effect.runPromise(
          invokeCli([
            "do",
            "answer",
            plan.planId,
            "--port",
            "approve",
            "--tree",
            plan.baseTreeSha.slice(0, 12),
          ]),
        );
        expect(badTree.ok).toBe(false);
        expect(exitCodeOf(badTree)).toBe(1);

        // pushback without --comment must be refused!
        const noComment = await Effect.runPromise(
          invokeCli([
            "do",
            "answer",
            plan.planId,
            "--port",
            "pushback",
            "--tree",
            parsed.treePrefix,
          ]),
        );
        expect(noComment.ok).toBe(false);
        expect(exitCodeOf(noComment)).toBe(1);
      });
    });
  });

  it("unifies exit ask approval/discard through `do answer` with mandatory --tree binding", async () => {
    await withTempDir(async (root) => {
      const { repo, home, plan, nextTreeSha } = await createPlanFixture({
        root,
        planId: "p-exit-ans",
        repoSettings: {
          visibility: "private",
          confirm: { finish: "auto" },
          protectedPaths: ["*.env"],
          agents: { review: [] },
        },
        run: {
          editWorktree: (w) => writeFileSync(join(w, "secret.env"), "TOKEN=changed\n"),
          judgeReply: { port: "skip", reason: "軽微" },
        },
      });
      await withHome(home, async () => {
        // Resuming an already-completed run with protectedPaths hit exits 10 with ask prompt.
        const first = await Effect.runPromise(invokeCli(["do", "resume", plan.planId, "--json"]));
        expect(exitCodeOf(first)).toBe(10);
        const askJson = JSON.parse(first.stdout) as {
          readonly source: string;
          readonly treePrefix: string;
          readonly diffPath: string;
          readonly askTriggers: ReadonlyArray<string>;
        };
        expect(askJson.source).toBe("exit");
        expect(askJson.askTriggers).toContain("protected_paths");
        expect(askJson.treePrefix).toBe(nextTreeSha.slice(0, 12));
        expect(existsSync(askJson.diffPath)).toBe(true);

        // Wrong --tree on discard must also be refused!
        const badDiscard = await Effect.runPromise(
          invokeCli(["do", "answer", plan.planId, "--port", "discard", "--tree", "0".repeat(12)]),
        );
        expect(badDiscard.ok).toBe(false);
        expect(exitCodeOf(badDiscard)).toBe(1);

        // pushback on exit ask must be refused!
        const badPushback = await Effect.runPromise(
          invokeCli([
            "do",
            "answer",
            plan.planId,
            "--port",
            "pushback",
            "--tree",
            askJson.treePrefix,
            "--comment",
            "戻して",
          ]),
        );
        expect(badPushback.ok).toBe(false);
        expect(exitCodeOf(badPushback)).toBe(1);

        // Approve via `do answer` creates the branch and exits 0.
        const approved = await Effect.runPromise(
          invokeCli([
            "do",
            "answer",
            plan.planId,
            "--port",
            "approve",
            "--tree",
            askJson.treePrefix,
            "--comment",
            "確認済み",
            "--json",
          ]),
        );
        expect(approved.ok).toBe(true);
        expect(exitCodeOf(approved)).toBe(0);
        const done = JSON.parse(approved.stdout) as {
          readonly status: string;
          readonly outcome: { readonly kind: string };
          readonly delivery: { readonly branch: string; readonly commitSha: string };
        };
        expect(done.status).toBe("completed");
        expect(done.outcome.kind).toBe("deliver");
        expect(done.delivery.branch).toBe(`fcktory/${plan.runId}`);
        expect(git(repo, ["branch", "--list", `fcktory/${plan.runId}`]).trim()).not.toBe("");

        // Calling `do resume` again on completed plan re-runs ⑤ idempotently with same result.
        const again = await Effect.runPromise(invokeCli(["do", "resume", plan.planId, "--json"]));
        expect(again.ok).toBe(true);
        const againParsed = JSON.parse(again.stdout) as {
          readonly status: string;
          readonly outcome: { readonly kind: string };
          readonly delivery: { readonly commitSha: string; readonly status: string };
        };
        expect(againParsed.status).toBe("completed");
        expect(againParsed.outcome.kind).toBe("deliver");
        expect(againParsed.delivery.commitSha).toBe(done.delivery.commitSha);
        expect(againParsed.delivery.status).toBe("existing");
      });
    });
  });

  it("reports read-only `do status` for single plan and recent list without modifying factory.db", async () => {
    await withTempDir(async (root) => {
      const repo = join(root, "repo");
      const home = join(root, "home");

      // Empty home: status creates nothing.
      await withHome(home, async () => {
        const empty = await Effect.runPromise(invokeCli(["do", "status", "--json"]));
        expect(empty.ok).toBe(true);
        expect(JSON.parse(empty.stdout)).toEqual({ plans: [] });
        expect(existsSync(home)).toBe(false);
      });

      const resumeAt = Date.UTC(2026, 11, 26, 5, 30, 0);
      await createPlanFixture({
        root,
        home,
        repo,
        planId: "p-planned",
        createdAt: "2026-12-26T00:01:00.000Z",
        askBeforeStart: true,
      });
      await createPlanFixture({
        root,
        home,
        repo,
        planId: "p-susp",
        createdAt: "2026-12-26T00:02:00.000Z",
        run: { suspendAt: resumeAt },
      });
      await createPlanFixture({
        root,
        home,
        repo,
        planId: "p-failed",
        createdAt: "2026-12-26T00:03:00.000Z",
        run: { implFail: true },
      });
      const { dbPath } = await createPlanFixture({
        root,
        home,
        repo,
        planId: "p-done",
        createdAt: "2026-12-26T00:04:00.000Z",
        run: {
          editWorktree: (w) => writeFileSync(join(w, "a.ts"), "export const x = 9;\n"),
          judgeReply: { port: "skip", reason: "OK" },
        },
      });
      await Effect.runPromise(finishDoPlan({ home, planId: "p-done" }));

      const dbBefore = readFileSync(dbPath);
      await withHome(home, async () => {
        // List recent plans newest-first.
        const listRes = await Effect.runPromise(invokeCli(["do", "status", "--json"]));
        expect(listRes.ok).toBe(true);
        const list = JSON.parse(listRes.stdout) as {
          readonly plans: ReadonlyArray<{ readonly planId: string; readonly status: string }>;
        };
        expect(list.plans.map((p) => [p.planId, p.status])).toEqual([
          ["p-done", "completed"],
          ["p-failed", "failed"],
          ["p-susp", "suspended"],
          ["p-planned", "planned"],
        ]);

        // Single plan status for suspended plan shows recovery time & resume hint.
        const suspText = await Effect.runPromise(invokeCli(["do", "status", "p-susp"]));
        expect(suspText.ok).toBe(true);
        expect(suspText.stdout).toContain("枠切れ");
        expect(suspText.stdout).toContain("回復予定");
        expect(suspText.stdout).toContain("do resume p-susp");

        // Single plan status for failed plan exits 0 (status itself succeeds).
        const failJson = await Effect.runPromise(invokeCli(["do", "status", "p-failed", "--json"]));
        expect(failJson.ok).toBe(true);
        expect(JSON.parse(failJson.stdout).status).toBe("failed");

        // `do resume` on failed plan writes report to stdout and exits 1 silently.
        const failResume = await Effect.runPromise(invokeCli(["do", "resume", "p-failed"]));
        expect(exitCodeOf(failResume)).toBe(1);
        expect(errorReportedOf(failResume.error)).toBe(false);
        expect(failResume.stdout).toContain("失敗");
      });

      // DB must remain byte-for-byte identical across read-only status calls.
      expect(readFileSync(dbPath).equals(dbBefore)).toBe(true);
    });
  });

  it("handles confirm.finish=always on open Gate and exit discard with matching --tree", async () => {
    await withTempDir(async (root) => {
      const { home, plan, nextTreeSha } = await createPlanFixture({
        root,
        planId: "p-always",
        repoSettings: {
          visibility: "private",
          confirm: { finish: "always" },
          agents: { review: [] },
        },
        run: {
          editWorktree: (w) => writeFileSync(join(w, "a.ts"), "export const x = 77;\n"),
        },
      });
      await withHome(home, async () => {
        const res = await Effect.runPromise(invokeCli(["do", "resume", plan.planId, "--json"]));
        expect(exitCodeOf(res)).toBe(10);
        const parsed = JSON.parse(res.stdout) as {
          readonly whyKind: string;
          readonly why: ReadonlyArray<string>;
          readonly treePrefix: string;
        };
        expect(parsed.whyKind).toBe("always");
        expect(parsed.why.join(" ")).toContain("always");
        expect(parsed.treePrefix).toBe(nextTreeSha.slice(0, 12));

        // Status reports waiting_human for open Gate.
        const st = await Effect.runPromise(invokeCli(["do", "status", plan.planId, "--json"]));
        expect(st.ok).toBe(true);
        expect(JSON.parse(st.stdout).status).toBe("waiting_human");

        // Discard on `human` gate (only accepts approve/pushback) is refused.
        const badPort = await Effect.runPromise(
          invokeCli([
            "do",
            "answer",
            plan.planId,
            "--port",
            "discard",
            "--tree",
            parsed.treePrefix,
          ]),
        );
        expect(badPort.ok).toBe(false);
        expect(exitCodeOf(badPort)).toBe(1);
      });

      // Exit discard with valid --tree exits 0 and creates no branch.
      const disc = await createPlanFixture({
        root,
        home: join(root, "home2"),
        repo: join(root, "repo2"),
        planId: "p-exit-disc",
        repoSettings: {
          visibility: "private",
          confirm: { finish: "auto" },
          agents: { review: [] },
        },
        run: {
          editWorktree: (w) => writeFileSync(join(w, "a.ts"), "export const x = 88;\n"),
          judgeReply: { failed: "timeout" },
        },
      });
      await withHome(disc.home, async () => {
        const res = await Effect.runPromise(
          invokeCli([
            "do",
            "answer",
            disc.plan.planId,
            "--port",
            "discard",
            "--tree",
            disc.nextTreeSha.slice(0, 12),
            "--comment",
            "使わない",
            "--json",
          ]),
        );
        expect(res.ok).toBe(true);
        expect(exitCodeOf(res)).toBe(0);
        const discJson = JSON.parse(res.stdout) as {
          readonly status: string;
          readonly outcome: { readonly kind: string };
        };
        expect(discJson.status).toBe("completed");
        expect(discJson.outcome.kind).toBe("discarded");
        expect(git(disc.repo, ["branch", "--list", `fcktory/${disc.plan.runId}`]).trim()).toBe("");
      });
    });
  });

  it("B1/M1: status never shows approve or treePrefix when waiting_human and never writes to trees.git", async () => {
    await withTempDir(async (root) => {
      const repo = join(root, "repo");
      const home = join(root, "home");

      const openGate = await createPlanFixture({
        root,
        home,
        repo,
        planId: "p-b1-gate",
        createdAt: "2026-12-26T00:01:00.000Z",
        run: {
          editWorktree: (w) => writeFileSync(join(w, "a.ts"), "export const x = 101;\n"),
          judgeReply: { port: "ask", reason: "確認してください" },
        },
      });
      const exitAsk = await createPlanFixture({
        root,
        home,
        repo,
        planId: "p-b1-exit",
        createdAt: "2026-12-26T00:02:00.000Z",
        repoSettings: {
          visibility: "private",
          confirm: { finish: "auto" },
          protectedPaths: ["*.env"],
          agents: { review: [] },
        },
        run: {
          editWorktree: (w) => writeFileSync(join(w, "secret.env"), "TOKEN=b1\n"),
          judgeReply: { port: "skip", reason: "軽微" },
        },
      });

      // Make trees.git read-only and remove scratch to prove status writes nothing to trees.git.
      const treesDir = join(home, "state", "control", "trees.git");
      const treesConfig = join(treesDir, "config");
      const scratchDir = join(home, "state", "control", "scratch");
      rmSync(scratchDir, { recursive: true, force: true });
      chmodSync(treesConfig, 0o400);
      chmodSync(treesDir, 0o500);
      try {
        await withHome(home, async () => {
          for (const planId of [openGate.plan.planId, exitAsk.plan.planId]) {
            const textRes = await Effect.runPromise(invokeCli(["do", "status", planId]));
            expect(textRes.ok).toBe(true);
            expect(textRes.stdout).toContain(`次のコマンド: fcktory do resume ${planId}`);
            expect(textRes.stdout).not.toContain("--port approve");
            expect(textRes.stdout).not.toContain("--tree");

            const jsonRes = await Effect.runPromise(invokeCli(["do", "status", planId, "--json"]));
            expect(jsonRes.ok).toBe(true);
            const parsed = JSON.parse(jsonRes.stdout) as Record<string, unknown>;
            expect(parsed.status).toBe("waiting_human");
            expect(parsed.nextCommand).toBe(`fcktory do resume ${planId}`);
            expect(parsed.treePrefix).toBeUndefined();
          }

          // List mode uses the exact same evaluator (exitAsk has no exit.json yet, still waiting_human!).
          const listRes = await Effect.runPromise(invokeCli(["do", "status", "--json"]));
          expect(listRes.ok).toBe(true);
          const list = JSON.parse(listRes.stdout) as {
            readonly plans: ReadonlyArray<Record<string, unknown>>;
          };
          expect(list.plans.map((p) => [p.planId, p.status, p.nextCommand])).toEqual([
            ["p-b1-exit", "waiting_human", "fcktory do resume p-b1-exit"],
            ["p-b1-gate", "waiting_human", "fcktory do resume p-b1-gate"],
          ]);
          for (const item of list.plans) {
            expect(item.treePrefix).toBeUndefined();
          }
          expect(existsSync(scratchDir)).toBe(false);
        });
      } finally {
        chmodSync(treesDir, 0o700);
        chmodSync(treesConfig, 0o600);
      }
    });
  });

  it("B2/S3: checks undelivered results identically in list & single status, respects delivered.json after branch deletion, and lists unreadable plans in 1 line", async () => {
    await withTempDir(async (root) => {
      const repo = join(root, "repo");
      const home = join(root, "home");

      const implUndeliv = await createPlanFixture({
        root,
        home,
        repo,
        planId: "p-b2-impl",
        createdAt: "2026-12-26T00:01:00.000Z",
        run: {
          editWorktree: (w) => writeFileSync(join(w, "a.ts"), "export const x = 201;\n"),
          judgeReply: { port: "skip", reason: "OK" },
        },
      });
      const invUndeliv = await createPlanFixture({
        root,
        home,
        repo,
        planId: "p-b2-inv",
        createdAt: "2026-12-26T00:02:00.000Z",
        flow: "investigate",
        run: {
          judgeReply: { port: "skip", reason: "OK" },
        },
      });

      // Plant an unreadable plan directory (S3).
      const brokenDir = join(home, "plans", "p-broken");
      mkdirSync(brokenDir, { recursive: true });
      writeFileSync(join(brokenDir, "plan.json"), "{ invalid json");

      await withHome(home, async () => {
        // An ask leaves a report too: the file alone is no proof that the approved one was written.
        writeFileSync(join(home, "plans", "p-b2-inv", "report.md"), "an ask's report\n");
        // Before finishDoPlan: both implement and investigate show "出口の処理が残っています" + do resume.
        for (const planId of [implUndeliv.plan.planId, invUndeliv.plan.planId]) {
          const single = await Effect.runPromise(invokeCli(["do", "status", planId, "--json"]));
          expect(single.ok).toBe(true);
          const parsed = JSON.parse(single.stdout) as {
            readonly status: string;
            readonly detail: string;
            readonly nextCommand?: string;
            readonly outcome?: { readonly kind: string; readonly delivered?: boolean };
          };
          expect(parsed.status).toBe("running");
          expect(parsed.detail).toContain("出口の処理が残っています");
          expect(parsed.nextCommand).toBe(`fcktory do resume ${planId}`);
          expect(parsed.outcome).toEqual({ kind: "deliver", delivered: false });
        }

        const listText = await Effect.runPromise(invokeCli(["do", "status"]));
        expect(listText.ok).toBe(true);
        expect(listText.stdout).toContain("出口の処理が残っています");
        expect(listText.stdout).toMatch(/p-broken \[読めない\] /);

        const listJson = await Effect.runPromise(invokeCli(["do", "status", "--json"]));
        expect(listJson.ok).toBe(true);
        const parsedList = JSON.parse(listJson.stdout) as {
          readonly plans: ReadonlyArray<{
            readonly planId: string;
            readonly status: string;
            readonly nextCommand?: string;
          }>;
          readonly unreadable?: ReadonlyArray<{ readonly planId: string; readonly error: string }>;
        };
        expect(parsedList.plans.map((p) => [p.planId, p.status, p.nextCommand])).toEqual([
          ["p-b2-inv", "running", "fcktory do resume p-b2-inv"],
          ["p-b2-impl", "running", "fcktory do resume p-b2-impl"],
        ]);
        expect(parsedList.unreadable).toEqual([expect.objectContaining({ planId: "p-broken" })]);

        // Deliver both, then delete the git branch as an owner would after merging!
        await Effect.runPromise(finishDoPlan({ home, planId: implUndeliv.plan.planId }));
        await Effect.runPromise(finishDoPlan({ home, planId: invUndeliv.plan.planId }));
        git(repo, ["branch", "-D", `fcktory/${implUndeliv.plan.runId}`]);
        expect(git(repo, ["branch", "--list", `fcktory/${implUndeliv.plan.runId}`]).trim()).toBe(
          "",
        );

        // Because delivered.json is present, status STILL shows completed and does not ask for resume.
        const afterDel = await Effect.runPromise(
          invokeCli(["do", "status", implUndeliv.plan.planId, "--json"]),
        );
        expect(afterDel.ok).toBe(true);
        const afterDelJson = JSON.parse(afterDel.stdout) as {
          readonly status: string;
          readonly nextCommand?: string;
        };
        expect(afterDelJson.status).toBe("completed");
        expect(afterDelJson.nextCommand).toBeUndefined();
      });
    });
  });

  it("M3/M4: distinguishes already-answered, answer-recorded-then-resume-failed, lease-held timeout, and records Gate pushback", async () => {
    await withTempDir(async (root) => {
      // 1) Already answered exit ask -> exit 1 with "すでに回答済み" + next command.
      const exitPlan = await createPlanFixture({
        root,
        home: join(root, "h-exit"),
        repo: join(root, "r-exit"),
        planId: "p-m3-exit",
        repoSettings: {
          visibility: "private",
          confirm: { finish: "auto" },
          protectedPaths: ["*.env"],
          agents: { review: [] },
        },
        run: {
          editWorktree: (w) => writeFileSync(join(w, "secret.env"), "TOKEN=m3\n"),
          judgeReply: { port: "skip", reason: "OK" },
        },
      });
      await withHome(exitPlan.home, async () => {
        const first = await Effect.runPromise(
          invokeCli([
            "do",
            "answer",
            exitPlan.plan.planId,
            "--port",
            "approve",
            "--tree",
            exitPlan.nextTreeSha.slice(0, 12),
          ]),
        );
        expect(first.ok).toBe(true);

        const second = await Effect.runPromise(
          invokeCli([
            "do",
            "answer",
            exitPlan.plan.planId,
            "--port",
            "approve",
            "--tree",
            exitPlan.nextTreeSha.slice(0, 12),
          ]),
        );
        expect(second.ok).toBe(false);
        expect(exitCodeOf(second)).toBe(1);
        const msg = String((second.error as { userMessage?: string }).userMessage);
        expect(msg).toContain("すでに回答済み");
        expect(msg).toContain(`do status ${exitPlan.plan.planId}`);
      });

      // 2) Gate pushback recorded, then continuation fails because lease is held by another process.
      const gatePlan = await createPlanFixture({
        root,
        home: join(root, "h-gate"),
        repo: join(root, "r-gate"),
        planId: "p-m3-gate",
        run: {
          editWorktree: (w) => writeFileSync(join(w, "a.ts"), "export const x = 301;\n"),
          judgeReply: { port: "ask", reason: "確認してください" },
        },
      });

      const failLease = () =>
        Effect.fail(
          refuse(
            `fcktory run stopped: run '${gatePlan.plan.runId}' is driven by controller 'other-ctl'`,
            new RunRefused({
              code: "lease_held",
              reason: `run '${gatePlan.plan.runId}' is driven by controller 'other-ctl'`,
            }),
          ),
        );

      // Hold a live drive lease in SQLite so status/answer also see an active lease.
      const db = new DatabaseSync(gatePlan.dbPath);
      try {
        db.prepare(
          "INSERT OR REPLACE INTO drive_leases (run_id, holder, generation, expires_at) VALUES (?, ?, ?, ?)",
        ).run(gatePlan.plan.runId, "other-ctl", 1, Date.now() + 60_000);
      } finally {
        db.close();
      }

      // 2a) Answer Gate with pushback: records gate.resolved, then hits lease_held timeout!
      const pushbackRes = await Effect.runPromise(
        Effect.result(
          answerDoPlan({
            home: gatePlan.home,
            planId: gatePlan.plan.planId,
            port: "pushback",
            tree: gatePlan.nextTreeSha.slice(0, 12),
            comment: "色をもっと濃くして",
            say: () => Effect.void,
            driveLive: failLease,
          }),
        ),
      );
      expect(Result.isFailure(pushbackRes)).toBe(true);
      if (Result.isFailure(pushbackRes)) {
        expect(pushbackRes.failure.userMessage).toContain("回答は記録済みです");
        expect(pushbackRes.failure.userMessage).toContain("別の start / resume が動いています");
        expect(pushbackRes.failure.userMessage).toContain(`do status ${gatePlan.plan.planId}`);
      }

      // Verify gate.resolved with port="pushback" and comment IS persisted in factory.db (M4).
      const log = await Effect.runPromise(
        readRunEvents(gatePlan.plan.runId, 0).pipe(
          Effect.provide(Layer.merge(storeLayer(gatePlan.dbPath), bellsLayer)),
        ),
      );
      const resolved = log.find((e) => e.type === "gate.resolved" && e.data.port === "pushback");
      expect(resolved).toBeDefined();
      if (resolved?.type === "gate.resolved") {
        expect(resolved.data.comment).toBe("色をもっと濃くして");
      }

      // 2b) Calling answer again now sees already-answered + active lease.
      const dupAnswer = await Effect.runPromise(
        Effect.result(
          answerDoPlan({
            home: gatePlan.home,
            planId: gatePlan.plan.planId,
            port: "approve",
            tree: gatePlan.nextTreeSha.slice(0, 12),
            say: () => Effect.void,
            driveLive: failLease,
          }),
        ),
      );
      expect(Result.isFailure(dupAnswer)).toBe(true);
      if (Result.isFailure(dupAnswer)) {
        expect(dupAnswer.failure.userMessage).toContain("すでに回答済み");
        expect(dupAnswer.failure.userMessage).toContain("別の start / resume が動いています");
      }

      // 2c) Standalone resumeDoPlan hitting lease_held reports "別の start / resume が動いています".
      const resumeLease = await Effect.runPromise(
        Effect.result(
          resumeDoPlan({
            home: gatePlan.home,
            planId: gatePlan.plan.planId,
            say: () => Effect.void,
            driveLive: failLease,
          }),
        ),
      );
      expect(Result.isFailure(resumeLease)).toBe(true);
      if (Result.isFailure(resumeLease)) {
        expect(resumeLease.failure.userMessage).toContain("別の start / resume が動いています");
        expect(resumeLease.failure.userMessage).toContain(`do status ${gatePlan.plan.planId}`);
        expect(resumeLease.failure.userMessage).not.toContain("回答は記録済みです");
      }

      // 3) Gate answer recorded, then continuation fails with non-lease error (e.g. agy home busy -> 8f too).
      const gatePlan2 = await createPlanFixture({
        root,
        home: join(root, "h-gate2"),
        repo: join(root, "r-gate2"),
        planId: "p-m3-rec",
        run: {
          editWorktree: (w) => writeFileSync(join(w, "a.ts"), "export const x = 302;\n"),
          judgeReply: { port: "ask", reason: "確認してください" },
        },
      });
      const agyErr = "fcktory run stopped: agy: home: /h/agy-home is not empty";
      const recFail = await Effect.runPromise(
        Effect.result(
          answerDoPlan({
            home: gatePlan2.home,
            planId: gatePlan2.plan.planId,
            port: "pushback",
            tree: gatePlan2.nextTreeSha.slice(0, 12),
            comment: "別案にして",
            say: () => Effect.void,
            driveLive: () => Effect.fail(refuse(agyErr)),
          }),
        ),
      );
      expect(Result.isFailure(recFail)).toBe(true);
      if (Result.isFailure(recFail)) {
        expect(recFail.failure.userMessage).toContain(
          "回答は記録済みですが、続きの起動に失敗しました",
        );
        expect(recFail.failure.userMessage).toContain(
          "同じログインを使う別の Gemini が動いているようです。終わってから、もう一度頼んでください",
        );
        expect(recFail.failure.userMessage).toContain(agyErr);
        expect(recFail.failure.userMessage).toContain(`do resume ${gatePlan2.plan.planId}`);
      }
    });
  });

  it("8c: omits empty diff file on investigate ask card even when GateDesk recorded a 0-byte diffArtifact", async () => {
    await withTempDir(async (root) => {
      const emptyDiff = join(root, "empty.diff");
      writeFileSync(emptyDiff, "");
      const { home, plan } = await createPlanFixture({
        root,
        planId: "p-inv-nodiff",
        flow: "investigate",
        run: {
          judgeReply: { port: "ask", reason: "調査内容を確認してください" },
          emptyGateDiffUri: `file://${emptyDiff}`,
        },
      });
      await withHome(home, async () => {
        const res = await Effect.runPromise(invokeCli(["do", "resume", plan.planId, "--json"]));
        expect(exitCodeOf(res)).toBe(10);
        const parsed = JSON.parse(res.stdout) as {
          readonly diffPath?: string;
          readonly text: string;
        };
        expect(parsed.diffPath).toBeUndefined();
        expect(parsed.text).not.toContain("【差分ファイル】");
      });
    });
  });

  it("8f: shows Gemini busy Japanese hint alongside original agy home error on failed run", async () => {
    await withTempDir(async (root) => {
      const rawErr = "agy: home: /Users/me/.fcktory/state/agy-home is not empty";
      const { home, plan } = await createPlanFixture({
        root,
        planId: "p-agy-busy",
        run: {
          implFail: true,
          implFailDetail: rawErr,
        },
      });
      await withHome(home, async () => {
        const res = await Effect.runPromise(invokeCli(["do", "resume", plan.planId]));
        expect(exitCodeOf(res)).toBe(1);
        expect(res.stdout).toContain(
          "同じログインを使う別の Gemini が動いているようです。終わってから、もう一度頼んでください",
        );
        expect(res.stdout).toContain(rawErr);
      });
    });
  });

  it("provides concise SKILL.md (<= 200 lines) with all required guidance (B1, M3, S5)", () => {
    const skillPath = join(import.meta.dirname, "../../docs/skills/fcktory-do/SKILL.md");
    expect(existsSync(skillPath)).toBe(true);
    const content = readFileSync(skillPath, "utf8");
    const lines = content.split("\n");
    expect(lines.length).toBeLessThanOrEqual(200);
    expect(content).toContain("工場に投げて");
    expect(content).toContain("gh repo view --json visibility");
    expect(content).toContain("do plan");
    expect(content).toContain("do show <planId>");
    expect(content).toContain("do start");
    expect(content).toContain("do answer");
    expect(content).toContain("do resume");
    expect(content).toContain("allowedPorts");
    expect(content).toContain("treePrefix");
    expect(content).toContain("さっきの承認して");
    expect(content).toContain("動いていれば失敗と伝えない");
    expect(content).toContain("10");
    expect(content).toContain("75");
  });
});

describe("how a run that goes on is told of", () => {
  it("names its steps in words, and not what only holds them together", () =>
    withTempDir(async (root) => {
      const home = join(root, "home");
      const planId = "p-names-000001";
      let said: Readonly<Record<string, unknown>> = {};
      await createPlanFixture({
        root,
        home,
        planId,
        run: {
          meanwhile: async () => {
            said = (await Effect.runPromise(statusDoPlans({ home, planId }))).json;
          },
        },
      });
      expect(said).toMatchObject({ status: "running", detail: "実行中: 実装" });
    }));
});
