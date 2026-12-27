import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import fc from "fast-check";
import { doctor } from "../../src/ir/doctor.ts";
import { council } from "../../src/ir/council.ts";
import { compileGraph, loop, seq, step } from "../../src/ir/dsl.ts";
import type { VerdictsV1 } from "../../src/ir/verify.ts";
import { verify } from "../../src/ir/verify.ts";
import type { DurableEvent } from "../../src/schema/types.ts";
import { findingsLines, toldAt } from "../../src/surface/findings.ts";
import {
  aiStep,
  CAST,
  councilWorld,
  type End,
  eventsOf,
  gate,
  idsOf,
  place,
  says,
  two,
} from "../support/council-world.ts";
import { STRICT_OBJ as S } from "../support/sim-plans.ts";
import { bind } from "../support/quota-world.ts";

/* The AIs that look again at findings before a human does (docs/design/m4-council-replay.md §3). */

const both = verify({ id: "v", roles: [{ role: "@va" }, { role: "@vb" }], timeoutMs: 60_000 });
const strong = verify({
  id: "v",
  roles: [
    { role: "@va", escalateTo: "@sa" },
    { role: "@vb", escalateTo: "@sb" },
  ],
  timeoutMs: 60_000,
});
const flow = seq(aiStep("m"), two("c"), both, gate);
const none = says([]);
const answers = (
  verdicts: Readonly<Record<string, VerdictsV1["verdicts"][number]["answer"]>>,
): VerdictsV1 => ({
  verdicts: Object.entries(verdicts).map(([id, answer]) => ({
    id,
    answer,
    reason: `why ${answer}`,
  })),
});
type World = Awaited<ReturnType<typeof councilWorld>>;
const askedOf = ({ stage }: World, name: string) =>
  stage.asked.get(name)?.input.toVerify?.map(({ id }) => id);
/** Of those that ran, in their order. */
const ran = (log: ReadonlyArray<DurableEvent>) =>
  eventsOf(log, "node.started").flatMap((e) =>
    e.nodeId!.startsWith("v") && e.execId !== undefined ? [e.nodeId] : [],
  );
const textOf = (log: ReadonlyArray<DurableEvent>) => {
  const { gateId, findings } = eventsOf(log, "gate.opened")[0]!.data;
  return findingsLines(findings!, toldAt(log, gateId), "all").join("\n");
};
const A = "r:x2:c_a";
const B = "r:x2.2:c_b";

