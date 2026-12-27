import { describe, expect, it } from "@effect/vitest";
import { existsSync, readFileSync } from "node:fs";
import type { DurableEvent } from "../../src/schema/types.ts";
import { child, expireLeases, logOf, owed } from "../support/crash-runs.ts";
import { withTempDb } from "../support/harness.ts";

/* As crash.test.ts, over branches side by side. */

/** The parts under way at the log's end, by node: started, with no end. */
const underWay = (log: ReadonlyArray<DurableEvent>) => {
  const open = new Map<string, DurableEvent["type"]>();
  for (const e of log) {
    if (e.type === "node.started" || e.type === "exec.sealing") open.set(e.nodeId!, e.type);
    if (e.type === "node.completed" || e.type === "node.failed") open.delete(e.nodeId!);
  }
  return open;
};

/**
 * What is wrong with the AIs the processes really started (`node execId` lines), against the
 * log: an execution started twice, one that submitted with no start on record, one started
 * that the log never claimed, or an AI started over for another reason than a lost lease.
 */
const launchFaults = (log: ReadonlyArray<DurableEvent>, launches: ReadonlyArray<string>) => {
  const faults: Array<string> = [];
  const seen = new Set<string>();
  const claims = log.flatMap((e) =>
    e.type === "node.started" && e.execId !== undefined ? [`${e.nodeId} ${e.execId}`] : [],
  );
  for (const line of launches) {
    if (seen.has(line)) faults.push(`started twice: ${line}`);
    if (!claims.includes(line)) faults.push(`never claimed: ${line}`);
    seen.add(line);
  }
  for (const e of log) {
    if (e.type === "exec.sealing" && !seen.has(`${e.nodeId} ${e.execId}`)) {
      faults.push(`no start on record: ${e.nodeId} ${e.execId}`);
    }
  }
  for (const [i, claim] of claims.entries()) {
    const id = claim.split(" ")[0]!;
    const before = claims.slice(0, i).findLast((c) => c.startsWith(`${id} `));
    if (before === undefined) continue;
    const lost = log.some(
      (e) =>
        e.type === "node.failed" &&
        `${e.nodeId} ${e.execId}` === before &&
        e.data.failure === "lease_lost",
    );
    if (before === claim || !lost) faults.push(`started over with no lost lease: ${claim}`);
  }
  return faults;
};

describe("crash resume of branches side by side (M4-1b-3)", () => {
  /** How often each AI of a pipeline may start over both processes: twice when it is retried. */
  const MAY: Readonly<Record<string, Readonly<Record<string, number>>>> = {
    any: { w: 2, l: 1, s: 1, y: 2, t: 1 },
    all: { a: 2, b2: 2, c: 1 },
  };

  it.each(["any", "all"])(
    "%s: ends every run killed at its k-th cut once, and starts no AI twice but on a retry",
    async (pipeline) => {
      const cut = (k: number) =>
        withTempDb(async (filename) => {
          const first = await child(filename, k, pipeline);
          if (first.code === 0) return undefined;
          const atKill = underWay(await logOf(filename));
          await expireLeases(filename);
          const second = await child(filename, -1, pipeline);
          const log = await logOf(filename);
          const launches = existsSync(`${filename}.launches`)
            ? readFileSync(`${filename}.launches`, "utf8").trim().split("\n")
            : [];
          const cutOff = [...atKill].flatMap(([id, at]) =>
            at === "node.started" && id in MAY[pipeline]! ? [id] : [],
          );
          const { aiStarts: _, ships: __, ...rest } = owed(log);
          return { k, cutOff, killed: first.signal, second, log, launches, rest };
        });
      const results: Array<NonNullable<Awaited<ReturnType<typeof cut>>>> = [];
      for (let k = 1; ; k += 4) {
        const batch = await Promise.all([k, k + 1, k + 2, k + 3].map(cut));
        results.push(...batch.filter((r) => r !== undefined));
        if (batch.includes(undefined)) break;
      }
      for (const { k, cutOff, killed, second, log, launches, rest } of results) {
        const where = `cut ${k}, cut off: ${cutOff.join()}`;
        // Only c, which is not retried, takes the run down with it.
        const ends = cutOff.includes("c") ? "failed" : "completed";
        expect([killed, second.stdout, second.stderr], where).toEqual(["SIGKILL", ends, ""]);
        expect(rest, where).toEqual({
          terminals: 1,
          end: `run.${ends}`,
          claimsPerAttempt: 1,
          startsPerExec: 1,
          spawnsPerExec: 1,
          sealsPerExec: 1,
          opensPerGate: ends === "completed" ? 1 : 0,
          answersPerGate: ends === "completed" ? 1 : 0,
        });
        // What the processes really started, not only what the log says.
        expect(launchFaults(log, launches), where).toEqual([]);
        for (const [id, most] of Object.entries(MAY[pipeline]!)) {
          const lost = log.filter((e) => e.type === "node.failed" && e.nodeId === id);
          const count = launches.filter((l) => l.startsWith(`${id} `)).length;
          expect(count, `${where}: ${id}`).toBeLessThanOrEqual(cutOff.includes(id) ? most : 1);
          expect(lost.length, `${where}: ${id}`).toBeLessThanOrEqual(1);
        }
        // Nothing is left under way at the end, nor when the Gate opened.
        expect([...underWay(log).keys()], where).toEqual([]);
        const opened = log.findIndex((e) => e.type === "gate.opened");
        expect([...underWay(log.slice(0, opened + 1)).keys()], where).toEqual(
          opened === -1 ? [] : ["review"],
        );
        // Once a par joined, none of its branches moves again.
        for (const [at, join] of log.entries()) {
          if (join.type !== "join.resolved") continue;
          const late = log
            .slice(at)
            .filter(
              (e) =>
                e.type.startsWith("node.") &&
                e.scope.some((s) => s.kind === "par" && s.node === join.nodeId && !s.shadow),
            );
          expect(late, where).toEqual([]);
        }
      }
      // The cuts reach what they are for: both AIs side by side cut off, and one of them.
      const seen = results.map((r) => r.cutOff.toSorted().join());
      expect(results.length).toBeGreaterThan(25);
      expect(seen.some((s) => (pipeline === "any" ? /l.*w/ : /a.*c/).test(s))).toBe(true);
      expect(seen).toContain("");
    },
    300_000,
  );
});
