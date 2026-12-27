import { isDeepStrictEqual } from "node:util";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { PartDefect } from "../engine/services.ts";
import { submitBrokerLayer } from "../mcp/submit.ts";
import { initialRunState, reduceRun } from "../reducer/reduce-run.ts";
import type { RunState } from "../reducer/types.ts";
import type { DurableEvent } from "../schema/types.ts";
import type { Bells } from "../store/events.ts";
import type { ReadSql, WriteSql } from "../store/sql.ts";

/*
 * What the simulator observes from outside the engine: the SSE stream, the MCP submit
 * broker, the Gate answer endpoint and the snapshot (docs/design/m2-w0c-engine.md §1-1).
 */

/** Reads an SSE stream across arbitrary chunk boundaries until a terminal Run event arrives. */
export const readSseUntilTerminal = (
  response: Response,
  runId: string,
): Effect.Effect<{ readonly state: RunState; readonly count: number }, PartDefect> => {
  if (!response.ok || response.body === null) {
    return Effect.fail(
      new PartDefect({ reason: `SSE request failed with status ${response.status}` }),
    );
  }
  const body = response.body;
  return Effect.tryPromise({
    try: async (signal) => {
      const reader = body.getReader();
      signal.addEventListener("abort", () => reader.cancel().catch(() => undefined));
      const decoder = new TextDecoder();
      let buffer = "";
      let state = initialRunState(runId);
      let count = 0;
      try {
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
          const value = chunk.value;
          buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
          const blocks = buffer.split("\n\n");
          buffer = blocks.pop()!;
          for (const block of blocks) {
            const dataLines: Array<string> = [];
            for (const line of block.split("\n")) {
              if (line.startsWith("data:")) {
                dataLines.push(line.slice(5).replace(/^ /, ""));
              }
            }
            if (dataLines.length === 0) continue;
            const event = JSON.parse(dataLines.join("\n")) as DurableEvent;
            state = reduceRun(state, event);
            count += 1;
            if (
              event.type === "run.completed" ||
              event.type === "run.failed" ||
              event.type === "run.cancelled"
            ) {
              return { state, count };
            }
          }
        }
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
      throw new Error("SSE stream closed before terminal run event");
    },
    catch: (error) => new PartDefect({ reason: `SSE read error: ${String(error)}` }),
  });
};

/** The in-process submit broker of one execution, served as a web handler for the scope. */
export const brokerFor = (execId: string, capability: string) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<WriteSql | ReadSql | Bells>();
    const mcpRoutes = submitBrokerLayer(execId, capability).pipe(
      Layer.provideMerge(Layer.succeedContext(context)),
      Layer.provide(HttpServer.layerServices),
    );
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(mcpRoutes as never, { disableLogger: true })),
      ({ dispose }) => Effect.promise(dispose),
    );
    return handler as (request: Request) => Promise<Response>;
  });