describe("what is looked at again before a Gate", () => {
  it("starts no AI where there is nothing to, and still comes to the Gate", async () => {
    const { log } = await councilWorld(flow, [
      ["m"],
      ["c_a", "approved", says([place(1)], "minor")],
      ["c_b", "approved", none],
    ]);
    expect(ran(log)).toEqual([]);
    expect(eventsOf(log, "gate.opened")).toHaveLength(1);
    for (const type of ["node.queued", "node.started"] as const)
      expect(eventsOf(log, type).filter((e) => e.nodeId === "v_1")).toMatchObject([
        { data: { station: "council_room" } },
      ]);
    expect(eventsOf(log, "usage.reported").map((e) => e.nodeId)).not.toContain("v_1");
    expect(textOf(log)).not.toMatch(/確かめ: |「確かめ」/);
  });

  it("starts none in a run that recorded no review settings", async () => {
    const { log } = await councilWorld(
      flow,
      [["m"], ["c_a", "approved", says([place(1)])], ["c_b", "approved", none]],
      { review: undefined },
    );
    expect(ran(log)).toEqual([]);
    expect(eventsOf(log, "gate.opened")).toHaveLength(1);
  });

  it("is never asked of the company that found it", async () => {
    const world = await councilWorld(flow, [
      ["m"],
      ["c_a", "approved", says([place(1)])],
      ["c_b", "approved", says([place(5)])],
      ["v_1", "checked", answers({ [`${B}#0`]: "confirmed" })],
      ["v_2", "checked", answers({ [`${A}#0`]: "refuted" })],
    ]);
    expect(idsOf(world.log, "c_a")).toEqual([A]);
    expect(askedOf(world, "v_1")).toEqual([`${B}#0`]);
    expect(askedOf(world, "v_2")).toEqual([`${A}#0`]);
    const text = textOf(world.log);
    expect(text).toContain(
      'Anthropic の AI v_1 は「問題を確認できた」と答えました: "why confirmed"',
    );
    expect(text).toContain('OpenAI の AI v_2 は「問題ではない」と答えました: "why refuted"');
  });

  it("works with one company alone, and says what nobody could look at", async () => {
    const one = verify({ id: "v", roles: [{ role: "@va" }], timeoutMs: 60_000 });
    const world = await councilWorld(seq(aiStep("m"), two("c"), one, gate), [
      ["m"],
      ["c_a", "approved", says([place(1)])],
      ["c_b", "approved", says([place(5)])],
      ["v_1", "checked", answers({ [`${B}#0`]: "unclear" })],
    ]);
    expect(askedOf(world, "v_1")).toEqual([`${B}#0`]);
    const text = textOf(world.log);
    expect(text).toContain("「分からない」と答えました");
    expect(text).toContain("確かめていません。挙げた会社とは別の AI が、確かめる係にいません");
  });

  it("is told the words of the finding and of who cleared it, and no review whole", async () => {
    const world = await councilWorld(flow, [
      ["m"],
      ["c_a", "approved", says([place(3)], "minor")],
      ["c_b", "approved", says([], "major", [place(3)])],
    ]);
    const { input } = world.stage.asked.get("v_2")!;
    expect(input.toVerify).toEqual([
      {
        id: `${A}#0`,
        severity: "minor",
        ...place(3),
        said: [{ claim: "it breaks", evidence: "e" }],
        cleared: [{ lines: place(3).lines, reason: "r" }],
      },
    ]);
    expect(input.ports.map((p) => p.nodeId)).toEqual(["m"]);
    expect(input).not.toHaveProperty("findings");
  });

  it("is told what one that found it cleared there too", async () => {
    const world = await councilWorld(
      seq(
        aiStep("m"),
        two("c"),
        verify({ id: "v", roles: [{ role: "@vc" }], timeoutMs: 60_000 }),
        gate,
      ),
      [
        ["m"],
        ["c_a", "approved", says([place(3)])],
        ["c_b", "approved", says([place(3)], "major", [place(3)])],
      ],
    );
    const [asked] = world.stage.asked.get("v_1")!.input.toVerify!;
    expect(asked!.said).toHaveLength(2);
    expect(asked!.cleared).toEqual([{ lines: place(3).lines, reason: "r" }]);
  });

  it("is not told what the one that found it cleared elsewhere", async () => {
    const world = await councilWorld(flow, [
      ["m"],
      ["c_a", "approved", says([place(3)], "major", [place(9)])],
      ["c_b", "approved", says([], "major", [place(7)])],
    ]);
    const [asked] = world.stage.asked.get("v_2")!.input.toVerify!;
    expect(asked!.cleared).toEqual([{ lines: place(7).lines, reason: "r" }]);
  });

  it("leaves out a light one of one company, though another cleared far around it", async () => {
    const far = place(1, { lines: { from: 1, to: 9, quote: "line 9;" } });
    const { log } = await councilWorld(flow, [
      ["m"],
      ["c_a", "approved", says([place(3)], "minor")],
      ["c_b", "approved", says([], "major", [far])],
    ]);
    expect(eventsOf(log, "findings.reconciled")[0]!.data.solo).toHaveLength(1);
    expect(ran(log)).toEqual([]);
  });

  it("takes in what two agree on where a third cleared those lines or the file", async () => {
    const three = council({
      id: "c",
      reviewers: { a: { role: "@a" }, b: { role: "@b" }, c: { role: "@c" } },
      timeoutMs: 60_000,
    });
    const last = verify({ id: "v", roles: [{ role: "@vc" }], timeoutMs: 60_000 });
    const wide = (from: number, to: number) => place(1, { lines: { from, to, quote: "line 9;" } });
    for (const [cleared, isAsked] of [
      [wide(1, 9), true],
      [wide(3, 4), true],
      [wide(1, 3), true],
      [place(1, { lines: null }), true],
      [wide(4, 9), false],
      [wide(1, 2), false],
      [{ ...wide(1, 9), category: "security" }, false],
      [{ ...wide(1, 9), path: "b.ts" }, false],
    ] as const) {
      const world = await councilWorld(seq(aiStep("m"), three, last, gate), [
        ["m"],
        ["c_a", "approved", says([place(3)])],
        ["c_b", "approved", says([place(3)])],
        ["c_c", "approved", says([], "major", [cleared])],
      ]);
      expect(eventsOf(world.log, "findings.reconciled")[0]!.data.agreed).toHaveLength(1);
      const { agreed } = eventsOf(world.log, "findings.reconciled")[0]!.data;
      expect(askedOf(world, "v_1")).toEqual(isAsked ? agreed : undefined);
    }
    // A third that cleared the end of what one of them found, where the other did not look.
    const long = { ...place(3), lines: { from: 3, to: 5, quote: "line 3;\nline 4;\nline 5;" } };
    for (const [cleared, isAsked] of [
      [wide(5, 5), true],
      [wide(6, 6), false],
    ] as const) {
      const world = await councilWorld(seq(aiStep("m"), three, last, gate), [
        ["m"],
        ["c_a", "approved", says([place(3)])],
        ["c_b", "approved", says([long])],
        ["c_c", "approved", says([], "major", [cleared])],
      ]);
      const { agreed } = eventsOf(world.log, "findings.reconciled")[0]!.data;
      expect(agreed).toHaveLength(1);
      expect(askedOf(world, "v_1")).toEqual(isAsked ? agreed : undefined);
    }
    // One of those that found it is no third.
    const { log } = await councilWorld(seq(aiStep("m"), three, last, gate), [
      ["m"],
      ["c_a", "approved", says([place(3)])],
      ["c_b", "approved", says([place(3)], "major", [wide(1, 9)])],
      ["c_c", "approved", none],
    ]);
    expect(eventsOf(log, "findings.reconciled")[0]!.data.agreed).toHaveLength(1);
    expect(ran(log)).toEqual([]);
  });
});

