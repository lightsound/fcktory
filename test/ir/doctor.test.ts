import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { referenceCast, referencePipeline, referenceRepoPolicy } from "../../src/sim/reference.ts";
import { doctor } from "../../src/ir/doctor.ts";
import { isStrictJsonSchema } from "../../src/ir/doctor/strict-schema.ts";
import { compileGraph, loop, map, on, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import type {
  Cast,
  Flow,
  GraphIR,
  JsonSchemaObject,
  RepoPolicy,
  RoleBinding,
  StepDef,
} from "../../src/ir/types.ts";

const STRICT_OBJ: JsonSchemaObject = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
  additionalProperties: false,
};

const aiDef = (
  id: string,
  overrides: Partial<Extract<StepDef, { readonly kind: "ai" }>> = {},
): Extract<StepDef, { readonly kind: "ai" }> => ({
  kind: "ai",
  id,
  executorId: `exec-${id}`,
  executorDigest: "d",
  label: id,
  station: "forge",
  role: "@dev",
  workspace: "readonly",
  inputJsonSchema: STRICT_OBJ,
  portJsonSchemas: { done: STRICT_OBJ },
  timeoutMs: 1000,
  ...overrides,
});

const toolDef = (
  id: string,
  overrides: Partial<Extract<StepDef, { readonly kind: "tool" }>> = {},
): Extract<StepDef, { readonly kind: "tool" }> => ({
  kind: "tool",
  id,
  checkId: `chk-${id}`,
  command: ["check", "s"],
  label: id,
  station: "lab_fast",
  exitCodePortMap: { "0": "pass", "1": "fail" },
  covers: ["lint"],
  timeoutMs: 1000,
  ...overrides,
});

const gateDef = (id: string): Extract<StepDef, { readonly kind: "gate" }> => ({
  kind: "gate",
  id,
  label: id,
  station: "control_tower",
  portJsonSchemas: { approve: STRICT_OBJ, pushback: STRICT_OBJ },
});

const shipDef = (
  id: string,
  requiredChecks: ReadonlyArray<string>,
): Extract<StepDef, { readonly kind: "ship" }> => ({
  kind: "ship",
  id,
  label: id,
  station: "shipping_dock",
  action: "create_pr",
  capabilities: ["github_ship"],
  requiredChecks,
  portJsonSchemas: { shipped: STRICT_OBJ, conflict: STRICT_OBJ, blocked: STRICT_OBJ },
});

const BASE_CAST: Cast = {
  "@dev": {
    vendor: "anthropic",
    cli: "claude",
    accountId: "sub-a",
    model: "claude-opus",
    authProfile: "subscription",
    zdrVerified: true,
  },
  "@rev": {
    vendor: "google",
    cli: "agy",
    accountId: "sub-g",
    model: "gemini-4",
    authProfile: "subscription",
    zdrVerified: true,
  },
};

const PRIVATE_POLICY: RepoPolicy = { visibility: "private", requireZdr: true };