/** Submits a port payload through a `submitBrokerLayer` `/mcp` handler. */
export const submitPortViaMcp = (
  execId: string,
  capability: string,
  port: string,
  payload: unknown,
  authHeader = capability,
  mcpTransport?: (request: Request) => Promise<Response>,
): Effect.Effect<void, PartDefect, WriteSql | ReadSql | Bells> =>
  Effect.scoped(
    Effect.gen(function* () {
      const mcpHandler = mcpTransport ?? (yield* brokerFor(execId, capability));
      const rpcBody = yield* Effect.tryPromise({
        try: async () => {
          const mcpPost = async (body: unknown, sessionId: string | null): Promise<Response> => {
            const res = await mcpHandler(
              new Request("http://box/mcp", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  accept: "application/json, text/event-stream",
                  "mcp-protocol-version": "2025-11-25",
                  authorization: `Bearer ${authHeader}`,
                  ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
                },
                body: JSON.stringify(body),
              }),
            );
            if (!res.ok) throw new Error(`MCP returned ${res.status}`);
            return res;
          };
          const initRes = await mcpPost(
            {
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2025-11-25",
                capabilities: {},
                clientInfo: { name: "fcktory-sim", version: "1" },
              },
            },
            null,
          );
          const initBody = (await initRes.json()) as { readonly id?: number };
          if (initBody.id !== 1) throw new Error("MCP initialize missing matching id");
          const sessionId = initRes.headers.get("mcp-session-id");
          await mcpPost({ jsonrpc: "2.0", method: "notifications/initialized" }, sessionId);
          const callRes = await mcpPost(
            {
              jsonrpc: "2.0",
              id: 2,
              method: "tools/call",
              params: { name: `submit_${port}`, arguments: payload },
            },
            sessionId,
          );
          return callRes.json() as Promise<{
            readonly result?: {
              readonly structuredContent?: {
                readonly accepted?: boolean;
                readonly port?: string;
              };
            };
          }>;
        },
        catch: (err) => new PartDefect({ reason: `MCP submit failed: ${String(err)}` }),
      });
      const sc = rpcBody.result?.structuredContent;
      return { rpcBody, ok: sc?.accepted === true && sc.port === port };
    }),
  ).pipe(
    Effect.flatMap(({ rpcBody, ok }) =>
      ok
        ? Effect.void
        : Effect.fail(
            new PartDefect({
              reason: `MCP submit_${port} rejected for ${execId}: ${JSON.stringify(rpcBody)}`,
            }),
          ),
    ),
  );

/** Resolves a human gate via HTTP `POST /gates/:gateId/answer`. */
export const postGateAnswer = (
  handler: (request: Request) => Promise<Response>,
  ownerToken: string,
  gateId: string,
  idempotencyKey: string,
  payload: unknown,
): Effect.Effect<void, PartDefect> =>
  Effect.tryPromise({
    try: async () => {
      const res = await handler(
        new Request(`http://fcktory/gates/${gateId}/answer`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
            "idempotency-key": idempotencyKey,
          },
          body: JSON.stringify(payload),
        }),
      );
      if (!res.ok) {
        throw new Error(`POST /gates/${gateId}/answer failed with ${res.status}`);
      }
    },
    catch: (err) => new PartDefect({ reason: `gate answer failed: ${String(err)}` }),
  });

/** Verifies snapshot response and SSE-to-snapshot equivalence invariants. */
export const verifySimulationOutcome = (
  sseResult: { readonly state: RunState; readonly count: number },
  snapshotRes: Response,
): Effect.Effect<
  { readonly asOfSeq: number; readonly state: RunState; readonly sseMatchesSnapshot: boolean },
  PartDefect
> => {
  if (!snapshotRes.ok) {
    return Effect.fail(
      new PartDefect({ reason: `snapshot returned status ${snapshotRes.status}` }),
    );
  }
  return Effect.tryPromise({
    try: () =>
      snapshotRes.json() as Promise<{ readonly asOfSeq: number; readonly state: RunState }>,
    catch: (err) => new PartDefect({ reason: `snapshot JSON parse failed: ${String(err)}` }),
  }).pipe(
    Effect.flatMap((snapshotBody) => {
      const sseMatchesSnapshot = isDeepStrictEqual(sseResult.state, snapshotBody.state);
      if (
        sseResult.count <= 0 ||
        sseResult.count !== snapshotBody.asOfSeq ||
        !sseMatchesSnapshot ||
        snapshotBody.state.status !== "completed"
      ) {
        return Effect.fail(
          new PartDefect({
            reason: `simulation invariant failed: count=${sseResult.count}, asOfSeq=${snapshotBody.asOfSeq}, sseMatches=${sseMatchesSnapshot}, status=${snapshotBody.state.status}`,
          }),
        );
      }
      return Effect.succeed({
        asOfSeq: snapshotBody.asOfSeq,
        state: snapshotBody.state,
        sseMatchesSnapshot,
      });
    }),
  );
};
