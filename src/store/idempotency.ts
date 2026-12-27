import { Data, Effect } from "effect";
import { WriteSql } from "./sql.ts";

/** The key was already used for a different request. */
class IdempotencyConflict extends Data.TaggedError("IdempotencyConflict")<{
  readonly key: string;
}> {}

/**
 * Runs `effect` once per `Idempotency-Key`. A retry with the same request
 * gets the stored response without running it again; the same key with a
 * different request fails. A failed `effect` stores nothing, so it may be retried.
 */
export const idempotent = <A, E, R>(
  key: string,
  request: unknown,
  effect: Effect.Effect<A, E, R>,
) =>
  WriteSql.use((sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const requestJson = JSON.stringify(request);
        const [row] = yield* sql<{ request: string; response: string }>`
          SELECT request_json AS request, response_json AS response
          FROM idempotency_keys WHERE key = ${key}`;
        if (row !== undefined) {
          return row.request === requestJson
            ? (JSON.parse(row.response) as A)
            : yield* Effect.fail(new IdempotencyConflict({ key }));
        }
        const response = yield* effect;
        yield* sql`INSERT INTO idempotency_keys (key, request_json, response_json)
          VALUES (${key}, ${requestJson}, ${JSON.stringify(response)})`;
        return response;
      }),
    ),
  );
