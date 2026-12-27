import { describe, expect, it } from "vitest";
import { initialRunState, reduceRun } from "../../../src/reducer/reduce-run.ts";
import type { DurableEvent } from "../../../src/schema/types.ts";
import {
  loopLabel,
  makeRunRecord,
  marksOf,
  modelAt,
  pickInitialRun,
  portLabel,
  runStatusSummary,
  shouldAutoSwitchRun,
  stateAt,
} from "../src/model/core.ts";
import { backLane, layoutGraph } from "../src/model/flow.ts";
import { createMarch } from "../src/model/march.ts";
import {
  buildWorld,
  cursorOf,
  eventsToActOut,
  HARBOR,
  partyOf,
  type TownCursor,
} from "../src/model/station.ts";
import { adventureLog, beatsOf, foeOf } from "../src/model/story.ts";
import { FOOT, layoutWorld, ROOF } from "../src/views/town/layout.ts";

const sampleGraph = {
  graphDigest: "digest-1",
  entryNodeIds: ["implement"],
  nodes: {
    implement: {
      id: "implement",
      kind: "ai",
      label: "実装",
      station: "forge",
      role: "builder",
      portJsonSchemas: { done: {} },
    },
    check: {
      id: "check",
      kind: "tool",
      label: "自動検査",
      station: "lab_fast",
      exitCodePortMap: { "0": "pass", "1": "fail" },
    },
    review_a: {
      id: "review_a",
      kind: "ai",
      label: "review_a",
      station: "council_room",
      role: "rev_a",
      portJsonSchemas: { approved: {}, rejected: {} },
    },
    review_b: {
      id: "review_b",
      kind: "ai",
      label: "review_b",
      station: "council_room",
      role: "rev_b",
      portJsonSchemas: { approved: {}, rejected: {} },
    },
    gate: {
      id: "gate",
      kind: "gate",
      label: "承認",
      station: "control_tower",
      portJsonSchemas: { approve: {}, pushback: {} },
    },
    ship: {
      id: "ship",
      kind: "ship",
      label: "出荷",
      station: "shipping_dock",
      portJsonSchemas: { shipped: {} },
    },
  },
  edges: [
    { id: "e1", fromNodeId: "implement", fromPort: "done", toNodeId: "check" },
    { id: "e2", fromNodeId: "check", fromPort: "pass", toNodeId: "review_a" },
    { id: "e3", fromNodeId: "check", fromPort: "pass", toNodeId: "review_b" },
    {
      id: "e4",
      fromNodeId: "check",
      fromPort: "fail",
      toNodeId: "implement",
      isBackEdge: true,
      loopId: "custom_loop",
    },
    { id: "e5", fromNodeId: "review_a", fromPort: "approved", toNodeId: "gate" },
    { id: "e6", fromNodeId: "review_b", fromPort: "approved", toNodeId: "gate" },
    { id: "e7", fromNodeId: "gate", fromPort: "approve", toNodeId: "ship" },
  ],
  loops: {
    custom_loop: {
      id: "custom_loop",
      nodeIds: ["implement", "check"],
      backEdgeIds: ["e4"],
      maxAuto: 3,
    },
  },
  pars: {
    par_rev: {
      id: "par_rev",
      branches: [
        { name: "a", nodeIds: ["review_a"] },
        { name: "b", nodeIds: ["review_b"] },
      ],
    },
  },
};

