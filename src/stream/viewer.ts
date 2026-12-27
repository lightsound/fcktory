import { NodeHttpServer } from "@effect/platform-node";
import type { SqlClient } from "effect/sql";
import {
  Cause,
  Context,
  Data,
  Effect,
  Exit,
  Layer,
  Option,
  PubSub,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { planForkFromEvents } from "../replay/fork.ts";
import { redactStrings } from "../sandbox/claude/secret-scan.ts";
import type { DurableEvent } from "../schema/types.ts";
import {
  Bells,
  bellsLayer,
  readFeed,
  readRunEvents,
  readRuns,
  readSnapshot,
  stripAccountIds,
} from "../store/events.ts";
import { readOnlyLayer, ReadSql } from "../store/sql.ts";
import {
  createViewerSessions,
  LOGIN_PAGE_HTML,
  LOGIN_PAGE_JS,
  NOT_LOGGED_IN_HTML,
  publicHostOf,
  viewerSecurityHeaders,
  type ViewerSessionManager,
} from "./session.ts";
import { FACTORY_ROUTER_CONFIG } from "./server.ts";

interface ViewerServerOptions {
  readonly dbPath: string;
  readonly host?: string;
  readonly port: number;
  readonly publicHost?: string;
  readonly sessionStorePath?: string;
  readonly staticDir?: string;
  readonly pollMs?: number;
  readonly heartbeatMs?: number;
  readonly loginTtlMs?: number;
  readonly now?: () => number;
}

interface RunningViewer {
  readonly port: number;
  readonly host: string;
  readonly loginUrl: string;
  readonly publicLoginUrl?: string;
  readonly sessions: ViewerSessionManager;
}

const MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
};

const FALLBACK_HTML = `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><title>fcktory ui</title></head>
<body style="font-family:system-ui,sans-serif;padding:24px">
  <h1>fcktory ui</h1>
  <p>画面ファイルがまだビルドされていません。<code>packages/ui</code> でビルドしてください。</p>
</body></html>`;

const parseCursor = (raw: string | undefined | null): number | undefined =>
  raw != null && /^\d{1,15}$/.test(raw) ? Number(raw) : undefined;

/** Where a stream goes on from; `undefined` when what was asked for is no place. */
const resumeFrom = (raw: string | undefined | null): number | undefined =>
  raw == null || raw === "" ? 0 : parseCursor(raw);

const queryOf = (req: HttpServerRequest.HttpServerRequest) =>
  new URL(req.url, "http://127.0.0.1").searchParams;

const textEncoder = new TextEncoder();

/** The database is there, and could not be read: busy for too long, broken, or half made. */
class DbUnreadable extends Data.TaggedError("DbUnreadable")<{}> {}

class ViewerRefused extends Data.TaggedError("ViewerRefused")<{ readonly message: string }> {}

/** Whatever went wrong in a read is one answer; only an interruption stays one. */
const orUnreadable = <A, E, R>(read: Effect.Effect<A, E, R>): Effect.Effect<A, DbUnreadable, R> =>
  Effect.catchCause(read, (cause) =>
    Cause.hasInterruptsOnly(cause)
      ? (Effect.failCause(cause) as Effect.Effect<never>)
      : Effect.fail(new DbUnreadable()),
  );

/** What a payload may say outside: no account, and no secret in any text (secret-scan's rules). */
const shown = <T>(value: T): T => redactStrings(stripAccountIds(value), []);

const reply = (status: number) =>
  HttpServerResponse.empty({ status, headers: viewerSecurityHeaders() });

/** The one way out for data in JSON. */
const jsonReply = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(shown(body), {
    status,
    headers: viewerSecurityHeaders({ "cache-control": "no-store" }),
  });

const LOGIN_BODY_LIMIT = 4096;

