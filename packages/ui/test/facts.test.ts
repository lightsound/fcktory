import { describe, expect, it } from "vitest";
import type { Seg } from "../../../src/schema/types.ts";
import * as C from "../src/model/core.ts";
import { loopLines, phoneLines } from "../src/model/flow.ts";
import { HARBOR } from "../src/model/station.ts";
import {
  ai,
  begun,
  checked,
  checksGraph,
  part,
  playThrough,
  running,
  seen,
  type Step,
  tool,
  workGraph,
} from "./support.ts";

const gate = (id: string, ports: ReadonlyArray<string>) => ({
  ...ai(id, "control_tower", ports),
  kind: "gate",
  role: undefined,
});
const edge = (id: string, from: string, port: string, to: string, more: object = {}) => ({
  id,
  fromNodeId: from,
  fromPort: port,
  toNodeId: to,
  isBackEdge: false,
  ...more,
});
const BACK = { isBackEdge: true, loopId: "do_loop" };
const OUT = { loopId: "do_loop", onExhausted: true };

/** What compiling an implementing plan gives: each way back stands beside one marked onExhausted. */
const graph = {
  entryNodeIds: ["impl"],
  nodes: {
    impl: { ...ai("impl", "forge", ["done"]), label: "実装" },
    unit: tool("unit"),
    human: gate("human", ["approve", "pushback", "amend"]),
    last: gate("last", ["approve", "discard"]),
  },
  edges: [
    edge("e1", "impl", "done", "unit"),
    edge("e2", "unit", "pass", "human"),
    edge("b1", "unit", "fail", "impl", BACK),
    edge("b2", "human", "pushback", "impl", BACK),
    edge("b3", "human", "amend", "impl", BACK),
    edge("x1", "unit", "fail", "last", OUT),
    edge("x2", "human", "pushback", "last", OUT),
    edge("x3", "human", "amend", "last", OUT),
  ],
  loops: {
    do_loop: {
      id: "do_loop",
      nodeIds: ["impl", "unit", "human"],
      backEdgeIds: ["b1", "b2", "b3"],
      maxAuto: 1,
      maxHuman: 1,
    },
  },
  pars: {},
};

const round = (iteration: number, humanRound = 0): ReadonlyArray<Seg> => [
  { kind: "loop", node: "do_loop", iteration, humanRound },
];
const start = (scope: ReadonlyArray<Seg>): Step => ["loop.iteration.started", undefined, {}, scope];
const walk = (edgeId: string, scope: ReadonlyArray<Seg> = []): Step => {
  const { fromPort, toNodeId } = graph.edges.find((e) => e.id === edgeId)!;
  return ["edge.traversed", undefined, { edgeId, fromPort, toNodeId }, scope];
};
const [ONE, TWO] = [round(1), round(2)];
const forged = [start(ONE), ...checked("impl", "done", ONE), walk("e1", ONE)];
const tested = [...forged, ...checked("unit", "pass", ONE), walk("e2", ONE)];

const at = (now: ReturnType<typeof seen>, id: string) => ({
  flow: now.steps[Object.keys(now.m.g.nodes).indexOf(id)]!,
  state: C.nodeState(now.m, id),
  stop: now.world.stops.find((s) => s.id === id)!,
});
/** The one state the diagram, the details and the game all show. */
const stateIn = (now: ReturnType<typeof seen>, id: string): C.StepVisualState => {
  const { flow, state, stop } = at(now, id);
  expect([flow.st, stop.st]).toEqual([state, state]);
  return state;
};
const textsOf = (now: ReturnType<typeof seen>): string =>
  JSON.stringify([now.world, now.log, now.beats, now.summary, now.marks]);

