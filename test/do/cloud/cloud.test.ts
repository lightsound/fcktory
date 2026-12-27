import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { startingThere } from "../../../src/do/accounts.ts";
import { clientHere, eyeOf, foreignPath, machineOver } from "../../../src/do/cloud/client.ts";
import { onPrepared } from "../../support/cloud/prepared.ts";
import { cloudWorld, VERSION } from "../../support/cloud/world.ts";

/** `fcktory do cloud` against the real scripts and the real engine (docs/design/cloud-vm.md §3). */

/** A test that passes when a.txt has the word. */
const has = (word: string) => [
  "node",
  "-e",
  `process.exit(require("node:fs").readFileSync("a.txt", "utf8").includes("${word}") ? 0 : 1)`,
];

const test = it.extend<{ world: ReturnType<typeof cloudWorld> }>({
  // eslint-disable-next-line no-empty-pattern
  world: async ({}, use) => {
    const world = cloudWorld();
    await world.tests([{ id: "same", command: has("two") }]);
    await use(world);
    await world.remove();
  },
});

const planned = async (world: ReturnType<typeof cloudWorld>) => {
  const ended = await world.cloud("plan", "--json", "--request", world.request());
  expect(ended).toMatchObject({ code: 0 });
  return JSON.parse(ended.out) as { readonly planId: string; readonly baseCommitSha: string };
};

onPrepared("a plan on the cloud machine", { timeout: 120_000 }, () => {
  test("is made there from the commit alone, and pinned to the version it was made with", async ({
    world,
  }) => {
    const { planId, baseCommitSha } = await planned(world);
    expect(baseCommitSha).toBe(world.git("rev-parse", "HEAD"));
    const repo = world.at("m/cloud", planId, "repo");
    expect(readFileSync(`${repo}/sub/b.txt`, "utf8")).toBe("sub\n");
    // The commit before it did not come along.
    expect(() =>
      world.git("-C", repo, "cat-file", "-e", world.git("rev-parse", "HEAD~")),
    ).toThrow();
    expect(world.lines(`code/uses/${planId}`)).toEqual([VERSION]);
  });

  test("whose answer was lost is asked for again, and is there once", async ({ world }) => {
    world.set("lose", "1");
    const { planId } = await planned(world);
    expect(world.lines("lose")).toEqual(["0"]);
    expect(world.lines("asked").filter((line) => line.includes("accept.sh plan"))).toHaveLength(2);
    expect(readdirSync(world.at("m/home/plans"))).toEqual([planId]);
  });

  test("whose answer never came is found by --again", async ({ world }) => {
    world.set("lose", "9");
    const lost = await world.cloud("plan", "--json", "--request", world.request());
    expect(lost.code).toBe(1);
    const planId = /計画 (p-\S+) を送ります/.exec(lost.err)![1]!;
    world.set("lose", "0");
    // Nothing here was accepted as far as the Mac knows, and yet the machine has it.
    const kept = await world.cloud("delete");
    expect(kept.code).toBe(1);
    expect(kept.err).toContain(planId);
    // What is committed since is another matter.
    writeFileSync(world.at("repo/a.txt"), "three\n");
    world.git("commit", "-qam", "three");
    const again = await world.cloud("plan", "--json", "--again", planId);
    expect(again.code).toBe(0);
    expect(JSON.parse(again.out)).toMatchObject({
      planId,
      baseCommitSha: world.git("rev-parse", "HEAD~"),
    });
  });

  test("that the machine refuses leaves nothing on either side", async ({ world }) => {
    await world.tests([]);
    const ended = await world.cloud("plan", "--request", world.request());
    expect(ended.code).toBe(1);
    expect(readdirSync(world.at("m/cloud"))).toEqual([]);
    expect(readdirSync(world.at("code/uses"))).toEqual([]);
    expect(readdirSync(world.at("mac/home/cloud"))).toEqual([]);
  });

  test("is not another one under the same id", async ({ world }) => {
    const { planId } = await planned(world);
    const file = world.at("mac/home/cloud", planId, "order.json");
    writeFileSync(file, readFileSync(file, "utf8").replace("検査だけ", "別の検査"));
    const ended = await world.cloud("plan", "--again", planId);
    expect(ended.code).toBe(1);
    expect(ended.err).toContain("中身の違う計画");
  });

  test("is not made with a place of this Mac in a test", async ({ world }) => {
    await world.tests([{ id: "own", command: ["node", "/opt/homebrew/bin/x.js"] }]);
    const ended = await world.cloud("plan", "--request", world.request());
    expect(ended.err).toContain("/opt/homebrew/bin/x.js");
    expect(world.lines("asked")).toEqual([]);
  });
});

