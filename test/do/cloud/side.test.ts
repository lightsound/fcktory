import { execFileSync } from "node:child_process";
import {
  chmodSync,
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
import { expect, it as base } from "vitest";
import type { PlanOrder } from "../../../src/do/cloud/protocol.ts";
import { cloudLeft, cloudPlan, cloudReceived, cloudState } from "../../../src/do/cloud/side.ts";
import { refuse } from "../../../src/spec/spec-parts.ts";
import { onPrepared } from "../../support/cloud/prepared.ts";

/** The machine's side when it fails at one point of making a plan. */

const ROOT = join(import.meta.dirname, "../../..");
const PLAN = "p-abc-012345";

const it = base.extend<{ world: ReturnType<typeof makeWorld> }>({
  // eslint-disable-next-line no-empty-pattern
  world: async ({}, use) => {
    const world = makeWorld();
    await use(world);
    rmSync(world.dir, { recursive: true, force: true });
  },
});

const makeWorld = () => {
  const dir = realpathSync(mkdtempSync("/tmp/fcks-"));
  const side = { home: join(dir, "home"), root: join(dir, "cloud") };
  const repo = join(dir, "repo");
  mkdirSync(repo);
  mkdirSync(side.home);
  // On Linux the boxes are another user's, who has to get to their work trees in there.
  for (const passed of [dir, side.home]) chmodSync(passed, 0o711);
  const git = (args: ReadonlyArray<string>, input?: Buffer) =>
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      input: input ?? "",
    });
  git(["init", "-q"]);
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(["add", "."]);
  git(["commit", "-qm", "a"]);
  const sha = git(["rev-parse", "HEAD"]).toString().trim();
  const pack = git(["pack-objects", "--stdout", "-q"], git(["rev-list", "--objects", sha]));
  const order: PlanOrder = {
    version: 1,
    planId: PLAN,
    baseCommitSha: sha,
    request: { request: "r", flow: "checks" },
    settings: { tests: [{ id: "t", command: ["node", "-e", "0"] }] },
  };
  type Make = NonNullable<Parameters<typeof cloudPlan>[4]>;
  /** `do plan` itself, as the machine runs it. */
  const real: Make = ({ planId, repo, request }) =>
    Effect.sync(() =>
      execFileSync(
        process.execPath,
        [
          join(ROOT, "bin/fcktory.ts"),
          "do",
          "plan",
          "--json",
          "--plan-id",
          planId,
          "--repo",
          repo,
          "--request",
          request,
        ],
        { env: { ...process.env, FCKTORY_HOME: side.home }, stdio: "ignore" },
      ),
    );
  const plan = (make: Make, request: object = {}) =>
    Effect.runPromise(
      cloudPlan(
        side,
        PLAN,
        false,
        Readable.from([
          Buffer.concat([
            Buffer.from(
              `${JSON.stringify({ ...order, request: { ...(order.request as object), ...request } })}\n`,
            ),
            pack,
          ]),
        ]),
        make,
      ).pipe(Effect.catch((error) => Effect.succeed({ failed: String(error.userMessage) }))),
    );
  return {
    dir,
    side,
    plan,
    real,
    saved: join(side.home, "plans", PLAN, "plan.json"),
    order: join(side.root, PLAN, "order.json"),
  };
};

const fails = Effect.fail(refuse("cut off"));
const writes = (file: string, text: string) =>
  Effect.sync(() => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  });

