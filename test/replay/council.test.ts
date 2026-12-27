import { describe, expect, it } from "vitest";
import { loop, par, seq, step } from "../../src/ir/dsl.ts";
import { verify } from "../../src/ir/verify.ts";
import { compareLines } from "../../src/replay/compare.ts";
import { type RunSummary, summaryOf as summaryOfLog } from "../../src/replay/summary.ts";
import type { Flow, StepDef } from "../../src/ir/types.ts";
import type { DurableEvent } from "../../src/schema/types.ts";
import {
  aiStep,
  councilWorld,
  type End,
  gate,
  place,
  REVIEW,
  says,
  two,
} from "../support/council-world.ts";
import { customTool } from "../support/sim-plans.ts";

/*
 * What a comparison says of the councils of its runs (M4-4c-3), from the logs of driven runs:
 * what the reviews met on, and who gave no answer.
 */

const summaryOf = (log: ReadonlyArray<DurableEvent>) => summaryOfLog(log)!;
const textOf = (run: RunSummary) =>
  compareLines({
    id: "replay-1",
    caseId: "case-1",
    startedAt: 0,
    source: undefined,
    old: undefined,
    new: run,
    casts: { old: {}, new: {} },
    earlier: [],
  }).join("\n");
/** The line of the new cast under `title`. */
const rowOf = (run: RunSummary, title: string) => {
  const lines = textOf(run).split("\n");
  return lines[lines.indexOf(title) + 1];
};

describe("the findings of a council in a comparison", () => {
  const flow = seq(aiStep("m"), two("c"), gate);
  const ends: ReadonlyArray<End> = [
    ["m"],
    ["c_a", "approved", says([place(3)])],
    ["c_b", "approved", says([place(3), place(8)])],
  ];

  it("are said by how the reviews met, and are whole in the JSON", async () => {
    const run = summaryOf((await councilWorld(flow, ends)).log);
    expect(rowOf(run, "審査の指摘の突き合わせ")).toBe(
      "  新しい配役  1 社だけの指摘 1 件 / 2 社以上が挙げた指摘 1 件",
    );
    expect(run.findings).toMatchObject({ contested: [], solo: [expect.any(String)] });
    expect(run.told!.groups.map(({ kind, members }) => [kind, members.length])).toEqual([
      ["solo", 1],
      ["agreed", 2],
    ]);
    expect(run.told!.groups[0]!.members[0]!.finding.claim).toBe("it breaks");
    expect(textOf(run)).toContain("--json");
    expect(textOf(run)).not.toContain("まだ突き合わせていません");
  });

  it("are not said to be none where nothing was put together", async () => {
    const run = summaryOf((await councilWorld(flow, ends, { review: undefined })).log);
    expect(run.findings).toBeUndefined();
    expect(rowOf(run, "審査の指摘の突き合わせ")).toBe("  新しい配役  突き合わせの記録が無い");
  });
});

describe("flaws from before the change, in a comparison", () => {
  const MET = "審査の指摘の突き合わせ";
  const flow = seq(aiStep("m"), two("c"), gate);
  const aged = (lines: ReadonlyArray<number>, origin: "change" | "preexisting") => {
    const { findings, ...rest } = says(lines.map((line) => place(line)));
    return { ...rest, findings: findings.map((f) => ({ ...f, origin })) };
  };
  const ends: ReadonlyArray<End> = [
    ["m"],
    ["c_a", "approved", aged([1, 5], "preexisting")],
    ["c_b", "approved", aged([5], "change")],
  ];
  const of = async (setting: object, by: ReadonlyArray<End> = ends, on: Flow = flow) =>
    summaryOf((await councilWorld(on, by, { review: { ...REVIEW, ...setting } })).log);

  it("are said to be so, with what the settings make of them", async () => {
    const note = rowOf(await of({ preexisting: "note" }), MET);
    expect(note).toContain(
      "前からあった欠陥という見立て 1 件（差し戻しの理由にしない設定）、見立てが割れた指摘 1 件",
    );
    for (const setting of [{ preexisting: "reject" }, {}])
      expect(rowOf(await of(setting), MET)).toContain("1 件（差し戻しの理由になる設定）");
  });

  it("are not spoken of where there are none", async () => {
    const none: ReadonlyArray<End> = [
      ["m"],
      ["c_a", "approved", aged([1], "change")],
      ["c_b", "approved", says([])],
    ];
    expect(rowOf(await of({ preexisting: "note" }, none), MET)).not.toContain("前からあった");
  });

  it("say which reviews sent the work back for them alone, where that is no reason to", async () => {
    const back: ReadonlyArray<End> = [
      ["m"],
      ["c_a", "rejected", aged([1], "preexisting")],
      ["c_b", "approved", says([])],
    ];
    const once = loop(
      { id: "L", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 2, onExhausted: gate },
      seq(aiStep("m"), two("c")),
      { repeatOn: ["rejected"] },
    );
    const said = "それだけで差し戻した審査 1 件";
    expect(rowOf(await of({ preexisting: "note" }, back, once), MET)).toContain(said);
    expect(rowOf(await of({ preexisting: "reject" }, back, once), MET)).not.toContain(said);
  });
});