describe("the stronger one", () => {
  it.each(["refuted", "unclear"] as const)("is asked of a blocker that was %s", async (said) => {
    const world = await councilWorld(seq(aiStep("m"), two("c"), strong, gate), [
      ["m"],
      ["c_a", "rejected", none],
      ["c_b", "approved", none],
    ]);
    expect(ran(world.log)).toEqual([]);
    const blocked = await councilWorld(seq(aiStep("m"), two("c"), strong, gate), [
      ["m"],
      ["c_a", "approved", says([place(1), place(5)], "blocker")],
      ["c_b", "approved", none],
      ["v_2", "checked", answers({ [`${A}#0`]: said, [`${A}#1`]: "confirmed" })],
      ["v_2_strong", "rechecked", answers({ [`${A}#0`]: "confirmed" })],
    ]);
    expect(ran(blocked.log)).toEqual(["v_2", "v_2_strong"]);
    expect(askedOf(blocked, "v_2_strong")).toEqual([`${A}#0`]);
    expect(textOf(blocked.log)).toContain(
      "強いモデルの OpenAI の AI v_2_strong は「問題を確認できた」と答えました",
    );
    expect(textOf(blocked.log)).not.toContain("確かめられませんでした");
  });

  it("is not asked of what is no blocker, or of what nobody answered", async () => {
    const run = (severity: "major" | "blocker", end: End) =>
      councilWorld(seq(aiStep("m"), two("c"), strong, gate), [
        ["m"],
        ["c_a", "approved", says([place(1)], severity)],
        ["c_b", "approved", none],
        end,
      ]);
    const major = await run("major", ["v_2", "checked", answers({ [`${A}#0`]: "refuted" })]);
    expect(ran(major.log)).toEqual(["v_2"]);
    const lost = await run("blocker", { fail: "v_2" });
    expect(ran(lost.log)).toEqual(["v_2"]);
    expect(eventsOf(lost.log, "gate.opened")).toHaveLength(1);
    expect(textOf(lost.log)).toContain("確かめられませんでした（時間切れ）");
  });

  it("is not missed where the settings have none", async () => {
    const { log } = await councilWorld(flow, [
      ["m"],
      ["c_a", "approved", says([place(1)], "blocker")],
      ["c_b", "approved", none],
      ["v_2", "checked", answers({ [`${A}#0`]: "refuted" })],
    ]);
    expect(textOf(log)).toContain("「問題ではない」と答えました");
    expect(textOf(log)).not.toContain("強いモデル");
    expect(textOf(log)).not.toContain("確かめさせていません");
    expect(textOf(log)).toContain("「確かめ」は、挙げた会社とは別の AI の意見で");
    const bare = await councilWorld(seq(aiStep("m"), two("c"), gate), [
      ["m"],
      ["c_a", "approved", says([place(1)])],
      ["c_b", "approved", none],
    ]);
    expect(textOf(bare.log)).toContain("別の AI には確かめさせていません");
  });

  it("is told apart from the first ones: why one gave no answer is not why the other did not", async () => {
    const three = verify({
      id: "v",
      roles: [{ role: "@vb", escalateTo: "@sb" }, { role: "@vc" }],
      timeoutMs: 60_000,
    });
    const { log } = await councilWorld(seq(aiStep("m"), two("c"), three, gate), [
      ["m"],
      ["c_a", "approved", says([place(1)], "blocker")],
      ["c_b", "approved", none],
      { fail: "v_1" },
      ["v_2", "checked", answers({ [`${A}#0`]: "refuted" })],
      ["v_1_strong", "rechecked", answers({})],
    ]);
    expect(textOf(log)).toContain(
      "強いモデルでは確かめられませんでした（この指摘への答えがありませんでした）",
    );
  });

  it("is not heard on what it was not asked", async () => {
    const { log } = await councilWorld(seq(aiStep("m"), two("c"), strong, gate), [
      ["m"],
      ["c_a", "approved", says([place(1), place(5)], "blocker")],
      ["c_b", "approved", none],
      ["v_2", "checked", answers({ [`${A}#0`]: "refuted", [`${A}#1`]: "confirmed" })],
      ["v_2_strong", "rechecked", answers({ [`${A}#0`]: "confirmed", [`${A}#1`]: "refuted" })],
    ]);
    expect(textOf(log).match(/強いモデルの/g)).toHaveLength(1);
    expect(textOf(log).match(/「問題ではない」と/g)).toHaveLength(1);
  });

  it("is said to be lost, beside what the first one said", async () => {
    const { log } = await councilWorld(seq(aiStep("m"), two("c"), strong, gate), [
      ["m"],
      ["c_a", "approved", says([place(1)], "blocker")],
      ["c_b", "approved", none],
      ["v_2", "checked", answers({ [`${A}#0`]: "refuted" })],
      { fail: "v_2_strong" },
    ]);
    const text = textOf(log);
    expect(text).toContain("「問題ではない」と答えました");
    expect(text).toContain("強いモデルでは確かめられませんでした（時間切れ）");
    expect(eventsOf(log, "gate.opened")).toHaveLength(1);
  });
});

