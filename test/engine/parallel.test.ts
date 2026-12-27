import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { decide, type Decision } from "../../src/engine/decide.ts";
import { planOf } from "../../src/engine/plan.ts";
import { foldEvents } from "../../src/engine/trail.ts";
import { compileGraph, loop, map, on, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import { doctor } from "../../src/ir/doctor.ts";
import type { Flow, StepDef } from "../../src/ir/types.ts";
import type { Seg } from "../../src/schema/types.ts";
import { append, readRunEvents } from "../../src/store/events.ts";
import { openExecution, seal } from "../../src/store/executions.ts";
import { created } from "../support/created.ts";
import { crashed, type Draft, ENV, log, movesOf, ran, tool } from "../support/hand-log.ts";
import { withStore } from "../support/harness.ts";
import { HISTORY_CAST } from "../support/histories.ts";
import { customAi, STRICT_OBJ as S } from "../support/sim-plans.ts";

/*
 * M4-1b-1: what decide asks for while several parts run at once (docs/design/m4-parallel.md;
 * docs/design/m2-w0c-engine.md §3-5 rule 5, D6, D7), and the manuscripts doctor refuses
 * because their ship would hang on the order (M4-1a-F1).
 */

const ai = (
  id: string,
  workspace: "readonly" | "isolated_write" | "write_exclusive" = "readonly",
) => step({ ...customAi(id, "@codex_dev"), workspace, portJsonSchemas: { done: S } } as StepDef);
const check = (id: string, checkId = "c") =>
  step({
    ...(tool(id, checkId) as Extract<StepDef, { kind: "tool" }>),
    exitCodePortMap: { "0": "pass", "1": "fail" },
  });
const gate = step({
  kind: "gate",
  id: "g",
  label: "g",
  station: "control_tower",
  portJsonSchemas: { approve: S },
});
const shipDef = {
  kind: "ship",
  id: "s",
  label: "s",
  station: "shipping_dock",
  action: "create_pr",
  capabilities: ["github_ship"],
  requiredChecks: ["c"],
  portJsonSchemas: { shipped: S, conflict: S, blocked: S },
} as const;
const ship = step(shipDef as StepDef);

const P = (branch: string): Seg => ({ kind: "par", node: "P", branch });
const SH: Seg = { kind: "par", node: "P", branch: "sh", shadow: true };

/** An AI under way, with its actor. */
const live = (nodeId: string, scope: ReadonlyArray<Seg>): ReadonlyArray<Draft> => {
  const at = { scope, nodeId, execId: `x-${nodeId}`, attempt: 1 };
  return [
    { type: "node.queued", ...at },
    { type: "node.started", ...at },
    {
      type: "actor.spawned",
      ...at,
      actorId: `actor-x-${nodeId}`,
      data: { role: "@codex_dev", harness: "codex" },
    } as Draft,
  ];
};
const sealing = (nodeId: string, scope: ReadonlyArray<Seg>): Draft => ({
  type: "exec.sealing",
  scope,
  nodeId,
  execId: `x-${nodeId}`,
  data: { port: "done", output: {} },
});

/** A move in short: what it starts, resumes or writes. */
const brief = (d: Decision): string =>
  d._tag === "Emit"
    ? d.drafts
        .map((x) =>
          x.type === "node.failed"
            ? `${x.nodeId}!${x.data.failure}`
            : x.nodeId === undefined
              ? x.type
              : `${x.type}:${x.nodeId}`,
        )
        .join(" ")
    : "at" in d
      ? `${d._tag}:${d.at.nodeId}`
      : d._tag;
const briefs = async (flow: Flow, drafts: ReadonlyArray<Draft>) =>
  (await movesOf(flow, drafts)).moves.map(brief);

const JOINED = (nodeId = "P", scope: ReadonlyArray<Seg> = []): Draft => ({
  type: "join.resolved",
  scope,
  nodeId,
  data: { port: "x" },
});
const cancelled = (nodeId: string, scope: ReadonlyArray<Seg>): Draft => ({
  type: "node.failed",
  scope,
  nodeId,
  execId: `x-${nodeId}`,
  data: { failure: "cancelled" },
});

describe("a decided join ends what still runs in it (§3-5 rule 5)", () => {
  const any = par({ a: check("pa", "a"), b: ai("pb"), c: ai("pc") }, { id: "P", join: "any" });

  it("cancels every running branch before join.resolved, in one append, and starts none", async () => {
    const drafts = [...live("pb", [P("b")]), ...ran("pa", [P("a")], "pass")];
    const { moves } = await movesOf(any, drafts);
    expect(moves).toEqual([
      {
        _tag: "Emit",
        drafts: [
          {
            type: "node.failed",
            scope: [P("b")],
            nodeId: "pb",
            execId: "x-pb",
            data: { failure: "cancelled" },
          },
          {
            type: "actor.finished",
            scope: [P("b")],
            nodeId: "pb",
            execId: "x-pb",
            actorId: "actor-x-pb",
            data: {},
          },
          { type: "join.resolved", scope: [], nodeId: "P", data: { port: "any" } },
        ],
      },
    ]);
  });

  it("closes no actor for an AI cancelled before its actor was recorded", async () => {
    const claimed = live("pb", [P("b")]).filter((d) => d.type !== "actor.spawned");
    expect(await briefs(any, [...claimed, ...ran("pa", [P("a")], "pass")])).toEqual([
      "pb!cancelled join.resolved:P",
    ]);
  });

  it("goes on to a node named like the loop before it", async () => {
    const L = { id: "n", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 };
    const flow = seq(loop(L, check("in"), { repeatOn: ["fail"] }), ai("n"));
    const round: Seg = { kind: "loop", node: "n", iteration: 1, humanRound: 0 };
    const drafts: ReadonlyArray<Draft> = [
      { type: "loop.iteration.started", scope: [round], data: {} },
      ...ran("in", [round], "pass"),
    ];
    expect(await briefs(flow, drafts)).toEqual(["edge.traversed"]);
  });

  it("does not look twice as often for each par around another", async () => {
    const looksAt = async (depth: number) => {
      let flow: Flow = ai("x");
      for (let i = 0; i < depth; i += 1) flow = par({ a: flow, b: ai(`b${i}`) }, { join: "all" });
      const plan = planOf(await Effect.runPromise(compileGraph(flow)), "p", ENV)!;
      let looks = 0;
      const regions = new Map(plan.index.regions);
      const get = regions.get.bind(regions);
      regions.get = (key) => {
        looks += 1;
        return get(key);
      };
      decide({ ...plan, index: { ...plan.index, regions } }, foldEvents("r", log([])));
      return looks;
    };
    // As the cube of the depth it would be 8 times; doubling at each par, 16 times or more.
    expect((await looksAt(8)) / (await looksAt(4))).toBeLessThan(8);
  });

  it("cancels a running check, which has no execution and no actor", async () => {
    const flow = par({ a: check("pa", "a"), b: check("pb", "b") }, { id: "P", join: "any" });
    expect(
      await briefs(flow, [
        { type: "node.queued", scope: [P("b")], nodeId: "pb" },
        { type: "node.started", scope: [P("b")], nodeId: "pb" },
        ...ran("pa", [P("a")], "pass"),
      ]),
    ).toEqual(["pb!cancelled join.resolved:P"]);
  });

  it("cancels on a lost all-join and a met or lost quorum too, but leaves the rest of the run", async () => {
    const branches = { a: ai("pa"), b: ai("pb"), c: ai("pc") };
    const all = par(branches, { id: "P", join: "all" });
    const two = par(branches, { id: "P", join: "quorum", quorum: 2 });
    const c = live("pc", [P("c")]);
    const end = "pc!cancelled actor.finished:pc join.resolved:P";
    expect(await briefs(all, [...c, ...crashed("pa", [P("a")])])).toEqual([end]);
    expect(
      await briefs(two, [...c, ...ran("pa", [P("a")], "done"), ...ran("pb", [P("b")], "done")]),
    ).toEqual([end]);
    expect(
      await briefs(two, [...c, ...crashed("pa", [P("a")]), ...crashed("pb", [P("b")])]),
    ).toEqual([end]);
    const beside = par({ x: all, y: ai("y") }, { id: "O", join: "allSettled" });
    const O = (branch: string): Seg => ({ kind: "par", node: "O", branch });
    expect(
      await briefs(beside, [
        ...live("y", [O("y")]),
        ...live("pc", [O("x"), P("c")]),
        ...crashed("pa", [O("x"), P("a")]),
      ]),
    ).toEqual([end, "Resume:y"]);
  });

  it("offers nothing more of a branch between two steps, and does not cancel what ended", async () => {
    const flow = par({ a: ai("pa"), b: seq(ai("pb"), ai("pb2")) }, { id: "P", join: "any" });
    expect(
      await briefs(flow, [...ran("pb", [P("b")], "done"), ...ran("pa", [P("a")], "done")]),
    ).toEqual(["join.resolved:P"]);
  });

  it("waits for a submission being sealed, which the store keeps, and starts nothing meanwhile", async () => {
    const drafts = [
      ...live("pb", [P("b")]),
      sealing("pb", [P("b")]),
      ...ran("pa", [P("a")], "pass"),
    ];
    expect((await movesOf(any, drafts)).moves).toEqual([
      { _tag: "Resume", at: { scope: [P("b")], nodeId: "pb" }, execId: "x-pb", phase: "aiSealing" },
    ]);
  });

  it("waits for a sealed submission whose completion is not written yet too", async () => {
    const at = { scope: [P("b")], nodeId: "pb", execId: "x-pb" };
    const drafts: ReadonlyArray<Draft> = [
      ...live("pb", at.scope),
      sealing("pb", at.scope),
      { type: "exec.sealed", ...at, data: { treeSha: "t" } },
      ...ran("pa", [P("a")], "pass"),
    ];
    expect(await briefs(any, drafts)).toEqual(["Resume:pb"]);
  });

  it("does not count a cancelled branch: the failure that decided the join stays its end", async () => {
    const flow = par({ z: check("z", "a"), b: ai("a") }, { id: "P", join: "all" });
    const { moves } = await movesOf(flow, [
      ...live("a", [P("b")]),
      ...ran("z", [P("z")], "fail"),
      cancelled("a", [P("b")]),
      JOINED(),
    ]);
    expect(moves).toMatchObject([
      { drafts: [{ type: "run.failed", data: { failure: "refusal", cause: { nodeId: "z" } } }] },
    ]);
  });

  it("never reads a join with only cancelled failures as a pass", async () => {
    const flow = par({ a: ai("pa"), b: ai("pb") }, { id: "P", join: "all" });
    const { moves } = await movesOf(flow, [
      ...live("pb", [P("b")]),
      ...ran("pa", [P("a")], "done"),
      cancelled("pb", [P("b")]),
      JOINED(),
    ]);
    expect(moves).toMatchObject([
      { drafts: [{ type: "run.failed", data: { failure: "cancelled" } }] },
    ]);
  });

  it("goes on past the join by the winner alone", async () => {
    const flow = seq(any, ai("next"));
    expect(
      await briefs(flow, [
        ...live("pb", [P("b")]),
        ...ran("pa", [P("a")], "pass"),
        cancelled("pb", [P("b")]),
        JOINED(),
      ]),
    ).toEqual(["edge.traversed"]);
  });
});

describe("the store and a cancel (rules (ii), (iii), (v))", () => {
  const flow = par({ a: ai("pa"), b: ai("pb"), sh: shadow(ai("w")) }, { id: "P", join: "any" });
  /** Starts every part as the driver does, and submits `sealed`. */
  const begin = (sealed: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const ir = yield* Effect.orDie(compileGraph(flow));
      const plan = planOf(ir, "p", ENV)!;
      yield* append("r", [created(), { type: "run.started", scope: [], data: {} }]);
      const state = Effect.map(readRunEvents("r", 0), (events) => foldEvents("r", events));
      const starts = decide(plan, yield* state).flatMap((d) => (d._tag === "StartAi" ? [d] : []));
      const execs = Object.fromEntries(starts.map((d) => [d.at.nodeId, d.execId]));
      for (const { at, execId, attempt } of starts) {
        const data = { station: "forge" } as const;
        yield* append("r", [
          { type: "node.queued", ...at, execId, attempt, data },
          { type: "node.started", ...at, execId, attempt, data },
        ]);
        yield* openExecution({
          ...at,
          execId,
          runId: "r",
          ports: { done: S },
          maxSchemaFailures: 2,
          expiresAt: 1000,
        });
      }
      for (const id of sealed) yield* seal(execs[id]!, "done", {});
      const settle = (id: string) => {
        const { scope, nodeId } = starts.find((d) => d.at.nodeId === id)!.at;
        const at = { scope, nodeId, execId: execs[id]! };
        return append("r", [
          { type: "exec.sealed", ...at, data: { treeSha: "base" } },
          { type: "node.completed", ...at, data: { port: "done" } },
        ]);
      };
      /** Carries out decide's Emits until it has none. */
      const emitAll = Effect.gen(function* () {
        for (;;) {
          const emits = decide(plan, yield* state).filter((d) => d._tag === "Emit");
          if (emits.length === 0) return yield* state;
          for (const d of emits) yield* append("r", d.drafts);
        }
      });
      return { execs, settle, emitAll };
    });

  it("takes decide's cancels, and nothing a cancelled part submits after them", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        const { execs, settle, emitAll } = yield* begin(["pa"]);
        yield* settle("pa");
        const { run } = yield* emitAll;
        const late = [yield* seal(execs.pb!, "done", {}), yield* seal(execs.w!, "done", {})];
        const failures = Object.values(run.nodes).map((n) => [n.nodeId, n.failure]);
        return { status: run.status, late, failures };
      }),
    );
    expect(out).toEqual({
      status: "completed",
      late: [
        { accepted: false, reason: "not_running" },
        { accepted: false, reason: "not_running" },
      ],
      failures: [
        ["pa", null],
        ["pb", "cancelled"],
        ["w", "cancelled"],
      ],
    });
  });

  it("a submission that came in before the cancel is sealed first, and then the join is in", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        const { settle, emitAll } = yield* begin(["pa", "pb"]);
        yield* settle("pa");
        const held = yield* emitAll;
        yield* settle("pb");
        const { run } = yield* emitAll;
        return [held.trail.joined, run.status, run.nodes].map((x) =>
          typeof x === "string" ? x : Object.keys(x).length,
        );
      }),
    );
    expect(out).toEqual([0, "completed", 3]);
  });
});

