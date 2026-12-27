import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import type { CliError } from "effect/cli";
import { isStoreClaimed } from "../cli/live.ts";
import { messageOf, refuse } from "../spec/spec-parts.ts";
import { drivingLock } from "./plan-store.ts";

/*
 * Who drives a plan holds <home>/plans/<plan id>/.driving.lock, shared, for as long as it does. The
 * system lets go of it with the process and not before: a lease only tells that nobody renewed it,
 * which is so too of a process that sleeps with its Mac. The file is made with the plan and never
 * here: without it, an older fcktory may drive the plan too, and only the claims of stores tell.
 */

const failed = (error: unknown) =>
  refuse(`計画を動かしている側の記録を読み書きできません: ${messageOf(error)}`, error);

export const whileDriving = <A, E>(
  home: string,
  planId: string,
  body: Effect.Effect<A, E>,
): Effect.Effect<A, E | CliError.UserError> =>
  Effect.acquireUseRelease(
    Effect.try({
      try: () => {
        const file = drivingLock(home, planId);
        if (!existsSync(file)) return undefined;
        const db = new DatabaseSync(file, { timeout: 5_000 });
        try {
          db.exec("BEGIN");
          // A shared lock is only taken by reading.
          db.prepare("SELECT 1 FROM sqlite_master").get();
          return db;
        } catch (error) {
          db.close();
          throw error;
        }
      },
      catch: failed,
    }),
    () => body,
    (db) => Effect.sync(() => db?.close()),
  );

/** Whether a process that may drive the plan is there. `dbPath` tells of one from before the lock. */
export const isDriven = (home: string, planId: string, dbPath: string) =>
  Effect.try({
    try: () => {
      const file = drivingLock(home, planId);
      if (!existsSync(file)) return isStoreClaimed(dbPath);
      const db = new DatabaseSync(file, { timeout: 0 });
      try {
        db.exec("BEGIN EXCLUSIVE");
        return false;
      } catch (error) {
        if (/database is locked/.test(messageOf(error))) return true;
        throw error;
      } finally {
        db.close();
      }
    },
    catch: failed,
  });
