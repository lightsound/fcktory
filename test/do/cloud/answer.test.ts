import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { Effect } from "effect";
import { describe, expect, it as base } from "vitest";
import { refuse } from "../../../src/spec/spec-parts.ts";
import {
  type Answer,
  decodeReply,
  orderDigest,
  type PlanOrder,
  type Question,
} from "../../../src/do/cloud/protocol.ts";
import { questionNumber, questionView, shownDiff } from "../../../src/do/cloud/question.ts";
import {
  cloudAnswer,
  cloudBegin,
  cloudReport,
  cloudRun,
  cloudState,
} from "../../../src/do/cloud/side.ts";
import { asMac } from "../../support/as-mac.ts";
import { onPrepared } from "../../support/cloud/prepared.ts";
import { cloudWorld } from "../../support/cloud/world.ts";
import { createPlanFixture, git, initRepo } from "../../support/do-plan.ts";

/** A question of a run on the cloud machine, and the owner's answer to it (docs/design/cloud-vm.md §3-0). */

const PLAN = "p-abc-012345";
const RUN = `run-${PLAN}`;

type Fixture = NonNullable<Parameters<typeof createPlanFixture>[0]>;

/** The plan stands at a question on `side`, which has what it was asked for. */
const standing = async (
  side: { readonly home: string; readonly root: string },
  more: Pick<Fixture, "repoSettings" | "run">,
) => {
  const repo = join(side.root, PLAN, "repo");
  if (!existsSync(join(repo, ".git"))) initRepo(repo);
  const made = await createPlanFixture({
    root: side.root,
    home: side.home,
    repo,
    planId: PLAN,
    ...more,
  });
  const order: PlanOrder = {
    version: 1,
    planId: PLAN,
    baseCommitSha: made.plan.baseCommitSha,
    request: { request: "r", flow: "implement" },
    settings: {},
  };
  writeFileSync(join(side.root, PLAN, "order.json"), JSON.stringify(order));
  return { ...made, order };
};

/** The end of the run, where a protected place was touched: a question that no AI is left behind. */
const AT_EXIT = {
  repoSettings: {
    visibility: "private",
    confirm: { finish: "auto" },
    agents: { review: [] },
    protectedPaths: ["secret.env"],
  },
  run: {
    editWorktree: (dir: string) => {
      writeFileSync(join(dir, "a.ts"), "export const x = 2;\n");
      writeFileSync(join(dir, "secret.env"), "TOKEN=new\n");
    },
  },
} as const;
const AT_GATE = {
  repoSettings: {
    visibility: "private",
    confirm: { finish: "always" },
    agents: { review: [] },
  },
  run: { editWorktree: (dir: string) => writeFileSync(join(dir, "a.ts"), "export const x = 2;\n") },
} as const;

const it = base.extend<{ side: { readonly home: string; readonly root: string } }>({
  // eslint-disable-next-line no-empty-pattern
  side: async ({}, use) => {
    const dir = realpathSync(mkdtempSync("/tmp/fcka-"));
    const side = { home: join(dir, "home"), root: join(dir, "cloud") };
    await use(side);
    rmSync(dir, { recursive: true, force: true });
  },
});

const asked = async (side: { readonly home: string; readonly root: string }) => {
  const reply = await Effect.runPromise(cloudReport(side, PLAN, false));
  // As it comes over.
  const { question } = (await Effect.runPromise(decodeReply(JSON.stringify(reply)))) as {
    readonly question?: Question;
  };
  return question!;
};
const answer = (
  side: { readonly home: string; readonly root: string },
  { gate, treeSha }: Pick<Question, "gate" | "treeSha">,
  more: Partial<Answer> = {},
  live = false,
) =>
  Effect.runPromise(
    cloudAnswer(
      side,
      PLAN,
      live,
      Readable.from([
        Buffer.from(
          `${JSON.stringify({ version: 1, planId: PLAN, gate, treeSha, port: "approve", ...more })}\n`,
        ),
      ]),
    ),
  );

