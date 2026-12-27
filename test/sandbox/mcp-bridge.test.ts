import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  bridgeHeaders,
  interpretAnswer,
  parseSse,
  runBridge,
  withoutPatterns,
  workGate,
} from "../../src/sandbox/mcp-bridge.ts";

describe("parseSse", () => {
  it("returns the data of each event, joining multi-line data", () => {
    expect(
      parseSse('event: message\ndata: {"a":1}\n\ndata: {"b":\ndata: 2}\n\n: comment\n\nid: 3\n'),
    ).toEqual(['{"a":1}', '{"b":\n2}']);
    expect(parseSse("data:x\r\n\r\ndata: y\n\n")).toEqual(["x", "y"]);
    expect(parseSse("")).toEqual([]);
  });
});

describe("bridgeHeaders", () => {
  it("sends the capability and accepts JSON or SSE; adds session and version once known", () => {
    expect(bridgeHeaders("tok", {})).toEqual({
      authorization: "Bearer tok",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    });
    expect(bridgeHeaders("tok", { sessionId: "s1", protocolVersion: "2025-11-25" })).toEqual({
      authorization: "Bearer tok",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-session-id": "s1",
      "mcp-protocol-version": "2025-11-25",
    });
  });
});

interface Seen {
  readonly body: unknown;
  readonly headers: IncomingHttpHeaders;
  readonly path: string | undefined;
}

let server: Server | undefined;
afterEach(
  () => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())),
);