describe("the words at the end (C1)", () => {
  const WROTE: Step = ["exec.sealed", "impl", { treeSha: "changed" }, ONE];
  const ends = (...sealed: ReadonlyArray<Step>) =>
    begun(graph, ...tested, ...sealed, ...checked("human", "approve", ONE), ["run.completed"]);

  it("speaks of a result only where the last tree written is another than the first (E1)", () => {
    const wrote = (treeSha: string, scope = ONE): Step => [
      "exec.sealed",
      "impl",
      { treeSha },
      scope,
    ];
    const read: Step = ["exec.sealed", "unit", { treeSha: "changed" }, ONE];
    const shadow: Seg = { kind: "par", node: "p", branch: "s", shadow: true };
    for (const sealed of [
      [],
      [wrote("a")],
      [WROTE, wrote("a")],
      [read],
      [wrote("changed", [...ONE, shadow])],
    ]) {
      const end = playThrough(ends(...sealed));
      expect(end.log.at(-1)!.text).toBe("冒険クリア！ 仕事が終わり、船が出航した");
      expect(end.party).toEqual([HARBOR]);
      expect(textsOf(end)).not.toContain("成果");
    }
    const thrown = begun(graph, ...tested, ...checked("last", "discard"), ["run.completed"]);
    const end = playThrough(thrown);
    expect(end.log.at(-1)!.text).toBe("冒険は打ち切り。結果は破棄された");
    expect(at(end, "last").flow.why).toBe("人が破棄を選びました。この結果は使われません。");
  });

  it("lets a ship with the result leave, and names no PR where none was made", () => {
    const rec = ends(WROTE);
    const end = playThrough(rec);
    expect(end.log.at(-1)).toMatchObject({
      tone: "goal",
      stage: "港",
      text: "冒険クリア！ 成果を載せた船が出航した",
    });
    expect(end.party).toEqual([HARBOR]);
    expect(end.world.shipped).toBe(false);
    for (let seq = 1; seq <= rec.events.length; seq += 1) {
      expect(textsOf(seen(rec, seq))).not.toMatch(/PR|出荷/);
    }
  });

  it("says of a plan of checks that they all passed", () => {
    const end = playThrough(
      begun(checksGraph, ...checked("test_a", "pass"), ...checked("cmd_b", "pass"), [
        "run.completed",
      ]),
    );
    expect(end.log.at(-1)!.text).toBe("冒険クリア！ 検査がすべて通った");
    expect(textsOf(end)).not.toMatch(/PR|出荷/);
  });

  it("speaks of a PR once ship.completed says that it went out", () => {
    const ship = { id: "ship", kind: "ship", label: "出荷", station: "shipping_dock" };
    const shipping = { ...workGraph, nodes: { ...workGraph.nodes, ship } };
    const steps = (port: string): ReadonlyArray<Step> => [
      ...running("ship"),
      ["ship.completed", "ship", { port }],
      ["node.completed", "ship", { port }],
      ["run.completed"],
    ];
    const out = playThrough(begun(shipping, ...steps("shipped")));
    expect(out.world.shipped).toBe(true);
    expect(out.log.at(-1)!.text).toBe("冒険クリア！ 成果をのせて PR 船が出航した");
    const kept = playThrough(begun(shipping, ...steps("blocked")));
    expect(kept.world.shipped).toBe(false);
    expect(textsOf(kept)).not.toContain("PR");
  });
});

describe("what a person decided (C2)", () => {
  const atLimit = [
    ...forged,
    ...checked("unit", "fail", ONE),
    walk("x1"),
    ...checked("last", "discard"),
  ];

  it("shows a result thrown away as such in all three views, never as done", () => {
    for (const rec of [begun(graph, ...atLimit), begun(graph, ...atLimit, ["run.completed"])]) {
      const now = playThrough(rec);
      expect(C.ST[stateIn(now, "last")].label).toBe("破棄した");
    }
  });

  it("shows work sent back for an amendment as sent back, before and after it goes back", () => {
    const chosen = [...tested, ...checked("human", "amend", ONE)];
    const back = [...chosen, walk("b3", ONE), start(round(2, 1))];
    for (const steps of [chosen, back]) {
      const now = playThrough(begun(graph, ...steps));
      expect(C.ST[stateIn(now, "human")].label).toBe("差し戻した");
    }
    const now = seen(begun(graph, ...back));
    expect(at(now, "human").flow.why).toBe("微修正のため、実装へ戻しました。");
    expect(now.marks.some((k) => k.st === "no" && k.text.includes("微修正"))).toBe(true);
  });
});

