import { describe, expect, it } from "@effect/vitest";
import { Effect, Option, Result } from "effect";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { append, Bells } from "../../src/store/events.ts";
import { openExecution, rejectSubmission, seal } from "../../src/store/executions.ts";
import { lookupProof, recordProof } from "../../src/store/proof-cache.ts";
import { inspectPragmas, layer, ReadSql, WriteSql } from "../../src/store/sql.ts";
import { withStore, withTempDb } from "../support/harness.ts";
import { created } from "../support/created.ts";

describe("store", () => {
  it("names its services", () => {
    expect([WriteSql.key, ReadSql.key, Bells.key]).toEqual([
      "fcktory/store/WriteSql",
      "fcktory/store/ReadSql",
      "fcktory/store/Bells",
    ]);
  });

  it.each([
    ["darwin", 1],
    ["linux", 0],
  ] as const)(
    "applies durable pragmas on %s and refuses writes through ReadSql",
    async (platform, fullfsync) => {
      let dir = "";
      const result = await withTempDb((file) => {
        dir = dirname(file);
        return Effect.runPromise(
          Effect.gen(function* () {
            const pragmas = yield* WriteSql.use(inspectPragmas);
            const write = yield* Effect.result(ReadSql.use((sql) => sql`DELETE FROM runs`));
            return { pragmas, refused: Result.isFailure(write) };
          }).pipe(Effect.provide(layer(file, platform))),
        );
      });
      expect(existsSync(dir)).toBe(false);
      expect(result).toEqual({
        pragmas: {
          journal_mode: "wal",
          synchronous: 2,
          foreign_keys: 1,
          busy_timeout: 5000,
          fullfsync,
        },
        refused: true,
      });
    },
  );

  it("never reuses a proof across a pushback that changed the tree", async () => {
    const key = {
      checkId: "vp-check",
      checkSpecDigest: "spec",
      toolchainDigest: "tool",
      depsDigest: "deps",
      treeSha: "tree-round-1",
      baseTreeSha: "",
      mode: "live" as const,
    };
    const result = await withStore(
      Effect.gen(function* () {
        yield* append("r", [
          created(),
          { type: "run.started", scope: [], data: {} },
          { type: "gate.opened", scope: [], data: { gateId: "g1" } },
        ]);
        const proof = yield* recordProof("r", key, "source", ["typecheck"]);
        yield* append("r", [
          { type: "gate.resolved", scope: [], data: { gateId: "g1", port: "pushback" } },
        ]);
        const sameTree = yield* lookupProof(key);
        const nextRound = yield* lookupProof({ ...key, treeSha: "tree-round-2" });
        return {
          seq: proof.seq,
          sameTree: Option.getOrNull(sameTree),
          nextRound: Option.isNone(nextRound),
        };
      }),
    );
    expect(result).toEqual({
      seq: 4,
      sameTree: { covers: ["typecheck"], runId: "r", seq: 4 },
      nextRound: true,
    });
  });

  it("rejects reserved draft keys, stale scopes, and expires superseded executions", async () => {
    const L1 = [{ kind: "loop" as const, node: "L", iteration: 1, humanRound: 0 }];
    const L2 = [{ kind: "loop" as const, node: "L", iteration: 2, humanRound: 1 }];
    const result = await withStore(
      Effect.gen(function* () {
        yield* append("r", [created(), { type: "run.started", scope: [], data: {} }]);
        const reserved = yield* Effect.result(
          append("r", [{ type: "node.queued", scope: [], seq: 99, gseq: 99, data: {} } as never]),
        );
        yield* openExecution({
          execId: "e1",
          runId: "r",
          nodeId: "impl",
          scope: L1,
          ports: { pass: { type: "object" } },
          maxSchemaFailures: 2,
          expiresAt: 1000,
        });
        yield* append("r", [{ type: "loop.iteration.started", scope: L2, data: {} }]);
        const staleAppend = yield* Effect.result(
          append("r", [{ type: "node.queued", scope: L1, nodeId: "impl", data: {} }]),
        );
        const sealed = yield* seal("e1", "pass", {});
        const rejected = yield* rejectSubmission("e1", ["bad"]);
        return {
          reserved: Result.isFailure(reserved) ? (reserved.failure as { _tag: string })._tag : "ok",
          stale: Result.isFailure(staleAppend)
            ? (staleAppend.failure as { _tag: string })._tag
            : "ok",
          sealed,
          rejected,
        };
      }),
    );
    expect(result).toEqual({
      reserved: "ReservedDraftField",
      stale: "StaleScope",
      sealed: { accepted: false, reason: "not_running" },
      rejected: { accepted: false, reason: "not_running" },
    });
  });

  it("blocks openExecution outside running state and ignores sneaky attestations", async () => {
    const result = await withStore(
      Effect.gen(function* () {
        const missing = yield* Effect.result(
          openExecution({
            execId: "e0",
            runId: "r",
            nodeId: "impl",
            scope: [],
            ports: { pass: { type: "object" } },
            maxSchemaFailures: 1,
            expiresAt: 1000,
          }),
        );
        yield* append("r", [
          created(),
          {
            type: "run.started",
            scope: [],
            data: {
              attestation: {
                kind: "human_approval",
                gateId: "g1",
                port: "approve",
                policyDigest: "p",
              },
            } as never,
          },
        ]);
        yield* openExecution({
          execId: "e1",
          runId: "r",
          nodeId: "impl",
          scope: [],
          ports: { pass: { type: "object" } },
          maxSchemaFailures: 1,
          expiresAt: 1000,
        });
        yield* append("r", [{ type: "gate.opened", scope: [], data: { gateId: "g1" } }]);
        const waitingOpen = yield* Effect.result(
          openExecution({
            execId: "e2",
            runId: "r",
            nodeId: "impl",
            scope: [],
            ports: { pass: { type: "object" } },
            maxSchemaFailures: 1,
            expiresAt: 1000,
          }),
        );
        const duringGateSeal = yield* seal("e1", "pass", {});
        const duringGateReject = yield* rejectSubmission("e1", ["bad"]);
        const sql = yield* WriteSql;
        const attCount = (yield* sql`SELECT seq FROM attestations`).length;
        return {
          missing: Result.isFailure(missing) ? (missing.failure as { _tag: string })._tag : "ok",
          waitingOpen: Result.isFailure(waitingOpen)
            ? `${(waitingOpen.failure as { _tag: string; event: string })._tag}:${(waitingOpen.failure as { event: string }).event}`
            : "ok",
          duringGateSeal,
          duringGateReject,
          attCount,
        };
      }),
    );
    expect(result).toEqual({
      missing: "UnknownRun",
      waitingOpen: "InvalidRunTransition:openExecution",
      duringGateSeal: { accepted: false, reason: "not_running" },
      duringGateReject: { accepted: false, reason: "not_running" },
      attCount: 0,
    });
  });
});

