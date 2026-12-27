import { describe, expect, it } from "vitest";
import { Effect, Result } from "effect";
import { submitBrokerLayer } from "../../src/mcp/submit.ts";
import { commandTools, type Image } from "../../src/mcp/browser.ts";
import { RUN_COMMAND_TOOL } from "../../src/mcp/run-command.ts";
import { append, readRunEvents } from "../../src/store/events.ts";
import { openExecution } from "../../src/store/executions.ts";
import { mcpClient, webHandler, withStore } from "../support/harness.ts";
import { created } from "../support/created.ts";

/** The driver's claim of the attempt (lease audit B3: a submission is the running attempt's). */
const CLAIM = [
  { type: "node.queued", scope: [], nodeId: "impl", execId: "x", attempt: 1, data: {} },
  { type: "node.started", scope: [], nodeId: "impl", execId: "x", attempt: 1, data: {} },
] as const;

const broker = (token: string | undefined) =>
  withStore(
    Effect.gen(function* () {
      yield* append("r", [created(), { type: "run.started", scope: [], data: {} }, ...CLAIM]);
      yield* openExecution({
        execId: "x",
        runId: "r",
        nodeId: "impl",
        scope: [],
        ports: {
          pass: {
            type: "object",
            properties: { n: { type: "number" } },
            required: ["n"],
            additionalProperties: false,
          },
        },
        maxSchemaFailures: 4,
        expiresAt: 1_000,
      });
      const client = mcpClient(yield* webHandler(submitBrokerLayer("x", "cap")), token);
      const init = yield* client.initialize;
      if (init.status !== 200) return { init: init.status };
      const list = yield* client.send("tools/list", {});
      const call = (args: unknown) =>
        Effect.map(
          client.send("tools/call", { name: "submit_pass", arguments: args }),
          (reply) => ({ isError: reply.result.isError, ...reply.result.structuredContent }),
        );
      const bad = yield* call({ n: "one" });
      const excess = yield* call({ n: 1, extra: true });
      const nonObject = yield* call([1]);
      const good = yield* call({ n: 1 });
      const again = yield* call({ n: 2 });
      const log = yield* readRunEvents("r", 2 + CLAIM.length);
      return {
        init: init.status,
        tools: list.result.tools,
        bad,
        excess,
        nonObject,
        good,
        again,
        log: log.map((e) => e.type),
      };
    }),
  );

describe("submit broker", () => {
  it("refuses initialize without the capability token", async () => {
    expect(await broker(undefined)).toEqual({ init: 401 });
    expect(await broker("guess")).toEqual({ init: 401 });
  });

  it("lists submit_<port> without outputSchema and seals on the first valid submission only", async () => {
    const result = await broker("cap");
    expect(result.tools).toEqual([
      {
        name: "submit_pass",
        inputSchema: {
          type: "object",
          properties: { n: { type: "number" } },
          required: ["n"],
          additionalProperties: false,
        },
      },
    ]);
    expect(result.tools?.[0]).not.toHaveProperty("outputSchema");
    expect(result.bad).toMatchObject({ isError: false, accepted: false, remaining: 3 });
    expect(result.excess).toMatchObject({ isError: false, accepted: false, remaining: 2 });
    expect(result.nonObject).toMatchObject({ isError: false, accepted: false, remaining: 1 });
    expect(result.good).toEqual({ isError: false, accepted: true, port: "pass" });
    expect(result.again).toEqual({ isError: false, accepted: false, reason: "not_running" });
    expect(result.log).toEqual(["exec.sealing"]);
  });

  it("rejects invalid port JSON Schemas in openExecution", async () => {
    const res = await withStore(
      Effect.gen(function* () {
        yield* append("r", [created(), { type: "run.started", scope: [], data: {} }, ...CLAIM]);
        const r = yield* Effect.result(
          openExecution({
            execId: "x",
            runId: "r",
            nodeId: "impl",
            scope: [],
            ports: { pass: { type: "strng" } },
            maxSchemaFailures: 1,
            expiresAt: 1_000,
          }),
        );
        return Result.isFailure(r) ? (r.failure as { _tag: string })._tag : "ok";
      }),
    );
    expect(res).toBe("InvalidPortSchema");
  });

  it("returns not_running without HTTP 500 or -32603 while Run is waiting_gate", async () => {
    const res = await withStore(
      Effect.gen(function* () {
        yield* append("r", [created(), { type: "run.started", scope: [], data: {} }, ...CLAIM]);
        yield* openExecution({
          execId: "x",
          runId: "r",
          nodeId: "impl",
          scope: [],
          ports: {
            pass: {
              type: "object",
              properties: { n: { type: "number" } },
              required: ["n"],
              additionalProperties: false,
            },
          },
          maxSchemaFailures: 1,
          expiresAt: 1_000,
        });
        const client = mcpClient(yield* webHandler(submitBrokerLayer("x", "cap")), "cap");
        yield* client.initialize;
        yield* append("r", [{ type: "gate.opened", scope: [], data: { gateId: "g1" } }]);
        const nullDuringGate = yield* client.send("tools/call", {
          name: "submit_pass",
          arguments: null,
        });
        const badDuringGate = yield* client.send("tools/call", {
          name: "submit_pass",
          arguments: { n: "bad" },
        });
        const validDuringGate = yield* client.send("tools/call", {
          name: "submit_pass",
          arguments: { n: 1 },
        });
        yield* append("r", [
          { type: "gate.resolved", scope: [], data: { gateId: "g1", port: "approve" } },
        ]);
        const afterGate = yield* client.send("tools/call", {
          name: "submit_pass",
          arguments: { n: 1 },
        });
        return {
          nullDuringGate: {
            status: nullDuringGate.status,
            body: nullDuringGate.result.structuredContent,
          },
          badDuringGate: {
            status: badDuringGate.status,
            body: badDuringGate.result.structuredContent,
          },
          validDuringGate: {
            status: validDuringGate.status,
            body: validDuringGate.result.structuredContent,
          },
          afterGate: {
            status: afterGate.status,
            body: afterGate.result.structuredContent,
          },
        };
      }),
    );
    expect(res).toEqual({
      nullDuringGate: { status: 200, body: { accepted: false, reason: "not_running" } },
      badDuringGate: { status: 200, body: { accepted: false, reason: "not_running" } },
      validDuringGate: { status: 200, body: { accepted: false, reason: "not_running" } },
      afterGate: { status: 200, body: { accepted: true, port: "pass" } },
    });
  });
});

