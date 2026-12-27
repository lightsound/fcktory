import { Context, Effect, Layer, type Scope } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { TestClock } from "effect/testing";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Bells } from "../../src/store/events.ts";
import type { ReadSql, WriteSql } from "../../src/store/sql.ts";

/** Runs `use` with a temporary SQLite file path and removes its directory afterwards. */
export const withTempDb = async <A>(use: (filename: string) => Promise<A>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "fcktory-test-"));
  try {
    return await use(join(dir, "factory.db"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

export type Store = WriteSql | ReadSql | Bells;

/**
 * A fresh store. Production modules are imported lazily, so that a mutant
 * which breaks one of them fails inside the oracle's driver, not at load.
 */
const storeLayer = async (filename: string, platform?: string) => {
  const [sql, events] = await Promise.all([
    import("../../src/store/sql.ts"),
    import("../../src/store/events.ts"),
  ]);
  return Layer.merge(
    platform === undefined ? sql.layer(filename) : sql.layer(filename, platform),
    events.bellsLayer,
  );
};

/**
 * Runs `effect` against a fresh store under a `TestClock` (time starts at 0).
 * The store runs the non-darwin durability branch: `fullfsync` costs a full
 * device flush per commit, and the darwin branch is judged by `sql-layers`.
 */
export const withStore = async <A, E>(
  effect: Effect.Effect<A, E, Store | Scope.Scope>,
): Promise<A> =>
  withTempDb(async (filename) =>
    Effect.runPromise(
      effect.pipe(
        Effect.scoped,
        Effect.provide(Layer.merge(await storeLayer(filename, "linux"), TestClock.layer())),
      ),
    ),
  );

/** A web handler for `app` that shares the store of the calling Effect. */
/**
 * Real-time cut for a request or SSE stream that never answers, which only a
 * broken server reaches. It stays below the 30 s test timeout (vite.config.ts),
 * so a stall still fails with its own 599 or `stalled: true` result, and leaves
 * room for a loaded, instrumented machine, where 500 ms and then 3 s were cut short.
 */
const STALL_DEADLINE_MS = 10_000;

export const webHandler = <E, R>(app: Layer.Layer<never, E, R>) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<Store>();
    const routes = app.pipe(
      Layer.provideMerge(Layer.succeedContext(context)),
      Layer.provide(HttpServer.layerServices),
    );
    return yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(routes as never, { disableLogger: true })),
      ({ dispose }) => Effect.promise(dispose),
    ).pipe(
      Effect.map(
        ({ handler }) =>
          (request: Request) =>
            Effect.promise(() => {
              let timer: ReturnType<typeof setTimeout> | undefined;
              const stalled = new Promise<Response>((resolve) => {
                timer = setTimeout(
                  () => resolve(new Response(null, { status: 599 })),
                  STALL_DEADLINE_MS,
                );
              });
              return Promise.race([handler(request), stalled]).finally(() => clearTimeout(timer));
            }),
      ),
    );
  });

export interface SseFrame {
  readonly id?: string;
  readonly event?: string;
  readonly data: string;
}

/** Parses complete SSE frames, skipping comment-only frames such as `: keepalive`. */
const parseFrames = (text: string): ReadonlyArray<SseFrame> =>
  text
    .split("\n\n")
    .filter((block) => block.split("\n").some((line) => line !== "" && !line.startsWith(":")))
    .map((block) => {
      const frame: Record<string, string> = {};
      for (const line of block.split("\n")) {
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        const field = line.slice(0, colon);
        const value = line.slice(colon + 1).replace(/^ /, "");
        frame[field] =
          field === "data" && frame.data !== undefined ? `${frame.data}\n${value}` : value;
      }
      return frame as unknown as SseFrame;
    });

interface FrameReader {
  /** Waits until `done` holds for every frame received so far (or the deadline passes). */
  readonly until: (
    done: (frames: ReadonlyArray<SseFrame>) => boolean,
  ) => Effect.Effect<{ readonly frames: ReadonlyArray<SseFrame>; readonly stalled: boolean }>;
  /** Cancels the body, which ends the server-side stream and its scope. */
  readonly cancel: Effect.Effect<void>;
}