describe("the way out at the limit (C3)", () => {
  it("is the edge the graph marks, whatever the port", () => {
    const second = round(2, 1);
    const amended = [...tested, start(second), ...checked("human", "amend", second), walk("x3")];
    const now = playThrough(begun(graph, ...amended));
    expect(now.log.at(-1)!.text).toBe("やり直し上限に到達！ 確認ルートへ進む");
    expect(at(now, "human").flow.why).toContain("やり直しの上限に達したので、確認へ進みました。");
  });

  it("is guessed only where the graph marks none", () => {
    const plain = edge("p1", "unit", "fail", "last");
    const marked = { ...graph, edges: [...graph.edges, plain] } as unknown as C.GraphLike;
    const old = {
      ...graph,
      edges: [...graph.edges.filter((e) => !("onExhausted" in e)), plain],
    } as unknown as C.GraphLike;
    const last = (g: C.GraphLike) => C.isOverLimit(g, g.edges.at(-1)!);
    expect([last(marked), last(old)]).toEqual([false, true]);
  });
});

describe("why the rounds ended before the confirmation (E2)", () => {
  const five = {
    ...graph,
    loops: { do_loop: { ...graph.loops.do_loop, maxAuto: 3, maxTotal: 9 } },
  };
  /** Rounds in which the check fails; the last one takes the way out. */
  const failing = (scopes: ReadonlyArray<ReadonlyArray<Seg>>): ReadonlyArray<Step> =>
    scopes.flatMap((scope, i) => [
      start(scope),
      ...checked("impl", "done", scope),
      walk("e1", scope),
      ...checked("unit", "fail", scope),
      i === scopes.length - 1 ? walk("x1") : walk("b1", scope),
    ]);
  const opened: ReadonlyArray<Step> = [
    ...running("last"),
    ["gate.opened", "last", { gateId: "g", options: ["approve", "discard"] }],
  ];
  const wordsOf = (g: object, steps: ReadonlyArray<Step>) => {
    const rec = begun(g, ...steps, ...opened);
    const now = playThrough(rec);
    const left = seen(rec, rec.events.length - opened.length, {
      runId: rec.id,
      seq: rec.events.length - opened.length - 1,
      eventCount: rec.events.length,
    } as never);
    return {
      why: at(now, "unit").flow.why,
      road: left.log.at(-1)!.text,
      gate: now.log.at(-1)!.text,
      talk: at(now, "last").stop.talk,
      all: textsOf(now) + textsOf(left),
    };
  };
  const calm = {
    gate: "OWNER王に報告。判断を待っている",
    talk: "この結果をどう判断する？",
  };

  it("is the limit only in a round that has reached it", () => {
    for (const [g, scopes] of [
      [five, [ONE, TWO, round(3)]],
      // Anew after a person sent the work back, and by the rounds of all together.
      [five, [ONE, round(2, 1), round(3, 1), round(4, 1)]],
      [{ ...five, loops: { do_loop: { ...five.loops.do_loop, maxTotal: 2 } } }, [ONE, TWO]],
    ] as const) {
      expect(wordsOf(g, failing(scopes))).toMatchObject({
        why: "機械の検査に通りませんでした。やり直しの上限に達したので、確認へ進みました。",
        road: "やり直し上限に到達！ 確認ルートへ進む",
        gate: "OWNER王に報告。上限到達の判断を待っている",
        talk: "上限に達したぞ。どう判断する？",
      });
    }
  });

  it("is a standstill where a round was left, as the engine leaves for nothing else", () => {
    for (const scopes of [
      [ONE, TWO],
      [ONE, round(2, 1), round(3, 1)],
    ]) {
      const { all, ...words } = wordsOf(five, failing(scopes));
      expect(words).toEqual({
        why: "機械の検査に通りませんでした。やり直しても同じ問題が続いたので、確認へ進みました。",
        road: "同じ問題が続いている… 確認ルートへ進む",
        ...calm,
      });
      expect(all).not.toMatch(/上限(?:に|到達)/);
    }
  });

  it("is left open where the record does not tell", () => {
    const unmarked = {
      ...five,
      edges: five.edges.map((e) => ({ ...e, onExhausted: undefined })),
    };
    // Without a mark on the edge, or without the round that it ended.
    const quiet = failing([ONE]).filter(([type]) => type !== "loop.iteration.started");
    for (const [g, steps] of [
      [unmarked, failing([ONE])],
      [five, quiet],
    ] as const) {
      const { all, ...words } = wordsOf(g, steps);
      expect(words).toEqual({
        why: "機械の検査に通りませんでした。確認へ進みました。",
        road: "確認ルートへ進む",
        ...calm,
      });
      expect(all).not.toMatch(/上限(?:に|到達)|同じ問題/);
    }
  });

  it("goes by a person's own limit where a person sent it back", () => {
    const sent = (humanRound: number) => {
      const scope = round(2, humanRound);
      const steps = [start(ONE), start(scope), ...checked("human", "pushback", scope), walk("x2")];
      return at(playThrough(begun(five, ...steps)), "human").flow.why;
    };
    expect(sent(1)).toBe(
      "人が差し戻しを選びました。やり直しの上限に達したので、確認へ進みました。",
    );
    // The engine never leaves so: nothing is made up for it.
    expect(sent(0)).toBe("人が差し戻しを選びました。確認へ進みました。");
  });
});

