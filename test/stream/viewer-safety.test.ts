import { Context, Effect, Layer } from "effect";
import { spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { EventDraft } from "../../src/schema/types.ts";
import { append, bellsLayer } from "../../src/store/events.ts";
import * as sql from "../../src/store/sql.ts";
import { clearStoredSessions, createViewerSessions } from "../../src/stream/session.ts";
import { startViewerServer } from "../../src/stream/viewer.ts";
import { created } from "../support/created.ts";
import { frameReader } from "../support/harness.ts";

/*
 * What the first audit of the viewer found: a login that is taken back, a database that is
 * replaced or cannot be read, and what must never leave the server.
 */

type Viewer = Effect.Success<ReturnType<typeof startViewerServer>>;

const started: EventDraft = { type: "run.started", scope: [], data: {} };

const write = (file: string, runId: string, drafts: ReadonlyArray<EventDraft>) =>
  Effect.orDie(append(runId, drafts)).pipe(
    Effect.provide(Layer.merge(sql.layer(file), bellsLayer)),
  );

const run = async (use: (dir: string) => Effect.Effect<void, unknown, any>): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "fck-safe-"));
  try {
    await Effect.runPromise(Effect.scoped(use(dir)) as Effect.Effect<void>);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const baseOf = (viewer: Viewer): string => `http://127.0.0.1:${viewer.port}`;

const login = (viewer: Viewer, token = viewer.sessions.loginToken) =>
  Effect.promise(() =>
    fetch(`${baseOf(viewer)}/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseOf(viewer) },
      body: JSON.stringify({ token }),
    }),
  );

const cookieOf = (viewer: Viewer) =>
  Effect.map(login(viewer), (res) => {
    expect(res.status).toBe(200);
    return res.headers.get("set-cookie")!.split(";")[0]!;
  });

const get = (viewer: Viewer, path: string, cookie = "") =>
  Effect.promise(async () => {
    const res = await fetch(`${baseOf(viewer)}${path}`, { headers: { cookie } });
    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, text, json };
  });

/** An open stream, and the frames there were once the server ended it: `null` if it never did. */
const openStream = (viewer: Viewer, path: string, cookie: string) =>
  Effect.promise(async () => {
    const res = await fetch(`${baseOf(viewer)}${path}`, { headers: { cookie } });
    expect(res.status).toBe(200);
    const reader = frameReader(res);
    const all = Effect.map(
      reader.until(() => false),
      ({ frames }) => frames,
    );
    return {
      ...reader,
      ended: (ms: number) => Effect.raceFirst(all, Effect.as(Effect.sleep(ms), null)),
    };
  });

const messages = (frames: ReadonlyArray<{ readonly event?: string; readonly id?: string }>) =>
  frames.filter((f) => f.event === "message").map((f) => f.id);

/** Puts another database in the place of `file`, as a restored copy would be. */
const replaceWith = (file: string, runId: string, drafts: ReadonlyArray<EventDraft>) =>
  Effect.gen(function* () {
    yield* write(`${file}.new`, runId, drafts);
    for (const end of ["-wal", "-shm"]) rmSync(`${file}${end}`, { force: true });
    renameSync(`${file}.new`, file);
  });

/** Logs in without a server, and gives the cookie. */
const enter = (mgr: ReturnType<typeof createViewerSessions>): string =>
  `${mgr.cookieName}=${mgr.redeemLoginToken(mgr.loginToken).sessionToken}`;

const SESSION_MODULE = new URL("../../src/stream/session.ts", import.meta.url).href;

const openFiles = (): number => readdirSync("/dev/fd").length;

describe("a login that is taken back", () => {
  it("is over in a running server once --logout-all removed the records, and stays so", () =>
    run((dir) =>
      Effect.gen(function* () {
        const store = join(dir, "ui-sessions");
        const viewer = yield* startViewerServer({
          dbPath: join(dir, "none.db"),
          port: 0,
          sessionStorePath: store,
        });
        const cookie = yield* cookieOf(viewer);
        expect((yield* get(viewer, "/runs", cookie)).status).toBe(200);
        expect(clearStoredSessions(store)).toBe(true);
        expect((yield* get(viewer, "/runs", cookie)).status).toBe(401);
        // Another logout writes nothing of the old ones back.
        viewer.sessions.revokeSession("fck_view_1=x");
        viewer.sessions.revokeSession(cookie);
        expect(readdirSync(store)).toEqual([]);
        expect(clearStoredSessions(store)).toBe(false);
      }),
    ));

  it.each(["/runs/r1/events", "/events"])(
    "ends the open stream of %s before anything written after it",
    (path) =>
      run((dir) =>
        Effect.gen(function* () {
          const dbPath = join(dir, "factory.db");
          const store = join(dir, "ui-sessions");
          yield* write(dbPath, "r1", [created()]);
          const viewer = yield* startViewerServer({
            dbPath,
            port: 0,
            sessionStorePath: store,
            pollMs: 50,
            heartbeatMs: 100,
          });
          const stream = yield* openStream(viewer, path, yield* cookieOf(viewer));
          yield* stream.until((all) => messages(all).length === 1);
          clearStoredSessions(store);
          yield* write(dbPath, "r1", [started]);
          const frames = yield* stream.ended(3000);
          yield* stream.cancel;
          expect(frames).not.toBeNull();
          expect(messages(frames!)).toEqual(["1"]);
        }),
      ),
  );

  it("ends a silent stream within a poll, though its beat is far off, also when it expires", () =>
    run((dir) =>
      Effect.gen(function* () {
        const dbPath = join(dir, "factory.db");
        yield* write(dbPath, "r1", [created()]);
        let clock = Date.now();
        const viewer = yield* startViewerServer({
          dbPath,
          port: 0,
          pollMs: 50,
          heartbeatMs: 60_000,
          now: () => clock,
        });
        const stream = yield* openStream(viewer, "/runs/r1/events", yield* cookieOf(viewer));
        yield* stream.until((all) => messages(all).length === 1);
        clock += 31 * 24 * 60 * 60_000;
        const frames = yield* stream.ended(2000);
        yield* stream.cancel;
        expect(frames).not.toBeNull();
      }),
    ));

  it("leaves the logins of another server on the same folder alone", () => {
    return run((dir) =>
      Effect.sync(() => {
        const sessionStorePath = join(dir, "ui-sessions");
        const [a, b] = [1, 2].map((port) => createViewerSessions({ port, sessionStorePath }));
        const [inA, inB] = [enter(a!), enter(b!)];
        expect(readdirSync(sessionStorePath)).toHaveLength(2);
        a!.revokeSession(inA);
        expect([a!.isAuthenticated(inA), b!.isAuthenticated(inB)]).toEqual([false, true]);
        expect(readdirSync(sessionStorePath)).toHaveLength(1);
        expect(readdirSync(dir)).toEqual(["ui-sessions"]);
      }),
    );
  });

  it("does not use the link up when the login could not be written down", () =>
    run((dir) =>
      Effect.gen(function* () {
        const blocked = join(dir, "control");
        writeFileSync(blocked, "a file where the folder belongs");
        const viewer = yield* startViewerServer({
          dbPath: join(dir, "none.db"),
          port: 0,
          sessionStorePath: join(blocked, "ui-sessions"),
        });
        const refused = yield* login(viewer);
        expect([refused.status, refused.headers.get("set-cookie")]).toEqual([500, null]);
        rmSync(blocked);
        expect((yield* login(viewer)).status).toBe(200);
      }),
    ));

  it("neither writes, reads nor deletes through a symlink in the folder's place", () =>
    run((dir) =>
      Effect.sync(() => {
        const [elsewhere, store] = [join(dir, "elsewhere"), join(dir, "ui-sessions")];
        mkdirSync(elsewhere);
        const real = createViewerSessions({ port: 1, sessionStorePath: elsewhere });
        const cookie = enter(real);
        const kept = readdirSync(elsewhere);
        symlinkSync(elsewhere, store);
        const mgr = createViewerSessions({ port: 1, sessionStorePath: store });
        expect(mgr.redeemLoginToken(mgr.loginToken)).toEqual({ ok: false, reason: "unwritable" });
        expect(mgr.isAuthenticated(cookie)).toBe(false);
        mgr.revokeSession(cookie);
        expect(clearStoredSessions(store)).toBe(true);
        expect([existsSync(store), readdirSync(elsewhere)]).toEqual([false, kept]);
        // The link was not used up by the login that could not be written.
        expect(mgr.redeemLoginToken(mgr.loginToken).ok).toBe(true);
        expect(real.isAuthenticated(cookie)).toBe(true);
      }),
    ));

  it("counts only a plain file of the right form that has not expired", () =>
    run((dir) =>
      Effect.sync(() => {
        const store = join(dir, "ui-sessions");
        let clock = 1000;
        const mgr = createViewerSessions({
          port: 1,
          sessionStorePath: store,
          sessionTtlMs: 5000,
          now: () => clock,
        });
        const cookie = enter(mgr);
        const file = join(store, readdirSync(store)[0]!);
        expect(readdirSync(store)[0]).toMatch(/^[0-9a-f]{64}$/);
        expect([lstatSync(store).mode & 0o777, lstatSync(file).mode & 0o777]).toEqual([
          0o700, 0o600,
        ]);
        const good = readFileSync(file, "utf8");
        expect(good.trim()).toBe("6000");
        expect(mgr.isAuthenticated(cookie)).toBe(true);
        for (const bad of ["", "x", "[6000]", "-1", "1e99", "9".repeat(100)]) {
          writeFileSync(file, bad);
          expect([bad, mgr.isAuthenticated(cookie)]).toEqual([bad, false]);
        }
        const beside = join(dir, "beside");
        writeFileSync(beside, good);
        rmSync(file);
        symlinkSync(beside, file);
        expect(mgr.isAuthenticated(cookie)).toBe(false);
        rmSync(file);
        mkdirSync(file);
        expect(mgr.isAuthenticated(cookie)).toBe(false);
        rmdirSync(file);
        writeFileSync(file, good);
        expect(mgr.isAuthenticated(cookie)).toBe(true);
        clock = 6000;
        expect(mgr.isAuthenticated(cookie)).toBe(false);
      }),
    ));

  it("goes when it has expired or 32 later ones are there, and at no other time", () =>
    run((dir) =>
      Effect.sync(() => {
        const sessionStorePath = join(dir, "ui-sessions");
        let clock = 0;
        const next = (sessionTtlMs = 1_000_000) => {
          clock += 1;
          const config = { port: 1, sessionStorePath, sessionTtlMs, now: () => clock };
          const mgr = createViewerSessions(config);
          return { mgr, cookie: enter(mgr) };
        };
        const brief = next(10);
        const all = Array.from({ length: 32 }, () => next());
        const valid = () => all.map(({ mgr, cookie }) => mgr.isAuthenticated(cookie));
        expect(brief.mgr.isAuthenticated(brief.cookie)).toBe(false);
        expect(valid()).toEqual(Array(32).fill(true));
        expect(readdirSync(sessionStorePath)).toHaveLength(32);
        // The newest stays, though it is the first to expire.
        const last = next(500);
        expect(last.mgr.isAuthenticated(last.cookie)).toBe(true);
        expect(valid()).toEqual([false, ...Array(31).fill(true)]);
      }),
    ));

  it("takes the list of an older form away too", () =>
    run((dir) =>
      Effect.sync(() => {
        const store = join(dir, "ui-sessions");
        writeFileSync(`${store}.json`, "[]");
        expect(clearStoredSessions(store)).toBe(true);
        expect(readdirSync(dir)).toEqual([]);
        expect(clearStoredSessions(store)).toBe(false);
      }),
    ));

  it("is one of six at once in six processes, and none comes back after --logout-all", () =>
    run((dir) =>
      Effect.promise(async () => {
        const sessionStorePath = join(dir, "ui-sessions");
        const before = createViewerSessions({ port: 99, sessionStorePath });
        const code = `
          import { createViewerSessions } from ${JSON.stringify(SESSION_MODULE)};
          const [port, sessionStorePath] = [Number(process.argv[1]), process.argv[2]];
          const mgr = createViewerSessions({ port, sessionStorePath });
          console.log("ready");
          process.stdin.once("data", () => {
            const { ok, sessionToken } = mgr.redeemLoginToken(mgr.loginToken);
            console.log(ok ? mgr.cookieName + "=" + sessionToken : "refused");
            process.exit(0);
          });`;
        const children = [1, 2, 3, 4, 5, 6].map((port) => {
          const args = ["--input-type=module", "-e", code, String(port), sessionStorePath];
          const child = spawn(process.execPath, args, { stdio: ["pipe", "pipe", "inherit"] });
          let said = "";
          let ready = () => {};
          const isReady = new Promise<void>((done) => (ready = done));
          child.stdout.on("data", (chunk: Buffer) => {
            said += chunk.toString("utf8");
            if (said.includes("ready")) ready();
          });
          const ended = new Promise<string>((done) =>
            child.on("close", () => {
              ready();
              done(said.split("\n")[1] ?? "");
            }),
          );
          return { child, isReady, ended, port };
        });
        await Promise.all(children.map(({ isReady }) => isReady));
        for (const { child } of children) child.stdin.write("go");
        const cookies = await Promise.all(children.map(({ ended }) => ended));
        const valid = () =>
          children.map(({ port }, i) =>
            createViewerSessions({ port, sessionStorePath }).isAuthenticated(cookies[i]),
          );
        expect(valid()).toEqual(Array(6).fill(true));
        expect(clearStoredSessions(sessionStorePath)).toBe(true);
        expect(before.isAuthenticated(enter(before))).toBe(true);
        expect(valid()).toEqual(Array(6).fill(false));
        expect(readdirSync(sessionStorePath)).toHaveLength(1);
      }),
    ));
});

describe("what leaves the server", () => {
  it("has no secret in any of its free texts, nor an account", () =>
    run((dir) =>
      Effect.gen(function* () {
        const dbPath = join(dir, "factory.db");
        const secret = `sk-ant-api03-${"Ab1".repeat(31)}-AA`;
        const drafts = [
          {
            type: "run.created",
            scope: [],
            data: {
              ...(created().data as object),
              title: `鍵は ${secret} です owner@example.com`,
              cast: { "@impl": { vendor: "anthropic", accountId: "acct-hidden" } },
            },
          },
          started,
          { type: "node.queued", scope: [], nodeId: "g", execId: "e1", attempt: 1, data: {} },
          {
            type: "gate.opened",
            scope: [],
            nodeId: "g",
            data: {
              gateId: "g1",
              risk: {
                tier: "tier1",
                reasons: [secret],
                changedPaths: [],
                deletedPaths: [],
                protectedHits: [],
              },
            },
          },
        ] as unknown as ReadonlyArray<EventDraft>;
        yield* write(dbPath, "r1", drafts);
        const viewer = yield* startViewerServer({ dbPath, port: 0 });
        const cookie = yield* cookieOf(viewer);
        for (const path of ["/runs", "/runs/r1/snapshot", "/runs/r1/fork-plan?at=3"]) {
          const { status, text } = yield* get(viewer, path, cookie);
          expect([path, status]).toEqual([path, 200]);
          expect(text).not.toContain(secret);
          expect(text).not.toContain("acct-hidden");
        }
        for (const path of ["/runs/r1/events", "/events"]) {
          const stream = yield* openStream(viewer, path, cookie);
          const { frames } = yield* stream.until((all) => messages(all).length === 4);
          yield* stream.cancel;
          const text = JSON.stringify(frames);
          expect(text).not.toContain(secret);
          expect(text).not.toContain("acct-hidden");
          // Only the owner looks: an address of theirs stays readable.
          expect(text).toContain("owner@example.com");
        }
      }),
    ));

  it("is no file outside the folder it serves, whatever a symlink says", () =>
    run((dir) =>
      Effect.gen(function* () {
        const staticDir = join(dir, "dist");
        const beside = join(dir, "dist-other");
        mkdirSync(join(staticDir, "assets"), { recursive: true });
        mkdirSync(beside);
        writeFileSync(join(beside, "leak.txt"), "OUTSIDE");
        writeFileSync(join(staticDir, "app.js"), "inside");
        writeFileSync(join(staticDir, "assets", "real.svg"), "<svg/>");
        symlinkSync(join(beside, "leak.txt"), join(staticDir, "assets", "leak.txt"));
        symlinkSync(join(beside, "leak.txt"), join(staticDir, "index.html"));
        symlinkSync(join(staticDir, "assets", "real.svg"), join(staticDir, "assets", "near.svg"));
        symlinkSync(staticDir, join(dir, "link-to-dist"));
        const viewer = yield* startViewerServer({
          dbPath: join(dir, "none.db"),
          port: 0,
          staticDir: join(dir, "link-to-dist"),
        });
        const cookie = yield* cookieOf(viewer);
        expect((yield* get(viewer, "/assets/leak.txt", cookie)).status).toBe(404);
        expect((yield* get(viewer, "/", cookie)).text).not.toContain("OUTSIDE");
        expect((yield* get(viewer, "/app.js", cookie)).text).toBe("inside");
        expect((yield* get(viewer, "/assets/real.svg", cookie)).status).toBe(200);
        expect((yield* get(viewer, "/assets/near.svg", cookie)).status).toBe(200);
      }),
    ));

  it("tells who is not logged in where the link is, and nothing else", () =>
    run((dir) =>
      Effect.gen(function* () {
        const viewer = yield* startViewerServer({ dbPath: join(dir, "none.db"), port: 0 });
        const { status, text } = yield* get(viewer, "/");
        expect(status).toBe(401);
        expect(text).toContain("端末に出たログインのリンクから開いてください");
        expect(text).not.toContain(dir);
        expect((yield* get(viewer, "/runs")).text).toBe("");
      }),
    ));
});

describe("a database that is replaced, gone or unreadable", () => {
  it("is opened anew, and the streams of the old one end", () =>
    run((dir) =>
      Effect.gen(function* () {
        const dbPath = join(dir, "factory.db");
        yield* write(dbPath, "run-old", [created()]);
        const viewer = yield* startViewerServer({ dbPath, port: 0, pollMs: 50 });
        const cookie = yield* cookieOf(viewer);
        const listed = Effect.map(get(viewer, "/runs", cookie), ({ json }) => [
          json.ready,
          json.runs.map((r: { runId: string }) => r.runId),
        ]);
        expect(yield* listed).toEqual([true, ["run-old"]]);
        const stream = yield* openStream(viewer, "/events", cookie);
        yield* stream.until((all) => messages(all).length === 1);
        yield* replaceWith(dbPath, "run-new", [created(), started]);
        const frames = yield* stream.ended(3000);
        yield* stream.cancel;
        expect(frames).not.toBeNull();
        expect(messages(frames!)).toEqual(["1"]);
        expect(yield* listed).toEqual([true, ["run-new"]]);
        for (const end of ["", "-wal", "-shm"]) rmSync(`${dbPath}${end}`, { force: true });
        expect(yield* listed).toEqual([false, []]);
        expect(existsSync(dbPath)).toBe(false);
      }),
    ));

  it("keeps one connection, however many ask at once and however often it is replaced", () =>
    run((dir) =>
      Effect.gen(function* () {
        const dbPath = join(dir, "factory.db");
        const viewer = yield* startViewerServer({ dbPath, port: 0, pollMs: 60_000 });
        const cookie = yield* cookieOf(viewer);
        let first: number | undefined;
        for (let i = 0; i < 25; i += 1) {
          yield* replaceWith(dbPath, `run-${i}`, [created()]);
          const all = yield* Effect.all(
            Array.from({ length: 6 }, () => get(viewer, "/runs", cookie)),
            { concurrency: "unbounded" },
          );
          expect(all.map(({ json }) => json.runs[0].runId)).toEqual(Array(6).fill(`run-${i}`));
          first ??= openFiles();
        }
        // A connection is three files (the log and its index too): 24 left open would be 72. What
        // may come beside them is the sockets that fetch keeps alive.
        expect(openFiles() - first!).toBeLessThan(40);
      }),
    ));

  it("is said to be unreadable, not to be missing", () =>
    run((dir) =>
      Effect.gen(function* () {
        const dbPath = join(dir, "factory.db");
        writeFileSync(dbPath, "This is no database. ".repeat(100));
        const viewer = yield* startViewerServer({ dbPath, port: 0, pollMs: 50 });
        const cookie = yield* cookieOf(viewer);
        for (const path of ["/runs", "/api/meta", "/runs/r1/snapshot", "/runs/r1/fork-plan?at=1"]) {
          const { status, json } = yield* get(viewer, path, cookie);
          expect([path, status, json]).toEqual([path, 503, { ok: false, reason: "db_unreadable" }]);
        }
        const stream = yield* openStream(viewer, "/runs/r1/events", cookie);
        const frames = yield* stream.ended(2000);
        yield* stream.cancel;
        expect(frames).not.toBeNull();
        // It comes back by itself once there is one that can be read.
        rmSync(dbPath);
        yield* write(dbPath, "r1", [created()]);
        expect((yield* get(viewer, "/runs", cookie)).json.runs).toHaveLength(1);
        expect((yield* get(viewer, "/api/meta", cookie)).json.ready).toBe(true);
        expect((yield* get(viewer, "/runs/none/snapshot", cookie)).status).toBe(404);
      }),
    ));

  it("answers 503 for a record that is no JSON", () =>
    run((dir) =>
      Effect.gen(function* () {
        const dbPath = join(dir, "factory.db");
        yield* write(dbPath, "r1", [created()]);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const store = yield* Layer.build(sql.layer(dbPath));
            yield* Context.get(store, sql.WriteSql).unsafe(
              "UPDATE runs SET reduced_state_json = '{'",
            );
          }),
        );
        const viewer = yield* startViewerServer({ dbPath, port: 0 });
        const cookie = yield* cookieOf(viewer);
        expect((yield* get(viewer, "/runs", cookie)).status).toBe(503);
        expect((yield* get(viewer, "/runs/r1/snapshot", cookie)).status).toBe(503);
      }),
    ));
});

describe("which database a stream is from", () => {
  const dbOf = (frames: ReadonlyArray<{ readonly event?: string; readonly data: string }>) =>
    frames.filter((f) => f.event === "db").map((f) => f.data);
  const queued = (nodeId: string): EventDraft => ({
    type: "node.queued",
    scope: [],
    nodeId,
    execId: `e-${nodeId}`,
    attempt: 1,
    data: {},
  });
  const three = [created(), started, queued("a")];

  it.each([
    ["/runs/r1/events", "after"],
    ["/events", "afterGseq"],
  ])("%s says it first, and goes on only in the one that was asked for", (path, cursor) =>
    run((dir) =>
      Effect.gen(function* () {
        const dbPath = join(dir, "factory.db");
        yield* write(dbPath, "r1", three);
        /** What comes first, up to the record `last`. */
        const read = (viewer: Viewer, cookie: string, query: string, last: string) =>
          Effect.gen(function* () {
            const stream = yield* openStream(viewer, `${path}${query}`, cookie);
            const { frames } = yield* stream.until((all) => messages(all).includes(last));
            yield* stream.cancel;
            expect(frames[0]!.event).toBe("db");
            expect(dbOf(frames)).toHaveLength(1);
            return { db: dbOf(frames)[0]!, ids: messages(frames) };
          });
        const viewer = yield* startViewerServer({ dbPath, port: 0, pollMs: 50 });
        const cookie = yield* cookieOf(viewer);
        const first = yield* read(viewer, cookie, "", "3");
        expect(first.ids).toEqual(["1", "2", "3"]);
        expect(first.db).toMatch(/^[0-9a-f]{16}$/);
        const again = `?${cursor}=2&db=${first.db}`;
        expect((yield* read(viewer, cookie, again, "3")).ids).toEqual(["3"]);
        // The same file has the same name in another server, and after more was written.
        yield* write(dbPath, "r1", [queued("b")]);
        const other = yield* startViewerServer({ dbPath, port: 0 });
        expect(yield* read(other, yield* cookieOf(other), again, "4")).toEqual({
          db: first.db,
          ids: ["3", "4"],
        });
        yield* replaceWith(dbPath, "r1", [created(), started]);
        const moved = yield* read(viewer, cookie, again, "2");
        expect(moved.ids).toEqual(["1", "2"]);
        expect(moved.db).not.toBe(first.db);
        // Who does not say which one is served as before.
        expect((yield* read(viewer, cookie, `?${cursor}=1`, "2")).ids).toEqual(["2"]);
        const byHeader = yield* Effect.promise(() =>
          fetch(`${baseOf(viewer)}${path}?db=${first.db}`, {
            headers: { cookie, "last-event-id": "2" },
          }),
        );
        const reader = frameReader(byHeader);
        const { frames } = yield* reader.until((all) => messages(all).includes("2"));
        yield* reader.cancel;
        expect(messages(frames)).toEqual(["1", "2"]);
      }),
    ),
  );

  it("is said as soon as there is one, before its records, and only then is the place judged", () =>
    run((dir) =>
      Effect.gen(function* () {
        const dbPath = join(dir, "factory.db");
        const viewer = yield* startViewerServer({ dbPath, port: 0, pollMs: 50, heartbeatMs: 60 });
        const cookie = yield* cookieOf(viewer);
        const stream = yield* openStream(viewer, "/runs/r1/events?after=2&db=another", cookie);
        const early = yield* stream.until(
          (all) => all.filter((f) => f.event === "beat").length > 1,
        );
        expect(dbOf(early.frames)).toEqual([]);
        yield* write(`${dbPath}.new`, "r1", three);
        renameSync(`${dbPath}.new`, dbPath);
        const { frames } = yield* stream.until((all) => messages(all).includes("3"));
        yield* stream.cancel;
        const told = frames.filter((f) => f.event !== "beat").map((f) => f.event);
        expect(told).toEqual(["db", "message", "message", "message"]);
        expect(messages(frames)).toEqual(["1", "2", "3"]);
      }),
    ));
});

describe("what comes in", () => {
  it("is refused at the login beyond 4 KB, by its length or as it comes", () =>
    run((dir) =>
      Effect.gen(function* () {
        const viewer = yield* startViewerServer({ dbPath: join(dir, "none.db"), port: 0 });
        expect((yield* login(viewer, "x".repeat(5000))).status).toBe(413);
        const inPieces = yield* Effect.promise(
          () =>
            new Promise<number>((resolve, reject) => {
              const req = request(
                `${baseOf(viewer)}/login`,
                { method: "POST", headers: { origin: baseOf(viewer) } },
                (res) => {
                  res.resume();
                  resolve(res.statusCode!);
                  req.destroy();
                },
              );
              req.on("error", reject);
              // It never says that it is done: the answer cannot wait for the end.
              req.write("x".repeat(3000));
              req.write("x".repeat(3000));
            }),
        );
        expect(inPieces).toBe(413);
        expect((yield* login(viewer, "wrong")).status).toBe(401);
        expect((yield* login(viewer)).status).toBe(200);
      }),
    ));

  it.each(["limit=abc", "limit=-1", "limit=1.5", "limit=", "before=abc", "before=-1"])(
    "is refused in the list of runs: %s",
    (query) =>
      run((dir) =>
        Effect.gen(function* () {
          const viewer = yield* startViewerServer({ dbPath: join(dir, "none.db"), port: 0 });
          const cookie = yield* cookieOf(viewer);
          expect((yield* get(viewer, `/runs?${query}`, cookie)).status).toBe(400);
          expect((yield* get(viewer, "/runs?limit=0&before=3", cookie)).status).toBe(200);
        }),
      ),
  );

  it.each([
    "https://mac.tail.ts.net/",
    "mac.tail.ts.net:443",
    "mac tail",
    " mac.tail.ts.net",
    "",
    "mac..net",
    "-mac.net",
    "mac.net.",
    "マック.net",
    "a".repeat(64),
    `${"a.".repeat(127)}aa`,
  ])("is no --public-host: %j", (publicHost) =>
    run((dir) =>
      Effect.gen(function* () {
        const failed = yield* Effect.flip(
          startViewerServer({ dbPath: join(dir, "none.db"), port: 0, publicHost }),
        );
        expect(String((failed as Error).message)).toContain("--public-host");
      }),
    ),
  );

  it("takes a --public-host in capitals as the browser sends it", () =>
    run((dir) =>
      Effect.gen(function* () {
        const viewer = yield* startViewerServer({
          dbPath: join(dir, "none.db"),
          port: 0,
          publicHost: "Mac.Tail.TS.net",
        });
        expect(viewer.publicLoginUrl).toMatch(/^https:\/\/mac\.tail\.ts\.net\/login#/);
        expect(viewer.sessions.isAllowedHost("mac.tail.ts.net")).toBe(true);
        expect(viewer.sessions.isAllowedOrigin("https://mac.tail.ts.net")).toBe(true);
      }),
    ));

  it("tells of a wrong --public-host in words, and goes on without a QR code", () =>
    run((dir) =>
      Effect.promise(async () => {
        /** What it said, until it ended by itself or said `enough`; then it is stopped by us. */
        const ui = (host: string, enough: string) =>
          new Promise<{ readonly code: number | null; readonly said: string }>((done) => {
            const line = ["bin/fcktory.ts", "ui", "--port", "0", "--state-dir", dir];
            const child = spawn(process.execPath, line.concat("--public-host", host));
            let said = "";
            const hear = (chunk: Buffer) => {
              said += chunk.toString("utf8");
              if (said.includes(enough)) child.kill("SIGKILL");
            };
            child.stdout.on("data", hear);
            child.stderr.on("data", hear);
            child.on("close", (code) => done({ code, said }));
          });
        const wrong = await ui("https://mac.tail.ts.net/", "Login link");
        expect(wrong.code).toBe(1);
        expect(wrong.said).toContain("--public-host");
        // A name that is allowed, and too long for the code: the server goes on without one.
        const long = await ui(Array(4).fill("a".repeat(60)).join("."), "QR");
        expect(long.code).toBe(null);
        expect(long.said).toContain("Public login link");
      }),
    ));
});
