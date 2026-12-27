import { Clock, Data, Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { compilePortSchema } from "../ir/port-schema.ts";
import {
  decodeRunSnapshot,
  InvalidRunTransition,
  isTerminal,
  runStatus,
} from "../engine/run-machine.ts";
import { canonicalScope, isStaleScope, nodeKey } from "../reducer/reduce-run.ts";
import type { RunState } from "../reducer/types.ts";
import { bindingAt } from "../ir/cast.ts";
import type { RoleBinding } from "../ir/types.ts";
import type { Seg } from "../schema/types.ts";
import { append, NodeNotRunning, StaleScope, UnknownRun } from "./events.ts";
import { checkFence } from "./lease.ts";
import { ReadSql, WriteSql } from "./sql.ts";

export { compilePortSchema };

class InvalidPortSchema extends Data.TaggedError("InvalidPortSchema")<{
  readonly port: string;
  readonly reason: string;
}> {}

/** One AI execution that may submit exactly one result through `submit_<port>`. */
interface ExecutionSpec {
  readonly execId: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly scope: ReadonlyArray<Seg>;
  /** Output port name to its JSON Schema. */
  readonly ports: Readonly<Record<string, Record<string, unknown>>>;
  readonly maxSchemaFailures: number;
  /** Unix ms after which no submission is accepted. */
  readonly expiresAt: number;
}

export type Submission =
  | { readonly accepted: true; readonly port: string }
  | { readonly accepted: false; readonly reason: "not_running" }
  | {
      readonly accepted: false;
      readonly reason: "schema_unmet";
      readonly errors: ReadonlyArray<string>;
    }
  | {
      readonly accepted: false;
      readonly errors: ReadonlyArray<string>;
      readonly remaining: number;
    };

const checkOpenRun = (
  runRow: { readonly machine: string; readonly state: string } | undefined,
  runId: string,
  scope: ReadonlyArray<Seg>,
) =>
  runRow === undefined
    ? Effect.fail(new UnknownRun({ runId }))
    : decodeRunSnapshot(JSON.parse(runRow.machine)).pipe(
        Effect.flatMap((machine): Effect.Effect<void, InvalidRunTransition | StaleScope> => {
          const status = runStatus(machine);
          if (status !== "running") {
            return Effect.fail(new InvalidRunTransition({ status, event: "openExecution" }));
          }
          const state = JSON.parse(runRow.state) as RunState;
          return isStaleScope(state, scope) ? Effect.fail(new StaleScope({ runId })) : Effect.void;
        }),
      );

/**
 * Opens the execution of an attempt the driver has already claimed (node.queued and
 * node.started with this execId). The store takes a failure only for a running attempt
 * (contract audit B4), so an execution opened before its claim cannot fail at its schema
 * limit (contract audit round two R2-N2): claim first, then open.
 */
export const openExecution = (spec: ExecutionSpec) =>
  Effect.try({
    try: () => {
      for (const [port, schema] of Object.entries(spec.ports)) {
        try {
          compilePortSchema(schema);
        } catch (error) {
          throw new InvalidPortSchema({ port, reason: String(error) });
        }
      }
    },
    catch: (error) => error as InvalidPortSchema,
  }).pipe(
    Effect.andThen(
      WriteSql.use((sql) =>
        sql.withTransaction(
          Effect.gen(function* () {
            // §13: not under a lease that no longer holds, first, as in an append.
            yield* checkFence(sql, spec.runId);
            const [runRow] = yield* sql<{ readonly machine: string; readonly state: string }>`
              SELECT machine_snapshot_json AS machine, reduced_state_json AS state
              FROM runs WHERE run_id = ${spec.runId}`;
            const scope = canonicalScope(spec.scope);
            yield* checkOpenRun(runRow, spec.runId, scope);
            // Lease audit B3: a claimed node's execution only for the attempt it runs, so an
            // ended attempt is never opened again (W0c-R1). A submission to an unclaimed
            // node's execution is refused anyway (exec.sealing).
            const view = (JSON.parse(runRow!.state) as RunState).nodes[nodeKey(scope, spec.nodeId)];
            if (view !== undefined && (view.status !== "running" || view.execId !== spec.execId)) {
              return yield* new NodeNotRunning({ runId: spec.runId, nodeId: spec.nodeId });
            }
            yield* sql`INSERT INTO executions (exec_id, run_id, node_id, scope_json, ports_json, status,
              schema_failures, max_schema_failures, expires_at)
              VALUES (${spec.execId}, ${spec.runId}, ${spec.nodeId}, ${JSON.stringify(scope)},
                ${JSON.stringify(spec.ports)}, 'running', 0, ${spec.maxSchemaFailures}, ${spec.expiresAt})`;
          }),
        ),
      ),
    ),
  );

/** The declared output ports of an execution, whatever its status. */
export const readPorts = (execId: string) =>
  ReadSql.use((sql) =>
    Effect.map(
      sql<{ ports: string }>`SELECT ports_json AS ports FROM executions WHERE exec_id = ${execId}`,
      ([row]) =>
        Option.map(
          Option.fromUndefinedOr(row),
          ({ ports }) => JSON.parse(ports) as ExecutionSpec["ports"],
        ),
    ),
  );

/**
 * What the settings of the run of `execId` make of a flaw from before the change; undefined in a
 * run that recorded nothing of it.
 */
export const readPreexisting = (execId: string) =>
  ReadSql.use((sql) =>
    Effect.map(
      sql<{ readonly preexisting: "reject" | "note" | null }>`
        SELECT json_extract(e.envelope_json, '$.data.review.preexisting') AS preexisting
        FROM executions x JOIN events e ON e.run_id = x.run_id
        WHERE x.exec_id = ${execId} ORDER BY e.seq LIMIT 1`,
      ([row]) => row?.preexisting ?? undefined,
    ),
  );

/**
 * The binding `execId` runs on: of its node's role in run.created's cast (which the driver
 * works from), the candidate its node.started points at (m4-quota-switch.md §3); undefined
 * when the record names none, or its node.started is another node's or not the only one.
 */
export const readExecBinding = (execId: string) =>
  ReadSql.use((sql) =>
    Effect.map(
      sql<{
        readonly nodeId: string;
        readonly scope: string;
        readonly created: string;
        readonly started: string;
      }>`
        SELECT x.node_id AS nodeId, x.scope_json AS scope, e.envelope_json AS created,
          (SELECT json_group_array(json(s.envelope_json)) FROM events s
            WHERE s.run_id = x.run_id
              AND json_extract(s.envelope_json, '$.type') = 'node.started'
              AND json_extract(s.envelope_json, '$.execId') = x.exec_id) AS started
        FROM executions x JOIN events e ON e.run_id = x.run_id
        WHERE x.exec_id = ${execId} ORDER BY e.seq LIMIT 1`,
      ([row]): RoleBinding | undefined => {
        if (row === undefined) return undefined;
        const { data } = JSON.parse(row.created) as {
          readonly data: {
            readonly graph?: { readonly nodes?: Record<string, { readonly role?: string }> };
            readonly cast?: Record<string, unknown>;
          };
        };
        const nodes = data.graph?.nodes ?? {};
        const role = Object.hasOwn(nodes, row.nodeId) ? nodes[row.nodeId]!.role : undefined;
        const cast = data.cast ?? {};
        // Own keys only: a role never names what an object inherits.
        if (role === undefined || !Object.hasOwn(cast, role)) return undefined;
        const [started, second] = JSON.parse(row.started) as ReadonlyArray<{
          readonly nodeId?: string;
          readonly scope: ReadonlyArray<Seg>;
          readonly data: { readonly binding?: unknown };
        }>;
        const at = nodeKey(JSON.parse(row.scope) as ReadonlyArray<Seg>, row.nodeId);
        if (
          second !== undefined ||
          (started !== undefined && nodeKey(started.scope, started.nodeId ?? "") !== at)
        )
          return undefined;
        return bindingAt(cast[role], started?.data.binding);
      },
    ),
  );

const liveExecution = (sql: SqlClient.SqlClient, execId: string, now: number) =>
  Effect.gen(function* () {
    const [row] = yield* sql<{
      readonly runId: string;
      readonly nodeId: string;
      readonly scope: string;
      readonly machine: string;
      readonly state: string;
    }>`
      SELECT e.run_id AS runId, e.node_id AS nodeId, e.scope_json AS scope,
        r.machine_snapshot_json AS machine, r.reduced_state_json AS state
      FROM executions e
      JOIN runs r ON r.run_id = e.run_id
      WHERE e.exec_id = ${execId} AND e.status = 'running' AND e.expires_at > ${now}`;
    if (row === undefined) return undefined;
    const machine = yield* decodeRunSnapshot(JSON.parse(row.machine));
    const scope = canonicalScope(JSON.parse(row.scope) as ReadonlyArray<Seg>);
    const state = JSON.parse(row.state) as RunState;
    if (isStaleScope(state, scope)) {
      yield* sql`UPDATE executions SET status = 'superseded' WHERE exec_id = ${execId}`;
      return undefined;
    }
    if (runStatus(machine) !== "running") return undefined;
    return { runId: row.runId, nodeId: row.nodeId, scope };
  });

/**
 * Counts one submission that failed its port schema. Below the limit the
 * agent may correct itself; at the limit the execution fails `schema_unmet`. `detail`, for a
 * person, is kept until then: the node.failed of this execution says the last one, whoever
 * writes it (append).
 */
export const rejectSubmission = (execId: string, errors: ReadonlyArray<string>, detail?: string) =>
  WriteSql.use((sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const live = yield* liveExecution(sql, execId, now);
        if (live === undefined) return { accepted: false, reason: "not_running" } as Submission;
        const [updated] = yield* sql<{ failures: number; max: number }>`
          UPDATE executions SET schema_failures = schema_failures + 1
          WHERE exec_id = ${execId}
          RETURNING schema_failures AS failures, max_schema_failures AS max`;
        const row = updated!;
        if (detail !== undefined)
          yield* sql`INSERT INTO refused_submissions (exec_id, detail) VALUES (${execId}, ${detail})
            ON CONFLICT (exec_id) DO UPDATE SET detail = excluded.detail`;
        if (row.failures < row.max) {
          return { accepted: false, errors, remaining: row.max - row.failures } as Submission;
        }
        yield* sql`UPDATE executions SET status = 'failed' WHERE exec_id = ${execId}`;
        yield* append(live.runId, [
          {
            type: "node.failed",
            scope: live.scope,
            nodeId: live.nodeId,
            execId,
            data: { failure: "schema_unmet" },
          },
        ]);
        return { accepted: false, reason: "schema_unmet", errors } as Submission;
      }),
    ),
  );