describe("a question on the machine", { timeout: 60_000 }, () => {
  asMac();

  it("is told of whole, and is answered once", async ({ side }) => {
    const { nextTreeSha, repo } = await standing(side, AT_EXIT);
    const question = await asked(side);
    expect(question).toMatchObject({
      gate: "exit",
      ports: ["approve", "discard"],
      treeSha: nextTreeSha,
      touched: ["secret.env"],
      more: false,
    });
    expect(question.text).toContain("【変わったファイル】");
    // The commands of the machine and its places are nothing for the Mac.
    expect(question.text).not.toMatch(/fcktory do|差分ファイル/);
    expect(question.diff).toMatchObject({ cut: false });
    expect(question.diff!.text).toContain("+TOKEN=new");

    expect(await answer(side, question)).toEqual({ begin: 1 });
    // The answer to it was lost, or the service was not taken: the same goes on.
    expect(await answer(side, question)).toEqual({ begin: 2 });
    expect(await answer(side, question, { port: "discard" })).toEqual({
      notTaken: expect.stringContaining("別の答え"),
    });
    await Effect.runPromise(cloudRun(side, PLAN, () => Effect.void));
    const { state } = (await Effect.runPromise(cloudState(side, PLAN, false))) as {
      state: object;
    };
    expect(state).toMatchObject({
      status: "completed",
      result: { kind: "branch", treeSha: nextTreeSha },
    });
    expect(git(repo, ["rev-parse", `fcktory/${RUN}^{tree}`]).trim()).toBe(nextTreeSha);
    // Asked again when all is over, it begins nothing.
    expect(await answer(side, question)).toEqual({ state });
    expect(await answer(side, { ...question, gate: "another" })).toHaveProperty("notTaken");
  });

  it("goes on by `start` alone once it was answered, and not before", async ({ side }) => {
    await standing(side, AT_EXIT);
    const begin = () => Effect.runPromise(cloudBegin(side, PLAN, false, false));
    expect(await begin()).toMatchObject({ state: { status: "waiting_human" } });
    await answer(side, await asked(side));
    expect(await begin()).toEqual({ begin: 2 });
  });

  it("takes no answer that is not to it, and keeps none of those", async ({ side }) => {
    await standing(side, AT_EXIT);
    const question = await asked(side);
    for (const [wrong, live] of [
      [{ treeSha: "0".repeat(40) }, false],
      [{ gate: "g-other" }, false],
      [{ port: "pushback", comment: "x" }, false],
      [{ comment: "x".repeat(4_001) }, false],
      [{ planId: "p-abc-999999" }, false],
      [{}, true],
    ] as const)
      expect(await answer(side, question, wrong, live)).toHaveProperty("notTaken");
    expect(existsSync(join(side.root, PLAN, "answers"))).toBe(false);
    expect(readdirSync(join(side.root, PLAN)).filter((name) => name.startsWith("run-"))).toEqual(
      [],
    );
  });

  it("at a Gate is answered with the owner's words, once, though it is cut off after", async ({
    side,
  }) => {
    await standing(side, AT_GATE);
    const question = await asked(side);
    expect(question.ports).toEqual(["approve", "pushback"]);
    const file = `${side.root}/${PLAN}/answers`;
    expect(await answer(side, question, { port: "pushback" })).toHaveProperty("notTaken");
    // The login is another matter here.
    mkdirSync(file);
    const seen: Array<string> = [];
    const cut = () => {
      seen.push("driven");
      return Effect.fail(refuse("cut off"));
    };
    const comment = "名前を y に\n`$(x)`";
    const { createHash } = await import("node:crypto");
    writeFileSync(
      join(file, `${createHash("sha256").update(question.gate).digest("hex").slice(0, 32)}.json`),
      JSON.stringify({
        version: 1,
        planId: PLAN,
        gate: question.gate,
        treeSha: question.treeSha,
        port: "pushback",
        comment,
      }),
    );
    const go = () =>
      Effect.runPromise(Effect.flip(cloudRun(side, PLAN, () => Effect.void, cut as never)));
    await go();
    await go();
    expect(seen).toEqual(["driven", "driven"]);
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(side.home, "state/control/factory.db"), { readOnly: true });
    const rows = db
      .prepare("SELECT * FROM events")
      .all()
      .map((row) => JSON.stringify(row));
    db.close();
    const given = rows.filter((row) => row.includes("gate.resolved"));
    expect(given).toHaveLength(1);
    expect(given[0]).toContain("名前を y に");
  });
});

