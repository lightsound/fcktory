import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import { Effect, Result, Tracer } from "effect";
import type { Flow, JsonSchemaObject, StepDef } from "../../src/ir/types.ts";

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

const SCHEMA: JsonSchemaObject = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
  additionalProperties: false,
};

const ai = (id: string): StepDef => ({
  kind: "ai",
  id,
  executorId: `exec-${id}`,
  executorDigest: "d",
  label: id,
  station: "forge",
  role: "@dev",
  workspace: "readonly",
  inputJsonSchema: SCHEMA,
  portJsonSchemas: { done: SCHEMA },
  timeoutMs: 1000,
});

const tool = (id: string): StepDef => ({
  kind: "tool",
  id,
  checkId: `c-${id}`,
  command: ["check", "s"],
  label: id,
  station: "lab_fast",
  exitCodePortMap: { "0": "pass", "1": "fail" },
  covers: ["lint"],
  timeoutMs: 1000,
});

const gate = (id: string): StepDef => ({
  kind: "gate",
  id,
  label: id,
  station: "control_tower",
  portJsonSchemas: { approve: SCHEMA, pushback: SCHEMA, reject: SCHEMA },
});

const ship = (id: string): StepDef => ({
  kind: "ship",
  id,
  label: id,
  station: "shipping_dock",
  action: "create_pr",
  capabilities: ["github_ship"],
  requiredChecks: ["c-t"],
  portJsonSchemas: { shipped: SCHEMA, conflict: SCHEMA, blocked: SCHEMA },
});

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .toSorted()
      .flatMap((k) => (obj[k] === undefined ? [] : [`${JSON.stringify(k)}:${canonical(obj[k])}`]))
      .join(",")}}`;
  }
  return JSON.stringify(value);
};

const digestOf = (ir: {
  v: 1;
  entryNodeIds: ReadonlyArray<string>;
  nodes: unknown;
  edges: unknown;
  loops: unknown;
  pars: unknown;
  maps: unknown;
}) => createHash("sha256").update(canonical(ir)).digest("hex");

type CaseName =
  | "pipeline"
  | "non-advancing-ports"
  | "shadow-lead-trail-seq"
  | "shadow-mid-seq"
  | "shadow-standalone"
  | "shadow-all-seq"
  | "on-seq-and-loop"
  | "wired-and-repeat-exits"
  | "loop-on-exhausted"
  | "on-empty"
  | "unknown-on-port"
  | "on-consumed-port"
  | "loop-empty-repeat"
  | "loop-dup-repeat"
  | "loop-unknown-repeat"
  | "loop-bad-options"
  | "par-bad-quorum"
  | "map-bad-options"
  | "dup-node"
  | "dup-loop"
  | "dup-par"
  | "dup-map"
  | "empty-par"
  | "ai-secrets"
  | "ai-secrets-undef"
  | "non-ship-cap"
  | "non-json-nested-fn"
  | "non-json-nan"
  | "non-json-nested-undef"
  | "non-json-circular"
  | "non-json-array-fn"
  | "non-json-array-obj-undef"
  | "non-json-bigint"
  | "non-json-symbol-val"
  | "non-json-symbol-key"
  | "non-json-class"
  | "non-json-nonplain-array"
  | "non-json-sparse-array"
  | "non-json-array-undef"
  | "step-null"
  | "step-array"
  | "step-array-with-id"
  | "step-primitive"
  | "step-missing-id"
  | "negative-zero"
  | "auto-ids-and-collision"
  | "auto-double-unnamed"
  | "unnamed-before-explicit-par1"
  | "shadow-multi-lead-seq"
  | "par-quorum-2-of-2-plus-shadow"
  | "par-max-concurrent-0"
  | "par-max-concurrent-float"
  | "par-quorum-on-all"
  | "par-quorum-0"
  | "par-quorum-missing"
  | "par-quorum-float"
  | "empty-par-named"
  | "map-bad-source"
  | "map-bad-max-items"
  | "map-bad-max-concurrent"
  | "map-bad-max-concurrent-float"
  | "loop-bad-max-auto"
  | "loop-bad-max-human"
  | "loop-bad-stall"
  | "loop-on-exhausted-shadow"
  | "on-double-consume-nonadvancing";

interface CasePlan {
  readonly name: CaseName;
  readonly expected: unknown;
}

const buildFlow = (name: CaseName, dsl: typeof import("../../src/ir/dsl.ts")): Flow => {
  const { step, seq, on, par, map, loop, shadow } = dsl;
  switch (name) {
    case "pipeline":
      return seq(
        par(
          { a: step(ai("a")), obs: shadow(step(ai("obs"))) },
          { id: "p", join: "quorum", quorum: 1, maxConcurrent: 2 },
        ),
        map({ sourceId: "s" }, step(tool("m_tool")), {
          id: "m",
          keySelectorId: "k",
          maxItems: 2,
          maxConcurrent: 1,
        }),
        loop(
          { id: "l", maxAuto: 2, maxHuman: 1, maxTotal: 3, stallFingerprints: 1 },
          seq(step(ai("b")), step(tool("t")), step(gate("g"))),
          { repeatOn: ["fail", "pushback"] },
        ),
        on(step(ai("x")), { done: step(ship("s")) }),
      );
    case "non-advancing-ports":
      return seq(
        step({
          kind: "gate",
          id: "g_ports",
          label: "g_ports",
          station: "control_tower",
          portJsonSchemas: {
            pass: SCHEMA,
            fail: SCHEMA,
            inconclusive: SCHEMA,
            reject: SCHEMA,
            rejected: SCHEMA,
            conflict: SCHEMA,
            blocked: SCHEMA,
            error: SCHEMA,
            amend: SCHEMA,
            pushback: SCHEMA,
          },
        }),
        step(ai("next")),
      );
    case "shadow-lead-trail-seq":
      return seq(shadow(step(ai("s1"))), step(ai("m1")), shadow(step(ai("s2"))));
    case "shadow-mid-seq":
      return loop(
        { id: "sl", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
        seq(step(ai("a")), shadow(step(ai("obs"))), step(ai("b"))),
        { repeatOn: ["done"] },
      );
    case "shadow-standalone":
      return shadow(step(ai("solo")));
    case "shadow-all-seq":
      return seq(shadow(step(ai("s1"))), shadow(step(ai("s2"))));
    case "on-seq-and-loop":
      return loop(
        { id: "outer2", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
        loop(
          { id: "outer", maxAuto: 1, maxHuman: 1, maxTotal: 2, stallFingerprints: 1 },
          seq(
            on(
              par(
                {
                  t1: step({
                    kind: "tool",
                    id: "t1",
                    checkId: "c-t1",
                    command: ["check", "s"],
                    label: "t1",
                    station: "lab_fast",
                    exitCodePortMap: { "0": "pass", "1": "fail", "2": "inconclusive" },
                    covers: ["lint"],
                    timeoutMs: 1000,
                  }),
                  obs: shadow(step(ai("pobs"))),
                },
                { id: "p_on", join: "all" },
              ),
              { pass: step(ai("ok")), fail: step(gate("g1")) },
            ),
            step(ai("after")),
          ),
          { repeatOn: ["reject"] },
        ),
        { repeatOn: ["inconclusive"] },
      );
    case "wired-and-repeat-exits":
      return seq(
        on(
          loop(
            { id: "l1", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
            par(
              {
                a: step(ai("lead")),
                b: step({
                  kind: "tool",
                  id: "t_custom",
                  checkId: "c1",
                  command: ["check", "s1"],
                  label: "t_custom",
                  station: "lab_fast",
                  exitCodePortMap: { "0": "pass", "1": "retry_open", "2": "fail" },
                  covers: ["lint"],
                  timeoutMs: 1000,
                }),
              },
              { id: "p1", join: "all" },
            ),
            { repeatOn: ["retry_open"] },
          ),
          { fail: step(ai("outer_fail")) },
        ),
        step(ai("next_step")),
      );
    case "loop-on-exhausted":
      return seq(
        loop(
          {
            id: "l_ex",
            maxAuto: 1,
            maxHuman: 0,
            maxTotal: 1,
            stallFingerprints: 1,
            onExhausted: step(ai("ex_handler")),
          },
          step(tool("t_ex")),
          { repeatOn: ["fail"] },
        ),
        step(ai("final")),
      );
    case "on-empty":
      return on(step(ai("a")), {});
    case "unknown-on-port":
      return on(step(ai("a")), { bogus: step(ai("b")) });
    case "on-consumed-port":
      return on(
        loop(
          { id: "l_cons", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
          step(tool("t_cons")),
          { repeatOn: ["fail"] },
        ),
        { fail: step(ai("after_fail")) },
      );
    case "loop-empty-repeat":
      return loop(
        { id: "l_empty", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
        step(ai("a")),
        { repeatOn: [] },
      );
    case "loop-dup-repeat":
      return loop(
        { id: "l_dup", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
        step(ai("a")),
        { repeatOn: ["done", "done"] },
      );
    case "loop-unknown-repeat":
      return loop(
        { id: "l_unk", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
        step(ai("a")),
        { repeatOn: ["missing"] },
      );
    case "loop-bad-options":
      return loop(
        { id: "l_bad", maxAuto: 1, maxHuman: 0, maxTotal: 0, stallFingerprints: 1 },
        step(ai("a")),
        { repeatOn: ["done"] },
      );
    case "par-bad-quorum":
      return par({ a: step(ai("a")) }, { join: "quorum", quorum: 2 });
    case "map-bad-options":
      return map({ sourceId: "s" }, step(ai("a")), {
        keySelectorId: "",
        maxItems: 1,
      });
    case "dup-node":
      return seq(step(ai("d")), step(ai("d")));
    case "dup-loop":
      return loop(
        { id: "L", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
        loop(
          { id: "L", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
          step(ai("a")),
          { repeatOn: ["done"] },
        ),
        { repeatOn: ["done"] },
      );
    case "dup-par":
      return par(
        { a: par({ x: step(ai("x")) }, { id: "P", join: "all" }) },
        { id: "P", join: "all" },
      );
    case "dup-map":
      return map(
        { sourceId: "s" },
        map({ sourceId: "s" }, step(ai("a")), { id: "M", keySelectorId: "k", maxItems: 1 }),
        { id: "M", keySelectorId: "k", maxItems: 1 },
      );
    case "empty-par":
      return par({ obs: shadow(step(ai("obs"))) }, { join: "all" });
    case "ai-secrets":
      return step({ ...ai("a"), secrets: ["X"] } as never);
    case "ai-secrets-undef":
      return step({ ...ai("a"), secrets: undefined } as never);
    case "non-ship-cap":
      return step({ ...gate("g"), capabilities: ["github_ship"] } as never);
    case "non-json-nested-fn":
      return step({
        ...(ai("a") as Extract<StepDef, { readonly kind: "ai" }>),
        inputJsonSchema: { nested: { fn: () => "bad" } } as never,
      });
    case "non-json-nan":
      return step({
        ...(ai("a") as Extract<StepDef, { readonly kind: "ai" }>),
        portJsonSchemas: { done: { limit: Number.NaN } } as never,
      });
    case "non-json-nested-undef":
      return step({
        ...(ai("a") as Extract<StepDef, { readonly kind: "ai" }>),
        inputJsonSchema: { nested: { x: undefined } } as never,
      });
    case "non-json-circular": {
      const circ: Record<string, unknown> = { type: "object" };
      circ.self = circ;
      return step({
        ...(ai("a") as Extract<StepDef, { readonly kind: "ai" }>),
        inputJsonSchema: circ,
      });
    }
    case "non-json-array-fn":
      return step({
        ...(ai("a") as Extract<StepDef, { readonly kind: "ai" }>),
        inputJsonSchema: { arr: [() => "bad"] } as never,
      });
    case "non-json-array-obj-undef":
      return step({
        ...(ai("a") as Extract<StepDef, { readonly kind: "ai" }>),
        inputJsonSchema: { arr: [{ x: undefined }] } as never,
      });
    case "non-json-bigint":
      return step({
        ...(ai("a") as Extract<StepDef, { readonly kind: "ai" }>),
        inputJsonSchema: { count: BigInt(1) } as never,
      });
    case "non-json-symbol-val":
      return step({
        ...(ai("a") as Extract<StepDef, { readonly kind: "ai" }>),
        inputJsonSchema: { tag: Symbol("x") } as never,
      });
    case "non-json-symbol-key":
      return step({
        ...(ai("a") as Extract<StepDef, { readonly kind: "ai" }>),
        inputJsonSchema: { [Symbol("k")]: 1 } as never,
      });
    case "non-json-class":
      return step({
        ...(ai("a") as Extract<StepDef, { readonly kind: "ai" }>),
        inputJsonSchema: { when: new Date(0) } as never,
      });
    case "non-json-nonplain-array": {
      class FancyArray extends Array<unknown> {}
      const arr = new FancyArray("x");
      return step({
        ...(ai("a") as Extract<StepDef, { readonly kind: "ai" }>),
        inputJsonSchema: { list: arr } as never,
      });
    }
    case "non-json-sparse-array": {
      const sparse: Array<string> = [];
      sparse[0] = "ok";
      sparse.length = 2;
      return step({
        ...(ai("a") as Extract<StepDef, { readonly kind: "ai" }>),
        inputJsonSchema: { list: sparse } as never,
      });
    }
    case "non-json-array-undef":
      return step({
        ...(ai("a") as Extract<StepDef, { readonly kind: "ai" }>),
        inputJsonSchema: { list: [undefined] } as never,
      });
    case "step-null":
      return step(null as never);
    case "step-array":
      return step([] as never);
    case "step-array-with-id":
      return step(Object.assign([], { id: "x" }) as never);
    case "step-primitive":
      return step("bad" as never);
    case "step-missing-id":
      return step({ kind: "ai" } as never);
    case "negative-zero":
      return step({
        ...(ai("negz") as Extract<StepDef, { readonly kind: "ai" }>),
        inputJsonSchema: { zero: -0 } as never,
      });
    case "auto-ids-and-collision":
      return seq(
        par({ a: step(ai("a1")) }, { id: "par_1", join: "all" }),
        par({ b: step(ai("a2")) }, { join: "all" }),
        map({ sourceId: "s" }, step(ai("m1")), { id: "map_1", keySelectorId: "k", maxItems: 1 }),
        map({ sourceId: "s" }, step(ai("m2")), { keySelectorId: "k", maxItems: 1 }),
      );
    case "auto-double-unnamed":
      return seq(
        par({ a: step(ai("p1a")) }, { join: "all" }),
        par({ b: step(ai("p2a")) }, { join: "all" }),
        map({ sourceId: "s" }, step(ai("m1a")), { keySelectorId: "k", maxItems: 1 }),
        map({ sourceId: "s" }, step(ai("m2a")), { keySelectorId: "k", maxItems: 1 }),
      );
    case "unnamed-before-explicit-par1":
      return seq(
        par({ a: step(ai("u1")) }, { join: "all" }),
        par({ b: step(ai("u2")) }, { id: "par_1", join: "all" }),
      );
    case "shadow-multi-lead-seq":
      return seq(shadow(step(ai("s1"))), shadow(step(ai("s2"))), step(ai("m1")));
    case "par-quorum-2-of-2-plus-shadow":
      return par(
        { a: step(ai("a")), b: step(ai("b")), obs: shadow(step(ai("obs"))) },
        { id: "pq", join: "quorum", quorum: 2 },
      );
    case "par-max-concurrent-0":
      return par({ a: step(ai("a")) }, { join: "all", maxConcurrent: 0 });
    case "par-max-concurrent-float":
      return par({ a: step(ai("a")) }, { join: "all", maxConcurrent: 1.5 });
    case "par-quorum-on-all":
      return par({ a: step(ai("a")) }, { join: "all", quorum: 1 } as never);
    case "par-quorum-0":
      return par({ a: step(ai("a")) }, { join: "quorum", quorum: 0 });
    case "par-quorum-missing":
      return par({ a: step(ai("a")) }, { join: "quorum" } as never);
    case "par-quorum-float":
      return par({ a: step(ai("a")) }, { join: "quorum", quorum: 1.5 });
    case "empty-par-named":
      return par({ obs: shadow(step(ai("obs"))) }, { id: "named_empty", join: "all" });
    case "map-bad-source":
      return map({ sourceId: "  " }, step(ai("a")), { keySelectorId: "k", maxItems: 1 });
    case "map-bad-max-items":
      return map({ sourceId: "s" }, step(ai("a")), { keySelectorId: "k", maxItems: 0 });
    case "map-bad-max-concurrent":
      return map({ sourceId: "s" }, step(ai("a")), {
        keySelectorId: "k",
        maxItems: 1,
        maxConcurrent: 0,
      });
    case "map-bad-max-concurrent-float":
      return map({ sourceId: "s" }, step(ai("a")), {
        keySelectorId: "k",
        maxItems: 1,
        maxConcurrent: 1.5,
      });
    case "loop-bad-max-auto":
      return loop(
        { id: "l_auto", maxAuto: 0, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
        step(ai("a")),
        { repeatOn: ["done"] },
      );
    case "loop-bad-max-human":
      return loop(
        { id: "l_human", maxAuto: 1, maxHuman: -1, maxTotal: 1, stallFingerprints: 1 },
        step(ai("a")),
        { repeatOn: ["done"] },
      );
    case "loop-bad-stall":
      return loop(
        { id: "l_stall", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 0 },
        step(ai("a")),
        { repeatOn: ["done"] },
      );
    case "loop-on-exhausted-shadow":
      return loop(
        {
          id: "l_exs",
          maxAuto: 1,
          maxHuman: 0,
          maxTotal: 1,
          stallFingerprints: 1,
          onExhausted: shadow(step(ai("obs"))),
        },
        step(ai("a")),
        { repeatOn: ["done"] },
      );
    case "on-double-consume-nonadvancing":
      return on(on(step(tool("t_dc")), { fail: step(ai("handled")) }), {
        fail: step(ai("second")),
      });
  }
};

const plans: ReadonlyArray<CasePlan> = [
  {
    name: "pipeline",
    expected: {
      ok: true,
      v: 1,
      span: "fcktory.ir.compileGraph",
      entryNodeIds: ["a", "obs"],
      nodeIds: ["a", "b", "g", "m_tool", "obs", "s", "t", "x"],
      edges: [
        { id: "e1", fromNodeId: "a", fromPort: "done", toNodeId: "m_tool", isBackEdge: false },
        { id: "e2", fromNodeId: "b", fromPort: "done", toNodeId: "t", isBackEdge: false },
        { id: "e3", fromNodeId: "t", fromPort: "pass", toNodeId: "g", isBackEdge: false },
        {
          id: "e4",
          fromNodeId: "t",
          fromPort: "fail",
          toNodeId: "b",
          isBackEdge: true,
          loopId: "l",
        },
        {
          id: "e5",
          fromNodeId: "g",
          fromPort: "pushback",
          toNodeId: "b",
          isBackEdge: true,
          loopId: "l",
        },
        { id: "e6", fromNodeId: "m_tool", fromPort: "pass", toNodeId: "b", isBackEdge: false },
        { id: "e7", fromNodeId: "x", fromPort: "done", toNodeId: "s", isBackEdge: false },
        { id: "e8", fromNodeId: "g", fromPort: "approve", toNodeId: "x", isBackEdge: false },
      ],
      loops: {
        l: {
          id: "l",
          entryNodeIds: ["b"],
          nodeIds: ["b", "t", "g"],
          backEdgeIds: ["e4", "e5"],
          maxAuto: 2,
          maxHuman: 1,
          maxTotal: 3,
          stallFingerprints: 1,
          repeatOn: ["fail", "pushback"],
        },
      },
      pars: {
        p: {
          id: "p",
          join: "quorum",
          quorum: 1,
          maxConcurrent: 2,
          entryNodeIds: ["a", "obs"],
          branches: [
            { name: "a", entryNodeIds: ["a"], exitNodeIds: ["a"], nodeIds: ["a"], shadow: false },
            { name: "obs", entryNodeIds: ["obs"], exitNodeIds: [], nodeIds: ["obs"], shadow: true },
          ],
        },
      },
      maps: {
        m: {
          id: "m",
          sourceId: "s",
          keySelectorId: "k",
          maxItems: 2,
          maxConcurrent: 1,
          entryNodeIds: ["m_tool"],
          exitNodeIds: ["m_tool"],
          nodeIds: ["m_tool"],
        },
      },
      sampleNode: { covers: ["lint"], required: ["ok"] },
      roundTripEqual: true,
      digestMatches: true,
    },
  },
  {
    name: "non-advancing-ports",
    expected: {
      ok: true,
      v: 1,
      span: "fcktory.ir.compileGraph",
      entryNodeIds: ["g_ports"],
      nodeIds: ["g_ports", "next"],
      edges: [
        { id: "e1", fromNodeId: "g_ports", fromPort: "pass", toNodeId: "next", isBackEdge: false },
      ],
      loops: {},
      pars: {},
      maps: {},
      roundTripEqual: true,
      digestMatches: true,
    },
  },
  {
    name: "shadow-lead-trail-seq",
    expected: {
      ok: true,
      v: 1,
      span: "fcktory.ir.compileGraph",
      entryNodeIds: ["m1", "s1"],
      nodeIds: ["m1", "s1", "s2"],
      edges: [{ id: "e1", fromNodeId: "m1", fromPort: "done", toNodeId: "s2", isBackEdge: false }],
      loops: {},
      pars: {
        par_shadow_1: {
          id: "par_shadow_1",
          join: "all",
          entryNodeIds: ["m1", "s1"],
          branches: [
            {
              name: "main",
              entryNodeIds: ["m1"],
              exitNodeIds: ["m1"],
              nodeIds: ["m1"],
              shadow: false,
            },
            {
              name: "shadow",
              entryNodeIds: ["s1"],
              exitNodeIds: [],
              nodeIds: ["s1"],
              shadow: true,
            },
          ],
        },
        par_shadow_2: {
          id: "par_shadow_2",
          join: "all",
          entryNodeIds: ["s2"],
          branches: [
            {
              name: "shadow",
              entryNodeIds: ["s2"],
              exitNodeIds: [],
              nodeIds: ["s2"],
              shadow: true,
            },
          ],
        },
      },
      maps: {},
      roundTripEqual: true,
      digestMatches: true,
    },
  },
  {
    name: "shadow-mid-seq",
    expected: {
      ok: true,
      v: 1,
      span: "fcktory.ir.compileGraph",
      entryNodeIds: ["a"],
      nodeIds: ["a", "b", "obs"],
      edges: [
        { id: "e1", fromNodeId: "a", fromPort: "done", toNodeId: "obs", isBackEdge: false },
        { id: "e2", fromNodeId: "a", fromPort: "done", toNodeId: "b", isBackEdge: false },
        {
          id: "e3",
          fromNodeId: "b",
          fromPort: "done",
          toNodeId: "a",
          isBackEdge: true,
          loopId: "sl",
        },
      ],
      loops: {
        sl: {
          id: "sl",
          entryNodeIds: ["a"],
          nodeIds: ["a", "obs", "b"],
          backEdgeIds: ["e3"],
          maxAuto: 1,
          maxHuman: 0,
          maxTotal: 1,
          stallFingerprints: 1,
          repeatOn: ["done"],
        },
      },
      pars: {
        par_shadow_1: {
          id: "par_shadow_1",
          parent: { kind: "loop", id: "sl" },
          join: "all",
          entryNodeIds: ["b", "obs"],
          branches: [
            {
              name: "main",
              entryNodeIds: ["b"],
              exitNodeIds: ["b"],
              nodeIds: ["b"],
              shadow: false,
            },
            {
              name: "shadow",
              entryNodeIds: ["obs"],
              exitNodeIds: [],
              nodeIds: ["obs"],
              shadow: true,
            },
          ],
        },
      },
      maps: {},
      roundTripEqual: true,
      digestMatches: true,
    },
  },
  {
    name: "shadow-standalone",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "EMPTY_MAIN_FLOW",
      hasMsg: true,
      message: "shadow flow must accompany a non-shadow main flow",
    },
  },
  {
    name: "shadow-all-seq",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "EMPTY_MAIN_FLOW",
      hasMsg: true,
      message: "seq must contain at least one non-shadow flow",
    },
  },
  {
    name: "on-seq-and-loop",
    expected: {
      ok: true,
      v: 1,
      span: "fcktory.ir.compileGraph",
      entryNodeIds: ["t1", "pobs"],
      nodeIds: ["after", "g1", "ok", "pobs", "t1"],
      edges: [
        { id: "e1", fromNodeId: "t1", fromPort: "pass", toNodeId: "ok", isBackEdge: false },
        { id: "e2", fromNodeId: "t1", fromPort: "fail", toNodeId: "g1", isBackEdge: false },
        { id: "e3", fromNodeId: "ok", fromPort: "done", toNodeId: "after", isBackEdge: false },
        { id: "e4", fromNodeId: "g1", fromPort: "approve", toNodeId: "after", isBackEdge: false },
        {
          id: "e5",
          fromNodeId: "g1",
          fromPort: "reject",
          toNodeId: "t1",
          isBackEdge: true,
          loopId: "outer",
        },
        {
          id: "e6",
          fromNodeId: "g1",
          fromPort: "reject",
          toNodeId: "pobs",
          isBackEdge: true,
          loopId: "outer",
        },
        {
          id: "e7",
          fromNodeId: "t1",
          fromPort: "inconclusive",
          toNodeId: "t1",
          isBackEdge: true,
          loopId: "outer2",
        },
        {
          id: "e8",
          fromNodeId: "t1",
          fromPort: "inconclusive",
          toNodeId: "pobs",
          isBackEdge: true,
          loopId: "outer2",
        },
      ],
      loops: {
        outer: {
          id: "outer",
          parent: { kind: "loop", id: "outer2" },
          entryNodeIds: ["t1", "pobs"],
          nodeIds: ["t1", "pobs", "ok", "g1", "after"],
          backEdgeIds: ["e5", "e6"],
          maxAuto: 1,
          maxHuman: 1,
          maxTotal: 2,
          stallFingerprints: 1,
          repeatOn: ["reject"],
        },
        outer2: {
          id: "outer2",
          entryNodeIds: ["t1", "pobs"],
          nodeIds: ["t1", "pobs", "ok", "g1", "after"],
          backEdgeIds: ["e7", "e8"],
          maxAuto: 1,
          maxHuman: 0,
          maxTotal: 1,
          stallFingerprints: 1,
          repeatOn: ["inconclusive"],
        },
      },
      pars: {
        p_on: {
          id: "p_on",
          parent: { kind: "loop", id: "outer" },
          join: "all",
          entryNodeIds: ["t1", "pobs"],
          branches: [
            {
              name: "t1",
              entryNodeIds: ["t1"],
              exitNodeIds: ["t1"],
              nodeIds: ["t1"],
              shadow: false,
            },
            {
              name: "obs",
              entryNodeIds: ["pobs"],
              exitNodeIds: [],
              nodeIds: ["pobs"],
              shadow: true,
            },
          ],
        },
      },
      maps: {},
      roundTripEqual: true,
      digestMatches: true,
    },
  },
  {
    name: "wired-and-repeat-exits",
    expected: {
      ok: true,
      v: 1,
      span: "fcktory.ir.compileGraph",
      entryNodeIds: ["lead", "t_custom"],
      nodeIds: ["lead", "next_step", "outer_fail", "t_custom"],
      edges: [
        {
          id: "e1",
          fromNodeId: "t_custom",
          fromPort: "retry_open",
          toNodeId: "lead",
          isBackEdge: true,
          loopId: "l1",
        },
        {
          id: "e2",
          fromNodeId: "t_custom",
          fromPort: "retry_open",
          toNodeId: "t_custom",
          isBackEdge: true,
          loopId: "l1",
        },
        {
          id: "e3",
          fromNodeId: "t_custom",
          fromPort: "fail",
          toNodeId: "outer_fail",
          isBackEdge: false,
        },
        {
          id: "e4",
          fromNodeId: "lead",
          fromPort: "done",
          toNodeId: "next_step",
          isBackEdge: false,
        },
        {
          id: "e5",
          fromNodeId: "t_custom",
          fromPort: "pass",
          toNodeId: "next_step",
          isBackEdge: false,
        },
        {
          id: "e6",
          fromNodeId: "outer_fail",
          fromPort: "done",
          toNodeId: "next_step",
          isBackEdge: false,
        },
      ],
      loops: {
        l1: {
          id: "l1",
          entryNodeIds: ["lead", "t_custom"],
          nodeIds: ["lead", "t_custom"],
          backEdgeIds: ["e1", "e2"],
          maxAuto: 1,
          maxHuman: 0,
          maxTotal: 1,
          stallFingerprints: 1,
          repeatOn: ["retry_open"],
        },
      },
      pars: {
        p1: {
          id: "p1",
          parent: { kind: "loop", id: "l1" },
          join: "all",
          entryNodeIds: ["lead", "t_custom"],
          branches: [
            {
              name: "a",
              entryNodeIds: ["lead"],
              exitNodeIds: ["lead"],
              nodeIds: ["lead"],
              shadow: false,
            },
            {
              name: "b",
              entryNodeIds: ["t_custom"],
              exitNodeIds: ["t_custom"],
              nodeIds: ["t_custom"],
              shadow: false,
            },
          ],
        },
      },
      maps: {},
      roundTripEqual: true,
      digestMatches: true,
    },
  },
  {
    name: "loop-on-exhausted",
    expected: {
      ok: true,
      v: 1,
      span: "fcktory.ir.compileGraph",
      entryNodeIds: ["t_ex"],
      nodeIds: ["ex_handler", "final", "t_ex"],
      edges: [
        {
          id: "e1",
          fromNodeId: "t_ex",
          fromPort: "fail",
          toNodeId: "t_ex",
          isBackEdge: true,
          loopId: "l_ex",
        },
        {
          id: "e2",
          fromNodeId: "t_ex",
          fromPort: "fail",
          toNodeId: "ex_handler",
          isBackEdge: false,
          loopId: "l_ex",
          onExhausted: true,
        },
        { id: "e3", fromNodeId: "t_ex", fromPort: "pass", toNodeId: "final", isBackEdge: false },
        {
          id: "e4",
          fromNodeId: "ex_handler",
          fromPort: "done",
          toNodeId: "final",
          isBackEdge: false,
        },
      ],
      loops: {
        l_ex: {
          id: "l_ex",
          entryNodeIds: ["t_ex"],
          nodeIds: ["t_ex"],
          backEdgeIds: ["e1"],
          maxAuto: 1,
          maxHuman: 0,
          maxTotal: 1,
          stallFingerprints: 1,
          repeatOn: ["fail"],
          onExhaustedEntryNodeIds: ["ex_handler"],
        },
      },
      pars: {},
      maps: {},
      roundTripEqual: true,
      digestMatches: true,
    },
  },
  {
    name: "ai-secrets-undef",
    expected: {
      ok: true,
      v: 1,
      span: "fcktory.ir.compileGraph",
      entryNodeIds: ["a"],
      nodeIds: ["a"],
      edges: [],
      loops: {},
      pars: {},
      maps: {},
      roundTripEqual: true,
      digestMatches: true,
    },
  },
  {
    name: "on-empty",
    expected: { ok: false, tag: "CompileError", code: "INVALID_PORT_WIRING", hasMsg: true },
  },
  {
    name: "unknown-on-port",
    expected: { ok: false, tag: "CompileError", code: "INVALID_PORT_WIRING", hasMsg: true },
  },
  {
    name: "on-consumed-port",
    expected: { ok: false, tag: "CompileError", code: "INVALID_PORT_WIRING", hasMsg: true },
  },
  {
    name: "loop-empty-repeat",
    expected: { ok: false, tag: "CompileError", code: "INVALID_PORT_WIRING", hasMsg: true },
  },
  {
    name: "loop-dup-repeat",
    expected: { ok: false, tag: "CompileError", code: "INVALID_PORT_WIRING", hasMsg: true },
  },
  {
    name: "loop-unknown-repeat",
    expected: { ok: false, tag: "CompileError", code: "INVALID_PORT_WIRING", hasMsg: true },
  },
  {
    name: "loop-bad-options",
    expected: { ok: false, tag: "CompileError", code: "INVALID_OPTIONS", hasMsg: true },
  },
  {
    name: "par-bad-quorum",
    expected: { ok: false, tag: "CompileError", code: "INVALID_OPTIONS", hasMsg: true },
  },
  {
    name: "map-bad-options",
    expected: { ok: false, tag: "CompileError", code: "INVALID_OPTIONS", hasMsg: true },
  },
  {
    name: "dup-node",
    expected: { ok: false, tag: "CompileError", code: "DUPLICATE_NODE_ID", hasMsg: true },
  },
  {
    name: "dup-loop",
    expected: { ok: false, tag: "CompileError", code: "DUPLICATE_LOOP_ID", hasMsg: true },
  },
  {
    name: "dup-par",
    expected: { ok: false, tag: "CompileError", code: "DUPLICATE_PAR_ID", hasMsg: true },
  },
  {
    name: "dup-map",
    expected: { ok: false, tag: "CompileError", code: "DUPLICATE_MAP_ID", hasMsg: true },
  },
  {
    name: "empty-par",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "EMPTY_PAR",
      hasMsg: true,
      message: "par  must contain at least one non-shadow branch",
    },
  },
  {
    name: "empty-par-named",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "EMPTY_PAR",
      hasMsg: true,
      message: "par named_empty must contain at least one non-shadow branch",
    },
  },
  {
    name: "ai-secrets",
    expected: { ok: false, tag: "CompileError", code: "FORBIDDEN_NODE_FIELD", hasMsg: true },
  },
  {
    name: "non-ship-cap",
    expected: { ok: false, tag: "CompileError", code: "FORBIDDEN_NODE_FIELD", hasMsg: true },
  },
  {
    name: "non-json-nested-fn",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "NON_JSON_VALUE",
      hasMsg: true,
      message: "step(a).inputJsonSchema.nested.fn: function is not valid JSON",
    },
  },
  {
    name: "non-json-nan",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "NON_JSON_VALUE",
      hasMsg: true,
      message: "step(a).portJsonSchemas.done.limit: non-finite number is not valid JSON",
    },
  },
  {
    name: "non-json-nested-undef",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "NON_JSON_VALUE",
      hasMsg: true,
      message: "step(a).inputJsonSchema.nested.x: nested undefined is not valid JSON",
    },
  },
  {
    name: "non-json-circular",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "NON_JSON_VALUE",
      hasMsg: true,
      message: "step(a).inputJsonSchema.self: circular reference is not valid JSON",
    },
  },
  {
    name: "non-json-array-fn",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "NON_JSON_VALUE",
      hasMsg: true,
      message: "step(a).inputJsonSchema.arr[0]: function is not valid JSON",
    },
  },
  {
    name: "non-json-array-obj-undef",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "NON_JSON_VALUE",
      hasMsg: true,
      message: "step(a).inputJsonSchema.arr[0].x: nested undefined is not valid JSON",
    },
  },
  {
    name: "non-json-bigint",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "NON_JSON_VALUE",
      hasMsg: true,
      message: "step(a).inputJsonSchema.count: bigint is not valid JSON",
    },
  },
  {
    name: "non-json-symbol-val",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "NON_JSON_VALUE",
      hasMsg: true,
      message: "step(a).inputJsonSchema.tag: symbol is not valid JSON",
    },
  },
  {
    name: "non-json-symbol-key",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "NON_JSON_VALUE",
      hasMsg: true,
      message: "step(a).inputJsonSchema: symbol property key is not valid JSON",
    },
  },
  {
    name: "non-json-class",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "NON_JSON_VALUE",
      hasMsg: true,
      message: "step(a).inputJsonSchema.when: class instance is not valid JSON",
    },
  },
  {
    name: "non-json-nonplain-array",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "NON_JSON_VALUE",
      hasMsg: true,
      message: "step(a).inputJsonSchema.list: non-plain array is not valid JSON",
    },
  },
  {
    name: "non-json-sparse-array",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "NON_JSON_VALUE",
      hasMsg: true,
      message:
        "step(a).inputJsonSchema.list[1]: undefined or sparse array element is not valid JSON",
    },
  },
  {
    name: "non-json-array-undef",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "NON_JSON_VALUE",
      hasMsg: true,
      message:
        "step(a).inputJsonSchema.list[0]: undefined or sparse array element is not valid JSON",
    },
  },
  {
    name: "step-null",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "NON_JSON_VALUE",
      hasMsg: true,
      message: "step definition must be a plain JSON object with a string id",
    },
  },
  {
    name: "step-array",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "NON_JSON_VALUE",
      hasMsg: true,
      message: "step definition must be a plain JSON object with a string id",
    },
  },
  {
    name: "step-array-with-id",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "NON_JSON_VALUE",
      hasMsg: true,
      message: "step definition must be a plain JSON object with a string id",
    },
  },
  {
    name: "step-primitive",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "NON_JSON_VALUE",
      hasMsg: true,
      message: "step definition must be a plain JSON object with a string id",
    },
  },
  {
    name: "step-missing-id",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "NON_JSON_VALUE",
      hasMsg: true,
      message: "step definition must be a plain JSON object with a string id",
    },
  },
  {
    name: "negative-zero",
    expected: {
      ok: true,
      v: 1,
      span: "fcktory.ir.compileGraph",
      entryNodeIds: ["negz"],
      nodeIds: ["negz"],
      edges: [],
      loops: {},
      pars: {},
      maps: {},
      roundTripEqual: true,
      digestMatches: true,
    },
  },
  {
    name: "auto-ids-and-collision",
    expected: {
      ok: true,
      v: 1,
      span: "fcktory.ir.compileGraph",
      entryNodeIds: ["a1"],
      nodeIds: ["a1", "a2", "m1", "m2"],
      edges: [
        { id: "e1", fromNodeId: "a1", fromPort: "done", toNodeId: "a2", isBackEdge: false },
        { id: "e2", fromNodeId: "a2", fromPort: "done", toNodeId: "m1", isBackEdge: false },
        { id: "e3", fromNodeId: "m1", fromPort: "done", toNodeId: "m2", isBackEdge: false },
      ],
      loops: {},
      pars: {
        par_1: {
          id: "par_1",
          join: "all",
          entryNodeIds: ["a1"],
          branches: [
            {
              name: "a",
              entryNodeIds: ["a1"],
              exitNodeIds: ["a1"],
              nodeIds: ["a1"],
              shadow: false,
            },
          ],
        },
        par_2: {
          id: "par_2",
          join: "all",
          entryNodeIds: ["a2"],
          branches: [
            {
              name: "b",
              entryNodeIds: ["a2"],
              exitNodeIds: ["a2"],
              nodeIds: ["a2"],
              shadow: false,
            },
          ],
        },
      },
      maps: {
        map_1: {
          id: "map_1",
          sourceId: "s",
          keySelectorId: "k",
          maxItems: 1,
          entryNodeIds: ["m1"],
          exitNodeIds: ["m1"],
          nodeIds: ["m1"],
        },
        map_2: {
          id: "map_2",
          sourceId: "s",
          keySelectorId: "k",
          maxItems: 1,
          entryNodeIds: ["m2"],
          exitNodeIds: ["m2"],
          nodeIds: ["m2"],
        },
      },
      roundTripEqual: true,
      digestMatches: true,
    },
  },
  {
    name: "auto-double-unnamed",
    expected: {
      ok: true,
      v: 1,
      span: "fcktory.ir.compileGraph",
      entryNodeIds: ["p1a"],
      nodeIds: ["m1a", "m2a", "p1a", "p2a"],
      edges: [
        { id: "e1", fromNodeId: "p1a", fromPort: "done", toNodeId: "p2a", isBackEdge: false },
        { id: "e2", fromNodeId: "p2a", fromPort: "done", toNodeId: "m1a", isBackEdge: false },
        { id: "e3", fromNodeId: "m1a", fromPort: "done", toNodeId: "m2a", isBackEdge: false },
      ],
      loops: {},
      pars: {
        par_1: {
          id: "par_1",
          join: "all",
          entryNodeIds: ["p1a"],
          branches: [
            {
              name: "a",
              entryNodeIds: ["p1a"],
              exitNodeIds: ["p1a"],
              nodeIds: ["p1a"],
              shadow: false,
            },
          ],
        },
        par_2: {
          id: "par_2",
          join: "all",
          entryNodeIds: ["p2a"],
          branches: [
            {
              name: "b",
              entryNodeIds: ["p2a"],
              exitNodeIds: ["p2a"],
              nodeIds: ["p2a"],
              shadow: false,
            },
          ],
        },
      },
      maps: {
        map_1: {
          id: "map_1",
          sourceId: "s",
          keySelectorId: "k",
          maxItems: 1,
          entryNodeIds: ["m1a"],
          exitNodeIds: ["m1a"],
          nodeIds: ["m1a"],
        },
        map_2: {
          id: "map_2",
          sourceId: "s",
          keySelectorId: "k",
          maxItems: 1,
          entryNodeIds: ["m2a"],
          exitNodeIds: ["m2a"],
          nodeIds: ["m2a"],
        },
      },
      roundTripEqual: true,
      digestMatches: true,
    },
  },
  {
    name: "unnamed-before-explicit-par1",
    expected: { ok: false, tag: "CompileError", code: "DUPLICATE_PAR_ID", hasMsg: true },
  },
  {
    name: "shadow-multi-lead-seq",
    expected: {
      ok: true,
      v: 1,
      span: "fcktory.ir.compileGraph",
      entryNodeIds: ["m1", "s1", "s2"],
      nodeIds: ["m1", "s1", "s2"],
      edges: [],
      loops: {},
      pars: {
        par_shadow_1: {
          id: "par_shadow_1",
          join: "all",
          entryNodeIds: ["m1", "s1", "s2"],
          branches: [
            {
              name: "main",
              entryNodeIds: ["m1"],
              exitNodeIds: ["m1"],
              nodeIds: ["m1"],
              shadow: false,
            },
            {
              name: "shadow",
              entryNodeIds: ["s1"],
              exitNodeIds: [],
              nodeIds: ["s1"],
              shadow: true,
            },
            {
              name: "shadow_2",
              entryNodeIds: ["s2"],
              exitNodeIds: [],
              nodeIds: ["s2"],
              shadow: true,
            },
          ],
        },
      },
      maps: {},
      roundTripEqual: true,
      digestMatches: true,
    },
  },
  {
    name: "par-quorum-2-of-2-plus-shadow",
    expected: {
      ok: true,
      v: 1,
      span: "fcktory.ir.compileGraph",
      entryNodeIds: ["a", "b", "obs"],
      nodeIds: ["a", "b", "obs"],
      edges: [],
      loops: {},
      pars: {
        pq: {
          id: "pq",
          join: "quorum",
          quorum: 2,
          entryNodeIds: ["a", "b", "obs"],
          branches: [
            { name: "a", entryNodeIds: ["a"], exitNodeIds: ["a"], nodeIds: ["a"], shadow: false },
            { name: "b", entryNodeIds: ["b"], exitNodeIds: ["b"], nodeIds: ["b"], shadow: false },
            { name: "obs", entryNodeIds: ["obs"], exitNodeIds: [], nodeIds: ["obs"], shadow: true },
          ],
        },
      },
      maps: {},
      roundTripEqual: true,
      digestMatches: true,
    },
  },
  {
    name: "par-max-concurrent-0",
    expected: { ok: false, tag: "CompileError", code: "INVALID_OPTIONS", hasMsg: true },
  },
  {
    name: "par-max-concurrent-float",
    expected: { ok: false, tag: "CompileError", code: "INVALID_OPTIONS", hasMsg: true },
  },
  {
    name: "par-quorum-on-all",
    expected: { ok: false, tag: "CompileError", code: "INVALID_OPTIONS", hasMsg: true },
  },
  {
    name: "par-quorum-0",
    expected: { ok: false, tag: "CompileError", code: "INVALID_OPTIONS", hasMsg: true },
  },
  {
    name: "par-quorum-missing",
    expected: { ok: false, tag: "CompileError", code: "INVALID_OPTIONS", hasMsg: true },
  },
  {
    name: "par-quorum-float",
    expected: { ok: false, tag: "CompileError", code: "INVALID_OPTIONS", hasMsg: true },
  },
  {
    name: "map-bad-source",
    expected: { ok: false, tag: "CompileError", code: "INVALID_OPTIONS", hasMsg: true },
  },
  {
    name: "map-bad-max-items",
    expected: { ok: false, tag: "CompileError", code: "INVALID_OPTIONS", hasMsg: true },
  },
  {
    name: "map-bad-max-concurrent",
    expected: { ok: false, tag: "CompileError", code: "INVALID_OPTIONS", hasMsg: true },
  },
  {
    name: "map-bad-max-concurrent-float",
    expected: { ok: false, tag: "CompileError", code: "INVALID_OPTIONS", hasMsg: true },
  },
  {
    name: "loop-bad-max-auto",
    expected: { ok: false, tag: "CompileError", code: "INVALID_OPTIONS", hasMsg: true },
  },
  {
    name: "loop-bad-max-human",
    expected: { ok: false, tag: "CompileError", code: "INVALID_OPTIONS", hasMsg: true },
  },
  {
    name: "loop-bad-stall",
    expected: { ok: false, tag: "CompileError", code: "INVALID_OPTIONS", hasMsg: true },
  },
  {
    name: "loop-on-exhausted-shadow",
    expected: {
      ok: false,
      tag: "CompileError",
      code: "EMPTY_MAIN_FLOW",
      hasMsg: true,
      message: "loop 'l_exs' onExhausted must not be a standalone shadow flow",
    },
  },
  {
    name: "on-double-consume-nonadvancing",
    expected: { ok: false, tag: "CompileError", code: "INVALID_PORT_WIRING", hasMsg: true },
  },
];

oracleProperty({
  id: "dsl-compile",
  law: {
    statement:
      "compileGraph compiles the 7 combinators into a closure-free pure JSON GraphIR (v:1) with multi-entry entryNodeIds and SHA-256 graphDigest over canonical JSON and OTel span, converts loop repeatOn exits into isBackEdge:true edges (with optional onExhausted forward edges), records each nested loop/par/map's directly enclosing container as its parent, rejects standalone/all-shadow main flows, invalid port wiring, invalid options, nested duplicate IDs, non-JSON values, empty pars, and forbidden secrets/capabilities.",
    authority: "M1 Phase 3 §1-1 and docs/architecture-blueprint.md §3-1",
    limits: "Representative flows covering all 7 combinators and compile error codes.",
  },
  histories: plans,
  label: (plan) => plan.name,
  model: (plan) => plan.expected,
  driver: async (plan, observe) => {
    try {
      const dsl = await import("../../src/ir/dsl.ts");
      const flow = buildFlow(plan.name, dsl);
      const spans: Array<string> = [];
      const tracer: Tracer.Tracer = {
        span: (opts) => {
          spans.push(opts.name);
          return Tracer.nativeTracer.span(opts);
        },
      };
      const result = await Effect.runPromise(
        Effect.result(dsl.compileGraph(flow).pipe(Effect.provideService(Tracer.Tracer, tracer))),
      );
      if (Result.isFailure(result)) {
        observe("compile", {
          ok: false,
          tag: result.failure._tag,
          code: result.failure.code,
          hasMsg: result.failure.message.length > 0,
          ...(result.failure.code === "NON_JSON_VALUE" ||
          result.failure.code === "EMPTY_PAR" ||
          result.failure.code === "EMPTY_MAIN_FLOW"
            ? { message: result.failure.message }
            : {}),
        });
        return;
      }
      const ir = result.success;
      const { graphDigest, ...body } = ir;
      observe("compile", {
        ok: true,
        v: ir.v,
        span: spans[0],
        entryNodeIds: ir.entryNodeIds,
        nodeIds: Object.keys(ir.nodes).toSorted(),
        edges: ir.edges,
        loops: ir.loops,
        pars: ir.pars,
        maps: ir.maps,
        ...(ir.nodes.t?.kind === "tool" && ir.nodes.a?.kind === "ai"
          ? {
              sampleNode: {
                covers: ir.nodes.t.covers,
                required: ir.nodes.a.inputJsonSchema.required,
              },
            }
          : {}),
        roundTripEqual: isDeepStrictEqual(JSON.parse(JSON.stringify(ir)), ir),
        digestMatches: graphDigest === digestOf(body),
      });
    } catch (error) {
      observe("compile", { error: String(error) });
    }
  },
  check: (_plan, trace, expected) =>
    differs("compile", "graph-ir", valueAt(trace, "compile"), expected) ?? pass,
  owns: ["src/ir/dsl.ts"],
});
