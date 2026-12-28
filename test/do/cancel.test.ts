import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { describe, expect, it as base } from "vitest";
import { refuse } from "../../src/spec/spec-parts.ts";
import { isDriven } from "../../src/do/driving.ts";
import {
  answerDoPlan,
  cancelDoPlan,
  resumeDoPlan,
  startDoPlan,
  statusDoPlans,
} from "../../src/do/run.ts";
import { asMac } from "../support/as-mac.ts";
import { createPlanFixture, git } from "../support/do-plan.ts";
import { invokeCli } from "../support/invoke-cli.ts";

/** `fcktory do cancel`: a plan ends for good, however it stands, and no branch comes of it. */

type Fixture = Parameters<typeof createPlanFixture>[0];
const PLAN = "p-cancel";

const it = base.extend<{
  root: string;
  make: (more?: Partial<Fixture>) => ReturnType<typeof createPlanFixture>;
}>({
  // eslint-disable-next-line no-empty-pattern
  root: async ({}, use) => {
    const root = realpathSync(mkdtempSync("/tmp/fckx-"));
    await use(root);
    rmSync(root, { recursive: true, force: true });
  },
  make: async ({ root }, use) => {
    await use((more = {}) => createPlanFixture({ root, planId: PLAN, ...more }));
  },
});

const change = (dir: string) => writeFileSync(join(dir, "a.ts"), "export const x = 2;\n");
const AT_EXIT = {
  repoSettings: {
    visibility: "private",
    confirm: { finish: "auto" },
    agents: { review: [] },
    protectedPaths: ["a.ts"],
  },
  run: { editWorktree: change },
} as const;
const AT_GATE = {
  repoSettings: { visibility: "private", confirm: { finish: "always" }, agents: { review: [] } },
  run: { editWorktree: change },
} as const;

const cancel = (home: string) => Effect.runPromise(cancelDoPlan({ home, planId: PLAN }));
const status = async (home: string) =>
  (await Effect.runPromise(statusDoPlans({ home, planId: PLAN }))).json;
const quiet = { say: () => Effect.void, warn: () => Effect.void };
const branches = (repo: string) => git(repo, ["for-each-ref", "refs/heads/fcktory"]);
const reportOf = (home: string) => readFileSync(join(home, "plans", PLAN, "report.md"), "utf8");
const why = (error: unknown) => String((error as { userMessage?: string }).userMessage);