/** The body as text, or `undefined` as soon as it is longer than a login ever is. */
const loginBody = (req: HttpServerRequest.HttpServerRequest) =>
  Number(req.headers["content-length"] ?? 0) > LOGIN_BODY_LIMIT
    ? Effect.succeed(undefined)
    : Effect.gen(function* () {
        const chunks: Array<Uint8Array> = [];
        let size = 0;
        yield* req.stream.pipe(
          Stream.takeWhile((chunk) => {
            size += chunk.byteLength;
            return size <= LOGIN_BODY_LIMIT;
          }),
          Stream.runForEach((chunk) => Effect.sync(() => void chunks.push(chunk))),
          Effect.ignore,
        );
        return size > LOGIN_BODY_LIMIT ? undefined : Buffer.concat(chunks).toString("utf8");
      });

const tokenIn = (body: string): string | undefined => {
  try {
    const token = (JSON.parse(body) as { token?: unknown } | null)?.token;
    return typeof token === "string" ? token : undefined;
  } catch {
    return undefined;
  }
};

/** Which file is at `path` now: another one put in its place has another name here. */
const fileAt = (path: string): string | undefined => {
  const found = statSync(path, { throwIfNoEntry: false, bigint: true });
  return found === undefined ? undefined : `${found.dev}:${found.ino}:${found.birthtimeNs}`;
};

/** The name of a file for the outside: the same in every server, and it says nothing of where. */
const generationOf = (file: string): string =>
  createHash("sha256").update(file).digest("hex").slice(0, 16);

/** The regular file `name` leads to, if that is inside `dir`, symlinks followed in both. */
const fileWithin = (dir: string, name: string): string | undefined => {
  try {
    const root = realpathSync(dir);
    const full = realpathSync(join(root, name));
    return full.startsWith(`${root}${sep}`) && statSync(full).isFile() ? full : undefined;
  } catch {
    return undefined;
  }
};

interface OpenDb {
  readonly file: string;
  readonly generation: string;
  readonly sql: SqlClient.SqlClient;
  readonly scope: Scope.Closeable;
  dataVersion: number | undefined;
}

const defaultStaticDir = (): string => resolve(import.meta.dirname, "../../packages/ui/dist");

/**
 * Starts a read-only viewer HTTP/SSE server inside the current Effect scope.
 *
 * Security invariants (m5-viewer-plan.md §4):
 * - Binds only to `127.0.0.1` (default)
 * - Uses `ReadSql` only; `POST /runs/:id/cancel` and `POST /gates/:gateId/answer` return 404
 * - All data & static routes require Host allowlist (421) and session cookie (401)
 * - `POST /login` and `POST /logout` verify Host (421) and Origin (403)
 * - A stream says first which database it is from (`event: db`), and goes on from where the
 *   client was only if that was in the same one (`db=`)
 * - An open stream ends once its login is over, or its database is replaced or cannot be read
 * - Emits named `event: beat` SSE heartbeats so clients detect silent disconnects
 */
