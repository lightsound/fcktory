import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import {
  beforeJoin,
  leftBehind,
  listed,
  missedOf,
  missingAt,
  outdatedBy,
} from "../../src/engine/missing.ts";
import { lineOf } from "../../src/store/line.ts";
import { decide, type Decision } from "../../src/engine/decide.ts";
import type { Turn } from "../../src/engine/turn.ts";
import { planOf } from "../../src/engine/plan.ts";
import { type EngineState, foldEvents } from "../../src/engine/trail.ts";
import { compileGraph, loop, map, on, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import { nodeKey } from "../../src/reducer/reduce-run.ts";
import type { Flow, StepDef } from "../../src/ir/types.ts";
import type { RunState } from "../../src/reducer/types.ts";
import type { DurableEvent, EventDraft, HeldPart, Seg } from "../../src/schema/types.ts";
import { stamp } from "../reducer/histories.ts";
import { ENV } from "../support/hand-log.ts";
import { ai, check } from "../support/quota-world.ts";
import { customAi } from "../support/sim-plans.ts";

/* Who a run goes on without, by the log alone (docs/design/m4-quota-switch.md §5). */

const seg = (node: string, branch: string, more: object = {}): Seg =>
  ({ kind: "par", node, branch, ...more }) as Seg;
const round = (iteration: number): Seg => ({
  kind: "loop",
  node: "L",
  iteration,
  humanRound: 0,
});
const WHY = { why: "quota_exhausted", vendor: "openai", model: "m" } as const;
const part = (nodeId: string, scope: ReadonlyArray<Seg>, more: object = {}): HeldPart => ({
  nodeId,
  scope,
  ...WHY,
  ...more,
});
type E = { type: string; scope: ReadonlyArray<Seg>; nodeId?: string; data: object };
const cut = (nodeId: string, scope: ReadonlyArray<Seg>, more: object = {}): E => ({
  type: "node.failed",
  nodeId,
  scope,
  data: { failure: "quota_exhausted", quota: { ...WHY, accountId: "g", ...more } },
});
const queued = (nodeId: string, scope: ReadonlyArray<Seg>): E => ({
  type: "node.queued",
  nodeId,
  scope,
  data: {},
});
const held = (...parts: ReadonlyArray<HeldPart>): E => ({
  type: "run.held",
  scope: [],
  data: { mode: "waiting", parts },
});
const joined = (nodeId: string, scope: ReadonlyArray<Seg> = []): E => ({
  type: "join.resolved",
  nodeId,
  scope,
  data: { branches: [] },
});

const twoPars = seq(
  par({ a: ai("a"), b: ai("b"), s: shadow(ai("s")) }, { id: "P", join: "any" }),
  par({ c: ai("c"), d: ai("d") }, { id: "Q", join: "all" }),
);
const compiled = (flow: Flow) => Effect.runPromise(compileGraph(flow));
const LOOP = { id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 1 };
const looped = (flow: Flow) => compiled(loop(LOOP, seq(flow, check("t")), { repeatOn: ["fail"] }));
const ir = await looped(twoPars);
/** The round that is on is the second. */
const RUN = {
  loops: { [nodeKey([], "L")]: { iteration: 2, humanRound: 0 } },
} as unknown as RunState;
const missing = (log: ReadonlyArray<E>, reader?: ReadonlyArray<Seg>) =>
  missingAt(ir, RUN, log as unknown as ReadonlyArray<DurableEvent>, reader);
const [A, B, C, D] = [seg("P", "a"), seg("P", "b"), seg("Q", "c"), seg("Q", "d")];
const S = seg("P", "s", { shadow: true });

describe("missingAt", () => {
  it("names the cut ones as they were cut, in the manuscript's order", () => {
    const log = [cut("b", [B]), cut("a", [A], { missed: true, resumeAt: 7, why: "reserve" })];
    expect(missing(log)).toEqual([part("a", [A], { why: "reserve", resumeAt: 7 }), part("b", [B])]);
  });

  it("forgets one that began again, unless it was cut again", () => {
    expect(missing([cut("a", [A]), queued("a", [A])])).toEqual([]);
    expect(missing([cut("a", [A]), queued("b", [B])])).toHaveLength(1);
    expect(missing([cut("a", [A]), queued("a", [A]), cut("a", [A], { model: "n" })])).toEqual([
      part("a", [A], { model: "n" }),
    ]);
    const other = { ...cut("a", [A]), data: { failure: "crash" } };
    expect(missing([other])).toEqual([]);
    // What else is written of the cut attempt is no new one.
    const usage = { type: "usage.reported", nodeId: "a", scope: [A], data: {} };
    expect(missing([cut("a", [A]), usage])).toHaveLength(1);
  });

  it("names those that never began once their own join went on without them", () => {
    const wait = held(part("a", [A]), part("c", [C]));
    expect(missing([wait])).toEqual([]);
    expect(missing([wait, joined("P")])).toEqual([part("a", [A])]);
    expect(missing([wait, joined("Q")])).toEqual([part("c", [C])]);
    // A par of the same name elsewhere is not theirs.
    expect(missing([wait, joined("P", [D])])).toEqual([]);
    const now = held(part("a", [round(2), A]));
    expect(missing([now, joined("P", [round(1)])])).toEqual([]);
    expect(missing([now, joined("P", [round(2)])])).toHaveLength(1);
    // It began, or waits no more.
    expect(missing([wait, queued("a", [A]), joined("P")])).toEqual([]);
    expect(missing([wait, held(), joined("P")])).toEqual([]);
    // Nor is a node of the par's name its join.
    expect(missing([wait, queued("P", [])])).toEqual([]);
    // Deeper in the branch it is left all the same.
    const deep = [A, seg("Q", "c")];
    expect(missing([held(part("c", deep)), joined("P")])).toEqual([part("c", deep)]);
  });

  it("names no shadow and nothing of an earlier round", () => {
    expect(missing([cut("s", [S]), held(part("s", [S])), joined("P")])).toEqual([]);
    expect(missing([cut("a", [round(1), A]), cut("b", [round(2), B])])).toEqual([
      part("b", [round(2), B]),
    ]);
  });

  it("tells a reader of all but what is beside it", () => {
    const log = [cut("a", [A]), cut("c", [C])];
    expect(missing(log, [D])).toEqual([part("a", [A])]);
    expect(missing(log, [])).toHaveLength(2);
    expect(missing(log)).toHaveLength(2);
  });
});

const turn = (tag: Turn["_tag"], nodeId: string, scope: ReadonlyArray<Seg>, more = {}): Turn =>
  ({
    _tag: tag,
    key: nodeKey(scope, nodeId),
    shadow: false,
    accountId: "g",
    part: part(nodeId, scope, more),
  }) as unknown as Turn;

/* What a missed AI takes along: two rounds of a branch with a reviewer at every kind of place. */
const rev = (id: string) =>
  step({ ...customAi(id, "@one"), station: "council_room", workspace: "readonly" } as StepDef);
const W = (r: number, ...more: ReadonlyArray<Seg>) => [round(r), seg("O", "l"), ...more];
const item = (key: string): Seg => ({ kind: "map", node: "M", key });
const inner = (iteration: number): Seg => ({ kind: "loop", node: "K", iteration, humanRound: 0 });
const deepIr = await looped(
  par(
    {
      l: seq(
        rev("before"),
        seq(
          on(check("which"), {
            pass: par(
              { x: seq(ai("x"), rev("afterX")), y: rev("y") },
              { id: "S", join: "all", maxConcurrent: 1 },
            ),
          }),
          seq(
            map({ sourceId: "files" }, seq(rev("m0"), rev("m1")), {
              id: "M",
              keySelectorId: "k",
              maxItems: 3,
              maxConcurrent: 1,
            }),
            seq(
              loop({ ...LOOP, id: "K" }, seq(rev("k0"), seq(rev("k1"), check("kt"))), {
                repeatOn: ["fail"],
              }),
              seq(ai("plain"), seq(rev("last"), shadow(rev("ghost")))),
            ),
          ),
        ),
      ),
      r: rev("r"),
    },
    { id: "O", join: "allSettled" },
  ),
);

describe("what is behind a missed AI (audit 3a-3c G2)", () => {
  const lost = (nodeId: string, ...where: ReadonlyArray<Seg>) => cut(nodeId, W(2, ...where));
  const outer = joined("O", [round(2)]);
  const gateSees = (...log: ReadonlyArray<E>) =>
    missingAt(deepIr, RUN, log as unknown as ReadonlyArray<DurableEvent>, undefined);
  const names = (...log: ReadonlyArray<E>) => gateSees(...log).map(({ nodeId }) => nodeId);
  const outdated = (log: ReadonlyArray<E>, reader: ReadonlyArray<Seg> = [round(3)]) => {
    const is = outdatedBy(deepIr, log as unknown as ReadonlyArray<DurableEvent>, reader);
    return (nodeId: string, scope: ReadonlyArray<Seg>) => is({ nodeId, scope });
  };
  const S1 = seg("S", "x");
  const REST = ["m0", "m1", "k0", "k1", "last"];

  it("is each reviewer that follows it in the branch, none before it, beside it or a shadow", () => {
    expect(names(lost("before"), outer).toSorted()).toEqual(
      ["afterX", "before", "y", ...REST].toSorted(),
    );
    expect(names(lost("last"), outer)).toEqual(["last"]);
    // Another that is asked does not take it back.
    expect(names(lost("plain"), outer, queued("last", W(2)))).toEqual(["plain"]);
    // A check is none, nor an AI that is no reviewer.
    expect(names(lost("plain"), outer)).toEqual(["plain", "last"]);
  });

  it("is what a par or map that runs in turn had still to begin", () => {
    const inS = [lost("x", S1), joined("S", W(2)), outer];
    expect(names(...inS).toSorted()).toEqual(["afterX", "x", "y", ...REST].toSorted());
    // m0 answered for the first item: the map did ask it, though never of the second.
    const first = queued("m0", W(2, item("k1")));
    expect(names(first, lost("m0", item("k2")), outer)).toEqual(["m0", "m1", "k0", "k1", "last"]);
    // Each is named where it was to run, as far as that is known.
    const at = new Map(
      gateSees(lost("m0", item("k2")), outer).map(({ nodeId, scope }) => [nodeId, scope]),
    );
    expect(at.get("m1")).toEqual(W(2, item("k2")));
    expect(at.get("k0")).toEqual(W(2));
  });

  it("is none once the run went on from the par it was in", () => {
    const from = deepIr.edges.find((e) => e.fromNodeId === "y" && e.toNodeId === "m0")!;
    const went = (scope: ReadonlyArray<Seg>, edgeId = from.id): E => ({
      type: "edge.traversed",
      scope,
      data: { edgeId },
    });
    const on2 = [lost("x", S1), joined("S", W(2))];
    // Only what is behind it in its own branch of that par.
    expect(names(...on2, went(W(2)), outer)).toEqual(["x", "afterX"]);
    // Neither the same way in another round nor one inside the par is that.
    expect(names(...on2, went(W(1)), outer)).toContain("last");
    const within = deepIr.edges.find((e) => e.fromNodeId === "x")!;
    expect(names(...on2, went(W(2, S1), within.id), outer)).toContain("last");
    // Nor is the way that led to the par.
    const into = deepIr.edges.find((e) => e.fromNodeId === "which")!;
    expect(names(went(W(2), into.id), ...on2, outer)).toContain("last");
    // The outer join did not wait for the inner one.
    expect(names(lost("x", S1), outer)).toContain("last");
  });

  it("is nothing that went before it in turn, nor by the way back of a loop", () => {
    expect(names(lost("y", seg("S", "y")), joined("S", W(2)), outer)).not.toContain("afterX");
    expect(names(lost("k1", inner(2)), outer)).toEqual(["k1", "last"]);
  });

  it("is not one that was asked in this round already, and is one asked in another", () => {
    expect(names(queued("last", W(2)), lost("plain"), outer)).toEqual(["plain"]);
    expect(names(queued("last", W(1)), lost("plain"), outer)).toEqual(["plain", "last"]);
  });

  it("leaves out what was said before the round it was missed in, there and behind it alone", () => {
    const old = outdated([lost("x", S1), joined("S", W(2)), outer]);
    for (const [nodeId, ...where] of [
      ["x", S1],
      ["y", seg("S", "y")],
      ["m1", item("k1")],
      ["kt", inner(2)],
      ["plain"],
    ] as ReadonlyArray<[string, ...Array<Seg>]>) {
      expect(old(nodeId, W(1, ...where)), nodeId).toBe(true);
      expect(old(nodeId, W(2, ...where)), nodeId).toBe(false);
      expect(old(nodeId, W(3, ...where)), nodeId).toBe(false);
    }
    expect(old("before", W(1))).toBe(false);
    expect(old("which", W(1))).toBe(false);
    expect(old("r", [round(1), seg("O", "r")])).toBe(false);
    // An earlier turn of a loop inside counts as one too.
    const k = outdated([lost("k0", inner(2)), outer]);
    expect(k("k1", W(2, inner(1)))).toBe(true);
    expect(k("k1", W(2, inner(2)))).toBe(false);
    // In turn, no later item was begun, not even what goes before it there.
    const m = outdated([lost("m1", item("k1")), outer]);
    expect(m("m0", W(1, item("k2")))).toBe(true);
    // Nothing is of one that was tried again.
    expect(outdated([lost("x", S1), queued("x", W(2, S1)), outer])("x", W(1, S1))).toBe(false);
  });
});

describe("a missed AI of one item", () => {
  it("takes nothing along of another", async () => {
    const council = par({ a: rev("a"), b: rev("b") }, { id: "I", join: "allSettled" });
    const each = map({ sourceId: "files" }, council, {
      id: "M",
      keySelectorId: "k",
      maxItems: 3,
    });
    const items = await looped(each);
    const at = (r: number, key: string) => [round(r), item(key), seg("I", "a")];
    const log = (...events: ReadonlyArray<E>) => events as unknown as ReadonlyArray<DurableEvent>;
    const gone = log(cut("a", at(2, "k1")), joined("I", [round(2), item("k1")]));
    const isOutdated = outdatedBy(items, gone, [round(3)]);
    expect(isOutdated({ nodeId: "a", scope: at(1, "k1") })).toBe(true);
    expect(isOutdated({ nodeId: "a", scope: at(1, "k2") })).toBe(false);
    // Nor is it asked again when that one is.
    const told = (key: string) =>
      missingAt(items, RUN, [...gone, ...log(queued("a", at(3, key)))], [round(3)]);
    expect(told("k2")).toHaveLength(1);
    expect(told("k1")).toEqual([]);
  });

  it("lets a loop around its par go round, which is a way on too", async () => {
    // The par is the whole turn of the loop K, so its way on leads back into itself.
    const turnOf = loop(
      { ...LOOP, id: "K" },
      par({ a: rev("a"), b: check("b") }, { id: "I", join: "any" }),
      {
        repeatOn: ["fail"],
      },
    );
    const graph = await compiled(
      par({ l: seq(turnOf, rev("last")), r: rev("r") }, { id: "O", join: "allSettled" }),
    );
    const at = [seg("O", "l"), inner(1)];
    const back = graph.edges.find(({ isBackEdge }) => isBackEdge)!;
    const went = { type: "edge.traversed", scope: at, data: { edgeId: back.id } };
    const events = [cut("a", [...at, seg("I", "a")]), joined("I", at), went, joined("O")];
    const names = missingAt(
      graph,
      { loops: {} } as unknown as RunState,
      events as unknown as ReadonlyArray<DurableEvent>,
      undefined,
    ).map(({ nodeId }) => nodeId);
    expect(names).toEqual(["a"]);
  });
});

describe("where the lost branch ends", () => {
  const O = seg("O", "l");
  const both = (flow: Flow) =>
    compiled(par({ l: flow, r: rev("r") }, { id: "O", join: "allSettled" }));
  const names = async (flow: Flow, ...log: ReadonlyArray<E>) =>
    missingAt(
      await both(flow),
      { loops: {} } as unknown as RunState,
      log as unknown as ReadonlyArray<DurableEvent>,
      undefined,
    ).map(({ nodeId }) => nodeId);

  it("is at the outermost par too; what ran beside is not behind, nor a check of the council", async () => {
    const council = step({
      ...(check("v") as { def: StepDef }).def,
      station: "council_room",
    } as StepDef);
    const flow = seq(
      par({ a: rev("a"), b: rev("b") }, { id: "I", join: "any" }),
      seq(council, rev("last")),
    );
    const log = [cut("a", [O, seg("I", "a")]), joined("O")];
    expect(await names(flow, ...log)).toEqual(["a", "last"]);
  });

  it("is not where a par ended that only has the name of the loop it was in", async () => {
    const flow = seq(
      par({ a: rev("a"), b: rev("b") }, { id: "Z", join: "any" }),
      seq(
        loop({ ...LOOP, id: "Z" }, seq(rev("k"), check("t")), { repeatOn: ["fail"] }),
        rev("last"),
      ),
    );
    const graph = await both(flow);
    const on = graph.edges.find((e) => e.fromNodeId === "b" && e.toNodeId === "k")!;
    const went = { type: "edge.traversed", scope: [O], data: { edgeId: on.id } };
    const k = cut("k", [O, { kind: "loop", node: "Z", iteration: 1, humanRound: 0 }]);
    expect(await names(flow, joined("Z", [O]), went, k, joined("O"))).toEqual(["k", "last"]);
  });

  it("tells the turns of one loop from those of the next", async () => {
    const turns = (id: string, reviewer: string) =>
      loop({ ...LOOP, id }, seq(rev(reviewer), check(`t${id}`)), { repeatOn: ["fail"] });
    const graph = await both(seq(turns("K", "k"), turns("N", "n")));
    const at = (node: string, iteration: number): ReadonlyArray<Seg> => [
      O,
      { kind: "loop", node, iteration, humanRound: 0 },
    ];
    const log = [cut("k", at("K", 2)), joined("O")] as unknown as ReadonlyArray<DurableEvent>;
    const is = outdatedBy(graph, log, []);
    expect(is({ nodeId: "k", scope: at("K", 1) })).toBe(true);
    expect(is({ nodeId: "n", scope: at("N", 1) })).toBe(false);
  });
});

describe("what an AI of a later round is told (audit 3a-3c G1)", () => {
  const O = (branch: string) => seg("O", branch);
  const log = [cut("a", [round(1), A]), cut("b", [round(1), B])];
  const tell = (events: ReadonlyArray<E>, reader: ReadonlyArray<Seg>) =>
    missing(events, reader).map(({ nodeId, scope }) => {
      const [first] = scope;
      return `${nodeId}@${first?.kind === "loop" ? first.iteration : ""}`;
    });

  it("is all that was missed last, until the same AI is asked again", () => {
    expect(tell(log, [round(3)])).toEqual(["a@1", "b@1"]);
    expect(tell([...log, queued("a", [round(2), A])], [round(3)])).toEqual(["b@1"]);
    expect(tell([...log, queued("a", [round(2), A]), cut("a", [round(2), A])], [])).toEqual([
      "b@1",
      "a@2",
    ]);
    // Asked again beside the reader: it never knows whether that was before or after.
    const again = [...log, queued("a", [round(2), A]), queued("b", [round(2), B])];
    expect(tell(again, [round(2), B])).toEqual(["a@1"]);
    // A Gate goes by its round.
    expect(missing(log)).toEqual([]);
  });

  it("is forgotten of an item its map has no more", () => {
    const at = (key: string) => [round(1), O("l"), item(key)];
    const expanded = (keys: ReadonlyArray<string>, scope = W(2)): E => ({
      type: "map.expanded",
      nodeId: "M",
      scope,
      data: { keys },
    });
    const of = (...events: ReadonlyArray<E>) =>
      missingAt(deepIr, RUN, events as unknown as ReadonlyArray<DurableEvent>, [round(3)]).filter(
        ({ nodeId }) => nodeId === "m1",
      ).length;
    const m1 = cut("m1", at("k1"));
    expect(of(m1)).toBe(1);
    expect(of(m1, expanded(["k1"]))).toBe(1);
    expect(of(m1, expanded(["k2"]))).toBe(0);
    expect(of(expanded(["k2"]), m1)).toBe(1);
  });
});

describe("a wait that takes several events to name (audit 3a-3c, Codex B2)", () => {
  const parts = Array.from({ length: 250 }, (_, i) => part(`n${i}`, [A]));
  const turns = parts.map(({ nodeId }) => turn("stop", nodeId, [A]));
  const other = part("d", [D]);
  const state = {
    run: { held: { mode: "waiting", parts: [other] }, nodes: {} },
    trail: { missed: {} },
  } as unknown as EngineState;

  it("names each once, the others' waits last, and reads back whole", () => {
    const out = leftBehind(state, turns, [joined("P")] as unknown as ReadonlyArray<EventDraft>);
    const data = out.map((e) => e.data as { parts: ReadonlyArray<HeldPart>; more?: number });
    expect(data.map((d) => [d.parts.length, d.more])).toEqual([
      [100, 151],
      [100, 51],
      [51, undefined],
    ]);
    expect(data.flatMap((d) => d.parts)).toEqual([...parts, other]);
    const read = (events: ReadonlyArray<object>) =>
      missingAt(
        ir,
        RUN,
        events.map((e, i) => ({ seq: i + 1, ...e })) as unknown as ReadonlyArray<DurableEvent>,
        undefined,
      ).length;
    const join = joined("P");
    // missingAt looks up what is behind each: those of one name the manuscript has.
    const named = (names: ReadonlyArray<string>, more?: number) => ({
      ...held(...names.map((n) => part(n, [A]))),
      data: { mode: "waiting", parts: names.map((n) => part(n, [A])), ...(more ? { more } : {}) },
    });
    expect(read([named(["a"], 1), named(["b"]), join])).toBe(2);
    // A wait written anew stands for the one before it.
    expect(read([named(["a"]), named(["b"]), join])).toBe(1);
    expect(read([named(["a", "b"], 1), named(["b"]), join])).toBe(1);
    // So does one that names some of the same.
    expect(read([named(["a", "b"], 1), named(["b", "c"]), join])).toBe(2);
    expect(read([{ ...named(["a"], 1), seq: 1 }, { ...named(["b"]), seq: 3 }, join])).toBe(1);
  });
});

describe("listed", () => {
  it("lists a hundred at the most and counts the rest", () => {
    const parts = Array.from({ length: 101 }, (_, i) => part(`n${i}`, []));
    expect(listed(parts.slice(0, 100))).toEqual({ parts: parts.slice(0, 100) });
    expect(listed(parts)).toEqual({ parts: parts.slice(0, 100), more: 1 });
  });
});

describe("leftBehind", () => {
  const left = (
    turns: ReadonlyArray<Turn>,
    drafts: ReadonlyArray<E>,
    { now, missed = {}, nodes = {} }: { now?: object; missed?: object; nodes?: object } = {},
  ) =>
    leftBehind(
      { run: { held: now, nodes }, trail: { missed } } as unknown as EngineState,
      turns,
      drafts as unknown as ReadonlyArray<EventDraft>,
    );
  const told = (...parts: ReadonlyArray<HeldPart>) => ({ mode: "waiting", parts });

  it("tells of the parts of the join that quota holds back, and keeps the others' waits", () => {
    const turns = [
      turn("stop", "a", [A]),
      turn("wait", "b", [B]),
      turn("go", "c", [C]),
      turn("stop", "d", [D]),
    ];
    expect(left(turns, [joined("P")])).toEqual([
      { type: "run.held", scope: [], data: told(part("a", [A]), part("b", [B])) },
    ]);
    const now = told(part("d", [D]));
    expect(left(turns, [joined("P")], { now })[0]?.data).toEqual(
      told(part("a", [A]), part("b", [B]), part("d", [D])),
    );
    // What a suspended run listed is no wait.
    expect(left(turns, [joined("P")], { now: { ...now, mode: "suspended" } })[0]?.data).toEqual(
      told(part("a", [A]), part("b", [B])),
    );
  });

  it("knows what the log says waits, as the turns have it now", () => {
    const now = told(part("a", [A]));
    expect(left([], [joined("P")], { now })[0]?.data).toEqual(now);
    expect(left([turn("stop", "a", [A], { model: "n" })], [joined("P")], { now })[0]?.data).toEqual(
      told(part("a", [A], { model: "n" })),
    );
  });

  it("says nothing when nothing of the main line is left there", () => {
    const a = turn("stop", "a", [A]);
    expect(left([a], [joined("Q")])).toEqual([]);
    expect(left([a], [{ ...joined("P"), type: "node.completed" }])).toEqual([]);
    expect(left([turn("go", "a", [A])], [joined("P")])).toEqual([]);
    expect(left([turn("miss", "s", [S])], [joined("P")])).toEqual([]);
    // It began after all; one cut again did not.
    const nodes = (status: string) => ({ nodes: { [a.key]: { status } } });
    expect(left([a], [joined("P")], nodes("running"))).toEqual([]);
    expect(left([a], [joined("P")], nodes("failed"))).toHaveLength(1);
    // It is on record already.
    expect(left([a], [joined("P")], { missed: { [a.key]: true } })).toEqual([]);
  });
});

const flat = await compiled(twoPars);

describe("beforeJoin", () => {
  const plan = planOf(flat, "p", ENV)!;
  const node = (type: string, nodeId: string, scope: ReadonlyArray<Seg>, data: object = {}) => ({
    type,
    nodeId,
    scope,
    execId: `x-${nodeId}`,
    attempt: 1,
    data,
  });
  const log = stamp([
    { type: "run.created", scope: [], data: { graph: {} } },
    { type: "run.started", scope: [], data: {} },
    node("node.queued", "b", [B]),
    node("node.started", "b", [B]),
    node("exec.sealing", "b", [B], { port: "done", output: {} }),
    node("exec.sealed", "b", [B], { treeSha: "t" }),
    node("node.completed", "b", [B], { port: "done" }),
    node("actor.finished", "b", [B]),
    node("usage.reported", "b", [B], { tokens: 1, costUsd: 0, station: "forge" }),
  ] as never) as unknown as ReadonlyArray<DurableEvent>;
  const drafts = (nodeId: string, at: ReadonlyArray<Seg> = []) =>
    [joined("X"), joined(nodeId, at)] as unknown as ReadonlyArray<EventDraft>;

  it("finds what was listed before the event that settled it, whatever came after", () => {
    const before = beforeJoin(plan, log, drafts("P"))!;
    expect(before.by.type).toBe("node.completed");
    expect(before.state.run.asOfSeq).toBe(before.by.seq - 1);
    const starts = before.list.filter((d) => d._tag === "StartAi").map(({ at }) => at.nodeId);
    expect(starts).toContain("a");
    // By now it is listed no more.
    expect(
      decide(plan, foldEvents("r", log)).some((d) => d._tag === "StartAi" && d.at.nodeId === "a"),
    ).toBe(false);
  });

  it("finds it among what else that join ends, and takes nothing else for it", () => {
    const running = [
      ...log.slice(0, 2),
      ...stamp([node("node.queued", "a", [A]), node("node.started", "a", [A])] as never),
      ...log.slice(2),
    ].map((e, i) => ({ ...e, seq: i + 1 })) as unknown as ReadonlyArray<DurableEvent>;
    expect(beforeJoin(plan, running, drafts("P"))!.by.type).toBe("node.completed");
    // What it cancels is no join, nor is another event at the par's own place.
    expect(beforeJoin(plan, log, drafts("Q"))!.by).toBe(log.at(-1));
    expect(beforeJoin(plan, running, drafts("a", [A]))!.by).toBe(running.at(-1));
    const other = [joined("X"), { ...joined("P"), type: "node.completed" }];
    expect(beforeJoin(plan, log, other as unknown as ReadonlyArray<EventDraft>)!.by).toBe(
      log.at(-1),
    );
  });

  it("goes by that very join", () => {
    expect(beforeJoin(plan, log, drafts("Q"))!.by).toBe(log.at(-1));
    expect(beforeJoin(plan, log, drafts("P", [D]))!.by).toBe(log.at(-1));
  });
});

describe("missedOf", () => {
  it("writes each that is to be missed, and none else", () => {
    const start = (nodeId: string, scope: ReadonlyArray<Seg>, attempt: number) =>
      ({ _tag: "StartAi", at: { nodeId, scope }, attempt, execId: "x" }) as unknown as Decision;
    const list = [
      start("a", [A], 2),
      start("b", [B], 1),
      { _tag: "Await" } as unknown as Decision,
      start("c", [C], 1),
      start("d", [D], 1),
    ];
    const turns = [
      turn("miss", "a", [A], { why: "rate_limited", resumeAt: 5 }),
      turn("miss", "b", [B], { why: "reserve" }),
      turn("stop", "c", [C]),
    ];
    const out = missedOf(ir, list, turns);
    const { station } = ir.nodes["a"]!;
    expect(out.slice(0, 3)).toEqual([
      { type: "node.queued", nodeId: "a", scope: [A], attempt: 2, data: { station } },
      { type: "node.started", nodeId: "a", scope: [A], attempt: 2, data: { station } },
      {
        type: "node.failed",
        nodeId: "a",
        scope: [A],
        attempt: 2,
        data: {
          failure: "rate_limited",
          quota: { ...WHY, accountId: "g", why: "rate_limited", resumeAt: 5, missed: true },
        },
      },
    ]);
    expect(out).toHaveLength(6);
    expect(out[5]).toMatchObject({
      nodeId: "b",
      data: { failure: "quota_exhausted", quota: { why: "reserve", missed: true } },
    });
  });
});

describe("lineOf", () => {
  it("keeps one line that all is seen of, 500 characters at the most", () => {
    expect(lineOf("AI 'あ' has 3 items")).toBe("AI 'あ' has 3 items");
    expect(lineOf("a\n\u001B[2J\u202E\u2028b")).toBe("a\uFFFD\uFFFD[2J\uFFFD\uFFFDb");
    expect(lineOf("x".repeat(501))).toHaveLength(500);
    // Cut in the middle of a character, no half of it is left.
    expect(lineOf(`${"x".repeat(499)}😀`)).toBe(`${"x".repeat(499)}\uFFFD`);
  });
});