describe("doctor static analyzer", () => {
  it.effect("passes reference pipeline with zero diagnostics", () =>
    Effect.gen(function* () {
      const ir = yield* compileGraph(referencePipeline);
      expect(doctor(ir, referenceCast, referenceRepoPolicy)).toEqual([]);
    }),
  );

  it.effect(
    "detects illegal cycles, invalid loop budgets, unreachable nodes, unknown ports and non-guaranteed requiredChecks",
    () =>
      Effect.gen(function* () {
        const baseIr = yield* compileGraph(
          seq(step(aiDef("a")), step(toolDef("t")), step(shipDef("s", ["missing-chk"]))),
        );
        const badIr: GraphIR = {
          ...baseIr,
          nodes: {
            ...baseIr.nodes,
            orphan: { ...baseIr.nodes.a!, id: "orphan" },
          },
          edges: [
            ...baseIr.edges,
            {
              id: "e_cycle",
              fromNodeId: "s",
              fromPort: "shipped",
              toNodeId: "a",
              isBackEdge: false,
            },
            {
              id: "e_bad_back",
              fromNodeId: "t",
              fromPort: "bogus",
              toNodeId: "a",
              isBackEdge: true,
              loopId: "none",
            },
          ],
          loops: {
            bad_loop: {
              id: "bad_loop",
              entryNodeIds: ["a"],
              nodeIds: ["a"],
              backEdgeIds: [],
              maxAuto: 0,
              maxHuman: -1,
              maxTotal: 0,
              stallFingerprints: 0,
              repeatOn: ["fail"],
            },
          },
        };
        const codes = new Set(doctor(badIr, BASE_CAST, PRIVATE_POLICY).map((d) => d.code));
        expect(codes).toEqual(
          new Set([
            "INVALID_LOOP_BUDGET",
            "ILLEGAL_CYCLE",
            "UNREACHABLE_NODE",
            "UNKNOWN_PORT",
            "UNKNOWN_REQUIRED_CHECK",
          ]),
        );

        const missingEntry = doctor(
          { ...baseIr, entryNodeIds: ["nope"] },
          BASE_CAST,
          PRIVATE_POLICY,
        );
        expect(missingEntry.some((d) => d.code === "MALFORMED_GRAPH_IR")).toBe(true);
        expect(missingEntry.some((d) => d.code === "UNREACHABLE_NODE")).toBe(true);

        // ship requiredChecks dominance checks
        const parAllOk = yield* compileGraph(
          seq(
            par({ a: step(toolDef("t_ok")), b: step(aiDef("b_ok")) }, { join: "all" }),
            step(shipDef("s_ok", ["chk-t_ok"])),
          ),
        );
        expect(doctor(parAllOk, BASE_CAST, PRIVATE_POLICY)).toEqual([]);

        const parAnyBad = yield* compileGraph(
          seq(
            par({ a: step(toolDef("t_any")), b: step(aiDef("b_any")) }, { join: "any" }),
            step(shipDef("s_any", ["chk-t_any"])),
          ),
        );
        expect(doctor(parAnyBad, BASE_CAST, PRIVATE_POLICY).map((d) => d.code)).toEqual([
          "UNKNOWN_REQUIRED_CHECK",
        ]);

        const toolAfterShip = yield* compileGraph(
          seq(step(shipDef("s_before", ["chk-t_after"])), step(toolDef("t_after"))),
        );
        expect(doctor(toolAfterShip, BASE_CAST, PRIVATE_POLICY).map((d) => d.code)).toEqual([
          "UNKNOWN_REQUIRED_CHECK",
        ]);
      }),
  );

  it.effect(
    "detects parallel write conflicts, shadow write/exclusive conflicts, concurrent gates, and serial par exemption",
    () =>
      Effect.gen(function* () {
        const irPar = yield* compileGraph(
          par(
            {
              b1: seq(
                step(aiDef("w1", { workspace: "write_exclusive" })),
                step(toolDef("t1", { exclusiveResources: ["port-3000"] })),
              ),
              b2: seq(
                step(aiDef("w2", { workspace: "write_exclusive" })),
                step(toolDef("t2", { exclusiveResources: ["port-3000"] })),
              ),
              b3: step(gateDef("g_par")),
              obs: shadow(
                seq(
                  step(aiDef("w_shadow", { workspace: "write_exclusive" })),
                  step(toolDef("t_shadow", { exclusiveResources: ["port-3000"] })),
                ),
              ),
            },
            { join: "all" },
          ),
        );
        const codesPar = new Set(doctor(irPar, BASE_CAST, PRIVATE_POLICY).map((d) => d.code));
        expect(codesPar).toEqual(
          new Set([
            "PARALLEL_WRITE_CONFLICT",
            "SHADOW_WRITE_FORBIDDEN",
            "EXCLUSIVE_RESOURCE_CONFLICT",
            "CONCURRENT_GATE_FORBIDDEN",
          ]),
        );

        const irParSerial = yield* compileGraph(
          par(
            {
              b1: seq(
                step(aiDef("ws1", { workspace: "write_exclusive" })),
                step(toolDef("ts1", { exclusiveResources: ["port-3000"] })),
              ),
              b2: seq(
                step(aiDef("ws2", { workspace: "write_exclusive" })),
                step(toolDef("ts2", { exclusiveResources: ["port-3000"] })),
              ),
              b3: step(gateDef("gs_par")),
              obs: shadow(step(aiDef("ws_shadow", { workspace: "write_exclusive" }))),
            },
            { join: "all", maxConcurrent: 1 },
          ),
        );
        expect(doctor(irParSerial, BASE_CAST, PRIVATE_POLICY).map((d) => d.code)).toEqual([
          "SHADOW_WRITE_FORBIDDEN",
        ]);

        const irMapSeq = yield* compileGraph(
          map(
            { sourceId: "items" },
            seq(
              step(aiDef("mw_ok", { workspace: "write_exclusive" })),
              step(toolDef("mt_ok", { exclusiveResources: ["port-3000"] })),
              step(gateDef("mg_ok")),
            ),
            { keySelectorId: "id", maxItems: 3, maxConcurrent: 1 },
          ),
        );
        expect(doctor(irMapSeq, BASE_CAST, PRIVATE_POLICY)).toEqual([]);

        const irMapConc = yield* compileGraph(
          map(
            { sourceId: "items" },
            seq(
              step(aiDef("mw", { workspace: "write_exclusive" })),
              step(toolDef("mt", { exclusiveResources: ["port-3000"] })),
              step(gateDef("mg")),
            ),
            { keySelectorId: "id", maxItems: 3, maxConcurrent: 2 },
          ),
        );
        const codesMap = new Set(doctor(irMapConc, BASE_CAST, PRIVATE_POLICY).map((d) => d.code));
        expect(codesMap).toEqual(
          new Set([
            "PARALLEL_WRITE_CONFLICT",
            "EXCLUSIVE_RESOURCE_CONFLICT",
            "CONCURRENT_GATE_FORBIDDEN",
          ]),
        );
      }),
  );

  it.effect(
    "enforces vendor independence (including fallback & back-edges), cyclic fallback safety, ToS rules, and CLI matching",
    () =>
      Effect.gen(function* () {
        const ir = yield* compileGraph(
          seq(
            step(aiDef("prod", { station: "design_room", role: "@dev" })),
            step(aiDef("rev", { station: "council_room", role: "@rev" })),
            step(aiDef("unbound", { station: "forge", role: "@missing" })),
          ),
        );
        const nestedFallback: RoleBinding = {
          vendor: "google",
          cli: "codex",
          accountId: "g-1",
          model: "gemini",
          authProfile: "subscription",
          zdrVerified: false,
        };
        const badFallback: RoleBinding = {
          vendor: "anthropic",
          cli: "claude",
          accountId: "sub-2",
          model: "claude",
          authProfile: "subscription",
          zdrVerified: false,
          fallback: nestedFallback,
        };

        const badCast: Cast = {
          "@dev": {
            vendor: "anthropic",
            cli: "claude",
            accountId: "sub-1",
            model: "claude",
            authProfile: "subscription",
            zdrVerified: true,
          },
          "@rev": badFallback,
        };

        const policy: RepoPolicy = {
          visibility: "public",
          requireZdr: true,
          disallowVendors: ["google"],
        };

        const codes = new Set(doctor(ir, badCast, policy).map((d) => d.code));
        expect(codes).toEqual(
          new Set([
            "UNBOUND_ROLE",
            "VENDOR_CLI_MISMATCH",
            "MULTIPLE_SUBSCRIPTION_ACCOUNTS",
            "PUBLIC_REPO_SUBSCRIPTION_FORBIDDEN",
            "ZDR_REQUIRED",
            "DISALLOWED_VENDOR",
            "VENDOR_INDEPENDENCE_VIOLATION",
          ]),
        );

        // Cyclic fallback must not cause infinite recursion
        const cyclicBinding: RoleBinding & { fallback?: RoleBinding } = {
          vendor: "anthropic",
          cli: "claude",
          accountId: "sub-cyc",
          model: "claude",
          authProfile: "subscription",
          zdrVerified: true,
        };
        cyclicBinding.fallback = cyclicBinding;
        const singleIr = yield* compileGraph(step(aiDef("one")));
        expect(doctor(singleIr, { "@dev": cyclicBinding }, PRIVATE_POLICY)).toEqual([]);

        // Loop back-edge from forge to earlier council_room triggers VENDOR_INDEPENDENCE_VIOLATION
        const loopIndepIr = yield* compileGraph(
          loop(
            { id: "l_vi", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 },
            seq(
              step(aiDef("rev_first", { station: "council_room", role: "@same" })),
              step(aiDef("prod_later", { station: "forge", role: "@dev" })),
            ),
            { repeatOn: ["done"] },
          ),
        );
        const sameVendorCast: Cast = {
          "@dev": BASE_CAST["@dev"]!,
          "@same": BASE_CAST["@dev"]!,
        };
        expect(doctor(loopIndepIr, sameVendorCast, PRIVATE_POLICY).map((d) => d.code)).toEqual([
          "VENDOR_INDEPENDENCE_VIOLATION",
        ]);

        // Parallel branches without path between design_room and council_room do not violate independence
        const independentBranches = yield* compileGraph(
          par(
            {
              a: step(aiDef("d1", { station: "design_room", role: "@dev" })),
              b: step(aiDef("c1", { station: "council_room", role: "@same" })),
            },
            { join: "all" },
          ),
        );
        expect(doctor(independentBranches, sameVendorCast, PRIVATE_POLICY)).toEqual([]);
      }),
  );

  it.effect("validates OpenAI strict JSON schemas and forbidden node fields", () =>
    Effect.gen(function* () {
      expect(isStrictJsonSchema(null)).toBeDefined();
      expect(isStrictJsonSchema({ type: "string" })).toBeDefined();
      expect(isStrictJsonSchema({ type: "object" })).toBeDefined();
      expect(isStrictJsonSchema({ type: "object", additionalProperties: false })).toBeDefined();
      expect(
        isStrictJsonSchema({
          type: "object",
          properties: {},
          required: [],
          additionalProperties: false,
        }),
      ).toBeUndefined();
      expect(
        isStrictJsonSchema({
          type: "object",
          properties: {},
          required: ["extra"],
          additionalProperties: false,
        }),
      ).toBeDefined();
      expect(
        isStrictJsonSchema({
          type: "object",
          properties: { a: { type: "string" } },
          required: ["a", "a"],
          additionalProperties: false,
        }),
      ).toBeDefined();
      expect(
        isStrictJsonSchema({
          type: "object",
          properties: {},
          required: [],
          additionalProperties: false,
          not: { type: "null" },
        }),
      ).toBeDefined();
      expect(
        isStrictJsonSchema({
          type: "object",
          properties: { a: { $ref: "#/$defs/A" } },
          required: ["a"],
          additionalProperties: false,
          $defs: { A: { $ref: "#/$defs/A" } },
        }),
      ).toBeDefined();

      const msgCases: ReadonlyArray<readonly [unknown, string]> = [
        [null, "schema must be an object"],
        [{ type: "string" }, "root schema must have type: 'object'"],
        [
          { type: "object", additionalProperties: false, patternProperties: {} },
          "patternProperties",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { x: { $ref: "#/no" } },
            required: ["x"],
          },
          "unresolved $ref",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { x: { $ref: "#/$defs/Missing" } },
            required: ["x"],
          },
          "unresolved $ref",
        ],
        [
          { type: "object", additionalProperties: false, properties: { x: null }, required: ["x"] },
          "schema must be an object",
        ],
        [{ type: "object" }, "additionalProperties: false"],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { a: { type: "string" } },
            required: ["a", 1],
          },
          "required must be an array of strings",
        ],
        [
          { type: "object", additionalProperties: false, properties: "bad" },
          "properties must be an object",
        ],
        [
          { type: "object", additionalProperties: false, properties: { a: { type: "string" } } },
          "object schema must define required",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { a: { type: "string" } },
            required: [],
          },
          "property 'a' must be listed in required",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { a: { type: "string", properties: { k: { type: "string" } } } },
            required: ["a"],
          },
          "additionalProperties",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { a: { type: "string", items: { type: "object" } } },
            required: ["a"],
          },
          "additionalProperties",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { a: { type: "object", properties: { k: { type: "string" } } } },
            required: ["a"],
          },
          "additionalProperties",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { a: { properties: { k: { type: "string" } } } },
            required: ["a"],
          },
          "subschema must define type",
        ],
        [{ type: "object", additionalProperties: false, $defs: "bad" }, "$defs must be an object"],
        [
          { type: "object", additionalProperties: false, definitions: "bad" },
          "definitions must be an object",
        ],
        [
          { type: "object", additionalProperties: false, definitions: { B: { type: "object" } } },
          "additionalProperties",
        ],
        [
          {
            type: "object",
            properties: { x: { anyOf: "bad" } },
            required: ["x"],
            additionalProperties: false,
          },
          "anyOf must be an array",
        ],
        [
          { type: "object", additionalProperties: false, anyOf: [{ type: "string" }] },
          "type and anyOf cannot be combined in strict mode",
        ],
        [{ type: "object", additionalProperties: false, oneOf: "bad" }, "oneOf is not allowed"],
        [{ type: "object", additionalProperties: false, allOf: "bad" }, "allOf is not allowed"],
        [
          { type: "object", additionalProperties: false, prefixItems: "bad" },
          "prefixItems must be an array",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { s: { type: "string", additionalProperties: { type: "object" } } },
            required: ["s"],
          },
          "additionalProperties",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { a: { $ref: "#/$defs/A" } },
            required: ["a"],
            $defs: { A: { $ref: "#/$defs/A" } },
          },
          "unconditional $ref cycle",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { a: { type: "bogus" } },
            required: ["a"],
          },
          "invalid schema type 'bogus'",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { a: { type: [] } },
            required: ["a"],
          },
          "type array must not be empty",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { a: { type: ["string", "bogus"] } },
            required: ["a"],
          },
          "type array must contain valid JSON Schema types",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { a: { type: ["string", "string"] } },
            required: ["a"],
          },
          "type array must not contain duplicates",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { a: { type: 123 } },
            required: ["a"],
          },
          "type must be a string or array of strings",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            not: { type: "null" },
            properties: {},
            required: [],
          },
          "not is not allowed in strict mode",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { a: { anyOf: [] } },
            required: ["a"],
          },
          "anyOf must not be empty",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { a: { prefixItems: [] } },
            required: ["a"],
          },
          "prefixItems must not be empty",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { a: { $ref: 123 } },
            required: ["a"],
          },
          "unresolved $ref",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { a: { $ref: "#/$defs/A", type: "string" } },
            required: ["a"],
            $defs: { A: { type: "string" } },
          },
          "$ref cannot coexist with sibling validation keyword 'type'",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { a: { enum: [] } },
            required: ["a"],
          },
          "enum must be a non-empty array",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { a: { type: "string" } },
            required: ["a", "a"],
          },
          "required must not contain duplicates",
        ],
        [
          { type: "object", additionalProperties: false, properties: {} },
          "object schema must define required",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: {},
            required: ["extra"],
          },
          "required key 'extra' is not defined in properties",
        ],
        [
          {
            type: "object",
            additionalProperties: false,
            properties: { a: { type: "array" } },
            required: ["a"],
          },
          "array schema must define items or prefixItems",
        ],
      ];
      for (const [schema, substr] of msgCases) {
        expect(isStrictJsonSchema(schema)).toContain(substr);
      }
      expect(
        isStrictJsonSchema({
          type: "object",
          additionalProperties: false,
          properties: { t: { anyOf: [{ type: "null" }], prefixItems: [{ type: "string" }] } },
          required: ["t"],
        }),
      ).toBeUndefined();

      for (const [key, value] of [
        ["description", "d"],
        ["title", "t"],
        ["default", "x"],
        ["examples", ["x"]],
        ["$comment", "c"],
        ["deprecated", true],
        ["readOnly", true],
        ["writeOnly", true],
        ["$defs", {}],
        ["definitions", {}],
        ["$schema", "https://json-schema.org/draft/2020-12/schema"],
        ["$id", "x"],
        ["$anchor", "a"],
      ] as const) {
        expect(
          isStrictJsonSchema({
            type: "object",
            additionalProperties: false,
            $defs: { A: { type: "string" } },
            properties: { x: { $ref: "#/$defs/A", [key]: value } },
            required: ["x"],
          }),
        ).toBeUndefined();
      }

      for (const port of [
        "inconclusive",
        "reject",
        "rejected",
        "conflict",
        "blocked",
        "error",
        "amend",
        "pushback",
      ]) {
        const nonPassIr = yield* compileGraph(
          on(step(toolDef("tn", { exitCodePortMap: { "0": port } })), {
            [port]: step(shipDef("sn", ["chk-tn"])),
          }),
        );
        expect(doctor(nonPassIr, BASE_CAST, PRIVATE_POLICY).map((d) => d.code)).toContain(
          "UNKNOWN_REQUIRED_CHECK",
        );
      }

      const nestedParShip = yield* compileGraph(
        seq(
          par(
            {
              inner: par(
                { a: step(toolDef("t_in")), b: step(aiDef("a_in")) },
                { id: "p_in", join: "all" },
              ),
              c: step(aiDef("c_out")),
            },
            { id: "p_out", join: "all" },
          ),
          step(shipDef("s_nested", ["chk-t_in"])),
        ),
      );
      expect(doctor(nestedParShip, BASE_CAST, PRIVATE_POLICY)).toEqual([]);

      const nestedParOrderIr = yield* compileGraph(
        seq(
          par(
            {
              inner: par(
                { a: step(toolDef("t_ord")), b: step(aiDef("a_ord")) },
                { id: "p_ord_in", join: "all" },
              ),
              c: step(aiDef("c_ord")),
              d: step(aiDef("d_ord")),
            },
            { id: "p_ord_out", join: "all" },
          ),
          step(shipDef("s_ord", ["chk-t_ord"])),
        ),
      );
      expect(doctor(nestedParOrderIr, BASE_CAST, PRIVATE_POLICY)).toEqual([]);

      const loopBase = yield* compileGraph(
        loop(
          { id: "lb", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 },
          seq(step(aiDef("la")), step(aiDef("lb2"))),
          { repeatOn: ["done"] },
        ),
      );
      const baseLoop = loopBase.loops.lb!;
      for (const badLoop of [
        { ...baseLoop, maxHuman: -1 },
        { ...baseLoop, maxTotal: 1 },
        { ...baseLoop, stallFingerprints: 0 },
      ]) {
        const res = doctor({ ...loopBase, loops: { lb: badLoop } }, BASE_CAST, PRIVATE_POLICY);
        expect(res.map((d) => d.code)).toContain("INVALID_LOOP_BUDGET");
      }
      const wrongTargetBackEdge = doctor(
        {
          ...loopBase,
          edges: [
            ...loopBase.edges,
            {
              id: "bad_back",
              fromNodeId: "lb2",
              fromPort: "done",
              toNodeId: "lb2",
              isBackEdge: true,
              loopId: "lb",
            },
          ],
        },
        BASE_CAST,
        PRIVATE_POLICY,
      );
      expect(wrongTargetBackEdge.map((d) => d.code)).toContain("ILLEGAL_CYCLE");

      // Back-edge into loop starting with par must NOT trigger false ILLEGAL_CYCLE
      const parLoopIr = yield* compileGraph(
        loop(
          { id: "l_par", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 },
          par(
            {
              a: step(aiDef("pa")),
              b: step(toolDef("pb")),
            },
            { join: "all" },
          ),
          { repeatOn: ["fail"] },
        ),
      );
      expect(doctor(parLoopIr, BASE_CAST, PRIVATE_POLICY)).toEqual([]);

      const validIr = yield* compileGraph(seq(step(aiDef("a")), step(gateDef("g"))));
      const mutatedIr: GraphIR = {
        ...validIr,
        nodes: {
          a: {
            ...(validIr.nodes.a as Extract<GraphIR["nodes"][string], { readonly kind: "ai" }>),
            inputJsonSchema: { type: "object", properties: { x: { type: "string" } } },
            portJsonSchemas: { done: { type: "string" } },
            secrets: ["LEAK"],
          } as never,
          g: {
            ...validIr.nodes.g!,
            capabilities: ["github_ship"],
          } as never,
        },
      };
      const codes = new Set(doctor(mutatedIr, BASE_CAST, PRIVATE_POLICY).map((d) => d.code));
      expect(codes).toEqual(new Set(["STRICT_SCHEMA_INCOMPATIBLE", "FORBIDDEN_NODE_FIELD"]));
    }),
  );

  it.effect("reports MALFORMED_GRAPH_IR without throwing on corrupt raw GraphIR", () =>
    Effect.gen(function* () {
      const ir = yield* compileGraph(
        loop(
          { id: "l", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
          on(step(aiDef("a")), { done: step(aiDef("b")) }),
          { repeatOn: ["done"] },
        ),
      );
      const rawGhost: GraphIR = {
        ...ir,
        pars: {
          p: {
            id: "p",
            join: "all",
            entryNodeIds: ["a"],
            branches: [
              {
                name: "x",
                entryNodeIds: ["a"],
                exitNodeIds: ["a"],
                nodeIds: ["ghost"],
                shadow: false,
              },
            ],
          },
        },
        maps: {
          m: {
            id: "m",
            sourceId: "s",
            keySelectorId: "k",
            maxItems: 1,
            entryNodeIds: ["a"],
            exitNodeIds: ["a"],
            nodeIds: ["ghost"],
          },
        },
      };
      expect(doctor(rawGhost, BASE_CAST, PRIVATE_POLICY).map((d) => d.code)).toEqual([
        "MALFORMED_GRAPH_IR",
        "MALFORMED_GRAPH_IR",
      ]);

      const malformedSamples = [
        null,
        { v: 1, entryNodeIds: null, nodes: null, edges: null, loops: null, pars: null, maps: null },
        { ...ir, entryNodeIds: [] },
        {
          ...ir,
          maps: {
            m: {
              id: "m",
              sourceId: "   ",
              keySelectorId: "k",
              maxItems: 1,
              entryNodeIds: ["a"],
              exitNodeIds: [],
              nodeIds: ["a"],
            },
          },
        },
        {
          ...ir,
          entryNodeIds: [123],
        },
        {
          ...ir,
          nodes: {
            ...ir.nodes,
            bad_tool: {
              kind: "tool",
              id: "bad_tool",
              checkId: "c",
              command: ["check", "d"],
              label: "t",
              station: "lab_fast",
              exitCodePortMap: { "0": "pass", "1": 123 },
              covers: [],
              timeoutMs: 1,
            },
          },
        },
        {
          ...ir,
          nodes: {
            ...ir.nodes,
            bad_kind: { kind: "bogus", id: "bad_kind", portJsonSchemas: {}, requiredChecks: [] },
          },
        },
        {
          ...ir,
          loops: { l: { ...ir.loops.l!, id: 123 } },
        },
        {
          ...ir,
          pars: {
            p: {
              id: 123,
              join: "all",
              entryNodeIds: ["a"],
              branches: [
                {
                  name: "ok",
                  entryNodeIds: ["a"],
                  exitNodeIds: ["a"],
                  nodeIds: ["a"],
                  shadow: false,
                },
              ],
            },
          },
        },
        {
          ...ir,
          maps: {
            m: {
              id: 123,
              sourceId: "s",
              keySelectorId: "k",
              maxItems: 1,
              entryNodeIds: ["a"],
              exitNodeIds: [],
              nodeIds: ["a"],
            },
          },
        },
        {
          ...ir,
          pars: {
            p: {
              id: "p",
              join: "bogus",
              entryNodeIds: ["a"],
              branches: [
                {
                  name: "ok",
                  entryNodeIds: ["a"],
                  exitNodeIds: ["a"],
                  nodeIds: ["a"],
                  shadow: false,
                },
              ],
            },
          },
        },
        {
          ...ir,
          pars: {
            p: {
              id: "p",
              join: "all",
              entryNodeIds: ["a"],
              branches: [],
            },
          },
        },
        {
          ...ir,
          pars: {
            p: {
              id: "p",
              join: "all",
              entryNodeIds: ["a"],
              branches: [
                {
                  name: "ok",
                  entryNodeIds: ["a"],
                  exitNodeIds: ["a"],
                  nodeIds: ["a"],
                  shadow: false,
                },
                { name: "bad" },
              ],
            },
          },
        },
        {
          ...ir,
          loops: { l: { ...ir.loops.l!, nodeIds: null } },
          pars: { p: { id: "p", join: "all", entryNodeIds: ["a"], branches: "bad" } },
          maps: {
            m: {
              id: "m",
              sourceId: "",
              keySelectorId: "k",
              maxItems: 0,
              entryNodeIds: ["a"],
              exitNodeIds: [],
              nodeIds: ["a"],
            },
          },
        },
      ];
      for (const sample of malformedSamples) {
        const diags = doctor(sample as unknown as GraphIR, BASE_CAST, PRIVATE_POLICY);
        expect(diags.some((d) => d.code === "MALFORMED_GRAPH_IR")).toBe(true);
      }
      const nonStrEntry = doctor(
        { ...ir, entryNodeIds: [123 as never] },
        BASE_CAST,
        PRIVATE_POLICY,
      );
      expect(nonStrEntry.find((d) => d.code === "MALFORMED_GRAPH_IR")?.nodeId).toBeUndefined();

      const singleAi = yield* compileGraph(step(aiDef("only_ai")));
      expect(
        doctor(singleAi, null as never, PRIVATE_POLICY).some((d) => d.code === "UNBOUND_ROLE"),
      ).toBe(true);
      expect(
        doctor(singleAi, BASE_CAST, { visibility: "private", disallowVendors: 123 as never }),
      ).toEqual([]);
    }),
  );

  it.effect("validates every required NodeIR field and survives prototype-named keys", () =>
    Effect.gen(function* () {
      const ir = yield* compileGraph(
        seq(step(aiDef("a")), step(toolDef("t")), step(gateDef("g")), step(shipDef("s", []))),
      );
      const malformedIds = (nodes: Record<string, unknown>): ReadonlyArray<string | undefined> =>
        doctor({ ...ir, nodes } as unknown as GraphIR, BASE_CAST, PRIVATE_POLICY)
          .filter((d) => d.code === "MALFORMED_GRAPH_IR")
          .map((d) => d.nodeId);
      const variant = (base: string, patch: Record<string, unknown>): Record<string, unknown> => {
        const node: Record<string, unknown> = { ...ir.nodes[base]!, ...patch, id: "x" };
        for (const [k, v] of Object.entries(patch)) if (v === undefined) delete node[k];
        return node;
      };
      const good: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
        ...["design_room", "forge", "lab_fast", "lab_deep", "council_room"].map(
          (station) => ["a", { station }] as const,
        ),
        ...["empty", "readonly", "isolated_write", "write_exclusive"].map(
          (workspace) => ["a", { workspace }] as const,
        ),
        ["t", { station: "lab_deep", exclusiveResources: ["r"], timeoutMs: 0.5 }],
        ["s", { action: "enqueue_merge" }],
      ];
      for (const [base, patch] of good) {
        expect(malformedIds({ ...ir.nodes, x: variant(base, patch) })).toEqual([]);
      }
      const bad: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
        ["a", { label: 1 }],
        ["a", { station: "garage" }],
        ["a", { station: undefined }],
        ["a", { executorId: 1 }],
        ["a", { executorDigest: undefined }],
        ["a", { role: 1 }],
        ["a", { role: "constructor" }],
        ["a", { workspace: "rw" }],
        ["a", { inputJsonSchema: [] }],
        ["a", { portJsonSchemas: null }],
        ["a", { timeoutMs: 0 }],
        ["a", { timeoutMs: Number.POSITIVE_INFINITY }],
        ["a", { timeoutMs: "1000" }],
        ["t", { checkId: 1 }],
        ["t", { checkSpecDigest: undefined }],
        ["t", { exitCodePortMap: {} }],
        ["t", { exitCodePortMap: { "0": 1 } }],
        ["t", { covers: [1] }],
        ["t", { exclusiveResources: [1] }],
        ["t", { timeoutMs: -1 }],
        ["t", { timeoutMs: undefined }],
        ["g", { station: "forge" }],
        ["g", { portJsonSchemas: {} }],
        ["g", { portJsonSchemas: undefined }],
        ["s", { station: "forge" }],
        ["s", { action: "merge" }],
        ["s", { capabilities: "github_ship" }],
        ["s", { capabilities: [] }],
        ["s", { capabilities: ["github_ship", "github_ship"] }],
        ["s", { capabilities: ["other"] }],
        ["s", { requiredChecks: [1] }],
        ["s", { portJsonSchemas: [] }],
        ["s", { kind: "unknown" }],
      ];
      for (const [base, patch] of bad) {
        expect(malformedIds({ ...ir.nodes, x: variant(base, patch) })).toEqual(["x"]);
      }

      const loopIr = yield* compileGraph(
        loop(
          { id: "lp", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
          seq(step(aiDef("la")), step(aiDef("lb", { role: "@constructor" }))),
          { repeatOn: ["done"] },
        ),
      );
      const protoDiags = doctor(
        {
          ...loopIr,
          entryNodeIds: [...loopIr.entryNodeIds, "toString"],
          edges: loopIr.edges.map((e) => (e.isBackEdge ? { ...e, loopId: "constructor" } : e)),
          loops: { lp: { ...loopIr.loops.lp!, backEdgeIds: [] } },
        },
        BASE_CAST,
        PRIVATE_POLICY,
      );
      expect(protoDiags.map((d) => [d.code, d.nodeId])).toEqual([
        ["MALFORMED_GRAPH_IR", "toString"],
        ["ILLEGAL_CYCLE", "lb"],
        ["UNBOUND_ROLE", "lb"],
      ]);

      const asProto = (value: unknown, id: string): GraphIR =>
        JSON.parse(JSON.stringify(value).replaceAll(`"${id}"`, '"__proto__"')) as GraphIR;
      expect(
        doctor(asProto({ ...loopIr, nodes: loopIr.nodes }, "lp"), BASE_CAST, PRIVATE_POLICY).map(
          (d) => d.code,
        ),
      ).toEqual(["UNBOUND_ROLE"]);
      const single = yield* compileGraph(step(aiDef("nx")));
      expect(doctor(asProto(single, "nx"), BASE_CAST, PRIVATE_POLICY)).toEqual([]);
      const parGate = yield* compileGraph(
        par({ b1: step(gateDef("pg")), b2: step(aiDef("pa")) }, { id: "pp", join: "all" }),
      );
      expect(doctor(asProto(parGate, "pp"), BASE_CAST, PRIVATE_POLICY).map((d) => d.code)).toEqual([
        "CONCURRENT_GATE_FORBIDDEN",
      ]);
      const mapGate = yield* compileGraph(
        map({ sourceId: "items" }, step(gateDef("mg")), {
          id: "mm",
          keySelectorId: "id",
          maxItems: 2,
          maxConcurrent: 2,
        }),
      );
      expect(doctor(asProto(mapGate, "mm"), BASE_CAST, PRIVATE_POLICY).map((d) => d.code)).toEqual([
        "CONCURRENT_GATE_FORBIDDEN",
      ]);
    }),
  );

  it.effect("CONFLICTING_CHECK_SPEC names the checkId and every tool that shares it", () =>
    Effect.gen(function* () {
      const ir = yield* compileGraph(
        seq(
          step(toolDef("b", { checkId: "c" })),
          step(toolDef("a", { checkId: "c", command: ["check", "other"] })),
        ),
      );
      expect(doctor(ir, BASE_CAST, PRIVATE_POLICY)).toEqual(
        ["a", "b"].map((nodeId) => ({
          code: "CONFLICTING_CHECK_SPEC",
          severity: "error",
          message:
            "checkId 'c' has differing checkSpecDigest, exitCodePortMap or covers across tools a, b",
          nodeId,
          checkId: "c",
        })),
      );
    }),
  );

  it.effect("UNKNOWN_PORT and UNKNOWN_REQUIRED_CHECK carry their port and checkId", () =>
    Effect.gen(function* () {
      const ir = yield* compileGraph(seq(step(toolDef("t")), step(shipDef("s", ["c"]))));
      const diags = doctor(
        {
          ...ir,
          edges: [
            ...ir.edges,
            { id: "e_xx", fromNodeId: "t", fromPort: "xx", toNodeId: "s", isBackEdge: false },
          ],
        },
        BASE_CAST,
        PRIVATE_POLICY,
      );
      expect(
        diags.map(({ code, nodeId, edgeId, port, checkId }) => ({
          code,
          nodeId,
          edgeId,
          port,
          checkId,
        })),
      ).toEqual([
        { code: "UNKNOWN_PORT", nodeId: "t", edgeId: "e_xx", port: "xx", checkId: undefined },
        {
          code: "UNKNOWN_REQUIRED_CHECK",
          nodeId: "s",
          edgeId: undefined,
          port: undefined,
          checkId: "c",
        },
      ]);
    }),
  );
});

