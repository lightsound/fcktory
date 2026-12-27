import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import fc from "fast-check";
import { type Exit, joinDecided, parExits } from "../../src/engine/join.ts";
import { regionIndex } from "../../src/engine/region.ts";
import { council } from "../../src/ir/council.ts";
import { compileGraph, loop, par, seq, step } from "../../src/ir/dsl.ts";
import type { Cast, Flow, ParOptions } from "../../src/ir/types.ts";
import { tool } from "../support/hand-log.ts";
import { ai, bind, cut, G, MINUTE, of, over, type World, world } from "../support/quota-world.ts";
import { settle } from "../support/stage.ts";

/*
 * The join of a council: it goes on only where a review went on and none said no
 * (docs/design/m2-w0c-engine.md §3-5, "unopposed").
 */

const CAST: Cast = {
  "@a": bind("anthropic", "claude", "c"),
  "@b": G,
  "@y": bind("google", "agy", "y"),
  "@dev": bind("cognition", "devin", "d"),
};
const REVIEWERS = { a: { role: "@a" }, b: { role: "@b" } } as const;
const LOOP = { id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 1 };
const reviews = (reviewers: Parameters<typeof council>[0]["reviewers"] = REVIEWERS, more = {}) =>
  council({ id: "c", reviewers, timeoutMs: 600 * MINUTE, ...more });
/** Done, then reviewed until none rejects it, then `next`. */
const flowOf = (reviewed: Flow) =>
  seq(loop(LOOP, seq(ai("dev", "@dev"), reviewed), { repeatOn: ["rejected"] }), ai("next", "@y"));

/** Runs to the reviews, lets `use` end them, and tells which AIs were asked after them. */
const after = (
  reviewed: Flow,
  use: (w: World) => Effect.Effect<unknown, unknown, any>,
  more: object = {},
) =>
  world(
    flowOf(reviewed),
    (w) =>
      Effect.gen(function* () {
        const fiber = yield* w.drive();
        w.stage.end("dev");
        yield* settle;
        const before = w.stage.called.length;
        yield* use(w);
        yield* settle;
        const out = yield* over(fiber);
        return { asked: w.stage.called.slice(before), out };
      }),
    { cast: CAST, ...more },
  );
const say = (w: World, name: string, port: string) =>
  Effect.gen(function* () {
    w.stage.end(name, port);
    yield* settle;
  });

describe("a council with one review for and one against", () => {
  it.each([
    ["approved", "rejected"],
    ["rejected", "approved"],
  ])("goes back to who did it (%s, %s)", async (a, b) => {
    for (const order of [
      ["c_a", "c_b"],
      ["c_b", "c_a"],
    ]) {
      const { asked } = await after(reviews(), (w) =>
        Effect.gen(function* () {
          for (const name of order) {
            // It waits for all of them, whatever the first said.
            expect(yield* of("join.resolved")).toEqual([]);
            yield* say(w, name, name === "c_a" ? a : b);
          }
        }),
      );
      expect(asked).toEqual(["dev"]);
    }
  });

  it("goes back in turn too, once the last has spoken", async () => {
    const { asked } = await after(reviews(REVIEWERS, { maxConcurrent: 1 }), (w) =>
      Effect.gen(function* () {
        yield* say(w, "c_a", "rejected");
        yield* say(w, "c_b", "approved");
      }),
    );
    expect(asked).toEqual(["c_b", "dev"]);
  });

  it("goes on by an allSettled join, as it always has", async () => {
    const { asked } = await after(
      par({ a: reviews({ a: { role: "@a" } }), b: ai("b", "@b") }, { id: "P", join: "allSettled" }),
      (w) =>
        Effect.gen(function* () {
          yield* say(w, "c_a", "rejected");
          yield* say(w, "b", "done");
        }),
    );
    expect(asked).toEqual(["next"]);
  });
});

describe("a council that lost a review", () => {
  it.each([
    ["approved", ["next"]],
    ["rejected", ["dev"]],
  ])("to a quota goes by the other (%s)", async (port, then) => {
    const { asked } = await after(reviews(), (w) =>
      Effect.gen(function* () {
        yield* cut(w, "c_a", 40 * MINUTE);
        yield* say(w, "c_b", port);
        const lost = (yield* of("node.failed")).filter(({ data }) => data.quota?.missed === true);
        expect(lost.map(({ nodeId }) => nodeId)).toEqual(["c_a"]);
      }),
    );
    expect(asked).toEqual(then);
  });

  it.each([
    ["approved", ["next"]],
    ["rejected", ["dev"]],
  ])("to a failure goes by the other (%s)", async (port, then) => {
    const { asked } = await after(reviews(), (w) =>
      Effect.gen(function* () {
        w.stage.tell("c_a", { t: "fail", failure: "crash" });
        yield* settle;
        yield* say(w, "c_b", port);
      }),
    );
    expect(asked).toEqual(then);
  });

  it("does not go on without any, nor where the run says to stop for one", async () => {
    const all = await after(reviews(), (w) =>
      Effect.andThen(cut(w, "c_a"), Effect.asVoid(cut(w, "c_b"))),
    );
    expect(all).toMatchObject({ asked: [], out: { run: { held: { mode: "suspended" } } } });
    const one = await after(
      reviews(),
      (w) => Effect.andThen(cut(w, "c_a"), say(w, "c_b", "approved")),
      { quota: { onMissing: "suspend" } },
    );
    expect(one).toMatchObject({ asked: [], out: { run: { held: { mode: "suspended" } } } });
    const failed = await after(reviews(), (w) =>
      Effect.gen(function* () {
        for (const name of ["c_a", "c_b"]) {
          w.stage.tell(name, { t: "fail", failure: "crash" });
          yield* settle;
        }
      }),
    );
    expect(failed).toMatchObject({ asked: [], out: { run: { status: "failed" } } });
  });

  it("gives no fallback the model another review has", async () => {
    const cast: Cast = { ...CAST, "@a": bind("anthropic", "claude", "c", G) };
    await after(
      reviews(),
      (w) =>
        Effect.gen(function* () {
          yield* cut(w, "c_a", 40 * MINUTE);
          yield* say(w, "c_b", "approved");
          const voices = (yield* of("node.started")).flatMap(({ nodeId, data }) =>
            nodeId === "c_a" && data.binding !== undefined ? [data.binding.index] : [],
          );
          expect(voices).toEqual([0]);
        }),
      { cast },
    );
  });
});

