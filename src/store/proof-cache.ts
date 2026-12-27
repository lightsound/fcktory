import { Effect, Option } from "effect";
import { append } from "./events.ts";
import { ReadSql, WriteSql } from "./sql.ts";

/**
 * Everything a deterministic `tool` check result depends on. Only passing
 * tool checks are cached: AI steps and Human Gates never are, so a pushback
 * or an amend, which always changes `treeSha`, can never reuse a result.
 */
interface ProofKey {
  readonly checkId: string;
  readonly checkSpecDigest: string;
  readonly toolchainDigest: string;
  readonly depsDigest: string;
  readonly treeSha: string;
  /** The tree a diff-based check compared against; `""` for whole-tree checks. */
  readonly baseTreeSha: string;
  /** A simulated pass never stands for a live check (contract audit B1). */
  readonly mode: "simulate" | "live";
}

/**
 * Records a passing check as a `machine_proof` attestation and caches it, atomically. A replay's
 * is not cached: no other run ships on it (docs/design/m4-council-replay.md §4).
 */
export const recordProof = (
  runId: string,
  key: ProofKey,
  treeKind: "source" | "combined",
  covers: ReadonlyArray<string>,
  /** The run and seq of the cached pass this one stands on, when the check was not run. */
  reusedFrom?: { readonly runId: string; readonly seq: number },
) =>
  WriteSql.use((sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const [event] = yield* append(runId, [
          {
            type: "proof.issued",
            scope: [],
            data: {
              attestation: {
                kind: "machine_proof",
                checkId: key.checkId,
                checkSpecDigest: key.checkSpecDigest,
                toolchainDigest: key.toolchainDigest,
                depsDigest: key.depsDigest,
                treeSha: key.treeSha,
                treeKind,
                status: "pass",
                covers,
              },
              ...(reusedFrom === undefined ? {} : { reusedFrom }),
            },
          },
        ]);
        yield* sql`INSERT OR IGNORE INTO proof_cache (check_id, check_spec_digest, toolchain_digest,
          deps_digest, tree_sha, base_tree_sha, mode, covers_json, run_id, seq)
          SELECT ${key.checkId}, ${key.checkSpecDigest}, ${key.toolchainDigest}, ${key.depsDigest},
            ${key.treeSha}, ${key.baseTreeSha}, ${key.mode}, ${JSON.stringify(covers)}, ${runId},
            ${event!.seq}
          FROM runs WHERE run_id = ${runId} AND json_type(reduced_state_json, '$.replay') IS NULL`;
        return event!;
      }),
    ),
  );

/** A cached pass only when all seven key parts match exactly. */
export const lookupProof = (key: ProofKey) =>
  ReadSql.use((sql) =>
    Effect.map(
      sql<{ covers: string; runId: string; seq: number }>`
        SELECT covers_json AS covers, run_id AS runId, seq FROM proof_cache
        WHERE check_id = ${key.checkId} AND check_spec_digest = ${key.checkSpecDigest}
          AND toolchain_digest = ${key.toolchainDigest} AND deps_digest = ${key.depsDigest}
          AND tree_sha = ${key.treeSha} AND base_tree_sha = ${key.baseTreeSha}
          AND mode = ${key.mode}`,
      ([row]) =>
        Option.map(Option.fromUndefinedOr(row), (hit) => ({
          covers: JSON.parse(hit.covers) as ReadonlyArray<string>,
          runId: hit.runId,
          seq: hit.seq,
        })),
    ),
  );
