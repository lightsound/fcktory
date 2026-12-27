import { describe, expect, it } from "@effect/vitest";
import { council } from "../../src/ir/council.ts";
import { map, par, seq, step } from "../../src/ir/dsl.ts";
import type { ReviewV1 } from "../../src/ir/findings.ts";
import type { Flow, StepDef } from "../../src/ir/types.ts";
import type { GateContext } from "../../src/schema/types.ts";
import { findingsBrief, findingsLines, toldAt } from "../../src/surface/findings.ts";
import { sayText } from "../../src/surface/held.ts";
import { formatGateCard, type GateCard, isGateView } from "../../src/surface/types.ts";
import {
  aiStep,
  type End,
  gate,
  inCouncil,
  eventsOf,
  place,
  says,
  two,
  councilWorld,
} from "../support/council-world.ts";
import { bind } from "../support/quota-world.ts";
import { customAi, STRICT_OBJ as S } from "../support/sim-plans.ts";

/* What a person is told at a Gate of what the councils found (docs/design/m4-council-replay.md §3). */

type Found = NonNullable<GateContext["findings"]>;
const ALL = "fcktory gate show g --run-id r --json";
/** What the Gate says of a run that went so. */
const shown = async (
  flow: Flow,
  ends: ReadonlyArray<End>,
  options: Parameters<typeof councilWorld>[2] = {},
) => {
  const { log } = await councilWorld(flow, ends, options);
  const { gateId, findings } = eventsOf(log, "gate.opened")[0]!.data;
  const told = toldAt(log, gateId);
  return { log, findings: findings!, told, text: findingsLines(findings!, told, ALL).join("\n") };
};
const three = council({
  id: "c",
  reviewers: { a: { role: "@a" }, b: { role: "@b" }, c: { role: "@c" } },
  timeoutMs: 60_000,
});
const simple = seq(aiStep("m"), two("c"), gate);
const finding = (
  line: number,
  claim: string,
  more: Partial<ReviewV1["findings"][number]> = {},
): ReviewV1["findings"][number] => ({
  ...place(line),
  severity: "major",
  claim,
  evidence: "e",
  ...more,
});
const review = (findings: ReviewV1["findings"], cleared: ReviewV1["cleared"] = []): ReviewV1 => ({
  findings,
  cleared,
  prior: [],
});
/** Those of `parts` in `text`, by where they stand. */
const order = (text: string, parts: ReadonlyArray<string>) =>
  parts.toSorted((a, b) => text.indexOf(a) - text.indexOf(b));
const section = (text: string, title: string) =>
  text.split("\n### ").find((part) => part.startsWith(title)) ?? "";