export const startViewerServer = (options: ViewerServerOptions) =>
  Effect.gen(function* () {
    const host = options.host ?? "127.0.0.1";
    const publicHost =
      options.publicHost === undefined ? undefined : publicHostOf(options.publicHost);
    if (options.publicHost !== undefined && publicHost === undefined) {
      return yield* new ViewerRefused({
        message: `--public-host はホスト名だけを渡してください（例: mac.tail1234.ts.net）。https:// やポート番号、空白は付けられません: ${JSON.stringify(options.publicHost.slice(0, 80))}`,
      });
    }
    const pollMs = options.pollMs ?? 500;
    const heartbeatMs = options.heartbeatMs ?? 15_000;
    const staticDir = options.staticDir ?? defaultStaticDir();
    const bellsCtx = yield* Layer.build(bellsLayer);
    const bells = Context.get(bellsCtx, Bells);

    // The one read-only connection (never writes), opened once there is a file.
    let db: OpenDb | undefined;
    const oneAtATime = Semaphore.makeUnsafe(1);
    const ring = PubSub.publish(bells.durable, { runId: "", seq: 0, gseq: 0 });

    const closeDb = Effect.suspend(() => {
      const old = db;
      if (old === undefined) return Effect.void;
      db = undefined;
      return Effect.andThen(Scope.close(old.scope, Exit.void), ring);
    });
    yield* Effect.addFinalizer(() => closeDb);

    const openDb = (file: string) =>
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const context = yield* Layer.build(readOnlyLayer(options.dbPath)).pipe(
          Scope.provide(scope),
          Effect.onError(() => Scope.close(scope, Exit.void)),
        );
        // Replaced while it was opened: there is no telling which of the two this is.
        if (fileAt(options.dbPath) !== file) {
          yield* Scope.close(scope, Exit.void);
          return yield* new DbUnreadable();
        }
        const sql = Context.get(context, ReadSql);
        db = { file, generation: generationOf(file), sql, scope, dataVersion: undefined };
        yield* ring;
        return db;
      });

    /** The connection to the file that is there now, `undefined` without one. */
    const currentDb = Effect.suspend(() => {
      const file = fileAt(options.dbPath);
      if (db !== undefined && db.file === file) return Effect.succeed(db);
      return Effect.andThen(closeDb, file === undefined ? Effect.undefined : openDb(file));
    }).pipe(Effect.uninterruptible, oneAtATime.withPermits(1), orUnreadable);

    // One that cannot be read yet is no reason not to start.
    yield* Effect.ignore(currentDb);

    // Poll `PRAGMA data_version` so writes from another process wake SSE subscribers within ~500ms.
    const poll = Effect.gen(function* () {
      const open = yield* currentDb;
      if (open === undefined) return;
      const rows = yield* open.sql.unsafe<{ data_version: number }>("PRAGMA data_version");
      const version = rows[0]?.data_version;
      if (version !== open.dataVersion) yield* ring;
      open.dataVersion = version;
    });
    yield* Effect.forkScoped(
      Effect.forever(Effect.andThen(Effect.ignore(orUnreadable(poll)), Effect.sleep(pollMs))),
    );

    const server = createServer();
    yield* Effect.addFinalizer(() => Effect.sync(() => server.closeAllConnections()));

    // We bind first so port 0 resolves to the actual listening port before constructing Host/cookie rules.
    const httpServerCtx = yield* Layer.build(
      NodeHttpServer.layer(() => server, { host, port: options.port }),
    );
    const httpServer = Context.get(httpServerCtx, HttpServer.HttpServer);
    const actualPort = Number(new URL(HttpServer.formatAddress(httpServer.address)).port);

    const sessions = createViewerSessions({
      port: actualPort,
      ...(publicHost === undefined ? {} : { publicHost }),
      ...(options.sessionStorePath === undefined
        ? {}
        : { sessionStorePath: options.sessionStorePath }),
      ...(options.loginTtlMs === undefined ? {} : { loginTtlMs: options.loginTtlMs }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });

    const checkHost = (req: HttpServerRequest.HttpServerRequest) =>
      sessions.isAllowedHost(req.headers.host);

    const withAuth = <E, R>(
      handler: (
        req: HttpServerRequest.HttpServerRequest,
      ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
      refused = reply(401),
    ) =>
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        if (!checkHost(req)) return reply(421);
        if (!sessions.isAuthenticated(req.headers.cookie)) return refused;
        return yield* handler(req);
      });

    /** What `read` finds, or nothing while there is no database at all. */
    const withReadSql = <A, E>(
      read: Effect.Effect<A, E, ReadSql>,
    ): Effect.Effect<Option.Option<A>, DbUnreadable> =>
      Effect.gen(function* () {
        const open = yield* currentDb;
        if (open === undefined) return Option.none();
        return Option.some(yield* read.pipe(Effect.provideService(ReadSql, open.sql)));
      }).pipe(orUnreadable);

    const unreadable = () => Effect.succeed(jsonReply({ ok: false, reason: "db_unreadable" }, 503));

    const serveAsset = (name: string, refused?: HttpServerResponse.HttpServerResponse) =>
      withAuth(
        () =>
          Effect.sync(() => {
            const full = fileWithin(staticDir, name);
            if (full !== undefined) {
              return HttpServerResponse.uint8Array(readFileSync(full), {
                contentType: MIME[extname(name)] ?? "application/octet-stream",
                headers: viewerSecurityHeaders({ "cache-control": "no-cache" }),
              });
            }
            if (name !== "index.html") return reply(404);
            return HttpServerResponse.text(FALLBACK_HTML, {
              contentType: "text/html; charset=utf-8",
              headers: viewerSecurityHeaders({ "cache-control": "no-store" }),
            });
          }),
        refused,
      );

    /** How long a stream that nothing wakes may go on after its login is over. */
    const lookMs = Math.min(pollMs, heartbeatMs);
    /** A stream that nothing wakes reads all the same, this often. */
    const REREAD_MS = 5000;

    const sseReply = <E>(
      req: HttpServerRequest.HttpServerRequest,
      cursor: number,
      read: (after: number) => Effect.Effect<ReadonlyArray<unknown>, E, ReadSql>,
      idOf: (event: Record<string, unknown>) => number,
    ) => {
      const loggedIn = () => sessions.isAuthenticated(req.headers.cookie);
      const asked = queryOf(req).get("db");
      const body = Stream.unwrap(
        Effect.gen(function* () {
          const bell = yield* PubSub.subscribe(bells.durable);
          /** What `look` finds once there is something; `undefined`: this stream is over. */
          const waitFor = <A>(look: Effect.Effect<A | undefined, DbUnreadable>) =>
            Effect.gen(function* () {
              while (true) {
                const found = yield* look;
                // Asked after the read: what was written once the login was over is never sent.
                if (!loggedIn()) return undefined;
                if (found !== undefined) return found;
                const until = Date.now() + REREAD_MS;
                let woken = false;
                while (!woken && Date.now() < until) {
                  woken = yield* Effect.raceFirst(
                    Effect.as(PubSub.take(bell), true),
                    Effect.as(Effect.sleep(lookMs), false),
                  );
                  if (!loggedIn()) return undefined;
                }
              }
            }).pipe(Effect.catch(() => Effect.succeed(undefined)));

          /** All there is in `open`, and nothing from the one that takes its place. */
          const recordsOf = (open: OpenDb) => {
            const page = (after: number) =>
              Effect.gen(function* () {
                if ((yield* currentDb) !== open) return yield* new DbUnreadable();
                const rows = yield* read(after).pipe(Effect.provideService(ReadSql, open.sql));
                if (db !== open) return yield* new DbUnreadable();
                return rows.length === 0
                  ? undefined
                  : (rows as ReadonlyArray<Record<string, unknown>>);
              }).pipe(orUnreadable);
            // A place in another database is none in this one.
            const from = asked === null || asked === open.generation ? cursor : 0;
            return Stream.paginate(from, (after) =>
              Effect.map(waitFor(page(after)), (rows) =>
                rows === undefined
                  ? ([[], Option.none<number>()] as const)
                  : ([rows, Option.some(idOf(rows.at(-1)!))] as const),
              ),
            ).pipe(
              Stream.map(
                (event) =>
                  `id: ${idOf(event)}\nevent: message\ndata: ${JSON.stringify(shown(event))}\n\n`,
              ),
            );
          };
          const nameOf = (open: OpenDb) => Stream.make(`event: db\ndata: ${open.generation}\n\n`);
          const beats = Stream.tick(heartbeatMs).pipe(
            Stream.takeWhile(loggedIn),
            Stream.map(() => `event: beat\ndata: ${Date.now()}\n\n`),
          );
          const withBeats = (events: Stream.Stream<string>) =>
            Stream.merge(events, beats, { haltStrategy: "left" });

          const there = yield* Effect.exit(currentDb);
          if (Exit.isFailure(there)) return Stream.empty;
          const open = there.value;
          // Without a database there are only beats, until one comes and is named.
          const frames =
            open !== undefined
              ? Stream.concat(nameOf(open), withBeats(recordsOf(open)))
              : withBeats(
                  Stream.unwrap(
                    Effect.map(waitFor(currentDb), (came) =>
                      came === undefined
                        ? Stream.empty
                        : Stream.concat(nameOf(came), recordsOf(came)),
                    ),
                  ),
                );
          return Stream.map(frames, (chunk) => textEncoder.encode(chunk));
        }),
      );
      return HttpServerResponse.stream(body, {
        contentType: "text/event-stream",
        headers: viewerSecurityHeaders({
          "cache-control": "no-cache, no-transform",
          "x-accel-buffering": "no",
        }),
      });
    };

    const routes = Layer.mergeAll(
      HttpRouter.add(
        "GET",
        "/login",
        Effect.gen(function* () {
          const req = yield* HttpServerRequest.HttpServerRequest;
          if (!checkHost(req)) return reply(421);
          return HttpServerResponse.text(LOGIN_PAGE_HTML, {
            contentType: "text/html; charset=utf-8",
            headers: viewerSecurityHeaders({ "cache-control": "no-store" }),
          });
        }),
      ),
      HttpRouter.add(
        "GET",
        "/login.js",
        Effect.gen(function* () {
          const req = yield* HttpServerRequest.HttpServerRequest;
          if (!checkHost(req)) return reply(421);
          return HttpServerResponse.text(LOGIN_PAGE_JS, {
            contentType: "text/javascript; charset=utf-8",
            headers: viewerSecurityHeaders({ "cache-control": "no-store" }),
          });
        }),
      ),
      HttpRouter.add(
        "POST",
        "/login",
        Effect.gen(function* () {
          const req = yield* HttpServerRequest.HttpServerRequest;
          if (!checkHost(req)) return reply(421);
          if (!sessions.isAllowedOrigin(req.headers.origin)) return reply(403);
          const body = yield* loginBody(req);
          if (body === undefined) return reply(413);
          const result = sessions.redeemLoginToken(tokenIn(body));
          if (!result.ok || result.cookieHeader === undefined) {
            return HttpServerResponse.jsonUnsafe(
              { ok: false, reason: result.reason ?? "invalid" },
              {
                status: result.reason === "unwritable" ? 500 : 401,
                headers: viewerSecurityHeaders({ "cache-control": "no-store" }),
              },
            );
          }
          return HttpServerResponse.jsonUnsafe(
            { ok: true },
            {
              status: 200,
              headers: viewerSecurityHeaders({
                "set-cookie": result.cookieHeader,
                "cache-control": "no-store",
              }),
            },
          );
        }),
      ),
      HttpRouter.add(
        "POST",
        "/logout",
        Effect.gen(function* () {
          const req = yield* HttpServerRequest.HttpServerRequest;
          if (!checkHost(req)) return reply(421);
          if (!sessions.isAllowedOrigin(req.headers.origin)) return reply(403);
          const cleared = sessions.revokeSession(req.headers.cookie);
          return HttpServerResponse.jsonUnsafe(
            { ok: true },
            {
              status: 200,
              headers: viewerSecurityHeaders({
                "set-cookie": cleared,
                "cache-control": "no-store",
              }),
            },
          );
        }),
      ),
      HttpRouter.add(
        "GET",
        "/api/meta",
        withAuth(() =>
          // Read from, not only opened: a file that is no database opens all the same.
          Effect.map(withReadSql(readRuns({ limit: 1 })), (runs) =>
            jsonReply({
              dbPath: options.dbPath,
              ready: Option.isSome(runs),
              publicHost: publicHost ?? null,
            }),
          ).pipe(Effect.catchTag("DbUnreadable", unreadable)),
        ),
      ),
      HttpRouter.add(
        "GET",
        "/runs",
        withAuth((req) =>
          Effect.gen(function* () {
            const q = queryOf(req);
            const limit = parseCursor(q.get("limit"));
            const before = parseCursor(q.get("before"));
            if (q.has("limit") && limit === undefined) return reply(400);
            if (q.has("before") && before === undefined) return reply(400);
            const runs = yield* withReadSql(
              readRuns({
                ...(limit === undefined ? {} : { limit }),
                ...(before === undefined ? {} : { before }),
              }),
            );
            return jsonReply({
              dbPath: options.dbPath,
              ready: Option.isSome(runs),
              runs: Option.getOrElse(runs, () => []),
            });
          }).pipe(Effect.catchTag("DbUnreadable", unreadable)),
        ),
      ),
      HttpRouter.add(
        "GET",
        "/runs/:id/snapshot",
        withAuth(() =>
          Effect.gen(function* () {
            const { id } = yield* HttpRouter.params;
            if (id === undefined || id === "") return reply(400);
            const found = Option.flatten(yield* withReadSql(readSnapshot(id)));
            return Option.match(found, { onNone: () => reply(404), onSome: (s) => jsonReply(s) });
          }).pipe(Effect.catchTag("DbUnreadable", unreadable)),
        ),
      ),
      HttpRouter.add(
        "GET",
        "/runs/:id/events",
        withAuth((req) =>
          Effect.gen(function* () {
            const { id } = yield* HttpRouter.params;
            const after = resumeFrom(req.headers["last-event-id"] ?? queryOf(req).get("after"));
            if (id === undefined || id === "" || after === undefined) return reply(400);
            return sseReply(
              req,
              after,
              (cursor) => readRunEvents(id, cursor),
              (ev) => ev.seq as number,
            );
          }),
        ),
      ),
      HttpRouter.add(
        "GET",
        "/events",
        withAuth((req) =>
          Effect.sync(() => {
            const from = req.headers["last-event-id"] ?? queryOf(req).get("afterGseq");
            const after = resumeFrom(from);
            if (after === undefined) return reply(400);
            return sseReply(req, after, readFeed, (ev) => ev.gseq as number);
          }),
        ),
      ),
      HttpRouter.add(
        "GET",
        "/runs/:id/fork-plan",
        withAuth((req) =>
          Effect.gen(function* () {
            const { id } = yield* HttpRouter.params;
            const at = parseCursor(queryOf(req).get("at"));
            if (id === undefined || id === "" || at === undefined || at < 1) return reply(400);
            const found = yield* withReadSql(
              Effect.gen(function* () {
                const collected: Array<DurableEvent> = [];
                while (collected.length < at) {
                  const page = yield* readRunEvents(id, collected.at(-1)?.seq ?? 0);
                  if (page.length === 0) break;
                  collected.push(...page);
                }
                return collected;
              }),
            );
            const events = Option.getOrElse(found, () => []);
            if (events.length === 0) return reply(404);
            const planned = planForkFromEvents({ events, forkSeq: at });
            return planned.ok
              ? jsonReply({ ok: true, plan: planned.plan })
              : jsonReply({ ok: false, reason: planned.error.reason }, 409);
          }).pipe(Effect.catchTag("DbUnreadable", unreadable)),
        ),
      ),
      HttpRouter.add(
        "GET",
        "/",
        serveAsset(
          "index.html",
          HttpServerResponse.text(NOT_LOGGED_IN_HTML, {
            status: 401,
            contentType: "text/html; charset=utf-8",
            headers: viewerSecurityHeaders({ "cache-control": "no-store" }),
          }),
        ),
      ),
      HttpRouter.add("GET", "/app.js", serveAsset("app.js")),
      HttpRouter.add("GET", "/app.css", serveAsset("app.css")),
      HttpRouter.add(
        "GET",
        "/assets/:name",
        withAuth(() =>
          Effect.gen(function* () {
            const { name } = yield* HttpRouter.params;
            return name === undefined || name === ""
              ? reply(404)
              : yield* serveAsset(join("assets", name));
          }),
        ),
      ),
    );

    const serveApp = HttpRouter.serve(routes, {
      routerConfig: FACTORY_ROUTER_CONFIG,
      disableLogger: true,
      disableListenLog: true,
    }).pipe(Layer.provide(Layer.succeedContext(httpServerCtx)));

    yield* Layer.build(serveApp);

    const loginUrl = `http://${host}:${actualPort}/login#${sessions.loginToken}`;
    const publicLoginUrl =
      publicHost === undefined ? undefined : `https://${publicHost}/login#${sessions.loginToken}`;

    return {
      port: actualPort,
      host,
      loginUrl,
      ...(publicLoginUrl === undefined ? {} : { publicLoginUrl }),
      sessions,
    } satisfies RunningViewer;
  });
