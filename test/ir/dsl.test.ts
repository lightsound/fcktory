import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Result, Tracer } from "effect";
import {
  canonicalJson,
  compileGraph,
  loop,
  map,
  on,
  par,
  seq,
  shadow,
  step,
} from "../../src/ir/dsl.ts";
import type { JsonSchemaObject, StepDef } from "../../src/ir/types.ts";

const STRICT_OBJ: JsonSchemaObject = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
  additionalProperties: false,
};

const aiDef = (id: string): StepDef => ({
  kind: "ai",
  id,
  executorId: `exec-${id}`,
  executorDigest: `digest-${id}`,
  label: id,
  station: "forge",
  role: "@dev",
  workspace: "isolated_write",
  inputJsonSchema: STRICT_OBJ,
  portJsonSchemas: { done: STRICT_OBJ },
  timeoutMs: 1000,
});

const toolDef = (id: string): StepDef => ({
  kind: "tool",
  id,
  checkId: `chk-${id}`,
  command: ["check", "spec-1"],
  label: id,
  station: "lab_fast",
  exitCodePortMap: { "0": "pass", "1": "fail", default: "inconclusive" },
  covers: ["lint"],
  timeoutMs: 1000,
});

const gateDef = (id: string): StepDef => ({
  kind: "gate",
  id,
  label: id,
  station: "control_tower",
  portJsonSchemas: { approve: STRICT_OBJ, pushback: STRICT_OBJ, reject: STRICT_OBJ },
});

const shipDef = (id: string): StepDef => ({
  kind: "ship",
  id,
  label: id,
  station: "shipping_dock",
  action: "create_pr",
  capabilities: ["github_ship"],
  requiredChecks: ["chk-t"],
  portJsonSchemas: { shipped: STRICT_OBJ, conflict: STRICT_OBJ, blocked: STRICT_OBJ },
});

