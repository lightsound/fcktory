import { describe, expect, it } from "@effect/vitest";
import { loop, seq } from "../../src/ir/dsl.ts";
import type { ReviewV1 } from "../../src/ir/findings.ts";
import type { Cast, Flow } from "../../src/ir/types.ts";
import { verify } from "../../src/ir/verify.ts";
import { findingsLines, toldAt } from "../../src/surface/findings.ts";
import { sayText } from "../../src/surface/held.ts";
import { endOf } from "../../src/surface/stops.ts";
import {
  aiStep,
  councilWorld,
  type End,
  eventsOf,
  gate,
  idsOf,
  inCouncil,
  place,
  REVIEW,
  says,
  two,
} from "../support/council-world.ts";
import { bind } from "../support/quota-world.ts";

/* Whose a finding is once its review went on with another company (m4-council-replay.md §2, 2). */

const ACCOUNT = { openai: "o", google: "g", anthropic: "c" } as const;
type Company = keyof typeof ACCOUNT;
const claude = bind("anthropic", "claude", "c");
const cast: Cast = {
  "@a": { ...claude, model: "another" },
  "@b": bind("openai", "codex", "o", bind("google", "agy", "g", claude)),
  // An account that never runs out here.
  "@dev": { ...claude, model: "writer" },
};
/** Asks all three, in this order, until one answers. */
const all = verify({
  id: "v",
  roles: [{ role: "@vb" }, { role: "@vc" }, { role: "@va" }],
  timeoutMs: 60_000,
});
const ASKED: Readonly<Record<string, Company>> = {
  v_1: "openai",
  v_2: "google",
  v_3: "anthropic",
};
const none = says([]);
type Word = readonly [round: number, state: "resolved" | "persists", number?: number | string];

/** The words of `c_b` in one round: what it finds, each in words of its own, and its answers. */
const word = (
  round: number,
  places: ReadonlyArray<Parameters<typeof place>>,
  answers: ReadonlyArray<Word> = [],
  claim = `as round ${round} says it`,
): ReviewV1 => ({
  ...says(places.map((at) => place(...at))),
  findings: says(places.map((at) => place(...at))).findings.map((one) => ({ ...one, claim })),
  prior: answers.map(([of, state, number = 0]) => ({
    id: `r:x${of * 3}.2:c_b#${number}`,
    state,
    reason: "r",
  })),
});

/** A run whose `c_b` is of these companies in turn, and says these; the Gate comes after the last. */
const run = async (
  rounds: ReadonlyArray<readonly [Company, ReviewV1]>,
  {
    last = seq(all, gate) as Flow,
    ends = [] as ReadonlyArray<End>,
    body = two("c") as Flow,
    hasPeer = true,
    /** Whether each round writes something new. */
    isWritten = true,
  } = {},
) => {
  const spent: Array<string> = [];
  const max = rounds.length;
  const once = loop(
    { id: "L", maxAuto: max, maxHuman: 0, maxTotal: max, stallFingerprints: 9, onExhausted: last },
    seq(aiStep("m"), body),
    { repeatOn: ["rejected"] },
  );
  const world = await councilWorld(
    once,
    [
      ...rounds.flatMap(([company, says_], i): ReadonlyArray<End> => {
        const order: ReadonlyArray<Company> = ["openai", "google", "anthropic"];
        return [
          () =>
            void spent.splice(
              0,
              spent.length,
              ...order.slice(0, order.indexOf(company)).map((one) => ACCOUNT[one]),
            ),
          ["m"],
          ...(hasPeer ? [["c_a", "approved", none] as const] : []),
          ...(i === max - 1 ? [() => void spent.splice(0, spent.length)] : []),
          ["c_b", says_.findings.length === 0 ? "approved" : "rejected", says_],
        ];
      }),
      ...ends,
    ],
    {
      quota: true,
      spent,
      cast,
      review: { ...REVIEW, stopWhenUnchanged: 9 },
      trees: (scope) => `tree-${isWritten && scope[0]?.kind === "loop" ? scope[0].iteration : 0}`,
    },
  );
  const { log, stage } = world;
  // That the rounds ran on whom the test says.
  expect(
    eventsOf(log, "node.started").flatMap((e) =>
      e.nodeId === "c_b" && e.execId !== undefined ? [e.data.binding?.vendor] : [],
    ),
  ).toEqual(rounds.map(([company]) => company));
  const opened = eventsOf(log, "gate.opened")[0]!.data;
  const text =
    opened.findings === undefined
      ? ""
      : findingsLines(opened.findings, toldAt(log, opened.gateId), "all").join("\n");
  return {
    log,
    text,
    told: toldAt(log, opened.gateId),
    /** Which companies were asked of which findings of the last round. */
    asked: Object.fromEntries(
      Object.entries(ASKED).flatMap(([name, company]) => {
        const ids = stage.asked.get(name)?.input.toVerify?.map(({ id }) => id.split("#")[1]);
        return ids === undefined ? [] : [[company, ids]];
      }),
    ),
    part: (title: string) => text.split("\n### ").find((one) => one.startsWith(title)) ?? "",
    line: sayText({ event: "run.result", status: "completed", ...endOf(log) }),
    end: endOf(log),
  };
};
const answered = (name: string, round: number, ...numbers: ReadonlyArray<number>): End => [
  name,
  "checked",
  {
    verdicts: numbers.map((n) => ({
      id: `r:x${round * 3}.2:c_b#${n}`,
      answer: "refuted",
      reason: "why",
    })),
  },
];
const NOBODY = "確かめていません。挙げた会社とは別の AI が、確かめる係にいません。";