describe("shadows beside a decided join (D6)", () => {
  const last = par({ a: ai("pa"), sh: shadow(seq(ai("w"), ai("w2"))) }, { id: "P", join: "all" });
  const done = ran("pa", [P("a")], "done");

  it("a shadow does not hold the join back, and the join does not end it", async () => {
    expect(await briefs(last, [...live("w", [SH]), ...done])).toEqual([
      "Resume:w",
      "join.resolved:P",
    ]);
  });

  it("offers every shadow of a concurrent par beside the join, but one of a serial par", async () => {
    const two = (more: object) =>
      par(
        { a: ai("pa"), s1: shadow(ai("w1")), s2: shadow(ai("w2")) },
        { id: "P", join: "all", ...more },
      );
    expect(await briefs(two({}), done)).toEqual(["StartAi:w1", "StartAi:w2", "join.resolved:P"]);
    expect(await briefs(two({ maxConcurrent: 1 }), done)).toEqual([
      "StartAi:w1",
      "join.resolved:P",
    ]);
  });

  it("the main line's end ends the shadows still running, in the same append", async () => {
    expect(await briefs(last, [...live("w", [SH]), ...done, JOINED()])).toEqual([
      "w!cancelled actor.finished:w run.completed",
    ]);
    expect(await briefs(last, [...live("w", [SH]), ...crashed("pa", [P("a")]), JOINED()])).toEqual([
      "w!cancelled actor.finished:w run.failed",
    ]);
  });

  it("the main line's end starts no more of a shadow", async () => {
    expect(await briefs(last, [...ran("w", [SH], "done"), ...done, JOINED()])).toEqual([
      "run.completed",
    ]);
  });

  it("the run's end waits for a shadow's submission being sealed", async () => {
    expect(await briefs(last, [...live("w", [SH]), sealing("w", [SH]), ...done, JOINED()])).toEqual(
      ["Resume:w"],
    );
  });

  it("with more to come, what follows the par waits for the shadow", async () => {
    const flow = seq(last, gate);
    expect(await briefs(flow, [...live("w", [SH]), ...done, JOINED()])).toEqual(["Resume:w"]);
  });
});