/**
 * An incremental SSE reader. A stream that stalls is cut after `deadlineMs`,
 * which only a broken server ever reaches; the frames received so far are
 * then returned with `stalled: true`.
 */
export const frameReader = (response: Response, deadlineMs = STALL_DEADLINE_MS): FrameReader => {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const frames = () => parseFrames(text.slice(0, text.lastIndexOf("\n\n") + 2));
  return {
    until: (done) =>
      Effect.promise(async () => {
        const deadline = Date.now() + deadlineMs;
        while (!done(frames())) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const stall = new Promise<"stall">((resolve) => {
            timer = setTimeout(() => resolve("stall"), Math.max(0, deadline - Date.now()));
          });
          const chunk = await Promise.race([reader.read(), stall]);
          clearTimeout(timer);
          if (chunk === "stall" || chunk.done) return { frames: frames(), stalled: true };
          text += decoder.decode(chunk.value, { stream: true });
        }
        return { frames: frames(), stalled: false };
      }),
    cancel: Effect.promise(() => reader.cancel()),
  };
};

/** Reads frames until `done`, then cancels the body. */
export const readFrames = (
  response: Response,
  done: (frames: ReadonlyArray<SseFrame>) => boolean,
  deadlineMs?: number,
) => {
  const reader = frameReader(response, deadlineMs);
  return Effect.tap(reader.until(done), () => reader.cancel);
};

/** Wraps a SQL client so every statement it builds is counted and may run a hook after it executes. */
export const instrument = <S extends Context.Service<any, any>>(
  service: S,
  client: Context.Service.Shape<S>,
  after: (sql: string, rows: unknown) => Effect.Effect<void, never, never> = () => Effect.void,
) => {
  const counter = { statements: 0 };
  const proxy = new Proxy(client as (...args: Array<unknown>) => unknown, {
    apply: (target, self, args) => {
      counter.statements += 1;
      const statement = Reflect.apply(target, self, args) as Effect.Effect<unknown>;
      const text = (args[0] as ReadonlyArray<string>).join("?");
      return Effect.tap(statement, (rows) => after(text, rows));
    },
  });
  return { counter, context: Context.make(service, proxy as never) };
};

interface RpcReply {
  readonly status: number;
  readonly jsonrpc?: unknown;
  readonly idMatch?: boolean;
  readonly result?: any;
  readonly error?: { readonly code: number };
}

/**
 * A raw Streamable-HTTP MCP client over a web handler: `initialize` (which
 * may be refused), then JSON-RPC calls that carry the session and the token.
 */
export const mcpClient = (call: (request: Request) => Effect.Effect<Response>, token?: string) => {
  let session: string | null = null;
  let id = 0;
  const send = (method: string, params?: unknown, auth: string | null | undefined = token) =>
    Effect.gen(function* () {
      id += 1;
      const response = yield* call(
        new Request("http://box/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-11-25",
            ...(session === null ? {} : { "mcp-session-id": session }),
            ...(auth == null ? {} : { authorization: `Bearer ${auth}` }),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        }),
      );
      session = response.headers.get("mcp-session-id") ?? session;
      const text = yield* Effect.promise(() => response.text());
      const body = text === "" ? {} : JSON.parse(text);
      return {
        status: response.status,
        jsonrpc: body.jsonrpc,
        idMatch: body.id === id,
        result: body.result,
        error: body.error,
      } as RpcReply;
    });
  return {
    initialize: Effect.gen(function* () {
      const reply = yield* send("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "box", version: "1" },
      });
      if (reply.status === 200) {
        yield* call(
          new Request("http://box/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              "mcp-protocol-version": "2025-11-25",
              "mcp-session-id": session ?? "",
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
          }),
        );
      }
      return reply;
    }),
    send,
  };
};
