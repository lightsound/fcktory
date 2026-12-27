import { Clock, Context, Data, Effect } from "effect";
import { ReadSql, WriteSql } from "./sql.ts";

/*
 * A run's drive lease (docs/design/m2-contract.md §13; spike REPORT 4-1, 4-4): one control
 * process drives a run at a time. Each take numbers the lease anew (`generation`), and the
 * row is never deleted, so a number is never given twice. The driver's appends carry the
 * number they hold (DriveFence); the store refuses one whose number is not the run's.
 */

/** Another controller holds the run's lease and it has not expired, or it had it since (`isTaken`). */
class RunLeased extends Data.TaggedError("RunLeased")<{
  readonly runId: string;
  readonly holder: string;
  readonly expiresAt: number;
  readonly isTaken: boolean;
}> {}

/** An append fenced with a lease another controller has taken since. */
export class LeaseLost extends Data.TaggedError("LeaseLost")<{
  readonly runId: string;
  readonly generation: number;
  /** When that was found. */
  readonly at: number;
}> {}

/** The lease a driver's appends are made under: the store refuses them once it is not the run's. */
export class DriveFence extends Context.Service<
  DriveFence,
  { readonly runId: string; readonly generation: number }
>()("fcktory/store/DriveFence") {}

interface LeaseRow {
  readonly holder: string;
  readonly generation: number;
  readonly expiresAt: number;
}

const leaseOf = (sql: WriteSql["Service"], runId: string) =>
  Effect.map(
    sql<LeaseRow>`SELECT holder, generation, expires_at AS expiresAt
      FROM drive_leases WHERE run_id = ${runId}`,
    ([row]) => row,
  );

/** A lease lasts a positive, finite number of ms (review #17); anything else is a defect. */
const checkTtl = (ttlMs: number) =>
  Number.isFinite(ttlMs) && ttlMs > 0
    ? Effect.void
    : Effect.die(new Error(`a lease must last a positive number of ms, not ${ttlMs}`));

/**
 * Takes the run's lease for `holder` until now + `ttlMs`, unless a lease has not expired,
 * whoever holds it: two drives of one controller (one process) do not share a run either.
 * A take always numbers the lease anew. With `after`, it is refused too once the last take was
 * not that one, though nobody holds the lease by now.
 */
export const acquireDriveLease = (runId: string, holder: string, ttlMs: number, after?: number) =>
  Effect.gen(function* () {
    yield* checkTtl(ttlMs);
    const sql = yield* WriteSql;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const row = yield* leaseOf(sql, runId);
        const isTaken = after !== undefined && row?.generation !== after;
        if (isTaken || (row !== undefined && row.expiresAt > now)) {
          const { holder: by = "", expiresAt = 0 } = row ?? {};
          return yield* new RunLeased({ runId, holder: by, expiresAt, isTaken });
        }
        const generation = (row?.generation ?? 0) + 1;
        const expiresAt = now + ttlMs;
        yield* sql`INSERT INTO drive_leases (run_id, holder, generation, expires_at)
          VALUES (${runId}, ${holder}, ${generation}, ${expiresAt})
          ON CONFLICT (run_id) DO UPDATE SET holder = excluded.holder,
            generation = excluded.generation, expires_at = excluded.expires_at`;
        return { generation, expiresAt };
      }),
    );
  }).pipe(Effect.catchTag("SqlError", Effect.die));

/**
 * Extends the lease `generation` holds while it is live (expires_at > now, as everywhere
 * here); false once it expired or another take numbered it anew. An expired holder stops:
 * the sweep may have reclaimed its Boxes (§13, lease audit B2).
 */
export const renewDriveLease = (runId: string, generation: number, ttlMs: number) =>
  Effect.gen(function* () {
    yield* checkTtl(ttlMs);
    const sql = yield* WriteSql;
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql<{ generation: number }>`UPDATE drive_leases
      SET expires_at = ${now + ttlMs}
      WHERE run_id = ${runId} AND generation = ${generation} AND expires_at > ${now}
      RETURNING generation`;
    return rows.length > 0;
  }).pipe(Effect.catchTag("SqlError", Effect.die));

/** Lets the lease `generation` holds go at once; the number stays, so it is never given again. */
export const releaseDriveLease = (runId: string, generation: number) =>
  Effect.gen(function* () {
    const sql = yield* WriteSql;
    yield* sql`UPDATE drive_leases SET expires_at = 0
      WHERE run_id = ${runId} AND generation = ${generation}`;
  }).pipe(Effect.catchTag("SqlError", Effect.die));

/**
 * The controllers holding a lease that has not expired, by id. The isolation lane's sweep
 * reclaims only the Boxes of a controller not in this list (§13).
 */
export const liveControllers = Effect.gen(function* () {
  const sql = yield* ReadSql;
  const now = yield* Clock.currentTimeMillis;
  const rows = yield* sql<{ holder: string }>`SELECT DISTINCT holder FROM drive_leases
    WHERE expires_at > ${now} ORDER BY holder`;
  return rows.map((row) => row.holder);
});

/** A fence holds while its lease is the run's and live (expires_at > now). */
const holds = (row: LeaseRow | undefined, generation: number, now: number) =>
  row?.generation === generation && row.expiresAt > now;

/**
 * Inside an append's (or an execution's) transaction: refuses when the write is fenced
 * (DriveFence) with a lease that is no longer the run's, has expired or was let go. A write
 * with no fence (an HTTP answer, the broker) passes; the store's state checks guard it.
 */
export const checkFence = (sql: WriteSql["Service"], runId: string) =>
  Effect.gen(function* () {
    const fence = yield* Effect.serviceOption(DriveFence);
    if (fence._tag === "None" || fence.value.runId !== runId) return;
    const row = yield* leaseOf(sql, runId);
    const at = yield* Clock.currentTimeMillis;
    if (!holds(row, fence.value.generation, at)) {
      return yield* new LeaseLost({ runId, generation: fence.value.generation, at });
    }
  });

/**
 * Outside a write: dies with LeaseLost when the fence (if any) no longer holds. The driver
 * looks before each move and right before it calls any part, so a holder that lost its
 * lease calls none (§13); the store still fences each write.
 */
export const ensureFence = Effect.gen(function* () {
  const fence = yield* Effect.serviceOption(DriveFence);
  if (fence._tag === "None") return;
  const sql = yield* WriteSql;
  const row = yield* Effect.orDie(leaseOf(sql, fence.value.runId));
  const at = yield* Clock.currentTimeMillis;
  if (!holds(row, fence.value.generation, at)) {
    return yield* Effect.die(new LeaseLost({ ...fence.value, at }));
  }
});