describe("shadows inside a branch of a par (audit C)", () => {
  const PA = P("a");
  const I = (branch: string, isShadow = false): Seg => ({
    kind: "par",
    node: "I",
    branch,
    ...(isShadow ? { shadow: true } : {}),
  });
  const inner = par({ x: ai("x"), sh: shadow(seq(ai("y"), ai("y2"))) }, { id: "I", join: "all" });
  const outer = (join: "any" | "all") =>
    par({ a: inner, b: seq(ai("b1"), ai("b2")) }, { id: "P", join });
  const aDone = [
    ...live("y", [PA, I("sh", true)]),
    ...ran("x", [PA, I("x")], "done"),
    JOINED("I", [PA]),
  ];

  it("a won any-join starts no more of the losing branch while they run", async () => {
    expect(await briefs(outer("any"), [...aDone, ...ran("b1", [P("b")], "done")])).toEqual([
      "Resume:y",
      "join.resolved:P",
    ]);
    expect(await briefs(outer("any"), [...aDone, ...live("b1", [P("b")])])).toEqual([
      "Resume:y",
      "b1!cancelled actor.finished:b1 join.resolved:P",
    ]);
  });

  it("so it is with a shadow last in the winning branch", async () => {
    const flow = par(
      { a: seq(ai("x"), shadow(ai("y"))), b: seq(ai("b1"), ai("b2")) },
      { id: "P", join: "any" },
    );
    const { ir } = await movesOf(flow, []);
    const [hung] = Object.values(ir.pars).filter((p) => p.id !== "P");
    const at: Seg = { kind: "par", node: hung!.id, branch: hung!.branches[0]!.name, shadow: true };
    const edge = ir.edges.find((e) => e.toNodeId === "y")!;
    const taken = {
      type: "edge.traversed",
      scope: [PA],
      data: { edgeId: edge.id, fromPort: "done", toNodeId: "y", isBackEdge: false },
    } as Draft;
    const drafts = [
      ...ran("x", [PA], "done"),
      taken,
      ...live("y", [PA, at]),
      ...ran("b1", [P("b")], "done"),
    ];
    expect(await briefs(flow, drafts)).toEqual(["Resume:y", "join.resolved:P"]);
    // A shadow last in a line runs to its end, joined or not.
    expect(await briefs(flow, [...drafts, JOINED()])).toEqual(["Resume:y"]);
  });

  it("the join leaves them running, what follows waits, and the main line's end ends them", async () => {
    const joined = [...aDone, ...ran("b1", [P("b")], "done"), JOINED()];
    expect(await briefs(seq(outer("any"), gate), joined)).toEqual(["Resume:y"]);
    expect(await briefs(outer("any"), joined)).toEqual([
      "y!cancelled actor.finished:y run.completed",
    ]);
  });

  it("the shadow of a branch that still ran is cancelled with it", async () => {
    const flow = par(
      { a: par({ x: ai("x"), sh: shadow(ai("y")) }, { id: "I", join: "all" }), b: ai("b1") },
      { id: "P", join: "any" },
    );
    const drafts = [
      ...live("y", [PA, I("sh", true)]),
      ...live("x", [PA, I("x")]),
      ...ran("b1", [P("b")], "done"),
    ];
    expect(await briefs(flow, drafts)).toEqual([
      "y!cancelled actor.finished:y x!cancelled actor.finished:x join.resolved:P",
    ]);
  });

  const item = (key: string): ReadonlyArray<Seg> => [PA, { kind: "map", node: "m", key }];
  const each = (flow: Flow) =>
    map({ sourceId: "files" }, flow, { id: "m", keySelectorId: "path", maxItems: 4 });
  /** A map of two items in branch a: x is done in the first, with the way on to y taken. */
  const mapped = async (flow: Flow) => {
    const { ir } = await movesOf(flow, []);
    const edge = ir.edges.find((e) => e.toNodeId === "y")!;
    return [
      { type: "map.expanded", scope: [PA], nodeId: "m", data: { keys: ["k1", "k2"] } } as Draft,
      ...ran("x", item("k1"), "done"),
      {
        type: "edge.traversed",
        scope: item("k1"),
        data: { edgeId: edge.id, fromPort: "done", toNodeId: "y", isBackEdge: false },
      } as Draft,
      ...live("x", item("k2")),
    ];
  };

  it("starts no shadow of a branch the join cut off (audit G)", async () => {
    const cut = par(
      { a: each(seq(ai("x"), shadow(ai("y")))), b: ai("b1") },
      { id: "P", join: "any" },
    );
    for (const flow of [seq(cut, ai("next")), cut]) {
      const drafts = [...(await mapped(flow)), ...ran("b1", [P("b")], "done")];
      expect(await briefs(flow, drafts)).toEqual(["x!cancelled actor.finished:x join.resolved:P"]);
      const after = [...drafts, cancelled("x", item("k2")), JOINED()];
      expect(await briefs(flow, after)).toEqual([
        flow === cut ? "run.completed" : "edge.traversed",
      ]);
    }
  });

  it("still runs the last shadow of a branch in which only an inner join cut a part off", async () => {
    const line = seq(par({ x: ai("x"), z: ai("z") }, { id: "I", join: "any" }), shadow(ai("y")));
    const keys = {
      type: "map.expanded",
      scope: [PA],
      nodeId: "m",
      data: { keys: ["k1"] },
    } as Draft;
    // Right in the branch, and in an item of a map there.
    for (const [a, at, first] of [
      [line, [PA], []],
      [each(line), item("k1"), [keys]],
    ] as const) {
      const flow = par({ a, b: ai("b1") }, { id: "P", join: "any" });
      const { ir } = await movesOf(flow, []);
      const edge = ir.edges.find((e) => e.toNodeId === "y" && e.fromNodeId === "x")!;
      const drafts: ReadonlyArray<Draft> = [
        ...first,
        ...live("z", [...at, I("z")]),
        ...ran("x", [...at, I("x")], "done"),
        cancelled("z", [...at, I("z")]),
        JOINED("I", at),
        {
          type: "edge.traversed",
          scope: at,
          data: { edgeId: edge.id, fromPort: "done", toNodeId: "y", isBackEdge: false },
        } as Draft,
        ...live("b1", [P("b")]),
      ];
      expect(await briefs(flow, drafts)).toEqual([
        "StartAi:y",
        "b1!cancelled actor.finished:b1 join.resolved:P",
      ]);
      expect(await briefs(flow, [...drafts, cancelled("b1", [P("b")]), JOINED()])).toEqual([
        "StartAi:y",
      ]);
    }
  });

  it("goes on with the other branch while the join is open", async () => {
    expect(await briefs(outer("all"), [...aDone, ...ran("b1", [P("b")], "done")])).toEqual([
      "Resume:y",
      "edge.traversed",
    ]);
  });
});

