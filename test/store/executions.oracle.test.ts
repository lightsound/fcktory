import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import { Effect, Option, Result, Schema } from "effect";
import { TestClock } from "effect/testing";
import type { Seg } from "../../src/schema/types.ts";
import { withStore } from "../support/harness.ts";
import { created } from "../support/created.ts";

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

type Action = "seal:pass" | "seal:fail" | "reject" | "expire";

interface Plan {
  readonly max: 1 | 2;
  readonly actions: ReadonlyArray<Action>;
}

const ACTIONS: ReadonlyArray<Action> = ["seal:pass", "seal:fail", "reject", "expire"];
const SCOPE: ReadonlyArray<Seg> = [{ kind: "loop", node: "fix", iteration: 1, humanRound: 0 }];
const PORTS = { pass: { type: "object" }, fail: { type: "object", required: ["reason"] } };
const EXPIRES_AT = 100;

const sequences = (length: number): ReadonlyArray<ReadonlyArray<Action>> =>
  length === 0
    ? [[]]
    : sequences(length - 1).flatMap((plan) =>
        plan.length === length - 1 ? [plan, ...ACTIONS.map((a) => [...plan, a])] : [plan],
      );

const histories: ReadonlyArray<Plan> = ([1, 2] as const).flatMap((max) =>
  (
    [
      ...sequences(2),
      ["reject", "reject", "seal:pass"],
      ["reject", "seal:fail", "seal:pass"],
      ["reject", "reject", "reject"],
      ["seal:pass", "expire", "reject"],
    ] satisfies ReadonlyArray<ReadonlyArray<Action>>
  ).map((actions) => ({ max, actions })),
);

const model = (plan: Plan) => {
  let status = "running";
  let failures = 0;
  let now = 0;
  const events: Array<unknown> = [];
  const outcomes = plan.actions.map((action) => {
    if (action === "expire") {
      now = EXPIRES_AT;
      return null;
    }
    const live = status === "running" && now < EXPIRES_AT;
    if (!live) return { accepted: false, reason: "not_running" };
    if (action === "reject") {
      failures += 1;
      if (failures < plan.max) {
        return { accepted: false, errors: ["bad"], remaining: plan.max - failures };
      }
      status = "failed";
      events.push({ type: "node.failed", data: { failure: "schema_unmet" } });
      return { accepted: false, reason: "schema_unmet", errors: ["bad"] };
    }
    const port = action.slice(5);
    status = "sealing";
    events.push({ type: "exec.sealing", data: { port, output: { port } } });
    return { accepted: true, port };
  });
  return {
    outcomes,
    row: { status, failures },
    events: events.map((e, i) => ({
      ...(e as object),
      seq: i + 5,
      scope: SCOPE,
      nodeId: "impl",
      execId: "x",
    })),
    ports: PORTS,
    unknownPorts: null,
  };
};

