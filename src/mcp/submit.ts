import { Cause, type Context, Effect, Layer, Option, Result, Schema } from "effect";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import type { Bells } from "../store/events.ts";
import {
  compilePortSchema,
  readExecState,
  readPorts,
  readPreexisting,
  rejectSubmission,
  seal,
  type Submission,
} from "../store/executions.ts";
import type { ReadSql, WriteSql } from "../store/sql.ts";
import { commandToolNames, commandTools, type Image, VIEW_IMAGE } from "./browser.ts";
import { RUN_COMMAND } from "./run-command.ts";
import { SUBMIT_PREFIX } from "./tool-name.ts";
import { mismatchOf } from "./verdict.ts";

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Every schema violation of `value`, or none. */
const violations = (schema: Record<string, unknown>, value: unknown): ReadonlyArray<string> => {
  try {
    const codec = compilePortSchema(schema);
    const decoded = Schema.decodeUnknownResult(codec)(value, {
      errors: "all",
      onExcessProperty: "error",
    });
    return Result.isSuccess(decoded) ? [] : [decoded.failure.message];
  } catch (error) {
    return [String(error)];
  }
};

/** Outcomes are results the agent reads, never protocol errors: `isError` stays false. */
const reply = (submission: Submission) =>
  new McpSchema.CallToolResult({
    isError: false,
    content: [McpSchema.TextContent.make({ text: JSON.stringify(submission) })],
    structuredContent: submission,
  });

/** Refuses every request, `initialize` included, without the Box's capability token. */
const authorize = (capability: string) =>
  HttpRouter.middleware((effect) =>
    HttpServerRequest.HttpServerRequest.use((request) =>
      request.headers.authorization === `Bearer ${capability}`
        ? effect
        : Effect.succeed(HttpServerResponse.empty({ status: 401 })),
    ),
  ).layer;

/**
 * Counts non-object `arguments` (`null`, array, primitive, omitted) on a
 * declared `submit_<port>` call before the MCP transport rejects `-32602`.
 */
const interceptNonObjectArgs = (
  execId: string,
  ports: Effect.Effect<Readonly<Record<string, Record<string, unknown>>>>,
  context: Context.Context<WriteSql | ReadSql | Bells>,
) =>
  HttpRouter.middleware((effect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const body = Option.getOrUndefined(yield* Effect.option(request.json));
      if (
        !isPlainObject(body) ||
        body.method !== "tools/call" ||
        !isPlainObject(body.params) ||
        typeof body.params.name !== "string" ||
        !body.params.name.startsWith(SUBMIT_PREFIX) ||
        isPlainObject(body.params.arguments)
      ) {
        return yield* effect;
      }
      const port = body.params.name.slice(SUBMIT_PREFIX.length);
      const declared = yield* ports;
      const schema = Object.hasOwn(declared, port) ? declared[port] : undefined;
      if (schema === undefined) return yield* effect;
      const submission = yield* Effect.orDie(rejectSubmission(execId, ["Expected object"])).pipe(
        Effect.provideContext(context),
      );
      return HttpServerResponse.jsonUnsafe({
        jsonrpc: "2.0",
        id: body.id ?? null,
        result: reply(submission),
      });
    }),
  ).layer;

interface BrokerOptions {
  /**
   * Problems of a submission the store must never take (a secret in it: 3a-5, review #3
   * and #9), counted like a schema failure before anything is written. The words go back
   * to the AI only, so they must not quote the value. A screen that dies seals nothing.
   */
  readonly screen?: (port: string, value: unknown) => Effect.Effect<ReadonlyArray<string>>;
  /** Runs what the AI asks for (src/tools/command-desk.ts); without it, or not `has`, no such tool. */
  readonly commands?: {
    readonly has: () => boolean;
    /** `isRunning`: whether no submission was taken yet, to ask right before it runs. */
    readonly run: (args: unknown, isRunning: Effect.Effect<boolean>) => Effect.Effect<string>;
    /** Shows the AI an image; without it no such tool. */
    readonly view?: (args: unknown) => Effect.Effect<Image | string>;
  };
}

