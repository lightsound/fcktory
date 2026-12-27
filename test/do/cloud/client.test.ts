import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import {
  answerOnCloud,
  cancelOnCloud,
  type Client,
  eyeOf,
  questionOnCloud,
  receiveFromCloud,
  startOnCloud,
  stateOnCloud,
} from "../../../src/do/cloud/client.ts";
import { heldThere } from "../../../src/do/accounts.ts";
import { orderDigest, type PlanOrder } from "../../../src/do/cloud/protocol.ts";

const order: PlanOrder = {
  version: 1,
  planId: "p-abc-012345",
  baseCommitSha: "a".repeat(40),
  request: { request: "r", flow: "checks" },
  settings: {},
};
const reply = JSON.stringify({
  state: {
    planId: order.planId,
    runId: `run-${order.planId}`,
    baseCommitSha: order.baseCommitSha,
    orderDigest: orderDigest(order),
    status: "planned",
    detail: "",
    summary: "",
    askBeforeStart: false,
    live: false,
    received: false,
  },
});

const PLAN = order.planId;
const CLAUDE = "anthropic";
const at = (more: object = {}, of: PlanOrder = order) =>
  JSON.stringify({
    state: { ...JSON.parse(reply).state, orderDigest: orderDigest(of), ...more },
  });
/** A Mac that sent the plan, and a machine that answers as told: with what `says` holds for the verb. */
const world = (of: PlanOrder = order) =>
  Effect.gen(function* () {
    const home = yield* Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(join(tmpdir(), "fck-client-"))),
      (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
    );
    const folder = join(home, "cloud", PLAN);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "order.json"), JSON.stringify(of));
    const said: Array<string> = [];
    const asked: Array<string> = [];
    const says: Record<string, string> = {};
    const power = { now: "RUNNING" as string | undefined };
    const client: Client = {
      home,
      say: (line) => Effect.sync(() => said.push(line)),
      machine: {
        up: () => Effect.sync(() => void asked.push("up")),
        power: Effect.sync(() => power.now),
        call: (args) =>
          Effect.sync(() => {
            asked.push(args[0]!);
            const its = says[args[0]!];
            return its === undefined ? { lost: "no answer" } : { reply: its };
          }),
        fetch: () => Effect.succeed(undefined),
        remove: Effect.void,
      },
    };
    const accepted = (text: string) =>
      writeFileSync(join(folder, "accepted.json"), JSON.stringify(JSON.parse(text).state));
    return { home, said, asked, says, power, client, accepted };
  });

/** A plan is made in minutes, as its tests are tried first. */
it.effect(
  "says each minute that the machine is still waited for, and no more once it answered",
  () =>
    Effect.gen(function* () {
      const { said, client: quick } = yield* world();
      const call = () => Effect.delay(Effect.succeed({ reply }), "150 seconds");
      const client: Client = { ...quick, machine: { ...quick.machine, call } };
      const asked = yield* Effect.forkChild(stateOnCloud(client, order.planId));
      yield* TestClock.adjust("59 seconds");
      expect(said).toEqual([]);
      yield* TestClock.adjust("91 seconds");
      expect((yield* Fiber.join(asked)).status).toBe("planned");
      yield* TestClock.adjust("5 minutes");
      expect(said).toEqual([
        "クラウドの機械の返事を待っています（1 分）",
        "クラウドの機械の返事を待っています（2 分）",
      ]);
    }),
);