describe("why the rounds that mend by themselves ended, in a comparison", () => {
  const WHY = "自動の直しが止まった理由";
  const loops = loop(
    { id: "L", maxAuto: 5, maxHuman: 0, maxTotal: 9, stallFingerprints: 1, onExhausted: gate },
    seq(aiStep("m"), two("c")),
    { repeatOn: ["rejected"] },
  );
  /** Where a pass leads to the Gate, too. */
  const toGate = seq(
    loop(
      { id: "L", maxAuto: 5, maxHuman: 0, maxTotal: 9, stallFingerprints: 1 },
      seq(aiStep("m"), two("c")),
      { repeatOn: ["rejected"] },
    ),
    gate,
  );
  const round: ReadonlyArray<End> = [
    ["m"],
    ["c_a", "rejected", says([place(3)])],
    ["c_b", "approved", says([])],
  ];

  it("is said of a run in which they stalled, and only then", async () => {
    const options = { trees: () => "same", review: { ...REVIEW, stopWhenUnchanged: 1 } };
    const run = summaryOf((await councilWorld(loops, [...round, ...round], options)).log);
    expect(run.end._tag).toBe("gate");
    expect(run.stops).toMatchObject([{ loopId: "L", rounds: 2, stall: { why: "tree" } }]);
    expect(rowOf(run, WHY)).toMatch(/^ {2}新しい配役 {2}繰り返し "?L"? は 2 周目で止まりました/);
    const [, a, b] = round;
    const passed: ReadonlyArray<End> = [
      ["m"],
      ["c_a", "approved", (a as [string, string, object])[2]],
      b!,
    ];
    const other = summaryOf((await councilWorld(toGate, passed, options)).log);
    expect(other.stops).toEqual([]);
    // What the round before found, and nobody has said to be mended.
    const silent = summaryOf((await councilWorld(toGate, [...round, ...passed], options)).log);
    const row = (one: RunSummary) => rowOf(one, "審査の指摘の突き合わせ");
    expect(row(silent)).toContain("直ったと確かめていないもの 1 件");
    expect(row(other)).not.toContain("直ったと確かめていない");
    // One said to be mended is not open, though no file changed.
    const prior = [{ id: "r:x2:c_a#0", state: "resolved", reason: "r" }];
    const mended: ReadonlyArray<End> = [["m"], ["c_a", "approved", { ...says([]), prior }], b!];
    const closed = summaryOf((await councilWorld(toGate, [...round, ...mended], options)).log);
    expect(closed.told!.before!.open.map(({ state }) => state)).toEqual(["unchanged"]);
    expect(row(closed)).not.toContain("直ったと確かめていない");
    expect(textOf(other)).not.toContain(WHY);
  });
});

describe("the verifiers in a comparison", () => {
  const flow = seq(
    aiStep("m"),
    two("c"),
    verify({ id: "v", roles: [{ role: "@vb" }], timeoutMs: 60_000 }),
    gate,
  );
  const until = (found: ReturnType<typeof says>, more: ReadonlyArray<End> = []) =>
    councilWorld(flow, [["m"], ["c_a", "approved", found], ["c_b", "approved", says([])], ...more]);

  it("are no reviewers: they have a line of their own", async () => {
    const { log } = await until(says([place(3)]), [["v_1", "checked", { verdicts: [] }]]);
    const run = summaryOf(log);
    expect(run.end._tag).toBe("gate");
    expect(run.reviews.map(({ nodeId }) => nodeId)).toEqual(["c_a", "c_b"]);
    expect(run.verifiers).toEqual([{ nodeId: "v_1", role: "@vb", outcome: "checked" }]);
    expect(rowOf(run, "確かめ役（最後の答え）")).toBe("  新しい配役  v_1（@vb） checked");
  });

  it("are not said to have answered where there was nothing to ask", async () => {
    const run = summaryOf((await until(says([]))).log);
    expect(run.end._tag).toBe("gate");
    expect(run.verifiers).toEqual([]);
    expect(textOf(run)).not.toContain("確かめ役");
  });
});

