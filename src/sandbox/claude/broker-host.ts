import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { BrokerHost } from "../../engine/services.ts";
import { submitBrokerLayer } from "../../mcp/submit.ts";
import type { Bells } from "../../store/events.ts";
import { readExecBinding } from "../../store/executions.ts";
import type { ReadSql, WriteSql } from "../../store/sql.ts";
import type { CommandDesk } from "../../tools/command-desk.ts";
import { type AiAdapter, loginOf, selectAdapter } from "../ai/adapter.ts";
import { serveOnSocket } from "../serve-socket.ts";
import { execKey } from "./args.ts";
import { screenSubmission } from "./secret-scan.ts";

/*
 * The real BrokerHost for boxed CLIs (3a-5): each execution's submit broker on its own Unix
 * socket, `<dir>/<execKey>.sock`, for as long as the scope lives. A submission that carries
 * a secret of the login its role is bound to, the execution's capability or anything the secret rules know is
 * refused before the store takes it (review #3 and #9), so it never reaches exec.sealing,
 * the events nor the SSE; the executor's scan of the sealed tree stays behind it.
 */

/** What the AI is told while the broker cannot look for the login's secrets. */
const UNCHECKED = "the control plane cannot check submissions right now; submit again later";

/**
 * A new MCP capability: `fck_cap_` and 43 url-safe characters, found by its prefix by every
 * secret scan (audit 3a-5 B3). The Secrets of production make theirs with it.
 */
export const newCapability = (): string => `fck_cap_${randomBytes(32).toString("base64url")}`;

interface Options {
  /** Where the sockets go; the box's UID must reach it (Linux: the setgid fck-tree group). */
  readonly dir: string;
  /**
   * The executor's adapters. The one of the execution's binding gives the secrets to look
   * for; no other login is read.
   */
  readonly adapters: ReadonlyArray<Pick<AiAdapter, "cli" | "authProfile" | "login">>;
  /** Runs the commands of the AIs that may run some (`openCommandDesk`). */
  readonly commands?: Pick<CommandDesk, "has" | "run" | "view">;
  /** The socket's mode (default 0660: the group the box runs in may connect). */
  readonly socketMode?: number;
}

export const socketBrokerHostLayer = (options: Options) =>
  Layer.effect(
    BrokerHost,
    Effect.gen(function* () {
      const context = yield* Effect.context<WriteSql | ReadSql | Bells>();
      const { commands } = options;
      const open: BrokerHost["Service"]["open"] = (execId, capability) =>
        Effect.gen(function* () {
          // The login is read again at each submission (audit 3a-5 N1): a secret that replaced
          // one since the box opened is refused as well. While it cannot be read, for whatever
          // reason (no binding, no adapter, a failure, a defect, no answer in time), every submission is refused
          // (fail closed). Never the value nor the reason in the words.
          const readSecrets = Effect.gen(function* () {
            const binding = yield* readExecBinding(execId);
            if (binding === undefined) return undefined;
            const selected = selectAdapter(options.adapters, binding);
            return selected.ok ? (yield* loginOf(selected.adapter)).secrets : undefined;
          }).pipe(
            Effect.provideContext(context),
            Effect.catchCause(() => Effect.succeed(undefined)),
          );
          const atOpen = (yield* readSecrets) ?? [];
          const screen = (_port: string, value: unknown) =>
            Effect.map(readSecrets, (now): ReadonlyArray<string> =>
              now === undefined
                ? [UNCHECKED]
                : screenSubmission(value, [...now, ...atOpen, capability]),
            );
          const routes = submitBrokerLayer(execId, capability, {
            screen,
            ...(commands === undefined
              ? {}
              : {
                  commands: {
                    has: () => commands.has(execId),
                    run: (args, isRunning) => commands.run(execId, args, isRunning),
                    ...(commands.view === undefined
                      ? {}
                      : { view: (args: unknown) => commands.view!(execId, args) }),
                  },
                }),
          }).pipe(
            Layer.provideMerge(Layer.succeedContext(context)),
            Layer.provide(HttpServer.layerServices),
          );
          const { handler } = yield* Effect.acquireRelease(
            Effect.sync(() => HttpRouter.toWebHandler(routes as never, { disableLogger: true })),
            ({ dispose }) => Effect.promise(dispose),
          );
          // A first start makes the directory (review #12); its group is the deployment's.
          mkdirSync(options.dir, { recursive: true, mode: 0o770 });
          const socketPath = join(options.dir, `${execKey(execId)}.sock`);
          // A socket an earlier process left (it crashed before its scope closed).
          rmSync(socketPath, { force: true });
          yield* serveOnSocket(socketPath, handler as (request: Request) => Promise<Response>).pipe(
            Effect.orDie,
          );
          chmodSync(socketPath, options.socketMode ?? 0o660);
          return { socketPath };
        });
      return { open } satisfies BrokerHost["Service"];
    }),
  );