const makeEvents = (): ReadonlyArray<DurableEvent> => {
  const baseTs = 1_766_800_000_000;
  let seq = 0;
  const ev = <T extends DurableEvent["type"]>(
    type: T,
    data: Extract<DurableEvent, { type: T }>["data"],
    extra: Partial<DurableEvent> = {},
  ): DurableEvent =>
    ({
      v: 1,
      runId: "run-demo",
      seq: ++seq,
      gseq: seq,
      id: `01J0000000000000000000000${seq}`.slice(0, 26),
      ts: baseTs + seq * 10_000,
      type,
      scope: [],
      ...extra,
      data,
    }) as DurableEvent;

  return [
    ev("run.created", {
      graph: sampleGraph,
      title: "デモ実行",
      mode: "simulate",
      cast: {
        builder: { vendor: "anthropic", model: "claude-opus-5-6" },
        rev_a: { vendor: "openai", model: "gpt-6.2-sol" },
        rev_b: { vendor: "google", model: "gemini-4-neon" },
      },
      policy: {},
      policyDigest: "p",
      env: { baseTreeSha: "a", toolchainDigest: "b", depsDigest: "c" },
    }),
    ev("run.started", {}),
    ev("node.queued", { station: "forge" }, { nodeId: "implement" }),
    ev(
      "node.started",
      {
        station: "forge",
        binding: { index: 0, vendor: "anthropic", model: "claude-opus-5-6" },
      },
      { nodeId: "implement" },
    ),
    ev(
      "usage.reported",
      { station: "forge", tokens: 12_000, costUsd: 0.42 },
      { nodeId: "implement" },
    ),
    ev("node.completed", { port: "done" }, { nodeId: "implement" }),
    ev("edge.traversed", {
      edgeId: "e1",
      fromPort: "done",
      toNodeId: "check",
      tokenId: "t1",
      isBackEdge: false,
    }),
    ev("node.queued", { station: "lab_fast" }, { nodeId: "check" }),
    ev("node.started", { station: "lab_fast" }, { nodeId: "check" }),
    ev("node.completed", { port: "fail" }, { nodeId: "check" }),
    ev("edge.traversed", {
      edgeId: "e4",
      fromPort: "fail",
      toNodeId: "implement",
      tokenId: "t2",
      isBackEdge: true,
    }),
    ev("node.queued", { station: "control_tower" }, { nodeId: "gate" }),
    ev(
      "gate.opened",
      {
        gateId: "g1",
        options: ["approve", "pushback"],
      },
      { nodeId: "gate" },
    ),
  ];
};

