import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { compileGraph, loop, seq, step } from "../../src/ir/dsl.ts";
import type { StepDef } from "../../src/ir/types.ts";
import { compareLines } from "../../src/replay/compare.ts";
import { heardOn, sideBySide, sourceOn } from "../../src/replay/side-by-side.ts";
import { reviewGraph } from "../../src/replay/review-graph.ts";
import { summaryOf } from "../../src/replay/summary.ts";
import type { DurableEvent } from "../../src/schema/types.ts";
import { ENV } from "../support/hand-log.ts";
import {
  aiStep,
  councilWorld,
  type End,
  eventsOf,
  gate,
  place,
  says,
  two,
} from "../support/council-world.ts";
import { customTool, STRICT_OBJ } from "../support/sim-plans.ts";

/* What each cast found in one and the same change (M4-4c-4), by the rule of a council. */

const FLOW = seq(aiStep("m", { workspace: "write_exclusive" }), two("c"), gate);
const FILES = new Map([["a.ts", Array.from({ length: 9 }, (_, i) => `line ${i + 1};`).join("\n")]]);
const NAMES = new Set(["c_a", "c_b"]);
const TREE = ENV.baseTreeSha;

const replayed = async (ends: ReadonlyArray<End>) => {
  const graph = await Effect.runPromise(reviewGraph(await Effect.runPromise(compileGraph(FLOW))));
  return (await councilWorld(FLOW, ends, { graph })).log;
};
const heard = (log: ReadonlyArray<DurableEvent>) => heardOn(log, NAMES, TREE);

