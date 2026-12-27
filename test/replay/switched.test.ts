import { describe, expect, it } from "vitest";
import { loop, map, seq } from "../../src/ir/dsl.ts";
import type { ReviewV1 } from "../../src/ir/findings.ts";
import type { Flow } from "../../src/ir/types.ts";
import { compareLines } from "../../src/replay/compare.ts";
import { sideBySide, sourceOn } from "../../src/replay/side-by-side.ts";
import { summaryOf } from "../../src/replay/summary.ts";
import type { DurableEvent } from "../../src/schema/types.ts";
import {
  aiStep,
  CAST,
  councilWorld,
  type End,
  gate,
  place,
  REVIEW,
  says,
  two,
} from "../support/council-world.ts";
import { bind } from "../support/quota-world.ts";

/* A comparison with a run whose reviews went on with a stand-in (m4-council-replay.md §4). */

const none = says([]);
const FILES = new Map([["a.ts", Array.from({ length: 9 }, (_, i) => `line ${i + 1};`).join("\n")]]);
const NAMES = new Set(["c_a", "c_b"]);
const rounds = (body: Flow) =>
  seq(
    loop({ id: "L", maxAuto: 4, maxHuman: 0, maxTotal: 4, stallFingerprints: 9 }, body, {
      repeatOn: ["rejected"],
    }),
    gate,
  );
const own = CAST["@b"]!;
const answers = (says_: ReviewV1, state: "resolved" | "persists"): ReviewV1 => ({
  ...says_,
  prior: [{ id: "r:x3.2:c_b#0", state, reason: "r" }],
});

/** Its `c_b` finds line 3 on OpenAI, and says `second` in the round after. */
const source = async (second: ReviewV1, isSwitched = true) => {
  const spent: Array<string> = [];
  const { log } = await councilWorld(
    rounds(seq(aiStep("m"), two("c"))),
    [
      ["m"],
      ["c_a", "approved", none],
      ["c_b", "rejected", says([place(3)])],
      ["m"],
      ["c_a", "approved", none],
      ...(isSwitched
        ? ([() => void spent.push("o"), { cut: "c_b" }] satisfies ReadonlyArray<End>)
        : []),
      ["c_b", "approved", second],
    ],
    {
      quota: true,
      spent,
      cast: { "@b": { ...own, fallback: bind("google", "agy", "g") } },
      review: { ...REVIEW, stopWhenUnchanged: 9 },
      trees: (scope) => `tree-${scope[0]?.kind === "loop" ? scope[0].iteration : 0}`,
    },
  );
  return log;
};
const replayed = async () =>
  (
    await councilWorld(seq(aiStep("m"), two("c"), gate), [
      ["m"],
      ["c_a", "approved", none],
      ["c_b", "approved", says([place(3)])],
    ])
  ).log;
const compared = async (log: ReadonlyArray<DurableEvent>, scope: "full" | "review") => {
  const now = summaryOf(await replayed())!;
  const { source: on, heard } = sourceOn(log, NAMES, "tree-2")!;
  const side = sideBySide({ source: heard }, FILES, NAMES.size);
  const lines = compareLines({
    id: "replay-1",
    caseId: "case-1",
    startedAt: 0,
    scope,
    unlike: [],
    source: scope === "full" ? summaryOf(log)! : on,
    old: undefined,
    new: now,
    casts: { old: { "@b": own }, new: { "@b": { ...own, model: "newer" } } },
    earlier: [],
    ...(scope === "full" ? {} : { treeSha: "tree-2", side }),
  });
  return {
    on,
    side,
    text: lines.join("\n"),
    reviews: lines[lines.indexOf("審査（最後の答え）") + 1]!,
    finding: lines.find((line) => line.startsWith("    元の記録")),
  };
};
const WHO = "予備の Google（m-g）が担当";
const NOTE =
  "元の記録には、予備の AI が担当した審査があります。元の記録との差は、配役だけの差ではありません。";

const ofAll = (...who: ReadonlyArray<string>) =>
  `元の記録では、予備の AI が動きました：${who.join("、")}。元の記録との差は、配役だけの差ではありません。`;

