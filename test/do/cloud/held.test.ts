import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { expect, test as base } from "vitest";
import { orderDigest, type PlanOrder } from "../../../src/do/cloud/protocol.ts";
import { readDoPlan } from "../../../src/do/plan-store.ts";
import { validateDoSpec } from "../../../src/do/spec.ts";
import { startRun } from "../../../src/engine/start.ts";
import { append, bellsLayer } from "../../../src/store/events.ts";
import { layer as storeLayer } from "../../../src/store/sql.ts";
import { onPrepared } from "../../support/cloud/prepared.ts";
import { cloudWorld } from "../../support/cloud/world.ts";
import { ENV } from "../../support/hand-log.ts";

/** What the owner sees of a plan on the cloud machine that ran out of quota. */

const test = base.extend<{ world: ReturnType<typeof cloudWorld> }>({
  // eslint-disable-next-line no-empty-pattern
  world: async ({}, use) => {
    const world = cloudWorld();
    await use(world);
    await world.remove();
  },
});

const RESUME_AT = "2030-01-02T16:06:40.000Z";
/** The minute that the machine writes, and one more: no sooner than the time itself. */
const FROM = "2030-01-02T16:07:00.000Z";
const HERE = "回復予定 2030-01-03 01:06 +09:00";

/** A plan whose run is held on the machine, by a record that is put there, with what it said. */
const held = async (world: ReturnType<typeof cloudWorld>, said: string) => {
  await world.tests([{ id: "quick", command: ["node", "-e", "0"] }]);
  const made = await world.cloud("plan", "--json", "--request", world.request());
  const { planId } = JSON.parse(made.out) as { planId: string };
  const home = world.at("m/home");
  const part = { nodeId: "impl", scope: [], vendor: "anthropic", model: "m" } as const;
  await Effect.runPromise(
    Effect.gen(function* () {
      const plan = yield* readDoPlan(home, planId);
      const spec = yield* validateDoSpec(plan.spec);
      yield* startRun({
        ...spec,
        runId: plan.runId,
        mode: "live",
        env: { ...ENV, baseTreeSha: plan.baseTreeSha },
      });
      yield* append(plan.runId, [
        {
          type: "run.held",
          scope: [],
          data: {
            mode: "suspended",
            parts: [
              {
                ...part,
                why: "quota_exhausted",
                resumeAt: Date.parse(RESUME_AT),
              },
            ],
          },
        },
      ]);
    }).pipe(
      Effect.provide(Layer.merge(storeLayer(`${home}/state/control/factory.db`), bellsLayer)),
    ),
  );
  world.set(`m/cloud/${planId}/run-1.out`, said);
  return planId;
};

const EVENTS = `{"event":"run.resuming"}\n{"event":"run.held","text":"再開する: fcktory do resume p"}\n`;

onPrepared("a plan that is held on the machine", { timeout: 120_000 }, () => {
  test("is told when it goes on by the clock here, and with what", async ({ world }) => {
    const planId = await held(world, EVENTS);
    const go = `fcktory do cloud start ${planId}`;
    for (const verb of ["status", "receive"]) {
      const { code, out } = await world.cloud(verb, planId);
      expect(code).toBe(verb === "status" ? 0 : 75);
      expect(out).toContain(HERE);
      expect(out).toContain(go);
      expect(out).not.toMatch(/[{}]|\+00:00|do resume/);
    }
    const { code, out } = await world.cloud("receive", planId, "--json");
    expect(code).toBe(75);
    const json = JSON.parse(out) as Record<string, unknown>;
    expect(json).toMatchObject({ status: "suspended", resumeAt: FROM, nextCommand: go });
    expect(json.detail).toContain(HERE);
    expect(json).not.toHaveProperty("said");
  });
});

const PLAN = "p-abc-012345";
const GO = `fcktory do cloud start ${PLAN}`;
const HELD = "anthropic/m 利用枠切れ（回復予定 2030-01-02 16:06 +00:00）";

