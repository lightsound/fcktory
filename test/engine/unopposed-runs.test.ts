import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import fc from "fast-check";
import { planOf } from "../../src/engine/plan.ts";
import { doctor } from "../../src/ir/doctor.ts";
import { compileGraph, loop, on, par, seq, step } from "../../src/ir/dsl.ts";
import type { Flow, StepDef } from "../../src/ir/types.ts";
import { ENV } from "../support/hand-log.ts";
import { HISTORY_CAST } from "../support/histories.ts";
import { modelRun, placeOf } from "../support/model-run.ts";
import { customAi, customTool, STRICT_OBJ as S } from "../support/sim-plans.ts";

/*
 * Whole runs through an unopposed join, over the branches doctor lets it have
 * (docs/design/m2-w0c-engine.md §3-5 rules 8 and 9): reviews behind checks that
 * are made again or answered when they fail, and councils in councils, side by side or in turn. Each part may end on
 * any port, crash, or be missed for its quota. What a council says is worked out here from the
 * answers alone, and one review's no, at any time, is the council's.
 */

type Shape =
  | { readonly t: "review" }
  /** A check, then the rest. */
  | { readonly t: "checked"; readonly a: Shape }
  /** Again while a check fails in it, twice at the most. */
  | { readonly t: "loop"; readonly a: Shape }
  /** `b` is done where a check fails in `a`. */
  | { readonly t: "answered"; readonly a: Shape; readonly b: Shape }
  | { readonly t: "then"; readonly a: Shape; readonly b: Shape }
  | { readonly t: "council"; readonly of: ReadonlyArray<Shape>; readonly serial: boolean };
type Council = Extract<Shape, { readonly t: "council" }>;

const councilOf = (branch: fc.Arbitrary<Shape>): fc.Arbitrary<Council> =>
  fc.record({
    t: fc.constant("council" as const),
    of: fc.array(branch, { minLength: 1, maxLength: 3 }),
    serial: fc.nat({ max: 2 }).map((n) => n === 0),
  });
const checkedOf = (a: fc.Arbitrary<Shape>): fc.Arbitrary<Shape> =>
  fc.record({ t: fc.constant("checked" as const), a });
const { shape: shapeArb } = fc.letrec<{ shape: Shape }>((tie) => ({
  shape: fc.oneof(
    { maxDepth: 3, depthSize: "small" },
    fc.constant<Shape>({ t: "review" }),
    checkedOf(tie("shape")),
    fc.record({ t: fc.constant("loop" as const), a: checkedOf(tie("shape")) }),
    fc.record({ t: fc.constant("answered" as const), a: checkedOf(tie("shape")), b: tie("shape") }),
    fc.record({ t: fc.constant("then" as const), a: tie("shape"), b: tie("shape") }),
    { weight: 3, arbitrary: councilOf(tie("shape")) },
  ),
}));

const review = (id: string) =>
  step({
    ...customAi(id, "@rev"),
    station: "council_room",
    workspace: "readonly",
    portJsonSchemas: { approved: S, rejected: S },
  } as StepDef);

const flowOf = (s: Shape, id: string, reversed: boolean): Flow => {
  switch (s.t) {
    case "review":
      return review(`r${id}`);
    case "checked":
      return seq(step(customTool(`t${id}`, `c${id}`)), flowOf(s.a, `${id}0`, reversed));
    case "loop":
      return loop(
        { id: `l${id}`, maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 },
        flowOf(s.a, `${id}0`, reversed),
        { repeatOn: ["fail"] },
      );
    case "answered":
      return on(flowOf(s.a, `${id}0`, reversed), { fail: flowOf(s.b, `${id}1`, reversed) });
    case "then":
      return seq(flowOf(s.a, `${id}0`, reversed), flowOf(s.b, `${id}1`, reversed));
    case "council": {
      const branches = s.of.map((x, i) => [`b${i}`, flowOf(x, `${id}${i}`, reversed)] as const);
      return par(Object.fromEntries(reversed && !s.serial ? branches.toReversed() : branches), {
        id: `p${id}`,
        join: "unopposed",
        ...(s.serial ? { maxConcurrent: 1 } : {}),
      });
    }
  }
};

/** Whether `fail` can leave it, for on() and loop() take no port that cannot. */
const fails = (s: Shape): boolean => {
  switch (s.t) {
    case "review":
    case "loop":
      return false;
    case "checked":
      return true;
    case "answered":
      return fails(s.b);
    case "then":
      return fails(s.a) || fails(s.b);
    case "council":
      return s.of.some(fails);
  }
};
/** Whether `fail` can leave it with a review not all ahead: no loop may go back over that one. */
const failsLate = (s: Shape): boolean => {
  switch (s.t) {
    case "review":
    case "loop":
      return false;
    case "checked":
      return failsLate(s.a);
    case "answered":
      return fails(s.b);
    case "then":
      return failsLate(s.a) || fails(s.b);
    case "council":
      return s.of.length > 1 ? s.of.some(fails) : s.of.some(failsLate);
  }
};
/** The shape without the loops and answers that doctor refuses, or that wait for nothing. */
const sound = (s: Shape): Shape => {
  switch (s.t) {
    case "review":
      return s;
    case "checked":
      return { ...s, a: sound(s.a) };
    case "loop": {
      const a = sound(s.a);
      return fails(a) && !failsLate(a) ? { t: "loop", a } : a;
    }
    case "answered": {
      const a = sound(s.a);
      return fails(a) ? { t: "answered", a, b: sound(s.b) } : a;
    }
    case "then":
      return { ...s, a: sound(s.a), b: sound(s.b) };
    case "council":
      return { ...s, of: s.of.map(sound) };
  }
};

