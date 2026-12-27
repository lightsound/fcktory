import { rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable, Transform } from "node:stream";
import { Effect, type Scope } from "effect";
import { SandboxError } from "./types.ts";

/** The methods MCP's Streamable HTTP transport uses; anything else never reaches `Request`. */
const BROKER_METHODS: ReadonlySet<string> = new Set(["POST", "GET", "DELETE"]);

/**
 * Why a request from a box is refused before it becomes a Web `Request`, or
 * undefined: a method `Request` may not even accept (TRACE throws), a target
 * that is not origin-form, or a declared body over `maxBodyBytes`.
 */
export const brokerRequestProblem = (
  method: string | undefined,
  url: string | undefined,
  contentLength: string | undefined,
  maxBodyBytes: number,
): 400 | 405 | 413 | undefined => {
  if (method === undefined || !BROKER_METHODS.has(method)) return 405;
  if (url === undefined || !url.startsWith("/") || url.startsWith("//")) return 400;
  if (contentLength === undefined) return undefined;
  if (!/^\d+$/.test(contentLength)) return 400;
  return Number(contentLength) > maxBodyBytes ? 413 : undefined;
};

/** A Web `Request` for a Node request; the host part is fixed, only the path matters. */
export const toWebRequest = (req: IncomingMessage, body?: ReadableStream): Request => {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers.set(key, value);
    else if (Array.isArray(value)) for (const item of value) headers.append(key, item);
  }
  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  // mutator-disable-next-line StringLiteral: equivalent — the URL parser turns "http://box" into "http://box/"
  return new Request(`http://box${req.url ?? "/"}`, {
    method,
    headers,
    ...(hasBody ? { body: body ?? (Readable.toWeb(req) as ReadableStream), duplex: "half" } : {}),
  });
};

/** What one box may spend of the control plane through its broker socket. */
interface BrokerLimits {
  readonly maxBodyBytes: number;
  readonly maxConnections: number;
  readonly headersTimeoutMs: number;
  readonly requestTimeoutMs: number;
}

const DEFAULT_LIMITS: BrokerLimits = {
  maxBodyBytes: 1024 * 1024,
  maxConnections: 16,
  headersTimeoutMs: 5_000,
  requestTimeoutMs: 30_000,
};

// mutator-disable: socket plumbing — covered by serve-socket.test.ts and broker-path.test.ts (real sockets) and the FCK_SANDBOX_IT conformance suite
const send = async (response: Response, res: ServerResponse) => {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body === null) return void res.end();
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
  res.end();
};

const refuse = (res: ServerResponse, status: number) => {
  if (!res.headersSent) res.writeHead(status, { connection: "close" });
  res.end();
};

/**
 * The request body as a stream that errors once it passes `max` bytes. Counted
 * on the Node side, so the overflow leaves the socket open: the rest of the body
 * is read and dropped while the 413 goes out, instead of a reset that could
 * discard the answer (the request timeout still bounds how long that lasts).
 */
const limitedBody = (req: IncomingMessage, max: number, onOverflow: () => void): ReadableStream => {
  let seen = 0;
  const counted = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      seen += chunk.byteLength;
      if (seen <= max) return done(null, chunk);
      onOverflow();
      done(new Error("body too large"));
    },
  });
  counted.on("error", () => {
    req.unpipe(counted);
    req.resume();
  });
  req.pipe(counted);
  return Readable.toWeb(counted) as ReadableStream;
};

/**
 * Refuses once the rest of the request body is read and dropped: closing while
 * the box still sends makes its kernel reset the connection and lose the answer
 * (audit 3a-1 R2-N2). The request timeout bounds how long that may take.
 */
const refuseAfterBody = (req: IncomingMessage, res: ServerResponse, status: number) => {
  if (req.complete) return refuse(res, status);
  req.once("end", () => refuse(res, status));
  req.resume();
};

/** One request, start to end; nothing a box sends may throw out of here. */
const answer = async (
  req: IncomingMessage,
  res: ServerResponse,
  handler: (request: Request) => Promise<Response>,
  limits: BrokerLimits,
) => {
  req.on("error", () => undefined);
  res.on("error", () => undefined);
  let overflow = false;
  try {
    const problem = brokerRequestProblem(
      req.method,
      req.url,
      req.headers["content-length"],
      limits.maxBodyBytes,
    );
    if (problem !== undefined) return refuseAfterBody(req, res, problem);
    const body = limitedBody(req, limits.maxBodyBytes, () => {
      overflow = true;
      // Answer once the rest of the body is read and dropped: closing while the box
      // still sends makes its kernel reset the connection and lose the 413 (R2-N2).
      refuseAfterBody(req, res, 413);
    });
    const response = await handler(toWebRequest(req, body));
    // An overflow answers on its own (above).
    if (overflow) return;
    await send(response, res);
  } catch {
    // The 413 is on its way: destroying now could drop it (audit 3a-1 R2-N2).
    if (overflow) return;
    if (res.headersSent) res.destroy();
    else refuse(res, 500);
  }
};

/**
 * Serves a Web handler (the broker's MCP endpoint) on a Unix socket for one
 * box, closed with the scope; the socket is the box's only way to the broker,
 * so every request is checked and bounded before the handler sees it.
 */
export const serveOnSocket = (
  path: string,
  handler: (request: Request) => Promise<Response>,
  limits: Partial<BrokerLimits> = {},
): Effect.Effect<void, SandboxError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.callback<ReturnType<typeof createServer>, SandboxError>((resume) => {
      const bounded = { ...DEFAULT_LIMITS, ...limits };
      const server = createServer(
        {
          headersTimeout: bounded.headersTimeoutMs,
          requestTimeout: bounded.requestTimeoutMs,
          keepAliveTimeout: bounded.headersTimeoutMs,
          connectionsCheckingInterval: Math.max(50, Math.floor(bounded.headersTimeoutMs / 4)),
        },
        (req, res) => void answer(req, res, handler, bounded),
      );
      server.maxConnections = bounded.maxConnections;
      server.on("clientError", (_cause, socket) => socket.destroy());
      server.once("error", (cause) =>
        resume(
          Effect.fail(
            new SandboxError({ kind: "LaunchFailed", message: `broker: ${cause.message}` }),
          ),
        ),
      );
      server.listen(path, () => resume(Effect.succeed(server)));
    }),
    (server) =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections();
        server.close(() => {
          rmSync(path, { force: true });
          resume(Effect.void);
        });
      }),
  ).pipe(Effect.asVoid);
// mutator-enable
