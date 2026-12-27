import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import { Effect, Layer } from "effect";
import { HttpServer } from "effect/http";
import { createServer } from "node:net";
import { created } from "../support/created.ts";
import { frameReader, withTempDb } from "../support/harness.ts";

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

/** A port that was free a moment ago, so the server can be asked for exactly it. */
const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

const drive = async () => {
  const { serveLayer } = await import("../../src/stream/serve.ts");
  const { append, bellsLayer } = await import("../../src/store/events.ts");
  const sql = await import("../../src/store/sql.ts");
  const port = await freePort();
  const ownerToken = "owner-secret";
  const auth = { authorization: `Bearer ${ownerToken}` };
  const program = (filename: string) =>
    Effect.gen(function* () {
      const server = yield* HttpServer.HttpServer;
      const base = HttpServer.formatAddress(server.address);
      const fetchJson = (path: string, init?: RequestInit) =>
        Effect.promise(async () => {
          const response = await fetch(`${base}${path}`, init);
          const text = await response.text();
          return { status: response.status, body: text === "" ? null : JSON.parse(text) };
        });
      const unauth = yield* fetchJson("/runs/r/snapshot");
      const missing = yield* fetchJson("/runs/r/snapshot", { headers: auth });
      // m2-contract §1 (B10): no HTTP route creates a run; startRun's append does.
      const createRoute = (yield* fetchJson("/runs", {
        method: "POST",
        headers: { ...auth, "content-type": "application/json", "idempotency-key": "k" },
        body: JSON.stringify({ runId: "r" }),
      })).status;
      yield* Effect.orDie(append("r", [created()])).pipe(
        Effect.provide(Layer.merge(sql.layer(filename), bellsLayer)),
      );
      const stream = frameReader(
        yield* Effect.promise(() => fetch(`${base}/runs/r/events`, { headers: auth })),
      );
      const { frames } = yield* stream.until((received) => received.length === 1);
      yield* stream.cancel;
      return {
        address: base === `http://127.0.0.1:${port}` ? "requested" : base,
        unauth,
        missing,
        createRoute,
        frames: frames.map((frame) => ({ id: frame.id, type: JSON.parse(frame.data).type })),
      };
    });
  return withTempDb((filename) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(
          Layer.build(serveLayer({ filename, host: "127.0.0.1", port, ownerToken })),
          (context) => Effect.provideContext(program(filename), context),
        ),
      ),
    ),
  );
};

oracleProperty({
  id: "node-server",
  law: {
    statement:
      "serveLayer listens on exactly the requested host and port with Node's HTTP server and serves authenticated FactoryApi over the given database file: unauthenticated requests get 401, an unknown Run's snapshot is 404, POST /runs is no route (a run starts only through startRun), and a created Run's SSE stream delivers run.created as `id: 1`.",
    authority: "M1 Phase 2 brief §1-5 and package.json (@effect/platform-node on Node 26)",
    limits: "Loopback only; the full API is judged in-process by factory-api.",
  },
  histories: [{ name: "loopback" }],
  label: (plan) => plan.name,
  model: () => ({
    address: "requested",
    unauth: { status: 401, body: null },
    missing: { status: 404, body: { _tag: "NotFound" } },
    createRoute: 404,
    frames: [{ id: "1", type: "run.created" }],
  }),
  driver: async (_plan, observe) => {
    try {
      observe("server", await drive());
    } catch (error) {
      observe("server", { error: String(error) });
    }
  },
  check: (_plan, trace, expected) =>
    differs("server", "node", valueAt(trace, "server"), expected) ?? pass,
  owns: ["src/stream/serve.ts"],
});
