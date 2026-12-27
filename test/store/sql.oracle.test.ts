import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import { Effect, Layer, Result } from "effect";
import { withTempDb } from "../support/harness.ts";

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

interface Plan {
  readonly platform: "darwin" | "linux" | undefined;
  readonly reopen: boolean;
}

const plans: ReadonlyArray<Plan> = [
  { platform: "darwin", reopen: false },
  { platform: "linux", reopen: false },
  { platform: undefined, reopen: false },
  { platform: "linux", reopen: true },
];

const TABLES = [
  "attestations",
  "drive_leases",
  "events",
  "executions",
  "idempotency_keys",
  "proof_cache",
  "refused_submissions",
  "runs",
];

const model = (plan: Plan) => {
  const darwin = (plan.platform ?? process.platform) === "darwin";
  return {
    pragmas: [
      "journal_mode = WAL",
      "synchronous = FULL",
      "foreign_keys = ON",
      "busy_timeout = 5000",
      ...(darwin ? ["fullfsync = ON"] : []),
    ],
    effective: {
      journal_mode: "wal",
      synchronous: 2,
      foreign_keys: 1,
      busy_timeout: 5000,
      fullfsync: darwin ? 1 : 0,
    },
    tables: TABLES,
    readSeesWrite: [{ n: 1 }],
    readOnlyWrite: "rejected",
    reopenedRuns: plan.reopen ? [{ n: 1 }] : null,
  };
};

const drive = async (plan: Plan) => {
  const sql = await import("../../src/store/sql.ts");
  return withTempDb(async (file) => {
    const program = Effect.gen(function* () {
      const write = yield* sql.WriteSql;
      const read = yield* sql.ReadSql;
      const tables = yield* read<{ name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`;
      yield* write`INSERT INTO runs (run_id, last_seq, machine_snapshot_json, reduced_state_json)
        VALUES ('r', 0, '', '')`;
      const readSeesWrite = yield* read`SELECT count(*) AS n FROM runs`;
      const attempt = yield* Effect.result(
        read`INSERT INTO runs (run_id, last_seq, machine_snapshot_json, reduced_state_json)
          VALUES ('x', 0, '', '')`,
      );
      return {
        effective: yield* sql.inspectPragmas(write),
        tables: tables.map((row) => row.name),
        readSeesWrite,
        readOnlyWrite: Result.isFailure(attempt) ? "rejected" : "accepted",
      };
    });
    const layer = (platform: string | undefined) =>
      platform === undefined ? sql.layer(file) : sql.layer(file, platform);
    const first = await Effect.runPromise(program.pipe(Effect.provide(layer(plan.platform))));
    const reopenedRuns = plan.reopen
      ? await Effect.runPromise(
          sql.ReadSql.use((read) => read`SELECT count(*) AS n FROM runs`).pipe(
            Effect.provide(Layer.fresh(layer(plan.platform))),
          ),
        )
      : null;
    return {
      pragmas: sql.writePragmas(plan.platform ?? process.platform),
      ...first,
      reopenedRuns,
    };
  });
};

oracleProperty({
  id: "sql-layers",
  law: {
    statement:
      "The write connection applies WAL, synchronous=FULL, foreign_keys=ON and busy_timeout=5000 (plus fullfsync=ON exactly on darwin, the host platform by default), as read back from SQLite; it creates every table idempotently, so reopening a file keeps its rows; the read connection sees committed writes and SQLite refuses any write through it.",
    authority: "M1 Phase 2 brief §1-2 and docs/technical-decisions.md v3→v4 #5",
    limits: "Two platforms are simulated by argument; the host is darwin or linux.",
  },
  histories: plans,
  label: (plan) => `${plan.platform ?? "host"}${plan.reopen ? "+reopen" : ""}`,
  model,
  driver: async (plan, observe) => {
    try {
      observe("store", await drive(plan));
    } catch (error) {
      observe("store", { error: String(error) });
    }
  },
  check: (_plan, trace, expected) =>
    differs("store", "durability", valueAt(trace, "store"), expected) ?? pass,
  owns: ["src/store/sql.ts"],
});
