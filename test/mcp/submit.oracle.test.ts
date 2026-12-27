import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { mcpClient, webHandler, withStore } from "../support/harness.ts";
import { created } from "../support/created.ts";

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

const PORTS = {
  pass: {
    type: "object",
    properties: { summary: { type: "string", pattern: "^[a-z]+$" } },
    required: ["summary"],
    additionalProperties: false,
  },
  fail: {
    type: "object",
    properties: { reason: { type: "string" }, detail: { type: "string" } },
    required: ["reason", "detail"],
  },
};

type Op =
  | "pass"
  | "fail"
  | "badPass"
  | "excessPass"
  | "badPatternPass"
  | "arrayArgs"
  | "nullArgs"
  | "stringArgs"
  | "omittedArgs"
  | "nullParams"
  | "badFail"
  | "unknownPort"
  | "unknownPortArrayArgs"
  | "notOwned"
  | "notOwnedArrayArgs"
  | "otherMethod"
  | "list"
  | "expire"
  | "openGate"
  | "resolveGate"
  | "getMcp"
  | "badJson"
  | "anonCall"
  | "anonList";

interface Plan {
  readonly token: "cap" | "wrong" | undefined;
  readonly exec: "x" | "missing" | "corrupt";
  readonly ops: ReadonlyArray<Op>;
}

const ARGS: Readonly<Record<string, unknown>> = {
  pass: { summary: "done" },
  fail: { reason: "red", detail: "lint" },
  badPass: { summary: 1 },
  excessPass: { summary: "done", extra: 1 },
  badPatternPass: { summary: "123" },
  arrayArgs: [1],
  nullArgs: null,
  stringArgs: "bad",
  badFail: {},
};

const histories: ReadonlyArray<Plan> = [
  { token: undefined, exec: "x", ops: [] },
  { token: "wrong", exec: "x", ops: [] },
  {
    token: "cap",
    exec: "x",
    ops: ["list", "anonList", "anonCall", "getMcp", "badJson", "nullParams"],
  },
  { token: "cap", exec: "missing", ops: ["list"] },
  { token: "cap", exec: "x", ops: ["pass", "pass", "fail"] },
  { token: "cap", exec: "x", ops: ["badFail", "badPass", "fail", "pass"] },
  { token: "cap", exec: "x", ops: ["excessPass", "badPatternPass", "pass"] },
  { token: "cap", exec: "x", ops: ["arrayArgs", "nullArgs", "omittedArgs"] },
  { token: "cap", exec: "x", ops: ["stringArgs", "badFail", "badPass"] },
  { token: "cap", exec: "x", ops: ["badFail", "badFail", "badFail", "pass"] },
  {
    token: "cap",
    exec: "x",
    ops: [
      "otherMethod",
      "unknownPort",
      "unknownPortArrayArgs",
      "notOwned",
      "notOwnedArrayArgs",
      "fail",
    ],
  },
  { token: "cap", exec: "x", ops: ["expire", "pass", "badPass"] },
  {
    token: "cap",
    exec: "x",
    ops: ["badFail", "openGate", "pass", "badPass", "nullArgs", "resolveGate", "pass"],
  },
  { token: "cap", exec: "corrupt", ops: ["pass"] },
];

const MAX = 3;

const NON_OBJ_OPS = new Set<Op>(["arrayArgs", "nullArgs", "stringArgs", "omittedArgs"]);
const PASS_BAD_OPS = new Set<Op>([
  "badPass",
  "excessPass",
  "badPatternPass",
  "arrayArgs",
  "nullArgs",
  "stringArgs",
  "omittedArgs",
]);

