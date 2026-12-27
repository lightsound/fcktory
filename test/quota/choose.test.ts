import { describe, expect, it } from "@effect/vitest";
import type { RoleBinding } from "../../src/ir/types.ts";
import { type AccountCut, chooseAll as choose, cutStanding } from "../../src/quota/choose.ts";
import { EMPTY_QUOTA, policyOf, record, standingOf } from "../../src/quota/policy.ts";
import type { QuotaObservation } from "../../src/schema/types.ts";

/*
 * What becomes of an AI that is about to start (docs/design/m4-quota-switch.md §2, §5): it
 * starts on a candidate, waits, is missed (a council's branch alone), or is suspended. The
 * table of docs/review/ledgers/2026-12-23-m4-3a2.md, row by row.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = 1_000 * HOUR;
const DEFAULTS = {
  switchAfterMs: 15 * MIN,
  waitUpToMs: 300 * MIN,
  onMissing: "proceed" as "proceed" | "suspend",
};

type Standing =
  | "go"
  | {
      readonly why: "quota_exhausted" | "rate_limited" | "reserve";
      readonly resumeAt?: number;
      /** The minute after a first 429: no wait for a quota, so no setting shortens it. */
      readonly brief?: true;
      readonly retryAt?: number;
    };
interface Candidate {
  readonly index: number;
  readonly vendor: string;
  readonly model: string;
  readonly standing: Standing;
}
interface Part {
  readonly key: string;
  readonly candidates: ReadonlyArray<Candidate>;
  /** How often this very node was cut already. */
  readonly cuts: number;
  /** Since when it is held back; from now unless said. */
  readonly since?: number;
  /** The councils it is in, the innermost first. */
  readonly councils?: ReadonlyArray<{
    readonly id: string;
    /** The branch it is in there; its own by its key, unless said. */
    readonly branch?: string;
    /** Nothing there runs or can start but what is in this list, and a branch has a result. */
    readonly settled: boolean;
  }>;
  /** What the other branches of its councils used or are to use first. */
  readonly taken?: ReadonlyArray<{ readonly vendor: string; readonly model: string }>;
}
type Settings = typeof DEFAULTS;

const chooseAll = async (parts: ReadonlyArray<Part>, settings: Settings = DEFAULTS) =>
  choose({
    now: NOW,
    settings,
    parts: parts.map(({ councils, ...one }) => ({
      ...one,
      ...(councils === undefined
        ? {}
        : { councils: councils.map((c) => ({ branch: one.key, ...c })) }),
    })),
  } as Parameters<typeof choose>[0]);
const back = (ms: number, why: "quota_exhausted" | "reserve" = "quota_exhausted"): Standing => ({
  why,
  resumeAt: NOW + ms,
});
const UNKNOWN: Standing = { why: "quota_exhausted" };
const BRIEF: Standing = { why: "rate_limited", resumeAt: NOW + MIN, brief: true };

const VENDORS = ["anthropic", "openai", "google"];
const cast = (...standings: ReadonlyArray<Standing>): ReadonlyArray<Candidate> =>
  standings.map((standing, index) => ({
    index,
    vendor: VENDORS[index]!,
    model: `m${index}`,
    standing,
  }));
const part = (candidates: ReadonlyArray<Candidate>, rest: Partial<Part> = {}): Part => ({
  key: "n",
  candidates,
  cuts: 1,
  ...rest,
});
const council = (
  settled: boolean,
  taken: ReadonlyArray<{ vendor: string; model: string }> = [],
) => ({
  councils: [{ id: "P", settled }],
  taken,
});

const use = (index: number) => ({ _tag: "use", index });
const wait = (index: number, ms: number) => ({ _tag: "wait", index, until: NOW + ms });
const suspend = (index = 0) => ({ _tag: "suspend", index });
const MISS = { _tag: "miss", index: 0 };

type Row = readonly [string, Part, object, Partial<Settings>?];

