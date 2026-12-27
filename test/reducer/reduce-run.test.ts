import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "oxc-parser";
import {
  canonicalScope,
  initialRunState,
  isStaleScope,
  isSupersededByLoop,
  nodeKey,
  reduceRun,
  SeqGapError,
} from "../../src/reducer/reduce-run.ts";
import type { DurableEvent, Seg } from "../../src/schema/types.ts";
import { SCOPES, stamp } from "./histories.ts";
import { created } from "../support/created.ts";

const fold = (events: ReadonlyArray<DurableEvent>) =>
  events.reduce(reduceRun, initialRunState("run"));

/** What is held after each event, written out by hand (audit 1: the model shared the fault). */
describe("held", () => {
  const part = (nodeId: string, scope: ReadonlyArray<Seg> = []) =>
    ({ nodeId, scope, why: "reserve", vendor: "openai", model: "gpt" }) as const;
  const held = (data: Extract<DurableEvent, { type: "run.held" }>["data"]) =>
    ({ type: "run.held", scope: [], data }) as const;
  const queued = (nodeId: string) =>
    ({ type: "node.queued", scope: [], nodeId, data: {} }) as const;

  it("stays while parts it only counts still wait, until it is said anew", () => {
    const log = stamp([
      held({ mode: "waiting", parts: [part("a")], more: 2 }),
      queued("a"),
      held({ mode: "waiting", parts: [part("b"), part("c")] }),
      queued("b"),
      queued("c"),
    ]);
    expect(log.map((_, i) => fold(log.slice(0, i + 1)).held)).toEqual([
      { mode: "waiting", parts: [part("a")], more: 2 },
      { mode: "waiting", parts: [], more: 2 },
      { mode: "waiting", parts: [part("b"), part("c")] },
      { mode: "waiting", parts: [part("c")] },
      undefined,
    ]);
  });

  it("ends when nothing is said to wait, when a suspended run goes on, and with the run", () => {
    const some = (mode: "waiting" | "suspended") => held({ mode, parts: [part("a")], more: 2 });
    for (const drafts of [
      [some("waiting"), held({ mode: "waiting", parts: [] })],
      [some("suspended"), queued("other")],
      [some("waiting"), { type: "run.cancelled", scope: [], data: {} } as const],
    ])
      expect(fold(stamp(drafts))).not.toHaveProperty("held");
  });

  it("keeps a shadow's wait when the join of its par is decided", () => {
    const main = part("a", [{ kind: "par", node: "P", branch: "a" }]);
    const shadow = part("s", [{ kind: "par", node: "P", branch: "s", shadow: true }]);
    const state = fold(
      stamp([
        held({ mode: "waiting", parts: [main, shadow] }),
        { type: "join.resolved", scope: [], nodeId: "P", data: { port: "all" } },
      ]),
    );
    expect(state.held).toEqual({ mode: "waiting", parts: [shadow] });
  });
});