describe("packages/ui pure models (M5 + M6)", () => {
  it("matches reduceRun state exactly at every seekbar seq", () => {
    const events = makeEvents();
    const rec = makeRunRecord("run-demo", null, events);
    expect(rec.name).toBe("デモ実行");

    let expected = initialRunState("run-demo");
    for (let i = 0; i < events.length; i += 1) {
      expected = reduceRun(expected, events[i]!);
      expect(stateAt(rec, i + 1)).toEqual(expected);
    }
  });

  it("derives generic layout and loop labels for arbitrary GraphIR loop IDs", () => {
    const events = makeEvents();
    const rec = makeRunRecord("run-demo", null, events);
    const m = modelAt(rec, events.length);
    expect(loopLabel(m.g, "custom_loop")).toBe("実装 ループ");
    const pos = layoutGraph(m.g, false);
    expect(Object.keys(pos)).toHaveLength(6);
    expect(backLane(m.g, pos, false, "custom_loop")).toBeGreaterThan(0);
    expect(runStatusSummary(m).st).toBe("gate");
  });

  it("puts every node on the map once, under the name and roads of the workflow", () => {
    const m = modelAt(makeRunRecord("run-demo", null, makeEvents()), 13);
    const world = buildWorld(m);
    expect(world.stops.map((s) => s.id)).toEqual(Object.keys(sampleGraph.nodes));
    expect(world.stops.map((s) => s.name)).toEqual([
      "実装",
      "自動検査",
      "審査 A",
      "審査 B",
      "承認",
      "出荷",
    ]);
    expect(world.stops.map((s) => s.who)).toEqual([
      "Claude",
      "機械",
      "Codex",
      "Gemini",
      "人",
      "出荷",
    ]);
    expect(world.harborId).toBe("ship");
    // One road per forward edge, one lane per way back, with how often each was taken.
    expect(world.roads.map((r) => [r.id, r.count])).toEqual([
      ["implement->check", 1],
      ["check->review_a", 0],
      ["check->review_b", 0],
      ["review_a->gate", 0],
      ["review_b->gate", 0],
      ["gate->ship", 0],
    ]);
    expect(world.returns.map((r) => [r.id, r.loopId, r.count])).toEqual([
      ["check->implement", "custom_loop", 1],
    ]);
    expect(world.bounces).toBe(1);
  });

  it("merges several ways back between the same two nodes into one", () => {
    const [first, ...rest] = makeEvents();
    const again = { ...sampleGraph.edges[3]!, id: "e4b", fromPort: "inconclusive" };
    const graph = { ...sampleGraph, edges: [...sampleGraph.edges, again] };
    const events = [
      { ...first!, data: { ...first!.data, graph } },
      ...rest,
    ] as unknown as ReadonlyArray<DurableEvent>;
    const world = buildWorld(modelAt(makeRunRecord("run-demo", null, events), 13));
    expect(world.returns.map((r) => [r.id, r.count])).toEqual([["check->implement", 1]]);
  });

  /** The sample run with branches that work at the same time and join at the gate. */
  const parallelEvents = (): ReadonlyArray<DurableEvent> => {
    const base = makeEvents().slice(0, 9);
    let seq = base.length;
    const add = (type: string, nodeId: string | undefined, data: object) => {
      seq += 1;
      return { ...base[1]!, id: `p${seq}`, seq, ts: base[0]!.ts + seq * 9000, type, nodeId, data };
    };
    const walk = (edgeId: string, toNodeId: string) =>
      add("edge.traversed", undefined, { edgeId, toNodeId, fromPort: "", tokenId: edgeId });
    return [
      ...base,
      add("node.completed", "check", { port: "pass" }),
      walk("e2", "review_a"),
      walk("e3", "review_b"),
      add("node.queued", "review_a", { station: "council_room" }),
      add("node.queued", "review_b", { station: "council_room" }),
      add("actor.spawned", "review_a", { role: "rev_a", harness: "codex" }),
      add("actor.spawned", "review_b", { role: "rev_b", harness: "agy" }),
      add("node.completed", "review_a", { port: "approved" }),
      add("node.completed", "review_b", { port: "approved" }),
      walk("e5", "gate"),
      walk("e6", "gate"),
      add("node.queued", "gate", { station: "control_tower" }),
    ] as unknown as ReadonlyArray<DurableEvent>;
  };

  it("keeps an adventurer at each running branch and one after they join, for any seq", () => {
    const events = parallelEvents();
    const rec = makeRunRecord("run-demo", null, events);
    const parties = events.map((_, i) => {
      const m = modelAt(rec, i + 1);
      return partyOf(m, buildWorld(m)).join("+");
    });
    expect(parties.filter((p, i) => p !== parties[i - 1])).toEqual([
      "implement",
      "check",
      "review_a",
      "review_a+review_b",
      "gate",
    ]);
    expect(parties).not.toContain("");
  });

  it("never leaves the map empty while beats are played, and ends where the party belongs", () => {
    for (const events of [makeEvents(), parallelEvents()]) {
      const rec = makeRunRecord("run-demo", null, events);
      const march = createMarch();
      let cursor: TownCursor | null = null;
      for (let seq = 1; seq <= events.length; seq += 1) {
        const m = modelAt(rec, seq);
        const world = buildWorld(m);
        const party = partyOf(m, world);
        const step = eventsToActOut(cursor, m);
        cursor = cursorOf(m);
        if (step !== null) march.play(beatsOf(m, world, step));
        const frames = seq === events.length ? 400 : 7;
        for (let f = 0; f < frames; f += 1) {
          march.update(1 / 30, () => 1);
          const cast = march.performers(party, () => 1);
          expect(cast.length).toBeGreaterThan(0);
          const stops = cast.flatMap((p) => (p.at === "stop" ? [p.stop] : []));
          expect(new Set(stops).size).toBe(stops.length);
        }
        if (seq === events.length) {
          expect(march.performers(party, () => 1)).toEqual(
            party.map((stop) => ({ at: "stop", stop, k: 0 })),
          );
        }
      }
    }
  });

  it("lets parallel branches fight and walk side by side", () => {
    const events = parallelEvents();
    const m = modelAt(makeRunRecord("run-demo", null, events), events.length);
    const world = buildWorld(m);
    const from = events.findIndex((e) => e.nodeId === "review_a" && e.type === "node.completed");
    expect(beatsOf(m, world, events.slice(from, from + 4))).toEqual([
      {
        scenes: [
          { kind: "win", stop: "review_a", text: "突破！" },
          { kind: "win", stop: "review_b", text: "突破！" },
        ],
        moves: [
          { from: "review_a", to: "gate", road: "review_a->gate", back: false },
          { from: "review_b", to: "gate", road: "review_b->gate", back: false },
        ],
      },
    ]);
  });

  it("keeps whoever waits for a later beat on the map", () => {
    const march = createMarch();
    march.play([
      { scenes: [{ kind: "win", stop: "b", text: "" }], moves: [] },
      {
        scenes: [],
        moves: [
          { from: "a", to: "c", road: "a->c", back: false },
          { from: "b", to: "c", road: "b->c", back: false },
        ],
      },
    ]);
    march.update(0.1, () => 1);
    const at = march.performers(["c"], () => 1).map((p) => (p.at === "stop" ? p.stop : ""));
    expect(at).toEqual(["b", "a"]);
  });

  it("acts out one step forward, and nothing while seeking", () => {
    const rec = makeRunRecord("run-demo", null, makeEvents());
    const at = (seq: number) => modelAt(rec, seq);
    expect(eventsToActOut(null, at(1))).toBeNull();
    expect(eventsToActOut(cursorOf(at(6)), at(7))?.map((e) => e.seq)).toEqual([7]);
    expect(eventsToActOut(cursorOf(at(7)), at(7))).toEqual([]);
    expect(eventsToActOut(cursorOf(at(7)), at(3))).toBeNull();
    expect(eventsToActOut(cursorOf(at(3)), at(12))).toBeNull();
  });

  it("turns a failed check into a lost fight and a flight back to the forge", () => {
    const events = makeEvents();
    const m = modelAt(makeRunRecord("run-demo", null, events), events.length);
    const lost = events.findIndex((e) => e.type === "node.completed" && e.data.port === "fail");
    expect(beatsOf(m, buildWorld(m), events.slice(lost, lost + 2))).toEqual([
      {
        scenes: [{ kind: "lose", stop: "check", text: "BUG!" }],
        moves: [{ from: "check", to: "implement", road: "check->implement", back: true }],
      },
    ]);
  });

  it("gives a run without a shipping node a harbor and brings the hero there", () => {
    const { ship: _ship, ...nodes } = sampleGraph.nodes;
    const [first, ...rest] = makeEvents();
    const graph = {
      ...sampleGraph,
      nodes,
      edges: sampleGraph.edges.filter((e) => nodes[e.toNodeId as keyof typeof nodes]),
    };
    const seq = rest.length + 2;
    const events = [
      { ...first!, data: { ...first!.data, graph } },
      ...rest,
      { ...rest.at(-1)!, id: "end", seq, nodeId: undefined, type: "run.completed", data: {} },
    ] as unknown as ReadonlyArray<DurableEvent>;
    const rec = makeRunRecord("run-demo", null, events);
    const before = buildWorld(modelAt(rec, 3));
    expect(before.stops.at(-1)).toMatchObject({ id: HARBOR, name: "港", st: "idle" });
    expect(before.roads.at(-1)).toMatchObject({ from: "gate", to: HARBOR, count: 0 });
    const m = modelAt(rec, seq);
    const world = buildWorld(m);
    expect(partyOf(m, world)).toEqual([HARBOR]);
    expect(beatsOf(m, world, events.slice(-1))).toEqual([
      { scenes: [], moves: [{ from: "gate", to: HARBOR, road: `gate->${HARBOR}`, back: false }] },
    ]);
    expect(adventureLog(m, world).at(-1)).toMatchObject({ seq, tone: "goal", stage: "港" });
  });

  it("lays the map out like the workflow view, without houses on top of each other", () => {
    const m = modelAt(makeRunRecord("run-demo", null, makeEvents()), 13);
    const world = buildWorld(m);
    for (const [w, h, phone] of [
      [1140, 549, false],
      [1500, 700, false],
      [390, 360, true],
    ] as const) {
      const flow = layoutGraph(m.g, phone);
      const map = layoutWorld(m.g, world, phone, w * 2, h * 2, 2);
      const land = map.plots.filter((p) => p.id !== world.harborId);
      expect(land).toHaveLength(5);
      for (const [i, p] of land.entries()) {
        expect(p.cx - 45 >= 0 && p.cx + 45 <= map.w).toBe(true);
        expect(p.base - ROOF >= 0 && p.base + FOOT <= map.h).toBe(true);
        for (const q of land.slice(0, i)) {
          const apart = Math.abs(p.cx - q.cx) >= 90 || Math.abs(p.base - q.base) >= ROOF + FOOT;
          expect(apart).toBe(true);
          // Same order on both axes as in the diagram.
          const [a, b] = [flow[p.id]!, flow[q.id]!];
          if (phone) expect(Math.sign(p.base - q.base)).toBe(Math.sign(a.y - b.y));
          else expect(Math.sign(p.cx - q.cx)).toBe(Math.sign(a.x - b.x));
        }
      }
      if (!phone) expect([map.w, map.h]).toEqual([map.viewW, map.viewH]);
      const spot = (id: string) => map.plots.find((p) => p.id === id)!.spot;
      expect(map.roads.map((r) => r.id)).toEqual(world.roads.map((r) => r.id));
      for (const road of world.roads) {
        const { path } = map.roads.find((r) => r.id === road.id)!;
        const [from, to] = [spot(road.from), spot(road.to)];
        expect(Math.hypot(path[0]!.x - from.x, path[0]!.y - from.y)).toBeLessThan(2);
        expect(Math.hypot(path.at(-1)!.x - to.x, path.at(-1)!.y - to.y)).toBeLessThan(2);
      }
      for (const { path } of [...map.roads, ...map.returns]) {
        expect(path.every((p) => p.x >= 0 && p.x < map.w && p.y >= 0 && p.y < map.h)).toBe(true);
      }
    }
  });

  it("tells the run as a log under the workflow's names that only knows the past", () => {
    const events = makeEvents();
    const rec = makeRunRecord("run-demo", null, events);
    const logAt = (seq: number) => {
      const m = modelAt(rec, seq);
      return adventureLog(m, buildWorld(m));
    };
    const log = logAt(events.length);
    expect(log.map((e) => [e.stage, e.tone, e.nodeId])).toEqual([
      ["", "plain", null],
      ["実装", "work", "implement"],
      ["自動検査", "lose", "check"],
      ["自動検査", "lose", "implement"],
      ["承認", "gate", "gate"],
    ]);
    expect(log[2]!.text).toBe("勇者がバグスライムにやられた！（不合格）");
    expect(log[3]!.text).toContain("「実装」へ吹き飛ばされた！");
    expect(new Set(log.map((e) => e.id)).size).toBe(log.length);
    for (let seq = 1; seq <= events.length; seq += 1) {
      const seqs = logAt(seq).map((e) => e.seq);
      expect(seqs.every((s) => s <= seq)).toBe(true);
      expect(seqs).toEqual(seqs.toSorted((a, b) => a - b));
    }
  });
});

