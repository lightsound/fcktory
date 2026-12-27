import { Effect, Layer } from "effect";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import type { DurableEvent } from "../../src/schema/types.ts";
import { bellsLayer, readRunEvents } from "../../src/store/events.ts";
import { WriteSql, layer as sqlLayer } from "../../src/store/sql.ts";
import { CRASH_CHILD } from "./crash-child.ts";

/* What the crash tests (test/engine/crash*.test.ts) kill and resume, and what they ask of it. */

/** Where the children keep their compiled modules: a third less work for each of hundreds. */
const compiled = mkdtempSync(join(tmpdir(), "fck-crash-compiled-"));
afterAll(() => rmSync(compiled, { recursive: true, force: true }));

/** Runs the child; its exit code and signal (SIGKILL when it killed itself) and output. */
export const child = (filename: string, killAfter: number, pipeline = "line") =>
  new Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string }>(
    (resolve) => {
      execFile(
        process.execPath,
        [CRASH_CHILD, filename, "r", String(killAfter), pipeline],
        {
          encoding: "utf8",
          timeout: 60_000,
          env: { ...process.env, NODE_COMPILE_CACHE: compiled },
        },
        (error, stdout, stderr) =>
          resolve({
            code: error === null ? 0 : typeof error.code === "number" ? error.code : null,
            signal: error?.signal ?? null,
            stdout: stdout.trim(),
            stderr,
          }),
      );
    },
  );

export const logOf = (filename: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const all: Array<DurableEvent> = [];
      for (;;) {
        const page = yield* Effect.orDie(readRunEvents("r", all.at(-1)?.seq ?? 0));
        if (page.length === 0) return all;
        all.push(...page);
      }
    }).pipe(Effect.provide(Layer.merge(sqlLayer(filename), bellsLayer))),
  );

/** Lets every lease in the file expire, as time would after a killed controller's lease. */
export const expireLeases = (filename: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* WriteSql;
      yield* Effect.orDie(sql`UPDATE drive_leases SET expires_at = 0`);
    }).pipe(Effect.provide(Layer.merge(sqlLayer(filename), bellsLayer))),
  );

/** What a resumed run owes, whatever the cut (D16, E11, E17, E18). */
export const owed = (log: ReadonlyArray<DurableEvent>) => {
  const count = (pick: (e: DurableEvent) => string | undefined) => {
    const seen = new Map<string, number>();
    for (const e of log) {
      const key = pick(e);
      if (key !== undefined) seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    return Math.max(0, ...seen.values());
  };
  const claimKey = (e: DurableEvent) =>
    e.type === "node.started" ? JSON.stringify([e.scope, e.nodeId, e.attempt]) : undefined;
  return {
    terminals: log.filter(
      (e) => e.type === "run.completed" || e.type === "run.failed" || e.type === "run.cancelled",
    ).length,
    end: log.at(-1)?.type,
    claimsPerAttempt: count(claimKey),
    startsPerExec: count((e) => (e.type === "node.started" ? e.execId : undefined)),
    spawnsPerExec: count((e) => (e.type === "actor.spawned" ? e.execId : undefined)),
    sealsPerExec: count((e) => (e.type === "exec.sealed" ? e.execId : undefined)),
    opensPerGate: count((e) => (e.type === "gate.opened" ? e.data.gateId : undefined)),
    answersPerGate: count((e) => (e.type === "gate.resolved" ? e.data.gateId : undefined)),
    ships: log.filter((e) => e.type === "ship.completed").length,
    aiStarts: log.filter((e) => e.type === "node.started" && e.nodeId === "impl").length,
  };
};