/**
 * Seals a running, unexpired execution with its first valid submission. The
 * conditional check lets exactly one caller win; every later, expired or
 * stopped submission or non-running Run is refused without mutating state.
 */
export const seal = (execId: string, port: string, output: unknown) =>
  WriteSql.use((sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const live = yield* liveExecution(sql, execId, now);
        if (live === undefined) return { accepted: false, reason: "not_running" } as Submission;
        yield* sql`UPDATE executions SET status = 'sealing' WHERE exec_id = ${execId}`;
        yield* append(live.runId, [
          {
            type: "exec.sealing",
            scope: live.scope,
            nodeId: live.nodeId,
            execId,
            data: { port, output },
          },
        ]);
        return { accepted: true, port } as Submission;
      }),
    ),
  ).pipe(
    // Lease audit B3: the store takes a submission only for the attempt the node runs; one
    // for an attempt not (or no longer) running is not_running, and nothing was written.
    Effect.catchTag("NodeNotRunning", () =>
      Effect.succeed({ accepted: false, reason: "not_running" } as Submission),
    ),
  );

/** What the store says of one execution, for the executor that runs its AI (§11). */
export type ExecState =
  | { readonly _tag: "missing" }
  | { readonly _tag: "running" }
  /** Submitted: the port and value the broker took (exec.sealing). */
  | { readonly _tag: "sealing"; readonly port: string; readonly output: unknown }
  /** Anything else (failed schema_unmet, superseded…): no submission is coming. */
  | { readonly _tag: "ended"; readonly status: string };