describe("one that gives no answer", () => {
  const found: ReadonlyArray<End> = [
    ["m"],
    ["c_a", "approved", says([place(1)])],
    ["c_b", "approved", none],
  ];
  it("leaves it to the next company, and the run goes on", async () => {
    const more = verify({ id: "v", roles: [{ role: "@vb" }, { role: "@vc" }], timeoutMs: 60_000 });
    for (const end of [
      { fail: "v_1" },
      ["v_1", "checked", answers({ "x#9": "refuted" })],
    ] as const) {
      const world = await councilWorld(seq(aiStep("m"), two("c"), more, gate), [
        ...found,
        end,
        ["v_2", "checked", answers({ [`${A}#0`]: "confirmed" })],
      ]);
      expect(askedOf(world, "v_2")).toEqual([`${A}#0`]);
      expect(textOf(world.log)).toContain("Google の AI v_2 は「問題を確認できた」");
      expect(textOf(world.log)).not.toContain("確かめられませんでした");
    }
  });

  it("is said to have answered nothing, where it did not", async () => {
    const { log } = await councilWorld(flow, [...found, ["v_2", "checked", answers({})]]);
    expect(textOf(log)).toContain("確かめられませんでした（この指摘への答えがありませんでした）");
  });

  it("is spoken of by the last failure of this round", async () => {
    const more = verify({ id: "v", roles: [{ role: "@vb" }, { role: "@vc" }], timeoutMs: 60_000 });
    const twice = await councilWorld(
      seq(aiStep("m"), two("c"), more, gate),
      [...found, { fail: "v_1" }, { cut: "v_2" }],
      { quota: true },
    );
    expect(textOf(twice.log)).toContain("確かめられませんでした（利用枠切れ）");

    const one = verify({ id: "v", roles: [{ role: "@vb" }], timeoutMs: 60_000 });
    const human = step({
      kind: "gate",
      id: "g",
      label: "g",
      station: "control_tower",
      portJsonSchemas: { approve: S, pushback: S },
    });
    const bounds = { maxAuto: 1, maxHuman: 1, maxTotal: 2, stallFingerprints: 2 };
    const again = loop(
      { id: "L", ...bounds, onExhausted: aiStep("z") },
      seq(aiStep("m"), two("c"), one, human),
      {
        repeatOn: ["pushback"],
      },
    );
    const { log } = await councilWorld(
      again,
      [...found, { fail: "v_1" }, ...found, ["v_1", "checked", answers({})]],
      { gates: ["pushback"] },
    );
    const gates = eventsOf(log, "gate.opened");
    expect(gates).toHaveLength(2);
    const { gateId, findings } = gates[1]!.data;
    expect(findingsLines(findings!, toldAt(log, gateId), "all").join("\n")).toContain(
      "確かめられませんでした（この指摘への答えがありませんでした）",
    );
  });

  it("is spoken of by the failure, where another answered nothing", async () => {
    const more = verify({ id: "v", roles: [{ role: "@vb" }, { role: "@vc" }], timeoutMs: 60_000 });
    const { log } = await councilWorld(seq(aiStep("m"), two("c"), more, gate), [
      ...found,
      { fail: "v_1" },
      ["v_2", "checked", answers({})],
    ]);
    expect(textOf(log)).toContain("確かめられませんでした（時間切れ）");
  });

  it("that says two things of one is not sure of it, and the stronger one is asked", async () => {
    const id = `${A}#0`;
    const both = [
      { id, answer: "confirmed", reason: "yes" },
      { id, answer: "refuted", reason: "no" },
    ];
    const world = await councilWorld(seq(aiStep("m"), two("c"), strong, gate), [
      ["m"],
      ["c_a", "approved", says([place(1)], "blocker")],
      ["c_b", "approved", none],
      ["v_2", "checked", { verdicts: both }],
      ["v_2_strong", "rechecked", { verdicts: [both[0], both[0]] }],
    ]);
    expect(askedOf(world, "v_2_strong")).toEqual([id]);
    const text = textOf(world.log);
    expect(text).toContain(
      'OpenAI の AI v_2 は、食い違う答えを出したので「分からない」として扱います: "yes / no"',
    );
    expect(text.match(/「問題を確認できた」と答えました/g)).toHaveLength(1);
  });

  it("is not said to have been silent where it fell back on the company that found it", async () => {
    const one = verify({ id: "v", roles: [{ role: "@vb" }], timeoutMs: 60_000 });
    const spent: Array<string> = [];
    const { log } = await councilWorld(
      seq(aiStep("m"), two("c"), one, gate),
      [["m"], found[1]!, () => void spent.push("o"), found[2]!],
      {
        quota: true,
        spent,
        cast: { "@vb": bind("openai", "codex", "o", bind("anthropic", "claude", "c")) },
      },
    );
    expect(ran(log)).toEqual([]);
    expect(textOf(log)).toContain("挙げた会社とは別の AI が、確かめる係にいません");
  });

  /** More than one verifier has room for. */
  const manyOf = (severity: "blocker" | "major") => ({
    ...none,
    findings: Array.from({ length: 90 }, (_, i) => ({
      ...place(1 + (i % 9)),
      severity,
      claim: "`".repeat(300),
      evidence: `${i}`,
    })),
  });
  const many = manyOf("major");

  it("that failed is not why what it had no room for was not looked at", async () => {
    const world = await councilWorld(flow, [
      ["m"],
      ["c_a", "approved", many],
      ["c_b", "approved", none],
      { fail: "v_2" },
    ]);
    const count = askedOf(world, "v_2")!.length;
    const text = textOf(world.log);
    expect(text.match(/確かめられませんでした/g)).toHaveLength(count);
    expect(text.match(/一度に渡せる量を超えたので、確かめていません/g)).toHaveLength(90 - count);
  });

  it("is not started for one there is no room for alone", async () => {
    const cleared = Array.from({ length: 100 }, () => ({ ...place(1), reason: "x".repeat(1000) }));
    const { log } = await councilWorld(flow, [
      ["m"],
      ["c_a", "approved", says([place(1)])],
      ["c_b", "approved", { ...none, cleared }],
    ]);
    expect(ran(log)).toEqual([]);
    expect(textOf(log)).toContain("一度に渡せる量を超えたので、確かめていません");
  });

  it("is started for one that takes all the room there is, and not for a byte more", async () => {
    const one = verify({ id: "v", roles: [{ role: "@va" }], timeoutMs: 60_000 });
    /** With so many bytes of reasons given by the other review, for another place of the file. */
    const withReasons = (bytes: number, by = both) => {
      const cleared = Array.from({ length: 70 }, (_, i) => ({
        ...place(9),
        reason: "r".repeat(Math.floor((bytes + i) / 70)),
      }));
      return councilWorld(seq(aiStep("m"), two("c"), by, gate), [
        ["m"],
        ["c_a", "approved", says([place(1)])],
        ["c_b", "approved", { ...none, cleared }],
      ]);
    };
    const [small] = (await withReasons(70)).stage.asked.get("v_2")!.input.toVerify!;
    // With the line break after it.
    const all = 64 * 1024 - 1 - (JSON.stringify(small).length - 70);
    const full = await withReasons(all);
    expect(askedOf(full, "v_2")).toHaveLength(1);
    const over = await withReasons(all + 1);
    expect(ran(over.log)).toEqual([]);
    expect(textOf(over.log)).toContain("一度に渡せる量を超えたので、確かめていません");
    // Nobody to ask is why, where there was room.
    expect(textOf((await withReasons(all, one)).log)).toContain(
      "挙げた会社とは別の AI が、確かめる係にいません",
    );
  });

  it("is heard on what it was given then, whatever graver was found since", async () => {
    const again = verify({ id: "w", roles: [{ role: "@vb" }], timeoutMs: 60_000 });
    // As long as each of the others, so that none of the room they leave is enough for it.
    const long = { ...many, findings: [{ ...many.findings[0]!, evidence: "e".repeat(1000) }] };
    const world = await councilWorld(seq(aiStep("m"), two("c"), both, two("d"), again, gate), [
      ["m"],
      ["c_a", "approved", long],
      ["c_b", "approved", none],
      ["v_2", "checked", answers({ [`${A}#0`]: "refuted" })],
      ["d_a", "approved", manyOf("blocker")],
      ["d_b", "approved", none],
      ["w_1", "checked", answers({})],
    ]);
    expect(textOf(world.log)).toContain("v_2 は「問題ではない」と答えました");
  });

  it("is not asked, nor heard, of what there was no room for", async () => {
    const world = await councilWorld(flow, [
      ["m"],
      ["c_a", "approved", many],
      ["c_b", "approved", none],
      [
        "v_2",
        "checked",
        answers(Object.fromEntries(Array.from({ length: 90 }, (_, i) => [`${A}#${i}`, "refuted"]))),
      ],
    ]);
    const count = askedOf(world, "v_2")!.length;
    expect(count).toBeGreaterThan(10);
    expect(count).toBeLessThan(90);
    const text = textOf(world.log);
    expect(text.match(/「問題ではない」と答えました/g)).toHaveLength(count);
    expect(text.match(/一度に渡せる量を超えたので、確かめていません/g)).toHaveLength(90 - count);
  });

  it.each(["secret_detected", "sandbox_violation"] as const)(
    "stops the run where it ended by %s",
    async (why) => {
      const { log } = await councilWorld(flow, [...found, { fail: "v_2", why }]);
      expect(eventsOf(log, "gate.opened")).toEqual([]);
      expect(eventsOf(log, "run.failed")[0]!.data.failure).toBe(why);
    },
  );

  it("is not heard on a finding of its own company", async () => {
    const { log } = await councilWorld(flow, [
      ["m"],
      ["c_a", "approved", says([place(1)])],
      ["c_b", "approved", says([place(5)])],
      ["v_1", "checked", answers({ [`${A}#0`]: "refuted", [`${B}#0`]: "confirmed" })],
      ["v_2", "checked", answers({ [`${A}#0`]: "confirmed" })],
    ]);
    expect(textOf(log)).not.toContain("問題ではない");
  });

  it.each([{}, { onMissing: "suspend" }, { waitUpToMs: 9e15 }])(
    "for want of quota is not waited for: %o",
    async (settings) => {
      const cut = await councilWorld(flow, [...found, { cut: "v_2" }], { quota: true, settings });
      expect(ran(cut.log)).toEqual(["v_2"]);
      expect(eventsOf(cut.log, "gate.opened")).toHaveLength(1);
      expect(textOf(cut.log)).toContain("確かめられませんでした（利用枠切れ）");
      // It is no review, so it is not counted among those that are missing.
      expect(eventsOf(cut.log, "gate.opened")[0]!.data).not.toHaveProperty("missing");
    },
  );

  it("is waited for where its account is back within a minute", async () => {
    const google = verify({ id: "v", roles: [{ role: "@vc" }], timeoutMs: 60_000 });
    const quick = seq(aiStep("n", { role: "@a" }), two("c"), google, gate);
    const spent = ["g"];
    const { log } = await councilWorld(
      quick,
      [
        ["n"],
        ...found.slice(1),
        () => void spent.pop(),
        { ms: 31_000 },
        ["v_1", "checked", answers({ [`${A}#0`]: "confirmed" })],
      ],
      { quota: true, spent, backAt: 30_000, settings: { waitUpToMs: 9e15 } },
    );
    expect(textOf(log)).toContain("Google の AI v_1 は「問題を確認できた」と答えました");
  });

  it("is not begun on an account with nothing left", async () => {
    const google = verify({ id: "v", roles: [{ role: "@vc" }], timeoutMs: 60_000 });
    for (const settings of [{}, { onMissing: "suspend" }, { waitUpToMs: 9e15 }]) {
      const quick = seq(aiStep("n", { role: "@a" }), two("c"), google, gate);
      const { log } = await councilWorld(quick, [["n"], ...found.slice(1)], {
        quota: true,
        spent: ["g"],
        settings,
      });
      expect(ran(log)).toEqual([]);
      expect(eventsOf(log, "gate.opened")).toHaveLength(1);
      expect(textOf(log)).toContain("確かめられませんでした（利用枠切れ）");
    }
  });

  it("that never began is spoken of by any company its role may fall back on", async () => {
    const one = verify({ id: "v", roles: [{ role: "@va" }], timeoutMs: 60_000 });
    const spent: Array<string> = [];
    const { log } = await councilWorld(
      seq(aiStep("m"), two("c"), one, gate),
      [
        ["m"],
        ["c_a", "approved", says([place(1)])],
        () => void spent.push("c", "g"),
        ["c_b", "approved", says([place(5)])],
      ],
      {
        quota: true,
        spent,
        cast: { "@va": bind("anthropic", "claude", "c", bind("google", "agy", "g")) },
      },
    );
    expect(ran(log)).toEqual([]);
    expect(textOf(log).match(/確かめられませんでした（利用枠切れ）/g)).toHaveLength(2);
  });

  it("is spoken of as what it ran on, not as its role's first choice", async () => {
    const one = verify({ id: "v", roles: [{ role: "@vb" }], timeoutMs: 60_000 });
    const spent: Array<string> = [];
    const { log } = await councilWorld(
      seq(aiStep("m"), two("c"), one, gate),
      [
        ["m"],
        ["c_a", "approved", none],
        () => void spent.push("o"),
        ["c_b", "approved", says([place(1)])],
        { fail: "v_1" },
      ],
      {
        quota: true,
        spent,
        cast: { "@vb": bind("openai", "codex", "o", bind("anthropic", "claude", "c")) },
      },
    );
    expect(ran(log)).toEqual(["v_1"]);
    expect(textOf(log)).toContain("確かめられませんでした（時間切れ）");
  });

  it("is not heard when what it submitted was never sealed", async () => {
    const { log } = await councilWorld(flow, [
      ...found,
      ["v_2", "checked", answers({ [`${A}#0`]: "confirmed" })],
    ]);
    const [usage] = eventsOf(log, "usage.reported");
    const unsealed = log.map((e) =>
      e.type === "exec.sealed" && e.nodeId === "v_2" ? { ...usage!, seq: e.seq } : e,
    );
    expect(textOf(log)).toContain("「問題を確認できた」と答えました");
    expect(textOf(unsealed)).not.toContain("「問題を確認できた」と答えました");
  });

  it("over a restart ends as lost, and the run goes on", async () => {
    const { log } = await councilWorld(flow, [...found, "restart"]);
    expect(eventsOf(log, "gate.opened")).toHaveLength(1);
    expect(textOf(log)).toContain("確かめられませんでした（途中で工場が止まりました）");
  });
});