describe("a plan that is cancelled", { timeout: 60_000 }, () => {
  asMac();

  it("before it began never begins", async ({ make }) => {
    const { home } = await make();
    for (let i = 0; i < 2; i += 1) expect(await cancel(home)).toMatchObject({ isCancelled: true });
    expect(await status(home)).toMatchObject({
      status: "failed",
      detail: "始める前に取り消しました",
    });
    expect(reportOf(home)).toContain("始める前に取り消しました");
    let driven = 0;
    const driveLive = () => Effect.sync(() => (driven += 1));
    const refused = await Effect.runPromise(
      Effect.flip(
        startDoPlan({
          home,
          planId: PLAN,
          confirmed: true,
          ...quiet,
          driveLive: driveLive as never,
        }),
      ),
    );
    expect(why(refused)).toContain("取り消してあります");
    expect(driven).toBe(0);
  });

  it("while its run is being made ends as soon as it is there", async ({ make }) => {
    const { home, repo } = await make();
    const driveLive: NonNullable<Parameters<typeof startDoPlan>[0]["driveLive"]> = ({ say }) =>
      Effect.gen(function* () {
        // No run yet, so there is only the mark.
        expect(yield* Effect.promise(() => cancel(home))).toMatchObject({ isCancelled: true });
        git(join(home, "state/control/trees.git"), [
          "update-ref",
          "-d",
          `refs/fcktory/plans/${PLAN}/base`,
        ]);
        yield* Effect.promise(() => make({ run: { suspendAt: 1 } }));
        yield* say({ event: "run.started" });
        return { status: "cancelled", asOfSeq: 0 };
      });
    const came = await Effect.runPromise(
      startDoPlan({ home, planId: PLAN, confirmed: true, ...quiet, driveLive }),
    );
    expect(came).toMatchObject({ exitCode: 1 });
    expect(came.text).toContain("取り消されました");
    expect(await status(home)).toMatchObject({ status: "failed" });
    expect(branches(repo)).toBe("");
  });

  it("while an AI is at work is over when that has stopped", async ({ make, root }) => {
    let [cancelled, stopped] = [undefined as ReturnType<typeof cancel> | undefined, false];
    let ended = false;
    const { home, repo } = await make({
      run: {
        editWorktree: change,
        // It would never end by itself.
        meanwhile: () => {
          cancelled = cancel(join(root, "home")).then((said) => {
            stopped = ended;
            return said;
          });
          return new Promise(() => undefined);
        },
      },
    }).finally(() => (ended = true));
    expect(await cancelled).toMatchObject({ isCancelled: true });
    expect(stopped).toBe(true);
    expect(reportOf(home)).toContain("結論: 取り消されました");
    expect(branches(repo)).toBe("");
  });

  for (const [where, how] of [
    ["at a Gate", AT_GATE],
    ["at the end, where it asks for its branch", AT_EXIT],
    ["until its quota is back", { run: { suspendAt: Date.now() + 3_600_000 } }],
  ] as const)
    it(`as it waits ${where} makes nothing any more`, async ({ make }) => {
      const { home, repo, nextTreeSha } = await make(how);
      const text = (await cancel(home)).text;
      expect(await cancel(home)).toMatchObject({
        isCancelled: true,
        isOld: true,
        text: expect.stringContaining(text),
      });
      expect(await status(home)).not.toHaveProperty("nextCommand");
      const answer = Effect.flip(
        answerDoPlan({ home, planId: PLAN, port: "approve", tree: nextTreeSha, ...quiet }),
      );
      expect(why(await Effect.runPromise(answer))).not.toBe("undefined");
      const driveLive = () => Effect.die("it goes on");
      await Effect.runPromise(
        resumeDoPlan({ home, planId: PLAN, ...quiet, driveLive: driveLive as never }),
      );
      expect(branches(repo)).toBe("");
    });

  it("after its owner had discarded it is told of as that", async ({ make }) => {
    const { home, nextTreeSha } = await make(AT_EXIT);
    await Effect.runPromise(
      answerDoPlan({ home, planId: PLAN, port: "discard", tree: nextTreeSha, ...quiet }),
    );
    const said = await cancel(home);
    expect(said).toMatchObject({ isCancelled: true, isOld: true, json: { already: true } });
    expect(said.text).toContain("もう破棄されていました");
  });

  it("at the moment it is approved is one of the two, and says which", async ({ make }) => {
    const { home, repo, nextTreeSha } = await make(AT_EXIT);
    const [said] = await Promise.all([
      cancel(home),
      Effect.runPromise(
        Effect.result(
          answerDoPlan({ home, planId: PLAN, port: "approve", tree: nextTreeSha, ...quiet }),
        ),
      ),
    ]);
    expect(branches(repo) === "").toBe(said.isCancelled);
  });

  it("is no word to a run that has ended, though something still drives it", async ({ make }) => {
    const { home } = await make(AT_EXIT);
    const said = await Effect.runPromise(cancelDoPlan({ home, planId: PLAN, driven: true }));
    expect(said.isCancelled).toBe(false);
    expect(await status(home)).toMatchObject({ status: "waiting_human" });
  });

  /** Its lease as another left it. */
  const leased = (home: string, until: number) => {
    const db = new DatabaseSync(join(home, "state/control/factory.db"));
    db.prepare("INSERT OR REPLACE INTO drive_leases VALUES (?, 'ctl-x', 1, ?)").run(
      `run-${PLAN}`,
      until,
    );
    db.close();
  };
  const soon = (home: string) =>
    Effect.runPromise(Effect.result(cancelDoPlan({ home, planId: PLAN, waitMs: 300 })));

  it("is not said to have stopped while who drives it only sleeps, but once that died", async ({
    make,
    root,
  }) => {
    const { home, repo } = await make({ run: { suspendAt: 1 } });
    const driver = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { Effect } = await import(${JSON.stringify(import.meta.resolve("effect"))});
         const { whileDriving } = await import(${JSON.stringify(join(import.meta.dirname, "../../src/do/driving.ts"))});
         await Effect.runPromise(whileDriving(process.argv[1], "${PLAN}", Effect.promise(() => {
           console.log("on"); return new Promise(() => setInterval(() => {}, 1000)); })));`,
        home,
      ],
      { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, TMPDIR: root } },
    );
    try {
      await once(driver.stdout, "data");
      driver.kill("SIGSTOP");
      leased(home, 1);
      const said = await soon(home);
      expect(why((said as { failure?: unknown }).failure)).toMatch(/記録した.*確かめられません/);
      expect(await status(home)).toMatchObject({ status: "failed" });
    } finally {
      driver.kill("SIGKILL");
      await once(driver, "close");
    }
    expect(await cancel(home)).toMatchObject({ isCancelled: true });
    expect(branches(repo)).toBe("");
  });

  it("is not said to have stopped while its lease goes on", async ({ make }) => {
    const { home } = await make({ run: { suspendAt: 1 } });
    leased(home, Date.now() + 3_600_000);
    const said = await soon(home);
    expect(why((said as { failure?: unknown }).failure)).toContain("確かめられません");
    // The process that had it was lost, and nobody else drives this store.
    leased(home, 1);
    expect(await soon(home)).toMatchObject({ success: { isCancelled: true } });
  });

  it("is told by who drives it that it does, at its start and later on", async ({ make }) => {
    const { home } = await make();
    const seen: Array<unknown> = [];
    const driveLive = () =>
      Effect.gen(function* () {
        seen.push(yield* isDriven(home, PLAN, ""));
        return yield* Effect.fail(refuse("cut off"));
      });
    const by = { home, planId: PLAN, ...quiet, driveLive: driveLive as never };
    await Effect.runPromise(Effect.flip(startDoPlan({ ...by, confirmed: true })));
    git(join(home, "state/control/trees.git"), [
      "update-ref",
      "-d",
      `refs/fcktory/plans/${PLAN}/base`,
    ]);
    await make({ run: { suspendAt: 1 } });
    await Effect.runPromise(Effect.flip(resumeDoPlan(by)));
    expect(seen).toEqual([true, true]);
    expect(await Effect.runPromise(isDriven(home, PLAN, ""))).toBe(false);
  });

  it("of a run from before that is told of by the store it drives", async ({ root }) => {
    // In a place of its own: this Mac's runs look at the one they share.
    const out = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { Effect } = await import(${JSON.stringify(import.meta.resolve("effect"))});
         const { claimStore, isStoreClaimed } = await import(${JSON.stringify(join(import.meta.dirname, "../../src/run/live.ts"))});
         const [db, other] = [process.argv[1] + "/a.db", process.argv[1] + "/b.db"];
         const look = () => [isStoreClaimed(db), isStoreClaimed(other)];
         const platform = process.platform === "darwin" ? "mac" : "linux";
         const seen = [look()];
         await Effect.runPromise(Effect.scoped(Effect.tap(claimStore(platform, db), () => Effect.sync(() => seen.push(look())))));
         console.log(JSON.stringify([...seen, look()]));`,
        root,
      ],
      { encoding: "utf8", env: { ...process.env, TMPDIR: root } },
    );
    expect(JSON.parse(out)).toEqual([
      [false, false],
      [true, false],
      [false, false],
    ]);
  });

  it("is not taken for stopped when an older fcktory drives it and a newer one tried to", async ({
    make,
    root,
  }) => {
    const { home } = await make({ run: { suspendAt: 1 } });
    // As an older one saved it.
    rmSync(join(home, "plans", PLAN, ".driving.lock"), { force: true });
    leased(home, 1);
    const at = (path: string) => JSON.stringify(join(import.meta.dirname, "../../src", path));
    // In a place of its own: this Mac's runs look at the one they share.
    const out = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { Effect } = await import(${JSON.stringify(import.meta.resolve("effect"))});
         const { claimStore } = await import(${at("run/live.ts")});
         const { cancelDoPlan, resumeDoPlan } = await import(${at("do/run.ts")});
         const { refuse } = await import(${at("spec/spec-parts.ts")});
         const by = { home: process.argv[1], planId: "${PLAN}" };
         const platform = process.platform === "darwin" ? "mac" : "linux";
         const cancel = Effect.map(Effect.result(cancelDoPlan({ ...by, waitMs: 50 })), (said) => said._tag);
         const tried = Effect.result(resumeDoPlan({ ...by, say: () => Effect.void, driveLive: () => Effect.fail(refuse("it is driven")) }));
         const during = await Effect.runPromise(Effect.scoped(
           claimStore(platform, by.home + "/state/control/factory.db").pipe(Effect.andThen(tried), Effect.andThen(cancel))));
         const after = await Effect.runPromise(cancel);
         // Let go of: another plan that drives the store meanwhile is no reason to wait.
         const { DatabaseSync } = await import("node:sqlite");
         const letGo = Effect.sync(() => new DatabaseSync(by.home + "/state/control/factory.db").exec("UPDATE drive_leases SET expires_at = 0"));
         const other = await Effect.runPromise(Effect.scoped(
           claimStore(platform, by.home + "/state/control/factory.db").pipe(Effect.andThen(letGo), Effect.andThen(cancel))));
         console.log(JSON.stringify([during, after, other]));`,
        home,
      ],
      { encoding: "utf8", env: { ...process.env, TMPDIR: root } },
    );
    expect(JSON.parse(out)).toEqual(["Failure", "Success", "Success"]);
  });

  it("after it had ended is told so, and keeps what it made", async ({ make }) => {
    const { home, repo } = await make({ run: { editWorktree: change } });
    await Effect.runPromise(resumeDoPlan({ home, planId: PLAN, ...quiet }));
    const made = branches(repo);
    expect(made).toContain(`fcktory/run-${PLAN}`);
    const said = await cancel(home);
    expect(said).toMatchObject({ isCancelled: false });
    expect(said.text).toContain("取り消す前に終わっていました");
    expect(branches(repo)).toBe(made);
    expect(await status(home)).toMatchObject({ status: "completed" });
  });

  it("is so by the command, whose exit code says whether", async ({ make }) => {
    const { home } = await make(AT_GATE);
    const before = process.env.FCKTORY_HOME;
    process.env.FCKTORY_HOME = home;
    try {
      const ran = await Effect.runPromise(invokeCli(["do", "cancel", PLAN, "--json"]));
      expect(ran.ok).toBe(true);
      expect(JSON.parse(ran.stdout)).toMatchObject({ planId: PLAN, cancelled: true });
      expect((await Effect.runPromise(invokeCli(["do", "cancel", "p-none"]))).ok).toBe(false);
    } finally {
      if (before === undefined) delete process.env.FCKTORY_HOME;
      else process.env.FCKTORY_HOME = before;
    }
  });
});
