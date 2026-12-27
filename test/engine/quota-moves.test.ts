import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { takenIn } from "../../src/engine/council.ts";
import { decide, type Decision } from "../../src/engine/decide.ts";
import { planOf } from "../../src/engine/plan.ts";
import { foldEvents } from "../../src/engine/trail.ts";
import { compileGraph, loop, map, on, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import type { Cast, Flow, RoleBinding, StepDef } from "../../src/ir/types.ts";
import type { DurableEvent, Seg } from "../../src/schema/types.ts";
import { nodeKey } from "../../src/reducer/reduce-run.ts";
import { crashed, type Draft, ENV, log, ran, tool } from "../support/hand-log.ts";
import { customAi, customTool, STRICT_OBJ } from "../support/sim-plans.ts";

/*
 * decide after an AI's quota ran out, in a run that recorded what to do then
 * (docs/design/m4-quota-switch.md §2, §5): the AI is a move again, and nothing is lost for it.
 * Which binding it starts on, or whether it does, is chooseAll's.
 */

const SETTINGS = { switchAfterMs: 900_000, waitUpToMs: 18_000_000, onMissing: "proceed" };

const ai = (id: string, more: object = {}) =>
  step({
    ...customAi(id, `@${id}`),
    workspace: "readonly",
    portJsonSchemas: { done: STRICT_OBJ, reject: STRICT_OBJ },
    ...more,
  } as StepDef);
const P = (branch: string, more: object = {}): Seg =>
  ({ kind: "par", node: "P", branch, ...more }) as Seg;

const started = (nodeId: string, scope: ReadonlyArray<Seg>, data: object = {}, n = 1) => {
  const ids = { scope, nodeId, execId: `${nodeId}:${n}` };
  return [
    { type: "node.queued", ...ids, attempt: n },
    { type: "node.started", ...ids, attempt: n, data },
  ] as ReadonlyArray<unknown> as ReadonlyArray<Draft>;
};
const QUOTA = { vendor: "anthropic", accountId: "a", model: "m", why: "quota_exhausted" };
const cut = (nodeId: string, scope: ReadonlyArray<Seg> = [], quota: object = {}, n = 1) =>
  [
    ...started(nodeId, scope, {}, n),
    {
      type: "node.failed",
      scope,
      nodeId,
      execId: `${nodeId}:${n}`,
      data: { failure: "quota_exhausted", quota: { ...QUOTA, ...quota } },
    },
  ] as ReadonlyArray<Draft>;
const missed = (nodeId: string, scope: ReadonlyArray<Seg>): ReadonlyArray<Draft> => [
  { type: "node.queued", scope, nodeId },
  { type: "node.started", scope, nodeId },
  {
    type: "node.failed",
    scope,
    nodeId,
    data: { failure: "quota_exhausted", quota: { ...QUOTA, missed: true } },
  },
];

const stateOf = (drafts: ReadonlyArray<Draft>) => {
  const [created, ...rest] = log(drafts);
  return foldEvents("r", [
    { ...created!, data: { graph: {}, quota: SETTINGS } } as unknown as DurableEvent,
    ...rest,
  ]);
};
const moves = async (flow: Flow, drafts: ReadonlyArray<Draft>) => {
  const ir = await Effect.runPromise(compileGraph(flow));
  return decide(planOf(ir, "p", ENV)!, stateOf(drafts));
};
/** Each move, told shortly: an AI by its node and attempt, an append by its events. */
const told = (ds: ReadonlyArray<Decision>) =>
  ds.map((d) =>
    d._tag === "StartAi"
      ? `${d.at.nodeId}#${d.attempt}`
      : d._tag === "Emit"
        ? d.drafts
            .map((e) =>
              e.type === "edge.traversed"
                ? `to ${e.data.toNodeId}`
                : e.type === "node.failed"
                  ? `${e.nodeId} ${e.data.failure}`
                  : e.type,
            )
            .join()
        : d._tag,
  );

describe("an AI cut by its quota", () => {
  it("is a move again, as the next attempt", async () => {
    expect(told(await moves(ai("x"), cut("x")))).toEqual(["x#2"]);
  });

  it("has a context of its own each time: another execution", async () => {
    const again = (await moves(ai("x"), cut("x"))).find((d) => d._tag === "StartAi");
    expect(again?.execId).toBe("r:x2:x");
  });

  it("takes nothing off retry.max", async () => {
    const flow = ai("x", { retry: { max: 1, on: ["crash"] } });
    const crash = (n: number): ReadonlyArray<Draft> => [
      ...started("x", [], {}, n),
      { type: "node.failed", scope: [], nodeId: "x", execId: `x:${n}`, data: { failure: "crash" } },
    ];
    expect(told(await moves(flow, [...cut("x"), ...crash(2)]))).toEqual(["x#3"]);
    expect(told(await moves(flow, [...cut("x"), ...crash(2), ...crash(3)]))).toEqual([
      "run.failed",
    ]);
  });

  it("is an end as before in a run that recorded no quota", async () => {
    const ir = await Effect.runPromise(compileGraph(ai("x")));
    const state = foldEvents("r", log(cut("x")));
    expect(told(decide(planOf(ir, "p", ENV)!, state))).toEqual(["run.failed"]);
    // Nor does it change what retry.max allows there.
    const listed = ai("x", { retry: { max: 1, on: ["quota_exhausted"] } });
    const plan = planOf(await Effect.runPromise(compileGraph(listed)), "p", ENV)!;
    const after = (drafts: ReadonlyArray<Draft>) =>
      told(decide(plan, foldEvents("r", log(drafts))));
    expect(after(cut("x"))).toEqual(["x#2"]);
    expect(after([...cut("x"), ...cut("x", [], {}, 2)])).toEqual(["run.failed"]);
  });

  it("is an end when the log has no word of the quota: nothing would count it", async () => {
    const bare: Draft = {
      type: "node.failed",
      scope: [],
      nodeId: "x",
      execId: "x:1",
      data: { failure: "quota_exhausted" },
    };
    expect(told(await moves(ai("x"), [...started("x", []), bare]))).toEqual(["run.failed"]);
  });

  it("is an end when the last of its cuts has no word of the quota, whatever came before", async () => {
    const bare = (n: number): ReadonlyArray<Draft> => [
      ...started("x", [], {}, n),
      {
        type: "node.failed",
        scope: [],
        nodeId: "x",
        execId: `x:${n}`,
        data: { failure: "quota_exhausted" },
      },
    ];
    expect(told(await moves(ai("x"), [...cut("x"), ...bare(2)]))).toEqual(["run.failed"]);
    // What is on record does not use up retry.max; what is not, does.
    const listed = ai("x", { retry: { max: 1, on: ["quota_exhausted"] } });
    expect(told(await moves(listed, [...cut("x"), ...bare(2)]))).toEqual(["x#3"]);
    expect(told(await moves(listed, [...cut("x"), ...bare(2), ...bare(3)]))).toEqual([
      "run.failed",
    ]);
    expect(told(await moves(listed, [...bare(1), ...cut("x", [], {}, 2)]))).toEqual(["x#3"]);
  });

  it("is an end in a shadow, and stops nothing", async () => {
    const flow = par({ a: ai("a"), s: shadow(ai("s")) }, { id: "P", join: "all" });
    const log = [...started("a", [P("a")]), ...cut("s", [P("s", { shadow: true })])];
    expect(told(await moves(flow, log))).toEqual(["Resume"]);
  });
});

describe("a join with a branch that was cut", () => {
  const branches = { a: ai("a"), b: ai("b"), c: ai("c") };

  it("all: cancels no neighbour", async () => {
    const flow = par({ a: ai("a"), b: ai("b") }, { id: "P", join: "all" });
    const log = [...started("a", [P("a")]), ...cut("b", [P("b")])];
    expect(told(await moves(flow, log))).toEqual(["Resume", "b#2"]);
  });

  it("any and quorum: go on once the rest is enough, and keep the cut one while it is not", async () => {
    const any = par({ a: ai("a"), b: ai("b") }, { id: "P", join: "any" });
    const gone = cut("b", [P("b")]);
    expect(told(await moves(any, [...ran("a", [P("a")], "done"), ...gone]))).toEqual([
      "join.resolved",
    ]);
    expect(told(await moves(any, [...ran("a", [P("a")], "reject"), ...gone]))).toEqual(["b#2"]);
    const two = par(branches, { id: "P", join: "quorum", quorum: 2 });
    const lost = [...ran("c", [P("c")], "reject"), ...gone];
    expect(told(await moves(two, [...ran("a", [P("a")], "done"), ...lost]))).toEqual(["b#2"]);
  });

  it("one at a time: no later branch overtakes it", async () => {
    const flow = par(branches, { id: "P", join: "allSettled", maxConcurrent: 1 });
    expect(told(await moves(flow, cut("a", [P("a")])))).toEqual(["a#2"]);
  });
});

describe("a council that goes on without a branch", () => {
  const flow = seq(
    on(par({ a: ai("a"), b: ai("b") }, { id: "P", join: "allSettled" }), { reject: ai("fix") }),
    ai("next"),
  );
  const settled = (port: string) => [
    ...ran("a", [P("a")], port),
    ...missed("b", [P("b")]),
    { type: "join.resolved", scope: [], nodeId: "P", data: { port: "allSettled" } } as Draft,
  ];

  it("does not try a missed branch again", async () => {
    const log = settled("done").slice(0, -1);
    expect(told(await moves(flow, log))).toEqual(["join.resolved"]);
  });

  it("goes by the ports of the rest: a reject goes back, a pass on", async () => {
    expect(told(await moves(flow, settled("reject")))).toEqual(["to fix"]);
    expect(told(await moves(flow, settled("done")))).toEqual(["to next"]);
  });

  it("never passes on missed branches alone", async () => {
    const log = [...missed("a", [P("a")]), ...settled("done").slice(3)];
    expect(told(await moves(flow, log))).toEqual(["run.failed"]);
  });

  /** Whether decide says the cut branch b may be missed, by how the others ended. */
  const may = async (
    drafts: ReadonlyArray<Draft>,
    more: object = {},
    a: Flow = ai("a"),
    join: object = { join: "allSettled" },
  ) => {
    const council = par({ a, b: ai("b"), ...more }, { id: "P", ...join } as never);
    const found = (await moves(council, [...drafts, ...cut("b", [P("b")])])).find(
      (d) => d._tag === "StartAi" && d.at.nodeId === "b",
    );
    return found?._tag === "StartAi" ? found.councils?.[0]?.settled : undefined;
  };

  it("marks the branch it may miss: the rest ended, one with a result", async () => {
    expect(await may(ran("a", [P("a")], "done"))).toBe(true);
    expect(await may(ran("a", [P("a")], "reject"))).toBe(true);
    expect(await may([...ran("a", [P("a")], "done"), ...cut("c", [P("c")])], { c: ai("c") })).toBe(
      true,
    );
    const spent = loop(
      { id: "L", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
      ai("a"),
      { repeatOn: ["reject"] },
    );
    const inner: ReadonlyArray<Seg> = [
      P("a"),
      { kind: "loop", node: "L", iteration: 1, humanRound: 0 },
    ];
    const log = [
      { type: "loop.iteration.started", scope: inner } as Draft,
      ...ran("a", inner, "reject"),
    ];
    expect(await may(log, {}, spent)).toBe(true);
  });

  it("marks it as not to be missed while the rest runs, or ended without a result", async () => {
    expect(await may(started("a", [P("a")]))).toBe(false);
    expect(await may(crashed("a", [P("a")]))).toBe(false);
    expect(await may(cut("a", [P("a")]))).toBe(false);
    // A sibling not begun and never cut can still begin; whether it does is chooseAll's.
    expect(await may([])).toBe(false);
  });

  it("marks nothing outside a council, nor in one that runs its branches in turn", async () => {
    const done = ran("a", [P("a")], "done");
    expect(
      told(
        await moves(par({ a: ai("a"), b: ai("b") }, { id: "P", join: "all" }), [
          ...done,
          ...cut("b", [P("b")]),
        ]),
      ),
    ).toEqual(["b#2"]);
    expect(await may(done, {}, ai("a"), { join: "all" })).toBe(undefined);
    expect(await may(done, {}, ai("a"), { join: "allSettled", maxConcurrent: 1 })).toBe(undefined);
  });
});

describe("a council that may not go on without its review", () => {
  const review = (id: string) => ai(id, { station: "council_room" });
  const lint = step(customTool("a", "lint"));
  const files = (flow: Flow) =>
    map({ sourceId: "files" }, flow, { id: "M", keySelectorId: "k", maxItems: 2 });
  const none = {
    type: "map.expanded",
    scope: [P("a")],
    nodeId: "M",
    data: { keys: [] },
  } as unknown as Draft;
  const resolved = { type: "join.resolved", scope: [], nodeId: "P", data: { port: "allSettled" } };

  const reviewed = ran("a", [P("a")], "done");
  /**
   * What the branch beside is, how it ended, the cut branch, whether that may be missed, and
   * what the run fails on if it was all the same: a crash before the missed part.
   */
  const CASES: ReadonlyArray<
    readonly [string, Flow, ReadonlyArray<Draft>, Flow, boolean, string?]
  > = [
    ["a review by another review", review("a"), reviewed, review("b"), true],
    ["a review by a reject", review("a"), ran("a", [P("a")], "reject"), review("b"), true],
    ["a review by a check alone", lint, ran("a", [P("a")], "pass"), review("b"), false],
    ["a review by other work", ai("a"), reviewed, review("b"), false],
    ["a review by a map of no items", files(review("a")), [none], review("b"), false],
    [
      "a review by a shadow's",
      par({ m: lint, s: shadow(review("eye")) }, { id: "S", join: "all" }),
      [
        ...ran("a", [P("a"), { kind: "par", node: "S", branch: "m" }], "pass"),
        ...ran("eye", [P("a"), { kind: "par", node: "S", branch: "s", shadow: true }], "done"),
        {
          type: "join.resolved",
          scope: [P("a")],
          nodeId: "S",
          data: { port: "all" },
        } as Draft,
      ],
      review("b"),
      false,
    ],
    [
      "a review by one that crashed beside a check",
      par({ x: review("a"), y: step(customTool("t", "t")) }, { id: "S", join: "any" }),
      [
        ...crashed("a", [P("a"), { kind: "par", node: "S", branch: "x" }]),
        ...ran("t", [P("a"), { kind: "par", node: "S", branch: "y" }], "pass"),
        { type: "join.resolved", scope: [P("a")], nodeId: "S", data: { port: "any" } } as Draft,
      ],
      review("b"),
      false,
    ],
    [
      "a review by a branch that crashed beside its own",
      par({ x: review("a"), y: ai("z") }, { id: "S", join: "all" }),
      [
        ...ran("a", [P("a"), { kind: "par", node: "S", branch: "x" }], "done"),
        ...crashed("z", [P("a"), { kind: "par", node: "S", branch: "y" }]),
        { type: "join.resolved", scope: [P("a")], nodeId: "S", data: { port: "all" } } as Draft,
      ],
      review("b"),
      false,
      "z",
    ],
    [
      "work whose review would go with it, by work",
      ai("a"),
      reviewed,
      seq(ai("b"), review("r")),
      false,
    ],
    [
      "work whose review would go with it, by a review",
      review("a"),
      reviewed,
      seq(ai("b"), review("r")),
      true,
    ],
    ["work that nothing there reviews, by work", ai("a"), reviewed, ai("b"), true],
    [
      "work only a shadow looks at, by work",
      ai("a"),
      reviewed,
      seq(ai("b"), shadow(review("r"))),
      true,
    ],
    ["work by a check alone", lint, ran("a", [P("a")], "pass"), ai("b"), false],
    ["work by a map of no items", files(ai("a")), [none], ai("b"), false],
  ];
  for (const [name, a, log, b, may, fails = "b"] of CASES)
    it(`${may ? "spares" : "keeps"} ${name}`, async () => {
      const flow = seq(par({ a, b }, { id: "P", join: "allSettled" }), ai("next"));
      const found = (await moves(flow, [...log, ...cut("b", [P("b")])])).find(
        (d) => d._tag === "StartAi",
      );
      expect(found?.councils?.map(({ settled }) => settled)).toEqual([may]);
      // Even if the log said so, the run does not go on.
      const wrong = [...log, ...missed("b", [P("b")]), resolved as Draft];
      const failed = { drafts: [{ type: "run.failed", data: { cause: { nodeId: fails } } }] };
      const after = await moves(flow, wrong);
      if (may) expect(after).not.toMatchObject([failed]);
      else expect(after).toMatchObject([failed]);
    });

  it("asks of the missed branch itself, with a shadow written before it", async () => {
    const flow = seq(
      par(
        { s: shadow(ai("s")), a: review("a"), b: ai("b"), c: ai("c") },
        { id: "P", join: "allSettled" },
      ),
      ai("next"),
    );
    const log = [
      ...ran("s", [P("s", { shadow: true })], "done"),
      ...crashed("a", [P("a")]),
      ...missed("b", [P("b")]),
      ...ran("c", [P("c")], "done"),
      resolved as Draft,
    ];
    expect(told(await moves(flow, log))).toEqual(["to next"]);
  });

  it("says so of each branch by itself", async () => {
    const flow = par({ a: ai("a"), b: review("b"), c: ai("c") }, { id: "P", join: "allSettled" });
    const log = [...reviewed, ...cut("b", [P("b")]), ...cut("c", [P("c")])];
    expect(
      (await moves(flow, log)).map((d) => d._tag === "StartAi" && d.councils?.[0]?.settled),
    ).toEqual([false, true]);
  });

  it("counts no review of an earlier round", async () => {
    const L = (iteration: number): Seg => ({ kind: "loop", node: "L", iteration, humanRound: 0 });
    const a = loop(
      { id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 1 },
      on(step(customTool("t", "t")), { fail: review("a") }),
      { repeatOn: ["reject"] },
    );
    const begin = (n: number): Draft => ({
      type: "loop.iteration.started",
      scope: [P("a"), L(n)],
      data: {},
    });
    const flow = par({ a, b: review("b") }, { id: "P", join: "allSettled" });
    const log = [
      begin(1),
      ...ran("t", [P("a"), L(1)], "fail"),
      ...ran("a", [P("a"), L(1)], "reject"),
      begin(2),
      ...ran("t", [P("a"), L(2)], "pass"),
      ...cut("b", [P("b")]),
    ];
    const b = (await moves(flow, log)).find((d) => d._tag === "StartAi");
    expect(b?.councils?.map(({ settled }) => settled)).toEqual([false]);
  });
});

describe("what runs one at a time in a council's branch", () => {
  const O = (branch: string): Seg => ({ kind: "par", node: "O", branch });
  const inTurn = (join: object) =>
    par({ a: ai("a"), b: ai("b"), c: ai("c") }, { id: "P", maxConcurrent: 1, ...join } as never);
  const flowOf = (inner: Flow) =>
    seq(
      on(par({ in: inner, d: ai("d") }, { id: "O", join: "allSettled" }), { reject: ai("fix") }),
      ai("next"),
    );
  const joined = (nodeId: string, scope: ReadonlyArray<Seg>, port: string): Draft => ({
    type: "join.resolved",
    scope,
    nodeId,
    data: { port },
  });
  const JOINS = [
    { join: "all" },
    { join: "allSettled" },
    { join: "any" },
    { join: "quorum", quorum: 2 },
  ];
  for (const join of JOINS)
    it(`${join.join}: is missed whole, and nothing behind it starts`, async () => {
      const flow = flowOf(inTurn(join));
      const log = [...ran("d", [O("d")], "reject"), ...missed("a", [O("in"), P("a")])];
      expect(told(await moves(flow, log))).toEqual(["join.resolved"]);
      const inner = [...log, joined("P", [O("in")], join.join)];
      expect(await moves(flow, inner)).toMatchObject([
        { drafts: [{ type: "join.resolved", nodeId: "O" }] },
      ]);
      expect(told(await moves(flow, [...inner, joined("O", [], "allSettled")]))).toEqual([
        "to fix",
      ]);
    });

  it("lets no earlier branch speak for it", async () => {
    const flow = flowOf(inTurn({ join: "allSettled" }));
    const log = [
      ...ran("d", [O("d")], "reject"),
      ...ran("a", [O("in"), P("a")], "done"),
      ...missed("b", [O("in"), P("b")]),
      joined("P", [O("in")], "allSettled"),
      joined("O", [], "allSettled"),
    ];
    expect(told(await moves(flow, log))).toEqual(["to fix"]);
  });

  it("a map: is missed whole, and no later item starts", async () => {
    const items = map({ sourceId: "files" }, ai("a"), {
      id: "M",
      keySelectorId: "k",
      maxItems: 3,
      maxConcurrent: 1,
    });
    const M = (key: string): ReadonlyArray<Seg> => [O("in"), { kind: "map", node: "M", key }];
    const log = [
      ...ran("d", [O("d")], "done"),
      {
        type: "map.expanded",
        scope: [O("in")],
        nodeId: "M",
        data: { keys: ["x", "y", "z"] },
      } as unknown as Draft,
      ...ran("a", M("x"), "done"),
      ...missed("a", M("y")),
    ];
    expect(await moves(flowOf(items), log)).toMatchObject([
      { drafts: [{ type: "join.resolved", nodeId: "O" }] },
    ]);
  });

  it("side by side: the rest of a par or a map goes on beside a missed part", async () => {
    const M = (key: string): ReadonlyArray<Seg> => [O("in"), { kind: "map", node: "M", key }];
    const items = map({ sourceId: "files" }, ai("a"), { id: "M", keySelectorId: "k", maxItems: 2 });
    const expanded = {
      type: "map.expanded",
      scope: [O("in")],
      nodeId: "M",
      data: { keys: ["x", "y"] },
    } as unknown as Draft;
    const d = ran("d", [O("d")], "done");
    const beside = [...missed("a", M("x")), ...started("a", M("y"))];
    expect(told(await moves(flowOf(items), [...d, expanded, ...beside]))).toEqual(["Resume"]);
    const pair = par({ a: ai("a"), b: ai("b") }, { id: "P", join: "allSettled" });
    const log = [...d, ...missed("a", [O("in"), P("a")]), ...started("b", [O("in"), P("b")])];
    expect(told(await moves(flowOf(pair), log))).toEqual(["Resume"]);
  });

  it("tells of the branches that ended in every council around", async () => {
    const pair = par({ a: ai("a"), b: ai("b") }, { id: "P", join: "allSettled" });
    const log = [...ran("d", [O("d")], "done"), ...ran("a", [O("in"), P("a")], "done")];
    const b = (await moves(flowOf(pair), log)).find((d) => d._tag === "StartAi");
    expect(b?.over).toEqual([nodeKey([O("in"), P("a")], ""), nodeKey([O("d")], "")]);
  });

  it("goes on past a council in one of its branches that lost only a part", async () => {
    const Q = (branch: string): Seg => ({ kind: "par", node: "Q", branch });
    const inner = par(
      { x: par({ m: ai("m"), n: ai("n") }, { id: "Q", join: "allSettled" }), b: ai("b") },
      { id: "P", join: "all", maxConcurrent: 1 },
    );
    const at = (branch: string) => [O("in"), P("x"), Q(branch)];
    const log = [
      ...ran("d", [O("d")], "done"),
      ...ran("m", at("m"), "done"),
      ...missed("n", at("n")),
      joined("Q", [O("in"), P("x")], "allSettled"),
    ];
    expect(told(await moves(flowOf(inner), log))).toEqual(["b#1"]);
  });
});

describe("what is no part of a council", () => {
  it("a shadow that still runs holds nothing back", async () => {
    const flow = par(
      { a: ai("a"), b: ai("b"), s: shadow(ai("s")) },
      { id: "P", join: "allSettled" },
    );
    const log = [
      ...ran("a", [P("a")], "done"),
      ...started("s", [P("s", { shadow: true })]),
      ...cut("b", [P("b")]),
    ];
    const b = (await moves(flow, log)).find((d) => d._tag === "StartAi");
    expect(b?.councils?.map((c) => c.settled)).toEqual([true]);
  });

  it("a run that recorded no quota is told of none", async () => {
    const ir = await Effect.runPromise(
      compileGraph(par({ a: ai("a"), b: ai("b") }, { id: "P", join: "allSettled" })),
    );
    for (const d of decide(planOf(ir, "p", ENV)!, foldEvents("r", log([]))))
      expect(d).not.toHaveProperty("councils");
  });

  it("any goes by every branch: a missed one is no way back for a reject", async () => {
    const flow = on(par({ a: ai("a"), b: ai("b") }, { id: "P", join: "any" }), {
      reject: ai("fix"),
    });
    const log = [
      ...ran("a", [P("a")], "reject"),
      ...missed("b", [P("b")]),
      { type: "join.resolved", scope: [], nodeId: "P", data: { port: "any" } } as Draft,
    ];
    expect(told(await moves(flow, log))).toEqual(["run.failed"]);
  });

  it.each(["any", "quorum"] as const)(
    "%s goes on when enough passed beside a missed one, be it a check alone",
    async (join) => {
      const p = par(
        { a: step(tool("a")), b: ai("b") },
        join === "any" ? { id: "P", join } : { id: "P", join, quorum: 1 },
      );
      const log = [
        ...ran("a", [P("a")], "pass"),
        ...missed("b", [P("b")]),
        { type: "join.resolved", scope: [], nodeId: "P", data: { port: join } } as Draft,
      ];
      expect(told(await moves(seq(p, ai("next")), log))).toEqual(["to next"]);
    },
  );

  it("a crash beside a missed part is still a crash", async () => {
    const flow = par({ a: ai("a"), b: ai("b") }, { id: "P", join: "all" });
    const log = [
      ...missed("a", [P("a")]),
      ...crashed("b", [P("b")]),
      { type: "join.resolved", scope: [], nodeId: "P", data: { port: "all" } } as Draft,
    ];
    expect(await moves(flow, log)).toMatchObject([
      { drafts: [{ type: "run.failed", data: { failure: "crash", cause: { nodeId: "b" } } }] },
    ]);
  });
});

describe("a council in a branch of another", () => {
  const Q = (branch: string): Seg => ({ kind: "par", node: "Q", branch });
  const inner = par({ a: ai("a"), b: ai("b") }, { id: "P", join: "allSettled" });
  const flow = seq(par({ in: inner, c: ai("c") }, { id: "Q", join: "allSettled" }), ai("next"));
  const at = (branch: string) => [Q("in"), P(branch)];
  const settled = async (drafts: ReadonlyArray<Draft>) =>
    (await moves(flow, drafts)).map((d) =>
      d._tag === "StartAi" ? d.councils?.map((c) => c.settled) : d._tag,
    );

  it("says of each whether it can go on, the inner first", async () => {
    const both = [...cut("a", at("a")), ...cut("b", at("b"))];
    const c = ran("c", [Q("c")], "done");
    expect(await settled([...both, ...c])).toEqual([
      [false, true],
      [false, true],
    ]);
    expect(await settled([...ran("a", at("a"), "done"), ...cut("b", at("b")), ...c])).toEqual([
      [true, true],
    ]);
    // A neighbour in the very same branch runs: neither can.
    expect(await settled([...started("a", at("a")), ...cut("b", at("b")), ...c])).toEqual([
      "Resume",
      [false, false],
    ]);
  });

  it("goes on without the whole inner council", async () => {
    const join = (id: string, scope: ReadonlyArray<Seg>): Draft => ({
      type: "join.resolved",
      scope,
      nodeId: id,
      data: { port: "allSettled" },
    });
    const log = [
      ...missed("a", at("a")),
      ...missed("b", at("b")),
      join("P", [Q("in")]),
      ...ran("c", [Q("c")], "done"),
      join("Q", []),
    ];
    expect(told(await moves(flow, log))).toEqual(["to next"]);
  });
});

describe("what the log keeps of the cuts", () => {
  const held: Draft = {
    type: "run.held",
    scope: [],
    data: { mode: "suspended", parts: [{ nodeId: "x", scope: [], ...QUOTA }] },
  };
  const flags = (drafts: ReadonlyArray<Draft>) =>
    stateOf(drafts).trail.cuts.map(({ first, suspended }) => [first ?? false, suspended ?? false]);
  const limited = (n: number, accountId = "a", scope: ReadonlyArray<Seg> = []) =>
    cut("x", scope, { why: "rate_limited", accountId }, n);

  it("counts from the last suspension the log tells of, not from a wait", () => {
    expect(flags([...cut("x"), held])).toEqual([[false, true]]);
    expect(flags([...cut("x"), held, ...cut("x", [], {}, 2)])).toEqual([
      [false, true],
      [false, false],
    ]);
    const waiting = { ...held, data: { ...(held.data as object), mode: "waiting" } };
    expect(flags([...cut("x"), waiting])).toEqual([[false, false]]);
  });

  it("tells a first 429 from a second by the node and the account", () => {
    expect(flags([...limited(1), ...limited(2)])).toEqual([
      [true, false],
      [false, false],
    ]);
    expect(flags([...limited(1), ...limited(2, "other")])).toEqual([
      [true, false],
      [true, false],
    ]);
    expect(flags([...limited(1), ...limited(2, "a", [P("a")])])).toEqual([
      [true, false],
      [true, false],
    ]);
    expect(flags([...limited(1), held, ...limited(2)])).toEqual([
      [true, true],
      [true, false],
    ]);
  });

  it("keeps no missed branch among them", () => {
    expect(flags(missed("x", []))).toEqual([]);
  });
});

describe("takenIn: what the other branches of a council use", () => {
  const bind = (vendor: string, fallback?: RoleBinding): RoleBinding =>
    ({
      vendor,
      cli: { anthropic: "claude", openai: "codex", google: "agy" }[vendor],
      accountId: "a",
      model: `m-${vendor}`,
      authProfile: "subscription",
      ...(fallback === undefined ? {} : { fallback }),
    }) as RoleBinding;
  const cast: Cast = {
    "@a": bind("anthropic", bind("openai")),
    "@b": bind("google", bind("openai")),
    "@c": bind("google"),
  };
  const COUNCIL = par({ a: ai("a"), b: ai("b") }, { id: "P", join: "allSettled" });
  const taken = async (
    drafts: ReadonlyArray<Draft>,
    flow: Flow = COUNCIL,
    scope: ReadonlyArray<Seg> = [P("b")],
    roles: Cast = cast,
  ) => {
    const ir = await Effect.runPromise(compileGraph(flow));
    const state = stateOf(drafts);
    // As the driver asks: with what decide says of the branches that ended.
    const move = decide(planOf(ir, "p", ENV)!, state).find(
      (d) => d._tag === "StartAi" && d.at.nodeId === "b",
    );
    const over = move?._tag === "StartAi" ? move.over : undefined;
    return takenIn(ir, roles, state, { scope, ...(over === undefined ? {} : { over }) });
  };
  const second = { binding: { index: 1, vendor: "openai", model: "m-openai" } };
  const claude = [{ vendor: "anthropic", model: "m-anthropic" }];
  const codex = [{ vendor: "openai", model: "m-openai" }];

  it("a branch not begun: its head", async () => {
    expect(await taken([])).toEqual(claude);
  });

  it("one that runs: what it runs on, and its head, for it may be cut again", async () => {
    expect(await taken(started("a", [P("a")], second))).toEqual([...codex, ...claude]);
    expect(await taken(started("a", [P("a")]))).toEqual(claude);
  });

  it("one that submitted: what it ran on", async () => {
    const done: Draft = {
      type: "node.completed",
      scope: [P("a")],
      nodeId: "a",
      data: { port: "done" },
    };
    expect(await taken([...started("a", [P("a")], second), done])).toEqual(codex);
  });

  it("two models of one vendor, and one name at two vendors: each by itself", async () => {
    const three = par({ a: ai("a"), c: ai("c"), b: ai("b") }, { id: "P", join: "allSettled" });
    const of = (vendor: string, model: string) => ({ ...bind(vendor), model });
    const voices = (vendor: string, model: string) =>
      taken([], three, [P("b")], { "@a": of("openai", "x"), "@c": of(vendor, model) });
    expect(await voices("openai", "y")).toEqual([
      { vendor: "openai", model: "x" },
      { vendor: "openai", model: "y" },
    ]);
    expect(await voices("google", "x")).toEqual([
      { vendor: "openai", model: "x" },
      { vendor: "google", model: "x" },
    ]);
    expect(await voices("openai", "x")).toEqual([{ vendor: "openai", model: "x" }]);
  });

  it("an attempt that was cut: nothing", async () => {
    expect(await taken(cut("a", [P("a")]))).toEqual([]);
  });

  it("a later AI of a branch that began: its head too", async () => {
    const two = par({ a: seq(ai("a"), ai("c")), b: ai("b") }, { id: "P", join: "allSettled" });
    expect(await taken(started("a", [P("a")], second), two)).toEqual([
      ...codex,
      ...claude,
      { vendor: "google", model: "m-google" },
    ]);
  });

  it("an AI that never began in a branch that ended: nothing", async () => {
    const two = par({ a: seq(ai("a"), ai("c")), b: ai("b") }, { id: "P", join: "allSettled" });
    expect(await taken(crashed("a", [P("a")]), two)).toEqual([]);
    const fixed = par(
      { a: on(ai("a"), { reject: ai("c") }), b: ai("b") },
      { id: "P", join: "allSettled" },
    );
    expect(await taken(ran("a", [P("a")], "done"), fixed)).toEqual(claude);
    // Nor in turn, where a later branch asks.
    const turns = par(
      { a: on(ai("a"), { reject: ai("c") }), b: ai("b") },
      { id: "P", join: "allSettled", maxConcurrent: 1 },
    );
    expect(await taken(ran("a", [P("a")], "done"), turns)).toEqual(claude);
  });

  it("one that submitted where it may run again, in a loop or a map: its head too", async () => {
    const L: Seg = { kind: "loop", node: "L", iteration: 1, humanRound: 0 };
    const again = par(
      {
        a: loop(
          { id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 1 },
          seq(ai("a"), ai("c")),
          { repeatOn: ["reject"] },
        ),
        b: ai("b"),
      },
      { id: "P", join: "allSettled" },
    );
    const begun: Draft = { type: "loop.iteration.started", scope: [P("a"), L], data: {} };
    const done: Draft = {
      type: "node.completed",
      scope: [P("a"), L],
      nodeId: "a",
      data: { port: "done" },
    };
    expect(await taken([begun, ...started("a", [P("a"), L], second), done], again)).toEqual([
      ...codex,
      ...claude,
      { vendor: "google", model: "m-google" },
    ]);
    const each = par(
      {
        a: map({ sourceId: "files" }, ai("a"), {
          id: "M",
          keySelectorId: "k",
          maxItems: 2,
          maxConcurrent: 1,
        }),
        b: ai("b"),
      },
      { id: "P", join: "allSettled" },
    );
    const M: Seg = { kind: "map", node: "M", key: "x" };
    const expanded = {
      type: "map.expanded",
      scope: [P("a")],
      nodeId: "M",
      data: { keys: ["x", "y"] },
    } as unknown as Draft;
    expect(
      await taken(
        [expanded, ...started("a", [P("a"), M], second), { ...done, scope: [P("a"), M] }],
        each,
      ),
    ).toEqual([...codex, ...claude]);
  });

  it("nothing of a shadow, nor of a join that is no council", async () => {
    const watched = par({ a: shadow(ai("a")), b: ai("b") }, { id: "P", join: "allSettled" });
    expect(await taken([], watched)).toEqual([]);
    const all = par({ a: ai("a"), b: ai("b") }, { id: "P", join: "all" });
    expect(await taken([], all)).toEqual([]);
  });

  it("a shadow itself is no voice, so nothing is taken from it", async () => {
    const watching = par({ a: ai("a"), b: shadow(ai("b")) }, { id: "P", join: "allSettled" });
    expect(await taken([], watching, [P("b", { shadow: true })])).toEqual([]);
  });

  it("another item's council: nothing", async () => {
    const items = map({ sourceId: "files" }, COUNCIL, {
      id: "M",
      keySelectorId: "k",
      maxItems: 2,
    });
    const M = (key: string): Seg => ({ kind: "map", node: "M", key });
    const log = started("a", [M("x"), P("a")], second);
    // One that is done is done, though its council is in a map itself.
    const done: Draft = {
      type: "node.completed",
      scope: [M("x"), P("a")],
      nodeId: "a",
      data: { port: "done" },
    };
    expect(await taken([...log, done], items, [M("x"), P("b")])).toEqual(codex);
    expect(await taken(log, items, [M("x"), P("b")])).toEqual([...codex, ...claude]);
    expect(await taken(log, items, [M("y"), P("b")])).toEqual(claude);
  });

  it("an earlier round's review: nothing", async () => {
    const L = (iteration: number): Seg => ({ kind: "loop", node: "L", iteration, humanRound: 0 });
    const rounds = par(
      {
        a: loop({ id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 1 }, ai("a"), {
          repeatOn: ["reject"],
        }),
        b: ai("b"),
      },
      { id: "P", join: "allSettled" },
    );
    const begin = (n: number): Draft => ({
      type: "loop.iteration.started",
      scope: [P("a"), L(n)],
      data: {},
    });
    const log = [begin(1), ...started("a", [P("a"), L(1)], second), begin(2)];
    expect(await taken(log, rounds)).toEqual(claude);
  });
});

describe("what a join says of the parts that did not pass", () => {
  const O = (branch: string): Seg => ({ kind: "par", node: "O", branch });
  const joined = (nodeId: string, port: string, scope: ReadonlyArray<Seg> = []): Draft => ({
    type: "join.resolved",
    scope,
    nodeId,
    data: { port },
  });
  const failedOn = (nodeId: string, failure: string) => [
    { drafts: [{ type: "run.failed", data: { failure, cause: { nodeId } } }] },
  ];

  it("a council too short without its missed branch: a crash there comes first", async () => {
    const flow = par({ a: ai("a"), b: ai("b") }, { id: "P", join: "allSettled" });
    const log = [...missed("a", [P("a")]), ...crashed("b", [P("b")]), joined("P", "allSettled")];
    expect(await moves(flow, log)).toMatchObject(failedOn("b", "crash"));
  });

  for (const join of ["all", "allSettled"] as const)
    it(`${join}, in turn: a crash before the missed part comes first`, async () => {
      const flow = par({ a: ai("a"), b: ai("b"), c: ai("c") }, { id: "P", join, maxConcurrent: 1 });
      const log = [...crashed("a", [P("a")]), ...missed("b", [P("b")]), joined("P", join)];
      expect(await moves(flow, log)).toMatchObject(failedOn("a", "crash"));
    });

  it("in turn: a reject or a pass beside a missed part does not hide it", async () => {
    const flow = par(
      { a: ai("a"), b: ai("b"), c: ai("c") },
      { id: "P", join: "allSettled", maxConcurrent: 1 },
    );
    for (const port of ["done", "reject"]) {
      const log = [
        ...ran("a", [P("a")], port),
        ...missed("b", [P("b")]),
        joined("P", "allSettled"),
      ];
      expect(await moves(flow, log)).toMatchObject(failedOn("b", "quota_exhausted"));
    }
  });

  const cancelled = (nodeId: string, scope: ReadonlyArray<Seg>): ReadonlyArray<Draft> => [
    { type: "node.queued", scope, nodeId },
    { type: "node.started", scope, nodeId },
    { type: "node.failed", scope, nodeId, data: { failure: "cancelled" } },
  ];

  it("never passes on a part that was cancelled, though nothing else failed", async () => {
    for (const join of ["all", "allSettled"] as const) {
      const flow = seq(par({ a: ai("a"), b: ai("b") }, { id: "P", join }), ai("next"));
      const a = join === "all" ? ran("a", [P("a")], "done") : cancelled("a", [P("a")]);
      const log = [...a, ...cancelled("b", [P("b")]), joined("P", join)];
      expect(await moves(flow, log)).toMatchObject([
        { drafts: [{ type: "run.failed", data: { failure: "cancelled" } }] },
      ]);
    }
  });

  const L: Seg = { kind: "loop", node: "L", iteration: 1, humanRound: 0 };
  const LIMITS = { maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 1 };
  const round = (scope: ReadonlyArray<Seg>): Draft => ({
    type: "loop.iteration.started",
    scope,
    data: {},
  });
  const lint = step(customTool("z", "lint"));

  it("a failure wired further out goes before one the loop around takes back", async () => {
    const body = par({ a: ai("a"), z: lint }, { id: "P", join: "all" });
    const flow = on(loop({ id: "L", ...LIMITS }, body, { repeatOn: ["reject"] }), {
      fail: ai("other"),
    });
    const log = [
      round([L]),
      ...ran("a", [L, P("a")], "reject"),
      ...ran("z", [L, P("z")], "fail"),
      joined("P", "all", [L]),
    ];
    expect(told(await moves(flow, log))).toEqual(["to other"]);
  });

  it("a failure wired further out goes before one wired right behind the join", async () => {
    const body = on(par({ a: ai("a"), z: lint }, { id: "P", join: "all" }), { reject: ai("fix") });
    const flow = on(par({ x: body, y: ai("y") }, { id: "O", join: "all" }), { fail: ai("other") });
    const log = [
      ...ran("a", [O("x"), P("a")], "reject"),
      ...ran("z", [O("x"), P("z")], "fail"),
      joined("P", "all", [O("x")]),
      ...ran("y", [O("y")], "done"),
      joined("O", "all"),
    ];
    expect(told(await moves(flow, log))).toEqual(["to other"]);
  });

  it("a spent loop is an answer, so a council too short for it fails on its missed branch", async () => {
    const spent = loop({ id: "L", ...LIMITS, maxAuto: 1, maxTotal: 1 }, ai("a"), {
      repeatOn: ["reject"],
    });
    const flow = par(
      { a: spent, b: ai("b", { station: "council_room" }) },
      { id: "P", join: "allSettled" },
    );
    const log = [
      round([P("a"), L]),
      ...ran("a", [P("a"), L], "reject"),
      ...missed("b", [P("b")]),
      joined("P", "allSettled"),
    ];
    expect(await moves(flow, log)).toMatchObject(failedOn("b", "quota_exhausted"));
  });

  it("a loop out of rounds is final, though its port has an edge back", async () => {
    const spent = loop({ id: "L", ...LIMITS, maxAuto: 1, maxTotal: 1 }, ai("a"), {
      repeatOn: ["reject"],
    });
    const flow = par({ a: spent, b: ai("b") }, { id: "P", join: "all" });
    const log = [round([P("a"), L]), ...ran("a", [P("a"), L], "reject"), ...started("b", [P("b")])];
    // Nothing b may end on outranks it, so b is not waited for.
    expect(await moves(flow, log)).toMatchObject([
      { drafts: [{ type: "node.failed", nodeId: "b" }, { type: "join.resolved" }] },
    ]);
  });

  it("waits for no writer that ended, wherever a shadow is written", async () => {
    const flow = par(
      { s: shadow(ai("s")), a: ai("a"), w: ai("w", { workspace: "write_exclusive" }) },
      { id: "P", join: "all" },
    );
    const log = [
      ...ran("s", [P("s", { shadow: true })], "done"),
      ...started("a", [P("a")]),
      ...crashed("w", [P("w")]),
    ];
    expect(await moves(flow, log)).toMatchObject([
      { drafts: [{ type: "node.failed", nodeId: "a" }, { type: "join.resolved" }] },
    ]);
  });

  it("a cut inside a shadow counts as lost there", async () => {
    const inner = par({ a: ai("a"), b: ai("b") }, { id: "P", join: "any" });
    const flow = par({ m: ai("m"), s: shadow(inner) }, { id: "O", join: "all" });
    const S: Seg = { kind: "par", node: "O", branch: "s", shadow: true };
    const log = [...started("m", [O("m")]), ...cut("a", [S, P("a")]), ...started("b", [S, P("b")])];
    expect(told(await moves(flow, log))).toEqual(["Resume", "Resume"]);
  });

  it("counts the cuts of the node itself, not another's, towards retry.max", async () => {
    const flow = seq(ai("y"), ai("x", { retry: { max: 1, on: ["crash"] } }));
    const crash = (n: number): ReadonlyArray<Draft> => [
      ...started("x", [], {}, n),
      { type: "node.failed", scope: [], nodeId: "x", execId: `x:${n}`, data: { failure: "crash" } },
    ];
    const done: Draft = {
      type: "node.completed",
      scope: [],
      nodeId: "y",
      data: { port: "done" },
    };
    const [edge] = await moves(flow, [...cut("y"), ...started("y", [], {}, 2), done]);
    const next = (edge as { readonly drafts: ReadonlyArray<Draft> }).drafts;
    const log = [...cut("y"), ...started("y", [], {}, 2), done, ...next, ...crash(1), ...crash(2)];
    expect(told(await moves(flow, log))).toEqual(["run.failed"]);
  });
});

describe("what a cut keeps", () => {
  const cuts = (...drafts: ReadonlyArray<ReadonlyArray<Draft>>) =>
    stateOf(drafts.flat()).trail.cuts;

  it("says when the quota is back, if anyone said so, and which execution it was", () => {
    const base = { key: nodeKey([], "x"), vendor: "anthropic", accountId: "a", at: 0 };
    const why = "quota_exhausted";
    expect(cuts(cut("x", [], { resumeAt: 7 }))).toStrictEqual([
      { ...base, why, execId: "x:1", resumeAt: 7 },
    ]);
    const [failed] = cut("x").slice(-1);
    const { execId: _, ...bare } = failed!;
    expect(cuts([bare])).toStrictEqual([{ ...base, why }]);
  });

  it("a 429 is a first one after a spent quota, and on another vendor's account of that name", () => {
    const limited = { why: "rate_limited" };
    const first = (...drafts: ReadonlyArray<ReadonlyArray<Draft>>) =>
      cuts(...drafts).map((c) => c.first ?? false);
    expect(first(cut("x"), cut("x", [], limited, 2))).toEqual([false, true]);
    expect(first(cut("x", [], limited), cut("x", [], { ...limited, vendor: "openai" }, 2))).toEqual(
      [true, true],
    );
  });
});
