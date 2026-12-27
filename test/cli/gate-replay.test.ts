import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { Console, Context, Effect, Layer, Result } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../../src/cli/cli.ts";
import { GateDesk } from "../../src/engine/services.ts";
import { liveGateDeskLayer } from "../../src/gate/desk.ts";
import type { EventDraft, RunReplay } from "../../src/schema/types.ts";
import { append, bellsLayer, readRunEvents } from "../../src/store/events.ts";
import { layer as storeLayer } from "../../src/store/sql.ts";
import { FACTORY_ROUTER_CONFIG, factoryApiLayer } from "../../src/stream/server.ts";
import { TreeDiff, TreeStore } from "../../src/tree/store.ts";
import { created } from "../support/created.ts";

/*
 * No surface shows a replay's Gate as one to answer, nor takes an answer to it
 * (docs/design/m4-council-replay.md §4). Each says why before the store is asked: they refuse
 * a Gate the run never opened in the same words, which the store would not.
 */

const TOKEN = "owner-cli-token-1234567890abcdef";
const REPLAY: RunReplay = {
  caseId: "case-1",
  sourceRunId: "plain",
  caseDigest: "a".repeat(64),
  scope: "full",
};
const WHY = "run 'again' is a replay: it never ships, and its Gates take no answer";

let dir = "";
let db = "";
let saved: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fck-gate-replay-"));
  db = join(dir, "factory.db");
  saved = process.env.FCK_OWNER_TOKEN;
  process.env.FCK_OWNER_TOKEN = TOKEN;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (saved === undefined) delete process.env.FCK_OWNER_TOKEN;
  else process.env.FCK_OWNER_TOKEN = saved;
});

const cli = (...args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const lines: Array<string> = [];
    const log = (...items: ReadonlyArray<unknown>) => lines.push(items.map(String).join(" "));
    const quiet: Console.Console = Object.assign(Object.create(console), { log, error: log });
    const out = yield* Effect.result(
      runCli(["gate", ...args]).pipe(
        Effect.provide(NodeServices.layer),
        Effect.provideService(Console.Console, quiet),
      ),
    );
    return Result.isSuccess(out)
      ? lines.join("\n")
      : `refused: ${(out.failure as { readonly userMessage?: string }).userMessage}`;
  });

const store = () => Layer.merge(storeLayer(db), bellsLayer);
/** A run waiting at its Gate `g1`, and a replay of it at a Gate of the same name. */
const twoRuns = Effect.gen(function* () {
  const held: EventDraft = {
    type: "run.held",
    scope: [],
    data: {
      mode: "suspended",
      parts: [{ nodeId: "b", scope: [], why: "reserve", vendor: "openai", model: "gpt" }],
    },
  };
  const rest: ReadonlyArray<EventDraft> = [
    { type: "run.started", scope: [], data: {} },
    held,
    {
      type: "gate.opened",
      scope: [],
      nodeId: "g",
      data: { gateId: "g1", sourceTreeSha: "tree", options: ["approve", "pushback"] },
    },
  ];
  yield* append("plain", [created(), ...rest]);
  const mark = { parentRunId: "plain", replay: REPLAY };
  yield* append("again", [created(mark as object), ...rest]);
}).pipe(Effect.provide(Layer.suspend(store)), Effect.orDie);
const typesOf = (runId: string) =>
  readRunEvents(runId, 0).pipe(
    Effect.map((events) => events.map((e) => e.type)),
    Effect.provide(Layer.suspend(store)),
    Effect.orDie,
  );

const serve = Effect.gen(function* () {
  const server = createServer();
  const built = yield* Layer.build(
    HttpRouter.serve(factoryApiLayer(TOKEN), {
      routerConfig: FACTORY_ROUTER_CONFIG,
      disableLogger: true,
      disableListenLog: true,
    }).pipe(
      Layer.provide(store()),
      Layer.provideMerge(NodeHttpServer.layer(() => server, { host: "127.0.0.1", port: 0 })),
    ),
  );
  yield* Effect.addFinalizer(() => Effect.sync(() => server.closeAllConnections()));
  const { port } = Context.get(built, HttpServer.HttpServer).address as { readonly port: number };
  return `http://127.0.0.1:${port}`;
});