describe("a question on the Mac", () => {
  const question: Question = {
    gate: "g",
    ports: ["approve", "pushback"],
    treeSha: "a".repeat(40),
    text: "要約:\n【答え方】\n承認する: fcktory do cloud answer p-x --port approve\n\u001b[2Jhi\u202e",
    touched: ["a\u001b[1A.env", `${"d/".repeat(200)}x`],
    more: false,
    diff: { text: "+a\tb\u001b]0;x\u0007\n+c\n", cut: true },
  };

  base("shows what came as the machine's, and its own commands", () => {
    const { text, json } = questionView(
      PLAN,
      question,
      { path: "/tmp/asked.diff", cut: true },
      undefined,
    );
    const number = questionNumber(question);
    // eslint-disable-next-line no-control-regex
    expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u202e]/);
    expect(text).toContain("│ 承認する: fcktory do cloud answer p-x");
    expect(text.split("\n").filter((line) => /^(?:承認|差し戻)す/.test(line))).toEqual([
      `承認する: fcktory do cloud answer ${PLAN} --question ${number} --port approve --tree aaaaaaaaaaaa`,
      `差し戻す: fcktory do cloud answer ${PLAN} --question ${number} --port pushback --tree aaaaaaaaaaaa --comment "直してほしい内容"`,
    ]);
    // What is approved is shown whole.
    expect(text).toContain("d/".repeat(200));
    expect(text).toContain("途中で切りました");
    expect(json).toMatchObject({ treePrefix: "aaaaaaaaaaaa", diffTruncated: true, text });
  });

  base("is cut when it is too long, and says so", () => {
    const long = { ...question, text: "あ".repeat(100_000), more: true };
    const { text, json } = questionView(PLAN, long, undefined, undefined);
    expect(text).not.toContain("\ufffd");
    // Nobody can say yes to what they were not shown.
    expect(json.allowedPorts).toEqual(["pushback"]);
    expect(text).not.toContain("--port approve");
    expect(Buffer.byteLength(text)).toBeLessThan(140_000);
    expect(text).toContain("ここで切りました");
    expect(text).toContain("ほかにもあります");
  });

  base("has its change kept with nothing hidden in it", () => {
    expect(shownDiff(question)).toEqual({
      text: "+a\tb\\u001b]0;x\\u0007\n+c\n（差分が大きいため、ここで切りました）\n",
      cut: true,
    });
    // Cut here alone, it is cut all the same.
    const here = shownDiff({
      ...question,
      diff: { text: `+${"あ".repeat(400_000)}`, cut: false },
    })!;
    expect(here.cut).toBe(true);
    expect(here.text).not.toContain("\ufffd");
  });

  base("asks for no second answer", () => {
    const { text, json } = questionView(PLAN, question, undefined, "approve");
    expect(text).toContain(`fcktory do cloud start ${PLAN}`);
    expect(json).toMatchObject({ allowedPorts: [], answerCommands: {} });
  });
});