/** The shape `fcktory do` builds: a judge that may skip the approval, and a way out at the limit. */
const doGraph = (() => {
  const ai = (id: string, station: string, ports: ReadonlyArray<string>, label = id) => ({
    id,
    kind: "ai",
    label,
    station,
    role: `@${id}`,
    portJsonSchemas: Object.fromEntries(ports.map((p) => [p, {}])),
    retry: { max: 1, on: ["no_submit"] },
  });
  const gate = (id: string, label: string, ports: ReadonlyArray<string>) => ({
    ...ai(id, "control_tower", ports, label),
    kind: "gate",
    role: undefined,
    retry: undefined,
  });
  const nodes = [
    ai("impl", "forge", ["done"], "実装"),
    ai("review_1", "council_room", ["approved", "rejected"]),
    ai("review_2", "council_room", ["approved", "rejected"]),
    ai("judge_verify_1", "council_room", ["checked"]),
    ai("judge", "lab_deep", ["ask", "skip"], "承認要否の判断"),
    gate("human", "完了の承認", ["approve", "pushback"]),
    ai("last_verify_1", "council_room", ["checked"]),
    gate("last", "上限到達の確認", ["approve", "discard"]),
  ];
  const edge = (fromNodeId: string, fromPort: string, toNodeId: string, isBackEdge = false) => ({
    id: `${fromNodeId}.${fromPort}.${toNodeId}`,
    fromNodeId,
    fromPort,
    toNodeId,
    ...(isBackEdge ? { isBackEdge, loopId: "do_loop" } : {}),
  });
  const edges = [
    edge("impl", "done", "review_1"),
    edge("impl", "done", "review_2"),
    ...["review_1", "review_2"].flatMap((id) => [
      edge(id, "approved", "judge_verify_1"),
      edge(id, "rejected", "impl", true),
      edge(id, "rejected", "last_verify_1"),
    ]),
    edge("judge_verify_1", "checked", "judge"),
    edge("judge", "ask", "human"),
    edge("human", "pushback", "impl", true),
    edge("human", "pushback", "last_verify_1"),
    edge("last_verify_1", "checked", "last"),
  ];
  return {
    entryNodeIds: ["impl"],
    nodes: Object.fromEntries(nodes.map((n) => [n.id, n])),
    edges,
    loops: {
      do_loop: {
        id: "do_loop",
        nodeIds: ["impl", "review_1", "review_2", "judge_verify_1", "judge", "human"],
        backEdgeIds: edges.filter((e) => "isBackEdge" in e).map((e) => e.id),
        maxAuto: 1,
      },
    },
    pars: {
      review: {
        id: "review",
        branches: [
          { name: "1", nodeIds: ["review_1"] },
          { name: "2", nodeIds: ["review_2"] },
        ],
      },
    },
  };
})();

