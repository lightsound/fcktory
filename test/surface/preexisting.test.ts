import { describe, expect, it } from "@effect/vitest";
import { council } from "../../src/ir/council.ts";
import { loop, seq } from "../../src/ir/dsl.ts";
import { FINDINGS_V1, type ReviewV1 } from "../../src/ir/findings.ts";
import type { Flow } from "../../src/ir/types.ts";
import { renderPrompt } from "../../src/sandbox/claude/prompt.ts";
import { findingsLines, toldAt } from "../../src/surface/findings.ts";
import {
  aiStep,
  councilWorld,
  type End,
  eventsOf,
  gate,
  place,
  REVIEW,
  type Severity,
  says,
  two,
} from "../support/council-world.ts";

/*
 * Flaws a review thinks were there before the change (docs/design/m4-council-replay.md §7): told
 * apart at a Gate, and never by themselves a reason to take one answer for another.
 */

type Origin = ReviewV1["findings"][number]["origin"];
const found = (line: number, origin: Origin, severity: Severity = "major"): ReviewV1 => {
  const { findings, ...rest } = says([place(line)], severity);
  return { ...rest, findings: findings.map((f) => ({ ...f, claim: `line ${line}`, origin })) };
};
const none = says([]);
/** Findings of several, as one review's. */
const all = (...some: ReadonlyArray<ReviewV1>): ReviewV1 => ({
  ...none,
  findings: some.flatMap(({ findings }) => findings),
});
/** Blockers of the change, on so many lines from the first: the record has room for 100 groups. */
const crowd = (length: number) =>
  all(...Array.from({ length }, (_, i) => found(i + 1, "change", "blocker")));
const LONG = {
  files: () => ({ "a.ts": Array.from({ length: 120 }, (_, i) => `line ${i + 1};`).join("\n") }),
};
const simple = seq(aiStep("m"), two("c"), gate);
const OLD = "前からあった欠陥（審査の AI の見立て）";
const PASSED_OLD =
  "差し戻しの理由になる設定ですが、これを挙げながら先へ進める答えを出した審査があります";
const GRAVE = "1 社だけが挙げた重い指摘";
const shown = async (
  ends: ReadonlyArray<End>,
  preexisting: "reject" | "note" | undefined,
  flow: Flow = simple,
  options: Parameters<typeof councilWorld>[2] = {},
) => {
  const review = { ...REVIEW, ...(preexisting === undefined ? {} : { preexisting }) };
  const world = await councilWorld(flow, ends, { ...options, review });
  const { gateId, findings } = eventsOf(world.log, "gate.opened")[0]!.data;
  const text = findingsLines(findings!, toldAt(world.log, gateId), "all").join("\n");
  const section = (title: string) =>
    text.split("\n### ").find((part) => part.startsWith(title)) ?? "";
  return { ...world, text, section };
};

/** One round, then a Gate, though the work was sent back. */
const ONCE = loop(
  { id: "L", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 2, onExhausted: gate },
  seq(aiStep("m"), two("c")),
  { repeatOn: ["rejected"] },
);