oracleProperty({
  id: "submit-seal",
  law: {
    statement:
      "An execution of a claimed attempt (node.queued and node.started first, as the driver does) accepts exactly one valid submission while it is running and before expiresAt: that one moves it to sealing and appends exec.sealing(port, output) with its scope, node and exec id; every later, expired or failed-execution submission is refused not_running without effect; each schema failure of a live execution is counted, answered with the remaining attempts while below the limit, and at the limit fails the execution and appends node.failed(schema_unmet).",
    authority: "M1 Phase 2 brief §1-6 and docs/technical-decisions.md v3→v4 #2 / #3",
    limits:
      "One execution, limits 1 and 2, at most three actions; expiry is the clock reaching expiresAt.",
  },
  histories: { enumerated: histories, states: ["sealed", "schema_unmet", "expired"] },
  label: (plan) => `max ${plan.max}: ${plan.actions.join(",") || "(none)"}`,
  reached: (plan) => {
    const { outcomes, row } = model(plan);
    return [
      ...(row.status === "sealing" ? ["sealed"] : []),
      ...(row.status === "failed" ? ["schema_unmet"] : []),
      ...(plan.actions.includes("expire") && outcomes.some((o) => o !== null) ? ["expired"] : []),
    ];
  },
  model,
  driver: async (plan, observe) => {
    try {
      const executions = await import("../../src/store/executions.ts");
      const { append } = await import("../../src/store/events.ts");
      const { WriteSql } = await import("../../src/store/sql.ts");
      observe(
        "exec",
        await withStore(
          Effect.gen(function* () {
            // The attempt is claimed first: only a running attempt can fail (contract audit B4).
            const claim = { scope: SCOPE, nodeId: "impl", execId: "x", attempt: 1, data: {} };
            yield* append("r", [
              created(),
              { type: "run.started", scope: [], data: {} },
              { type: "node.queued", ...claim },
              { type: "node.started", ...claim },
            ]);
            yield* executions.openExecution({
              execId: "x",
              runId: "r",
              nodeId: "impl",
              scope: SCOPE,
              ports: PORTS,
              maxSchemaFailures: plan.max,
              expiresAt: EXPIRES_AT,
            });
            const outcomes: Array<unknown> = [];
            for (const action of plan.actions) {
              if (action === "expire") {
                yield* TestClock.setTime(EXPIRES_AT);
                outcomes.push(null);
              } else if (action === "reject") {
                outcomes.push(yield* executions.rejectSubmission("x", ["bad"]));
              } else {
                const port = action.slice(5);
                outcomes.push(yield* executions.seal("x", port, { port }));
              }
            }
            const sql = yield* WriteSql;
            const [row] = yield* sql<{ status: string; failures: number }>`
              SELECT status, schema_failures AS failures FROM executions WHERE exec_id = 'x'`;
            const logged = yield* sql<{ json: string }>`
              SELECT envelope_json AS json FROM events WHERE seq > 4 ORDER BY seq`;
            return JSON.parse(
              JSON.stringify({
                outcomes,
                row,
                events: logged.map(({ json }) => {
                  const { type, data, seq, scope, nodeId, execId } = JSON.parse(json);
                  return { type, data, seq, scope, nodeId, execId };
                }),
                ports: Option.getOrNull(yield* executions.readPorts("x")),
                unknownPorts: Option.getOrNull(yield* executions.readPorts("nope")),
              }),
            );
          }),
        ),
      );
    } catch (error) {
      observe("exec", { error: String(error) });
    }
  },
  check: (_plan, trace, expected) =>
    differs("exec", "seal", valueAt(trace, "exec"), JSON.parse(JSON.stringify(expected))) ?? pass,
  owns: ["src/store/executions.ts"],
});

interface SchemaPlan {
  readonly name: string;
  readonly schema: unknown;
  readonly valid: boolean;
  readonly sample?: unknown;
  readonly mentions?: string;
  /**
   * Add `x-data` and `examples` annotations nested 12000 arrays deep in the driver (the
   * framework cannot encode such a history value).
   */
  readonly deepAnnotations?: boolean;
}

/** The plan's schema, with its deep annotations added when it asks for them. */
const schemaOfPlan = (plan: SchemaPlan): Record<string, unknown> => {
  const schema = plan.schema as Record<string, unknown>;
  if (plan.deepAnnotations !== true) return schema;
  const deep = (): unknown => JSON.parse(`${"[".repeat(12000)}0${"]".repeat(12000)}`);
  return { ...schema, "x-data": deep(), examples: [deep()] };
};

