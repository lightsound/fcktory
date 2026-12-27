import { describe, expect, it } from "@effect/vitest";
import { loop, map, on, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import { FINDINGS_V2, type ReviewV1 } from "../../src/ir/findings.ts";
import type { Flow } from "../../src/ir/types.ts";
import type { Seg } from "../../src/schema/types.ts";
import { stopsOf } from "../../src/surface/stops.ts";
import {
  aiStep,
  councilWorld,
  type End,
  eventsOf,
  gate,
  idsOf,
  place,
  REVIEW,
  says,
  two,
} from "../support/council-world.ts";
import { customTool, STRICT_OBJ as S } from "../support/sim-plans.ts";

/* Rounds of a loop that change nothing (docs/design/m4-council-replay.md §2, 3). */

const LOOP = { id: "L", maxAuto: 5, maxHuman: 0, maxTotal: 9, stallFingerprints: 1 };
const again = (body: Flow, config: object = {}) =>
  loop({ ...LOOP, onExhausted: gate, ...config }, body, { repeatOn: ["rejected"] });
const CHECK = step(customTool("t", "t"));
const gate2 = step({ ...(gate as Extract<Flow, { readonly _tag: "step" }>).def, id: "g2" });
const flow = again(seq(aiStep("m"), two("c")));

/** The id of what `c_a` found first in a round, where each round has the three AIs of `flow`. */
const idIn = (round: number, node: "a" | "b" = "a", number = 0) =>
  `r:x${round * 3 - 1}${node === "a" ? "" : ".2"}:c_${node}#${number}`;
type Prior = ReviewV1["prior"][number]["state"];
const said = (
  prior: Readonly<Record<string, Prior>> = {},
  severity: "major" | "minor" = "major",
  origin?: "preexisting",
): ReviewV1 => {
  const { findings, ...rest } = says([place(1)], severity);
  return {
    ...rest,
    findings: findings.map((f) => (origin === undefined ? f : { ...f, origin })),
    prior: Object.entries(prior).map(([id, state]) => ({ id, state, reason: "r" })),
  };
};
const round = (review: ReviewV1 = said(), by: "a" | "b" = "a"): ReadonlyArray<End> => [
  ["m"],
  ["c_a", by === "a" ? "rejected" : "approved", by === "a" ? review : says([])],
  ["c_b", by === "b" ? "rejected" : "approved", by === "b" ? review : says([])],
];
const iterationOf = (scope: ReadonlyArray<Seg>) => {
  const [seg] = scope;
  return seg?.kind === "loop" ? seg.iteration : 0;
};
/** The tree of each round, in turn. */
const trees =
  (...names: ReadonlyArray<string>) =>
  (scope: ReadonlyArray<Seg>) =>
    `tree-${names[iterationOf(scope) - 1]}`;
const run = async (
  rounds: ReadonlyArray<ReadonlyArray<End>>,
  options: Parameters<typeof councilWorld>[2] = {},
  of: Flow = flow,
) => {
  const world = await councilWorld(of, rounds.flat(), options);
  return {
    ...world,
    rounds: eventsOf(world.log, "loop.iteration.started").length,
    stopped: stopsOf(world.log),
    /** What began last. */
    last: eventsOf(world.log, "node.started").at(-1)?.nodeId,
    isAtGate: eventsOf(world.log, "gate.opened").length > 0,
  };
};
const same = trees("x", "x", "x", "x", "x");
const other = trees("a", "b", "c", "d", "e");

describe("rounds that leave the tree as it was", () => {
  it("end the loop once so many in a row did, and not one before", async () => {
    const two = await run([round(), round()], { trees: same });
    expect([two.rounds, two.isAtGate]).toEqual([3, false]);
    const three = await run([round(), round(), round()], { trees: same });
    expect([three.rounds, three.isAtGate]).toEqual([3, true]);
    expect(three.stopped).toEqual([
      { loopId: "L", scope: [], rounds: 3, stall: { why: "tree", rounds: 2, ids: [] } },
    ]);
  });

  it("go by the settings of the reviews, not by the flow's own number", async () => {
    const review = { ...REVIEW, stopWhenUnchanged: 1 };
    const { rounds, isAtGate } = await run([round(), round()], { trees: same, review });
    expect([rounds, isAtGate]).toEqual([2, true]);
  });

  it("do not count where the tree comes back to what it was before the last", async () => {
    for (const last of ["a", "b"]) {
      const world = await run([round(), round(), round()], { trees: trees("a", "b", last) });
      expect([world.rounds, world.isAtGate]).toEqual([4, false]);
    }
  });

  it("do not count where another review sent the work back", async () => {
    const world = await run([round(), round(said(), "b"), round()], { trees: same });
    expect([world.rounds, world.isAtGate]).toEqual([4, false]);
  });

  it("do not count where nobody was to change a file", async () => {
    const words = again(seq(aiStep("m", { workspace: "readonly" }), two("c")));
    const world = await run([round(), round(), round()], {}, words);
    expect([world.rounds, world.isAtGate]).toEqual([4, false]);
  });

  it("do not count a round in which nobody was to write, though one before it did", async () => {
    const readonly = { workspace: "readonly" };
    const look = aiStep("t", { ...readonly, portJsonSchemas: { write: S, read: S } });
    const some = again(
      seq(on(look, { write: aiStep("m"), read: aiStep("w", readonly) }), two("c")),
    );
    const with_ = (first: ReadonlyArray<End>): ReadonlyArray<End> => [
      ...first,
      ...round().slice(1),
    ];
    const wrote = with_([["t", "write"], ["m"]]);
    const read = with_([["t", "read"], ["w"]]);
    const review = { ...REVIEW, stopWhenUnchanged: 1 };
    const isEnded = async (...rounds: ReadonlyArray<ReadonlyArray<End>>) =>
      (await run(rounds, { trees: same, review }, some)).isAtGate;
    expect(await isEnded(wrote, read)).toBe(false);
    expect(await isEnded(wrote, read, wrote)).toBe(false);
    expect(await isEnded(wrote, wrote)).toBe(true);
  });

  it("change nothing in a run without review settings", async () => {
    const world = await run([round(), round(), round()], { trees: same, review: undefined });
    expect([world.rounds, world.isAtGate]).toEqual([4, false]);
    expect(world.stopped).toEqual([]);
  });

  it("fail the run where the flow has no way on, and it is said why", async () => {
    const bare = loop(LOOP, seq(aiStep("m"), two("c")), { repeatOn: ["rejected"] });
    const { log, stopped } = await run([round(), round(), round()], { trees: same }, bare);
    expect(eventsOf(log, "run.failed")[0]!.data.failure).toBe("budget_exceeded");
    expect(stopped).toMatchObject([{ loopId: "L", stall: { why: "tree" } }]);
  });

  it("stay the reason, whatever is written after the loop", async () => {
    const mended = again(seq(aiStep("m"), two("c")), { onExhausted: seq(aiStep("m2"), gate) });
    const { log, isAtGate, stopped } = await run(
      [round(), round(), round(), [["m2"]]],
      { trees: (scope, id) => (id === "m2" ? "tree-new" : same(scope)) },
      mended,
    );
    expect(isAtGate).toBe(true);
    expect(eventsOf(log, "run.completed")).toHaveLength(1);
    expect(stopped).toMatchObject([{ stall: { why: "tree" } }]);
  });

  it("count the same after a restart", async () => {
    // The writer that was at work is lost with the process, and begins again.
    const retry = { max: 3, on: ["lease_lost"] };
    const kept = again(seq(aiStep("m", { retry }), two("c")));
    const rounds = [round(), ["restart"], round(), ["restart"], round()] as const;
    const world = await run(rounds, { trees: same }, kept);
    expect(eventsOf(world.log, "node.failed")).toHaveLength(2);
    expect([world.rounds, world.isAtGate]).toEqual([3, true]);
  });

  it("count by the loop's own number where it has no review", async () => {
    const checks = (stallFingerprints: number) =>
      seq(
        loop(
          { ...LOOP, stallFingerprints, onExhausted: aiStep("x") },
          seq(aiStep("m"), step(customTool("t", "t"))),
          { repeatOn: ["fail"] },
        ),
        gate,
      );
    const ends = (n: number) => Array.from({ length: n }, () => [["m"], ["t", "fail"]] as const);
    const review = { ...REVIEW, stopWhenUnchanged: 1 };
    const first = await run(ends(2), { trees: same, review }, checks(1));
    expect(first.last).toBe("x");
    const second = await run(ends(2), { trees: same, review }, checks(2));
    expect(second.last).toBe("m");
  });
});

describe("whose number it is", () => {
  it("is the loop's own where only a shadow reviews in it", async () => {
    const beside = par(
      { w: aiStep("w", { workspace: "readonly" }), s: shadow(two("c")) },
      { id: "p", join: "all" },
    );
    const watched = loop({ ...LOOP, onExhausted: gate }, seq(aiStep("m"), beside, CHECK), {
      repeatOn: ["fail"],
    });
    const ends: ReadonlyArray<End> = [
      ["m"],
      ["w"],
      ["c_a", "approved", says([])],
      ["c_b", "approved", says([])],
      ["t", "fail"],
    ];
    const review = { ...REVIEW, stopWhenUnchanged: 3 };
    const world = await run([ends, ends], { trees: same, review }, watched);
    expect([world.rounds, world.isAtGate]).toEqual([2, true]);
  });

  it("is the loop's own where a check stands in the room of the reviews", async () => {
    const check = { ...customTool("t", "t"), station: "council_room" };
    const checked = loop(
      { ...LOOP, onExhausted: gate },
      seq(aiStep("m"), step(check as Parameters<typeof step>[0])),
      { repeatOn: ["fail"] },
    );
    const ends: ReadonlyArray<End> = [["m"], ["t", "fail"]];
    const review = { ...REVIEW, stopWhenUnchanged: 3 };
    const world = await run([ends, ends], { trees: same, review }, checked);
    expect([world.rounds, world.isAtGate]).toEqual([2, true]);
  });

  it("does not count what another loop before it wrote", async () => {
    const writes = loop(
      { ...LOOP, id: "K", stallFingerprints: 9, onExhausted: gate },
      seq(aiStep("m"), CHECK),
      {
        repeatOn: ["fail"],
      },
    );
    const looks = loop({ ...LOOP, onExhausted: gate2 }, step(customTool("u", "u")), {
      repeatOn: ["fail"],
    });
    const world = await run(
      [[["m"], ["t", "fail"]], [["m"], ["t", "pass"]], [["u", "fail"]], [["u", "fail"]]],
      { trees: same },
      seq(writes, looks),
    );
    expect([world.last, world.isAtGate]).toEqual(["u", false]);
    expect(world.rounds).toBe(5);
  });

  it("counts each time a loop is entered anew by itself", async () => {
    const inner = loop(
      { ...LOOP, id: "I", stallFingerprints: 1, onExhausted: aiStep("n") },
      seq(aiStep("m"), CHECK),
      {
        repeatOn: ["fail"],
      },
    );
    const outer = seq(
      loop(
        { ...LOOP, stallFingerprints: 9, onExhausted: gate },
        seq(inner, step(customTool("u", "u"))),
        {
          repeatOn: ["fail"],
        },
      ),
      gate2,
    );
    const once: ReadonlyArray<End> = [["m"], ["t", "fail"]];
    const world = await run(
      [once, once, [["n"], ["u", "fail"]], once],
      { trees: () => "x" },
      outer,
    );
    // The first round of the second time is set against nothing of the first.
    expect(world.last).toBe("m");
    expect(world.stopped).toEqual([]);
  });
});

describe("a loop in an item of a map", () => {
  it("stays ended, whatever is written in the items after it", async () => {
    const end = aiStep("n", { workspace: "readonly" });
    const each = loop({ ...LOOP, onExhausted: end }, seq(aiStep("m"), CHECK), {
      repeatOn: ["fail"],
    });
    const items = { keySelectorId: "path", maxItems: 2, maxConcurrent: 1 };
    const flowOf = seq(map({ sourceId: "changed_files" }, each, items), gate);
    const once = (key: string): ReadonlyArray<End> => [[`m@${key}`], [`t@${key}`, "fail"]];
    const world = await run(
      [once("k1"), once("k1"), [["n@k1"]], once("k2"), once("k2")],
      {
        keys: ["k1", "k2"],
        trees: ([item, seg]) =>
          item?.kind === "map" && item.key === "k2" && seg?.kind === "loop"
            ? `tree-${seg.iteration}`
            : "x",
      },
      flowOf,
    );
    expect(world.rounds).toBe(5);
    const k1 = eventsOf(world.log, "loop.iteration.started").filter(({ scope }) =>
      scope.some((seg) => seg.kind === "map" && seg.key === "k1"),
    );
    expect(k1).toHaveLength(2);
  });
});

describe("a finding that stays", () => {
  it("ends the loop once its reviewer said so in so many rounds in a row", async () => {
    const stays = said({ [idIn(1)]: "persists" });
    const { rounds, stopped } = await run([round(), round(stays), round(stays)], {
      trees: other,
    });
    expect(rounds).toBe(3);
    expect(stopped).toEqual([
      { loopId: "L", scope: [], rounds: 3, stall: { why: "finding", rounds: 2, ids: [idIn(1)] } },
    ]);
  });

  it("ends a loop of a shadow as well", async () => {
    const aside = loop({ ...LOOP, onExhausted: aiStep("n", { workspace: "readonly" }) }, two("c"), {
      repeatOn: ["rejected"],
    });
    const beside = par(
      { w: aiStep("w", { workspace: "readonly" }), s: shadow(aside) },
      { id: "p", join: "all" },
    );
    const whole = seq(aiStep("m"), beside, gate);
    const first = await councilWorld(whole, [["m"], ...round().slice(1)]);
    const stays = said({ [`${idsOf(first.log, "c_a")[0]}#0`]: "persists" });
    const { rounds, last } = await run(
      [[["m"]], ...[said(), stays, stays].map((review) => round(review).slice(1))],
      {},
      whole,
    );
    expect([rounds, last]).toEqual([3, "n"]);
  });

  it("does as well where it is the gravest there is", async () => {
    const blocker = (prior: Readonly<Record<string, Prior>> = {}): ReviewV1 => {
      const { findings, ...rest } = said(prior);
      return { ...rest, findings: findings.map((f) => ({ ...f, severity: "blocker" })) };
    };
    const stays = blocker({ [idIn(1)]: "persists" });
    const { rounds } = await run([round(blocker()), round(stays), round(stays)], { trees: other });
    expect(rounds).toBe(3);
  });

  it("does not by the word of one that is none of the reviewers", async () => {
    // It answers in the form of a review, but in another room.
    const both = { approved: FINDINGS_V2, rejected: FINDINGS_V2 };
    const aside = aiStep("w", {
      role: "@a",
      workspace: "readonly",
      station: "lab_fast",
      portJsonSchemas: both,
    });
    const id = "r:x2:w#0";
    const passes: ReadonlyArray<End> = [
      ["c_a", "approved", says([])],
      ["c_b", "approved", says([])],
    ];
    const of = (review: ReviewV1): ReadonlyArray<End> => [
      ["m"],
      ["w", "approved", review],
      ...passes,
      ["t", "fail"],
    ];
    const watched = loop({ ...LOOP, onExhausted: gate }, seq(aiStep("m"), aside, two("c"), CHECK), {
      repeatOn: ["fail"],
    });
    const stays = said({ [id]: "persists" });
    const world = await run([of(said()), of(stays), of(stays)], { trees: other }, watched);
    expect(idsOf(world.log, "w")[0]).toBe("r:x2:w");
    expect([world.rounds, world.isAtGate]).toEqual([4, false]);
  });

  it("does not where it was mended in between, or another one stays", async () => {
    for (const last of [{ [idIn(1)]: "resolved" }, { [idIn(2)]: "persists" }] as const) {
      const { findings, ...second } = said({ [idIn(1)]: "persists" });
      // In other words, or it were the same one listed again (prior.ts).
      const another = findings.map((one) => ({ ...one, claim: "another" }));
      const { rounds } = await run(
        [round(), round({ ...second, findings: another }), round(said(last))],
        { trees: other },
      );
      expect(rounds).toBe(4);
    }
  });

  it("does not where it is no reason to send the work back", async () => {
    const stays = { [idIn(1)]: "persists" } as const;
    const light = said(stays, "minor");
    const old = said(stays, "major", "preexisting");
    const of = async (review: ReviewV1, preexisting: "reject" | "note") =>
      (
        await run([round({ ...review, prior: [] }), round(review), round(review)], {
          trees: other,
          review: { ...REVIEW, preexisting },
        })
      ).rounds;
    expect(await of(light, "reject")).toBe(4);
    expect(await of(old, "note")).toBe(4);
    expect(await of(old, "reject")).toBe(3);
  });

  it("does not by an id nobody asked of, nor by one of another review", async () => {
    for (const id of ["nobody#0", idIn(1, "b"), idIn(1, "a", 7)]) {
      const stays = said({ [id]: "persists" });
      const { rounds } = await run([round(), round(stays), round(stays)], { trees: other });
      expect(rounds).toBe(4);
    }
  });

  it("does not by one there was no room to ask of", async () => {
    const [one] = said().findings;
    const findings = Array.from({ length: 100 }, () => ({ ...one!, claim: "x".repeat(900) }));
    const stays = said({ [idIn(1, "a", 99)]: "persists" });
    const first = round({ ...said(), findings });
    const { rounds } = await run([first, round(stays), round(stays)], { trees: other });
    expect(rounds).toBe(4);
  });

  it("does where it was said to be both mended and still there", async () => {
    const both = said({ [idIn(1)]: "persists" });
    const mended = { ...both.prior[0]!, state: "resolved" as const };
    for (const prior of [
      [mended, ...both.prior],
      [...both.prior, mended],
    ]) {
      const twice = { ...both, prior };
      const { rounds } = await run([round(), round(twice), round(twice)], { trees: other });
      expect(rounds).toBe(3);
    }
  });
});

describe("a round a human sent back", () => {
  const ask = step({
    kind: "gate",
    id: "h",
    label: "h",
    station: "control_tower",
    portJsonSchemas: { approve: S, pushback: S },
  });
  const human = loop(
    { ...LOOP, maxHuman: 3, onExhausted: aiStep("x") },
    seq(aiStep("m"), two("c"), ask),
    { repeatOn: ["rejected", "pushback"] },
  );
  const passes: ReadonlyArray<End> = [
    ["m"],
    ["c_a", "approved", says([])],
    ["c_b", "approved", says([])],
  ];

  const review = { ...REVIEW, stopWhenUnchanged: 1 };
  const all = trees("a", "b", "c", "d", "e");
  /** Its finding is grave, and it lets the work pass all the same. */
  const passing = (prior: Readonly<Record<string, Prior>> = {}): ReadonlyArray<End> => [
    ["m"],
    ["c_a", "approved", said(prior)],
    ["c_b", "approved", says([])],
  ];

  it("is not set against the one before it for a finding that stays either", async () => {
    const stays = round(said({ [idIn(1)]: "persists" }));
    const gates = ["pushback"];
    const world = await run([passing(), stays], { trees: all, gates, review }, human);
    expect([world.rounds, world.last]).toEqual([3, "m"]);
    const more = await run([passing(), stays, stays], { trees: all, gates, review }, human);
    expect([more.rounds, more.last]).toEqual([3, "x"]);
  });

  it("is begun though a finding stayed in the round it follows", async () => {
    const rounds = [round(), passing({ [idIn(1)]: "persists" })];
    const world = await run(rounds, { trees: all, gates: ["pushback"], review }, human);
    expect([world.rounds, world.last]).toEqual([3, "m"]);
  });

  it("that was one too many is not said to have been a stall", async () => {
    const few = loop(
      { ...LOOP, maxHuman: 0, onExhausted: aiStep("x") },
      seq(aiStep("m"), two("c"), ask),
      { repeatOn: ["rejected", "pushback"] },
    );
    const stays = { [idIn(1)]: "persists" } as const;
    const world = await run(
      [round(), passing(stays)],
      { trees: all, gates: ["pushback"], review },
      few,
    );
    expect(world.last).toBe("x");
    expect(world.stopped).toEqual([{ loopId: "L", scope: [], rounds: 2 }]);
  });

  it("begins the count anew, and never ends the loop itself", async () => {
    const gates = ["pushback", "pushback", "pushback"];
    const all = trees(...Array.from({ length: 9 }, () => "x"));
    const only = await run([passes, passes, passes], { trees: all, gates }, human);
    expect(only.rounds).toBe(4);
    // One round unchanged, then a human's, and one more: two in all, never two in a row.
    const mixed = await run([round(), passes, round(), round()], { trees: all, gates }, human);
    expect(mixed.last).toBe("m");
    const enough = await run(
      [round(), passes, round(), round(), round()],
      { trees: all, gates },
      human,
    );
    expect(enough.last).toBe("x");
  });
});