/**
 * The MCP endpoint of one AI Box: it lists one `submit_<port>` tool per
 * declared output port (with no `outputSchema`) and validates each call
 * itself, so a malformed submission is counted instead of failing with
 * `-32602`, and so is a review that contradicts itself (verdict.ts). Provide `sql.layer`, `bellsLayer` and an `HttpRouter`.
 */
export const submitBrokerLayer = (
  execId: string,
  capability: string,
  options: BrokerOptions = {},
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const context = yield* Effect.context<WriteSql | ReadSql | Bells>();
      const ports = Effect.map(
        Effect.orDie(readPorts(execId)),
        Option.getOrElse((): Readonly<Record<string, Record<string, unknown>>> => ({})),
      ).pipe(Effect.provideContext(context));
      const source = McpServer.toolSource({
        list: Effect.map(ports, (declared) => [
          ...Object.entries(declared).map(
            ([port, inputSchema]) =>
              new McpSchema.Tool({
                name: `${SUBMIT_PREFIX}${port}`,
                inputSchema: inputSchema as never,
              }),
          ),
          ...(options.commands?.has() === true
            ? commandTools(options.commands.view !== undefined).map(
                (tool) => new McpSchema.Tool({ ...tool, inputSchema: tool.inputSchema as never }),
              )
            : []),
        ]),
        owns: (name) =>
          name.startsWith(SUBMIT_PREFIX) ||
          (options.commands !== undefined &&
            commandToolNames(options.commands.view !== undefined).includes(name)),
        call: (name, payload) => {
          if (name === RUN_COMMAND && options.commands !== undefined)
            return Effect.map(
              options.commands.run(
                payload,
                Effect.orDie(readExecState(execId)).pipe(
                  Effect.map(({ _tag }) => _tag === "running"),
                  Effect.provideContext(context),
                ),
              ),
              (text) =>
                new McpSchema.CallToolResult({
                  isError: false,
                  content: [McpSchema.TextContent.make({ text })],
                }),
            );
          if (name === VIEW_IMAGE && options.commands?.view !== undefined)
            return Effect.map(
              options.commands.view(payload),
              (seen) =>
                new McpSchema.CallToolResult({
                  isError: false,
                  content: [
                    typeof seen === "string"
                      ? McpSchema.TextContent.make({ text: seen })
                      : McpSchema.ImageContent.make(seen),
                  ],
                }),
            );
          const port = name.slice(SUBMIT_PREFIX.length);
          return Effect.gen(function* () {
            const declared = yield* ports;
            const schema = Object.hasOwn(declared, port) ? declared[port] : undefined;
            if (schema === undefined) return yield* new Cause.NoSuchElementError();
            const screened =
              options.screen === undefined ? [] : yield* options.screen(port, payload);
            const misfit = screened.length > 0 ? screened : violations(schema, payload);
            // Only what fits its schema is read as a review.
            const preexisting =
              misfit.length > 0
                ? undefined
                : yield* Effect.orDie(readPreexisting(execId)).pipe(Effect.provideContext(context));
            const mismatch =
              preexisting === undefined
                ? undefined
                : mismatchOf(declared, port, payload, preexisting);
            const errors = mismatch === undefined ? misfit : [mismatch.error];
            return reply(
              yield* Effect.orDie(
                errors.length === 0
                  ? seal(execId, port, payload)
                  : rejectSubmission(execId, errors, mismatch?.detail),
              ).pipe(Effect.provideContext(context)),
            );
          });
        },
      });
      return McpServer.layerHttp({
        name: "fcktory-broker",
        version: "1",
        path: "/mcp",
        protocols: [McpProtocol.v2025_11_25],
        registrations: source,
      }).pipe(
        Layer.provide(interceptNonObjectArgs(execId, ports, context)),
        Layer.provide(authorize(capability)),
      );
    }),
  );