const schemaPlans: ReadonlyArray<SchemaPlan> = [
  {
    name: "valid-closed-pattern-ref",
    schema: {
      $defs: { Tag: { type: "string", pattern: "^[a-z]+$" } },
      type: "object",
      properties: {
        tag: { $ref: "#/$defs/Tag" },
        items: { type: "array", items: { type: "integer" } },
      },
      additionalProperties: false,
      required: ["tag"],
    },
    valid: true,
    sample: { tag: "abc", items: [1] },
  },
  {
    name: "valid-type-array-anyof",
    schema: { anyOf: [{ type: ["string", "null"] }, { type: "boolean" }] },
    valid: true,
    sample: "ok",
  },
  {
    name: "null-schema",
    schema: null,
    valid: false,
    mentions: "port schema must be an object",
  },
  {
    name: "non-object-schema",
    schema: "bad",
    valid: false,
    mentions: "port schema must be an object",
  },
  { name: "array-schema", schema: [], valid: false },
  { name: "unknown-type", schema: { type: "strng" }, valid: false, mentions: '"strng"' },
  { name: "empty-type-array", schema: { type: [] }, valid: false },
  { name: "bad-type-in-array", schema: { type: ["string", "strng"] }, valid: false },
  { name: "non-string-type-in-array", schema: { type: [1] }, valid: false },
  { name: "invalid-pattern", schema: { type: "string", pattern: "[invalid" }, valid: false },
  { name: "unresolved-ref", schema: { $ref: "#/$defs/Missing" }, valid: false },
  {
    name: "nested-bad-property-type",
    schema: { type: "object", properties: { ok: { type: "string" }, bad: { type: "strng" } } },
    valid: false,
  },
  {
    name: "nested-bad-$defs",
    schema: { $defs: { A: { type: "strng" } }, type: "object" },
    valid: false,
  },
  {
    name: "nested-bad-definitions",
    schema: { definitions: { A: { type: "strng" } }, type: "object" },
    valid: false,
  },
  {
    name: "nested-bad-patternProperties",
    schema: { type: "object", patternProperties: { "^a": { type: "strng" } } },
    valid: false,
  },
  {
    name: "closed-bad-patternProperties",
    schema: {
      type: "object",
      additionalProperties: false,
      patternProperties: { "^a": { type: "strng" } },
    },
    valid: false,
  },
  {
    name: "nested-bad-anyof",
    schema: { anyOf: [{ type: "string" }, { type: "strng" }] },
    valid: false,
  },
  { name: "nested-bad-allof", schema: { allOf: [{ type: "strng" }] }, valid: false },
  { name: "nested-bad-oneof", schema: { oneOf: [{ type: "strng" }] }, valid: false },
  {
    name: "nested-bad-prefixItems",
    schema: { type: "array", prefixItems: [{ type: "strng" }] },
    valid: false,
  },
  {
    name: "nested-bad-items",
    schema: { type: "array", items: { type: "strng" } },
    valid: false,
  },
  {
    name: "nested-bad-additionalProperties",
    schema: { type: "object", additionalProperties: { type: "strng" } },
    valid: false,
  },
  {
    name: "nested-bad-propertyNames",
    schema: { type: "object", propertyNames: { type: "strng" } },
    valid: false,
  },
  {
    name: "valid-ap-bad-propertyNames",
    schema: {
      type: "object",
      additionalProperties: { type: "string" },
      propertyNames: { type: "strng" },
    },
    valid: false,
  },
  {
    name: "non-object-properties",
    schema: { type: "object", properties: 123 },
    valid: false,
    mentions: "properties must be an object",
  },
  {
    name: "array-properties",
    schema: { type: "object", properties: [] },
    valid: false,
  },
  {
    name: "non-array-anyof",
    schema: { anyOf: "" },
    valid: false,
    mentions: "anyOf must be an array",
  },
  {
    name: "non-string-ref",
    schema: { $ref: 123 },
    valid: false,
    mentions: "$ref must be a string",
  },
  {
    name: "unresolved-defs-ref",
    schema: { $ref: "#/$defs/Missing" },
    valid: false,
    mentions: "unresolved $ref",
  },
  {
    name: "empty-defs-ref",
    schema: { $ref: "#/$defs/" },
    valid: false,
    mentions: "unresolved $ref",
  },
  {
    name: "empty-defs-entry-ref",
    schema: { $defs: { "": { type: "string" } }, $ref: "#/$defs/" },
    valid: false,
    mentions: "unresolved $ref",
  },
  {
    name: "unresolved-definitions-ref",
    schema: { definitions: { A: { type: "string" } }, $ref: "#/definitions/Missing" },
    valid: false,
    mentions: "unresolved $ref",
  },
  {
    name: "definitions-ref-unsupported-by-effect",
    schema: { definitions: { A: { type: "string" } }, $ref: "#/definitions/A" },
    valid: false,
    mentions: "Unsupported $ref",
  },
  {
    // The key-sorting copy handed to the converter keeps a property named __proto__ (an own key).
    name: "proto-named-property",
    schema: JSON.parse(
      '{"type":"object","properties":{"__proto__":{"type":"string"},"a":{"type":"string"}},"required":["__proto__","a"],"additionalProperties":false}',
    ) as unknown,
    valid: true,
    sample: JSON.parse('{"__proto__":"x","a":"y"}') as unknown,
  },
  {
    // Fourth audit F1: the converter skips unreferenced definitions, so the preflight refuses.
    name: "definitions-ref-in-unreferenced-defs",
    schema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
      definitions: { Tag: { type: "string" } },
      $defs: { x: { $ref: "#/definitions/Tag" } },
    },
    valid: false,
    mentions: "Unsupported $ref",
  },
  {
    // Fourth audit F2: annotation data 12000 arrays deep is not schema and must not overflow.
    name: "deep-annotation-data",
    schema: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
    deepAnnotations: true,
    valid: true,
    sample: {},
  },
  {
    name: "unsupported-http-ref",
    schema: { $ref: "https://example.com/a.json" },
    valid: false,
    mentions: "unsupported $ref",
  },
  {
    name: "dynamic-ref",
    schema: { $defs: { A: { type: "string" } }, $dynamicRef: "#/$defs/A" },
    valid: false,
    mentions: "unsupported JSON Schema keyword: $dynamicRef",
  },
  {
    name: "valid-ref-bad-required",
    schema: { $defs: { A: { type: "string" } }, $ref: "#/$defs/A", required: 123 },
    valid: false,
    mentions: "required must be an array of strings",
  },
  {
    name: "non-array-required",
    schema: { type: "object", required: 123 },
    valid: false,
    mentions: "required must be an array of strings",
  },
  {
    name: "mixed-required-items",
    schema: { type: "object", required: ["ok", 123] },
    valid: false,
    mentions: "required must be an array of strings",
  },
  {
    name: "non-array-enum",
    schema: { enum: "abc" },
    valid: false,
    mentions: "enum must be a non-empty array",
  },
  {
    name: "empty-enum",
    schema: { enum: [] },
    valid: false,
    mentions: "enum must be a non-empty array",
  },
  {
    name: "valid-enum",
    schema: { enum: ["a", "b"] },
    valid: true,
    sample: "a",
  },
  {
    name: "non-string-pattern",
    schema: { type: "string", pattern: 123 },
    valid: false,
    mentions: "pattern must be a string",
  },
  {
    name: "invalid-unicode-pattern",
    schema: { type: "string", pattern: "\\a" },
    valid: false,
    mentions: "invalid pattern",
  },
  ...(
    [
      "minLength",
      "maxLength",
      "minimum",
      "maximum",
      "exclusiveMinimum",
      "exclusiveMaximum",
      "minItems",
      "maxItems",
      "minProperties",
      "maxProperties",
    ] as const
  ).flatMap((keyword): ReadonlyArray<SchemaPlan> => [
    {
      name: `non-number-${keyword}`,
      schema: { [keyword]: "2" },
      valid: false,
      mentions: `${keyword} must be a finite number`,
    },
    {
      name: `infinite-${keyword}`,
      schema: { [keyword]: Infinity },
      valid: false,
      mentions: `${keyword} must be a finite number`,
    },
  ]),
  {
    name: "valid-string-constraints",
    schema: { type: "string", minLength: 1, maxLength: 5 },
    valid: true,
    sample: "abc",
  },
  {
    name: "valid-number-constraints",
    schema: {
      type: "number",
      minimum: 0,
      maximum: 10,
      exclusiveMinimum: -1,
      exclusiveMaximum: 11,
      multipleOf: 2,
    },
    valid: true,
    sample: 4,
  },
  {
    name: "valid-array-constraints",
    schema: { type: "array", minItems: 1, maxItems: 3, uniqueItems: true },
    valid: true,
    sample: [1],
  },
  {
    name: "valid-object-constraints",
    schema: { type: "object", minProperties: 1, maxProperties: 3 },
    valid: true,
    sample: { a: 1 },
  },
  {
    name: "zero-multipleOf",
    schema: { type: "number", multipleOf: 0 },
    valid: false,
    mentions: "multipleOf must be a positive finite number",
  },
  {
    name: "negative-multipleOf",
    schema: { type: "number", multipleOf: -2 },
    valid: false,
    mentions: "multipleOf must be a positive finite number",
  },
  {
    name: "non-number-multipleOf",
    schema: { type: "number", multipleOf: "2" },
    valid: false,
    mentions: "multipleOf must be a positive finite number",
  },
  {
    name: "non-boolean-uniqueItems",
    schema: { type: "array", uniqueItems: "yes" },
    valid: false,
    mentions: "uniqueItems must be a boolean",
  },
  {
    name: "non-object-not",
    schema: { not: 123 },
    valid: false,
    mentions: "port schema must be an object",
  },
  {
    name: "boolean-not",
    schema: { not: true },
    valid: false,
    mentions: "port schema must be an object",
  },
  {
    name: "bad-subschema-not",
    schema: { not: { type: "strng" } },
    valid: false,
    mentions: '"strng"',
  },
  {
    name: "valid-not-bad-properties",
    schema: { not: { type: "string" }, properties: 123 },
    valid: false,
    mentions: "properties must be an object",
  },
];