const ROWS: ReadonlyArray<Row> = [
  // §2, the five branches and their edges.
  ["1: the head is free", part(cast("go", "go")), use(0)],
  [
    "2: the head is back in 15 min, a fallback is free",
    part(cast(back(15 * MIN), "go")),
    wait(0, 15 * MIN),
  ],
  ["3: the head is back 1 ms later than that", part(cast(back(15 * MIN + 1), "go")), use(1)],
  ["3: the head's return is unknown", part(cast(UNKNOWN, "go")), use(1)],
  ["3: the first fallback is out, the second free", part(cast(UNKNOWN, back(MIN), "go")), use(2)],
  ["4: nobody free, the head back in 5 h", part(cast(back(5 * HOUR))), wait(0, 5 * HOUR)],
  ["4: nobody free, a fallback back first", part(cast(back(4 * HOUR), back(HOUR))), wait(1, HOUR)],
  [
    "4: the head unknown, a fallback back in 2 h",
    part(cast(UNKNOWN, back(2 * HOUR))),
    wait(1, 2 * HOUR),
  ],
  ["5: 1 ms beyond 5 h", part(cast(back(5 * HOUR + 1))), suspend()],
  ["5: unknown", part(cast(UNKNOWN, UNKNOWN)), suspend()],
  ["the reserve is as a spent quota", part(cast(back(16 * MIN, "reserve"), "go")), use(1)],
  // A 429 and the limit of three.
  ["a first 429 waits its minute", part(cast(BRIEF, "go")), wait(0, MIN)],
  [
    "cut three times: neither waits nor switches",
    part(cast(back(MIN), "go"), { cuts: 3 }),
    suspend(),
  ],
  ["cut three times: not even on a free head", part(cast("go", "go"), { cuts: 3 }), suspend()],
  ["cut twice goes on", part(cast(UNKNOWN, "go"), { cuts: 2 }), use(1)],
  // The settings.
  ["switchAfter 0 switches at once", part(cast(back(1), "go")), use(1), { switchAfterMs: 0 }],
  [
    "waitUpTo 0 suspends at once",
    part(cast(back(1))),
    suspend(),
    { switchAfterMs: 0, waitUpToMs: 0 },
  ],
  [
    "both 0 keep the minute of a 429",
    part(cast(BRIEF, "go")),
    wait(0, MIN),
    { switchAfterMs: 0, waitUpToMs: 0 },
  ],
  [
    "waitUpTo of 7 days waits 7 days",
    part(cast(back(168 * HOUR))),
    wait(0, 168 * HOUR),
    { waitUpToMs: 168 * HOUR },
  ],
  // plan refuses a switchAfter above waitUpTo; read from a log, it counts for every candidate alike.
  [
    "switchAfter above waitUpTo: the head is waited for",
    part(cast(back(MIN))),
    wait(0, MIN),
    { waitUpToMs: 0 },
  ],
  [
    "switchAfter above waitUpTo: and so is a fallback",
    part(cast(UNKNOWN, back(MIN))),
    wait(1, MIN),
    { waitUpToMs: 0 },
  ],
  // §5, a council.
  [
    "council: the head is back in 15 min",
    part(cast(back(15 * MIN)), council(true)),
    wait(0, 15 * MIN),
  ],
  ["council: a fallback takes over", part(cast(UNKNOWN, "go"), council(true)), use(1)],
  [
    "council: nobody takes over, the rest has a result",
    part(cast(back(HOUR)), council(true)),
    MISS,
  ],
  [
    "council: the rest has none yet, back in 1 h",
    part(cast(back(HOUR)), council(false)),
    wait(0, HOUR),
  ],
  ["council: the rest has none, unknown", part(cast(UNKNOWN), council(false)), suspend()],
  [
    "council: a fallback another branch uses is none",
    part(cast(UNKNOWN, "go"), council(true, [{ vendor: "openai", model: "m1" }])),
    MISS,
  ],
  [
    "council: another model of that vendor is one",
    part(cast(UNKNOWN, "go"), council(true, [{ vendor: "openai", model: "x" }])),
    use(1),
  ],
  [
    "council: a head another branch uses stays",
    part(cast("go"), council(true, [{ vendor: "anthropic", model: "m0" }])),
    use(0),
  ],
  ["council: cut three times", part(cast("go", "go"), { cuts: 3, ...council(true) }), MISS],
  [
    "council, suspend: back in 1 h",
    part(cast(back(HOUR)), council(true)),
    wait(0, HOUR),
    { onMissing: "suspend" },
  ],
  [
    "council, suspend: unknown",
    part(cast(UNKNOWN), council(true)),
    suspend(),
    { onMissing: "suspend" },
  ],
  [
    "council, suspend: a fallback still takes over",
    part(cast(UNKNOWN, "go"), council(true)),
    use(1),
    { onMissing: "suspend" },
  ],
  // The council's fallbacks: back soon, back later but taken.
  [
    "council: the head far off, a fallback back in 15 min",
    part(cast(UNKNOWN, back(15 * MIN)), council(true)),
    wait(1, 15 * MIN),
  ],
  [
    "council: a fallback back later than that",
    part(cast(UNKNOWN, back(15 * MIN + 1)), council(true)),
    MISS,
  ],
  [
    "council: a taken fallback is not waited for",
    part(cast(UNKNOWN, back(MIN)), council(false, [{ vendor: "openai", model: "m1" }])),
    suspend(),
  ],
  [
    "council: every fallback taken leaves the head",
    part(
      cast(back(HOUR), "go", "go"),
      council(false, [
        { vendor: "openai", model: "m1" },
        { vendor: "google", model: "m2" },
      ]),
    ),
    wait(0, HOUR),
  ],
  // Waits are measured from when it was held back, whatever the vendor says next.
  [
    "held for 10 min already, the head back in 5",
    part(cast(back(5 * MIN), "go"), { since: NOW - 10 * MIN }),
    wait(0, 5 * MIN),
  ],
  [
    "held for 10 min already, the head back in 6",
    part(cast(back(6 * MIN), "go"), { since: NOW - 10 * MIN }),
    use(1),
  ],
  [
    "held for 5 h already, the head back in a moment",
    part(cast(back(1)), { since: NOW - 5 * HOUR }),
    suspend(),
  ],
  [
    "held for long, then a first 429: its minute",
    part(cast(BRIEF, "go"), { since: NOW - 5 * HOUR }),
    wait(0, MIN),
  ],
];

