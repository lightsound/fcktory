import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import {
  type Account,
  accountsOf,
  type CloudEye,
  heldThere,
  keepAccounts,
  letGo,
  letGoOfStopped,
  startingThere,
  usingHere,
  type Waiting,
} from "../../src/do/accounts.ts";
import type { RoleBinding } from "../../src/ir/types.ts";

/** One account on one side at a time (docs/design/cloud-vm.md §3-6). */

const CLAUDE: Account = "anthropic";
const CODEX: Account = "openai";
const [ONE, TWO] = ["p-abc-000001", "p-abc-000002"];

const world = Effect.gen(function* () {
  const home = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "fck-acc-"))),
    (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  );
  const said: Array<string> = [];
  const asked: Array<string> = [];
  /** The cloud machine: what goes on there. */
  const there = { off: false, going: new Set<string>(), unknown: "" };
  const eye: CloudEye = {
    isOff: Effect.sync(() => {
      asked.push("power");
      return there.unknown === "" ? there.off : { unknown: there.unknown };
    }),
    isOver: (planId) =>
      Effect.sync(() => {
        asked.push(planId);
        return !there.going.has(planId);
      }),
  };
  const waiting: Waiting = {
    eye,
    tell: (line) => Effect.sync(() => said.push(line)),
    again: "do it again",
  };
  const start = (planId: string, accounts = [CLAUDE], body: Effect.Effect<unknown> = Effect.void) =>
    startingThere(
      home,
      planId,
      accounts,
      waiting,
      Effect.andThen(
        Effect.sync(() => there.going.add(planId)),
        body,
      ),
    );
  const here = <A>(body: Effect.Effect<A>, accounts = [CLAUDE]) =>
    usingHere(home, accounts, waiting, body);
  return { home, said, asked, there, eye, waiting, start, here };
});
const refusal = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.flip(effect), (error) =>
    String((error as { userMessage?: string }).userMessage),
  );