/**
 * The execution's row, and for a submitted one its exec.sealing (docs/design/m2-sandbox.md
 * §11): how the ClaudeExecutor learns its AI submitted, never from the box's stdout (audit
 * 3a-3 B1-B3). Reads only.
 */
export const readExecState = (execId: string) =>
  ReadSql.use((sql) =>
    Effect.gen(function* () {
      const [row] = yield* sql<{ readonly runId: string; readonly status: string }>`
        SELECT run_id AS runId, status FROM executions WHERE exec_id = ${execId}`;
      if (row === undefined) return { _tag: "missing" } as ExecState;
      if (row.status === "running") return { _tag: "running" } as ExecState;
      const [event] =
        row.status === "sealing"
          ? yield* sql<{ readonly envelope: string }>`
              SELECT envelope_json AS envelope FROM events
              WHERE run_id = ${row.runId}
                AND json_extract(envelope_json, '$.type') = 'exec.sealing'
                AND json_extract(envelope_json, '$.execId') = ${execId}
              ORDER BY seq LIMIT 1`
          : [];
      if (event === undefined) return { _tag: "ended", status: row.status } as ExecState;
      const { data } = JSON.parse(event.envelope) as {
        readonly data: { readonly port: string; readonly output: unknown };
      };
      return { _tag: "sealing", port: data.port, output: data.output } as ExecState;
    }),
  );

/**
 * Which executions' work trees and HOMEs the sweep may remove (3a-5): this store's
 * executions nothing will run or seal again.
 * Running or sealing is kept while its run has not ended and its scope is current; a
 * row left sealing by a run that ended (a cancel, a crash) or a superseded scope is done
 * (review #2, #8). An execution this store does not hold is in neither. Reads only.
 */
export const sweepableExecs = ReadSql.use((sql) =>
  Effect.gen(function* () {
    const rows = yield* sql<{
      readonly execId: string;
      readonly status: string;
      readonly scope: string;
      readonly machine: string | null;
      readonly state: string | null;
    }>`
      SELECT e.exec_id AS execId, e.status, e.scope_json AS scope,
        r.machine_snapshot_json AS machine, r.reduced_state_json AS state
      FROM executions e LEFT JOIN runs r ON r.run_id = e.run_id`;
    const done: Array<string> = [];
    for (const row of rows) {
      let wanted = row.status === "running" || row.status === "sealing";
      if (wanted && row.machine !== null && row.state !== null) {
        const machine = yield* decodeRunSnapshot(JSON.parse(row.machine));
        const scope = canonicalScope(JSON.parse(row.scope) as ReadonlyArray<Seg>);
        wanted = !isTerminal(machine) && !isStaleScope(JSON.parse(row.state) as RunState, scope);
      }
      if (!wanted) done.push(row.execId);
    }
    return done;
  }),
);