const model = (plan: Plan) => {
  const authorized = plan.token === "cap";
  const initialize = authorized
    ? { status: 200, serverInfo: { name: "fcktory-broker", version: "1" }, tools: true }
    : { status: 401 };
  if (!authorized) return { initialize, replies: [], events: [] };
  let status = plan.exec === "missing" ? "missing" : "running";
  let gateOpen = false;
  let failures = 0;
  const events: Array<unknown> = [];
  const result = (body: unknown) => ({
    status: 200,
    jsonrpc: "2.0",
    idMatch: true,
    isError: false,
    body,
  });
  const replies = plan.ops.map((op): unknown => {
    switch (op) {
      case "list":
        return {
          status: 200,
          tools:
            plan.exec === "x"
              ? [
                  { name: "submit_pass", inputSchema: PORTS.pass },
                  { name: "submit_fail", inputSchema: PORTS.fail },
                ]
              : [],
        };
      case "anonList":
      case "anonCall":
        return { status: 401 };
      case "getMcp":
        return { status: 405 };
      case "badJson":
        return { status: 200, code: -32700 };
      case "expire":
        status = status === "running" ? "expired" : status;
        return null;
      case "openGate":
        gateOpen = true;
        events.push({ type: "gate.opened", data: { gateId: "g1" } });
        return null;
      case "resolveGate":
        gateOpen = false;
        events.push({ type: "gate.resolved", data: { gateId: "g1", port: "approve" } });
        return null;
      case "nullParams":
      case "unknownPort":
      case "unknownPortArrayArgs":
      case "notOwned":
      case "notOwnedArrayArgs":
        return { status: 200, code: -32602 };
      case "otherMethod":
        return { status: 200, code: -32601 };
      default: {
        const port = op === "fail" || op === "badFail" ? "fail" : "pass";
        const bad = op === "badFail" || PASS_BAD_OPS.has(op) || plan.exec === "corrupt";
        if (status !== "running" || gateOpen)
          return result({ accepted: false, reason: "not_running" });
        if (bad) {
          failures += 1;
          const mentions =
            plan.exec === "corrupt" || NON_OBJ_OPS.has(op)
              ? []
              : op === "badFail"
                ? ["reason", "detail"]
                : op === "excessPass"
                  ? ["extra"]
                  : ["summary"];
          if (failures < MAX) {
            return result({
              accepted: false,
              hasErrors: true,
              mentions,
              remaining: MAX - failures,
            });
          }
          status = "failed";
          events.push({ type: "node.failed", data: { failure: "schema_unmet" } });
          return result({ accepted: false, reason: "schema_unmet", hasErrors: true, mentions });
        }
        status = "sealing";
        events.push({ type: "exec.sealing", data: { port, output: ARGS[op] } });
        return result({ accepted: true, port });
      }
    }
  });
  return { initialize, replies, events };
};

const drive = async (plan: Plan) => {
  const { submitBrokerLayer } = await import("../../src/mcp/submit.ts");
  const executions = await import("../../src/store/executions.ts");
  const events = await import("../../src/store/events.ts");
  const { WriteSql } = await import("../../src/store/sql.ts");
  return withStore(
    Effect.gen(function* () {
      // The attempt is claimed first: only a running attempt can fail (contract audit B4).
      const claim = { scope: [], nodeId: "impl", execId: "x", attempt: 1, data: {} };
      yield* events.append("r", [
        created(),
        { type: "run.started", scope: [], data: {} },
        { type: "node.queued", ...claim },
        { type: "node.started", ...claim },
      ]);
      yield* executions.openExecution({
        execId: "x",
        runId: "r",
        nodeId: "impl",
        scope: [],
        ports: PORTS,
        maxSchemaFailures: MAX,
        expiresAt: 100,
      });
      if (plan.exec === "corrupt") {
        const sql = yield* WriteSql;
        yield* sql`INSERT INTO executions (exec_id, run_id, node_id, scope_json, ports_json, status,
          schema_failures, max_schema_failures, expires_at)
          VALUES ('corrupt', 'r', 'impl', '[]', ${JSON.stringify({ pass: { type: "string", pattern: "[invalid" } })}, 'running', 0, ${MAX}, 100)`;
      }
      const call = yield* webHandler(submitBrokerLayer(plan.exec, "cap"));
      const client = mcpClient(call, plan.token);
      const init = yield* client.initialize;
      const initialize =
        init.status === 200
          ? {
              status: 200,
              serverInfo: init.result.serverInfo,
              tools: init.result.capabilities.tools !== undefined,
            }
          : { status: init.status };
      const replies: Array<unknown> = [];
      for (const op of init.status === 200 ? plan.ops : []) {
        if (op === "expire") {
          yield* TestClock.setTime(100);
          replies.push(null);
          continue;
        }
        if (op === "openGate") {
          yield* events.append("r", [{ type: "gate.opened", scope: [], data: { gateId: "g1" } }]);
          replies.push(null);
          continue;
        }
        if (op === "resolveGate") {
          yield* events.append("r", [
            { type: "gate.resolved", scope: [], data: { gateId: "g1", port: "approve" } },
          ]);
          replies.push(null);
          continue;
        }
        if (op === "getMcp") {
          const res = yield* call(
            new Request("http://box/mcp", {
              method: "GET",
              headers: { authorization: `Bearer ${plan.token}` },
            }),
          );
          replies.push({ status: res.status });
          continue;
        }
        if (op === "badJson") {
          const res = yield* call(
            new Request("http://box/mcp", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                authorization: `Bearer ${plan.token}`,
              },
              body: "{",
            }),
          );
          const json = yield* Effect.promise(
            () => res.json() as Promise<{ error?: { code: number } }>,
          );
          replies.push({ status: res.status, code: json.error?.code });
          continue;
        }
        if (op === "list" || op === "anonList") {
          const reply = yield* client.send("tools/list", {}, op === "list" ? plan.token : null);
          replies.push(
            reply.status === 200
              ? { status: 200, tools: reply.result.tools }
              : { status: reply.status },
          );
          continue;
        }
        if (op === "nullParams" || op === "otherMethod") {
          const reply = yield* client.send(
            op === "nullParams" ? "tools/call" : "tools/other",
            op === "nullParams" ? null : { name: "submit_pass", arguments: [1] },
          );
          replies.push({ status: reply.status, code: reply.error?.code });
          continue;
        }
        const name =
          op === "unknownPort" || op === "unknownPortArrayArgs"
            ? "submit_nope"
            : op === "notOwned" || op === "notOwnedArrayArgs"
              ? "Submit_pass"
              : op === "anonCall"
                ? "submit_pass"
                : `submit_${op === "fail" || op === "badFail" ? "fail" : "pass"}`;
        const params =
          op === "omittedArgs"
            ? { name }
            : op === "unknownPortArrayArgs" || op === "notOwnedArrayArgs"
              ? { name, arguments: [1] }
              : { name, arguments: op in ARGS ? ARGS[op] : {} };
        const reply = yield* client.send(
          "tools/call",
          params,
          op === "anonCall" ? null : plan.token,
        );
        if (reply.status !== 200) {
          replies.push({ status: reply.status });
        } else if (reply.error !== undefined) {
          replies.push({ status: 200, code: reply.error.code });
        } else {
          const { errors, ...rest } = reply.result.structuredContent;
          const [content] = reply.result.content;
          const text = content.type === "text" ? JSON.parse(content.text) : content;
          replies.push({
            status: 200,
            jsonrpc: reply.jsonrpc,
            idMatch: reply.idMatch,
            isError: reply.result.isError,
            body:
              errors === undefined
                ? rest
                : {
                    ...rest,
                    hasErrors:
                      Array.isArray(errors) &&
                      errors.length > 0 &&
                      errors.every((e: unknown) => typeof e === "string" && e.length > 0),
                    mentions: ["summary", "reason", "detail", "extra"].filter((k) =>
                      (errors as ReadonlyArray<string>).some((e) => e.includes(k)),
                    ),
                  },
            sameText: JSON.stringify(text) === JSON.stringify(reply.result.structuredContent),
          });
        }
      }
      const logged = yield* events.readRunEvents("r", 4);
      return {
        initialize,
        replies: replies.map((r) =>
          r !== null && typeof r === "object" && "sameText" in r
            ? (({ sameText, ...rest }) => (sameText ? rest : { ...rest, sameText }))(r as any)
            : r,
        ),
        events: logged.map(({ type, data }) => ({ type, data })),
      };
    }),
  );
};