describe("a finding that a review lists again on another company's AI", () => {
  it("is asked of neither of them", async () => {
    const { asked, text } = await run(
      [
        ["openai", word(1, [[5]])],
        ["google", word(2, [[7]], [[1, "persists"]])],
      ],
      { ends: [answered("v_3", 2, 0)] },
    );
    expect(asked).toEqual({ anthropic: ["0"] });
    expect(text).toContain("Anthropic の AI v_3 は「問題ではない」と答えました");
  });

  it("is so in the same words, and where nothing was answered of it", async () => {
    for (const again of [
      word(2, [[5]], [[1, "persists"]], "as round 1 says it"),
      word(2, [[5]], [[1, "resolved"]], "as round 1 says it"),
      word(2, [[7]]),
    ])
      expect(
        (
          await run(
            [
              ["openai", word(1, [[5]])],
              ["google", again],
            ],
            { ends: [answered("v_3", 2, 0)] },
          )
        ).asked,
      ).toEqual({ anthropic: ["0"] });
  });

  it("is so back on the first of them, whom nobody would ask of the second's", async () => {
    const { asked } = await run(
      [
        ["openai", word(1, [[5]])],
        ["google", word(2, [[7]], [[1, "persists"]])],
        [
          "openai",
          word(
            3,
            [[6]],
            [
              [1, "persists"],
              [2, "persists"],
            ],
          ),
        ],
      ],
      { ends: [answered("v_3", 3, 0)] },
    );
    expect(asked).toEqual({ anthropic: ["0"] });
  });

  it("is so through one that spoke only of the second's, and said when nobody is left", async () => {
    const { asked, text } = await run([
      ["openai", word(1, [[5]])],
      ["google", word(2, [[7]], [[1, "persists"]])],
      [
        "anthropic",
        word(
          3,
          [[8]],
          [
            [1, "resolved"],
            [2, "persists"],
          ],
        ),
      ],
    ]);
    expect(asked).toEqual({});
    expect(text).toContain(NOBODY);
  });

  it("is so though its file has another name now", async () => {
    const { asked } = await run(
      [
        ["openai", word(1, [[5]])],
        ["google", word(2, [[5, { path: "b.ts" }]], [[1, "persists"]])],
      ],
      { ends: [answered("v_3", 2, 0)] },
    );
    expect(asked).toEqual({ anthropic: ["0"] });
  });

  it("is told from what the second found itself: elsewhere, or once the first was mended", async () => {
    const elsewhere = await run(
      [
        ["openai", word(1, [[5]])],
        ["google", word(2, [[5], [3, { path: "b.ts" }]], [[1, "persists"]])],
      ],
      { ends: [answered("v_1", 2, 1), answered("v_3", 2, 0)] },
    );
    expect(elsewhere.asked).toEqual({ openai: ["1"], anthropic: ["0"] });
    const mended = await run(
      [
        ["openai", word(1, [[5]])],
        ["google", word(2, [[7]], [[1, "resolved"]])],
      ],
      { ends: [answered("v_1", 2, 0)] },
    );
    expect(mended.asked).toEqual({ openai: ["0"] });
  });

  it("is so said to be mended and listed again in the same words, whatever else it is now", async () => {
    const same = "as round 1 says it";
    const again = (over: object): ReviewV1 => {
      const said = word(2, [[5]], [[1, "resolved"]], same);
      return { ...said, findings: said.findings.map((one) => ({ ...one, ...over })) };
    };
    for (const second of [
      again({ category: "data_loss" }),
      again({ origin: "preexisting" }),
      again({ severity: "blocker" }),
      word(2, [[8]], [[1, "resolved"]], same),
    ])
      expect(
        (
          await run(
            [
              ["openai", word(1, [[5]])],
              ["google", second],
            ],
            { ends: [answered("v_3", 2, 0)] },
          )
        ).asked,
      ).toEqual({ anthropic: ["0"] });
    // The same words of another file are of that file.
    const { asked } = await run(
      [
        ["openai", word(1, [[5]])],
        ["google", word(2, [[5, { path: "b.ts" }]], [[1, "resolved"]], same)],
      ],
      { ends: [answered("v_1", 2, 0)] },
    );
    expect(asked).toEqual({ openai: ["0"] });
  });

  it("is so in the words of one that was over some rounds before", async () => {
    const { asked } = await run(
      [
        ["openai", word(1, [[5]])],
        ["google", word(2, [[7, { path: "b.ts" }]], [[1, "resolved"]])],
        ["google", word(3, [[6]], [[2, "resolved"]], "as round 1 says it")],
      ],
      { ends: [answered("v_3", 3, 0)] },
    );
    expect(asked).toEqual({ anthropic: ["0"] });
  });

  it("is of all that found one that was found twice", async () => {
    const { asked, text } = await run([
      ["openai", word(1, [[5]])],
      ["google", word(2, [[5]], [[1, "persists"]], "as round 1 says it")],
      ["anthropic", word(3, [[8]], [[1, "persists", "0+1"]])],
    ]);
    expect(asked).toEqual({});
    expect(text).toContain(NOBODY);
  });

  it("is told from one there was no room to ask of", async () => {
    const long = word(
      1,
      Array.from({ length: 60 }, () => [5] as const),
      [],
      "x".repeat(900),
    );
    const first = { ...long, findings: long.findings.map((f, i) => ({ ...f, evidence: `${i}` })) };
    const last = { ...first.findings[0]!, path: "b.ts" };
    const { asked } = await run(
      [
        ["openai", { ...first, findings: [...first.findings, last] }],
        ["google", word(2, [[3, { path: "b.ts" }]])],
      ],
      { ends: [answered("v_1", 2, 0)] },
    );
    expect(asked).toEqual({ openai: ["0"] });
  });

  it("is of nobody known where its seal names no tree, and that breaks nothing", async () => {
    const { log } = await run(
      [
        ["openai", word(1, [[5]])],
        ["google", word(2, [[7]], [[1, "persists"]])],
      ],
      { ends: [answered("v_3", 2, 0)] },
    );
    const bare = log.map((e) => (e.type === "exec.sealed" ? { ...e, data: {} } : e));
    const { groups } = toldAt(bare, eventsOf(log, "gate.opened")[0]!.data.gateId)!;
    expect(groups).toMatchObject([{ members: [{ by: { vendor: "google" } }] }]);
  });

  it("is still not its own company's to look at where its seal names no tree", async () => {
    const { log } = await councilWorld(
      seq(
        aiStep("m"),
        two("c"),
        verify({ id: "v", roles: [{ role: "@vb" }], timeoutMs: 60_000 }),
        gate,
      ),
      [
        ["m"],
        ["c_a", "approved", says([place(1)])],
        ["c_b", "approved", says([place(5)])],
        [
          "v_1",
          "checked",
          {
            verdicts: ["r:x2:c_a#0", "r:x2.2:c_b#0"].map((id) => ({
              id,
              answer: "refuted",
              reason: "why",
            })),
          },
        ],
      ],
    );
    const bare = log.map((e) =>
      e.type === "exec.sealed" && e.nodeId !== "v_1" ? { ...e, data: {} } : e,
    );
    const { groups } = toldAt(bare, eventsOf(log, "gate.opened")[0]!.data.gateId)!;
    expect(
      Object.fromEntries(groups.map(({ id, checks }) => [id, checks!.answers.length])),
    ).toEqual({ "r:x2.2:c_b#0": 0, "r:x2:c_a#0": 1 });
  });

  it("is asked as ever where the company stayed", async () => {
    const { asked } = await run(
      [
        ["openai", word(1, [[5]])],
        ["openai", word(2, [[7]], [[1, "persists"]])],
      ],
      { ends: [answered("v_2", 2, 0)] },
    );
    expect(asked).toEqual({ google: ["0"] });
  });
});