describe("compileGraph and 7 combinators", () => {
  it.effect(
    "compiles all 7 combinators into pure JSON GraphIR with deterministic digest and OTel span",
    () =>
      Effect.gen(function* () {
        const flow = seq(
          shadow(step(aiDef("obs_start"))),
          par(
            {
              left: step(aiDef("a")),
              right: step(aiDef("b")),
              watch: shadow(step(aiDef("obs_par"))),
            },
            { id: "p1", join: "quorum", quorum: 1, maxConcurrent: 2 },
          ),
          shadow(step(aiDef("obs_mid"))),
          map({ sourceId: "items" }, step(toolDef("t_map")), {
            id: "m1",
            keySelectorId: "id",
            maxItems: 5,
          }),
          loop(
            { id: "l1", maxAuto: 2, maxHuman: 1, maxTotal: 3, stallFingerprints: 2 },
            seq(step(aiDef("impl")), step(toolDef("t")), step(gateDef("g"))),
            { repeatOn: ["fail", "pushback"] },
          ),
          on(step(aiDef("branch_src")), { done: step(shipDef("ship")) }),
        );

        const spans: Array<string> = [];
        const tracer: Tracer.Tracer = {
          span: (opts) => {
            spans.push(opts.name);
            return Tracer.nativeTracer.span(opts);
          },
        };

        const ir1 = yield* compileGraph(flow).pipe(Effect.provideService(Tracer.Tracer, tracer));
        const ir2 = yield* compileGraph(flow);
        expect(spans).toEqual(["fcktory.ir.compileGraph"]);
        expect(ir1).toEqual(ir2);
        expect(isDeepStrictEqual(JSON.parse(JSON.stringify(ir1)), ir1)).toBe(true);
        expect(ir1.v).toBe(1);
        expect(ir1.graphDigest).toMatch(/^[0-9a-f]{64}$/);
        expect(ir1.entryNodeIds).toEqual(["a", "b", "obs_par", "obs_start"]);
        expect(ir1.pars.p1?.branches.find((b) => b.name === "watch")?.shadow).toBe(true);
        expect(ir1.loops.l1?.backEdgeIds).toHaveLength(2);
        expect(
          ir1.edges
            .filter((e) => e.isBackEdge)
            .every((e) => e.loopId === "l1" && e.toNodeId === "impl"),
        ).toBe(true);
      }),
  );

  it.effect("blocks all non-advancing ports in seq unless wired by on/loop", () =>
    Effect.gen(function* () {
      const gateAllPorts: StepDef = {
        kind: "gate",
        id: "g_all",
        label: "g_all",
        station: "control_tower",
        portJsonSchemas: {
          pass: STRICT_OBJ,
          fail: STRICT_OBJ,
          inconclusive: STRICT_OBJ,
          reject: STRICT_OBJ,
          rejected: STRICT_OBJ,
          conflict: STRICT_OBJ,
          blocked: STRICT_OBJ,
          error: STRICT_OBJ,
          amend: STRICT_OBJ,
          pushback: STRICT_OBJ,
        },
      };
      const ir = yield* compileGraph(seq(step(gateAllPorts), step(aiDef("next"))));
      expect(ir.edges).toEqual([
        { id: "e1", fromNodeId: "g_all", fromPort: "pass", toNodeId: "next", isBackEdge: false },
      ]);
    }),
  );

  it.effect("produces identical graphDigest regardless of object property insertion order", () =>
    Effect.gen(function* () {
      const f1 = step({
        kind: "ai",
        id: "n1",
        executorId: "e1",
        executorDigest: "d1",
        label: "N1",
        station: "forge",
        role: "@dev",
        workspace: "readonly",
        inputJsonSchema: {
          type: "object",
          properties: { a: { type: "string" }, b: { type: "number" } },
          required: ["a", "b"],
          additionalProperties: false,
        },
        portJsonSchemas: { done: STRICT_OBJ },
        timeoutMs: 1000,
      });
      const f2 = step({
        timeoutMs: 1000,
        portJsonSchemas: { done: STRICT_OBJ },
        inputJsonSchema: {
          additionalProperties: false,
          required: ["a", "b"],
          properties: { b: { type: "number" }, a: { type: "string" } },
          type: "object",
        },
        workspace: "readonly",
        role: "@dev",
        station: "forge",
        label: "N1",
        executorDigest: "d1",
        executorId: "e1",
        id: "n1",
        kind: "ai",
      });
      const ir1 = yield* compileGraph(f1);
      const ir2 = yield* compileGraph(f2);
      expect(ir1.graphDigest).toBe(ir2.graphDigest);
      expect(canonicalJson(null)).toBe("null");
    }),
  );

  it.effect("accepts null-prototype objects and includes onExhausted nodes in enclosing par", () =>
    Effect.gen(function* () {
      const nullProtoSchema = Object.assign(Object.create(null) as Record<string, unknown>, {
        type: "object",
        properties: {},
        required: [],
        additionalProperties: false,
      });
      const nullProtoStep = step({
        ...(aiDef("np") as Extract<StepDef, { readonly kind: "ai" }>),
        inputJsonSchema: nullProtoSchema,
      });
      const npIr = yield* compileGraph(nullProtoStep);
      expect(npIr.nodes.np?.id).toBe("np");

      const parWithExhausted = yield* compileGraph(
        par(
          {
            main: loop(
              {
                id: "l_pe",
                maxAuto: 1,
                maxHuman: 0,
                maxTotal: 1,
                stallFingerprints: 1,
                onExhausted: step(aiDef("ex_node")),
              },
              step(toolDef("t_pe")),
              { repeatOn: ["fail"] },
            ),
          },
          { id: "p_ex", join: "all" },
        ),
      );
      expect(parWithExhausted.pars.p_ex?.branches[0]?.nodeIds).toEqual(["t_pe", "ex_node"]);
    }),
  );

  it.effect("preserves unbranched on() ports, handles onExhausted, and avoids ID collisions", () =>
    Effect.gen(function* () {
      const unbranched = yield* compileGraph(
        seq(on(step(toolDef("t_on")), { fail: step(aiDef("fix")) }), step(aiDef("after"))),
      );
      expect(unbranched.edges).toEqual([
        { id: "e1", fromNodeId: "t_on", fromPort: "fail", toNodeId: "fix", isBackEdge: false },
        { id: "e2", fromNodeId: "t_on", fromPort: "pass", toNodeId: "after", isBackEdge: false },
        { id: "e3", fromNodeId: "fix", fromPort: "done", toNodeId: "after", isBackEdge: false },
      ]);

      const exhaustedIr = yield* compileGraph(
        seq(
          loop(
            {
              id: "l_ex",
              maxAuto: 1,
              maxHuman: 0,
              maxTotal: 1,
              stallFingerprints: 1,
              onExhausted: step(aiDef("fallback")),
            },
            step(toolDef("t_ex")),
            { repeatOn: ["fail"] },
          ),
          step(aiDef("done_after")),
        ),
      );
      expect(exhaustedIr.loops.l_ex?.onExhaustedEntryNodeIds).toEqual(["fallback"]);
      expect(exhaustedIr.loops.l_ex?.nodeIds).toEqual(["t_ex"]);
      expect(
        exhaustedIr.edges.some(
          (e) =>
            e.fromNodeId === "t_ex" &&
            e.fromPort === "fail" &&
            e.toNodeId === "fallback" &&
            !e.isBackEdge &&
            e.loopId === "l_ex" &&
            e.onExhausted === true,
        ),
      ).toBe(true);
      expect(
        exhaustedIr.edges.some((e) => e.fromNodeId === "fallback" && e.toNodeId === "done_after"),
      ).toBe(true);

      const autoIdsFlow = seq(
        par({ a: par({ x: step(aiDef("px")) }, { id: "par_1", join: "all" }) }, { join: "all" }),
        par({ b: step(aiDef("pb")) }, { id: "par_shadow_1", join: "all" }),
        shadow(step(aiDef("obs_tail"))),
        map(
          { sourceId: "s1" },
          map({ sourceId: "s_inner" }, step(aiDef("mi")), {
            id: "map_1",
            keySelectorId: "k",
            maxItems: 1,
          }),
          { keySelectorId: "k", maxItems: 1 },
        ),
      );
      const autoIr = yield* compileGraph(autoIdsFlow);
      expect(Object.keys(autoIr.pars).toSorted()).toEqual([
        "par_1",
        "par_2",
        "par_shadow_1",
        "par_shadow_2",
      ]);
      expect(Object.keys(autoIr.maps).toSorted()).toEqual(["map_1", "map_2"]);
    }),
  );

  it.effect(
    "rejects duplicate ids (including nested), empty flows, invalid wiring/options, non-JSON, and forbidden fields",
    () =>
      Effect.gen(function* () {
        const circular: Record<string, unknown> = { type: "object" };
        circular.self = circular;

        const cases: ReadonlyArray<readonly [Parameters<typeof compileGraph>[0], string]> = [
          [seq(step(aiDef("dup")), step(aiDef("dup"))), "DUPLICATE_NODE_ID"],
          [
            loop(
              { id: "L", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
              loop(
                { id: "L", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
                step(aiDef("a")),
                { repeatOn: ["done"] },
              ),
              { repeatOn: ["done"] },
            ),
            "DUPLICATE_LOOP_ID",
          ],
          [
            par(
              { a: par({ x: step(aiDef("a")) }, { id: "P", join: "all" }) },
              { id: "P", join: "all" },
            ),
            "DUPLICATE_PAR_ID",
          ],
          [
            map(
              { sourceId: "s" },
              map({ sourceId: "s" }, step(aiDef("a")), {
                id: "M",
                keySelectorId: "k",
                maxItems: 1,
              }),
              { id: "M", keySelectorId: "k", maxItems: 1 },
            ),
            "DUPLICATE_MAP_ID",
          ],
          [par({ obs: shadow(step(aiDef("obs"))) }, { join: "all" }), "EMPTY_PAR"],
          [shadow(step(aiDef("solo"))), "EMPTY_MAIN_FLOW"],
          [seq(shadow(step(aiDef("s1"))), shadow(step(aiDef("s2")))), "EMPTY_MAIN_FLOW"],
          [
            loop(
              {
                id: "L_ex",
                maxAuto: 1,
                maxHuman: 0,
                maxTotal: 1,
                stallFingerprints: 1,
                onExhausted: shadow(step(aiDef("ex_s"))),
              },
              step(aiDef("a")),
              { repeatOn: ["done"] },
            ),
            "EMPTY_MAIN_FLOW",
          ],
          [on(step(aiDef("a")), {}), "INVALID_PORT_WIRING"],
          [on(step(aiDef("a")), { unknown: step(aiDef("b")) }), "INVALID_PORT_WIRING"],
          [
            on(
              loop(
                { id: "L_c", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
                step(toolDef("t_c")),
                { repeatOn: ["fail"] },
              ),
              { fail: step(aiDef("after_fail")) },
            ),
            "INVALID_PORT_WIRING",
          ],
          [
            loop(
              { id: "L_empty_r", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
              step(aiDef("a")),
              { repeatOn: [] },
            ),
            "INVALID_PORT_WIRING",
          ],
          [
            loop(
              { id: "L_dup_r", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
              step(aiDef("a")),
              { repeatOn: ["done", "done"] },
            ),
            "INVALID_PORT_WIRING",
          ],
          [
            loop(
              { id: "L_unk_r", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
              step(aiDef("a")),
              { repeatOn: ["missing"] },
            ),
            "INVALID_PORT_WIRING",
          ],
          [
            loop(
              { id: "L_bad_opt", maxAuto: 0, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
              step(aiDef("a")),
              { repeatOn: ["done"] },
            ),
            "INVALID_OPTIONS",
          ],
          [par({ a: step(aiDef("a")) }, { join: "quorum", quorum: 2 }), "INVALID_OPTIONS"],
          [
            par(
              { a: step(aiDef("a")), obs: shadow(step(aiDef("obs"))) },
              { join: "quorum", quorum: 2 },
            ),
            "INVALID_OPTIONS",
          ],
          [par({ a: step(aiDef("a")) }, { join: "all", quorum: 1 }), "INVALID_OPTIONS"],
          [par({ a: step(aiDef("a")) }, { join: "all", maxConcurrent: 0 }), "INVALID_OPTIONS"],
          [
            map({ sourceId: " " }, step(aiDef("a")), { keySelectorId: "k", maxItems: 1 }),
            "INVALID_OPTIONS",
          ],
          [
            map({ sourceId: "s" }, step(aiDef("a")), { keySelectorId: "   ", maxItems: 1 }),
            "INVALID_OPTIONS",
          ],
          [step("not-an-object" as never), "NON_JSON_VALUE"],
          [step(undefined as never), "NON_JSON_VALUE"],
          [step({ ...aiDef("sec"), secrets: ["TOKEN"] } as never), "FORBIDDEN_NODE_FIELD"],
          [
            step({ ...aiDef("cap"), capabilities: ["github_ship"] } as never),
            "FORBIDDEN_NODE_FIELD",
          ],
          [
            step({
              ...(aiDef("fn") as Extract<StepDef, { readonly kind: "ai" }>),
              inputJsonSchema: { fn: () => 1 } as never,
            }),
            "NON_JSON_VALUE",
          ],
          [
            step({
              ...(aiDef("nan") as Extract<StepDef, { readonly kind: "ai" }>),
              inputJsonSchema: { n: Number.NaN } as never,
            }),
            "NON_JSON_VALUE",
          ],
          [
            step({
              ...(aiDef("circ") as Extract<StepDef, { readonly kind: "ai" }>),
              inputJsonSchema: circular,
            }),
            "NON_JSON_VALUE",
          ],
        ];

        for (const [bad, expectedCode] of cases) {
          const res = yield* Effect.result(compileGraph(bad));
          expect(Result.isFailure(res)).toBe(true);
          if (Result.isFailure(res)) {
            expect(res.failure._tag).toBe("CompileError");
            expect(res.failure.message.length).toBeGreaterThan(0);
            expect(res.failure.code).toBe(expectedCode);
          }
        }
      }),
  );
});
