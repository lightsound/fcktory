import { describe, expect, it } from "@effect/vitest";
import { loop, seq } from "../../src/ir/dsl.ts";
import type { ReviewV1 } from "../../src/ir/findings.ts";
import type { Cast } from "../../src/ir/types.ts";
import { verify } from "../../src/ir/verify.ts";
import { findingsLines, toldAt } from "../../src/surface/findings.ts";
import {
  aiStep,
  councilWorld,
  type End,
  eventsOf,
  gate,
  place,
  REVIEW,
  says,
  two,
} from "../support/council-world.ts";
import { bind } from "../support/quota-world.ts";

/*
 * What a finding said again on another company's AI counts for beside the rest of the council
 * (m4-council-replay.md §3): it is the voice of the company that found it, not one more.
 */

const openai = bind("openai", "codex", "o");
const google = bind("google", "agy", "g");
const claude = bind("anthropic", "claude", "c");
const flow = loop(
  {
    id: "L",
    maxAuto: 2,
    maxHuman: 0,
    maxTotal: 2,
    stallFingerprints: 9,
    onExhausted: seq(
      verify({ id: "v", roles: [{ role: "@va" }, { role: "@vc" }], timeoutMs: 60_000 }),
      gate,
    ),
  },
  seq(aiStep("m"), two("c")),
  { repeatOn: ["rejected"] },
);
const persists = (says_: ReviewV1): ReviewV1 => ({
  ...says_,
  prior: [{ id: "r:x3.2:c_b#0", state: "persists", reason: "r" }],
});

/** Two rounds: `c_b` finds line 5 on OpenAI and says `second` on Google, beside `peer` of `a`. */
const run = async (a: Cast["@a"], peer: ReviewV1, second: ReviewV1, ends: ReadonlyArray<End>) => {
  const spent: Array<string> = [];
  const { log, stage } = await councilWorld(
    flow,
    [
      ["m"],
      ["c_a", "approved", says([])],
      ["c_b", "rejected", says([place(5)])],
      ["m"],
      ["c_a", "rejected", peer],
      () => void spent.push("o"),
      { cut: "c_b" },
      ["c_b", "rejected", second],
      ...ends,
    ],
    {
      quota: true,
      spent,
      cast: {
        "@a": a!,
        "@b": { ...openai, model: "second", fallback: google },
        "@dev": { ...claude, model: "writer" },
      },
      review: { ...REVIEW, stopWhenUnchanged: 9 },
      trees: (scope) => `tree-${scope[0]?.kind === "loop" ? scope[0].iteration : 0}`,
    },
  );
  const { gateId, findings } = eventsOf(log, "gate.opened")[0]!.data;
  const told = toldAt(log, gateId);
  return {
    found: findings!,
    told: told!,
    text: findingsLines(findings!, told, "all").join("\n"),
    asked: stage.asked.get("v_1")?.input.toVerify?.map(({ id }) => id.split(":").at(-1)),
  };
};
const refuted: End = [
  "v_1",
  "checked",
  { verdicts: [{ id: "r:x5:c_a#0", answer: "refuted", reason: "why" }] },
];
const AGAIN = "前の周の指摘の挙げ直し";

describe("a finding that a review says again on another company's AI", () => {
  it("is no second company beside the one that found it, and is looked at again", async () => {
    const { found, told, text, asked } = await run(
      openai,
      says([place(5)]),
      persists(says([place(5)])),
      [refuted],
    );
    expect(found).toMatchObject({ agreed: [], contested: [] });
    expect(found.solo).toHaveLength(1);
    expect(found.groups![0]!.members).toHaveLength(2);
    expect(asked).toEqual(["c_a#0"]);
    expect(told.groups[0]!.marks).toContain("said_again");
    expect(text).toContain(AGAIN);
    expect(text).toContain("Anthropic の AI v_1 は「問題ではない」と答えました");
    expect(text).not.toContain("2 社以上が同じ所を挙げた指摘");
  });

  it("is a second one beside a company that never found it", async () => {
    const { found, asked, text } = await run(
      { ...claude, model: "another" },
      says([place(5)]),
      persists(says([place(5)])),
      [],
    );
    expect(found).toMatchObject({ solo: [], contested: [] });
    expect(found.agreed).toHaveLength(1);
    expect(asked).toBeUndefined();
    expect(text).not.toContain(AGAIN);
  });

  it("is none in the same words as another kind of flaw, said to be mended", async () => {
    const place_ = place(5, { category: "data_loss" });
    const again: ReviewV1 = {
      ...says([place_]),
      prior: [{ id: "r:x3.2:c_b#0", state: "resolved", reason: "r" }],
    };
    const { found, asked } = await run(openai, says([place_]), again, [refuted]);
    expect(found).toMatchObject({ agreed: [], contested: [] });
    expect(found.solo).toHaveLength(1);
    expect(asked).toEqual(["c_a#0"]);
  });

  it("is told from what the other company found itself", async () => {
    const mended: ReviewV1 = {
      ...says([place(5)]),
      prior: [{ id: "r:x3.2:c_b#0", state: "resolved", reason: "r" }],
      findings: says([place(5)]).findings.map((one) => ({ ...one, claim: "another flaw" })),
    };
    expect((await run(openai, says([place(5)]), mended, [])).found.agreed).toHaveLength(1);
  });
});