describe("chooseAll, one part", () => {
  for (const [name, one, expected, settings] of ROWS) {
    it(name, async () => {
      expect(await chooseAll([one], { ...DEFAULTS, ...settings })).toMatchObject([expected]);
    });
  }

  it("says what a switch left, and why", async () => {
    expect(await chooseAll([part(cast(back(HOUR, "reserve"), "go"))])).toEqual([
      {
        _tag: "use",
        index: 1,
        switched: {
          from: { index: 0, vendor: "anthropic", model: "m0" },
          why: "reserve",
          resumeAt: NOW + HOUR,
        },
      },
    ]);
    expect(await chooseAll([part(cast("go"))])).toEqual([{ _tag: "use", index: 0 }]);
  });
});

describe("chooseAll says when the quota is back, if anyone knows", () => {
  const why = "quota_exhausted";
  it("of a missed branch", async () => {
    const gone = (standing: Standing) => chooseAll([part(cast(standing), council(true))]);
    expect(await gone(back(HOUR))).toStrictEqual([
      { _tag: "miss", index: 0, why, resumeAt: NOW + HOUR },
    ]);
    expect(await gone(UNKNOWN)).toStrictEqual([{ _tag: "miss", index: 0, why }]);
  });

  it("of a suspended one", async () => {
    expect(await chooseAll([part(cast(back(6 * HOUR)))])).toStrictEqual([
      { _tag: "suspend", index: 0, why, resumeAt: NOW + 6 * HOUR },
    ]);
    expect(await chooseAll([part(cast(UNKNOWN))])).toStrictEqual([
      { _tag: "suspend", index: 0, why },
    ]);
  });
});