onPrepared("a plan on the machine's side", { timeout: 120_000 }, () => {
  it("is there once it was saved, whatever fails after that", async ({ world }) => {
    const reply = await world.plan((at) => Effect.andThen(world.real(at), fails));
    expect(reply).toMatchObject({ state: { planId: PLAN, status: "planned" } });
    expect(await world.plan(world.real)).toEqual(reply);
  });

  it("is made anew when it was cut short and never begun", async ({ world }) => {
    // All that a plan leaves is there, but for the end of its file.
    expect(
      await world.plan((at) => Effect.andThen(world.real(at), writes(world.saved, "{"))),
    ).toHaveProperty("failed");
    expect([existsSync(world.order), existsSync(world.saved)]).toEqual([true, true]);
    expect(await world.plan(world.real, { request: "another" })).toHaveProperty("failed");
    expect(await world.plan(world.real)).toMatchObject({ state: { status: "planned" } });
  });

  it.for(["confirmed", "run-1.out", "place"])(
    "is kept as it is when it was cut short and there is a %s",
    async (sign, { world }) => {
      await world.plan(() => writes(world.saved, "{"));
      writeFileSync(join(dirname(world.order), sign), "");
      const reply = await world.plan(world.real);
      expect(reply).toMatchObject({ failed: expect.stringContaining("始めた跡") });
      expect(readFileSync(world.saved, "utf8")).toBe("{");
    },
  );

  it("is kept as it is when it cannot be read, or its run is on record", async ({ world }) => {
    await world.plan(world.real);
    const text = readFileSync(world.saved, "utf8");
    chmodSync(world.saved, 0o000);
    expect(await world.plan(world.real)).toHaveProperty("failed");
    chmodSync(world.saved, 0o600);
    expect(readFileSync(world.saved, "utf8")).toBe(text);
    writeFileSync(world.saved, "{");
    // Records that cannot be read may have its run.
    writeFileSync(join(world.side.home, "state/control/factory.db"), "x");
    expect(await world.plan(world.real)).toHaveProperty("failed");
    expect(readFileSync(world.saved, "utf8")).toBe("{");
  });

  it("is received for good by the report that was received", async ({ world }) => {
    await world.plan(world.real);
    const digest = "a".repeat(64);
    writeFileSync(
      join(dirname(world.order), "received.json"),
      JSON.stringify({ reportSha256: digest }),
    );
    const received = (sha: string) =>
      Effect.runPromise(cloudReceived(world.side, PLAN, false, sha));
    expect(await received(digest)).toMatchObject({ state: { received: true } });
    expect(await received("b".repeat(64))).toHaveProperty("failed");
  });

  it("is made anew when it was not saved, or nothing says what it was for", async ({ world }) => {
    const tmp = join(dirname(world.saved), ".plan.x.tmp");
    const unsaved: typeof world.real = (at) =>
      Effect.andThen(
        world.real(at),
        Effect.andThen(
          writes(tmp, "{"),
          Effect.andThen(
            Effect.sync(() => rmSync(world.saved)),
            fails,
          ),
        ),
      );
    expect(await world.plan(unsaved)).toEqual({ notMade: "cut off" });
    expect([existsSync(dirname(world.order)), existsSync(dirname(world.saved))]).toEqual([
      false,
      false,
    ]);
    await Effect.runPromise(writes(world.saved, "{}"));
    expect(await Effect.runPromise(cloudLeft(world.side))).toMatchObject({
      left: [{ planId: PLAN }],
    });
    expect(await world.plan(world.real)).toMatchObject({ state: { status: "planned" } });
    expect(await Effect.runPromise(cloudState(world.side, PLAN, false))).toHaveProperty("state");
  });

  it("is told of as left without the bundle of what it made", async ({ world }) => {
    await world.plan(world.real);
    writeFileSync(join(world.side.home, "plans", PLAN, "report.md"), "r");
    const before = readdirSync(dirname(world.order)).toSorted();
    expect(await Effect.runPromise(cloudLeft(world.side))).toEqual({
      left: [{ planId: PLAN, status: "planned" }],
    });
    // Not even what the state of a plan is told from has to be there.
    writeFileSync(world.order, "{");
    expect(await Effect.runPromise(cloudLeft(world.side))).toEqual({
      left: [{ planId: PLAN, status: "planned" }],
    });
    expect(readdirSync(dirname(world.order)).toSorted()).toEqual(before);
  });

  it("is waited for while the service that just began makes its records", async ({ world }) => {
    await world.plan(world.real);
    const db = join(world.side.home, "state/control/factory.db");
    writeFileSync(db, "");
    setTimeout(() => rmSync(db), 700);
    expect(await Effect.runPromise(cloudState(world.side, PLAN, true))).toMatchObject({
      state: { planId: PLAN, live: true },
    });
  });
});
