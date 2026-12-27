import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { shipReady } from "../../src/engine/attest.ts";
import { decide } from "../../src/engine/decide.ts";
import { planOf } from "../../src/engine/plan.ts";
import { foldEvents } from "../../src/engine/trail.ts";
import { compileGraph, loop, map, on, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import { initialRunState } from "../../src/reducer/reduce-run.ts";
import type { RunState } from "../../src/reducer/types.ts";
import type { GraphIR, StepDef } from "../../src/ir/types.ts";
import type { Attestation, Seg } from "../../src/schema/types.ts";
import { crashed, type Draft, ENV, log, movesOf, ran, tool } from "../support/hand-log.ts";

/*
 * Fixed regressions for decide on hand-built logs (review of stage 3, thread afdc45b9):
 * shapes none of the legacy logs contain.
 */

const gate: StepDef = {
  kind: "gate",
  id: "g",
  label: "g",
  station: "control_tower",
  portJsonSchemas: { approve: { type: "object" }, reject: { type: "object" } },
};

const L = (iteration: number): Seg => ({ kind: "loop", node: "L", iteration, humanRound: 0 });
const P = (branch: string): Seg => ({ kind: "par", node: "P", branch });

describe("decide regressions", () => {
  it("does not start a branch of a decided any-join because an earlier round ran it", async () => {
    const flow = loop(
      { id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 1 },
      par({ a: step(tool("pa")), b: step(tool("pb")) }, { id: "P", join: "any" }),
      { repeatOn: ["fail"] },
    );
    const { moves } = await movesOf(flow, [
      { type: "loop.iteration.started", scope: [L(1)] },
      ...ran("pa", [L(1), P("a")], "fail"),
      ...ran("pb", [L(1), P("b")], "fail"),
      { type: "join.resolved", scope: [L(1)], nodeId: "P", data: { port: "any" } },
      { type: "loop.iteration.started", scope: [L(2)] },
      ...ran("pa", [L(2), P("a")], "pass"),
    ]);
    expect(moves[0]).toEqual({
      _tag: "Emit",
      drafts: [{ type: "join.resolved", scope: [L(2)], nodeId: "P", data: { port: "any" } }],
    });
  });

  it("takes only the failure exit of an all-join with one failing branch", async () => {
    const flow = seq(
      on(par({ a: step(tool("pa")), b: step(tool("pb")) }, { id: "P", join: "all" }), {
        fail: step(tool("h")),
      }),
      step(tool("after")),
    );
    const { moves } = await movesOf(flow, [
      ...ran("pa", [P("a")], "pass"),
      ...ran("pb", [P("b")], "fail"),
      { type: "join.resolved", scope: [], nodeId: "P", data: { port: "all" } },
    ]);
    const head = moves[0]!;
    expect(head._tag).toBe("Emit");
    expect(
      head._tag === "Emit" &&
        head.drafts.map((d) => [d.type, (d.data as { toNodeId?: string }).toNodeId]),
    ).toEqual([["edge.traversed", "h"]]);
  });

  it("records the exit edge of a map with several items once", async () => {
    const flow = seq(
      map({ sourceId: "files" }, step(tool("t")), { id: "m", keySelectorId: "path", maxItems: 4 }),
      step(tool("after")),
    );
    const M = (key: string): Seg => ({ kind: "map", node: "m", key });
    const { moves } = await movesOf(flow, [
      { type: "map.expanded", scope: [], nodeId: "m", data: { keys: ["a", "b"] } },
      ...ran("t", [M("a")], "pass"),
      ...ran("t", [M("b")], "pass"),
    ]);
    const head = moves[0]!;
    expect(head._tag === "Emit" && head.drafts.map((d) => d.type)).toEqual(["edge.traversed"]);
  });

  it("resumes a Gate that was queued but never opened as a Gate, not as a ship", async () => {
    const flow = seq(step(tool("t")), step(gate));
    const { ir, moves } = await movesOf(flow, [...ran("t", [], "pass")]);
    const edge = ir.edges.find((e) => e.toNodeId === "g")!;
    const { moves: after } = await movesOf(flow, [
      ...ran("t", [], "pass"),
      {
        type: "edge.traversed",
        scope: [],
        data: { edgeId: edge.id, fromPort: "pass", toNodeId: "g", isBackEdge: false },
      },
      { type: "node.queued", scope: [], nodeId: "g" },
    ]);
    expect(moves[0]?._tag).toBe("Emit");
    expect(after[0]).toMatchObject({ _tag: "Resume", at: { nodeId: "g" }, phase: "gateOpening" });
  });

  it("lets a stopped map item fail the run whatever the key order", async () => {
    const flow = seq(
      on(
        map({ sourceId: "files" }, step(tool("t")), {
          id: "m",
          keySelectorId: "path",
          maxItems: 4,
        }),
        { fail: step(tool("h")) },
      ),
      step(tool("after")),
    );
    const M = (key: string): Seg => ({ kind: "map", node: "m", key });
    // D4: the run names the item that stopped, whichever key it is.
    const expected = (key: string) => [
      {
        _tag: "Emit",
        drafts: [
          {
            type: "run.failed",
            scope: [],
            data: {
              failure: "crash",
              cause: { nodeId: "t", scope: [M(key)], why: "node_failed" },
            },
          },
        ],
      },
    ];
    for (const [a, b] of [
      [ran("t", [M("a")], "fail"), crashed("t", [M("b")])],
      [crashed("t", [M("a")]), ran("t", [M("b")], "fail")],
    ]) {
      const { moves } = await movesOf(flow, [
        { type: "map.expanded", scope: [], nodeId: "m", data: { keys: ["a", "b"] } },
        ...a!,
        ...b!,
      ]);
      expect(moves).toEqual(expected(a!.some((d) => d.type === "node.failed") ? "a" : "b"));
    }
  });

  // D4: the cause names the item that ended on the run's port, not another item of the node.
  it("names the map item that failed, past an earlier item that passed", async () => {
    const flow = map({ sourceId: "files" }, step(tool("t")), {
      id: "m",
      keySelectorId: "path",
      maxItems: 4,
    });
    const M = (key: string): Seg => ({ kind: "map", node: "m", key });
    const { moves } = await movesOf(flow, [
      { type: "map.expanded", scope: [], nodeId: "m", data: { keys: ["a", "b"] } },
      ...ran("t", [M("a")], "pass"),
      ...ran("t", [M("b")], "fail"),
    ]);
    expect(moves).toEqual([
      {
        _tag: "Emit",
        drafts: [
          {
            type: "run.failed",
            scope: [],
            data: {
              failure: "refusal",
              cause: { nodeId: "t", scope: [M("b")], why: "unwired_port", port: "fail" },
            },
          },
        ],
      },
    ]);
  });

  // Codex audit 2026-12-20 B1: an empty map leaves only by its real exits.
  it("leaves an empty map by the exits that leave it, not by ports used inside it", async () => {
    const x: StepDef = {
      kind: "ai",
      id: "x",
      executorId: "x",
      executorDigest: "x",
      label: "x",
      station: "forge",
      role: "@dev",
      workspace: "readonly",
      inputJsonSchema: { type: "object" },
      portJsonSchemas: { go: { type: "object" }, next: { type: "object" } },
      timeoutMs: 1000,
    };
    const flow = seq(
      map({ sourceId: "files" }, on(step(x), { go: step(tool("inside")) }), {
        id: "m",
        keySelectorId: "path",
        maxItems: 4,
      }),
      step(gate),
    );
    const { moves } = await movesOf(flow, [
      { type: "map.expanded", scope: [], nodeId: "m", data: { keys: [] } },
    ]);
    const head = moves[0]!;
    expect(
      head._tag === "Emit" &&
        head.drafts.map((d) => [
          (d.data as { fromPort: string }).fromPort,
          (d.data as { toNodeId: string }).toNodeId,
        ]),
    ).toEqual([
      ["next", "g"],
      ["pass", "g"],
    ]);
  });

  // Codex audit B2: a stop wins over a wired failure, in either branch order.
  it("fails a looped all-join on an inconclusive branch whatever the branch order", async () => {
    for (const [first, second] of [
      ["fail", "inconclusive"],
      ["inconclusive", "fail"],
    ] as const) {
      const flow = loop(
        { id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 1 },
        par({ a: step(tool("pa")), b: step(tool("pb")) }, { id: "P", join: "all" }),
        { repeatOn: ["fail"] },
      );
      const { moves } = await movesOf(flow, [
        { type: "loop.iteration.started", scope: [L(1)] },
        ...ran("pa", [L(1), P("a")], first),
        ...ran("pb", [L(1), P("b")], second),
        { type: "join.resolved", scope: [L(1)], nodeId: "P", data: { port: "all" } },
      ]);
      expect(moves).toEqual([
        // D4: an inconclusive check fails the run as check_inconclusive and names itself.
        {
          _tag: "Emit",
          drafts: [
            {
              type: "run.failed",
              scope: [],
              data: {
                failure: "check_inconclusive",
                cause: {
                  nodeId: first === "inconclusive" ? "pa" : "pb",
                  scope: [L(1), P(first === "inconclusive" ? "a" : "b")],
                  why: "node_failed",
                },
              },
            },
          ],
        },
      ]);
    }
  });

  // Codex audit B3: a decided join starts no branch.
  it("starts no branch once a join is decided", async () => {
    const cases: ReadonlyArray<{
      readonly join: "any" | "all" | "quorum";
      readonly drafts: ReadonlyArray<Draft>;
    }> = [
      { join: "any", drafts: ran("pb", [P("b")], "pass") },
      { join: "all", drafts: crashed("pa", [P("a")]) },
      { join: "quorum", drafts: ran("pa", [P("a")], "fail") },
    ];
    for (const c of cases) {
      const flow = seq(
        par(
          { a: step(tool("pa")), b: step(tool("pb")) },
          c.join === "quorum" ? { id: "P", join: "quorum", quorum: 2 } : { id: "P", join: c.join },
        ),
        step(tool("after")),
      );
      const { moves } = await movesOf(flow, c.drafts);
      expect([c.join, moves[0]]).toEqual([
        c.join,
        {
          _tag: "Emit",
          drafts: [{ type: "join.resolved", scope: [], nodeId: "P", data: { port: c.join } }],
        },
      ]);
    }
  });

  // Codex audit B4: only the last approval counts.
  it("blocks a ship when the last approval is for another tree", async () => {
    const g = (id: string): StepDef => ({ ...gate, id });
    const flow = seq(
      step(g("g1")),
      step(g("g2")),
      step({
        kind: "ship",
        id: "s",
        label: "s",
        station: "shipping_dock",
        action: "create_pr",
        capabilities: ["github_ship"],
        requiredChecks: [],
        portJsonSchemas: {
          shipped: { type: "object" },
          conflict: { type: "object" },
          blocked: { type: "object" },
        },
      }),
    );
    const approve = (gateId: string, nodeId: string, tree: string): ReadonlyArray<Draft> => [
      { type: "node.queued", scope: [], nodeId },
      { type: "node.started", scope: [], nodeId },
      { type: "gate.opened", scope: [], nodeId, data: { gateId, options: ["approve", "reject"] } },
      {
        type: "gate.resolved",
        scope: [],
        nodeId,
        data: {
          gateId,
          port: "approve",
          attestation: {
            kind: "human_approval",
            gateId,
            port: "approve",
            sourceTreeSha: tree,
            policyDigest: "p",
          },
        },
      },
      { type: "node.completed", scope: [], nodeId, data: { port: "approve" } },
    ];
    const { ir } = await movesOf(flow, []);
    const edge = (to: string) => {
      const e = ir.edges.find((x) => x.toNodeId === to)!;
      return {
        type: "edge.traversed" as const,
        scope: [],
        data: { edgeId: e.id, fromPort: e.fromPort, toNodeId: to, isBackEdge: false },
      };
    };
    const { moves } = await movesOf(flow, [
      ...approve("gate_r1", "g1", "base"),
      edge("g2"),
      ...approve("gate_r2", "g2", "elsewhere"),
      edge("s"),
    ]);
    expect(moves[0]).toMatchObject({ _tag: "Ship", verdict: "blocked" });
  });
});

// Mutation gaps of the stage-3 diff (ledger §13-2): one fixed history per branch of decide.
describe("decide branches", () => {
  const L = (iteration: number, humanRound = 0): Seg => ({
    kind: "loop",
    node: "L",
    iteration,
    humanRound,
  });
  const gateStep = (id: string, ports: ReadonlyArray<string>): StepDef => ({
    ...gate,
    id,
    portJsonSchemas: Object.fromEntries(ports.map((p) => [p, { type: "object" }])),
  });
  const resolved = (gateId: string, nodeId: string, scope: ReadonlyArray<Seg>, port: string) => [
    { type: "node.queued" as const, scope, nodeId },
    { type: "node.started" as const, scope, nodeId },
    { type: "gate.opened" as const, scope, nodeId, data: { gateId, options: [port] } },
    { type: "gate.resolved" as const, scope, nodeId, data: { gateId, port } },
  ];

  it("fails a Gate resolved on a port it does not declare (E16 (3))", async () => {
    const { moves } = await movesOf(step(gateStep("g", ["approve", "reject"])), [
      ...resolved("gate_r1", "g", [], "bogus"),
    ]);
    expect(moves).toEqual([
      {
        _tag: "Emit",
        drafts: [{ type: "node.failed", scope: [], nodeId: "g", data: { failure: "refusal" } }],
      },
    ]);
  });

  it("resumes a ship that started as shipping", async () => {
    const ship: StepDef = {
      kind: "ship",
      id: "s",
      label: "s",
      station: "shipping_dock",
      action: "create_pr",
      capabilities: ["github_ship"],
      requiredChecks: [],
      portJsonSchemas: {
        shipped: { type: "object" },
        conflict: { type: "object" },
        blocked: { type: "object" },
      },
    };
    const { moves } = await movesOf(step(ship), [
      { type: "node.queued", scope: [], nodeId: "s" },
      { type: "node.started", scope: [], nodeId: "s" },
    ]);
    expect(moves[0]).toMatchObject({ _tag: "Resume", phase: "shipping" });
  });

  it("ends a loop whose human budget is spent", async () => {
    const flow = loop(
      { id: "L", maxAuto: 1, maxHuman: 1, maxTotal: 5, stallFingerprints: 1 },
      step(gateStep("g", ["approve", "pushback"])),
      { repeatOn: ["pushback"] },
    );
    const { ir } = await movesOf(flow, []);
    const back = ir.edges.find((e) => e.isBackEdge)!;
    const { moves } = await movesOf(flow, [
      { type: "loop.iteration.started", scope: [L(1)] },
      ...resolved("gate_r1", "g", [L(1)], "pushback"),
      { type: "node.completed", scope: [L(1)], nodeId: "g", data: { port: "pushback" } },
      {
        type: "edge.traversed",
        scope: [L(1)],
        data: { edgeId: back.id, fromPort: "pushback", toNodeId: "g", isBackEdge: true },
      },
      { type: "loop.iteration.started", scope: [L(2, 1)] },
      ...resolved("gate_r2", "g", [L(2, 1)], "pushback"),
      { type: "node.completed", scope: [L(2, 1)], nodeId: "g", data: { port: "pushback" } },
    ]);
    expect(moves).toEqual([
      {
        _tag: "Emit",
        drafts: [
          {
            type: "run.failed",
            scope: [],
            data: {
              failure: "budget_exceeded",
              cause: { nodeId: "g", scope: [L(2, 1)], why: "budget" },
            },
          },
        ],
      },
    ]);
  });

  it("ends a human loop when maxTotal is spent before maxHuman", async () => {
    const flow = loop(
      { id: "L", maxAuto: 1, maxHuman: 3, maxTotal: 2, stallFingerprints: 1 },
      step(gateStep("g", ["approve", "pushback"])),
      { repeatOn: ["pushback"] },
    );
    const { ir } = await movesOf(flow, []);
    const back = ir.edges.find((e) => e.isBackEdge)!;
    const { moves } = await movesOf(flow, [
      { type: "loop.iteration.started", scope: [L(1)] },
      ...resolved("gate_r1", "g", [L(1)], "pushback"),
      { type: "node.completed", scope: [L(1)], nodeId: "g", data: { port: "pushback" } },
      {
        type: "edge.traversed",
        scope: [L(1)],
        data: { edgeId: back.id, fromPort: "pushback", toNodeId: "g", isBackEdge: true },
      },
      { type: "loop.iteration.started", scope: [L(2, 1)] },
      ...resolved("gate_r2", "g", [L(2, 1)], "pushback"),
      { type: "node.completed", scope: [L(2, 1)], nodeId: "g", data: { port: "pushback" } },
    ]);
    expect(moves).toEqual([
      {
        _tag: "Emit",
        drafts: [
          {
            type: "run.failed",
            scope: [],
            data: {
              failure: "budget_exceeded",
              cause: { nodeId: "g", scope: [L(2, 1)], why: "budget" },
            },
          },
        ],
      },
    ]);
  });

  it("starts the next round when only its back edge was written", async () => {
    const flow = loop(
      { id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 1 },
      step(tool("t")),
      { repeatOn: ["fail"] },
    );
    const { ir } = await movesOf(flow, []);
    const back = ir.edges.find((e) => e.isBackEdge)!;
    const { moves } = await movesOf(flow, [
      { type: "loop.iteration.started", scope: [L(1)] },
      ...ran("t", [L(1)], "fail"),
      {
        type: "edge.traversed",
        scope: [L(1)],
        data: { edgeId: back.id, fromPort: "fail", toNodeId: "t", isBackEdge: true },
      },
    ]);
    expect(moves).toEqual([
      { _tag: "Emit", drafts: [{ type: "loop.iteration.started", scope: [L(2)], data: {} }] },
    ]);
  });

  it("repeats a loop from an empty map whose exit port only leads back", async () => {
    const flow = loop(
      { id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 1 },
      map({ sourceId: "files" }, step(tool("t")), { id: "m", keySelectorId: "path", maxItems: 4 }),
      { repeatOn: ["pass"] },
    );
    const { moves } = await movesOf(flow, [
      { type: "loop.iteration.started", scope: [L(1)] },
      { type: "map.expanded", scope: [L(1)], nodeId: "m", data: { keys: [] } },
    ]);
    const head = moves[0]!;
    expect(head._tag === "Emit" && head.drafts.at(-1)?.type).toBe("loop.iteration.started");
  });

  it("finds a started branch even when it runs inside a loop of its own", async () => {
    const flow = seq(
      par(
        {
          a: loop(
            { id: "L", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 },
            step(tool("pa")),
            { repeatOn: ["fail"] },
          ),
          b: step(tool("pb")),
        },
        { id: "P", join: "any" },
      ),
      step(tool("after")),
    );
    const La: Seg = { kind: "par", node: "P", branch: "a" };
    const { moves } = await movesOf(flow, [
      { type: "loop.iteration.started", scope: [La, L(1)] },
      ...ran("pa", [La, L(1)], "pass"),
    ]);
    expect(moves).toEqual([
      {
        _tag: "Emit",
        drafts: [{ type: "join.resolved", scope: [], nodeId: "P", data: { port: "any" } }],
      },
    ]);
  });

  it("runs a trailing shadow, then ends the run", async () => {
    const flow = seq(step(tool("a")), shadow(step(tool("x"))));
    const { ir } = await movesOf(flow, []);
    const edge = ir.edges.find((e) => e.toNodeId === "x")!;
    const parId = Object.keys(ir.pars)[0]!;
    const S: Seg = { kind: "par", node: parId, branch: "shadow", shadow: true };
    const before = [
      ...ran("a", [], "pass"),
      {
        type: "edge.traversed" as const,
        scope: [],
        data: { edgeId: edge.id, fromPort: "pass", toNodeId: "x", isBackEdge: false },
      },
    ];
    const { moves: first } = await movesOf(flow, before);
    expect(first[0]).toMatchObject({ _tag: "StartTool", at: { nodeId: "x" } });
    const { moves: last } = await movesOf(flow, [...before, ...ran("x", [S], "pass")]);
    expect(last).toEqual([
      { _tag: "Emit", drafts: [{ type: "run.completed", scope: [], data: {} }] },
    ]);
  });

  it("goes on to an on-branch after the shadow hung on the same exit", async () => {
    const flow = on(seq(step(tool("a")), shadow(step(tool("x")))), { pass: step(tool("b")) });
    const { ir } = await movesOf(flow, []);
    const parId = Object.keys(ir.pars)[0]!;
    const S: Seg = { kind: "par", node: parId, branch: "shadow", shadow: true };
    const edges = ir.edges
      .filter((e) => e.fromNodeId === "a")
      .map((e) => ({
        type: "edge.traversed" as const,
        scope: [],
        data: { edgeId: e.id, fromPort: e.fromPort, toNodeId: e.toNodeId, isBackEdge: false },
      }));
    const { moves } = await movesOf(flow, [
      ...ran("a", [], "pass"),
      ...edges,
      ...ran("x", [S], "pass"),
    ]);
    expect(moves[0]).toMatchObject({ _tag: "StartTool", at: { nodeId: "b" } });
  });

  it("orders Gate options approve first, reject last, the rest by code unit (D11)", async () => {
    const cases: ReadonlyArray<readonly [ReadonlyArray<string>, ReadonlyArray<string>]> = [
      [
        ["zeta", "reject", "amend", "approve"],
        ["approve", "amend", "zeta", "reject"],
      ],
      [
        ["deny", "confirm"],
        ["confirm", "deny"],
      ],
      [
        ["reject", "approve"],
        ["approve", "reject"],
      ],
    ];
    for (const [ports, options] of cases) {
      const { moves } = await movesOf(step(gateStep("g", ports)), []);
      expect(moves[0]).toMatchObject({ _tag: "OpenGate", options });
    }
  });

  it("awaits an open Gate and nothing else (E16 (1))", async () => {
    const { moves } = await movesOf(seq(step(gateStep("g", ["approve"])), step(tool("t"))), [
      { type: "node.queued", scope: [], nodeId: "g" },
      { type: "node.started", scope: [], nodeId: "g" },
      {
        type: "gate.opened",
        scope: [],
        nodeId: "g",
        data: { gateId: "gate_r1", options: ["approve"] },
      },
    ]);
    expect(moves).toEqual([{ _tag: "Await", reason: "gate" }]);
  });

  it("names the phase of a running AI or check (§4-4)", async () => {
    const ai: StepDef = {
      kind: "ai",
      id: "x",
      executorId: "x",
      executorDigest: "x",
      label: "x",
      station: "forge",
      role: "@dev",
      workspace: "readonly",
      inputJsonSchema: { type: "object" },
      portJsonSchemas: { done: { type: "object" } },
      timeoutMs: 1000,
    };
    const started: ReadonlyArray<Draft> = [
      { type: "node.queued", scope: [], nodeId: "x", execId: "e1" },
      { type: "node.started", scope: [], nodeId: "x", execId: "e1" },
    ];
    const sealing: Draft = {
      type: "exec.sealing",
      scope: [],
      nodeId: "x",
      execId: "e1",
      data: { port: "done", output: {} },
    };
    const sealed: Draft = {
      type: "exec.sealed",
      scope: [],
      nodeId: "x",
      execId: "e1",
      data: { treeSha: "t" },
    };
    const phase = async (flow: Parameters<typeof movesOf>[0], drafts: ReadonlyArray<Draft>) =>
      (await movesOf(flow, drafts)).moves[0];
    expect(await phase(step(ai), started)).toMatchObject({ _tag: "Resume", phase: "aiRunning" });
    expect(await phase(step(ai), [...started, sealing])).toMatchObject({
      _tag: "Resume",
      phase: "aiSealing",
    });
    expect(await phase(step(ai), [...started, sealing, sealed])).toMatchObject({
      _tag: "Resume",
      phase: "aiSealing",
    });
    expect(
      await phase(step(tool("t")), [
        { type: "node.queued", scope: [], nodeId: "t" },
        { type: "node.started", scope: [], nodeId: "t" },
      ]),
    ).toMatchObject({ _tag: "Resume", phase: "toolRunning" });
  });

  it("runs a shadow hung on an exit before the main element it also leads to", async () => {
    const flow = on(seq(step(tool("a")), shadow(step(tool("x")))), { pass: step(tool("b")) });
    const { ir } = await movesOf(flow, []);
    const edges = ir.edges
      .filter((e) => e.fromNodeId === "a")
      .map((e) => ({
        type: "edge.traversed" as const,
        scope: [],
        data: { edgeId: e.id, fromPort: e.fromPort, toNodeId: e.toNodeId, isBackEdge: false },
      }));
    const { moves } = await movesOf(flow, [...ran("a", [], "pass"), ...edges]);
    expect(moves[0]).toMatchObject({ _tag: "StartTool", at: { nodeId: "x" } });
  });

  it("runs the shadow first whatever the order of the exit's edges", async () => {
    const flow = on(seq(step(tool("a")), shadow(step(tool("x")))), { pass: step(tool("b")) });
    const compiled = await Effect.runPromise(compileGraph(flow));
    const ir = { ...compiled, edges: [...compiled.edges].reverse() };
    const edges = ir.edges
      .filter((e) => e.fromNodeId === "a")
      .map((e) => ({
        type: "edge.traversed" as const,
        scope: [],
        data: { edgeId: e.id, fromPort: e.fromPort, toNodeId: e.toNodeId, isBackEdge: false },
      }));
    const moves = decide(
      planOf(ir, "p", ENV)!,
      foldEvents("r", log([...ran("a", [], "pass"), ...edges])),
    );
    expect(moves[0]).toMatchObject({ _tag: "StartTool", at: { nodeId: "x" } });
  });

  it("lets an outer loop repeat on a port its inner loop does not repeat on", async () => {
    const flow = loop(
      { id: "O", maxAuto: 1, maxHuman: 2, maxTotal: 3, stallFingerprints: 1 },
      loop(
        { id: "I", maxAuto: 1, maxHuman: 2, maxTotal: 3, stallFingerprints: 1 },
        step(gateStep("g", ["approve", "amend", "pushback"])),
        { repeatOn: ["amend"] },
      ),
      { repeatOn: ["pushback"] },
    );
    const O1: Seg = { kind: "loop", node: "O", iteration: 1, humanRound: 0 };
    const I1: Seg = { kind: "loop", node: "I", iteration: 1, humanRound: 0 };
    const { moves } = await movesOf(flow, [
      { type: "loop.iteration.started", scope: [O1] },
      { type: "loop.iteration.started", scope: [O1, I1] },
      ...resolved("gate_r1", "g", [O1, I1], "pushback"),
      { type: "node.completed", scope: [O1, I1], nodeId: "g", data: { port: "pushback" } },
    ]);
    const head = moves[0]!;
    expect(head._tag === "Emit" && head.drafts.at(-1)?.scope).toEqual([
      { kind: "loop", node: "O", iteration: 2, humanRound: 1 },
    ]);
  });

  it("wires an AI's own inconclusive port like any other", async () => {
    const x: StepDef = {
      kind: "ai",
      id: "x",
      executorId: "x",
      executorDigest: "x",
      label: "x",
      station: "forge",
      role: "@dev",
      workspace: "readonly",
      inputJsonSchema: { type: "object" },
      portJsonSchemas: { inconclusive: { type: "object" } },
      timeoutMs: 1000,
    };
    const { moves } = await movesOf(on(step(x), { inconclusive: step(tool("h")) }), [
      ...ran("x", [], "inconclusive"),
    ]);
    expect(moves[0]).toMatchObject({ _tag: "Emit", drafts: [{ type: "edge.traversed" }] });
  });

  it("throws when a region walk does not end", async () => {
    const ai = (id: string) => ({
      kind: "ai" as const,
      id,
      executorId: id,
      executorDigest: id,
      label: id,
      station: "forge" as const,
      role: "@dev" as const,
      workspace: "readonly" as const,
      inputJsonSchema: { type: "object" },
      portJsonSchemas: { done: { type: "object" } },
      timeoutMs: 1000,
    });
    const ir: GraphIR = {
      v: 1,
      entryNodeIds: ["a"],
      nodes: { a: ai("a"), b: ai("b") },
      edges: [
        { id: "e1", fromNodeId: "a", fromPort: "done", toNodeId: "b", isBackEdge: false },
        { id: "e2", fromNodeId: "b", fromPort: "done", toNodeId: "a", isBackEdge: false },
      ],
      loops: {},
      pars: {},
      maps: {},
      graphDigest: "cycle",
    };
    const plan = planOf(ir, "p", ENV)!;
    const edge = (id: string, to: string) => ({
      type: "edge.traversed" as const,
      scope: [],
      data: { edgeId: id, fromPort: "done", toNodeId: to, isBackEdge: false },
    });
    const state = foldEvents(
      "r",
      log([...ran("a", [], "done"), edge("e1", "b"), ...ran("b", [], "done"), edge("e2", "a")]),
    );
    expect(() => decide(plan, state)).toThrow(/did not end/);
  });
});

// Codex audit 2026-12-20 B4: shipReady on its own (design §3-7).
describe("shipReady", () => {
  const expected = {
    policyDigest: "p",
    toolchainDigest: "t",
    depsDigest: "d",
    checkSpecDigests: { c: "spec-c" },
  };
  const gateView = (shadow: boolean, inPar = false, port = "approve") => ({
    scope: shadow
      ? [{ kind: "par" as const, node: "P", branch: "s", shadow: true }]
      : inPar
        ? [{ kind: "par" as const, node: "P", branch: "m" }]
        : [],
    nodeId: "g",
    status: "resolved" as const,
    port,
    selectedKey: null,
  });
  const approval = (
    gateId: string,
    tree: string,
    seq: number,
    policyDigest = "p",
    port = "approve",
  ) => ({
    kind: "human_approval" as const,
    gateId,
    port,
    sourceTreeSha: tree,
    policyDigest,
    seq,
  });
  const proof = (over: Record<string, string> = {}) => ({
    kind: "machine_proof" as const,
    checkId: "c",
    checkSpecDigest: "spec-c",
    toolchainDigest: "t",
    depsDigest: "d",
    treeSha: "T",
    treeKind: "source" as const,
    status: "pass" as const,
    covers: [],
    seq: 9,
    ...over,
  });
  // Audit B2: each approval's Gate resolved on its port, in seq order; `bare` Gates resolved
  // with approve after them, carrying no approval.
  const stateWith = (
    attestations: ReadonlyArray<Attestation>,
    shadowGates: ReadonlyArray<string> = [],
    parGates: ReadonlyArray<string> = [],
    bare: ReadonlyArray<string> = [],
  ): RunState => ({
    ...initialRunState("r"),
    gates: Object.fromEntries([
      ...attestations.flatMap((att) =>
        att.kind === "human_approval"
          ? [
              [
                att.gateId,
                gateView(shadowGates.includes(att.gateId), parGates.includes(att.gateId), att.port),
              ] as const,
            ]
          : [],
      ),
      ...bare.map((id) => [id, gateView(false)] as const),
    ]),
    attestations,
  });
  const cases: ReadonlyArray<readonly [string, RunState, boolean]> = [
    ["approval and proof of the tree", stateWith([approval("g1", "T", 1), proof()]), true],
    [
      "the last approval is for another tree",
      stateWith([approval("g1", "T", 1), approval("g2", "X", 2), proof()]),
      false,
    ],
    [
      "an older approval is for another tree",
      stateWith([approval("g1", "X", 1), approval("g2", "T", 2), proof()]),
      true,
    ],
    [
      "the last approval is a shadow Gate's",
      stateWith([approval("g1", "T", 1), approval("g2", "X", 2), proof()], ["g2"]),
      true,
    ],
    ["only a shadow Gate approved", stateWith([approval("g2", "T", 2), proof()], ["g2"]), false],
    ["the approval's policy differs", stateWith([approval("g1", "T", 1, "other"), proof()]), false],
    ["no proof", stateWith([approval("g1", "T", 1)]), false],
    [
      "a proof of another tree",
      stateWith([approval("g1", "T", 1), proof({ treeSha: "X" })]),
      false,
    ],
    [
      "a proof under another spec",
      stateWith([approval("g1", "T", 1), proof({ checkSpecDigest: "x" })]),
      false,
    ],
    [
      "a proof under another toolchain",
      stateWith([approval("g1", "T", 1), proof({ toolchainDigest: "x" })]),
      false,
    ],
    [
      "a proof under other deps",
      stateWith([approval("g1", "T", 1), proof({ depsDigest: "x" })]),
      false,
    ],
    [
      "M3 N2: a later amend vetoes the earlier approval",
      stateWith([approval("g1", "T", 1), approval("g2", "X", 2, "p", "amend"), proof()]),
      false,
    ],
    [
      "a Gate in a main par branch counts",
      stateWith([approval("g1", "T", 1), proof()], [], ["g1"]),
      true,
    ],
    [
      "a superseded Gate's approve does not count; the resolved one before it does",
      {
        ...stateWith([approval("g1", "T", 1), proof()]),
        gates: {
          g1: gateView(false),
          g2: { ...gateView(false), status: "superseded" as const },
        },
      },
      true,
    ],
    [
      "the last approve approved an artifact, not this tree (W0c audit R2-B2)",
      stateWith([
        approval("g1", "T", 1),
        { ...approval("g2", "T", 2), sourceTreeSha: undefined, artifactDigest: "a" },
        proof(),
      ]),
      false,
    ],
    [
      "the last approve has no approval of its own (audit B2)",
      stateWith([approval("g1", "T", 1), proof()], [], [], ["g2"]),
      false,
    ],
    [
      "a proof of another check under the same spec",
      stateWith([approval("g1", "T", 1), proof({ checkId: "d" })]),
      false,
    ],
  ];
  for (const [name, state, ready] of cases) {
    it(name, () => {
      expect(shipReady(state, ["c"], "T", expected)).toBe(ready);
    });
  }
});