describe("chooseAll, parts together", () => {
  it("gives a fallback two branches want to the one written first", async () => {
    const branch = (key: string) => part(cast(UNKNOWN, "go"), { key, ...council(true) });
    // The second is not missed yet: the first is about to run.
    expect(await chooseAll([branch("a"), branch("b")])).toMatchObject([use(1), suspend()]);
  });

  it("leaves a fallback to the branch whose own head it is", async () => {
    const a = part(cast(UNKNOWN, "go"), { key: "a", ...council(true) });
    const own = { index: 0, vendor: "openai", model: "m1", standing: "go" } as const;
    const b = part([own], { key: "b", ...council(true) });
    expect(await chooseAll([a, b])).toMatchObject([suspend(), use(0)]);
    // One cut three times keeps it until the log says it is missed: that comes first.
    expect(await chooseAll([a, { ...b, cuts: 3 }])).toMatchObject([suspend(), MISS]);
    // The others of the council wait for that too, but for one that can start.
    const c = part(cast(UNKNOWN), { key: "c", ...council(true) });
    const free = part(cast("go"), { key: "d", ...council(true) });
    expect(await chooseAll([a, { ...b, cuts: 3 }, c, free])).toMatchObject([
      suspend(),
      MISS,
      suspend(),
      use(0),
    ]);
    // It is owed one that is back soon as well, not one that is not.
    const soon = part(cast(UNKNOWN, back(MIN)), { key: "a", ...council(true) });
    const late = part(cast(UNKNOWN, back(HOUR)), { key: "a", ...council(true) });
    expect(await chooseAll([soon, { ...b, cuts: 3 }])).toMatchObject([suspend(), MISS]);
    expect(await chooseAll([late, { ...b, cuts: 3 }])).toMatchObject([MISS, MISS]);
  });

  /** A branch whose own head is the fallback of `cast(UNKNOWN, "go")`, by another account. */
  const headed = (standing: Standing, more: Partial<Part> = {}) =>
    part([{ index: 0, vendor: "openai", model: "m1", standing }], {
      key: "b",
      ...council(true),
      ...more,
    });
  const wants = part(cast(UNKNOWN, "go"), { key: "a", ...council(true) });

  it("leaves it to a branch that may yet use its head", async () => {
    // It waits a short while, or long, or nobody knows how long.
    expect(await chooseAll([wants, headed(back(10 * MIN))])).toMatchObject([
      suspend(),
      wait(0, 10 * MIN),
    ]);
    const open = { ...wants, ...council(false) };
    expect(await chooseAll([open, headed(back(HOUR), council(false))])).toMatchObject([
      suspend(),
      wait(0, HOUR),
    ]);
    expect(await chooseAll([open, headed(UNKNOWN, council(false))])).toMatchObject([
      suspend(),
      suspend(),
    ]);
  });

  it("leaves it to a branch cut three times that a resume lets try again", async () => {
    const thrice = headed("go", { cuts: 3 });
    expect(await chooseAll([wants, thrice], { ...DEFAULTS, onMissing: "suspend" })).toMatchObject([
      suspend(),
      suspend(),
    ]);
    // Nor is it sure to be missed while its council cannot go on without it.
    expect(await chooseAll([wants, { ...thrice, ...council(false) }])).toMatchObject([
      { _tag: "miss" },
      suspend(),
    ]);
  });

  it("waits for one cut three times that only an outer council can go on without", async () => {
    const councils = [
      { id: "in", settled: false },
      { id: "P", settled: true },
    ];
    expect(await chooseAll([wants, headed("go", { cuts: 3, councils })])).toMatchObject([
      suspend(),
      MISS,
    ]);
  });

  it("leaves it to a branch that takes a fallback of its own, for it may come back", async () => {
    const own = [
      { index: 0, vendor: "openai", model: "m1", standing: UNKNOWN },
      { index: 1, vendor: "google", model: "m2", standing: "go" },
    ] as const;
    const moved = part(own, { key: "b", ...council(true) });
    expect(await chooseAll([moved, wants])).toMatchObject([use(1), suspend()]);
  });

  it("lets the AIs of one branch share a fallback: together they are one voice", async () => {
    const same = (key: string) => ({
      ...part(cast(UNKNOWN, "go"), { key }),
      councils: [{ id: "P", branch: "x", settled: false }],
    });
    expect(await chooseAll([same("a"), same("b")])).toMatchObject([use(1), use(1)]);
    // Unless a council inside sets them apart.
    const apart = (key: string) => ({
      ...same(key),
      councils: [{ id: "Q", branch: key, settled: false }, ...same(key).councils],
    });
    expect(await chooseAll([apart("a"), apart("b")])).toMatchObject([use(1), suspend()]);
  });

  it("misses all of an inner council's cut branches when only the outer one can go on", async () => {
    const inner = (key: string, outer: boolean, candidates = cast(UNKNOWN)) =>
      part(candidates, {
        key,
        councils: [
          { id: "in", settled: false },
          { id: "out", settled: outer },
        ],
      });
    expect(await chooseAll([inner("a", true), inner("b", true)])).toMatchObject([MISS, MISS]);
    expect(await chooseAll([inner("a", false), inner("b", false)])).toMatchObject([
      suspend(),
      suspend(),
    ]);
    // One of them can still start: none is missed yet.
    expect(await chooseAll([inner("a", true), inner("b", true, cast("go"))])).toMatchObject([
      suspend(),
      use(0),
    ]);
  });

  it("misses a branch whose fallback went to one outside its inner council", async () => {
    const of = (key: string, ...councils: NonNullable<Part["councils"]>) =>
      part(cast(UNKNOWN, "go"), { key, councils });
    const outer = (branch: string) => ({ id: "P", branch, settled: false });
    expect(
      await chooseAll([of("a", outer("x")), of("b", { id: "Q", settled: true }, outer("y"))]),
    ).toMatchObject([use(1), MISS]);
  });

  it("lets parts outside a council share a fallback", async () => {
    const one = part(cast(UNKNOWN, "go"));
    expect(await chooseAll([one, { ...one, key: "b" }])).toMatchObject([use(1), use(1)]);
  });

  it("lets parts of different councils share one too", async () => {
    const of = (id: string) => ({
      ...part(cast(UNKNOWN, "go"), { key: id }),
      councils: [{ id, settled: false }],
    });
    expect(await chooseAll([of("P"), of("Q")])).toMatchObject([use(1), use(1)]);
  });

  it("misses every branch nobody takes over at once", async () => {
    const branch = (key: string) => part(cast(UNKNOWN), { key, ...council(true) });
    expect(await chooseAll([branch("a"), branch("b")])).toMatchObject([MISS, MISS]);
  });

  it("misses none while another of its council waits 15 min or less", async () => {
    const soon = part(cast(back(MIN)), { key: "a", ...council(true) });
    const gone = part(cast(UNKNOWN), { key: "b", ...council(true) });
    expect(await chooseAll([soon, gone])).toMatchObject([wait(0, MIN), suspend()]);
  });

  it("never goes on when every branch was cut", async () => {
    const branch = (key: string) => part(cast(UNKNOWN), { key, ...council(false) });
    expect(await chooseAll([branch("a"), branch("b")])).toMatchObject([suspend(), suspend()]);
  });
});