describe("where a loop ends", () => {
  const at = (id: string) =>
    verify({ id, roles: [{ role: "@va" }, { role: "@vb" }], timeoutMs: 60_000 });
  const rounds = (maxAuto: number) =>
    seq(
      loop(
        {
          id: "L",
          maxAuto,
          maxHuman: 0,
          maxTotal: maxAuto,
          stallFingerprints: 2,
          onExhausted: at("vx"),
        },
        seq(aiStep("m"), two("c")),
        { repeatOn: ["rejected"] },
      ),
      at("v"),
      gate,
    );

  it("asks nothing of a round that goes back, and never takes a rejection back", async () => {
    const world = await councilWorld(rounds(2), [
      ["m"],
      ["c_a", "rejected", says([place(1)])],
      ["c_b", "approved", none],
      ["m"],
      ["c_a", "approved", none],
      ["c_b", "approved", none],
    ]);
    expect(ran(world.log)).toEqual([]);
    expect(eventsOf(world.log, "loop.iteration.started")).toHaveLength(2);
  });

  it("asks once on the way out of a spent one, not again after it", async () => {
    const world = await councilWorld(rounds(1), [
      ["m"],
      ["c_a", "rejected", says([place(1)])],
      ["c_b", "approved", none],
      ["vx_2", "checked", answers({ [`${A}#0`]: "refuted" })],
    ]);
    expect(ran(world.log)).toEqual(["vx_2"]);
    expect(eventsOf(world.log, "gate.opened")).toHaveLength(1);
    expect(textOf(world.log)).toContain("「問題ではない」と答えました");
  });

  it("is a graph doctor has nothing against", async () => {
    const graph = await Effect.runPromise(compileGraph(rounds(2)));
    const { "@dev": d, "@a": a, "@b": b, "@va": va, "@vb": vb } = CAST;
    const cast = { "@dev": d!, "@a": a!, "@b": b!, "@va": va!, "@vb": vb! };
    expect(doctor(graph, cast, { visibility: "private" })).toEqual([]);
  });
});

