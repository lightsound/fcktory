import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";
import fc from "fast-check";
import { reconcile, type Review } from "../../src/engine/reconcile.ts";
import type { ReviewV1 } from "../../src/ir/findings.ts";
import { DurableEventData } from "../../src/schema/event.ts";

/*
 * What a council's reviews said of the same places (docs/design/m4-council-replay.md §3). Line n
 * of the file reads `line <n>;`, so that a quote says where it is; some lines are twice there.
 */

type Finding = ReviewV1["findings"][number];
const TEXT = [
  ...Array.from({ length: 30 }, (_, i) => `  line ${i + 1};`),
  "}",
  "}",
  "f(a) || f(a)",
  "aaa",
].join("\n");
const FILES = new Map([
  ["a.ts", TEXT],
  ["b.ts", TEXT],
]);
const quote = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i};`).join("\n");
const at = (from: number, to = from) => ({ from, to, quote: quote(from, to) });
const found = (lines: Finding["lines"], over: Partial<Finding> = {}): Finding => ({
  path: "a.ts",
  lines,
  category: "correctness",
  severity: "major",
  claim: "c",
  evidence: "e",
  ...over,
});
const cleared = (lines: Finding["lines"], over: object = {}): ReviewV1["cleared"][number] => ({
  path: "a.ts",
  lines,
  category: "correctness",
  reason: "r",
  ...over,
});
const scope = (branch: string): Review["scope"] => [{ kind: "par", node: "c", branch }];
const review = (
  name: string,
  vendor: Review["vendor"],
  findings: ReadonlyArray<Finding>,
  over: { readonly cleared?: ReviewV1["cleared"]; readonly advances?: boolean } = {},
): Review => ({
  nodeId: `c_${name}`,
  scope: scope(name),
  vendor,
  submission: {
    execId: name,
    advances: over.advances ?? false,
    review: { findings, cleared: over.cleared ?? [], prior: [] },
  },
});
const run = (...reviews: ReadonlyArray<Review>) => reconcile(reviews, FILES);
const groups = (...reviews: ReadonlyArray<Review>) => run(...reviews).groups;

describe("a finding that may only be said again for another company", () => {
  /** A review at line 3 whose finding these companies found before. */
  const again = (
    name: string,
    vendor: Review["vendor"],
    ...before: ReadonlyArray<Review["vendor"]>
  ): Review => {
    const one = review(name, vendor, [found(at(3))]);
    return { ...one, submission: { ...one.submission!, finders: [new Set([vendor, ...before])] } };
  };
  const kindOf = (...reviews: ReadonlyArray<Review>) => {
    const all = groups(...reviews)!;
    expect(all).toHaveLength(1);
    return all[0]!.kind;
  };

  it("is agreed only where no one company may have found it all", () => {
    expect(kindOf(again("x", "openai"), again("y", "google", "openai"))).toBe("solo");
    expect(kindOf(again("x", "google", "openai"), again("y", "anthropic", "openai"))).toBe("solo");
    expect(kindOf(again("x", "anthropic"), again("y", "google", "openai"))).toBe("agreed");
    expect(
      kindOf(again("x", "openai"), again("y", "google", "openai"), again("z", "anthropic")),
    ).toBe("agreed");
    expect(
      kindOf(
        again("x", "openai", "google"),
        again("y", "google", "anthropic"),
        again("z", "anthropic", "openai"),
      ),
    ).toBe("agreed");
  });

  it("is never agreed for the companies that found it before where one says it now", () => {
    expect(kindOf(again("x", "google", "openai"), again("y", "google"))).toBe("solo");
    expect(kindOf(again("x", "google", "openai", "anthropic"))).toBe("solo");
  });

  it("is told of each finding by its own number, and is its review's company's always", () => {
    const one = review("x", "google", [found(at(3)), found(at(7))]);
    const mixed: Review = {
      ...one,
      submission: { ...one.submission!, finders: [new Set(), new Set(["openai"] as const)] },
    };
    const peer = review("y", "openai", [found(at(3)), found(at(7))]);
    expect(run(mixed, peer)).toMatchObject({ agreed: ["x#0"], solo: ["x#1"] });
    const own = review("y", "google", [found(at(3))]);
    expect(run(mixed, own)).toMatchObject({ agreed: [], solo: ["x#0", "x#1"] });
  });
});

describe("what is one finding", () => {
  it("is agreed when two vendors found it in the same place", () => {
    expect(
      run(review("x", "anthropic", [found(at(3, 5))]), review("y", "openai", [found(at(5, 9))])),
    ).toEqual({
      v: 1,
      agreed: ["x#0"],
      solo: [],
      contested: [],
      groups: [{ kind: "agreed", members: ["x#0", "y#0"] }],
      unread: [],
      unstructured: [],
    });
  });

  it.each([
    ["lines that only touch", at(3, 5), at(6, 9), {}],
    ["a line and none", at(3), null, {}],
    ["another file", at(3), at(3), { path: "b.ts" }],
    ["another file, no lines", null, null, { path: "b.ts" }],
  ])("is not: %s", (_, one, other, over) => {
    const y = review("y", "openai", [found(other, over)]);
    const all = groups(review("x", "anthropic", [found(one)]), y);
    expect(all).toHaveLength(2);
    for (const members of [["x#0"], ["y#0"]]) expect(all).toContainEqual({ kind: "solo", members });
  });

  it("is only near, when neither names a line, for they may be two things (audit B1, L1)", () => {
    const near = (id: string) => ({ kind: "solo", members: [id], marks: ["near"] });
    const x = review("x", "anthropic", [found(null, { claim: "no test of refunds" })]);
    const y = review("y", "openai", [found(null, { claim: "a flaky clock" })]);
    expect(groups(x, y)).toEqual([near("x#0"), near("y#0")]);
    const other = review("y", "openai", [found(null, { category: "security" })]);
    expect(groups(x, other)).toEqual([near("x#0"), near("y#0")]);
    expect(groups(x)).toEqual([{ kind: "solo", members: ["x#0"] }]);
    const sound = review("y", "openai", [], { cleared: [cleared(null)] });
    expect(groups(x, sound)).toEqual([{ kind: "contested", members: ["x#0"] }]);
  });

  it("is only near, under another category", () => {
    const other = found(at(4), { category: "security" });
    expect(
      groups(review("x", "anthropic", [found(at(3, 5))]), review("y", "openai", [other])),
    ).toEqual([
      { kind: "solo", members: ["x#0"], marks: ["near"] },
      { kind: "solo", members: ["y#0"], marks: ["near"] },
    ]);
  });

  it("is near as a whole where one of those that agree is", () => {
    const all = groups(
      review("x", "anthropic", [found(at(3, 5))]),
      review("y", "openai", [found(at(5, 9))]),
      review("z", "google", [found(at(9), { category: "security" })]),
    );
    expect(all).toEqual([
      { kind: "solo", members: ["z#0"], marks: ["near"] },
      { kind: "agreed", members: ["x#0", "y#0"], marks: ["near"] },
    ]);
  });

  it("does not chain: A meets B and B meets C, but A does not meet C", () => {
    const all = groups(
      review("a", "anthropic", [found(at(1, 4))]),
      review("b", "openai", [found(at(4, 8))]),
      review("c", "google", [found(at(8, 9))]),
    );
    expect(all).toEqual([
      { kind: "solo", members: ["c#0"] },
      { kind: "agreed", members: ["a#0", "b#0"] },
    ]);
  });

  it("puts the gravest first, of a group and of them all", () => {
    const { agreed, groups: all } = run(
      review("x", "anthropic", [found(at(3), { severity: "note" }), found(at(9))]),
      review("y", "openai", [found(at(3), { severity: "blocker" })]),
    );
    expect(agreed).toEqual(["y#0"]);
    expect(all!.map(({ members }) => members)).toEqual([["y#0", "x#0"], ["x#1"]]);
  });
});

it("lists those as grave by their place", () => {
  const places = [found(at(2), { path: "b.ts" }), found(at(9)), found(at(1), { path: "b.ts" })];
  expect(run(review("x", "openai", places)).solo).toEqual(["x#1", "x#2", "x#0"]);
});

describe("who found it", () => {
  it("is one vendor, however many reviews", () => {
    expect(
      groups(review("x", "openai", [found(at(3))]), review("y", "openai", [found(at(3))])),
    ).toEqual([{ kind: "solo", members: ["x#0", "y#0"], marks: ["same_vendor"] }]);
  });

  it("is one review, however often it says so: each is a finding of its own (audit L2)", () => {
    expect(groups(review("x", "openai", [found(at(3)), found(at(3))]))).toEqual([
      { kind: "solo", members: ["x#0"] },
      { kind: "solo", members: ["x#1"] },
    ]);
    const x = review("x", "anthropic", [found(at(1, 4)), found(at(3, 8))]);
    const all = groups(x, review("y", "openai", [found(at(6, 8))]));
    expect(all).toHaveLength(2);
    expect(all).toContainEqual({ kind: "solo", members: ["x#0"] });
    expect(all).toContainEqual({ kind: "agreed", members: ["x#1", "y#0"] });
  });

  it("is agreed on a long finding too, when another in it is agreed on already", () => {
    const x = review("x", "anthropic", [found(at(1, 10)), found(at(2, 3))]);
    const y = review("y", "openai", [found(at(2, 3)), found(at(5, 6))]);
    expect(groups(x, y)!.map(({ kind }) => kind)).toEqual(["agreed", "agreed"]);
  });
});

describe("what is contested", () => {
  const x = review("x", "anthropic", [found(at(3, 5))]);
  const clears = (lines: Finding["lines"], over: object = {}) =>
    review("y", "openai", [], { cleared: [cleared(lines, over)], advances: true });

  it("is what another review cleared, even one of that vendor, even if two agree", () => {
    expect(groups(x, clears(at(5)))![0]!.kind).toBe("contested");
    expect(groups(x, { ...clears(at(5)), vendor: "anthropic" })![0]!.kind).toBe("contested");
    const z = review("z", "google", [found(at(4))]);
    expect(groups(x, clears(at(5)), z)).toEqual([{ kind: "contested", members: ["x#0", "z#0"] }]);
  });

  it.each([
    ["was not spoken of", review("y", "openai", [], { advances: true })],
    ["was cleared elsewhere", clears(at(6))],
    ["was cleared without a line", clears(null)],
    ["was cleared of something else", clears(at(5), { category: "security" })],
    ["was cleared with a quote that is not there", clears({ from: 5, to: 5, quote: "gone" })],
  ])("is not what %s", (_, y) => {
    expect(groups(x, y)).toEqual([{ kind: "solo", members: ["x#0"] }]);
  });

  it("is not what its own review cleared", () => {
    const self = review("x", "anthropic", [found(at(3))], { cleared: [cleared(at(3))] });
    expect(groups(self)![0]!.kind).toBe("solo");
  });
});

describe("where a quote puts it", () => {
  const y = review("y", "openai", [found(at(11))]);
  const kinds = (lines: Finding["lines"], over: Partial<Finding> = {}) =>
    groups(review("x", "anthropic", [found(lines, over)]), y)!.map(({ kind, marks }) => [
      kind,
      ...(marks ?? []),
    ]);

  it.each([
    ["a line off", { from: 10, to: 10, quote: "line 11;" }],
    ["with a quote that is elsewhere too", { from: 11, to: 11, quote: "line 1" }],
    ["back to front", { from: 12, to: 10, quote: "line 11;" }],
    ["with only part of a line", { from: 2, to: 2, quote: "ine 11" }],
    [
      "with its indent and line ends",
      { from: 2, to: 2, quote: "\r\n    line 11;\r\n  line 12;\r\n" },
    ],
    ["with parts of the first and last line", { from: 2, to: 2, quote: "10;\nline 11;\nline" }],
    ["within lines, before those it said", { from: 12, to: 13, quote: "line 11;\nline 12;" }],
    ["within lines, past those it said", { from: 9, to: 10, quote: "line 10;\nline 11;" }],
  ])("is right, said %s", (_, lines) => {
    expect(kinds(lines)).toEqual([["agreed"]]);
  });

  it("is where the quote is, not where it said, nor all it said", () => {
    expect(kinds({ from: 11, to: 11, quote: "line 20;" })).toEqual([["solo"], ["solo"]]);
    expect(kinds({ from: 1, to: 30, quote: "line 9;" })).toEqual([["solo"], ["solo"]]);
  });

  it.each([
    ["a quote that is not there", { from: 11, to: 11, quote: "line 99;" }, {}],
    ["a quote that is there twice, not where it said", { from: 25, to: 26, quote: "line 1" }, {}],
    ["a quote that is there twice where it said", { from: 10, to: 11, quote: "line 1" }, {}],
    ["a quote that is there twice in its line (audit B2)", { from: 33, to: 33, quote: "f(a)" }, {}],
    ["one there twice over in its line", { from: 34, to: 34, quote: "aa" }, {}],
    ["a quote of nothing", { from: 11, to: 11, quote: " \n " }, {}],
    ["lines in the wrong order", { from: 11, to: 12, quote: "line 12;\nline 11;" }, {}],
    [
      "a quote that leaves out the end of a line",
      { from: 11, to: 12, quote: "line\nline 12;" },
      {},
    ],
    ["one that leaves out the start of one", { from: 11, to: 12, quote: "line 11;\n12;" }, {}],
    ["one that leaves out some between", { from: 10, to: 12, quote: "10;\nine 11;\nline" }, {}],
    ["a file nobody could read", at(11), { path: "gone.ts" }],
    ["a file nobody could read, and no lines", null, { path: "gone.ts" }],
  ])("is nowhere, by %s: kept, marked and met by nothing", (_, lines, over) => {
    const both = kinds(lines, over);
    expect(both).toHaveLength(2);
    expect(both).toContainEqual(["solo"]);
    expect(both).toContainEqual(["solo", "unplaced"]);
  });

  it("does not reach from its quote to the lines it said wrong", () => {
    const wrong = { from: 20, to: 21, quote: "line 5;" };
    expect(kinds(wrong)).toEqual([["solo"], ["solo"]]);
  });

  it.each([
    ["caf\u00e9", "cafe\u0301();"],
    ["cafe\u0301", "caf\u00e9();"],
  ])("is where %j is, however the file writes the letter", (said, text) => {
    const one = review("x", "openai", [found({ from: 1, to: 1, quote: said })]);
    expect(reconcile([one], new Map([["a.ts", text]])).groups![0]).not.toHaveProperty("marks");
  });

  it("is nowhere by a quote of nothing, even in a file of one line", () => {
    const one = review("x", "openai", [found({ from: 1, to: 1, quote: " " })]);
    const [group] = reconcile([one], new Map([["a.ts", "x"]])).groups!;
    expect(group!.marks).toEqual(["unplaced"]);
  });

  it("is nowhere for what was cleared in a file nobody could read", () => {
    const x = review("x", "anthropic", [found(null, { path: "gone.ts" })]);
    const y = review("y", "openai", [], { cleared: [cleared(null, { path: "gone.ts" })] });
    expect(groups(x, y)).toEqual([{ kind: "solo", members: ["x#0"], marks: ["unplaced"] }]);
  });

  it("is nowhere for each of two that quote the same lost line", () => {
    const lost = found({ from: 3, to: 3, quote: "gone" });
    expect(groups(review("x", "anthropic", [lost]), review("z", "google", [lost]))).toEqual([
      { kind: "solo", members: ["x#0"], marks: ["unplaced"] },
      { kind: "solo", members: ["z#0"], marks: ["unplaced"] },
    ]);
  });
});

it("marks a blocker from a review that let the work pass, and nothing less", () => {
  const marks = (severity: Finding["severity"], advances: boolean) =>
    groups(review("x", "openai", [found(at(3), { severity })], { advances }))![0]!.marks;
  expect(marks("blocker", true)).toEqual(["verdict_mismatch"]);
  expect(marks("blocker", false)).toBeUndefined();
  expect(marks("major", true)).toBeUndefined();
  // One of those that agree is enough.
  const x = review("x", "anthropic", [found(at(3), { severity: "blocker" })], { advances: true });
  expect(groups(x, review("y", "openai", [found(at(3))]))).toEqual([
    { kind: "agreed", members: ["x#0", "y#0"], marks: ["verdict_mismatch"] },
  ]);
});

it("names the reviews nobody read and those of another form", () => {
  const lost: Review = { nodeId: "c_q", scope: scope("q"), vendor: "google" };
  const free: Review = {
    ...review("p", "openai", []),
    submission: { execId: "p", advances: true, review: undefined },
  };
  const { unread, unstructured, solo } = run(lost, review("x", "openai", [found(at(1))]), free);
  expect(unread).toEqual([{ nodeId: "c_q", scope: scope("q") }]);
  expect(unstructured).toEqual([{ nodeId: "c_p", scope: scope("p") }]);
  expect(solo).toEqual(["x#0"]);
});

it("goes by weight and category, not by number, where two say the same of one place", () => {
  const [note, blocker] = [
    found(at(3), { severity: "note" }),
    found(at(3), { severity: "blocker" }),
  ];
  const y = review("y", "openai", [found(at(3))]);
  const both = (findings: ReadonlyArray<Finding>) => run(review("x", "google", findings), y).agreed;
  expect(both([note, blocker])).toEqual(["x#1"]);
  expect(both([blocker, note])).toEqual(["x#0"]);
  const [security, test] = [
    found(at(3), { category: "security" }),
    found(at(3), { category: "test" }),
  ];
  expect(run(review("x", "google", [security, test])).solo).toEqual(["x#0", "x#1"]);
  expect(run(review("x", "google", [test, security])).solo).toEqual(["x#1", "x#0"]);
});

it("lists the same 100 whatever the order of findings alike in weight and place (audit N1)", () => {
  const many = Array.from({ length: 101 }, (_, i) =>
    found(at(1), { claim: `c${i}`, category: i % 2 === 0 ? "security" : "test" }),
  );
  const listed = (findings: ReadonlyArray<Finding>) =>
    groups(review("x", "openai", findings))!.map(({ members: [id] }) => {
      const { category, claim } = findings[Number(id!.split("#")[1])]!;
      return `${category} ${claim}`;
    });
  expect(listed(many.toReversed())).toEqual(listed(many));
});

it("lists 100 groups, the gravest, and counts the rest", () => {
  const files = new Map(
    Array.from({ length: 100 }, (_, i): [string, string] => [`f${String(i)}`, TEXT]),
  );
  const many = [...files.keys()].map((path) => found(at(1), { path, severity: "minor" }));
  const grave = found(at(2), { severity: "blocker", path: "f99" });
  const said = reconcile([review("x", "openai", many), review("y", "openai", [grave])], files);
  expect(said.groups).toHaveLength(100);
  expect(said.groups![0]!.members).toEqual(["y#0"]);
  expect(said.more).toBe(1);
  expect(said.solo).toHaveLength(101);
  expect(reconcile([review("x", "openai", many)], files)).not.toHaveProperty("more");
});

describe("whatever they say", () => {
  const line = fc.integer({ min: 1, max: 12 });
  const lines = fc.oneof(
    { weight: 1, arbitrary: fc.constant(null) },
    { weight: 1, arbitrary: fc.constant({ from: 3, to: 3, quote: "}" }) },
    {
      weight: 6,
      arbitrary: fc.tuple(line, line).map(([a, b]) => at(Math.min(a, b), Math.max(a, b))),
    },
  );
  const path = fc.constantFrom("a.ts", "b.ts", "gone.ts");
  const category = fc.constantFrom<Finding["category"]>("correctness", "security");
  const severity = fc.constantFrom<Finding["severity"]>("blocker", "major", "minor", "note");
  const vendor = fc.constantFrom<Review["vendor"]>("anthropic", "openai", "google");
  const submission = fc.record({
    advances: fc.boolean(),
    review: fc.option(
      fc.record({
        findings: fc
          .array(fc.record({ path, lines, category, severity }), { maxLength: 6 })
          .map((all) => all.map((f, i) => found(f.lines, { ...f, claim: `c${i}` }))),
        cleared: fc.array(
          fc.record({ path, lines, category }).map((c) => cleared(c.lines, c)),
          { maxLength: 3 },
        ),
        prior: fc.constant([]),
      }),
      { nil: undefined },
    ),
  });
  const reviews = fc
    .array(fc.tuple(vendor, fc.option(submission, { nil: undefined })), { maxLength: 5 })
    .map((all) =>
      all.map(([by, said], i): Review => {
        const who = { nodeId: `c_${i}`, scope: scope(String(i)), vendor: by };
        return said === undefined ? who : { ...who, submission: { ...said, execId: `e${i}` } };
      }),
    );
  const LAW = { seed: 20261223, numRuns: 400 };

  it("each finding is in one group, each review in one list, and the log takes it", () => {
    const logs = Schema.is(DurableEventData["findings.reconciled"]);
    fc.assert(
      fc.property(reviews, (all) => {
        const said = run(...all);
        expect(logs(said)).toBe(true);
        const ids = all.flatMap(({ submission: s }) =>
          (s?.review?.findings ?? []).map((_, n) => `${s!.execId}#${n}`),
        );
        expect(said.groups!.flatMap(({ members }) => members).toSorted()).toEqual(ids.toSorted());
        const names = [...said.unread!, ...said.unstructured!].map(({ nodeId }) => nodeId);
        const without = all.filter(({ submission: s }) => s?.review === undefined);
        expect(names.toSorted()).toEqual(without.map(({ nodeId }) => nodeId));
      }),
      LAW,
    );
  });

  it("the order of the reviews changes nothing", () => {
    fc.assert(
      fc.property(
        reviews.chain((all) =>
          fc.tuple(
            fc.constant(all),
            fc.shuffledSubarray(all, { minLength: all.length, maxLength: all.length }),
          ),
        ),
        ([all, shuffled]) => {
          expect(run(...shuffled)).toEqual(run(...all));
        },
      ),
      LAW,
    );
  });

  it("the order of a review's findings changes nothing but their numbers", () => {
    fc.assert(
      fc.property(reviews, (all) => {
        const turned = all.map((r): Review => {
          const s = r.submission;
          if (s?.review === undefined) return r;
          const { findings, cleared: c } = s.review;
          const back = { findings: findings.toReversed(), cleared: c.toReversed(), prior: [] };
          return { ...r, submission: { ...s, review: back } };
        });
        const size = new Map(
          all.map(({ submission: s }) => [s?.execId, s?.review?.findings.length ?? 0]),
        );
        const renumber = (id: string) => {
          const [exec, n] = id.split("#");
          return `${exec}#${size.get(exec)! - 1 - Number(n)}`;
        };
        const said = run(...turned);
        expect({
          ...said,
          agreed: said.agreed.map(renumber),
          solo: said.solo.map(renumber),
          contested: said.contested.map(renumber),
          groups: said.groups!.map((g) => ({ ...g, members: g.members.map(renumber) })),
        }).toEqual(run(...all));
      }),
      LAW,
    );
  });

  it("no group is agreed by one vendor or has one review twice, and any two in it meet", () => {
    fc.assert(
      fc.property(reviews, (all) => {
        const by = new Map(all.map((r) => [r.submission?.execId, r]));
        for (const { kind, members } of run(...all).groups!) {
          const those = members.map((id) => {
            const [exec, n] = id.split("#");
            const r = by.get(exec)!;
            return { vendor: r.vendor, f: r.submission!.review!.findings[Number(n)]! };
          });
          if (kind === "agreed")
            expect(new Set(those.map((m) => m.vendor)).size).toBeGreaterThan(1);
          expect(new Set(members.map((id) => id.split("#")[0])).size).toBe(members.length);
          if (members.length === 1) continue;
          for (const { f: p } of those)
            for (const { f: q } of those) {
              expect([p.path, p.category]).toEqual([q.path, q.category]);
              expect(p.lines!.from).toBeLessThanOrEqual(q.lines!.to);
            }
        }
      }),
      LAW,
    );
  });
});

describe("a review that wrote the breaks of its quotes out as letters", () => {
  /** As one of three real companies' did (ledger 2026-12-24-m4-acceptance.md §3). */
  const spelled = (from: number, to: number) => ({
    from,
    to,
    quote: `  ${quote(from, to).replaceAll("\n", String.raw`\n  `)}`,
  });

  it("is heard where it clears what another found, and has its own finding placed", () => {
    const x = review("x", "openai", [found(at(2), { severity: "blocker" })], { advances: true });
    const y = review("y", "google", [found(spelled(4, 7), { path: "b.ts" })], {
      cleared: [cleared(spelled(1, 2))],
    });
    expect(run(x, y)).toMatchObject({
      contested: ["x#0"],
      solo: ["y#0"],
      groups: [
        { kind: "contested", members: ["x#0"], marks: ["verdict_mismatch"] },
        { kind: "solo", members: ["y#0"] },
      ],
    });
    expect(groups(x, y)![1]).not.toHaveProperty("marks");
  });
});