describe("submit broker and inherited names (audit N6)", () => {
  it("treats submit_toString and submit_constructor as undeclared, spending no attempt", async () => {
    const result = await withStore(
      Effect.gen(function* () {
        yield* append("r", [created(), { type: "run.started", scope: [], data: {} }, ...CLAIM]);
        yield* openExecution({
          execId: "x",
          runId: "r",
          nodeId: "impl",
          scope: [],
          ports: {
            pass: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
          },
          maxSchemaFailures: 4,
          expiresAt: 1_000,
        });
        const client = mcpClient(yield* webHandler(submitBrokerLayer("x", "cap")), "cap");
        yield* client.initialize;
        const call = (name: string, args: unknown) =>
          client.send("tools/call", { name, arguments: args });
        const inherited = [
          yield* call("submit_toString", [1]),
          yield* call("submit_constructor", { n: 1 }),
          yield* call("submit___proto__", { n: 1 }),
        ];
        const bad = yield* call("submit_pass", { n: "one" });
        return {
          inherited: inherited.map((reply) => reply.error?.code),
          remaining: bad.result.structuredContent.remaining,
        };
      }),
    );
    expect(result).toEqual({ inherited: [-32602, -32602, -32602], remaining: 3 });
  });
});

describe("submit broker with a screen (3a-5, review #3 and #9)", () => {
  const SECRET = `sk-ant-oat01-${"S".repeat(40)}`;
  const run = (args: unknown) =>
    withStore(
      Effect.gen(function* () {
        yield* append("r", [created(), { type: "run.started", scope: [], data: {} }, ...CLAIM]);
        yield* openExecution({
          execId: "x",
          runId: "r",
          nodeId: "impl",
          scope: [],
          ports: {
            pass: {
              type: "object",
              properties: { n: { type: "string" } },
              required: ["n"],
              additionalProperties: false,
            },
          },
          maxSchemaFailures: 2,
          expiresAt: 1_000,
        });
        const screened: Array<unknown> = [];
        const client = mcpClient(
          yield* webHandler(
            submitBrokerLayer("x", "cap", {
              screen: (port, value) =>
                Effect.sync(() => {
                  screened.push([port, value]);
                  return JSON.stringify(value).includes(SECRET)
                    ? ["a credential (known-secret)"]
                    : [];
                }),
            }),
          ),
          "cap",
        );
        yield* client.initialize;
        const call = (value: unknown) =>
          Effect.map(
            client.send("tools/call", { name: "submit_pass", arguments: value }),
            (reply) => ({ ...reply.result, raw: JSON.stringify(reply) }),
          );
        const first = yield* call(args);
        const second = yield* call(args);
        const log = yield* readRunEvents("r", 2 + CLAIM.length);
        return { first, second, log, screened };
      }),
    );

  it("refuses a submission that carries a secret before it reaches the events, never echoing it", async () => {
    const result = await run({ n: `token ${SECRET}` });
    expect(result.first.structuredContent).toMatchObject({ accepted: false, remaining: 1 });
    expect(result.first.raw).not.toContain(SECRET);
    expect(result.second.structuredContent).toMatchObject({
      accepted: false,
      reason: "schema_unmet",
    });
    expect(result.second.raw).not.toContain(SECRET);
    // No exec.sealing: the value never reached the log (nor the SSE that reads it).
    expect(result.log.map((e) => e.type)).toEqual(["node.failed"]);
    expect(JSON.stringify(result.log)).not.toContain(SECRET);
  });

  it("seals a clean submission once the screen passes it", async () => {
    const result = await run({ n: "fine" });
    expect(result.first.structuredContent).toEqual({ accepted: true, port: "pass" });
    // The second call is screened too, then refused as the execution no longer runs.
    expect(result.screened).toEqual([
      ["pass", { n: "fine" }],
      ["pass", { n: "fine" }],
    ]);
    expect(result.second.structuredContent).toEqual({ accepted: false, reason: "not_running" });
    expect(result.log.map((e) => e.type)).toEqual(["exec.sealing"]);
  });
});