describe("an account that is used on the cloud machine", () => {
  it.effect("costs one who was never there nothing: nothing is asked, and nothing is made", () =>
    Effect.gen(function* () {
      const { home, asked, here } = yield* world;
      expect(yield* here(Effect.succeed("ran"))).toBe("ran");
      expect(asked).toEqual([]);
      expect(existsSync(join(home, "cloud"))).toBe(false);
    }),
  );

  it.effect("is waited for on the Mac, with the plan's name, and taken once that is over", () =>
    Effect.gen(function* () {
      const { said, there, start, here } = yield* world;
      yield* start(ONE!);
      const run = yield* Effect.forkChild(here(Effect.succeed("ran")));
      yield* TestClock.adjust("3 minutes");
      expect(run.pollUnsafe()).toBeUndefined();
      expect(said).toHaveLength(1);
      expect(said[0]).toContain(ONE);
      expect(said[0]).toContain("クラウドの機械");
      expect(said[0]).toContain("最長 60 分");
      expect(said[0]).toContain("Ctrl-C");
      there.going.delete(ONE!);
      yield* TestClock.adjust("1 minute");
      expect(yield* Fiber.join(run)).toBe("ran");
    }),
  );

  it.effect("is not waited for longer than an hour; then nothing was started", () =>
    Effect.gen(function* () {
      const { start, here } = yield* world;
      yield* start(ONE!);
      let ran = false;
      const run = yield* Effect.forkChild(refusal(here(Effect.sync(() => (ran = true)))));
      yield* TestClock.adjust("61 minutes");
      const why = yield* Fiber.join(run);
      expect(why).toContain(ONE);
      expect(why).toContain("60 分");
      expect(why).toContain("`do it again`");
      expect(ran).toBe(false);
    }),
  );

  it.effect("is let go of at once when the machine is off, without asking for the plan", () =>
    Effect.gen(function* () {
      const { asked, said, there, start, here } = yield* world;
      yield* start(ONE!);
      there.off = true;
      expect(yield* here(Effect.succeed("ran"))).toBe("ran");
      expect(asked).toEqual(["power"]);
      expect(said).toEqual([]);
    }),
  );

  it.effect("is kept while the machine cannot be asked, and the owner may let go of it", () =>
    Effect.gen(function* () {
      const { home, said, there, start, here } = yield* world;
      yield* start(ONE!, [CLAUDE, CODEX]);
      there.unknown = "no network";
      const run = yield* Effect.forkChild(here(Effect.succeed("ran")));
      yield* TestClock.adjust("2 minutes");
      expect(run.pollUnsafe()).toBeUndefined();
      expect(said[0]).toContain("no network");
      expect(said[0]).toContain(`fcktory do cloud free ${ONE}`);
      expect(yield* heldThere(home, ONE!)).toEqual(["anthropic", "openai"]);
      yield* letGo(home, ONE!);
      expect(yield* heldThere(home, ONE!)).toEqual([]);
      yield* TestClock.adjust("1 minute");
      expect(yield* Fiber.join(run)).toBe("ran");
    }),
  );

  it.effect("is not in the way of another account, nor of other plans there", () =>
    Effect.gen(function* () {
      const { home, there, eye, start, here } = yield* world;
      yield* start(ONE!);
      yield* start(TWO!);
      yield* start(TWO!);
      expect(yield* here(Effect.succeed("ran"), [CODEX])).toBe("ran");
      there.going.delete(ONE!);
      expect(yield* letGoOfStopped(home, [ONE!, TWO!], eye)).toBeUndefined();
      expect(yield* heldThere(home, ONE!)).toEqual([]);
      expect(yield* heldThere(home, TWO!)).toEqual(["anthropic"]);
    }),
  );

  it.effect("is not let go of while its plan is being started, though it does not go on yet", () =>
    Effect.gen(function* () {
      const { home, there, eye, start } = yield* world;
      const during = Effect.gen(function* () {
        there.going.clear();
        expect(yield* letGoOfStopped(home, [ONE!], eye)).toContain("始めている");
        expect(yield* refusal(letGo(home, ONE!))).toContain("始めている");
        // Another may be started there meanwhile.
        yield* startingThere(
          home,
          TWO!,
          [CLAUDE],
          { eye, tell: () => Effect.void, again: "" },
          Effect.void,
        );
      });
      yield* start(ONE!, [CLAUDE], Effect.orDie(during));
      expect(yield* heldThere(home, ONE!)).toEqual(["anthropic"]);
      expect(yield* heldThere(home, TWO!)).toEqual(["anthropic"]);
    }),
  );

  it.effect("stays with the plan when its start failed: it may have come through", () =>
    Effect.gen(function* () {
      const { home, waiting } = yield* world;
      const failed = startingThere(home, ONE!, [CLAUDE], waiting, Effect.fail("lost" as const));
      expect(Exit.isFailure(yield* Effect.exit(failed))).toBe(true);
      expect(yield* heldThere(home, ONE!)).toEqual(["anthropic"]);
    }),
  );

  it.effect("cannot be told of from a broken record, which is said with what to do", () =>
    Effect.gen(function* () {
      const { home, start, here } = yield* world;
      yield* start(ONE!);
      const file = join(home, "cloud/accounts/account-anthropic.db");
      writeFileSync(file, "not a database, but long enough to be looked at as one".repeat(20));
      const why = yield* refusal(here(Effect.succeed("ran")));
      expect(why).toContain(file);
      expect(why).toContain("消してください");
      expect(yield* here(Effect.succeed("ran"), [CODEX])).toBe("ran");
      // Nor is it in the way of letting go of another.
      yield* start(TWO!, [CODEX]);
      yield* letGo(home, TWO!);
      expect(yield* refusal(heldThere(home, TWO!))).toContain(file);
    }),
  );
});

describe("the wait for an account", () => {
  it.effect("sees what was taken there while it went on, and holds nothing meanwhile", () =>
    Effect.gen(function* () {
      const { said, there, start, here } = yield* world;
      yield* start(TWO!, [CODEX]);
      const run = yield* Effect.forkChild(here(Effect.succeed("ran"), [CLAUDE, CODEX]));
      yield* TestClock.adjust("30 seconds");
      // The first is free, and is not kept while the second is waited for.
      yield* start(ONE!, [CLAUDE]);
      there.going.delete(TWO!);
      yield* TestClock.adjust("5 minutes");
      expect(run.pollUnsafe()).toBeUndefined();
      expect(said.at(-1)).toContain(ONE);
      there.going.delete(ONE!);
      yield* TestClock.adjust("1 minute");
      expect(yield* Fiber.join(run)).toBe("ran");
    }),
  );

  it.effect("counts the time that a look takes, and starts nothing when that is over", () =>
    Effect.gen(function* () {
      const { home, said, waiting, start } = yield* world;
      yield* start(ONE!);
      for (const looks of ["59 minutes", "61 minutes", "2 hours"] as const) {
        const eye: CloudEye = {
          isOff: Effect.delay(Effect.succeed(true), looks),
          isOver: () => Effect.succeed(true),
        };
        let ran = false;
        const run = yield* Effect.forkChild(
          Effect.exit(
            usingHere(
              home,
              [CLAUDE],
              { ...waiting, eye },
              Effect.sync(() => (ran = true)),
            ),
          ),
        );
        yield* TestClock.adjust("60 minutes");
        expect(Exit.isSuccess(yield* Fiber.join(run))).toBe(looks === "59 minutes");
        expect(ran).toBe(looks === "59 minutes");
        if (looks === "59 minutes") yield* start(ONE!);
      }
      expect(said).toEqual(
        Array.from({ length: 3 }, () => "アカウントが空いているかを確かめています"),
      );
    }),
  );
});