oracleProperty({
  id: "port-schema-preflight",
  law: {
    statement:
      "openExecution validates every port JSON Schema before inserting, accepting valid Draft 2020-12 schemas (including additionalProperties: false, valid patterns, and resolved $defs/$ref) and failing InvalidPortSchema with a non-empty reason for non-object schemas, unknown types, invalid regex patterns, or unresolved $ref.",
    authority: "M1 Phase 2 audit B5",
    limits: "One port named pass on a running run.",
  },
  histories: schemaPlans,
  label: (plan) => plan.name,
  model: (plan) =>
    plan.valid
      ? { ok: true, decoded: plan.sample }
      : {
          ok: false,
          error: "InvalidPortSchema",
          port: "pass",
          hasReason: true,
          ...(plan.mentions === undefined ? {} : { mentions: true }),
        },
  driver: async (plan, observe) => {
    try {
      const { Result } = await import("effect");
      const executions = await import("../../src/store/executions.ts");
      const { append } = await import("../../src/store/events.ts");
      const { WriteSql } = await import("../../src/store/sql.ts");
      const out = await withStore(
        Effect.gen(function* () {
          yield* append("r", [created(), { type: "run.started", scope: [], data: {} }]);
          const res = yield* Effect.result(
            executions.openExecution({
              execId: "x",
              runId: "r",
              nodeId: "impl",
              scope: [],
              ports: { pass: schemaOfPlan(plan) },
              maxSchemaFailures: 1,
              expiresAt: 100,
            }),
          );
          if (Result.isFailure(res)) {
            const sql = yield* WriteSql;
            const rows = yield* sql`SELECT exec_id FROM executions`;
            const failure = res.failure as { _tag: string; port?: string; reason?: string };
            const reason = failure.reason ?? "";
            return {
              ok: false,
              error: failure._tag,
              port: failure.port,
              hasReason: reason.length > 0,
              ...(plan.mentions === undefined ? {} : { mentions: reason.includes(plan.mentions) }),
              inserted: rows.length,
            };
          }
          const codec = executions.compilePortSchema(schemaOfPlan(plan));
          return { ok: true, decoded: Schema.decodeUnknownSync(codec)(plan.sample) };
        }),
      );
      observe(
        "schema",
        out.ok
          ? { ok: true, decoded: (out as { decoded: unknown }).decoded }
          : {
              ok: false,
              error: (out as { error: string }).error,
              port: (out as { port?: string }).port,
              hasReason: (out as { hasReason: boolean }).hasReason,
              ...(plan.mentions === undefined
                ? {}
                : { mentions: (out as { mentions: boolean }).mentions }),
            },
      );
    } catch (error) {
      observe("schema", { error: String(error) });
    }
  },
  check: (_plan, trace, expected) =>
    differs("schema", "preflight", valueAt(trace, "schema"), expected) ?? pass,
  owns: ["src/store/executions.ts#compilePortSchema", "src/store/executions.ts#openExecution"],
});