describe("cutStanding: an account this run was cut on", () => {
  const cut = (ago: number, rest: object = {}) => ({
    at: NOW - ago,
    why: "quota_exhausted",
    ...rest,
  });
  /** The ledger holds it without a reset: free to try once its cooldown ends. */
  const cooling = (ms: number) => ({ why: "quota_exhausted" as const, retryAt: NOW + ms });
  type Case = readonly [string, Standing, ReadonlyArray<object>, Standing, number?];
  const CASES: ReadonlyArray<Case> = [
    ["never cut: as the ledger says", back(HOUR), [], back(HOUR)],
    ["unknown, 61 s ago: not free though the ledger is", "go", [cut(61_000)], UNKNOWN],
    ["unknown, 1 ms short of 5 h", "go", [cut(5 * HOUR - 1)], UNKNOWN],
    ["unknown, 5 h ago", "go", [cut(5 * HOUR)], "go"],
    ["unknown, a suspension since", "go", [cut(MIN, { suspended: true })], "go"],
    [
      "unknown, cut again after the suspension",
      "go",
      [cut(HOUR, { suspended: true }), cut(MIN)],
      UNKNOWN,
    ],
    ["known, not reached", "go", [cut(MIN, { resumeAt: NOW + 1 })], back(1)],
    ["known, reached", "go", [cut(MIN, { resumeAt: NOW })], "go"],
    [
      "known, a suspension since: still not back",
      "go",
      [cut(MIN, { resumeAt: NOW + 1, suspended: true })],
      back(1),
    ],
    ["a first 429, just now", "go", [cut(0, { why: "rate_limited", first: true })], BRIEF],
    ["a first 429, 60 s ago", "go", [cut(MIN, { why: "rate_limited", first: true })], "go"],
    [
      "not cut here, no reset known: the ledger's cooldown, as a short wait",
      cooling(MIN),
      [],
      { why: "quota_exhausted", resumeAt: NOW + MIN, brief: true },
    ],
    [
      "held for 40 s, and the cooldown began anew: 20 s more",
      cooling(MIN),
      [],
      { why: "quota_exhausted", resumeAt: NOW + 20_000, brief: true },
      NOW - 40_000,
    ],
    ["held for a minute: unknown from then on", cooling(1), [], UNKNOWN, NOW - MIN],
    ["cut here too: no cooldown", cooling(MIN), [cut(1)], UNKNOWN],
    [
      "a first 429 that the ledger holds too: its minute all the same",
      cooling(30_000),
      [cut(0, { why: "rate_limited", first: true })],
      BRIEF,
    ],
    [
      "cut here until later, and in a cooldown: nobody knows",
      cooling(MIN),
      [cut(1, { resumeAt: NOW + HOUR })],
      UNKNOWN,
    ],
    [
      "a 429 that said when",
      "go",
      [cut(0, { why: "rate_limited", first: true, resumeAt: NOW + HOUR })],
      { why: "rate_limited", resumeAt: NOW + HOUR },
    ],
    [
      "a second 429 that said when: its word all the same",
      "go",
      [cut(0, { why: "rate_limited", resumeAt: NOW + HOUR })],
      { why: "rate_limited", resumeAt: NOW + HOUR },
    ],
    ["two cuts, one unknown", "go", [cut(9), cut(MIN, { resumeAt: NOW + HOUR })], UNKNOWN],
    [
      "two cuts, the later one",
      "go",
      [cut(9, { resumeAt: NOW + HOUR }), cut(9, { resumeAt: NOW + MIN })],
      back(HOUR),
    ],
    [
      "the later of the ledger's and the cut's",
      back(2 * HOUR),
      [cut(9, { resumeAt: NOW + HOUR })],
      back(2 * HOUR),
    ],
    [
      "both until the same time: the ledger's word",
      back(HOUR, "reserve"),
      [cut(9, { resumeAt: NOW + HOUR })],
      back(HOUR, "reserve"),
    ],
    ["a second 429", "go", [cut(MIN, { why: "rate_limited" })], { why: "rate_limited" }],
  ];
  for (const [name, ledger, cuts, expected, since] of CASES) {
    it(name, async () => {
      expect(cutStanding(ledger, cuts as ReadonlyArray<AccountCut>, NOW, since)).toEqual(expected);
    });
  }
});