describe("doctor: joins and shadows (M4-1a, D5, D6)", () => {
  const codes = (flow: Parameters<typeof compileGraph>[0]) =>
    compileGraph(flow).pipe(
      Effect.map((ir) =>
        doctor(ir, BASE_CAST, PRIVATE_POLICY).map((d) => [d.code, d.nodeId ?? null]),
      ),
    );
  const many = (id: string, ports: ReadonlyArray<string>) =>
    step(aiDef(id, { portJsonSchemas: Object.fromEntries(ports.map((p) => [p, STRICT_OBJ])) }));
  const ro = (id: string) => step(aiDef(id));
  const LOOP = { id: "L", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 };

  it.effect("refuses a join or a map whose exits of one kind lead to different places", () =>
    Effect.gen(function* () {
      const bad: ReadonlyArray<readonly [string, Parameters<typeof compileGraph>[0]]> = [
        [
          "advancing",
          on(par({ a: many("a", ["x"]), b: many("b", ["y"]) }, { id: "P", join: "all" }), {
            x: ro("tx"),
            y: ro("ty"),
          }),
        ],
        [
          "failing",
          on(par({ a: many("a", ["fail"]), b: many("b", ["reject"]) }, { id: "P", join: "all" }), {
            fail: ro("tx"),
            reject: ro("ty"),
          }),
        ],
        [
          "a back edge and a way on",
          loop(
            LOOP,
            on(
              par({ a: many("a", ["fail"]), b: many("b", ["reject"]) }, { id: "P", join: "all" }),
              { reject: ro("ty") },
            ),
            { repeatOn: ["fail"] },
          ),
        ],
        [
          "an any-join one of whose branches ends the run",
          on(par({ a: many("a", ["x"]), b: many("b", ["y"]) }, { id: "P", join: "any" }), {
            x: ro("tx"),
          }),
        ],
        [
          "a map",
          on(
            map({ sourceId: "i" }, many("a", ["x", "y"]), {
              id: "M",
              keySelectorId: "id",
              maxItems: 2,
            }),
            { x: ro("tx"), y: ro("ty") },
          ),
        ],
      ];
      for (const [name, flow] of bad) {
        expect([name, yield* codes(flow)]).toEqual([name, [["AMBIGUOUS_JOIN_EXIT", "a"]]]);
      }
      const good = [
        // One place per kind: on for a pass, elsewhere for a failure.
        on(par({ a: step(toolDef("a")), b: step(toolDef("b")) }, { join: "all" }), {
          pass: ro("tx"),
          fail: ro("ty"),
        }),
        // An all-join takes every branch's exits, so the unwired one changes nothing.
        on(par({ a: many("a", ["x"]), b: many("b", ["y"]) }, { join: "all" }), { x: ro("tx") }),
        // Choices inside a branch are no exits of the join, nor is a shadow's way out.
        par(
          {
            a: on(many("a", ["x", "y"]), { x: ro("tx"), y: ro("ty") }),
            b: ro("b"),
            sh: shadow(many("sh", ["x", "y"])),
          },
          { join: "any" },
        ),
        // Both fall back into the same loop, one of them from a loop of its own.
        loop(
          LOOP,
          par({ a: many("a", ["done", "fail"]), b: many("b", ["done", "fail"]) }, { join: "all" }),
          { repeatOn: ["fail"] },
        ),
        par(
          { a: loop(LOOP, many("a", ["done", "fail"]), { repeatOn: ["fail"] }), b: ro("b") },
          { join: "all" },
        ),
      ];
      for (const flow of good) expect(yield* codes(flow)).toEqual([]);
    }),
  );

  it.effect("audit B2: sees past a shadow inside a branch to an exit that goes nowhere", () =>
    Effect.gen(function* () {
      const flow = (join: "any" | "all") =>
        on(
          par(
            { a: seq(many("a", ["x"]), shadow(ro("sh"))), b: many("b", ["y"]) },
            { id: "P", join },
          ),
          { y: ro("ty") },
        );
      expect(yield* codes(flow("any"))).toEqual([["AMBIGUOUS_JOIN_EXIT", "a"]]);
      expect(yield* codes(flow("all"))).toEqual([]);
      // The whole join inside a shadow: its own exits still count.
      expect(yield* codes(par({ m: ro("m"), out: shadow(flow("any")) }, { join: "all" }))).toEqual([
        ["AMBIGUOUS_JOIN_EXIT", "a"],
      ]);
      // A choice made inside the branch goes somewhere, shadow or not.
      const inner = on(seq(many("a", ["x"]), shadow(ro("sh"))), { x: many("t", ["y"]) });
      expect(
        yield* codes(on(par({ a: inner, b: many("b", ["y"]) }, { join: "any" }), { y: ro("ty") })),
      ).toEqual([]);
    }),
  );

  // Codex audit of 837f5dc: a serial map shipped every item on one approval, and a serial
  // all-join failed the run after its ship had gone out.
  it.effect("refuses a ship in any par or map, serial or not, at any depth", () =>
    Effect.gen(function* () {
      const s = step(shipDef("z", []));
      const M = { id: "M", keySelectorId: "id", maxItems: 2 };
      const refused = [["SHIP_BEFORE_JOIN_FORBIDDEN", "z"]];
      for (const serial of [{}, { maxConcurrent: 1 }]) {
        for (const join of ["all", "any", "allSettled"] as const) {
          expect(yield* codes(par({ r: ro("r"), s }, { join, ...serial }))).toEqual(refused);
        }
        const mapped = map({ sourceId: "i" }, seq(ro("r"), s), { ...M, ...serial });
        expect(yield* codes(mapped)).toEqual(refused);
        // One diagnostic per ship, however many containers hold it.
        const held = loop(LOOP, seq(many("p", ["done", "fail"]), mapped), { repeatOn: ["fail"] });
        expect(yield* codes(par({ q: ro("q"), held }, { join: "all", ...serial }))).toEqual(
          refused,
        );
      }
    }),
  );

  it.effect("allows a ship after the join, after a map and inside a loop with its Gate", () =>
    Effect.gen(function* () {
      const s = step(shipDef("z", []));
      const g = step(gateDef("g"));
      const M = { id: "M", keySelectorId: "id", maxItems: 2 };
      for (const serial of [{}, { maxConcurrent: 1 }]) {
        const joined = par({ a: ro("a"), b: ro("b") }, { join: "all", ...serial });
        expect(yield* codes(seq(joined, g, s))).toEqual([]);
        expect(yield* codes(seq(g, joined, s))).toEqual([]);
        expect(
          yield* codes(seq(map({ sourceId: "i" }, ro("r"), { ...M, ...serial }), g, s)),
        ).toEqual([]);
      }
      const t = many("t", ["done", "fail"]);
      expect(yield* codes(loop(LOOP, seq(g, s, t), { repeatOn: ["fail"] }))).toEqual([]);
      expect(yield* codes(seq(g, loop(LOOP, seq(t, s), { repeatOn: ["fail"] })))).toEqual([]);
      // Only a ship that went out spends the approval: a conflict may be tried again.
      expect(yield* codes(seq(g, loop(LOOP, s, { repeatOn: ["conflict"] })))).toEqual([]);
      expect(yield* codes(seq(g, s, step(gateDef("g2")), step(shipDef("z2", []))))).toEqual([]);
    }),
  );

  it.effect("refuses a second ship that may go out with no Gate since the first", () =>
    Effect.gen(function* () {
      const s = step(shipDef("z", []));
      const s2 = step(shipDef("z2", []));
      const g = step(gateDef("g"));
      const g2 = step(gateDef("g2"));
      const t = many("t", ["done", "fail"]);
      const M = { id: "M", keySelectorId: "id", maxItems: 2, maxConcurrent: 1 };
      const again = (body: Parameters<typeof loop>[1]) => loop(LOOP, body, { repeatOn: ["fail"] });
      const settled = par({ a: seq(t, g2), b: ro("b") }, { join: "allSettled", maxConcurrent: 1 });
      for (const [flow, id] of [
        [seq(g, again(seq(s, t))), "z"],
        [seq(g, again(seq(s, t, g2))), "z"],
        [seq(g, s, s2), "z2"],
        [seq(g, s, ro("r"), s2), "z2"],
        // The Gate of an empty map, or after a failure a join absorbs, never opens.
        [seq(g, s, map({ sourceId: "i" }, g2, M), s2), "z2"],
        [seq(g, s, settled, s2), "z2"],
      ] as const) {
        expect(yield* codes(flow)).toEqual([["REPEATED_SHIP_FORBIDDEN", id]]);
      }
    }),
  );

  it.effect("refuses a main-line write under an any or quorum join, serial or nested", () =>
    Effect.gen(function* () {
      const w = step(aiDef("w", { workspace: "write_exclusive" }));
      for (const join of ["any", "quorum"] as const) {
        for (const serial of [{}, { maxConcurrent: 1 }]) {
          const quorum = join === "quorum" ? { quorum: 1 } : {};
          const flow = par(
            { w: par({ w, x: ro("x") }, { join: "all" }), r: ro("r") },
            { join, ...quorum, ...serial },
          );
          expect(yield* codes(flow)).toEqual([["PARALLEL_WRITE_CONFLICT", "w"]]);
        }
      }
      expect(
        yield* codes(
          par(
            { w: step(aiDef("w", { workspace: "isolated_write" })), r: ro("r") },
            { join: "any" },
          ),
        ),
      ).toEqual([]);
      expect(yield* codes(par({ w, r: ro("r") }, { join: "allSettled" }))).toEqual([]);
    }),
  );

  describe("a branch of an unopposed join", () => {
    const rev = (id: string, ports: ReadonlyArray<string> = ["approved", "rejected"]) =>
      step(
        aiDef(id, {
          station: "council_room",
          role: "@rev",
          portJsonSchemas: Object.fromEntries(ports.map((port) => [port, STRICT_OBJ])),
        }),
      );
    const U = (branches: Record<string, Flow>, more: object = {}) =>
      par(branches, { id: "U", join: "unopposed", ...more });
    const each = (body: Flow, more: object = {}) =>
      map({ sourceId: "i" }, body, { id: "M", keySelectorId: "id", maxItems: 2, ...more });
    const REFUSED = "INVALID_COUNCIL_BRANCH";
    /** The codes, each once: a council around another says the same of what is in both. */
    const once = (flow: Flow) =>
      Effect.map(codes(flow), (all) =>
        all.filter(([a, b], i) => all.findIndex(([c, d]) => a === c && b === d) === i),
      );
    const again = (body: Flow) => loop(LOOP, body, { repeatOn: ["rejected"] });

    it.effect("holds no map and no par of another join, in turn or not, at any depth", () =>
      Effect.gen(function* () {
        for (const serial of [{}, { maxConcurrent: 1 }]) {
          for (const join of ["all", "allSettled", "any", "quorum"] as const) {
            const quorum = join === "quorum" ? { quorum: 1 } : {};
            const two = par({ p: rev("p"), q: rev("q") }, { join, ...quorum, ...serial });
            for (const held of [
              two,
              seq(ro("o"), two),
              U({ y: two }, { id: "V" }),
              seq(two, rev("r")),
            ])
              expect([join, yield* once(U({ x: held, z: rev("z") }))]).toEqual([
                join,
                [[REFUSED, "p"]],
              ]);
          }
          for (const held of [each(rev("p"), serial), seq(each(rev("p"), serial), rev("r"))])
            expect(yield* codes(U({ x: held, z: rev("z") }, serial))).toEqual([[REFUSED, "p"]]);
        }
        // The par a shadow behind a step makes is one of them.
        expect(yield* codes(U({ x: seq(rev("p"), shadow(ro("s"))), z: rev("z") }))).toEqual([
          [REFUSED, "s"],
        ]);
      }),
    );

    it.effect("goes on by a review alone, not by a check, a Gate or another AI", () =>
      Effect.gen(function* () {
        const t = step(toolDef("t"));
        for (const serial of [{}, { maxConcurrent: 1 }]) {
          for (const [held, id] of [
            [t, "t"],
            [ro("o"), "o"],
            [seq(rev("p"), t), "t"],
            [on(seq(t, rev("p")), { fail: ro("fix") }), "fix"],
            [seq(rev("p"), ro("o")), "o"],
            [seq(U({ y: rev("p") }, { id: "V" }), t), "t"],
            [U({ y: t }, { id: "V" }), "t"],
          ] as const)
            expect([id, yield* once(U({ x: held, z: rev("z") }, serial))]).toEqual([
              id,
              [[REFUSED, id]],
            ]);
        }
        const gated = U(
          { x: seq(rev("p"), step(gateDef("g"))), z: rev("z") },
          { maxConcurrent: 1 },
        );
        expect(
          (yield* codes(loop(LOOP, gated, { repeatOn: ["pushback"] }))).map(([c]) => c),
        ).toEqual([REFUSED]);
        const wired = seq(U({ x: t, z: rev("z") }), ro("n"));
        expect(yield* codes(wired)).toEqual([[REFUSED, "t"]]);
        // An advancing port that an outer loop goes round by is a way out as well.
        const round = U({ x: many("o", ["more"]), z: rev("z") });
        expect(yield* codes(loop(LOOP, round, { repeatOn: ["more"] }))).toEqual([[REFUSED, "o"]]);
      }),
    );

    it.effect("may check first, and again, hold another and be held by anything", () =>
      Effect.gen(function* () {
        const t = step(toolDef("t"));
        const V = (more: object = {}) => U({ y: rev("p"), w: rev("q") }, { id: "V", ...more });
        for (const serial of [{}, { maxConcurrent: 1 }])
          for (const held of [
            rev("p"),
            rev("p", ["approved", "fine", "rejected"]),
            seq(t, ro("o"), rev("p")),
            // What comes before any review may be done again, or in another way.
            loop(LOOP, seq(t, ro("o"), rev("p")), { repeatOn: ["fail"] }),
            loop(LOOP, seq(t, V(serial)), { repeatOn: ["fail"] }),
            on(seq(t, rev("p")), { fail: seq(ro("o"), rev("q")) }),
            V(serial),
            seq(V(serial), rev("r")),
            // A port its own loop goes round by leads out of nothing.
            loop(LOOP, on(many("o", ["more", "done"]), { done: rev("p") }), { repeatOn: ["more"] }),
          ]) {
            const flow = U(
              { x: held, z: rev("z"), s: shadow(each(par({ a: ro("s1") }, { join: "all" }))) },
              serial,
            );
            expect(yield* codes(flow)).toEqual([]);
          }
        const shadowed = U(
          { y: rev("p"), s: shadow(par({ a: ro("a") }, { join: "any" })) },
          { id: "V" },
        );
        expect(yield* codes(U({ x: shadowed, z: rev("z") }))).toEqual([]);
        const one = U({ x: rev("p"), z: rev("z") });
        for (const flow of [
          each(one),
          par({ a: one, b: ro("b") }, { join: "all" }),
          par({ a: one, b: ro("b") }, { join: "allSettled" }),
          again(one),
        ])
          expect(yield* codes(flow)).toEqual([]);
      }),
    );

    it.effect("lets no review's no be answered or asked again in it (audit P1)", () =>
      Effect.gen(function* () {
        const V = () => U({ y: rev("p"), w: ro2 }, { id: "V" });
        const ro2 = seq(ro("o"), rev("q"));
        for (const serial of [{}, { maxConcurrent: 1 }])
          for (const [held, ...ids] of [
            [again(rev("p")), "p"],
            [on(rev("p"), { rejected: rev("q") }), "p"],
            [again(seq(ro("o"), rev("p"))), "p"],
            [again(V()), "p", "q"],
            [on(V(), { rejected: rev("r") }), "p", "q"],
            [U({ y: again(rev("p")) }, { id: "V" }), "p"],
          ] as const) {
            const all = yield* once(U({ x: held, z: rev("z") }, serial));
            expect(all).toEqual(ids.map((id) => [REFUSED, id]));
            // Nor where what is around it goes round by the same port.
            const outer = loop({ ...LOOP, id: "O" }, U({ x: held, z: rev("z") }, serial), {
              repeatOn: ["rejected"],
            });
            expect(yield* once(outer)).toEqual(all);
          }
      }),
    );

    it.effect("goes back over no review that has answered, whatever sends it back", () =>
      Effect.gen(function* () {
        const t = step(toolDef("t"));
        const back = (body: Flow, port = "fail") => loop(LOOP, body, { repeatOn: [port] });
        for (const [held, id] of [
          [back(seq(rev("p"), t, rev("q"))), "t"],
          [back(U({ y: rev("p"), w: seq(t, rev("q")) }, { id: "V" })), "t"],
          [back(rev("p", ["approved", "more"]), "more"), "p"],
        ] as const)
          expect(yield* once(U({ x: held, z: rev("z") }))).toEqual([[REFUSED, id]]);
        // One a shadow holds says nothing, and neither does one before the loop.
        const watched = U({ y: seq(t, rev("q")), s: shadow(rev("p")) }, { id: "V" });
        for (const held of [back(watched), seq(rev("r"), back(seq(t, rev("p"))))])
          expect(yield* codes(U({ x: held, z: rev("z") }))).toEqual([]);
      }),
    );

    it.effect("is there: one of shadows alone hears nobody", () =>
      Effect.gen(function* () {
        const graph = yield* compileGraph(U({ x: rev("p"), z: rev("z") }));
        const { U: u } = graph.pars;
        const hidden = u!.branches.map((b) => ({ ...b, shadow: true, exitNodeIds: [] }));
        const bad = { ...graph, pars: { U: { ...u!, branches: hidden } } };
        expect(doctor(bad, BASE_CAST, PRIVATE_POLICY).map((d) => [d.code, d.nodeId])).toEqual([
          [REFUSED, "p"],
        ]);
      }),
    );
  });

  it.effect("refuses a Gate or a ship in a shadow at any depth, even in a serial par", () =>
    Effect.gen(function* () {
      for (const inner of [step(gateDef("z")), step(shipDef("z", []))]) {
        const deep = seq(
          ro("o"),
          loop(LOOP, seq(many("p", ["done", "fail"]), inner), { repeatOn: ["fail"] }),
        );
        expect(
          yield* codes(
            par({ m: ro("m"), sh: shadow(seq(ro("q"), inner)) }, { join: "all", maxConcurrent: 1 }),
          ),
        ).toEqual([["SHADOW_SIDE_EFFECT_FORBIDDEN", "z"]]);
        const nested = yield* compileGraph(
          par(
            {
              m: ro("m"),
              sh: shadow(par({ n: ro("n"), sh2: shadow(deep) }, { join: "all", maxConcurrent: 1 })),
            },
            { join: "all", maxConcurrent: 1 },
          ),
        );
        // One diagnostic per node, however many shadows hold it.
        expect(
          doctor(nested, BASE_CAST, PRIVATE_POLICY).filter(
            (d) => d.code === "SHADOW_SIDE_EFFECT_FORBIDDEN",
          ),
        ).toHaveLength(1);
      }
    }),
  );

  describe("showsChange on ai nodes", () => {
    it.effect(
      "allows showsChange: true on a readonly ai node and keeps digest identical when absent",
      () =>
        Effect.gen(function* () {
          const plain = yield* compileGraph(step(aiDef("judge", { workspace: "readonly" })));
          const undef = yield* compileGraph(
            step(aiDef("judge", { workspace: "readonly", showsChange: undefined })),
          );
          expect(undef.graphDigest).toBe(plain.graphDigest);
          expect("showsChange" in plain.nodes.judge!).toBe(false);

          const withChange = yield* compileGraph(
            step(aiDef("judge", { workspace: "readonly", showsChange: true })),
          );
          expect(doctor(withChange, BASE_CAST, PRIVATE_POLICY)).toEqual([]);
        }),
    );

    it.effect(
      "rejects showsChange on non-readonly workspaces, non-true values, and non-ai nodes",
      () =>
        Effect.gen(function* () {
          for (const workspace of ["empty", "isolated_write", "write_exclusive"] as const) {
            const ir = yield* compileGraph(step(aiDef("judge", { workspace, showsChange: true })));
            const diag = doctor(ir, BASE_CAST, PRIVATE_POLICY).map((d) => [d.code, d.nodeId]);
            expect(diag).toContainEqual(["INVALID_SHOWS_CHANGE", "judge"]);
          }
          for (const bad of [false, "true", 1]) {
            const ir = yield* compileGraph(
              step(
                aiDef("judge", {
                  workspace: "readonly",
                  showsChange: bad as unknown as true,
                }),
              ),
            );
            const diag = doctor(ir, BASE_CAST, PRIVATE_POLICY).map((d) => [d.code, d.nodeId]);
            expect(diag).toContainEqual(["INVALID_SHOWS_CHANGE", "judge"]);
          }
          const gateIr = yield* compileGraph(step(gateDef("g")));
          const badGateIr: GraphIR = {
            ...gateIr,
            nodes: {
              ...gateIr.nodes,
              g: { ...gateIr.nodes.g!, showsChange: true } as unknown as GraphIR["nodes"][string],
            },
          };
          const diag = doctor(badGateIr, BASE_CAST, PRIVATE_POLICY).map((d) => [d.code, d.nodeId]);
          expect(diag).toContainEqual(["INVALID_SHOWS_CHANGE", "g"]);
        }),
    );
  });
});