type Step = readonly [type: string, nodeId?: string, data?: object, attempt?: number];

const doRun = (steps: ReadonlyArray<Step>) => {
  const cast = Object.fromEntries(
    Object.values(doGraph.nodes).map((n) => [
      n.role,
      { vendor: n.id === "review_2" ? "google" : "openai", model: "m" },
    ]),
  );
  const all: ReadonlyArray<Step> = [
    ["run.created", undefined, { ...makeEvents()[0]!.data, graph: doGraph, cast }],
    ["run.started"],
    ["loop.iteration.started"],
    ...steps,
  ];
  const events = all.map(([type, nodeId, data = {}, attempt], i) => ({
    ...makeEvents()[1]!,
    ...(type === "loop.iteration.started"
      ? { scope: [{ kind: "loop", node: "do_loop", iteration: 1, humanRound: 0 }] }
      : {}),
    id: `d${i}`,
    seq: i + 1,
    gseq: i + 1,
    ts: 1_766_800_000_000 + i * 1000,
    type,
    nodeId,
    data,
    ...(attempt === undefined ? {} : { attempt }),
  })) as unknown as ReadonlyArray<DurableEvent>;
  const rec = makeRunRecord("run-do", null, events);
  const at = (seq: number) => {
    const m = modelAt(rec, seq);
    const world = buildWorld(m);
    return {
      m,
      world,
      party: partyOf(m, world),
      log: adventureLog(m, world),
      beats: beatsOf(m, world, events.slice(seq - 1, seq)),
      stop: (id: string) => world.stops.find((s) => s.id === id)!,
    };
  };
  return { rec, at, end: () => at(events.length), seqOf: (i: number) => i + 4 };
};