/** A fake broker: initialize → JSON + session id, tools/list → SSE, notifications → 202, "boom" → 500. */
const fakeBroker = async (seen: Array<Seen>, tools: ReadonlyArray<object> = []) => {
  const socket = join(mkdtempSync(join(tmpdir(), "fck-bridge-")), "broker.sock");
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = JSON.parse(raw) as { id?: number; method: string };
      seen.push({ body, headers: req.headers, path: req.url });
      if (body.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-1" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-11-25" },
          }),
        );
      } else if (body.method === "tools/list") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools } })}\n\n`,
        );
      } else if (body.method === "tools/call") {
        const { answer } =
          (body as { params?: { arguments?: { answer?: unknown } } }).params?.arguments ?? {};
        if (answer === "cut") return req.socket.destroy();
        if (answer === "500") {
          res.writeHead(500);
          return res.end("nope");
        }
        if (typeof answer === "object") {
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, ...answer }));
        }
        if (answer === undefined) {
          res.writeHead(202);
          return res.end();
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { structuredContent: { accepted: answer } },
          }),
        );
      } else if (body.method === "boom") {
        res.writeHead(500);
        res.end("nope");
      } else {
        res.writeHead(202);
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server!.listen(socket, resolve));
  return socket;
};

const drive = async (socket: string, lines: ReadonlyArray<string>) => {
  const input = new PassThrough();
  const output = new PassThrough();
  let written = "";
  output.on("data", (chunk) => (written += chunk));
  const done = runBridge({ socket, token: "tok", input, output });
  for (const line of lines) input.write(`${line}\n`);
  input.end();
  await done;
  return written
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as unknown);
};

describe("runBridge", () => {
  it("relays requests in order and writes every response as one JSON line", async () => {
    const seen: Array<Seen> = [];
    const socket = await fakeBroker(seen);
    const out = await drive(socket, [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    ]);
    expect(out).toEqual([
      { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-11-25" } },
      { jsonrpc: "2.0", id: 2, result: { tools: [] } },
    ]);
    expect(seen.map((s) => s.path)).toEqual(["/mcp", "/mcp", "/mcp"]);
    expect(seen[0]!.headers["mcp-session-id"]).toBeUndefined();
    expect(seen[0]!.headers.authorization).toBe("Bearer tok");
    expect(seen[1]!.headers["mcp-session-id"]).toBe("sess-1");
    expect(seen[2]!.headers["mcp-protocol-version"]).toBe("2025-11-25");
  });

  it("answers a failed request with a JSON-RPC error for its id", async () => {
    const socket = await fakeBroker([]);
    const out = await drive(socket, [JSON.stringify({ jsonrpc: "2.0", id: 7, method: "boom" })]);
    expect(out).toEqual([
      { jsonrpc: "2.0", id: 7, error: { code: -32603, message: "broker answered HTTP 500" } },
    ]);
  });

  it("answers an unparsable line with a parse error and keeps going", async () => {
    const socket = await fakeBroker([]);
    const out = await drive(socket, [
      "{not json",
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
    ]);
    expect(out).toEqual([
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } },
      { jsonrpc: "2.0", id: 3, result: { tools: [] } },
    ]);
  });

  it("answers requests with an error when the broker cannot be reached", async () => {
    const out = await drive("/nonexistent/broker.sock", [
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "x" }),
    ]);
    expect(out).toEqual([
      {
        jsonrpc: "2.0",
        id: 4,
        error: { code: -32603, message: expect.stringContaining("broker unreachable") },
      },
    ]);
  });

  it("stays silent for a failed notification", async () => {
    const out = await drive("/nonexistent/broker.sock", [
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/x" }),
    ]);
    expect(out).toEqual([]);
  });
});

describe("runBridge with the work tree", () => {
  const back = process.cwd();
  afterEach(() => process.chdir(back));
  const withFiles = async (messages: ReadonlyArray<object>, given = true) => {
    const seen: Array<Seen> = [];
    const socket = await fakeBroker(seen);
    const files = join(realpathSync(mkdtempSync(join(tmpdir(), "fck-tree-"))), "work");
    mkdirSync(files);
    writeFileSync(join(files, "a"), "hello\n");
    const input = new PassThrough();
    const output = new PassThrough();
    let written = "";
    output.on("data", (chunk) => (written += chunk));
    const done = runBridge({
      socket,
      token: "tok-of-the-box",
      input,
      output,
      ...(given ? { files } : {}),
    });
    for (const message of messages) input.write(`${JSON.stringify(message)}\n`);
    input.end();
    await done;
    const replies = written
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { id: number; result: Record<string, unknown> });
    return { seen, replies, written };
  };
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const read = (args: unknown, id: number | undefined = 2) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "fs_read", arguments: args },
  });

  it("adds its tools to the broker's list and answers them itself", async () => {
    const { seen, replies, written } = await withFiles([
      list,
      read({ path: "a" }),
      read({ path: "/etc/passwd" }, 3),
    ]);
    expect((replies[0]!.result.tools as Array<{ name: string }>).map(({ name }) => name)).toEqual([
      "fs_read",
      "fs_list",
      "fs_search",
    ]);
    expect(replies[1]).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: {
        isError: false,
        content: [
          { type: "text", text: "a: lines 1-1 of 1" },
          { type: "text", text: "hello\n" },
        ],
      },
    });
    expect(replies[2]!.result.isError).toBe(true);
    // The broker heard of the list only, and nothing said holds the capability.
    expect(seen.map(({ body }) => (body as { method: string }).method)).toEqual(["tools/list"]);
    expect(written).not.toContain("tok-of-the-box");
  });

  it("answers no call without an id, and relays every other tool", async () => {
    const { seen, replies } = await withFiles([
      { ...read({ path: "a" }), id: undefined },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "submit_done" } },
      { jsonrpc: "2.0", id: 5, method: "tools/call" },
    ]);
    expect(replies).toEqual([]);
    expect(seen).toHaveLength(2);
  });

  it("has none of them when it is not given the work tree", async () => {
    const { seen, replies } = await withFiles([list, read({ path: "a" })], false);
    expect(replies.map(({ result }) => result)).toEqual([{ tools: [] }]);
    expect(seen).toHaveLength(2);
  });
});

const LATE =
  "a submission was sent and is not known to be refused: the files of the work no longer change";

describe("runBridge with a work tree it may write", () => {
  const back = process.cwd();
  afterEach(() => process.chdir(back));
  const drive = async (messages: ReadonlyArray<object>, filesWritable: boolean | undefined) => {
    const seen: Array<Seen> = [];
    const socket = await fakeBroker(seen);
    const files = realpathSync(mkdtempSync(join(tmpdir(), "fck-tree-")));
    const input = new PassThrough();
    const output = new PassThrough();
    let written = "";
    output.on("data", (chunk) => (written += chunk));
    const done = runBridge({ socket, token: "tok", input, output, files, filesWritable });
    messages.forEach((message, id) =>
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...message })}\n`),
    );
    input.end();
    await done;
    const replies = written
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { result?: Record<string, unknown> });
    return { replies, files, asked: seen.length };
  };
  const call = (name: string, args: object) => ({
    method: "tools/call",
    params: { name, arguments: args },
  });
  const list = { method: "tools/list" };
  const names = (reply: { result?: Record<string, unknown> } | undefined) =>
    ((reply?.result?.tools ?? []) as Array<{ name: string }>).map(({ name }) => name);

  it("lists the tools that write and answers them itself", async () => {
    const { replies, files, asked } = await drive(
      [list, call("fs_write", { path: "d/a", content: "hi" })],
      true,
    );
    expect(names(replies[0])).toEqual([
      "fs_read",
      "fs_list",
      "fs_search",
      "fs_write",
      "fs_edit",
      "fs_delete",
    ]);
    expect(replies[1]).toMatchObject({ result: { isError: false } });
    expect(readFileSync(join(files, "d/a"), "utf8")).toBe("hi");
    expect(asked).toBe(1);
  });

  it("has none of them unless it is told", async () => {
    for (const writable of [false, undefined]) {
      const { replies, files, asked } = await drive(
        [list, call("fs_write", { path: "a", content: "hi", answer: false })],
        writable,
      );
      expect(names(replies[0])).toEqual(["fs_read", "fs_list", "fs_search"]);
      expect(existsSync(join(files, "a"))).toBe(false);
      // Not ours, so the broker is asked; the real one has no such tool.
      expect(asked).toBe(2);
    }
  });

  it("changes nothing once the work was taken, and still reads; a refused submission ends nothing", async () => {
    const { replies, files } = await drive(
      [
        call("submit_done", { answer: false }),
        call("fs_write", { path: "a", content: "one" }),
        call("submit_done", { answer: true }),
        call("fs_write", { path: "a", content: "two" }),
        call("fs_edit", { path: "a", oldText: "one", newText: "two" }),
        call("fs_delete", { path: "a" }),
        call("fs_read", { path: "a" }),
      ],
      true,
    );
    expect(readFileSync(join(files, "a"), "utf8")).toBe("one");
    expect(replies[1]).toMatchObject({ result: { isError: false } });
    for (const at of [3, 4, 5])
      expect(replies[at]?.result).toEqual({
        isError: true,
        content: [{ type: "text", text: LATE }],
      });
    expect(replies[6]).toMatchObject({ result: { isError: false } });
  });

  const refused = { result: { structuredContent: { accepted: false, errors: [], remaining: 1 } } };
  const over = (reason: string) => ({
    result: { structuredContent: { accepted: false, reason } },
  });
  it.each([
    ["the connection is cut", "cut"],
    ["HTTP 500", "500"],
    ["an empty result", { result: {} }],
    ["not_running", over("not_running")],
    ["schema_unmet", over("schema_unmet")],
    ["an internal error", { error: { code: -32603, message: "Internal error" } }],
  ])(
    "changes nothing after a submission answered by %s, until one is refused",
    async (_, answer) => {
      const { replies, files, asked } = await drive(
        [
          call("submit_done", { answer }),
          call("fs_write", { path: "a", content: "late" }),
          call("submit_done", { answer: refused }),
          call("fs_write", { path: "b", content: "again" }),
        ],
        true,
      );
      expect(replies[1]?.result).toEqual({
        isError: true,
        content: [{ type: "text", text: LATE }],
      });
      expect(existsSync(join(files, "a"))).toBe(false);
      // Submitting again is never stopped here.
      expect(asked).toBe(2);
      expect(readFileSync(join(files, "b"), "utf8")).toBe("again");
    },
  );
});