describe("a review a quota left out, in a comparison", () => {
  const reviewer = (id: string) =>
    aiStep(id, { role: `@${id}`, station: "council_room", workspace: "readonly" });
  const either = par({ a: reviewer("a"), b: reviewer("b") }, { id: "P", join: "any" });
  // As a replay has it: it stops for want of a quota, but an "any" goes on with who answered.
  const quota = { quota: true, settings: { onMissing: "suspend" } };
  const REVIEWS = "審査（最後の答え）";

  it("is said to have given no answer, and not dropped", async () => {
    const { log } = await councilWorld(seq(either, gate), [["b"]], { ...quota, spent: ["c"] });
    const run = summaryOf(log);
    expect(run.end).toMatchObject({ _tag: "gate", missing: 1 });
    expect(run.reviews).toEqual([
      { nodeId: "a", role: "@a", missing: "quota_exhausted" },
      { nodeId: "b", role: "@b", outcome: "done" },
    ]);
    expect(rowOf(run, REVIEWS)).toBe(
      "  新しい配役  a（@a） 枠切れなどで答えなし（利用枠切れ）、b（@b） done",
    );
    expect(rowOf(run, "最初の Gate")).toContain("枠切れなどで答えなし 1 件");
  });

  it("is not said to have answered by what it said in the round before", async () => {
    const dev = { id: "L", maxAuto: 4, maxHuman: 0, maxTotal: 4, stallFingerprints: 1 };
    const flow = seq(
      loop(dev, seq(either, step(customTool("t", "t") as StepDef)), { repeatOn: ["fail"] }),
      gate,
    );
    const spent: Array<string> = [];
    const ends: ReadonlyArray<End> = [["a"], () => spent.push("c"), ["t", "fail"], ["b"], ["t"]];
    const run = summaryOf((await councilWorld(flow, ends, { ...quota, spent })).log);
    expect(run.rounds).toEqual([{ loop: "L", rounds: 2 }]);
    expect(run.reviews).toContainEqual({ nodeId: "a", role: "@a", missing: "quota_exhausted" });
    expect(rowOf(run, REVIEWS)).not.toContain("a（@a） done");
  });

  it("is counted where the Gate had no room to name it", async () => {
    const { log } = await councilWorld(seq(either, gate), [["b"]], { ...quota, spent: ["c"] });
    const cut = log.map((e) =>
      e.type === "gate.opened"
        ? { ...e, data: { ...e.data, missing: { ...e.data.missing!, more: 3 } } }
        : e,
    );
    const run = summaryOf(cut);
    expect(run.end).toMatchObject({ missing: 4 });
    expect(rowOf(run, REVIEWS)).toMatch(/、ほか 3 件も枠切れなどで答えなし$/);
    // Whose they are is not on record, so an answer shown may be of an earlier round.
    const mixed = "前の周のものが混ざりうる";
    expect(textOf(run)).toContain(mixed);
    expect(textOf(summaryOf(log))).not.toContain(mixed);
  });

  it("is told from one that merely was not asked again in the last round", async () => {
    const dev = { id: "L", maxAuto: 4, maxHuman: 0, maxTotal: 4, stallFingerprints: 1 };
    const flow = seq(
      loop(dev, seq(either, step(customTool("t", "t") as StepDef)), { repeatOn: ["fail"] }),
      gate,
    );
    const { log } = await councilWorld(flow, [["a"], ["t", "fail"], ["b"], ["t"]]);
    const run = summaryOf(log);
    // The "any" was over before it answered again.
    expect(run.end._tag).toBe("gate");
    const a = run.reviews.find(({ nodeId }) => nodeId === "a")!;
    expect(a.missing).toBeUndefined();
    expect(a.outcome).not.toBe("done");
  });
});