type GuardCase =
  | "open-unknown"
  | "open-created"
  | "open-waiting-gate"
  | "open-completed"
  | "open-stale-scope"
  | "open-canonical-scope"
  | "waiting-gate-submit"
  | "non-running-row"
  | "stale-state-row";

const guardCases: ReadonlyArray<GuardCase> = [
  "open-unknown",
  "open-created",
  "open-waiting-gate",
  "open-completed",
  "open-stale-scope",
  "open-canonical-scope",
  "waiting-gate-submit",
  "non-running-row",
  "stale-state-row",
];

const guardModel = (c: GuardCase) => {
  switch (c) {
    case "open-unknown":
      return { error: "UnknownRun", runId: "r", rows: 0 };
    case "open-created":
      return { error: "InvalidRunTransition", status: "created", event: "openExecution", rows: 0 };
    case "open-waiting-gate":
      return {
        error: "InvalidRunTransition",
        status: "waiting_gate",
        event: "openExecution",
        rows: 0,
      };
    case "open-completed":
      return {
        error: "InvalidRunTransition",
        status: "completed",
        event: "openExecution",
        rows: 0,
      };
    case "open-stale-scope":
      return { error: "StaleScope", runId: "r", rows: 0 };
    case "open-canonical-scope":
      return {
        ok: true,
        scopeJson: JSON.stringify([
          { kind: "map", node: "X", key: "k" },
          { kind: "par", node: "P", branch: "a" },
        ]),
      };
    case "waiting-gate-submit":
      return {
        duringGateReject: { accepted: false, reason: "not_running" },
        duringGateSeal: { accepted: false, reason: "not_running" },
        duringGateRow: { status: "running", failures: 1 },
        afterResolveSeal: { accepted: true, port: "pass" },
        afterResolveRow: { status: "sealing", failures: 1 },
      };
    case "non-running-row":
      return {
        seal: { accepted: false, reason: "not_running" },
        reject: { accepted: false, reason: "not_running" },
        row: { status: "running", failures: 0 },
      };
    case "stale-state-row":
      return {
        seal: { accepted: false, reason: "not_running" },
        reject: { accepted: false, reason: "not_running" },
        row: { status: "superseded", failures: 0 },
      };
  }
};