describe("workGate", () => {
  const submit = { id: 1, method: "tools/call", params: { name: "submit_done" } };
  const said = (body: object, id: unknown = 1) => JSON.stringify({ jsonrpc: "2.0", id, ...body });
  const outcome = (structuredContent: object) => ({ result: { structuredContent } });
  const refused = said(outcome({ accepted: false, errors: ["x"], remaining: 2 }));
  const error = (code: unknown) => said({ error: { code, message: "x" } });
  const both = (code: number, content: object) => said({ error: { code }, ...outcome(content) });
  const late = { isError: true, content: [{ type: "text", text: LATE }] };
  const closedAfter = (...answers: ReadonlyArray<ReadonlyArray<string>>) => {
    const gate = workGate(true);
    for (const lines of answers) gate.relayed(submit, lines);
    return gate.refusal("fs_write") !== undefined;
  };

  it("is open until a submission, and then shut to the tools that write alone", () => {
    const gate = workGate(true);
    for (const name of ["fs_write", "fs_edit", "fs_delete"])
      expect(gate.refusal(name)).toBeUndefined();
    gate.relayed(submit, []);
    for (const name of ["fs_write", "fs_edit", "fs_delete"])
      expect(gate.refusal(name)).toEqual(late);
    for (const name of ["fs_read", "fs_list", "fs_search", "submit_done"])
      expect(gate.refusal(name)).toBeUndefined();
  });

  it("answers for no tool of a run that may only read", () => {
    const gate = workGate(false);
    gate.relayed(submit, []);
    expect(gate.refusal("fs_write")).toBeUndefined();
  });

  it("hears submissions alone", () => {
    const gate = workGate(true);
    for (const message of [
      { id: 1, method: "tools/list" },
      { id: 1, method: "tools/call" },
      { id: 1, method: "tools/call", params: { name: "other_submit_" } },
      { id: 1, method: "prompts/get", params: { name: "submit_done" } },
    ])
      gate.relayed(message, []);
    expect(gate.refusal("fs_write")).toBeUndefined();
    gate.relayed({ ...submit, params: { name: "submit_" } }, []);
    expect(gate.refusal("fs_write")).toEqual(late);
  });

  it.each([
    ["a refusal that may be made good", [refused]],
    [
      "the same after a notification",
      [JSON.stringify({ jsonrpc: "2.0", method: "notifications/x" }), refused],
    ],
    ["invalid params", [error(-32602)]],
    ["an unknown method", [error(-32601)]],
    ["an invalid request", [error(-32600)]],
  ])("stays open after %s", (_, lines) => {
    expect(closedAfter(lines)).toBe(false);
  });

  it.each([
    ["nothing", []],
    ["null", ["null"]],
    ["an acceptance", [said(outcome({ accepted: true, port: "done" }))]],
    ["not_running", [said(outcome({ accepted: false, reason: "not_running" }))]],
    ["schema_unmet", [said(outcome({ accepted: false, reason: "schema_unmet", errors: [] }))]],
    ["a reason not known here", [said(outcome({ accepted: false, reason: "x" }))]],
    ["an empty result", [said({ result: {} })]],
    ["a result of null", [said({ result: null })]],
    ["an outcome that does not say", [said(outcome({ remaining: 2 }))]],
    ["an internal error", [error(-32603)]],
    ["an error of the server's own", [error(-32000)]],
    ["an error without a code", [said({ error: {} })]],
    ["a refusal of another call", [said(outcome({ accepted: false }), 2)]],
    ["an error and an acceptance in one", [both(-32602, { accepted: true })]],
    ["an error and a refusal in one", [both(-32000, { accepted: false })]],
    ["an error and a result of null in one", [said({ error: { code: -32602 }, result: null })]],
    ["a refusal and an acceptance", [refused, said(outcome({ accepted: true }))]],
  ])("shuts after %s", (_, lines) => {
    expect(closedAfter(lines)).toBe(true);
  });

  it("shuts after a submission without an id, which nothing answers", () => {
    const gate = workGate(true);
    gate.relayed({ ...submit, id: undefined }, [JSON.stringify(outcome({ accepted: false }))]);
    expect(gate.refusal("fs_write")).toEqual(late);
  });

  it("is opened again by a refusal, for the work still runs; an error tells of its own call alone", () => {
    const taken = [said(outcome({ accepted: true }))];
    expect(closedAfter([], [refused])).toBe(false);
    expect(closedAfter([], [error(-32602)])).toBe(true);
    expect(closedAfter(taken, [error(-32602)])).toBe(true);
    expect(closedAfter([refused], [error(-32602)])).toBe(false);
  });
});