onPrepared("the owner's word", { timeout: 120_000 }, () => {
  test("on when to be asked goes there, and checks ask no more than here", async ({ world }) => {
    await world.tests([{ id: "same", command: has("two") }], { confirm: { start: "always" } });
    const { planId } = await planned(world);
    const [file] = readdirSync(world.at("m/home/repos"));
    expect(JSON.parse(readFileSync(world.at("m/home/repos", file!), "utf8"))).toMatchObject({
      confirm: { start: "always" },
    });
    expect(world.accept("state", planId)).toMatchObject({ state: { askBeforeStart: false } });
    world.set("systemd-fails");
    expect((await world.cloud("start", planId)).err).toContain("systemd");
  });

  test("is not needed to see a report that is here already", async ({ world }) => {
    const { planId } = await planned(world);
    expect((await world.cloud("show", planId)).code).toBe(1);
    world.set(`mac/home/cloud/${planId}/report.md`, "the report\n");
    world.set(
      `mac/home/cloud/${planId}/saved.json`,
      JSON.stringify({ status: "completed", reportSha256: "0".repeat(64) }),
    );
    const asked = world.lines("asked").length;
    expect(await world.cloud("show", planId)).toMatchObject({ code: 0, out: "the report\n" });
    expect(world.lines("asked")).toHaveLength(asked);
    // The machine was not told, so it is not to go yet.
    expect((await world.cloud("delete", "--confirmed")).code).toBe(1);
  });
});

const held = async (world: ReturnType<typeof cloudWorld>) => {
  const planId = "p-abc-000001";
  const eye = eyeOf({
    ...clientHere(world.at("mac/home")),
    machine: machineOver(world.at("bin/tool")),
  });
  await Effect.runPromise(
    startingThere(
      world.at("mac/home"),
      planId,
      ["anthropic"],
      { eye, tell: () => Effect.void, again: "" },
      Effect.void,
    ),
  );
  return {
    eye,
    planId,
    free: (...more: ReadonlyArray<string>) => world.cloud("free", planId, ...more),
  };
};