describe("what the reviews found, at a Gate", () => {
  it("stands contested, then grave of one company, then agreed, then the rest", async () => {
    const { text } = await shown(seq(aiStep("m"), three, gate), [
      ["m"],
      [
        "c_a",
        "approved",
        review([
          finding(1, "both said"),
          finding(3, "only one", { severity: "blocker" }),
          finding(5, "disputed", { severity: "minor" }),
          finding(7, "a trifle", { severity: "note" }),
        ]),
      ],
      [
        "c_b",
        "approved",
        review([finding(1, "said too")], [{ ...place(5), reason: "it is fine" }]),
      ],
      { fail: "c_c" },
    ]);
    const parts = [
      "結果が無い審査",
      "### 意見が割れた指摘",
      "disputed",
      "### 1 社だけが挙げた重い指摘",
      "only one",
      "### 2 社以上が同じ所を挙げた指摘",
      "both said",
      "### 1 社だけが挙げた軽い指摘",
      "a trifle",
    ];
    for (const part of parts) expect(text).toContain(part);
    expect(order(text, parts)).toEqual(parts);
    expect(section(text, "2 社以上")).toContain("said too");
    // Nothing a vote could be made of.
    expect(text).not.toMatch(/\d ?対 ?\d|多数|賛成|\d\/\d|安全です|問題ありません/);
  });

  it("tells who found it, where, in what words, and how they answered", async () => {
    const { text } = await shown(simple, [
      ["m"],
      [
        "c_a",
        "approved",
        review([
          finding(3, "nobody checks", {
            severity: "blocker",
            category: "security",
            evidence: "any caller",
            lines: { from: 3, to: 4, quote: "line 3;\nline 4;" },
          }),
          finding(1, "all of it", { lines: null }),
        ]),
      ],
      ["c_b", "approved", says([])],
    ]);
    expect(text).toContain("- 【止めるべき】安全性: a.ts の 3〜4 行");
    expect(text).toContain("【重い】正しさ: a.ts（ファイル全体）");
    expect(text).toContain('Anthropic の審査 c_a（答えは approved）: "nobody checks"');
    expect(text).toContain('根拠: "any caller"');
    expect(text).toContain("止めるべきと書きながら、先へ進める答えを出した審査があります");
  });

  it("says of a review that let it pass that it did not speak of it, not that it agreed", async () => {
    const { text } = await shown(simple, [
      ["m"],
      ["c_a", "approved", says([place(3)])],
      ["c_b", "approved", says([])],
    ]);
    expect(text).toContain(
      "OpenAI の審査 c_b は approved と答えましたが、この点には触れていません",
    );
    expect(text).not.toContain("Anthropic の審査 c_a は");
  });

  it.each([
    ["the whole file each", [finding(1, "x", { lines: null })], [finding(1, "y", { lines: null })]],
    [
      "one quote that has no place",
      [finding(3, "x")],
      [finding(3, "y", { lines: { from: 3, to: 3, quote: "not there" } })],
    ],
    ["another category", [finding(3, "x")], [finding(3, "y", { category: "security" })]],
  ])("never says a review was silent that found something in that file: %s", async (_, a, b) => {
    const { text } = await shown(simple, [
      ["m"],
      ["c_a", "approved", review(a)],
      ["c_b", "approved", review(b)],
    ]);
    expect(text).not.toContain("触れていません");
    expect(text).not.toContain("同じ指摘を挙げていません");
    expect(
      text.match(/同じファイルに別の指摘を挙げています（同じ問題かは確かめていません）/g),
    ).toHaveLength(2);
    const { lines, category } = b[0]!;
    expect(text).toContain(
      `OpenAI の審査 c_b は、同じファイルに別の指摘を挙げています（同じ問題かは確かめていません）: ${lines === null ? "全体" : "3 行"}（${category === "security" ? "安全性" : "正しさ"}）`,
    );
  });

  it("names three such places at most, and counts the rest; those of the group itself are none", async () => {
    const { text } = await shown(simple, [
      ["m"],
      ["c_a", "approved", review([finding(1, "z"), finding(3, "x")])],
      ["c_b", "approved", review([3, 5, 6, 7, 8].map((line) => finding(line, "y")))],
    ]);
    expect(text).toContain("）: 3 行（正しさ）、5 行（正しさ）、6 行（正しさ）、ほか 2 件");
    const part = section(text, "2 社以上が同じ所を挙げた指摘");
    expect(part).not.toContain("別の指摘を挙げています");
  });

  it("says that a review did not speak of it, where what it found is in another file", async () => {
    const { text } = await shown(simple, [
      ["m"],
      ["c_a", "approved", says([place(3)])],
      ["c_b", "approved", review([finding(3, "y", { path: "b.ts" })])],
    ]);
    expect(text).toContain(
      "OpenAI の審査 c_b は approved と答えましたが、この点には触れていません",
    );
    expect(text).not.toContain("別の指摘を挙げています");
  });

  it("tells what one that found it cleared there itself", async () => {
    const { text } = await shown(simple, [
      ["m"],
      ["c_a", "approved", says([place(3)])],
      ["c_b", "approved", review([finding(3, "y")], [{ ...place(3), reason: "looks fine" }])],
    ]);
    expect(section(text, "意見が割れた指摘")).toContain(
      'OpenAI の審査 c_b は、このファイルの 3 行を同じ観点で「問題なし」としています: "looks fine"',
    );
    // Neither is another that found something else there.
    expect(text).not.toContain("別の指摘を挙げています");
    // Of what they agree on, what one cleared elsewhere in the file is beside the point.
    const { text: agreed } = await shown(simple, [
      ["m"],
      ["c_a", "approved", says([place(3)])],
      ["c_b", "approved", says([place(3)], "major", [place(8)])],
    ]);
    expect(section(agreed, "2 社以上が同じ所を挙げた指摘")).not.toContain("「問題なし」");
  });

  it("claims no more of one company's reviews than that they alone found it", async () => {
    const same = council({
      id: "c",
      reviewers: { a: { role: "@a" }, b: { role: "@a" }, c: { role: "@b" } },
      timeoutMs: 60_000,
    });
    const { text } = await shown(seq(aiStep("m"), same, gate), [
      ["m"],
      ["c_a", "approved", says([place(3)])],
      ["c_b", "approved", says([place(3)])],
      ["c_c", "approved", says([], "major", [place(3)])],
    ]);
    expect(text).toContain("挙げたのは同じ会社の審査だけです。");
    expect(text).not.toContain("別の会社は確かめていません");
  });

  it("names the company a review that failed ran on, not its role's first choice", async () => {
    const cast = { "@b": bind("openai", "codex", "o", bind("google", "agy", "g")) };
    const { text } = await shown(
      seq(aiStep("n", { role: "@a" }), two("c"), gate),
      [["n"], ["c_a", "approved", says([])], { fail: "c_b" }],
      { quota: true, spent: ["o"], cast },
    );
    expect(text).toContain("- Google の審査 c_b: 時間切れ");
  });

  it("tells what another cleared, in its words and at the lines it named", async () => {
    const { text } = await shown(simple, [
      ["m"],
      ["c_a", "approved", review([finding(3, "x"), finding(8, "y")])],
      ["c_b", "approved", review([], [{ ...place(3), reason: "checked above" }])],
    ]);
    const line =
      'OpenAI の審査 c_b は、このファイルの 3 行を同じ観点で「問題なし」としています: "checked above"';
    expect(section(text, "意見が割れた指摘")).toContain(line);
    // Of the same file and category, but another place: said as it is, and never as silence.
    expect(section(text, "1 社だけが挙げた重い指摘")).toContain(line);
    expect(text).not.toContain("触れていません");
  });

  it("explains each mark", async () => {
    const same = council({
      id: "c",
      reviewers: { a: { role: "@a" }, b: { role: "@a" } },
      timeoutMs: 60_000,
    });
    const { text } = await shown(seq(aiStep("m"), same, gate), [
      ["m"],
      [
        "c_a",
        "approved",
        review([
          finding(3, "x"),
          finding(5, "p"),
          finding(5, "q", { category: "security" }),
          finding(1, "lost", { lines: { from: 1, to: 1, quote: "not there" } }),
        ]),
      ],
      ["c_b", "approved", says([place(3)])],
    ]);
    expect(text).toContain("挙げたのは同じ会社の審査だけです");
    expect(text).toContain("同じ場所か同じファイルに、別の指摘もあります");
    expect(text).toContain("引用された文の場所を 1 つに決められませんでした");
  });

  it("names a review that gave nothing, why, and that it is no approval", async () => {
    const { text } = await shown(simple, [
      ["m"],
      { fail: "c_a" },
      ["c_b", "approved", says([place(3)])],
    ]);
    const part = section(text, "結果が無い審査");
    expect(part).toContain("合格には数えていません");
    expect(part).toContain("- Anthropic の審査 c_a: 時間切れ");
    expect(section(text, "突き合わせる相手がいない審査")).toContain("- OpenAI の審査 c_b");
    expect(part).not.toContain("取り消");
  });

  it("tells one that another answer cut off from one that failed", async () => {
    const { text } = await shown(
      seq(aiStep("m"), par(inCouncil("c"), { id: "c", join: "any" }), gate),
      [["m"], ["c_a", "approved", says([place(3)])]],
    );
    const part = section(text, "結果が無い審査");
    expect(part).toContain("- OpenAI の審査 c_b: ほかの答えで先に決まったため、取り消しました");
    expect(part).not.toContain("時間切れ");
  });

  it("tells one that never began", async () => {
    const branches = {
      a: inCouncil("c").a,
      b: seq(aiStep("prep", { workspace: "readonly" }), inCouncil("c").b),
    };
    const { text } = await shown(
      seq(aiStep("m"), par(branches, { id: "c", join: "allSettled" }), gate),
      [["m"], { fail: "prep" }, ["c_a", "approved", says([])]],
    );
    expect(text).toContain("- OpenAI の審査 c_b: 始まりませんでした");
    expect(text).toContain("読めた審査からは、指摘が出ていません。");
  });

  it("names one of another form, its answer, and that it was compared with none", async () => {
    const other = step({
      ...customAi("free", "@b"),
      station: "council_room",
      workspace: "readonly",
      portJsonSchemas: { approved: S },
    } as StepDef);
    const { text } = await shown(
      seq(aiStep("m"), par({ ...inCouncil("c"), f: other }, { id: "c", join: "allSettled" }), gate),
      [["m"], ["free", "approved"], ["c_a", "approved", says([])], ["c_b", "approved", says([])]],
    );
    const part = section(text, "突き合わせられなかった審査");
    expect(part).toContain("- OpenAI の審査 free（答えは approved）");
    expect(part).toContain("指摘が無かったという意味ではありません");
  });

  it("tells each item of a map apart", async () => {
    const each = map({ sourceId: "s" }, two("c"), {
      id: "each",
      keySelectorId: "path",
      maxItems: 4,
    });
    const { text } = await shown(seq(aiStep("m"), each, gate), [
      ["m"],
      ["c_a@k1", "approved", says([place(1)])],
      ["c_b@k1", "approved", says([])],
      ["c_a@k2", "approved", says([])],
      { fail: "c_b@k2" },
    ]);
    expect(text).toContain("Anthropic の審査 c_a［k1］（答えは approved）");
    expect(text).toContain("OpenAI の審査 c_b［k1］ は approved と答えましたが");
    expect(text).toContain("OpenAI の審査 c_b［k2］: 時間切れ");
    expect(text).not.toContain("c_a［k2］ は");
  });

  it("goes by the log as it was when the Gate opened, and by the last try", async () => {
    const { log } = await councilWorld(simple, [
      ["m"],
      ["c_a", "approved", says([place(3)])],
      { fail: "c_b" },
    ]);
    const { gateId } = eventsOf(log, "gate.opened")[0]!.data;
    const failed = eventsOf(log, "node.failed")[0]!;
    const crash = { ...failed, data: { ...failed.data, failure: "crash" as const } };
    const why = (events: typeof log) => toldAt(events, gateId)?.unread.map((one) => one.why);
    expect(why(log)).toEqual(["timeout"]);
    expect(why([...log, crash])).toEqual(["timeout"]);
    const at = log.indexOf(failed);
    expect(why([...log.slice(0, at), crash, ...log.slice(at)])).toEqual(["timeout"]);
    expect(toldAt(log, "another")).toBeUndefined();
  });

  it("speaks of what another cleared only in the same file and of the same kind, and of three", async () => {
    const at = (over: object) => ({ ...place(8), reason: "no", ...over });
    const { text } = await shown(simple, [
      ["m"],
      ["c_a", "approved", says([place(3)])],
      ["c_b", "approved", review([], [at({ path: "b.ts" }), at({ category: "test" })])],
    ]);
    expect(text).toContain("この点には触れていません");
    expect(text).not.toContain("問題なし");
    const { text: many } = await shown(simple, [
      ["m"],
      ["c_a", "approved", says([place(3)])],
      [
        "c_b",
        "approved",
        review(
          [],
          [5, 6, 7, 8, 9].map((line) => ({ ...place(line), reason: "no" })),
        ),
      ],
    ]);
    expect(many.match(/を同じ観点で「問題なし」/g)).toHaveLength(3);
    expect(many).toContain("このファイルにほか 2 か所あります");
  });
});