describe("interpretAnswer", () => {
  const request = { id: 1, method: "tools/list" };
  const ok = (body: string, type = "application/json", sessionId?: string) => ({
    status: 200,
    type,
    sessionId,
    body,
  });

  it("writes a JSON body as one line and keeps the session", () => {
    expect(
      interpretAnswer(request, ok(' {"jsonrpc":"2.0","id":1,"result":{}} \n'), { sessionId: "s" }),
    ).toEqual({
      lines: ['{"jsonrpc":"2.0","id":1,"result":{}}\n'],
      session: { sessionId: "s" },
    });
  });

  it("writes every SSE event, also with a charset in the content type", () => {
    const sse = 'data: {"id":1}\n\ndata: {"id":2}\n\n';
    expect(interpretAnswer(request, ok(sse, "text/event-stream; charset=utf-8"), {}).lines).toEqual(
      ['{"id":1}\n', '{"id":2}\n'],
    );
  });

  it("writes nothing for an empty body (202)", () => {
    expect(
      interpretAnswer({ method: "notifications/x" }, { ...ok("  "), status: 202 }, {}),
    ).toEqual({
      lines: [],
      session: {},
    });
  });

  it("takes the protocol version from initialize only, and the session id from any answer", () => {
    const body = '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-11-25"}}';
    expect(
      interpretAnswer({ id: 1, method: "initialize" }, ok(body, "application/json", "s1"), {})
        .session,
    ).toEqual({
      sessionId: "s1",
      protocolVersion: "2025-11-25",
    });
    expect(interpretAnswer({ id: 1, method: "tools/list" }, ok(body), {}).session).toEqual({});
    expect(
      interpretAnswer(
        { id: 1, method: "initialize" },
        ok('{"id":1,"result":{"protocolVersion":7}}'),
        {},
      ).session,
    ).toEqual({});
  });

  it.each([
    [399, 1],
    [400, 0],
    [401, 0],
  ])("treats HTTP %i as failed: %i lines are answers", (status, answers) => {
    const result = interpretAnswer(request, { ...ok('{"id":1}'), status }, {});
    expect(result.lines.filter((line) => !line.includes("error")).length).toBe(answers);
  });

  it("answers a failed request with an error and stays silent for a failed notification or response", () => {
    expect(interpretAnswer(request, { failed: "ENOENT" }, {}).lines).toEqual([
      '{"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"broker unreachable: ENOENT"}}\n',
    ]);
    expect(interpretAnswer({ method: "notifications/x" }, { failed: "x" }, {}).lines).toEqual([]);
    expect(interpretAnswer({ id: 3 }, { ...ok(""), status: 500 }, {}).lines).toEqual([]);
  });
});