describe("a finding that another company than its own says is mended", () => {
  const TITLE = "挙げた会社とは別の会社が、直ったと答えた指摘";
  const SAID = "挙げたのは OpenAI、直ったと答えたのは Google";
  const passed = (company: Company) =>
    [
      ["openai", word(1, [[5]])],
      [company, word(2, [[3, { path: "b.ts" }]], [[1, "resolved"]])],
    ] as const;

  it("is closed, and named at the Gate and on the last line with both", async () => {
    const { part, end, line, told } = await run(passed("google"), {
      ends: [answered("v_1", 2, 0)],
    });
    expect(part(TITLE)).toContain(SAID);
    expect(part(TITLE)).toContain("as round 1 says it");
    expect(told!.before).toMatchObject({
      open: [],
      closed: [{ found: { vendor: "openai" }, by: { vendor: "google" } }],
    });
    expect(end).toMatchObject({
      unresolved: { major: 1 },
      resolvedByOther: [{ found: "openai", by: "google", count: 1 }],
    });
    expect(line).toContain(`別の会社が直ったと答えた指摘=[${SAID}: 1 件]`);
  });

  it("is spoken of nowhere where the company stayed", async () => {
    const { text, end } = await run(passed("openai"), { ends: [answered("v_2", 2, 0)] });
    expect(text).not.toContain("別の会社が、直った");
    expect(text).not.toContain("直ったと答えたのは");
    expect(end).not.toHaveProperty("resolvedByOther");
  });

  it("is told still in the rounds after, and by who said so then", async () => {
    const { part } = await run(
      [
        ["openai", word(1, [[5]])],
        ["google", word(2, [[3, { path: "b.ts" }]], [[1, "resolved"]])],
        ["openai", word(3, [[3, { path: "b.ts" }]], [[2, "persists"]])],
      ],
      { ends: [answered("v_3", 3, 0)] },
    );
    expect(part(TITLE).match(/挙げたのは/g)).toHaveLength(1);
    expect(part(TITLE)).toContain(SAID);
  });

  it("is told once of one that was found twice, by whichever id it goes", async () => {
    const same = "as round 1 says it";
    const mended = (id: number) => word(3, [[3, { path: "b.ts" }]], [[id, "resolved", "0+1"]]);
    const again = word(2, [[5]], [[1, "persists"]], same);
    const graver: ReviewV1 = {
      ...again,
      findings: again.findings.map((one) => ({ ...one, severity: "blocker" })),
    };
    for (const [second, said, id] of [
      ["openai", again, 1],
      ["google", again, 1],
      ["google", graver, 2],
    ] as const) {
      const { part } = await run(
        [
          ["openai", word(1, [[5]])],
          [second, said],
          ["google", mended(id)],
        ],
        { ends: [answered("v_1", 3, 0)] },
      );
      expect(part(TITLE).match(/挙げたのは OpenAI、直ったと答えたのは Google/g)).toHaveLength(1);
    }
  });

  it("is counted by who found it and who said so", async () => {
    const { end } = await run(
      [
        ["openai", word(1, [[5], [5, { path: "b.ts" }]])],
        ["google", word(2, [[5, { path: "c.ts" }]], [[1, "resolved"]])],
        [
          "anthropic",
          word(
            3,
            [[5, { path: "d.ts" }]],
            [
              [1, "resolved", 1],
              [2, "resolved"],
            ],
          ),
        ],
      ],
      { ends: [answered("v_1", 3, 0)] },
    );
    expect(end.resolvedByOther).toEqual([
      { found: "openai", by: "google", count: 1 },
      { found: "openai", by: "anthropic", count: 1 },
      { found: "google", by: "anthropic", count: 1 },
    ]);
  });

  it("is named by its own company too where no file had changed", async () => {
    const { part } = await run(passed("google"), {
      ends: [answered("v_1", 2, 0)],
      isWritten: false,
    });
    const unchanged = part("ファイルが変わっていないのに、直ったと答えた指摘");
    expect(unchanged).toContain("OpenAI の審査 c_b");
    expect(unchanged).not.toContain("Google の");
  });

  it("is told at a Gate that no council came before", async () => {
    const { b } = inCouncil("c");
    // Alone in its round, it is numbered otherwise.
    const prior = [{ id: "r:x2:c_b#0", state: "resolved" as const, reason: "r" }];
    const { part, log } = await run(
      [
        ["openai", word(1, [[5]])],
        ["google", { ...word(2, [[3, { path: "b.ts" }]]), prior }],
      ],
      { last: gate, body: b, hasPeer: false },
    );
    expect(idsOf(log, "c_b")[0]).toBe("r:x2:c_b");
    expect(part(TITLE)).toContain(SAID);
  });
});

describe("a finding of a round before", () => {
  it("bears the name of the company that found it, not of the one that spoke last", async () => {
    const silent = await run(
      [
        ["openai", word(1, [[5]])],
        ["google", word(2, [[3, { path: "b.ts" }]])],
      ],
      { ends: [answered("v_1", 2, 0)] },
    );
    const part = silent.part("前の周の指摘のうち、答えの無いもの");
    expect(part).toContain("OpenAI の審査 c_b");
    expect(part).not.toContain("Google");
    const kept = await run(
      [
        ["openai", word(1, [[5]])],
        ["google", word(2, [[7]], [[1, "persists"]])],
      ],
      { ends: [answered("v_3", 2, 0)] },
    );
    expect(kept.part("前の周の指摘のうち、まだ残っていると答えたもの")).toContain(
      "OpenAI の審査 c_b",
    );
    expect(idsOf(kept.log, "c_b")).toHaveLength(2);
  });
});