onPrepared("the machine", { timeout: 120_000 }, () => {
  test("is asked again when it was turning off", async ({ world }) => {
    world.set("closes");
    const { planId } = await planned(world);
    expect(world.lines("asked").map((line) => line.split(" ")[0])).toEqual([
      "up",
      "on",
      "up",
      "on",
    ]);
    world.set("closes");
    expect(world.accept("state", planId)).toEqual({ refused: "closing" });
    world.unset("run/busy");
    expect(world.accept("state", planId)).toHaveProperty("failed");
  });

  test("tells at once why it is waited for, and is started anew only for work", async ({
    world,
  }) => {
    const { planId } = await planned(world);
    world.set("up-says", "検査用の機械が CPU の枠を使っています\n");
    world.set("no-up");
    const start = await world.cloud("start", planId, "--json");
    expect(start).toMatchObject({ code: 1, out: "" });
    expect(start.err).toContain("検査用の機械が CPU の枠を使っています\n");
    expect(start.err).toContain("no machine");
    await world.cloud("status", planId);
    const ups = world.lines("asked").filter((line) => line.startsWith("up"));
    expect(ups).toEqual(["up", "up --fresh", "up"]);
    world.set("up-says", "a\u001b[2Jb");
    expect((await world.cloud("status", planId)).err).toContain("a\\u001b[2Jb\n");
  });

  test("is let go of with Ctrl-C while it starts, with a last word", async ({ world }) => {
    await world.tests([{ id: "same", command: has("two") }]);
    world.set("hold-up");
    const { ended, signal } = world.atTerminal(["plan", "--request", world.request()]);
    await expect.poll(() => existsSync(world.at("up-held")), { timeout: 30_000 }).toBe(true);
    signal("SIGINT");
    const { code, err } = await ended;
    expect(code).not.toBe(0);
    expect(err).toContain("まだ起動することがあります");
  });

  // docs/design/cloud-vm.md §3-6. Checks have no account, so the record is made here.
  test("keeps an account until the owner says to let go of it", async ({ world }) => {
    world.set("power", "SUSPENDED");
    const { eye, planId, free } = await held(world);
    expect(await Effect.runPromise(eye.isOff)).toBe(false);
    world.set("power", "TERMINATED");
    expect(await Effect.runPromise(eye.isOff)).toBe(true);
    const no = await free();
    expect(no.code).toBe(1);
    expect(no.err).toContain("anthropic");
    expect(no.err).toContain("--confirmed");
    expect(await free("--confirmed")).toMatchObject({ code: 0 });
    expect((await free()).out).toContain(planId);
    expect((await free()).out).toContain("ありません");
    expect((await world.cloud("free", "../x")).code).toBe(1);
  });

  test("is not deleted while a plan was not received, nor when it cannot be asked", async ({
    world,
  }) => {
    world.set("no-up");
    expect((await world.cloud("delete", "--confirmed")).code).toBe(1);
    world.unset("no-up");
    const { planId } = await planned(world);
    const mine = await world.cloud("delete", "--confirmed");
    expect(mine.code).toBe(1);
    expect(mine.err).toContain(planId);
    // Nor by a Mac that knows nothing of the plan; and the machine goes on taking work.
    world.set(`mac/home/cloud/${planId}/received.json`, "{}");
    const its = await world.cloud("delete", "--confirmed");
    expect(its.code).toBe(1);
    expect(its.err).toContain(planId);
    expect(existsSync(world.at("keep/retired"))).toBe(false);
    expect(existsSync(world.at("deleted"))).toBe(false);
  });

  test("is only looked at by a delete that is not confirmed", async ({ world }) => {
    world.set("keep/retired", "d-0123456789ab");
    expect((await world.cloud("delete")).code).toBe(0);
    expect(world.lines("keep/retired")).toEqual(["d-0123456789ab"]);
    expect(existsSync(world.at("deleting"))).toBe(false);
  });

  test("takes nothing from a confirmed delete on, which nobody takes back meanwhile", async ({
    world,
  }) => {
    world.set("hold-delete");
    const first = world.cloud("delete", "--confirmed");
    await vi.waitFor(() => expect(existsSync(world.at("deleting"))).toBe(true), 60_000);
    const [cancel, second, plan] = await Promise.all([
      world.cloud("delete", "--cancel"),
      world.cloud("delete", "--confirmed"),
      world.cloud("plan", "--request", world.request()),
    ]);
    expect([cancel.code, second.code, plan.code]).toEqual([1, 1, 1]);
    expect(plan.err).toContain("--cancel");
    expect(existsSync(world.at("keep/retired"))).toBe(true);
    world.unset("hold-delete");
    expect((await first).code).toBe(0);
    expect(existsSync(world.at("deleted"))).toBe(true);
  });

  test.for(["SIGINT", "SIGHUP"] as const)(
    "is waited for until it is gone, also when the terminal says %s",
    async (name, { world }) => {
      world.set("hold-delete");
      const first = world.atTerminal(["delete", "--confirmed"]);
      await vi.waitFor(() => expect(existsSync(world.at("deleting"))).toBe(true), 60_000);
      first.signal(name);
      expect((await world.cloud("delete", "--cancel")).code).toBe(1);
      expect(existsSync(world.at("keep/retired"))).toBe(true);
      world.unset("hold-delete");
      await first.ended;
      expect(existsSync(world.at("deleted"))).toBe(true);
    },
  );

  test("leaves no process behind when a test ends in the middle", async ({ world }) => {
    world.set("hold-delete");
    void world.atTerminal(["delete", "--confirmed"]);
    await vi.waitFor(() => expect(existsSync(world.at("deleting"))).toBe(true), 60_000);
    const [group] = world.lines("groups").map(Number);
    expect(process.kill(-group!, 0)).toBe(true);
    await world.remove();
    expect(() => process.kill(-group!, 0)).toThrow();
  });

  test("stays closed when nobody knows whether it is gone, until the owner says", async ({
    world,
  }) => {
    world.set("delete-fails");
    const ended = await world.cloud("delete", "--confirmed");
    expect(ended.code).toBe(1);
    expect(ended.err).toContain("消えたか分かりません");
    expect(existsSync(world.at("keep/retired"))).toBe(true);
    expect((await world.cloud("delete", "--cancel")).code).toBe(0);
    expect(existsSync(world.at("keep/retired"))).toBe(false);
  });

  test("can still be opened again after a look at what is left", async ({ world }) => {
    const { planId } = await planned(world);
    world.set(`mac/home/cloud/${planId}/received.json`, "{}");
    // As a delete leaves it that was cut off before the machine looked at its plans.
    world.set("mac/home/cloud/delete.json", JSON.stringify({ number: "d-0123456789ab" }));
    world.set("keep/retired", "d-0123456789ab");
    expect((await world.cloud("delete")).err).toContain(planId);
    expect((await world.cloud("delete", "--cancel")).code).toBe(0);
    expect(existsSync(world.at("keep/retired"))).toBe(false);
  });

  test("takes work again when the delete that closed it is taken back, not another", async ({
    world,
  }) => {
    // The machine is closed, and its answer never comes.
    world.set("lose", "9");
    expect((await world.cloud("delete", "--confirmed")).code).toBe(1);
    world.set("lose", "0");
    expect(existsSync(world.at("deleting"))).toBe(false);
    expect(world.accept("unretire", "d-0123456789ab")).toHaveProperty("failed");
    expect(existsSync(world.at("keep/retired"))).toBe(true);
    expect((await world.cloud("delete", "--cancel")).code).toBe(0);
    await planned(world);
  });

  test("is not deleted when its plans cannot be listed", async ({ world }) => {
    await planned(world);
    chmodSync(world.at("m/cloud"), 0o000);
    const reply = world.accept("retire", "d-0123456789ab");
    chmodSync(world.at("m/cloud"), 0o700);
    expect(reply).toHaveProperty("failed");
    expect(existsSync(world.at("keep/retired"))).toBe(false);
  });

  test("tells how a plan stands whatever its last try said", async ({ world }) => {
    const { planId } = await planned(world);
    world.set("systemd-fails");
    expect(world.accept("start", planId, "no")).toHaveProperty("failed");
    const out = world.at("m/cloud", planId, "run-1.out");
    truncateSync(out, 3 * 2 ** 30);
    appendFileSync(out, "the end");
    const { state } = world.accept("state", planId) as { state: { said: string } };
    expect(state.said.endsWith("the end")).toBe(true);
    expect(state.said.length).toBeLessThan(5_000);
  });

  test("does not take a service that failed for one that goes on", async ({ world }) => {
    const { planId } = await planned(world);
    world.set("failed-units", `fck-do-${planId}-1.service loaded failed failed x\n`);
    expect(world.accept("state", planId)).toMatchObject({ state: { live: false } });
  });

  test("is not deleted while work is going on", async ({ world }) => {
    const child = spawn(
      "/bin/bash",
      [
        "-c",
        `exec 9< ${world.at("run/busy")}; PATH=${world.at("bin")}:$PATH flock --shared 9; echo on; cat`,
      ],
      { stdio: ["pipe", "pipe", "inherit"] },
    );
    await once(child.stdout, "data");
    expect(world.accept("retire", "d-0123456789ab")).toEqual({ refused: "busy" });
    child.stdin.end();
    await once(child, "close");
    expect(world.accept("retire", "d-0123456789ab")).toEqual({ left: [] });
  });

  test("says so when it cannot tell whether a plan is driven", async ({ world }) => {
    const { planId } = await planned(world);
    world.set("systemctl-fails");
    expect(world.accept("start", planId, "no")).toHaveProperty("failed");
    expect(world.lines("started")).toEqual([]);
  });

  test("can be asked to start again when systemd did not take the work", async ({ world }) => {
    const { planId } = await planned(world);
    world.set("systemd-fails");
    expect((await world.cloud("start", planId)).code).toBe(1);
    world.unset("systemd-fails");
    expect(world.accept("state", planId)).toMatchObject({
      state: { status: "planned", live: false },
    });
  });
});