describe("the Gate's barrier (D7)", () => {
  // doctor refuses a Gate beside other parts; decide holds the barrier by itself all the same.
  const flow = par({ g: gate, b: ai("pb") }, { id: "P", join: "all" });

  it("opens no Gate while another part can start or runs", async () => {
    expect(await briefs(flow, [])).toEqual(["StartAi:pb"]);
    expect(await briefs(flow, live("pb", [P("b")]))).toEqual(["Resume:pb"]);
    expect(await briefs(flow, ran("pb", [P("b")], "done"))).toEqual(["OpenGate:g"]);
  });

  it("goes on opening a claimed Gate only once nothing else runs, and one Gate at a time", async () => {
    const claimed: ReadonlyArray<Draft> = [
      { type: "node.queued", scope: [P("g")], nodeId: "g" },
      { type: "node.started", scope: [P("g")], nodeId: "g" },
    ];
    expect(await briefs(flow, [...claimed, ...live("pb", [P("b")])])).toEqual(["Resume:pb"]);
    const g2 = step({
      kind: "gate",
      id: "g2",
      label: "g2",
      station: "control_tower",
      portJsonSchemas: { approve: S },
    });
    const two = par({ b: g2, g: gate }, { id: "P", join: "all" });
    expect(await briefs(two, [])).toEqual(["OpenGate:g2"]);
    expect(await briefs(two, claimed)).toEqual(["Resume:g"]);
  });
});

