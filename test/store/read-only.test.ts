import { describe, expect, it } from "@effect/vitest";
import { Context, Effect, Exit, Layer, Option } from "effect";
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { append, bellsLayer, readRuns, stripAccountIds } from "../../src/store/events.ts";
import { layer, readOnlyLayer, ReadSql, WriteSql } from "../../src/store/sql.ts";
import type { EventDraft } from "../../src/schema/types.ts";
import { created } from "../support/created.ts";
import { withStore, withTempDb } from "../support/harness.ts";

const titled = (more: object): EventDraft => {
  const draft = created();
  return { ...draft, data: { ...draft.data, ...more } } as EventDraft;
};

describe("readOnlyLayer", () => {
  it("makes no file, and fails where there is none", () =>
    withTempDb(async (file) => {
      const exit = await Effect.runPromiseExit(Effect.scoped(Layer.build(readOnlyLayer(file))));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(existsSync(file)).toBe(false);
    }));

  it("reads, refuses every write, and hands out no WriteSql", () =>
    withTempDb((file) =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* append("r", [created()]).pipe(
            Effect.provide(Layer.merge(layer(file), bellsLayer)),
          );
          const context = yield* Layer.build(readOnlyLayer(file));
          expect(Option.isNone(Context.getOption(context as Context.Context<any>, WriteSql))).toBe(
            true,
          );
          const read = Context.get(context, ReadSql);
          for (const statement of [
            "DELETE FROM runs",
            "CREATE TABLE more (x INTEGER)",
            "UPDATE runs SET last_seq = 9",
          ]) {
            expect(Exit.isFailure(yield* Effect.exit(read.unsafe(statement)))).toBe(true);
          }
          expect(yield* read.unsafe("SELECT run_id, last_seq FROM runs")).toEqual([
            { run_id: "r", last_seq: 1 },
          ]);
          expect(yield* read.unsafe("PRAGMA busy_timeout")).toEqual([{ timeout: 5000 }]);
        }).pipe(Effect.scoped),
      ),
    ));

  it("waits for a database that is busy", () =>
    withTempDb((file) =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* append("r", [created()]).pipe(
            Effect.provide(Layer.merge(layer(file), bellsLayer)),
          );
          // SQLite waits on this thread, so another one holds the lock and lets it go.
          const holder = new Worker(
            `const { DatabaseSync } = require("node:sqlite");
             const { parentPort, workerData } = require("node:worker_threads");
             const db = new DatabaseSync(workerData);
             db.exec("PRAGMA journal_mode = DELETE");
             db.exec("BEGIN EXCLUSIVE");
             parentPort.postMessage("held");
             Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
             db.exec("ROLLBACK");
             db.close();`,
            { eval: true, workerData: file },
          );
          yield* Effect.promise(() => new Promise((resolve) => holder.once("message", resolve)));
          const read = Context.get(yield* Layer.build(readOnlyLayer(file)), ReadSql);
          expect(yield* read.unsafe("SELECT run_id FROM runs")).toEqual([{ run_id: "r" }]);
          yield* Effect.promise(() => holder.terminate());
        }).pipe(Effect.scoped),
      ),
    ));
});

describe("readRuns", () => {
  it("tells each run by its own values, the newest first", () =>
    withStore(
      Effect.gen(function* () {
        yield* append("a", [titled({ title: "  " })]);
        yield* append("b", [titled({ title: " 二つ目 ", parentRunId: "a" })]);
        yield* append("b", [
          { type: "run.started", scope: [], data: {} },
          { type: "usage.reported", scope: [], data: { tokens: 7, costUsd: 0.25 } },
          { type: "usage.reported", scope: [], data: { tokens: 5, costUsd: 0.5 } },
        ]);
        yield* append("c", [created(), { type: "run.started", scope: [], data: {} }]);
        yield* append("c", [{ type: "run.completed", scope: [], data: {} }]);
        // Times of their own, for the events of a fast test may share one.
        for (const [runId, seq, ts] of [
          ["a", 1, 100],
          ["b", 1, 200],
          ["b", 4, 250],
          ["c", 1, 300],
          ["c", 3, 390],
        ] as const) {
          yield* WriteSql.use(
            (sql) =>
              sql`UPDATE events SET envelope_json = json_set(envelope_json, '$.ts', ${ts})
                  WHERE run_id = ${runId} AND seq = ${seq}`,
          );
        }
        const rows = yield* readRuns();
        const common = { title: null, tokens: 0, costUsd: 0, parentRunId: null };
        expect(rows).toEqual([
          {
            ...common,
            runId: "c",
            status: "completed",
            lastSeq: 3,
            startedAt: 300,
            updatedAt: 390,
            cursor: 3,
          },
          {
            runId: "b",
            title: " 二つ目 ",
            status: "running",
            lastSeq: 4,
            startedAt: 200,
            updatedAt: 250,
            tokens: 12,
            costUsd: 0.75,
            parentRunId: "a",
            cursor: 2,
          },
          {
            ...common,
            runId: "a",
            status: "created",
            lastSeq: 1,
            startedAt: 100,
            updatedAt: 100,
            cursor: 1,
          },
        ]);
        const ids = (options: Parameters<typeof readRuns>[0]) =>
          Effect.map(readRuns(options), (all) => all.map((r) => r.runId));
        // `before` itself is left out, so that a page begins where the last one ended.
        expect(yield* ids({ before: 3 })).toEqual(["b", "a"]);
        expect(yield* ids({ before: 3, limit: 1 })).toEqual(["b"]);
        expect(yield* ids({ before: 1 })).toEqual([]);
        expect(yield* ids({ limit: 2 })).toEqual(["c", "b"]);
      }),
    ));

  it("lists 50 unless asked, 200 at most and 1 at least", () =>
    withStore(
      Effect.gen(function* () {
        yield* append("r0", [created()]);
        yield* WriteSql.use(
          (sql) => sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 201)
            INSERT INTO runs SELECT 'r' || i, last_seq, machine_snapshot_json, reduced_state_json
            FROM n, (SELECT * FROM runs WHERE run_id = 'r0')`,
        );
        const count = (options?: Parameters<typeof readRuns>[0]) =>
          Effect.map(readRuns(options), (all) => all.length);
        expect(yield* count()).toBe(50);
        expect(yield* count({ before: 203 })).toBe(50);
        expect(yield* count({ limit: 200 })).toBe(200);
        expect(yield* count({ limit: 201 })).toBe(200);
        expect(yield* count({ limit: 0 })).toBe(1);
        // One without a first event is listed all the same.
        expect((yield* readRuns({ limit: 1 }))[0]).toMatchObject({
          runId: "r201",
          title: null,
          startedAt: null,
          updatedAt: null,
        });
      }),
    ));
});

describe("stripAccountIds", () => {
  it("leaves everything but the accounts as it is", () => {
    expect(stripAccountIds(null)).toBeNull();
    expect(stripAccountIds("accountId")).toBe("accountId");
    expect(stripAccountIds([1, null, { accountId: "x" }, [{ accountId: "y", b: 0 }]])).toEqual([
      1,
      null,
      {},
      [{ b: 0 }],
    ]);
    const given = { a: { accountId: "x", b: null, c: [false] }, accountId: null, account: "kept" };
    expect(stripAccountIds(given)).toEqual({ a: { b: null, c: [false] }, account: "kept" });
    expect(given.a.accountId).toBe("x");
  });
});