describe("reduceRun", () => {
  it("counts every edge traversal without a cap", () => {
    const traversals = Array.from({ length: 600 }, () => ({
      type: "edge.traversed" as const,
      scope: [],
      data: { edgeId: "fix->test", fromPort: "fail", toNodeId: "fix", isBackEdge: true },
    }));
    expect(fold(stamp(traversals)).edges["fix->test"]).toEqual({
      count: 600,
      lastTokenId: null,
      isBackEdge: true,
    });
  });

  it("supersedes the earlier iteration's nodes, gates and approvals on a pushback", () => {
    const state = fold(
      stamp([
        { type: "node.completed", scope: SCOPES.l1, nodeId: "impl", data: { port: "pass" } },
        { type: "gate.opened", scope: SCOPES.l1, nodeId: "review", data: { gateId: "g1" } },
        {
          type: "gate.resolved",
          scope: SCOPES.l1,
          data: {
            gateId: "g1",
            port: "pushback",
            attestation: {
              kind: "human_approval",
              gateId: "g1",
              port: "pushback",
              policyDigest: "p",
            },
          },
        },
        {
          type: "loop.iteration.started",
          scope: [{ kind: "loop", node: "L", iteration: 2, humanRound: 1 }],
          data: {},
        },
      ]),
    );
    expect(state.nodes[nodeKey(SCOPES.l1, "impl")]?.status).toBe("superseded");
    expect(state.gates.g1?.status).toBe("superseded");
    expect(state.attestations).toEqual([]);
    expect(state.loops[nodeKey([], "L")]).toEqual({
      scope: [],
      node: "L",
      iteration: 2,
      humanRound: 1,
    });
  });

  it("ignores stale scopes, mismatched attestations, and clears node fields on retry", () => {
    const state = fold(
      stamp([
        {
          type: "node.queued",
          scope: SCOPES.l1,
          nodeId: "impl",
          execId: "e1",
          attempt: 1,
          data: {},
        },
        {
          type: "node.started",
          scope: SCOPES.l1,
          nodeId: "impl",
          execId: "e1",
          attempt: 1,
          data: {},
        },
        {
          type: "exec.sealing",
          scope: SCOPES.l1,
          nodeId: "impl",
          execId: "e1",
          attempt: 1,
          data: { port: "fail", output: {} },
        },
        {
          type: "check.finished",
          scope: SCOPES.l1,
          nodeId: "impl",
          data: { checkId: "c", status: "fail" },
        },
        { type: "node.failed", scope: SCOPES.l1, nodeId: "impl", data: { failure: "crash" } },
        {
          type: "node.started",
          scope: SCOPES.l1,
          nodeId: "impl",
          execId: "e2",
          attempt: 2,
          data: {},
        },
        { type: "loop.iteration.started", scope: SCOPES.l2, data: {} },
        { type: "loop.iteration.started", scope: SCOPES.l1, data: {} },
        { type: "node.started", scope: SCOPES.l1, nodeId: "impl", data: {} },
        { type: "gate.opened", scope: SCOPES.l1, nodeId: "review", data: { gateId: "g-stale" } },
        { type: "gate.opened", scope: SCOPES.l2, nodeId: "review", data: { gateId: "g-live" } },
        {
          type: "gate.resolved",
          scope: SCOPES.l2,
          data: {
            gateId: "g-live",
            port: "approve",
            attestation: {
              kind: "human_approval",
              gateId: "g-live",
              port: "pushback",
              policyDigest: "p",
            },
          },
        },
        {
          type: "proof.issued",
          scope: [],
          data: {
            attestation: {
              kind: "human_approval",
              gateId: "g-live",
              port: "approve",
              policyDigest: "p",
            },
          },
        },
      ]),
    );
    expect(state.nodes[nodeKey(SCOPES.l1, "impl")]).toMatchObject({
      status: "superseded",
      execId: "e2",
      attempt: 2,
      port: null,
      failure: null,
      check: null,
    });
    expect(state.loops[nodeKey([], "L")]?.iteration).toBe(2);
    expect(state.gates["g-stale"]).toBeUndefined();
    expect(state.gates["g-live"]?.status).toBe("resolved");
    expect(state.attestations).toEqual([]);
  });

  it("records a check on a node that has no node id", () => {
    const state = fold(
      stamp([
        { type: "node.started", scope: [], data: {} },
        { type: "check.finished", scope: [], data: { checkId: "lint", status: "fail" } },
      ]),
    );
    expect(state.nodes[nodeKey([], "")]?.check).toBe("fail");
  });

  it("ignores an already folded seq and rejects a hole", () => {
    const events = stamp([created(), { type: "run.started", scope: [], data: {} }]);
    const state = fold(events);
    expect(reduceRun(state, events[0]!)).toBe(state);
    const hole = { ...events[1]!, seq: 4 };
    expect(() => reduceRun(state, hole)).toThrow(SeqGapError);
    expect(() => reduceRun(state, hole)).toThrow("expected seq 3, got 4");
  });

  it("canonicalizes scope segment key order across nodeKey, superseding, and stored state", () => {
    const revMap = { key: "k", node: "M", kind: "map" } as unknown as Seg;
    const revPar = { shadow: undefined, branch: "a", node: "P", kind: "par" } as unknown as Seg;
    const canonPar = { kind: "par", node: "P", branch: "a" } as const;
    const canonMap = { kind: "map", node: "M", key: "k" } as const;
    expect(canonicalScope([revMap, revPar])).toEqual([canonMap, canonPar]);
    expect(Object.keys(canonicalScope([revMap])[0]!)).toEqual(["kind", "node", "key"]);
    expect(Object.keys(canonicalScope([revPar])[0]!)).toEqual(["kind", "node", "branch"]);
    expect(nodeKey([revMap], "n")).toBe(nodeKey([canonMap], "n"));

    const loop2 = { kind: "loop", node: "L", iteration: 2, humanRound: 1 } as const;
    const loop1 = { humanRound: 0, iteration: 1, node: "L", kind: "loop" } as unknown as Seg;
    expect(isSupersededByLoop(loop2, 1, JSON.stringify([canonMap]), [revMap, loop1])).toBe(true);

    const state = fold(
      stamp([
        { type: "node.queued", scope: [revMap, loop1], nodeId: "impl", data: {} },
        { type: "loop.iteration.started", scope: [canonMap, loop2], data: {} },
      ]),
    );
    expect(isStaleScope(state, [revMap, loop1])).toBe(true);
    expect(state.nodes[nodeKey([canonMap, loop1], "impl")]?.status).toBe("superseded");
    expect(Object.keys(state.nodes[nodeKey([canonMap, loop1], "impl")]!.scope[0]!)).toEqual([
      "kind",
      "node",
      "key",
    ]);
  });

  it("ignores mismatched selectedKey or incomplete attestations in reduceRun", () => {
    const state = fold(
      stamp([
        { type: "gate.opened", scope: [], data: { gateId: "g1" } },
        {
          type: "gate.resolved",
          scope: [],
          data: {
            gateId: "g1",
            port: "approve",
            selectedKey: "A",
            attestation: {
              kind: "human_approval",
              gateId: "g1",
              port: "approve",
              selectedKey: "B",
              policyDigest: "p",
            },
          },
        },
        {
          type: "proof.issued",
          scope: [],
          data: { attestation: { kind: "machine_proof" } as never },
        },
      ]),
    );
    expect(state.gates.g1?.selectedKey).toBe("A");
    expect(state.attestations).toEqual([]);
  });

  it("omits sourceTreeSha on gates opened by legacy events without one", () => {
    const state = fold(stamp([{ type: "gate.opened", scope: [], data: { gateId: "g-legacy" } }]));
    expect(state.gates["g-legacy"]).toBeDefined();
    expect(Object.hasOwn(state.gates["g-legacy"]!, "sourceTreeSha")).toBe(false);
  });

  it("folds a log without the fields of M4-4a-1 to the very state stored before them", () => {
    const state = fold(
      stamp([
        created(),
        { type: "node.started", scope: [], nodeId: "a", data: {} },
        {
          type: "findings.reconciled",
          scope: [],
          data: { agreed: [], solo: ["f"], contested: [] },
        },
        { type: "gate.opened", scope: [], nodeId: "g", data: { gateId: "g" } },
      ]),
    );
    expect(Object.hasOwn(state, "replay")).toBe(false);
    expect(Object.hasOwn(state.gates.g!, "findings")).toBe(false);
    expect(JSON.stringify(state)).toBe(
      '{"runId":"run","asOfSeq":4,"status":"created","failure":null,"nodes":{"[[],\\"a\\"]":{"scope":[],"nodeId":"a","execId":null,"attempt":null,"port":null,"failure":null,"check":null,"status":"running"}},"edges":{},"loops":{},"actors":{},"gates":{"g":{"scope":[],"nodeId":"g","status":"open","port":null,"selectedKey":null}},"attestations":[],"artifacts":[],"usage":{"tokens":0,"costUsd":0},"scores":[]}',
    );
  });

  it("imports nothing at run time (zero dependencies)", () => {
    const dir = join(import.meta.dirname, "../../src/reducer");
    const files = readdirSync(dir).filter((file) => file.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of [...files.map((f) => join(dir, f)), join(dir, "../schema/types.ts")]) {
      const { module } = parseSync(file, readFileSync(file, "utf8"));
      const runtime = module.staticImports.filter((entry) =>
        entry.entries.some((specifier) => !specifier.isType),
      );
      expect({ file, runtime: runtime.length, dynamic: module.dynamicImports.length }).toEqual({
        file,
        runtime: 0,
        dynamic: 0,
      });
      const importLines = readFileSync(file, "utf8")
        .split("\n")
        .filter((l) => l.startsWith("import "));
      expect(importLines.every((line) => line.startsWith("import type "))).toBe(true);
    }
  });
});