describe("standingOf: the ledger says why, and when", () => {
  const BINDING: RoleBinding = {
    vendor: "openai",
    cli: "codex",
    accountId: "a",
    model: "g",
    authProfile: "subscription",
  };
  const seen = (window: string, rest: Partial<QuotaObservation>): QuotaObservation => ({
    vendor: "openai",
    accountId: "a",
    window,
    status: "allowed",
    ...rest,
  });
  const COOLING = { why: "quota_exhausted", retryAt: NOW + MIN };
  type Case = readonly [
    string,
    ReadonlyArray<QuotaObservation>,
    Standing | typeof COOLING,
    number?,
  ];
  const CASES: ReadonlyArray<Case> = [
    ["not seen", [], "go"],
    [
      "rejected, its reset past",
      [seen("w", { status: "rejected", resetsAt: NOW })],
      "go",
      NOW - HOUR,
    ],
    [
      "rejected, with a reset",
      [seen("w", { status: "rejected", resetsAt: NOW + HOUR })],
      back(HOUR),
    ],
    [
      "rejected, without one: its cooldown is no reset",
      [seen("w", { status: "rejected" })],
      COOLING,
    ],
    [
      "past the reserve",
      [seen("w", { utilization: 0.8, resetsAt: NOW + HOUR })],
      back(HOUR, "reserve"),
    ],
    [
      "the latest of two",
      [
        seen("w", { status: "rejected", resetsAt: NOW + HOUR }),
        seen("x", { utilization: 0.9, resetsAt: NOW + 2 * HOUR }),
      ],
      back(2 * HOUR),
    ],
    [
      "one of two unknown",
      [seen("w", { status: "rejected" }), seen("x", { status: "rejected", resetsAt: NOW + HOUR })],
      COOLING,
    ],
  ];
  for (const [name, reports, expected, at = NOW] of CASES) {
    it(name, async () => {
      const state = reports.reduce((s, o) => record(s, o, at), EMPTY_QUOTA);
      expect(standingOf(state, BINDING, NOW, policyOf())).toEqual(expected);
    });
  }
});