describe
  .runIf(process.env.FCK_SANDBOX_IT === "mac")
  .concurrent("a run there", { timeout: 300_000 }, () => {
    test("goes on once when the answer to start is lost, and its report is received once", async ({
      world,
    }) => {
      const { planId } = await planned(world);
      world.set("lose", "1");
      const ended = await world.cloud("start", planId);
      expect(ended).toMatchObject({ code: 0 });
      expect(world.lines("started")).toEqual([`fck-do-${planId}-1`]);
      const report = readFileSync(world.at("m/home/plans", planId, "report.md"), "utf8").trim();
      expect(ended.out.startsWith(report)).toBe(true);
      expect(ended.out).toContain(`Node ${process.version}`);
      expect(existsSync(world.at("m/cloud", planId, "received.json"))).toBe(true);
      expect(existsSync(world.at("code/uses", planId))).toBe(false);
      // From here on the machine is not needed for it.
      const asked = world.lines("asked").length;
      expect((await world.cloud("receive", planId)).out).toBe(ended.out);
      expect((await world.cloud("start", planId)).code).toBe(0);
      expect(world.lines("asked")).toHaveLength(asked);
      expect((await world.cloud("delete")).code).toBe(0);
    });

    test("is not lost with the machine before the Mac has the report", async ({ world }) => {
      await world.tests([{ id: "same", command: has("three") }]);
      const { planId } = await planned(world);
      expect(world.accept("start", planId, "no")).toMatchObject({ state: { planId } });
      // Another one at once: it is driven, or over, and never begun anew.
      expect(world.accept("start", planId, "no")).toMatchObject({ state: { planId } });
      await vi.waitFor(() => expect(readdirSync(world.at("units"))).toEqual([]), 120_000);
      expect(world.lines("started")).toHaveLength(1);
      expect(world.accept("left")).toEqual({ left: [{ planId, status: "checks_failed" }] });
      expect(world.accept("received", planId, "0".repeat(64))).toHaveProperty("failed");
      // More than comes over, and each of it more yet as JSON.
      writeFileSync(world.at("m/home/plans", planId, "report.md"), "\u0001".repeat(5 * 2 ** 20));
      world.set("lose-verb", "received");
      const ended = await world.cloud("receive", planId);
      expect(ended.code).toBe(3);
      expect(ended.out).toContain("ここで切りました");
      expect((await world.cloud("show", planId)).out).toBe(ended.out);
      // The machine has it that the Mac took it; the Mac does not know that yet.
      expect((await world.cloud("delete")).err).toContain(planId);
      world.unset("lose-verb");
      expect((await world.cloud("receive", planId)).code).toBe(3);
      expect(world.accept("left")).toEqual({ left: [] });
    });

    test("brings its branch over, though the way is lost once, and is received with it", async ({
      world,
    }) => {
      const { planId, baseCommitSha } = await planned(world);
      expect(world.accept("start", planId, "no")).toMatchObject({ state: { planId } });
      await vi.waitFor(() => expect(readdirSync(world.at("units"))).toEqual([]), 120_000);
      // Checks change nothing: a commit made by hand stands for what an AI would have made.
      for (const file of ["m/cloud", "mac/home/cloud"].map((at) =>
        world.at(at, planId, "order.json"),
      ))
        writeFileSync(
          file,
          readFileSync(file, "utf8").replace('"flow":"checks"', '"flow":"implement"'),
        );
      const repo = world.at("m/cloud", planId, "repo");
      writeFileSync(`${repo}/a.txt`, "by hand\n");
      world.git("-C", repo, "commit", "-qam", "by hand");
      const delivered = world.at("m/home/plans", planId, "delivered.json");
      const branch = `fcktory/run-${planId}`;
      const commitSha = world.git("-C", repo, "rev-parse", "HEAD");
      world.set("tree", world.git("-C", repo, "rev-parse", "HEAD^{tree}"));
      writeFileSync(
        delivered,
        JSON.stringify({
          ...JSON.parse(readFileSync(delivered, "utf8")),
          branch,
          commitSha,
        }),
      );
      const { state } = world.accept("state", planId) as { state: Record<string, string> };
      expect(world.accept("received", planId, state.reportSha256!)).toHaveProperty("failed");
      world.set("lose-verb", "bundle");
      const lost = await world.cloud("receive", planId);
      expect(lost).toMatchObject({ code: 1 });
      expect(existsSync(world.at("m/cloud", planId, "received.json"))).toBe(false);
      expect((await world.cloud("delete")).err).toContain(planId);
      world.unset("lose-verb");
      const ended = await world.cloud("receive", planId);
      expect(ended).toMatchObject({ code: 0 });
      expect(ended.out).toContain(`この Mac に作ったブランチ: ${branch}`);
      // As it stands there, it can be run here.
      const diff = /^この Mac で差分を見る: (.+)$/m.exec(ended.out)?.[1];
      expect(diff).toContain("git -C ");
      const shown = execFileSync("/bin/sh", ["-c", diff!], { encoding: "utf8" });
      expect(shown).toContain("+by hand");
      expect(world.git("show", `${branch}:a.txt`)).toBe("by hand");
      expect(world.git("rev-parse", `${branch}^`)).toBe(baseCommitSha);
      expect(world.accept("left")).toEqual({ left: [] });
      expect((await world.cloud("show", planId)).out).toBe(ended.out);
      const made = world.git("rev-parse", branch);
      world.git("branch", "-D", branch);
      const { out } = await world.cloud("show", planId);
      expect(out).toContain(`このブランチは今ありません。作ったコミットは ${made} です`);
    });
  });

it.each([
  ["/bin/sh", undefined],
  ["/usr/bin/env node", undefined],
  ["cat a > /dev/null", undefined],
  ["s/a/b/", undefined],
  ["src/a.ts ./b ../c", undefined],
  ["https://example.com/a", undefined],
  ["/Users/me/x", "/Users/me/x"],
  ["PATH=/opt/homebrew/bin:$PATH x", "/opt/homebrew/bin"],
  ["cd '/Applications/A'", "/Applications/A"],
  ["/usr/bin/envy", "/usr/bin/envy"],
  ["$HOME/.local/bin/tool", "$HOME/.local/bin/tool"],
  ["node ~/.fcktory/x", "~/.fcktory/x"],
  ["/.fcktory", "/.fcktory"],
  ["GET /api/users", undefined],
  ["console.log(/abc/g)", undefined],
])("the place in %s is this Mac's: %s", (word, path) => {
  expect(foreignPath(word)).toBe(path);
});