/* The laws, over how branches may end: by any port, by a stop, a spent loop, or missed. */

const NAMES = ["a", "b", "c", "d"] as const;
const ENDS = ["pass", "fail", "reject", "crash", "missed", "spent"] as const;
type End = (typeof ENDS)[number];

const joinOf = async (join: ParOptions["join"], names: ReadonlyArray<string>, serial = false) => {
  const members = Object.fromEntries(names.map((name) => [name, step(tool(name))]));
  const flow = loop(
    LOOP,
    par(members, { id: "P", join, ...(serial ? { maxConcurrent: 1 } : {}) } as ParOptions),
    { repeatOn: ["fail"] },
  );
  const ir = await Effect.runPromise(compileGraph(flow));
  return { ir, index: regionIndex(ir), p: ir.pars.P! };
};
const exitOf = (nodeId: string, end: End): Exit => {
  const at = { nodeId, scope: [{ kind: "par" as const, node: "P", branch: nodeId }] };
  if (end === "spent") return { ...at, port: "fail", kind: "exhausted", loopId: "M" };
  if (end === "crash") return { ...at, port: "crash", kind: "stopped", failure: "crash" };
  if (end === "missed")
    return { ...at, port: end, kind: "stopped", failure: "quota_exhausted", missed: true };
  return { ...at, port: end, kind: "port" };
};
const isRead = (end: End) => end !== "crash" && end !== "missed";
const endsArb = fc.record({
  ends: fc.array(fc.constantFrom(...ENDS), { minLength: 1, maxLength: 4 }),
  serial: fc.boolean(),
});
const outOf = async (
  join: ParOptions["join"],
  ends: ReadonlyArray<End>,
  order: ReadonlyArray<number>,
  serial = false,
) => {
  const { index, p } = await joinOf(
    join,
    order.map((i) => NAMES[i]!),
    serial,
  );
  const main = order.map((i) => [exitOf(NAMES[i]!, ends[i]!)]);
  // As decide says it: whether another branch ended by no stop.
  const spared = (branch: number) => order.some((i, at) => at !== branch && isRead(ends[i]!));
  return parExits(index, p, main, spared).toSorted((a, b) => (a.nodeId < b.nodeId ? -1 : 1));
};
const goesOn = (exits: ReadonlyArray<Exit>) =>
  exits.length > 0 && exits.every(({ kind, port }) => kind === "port" && port === "pass");

describe("an unopposed join", () => {
  it("goes on by all that went on, only where one did and none said no; a no is its way out", () =>
    fc.assert(
      fc.asyncProperty(endsArb, async ({ ends, serial }) => {
        const out = await outOf(
          "unopposed",
          ends,
          ends.map((_, i) => i),
          serial,
        );
        const against = ends.some((end) => end === "fail" || end === "reject" || end === "spent");
        // In turn nothing goes on without a part that is missed (m4-quota-switch.md §5).
        const held = serial && ends.includes("missed");
        expect(goesOn(out)).toBe(!against && !held && ends.includes("pass"));
        if (goesOn(out)) expect(out).toHaveLength(ends.filter((end) => end === "pass").length);
        else expect(out).toHaveLength(1);
        // Neither a stop nor a part that is missed hides a no, nor does a spent loop a port.
        if (ends.includes("reject")) expect(out[0]!.port).toBe("reject");
        else if (ends.includes("fail"))
          expect(out[0]).toMatchObject({ kind: "port", port: "fail" });
        else if (against) expect(out[0]!.kind).toBe("exhausted");
      }),
      { numRuns: 400 },
    ));

  it("ends the same in any order of its branches", () =>
    fc.assert(
      fc.asyncProperty(
        endsArb.chain(({ ends }) =>
          fc.record({
            ends: fc.constant(ends),
            order: fc.shuffledSubarray([...ends.keys()], { minLength: ends.length }),
          }),
        ),
        async ({ ends, order }) => {
          expect(await outOf("unopposed", ends, order)).toEqual(
            await outOf("unopposed", ends, [...ends.keys()]),
          );
        },
      ),
      { numRuns: 200 },
    ));

  it("is an allSettled join where none said no", () =>
    fc.assert(
      fc.asyncProperty(endsArb, async ({ ends, serial }) => {
        fc.pre(ends.every((end) => end === "pass" || !isRead(end)));
        const order = [...ends.keys()];
        expect(await outOf("unopposed", ends, order, serial)).toEqual(
          await outOf("allSettled", ends, order, serial),
        );
      }),
      { numRuns: 100 },
    ));

  it("is decided by no branch before the last", async () => {
    const { ir, index, p } = await joinOf("unopposed", ["a", "b"]);
    for (const end of ENDS)
      expect(joinDecided(ir, index, p, [[exitOf("a", end)], undefined])).toBe(false);
  });
});
