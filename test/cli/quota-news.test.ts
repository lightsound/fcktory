import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect, vi } from "vitest";
import { followQuota, quotaNews } from "../../src/cli/quota.ts";
import { compileGraph, loop, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import { missingAt } from "../../src/engine/missing.ts";
import { foldEvents } from "../../src/engine/trail.ts";
import { doctor } from "../../src/ir/doctor.ts";
import type { Cast, Flow, GraphIR, RoleBinding, StepDef } from "../../src/ir/types.ts";
import { nodeKey } from "../../src/reducer/reduce-run.ts";
import type { DurableEvent, HeldPart } from "../../src/schema/types.ts";
import { sayText } from "../../src/surface/held.ts";
import {
  bind,
  check,
  cut,
  far,
  G,
  later,
  MINUTE,
  ai as reader,
  world,
} from "../support/quota-world.ts";
import { logOf, settle } from "../support/stage.ts";
import { STRICT_OBJ as S } from "../support/sim-plans.ts";

/*
 * The lines a run makes of its quotas, held against what its Gate is told (M4-3a-4 audit H1,
 * H2): over the real driver, in the cases that broke and in random ones.
 */

const CAST: Cast = {
  "@a": bind("anthropic", "claude", "c"),
  "@af": bind("anthropic", "claude", "c", G),
  "@b": G,
  "@y": bind("google", "agy", "y"),
  "@yb": bind("google", "agy", "y", G),
};
const ai = (id: string, role = `@${id}`, station = "forge") => {
  const made = reader(id, role) as { readonly def: StepDef };
  return step({ ...made.def, station } as StepDef);
};
const GATE = step({
  kind: "gate",
  id: "gate",
  label: "gate",
  station: "control_tower",
  portJsonSchemas: { approve: S },
} as StepDef);
const P = (branches: Record<string, Flow>, join = "any", more: object = {}) =>
  par(branches, { id: "P", join, ...more } as Parameters<typeof par>[1]);

type Lines = ReturnType<ReturnType<typeof quotaNews>>;
const wordsOf = (lines: Lines) =>
  lines.flatMap((line) => sayText(line).split("\n")).filter((text) => text !== "");
const inShadow = ({ scope }: Pick<HeldPart, "scope">) =>
  scope.some((seg) => seg.kind === "par" && seg.shadow === true);
/** The place of every AI the lines say is missing, once for each time they do. */
const missedIn = (lines: Lines): ReadonlyArray<string> =>
  lines
    .flatMap((line): ReadonlyArray<HeldPart> => {
      if (line.event === "node.failed") return [line as unknown as HeldPart];
      return (line.missing as { readonly parts: ReadonlyArray<HeldPart> } | undefined)?.parts ?? [];
    })
    .filter((part) => !inShadow(part))
    .map(({ scope, nodeId }) => nodeKey(scope, nodeId));
const atGate = (log: ReadonlyArray<DurableEvent>): ReadonlyArray<string> | undefined => {
  const gate = log.find((e) => e.type === "gate.opened");
  return (
    gate && (gate.data.missing?.parts ?? []).map(({ scope, nodeId }) => nodeKey(scope, nodeId))
  );
};

describe("each review the Gate goes without", () => {
  const told = (log: ReadonlyArray<DurableEvent>) => {
    const lines = quotaNews("r")(log);
    expect(missedIn(lines)).toEqual(atGate(log));
    return wordsOf(lines);
  };

  it("is told of when it was cut and its fallback waits for a place", () =>
    world(
      seq(P({ a: ai("a", "@af"), b: ai("b") }, "any", { maxConcurrent: 2 }), GATE),
      (w) =>
        Effect.gen(function* () {
          yield* w.drive();
          yield* cut(w, "a", 40 * MINUTE);
          w.stage.end("b");
          yield* settle;
          expect(told(yield* logOf())).toEqual([expect.stringMatching(/^欠け: a（par:P\/a） は /)]);
        }),
      { cast: CAST, lane: (binding: RoleBinding) => binding.accountId },
    ));

  it("is told of when it is cut as the join is settled", () =>
    world(
      seq(P({ a: ai("a"), b: ai("b") }), GATE),
      (w) =>
        Effect.gen(function* () {
          yield* w.drive();
          w.stage.tell("a", { t: "fail", failure: "quota_exhausted" });
          w.stage.end("b");
          yield* settle;
          expect(told(yield* logOf())).toEqual([expect.stringMatching(/^欠け: a（par:P\/a） は /)]);
        }),
      { cast: CAST },
    ));

  it("is not said to wait when another branch is cancelled before the join", () =>
    world(
      seq(P({ a: ai("a"), b: ai("b"), c: ai("c", "@y") }), GATE),
      (w) =>
        Effect.gen(function* () {
          w.stand.set("c", far);
          yield* w.drive();
          w.stage.end("b");
          yield* settle;
          const log = yield* logOf();
          expect(told(log)).toEqual([expect.stringMatching(/^欠け: a（par:P\/a） は /)]);
          // Wherever a page ends, and in what --json prints.
          for (let at = 1; at < log.length; at += 1) {
            const news = quotaNews("r");
            const paged = [...news(log.slice(0, at), true), ...news(log.slice(at))];
            expect(paged).toEqual(quotaNews("r")(log));
          }
          expect(quotaNews("r")(log)[0]).toMatchObject({ event: "run.held", settled: true });
        }),
      { cast: CAST },
    ));

  it("is told of apart from one that only watched", () =>
    world(
      seq(P({ b: ai("b"), s: shadow(ai("s", "@a")) }, "all"), GATE),
      (w) =>
        Effect.gen(function* () {
          w.stand.set("c", far);
          yield* w.drive();
          w.stage.end("b");
          yield* settle;
          const [line, ...rest] = told(yield* logOf());
          expect(rest).toEqual([]);
          expect(line).toMatch(
            /^見送り: s（par:P\/s） は .*（見るだけの枝なので、結果には影響しません）。$/,
          );
          expect(line).not.toContain("合格");
        }),
      { cast: CAST },
    ));

  it("is told of at the end when no Gate is there to be told", () =>
    world(
      P({ a: seq(ai("a"), ai("r", "@y", "council_room")), b: ai("b") }),
      (w) =>
        Effect.gen(function* () {
          w.stand.set("c", far);
          yield* w.drive();
          w.stage.end("b");
          yield* settle;
          const lines = quotaNews("r")(yield* logOf());
          expect(wordsOf(lines)).toEqual([
            expect.stringMatching(/^欠け: a（/),
            expect.stringMatching(/^欠け: r（/),
          ]);
          expect(lines.at(-1)).toMatchObject({ event: "quota.missing", runId: "r" });
        }),
      { cast: CAST },
    ));

  it("is told of at the end when it is missed behind the last Gate, or the run fails", async () => {
    const lost = () => P({ a: seq(ai("a"), ai("r", "@y", "council_room")), b: ai("b") });
    for (const [flow, end] of [
      [seq(GATE, lost()), "completed"],
      [seq(lost(), check("t")), "failed"],
    ] as const)
      await world(
        flow,
        (w) =>
          Effect.gen(function* () {
            w.stand.set("c", far);
            yield* w.drive();
            yield* settle;
            w.stage.end("b");
            yield* settle;
            if (end === "failed") w.stage.end("t", "fail");
            yield* settle;
            const log = yield* logOf();
            expect(log.at(-1)!.type).toBe(`run.${end}`);
            const lines = quotaNews("r")(log);
            expect(wordsOf(lines)).toEqual([
              expect.stringMatching(/^欠け: a（.*残りの審査で進みます/),
              expect.stringMatching(
                /^欠け: r（.*結果が無いまま Run が終わりました.*合格に数えていません/,
              ),
            ]);
            expect(lines.at(-1)).toMatchObject({ event: "quota.missing", status: end });
          }),
        { cast: CAST },
      );
  });

  it("is not told of late when it was of a round before the one the Gate was in", () =>
    world(
      seq(
        loop(
          { id: "L", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 2 } as never,
          seq(P({ a: seq(ai("a"), ai("r", "@y", "council_room")), b: ai("b") }), check("t")),
          { repeatOn: ["fail"] },
        ),
        GATE,
      ),
      (w) =>
        Effect.gen(function* () {
          w.stand.set("c", far);
          yield* w.drive();
          w.stage.end("b");
          yield* settle;
          w.stand.delete("c");
          w.stage.end("t", "fail");
          yield* settle;
          // The second round goes without `a` for no want of quota.
          w.stage.end("b");
          yield* settle;
          w.stage.end("t");
          yield* settle;
          const log = yield* logOf();
          expect(log.at(-1)!.type).toBe("run.completed");
          expect(atGate(log)).toEqual([]);
          expect(wordsOf(quotaNews("r")(log))).toEqual([expect.stringMatching(/^欠け: a（/)]);
        }),
      { cast: CAST },
    ));

  it("is told of once, whichever process goes on with the run, and a wait at once", () =>
    world(
      seq(P({ a: ai("a"), b: ai("b") }), ai("z", "@b"), GATE),
      (w) =>
        Effect.gen(function* () {
          const follow = Effect.gen(function* () {
            const said: Array<string> = [];
            // Whether a wait is on still is asked by the real clock; the run's is the test's.
            const clock = vi.spyOn(Date, "now").mockReturnValue(MINUTE);
            const tell = yield* followQuota("r", (line) =>
              Effect.sync(() => void said.push(...wordsOf([line]))),
            );
            clock.mockRestore();
            return { said, tell };
          });
          yield* w.drive();
          yield* cut(w, "a", 40 * MINUTE);
          const first = yield* follow;
          expect(first.said).toEqual([expect.stringMatching(/^待機: run=r a（/)]);
          yield* first.tell;
          expect(first.said).toHaveLength(1);
          w.stage.end("b");
          yield* settle;
          const second = yield* follow;
          yield* first.tell;
          expect(first.said.slice(1)).toEqual([expect.stringMatching(/^欠け: a（/)]);
          w.stage.end("z");
          yield* settle;
          yield* first.tell;
          yield* second.tell;
          expect(atGate(yield* logOf())).toHaveLength(1);
          expect(first.said).toHaveLength(2);
          expect(second.said).toEqual([]);
        }),
      { cast: CAST },
    ));
});

const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const flowOf = (random: () => number, toEnd: boolean): Flow => {
  let n = 0;
  const pick = <A>(list: ReadonlyArray<A>): A => list[Math.floor(random() * list.length)]!;
  const top = toEnd ? 2 : 3;
  const go = (depth: number): Flow => {
    // A join is what this is about: each flow is one at least.
    const [kind, id] = [depth === top ? 0.5 : random(), n++];
    // Only what is behind another waits for the end to be told of.
    if (toEnd && depth === 0 && random() < 0.5)
      return seq(ai(`a${id}`, pick(["@a", "@b"])), ai(`r${id}`, "@y", "council_room"));
    if (depth === 0 || kind < 0.15)
      return random() < 0.15
        ? check(`t${id}`)
        : random() < 0.4
          ? ai(`a${id}`, "@y", "council_room")
          : ai(`a${id}`, pick(["@a", "@af", "@b"]));
    if (kind < 0.35) return seq(go(depth - 1), go(depth - 1));
    if (kind < 0.92) {
      const branches = Object.fromEntries(
        Array.from({ length: 2 + Math.floor(random() * 2) }, (_, i) => {
          const flow = go(depth - 1);
          return [`b${i}`, i > 0 && random() < 0.2 ? shadow(flow) : flow];
        }),
      );
      const join = pick(["all", "allSettled", "allSettled", "any", "any", "quorum"]);
      const maxConcurrent = pick([undefined, undefined, 1, 2]);
      return par(branches, {
        id: `P${id}`,
        join,
        ...(join === "quorum" ? { quorum: 1 } : {}),
        ...(maxConcurrent === undefined ? {} : { maxConcurrent }),
      } as Parameters<typeof par>[1]);
    }
    const last = `t${n++}`;
    return loop(
      { id: `L${id}`, maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 2 } as never,
      seq(go(depth - 1), check(last)),
      { repeatOn: ["fail"] },
    );
  };
  if (!toEnd) return seq(go(top), GATE);
  // The Gate comes first, in the middle or never.
  const [body, place] = [go(top), random()];
  if (place < 0.35) return seq(GATE, body);
  return place < 0.7 ? seq(body, seq(GATE, go(top))) : seq(body, check(`t${n++}`));
};

/**
 * A random run up to its Gate, or to its end: its log, or none when the flow may not run or
 * stopped before.
 */
const randomRun = async (
  seed: number,
  toEnd = false,
): Promise<ReadonlyArray<DurableEvent> | undefined> => {
  const random = rng(seed);
  const flow = flowOf(random, toEnd);
  const made = await Effect.runPromise(Effect.exit(compileGraph(flow)));
  // A big flow takes the doctor and the driver tens of seconds, and shows nothing more.
  if (made._tag !== "Success" || Object.keys(made.value.nodes).length > 9) return undefined;
  if (doctor(made.value, CAST, { visibility: "private" }).length > 0) return undefined;
  let found: ReadonlyArray<DurableEvent> | undefined;
  await world(
    flow,
    (w) =>
      Effect.gen(function* () {
        yield* w.drive();
        for (let i = 0; i < 30; i += 1) {
          yield* settle;
          const log = yield* logOf();
          const isOver = /^run\.(completed|failed)$/.test(log.at(-1)!.type);
          if (toEnd ? isOver : log.some((e) => e.type === "gate.opened")) return void (found = log);
          if (isOver || log.length > (toEnd ? 200 : 100)) return;
          const names = w.stage.names();
          // Some end at once: what settles a join may come with a cut.
          for (const name of names.filter((_, at) => at === 0 || random() < 0.3)) {
            // A cut before it may have settled a join, and so ended this one.
            if (!w.stage.names().includes(name)) continue;
            const isCheck = name.startsWith("t");
            const kind = isCheck ? 0 : random();
            if (kind < 0.4) w.stage.end(name, isCheck && random() < 0.3 ? "fail" : undefined);
            else if (kind < 0.6) w.stage.tell(name, { t: "fail", failure: "quota_exhausted" });
            else yield* cut(w, name, 40 * MINUTE);
          }
          if (names.length === 0) yield* later(5 * MINUTE);
        }
      }),
    { cast: CAST, ...(random() < 0.4 ? { lane: (b: RoleBinding) => b.accountId } : {}) },
  );
  return found;
};

// Small ones that came to a Gate with reviews missing; 94 failed on the way here.
const SEEDS = [94, 128, 129, 163, 169, 219, 230, 321, 5027, 6109, 6163, 6226, 7075];
/** `SEEDS=1000-1400` looks further. */
const range = process.env.SEEDS?.split("-").map(Number) as [number, number] | undefined;
const seeds = range
  ? Array.from({ length: range[1] - range[0] + 1 }, (_, i) => range[0] + i)
  : SEEDS;

it("tells of each missing review once, in random runs, however its log is paged", async () => {
  const count = { gates: 0, missing: 0 };
  for (const seed of seeds) {
    const log = await randomRun(seed);
    if (log === undefined) continue;
    count.gates += 1;
    const lines = quotaNews("r")(log);
    const said = missedIn(lines);
    const gate = atGate(log)!;
    count.missing += gate.length;
    const tag = `seed ${seed}`;
    expect(said.toSorted(), tag).toEqual([...new Set(said)].toSorted());
    expect(
      gate.filter((key) => !said.includes(key)),
      tag,
    ).toEqual([]);
    // One said of an earlier round of a loop is not this Gate's any more.
    if (!log.some((e) => e.type === "loop.iteration.started"))
      expect(
        said.filter((key) => !gate.includes(key)),
        tag,
      ).toEqual([]);
    const random = rng(seed);
    const news = quotaNews("r");
    const paged: Array<Lines[number]> = [];
    for (let at = 0; at < log.length;) {
      const end = at + 1 + Math.floor(random() * 5);
      paged.push(...news(log.slice(at, end), true));
      at = end;
    }
    expect([...paged, ...news([])], tag).toEqual(lines);
  }
  if (range) return console.log(count);
  expect(count.gates).toBe(SEEDS.length);
  expect(count.missing).toBeGreaterThan(SEEDS.length);
}, 600_000);

// Small ones: some fail, and some lose a reviewer behind their Gate.
const TO_END = [3, 26, 27, 5008, 5023, 5029, 5032];

it("tells of each review missing at the end once, in random runs, a Gate before or not", async () => {
  const count = { completed: 0, failed: 0, missing: 0, late: 0 };
  for (const seed of range ? seeds : TO_END) {
    const log = await randomRun(seed, true);
    if (log === undefined) continue;
    const tag = `seed ${seed}`;
    const end = log.at(-1)!.type === "run.failed" ? "failed" : "completed";
    count[end] += 1;
    const lines = quotaNews("r")(log);
    const said = missedIn(lines);
    const graph = (log[0] as { data: { graph: GraphIR } }).data.graph;
    const last = missingAt(graph, foldEvents("r", log).run, log, undefined).map((part) =>
      nodeKey(part.scope, part.nodeId),
    );
    count.missing += last.length;
    expect(said.toSorted(), tag).toEqual([...new Set(said)].toSorted());
    expect(
      last.filter((key) => !said.includes(key)),
      tag,
    ).toEqual([]);
    // What the end itself adds is missing then: nothing of a round that is over.
    const late = lines.filter(({ event, status }) => event === "quota.missing" && status);
    count.late += missedIn(late).length;
    expect(
      missedIn(late).filter((key) => !last.includes(key)),
      tag,
    ).toEqual([]);
  }
  if (range) return console.log(count);
  expect(count).toMatchObject({ completed: 5, failed: 2 });
  expect(count.late).toBeGreaterThan(5);
}, 600_000);