describe("a Gate, whatever the verifiers did (law)", () => {
  it("keeps every finding as it was, and speaks of each that was to be looked at", async () => {
    let answered = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.nat({ max: 999 }), { minLength: 60, maxLength: 60 }),
        fc.boolean(),
        async (dice, quota) => {
          let at = 0;
          const roll = (n: number) => dice[(at += 1) % dice.length]! % n;
          let steps = 0;
          const { log } = await councilWorld(seq(aiStep("m"), two("c"), strong, gate), [], {
            quota,
            more: (under) => {
              const [name] = under;
              if (name === undefined || (steps += 1) > 30) return undefined;
              if (name === "m") return ["m"];
              if (name.startsWith("c")) {
                const places = Array.from({ length: roll(4) }, () => place(1 + roll(9)));
                const severity = (["blocker", "major", "minor"] as const)[roll(3)]!;
                return [
                  name,
                  "approved",
                  says(places, severity, roll(2) ? [place(1 + roll(9))] : []),
                ];
              }
              const luck = roll(8);
              if (luck === 0) return { fail: name };
              if (luck === 1 && quota) return { cut: name };
              const ids = ["c_a", "c_b"].flatMap((n) =>
                [0, 1, 2].map((k) => `${n === "c_a" ? A : B}#${k}`),
              );
              const verdicts = Object.fromEntries(
                ids.flatMap((id) =>
                  roll(4) === 0
                    ? []
                    : [[id, (["confirmed", "refuted", "unclear"] as const)[roll(3)]!]],
                ),
              );
              return [name, name.endsWith("strong") ? "rechecked" : "checked", answers(verdicts)];
            },
          });
          const [opened] = eventsOf(log, "gate.opened");
          expect(eventsOf(log, "gate.opened")).toHaveLength(1);
          expect(opened!.data.findings).toEqual(eventsOf(log, "findings.reconciled")[0]!.data);
          const { groups } = toldAt(log, opened!.data.gateId)!;
          for (const { kind, members, checks } of groups) {
            const isGrave = ["blocker", "major"].includes(members[0]!.finding.severity);
            if (kind === "contested" || (kind === "solo" && isGrave)) expect(checks).toBeDefined();
            const finders = members.map(({ by }) => by.vendor);
            for (const { by } of checks?.answers ?? []) {
              answered += 1;
              expect(finders).not.toContain(by.vendor);
            }
          }
        },
      ),
      { numRuns: 60, seed: 20261223 },
    );
    expect(answered).toBeGreaterThan(30);
  }, 60_000);
});