describe("parseSse details", () => {
  it("removes exactly one space after data:", () => {
    expect(parseSse("data:  x y\n\n")).toEqual([" x y"]);
    expect(parseSse("data:a b\n\n")).toEqual(["a b"]);
  });
});

/** Go's regular expressions, which agy reads a schema's `pattern` with, know no lookahead. */
const AHEAD = "^(?!/).+$";
const NAME = { type: "string", minLength: 1, pattern: AHEAD };
const PLAIN = { type: "string", minLength: 1 };
const pathsOf = (path: object) => ({
  type: "object",
  properties: { path, lines: { anyOf: [{ type: "array", items: path }, { type: "null" }] } },
  required: ["path", "lines"],
  additionalProperties: false,
});

describe("withoutPatterns", () => {
  it.each([
    ["in a property, a list and a choice", pathsOf(NAME), pathsOf(PLAIN)],
    [
      "in a definition, a tuple, all of several, and what other keys and their names are",
      {
        $defs: { a: NAME },
        definitions: { b: NAME },
        type: ["array", "object"],
        prefixItems: [NAME, { $ref: "#/$defs/a" }],
        allOf: [NAME],
        additionalProperties: NAME,
        propertyNames: NAME,
        // A note on a string, which nothing checks before: it is left out, whatever it holds.
        contentSchema: { properties: null },
      },
      {
        $defs: { a: PLAIN },
        definitions: { b: PLAIN },
        type: ["array", "object"],
        prefixItems: [PLAIN, { $ref: "#/$defs/a" }],
        allOf: [PLAIN],
        additionalProperties: PLAIN,
        propertyNames: PLAIN,
      },
    ],
  ])("takes it off %s, and nothing else", (_, schema, plain) => {
    expect(withoutPatterns(schema)).toEqual(plain);
  });

  it("keeps a property of that name, and takes the pattern off one named as a keyword is", () => {
    const names = (of: object) => ({
      type: "object",
      properties: { pattern: of, default: of, enum: of, const: of, patternProperties: of },
      required: ["pattern"],
    });
    expect(withoutPatterns(names(NAME))).toEqual(names(PLAIN));
  });

  it("leaves data as it is: what a value may be, an example, a note", () => {
    const data = { pattern: AHEAD, oneOf: [NAME] };
    const schema = { const: data, enum: [data], default: data, examples: [data], "x-note": data };
    expect(withoutPatterns(schema)).toEqual(schema);
  });

  it("still takes all that the schema takes: names by a pattern, and one alone of several", () => {
    expect(
      withoutPatterns({
        type: "object",
        properties: { a: NAME },
        patternProperties: { [AHEAD]: NAME },
        additionalProperties: false,
      }),
    ).toEqual({ type: "object", properties: { a: PLAIN } });
    // Without their patterns both may hold, which `oneOf` refuses.
    expect(withoutPatterns({ oneOf: [NAME, { ...NAME, pattern: "^a" }] })).toEqual({
      anyOf: [PLAIN, PLAIN],
    });
    // Two choices have no one keyword: the one that was `anyOf` is kept.
    const both = { anyOf: [NAME], oneOf: [{ type: "string" }] };
    expect(withoutPatterns(both)).toEqual({ anyOf: [PLAIN] });
    expect(withoutPatterns({ oneOf: both.oneOf, anyOf: both.anyOf })).toEqual({ anyOf: [PLAIN] });
  });

  it("adds no choice to a schema that has none", () => {
    expect(withoutPatterns(NAME)).toStrictEqual(PLAIN);
  });

  it("gives back what is no schema", () => {
    for (const other of [true, false, null, "pattern", 7])
      expect(withoutPatterns(other)).toBe(other);
  });
});