oracleProperty({
  id: "execution-run-lifecycle-guards",
  law: {
    statement:
      "openExecution requires an existing running Run and non-stale scope and stores canonical scope_json; seal and rejectSubmission verify running Run and non-stale scope before mutating executions, returning not_running without incrementing schema_failures or sealing when the Run is not running or superseding stale executions.",
    authority: "M1 Phase 2 final edge-case #1 & #2",
    limits: "Single run with representative lifecycle states.",
  },
  histories: guardCases,
  label: (c) => c,
  model: guardModel,
  driver: async (c, observe) => {
    try {
      const executions = await import("../../src/store/executions.ts");
      const events = await import("../../src/store/events.ts");
      const { WriteSql } = await import("../../src/store/sql.ts");
      const out = await withStore(
        Effect.gen(function* () {
          const sql = yield* WriteSql;
          const open = (scope: ReadonlyArray<Seg> = [], max = 2) =>
            executions.openExecution({
              execId: "e1",
              runId: "r",
              nodeId: "impl",
              scope,
              ports: { pass: { type: "object" } },
              maxSchemaFailures: max,
              expiresAt: 100,
            });
          if (c === "open-unknown") {
            const res = yield* Effect.result(open());
            const rows = yield* sql`SELECT exec_id FROM executions`;
            const f = (res as Result.Failure<unknown, { _tag: string; runId: string }>).failure;
            return { error: f._tag, runId: f.runId, rows: rows.length };
          }
          yield* events.append("r", [created()]);
          if (c === "open-created") {
            const res = yield* Effect.result(open());
            const rows = yield* sql`SELECT exec_id FROM executions`;
            const f = (
              res as Result.Failure<unknown, { _tag: string; status: string; event: string }>
            ).failure;
            return { error: f._tag, status: f.status, event: f.event, rows: rows.length };
          }
          yield* events.append("r", [{ type: "run.started", scope: [], data: {} }]);
          if (c === "open-waiting-gate") {
            yield* events.append("r", [{ type: "gate.opened", scope: [], data: { gateId: "g1" } }]);
            const res = yield* Effect.result(open());
            const rows = yield* sql`SELECT exec_id FROM executions`;
            const f = (
              res as Result.Failure<unknown, { _tag: string; status: string; event: string }>
            ).failure;
            return { error: f._tag, status: f.status, event: f.event, rows: rows.length };
          }
          if (c === "open-completed") {
            yield* events.append("r", [{ type: "run.completed", scope: [], data: {} }]);
            const res = yield* Effect.result(open());
            const rows = yield* sql`SELECT exec_id FROM executions`;
            const f = (
              res as Result.Failure<unknown, { _tag: string; status: string; event: string }>
            ).failure;
            return { error: f._tag, status: f.status, event: f.event, rows: rows.length };
          }
          if (c === "open-stale-scope") {
            yield* events.append("r", [
              {
                type: "loop.iteration.started",
                scope: [
                  { kind: "map", node: "X", key: "k" },
                  { kind: "loop", node: "L", iteration: 2, humanRound: 1 },
                ],
                data: {},
              },
            ]);
            const staleRev = [
              { key: "k", node: "X", kind: "map" },
              { humanRound: 0, iteration: 1, node: "L", kind: "loop" },
            ] as unknown as ReadonlyArray<Seg>;
            const res = yield* Effect.result(open(staleRev));
            const rows = yield* sql`SELECT exec_id FROM executions`;
            const f = (res as Result.Failure<unknown, { _tag: string; runId: string }>).failure;
            return { error: f._tag, runId: f.runId, rows: rows.length };
          }
          if (c === "open-canonical-scope") {
            const revScope = [
              { key: "k", node: "X", kind: "map" },
              { shadow: undefined, branch: "a", node: "P", kind: "par" },
            ] as unknown as ReadonlyArray<Seg>;
            yield* open(revScope);
            const [row] = yield* sql<{ scope: string }>`
              SELECT scope_json AS scope FROM executions WHERE exec_id = 'e1'`;
            return { ok: true, scopeJson: row!.scope };
          }
          if (c === "waiting-gate-submit") {
            // The driver's claim first (lease audit B3: a submission is the running attempt's).
            const ids = { scope: [], nodeId: "impl", execId: "e1", attempt: 1, data: {} };
            yield* events.append("r", [
              { type: "node.queued", ...ids },
              { type: "node.started", ...ids },
            ]);
            yield* open([], 2);
            yield* executions.rejectSubmission("e1", ["bad"]);
            yield* events.append("r", [{ type: "gate.opened", scope: [], data: { gateId: "g1" } }]);
            const duringGateReject = yield* executions.rejectSubmission("e1", ["bad"]);
            const duringGateSeal = yield* executions.seal("e1", "pass", {});
            const [duringGateRow] = yield* sql<{ status: string; failures: number }>`
              SELECT status, schema_failures AS failures FROM executions WHERE exec_id = 'e1'`;
            yield* events.append("r", [
              { type: "gate.resolved", scope: [], data: { gateId: "g1", port: "approve" } },
            ]);
            const afterResolveSeal = yield* executions.seal("e1", "pass", {});
            const [afterResolveRow] = yield* sql<{ status: string; failures: number }>`
              SELECT status, schema_failures AS failures FROM executions WHERE exec_id = 'e1'`;
            return {
              duringGateReject,
              duringGateSeal,
              duringGateRow,
              afterResolveSeal,
              afterResolveRow,
            };
          }
          const revLoop1 = [
            { key: "k", node: "X", kind: "map" },
            { humanRound: 0, iteration: 1, node: "L", kind: "loop" },
          ] as unknown as ReadonlyArray<Seg>;
          yield* open(c === "stale-state-row" ? revLoop1 : [], 1);
          if (c === "non-running-row") {
            yield* events.append("r", [{ type: "gate.opened", scope: [], data: { gateId: "g1" } }]);
          } else {
            yield* events.append("r", [
              {
                type: "loop.iteration.started",
                scope: [
                  { kind: "map", node: "X", key: "k" },
                  { kind: "loop", node: "L", iteration: 2, humanRound: 1 },
                ],
                data: {},
              },
            ]);
            yield* sql`UPDATE executions SET status = 'running' WHERE exec_id = 'e1'`;
          }
          const reject = yield* executions.rejectSubmission("e1", ["bad"]);
          const seal = yield* executions.seal("e1", "pass", {});
          const [row] = yield* sql<{ status: string; failures: number }>`
            SELECT status, schema_failures AS failures FROM executions WHERE exec_id = 'e1'`;
          return { seal, reject, row };
        }),
      );
      observe("guards", JSON.parse(JSON.stringify(out)));
    } catch (error) {
      observe("guards", { error: String(error) });
    }
  },
  check: (_c, trace, expected) =>
    differs("guards", "lifecycle", valueAt(trace, "guards"), expected) ?? pass,
  owns: [
    "src/store/executions.ts#openExecution",
    "src/store/executions.ts#seal",
    "src/store/executions.ts#rejectSubmission",
  ],
});