oracleProperty({
  id: "submit-broker",
  law: {
    statement:
      "The broker refuses every request without the Box's capability token (initialize, tools/list and tools/call alike, 401); with it, tools/list names one submit_<port> per declared port with that port's JSON Schema as inputSchema and no outputSchema (none for an unknown execution); a tools/call answers isError:false with the same JSON in text and structured content: the first valid submission is accepted and seals the execution (exec.sealing), any later or expired one is refused not_running, and a submission violating its port schema is answered with the violations (every violated field named) and the remaining attempts, failing the execution with schema_unmet at the limit; an unknown port or a name outside submit_* is an invalid-params protocol error.",
    authority: "M1 Phase 2 brief §1-6, docs/technical-decisions.md v3→v4 #2 / #3",
    limits: "Protocol 2025-11-25 over the Streamable HTTP transport, in process; one execution.",
  },
  histories: { enumerated: histories, states: ["refused", "sealed", "schema_unmet"] },
  label: (plan) => `${plan.token ?? "anon"}@${plan.exec}: ${plan.ops.join(",") || "(none)"}`,
  reached: (plan) => {
    const { initialize, events } = model(plan);
    const types = (events as Array<{ type: string }>).map((e) => e.type);
    return [
      ...(initialize.status === 401 ? ["refused"] : []),
      ...(types.includes("exec.sealing") ? ["sealed"] : []),
      ...(types.includes("node.failed") ? ["schema_unmet"] : []),
    ];
  },
  model,
  driver: async (plan, observe) => {
    try {
      observe("broker", JSON.parse(JSON.stringify(await drive(plan))));
    } catch (error) {
      observe("broker", { error: String(error) });
    }
  },
  check: (_plan, trace, expected) =>
    differs("broker", "submit", valueAt(trace, "broker"), JSON.parse(JSON.stringify(expected))) ??
    pass,
  owns: ["src/mcp/submit.ts"],
});