describe("a review of the source run that a stand-in gave", () => {
  it("bears its company and model in both scopes, and is said to be no matter of the cast alone", async () => {
    const log = await source(answers(says([place(5)]), "resolved"));
    expect(summaryOf(log)!.reviews).toEqual([
      { nodeId: "c_a", role: "@a", outcome: "approved" },
      {
        nodeId: "c_b",
        role: "@b",
        outcome: "approved",
        standIn: { vendor: "google", model: "m-g" },
      },
    ]);
    for (const scope of ["full", "review"] as const) {
      const { reviews, text } = await compared(log, scope);
      expect(reviews).toBe(`  元の記録  c_a（@a） approved、c_b（@b） approved（${WHO}）`);
      const note = scope === "full" ? ofAll("@b は Google（m-g）") : NOTE;
      expect(text.split(note)).toHaveLength(2);
      expect(text.match(/配役だけの差ではありません/g)).toHaveLength(1);
    }
  });

  it("has findings of its own under its name", async () => {
    const other = says([place(5)]);
    const findings = other.findings.map((one) => ({ ...one, claim: "another flaw" }));
    const { side, finding } = await compared(
      await source(answers({ ...other, findings }, "resolved")),
      "review",
    );
    expect(side.groups[0]!.findings).toMatchObject([
      { nodeId: "c_b", standIn: { vendor: "google", model: "m-g" } },
    ]);
    expect(side.groups[0]!.findings[0]).not.toHaveProperty("foundBefore");
    expect(finding).toBe(`    元の記録  c_b（${WHO}）：major "another flaw"`);
  });

  it("names the company that found what it only says again", async () => {
    const { side, finding } = await compared(
      await source(answers(says([place(5)]), "persists")),
      "review",
    );
    expect(side.groups[0]!.findings[0]!.foundBefore).toEqual(["openai"]);
    expect(finding).toBe(
      `    元の記録  c_b（${WHO}、前に OpenAI が挙げた指摘の挙げ直しとみています）：major "it breaks"`,
    );
  });

  it("is told of where the role's own AI is back and only says it again", async () => {
    const spent: Array<string> = [];
    const again = (id: string): ReviewV1 => ({
      ...says([place(5)]),
      prior: [{ id, state: "persists", reason: "r" }],
    });
    const { log } = await councilWorld(
      rounds(seq(aiStep("m"), two("c"))),
      [
        () => void spent.push("o"),
        ["m"],
        ["c_a", "approved", none],
        ["c_b", "rejected", says([place(3)])],
        () => void spent.splice(0, 1),
        ["m"],
        ["c_a", "approved", none],
        ["c_b", "approved", again("r:x3.2:c_b#0")],
      ],
      {
        quota: true,
        spent,
        cast: { "@b": { ...own, fallback: bind("google", "agy", "g") } },
        trees: (scope) => `tree-${scope[0]?.kind === "loop" ? scope[0].iteration : 0}`,
      },
    );
    const { on, side, text, finding } = await compared(log, "review");
    // Its last answers are all of the cast, but a round before was not.
    const full = await compared(log, "full");
    expect(full.reviews).not.toContain("予備");
    expect(full.text.split(ofAll("@b は Google（m-g）"))).toHaveLength(2);
    expect(summaryOf(log)!.standIns).toEqual([{ role: "@b", vendor: "google", model: "m-g" }]);
    expect(on).not.toHaveProperty("standIns");
    expect(on.reviews.some(({ standIn }) => standIn !== undefined)).toBe(false);
    expect(side.groups[0]!.findings[0]).toMatchObject({ foundBefore: ["google"] });
    expect(finding).toBe(
      '    元の記録  c_b（前に Google が挙げた指摘の挙げ直しとみています）：major "it breaks"',
    );
    // Of that run alone, and not of the replays beside it.
    expect(text).toContain(NOTE);
    expect(text.match(/予備の AI が担当した審査/g)).toHaveLength(1);
  });

  it("changes nothing where its own AI gave it", async () => {
    const log = await source(answers(says([place(5)]), "persists"), false);
    for (const scope of ["full", "review"] as const) {
      const { text, on, side } = await compared(log, scope);
      expect(text).not.toContain("予備");
      expect(text).not.toContain("挙げ直し");
      expect(JSON.stringify([on, side.groups])).not.toMatch(/standIn|foundBefore/);
    }
    expect((await compared(log, "review")).finding).toBe('    元の記録  c_b：major "it breaks"');
  });

  it("is read of a run without review settings too", async () => {
    const log = (await source(answers(says([place(5)]), "persists"))).map((e) => {
      if (e.type !== "run.created") return e;
      const { review: _, ...data } = e.data;
      return { ...e, data };
    });
    const { side } = await compared(log, "review");
    expect(side.groups[0]!.findings[0]).toMatchObject({ standIn: { vendor: "google" } });
    // Nothing of a round before is known there, so nobody is said to have found it first.
    expect(side.groups[0]!.findings[0]).not.toHaveProperty("foundBefore");
  });
});