it("M3 B2: rejects a mismatched tree atomically, leaving the Gate open and both evidence stores empty", async () => {
  await withStore(
    Effect.gen(function* () {
      yield* append("r", [
        created(),
        { type: "run.started", scope: [], data: {} },
        { type: "gate.opened", scope: [], data: { gateId: "g", sourceTreeSha: "tree" } },
      ]);
      const answer = (sourceTreeSha: string) =>
        append("r", [
          {
            type: "gate.resolved",
            scope: [],
            data: {
              gateId: "g",
              port: "approve",
              attestation: {
                kind: "human_approval",
                gateId: "g",
                port: "approve",
                sourceTreeSha,
                policyDigest: "p",
              },
            },
          },
        ]);
      const bad = yield* Effect.result(answer("other"));
      const sql = yield* ReadSql;
      const [row] = yield* sql<{
        seq: number;
        state: string;
      }>`SELECT last_seq AS seq,reduced_state_json AS state FROM runs`;
      expect(yield* sql`SELECT seq FROM attestations`).toEqual([]);
      expect(row!.seq).toBe(3);
      expect(JSON.parse(row!.state)).toMatchObject({
        gates: { g: { status: "open" } },
        attestations: [],
      });
      expect(Result.isFailure(bad) && bad.failure).toMatchObject({
        _tag: "InvalidRunTransition",
        event: "GateResolved",
      });
      yield* answer("tree");
      expect(yield* sql`SELECT seq FROM attestations`).toEqual([{ seq: 4 }]);
    }),
  );
});