describe("execIds of one list (§4-1 rule (i))", () => {
  it("gives each AI of a list an id of its own, however many of them are claimed", async () => {
    const flow = map({ sourceId: "files" }, ai("x"), {
      id: "m",
      keySelectorId: "path",
      maxItems: 4,
    });
    const { moves } = await movesOf(flow, [
      { type: "map.expanded", scope: [], nodeId: "m", data: { keys: ["a", "b"] } },
    ]);
    const ids = moves.map((d) => (d._tag === "StartAi" ? d.execId : d._tag));
    expect(ids).toEqual(["r:x1:x", "r:x1.2:x"]);
    // The second alone was claimed: the first gets an id no list has given out.
    const later = await movesOf(flow, [
      { type: "map.expanded", scope: [], nodeId: "m", data: { keys: ["a", "b"] } },
      ...["node.queued", "node.started"].map(
        (type) =>
          ({
            type,
            scope: [{ kind: "map", node: "m", key: "b" }],
            nodeId: "x",
            execId: ids[1],
          }) as Draft,
      ),
    ]);
    expect(later.moves[0]).toMatchObject({ _tag: "StartAi", execId: "r:x2:x" });
  });
});

describe("M4-1a-F1: a ship whose proof hangs on the order", () => {
  const judge = async (flow: Flow) => {
    const ir = await Effect.runPromise(compileGraph(flow));
    return doctor(ir, HISTORY_CAST, { visibility: "private" }).map((d) => [
      d.code,
      d.nodeId,
      d.checkId,
    ]);
  };
  const review = (id: string) =>
    step({ ...customAi(id, "@rev"), station: "council_room", workspace: "readonly" } as StepDef);
  const REFUSED = [["ORDER_DEPENDENT_CHECK", "s", "c"]];
  const w = (id: string) => ai(id, "write_exclusive");
  const race = par({ a: check("ca"), b: ai("r") }, { join: "any" });
  const M = { id: "m", keySelectorId: "path", maxItems: 4 };
  const inner = par({ a: check("ca"), b: check("d", "d") }, { join: "all" });

  it("refuses the ledger's two examples, whatever holds the inner all-join", async () => {
    expect(await judge(seq(w("w"), check("c0"), w("w2"), race, gate, ship))).toEqual(REFUSED);
    for (const join of ["allSettled", "any"] as const) {
      for (const serial of [{}, { maxConcurrent: 1 }]) {
        const held = par({ x: inner, y: ai("y") }, { join, ...serial });
        expect(await judge(seq(w("w"), check("c0"), w("w2"), held, gate, ship))).toEqual(REFUSED);
      }
    }
  });

  it("refuses it when only a later loop round reaches the ship so", async () => {
    const body = seq(race, gate, ship, w("w2"), check("d", "d"));
    const flow = loop(
      { id: "L", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 },
      body,
      { repeatOn: ["fail"] },
    );
    expect(await judge(seq(w("w"), check("c0"), flow))).toEqual(REFUSED);
  });

  it("refuses a second run of the check that may be left out, or that a write makes old", async () => {
    const some = map({ sourceId: "files" }, check("c1"), M);
    const settled = par({ a: check("c1"), b: ai("y") }, { join: "allSettled" });
    const unopposed = par(
      { a: seq(check("c1"), review("r1")), b: review("r2") },
      { join: "unopposed" },
    );
    const beside = par({ a: check("c1"), b: w("w3") }, { join: "all" });
    const failing = on(check("c1"), { fail: ai("fix") });
    for (const again of [some, settled, unopposed, beside, failing, seq(check("c1"), w("w3"))]) {
      const flow = seq(w("w"), check("c0"), w("w2"), race, again, ai("mid"), gate, ship);
      expect(await judge(flow)).toEqual(REFUSED);
    }
  });

  it("lets the check through when it surely runs on the last tree outside the race", async () => {
    const recheck = [
      check("c1"),
      par({ a: check("c1"), b: ai("y") }, { join: "all" }),
      par({ a: seq(w("w3"), check("c1")), b: ai("y") }, { join: "all" }),
      par({ a: check("c1"), sh: shadow(ai("y")) }, { join: "all" }),
    ];
    for (const again of recheck) {
      expect(
        await judge(seq(w("w"), check("c0"), w("w2"), race, again, ai("mid"), gate, ship)),
      ).toEqual([]);
    }
    // Through nested joins that need all, and past an isolated write in an inner place.
    const y = (n: number) => ai(`y${n}`);
    const nested = [
      par({ a: par({ a: check("c1"), b: y(1) }, { join: "all" }), b: y(2) }, { join: "all" }),
      par(
        { b: y(2), a: seq(y(3), par({ b: y(1), a: check("c1") }, { join: "all" })) },
        { join: "all" },
      ),
      par(
        {
          a: seq(map({ sourceId: "files" }, ai("i", "isolated_write"), M), check("c1")),
          b: y(2),
        },
        { join: "all" },
      ),
      par(
        {
          a: seq(par({ i: ai("i", "isolated_write"), y: y(1) }, { join: "all" }), check("c1")),
          b: y(2),
        },
        { join: "all" },
      ),
    ];
    for (const again of nested) {
      const flow = seq(w("w"), check("c0"), w("w2"), race, again, ai("mid"), gate, ship);
      expect(await judge(flow)).toEqual([]);
    }
    // Checked on the last tree before the race.
    expect(await judge(seq(w("w"), check("c0"), race, gate, ship))).toEqual([]);
  });

  const iso = (id = "iso") => ai(id, "isolated_write");
  const serially = { maxConcurrent: 1 };

  it("refuses a second run that may check an isolated tree, not the main line's (audit A, B1)", async () => {
    const first = seq(w("w"), check("c0"), w("w2"), race);
    const again = [
      seq(iso(), check("c1")),
      seq(iso(), ai("mid"), check("c1")),
      par({ a: seq(iso(), check("c1")), b: ai("y") }, { join: "all" }),
      seq(iso(), par({ a: check("c1"), b: ai("y") }, { join: "all" })),
    ];
    for (const x of again) expect(await judge(seq(first, x, gate, ship))).toEqual(REFUSED);
  });

  it("lets it through when the isolated tree is out of the check's sight", async () => {
    const first = seq(w("w"), check("c0"), w("w2"), race);
    const again = [
      seq(check("c1"), iso()),
      seq(iso(), w("w3"), check("c1")),
      seq(par({ a: iso(), b: ai("y") }, { join: "any" }), check("c1")),
      seq(par({ a: seq(iso(), check("d1", "d")), b: iso("i2") }, { join: "all" }), check("c1")),
      seq(map({ sourceId: "files" }, iso(), M), check("c1")),
      par({ a: check("c1"), b: iso() }, { join: "all" }),
    ];
    for (const x of again) expect(await judge(seq(first, x, gate, ship))).toEqual([]);
  });

  it("refuses a pass a branch beside a write carries out of any join (audit B)", async () => {
    for (const serial of [{}, serially]) {
      const held = par(
        { a: seq(w("w3"), race, check("d", "d"), check("c2")), b: ai("y") },
        { join: "allSettled", ...serial },
      );
      expect(await judge(seq(w("w"), check("c0"), held, gate, ship))).toEqual(REFUSED);
      expect(await judge(seq(w("w"), check("c0"), held, check("c1"), gate, ship))).toEqual([]);
    }
  });

  it("refuses a pass that another item or branch makes old, though no edge leads from there", async () => {
    const may = (id: string) =>
      step({
        ...customAi(id, "@codex_dev"),
        workspace: "readonly",
        portJsonSchemas: { done: S, reject: S },
      } as StepDef);
    // One item or branch writes and races, another is rejected: out by that one's edge.
    const item = seq(may("m1"), on(may("m2"), { reject: w("w3") }), race);
    const branches = { a: seq(w("w3"), race), b: may("m1") };
    for (const held of [
      map({ sourceId: "files" }, item, { ...M, ...serially }),
      par(branches, { join: "all" }),
      par(branches, { join: "all", ...serially }),
    ]) {
      const flow = (last: Flow) =>
        seq(w("w"), check("c0"), on(held, { reject: seq(ai("fix"), last, gate, ship) }));
      expect(await judge(flow(ai("mid")))).toEqual(REFUSED);
      expect(await judge(flow(check("c1")))).toEqual([]);
    }
  });

  it("moves an isolated write into a branch where nothing else lets the check through (audit H)", async () => {
    const held = (b: Flow) => par({ a: seq(ai("q"), w("w3"), race), b }, { join: "allSettled" });
    const end = seq(check("c1"), gate, ship);
    expect(await judge(seq(w("w"), iso(), held(ai("y")), end))).toEqual(REFUSED);
    expect(await judge(seq(w("w"), held(seq(iso(), ai("y"))), end))).toEqual([]);
    const alone = par({ i: iso(), y: ai("y0") }, { join: "all" });
    expect(await judge(seq(w("w"), alone, held(ai("y")), end))).toEqual([]);
  });

  it("does not take a check named like a place in the manuscript for one that passed", async () => {
    const names = ["root", ["par", "Q", "a"], ["par", "Q", "b"], ["map", "m"]];
    const found: unknown[] = [];
    for (const name of names.map((n) => JSON.stringify(n))) {
      const raced = par({ a: check("ca", name), b: ai("r") }, { id: "Q", join: "any" });
      const mapping = map({ sourceId: "files" }, ai("i"), M);
      const need = step({ ...shipDef, requiredChecks: [name] } as StepDef);
      const flow = (last: Flow) =>
        seq(w("w"), check("c0", name), w("w2"), raced, mapping, last, gate, need);
      found.push([name, await judge(flow(ai("mid"))), await judge(flow(check("c1", name)))]);
    }
    expect(found).toEqual(
      names.map((n) => {
        const name = JSON.stringify(n);
        return [name, [["ORDER_DEPENDENT_CHECK", "s", name]], []];
      }),
    );
  });

  it("refuses a pass in an all-join that a way around the join does not have", async () => {
    const may = step({
      ...customAi("may", "@codex_dev"),
      workspace: "readonly",
      portJsonSchemas: { done: S, reject: S },
    } as StepDef);
    // The Gate is reached from every branch, c1 passed, or from fix, where it may have failed.
    const held = on(par({ a: check("c1"), b: may }, { join: "all" }), { reject: ai("fix") });
    const flow = (last: Flow) => seq(w("w"), check("c0"), w("w2"), race, held, last);
    const out = seq(gate, ship);
    expect(await judge(flow(out))).toEqual(REFUSED);
    expect(await judge(flow(seq(check("c2"), out)))).toEqual([]);
  });

  it("takes a quorum of every branch for an all-join (audit N1)", async () => {
    const of = (quorum: number) => par({ a: check("ca"), b: ai("r") }, { join: "quorum", quorum });
    const flow = (held: Flow) => seq(w("w"), check("c0"), w("w2"), held, gate, ship);
    expect(await judge(flow(of(2)))).toEqual([]);
    expect(await judge(flow(of(1)))).toEqual(REFUSED);
    const watched = { a: check("ca"), b: ai("r"), sh: shadow(ai("z")) };
    expect(await judge(flow(par(watched, { join: "quorum", quorum: 2 })))).toEqual([]);
    expect(await judge(flow(par({ x: of(2), y: ai("y") }, { join: "any" })))).toEqual(REFUSED);
    // Its passes count after it too.
    expect(
      await judge(
        flow(seq(race, par({ a: check("c1"), b: ai("r1") }, { join: "quorum", quorum: 2 }))),
      ),
    ).toEqual([]);
  });

  it("leaves alone a ship no raced check of its own reaches", async () => {
    const other = par({ a: check("ca", "d"), b: ai("r") }, { join: "any" });
    const watched = par({ a: ai("r"), sh: shadow(check("ca")) }, { join: "any" });
    const plain = par({ a: check("ca"), b: ai("r") }, { join: "all" });
    const settled = par({ a: check("ca"), b: ai("r") }, { join: "allSettled" });
    const unopposed = par(
      { a: seq(check("ca"), review("r1")), b: review("r2") },
      { join: "unopposed" },
    );
    const serial = par({ a: check("ca"), b: ai("r") }, { join: "any", maxConcurrent: 1 });
    for (const held of [other, watched, plain, settled, unopposed, serial]) {
      expect(await judge(seq(w("w"), check("c0"), w("w2"), held, gate, ship))).toEqual([]);
    }
    expect(await judge(seq(w("w"), check("c0"), gate, ship, race))).toEqual([]);
  });
});