describe("another AI of the source run that a stand-in was", () => {
  it("is named by its role once, in the whole run's comparison", async () => {
    const spent = ["o"];
    const spare = { ...bind("google", "agy", "g"), model: "spare" };
    const { log } = await councilWorld(
      rounds(seq(aiStep("m"), two("c"))),
      [
        ["m"],
        ["c_a", "approved", none],
        ["c_b", "rejected", says([place(3)])],
        ["m"],
        ["c_a", "approved", none],
        ["c_b", "approved", none],
      ],
      {
        quota: true,
        spent,
        cast: { "@dev": { ...own, fallback: spare }, "@b": { ...own, fallback: spare } },
      },
    );
    const text = compareLines({
      id: "replay-1",
      caseId: "case-1",
      startedAt: 0,
      source: summaryOf(log)!,
      old: undefined,
      new: summaryOf(await replayed())!,
      casts: { old: {}, new: {} },
      earlier: [],
    }).join("\n");
    expect(text.split(ofAll("@dev は Google（spare）", "@b は Google（spare）"))).toHaveLength(2);
  });
});

describe("a role of the source run that went on with one stand-in after another", () => {
  it("names each of them", async () => {
    const spent = ["o"];
    const last = { ...bind("anthropic", "claude", "c"), model: "last" };
    const { log } = await councilWorld(
      rounds(seq(aiStep("m"), two("c"))),
      [
        ["m"],
        ["c_a", "approved", none],
        ["c_b", "rejected", says([place(3)])],
        () => void spent.push("g"),
        ["m"],
        ["c_a", "approved", none],
        ["c_b", "approved", none],
      ],
      {
        quota: true,
        spent,
        cast: {
          "@dev": { ...bind("anthropic", "claude", "c"), model: "writer" },
          "@b": { ...own, fallback: bind("google", "agy", "g", last) },
        },
      },
    );
    expect(summaryOf(log)!.standIns).toEqual([
      { role: "@b", vendor: "google", model: "m-g" },
      { role: "@b", vendor: "anthropic", model: "last" },
    ]);
  });
});

describe("an item that its map has no more", () => {
  it("is told from an item of another map that opened after it", async () => {
    const over = (id: string, council: string) =>
      map({ sourceId: id }, two(council), { id, keySelectorId: "path", maxItems: 4 });
    const { log } = await councilWorld(
      seq(aiStep("m"), over("one", "c"), over("other", "d"), gate),
      [["m"], ...["c_a", "c_b", "d_a", "d_b"].map((name): End => [`${name}@k1`, "approved", none])],
      { keys: ["k1"] },
    );
    expect(summaryOf(log)!.reviews.map(({ nodeId }) => nodeId)).toEqual([
      "c_a",
      "c_b",
      "d_a",
      "d_b",
    ]);
  });

  it("has no last answer in a comparison, and one that stayed has its own", async () => {
    const keys = ["k1", "k2"];
    const body = seq(
      aiStep("m"),
      map({ sourceId: "s" }, two("c"), { id: "each", keySelectorId: "path", maxItems: 4 }),
    );
    const all = (names: ReadonlyArray<string>, b: string): ReadonlyArray<End> =>
      names.flatMap((key): ReadonlyArray<End> => [
        [`c_a@${key}`, "approved", none],
        [`c_b@${key}`, b, b === "rejected" ? says([place(1)]) : none],
      ]);
    const { log } = await councilWorld(
      rounds(body),
      [
        ["m"],
        ...all(["k1", "k2"], "rejected"),
        () => void keys.splice(0, 2, "k1", "k3"),
        ["m"],
        ...all(["k1", "k3"], "approved"),
      ],
      {
        keys,
        trees: (scope) => `tree-${scope[0]?.kind === "loop" ? scope[0].iteration : 0}`,
      },
    );
    const { reviews, end } = summaryOf(log)!;
    expect(end._tag).toBe("gate");
    expect(
      reviews.map(({ nodeId, item, outcome }) => `${nodeId}@${item} ${outcome}`).sort(),
    ).toEqual(["c_a@k1 approved", "c_a@k3 approved", "c_b@k1 approved", "c_b@k3 approved"]);
  });
});
