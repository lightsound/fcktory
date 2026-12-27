import { Effect, Layer } from "effect";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveViewerPaths } from "../../src/cli/ui.ts";
import { append, bellsLayer, stripAccountIds } from "../../src/store/events.ts";
import * as sql from "../../src/store/sql.ts";
import { renderTerminalQr } from "../../src/stream/qr.ts";
import { clearStoredSessions, createViewerSessions } from "../../src/stream/session.ts";
import { startViewerServer } from "../../src/stream/viewer.ts";
import { created } from "../support/created.ts";
import { frameReader } from "../support/harness.ts";

const withTempDir = async <A>(use: (dir: string) => Promise<A>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "fck-viewer-test-"));
  try {
    return await use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const loginAndGetCookie = async (base: string, token: string): Promise<string> => {
  const res = await fetch(`${base}/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ token }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get("set-cookie");
  expect(setCookie).toBeTruthy();
  return setCookie!.split(";")[0]!;
};

describe("viewer session manager", () => {
  it("enforces single-use, TTL, Host/Origin allowlists, and 0600 persistence", async () => {
    await withTempDir(async (dir) => {
      let clock = 1_000_000;
      const storePath = join(dir, "ui-sessions");
      const mgr = createViewerSessions({
        port: 4570,
        publicHost: "mac.tail.ts.net",
        sessionStorePath: storePath,
        loginTtlMs: 60_000,
        now: () => clock,
      });

      expect(mgr.cookieName).toBe("fck_view_4570");
      expect(mgr.isAllowedHost("127.0.0.1:4570")).toBe(true);
      expect(mgr.isAllowedHost("localhost:4570")).toBe(true);
      expect(mgr.isAllowedHost("mac.tail.ts.net")).toBe(true);
      expect(mgr.isAllowedHost("evil.example")).toBe(false);
      expect(mgr.isAllowedOrigin("http://127.0.0.1:4570")).toBe(true);
      expect(mgr.isAllowedOrigin("https://mac.tail.ts.net")).toBe(true);
      expect(mgr.isAllowedOrigin("http://evil.example")).toBe(false);

      expect(mgr.redeemLoginToken("wrong").ok).toBe(false);
      const ok = mgr.redeemLoginToken(mgr.loginToken);
      expect(ok.ok).toBe(true);
      expect(ok.cookieHeader).toContain("HttpOnly");
      expect(ok.cookieHeader).toContain("SameSite=Strict");
      expect(ok.cookieHeader).toContain("Secure");

      // Single-use token cannot be redeemed twice.
      const again = mgr.redeemLoginToken(mgr.loginToken);
      expect(again.ok).toBe(false);
      expect(again.reason).toBe("used");

      // The one persisted record has 0600 permissions and survives restart.
      const [record, ...others] = readdirSync(storePath);
      expect(others).toEqual([]);
      expect(statSync(join(storePath, record!)).mode & 0o777).toBe(0o600);
      const cookie = `${mgr.cookieName}=${ok.sessionToken}`;
      expect(mgr.isAuthenticated(cookie)).toBe(true);

      const reloaded = createViewerSessions({
        port: 4570,
        publicHost: "mac.tail.ts.net",
        sessionStorePath: storePath,
        loginTtlMs: 60_000,
        now: () => clock,
      });
      expect(reloaded.isAuthenticated(cookie)).toBe(true);

      // Expired login token is rejected.
      clock += 61_000;
      const expired = reloaded.redeemLoginToken(reloaded.loginToken);
      expect(expired.ok).toBe(false);
      expect(expired.reason).toBe("expired");

      // clearStoredSessions removes all persisted sessions.
      expect(clearStoredSessions(storePath)).toBe(true);
      expect(readdirSync(storePath)).toEqual([]);
      expect(reloaded.isAuthenticated(cookie)).toBe(false);
    });
  });

  it("strips accountId recursively from viewer payloads", () => {
    const out = stripAccountIds({
      runId: "r1",
      accountId: "secret-acct",
      nested: [{ accountId: "nested-acct", vendor: "anthropic" }],
    });
    expect(out).toEqual({
      runId: "r1",
      nested: [{ vendor: "anthropic" }],
    });
  });

  it("renders a compact terminal QR code for --public-host login links", () => {
    const qr = renderTerminalQr("https://mac.tail3d4d60.ts.net/login#0123456789abcdef");
    const lines = qr.split("\n");
    expect(lines.length).toBeGreaterThan(10);
    expect(new Set(lines.map((l) => l.length)).size).toBe(1);
    expect(qr).toMatch(/[█▀▄]/);
  });

  it("resolves viewer paths from --db or --state-dir", () => {
    const fromDb = resolveViewerPaths({ db: "/tmp/custom/factory.db" });
    expect(fromDb.dbPath).toBe("/tmp/custom/factory.db");
    expect(fromDb.sessionStorePath).toBe("/tmp/custom/ui-sessions");
    const fromState = resolveViewerPaths({ stateDir: "/tmp/fck-state" });
    expect(fromState.dbPath).toBe("/tmp/fck-state/control/factory.db");
    expect(fromState.sessionStorePath).toBe("/tmp/fck-state/control/ui-sessions");
  });
});

describe("read-only viewer server", () => {
  it("never creates a missing DB, enforces auth/Origin/read-only, and streams live updates with named beats", async () => {
    await withTempDir(async (dir) => {
      const dbPath = join(dir, "control", "factory.db");
      const sessionPath = join(dir, "control", "ui-sessions");

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const viewer = yield* startViewerServer({
              dbPath,
              port: 0,
              sessionStorePath: sessionPath,
              pollMs: 80,
              heartbeatMs: 250,
            });
            const base = `http://127.0.0.1:${viewer.port}`;

            // DB must NOT be created by starting the viewer.
            expect(existsSync(dbPath)).toBe(false);

            // Unauthenticated requests are refused with 401.
            for (const path of ["/", "/runs", "/runs/r1/snapshot", "/runs/r1/events", "/events"]) {
              const res = yield* Effect.promise(() => fetch(`${base}${path}`));
              expect(res.status).toBe(401);
            }

            // Wrong Origin on POST /login is refused with 403.
            const badOrigin = yield* Effect.promise(() =>
              fetch(`${base}/login`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  origin: "http://evil.example",
                },
                body: JSON.stringify({ token: viewer.sessions.loginToken }),
              }),
            );
            expect(badOrigin.status).toBe(403);

            // Login succeeds once and rejects reuse.
            const cookie = yield* Effect.promise(() =>
              loginAndGetCookie(base, viewer.sessions.loginToken),
            );
            const reuse = yield* Effect.promise(() =>
              fetch(`${base}/login`, {
                method: "POST",
                headers: { "content-type": "application/json", origin: base },
                body: JSON.stringify({ token: viewer.sessions.loginToken }),
              }),
            );
            expect(reuse.status).toBe(401);

            // Before DB exists, /runs reports ready: false and still does not create the file.
            const emptyRes = yield* Effect.promise(() =>
              fetch(`${base}/runs`, { headers: { cookie } }),
            );
            expect(emptyRes.status).toBe(200);
            expect(yield* Effect.promise(() => emptyRes.json())).toEqual({
              dbPath,
              ready: false,
              runs: [],
            });
            expect(existsSync(dbPath)).toBe(false);

            // Control endpoints are never mounted on the viewer server (404).
            const cancelRes = yield* Effect.promise(() =>
              fetch(`${base}/runs/r1/cancel`, {
                method: "POST",
                headers: { cookie, "idempotency-key": "k1" },
              }),
            );
            expect(cancelRes.status).toBe(404);
            const answerRes = yield* Effect.promise(() =>
              fetch(`${base}/gates/g1/answer`, {
                method: "POST",
                headers: { cookie, "idempotency-key": "k2", "content-type": "application/json" },
                body: JSON.stringify({ runId: "r1", port: "approve" }),
              }),
            );
            expect(answerRes.status).toBe(404);

            // Another process writes a run with title and accountId into the DB.
            const draft = created();
            if (draft.type !== "run.created") throw new Error("expected run.created");
            const withMeta = {
              ...draft,
              data: {
                ...draft.data,
                title: "デモ用ライブ実行",
                cast: {
                  ...draft.data.cast,
                  builder: { vendor: "anthropic", model: "claude", accountId: "acct-secret" },
                },
              },
            };
            yield* Effect.orDie(append("run-live-1", [withMeta])).pipe(
              Effect.provide(Layer.merge(sql.layer(dbPath), bellsLayer)),
            );

            // Viewer detects the newly created DB and lists the run with title.
            const listRes = yield* Effect.promise(() =>
              fetch(`${base}/runs`, { headers: { cookie } }),
            );
            expect(listRes.status).toBe(200);
            const listJson = (yield* Effect.promise(() => listRes.json())) as {
              ready: boolean;
              runs: Array<{ runId: string; title: string | null }>;
            };
            expect(listJson.ready).toBe(true);
            expect(listJson.runs[0]?.runId).toBe("run-live-1");
            expect(listJson.runs[0]?.title).toBe("デモ用ライブ実行");

            // SSE stream delivers event: message (without accountId) AND named event: beat,
            // and receives live writes from a separate connection within ~500ms via data_version polling.
            const sseResponse = yield* Effect.promise(() =>
              fetch(`${base}/runs/run-live-1/events`, { headers: { cookie } }),
            );
            expect(sseResponse.status).toBe(200);
            const reader = frameReader(sseResponse);
            const first = yield* reader.until(
              (all) =>
                all.some((f) => f.event === "message") && all.some((f) => f.event === "beat"),
            );
            const msg = first.frames.find((f) => f.event === "message")!;
            expect(msg.id).toBe("1");
            expect(msg.data).not.toContain("acct-secret");
            expect(JSON.parse(msg.data).data.title).toBe("デモ用ライブ実行");
            expect(first.frames.some((f) => f.event === "beat")).toBe(true);

            // Append a second event from an independent WriteSql connection while SSE is open.
            const t0 = Date.now();
            yield* Effect.orDie(
              append("run-live-1", [{ type: "run.started", scope: [], data: {} }]),
            ).pipe(Effect.provide(Layer.merge(sql.layer(dbPath), bellsLayer)));
            const live = yield* reader.until((all) =>
              all.some((f) => f.event === "message" && f.id === "2"),
            );
            const latencyMs = Date.now() - t0;
            yield* reader.cancel;
            expect(live.stalled).toBe(false);
            expect(latencyMs).toBeLessThan(1500);
            expect(JSON.parse(live.frames.find((f) => f.id === "2")!.data).type).toBe(
              "run.started",
            );

            // Logout invalidates the cookie.
            const logoutRes = yield* Effect.promise(() =>
              fetch(`${base}/logout`, {
                method: "POST",
                headers: { cookie, origin: base },
              }),
            );
            expect(logoutRes.status).toBe(200);
            const afterLogout = yield* Effect.promise(() =>
              fetch(`${base}/runs`, { headers: { cookie } }),
            );
            expect(afterLogout.status).toBe(401);
          }),
        ),
      );
    });
  });
});