const begin = (id: string, attempt = 1): ReadonlyArray<Step> => [
  ["node.queued", id, { station: "forge" }, attempt],
  ["node.started", id, { station: "forge" }],
];
const asked = (id: string, attempt = 1): ReadonlyArray<Step> => [
  ...begin(id, attempt),
  ["actor.spawned", id, { role: `@${id}`, harness: "codex" }],
];
const done = (id: string, port: string): Step => ["node.completed", id, { port }];
const walked = (from: string, port: string, to: string): Step => [
  "edge.traversed",
  undefined,
  { edgeId: `${from}.${port}.${to}`, fromPort: port, toNodeId: to, tokenId: from },
];
const forged = [...asked("impl"), done("impl", "done"), walked("impl", "done", "review_1")];
const approvedByAll = [
  ...forged,
  ...asked("review_1"),
  done("review_1", "approved"),
  walked("review_1", "approved", "judge_verify_1"),
];
const atTheLimit = [
  ...forged,
  ...asked("review_1"),
  ["exec.sealing", "review_1", { port: "rejected", output: { findings: [{ claim: "穴がある" }] } }],
  done("review_1", "rejected"),
  walked("review_1", "rejected", "last_verify_1"),
  ...begin("last_verify_1"),
  done("last_verify_1", "checked"),
  walked("last_verify_1", "checked", "last"),
  ...begin("last"),
  ["gate.opened", "last", { gateId: "g", options: ["approve", "discard"] }],
] as ReadonlyArray<Step>;

