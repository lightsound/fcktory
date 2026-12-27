import { SqliteClient } from "@effect/sql-sqlite-node";
import { Context, Effect, Layer } from "effect";
import { Reactivity } from "effect/reactivity";
import type { SqlClient } from "effect/sql";

type Client = SqlClient.SqlClient;

/** The single serialized write connection: every append goes through it. */
export class WriteSql extends Context.Service<WriteSql, Client>()("fcktory/store/WriteSql") {}

/** A separate `readonly` connection to the same file, for snapshots and SSE cursors. */
export class ReadSql extends Context.Service<ReadSql, Client>()("fcktory/store/ReadSql") {}

/**
 * Durability settings of the write connection. macOS needs `fullfsync` for
 * `synchronous = FULL` to reach the platter (docs/technical-decisions.md §5).
 */
export const writePragmas = (platform: string): ReadonlyArray<string> => [
  "journal_mode = WAL",
  "synchronous = FULL",
  "foreign_keys = ON",
  "busy_timeout = 5000",
  ...(platform === "darwin" ? ["fullfsync = ON"] : []),
];

const TABLES: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY,
    last_seq INTEGER NOT NULL,
    machine_snapshot_json TEXT NOT NULL,
    reduced_state_json TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS events (
    gseq INTEGER PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs (run_id),
    seq INTEGER NOT NULL,
    id TEXT NOT NULL UNIQUE,
    envelope_json TEXT NOT NULL,
    UNIQUE (run_id, seq)
  )`,
  `CREATE TABLE IF NOT EXISTS attestations (
    run_id TEXT NOT NULL REFERENCES runs (run_id),
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    attestation_json TEXT NOT NULL,
    PRIMARY KEY (run_id, seq)
  )`,
  `CREATE TABLE IF NOT EXISTS executions (
    exec_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs (run_id),
    node_id TEXT NOT NULL,
    scope_json TEXT NOT NULL,
    ports_json TEXT NOT NULL,
    status TEXT NOT NULL,
    schema_failures INTEGER NOT NULL,
    max_schema_failures INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  // The last submission of an execution that was refused for what it says; a table of its own,
  // so that a store from before it needs no change.
  `CREATE TABLE IF NOT EXISTS refused_submissions (
    exec_id TEXT PRIMARY KEY REFERENCES executions (exec_id),
    detail TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS proof_cache (
    check_id TEXT NOT NULL,
    check_spec_digest TEXT NOT NULL,
    toolchain_digest TEXT NOT NULL,
    deps_digest TEXT NOT NULL,
    tree_sha TEXT NOT NULL,
    base_tree_sha TEXT NOT NULL,
    mode TEXT NOT NULL,
    covers_json TEXT NOT NULL,
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    PRIMARY KEY (check_id, check_spec_digest, toolchain_digest, deps_digest, tree_sha, base_tree_sha, mode)
  )`,
  `CREATE TABLE IF NOT EXISTS drive_leases (
    run_id TEXT PRIMARY KEY REFERENCES runs (run_id),
    holder TEXT NOT NULL,
    generation INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS idempotency_keys (
    key TEXT PRIMARY KEY,
    request_json TEXT NOT NULL,
    response_json TEXT NOT NULL
  )`,
];

/** The effective values of the durability settings, read back from SQLite. */
export const inspectPragmas = (sql: Client) =>
  Effect.forEach(
    ["journal_mode", "synchronous", "foreign_keys", "busy_timeout", "fullfsync"],
    (name) =>
      Effect.map(
        sql.unsafe<Record<string, unknown>>(`PRAGMA ${name}`),
        ([row]) => [name, Object.values(row!)[0]] as const,
      ),
  ).pipe(Effect.map((entries) => Object.fromEntries(entries)));

/**
 * `WriteSql` (created first: it applies the pragmas and the tables) and
 * `ReadSql` on one database file. `platform` defaults to the host's.
 */
export const layer = (filename: string, platform: string = process.platform) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const write = yield* SqliteClient.make({ filename });
      for (const pragma of writePragmas(platform)) yield* write.unsafe(`PRAGMA ${pragma}`);
      for (const table of TABLES) yield* write.unsafe(table);
      const read = yield* SqliteClient.make({ filename, readonly: true });
      return Context.make(WriteSql, write).pipe(Context.add(ReadSql, read));
    }),
  ).pipe(Layer.provide(Reactivity.layer));

/**
 * `ReadSql` only, opened strictly read-only. Never creates the database file or alters tables.
 */
export const readOnlyLayer = (filename: string) =>
  Layer.effect(
    ReadSql,
    Effect.gen(function* () {
      const read = yield* SqliteClient.make({ filename, readonly: true });
      yield* read.unsafe("PRAGMA busy_timeout = 5000");
      return read;
    }),
  ).pipe(Layer.provide(Reactivity.layer));