describe("the findings of one change side by side", () => {
  it("are one where they are of one place, whoever found them, and say who did", async () => {
    const old = await replayed([
      ["c_a", "approved", says([place(3)])],
      ["c_b", "approved", says([place(5)])],
    ]);
    const now = await replayed([
      ["c_a", "approved", says([place(3)])],
      ["c_b", "approved", says([place(8)])],
    ]);
    const side = sideBySide({ old: heard(old), new: heard(now) }, FILES);
    expect(side.groups.map(({ by, lines }) => [lines?.from, by])).toEqual([
      [3, ["old", "new"]],
      [5, ["old"]],
      [8, ["new"]],
    ]);
    expect(side.groups[0]).toMatchObject({ path: "a.ts", category: "correctness" });
    // Whose words they are is said of each: none is all of theirs.
    expect(side.groups[0]).not.toHaveProperty("severity");
    expect(side.groups[0]).not.toHaveProperty("claim");
    expect(side.groups[0]!.findings).toMatchObject([
      { side: "old", severity: "major", claim: "it breaks" },
      { side: "new", severity: "major", claim: "it breaks" },
    ]);
  });

  it("say where a review of any side called that very place sound", async () => {
    const old = await replayed([
      ["c_a", "approved", says([place(3)])],
      ["c_b", "approved", says([])],
    ]);
    const now = await replayed([
      ["c_a", "approved", says([])],
      ["c_b", "approved", says([], "major", [place(3)])],
    ]);
    const side = sideBySide({ old: heard(old), new: heard(now) }, FILES);
    expect(side.groups).toMatchObject([{ by: ["old"], isContested: true }]);
  });

  it("say what the reviews make of its age, and where they do not all make the same", async () => {
    const aged = (origin: "change" | "preexisting" | undefined, line = 3) => {
      const { findings, ...rest } = says([place(line)]);
      return { ...rest, findings: findings.map((f) => ({ ...f, origin })) };
    };
    const old = await replayed([
      ["c_a", "approved", aged("preexisting")],
      ["c_b", "approved", aged("preexisting", 8)],
    ]);
    const now = await replayed([
      ["c_a", "approved", aged("preexisting")],
      ["c_b", "approved", aged("change", 8)],
    ]);
    const side = sideBySide({ old: heard(old), new: heard(now) }, FILES);
    expect(side.groups.map(({ lines, origin }) => [lines?.from, origin])).toEqual([
      [3, "preexisting"],
      [8, "split"],
    ]);
    expect(
      Object.fromEntries(side.groups[1]!.findings.map(({ side: by, origin }) => [by, origin])),
    ).toEqual({ old: "preexisting", new: "change" });
    const plain = await replayed([
      ["c_a", "approved", says([place(3)])],
      ["c_b", "approved", aged("change", 8)],
    ]);
    const { groups } = sideBySide({ new: heard(plain) }, FILES);
    expect(groups.map(({ origin }) => origin)).toEqual([undefined, undefined]);
    const run = summaryOf(now)!;
    const lines = compareLines({
      id: "replay-1",
      caseId: "case-1",
      scope: "review",
      treeSha: TREE,
      startedAt: 0,
      source: undefined,
      old: run,
      new: run,
      casts: { old: {}, new: {} },
      earlier: [],
      side,
    });
    const at = (line: number) => lines.find((one) => one.includes(`:${line}（`));
    expect(at(3)).toContain("前からあった欠陥という見立て");
    expect(at(8)).toContain("前からあった欠陥かは、見立てが割れている");
  });

  it("count the reviews of another form, which nothing was compared with", async () => {
    const log = await replayed([
      ["c_a", "approved", says([])],
      ["c_b", "approved", says([])],
    ]);
    const other = log.map((e) =>
      e.type === "exec.sealing" && e.nodeId === "c_a"
        ? { ...e, data: { ...e.data, output: { text: "fine" } } }
        : e,
    );
    expect(sideBySide({ new: heard(other) }, FILES).unstructured).toEqual({ new: 1 });
  });

  it("are of the reviews of that very tree alone, each reviewer's last", async () => {
    const dev = { id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 2 };
    const flow = seq(
      loop(
        dev,
        seq(
          aiStep("m", { workspace: "write_exclusive" }),
          two("c"),
          step(customTool("t", "t") as StepDef),
        ),
        { repeatOn: ["fail"] },
      ),
      gate,
    );
    const round = (line: number): ReadonlyArray<End> => [
      ["m"],
      ["c_a", "approved", says([place(line)])],
      ["c_b", "approved", says([])],
    ];
    const { log } = await councilWorld(flow, [...round(3), ["t", "fail"], ...round(5), ["t"]], {
      tree: ({ nodeId, scope: [seg] }, input) =>
        nodeId === "m" ? `tree-${seg?.kind === "loop" ? seg.iteration : 0}` : input,
    });
    const trees = eventsOf(log, "exec.sealed").flatMap((e) =>
      e.nodeId === "m" ? [e.data.treeSha] : [],
    );
    expect(new Set(trees).size).toBe(2);
    const linesOn = (tree: string) =>
      heardOn(log, NAMES, tree).flatMap(({ submission }) =>
        (submission?.review?.findings ?? []).map(({ lines }) => lines?.from),
      );
    expect(trees.map((tree) => linesOn(tree!))).toEqual([[3], [5]]);
    expect(heardOn(log, NAMES, "f".repeat(40))).toEqual([]);
  });

  it("are of the source run as it was at the Gate a human turned down, not of a later round", async () => {
    const asks = step({
      kind: "gate",
      id: "g",
      label: "g",
      station: "control_tower",
      portJsonSchemas: { approve: STRICT_OBJ, amend: STRICT_OBJ },
    });
    const flow = loop(
      { id: "H", maxAuto: 2, maxHuman: 2, maxTotal: 4, stallFingerprints: 2 },
      seq(aiStep("m", { workspace: "write_exclusive" }), two("c"), asks),
      { repeatOn: ["amend"] },
    );
    const round = (line: number): ReadonlyArray<End> => [
      ["m"],
      ["c_a", "approved", says([place(line)])],
      ["c_b", "approved", says([])],
    ];
    const { log } = await councilWorld(flow, [...round(3), ...round(5)], {
      gates: ["amend", "approve"],
      tree: () => "f".repeat(40),
    });
    const gates = eventsOf(log, "gate.opened").map(({ data }) => data.gateId);
    expect(gates).toHaveLength(2);
    expect(summaryOf(log, gates[0])!.answer).toMatchObject({ port: "amend" });
    expect(summaryOf(log, gates[1])!.answer).toMatchObject({ port: "approve" });
    const linesAt = (gateId: string) =>
      heardOn(log, NAMES, "f".repeat(40), gateId).flatMap(({ submission }) =>
        (submission?.review?.findings ?? []).map(({ lines }) => lines?.from),
      );
    expect(gates.map(linesAt)).toEqual([[3], [5]]);
  });

  it("say of whom there is no answer, which is no word that all is well", async () => {
    const log = await replayed([["c_a", "approved", says([])], { fail: "c_b", why: "timeout" }]);
    const run = summaryOf(log)!;
    const side = sideBySide({ old: [], new: heard(log) }, FILES, NAMES.size);
    expect(side.unanswered).toEqual({ old: 2, new: 1 });
    const text = compareLines({
      id: "replay-1",
      caseId: "case-1",
      scope: "review",
      treeSha: TREE,
      startedAt: 0,
      source: undefined,
      old: run,
      new: run,
      casts: { old: {}, new: {} },
      earlier: [],
      side,
    }).join("\n");
    expect(text).toContain("新しい配役の審査 1 件は、この変更への答えがありません");
    expect(text).toContain("元の配役の審査 2 件は、この変更への答えがありません");
    expect(text).not.toContain("審査が終わった");
  });

  it("give each cast its own weight and words, and no cast another's", async () => {
    const with_ = (severity: "blocker" | "note", claim: string) => {
      const { findings, ...rest } = says([place(3)], severity);
      return { ...rest, findings: findings.map((f) => ({ ...f, claim })) };
    };
    const of = (review: ReturnType<typeof says>) =>
      replayed([
        ["c_a", "approved", review],
        ["c_b", "approved", says([])],
      ]);
    const [old, now] = [
      await of(with_("blocker", "SQL injection")),
      await of(with_("note", "rename this variable")),
    ];
    const lines = compareLines({
      id: "replay-1",
      caseId: "case-1",
      scope: "review",
      treeSha: TREE,
      startedAt: 0,
      source: undefined,
      old: summaryOf(old)!,
      new: summaryOf(now)!,
      casts: { old: {}, new: {} },
      earlier: [],
      side: sideBySide({ old: heard(old), new: heard(now) }, FILES),
    });
    const at = lines.findIndex((line) => line.includes("a.ts:3"));
    expect(lines.slice(at, at + 3)).toEqual([
      "  a.ts:3（正しさ）  元の配役・新しい配役",
      '    元の配役  c_a：blocker "SQL injection"',
      '    新しい配役  c_a：note "rename this variable"',
    ]);
  });

  it("are written with who found them, and never which cast is the better", async () => {
    const log = await replayed([
      ["c_a", "approved", says([{ ...place(3), path: "a.ts" }])],
      ["c_b", "approved", says([])],
    ]);
    const run = summaryOf(log)!;
    const text = compareLines({
      id: "replay-1",
      caseId: "case-1",
      scope: "review",
      treeSha: TREE,
      startedAt: 0,
      source: run,
      old: { ...run },
      new: { ...run },
      casts: { old: {}, new: {} },
      earlier: [],
      side: sideBySide({ source: heard(log), new: heard(log) }, FILES),
    }).join("\n");
    expect(text).toContain(
      [
        "  a.ts:3（正しさ）  元の記録・新しい配役",
        '    元の記録  c_a：major "it breaks"',
        '    新しい配役  c_a：major "it breaks"',
      ].join("\n"),
    );
    // Of the source only what it said of that tree: it did more than review.
    expect(text).toMatch(/終わり方\n  元の配役  .*\n  新しい配役  /);
    expect(text).toMatch(/AI の使用\n  元の配役  .*\n  新しい配役  /);
    expect(text).toContain("審査役だけ");
    expect(text).toContain("渡していません");
    expect(text).not.toContain("変更 0 ファイル");
    expect(text).not.toContain("最初の Gate まで");
    expect(text).not.toContain("ループの周");
    expect(text).not.toMatch(/勝|負|優れ|劣|良く|悪く|改善|better|worse|win/i);
  });
});

