import { expect } from "vitest";
import type { DurableEvent, DurableEventType, Seg } from "../../../src/schema/types.ts";
import * as C from "../src/model/core.ts";
import { detailOf, layoutGraph, loopLines, stepOf } from "../src/model/flow.ts";
import {
  buildWorld,
  cursorOf,
  eventsToActOut,
  partyOf,
  type TownCursor,
} from "../src/model/station.ts";
import { adventureLog, beatsOf } from "../src/model/story.ts";
import { layoutWorld } from "../src/views/town/layout.ts";

export type Data<T extends DurableEventType> = Extract<DurableEvent, { type: T }>["data"];

const REVIEW: ReadonlyArray<Seg> = [{ kind: "par", node: "review", branch: "1" }];
export const part = {
  nodeId: "review_1",
  scope: REVIEW,
  why: "quota_exhausted",
  vendor: "openai",
  model: "m",
  resumeAt: 1_766_800_000_000,
} as const;

export const tool = (id: string) => ({
  id,
  kind: "tool",
  label: `検査 ${id}`,
  station: "lab_fast",
  exitCodePortMap: { "0": "pass", "1": "fail" },
});
export const ai = (id: string, station: string, ports: ReadonlyArray<string>) => ({
  id,
  kind: "ai",
  label: id,
  station,
  role: `@${id}`,
  workspace: station === "forge" ? "write_exclusive" : "readonly",
  portJsonSchemas: Object.fromEntries(ports.map((p) => [p, {}])),
});

/** What `fcktory do` builds of an implementing plan, made small. */
export const workGraph = {
  entryNodeIds: ["impl"],
  nodes: {
    impl: ai("impl", "forge", ["done"]),
    review_1: ai("review_1", "council_room", ["approved", "rejected"]),
  },
  edges: [
    { id: "e1", fromNodeId: "impl", fromPort: "done", toNodeId: "review_1" },
    {
      id: "e2",
      fromNodeId: "review_1",
      fromPort: "rejected",
      toNodeId: "impl",
      isBackEdge: true,
      loopId: "do_loop",
    },
  ],
  loops: {
    do_loop: { id: "do_loop", nodeIds: ["impl", "review_1"], backEdgeIds: ["e2"], maxAuto: 3 },
  },
  pars: { review: { id: "review", branches: [{ name: "1", nodeIds: ["review_1"] }] } },
};

/** A plan of checks only: every one runs, whatever the others say, and nothing leads back. */
export const checksGraph = {
  entryNodeIds: ["test_a", "cmd_b"],
  nodes: { test_a: tool("test_a"), cmd_b: tool("cmd_b") },
  edges: [],
  loops: {},
  pars: {
    checks_par: {
      id: "checks_par",
      branches: [
        { name: "s_1", nodeIds: ["test_a"] },
        { name: "s_2", nodeIds: ["cmd_b"] },
      ],
    },
  },
};

export const created = (graph: object): Data<"run.created"> => ({
  graph,
  mode: "live",
  cast: { "@impl": { vendor: "anthropic" }, "@review_1": { vendor: "openai" } },
  policy: {},
  policyDigest: "p",
  env: { baseTreeSha: "a", toolchainDigest: "b", depsDigest: "c" },
});

export type Step = readonly [
  type: string,
  nodeId?: string,
  data?: object,
  scope?: ReadonlyArray<Seg>,
];

export const recordOf = (steps: ReadonlyArray<Step>): C.RunRecord =>
  C.makeRunRecord(
    "run-x",
    null,
    steps.map(([type, nodeId, data = {}, scope = []], i) => ({
      v: 1,
      runId: "run-x",
      seq: i + 1,
      gseq: i + 1,
      id: `e${i}`,
      ts: 1_766_800_000_000 + i * 1000,
      type,
      scope,
      nodeId,
      data,
    })) as unknown as ReadonlyArray<DurableEvent>,
  );

export const begun = (graph: object, ...steps: ReadonlyArray<Step>): C.RunRecord =>
  recordOf([["run.created", undefined, created(graph)], ["run.started"], ...steps]);

export const running = (id: string, scope?: ReadonlyArray<Seg>): ReadonlyArray<Step> => [
  ["node.queued", id, {}, scope],
  ["node.started", id, {}, scope],
  ["actor.spawned", id, { role: `@${id}`, harness: "claude" }, scope],
];
export const checked = (
  id: string,
  port: string,
  scope?: ReadonlyArray<Seg>,
): ReadonlyArray<Step> => [...running(id, scope), ["node.completed", id, { port }, scope]];

/** Everything the three views ask of the models, at one moment. */
export const seen = (
  rec: C.RunRecord,
  seq = rec.events.length,
  cursor: TownCursor | null = null,
) => {
  const m = C.modelAt(rec, seq);
  const world = buildWorld(m);
  const step = eventsToActOut(cursor, m);
  return {
    m,
    world,
    summary: C.runStatusSummary(m),
    party: partyOf(m, world),
    log: adventureLog(m, world),
    beats: step === null ? [] : beatsOf(m, world, step),
    steps: Object.keys(m.g.nodes).map((id) => ({ ...stepOf(m, id), ...detailOf(m, id) })),
    loops: Object.keys(m.g.loops).map((id) => loopLines(m, id)),
    flow: [true, false].map((phone) => layoutGraph(m.g, phone)),
    maps: [true, false].map((phone) => layoutWorld(m.g, world, phone, 1200, 900, 2)),
    marks: C.marksOf(rec),
    stops: C.stopsOf(rec),
  };
};

/** Plays the record from its first event to its last, as the seek bar does. */
export const playThrough = (rec: C.RunRecord) => {
  let cursor: TownCursor | null = null;
  for (let seq = 1; seq <= rec.events.length; seq += 1) {
    const now = seen(rec, seq, cursor);
    expect(now.m.s.asOfSeq).toBe(seq);
    expect(now.party.length).toBeGreaterThan(0);
    cursor = cursorOf(now.m);
  }
  return seen(rec);
};