describe("a check that did not pass (C4)", () => {
  const known: Step = ["check.finished", "unit", { checkId: "c", status: "fail", covers: [] }, ONE];
  const steps: ReadonlyArray<Step> = [
    ...forged,
    ...running("unit", ONE),
    known,
    ["node.completed", "unit", { port: "fail" }, ONE],
  ];
  const lookAt = (more: ReadonlyArray<Step>, drop = 0) => {
    const now = playThrough(begun(graph, ...steps.slice(0, steps.length - drop), ...more));
    const { why, rows } = at(now, "unit").flow;
    return {
      label: C.ST[stateIn(now, "unit")].label,
      why,
      result: rows.find((r) => r.t === "結果"),
      summary: now.summary.text,
    };
  };

  it("is known from its result on, and nothing is said of where the run goes from there", () => {
    for (const drop of [1, 0]) {
      expect(lookAt([], drop)).toMatchObject({
        label: "通らなかった",
        why: "機械の検査に通りませんでした。",
        result: { b: "不合格" },
        summary: "次の工程へ進むところ",
      });
    }
  });

  it("went back only once the way back is on record", () => {
    expect(lookAt([walk("b1", ONE)])).toMatchObject({
      label: "差し戻した",
      why: "機械の検査に通らず、実装へ差し戻しました。",
    });
  });

  it("went on to the confirmation once the way out is", () => {
    expect(lookAt([walk("x1")])).toMatchObject({
      label: "通らなかった",
      why: "機械の検査に通りませんでした。やり直しの上限に達したので、確認へ進みました。",
    });
  });

  it("keeps each round to its own edges", () => {
    const again = [
      walk("b1", ONE),
      start(TWO),
      ...checked("impl", "done", TWO),
      walk("e1", TWO),
      ...checked("unit", "fail", TWO),
      walk("x1"),
    ];
    const now = playThrough(begun(graph, ...steps, ...again));
    const [first, second] = now.m.execs.filter((x) => x.nodeId === "unit");
    expect(C.reasonOf(now.m, first!)).toContain("実装へ差し戻しました");
    expect(C.reasonOf(now.m, second!)).toContain("確認へ進みました");
    expect([first, second].map((x) => C.stepStateOf(now.m, x))).toEqual(["no", "bad"]);
  });
});