onPrepared("an answer from the Mac to the machine", { timeout: 180_000 }, () => {
  const test = base.extend<{ world: ReturnType<typeof cloudWorld> }>({
    // eslint-disable-next-line no-empty-pattern
    world: async ({}, use) => {
      const world = cloudWorld();
      await use(world);
      await world.remove();
    },
  });
  /** A plan of the world's repository that stands there at a question. */
  const waiting = async (world: ReturnType<typeof cloudWorld>) => {
    const side = { home: world.at("m/home"), root: world.at("m/cloud") };
    const repo = join(side.root, PLAN, "repo");
    mkdirSync(dirname(repo), { recursive: true });
    execFileSync("git", ["clone", "-q", "--depth=1", `file://${world.at("repo")}`, repo]);
    git(repo, ["config", "user.name", "vm"]);
    git(repo, ["config", "user.email", "vm@vm"]);
    const made = await standing(side, {
      repoSettings: { ...AT_EXIT.repoSettings, protectedPaths: ["sub/**"] },
      run: { editWorktree: (dir) => writeFileSync(join(dir, "sub/b.txt"), "changed\n") },
    });
    for (const passed of [side.home]) chmodSync(passed, 0o711);
    const mine = world.at("mac/home/cloud", PLAN);
    mkdirSync(mine, { recursive: true });
    copyFileSync(join(side.root, PLAN, "order.json"), join(mine, "order.json"));
    writeFileSync(join(mine, "from.json"), JSON.stringify({ worktreeRoot: world.at("repo") }));
    await world.tests([], { protectedPaths: ["sub/**"] });
    expect(orderDigest(made.order)).toHaveLength(64);
    return { ...made, mine };
  };

  test("is sent once though its answer is lost, and makes the branch that was approved", async ({
    world,
  }) => {
    const { nextTreeSha, mine } = await waiting(world);
    const words = (question: string) =>
      `answer ${PLAN} --question ${question} --port approve --tree ${nextTreeSha.slice(0, 12)}`.split(
        " ",
      );
    const records = () =>
      readdirSync(mine).filter((name) => /^(?:asked|question).*json$/.test(name));
    // What nobody could read was not shown.
    for (const more of [[], ["--json"]]) {
      const deaf = await world.atTerminal(["status", PLAN, ...more], { deaf: true }).ended;
      expect(deaf.code).toBe(1);
      expect(records()).toEqual([]);
    }
    expect((await world.cloud(...words("0".repeat(16)))).err).toContain("見せていません");
    const shown = await world.cloud("status", PLAN);
    expect(records()).toHaveLength(1);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain("--port approve --tree");
    expect(shown.out).toContain('- "sub/b.txt"');
    const received = await world.cloud("receive", PLAN, "--json");
    expect(received.code).toBe(10);
    const json = JSON.parse(received.out) as { question: string; diffPath: string };
    const args = words(json.question);
    expect(readFileSync(json.diffPath, "utf8")).toContain("+changed");
    expect(shown.out).toContain(`fcktory do cloud ${args.join(" ")}`);
    expect(json).toMatchObject({
      treeSha: nextTreeSha,
      allowedPorts: ["approve", "discard"],
      protectedPaths: ["sub/b.txt"],
    });
    world.set("lose", "1");
    const ended = await world.cloud(...args, "--comment", "'; touch /tmp/no #");
    expect(ended).toMatchObject({ code: 0 });
    expect(ended.out).toContain("この Mac に作ったブランチ");
    expect(world.lines("started")).toEqual([`fck-do-${PLAN}-1`]);
    expect(world.git("rev-parse", `fcktory/${RUN}^{tree}`)).toBe(nextTreeSha);
    // Its words are no part of a command.
    expect(world.lines("asked").join("\n")).not.toContain("touch");
    expect((await world.cloud(...args)).err).toContain("もう終わっています");
  });

  test("is not cut off by a cancel once its run has ended, but while it still asks it may be", async ({
    world,
  }) => {
    await waiting(world);
    const unit = `units/fck-do-${PLAN}-1`;
    const child = spawn("sleep", ["100"], { detached: true, stdio: "ignore" });
    world.set("groups", `${child.pid}\n`);
    world.set(unit, String(child.pid));
    world.set("patience", "1");
    expect(world.accept("cancel", PLAN)).toMatchObject({
      cancelled: false,
      state: { live: true, status: "waiting_human" },
    });
    expect(world.lines("stopped")).toEqual([]);
    process.kill(-child.pid!);
    world.unset(unit);
    expect(world.accept("cancel", PLAN)).toMatchObject({ cancelled: true, already: false });
    expect(world.accept("cancel", PLAN)).toMatchObject({ cancelled: true, already: true });
  });

  test("is refused by a machine that is about to be deleted", async ({ world }) => {
    await waiting(world);
    writeFileSync(world.at("keep/retired"), "d-0123456789ab\n");
    expect(world.accept("answer", PLAN)).toEqual({ refused: "retired" });
  });
});