describe("a replay's Gate", () => {
  it.effect("is in no list, nor is what the replay waits for", () =>
    Effect.gen(function* () {
      yield* twoRuns;
      for (const more of [[], ["--all"], ["--json"], ["--all", "--json"]]) {
        const all = yield* cli("list", "--db", db, ...more);
        expect(all).toContain("plain");
        expect(all).not.toContain("again");
      }
      const one = yield* cli("list", "--db", db, "--run-id", "again", "--json");
      expect(JSON.parse(one)).toEqual({ gates: [] });
    }),
  );

  it.effect("is refused an answer offline, by any port, and the reason is given", () =>
    Effect.gen(function* () {
      yield* twoRuns;
      for (const gateId of ["g1", "no-such-gate"])
        for (const port of ["pushback", "approve"]) {
          const more = port === "approve" ? ["--source-tree-sha", "tree"] : [];
          const args = ["answer", gateId, "--port", port, "--db", db, ...more];
          expect(yield* cli(...args, "--run-id", "again")).toBe(`refused: ${WHY}`);
        }
      expect(yield* typesOf("again")).not.toContain("gate.resolved");
      const answered = yield* cli(
        "answer",
        "g1",
        "--port",
        "approve",
        "--db",
        db,
        "--run-id",
        "plain",
      );
      expect(answered).toContain("port: approve");
      expect(yield* typesOf("plain")).toContain("gate.resolved");
    }),
  );

  it.live("is refused an answer over HTTP, and the reason is given", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* twoRuns;
        const url = yield* serve;
        const post = (gateId: string, runId: string, body: object) =>
          Effect.promise(async () => {
            const res = await fetch(`${url}/gates/${gateId}/answer`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${TOKEN}`,
                "content-type": "application/json",
                "idempotency-key": `${gateId}-${runId}-${JSON.stringify(body).length}`,
              },
              body: JSON.stringify({ runId, ...body }),
            });
            return { status: res.status, body: await res.text() };
          });
        const approve = { port: "approve", sourceTreeSha: "tree", policyDigest: "p" };
        for (const gateId of ["g1", "no-such-gate"])
          for (const body of [{ port: "pushback" }, approve]) {
            const refused = yield* post(gateId, "again", body);
            expect(refused.status).toBe(409);
            expect(JSON.parse(refused.body)).toMatchObject({ reason: WHY });
          }
        const viaCli = ["answer", "g1", "--port", "pushback", "--url", url, "--run-id"];
        expect(yield* cli(...viaCli, "again")).toContain(WHY);
        expect(yield* typesOf("again")).not.toContain("gate.resolved");
        expect((yield* post("g1", "plain", approve)).status).toBe(200);
      }),
    ),
  );

  it.effect("is shown without the commands that would answer it", () =>
    Effect.gen(function* () {
      yield* twoRuns;
      const show = (runId: string, ...more: ReadonlyArray<string>) =>
        cli("show", "g1", "--db", db, "--run-id", runId, ...more);
      const card = yield* show("again");
      expect(card).not.toContain("gate answer");
      expect(card).toContain(WHY);
      expect(JSON.parse(yield* show("again", "--json"))).toMatchObject({ replay: true });
      expect(yield* show("plain")).toContain("fcktory gate answer g1 --run-id plain");
      expect(Object.keys(JSON.parse(yield* show("plain", "--json")))).not.toContain("replay");
    }),
  );

  it.effect("is not announced by the live desk", () =>
    Effect.gen(function* () {
      const said: Array<Record<string, unknown>> = [];
      const desk = yield* GateDesk.pipe(
        Effect.provide(
          liveGateDeskLayer({
            reportsDir: dir,
            say: (line) => Effect.sync(() => void said.push(line)),
          }).pipe(
            Layer.provide(
              Layer.merge(
                Layer.succeed(TreeStore, {} as never),
                Layer.succeed(TreeDiff, {} as never),
              ),
            ),
          ),
        ),
      );
      const present = (run: object) =>
        desk.present({ state: { run }, node: { id: "g" }, gateId: "g1" } as never);
      yield* present({ runId: "again", replay: REPLAY });
      expect(said).toEqual([]);
      yield* present({ runId: "plain" });
      expect(said).toMatchObject([{ event: "gate.opened", runId: "plain" }]);
    }),
  );
});