describe("rounds (C5)", () => {
  it("counts the automatic limit anew after a person sent the work back", () => {
    const steps = [start(ONE)];
    expect(C.roundText(playThrough(begun(graph, ...steps)).m, "do_loop")).toBe("1周目／上限1");
    const after = begun(graph, ...steps, start(round(2, 1)));
    expect(C.roundText(playThrough(after).m, "do_loop")).toBe(
      "人の差し戻し後1周目／上限1（通算2周目）",
    );
    const third = begun(graph, ...steps, start(round(2, 1)), start(round(3, 1)));
    expect(C.roundText(playThrough(third).m, "do_loop")).toBe(
      "人の差し戻し後2周目／上限1（通算3周目）",
    );
  });

  it("breaks into lines short enough to stand beside the steps on a phone", () => {
    const { m } = seen(begun(graph, start(ONE), start(round(2, 1))));
    expect(phoneLines(loopLines(m, "do_loop").parts)).toEqual([
      "実装",
      "ループ",
      "人の差し戻し後",
      "1周目／上限1",
      "（通算2周目）",
    ]);
  });

  it("finds the round of a loop three deep", () => {
    const loop = (id: string, parent?: string) => ({
      id,
      nodeIds: ["impl"],
      backEdgeIds: [],
      maxAuto: 5,
      ...(parent === undefined ? {} : { parent: { kind: "loop", id: parent } }),
    });
    const nested = {
      ...workGraph,
      loops: { a: loop("a"), b: loop("b", "a"), c: loop("c", "b") },
    };
    const seg = (node: string, iteration: number): Seg => ({
      kind: "loop",
      node,
      iteration,
      humanRound: 0,
    });
    const rec = begun(
      nested,
      start([seg("a", 1)]),
      start([seg("a", 1), seg("b", 1)]),
      start([seg("a", 1), seg("b", 1), seg("c", 1)]),
      start([seg("a", 1), seg("b", 1), seg("c", 2)]),
      start([seg("a", 1), seg("b", 2)]),
      start([seg("a", 1), seg("b", 2), seg("c", 1)]),
      start([seg("a", 1), seg("b", 2), seg("c", 2)]),
      start([seg("a", 1), seg("b", 2), seg("c", 3)]),
    );
    const { m } = playThrough(rec);
    expect(["a", "b", "c"].map((id) => C.roundText(m, id))).toEqual([
      "1周目／上限5",
      "2周目／上限5",
      "3周目／上限5",
    ]);
  });
});

describe("a later round that waits for its quota before it starts (C6)", () => {
  it.each([
    ["suspended", "始める前に中断しています。"],
    ["waiting", "戻ると自動で始まります。"],
  ])("is %s in the details too, with the reason", (mode, why) => {
    const inRound = (n: number): ReadonlyArray<Seg> => [
      ...round(n),
      { kind: "par", node: "review", branch: "1" },
    ];
    const now = playThrough(
      begun(
        workGraph,
        start(ONE),
        ...checked("impl", "done", ONE),
        ...checked("review_1", "rejected", inRound(1)),
        ["edge.traversed", undefined, { edgeId: "e2", fromPort: "rejected" }, ONE],
        start(TWO),
        ...checked("impl", "done", TWO),
        ["run.held", undefined, { mode, parts: [{ ...part, scope: inRound(2) }] }],
      ),
    );
    expect(stateIn(now, "review_1")).toBe(mode === "waiting" ? "wait" : "suspended");
    expect(at(now, "review_1").flow.why).toContain(why);
  });
});

describe("a parallel part that failed (C11)", () => {
  const two = {
    ...workGraph,
    nodes: { ...workGraph.nodes, review_2: ai("review_2", "council_room", ["approved"]) },
  };
  const steps = [
    ...running("review_1"),
    ...checked("review_2", "approved"),
    ["node.failed", "review_1", { failure: "crash" }],
  ] as ReadonlyArray<Step>;
  const whysOf = (data: object) => {
    const now = playThrough(begun(two, ...steps, ["run.failed", undefined, data]));
    return ["review_1", "review_2"].map((id) => at(now, id).flow.why);
  };

  it("is where the run is said to have failed, not at the branch beside it", () => {
    const cause = { nodeId: "review_1", scope: [], why: "node_failed" };
    const expected = ["この後で実行が失敗しました。", undefined];
    expect(whysOf({ failure: "crash", cause })).toEqual(expected);
    // An old record names no cause.
    expect(whysOf({ failure: "crash" })).toEqual(expected);
  });
});

describe("a house of a kind nobody knows (C12)", () => {
  it("has words for the work done there", () => {
    const strange = {
      ...workGraph,
      nodes: { ...workGraph.nodes, impl: ai("impl", "moon_base", ["done"]) },
    };
    const now = playThrough(begun(strange, ...running("impl")));
    expect(at(now, "impl").stop.talk).toBe("作業している");
  });
});