describe("submit broker with commands (stage 6 ②)", () => {
  const run = (
    commands?: { readonly has: boolean; readonly seen?: Image | string },
    more: Readonly<Record<string, object>> = {},
  ) =>
    withStore(
      Effect.gen(function* () {
        yield* append("r", [created(), { type: "run.started", scope: [], data: {} }, ...CLAIM]);
        yield* openExecution({
          execId: "x",
          runId: "r",
          nodeId: "impl",
          scope: [],
          // The second has the name that is left of "run_command" where a "submit_" was taken off.
          ports: {
            pass: { type: "object" },
            ...(commands === undefined ? { mand: { type: "object" } } : {}),
            ...more,
          },
          maxSchemaFailures: 2,
          expiresAt: 1_000,
        });
        const asked: Array<unknown> = [];
        const layer = submitBrokerLayer(
          "x",
          "cap",
          commands === undefined
            ? {}
            : {
                commands: {
                  has: () => commands.has,
                  run: (args, isRunning) =>
                    Effect.map(isRunning, (runs) => {
                      asked.push(runs ? args : "over");
                      return "exit code 1 (0.1 s)\nout";
                    }),
                  ...(commands.seen === undefined
                    ? {}
                    : {
                        view: (args: unknown) => {
                          asked.push(args);
                          return Effect.succeed(commands.seen!);
                        },
                      }),
                },
              },
        );
        const client = mcpClient(yield* webHandler(layer), "cap");
        yield* client.initialize;
        const { tools } = (yield* client.send("tools/list", {})).result;
        const reply = yield* client.send("tools/call", {
          name: "run_command",
          arguments: { command: "ls" },
        });
        // As long as "submit_pass", and no tool.
        yield* client.send("tools/call", { name: "runner_pass", arguments: {} });
        if (commands?.seen === undefined)
          yield* client.send("tools/call", { name: "view_image", arguments: {} });
        const log = yield* readRunEvents("r", 2 + CLAIM.length);
        // Right after a submission was taken, with nobody told yet.
        yield* client.send("tools/call", { name: "submit_pass", arguments: {} });
        yield* client.send("tools/call", { name: "run_command", arguments: { command: "late" } });
        const image = yield* client.send("tools/call", {
          name: "view_image",
          arguments: { path: "a.png" },
        });
        return { tools, reply, asked, log, image };
      }),
    );

  it("lists the tool beside those that submit, runs it, and ends nothing by it", async () => {
    const { tools, reply, asked, log } = await run({ has: true });
    expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({ name: "submit_pass" });
    expect(tools[1]).toMatchObject(RUN_COMMAND_TOOL);
    expect(asked).toEqual([{ command: "ls" }, "over"]);
    // A command that fails is an answer, not a failure of the tool.
    expect(reply.result).toMatchObject({
      isError: false,
      content: [{ type: "text", text: "exit code 1 (0.1 s)\nout" }],
    });
    expect(log).toEqual([]);
  });

  it("lists view_image for one with a browser alone, and gives the image, or the words", async () => {
    const png = { mimeType: "image/png" as const, data: Buffer.from("89504e47", "hex") };
    const seen = await run({ has: true, seen: png });
    expect(seen.tools.slice(1)).toEqual(
      commandTools(true).map((tool) => expect.objectContaining(tool)),
    );
    expect(seen.asked.at(-1)).toEqual({ path: "a.png" });
    expect(seen.image.result).toMatchObject({
      isError: false,
      content: [{ type: "image", mimeType: "image/png", data: "iVBORw==" }],
    });
    const none = await run({ has: true, seen: "Not shown: gone" });
    expect(none.image.result).toMatchObject({
      isError: false,
      content: [{ type: "text", text: "Not shown: gone" }],
    });
    const without = await run({ has: true });
    expect(without.image.result?.isError ?? without.image.error !== undefined).toBe(true);
    expect(without.asked).toEqual([{ command: "ls" }, "over"]);
  });

  it("takes view_image for no submission where there is no browser", async () => {
    // The name that is left of "view_image" where a "submit_" was taken off.
    const { log } = await run({ has: true }, { age: { type: "object" } });
    expect(log).toEqual([]);
  });

  it("does not list it for an AI that may run none", async () => {
    const { tools } = await run({ has: false });
    expect(tools.map(({ name }: { name: string }) => name)).toEqual(["submit_pass"]);
  });

  it("knows no such tool where there are none, and runs nothing", async () => {
    const { tools, reply, asked, log } = await run();
    expect(tools).toHaveLength(2);
    expect(log).toEqual([]);
    expect(reply.result?.isError ?? reply.error !== undefined).toBe(true);
    expect(asked).toEqual([]);
  });
});
