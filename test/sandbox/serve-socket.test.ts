import { mkdtempSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Effect, Exit, Scope } from "effect";
import { brokerRequestProblem, serveOnSocket } from "../../src/sandbox/serve-socket.ts";

const socketPath = () => join(mkdtempSync(join(tmpdir(), "fck-serve-")), "broker.sock");

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

/** Serves `handler` on a fresh socket until the test ends. */
const serve = async (
  handler: (request: Request) => Promise<Response>,
  limits?: Parameters<typeof serveOnSocket>[2],
) => {
  const path = socketPath();
  const scope = Effect.runSync(Scope.make());
  await Effect.runPromise(serveOnSocket(path, handler, limits).pipe(Scope.provide(scope)));
  close = () => Effect.runPromise(Scope.close(scope, Exit.void));
  return path;
};

/** Writes `parts` (a string, or chunks sent 30 ms apart) and collects the reply until close. */
/**
 * How long `raw` waits for the server to close. Every limit under test is a few
 * hundred ms and without it the socket never closes, so a long wait separates
 * the two even on a loaded machine; no test asserts elapsed time.
 */
const PATIENCE_MS = 10_000;

const raw = (path: string, parts: string | ReadonlyArray<string | Buffer>, waitMs = PATIENCE_MS) =>
  new Promise<{ readonly reply: string; readonly closed: boolean }>((resolve) => {
    const socket: Socket = connect(path);
    let reply = "";
    const done = (closed: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve({ reply, closed });
    };
    const timer = setTimeout(() => done(false), waitMs);
    socket.on("data", (chunk) => (reply += chunk.toString("latin1")));
    socket.on("error", () => undefined);
    socket.on("close", () => done(true));
    const chunks = typeof parts === "string" ? [parts] : parts;
    chunks.forEach((chunk, index) => setTimeout(() => socket.write(chunk), index * 30));
  });

const echoLength = async (request: Request) =>
  new Response(String((await request.arrayBuffer()).byteLength));

const statusOf = (reply: string) => Number(/^HTTP\/1\.1 (\d{3})/.exec(reply)?.[1]);

describe("brokerRequestProblem", () => {
  it.each([
    ["POST", "/mcp", undefined, undefined],
    ["GET", "/mcp", undefined, undefined],
    ["DELETE", "/mcp", undefined, undefined],
    ["POST", "/mcp", "1048576", undefined],
    ["POST", "/mcp", "1048577", 413],
    ["TRACE", "/mcp", undefined, 405],
    ["CONNECT", "/mcp", undefined, 405],
    ["HEAD", "/mcp", undefined, 405],
    [undefined, "/mcp", undefined, 405],
    ["GET", "*", undefined, 400],
    ["GET", "http://evil/x", undefined, 400],
    ["GET", "//evil/x", undefined, 400],
    ["GET", undefined, undefined, 400],
    ["POST", "/mcp", "-1", 400],
    ["POST", "/mcp", "12abc", 400],
  ])("%s %s with Content-Length %s → %s", (method, url, length, expected) => {
    expect(brokerRequestProblem(method, url, length, 1_048_576)).toBe(expected);
  });
});

describe("serveOnSocket against a hostile box", { timeout: 2 * PATIENCE_MS }, () => {
  it("answers TRACE with 405 and keeps serving", async () => {
    const path = await serve(echoLength);
    const trace = await raw(path, "TRACE /mcp HTTP/1.1\r\nHost: box\r\n\r\n");
    expect(statusOf(trace.reply)).toBe(405);
    const next = await raw(
      path,
      "POST /mcp HTTP/1.1\r\nHost: box\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi",
    );
    expect(statusOf(next.reply)).toBe(200);
    expect(next.reply.split("\r\n\r\n")[1]).toMatch(/^(?:1\r\n)?2/);
  });

  it("answers an absolute-form target with 400 instead of crashing", async () => {
    const path = await serve(echoLength);
    const reply = await raw(path, "GET http://evil/x HTTP/1.1\r\nHost: box\r\n\r\n");
    expect(statusOf(reply.reply)).toBe(400);
  });

  it("refuses a declared body over the limit with 413 without calling the handler", async () => {
    let called = false;
    const path = await serve(
      async (request) => {
        called = true;
        return echoLength(request);
      },
      { maxBodyBytes: 1024 },
    );
    const reply = await raw(
      path,
      "POST /mcp HTTP/1.1\r\nHost: box\r\nContent-Length: 2048\r\n\r\n" + "a".repeat(2048),
    );
    expect(statusOf(reply.reply)).toBe(413);
    expect(called).toBe(false);
  });

  it("cuts a chunked body at the limit and answers 413", async () => {
    let seen: number | undefined;
    const path = await serve(
      async (request) => {
        const response = await echoLength(request);
        seen = Number(await response.clone().text());
        return response;
      },
      { maxBodyBytes: 1024 },
    );
    const chunk = (text: string) => `${text.length.toString(16)}\r\n${text}\r\n`;
    const reply = await raw(path, [
      "POST /mcp HTTP/1.1\r\nHost: box\r\nTransfer-Encoding: chunked\r\n\r\n",
      chunk("a".repeat(800)),
      chunk("b".repeat(800)),
      "0\r\n\r\n",
    ]);
    expect(statusOf(reply.reply)).toBe(413);
    expect(seen).toBeUndefined();
  });

  it("answers 413 to a chunked body over the limit sent in one burst (audit 3a-1 R2-N2)", async () => {
    const path = await serve(echoLength, { maxBodyBytes: 1024 });
    const chunk = (text: string) => `${text.length.toString(16)}\r\n${text}\r\n`;
    for (let i = 0; i < 20; i += 1) {
      const reply = await raw(
        path,
        "POST /mcp HTTP/1.1\r\nHost: box\r\nTransfer-Encoding: chunked\r\n\r\n" +
          chunk("a".repeat(800)) +
          chunk("b".repeat(800)) +
          "0\r\n\r\n",
      );
      expect(statusOf(reply.reply)).toBe(413);
    }
  });

  it("closes connections beyond the limit at once", async () => {
    const path = await serve(echoLength, { maxConnections: 2 });
    const held = [connect(path), connect(path)];
    for (const socket of held) socket.on("error", () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const third = await raw(path, "POST /mcp HTTP/1.1\r\nHost: box\r\n");
    expect(third).toEqual({ reply: "", closed: true });
    for (const socket of held) socket.destroy();
  });

  it("drops a head that never ends", async () => {
    const path = await serve(echoLength, { headersTimeoutMs: 200 });
    const slow = await raw(path, ["POST /mcp HTTP/1.1\r\n", "X-Slow: 1\r\n"]);
    expect(slow.closed).toBe(true);
  });
});