describe("the source run beside a review of one tree", () => {
  const writer = (id: string) => aiStep(id, { workspace: "write_exclusive" });
  const asks = (id: string) =>
    step({
      kind: "gate",
      id,
      label: id,
      station: "control_tower",
      portJsonSchemas: { approve: STRICT_OBJ },
    } as StepDef);
  const tree = ({ nodeId }: { readonly nodeId: string }, input: string) =>
    nodeId.startsWith("m") ? `tree-${nodeId}` : input;
  const both = (name: string, line: number): ReadonlyArray<End> => [
    [`${name}_a`, "approved", says([place(line)])],
    [`${name}_b`, "approved", says([place(line)])],
  ];
  const linesOf = async (
    log: ReadonlyArray<DurableEvent>,
    names: ReadonlySet<string>,
    on: string,
  ) => {
    const { source, heard: own } = sourceOn(log, names, on)!;
    const now = await replayed(both("c", 3));
    const lines = compareLines({
      id: "replay-1",
      caseId: "case-1",
      scope: "review",
      treeSha: on,
      startedAt: 0,
      source,
      old: undefined,
      new: summaryOf(now)!,
      casts: { old: {}, new: {} },
      earlier: [],
      side: sideBySide({ source: own, new: heard(now) }, FILES, names.size),
    });
    const row = (title: string) => lines[lines.indexOf(title) + 1];
    return { source, own, text: lines.join("\n"), row };
  };

  it("is what was said of that tree, at the last Gate that showed it", async () => {
    const flow = seq(writer("m"), two("c"), asks("g1"), writer("m2"), two("d"), asks("g2"));
    const ends: ReadonlyArray<End> = [["m"], ...both("c", 3), ["m2"], ...both("d", 5)];
    const { log } = await councilWorld(flow, ends, { tree, gates: ["approve", "approve"] });
    const names = new Set(["c_a", "c_b", "d_a", "d_b"]);
    const last = await linesOf(log, names, "tree-m2");
    expect(last.own.map(({ nodeId }) => nodeId)).toEqual(["d_a", "d_b"]);
    expect(last.row("審査（最後の答え）")).toBe(
      "  元の記録  c_a（@a） この変更への答えなし、c_b（@b） この変更への答えなし、d_a（@a） approved、d_b（@b） approved",
    );
    // The record of the Gate mixes in what was said of the tree before.
    expect(last.row("審査の指摘の突き合わせ")).toContain("この変更だけの突き合わせの記録は無い");
    expect(last.source.findings).toBeUndefined();
    expect(last.source.told).toBeUndefined();
    expect(last.source.answer).toMatchObject({ port: "approve" });
    const gates = eventsOf(log, "gate.opened").map(({ data }) => data.gateId);
    expect(sourceOn(log, new Set(["c_a", "c_b"]), "tree-m", gates[0])!.source.findings).toEqual(
      eventsOf(log, "gate.opened")[0]!.data.findings,
    );
  });

  it("has no line where nobody read that tree, whatever was said of another", async () => {
    const flow = seq(writer("m"), two("c"), writer("m2"), asks("g1"));
    const ends: ReadonlyArray<End> = [["m"], ...both("c", 3), ["m2"]];
    const { log } = await councilWorld(flow, ends, { tree, gates: ["approve"] });
    const { source, text, row } = await linesOf(log, NAMES, "tree-m2");
    expect(source.reviews).toEqual([]);
    expect(row("審査（最後の答え）")).toMatch(/^ {2}新しい配役/);
    expect(row("審査の指摘の突き合わせ")).toMatch(/^ {2}新しい配役/);
    expect(text).toContain("元の記録の審査 2 件は、この変更への答えがありません");
  });

  it("is as of the last of the Gates that showed one and the same tree", async () => {
    const flow = seq(writer("m"), asks("g1"), two("c"), asks("g2"));
    const { log } = await councilWorld(flow, [["m"], ...both("c", 3)], {
      tree,
      gates: ["approve", "approve"],
    });
    const { source } = sourceOn(log, NAMES, "tree-m")!;
    expect(source.reviews.map(({ outcome }) => outcome)).toEqual(["approved", "approved"]);
    expect(source.findings!.agreed).toHaveLength(1);
  });

  it("gives no human's answer to a tree no Gate showed", async () => {
    const flow = seq(writer("m"), asks("g1"), writer("m2"), two("c"));
    const ends: ReadonlyArray<End> = [["m"], ["m2"], ...both("c", 3)];
    const { log } = await councilWorld(flow, ends, { tree, gates: ["approve"] });
    const { source, text } = await linesOf(log, NAMES, "tree-m2");
    expect(source.reviews.map(({ outcome }) => outcome)).toEqual(["approved", "approved"]);
    expect(source.answer).toBeUndefined();
    expect(text).not.toContain("元の人の答え");
  });
});