/** What `status` shows of a plan that the machine answers with; the machine is this one reply. */
const shown = (state: object, ...args: ReadonlyArray<string>): string => {
  const dir = mkdtempSync(join(tmpdir(), "fckh-"));
  try {
    const order: PlanOrder = {
      version: 1,
      planId: PLAN,
      baseCommitSha: "a".repeat(40),
      request: { request: "r", flow: "checks" },
      settings: {},
    };
    mkdirSync(join(dir, "cloud", PLAN), { recursive: true });
    writeFileSync(join(dir, "cloud", PLAN, "order.json"), JSON.stringify(order));
    const reply = {
      planId: PLAN,
      runId: `run-${PLAN}`,
      baseCommitSha: order.baseCommitSha,
      orderDigest: orderDigest(order),
      status: "suspended",
      detail: HELD,
      summary: "",
      askBeforeStart: false,
      live: false,
      received: false,
      ...state,
    };
    writeFileSync(join(dir, "reply"), `${JSON.stringify({ state: reply })}\n`);
    writeFileSync(join(dir, "tool"), `#!/bin/sh\n[ "$1" = up ] || cat '${dir}/reply'\n`, {
      mode: 0o700,
    });
    const bin = join(import.meta.dirname, "../../../bin/fcktory.ts");
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [bin, "do", "cloud", "status", PLAN, ...args],
      {
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          FCKTORY_HOME: dir,
          FCKTORY_CLOUD_TOOL: join(dir, "tool"),
          TZ: "Asia/Tokyo",
        },
        encoding: "utf8",
      },
    );
    expect(stderr).toBe("");
    expect(status).toBe(0);
    return stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const json = (state: object) => JSON.parse(shown(state, "--json")) as Record<string, unknown>;

test("goes on when the first of its quotas is there, by what is written of them", () => {
  const two = `x/y 利用枠切れ（回復予定 2030-01-02 18:00 +00:00） / ${HELD}`;
  expect(json({ detail: two })).toMatchObject({ resumeAt: FROM, nextCommand: GO });
  // While its service waits, too; then there is nothing to go on with.
  const waiting = json({
    status: "running",
    live: true,
    detail: "利用枠の回復を待機中（回復予定 2030-01-02 16:06 +00:00）",
  });
  expect(waiting).toMatchObject({ resumeAt: FROM, detail: `利用枠の回復を待機中（${HERE}）` });
  expect(waiting).not.toHaveProperty("nextCommand");
});

test("has no time when there is none that can be read", () => {
  for (const time of ["回復時刻は不明", "回復予定 2030-99-99 99:99 +00:00"]) {
    const held = json({ detail: `anthropic/m 利用枠切れ（${time}）` });
    expect(held).toMatchObject({ detail: `anthropic/m 利用枠切れ（${time}）`, nextCommand: GO });
    expect(held).not.toHaveProperty("resumeAt");
  }
});

test("a time in what is not of a quota stays as it is", () => {
  const detail = "手順「回復予定 2030-01-02 16:06 +00:00」が失敗";
  const other = json({ status: "running", detail });
  expect(other.detail).toBe(detail);
  expect(other).not.toHaveProperty("resumeAt");
});

test("names the commands that go here, not those of the machine", () => {
  const theirs = `まず \`fcktory do status ${PLAN}\` で確かめ、\`fcktory do resume ${PLAN}\` を実行。別の計画: fcktory do resume p-abc-012346`;
  const ours = `まず \`fcktory do cloud status ${PLAN}\` で確かめ、\`${GO}\` を実行。別の計画: fcktory do resume p-abc-012346`;
  expect(json({ said: theirs }).said).toBe(ours);
  expect(json({ status: "running", detail: theirs, said: theirs })).toMatchObject({
    detail: ours,
    said: ours,
  });
});

test("names them too where its lease ran out for good, or another took it on", () => {
  // As lease-resume.test.ts has them.
  for (const [theirs, ours] of [
    [
      `空いてから \`fcktory do resume ${PLAN}\` を実行してください。`,
      `空いてから \`${GO}\` を実行してください。`,
    ],
    [
      `\`fcktory do status ${PLAN}\` で確かめ、止まっていれば \`fcktory do resume ${PLAN}\` を実行してください`,
      `\`fcktory do cloud status ${PLAN}\` で確かめ、止まっていれば \`${GO}\` を実行してください`,
    ],
  ] as const)
    expect(json({ status: "running", detail: "", said: theirs }).said).toBe(ours);
});

test("keeps why it did not go on, and drops only what is known to be an event", () => {
  const why = '依存の設定を読めません {"a":1,"b":2}';
  const event = '{"event":"run.held","runId":"r","mode":"suspended","parts":[{"nodeId":"impl"}]}';
  const said = `${why}\n${event}\n{"other":1}\n{fixture}`;
  expect(json({ said }).said).toBe(`${why}\n{"other":1}\n{fixture}`);
  // Only the end of it is sent: the first line may be the rest of an event.
  const full = (first: string) => `${first}\n${"e".repeat(4_000 - first.length - 1)}`;
  for (const cut of [
    'held","runId":"r","parts":[{"nodeId":"impl"}]}',
    'l","scope":[],"model":"m"}]}',
  ])
    expect(json({ said: full(cut) }).said).toMatch(/^e+$/);
  expect(json({ said: full("設定を読めません {fixture}") }).said).toContain("{fixture}");
});
