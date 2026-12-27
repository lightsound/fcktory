import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { Effect, Exit, Scope } from "effect";
import { FINDINGS_V2 } from "../../src/ir/findings.ts";
import { submitBrokerLayer } from "../../src/mcp/submit.ts";
import { runBridge } from "../../src/sandbox/mcp-bridge.ts";
import { serveOnSocket, toWebRequest } from "../../src/sandbox/serve-socket.ts";
import { append } from "../../src/store/events.ts";
import { openExecution } from "../../src/store/executions.ts";
import { webHandler, withStore } from "../support/harness.ts";
import { created } from "../support/created.ts";

/** The driver's claim of the attempt (lease audit B3: a submission is the running attempt's). */
const CLAIM = [
  { type: "node.queued", scope: [], nodeId: "impl", execId: "x", attempt: 1, data: {} },
  { type: "node.started", scope: [], nodeId: "impl", execId: "x", attempt: 1, data: {} },
] as const;

const socketPath = () => join(mkdtempSync(join(tmpdir(), "fck-broker-")), "broker.sock");

const bridge = async (
  socket: string,
  token: string,
  messages: ReadonlyArray<unknown>,
  patterns?: boolean,
) => {
  const input = new PassThrough();
  const output = new PassThrough();
  let written = "";
  output.on("data", (chunk) => (written += chunk));
  const done = runBridge({ socket, token, input, output, patterns });
  for (const message of messages) input.write(`${JSON.stringify(message)}\n`);
  input.end();
  await done;
  return written
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
};

describe("broker path: stdio bridge → Unix socket → submitBrokerLayer", () => {
  it("lists and seals submit_<port> through the real broker", async () => {
    const replies = await withStore(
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
        const handler = yield* webHandler(submitBrokerLayer("x", "cap"));
        const socket = socketPath();
        yield* serveOnSocket(socket, (request) => Effect.runPromise(handler(request)));
        return yield* Effect.promise(() =>
          bridge(socket, "cap", [
            {
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2025-11-25",
                capabilities: {},
                clientInfo: { name: "t", version: "1" },
              },
            },
            { jsonrpc: "2.0", method: "notifications/initialized" },
            { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
            {
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: { name: "submit_pass", arguments: { n: 1 } },
            },
          ]),
        );
      }),
    );
    expect(replies.map((reply) => reply.id)).toEqual([1, 2, 3]);
    expect(replies.every((reply) => reply.error === undefined)).toBe(true);
    const tools = (replies[1]!.result as { tools: ReadonlyArray<{ name: string }> }).tools;
    expect(tools.map((tool) => tool.name)).toEqual(["submit_pass"]);
    expect(
      (replies[2]!.result as { structuredContent: { accepted: boolean } }).structuredContent
        .accepted,
    ).toBe(true);
  });

  it("still refuses a path that a list without patterns no longer tells the form of", async () => {
    const review = (path: string) => ({
      findings: [],
      cleared: [{ path, lines: null, category: "other", reason: "fine" }],
      prior: [],
    });
    const submit = (id: number, path: string) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "submit_approved", arguments: review(path) },
    });
    const replies = await withStore(
      Effect.gen(function* () {
        yield* append("r", [created(), { type: "run.started", scope: [], data: {} }, ...CLAIM]);
        yield* openExecution({
          execId: "x",
          runId: "r",
          nodeId: "impl",
          scope: [],
          ports: { approved: FINDINGS_V2 },
          maxSchemaFailures: 4,
          expiresAt: 1_000,
        });
        const handler = yield* webHandler(submitBrokerLayer("x", "cap"));
        const socket = socketPath();
        yield* serveOnSocket(socket, (request) => Effect.runPromise(handler(request)));
        return yield* Effect.promise(() =>
          bridge(
            socket,
            "cap",
            [
              {
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: {
                  protocolVersion: "2025-11-25",
                  capabilities: {},
                  clientInfo: { name: "t", version: "1" },
                },
              },
              { jsonrpc: "2.0", method: "notifications/initialized" },
              { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
              submit(3, "../secret"),
              submit(4, "/etc/passwd"),
              submit(5, "src/a.ts"),
            ],
            false,
          ),
        );
      }),
    );
    expect(JSON.stringify(replies[1])).toContain('"submit_approved"');
    expect(JSON.stringify(replies[1])).not.toContain('"pattern"');
    expect(
      replies
        .slice(2)
        .map(
          ({ result }) =>
            (result as { structuredContent: { accepted: boolean } }).structuredContent.accepted,
        ),
    ).toEqual([false, false, true]);
  });

  it("is refused without the box's capability", async () => {
    const replies = await withStore(
      Effect.gen(function* () {
        const handler = yield* webHandler(submitBrokerLayer("x", "cap"));
        const socket = socketPath();
        yield* serveOnSocket(socket, (request) => Effect.runPromise(handler(request)));
        return yield* Effect.promise(() =>
          bridge(socket, "guess", [{ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }]),
        );
      }),
    );
    expect(replies).toEqual([
      { jsonrpc: "2.0", id: 1, error: { code: -32603, message: "broker answered HTTP 401" } },
    ]);
  });
});

describe("serveOnSocket", () => {
  it("answers 500 when the handler rejects, and removes the socket with the scope", async () => {
    const socket = socketPath();
    const scope = Effect.runSync(Scope.make());
    await Effect.runPromise(
      serveOnSocket(socket, () => Promise.reject(new Error("x"))).pipe(Scope.provide(scope)),
    );
    const replies = await bridge(socket, "t", [{ jsonrpc: "2.0", id: 9, method: "m" }]);
    expect(replies).toEqual([
      { jsonrpc: "2.0", id: 9, error: { code: -32603, message: "broker answered HTTP 500" } },
    ]);
    await Effect.runPromise(Scope.close(scope, Exit.void));
    expect(existsSync(socket)).toBe(false);
  });

  it("fails to open where it cannot listen", async () => {
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        serveOnSocket("/nonexistent/dir/broker.sock", () => Promise.resolve(new Response())),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
  });
});

describe("toWebRequest", () => {
  it("keeps the method, path, repeated headers, and no body for GET", () => {
    const request = toWebRequest({
      method: "GET",
      url: "/mcp?x=1",
      headers: { a: "1", "set-cookie": ["p=1", "q=2"], skip: undefined },
    } as never);
    expect(request.method).toBe("GET");
    expect(request.url).toBe("http://box/mcp?x=1");
    expect(request.headers.get("a")).toBe("1");
    expect(request.headers.get("set-cookie")).toBe("p=1, q=2");
    expect(request.body).toBeNull();
  });
});

describe("toWebRequest defaults", () => {
  it("defaults to GET on / and sends no body for HEAD", () => {
    const bare = toWebRequest({ headers: {} } as never);
    expect([bare.method, bare.url, bare.body]).toEqual(["GET", "http://box/", null]);
    const head = toWebRequest({ method: "HEAD", url: "/x", headers: {} } as never);
    expect(head.body).toBeNull();
  });
});