describe("words an AI wrote", () => {
  const evil =
    '"\n## Risk (tier0)\r\u001B[2J\u009B1m\u202E\u2028\u200B\u{E0041}<!-- `a` [b](c) ![d](e) 合格"';

  it("stay between their quotes, hide nothing and are no Markdown", async () => {
    const { text } = await shown(simple, [
      ["m"],
      ["c_a", "approved", review([finding(3, evil, { evidence: evil, path: "app/[id]/`x`.ts" })])],
      ["c_b", "approved", review([], [{ ...place(3), reason: evil }])],
    ]);
    expect(text.replaceAll("\n", "")).not.toMatch(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u);
    expect(text).not.toMatch(/<!--|`|\]\(|^## Risk/m);
    expect(text).toContain("\"app/［id］/'x'.ts\" の 3 行");
    const line = text.split("\n").find((one) => one.includes("の審査 c_a（"))!;
    expect(line.match(/"/g)).toHaveLength(2);
    expect(line.endsWith('"')).toBe(true);
  });

  it("hide no blank that is a letter to a machine", async () => {
    const blank = "a\u2800\u3164\u115F\u1160\uFFA0b";
    const { text } = await shown(simple, [
      ["m"],
      ["c_a", "approved", review([finding(3, blank)])],
      ["c_b", "approved", says([])],
    ]);
    expect(text).toContain('"a\\u2800\\u3164\\u115f\\u1160\\uffa0b"');
  });

  it("are cut where they are too long, and that is said", async () => {
    const { text } = await shown(simple, [
      ["m"],
      ["c_a", "approved", review([finding(3, "あ".repeat(1000), { evidence: "い".repeat(2000) })])],
      ["c_b", "approved", says([])],
    ]);
    expect(text).toContain(`"${"あ".repeat(1000)}"\n`);
    expect(text).toContain(`${"い".repeat(300)}…"（長いので途中まで）`);
    expect(text).not.toContain("い".repeat(301));
  });
});

describe("more than fits", () => {
  const many = (n: number, severity: ReviewV1["findings"][number]["severity"], name: string) =>
    review(
      Array.from({ length: n }, (_, i) => finding(1, `${name}${i}.`, { lines: null, severity })),
    );
  const flow = seq(aiStep("m"), two("c"), two("d"), gate);

  it("keeps every grave one, beyond the 100 groups the record lists", async () => {
    const { text, findings } = await shown(flow, [
      ["m"],
      ["c_a", "approved", many(70, "major", "x")],
      ["c_b", "approved", says([])],
      ["d_a", "approved", many(70, "blocker", "y")],
      ["d_b", "approved", says([])],
    ]);
    expect(findings.more).toBe(40);
    for (let i = 0; i < 70; i += 1) {
      expect(text).toContain(`"x${i}."`);
      expect(text).toContain(`"y${i}."`);
    }
    expect(text).not.toMatch(/ほか \d+ 件/);
    expect(text.match(/別の AI には確かめさせていません/g)).toHaveLength(140);
  });

  it("says of none beyond the 100 that the others were silent, for the record has no word of it", async () => {
    const { text, findings } = await shown(flow, [
      ["m"],
      ["c_a", "approved", many(100, "major", "x")],
      ["c_b", "approved", says([])],
      ["d_a", "approved", review([finding(3, "left out", { severity: "note" })])],
      ["d_b", "approved", review([finding(3, "left out", { severity: "note" })])],
    ]);
    expect(findings.more).toBe(1);
    const part = section(text, "2 社以上");
    expect(part).toContain('"left out"');
    expect(part).not.toContain("触れていません");
    expect(part).toContain("記録の上限（100 件）を超えた分");
  });

  it("counts the light ones it leaves out, and says how to read them", async () => {
    const { text } = await shown(simple, [
      ["m"],
      ["c_a", "approved", many(23, "minor", "x")],
      ["c_b", "approved", says([])],
    ]);
    expect(text.match(/"x\d+\."/g)).toHaveLength(20);
    expect(text).toContain(`ほか 3 件。全部を見るには: ${ALL}`);
  });
});

describe("without the log", () => {
  it("still names what was found and who gave nothing, and says where the words are", async () => {
    const { findings } = await shown(simple, [
      ["m"],
      ["c_a", "approved", says([place(3)], "blocker")],
      { fail: "c_b" },
    ]);
    const text = findingsLines(findings, undefined, ALL).join("\n");
    expect(text).toContain("### 1 社だけが挙げた指摘");
    expect(text).toContain(findings.solo[0]!);
    expect(text).toContain("- 審査 c_b");
    expect(text).toContain("合格には数えていません");
    expect(text).toContain("--state-dir");
  });
});

describe("a review that ended by itself", () => {
  it("is told of with what its CLI said last, as the log has it", async () => {
    const detail = "exit code 1; stderr: Error: no \n<b>`x`\u202e";
    const { log } = await councilWorld(seq(aiStep("m"), two("c"), gate), [
      ["m"],
      ["c_a", "approved", says([])],
      { fail: "c_b", why: "crash", detail },
    ]);
    const failed = eventsOf(log, "node.failed")[0]!;
    expect(failed.data.detail).toMatch(/^exit code 1; stderr: Error: no/);
    expect(failed.data.detail).not.toMatch(/[\n\u202e]/);
    const { gateId, findings } = eventsOf(log, "gate.opened")[0]!.data;
    const text = findingsLines(findings!, toldAt(log, gateId), "all").join("\n");
    expect(text).toMatch(/OpenAI の審査 c_b: 異常終了（"exit code 1; stderr: Error: no .*"）/);
    expect(text).not.toContain("<b>");
  });
});

describe("the card", () => {
  const card = (more: Partial<GateCard> = {}): GateCard => ({
    runId: "r",
    gateId: "g",
    nodeId: "g",
    scope: [],
    status: "open",
    port: null,
    selectedKey: null,
    missing: {
      parts: [{ nodeId: "z", scope: [], why: "reserve", vendor: "openai", model: "o" }],
    },
    sharedVendors: ["openai"],
    risk: { tier: "tier0", reasons: [], changedPaths: [], deletedPaths: [], protectedHits: [] },
    ...more,
  });
  const NONE: Found = {
    v: 1,
    agreed: [],
    solo: [],
    contested: [],
    groups: [],
    unread: [{ nodeId: "c_b", scope: [] }],
    unstructured: [],
  };

  it("has them after who is missing and before the risk, at the lowest too", () => {
    const text = formatGateCard(card({ findings: NONE }), { stateDir: "/a b" });
    const parts = [
      "## 欠けた審査",
      "## Same company",
      "## AI の審査が挙げた指摘",
      "c_b",
      "## Risk",
    ];
    for (const part of parts) expect(text).toContain(part);
    expect(order(text, parts)).toEqual(parts);
    expect(formatGateCard(card())).not.toContain("AI の審査");
  });

  it("gives the command that shows all as it can be run", async () => {
    const solo = Array.from({ length: 21 }, (_, i) => `e#${i}`);
    const told = {
      groups: solo.map((id) => ({
        id,
        kind: "solo" as const,
        marks: [],
        members: [
          {
            by: {
              nodeId: "c_a",
              scope: [],
              vendor: "openai" as const,
              port: "approved",
              advances: true,
            },
            finding: finding(1, "x", { severity: "note" }),
          },
        ],
        others: [],
      })),
      unread: [],
      unstructured: [],
      alone: [],
      preexisting: "reject" as const,
      sentBackForOld: [],
    };
    const text = formatGateCard(card({ findings: { ...NONE, solo }, told }), { stateDir: "/a b" });
    expect(text).toContain(
      "全部を見るには: fcktory gate show g --run-id r --json --state-dir '/a b'",
    );
  });

  it("is told in the run's own line in a few words", () => {
    const found = { ...NONE, solo: ["x#0"], contested: ["y#0", "z#0"] };
    const brief = findingsBrief(found);
    expect(brief).toContain("意見が割れた指摘 2 件");
    expect(brief).toContain("1 社だけの指摘 1 件");
    expect(brief).toContain("結果が無い審査 1 件（合格に数えていません）");
    expect(brief).not.toContain("2 社以上");
    expect(sayText({ event: "gate.opened", findings: found })).toBe(
      `gate.opened: 審査の指摘=[${brief}]`,
    );
    expect(findingsBrief({ ...NONE, unread: [] })).toBe("読めた審査からは出ていません");
  });

  it("is taken from a snapshot only in its own shape", () => {
    const view = { status: "open", nodeId: "g", port: null, selectedKey: null, scope: [] };
    const ok = (findings: unknown) => isGateView({ ...view, findings });
    const group = { kind: "solo", members: ["x#0"] };
    expect(ok(undefined)).toBe(true);
    expect(ok(NONE)).toBe(true);
    expect(ok({ ...NONE, groups: [{ ...group, marks: ["near"] }], more: 1 })).toBe(true);
    expect(ok({ ...NONE, groups: Array.from({ length: 100 }, () => group) })).toBe(true);
    for (const bad of [
      null,
      {},
      { ...NONE, v: 2 },
      { ...NONE, v: undefined },
      { ...NONE, agreed: [1] },
      { ...NONE, solo: undefined },
      { ...NONE, contested: "x" },
      { ...NONE, groups: undefined },
      { ...NONE, groups: Array.from({ length: 101 }, () => group) },
      { ...NONE, groups: [{ ...group, kind: "x" }] },
      { ...NONE, groups: [{ ...group, members: [] }] },
      { ...NONE, groups: [{ ...group, members: [1] }] },
      { ...NONE, groups: [{ ...group, marks: ["x"] }] },
      { ...NONE, more: 0 },
      { ...NONE, unread: undefined },
      { ...NONE, unread: [{ nodeId: 1, scope: [] }] },
      { ...NONE, unstructured: [{ nodeId: "x", scope: [{}] }] },
    ])
      expect(ok(bad), JSON.stringify(bad)).toBe(false);
  });
});