describe("a flaw from before the change", () => {
  it("has a part of its own at the Gate, and is in no other", async () => {
    const { section } = await shown(
      [
        ["m"],
        ["c_a", "approved", found(1, "preexisting")],
        ["c_b", "approved", found(5, "change")],
      ],
      "note",
    );
    expect(section(OLD)).toContain("line 1");
    expect(section(OLD)).not.toContain("line 5");
    expect(section(OLD)).toContain("差し戻しの理由にしない設定");
    expect(section(GRAVE)).toContain("line 5");
    expect(section(GRAVE)).not.toContain("line 1");
  });

  it("is not said to be a reason to send back where all there is of it is light", async () => {
    const light = found(1, "preexisting", "note");
    const { section } = await shown(
      [["m"], ["c_a", "approved", light], ["c_b", "approved", none]],
      "reject",
    );
    expect(section(OLD)).toContain("line 1");
    expect(section(OLD)).not.toContain("まだ残っています");
    expect(section(OLD)).toContain("差し戻しの理由にはしていません");
    const noted = await shown(
      [["m"], ["c_a", "approved", light], ["c_b", "approved", none]],
      "note",
    );
    expect(noted.section(OLD)).toContain("差し戻しの理由にしない設定");
  });

  it("is said to be a reason to send back where it is, in a run from before the setting too", async () => {
    const ends = [["m"], ["c_a", "approved", found(1, "preexisting")], ["c_b", "approved", none]];
    for (const setting of ["reject", undefined] as const) {
      const { section } = await shown(ends as unknown as ReadonlyArray<End>, setting);
      expect(section(OLD)).toContain("差し戻しの理由になる設定");
      expect(section(OLD)).toContain("line 1");
      expect(section(OLD)).toContain(PASSED_OLD);
    }
  });

  it("is let pass without a word where that is the setting, or where it is a light one", async () => {
    const of = async (severity: Severity, setting: "reject" | "note") =>
      (
        await shown(
          [
            ["m"],
            ["c_a", "approved", found(1, "preexisting", severity)],
            ["c_b", "approved", none],
          ],
          setting,
        )
      ).text;
    expect(await of("major", "note")).not.toContain(PASSED_OLD);
    expect(await of("minor", "reject")).not.toContain(PASSED_OLD);
  });

  it("is one of the change's as soon as one that found it says so, or does not say", async () => {
    for (const other of ["change", undefined] as const) {
      const { section, text } = await shown(
        [["m"], ["c_a", "approved", found(1, "preexisting")], ["c_b", "approved", found(1, other)]],
        "note",
      );
      expect(section(OLD)).toBe("");
      expect(section("2 社以上")).toContain("line 1");
      expect(text).toContain("前からあった欠陥かどうかで、審査の見立てが割れています");
    }
  });

  it("is of one mind where all that found it say it was there before", async () => {
    const both = found(1, "preexisting");
    const { section, text } = await shown(
      [["m"], ["c_a", "approved", both], ["c_b", "approved", both]],
      "note",
    );
    expect(section(OLD)).toContain("line 1");
    expect(section("2 社以上")).toBe("");
    expect(text).not.toContain("見立てが割れています");
  });

  it("keeps what is to be known of it there: that reviews disagree, and how it was looked at again", async () => {
    const clear = says([], "major", [place(1)]);
    const { section } = await shown(
      [["m"], ["c_a", "approved", found(1, "preexisting")], ["c_b", "approved", clear]],
      "note",
    );
    expect(section("意見が割れた")).toBe("");
    expect(section(OLD)).toContain("「問題なし」としています");
  });

  it("is no slip of a review that let it pass where that is the setting, and is one elsewhere", async () => {
    const slip = "止めるべきと書きながら";
    const of = (origin: Origin, setting: "reject" | "note") =>
      shown(
        [["m"], ["c_a", "approved", found(1, origin, "blocker")], ["c_b", "approved", none]],
        setting,
      );
    expect((await of("preexisting", "note")).text).not.toContain(slip);
    expect((await of("preexisting", "reject")).text).toContain(slip);
    expect((await of("change", "note")).text).toContain(slip);
    // A grave one of the change that was let pass is not passed over in silence.
    const grave = await shown(
      [["m"], ["c_a", "approved", found(1, "change", "major")], ["c_b", "approved", none]],
      "note",
    );
    expect(grave.text).toContain("変更が原因の重い指摘を挙げながら、先へ進める答えを出した");
  });

  it("sends the work back all the same when a review rejects for it alone, and that is said", async () => {
    const ends = (origin: Origin): ReadonlyArray<End> => [
      ["m"],
      ["c_a", "rejected", found(1, origin)],
      ["c_b", "approved", none],
    ];
    const said = "前からあった欠陥だけを挙げて差し戻しました";
    const { log, text } = await shown(ends("preexisting"), "note", ONCE);
    // The only way to this Gate is the loop's end, when the work was sent back and no round is left.
    expect(eventsOf(log, "gate.opened")).toHaveLength(1);
    const ports = eventsOf(log, "node.completed").map(({ nodeId, data }) => [nodeId, data.port]);
    expect(ports).toContainEqual(["c_a", "rejected"]);
    expect(text).toContain(said);
    expect((await shown(ends("preexisting"), "reject", ONCE)).text).not.toContain(said);
    expect((await shown(ends("change"), "note", ONCE)).text).not.toContain(said);
    // One that named nothing at all named no such flaw either.
    const bare: ReadonlyArray<End> = [["m"], ["c_a", "rejected", none], ["c_b", "approved", none]];
    expect((await shown(bare, "note", ONCE)).text).not.toContain(said);
  });

  it("is one of the change's where the record had no room to say who else found it", async () => {
    // Whichever of the two reviews comes first in a group, one of the groups begins with an old one.
    const { text, section, log } = await shown(
      [
        ["m"],
        ["c_a", "rejected", all(crowd(98), found(101, "preexisting"), found(102, "change"))],
        [
          "c_b",
          "approved",
          all(
            ...[103, 104].map((line) => found(line, "change", "blocker")),
            found(101, "change"),
            found(102, "preexisting"),
          ),
        ],
      ],
      "note",
      ONCE,
      LONG,
    );
    expect(eventsOf(log, "gate.opened")[0]!.data.findings).toMatchObject({ more: 2 });
    expect(section(OLD)).toBe("");
    expect(section("2 社以上")).toContain("line 101");
    expect(section("2 社以上")).toContain("line 102");
    expect(text.match(/変更が原因の欠陥として扱っています/g)).toHaveLength(1);
  });

  it("is not said to be all a review rejected for, where the record dropped the rest of it", async () => {
    const { text, log } = await shown(
      [
        ["m"],
        [
          "c_a",
          "rejected",
          all(found(105, "preexisting", "blocker"), found(101, "change", "minor")),
        ],
        ["c_b", "approved", all(crowd(99), found(101, "change"))],
      ],
      "note",
      ONCE,
      LONG,
    );
    expect(eventsOf(log, "gate.opened")[0]!.data.findings).toMatchObject({ more: 1 });
    expect(text).not.toContain("前からあった欠陥だけを挙げて差し戻しました");
  });

  it("comes before the light ones where it is a grave one, and the grave first", async () => {
    const LIGHT = "1 社だけが挙げた軽い指摘";
    const of = (...some: ReadonlyArray<ReviewV1>) =>
      shown([["m"], ["c_a", "approved", all(...some)], ["c_b", "approved", none]], "note");
    const light = found(3, "change", "minor");
    const grave = await of(light, found(5, "preexisting", "major"));
    expect(grave.section(OLD)).toContain("line 5");
    expect(grave.text.indexOf(OLD)).toBeLessThan(grave.text.indexOf(LIGHT));
    expect(grave.text.split(`### ${OLD}`)).toHaveLength(2);
    const slight = await of(light, found(5, "preexisting", "minor"));
    expect(slight.section(OLD)).toContain("line 5");
    expect(slight.text.indexOf(OLD)).toBeGreaterThan(slight.text.indexOf(LIGHT));
    // A light one that reviews disagree on is no reason to have to look for the grave one.
    const { section } = await shown(
      [
        ["m"],
        ["c_a", "approved", all(found(1, "preexisting", "minor"), found(5, "preexisting"))],
        ["c_b", "approved", says([], "major", [place(1)])],
      ],
      "note",
    );
    expect(section(OLD).indexOf("line 5")).toBeLessThan(section(OLD).indexOf("line 1"));
  });

  it("is to be mended as the change's where the reviews disagree, however short it is told", async () => {
    const told = async (a: Origin, b: Origin, claim: string) => {
      const worded = (origin: Origin) => {
        const some = all(...Array.from({ length: 30 }, (_, i) => found(i + 1, origin)));
        return { ...some, findings: some.findings.map((f) => ({ ...f, claim })) };
      };
      const { stage } = await councilWorld(
        seq(aiStep("m"), two("c"), aiStep("n")),
        [["m"], ["c_a", "approved", worded(a)], ["c_b", "approved", worded(b)]],
        { ...LONG, review: { ...REVIEW, preexisting: "note" } },
      );
      const { findings } = stage.asked.get("n")!.input;
      const text = renderPrompt({
        instruction: "x",
        mcpServer: "f",
        ports: {},
        input: { ports: [], checks: [], findings: findings! },
      });
      const lines = text.split("\n").filter((line) => line.startsWith('{"kind"'));
      expect(lines.length).toBeGreaterThan(9);
      expect(lines.some((line) => line.includes("alsoFoundBy"))).toBe(claim !== "short");
      return { text, lines };
    };
    const claims = ["short", "long ".repeat(200)];
    for (const [a, b] of [
      ["preexisting", "change"],
      ["change", "preexisting"],
      ["preexisting", undefined],
    ] as const)
      for (const claim of claims) {
        const { text, lines } = await told(a, b, claim);
        for (const line of lines) {
          expect(line).not.toContain('"preexisting"');
          expect(line).toContain('"originDisputed":true');
        }
        expect(text).toMatch(/`originDisputed`[^\n]*mend it as one the change made/);
        // The reviews above say `origin` in words of their own.
        expect(text).toMatch(/Only the marks here count[^\n]*`origin`/);
      }
    for (const claim of claims)
      for (const line of (await told("preexisting", "preexisting", claim)).lines) {
        expect(line).toContain('"preexisting":true');
        expect(line).not.toContain("originDisputed");
      }
  });

  it("is told of to the AI that mends, with what the setting asks of it", async () => {
    const { log: _, stage } = await councilWorld(
      seq(aiStep("m"), two("c"), aiStep("n")),
      [["m"], ["c_a", "approved", found(1, "preexisting")], ["c_b", "approved", none]],
      { review: { ...REVIEW, preexisting: "note" } },
    );
    const { findings } = stage.asked.get("n")!.input;
    expect(findings).toMatchObject({ preexisting: "note" });
    const say = (setting: "reject" | "note") =>
      renderPrompt({
        instruction: "x",
        mcpServer: "f",
        ports: {},
        input: { ports: [], checks: [], findings: { ...findings!, preexisting: setting } },
      });
    expect(say("note")).toContain('"preexisting":true');
    expect(say("note")).toMatch(/`preexisting`[^\n]*leave it as it is/);
    expect(say("reject")).toMatch(/`preexisting`[^\n]*mend it too/);
  });

  it("is told of nowhere in a run whose reviews had no word for it", async () => {
    const flow = two("c") as Extract<Flow, { readonly _tag: "par" }>;
    const ports = { approved: FINDINGS_V1, rejected: FINDINGS_V1 };
    const branches = Object.fromEntries(
      Object.entries(flow.branches).map(([name, one]) => {
        const { def } = one as Extract<Flow, { readonly _tag: "step" }>;
        return [name, { _tag: "step", def: { ...def, portJsonSchemas: ports } } as Flow];
      }),
    );
    const { text, section } = await shown(
      [["m"], ["c_a", "approved", says([place(1)])], ["c_b", "approved", none]],
      undefined,
      seq(aiStep("m"), { ...flow, branches }, gate),
    );
    expect(section(GRAVE)).toContain("a.ts の 1 行");
    expect(text).not.toMatch(/前からあった/);
  });
});

describe("the form of a review", () => {
  it("asks of each finding whether it was there before", () => {
    const text = JSON.stringify(
      council({ id: "c", reviewers: { a: { role: "@a" } }, timeoutMs: 1 }),
    );
    expect(text).toContain('"origin":{"type":"string","enum":["change","preexisting"]}');
  });
});