describe("the accounts of a plan that goes there (docs/design/cloud-vm.md §3-6)", () => {
  const work: PlanOrder = { ...order, request: { request: "r", flow: "implement" } };
  const live = at({ status: "running", live: true, accounts: [CLAUDE] }, work);

  it.effect("are its own from before it is started until it stands still", () =>
    Effect.gen(function* () {
      const { home, asked, says, client, accepted } = yield* world(work);
      accepted(at({ accounts: [CLAUDE] }, work));
      says.start = live;
      yield* startOnCloud(client, PLAN, false);
      expect(asked).toEqual(["up", "start"]);
      expect(yield* heldThere(home, PLAN)).toEqual(["anthropic"]);
      says.state = at({ status: "waiting_human", accounts: [CLAUDE] }, work);
      expect(yield* receiveFromCloud(client, PLAN)).toHaveProperty("stands");
      expect(yield* heldThere(home, PLAN)).toEqual([]);
    }),
  );

  it.effect("stay its own when no answer came, and are asked for when they are not known", () =>
    Effect.gen(function* () {
      const { home, asked, says, client } = yield* world(work);
      says.state = at({ accounts: [CLAUDE] }, work);
      yield* Effect.flip(startOnCloud(client, PLAN, false));
      expect(asked.slice(0, 3)).toEqual(["up", "state", "up"]);
      expect(yield* heldThere(home, PLAN)).toEqual(["anthropic"]);
    }),
  );

  it.effect("have to be told, but for a plan of checks, which has none", () =>
    Effect.gen(function* () {
      const other = yield* world(work);
      other.accepted(at({}, work));
      other.says.start = live;
      const why = yield* Effect.flip(startOnCloud(other.client, PLAN, false));
      expect(why.userMessage).toContain("アカウント");
      expect(other.asked).toEqual([]);
      const checks = yield* world();
      checks.accepted(reply);
      checks.says.start = at({ live: true });
      yield* startOnCloud(checks.client, PLAN, false);
      expect(existsSync(join(checks.home, "cloud/accounts"))).toBe(false);
    }),
  );

  it.effect("are told of without starting the machine", () =>
    Effect.gen(function* () {
      const { asked, says, power, client } = yield* world(work);
      const eye = eyeOf(client);
      for (const [now, off] of [
        ["RUNNING", false],
        ["STOPPING", false],
        // It goes on where it was.
        ["SUSPENDED", false],
        ["TERMINATED", true],
        ["none", true],
      ] as const) {
        power.now = now;
        expect(yield* eye.isOff).toBe(off);
      }
      power.now = undefined;
      expect(yield* eye.isOff).toHaveProperty("unknown");
      expect(yield* eye.isOver(PLAN)).toEqual({ unknown: "no answer" });
      says.state = live;
      expect(yield* eye.isOver(PLAN)).toBe(false);
      says.state = at({}, work);
      expect(yield* eye.isOver(PLAN)).toBe(true);
      // Another plan's state is no answer.
      says.state = at({ planId: "p-abc-999999" }, work);
      expect(yield* eye.isOver(PLAN)).toHaveProperty("unknown");
      // Without a record of it, only that no service has its name says that it is over.
      for (const [more, over] of [
        [{ live: false }, true],
        [{ live: true }, false],
        [{}, { unknown: "機械が答えられません" }],
        [{ unknown: "p-abc-999999", live: false }, { unknown: "機械が答えられません" }],
      ] as const) {
        says.state = JSON.stringify({ unknown: PLAN, ...more });
        expect(yield* eye.isOver(PLAN)).toEqual(over);
      }
      says.state = JSON.stringify({ refused: "busy" });
      expect(yield* eye.isOver(PLAN)).toHaveProperty("unknown");
      expect(asked).not.toContain("up");
    }),
  );
});

describe("a plan that is cancelled there", () => {
  it.effect("when its report is here already tells how to end what was cut off", () =>
    Effect.gen(function* () {
      const { client, home, asked } = yield* world(order);
      const folder = join(home, "cloud", PLAN);
      writeFileSync(join(folder, "saved.json"), "{}");
      const said = () =>
        Effect.map(Effect.flip(cancelOnCloud(client, PLAN)), (error) => error.userMessage);
      expect(yield* said()).toContain(`cloud receive ${PLAN}`);
      writeFileSync(join(folder, "received.json"), "{}");
      expect(yield* said()).not.toContain("cloud receive");
      expect(asked).toEqual([]);
    }),
  );

  it.effect("is so still when it is asked again after its report was received", () =>
    Effect.gen(function* () {
      for (const [file, text] of [
        ["cancelled.json", "{}"],
        [
          `answer-${"0".repeat(16)}.json`,
          JSON.stringify({
            nth: 1,
            gate: "exit",
            port: "discard",
            treeSha: "b".repeat(40),
            touched: [],
          }),
        ],
      ] as const) {
        const { client, home, asked } = yield* world(order);
        const folder = join(home, "cloud", PLAN);
        const saved = { status: "failed", reportSha256: "x", result: { kind: "none" } };
        writeFileSync(join(folder, "saved.json"), JSON.stringify(saved));
        writeFileSync(join(folder, "report.md"), "r");
        writeFileSync(join(folder, "received.json"), "{}");
        writeFileSync(join(folder, file), text);
        expect(yield* cancelOnCloud(client, PLAN)).toMatchObject({
          isCancelled: true,
          isOld: true,
          came: { report: "r" },
        });
        expect(asked).toEqual([]);
      }
    }),
  );

  it.effect("is on record here as that before its report comes", () =>
    Effect.gen(function* () {
      const { client, home, says } = yield* world(order);
      const { state } = JSON.parse(at({ status: "failed" })) as { state: object };
      says.cancel = JSON.stringify({ state, cancelled: true, already: false });
      says.state = at({ status: "planned" });
      yield* cancelOnCloud(client, PLAN);
      expect(existsSync(join(home, "cloud", PLAN, "cancelled.json"))).toBe(true);
    }),
  );
});

