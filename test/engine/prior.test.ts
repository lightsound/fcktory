import { describe, expect, it } from "@effect/vitest";
import { planOf } from "../../src/engine/plan.ts";
import { heardOf, unresolvedAt } from "../../src/engine/prior.ts";
import { foldEvents } from "../../src/engine/trail.ts";
import { loop, map, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import { FINDINGS_V2, PRIOR_LIMIT_BYTES, priorLine, type ReviewV1 } from "../../src/ir/findings.ts";
import type { Flow } from "../../src/ir/types.ts";
import type { Seg } from "../../src/schema/types.ts";
import { findingsLines, toldAt } from "../../src/surface/findings.ts";
import { endOf } from "../../src/surface/stops.ts";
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
import { ENV } from "../support/hand-log.ts";
import { customTool } from "../support/sim-plans.ts";

/* What a review said before, asked of it again (docs/design/m4-council-replay.md §2, 2). */

const LOOP = { id: "L", maxAuto: 4, maxHuman: 0, maxTotal: 4, stallFingerprints: 9 };
const review = { ...REVIEW, stopWhenUnchanged: 9 };
const CHECK = step(customTool("t", "t"));
const flow = loop({ ...LOOP, onExhausted: gate }, seq(aiStep("m"), two("c")), {
  repeatOn: ["rejected"],
});
const idIn = (round: number, node: "a" | "b" = "a", number = 0) =>
  `r:x${round * 3 - 1}${node === "a" ? "" : ".2"}:c_${node}#${number}`;
const found = (
  lines: ReadonlyArray<number>,
  prior: ReadonlyArray<readonly [string, "resolved" | "persists"]> = [],
): ReviewV1 => {
  const { findings, ...rest } = says(lines.map((line) => place(line)));
  return {
    ...rest,
    findings: findings.map((f) => ({ ...f, claim: `flaw ${f.lines!.from}` })),
    prior: prior.map(([id, state]) => ({ id, state, reason: "r" })),
  };
};
const none = says([]);
const graver = ({ findings, ...rest }: ReviewV1): ReviewV1 => ({
  ...rest,
  findings: findings.map((f) => ({ ...f, severity: "blocker" })),
});
/** More than one prompt has room for. */
const many: ReviewV1 = {
  ...none,
  findings: Array.from({ length: 100 }, (_, i) => ({
    ...found([1]).findings[0]!,
    claim: `flaw ${i} ${"x".repeat(900)}`,
  })),
};
const round = (a: ReviewV1, b: ReviewV1 | "lost" = none): ReadonlyArray<End> => [
  ["m"],
  ["c_a", "rejected", a],
  b === "lost" ? { fail: "c_b" } : ["c_b", b.findings.length > 0 ? "rejected" : "approved", b],
];
const trees = (scope: ReadonlyArray<Seg>) =>
  `tree-${scope[0]?.kind === "loop" ? scope[0].iteration : 0}`;
const world = (
  rounds: ReadonlyArray<ReadonlyArray<End>>,
  more: Parameters<typeof councilWorld>[2] = {},
  of: Flow = flow,
) => councilWorld(of, rounds.flat(), { review, trees, ...more });
const askedOf = ({ stage }: Awaited<ReturnType<typeof world>>, name: string) =>
  stage.asked.get(name)!.input;
const idsOf = (one: Awaited<ReturnType<typeof world>>, name = "c_a") =>
  askedOf(one, name).prior?.map(({ id }) => id);

describe("what a review found before", () => {
  it("is asked of the same reviewer in the next round, in its own words and by its id", async () => {
    const after = await world([round(found([1, 2]), found([3])), [["m"]]]);
    expect(askedOf(after, "c_a").prior).toEqual([
      { id: idIn(1), finding: expect.objectContaining({ claim: "flaw 1" }) },
      { id: idIn(1, "a", 1), finding: expect.objectContaining({ claim: "flaw 2" }) },
    ]);
    // All of them had room, so none is counted as left.
    expect(askedOf(after, "c_a")).not.toHaveProperty("priorLeft");
    expect(idsOf(after, "c_b")).toEqual([idIn(1, "b")]);
  });

  it("is asked of nobody in the first round, without settings, or that does not review", async () => {
    const first = await world([[["m"]]]);
    expect(askedOf(first, "c_a")).not.toHaveProperty("prior");
    const bare = await world([round(found([1])), [["m"]]], { review: undefined });
    expect(askedOf(bare, "c_a")).not.toHaveProperty("prior");
    const watched = seq(
      loop(
        LOOP,
        seq(
          par(
            { w: aiStep("w", { workspace: "readonly" }), s: shadow(two("c")) },
            { id: "p", join: "all" },
          ),
          CHECK,
        ),
        {
          repeatOn: ["fail"],
        },
      ),
      gate,
    );
    const ends: ReadonlyArray<End> = [["w"], ...round(found([1])).slice(1), ["t", "fail"]];
    const shaded = await world([ends, [["w"]]], { changed: () => [] }, watched);
    expect(askedOf(shaded, "c_a")).not.toHaveProperty("prior");
    expect(askedOf(shaded, "c_a")).not.toHaveProperty("changed");
    const next = await world([round(found([1]))]);
    expect(askedOf(next, "m")).not.toHaveProperty("prior");
  });

  it("is asked until it is said to be mended: silence is no such word", async () => {
    const second = found(
      [4],
      [
        [idIn(1), "resolved"],
        [idIn(1, "a", 1), "persists"],
      ],
    );
    const after = await world([round(found([1, 2, 3])), round(second), [["m"]]]);
    expect(idsOf(after)).toEqual([idIn(1, "a", 1), idIn(1, "a", 2), idIn(2)]);
  });

  it("is not over by the word of another reviewer, nor both words at once", async () => {
    const other = await world([
      round(found([1])),
      round(found([]), found([5], [[idIn(1), "resolved"]])),
      [["m"]],
    ]);
    expect(idsOf(other)).toEqual([idIn(1)]);
    const both = await world([
      round(found([1])),
      round(
        found(
          [],
          [
            [idIn(1), "resolved"],
            [idIn(1), "persists"],
          ],
        ),
      ),
      [["m"]],
    ]);
    expect(idsOf(both)).toEqual([idIn(1)]);
  });

  it("goes by the turn of its rounds, however the record of them is laid out", async () => {
    const mended = found([], [[idIn(1), "resolved"]]);
    const { log } = await world([round(found([1])), round(mended), [["m"]]]);
    const { trail } = foldEvents("r", log);
    const sealed = Object.fromEntries(Object.entries(trail.sealed).toReversed());
    const at = eventsOf(log, "exec.sealing").find(({ nodeId }) => nodeId === "c_a")!;
    const { heard, open } = heardOf({ ...trail, sealed }, { nodeId: "c_a", scope: at.scope });
    expect(heard.map(({ execId }) => `${execId}#0`)).toEqual([idIn(1), idIn(2)]);
    expect(open).toEqual([]);
  });

  it("is kept of the reviews of the councils alone, in a run that recorded how to review", async () => {
    const both = { approved: FINDINGS_V2, rejected: FINDINGS_V2 };
    const aside = aiStep("w", {
      workspace: "readonly",
      station: "lab_fast",
      portJsonSchemas: both,
    });
    const of = async (settings: unknown) => {
      const { log, graph } = await councilWorld(
        seq(aiStep("m", { role: "@a" }), aside, gate),
        [["m"], ["w", "approved", found([1])]],
        { review: settings },
      );
      const { data } = eventsOf(log, "run.created")[0]!;
      const state = foldEvents("r", log);
      return {
        state,
        open: unresolvedAt(planOf(graph, data.policyDigest, data.env, data.mode)!, state),
      };
    };
    const reviewed = await of(review);
    expect(Object.keys(reviewed.state.trail.said ?? {})).toHaveLength(1);
    expect(reviewed.open).toEqual([]);
    expect((await of(undefined)).state.trail.said).toBeUndefined();
  });

  it("is still asked after a round in which its reviewer was lost", async () => {
    const after = await world([round(found([1]), found([3])), round(found([1]), "lost"), [["m"]]]);
    expect(idsOf(after, "c_b")).toEqual([idIn(1, "b")]);
  });
});

describe("a finding said to be there still and listed again", () => {
  const old = idIn(1);
  type Finding = ReviewV1["findings"][number];
  /** What is open after a second round that answers `state` of the first and lists `again`. */
  const after = async (
    again: ReadonlyArray<Partial<Finding>>,
    {
      state = "persists",
      first = found([1]),
    }: { state?: "persists" | "silent"; first?: ReviewV1 } = {},
  ) => {
    const { findings } = found([1]);
    const second = {
      ...found([], state === "silent" ? [] : [[old, state]]),
      findings: again.map((over) => ({ ...findings[0]!, ...over })),
    };
    const one = await world([round(first), round(second), [["m"]]]);
    return { ids: idsOf(one), left: endOf(one.log).unresolved, one };
  };
  const anew = idIn(2);

  /** Asked for the first, with so many listed since that say the same. */
  const with_ = (id: string, count: number) => `${id}+${count}`;

  it("is one, asked of by the id it had and how often it was listed since", async () => {
    const { ids, left, one } = await after([{}]);
    expect([ids, left]).toEqual([[with_(old, 1)], { major: 1 }]);
    expect(askedOf(one, "c_a").prior![0]!.finding.claim).toBe("flaw 1");
    // Its lines may have moved, and what the review says of it besides.
    const moved = await after([{ lines: place(4).lines, evidence: "other" }]);
    expect(moved.ids).toEqual([with_(old, 1)]);
  });

  it("keeps the graver of its two weights", async () => {
    const lighter = await after([{ severity: "note" }]);
    expect([lighter.ids, lighter.left]).toEqual([[with_(old, 1)], { major: 1 }]);
    const graver_ = await after([{ severity: "blocker" }]);
    expect([graver_.ids, graver_.left]).toEqual([[with_(anew, 1)], { blocker: 1 }]);
  });

  it("stays two where it is not sure that it is the same", async () => {
    for (const other of [
      { claim: "flaw 1 " },
      { path: "b.ts" },
      { category: "security" },
      { origin: "change" },
    ] as const)
      expect((await after([other])).ids).toEqual([old, anew]);
    // Not said to be there still.
    expect((await after([{}], { state: "silent" })).ids).toEqual([old, anew]);
    // Two that say the same, before or now.
    expect((await after([{}, {}])).ids).toEqual([old, anew, idIn(2, "a", 1)]);
    const twice = found([1]);
    const first = { ...twice, findings: [twice.findings[0]!, twice.findings[0]!] };
    expect((await after([{}], { first })).ids).toEqual([old, idIn(1, "a", 1), anew]);
  });

  it("leaves the others that are listed as they are", async () => {
    const { ids } = await after([{ claim: "x" }, {}, { claim: "y" }]);
    expect(ids).toEqual([with_(old, 1), anew, idIn(2, "a", 2)]);
  });

  type Answers = ReadonlyArray<readonly [string, "resolved" | "persists"]>;
  /** What is left after a third round that says `answers`, to one listed again in the second. */
  const third = async (answers: Answers, again = found([1], [[old, "persists"]])) => {
    const rounds = [round(found([1])), round(again), round(found([], answers)), [["m"]] as const];
    const one = await world(rounds);
    const asked = idsOf(one);
    return { asked, left: endOf(one.log).unresolved };
  };

  it("takes the room of the name it is asked by", async () => {
    const [one] = found([1]).findings;
    const size = (n: number, evidence: string) =>
      Buffer.byteLength(priorLine(idIn(1, "a", n), { ...one!, claim: `c${n}`, evidence })) + 1;
    const least = Array.from({ length: 10 }, (_, n) => size(n, "")).reduce((a, b) => a + b);
    const room = PRIOR_LIMIT_BYTES - least;
    const findings = Array.from({ length: 10 }, (_, n) => ({
      ...one!,
      claim: `c${n}`,
      evidence: "e".repeat(Math.floor(room / 10) + (n < room % 10 ? 1 : 0)),
    }));
    const first = { ...found([]), findings };
    const again = { ...found([], [[old, "persists"]]), findings: [findings[0]!] };
    expect(idsOf(await world([round(first), [["m"]]]))).toHaveLength(10);
    expect(idsOf(await world([round(first), round(again), [["m"]]]))).toHaveLength(9);
  });

  it("is over by one word, however often it was listed", async () => {
    // It was asked for as many as there were, so nothing else is open.
    expect(await third([[with_(old, 1), "resolved"]])).toEqual({
      asked: undefined,
      left: undefined,
    });
    const one = await world([
      round(found([1])),
      round(found([1], [[old, "persists"]])),
      round(found([1], [[with_(old, 1), "persists"]])),
      round(found([], [[with_(old, 2), "resolved"]])),
    ]);
    expect(endOf(one.log).unresolved).toBeUndefined();
  });

  it("is over in a log that asked of each only where each was said to be mended", async () => {
    const open = { asked: [with_(old, 1)], left: { major: 1 } };
    const [yes, no] = ["resolved", "persists"] as const;
    for (const answers of [
      [
        [old, yes],
        [anew, no],
      ],
      [
        [old, no],
        [anew, yes],
      ],
      [
        [anew, no],
        [old, yes],
      ],
      [
        [anew, yes],
        [old, no],
      ],
      // One was given no answer.
      [[old, yes]],
      [[anew, yes]],
      [[old, no]],
      [[anew, no]],
      [],
      // Nor is it by a word for more than there are.
      [[with_(old, 2), yes]],
    ] as ReadonlyArray<Answers>)
      expect(await third(answers)).toEqual(open);
    const each: Answers = [
      [old, yes],
      [anew, yes],
    ];
    expect(await third(each)).toEqual({ asked: undefined, left: undefined });
    // The same where the later one is the graver, and is the one that stays.
    const graver_ = graver(found([1], [[old, no]]));
    for (const answers of [
      [[old, yes]],
      [[anew, yes]],
      [
        [anew, yes],
        [old, no],
      ],
    ] as const)
      expect(await third(answers as Answers, graver_)).toEqual({
        asked: [with_(anew, 1)],
        left: { blocker: 1 },
      });
    expect((await third(each, graver_)).asked).toBeUndefined();
    // Each in a round of its own; what is said to be there still in between is no word on the other.
    for (const later of [[[anew, yes]], [[anew, no]]] as const) {
      const one = await world([
        round(found([1])),
        round(found([1], [[old, no]])),
        round(found([], [[old, yes]])),
        round(found([], later)),
      ]);
      expect(endOf(one.log).unresolved).toEqual(later[0][1] === yes ? undefined : { major: 1 });
    }
    // Both answers to one of them.
    for (const both of [
      [yes, no],
      [no, yes],
    ] as const)
      expect(await third([...both.map((state) => [anew, state] as const), [old, yes]])).toEqual(
        open,
      );
  });
});

describe("what there is no room to ask of", () => {
  it("is counted, and is open still whatever is said of it", async () => {
    const asked = await world([round(many), [["m"]]]);
    const ids = idsOf(asked)!;
    expect(ids.length).toBeGreaterThan(9);
    expect(ids.length).toBeLessThan(20);
    expect(askedOf(asked, "c_a").priorLeft).toBe(100 - ids.length);
    // It is told how many there are, not which: a word on one of them is a guess.
    const guess = idIn(1, "a", 99);
    const all = [...ids, guess].map((id) => [id, "resolved"] as const);
    const after = await world([round(many), round(found([], all)), [["m"]]]);
    expect(idsOf(after)![0]).toBe(idIn(1, "a", ids.length));
    expect(askedOf(after, "c_a").priorLeft).toBe(100 - 2 * ids.length);
  });

  it("is the lightest, and of those the last found", async () => {
    const [first, ...rest] = many.findings;
    const last = { ...first!, severity: "blocker" as const };
    const after = await world([round({ ...many, findings: [...rest, last] }), [["m"]]]);
    expect(idsOf(after)!.slice(0, 2)).toEqual([idIn(1, "a", 99), idIn(1)]);
  });
});

describe("the files that changed", () => {
  const changed = (from: string, to: string) => [`${from}..${to}`];
  it("are told from where the run began, and then from what the reviewer last read", async () => {
    const first = await world([[["m"]]], { changed });
    expect(askedOf(first, "c_a").changed).toEqual({
      since: "run",
      files: [{ path: `${ENV.baseTreeSha}..tree-1`, status: "modified" }],
    });
    const after = await world([round(found([1])), round(found([1]), "lost"), [["m"]]], { changed });
    expect(askedOf(after, "c_a").changed).toEqual({
      since: "review",
      files: [{ path: "tree-2..tree-3", status: "modified" }],
    });
    expect(askedOf(after, "c_b").changed).toMatchObject({
      files: [{ path: "tree-1..tree-3" }],
    });
    expect(askedOf(after, "m")).not.toHaveProperty("changed");
  });

  it("are not told without settings", async () => {
    const bare = await world([[["m"]]], { changed, review: undefined });
    expect(askedOf(bare, "c_a")).not.toHaveProperty("changed");
  });
});

describe("at the Gate", () => {
  const short = loop(
    { ...LOOP, maxAuto: 2, maxTotal: 2, onExhausted: gate },
    seq(aiStep("m"), two("c")),
    { repeatOn: ["rejected"] },
  );
  const shown = async (
    rounds: ReadonlyArray<ReadonlyArray<End>>,
    of: Flow = short,
    more: Parameters<typeof councilWorld>[2] = {},
  ) => {
    const { log } = await world(rounds, more, of);
    const { gateId, findings } = eventsOf(log, "gate.opened")[0]!.data;
    const text = findingsLines(findings!, toldAt(log, gateId), "all").join("\n");
    return (title: string) => text.split("\n### ").find((part) => part.startsWith(title)) ?? "";
  };
  const SILENT = "前の周の指摘のうち、答えの無いもの";
  const LOST = "前の周の指摘のうち、確認できていないもの";
  const KEPT = "前の周の指摘のうち、まだ残っていると答えたもの";
  const STRANGE = "答えを頼んでいない指摘への答え";
  const UNASKED = "前の周の指摘のうち、渡しきれなかったもの";
  const UNCHANGED = "ファイルが変わっていないのに、直ったと答えた指摘";

  it("a finding nobody answered of is named, and one that was is not", async () => {
    const part = await shown([
      round(found([1, 2, 3])),
      round(
        found(
          [1],
          [
            [idIn(1), "persists"],
            [idIn(1, "a", 1), "resolved"],
          ],
        ),
      ),
    ]);
    expect(part(SILENT)).toContain("flaw 3");
    expect(part(SILENT)).not.toMatch(/flaw [12]/);
    expect(part("結果が無い審査")).toBe("");
    expect(part(LOST)).toBe("");
    expect(part(STRANGE)).toBe("");
  });

  it("what a review found that was lost since is named as not looked at", async () => {
    const rounds = [round(found([1]), found([3])), round(found([1]), "lost")];
    const { log } = await world(rounds, {}, short);
    expect(eventsOf(log, "gate.opened")[0]!.data.findings!.unread).toHaveLength(1);
    const part = await shown(rounds);
    expect(part(LOST)).toContain("flaw 3");
    expect(part(LOST)).not.toContain("flaw 1");
    expect(part("結果が無い審査").match(/^- /gm)).toHaveLength(1);
    expect(part(SILENT)).toContain("flaw 1");
  });

  it("a finding said to be there still, that the review does not list again, is named", async () => {
    const part = await shown([
      round(found([1, 2])),
      round(
        found(
          [2],
          [
            [idIn(1), "persists"],
            [idIn(1, "a", 1), "persists"],
          ],
        ),
      ),
    ]);
    expect(part(KEPT)).toContain("flaw 1");
    expect(part(KEPT)).not.toContain("flaw 2");
    expect(part(SILENT)).toBe("");
  });

  it("an answer to what nobody asked is passed over, and that is said", async () => {
    const part = await shown([
      round(found([1])),
      round(
        found(
          [1],
          [
            [idIn(1), "persists"],
            ["made-up#4", "resolved"],
          ],
        ),
      ),
    ]);
    expect(part(STRANGE)).toContain("made-up#4");
    expect(part(STRANGE)).toContain("この審査役に答えを頼んでいない ID");
    expect(part(SILENT)).toBe("");
  });

  it("what a review found is named though no review began in the last round", async () => {
    const checked = loop(
      { ...LOOP, maxAuto: 2, maxTotal: 2, onExhausted: gate },
      seq(aiStep("m"), CHECK, two("c")),
      { repeatOn: ["rejected", "fail"] },
    );
    const rounds: ReadonlyArray<ReadonlyArray<End>> = [
      [["m"], ["t", "pass"], ...round(graver(found([1]))).slice(1)],
      [["m"], ["t", "fail"]],
    ];
    const { log } = await world(rounds, {}, checked);
    expect(eventsOf(log, "gate.opened")[0]!.data.findings?.unread).toMatchObject([
      { nodeId: "c_a" },
    ]);
    const part = await shown(rounds, checked);
    expect(part(LOST)).toMatch(/止めるべき[^]*flaw 1/);
    expect(part("結果が無い審査")).toContain("c_a");
    expect(part("結果が無い審査")).not.toContain("c_b");
  });

  it("a grave one said to be there still is not hidden by another at the same lines, nor by a lighter word for it", async () => {
    const grave = graver(found([1]));
    const later = async (claim: string, severity: "note" | "blocker") => {
      const { findings, ...rest } = found([1], [[idIn(1), "persists"]]);
      const again = { ...rest, findings: findings.map((f) => ({ ...f, claim, severity })) };
      return (await shown([round(grave), round(again)]))(KEPT);
    };
    expect(await later("another", "note")).toMatch(/止めるべき[^]*flaw 1/);
    expect(await later("another", "blocker")).toMatch(/止めるべき[^]*flaw 1/);
    expect(await later("flaw 1", "note")).toMatch(/止めるべき[^]*flaw 1/);
    expect(await later("flaw 1", "blocker")).toBe("");
    // Listed in the round before the last alone, it is in no list the Gate has.
    const again = found([1], [[idIn(1), "persists"]]);
    const more = loop(
      { ...LOOP, maxAuto: 3, maxTotal: 3, onExhausted: gate },
      seq(aiStep("m"), two("c")),
      { repeatOn: ["rejected"] },
    );
    const last = round(found([], [[idIn(1), "persists"]]));
    expect((await shown([round(found([1])), round(again), last], more))(KEPT)).toContain("flaw 1");
    // Nor where its review gave nothing since.
    const lost: ReadonlyArray<End> = [["m"], { fail: "c_a" }, ["c_b", "rejected", found([3])]];
    expect((await shown([round(found([1])), round(again), lost], more))(LOST)).toContain("flaw 1");
  });

  it("one there was no room to ask of is named so, not as left without an answer", async () => {
    const part = await shown([round(many), round(found([], [[idIn(1), "resolved"]]))]);
    expect(part(UNASKED)).toContain("flaw 99");
    expect(part(UNASKED)).not.toContain("flaw 1 ");
    expect(part(SILENT)).toContain("flaw 1 ");
    expect(part(SILENT)).not.toContain("flaw 99");
  });

  it("one said to be mended in files that did not change is named, and only then", async () => {
    const mended = [
      round(found([1])),
      [["m"], ["c_a", "approved", found([], [[idIn(1), "resolved"]])], ["c_b", "rejected", none]],
    ] as ReadonlyArray<ReadonlyArray<End>>;
    const same = await shown(mended, short, { trees: () => "x" });
    expect(same(UNCHANGED)).toContain("flaw 1");
    expect(same(UNCHANGED)).not.toContain("指摘が出ていません");
    const stays = [round(found([1])), round(found([1], [[idIn(1), "persists"]]))];
    expect((await shown(stays, short, { trees: () => "x" }))(UNCHANGED)).toBe("");
    expect((await shown(mended))(UNCHANGED)).toBe("");
  });

  it("what a review found is not looked at again where its answer is in no form of a review, or it was heard in no later round", async () => {
    const odd: ReadonlyArray<End> = [["m"], ["c_a", "rejected", {}], ["c_b", "approved", none]];
    expect((await shown([round(found([1])), odd]))(LOST)).toContain("flaw 1");
    const three = loop(
      { ...LOOP, maxAuto: 3, maxTotal: 3, onExhausted: gate },
      seq(aiStep("m"), two("c")),
      {
        repeatOn: ["rejected"],
      },
    );
    const guessed = found([1], [["made-up#4", "resolved"]]);
    const lost: ReadonlyArray<End> = [["m"], { fail: "c_a" }, ["c_b", "rejected", none]];
    const part = await shown([round(found([1])), round(guessed), lost], three);
    expect(part(LOST)).toContain("flaw 1");
    expect(part(STRANGE)).toBe("");
  });

  it("nothing is named of a review beside the main line, nor of an item that is gone", async () => {
    const last = { ...LOOP, maxAuto: 2, maxTotal: 2, onExhausted: gate };
    const beside = par(
      { w: aiStep("w", { workspace: "readonly" }), s: shadow(two("c")) },
      { id: "p", join: "all" },
    );
    const watched = loop(last, seq(beside, CHECK), { repeatOn: ["fail"] });
    const once: ReadonlyArray<End> = [["w"], ...round(found([1])).slice(1), ["t", "fail"]];
    const { log } = await world(
      [once, [["w"], { fail: "c_a" }, { fail: "c_b" }, ["t", "fail"]]],
      {},
      watched,
    );
    expect(eventsOf(log, "gate.opened")[0]!.data.findings).toBeUndefined();

    const keys = ["k1", "k2"];
    const items = map({ sourceId: "s" }, two("c"), {
      id: "each",
      keySelectorId: "path",
      maxItems: 4,
    });
    const each = loop(last, seq(aiStep("m"), items), { repeatOn: ["rejected"] });
    const of = (key: string, review: ReviewV1): ReadonlyArray<End> => [
      [`c_a@${key}`, "rejected", review],
      [`c_b@${key}`, "approved", none],
    ];
    const gone = await councilWorld(
      each,
      [
        ["m"],
        ...of("k1", found([1])),
        ...of("k2", found([5])),
        () => {
          keys.pop();
        },
        ["m"],
        ...of("k1", none),
      ],
      { review, trees, keys },
    );
    const opened = eventsOf(gone.log, "gate.opened")[0]!.data;
    const text = findingsLines(opened.findings!, toldAt(gone.log, opened.gateId), "all").join("\n");
    expect(text).toContain("flaw 1");
    expect(text).not.toContain("flaw 5");
  });
});
