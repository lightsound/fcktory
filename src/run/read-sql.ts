import { SqliteClient } from "@effect/sql-sqlite-node";
import { Effect, Layer } from "effect";
import { Reactivity } from "effect/reactivity";
import { ReadSql } from "../store/sql.ts";

/** A run's database opened for reading alone: what looks at a run must not be able to change it. */
export const readOnlySqlLayer = (filename: string) =>
  Layer.effect(
    ReadSql,
    Effect.gen(function* () {
      const read = yield* SqliteClient.make({ filename, readonly: true });
      yield* read.unsafe("PRAGMA busy_timeout = 5000");
      return read;
    }),
  ).pipe(Layer.provide(Reactivity.layer));