describe("an answer to a question there", () => {
  const work: PlanOrder = { ...order, request: { request: "r", flow: "implement" } };
  const TREE = "b".repeat(40);
  const question = { gate: "g", ports: ["approve", "pushback"], treeSha: TREE, text: "?" };
  const waits = at({ status: "waiting_human", accounts: [CLAUDE] }, work);
  const asks = (more: object = {}) =>
    JSON.stringify({
      ...JSON.parse(waits),
      question: { ...question, touched: ["a"], more: false, ...more },
    });
  const approve = { port: "approve", tree: TREE.slice(0, 12) } as const;
  const discard = { ...approve, port: "pushback", comment: "x" } as const;
  const look = (client: Client) =>
    Effect.gen(function* () {
      const seen = (yield* questionOnCloud(client, JSON.parse(waits).state))!;
      yield* seen.shown;
      return seen.number;
    });
  const shownTo = () =>
    Effect.gen(function* () {
      const all = yield* world(work);
      all.accepted(waits);
      all.says.report = asks();
      all.says.state = waits;
      const folder = join(all.home, "cloud", PLAN);
      const answers = () =>
        readdirSync(folder)
          .filter((name) => /^answer.*json$/.test(name))
          .map((name) => JSON.parse(readFileSync(join(folder, name), "utf8")) as object);
      return { ...all, folder, answers };
    });

  it.effect("is only to what the owner was shown", () =>
    Effect.gen(function* () {
      const { client, asked, answers } = yield* shownTo();
      const { number, shown } = (yield* questionOnCloud(client, JSON.parse(waits).state))!;
      const refused = (more: object = {}) =>
        Effect.map(
          Effect.flip(answerOnCloud(client, PLAN, { ...approve, question: number, ...more })),
          (error) => error.userMessage,
        );
      expect(yield* refused()).toContain("見せていません");
      yield* shown;
      asked.length = 0;
      expect(yield* refused({ question: "../order" })).toContain("見せていません");
      expect(yield* refused({ tree: "c".repeat(12) })).toContain("--tree");
      expect(yield* refused({ tree: TREE.slice(0, 11) })).toContain("--tree");
      expect(yield* refused({ port: "discard" })).toContain("approve / pushback");
      expect(yield* refused({ port: "pushback" })).toContain("--comment");
      expect(asked).toEqual([]);
      expect(answers()).toEqual([]);
    }),
  );

  it.effect("is not an approval when there was more than could be shown", () =>
    Effect.gen(function* () {
      const { client, says, asked } = yield* shownTo();
      says.report = asks({ more: true });
      const question = yield* look(client);
      asked.length = 0;
      const why = yield* Effect.flip(answerOnCloud(client, PLAN, { ...approve, question }));
      expect(why.userMessage).toContain("承認はできません");
      expect(asked).toEqual([]);
    }),
  );

  it.effect("is on record before it goes, with the places shown, and is the only one", () =>
    Effect.gen(function* () {
      const { client, answers, home, says } = yield* shownTo();
      const question = yield* look(client);
      yield* Effect.flip(answerOnCloud(client, PLAN, { ...approve, question }));
      const first = { nth: 1, gate: "g", port: "approve", treeSha: TREE, touched: ["a"] };
      expect(answers()).toEqual([first]);
      expect(yield* heldThere(home, PLAN)).toEqual([CLAUDE]);
      const other = yield* Effect.flip(answerOnCloud(client, PLAN, { ...discard, question }));
      expect(other.userMessage).toContain("別の答え");
      says.answer = at({ status: "running", live: true }, work);
      yield* answerOnCloud(client, PLAN, { ...approve, question });
      expect(answers()).toEqual([first]);
    }),
  );

  it.effect("goes to the question that was on the screen, though the next has the same tree", () =>
    Effect.gen(function* () {
      const { client, says, asked, answers } = yield* shownTo();
      says.answer = at({ status: "running", live: true }, work);
      const question = yield* look(client);
      says.report = asks({ gate: "h" });
      // Whether another terminal showed the next one or not.
      for (const shows of [false, true]) {
        if (shows) yield* look(client);
        asked.length = 0;
        const came = yield* answerOnCloud(client, PLAN, { ...approve, question });
        expect(came?.instead.text).toContain("--question");
        expect(came?.instead.number).not.toBe(question);
        expect(asked).not.toContain("answer");
        expect(answers()).toEqual([]);
      }
      const next = yield* look(client);
      yield* answerOnCloud(client, PLAN, { ...discard, question: next });
      expect(answers()).toMatchObject([{ gate: "h" }]);
    }),
  );

  it.effect("is not sent again when the plan stands at the next question", () =>
    Effect.gen(function* () {
      const { client, says, asked, answers } = yield* shownTo();
      says.answer = at({ status: "running", live: true }, work);
      const question = yield* look(client);
      yield* answerOnCloud(client, PLAN, { ...approve, question });
      const kept = answers();
      // The same question still, or none: the answer may be lost on the way, and goes again.
      for (const state of [waits, at({ status: "running", live: true }, work)]) {
        says.state = state;
        asked.length = 0;
        expect(yield* answerOnCloud(client, PLAN, { ...approve, question })).toBeUndefined();
        expect(asked).toContain("answer");
      }
      says.state = waits;
      says.report = asks({ gate: "h" });
      // With the answer it had, or another one.
      for (const answer of [approve, discard]) {
        asked.length = 0;
        const came = yield* answerOnCloud(client, PLAN, { ...answer, question });
        expect(came?.instead.number).toMatch(/^[0-9a-f]{16}$/);
        expect(came?.instead.number).not.toBe(question);
        expect(asked).not.toContain("answer");
        expect(answers()).toEqual(kept);
      }
    }),
  );

  it.effect("is not sent when the plan asks nothing any more", () =>
    Effect.gen(function* () {
      const { client, says, asked } = yield* shownTo();
      const question = yield* look(client);
      says.state = at({ status: "running", live: true, detail: "実装" }, work);
      const why = yield* Effect.flip(answerOnCloud(client, PLAN, { ...approve, question }));
      expect(why.userMessage).toContain("待っていません（実装）");
      expect(asked).not.toContain("answer");
    }),
  );

  it.effect("is one of two terminals' at a time, and the other undoes nothing of it", () =>
    Effect.gen(function* () {
      const { client: quick, says, answers, folder } = yield* shownTo();
      const question = yield* look(quick);
      // The accounts have to be asked for, too, which takes its time.
      rmSync(join(folder, "accepted.json"));
      const [began, both] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      let [looks, taken] = [0, ""];
      const answer = (input?: () => Readable) =>
        Effect.promise(async () => {
          const { port } = JSON.parse(await text(input!())) as { port: string };
          if (taken === "") taken = port;
          return taken === port
            ? { reply: at({ status: "running", live: true }, work) }
            : { reply: '{"notTaken":"another"}' };
        });
      const client: Client = {
        ...quick,
        machine: {
          ...quick.machine,
          call: (args, input) => {
            if (args[0] === "answer") return answer(input);
            if (args[0] !== "state") return quick.machine.call(args);
            looks += 1;
            return Effect.andThen(
              looks === 1
                ? Effect.andThen(Deferred.succeed(began, undefined), Deferred.await(both))
                : Deferred.succeed(both, undefined),
              Effect.succeed({ reply: says.state! }),
            );
          },
        },
      };
      const first = yield* Effect.forkChild(answerOnCloud(client, PLAN, { ...approve, question }));
      yield* Deferred.await(began);
      const other = yield* Effect.forkChild(
        Effect.flip(answerOnCloud(client, PLAN, { ...discard, question })).pipe(
          Effect.ensuring(Deferred.succeed(both, undefined)),
        ),
      );
      yield* Fiber.join(first);
      const why = yield* Fiber.join(other);
      expect(taken).toBe("approve");
      expect(answers()).toMatchObject([{ port: "approve" }]);
      expect(why.userMessage).toContain("別の端末");
    }),
  );

  it.effect("is not in the way when the terminal that gave it was killed", () =>
    Effect.gen(function* () {
      const { client, says, folder } = yield* shownTo();
      const question = yield* look(client);
      says.answer = at({ status: "running", live: true }, work);
      const holder = spawn(
        process.execPath,
        [
          "-e",
          'const { DatabaseSync } = require("node:sqlite"); globalThis.db = new DatabaseSync(process.argv[1]); db.exec("BEGIN EXCLUSIVE"); console.log("on"); setInterval(() => {}, 1000)',
          join(folder, ".answer.lock"),
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      yield* Effect.promise(() => once(holder.stdout, "data"));
      const why = yield* Effect.flip(answerOnCloud(client, PLAN, { ...approve, question }));
      expect(why.userMessage).toContain("別の端末");
      holder.kill("SIGKILL");
      yield* Effect.promise(() => once(holder, "close"));
      yield* answerOnCloud(client, PLAN, { ...approve, question });
    }),
  );

  it.effect("may be another one when the machine did not take it", () =>
    Effect.gen(function* () {
      const { client, answers, says } = yield* shownTo();
      const question = yield* look(client);
      says.answer = JSON.stringify({ notTaken: "no\u001b" });
      const why = yield* Effect.flip(answerOnCloud(client, PLAN, { ...approve, question }));
      expect(why.userMessage).toBe("no\\u001b");
      expect(answers()).toEqual([]);
    }),
  );

  it.effect("cannot be given to an older fcktory, which does not tell what it asks", () =>
    Effect.gen(function* () {
      const { client, says } = yield* world(work);
      says.report = waits;
      expect(yield* questionOnCloud(client, JSON.parse(waits).state)).toBeUndefined();
    }),
  );
});