describe("the bridge's list for a CLI that cannot read every pattern", () => {
  const TOOL = { name: "submit_done", description: "pattern", inputSchema: pathsOf(NAME) };
  const back = process.cwd();
  afterEach(() => process.chdir(back));
  const listed = async (more: { readonly files?: string; readonly patterns?: boolean }) => {
    const socket = await fakeBroker([], [TOOL, { name: "odd" }]);
    const input = new PassThrough();
    const output = new PassThrough();
    let written = "";
    output.on("data", (chunk) => (written += chunk));
    const done = runBridge({ socket, token: "tok", input, output, ...more });
    input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    await done;
    return (JSON.parse(written) as { result: { tools: ReadonlyArray<object> } }).result.tools;
  };
  const files = () => realpathSync(mkdtempSync(join(tmpdir(), "fck-tree-")));

  it("has none, with the work tree or without it", async () => {
    const plain = [{ ...TOOL, inputSchema: pathsOf(PLAIN) }, { name: "odd" }];
    expect(await listed({ patterns: false })).toEqual(plain);
    const tools = await listed({ patterns: false, files: files() });
    expect(tools.slice(0, 2)).toEqual(plain);
    expect(tools).toHaveLength(5);
  });

  it("is the broker's own for every other CLI", async () => {
    for (const patterns of [{}, { patterns: true }]) {
      expect(await listed(patterns)).toEqual([TOOL, { name: "odd" }]);
      expect((await listed({ ...patterns, files: files() })).slice(0, 2)).toEqual([
        TOOL,
        { name: "odd" },
      ]);
    }
  });

  it("is the only answer it changes, whatever another holds", async () => {
    const socket = await fakeBroker([]);
    const input = new PassThrough();
    const output = new PassThrough();
    let written = "";
    output.on("data", (chunk) => (written += chunk));
    const done = runBridge({
      socket,
      token: "tok",
      input,
      output,
      patterns: false,
      files: files(),
    });
    const result = { tools: [TOOL] };
    const params = { name: "submit_done", arguments: { answer: { result } } };
    input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params })}\n`);
    await done;
    expect(JSON.parse(written)).toEqual({ jsonrpc: "2.0", id: 1, result });
  });

  const started = async (
    args: ReadonlyArray<string>,
    token: Readonly<Record<string, string>> = { FCK_BROKER_TOKEN: "tok" },
    seen: Array<Seen> = [],
  ) => {
    const socket = await fakeBroker(seen, [TOOL]);
    const script = join(import.meta.dirname, "../../src/sandbox/mcp-bridge.ts");
    const child = spawn(process.execPath, [script, ...args.map((a) => (a === "S" ? socket : a))], {
      env: { ...process.env, ...token },
      stdio: ["pipe", "pipe", "ignore"],
    });
    let written = "";
    child.stdout.on("data", (chunk) => (written += chunk));
    child.stdin.on("error", () => {});
    child.stdin.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    const code = await new Promise((resolve) => child.on("close", resolve));
    const { result } = JSON.parse(written || "{}") as {
      result?: { tools: ReadonlyArray<{ name: string; inputSchema: object }> };
    };
    return { code, schema: result?.tools[0]?.inputSchema, tools: result?.tools.length };
  };

  it("has its capability from a file where it is given one, before its environment", async () => {
    const path = join(files(), "capability");
    writeFileSync(path, "from-file");
    const authorized = async (token: Readonly<Record<string, string>>) => {
      const seen: Array<Seen> = [];
      const { code } = await started(["S"], token, seen);
      return [code, ...seen.map(({ headers }) => headers.authorization)];
    };
    expect(await authorized({ FCK_BROKER_TOKEN_FILE: path })).toEqual([0, "Bearer from-file"]);
    expect(await authorized({ FCK_BROKER_TOKEN_FILE: path, FCK_BROKER_TOKEN: "tok" })).toEqual([
      0,
      "Bearer from-file",
    ]);
    expect(await authorized({ FCK_BROKER_TOKEN: "tok" })).toEqual([0, "Bearer tok"]);
    writeFileSync(path, "");
    expect(await authorized({ FCK_BROKER_TOKEN_FILE: path })).toEqual([64]);
    expect((await authorized({ FCK_BROKER_TOKEN_FILE: `${path}-gone` }))[0]).not.toBe(0);
  });

  it("is asked for by the first argument, before the ones there were", async () => {
    const plain = pathsOf(PLAIN);
    expect(await started(["S"])).toEqual({ code: 0, schema: pathsOf(NAME), tools: 1 });
    expect(await started(["--no-patterns", "S"])).toEqual({ code: 0, schema: plain, tools: 1 });
    expect(await started(["--no-patterns", "S", files(), "write"])).toEqual({
      code: 0,
      schema: plain,
      tools: 7,
    });
    expect((await started(["--no-patterns"])).code).toBe(64);
  });
});