describe("an account that is used on this Mac", () => {
  const child = (home: string) =>
    Effect.acquireRelease(
      Effect.promise(async () => {
        const proc: ChildProcess = spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `const { usingHere } = await import(${JSON.stringify(join(import.meta.dirname, "../../src/do/accounts.ts"))});
             const { Effect } = await import("effect");
             await Effect.runPromise(usingHere(${JSON.stringify(home)}, [${JSON.stringify(CLAUDE)}], { tell: () => Effect.void }, Effect.andThen(Effect.sync(() => console.log("on")), Effect.sleep("1 minute"))));`,
          ],
          { cwd: import.meta.dirname, stdio: ["ignore", "pipe", "inherit"] },
        );
        await new Promise((resolve) => proc.stdout!.once("data", resolve));
        return proc;
      }),
      (proc) => Effect.sync(() => proc.kill("SIGKILL")),
    );

  it.live("is not taken for the cloud machine, and is free again when that run was killed", () =>
    Effect.gen(function* () {
      const { home, said, there, eye, waiting, start } = yield* world;
      yield* start(ONE!);
      there.off = true;
      yield* letGoOfStopped(home, [ONE!], eye);
      const run = yield* child(home);
      // Runs on one side do not wait for each other.
      expect(yield* usingHere(home, [CLAUDE], waiting, Effect.succeed("ran"))).toBe("ran");
      const no = startingThere(
        home,
        TWO!,
        [CODEX, CLAUDE],
        { ...waiting, tell: () => Effect.void, minutes: 0.02 },
        Effect.void,
      );
      const why = yield* refusal(no);
      expect(why).toContain("この Mac の");
      expect(yield* heldThere(home, TWO!)).toEqual([]);
      const gone = new Promise((resolve) => run.once("close", resolve));
      run.kill("SIGKILL");
      yield* Effect.promise(() => gone);
      yield* start(TWO!);
      expect(said).toEqual([]);
    }),
  );

  it.live("is taken by a run from when a plan was first sent there, before one is started", () =>
    Effect.gen(function* () {
      const { home, waiting } = yield* world;
      yield* keepAccounts(home);
      yield* child(home);
      const start = startingThere(home, ONE!, [CLAUDE], { ...waiting, minutes: 0.02 }, Effect.void);
      expect(yield* refusal(start)).toContain("この Mac の");
    }),
  );

  it.effect("is seen also of a run that began before there were records", () =>
    Effect.gen(function* () {
      const { home, start } = yield* world;
      mkdirSync(join(home, "state/control"), { recursive: true });
      const db = new DatabaseSync(join(home, "state/control/factory.db"));
      db.exec("CREATE TABLE drive_leases (run_id TEXT, expires_at INTEGER)");
      const lease = (id: string, ms: number) =>
        db.prepare("INSERT INTO drive_leases VALUES (?, ?)").run(id, Date.now() + ms);
      lease(`run-${TWO}`, -1);
      yield* start(ONE!);
      // No plan is there to say what it uses, so it may be this.
      lease(`run-${TWO}`, 1_000_000);
      const again = yield* Effect.forkChild(refusal(start(ONE!)));
      yield* TestClock.adjust("61 minutes");
      expect(yield* Fiber.join(again)).toContain(TWO);
      db.close();
    }),
  );
});

it("counts the account of every vendor a role may fall back to, once", () => {
  const binding = (vendor: string, fallback?: RoleBinding, accountId = "default") =>
    ({
      vendor,
      accountId,
      ...(fallback === undefined ? {} : { fallback }),
    }) as RoleBinding;
  expect(
    accountsOf({ a: binding("anthropic", binding("openai")), b: binding("anthropic") }),
  ).toEqual([CLAUDE, CODEX]);
  // The login is that of the CLI, whatever the settings call it.
  expect(
    accountsOf({ a: binding("anthropic", undefined, "work"), b: binding("anthropic") }),
  ).toEqual([CLAUDE]);
  expect(accountsOf({})).toEqual([]);
});
