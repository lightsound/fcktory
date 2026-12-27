import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { isDeepStrictEqual } from "node:util";
import type { DurableEvent } from "../../src/schema/types.ts";
import { bellsLayer } from "../../src/store/events.ts";
import { ReadSql, layer as sqlLayer } from "../../src/store/sql.ts";
import { child, expireLeases, logOf, owed } from "../support/crash-runs.ts";
import { withTempDb } from "../support/harness.ts";

/*
 * M2's crash resume across processes (docs/design/m2-w0c-engine.md §4-4, D17; the
 * contract's reopenRun and drive(runId, mode)): a control process is killed (SIGKILL) right
 * after its k-th committed append, for every k until a run ends without a kill, and a new
 * process reopens the run from its SQLite file and drives it to its end. The W0c restart
 * law (resume.oracle) copies a log into a fresh store in one process; here the store, its
 * executions rows and the kill are real. A cut is an append about to commit, or the AI's
 * execution row about to be written or just written (no event marks those). Not covered: a cut while a check or a ship runs (each writes its
 * result in the same transaction as its claim's follow-up, so it is either cut before the
 * call or after the commit), and a restart that hits the proof cache.
 */

/** The statuses of the run's executions rows. */
const rowsOf = (filename: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* ReadSql;
      const rows = yield* Effect.orDie(sql<{ status: string }>`SELECT status FROM executions`);
      return rows.map((r) => r.status);
    }).pipe(Effect.provide(Layer.merge(sqlLayer(filename), bellsLayer))),
  );

const view = (e: DurableEvent) => ({
  type: e.type,
  scope: e.scope,
  nodeId: e.nodeId,
  execId: e.execId,
  attempt: e.attempt,
  data: e.type === "run.created" ? null : e.data,
});

describe("crash resume across processes", () => {
  it("ends every run killed after its k-th commit once, with nothing claimed or written twice", async () => {
    const whole = await withTempDb(async (filename) => {
      expect((await child(filename, -1)).stdout).toBe("completed");
      return logOf(filename);
    });
    /** The run killed after its k-th commit and resumed; undefined if it ended first. */
    const cut = (k: number) =>
      withTempDb(async (filename) => {
        const first = await child(filename, k);
        if (first.code === 0) return undefined;
        // At the kill: was an AI claimed and not yet submitted, and was its row open?
        const atKill = await logOf(filename);
        const inFlight = [...atKill]
          .reverse()
          .find(
            (e) => e.nodeId === "impl" && (e.type === "node.started" || e.type === "exec.sealing"),
          );
        const cutOff = inFlight?.type === "node.started" ? inFlight.execId : undefined;
        const rowOpen = (await rowsOf(filename)).includes("running");
        // The killed controller is known dead: its lease is let run out (§13), so the next
        // process, a controller of its own, takes the run over after the expiry.
        await expireLeases(filename);
        const second = await child(filename, -1);
        const log = await logOf(filename);
        const failures = log.filter((e) => e.type === "node.failed");
        return {
          k,
          cutOff: cutOff !== undefined,
          rowOpen,
          killed: first.signal,
          resumed: second.stdout,
          errors: second.stderr,
          ...owed(log),
          // An AI cut off before it submitted fails lease_lost, once, with its own execId, and
          // runs once more (D16); any other cut leaves the uninterrupted run, event for event.
          same:
            cutOff === undefined
              ? isDeepStrictEqual(log.map(view), whole.map(view))
              : failures.length === 1 &&
                failures[0]!.execId === cutOff &&
                isDeepStrictEqual(failures[0]!.data, { failure: "lease_lost" }),
        };
      });
    // Four processes at a time; past the run's last commit a child ends without a kill.
    const results: Array<NonNullable<Awaited<ReturnType<typeof cut>>>> = [];
    for (let k = 1; ; k += 4) {
      const batch = await Promise.all([k, k + 1, k + 2, k + 3].map(cut));
      results.push(...batch.filter((r) => r !== undefined));
      if (batch.includes(undefined)) break;
    }
    // 20 cuts: before each append's commit (18; the check's transaction holds three
    // appends, so three cuts share a point), before the AI's row is written, and just after
    // it. Three fall between the AI's claim and its submission: with no row yet, with the
    // row just opened, and with the row running as the submission is about to commit.
    expect(results).toHaveLength(20);
    expect(results.filter((r) => r.cutOff).map((r) => [r.k, r.rowOpen])).toEqual([
      [3, false],
      [4, true],
      [5, true],
    ]);
    for (const r of results) {
      expect(r).toMatchObject({
        killed: "SIGKILL",
        resumed: "completed",
        errors: "",
        terminals: 1,
        end: "run.completed",
        claimsPerAttempt: 1,
        startsPerExec: 1,
        spawnsPerExec: 1,
        sealsPerExec: 1,
        opensPerGate: 1,
        answersPerGate: 1,
        ships: 1,
        same: true,
      });
      expect(r.aiStarts).toBe(r.cutOff ? 2 : 1);
    }
  }, 300_000);
});