describe("the world map tells what really happened", () => {
  it("calls a silent AI that is tried again a retry, and only the last failure a defeat", () => {
    const failed: Step = ["node.failed", "review_1", { failure: "no_submit" }];
    const run = doRun([...forged, ...asked("review_1"), failed, ...asked("review_1", 2), failed]);
    const first = run.at(run.seqOf(forged.length + 3));
    expect(first.log.at(-1)).toMatchObject({
      tone: "rest",
      text: "Codex（指摘の赤鬼）が返答せず消えた… 呼び戻して仕切り直し！（自動リトライ）",
    });
    expect(first.beats[0]!.scenes).toEqual([
      { kind: "say", stop: "review_1", text: "仕切り直し！" },
    ]);
    expect(first.stop("review_1").talk).toBe("鬼が仕切り直し！");
    const last = run.end();
    expect(last.log.at(-1)).toMatchObject({
      tone: "lose",
      text: "Codex（指摘の赤鬼）の審査が途中で止まった…",
    });
    expect(last.beats[0]!.scenes[0]!.text).toBe("失敗…");
  });

  it("lets the hero face the reviewing AI, never the other way round", () => {
    const run = doRun(atTheLimit);
    const start = run.at(run.seqOf(forged.length + 1));
    expect(start.log.at(-1)!.text).toBe("勇者が Codex（指摘の赤鬼）の審査に挑む！");
    const lost = run.at(run.seqOf(forged.length + 4));
    expect(lost.log.at(-1)).toMatchObject({
      tone: "lose",
      text: "Codex（指摘の赤鬼）に弾かれた！（差し戻し）",
      detail: "穴がある",
    });
    const won = doRun(approvedByAll);
    expect(won.end().log.at(-1)!.text).toBe("Codex（指摘の赤鬼）の審査を突破！（承認）");
  });

  it("has a road to the harbor from every end of the run, before anybody walks one", () => {
    const { m, world } = doRun([]).end();
    const ways = world.roads.filter((r) => r.to === HARBOR);
    expect(ways.map((r) => [r.from, r.count])).toEqual([
      ["judge", 0],
      ["human", 0],
      ["last", 0],
    ]);
    for (const phone of [false, true]) {
      const map = layoutWorld(m.g, world, phone, phone ? 780 : 2300, phone ? 720 : 1100, 2);
      const human = map.plots.find((p) => p.id === "human")!;
      const { path } = map.roads.find((r) => r.id === `judge->${HARBOR}`)!;
      // Neither the house of the skipped approval nor its sign is walked over.
      const over = path.filter(
        (p) => Math.abs(p.x - human.cx) < 40 && p.y > human.base - ROOF && p.y < human.base + FOOT,
      );
      expect(over).toEqual([]);
      expect(path.every((p) => p.x >= 0 && p.x < map.w && p.y >= 0 && p.y < map.h)).toBe(true);
    }
  });

  it("walks past the approval when the judge says none is needed", () => {
    const reason = "重大な指摘はありません。試験も通っています。";
    const run = doRun([
      ...approvedByAll,
      ...begin("judge_verify_1"),
      done("judge_verify_1", "checked"),
      walked("judge_verify_1", "checked", "judge"),
      ...asked("judge"),
      ["exec.sealing", "judge", { port: "skip", output: { reason } }],
      done("judge", "skip"),
      ["run.completed"],
    ]);
    const { world, party, beats, log, m } = run.end();
    expect(world.roads.filter((r) => r.to === HARBOR && r.count > 0).map((r) => r.from)).toEqual([
      "judge",
    ]);
    expect(beats).toEqual([
      {
        scenes: [],
        moves: [{ from: "judge", to: HARBOR, road: `judge->${HARBOR}`, back: false }],
      },
    ]);
    expect(party).toEqual([HARBOR]);
    expect(log.at(-2)).toMatchObject({
      text: "Codex の判断：承認不要",
      detail: "重大な指摘はありません",
    });
    expect(portLabel("skip")).toBe("承認不要");
    expect(portLabel("ask")).toBe("人の承認を仰ぐ");
    expect(runStatusSummary(m)).toEqual({ st: "done", text: "完了しました" });
  });

  it("tells why the judge wants a person", () => {
    const run = doRun([
      ...asked("judge"),
      ["exec.sealing", "judge", { port: "ask", output: { reason: "認証に触れます。" } }],
      done("judge", "ask"),
    ]);
    expect(run.end().log.at(-1)).toMatchObject({
      text: "Codex の判断：人の承認が必要",
      detail: "認証に触れます",
    });
  });

  it("does not celebrate a run whose result was thrown away", () => {
    const run = doRun([...atTheLimit, done("last", "discard"), ["run.completed"]]);
    const { m, world, party, beats, log, stop } = run.end();
    expect(party).toEqual(["last"]);
    expect(beats).toEqual([]);
    expect(world.roads.filter((r) => r.to === HARBOR).every((r) => r.count === 0)).toBe(true);
    expect(stop(HARBOR).st).toBe("idle");
    expect(stop("last").st).toBe("discarded");
    expect(log.slice(-2).map((e) => [e.stage, e.tone, e.text])).toEqual([
      ["上限到達の確認", "lose", "OWNER王「今回は見送りじゃ」（破棄）"],
      ["上限到達の確認", "lose", "冒険は打ち切り。結果は破棄された"],
    ]);
    expect(run.at(m.seq - 1).beats[0]!.scenes).toEqual([
      { kind: "say", stop: "last", text: "破棄…" },
    ]);
    expect(runStatusSummary(m)).toEqual({ st: "failed", text: "破棄で終了しました" });
    expect(marksOf(run.rec).at(-1)!.text).toContain("破棄で終了");
  });

  it("ships a result that was approved at the limit", () => {
    const { party, beats } = doRun([
      ...atTheLimit,
      done("last", "approve"),
      ["run.completed"],
    ]).end();
    expect(party).toEqual([HARBOR]);
    expect(beats[0]!.moves.map((x) => x.from)).toEqual(["last"]);
  });

  it("keeps the ogre to reviews that may send back, and passes unasked steps in silence", () => {
    const start = doRun([]).end();
    const foes = start.world.stops.filter((s) => foeOf(s) !== undefined).map((s) => s.id);
    expect(foes).toEqual(["review_1", "review_2"]);
    const passed = [
      ...approvedByAll,
      ...begin("judge_verify_1"),
      done("judge_verify_1", "checked"),
    ];
    const silent = doRun(passed).end();
    expect(silent.beats).toEqual([]);
    expect(silent.log.at(-1)!.stage).toBe("審査 1");
    const spoken = doRun([...asked("judge_verify_1"), done("judge_verify_1", "checked")]);
    expect(spoken.end().beats[0]!.scenes[0]).toMatchObject({ kind: "say", text: "確認済み！" });
    expect(spoken.end().log.at(-1)!.text).toBe("Codex が内容を確かめ終えた（確認済み）");
  });

  it("says that the limit was reached and lets the king ask what to do about it", () => {
    const run = doRun(atTheLimit);
    const turn = run.at(run.seqOf(forged.length + 5));
    expect(turn.log.at(-1)).toMatchObject({
      stage: "審査 1",
      text: "やり直し上限に到達！ 確認ルートへ進む",
    });
    expect(turn.beats).toMatchObject([
      {
        scenes: [{ stop: "review_1", text: "上限到達！" }],
        moves: [{ from: "review_1", to: "last_verify_1", back: false }],
      },
    ]);
    const { log, stop } = run.end();
    expect(log.at(-1)!.text).toBe("OWNER王に報告。上限到達の判断を待っている");
    expect(stop("last").talk).toBe("上限に達したぞ。どう判断する？");
    const usual = doRun([
      ...begin("human"),
      ["gate.opened", "human", { gateId: "h", options: ["approve", "pushback"] }],
    ]).end();
    expect(usual.log.at(-1)!.text).toBe("OWNER王に拝謁。承認を待っている");
    expect(usual.stop("human").talk).toBe("承認を待っておるぞ！");
  });

  it("auto-switches to a new run only when idle at the end of a finished run", () => {
    const finished = doRun([...forged, ["run.completed"]]).rec;
    const running = doRun(forged).rec;
    const base = {
      sawNew: true,
      playing: false,
      atLive: true,
      hasSelection: false,
      pinned: false,
      current: finished,
    };
    expect(shouldAutoSwitchRun(base)).toBe(true);
    expect(shouldAutoSwitchRun({ ...base, atLive: false })).toBe(false);
    expect(shouldAutoSwitchRun({ ...base, hasSelection: true })).toBe(false);
    expect(shouldAutoSwitchRun({ ...base, playing: true })).toBe(false);
    expect(shouldAutoSwitchRun({ ...base, current: undefined })).toBe(false);
    expect(shouldAutoSwitchRun({ ...base, current: running })).toBe(false);
    expect(shouldAutoSwitchRun({ ...base, sawNew: false })).toBe(false);
  });

  it("waits for a specifically requested ?run= instead of falling back to an older run", () => {
    const entry = (runId: string) => ({
      runId,
      title: null,
      status: "completed",
      lastSeq: 10,
      startedAt: 1,
      updatedAt: 2,
      tokens: 0,
      costUsd: 0,
      parentRunId: null,
    });
    const runs = [entry("run-old-2"), entry("run-old-1")];
    expect(pickInitialRun(runs, "run-brand-new")).toBeUndefined();
    expect(pickInitialRun(runs, "run-old-1")?.runId).toBe("run-old-1");
    expect(pickInitialRun(runs, null)?.runId).toBe("run-old-2");
    expect(pickInitialRun(runs, "   ")?.runId).toBe("run-old-2");
  });
});