/** How many parts it may run, for a run of many takes long and shows no more. */
const partsOf = (s: Shape): number => {
  switch (s.t) {
    case "review":
      return 1;
    case "checked":
      return 1 + partsOf(s.a);
    case "loop":
      return 2 * partsOf(s.a);
    case "answered":
    case "then":
      return partsOf(s.a) + partsOf(s.b);
    case "council":
      return s.of.reduce((n, x) => n + partsOf(x), 0);
  }
};

type Said = "yes" | "fail" | "rejected" | "spent" | "stop" | "missed";
const NOES: ReadonlyArray<Said> = ["rejected", "fail", "spent"];
type Round = ReadonlyArray<readonly [string, number, number]>;
type Answer = (nodeId: string, place: string) => string;

/** What a part says in the end, by the answers of its reviews and checks alone. */
const saidBy = (s: Shape, id: string, round: Round, answer: Answer): Said => {
  const at = (x: Shape, more: string) => saidBy(x, `${id}${more}`, round, answer);
  switch (s.t) {
    case "review": {
      const said = answer(`r${id}`, JSON.stringify(round));
      return said === "approved" ? "yes" : said === "crash" ? "stop" : (said as Said);
    }
    case "checked": {
      const said = answer(`t${id}`, JSON.stringify(round));
      return said === "pass" ? at(s.a, "0") : said === "fail" ? "fail" : "stop";
    }
    case "loop": {
      for (const n of [1, 2]) {
        const said = saidBy(s.a, `${id}0`, [...round, [`l${id}`, n, 0]], answer);
        if (said !== "fail") return said;
      }
      return "spent";
    }
    case "answered": {
      const said = at(s.a, "0");
      return said === "fail" ? at(s.b, "1") : said;
    }
    case "then": {
      const said = at(s.a, "0");
      return said === "yes" ? at(s.b, "1") : said;
    }
    case "council": {
      const all: Array<Said> = [];
      for (const [i, x] of s.of.entries()) {
        all.push(at(x, `${i}`));
        // In turn, nothing begins behind a part that is missed.
        if (s.serial && all.at(-1) === "missed") break;
      }
      // A fail may be answered or made again further out, so a rejection goes before it.
      const no = NOES.find((n) => all.includes(n));
      if (no !== undefined) return no;
      if (all.includes("yes") && !(s.serial && all.includes("missed"))) return "yes";
      return all.includes("stop") ? "stop" : "missed";
    }
  }
};

const hash = (text: string): number => {
  let h = 2166136261;
  for (const c of text) h = Math.imul(h ^ c.codePointAt(0)!, 16777619);
  h = Math.imul(h ^ (h >>> 15), 2246822507);
  return (h ^ (h >>> 13)) >>> 0;
};
const answerOf =
  (seed: number): Answer =>
  (nodeId, place) => {
    // Every other part says the same in each round, so that loops are spent too.
    const isSame = hash(`${seed}|${nodeId}`) % 2 === 0;
    const n = hash(`${seed}|${nodeId}|${isSame ? "" : place}`) % 10;
    if (nodeId.startsWith("t")) return n < 6 ? "pass" : n < 9 ? "fail" : "crash";
    return n < 5 ? "approved" : n < 7 ? "rejected" : n === 7 ? "crash" : "missed";
  };

const planFor = async (council: Shape, reversed: boolean) => {
  const flow = seq(flowOf(council, "", reversed), step(customTool("next", "next")));
  const ir = await Effect.runPromise(compileGraph(flow));
  return { ir, plan: planOf(ir, "p", ENV)! };
};

describe("a run through an unopposed join", () => {
  const seen = { yes: 0, no: 0, unread: 0 };

  it("goes on where a review said yes and none said no, whatever the order", async () => {
    await fc.assert(
      fc.asyncProperty(
        councilOf(shapeArb)
          .map((s) => sound(s) as Council)
          .filter((s) => partsOf(s) <= 8),
        fc.nat({ max: 99_999 }),
        async (council, seed) => {
          const answer = answerOf(seed);
          const heard: Array<string> = [];
          const last = saidBy(council, "", [], (nodeId, place) => {
            heard.push(answer(nodeId, place));
            return heard.at(-1)!;
          });
          // One rejection in any branch, whatever came after it, is a no.
          const said = heard.includes("rejected") ? "rejected" : last;
          seen[said === "yes" ? "yes" : NOES.includes(said) ? "no" : "unread"] += 1;
          for (const reversed of [false, true]) {
            const { ir, plan } = await planFor(council, reversed);
            expect(doctor(ir, HISTORY_CAST, { visibility: "private" })).toEqual([]);
            for (const salt of [undefined, 1, 2]) {
              let i = 0;
              const pick = (n: number) => hash(`${seed}|${salt}|${(i += 1)}`) % n;
              const run = modelRun(
                plan,
                {
                  keys: [],
                  quota: { switchAfterMs: 0, waitUpToMs: 0, onMissing: "proceed" },
                  answer: (nodeId, scope) =>
                    nodeId === "next" ? "pass" : answer(nodeId, placeOf(scope)),
                },
                salt === undefined ? undefined : pick,
              );
              expect(run.faults).toEqual([]);
              const next = run.events.some((e) => e.type === "node.started" && e.nodeId === "next");
              // The law by itself: a join any of whose reviews ever said no is not gone on from.
              const no = run.events.some(
                (e) => e.type === "node.completed" && e.data.port === "rejected",
              );
              expect(next && no).toBe(false);
              expect([next, run.status]).toEqual(
                said === "yes" ? [true, "completed"] : [false, "failed"],
              );
            }
          }
        },
      ),
      { numRuns: 200 },
    );
    // Each of the three came up often enough to mean something.
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(10);
  }, 60_000);
});
