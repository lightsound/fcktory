import { describe, expect, it } from "@effect/vitest";
import { existsSync, readFileSync } from "node:fs";
import type { DurableEvent } from "../../src/schema/types.ts";
import { child, expireLeases, logOf, owed } from "../support/crash-runs.ts";
import { withTempDb } from "../support/harness.ts";

/* As crash.test.ts, over the items of a map. */

describe("crash resume of a map's items (M4-1b-4)", () => {
  it("keeps the items the log has, and starts no item's AI twice but on a retry", async () => {
    const keyOf = (e: DurableEvent) => {
      const seg = e.scope[0];
      return seg?.kind === "map" ? seg.key : undefined;
    };
    const expansions = (log: ReadonlyArray<DurableEvent>) =>
      log.flatMap((e) => (e.type === "map.expanded" ? [e.data.keys] : []));
    const cut = (k: number) =>
      withTempDb(async (filename) => {
        const first = await child(filename, k, "map");
        if (first.code === 0) return undefined;
        const atKill = await logOf(filename);
        await expireLeases(filename);
        const second = await child(filename, -1, "map");
        const launches = existsSync(`${filename}.launches`)
          ? readFileSync(`${filename}.launches`, "utf8").trim().split("\n")
          : [];
        // Every process notes each time it looks for the items.
        const asked = readFileSync(`${filename}.asked`, "utf8").trim().split("\n");
        const log = await logOf(filename);
        return { k, killed: first.signal, second, atKill, log, launches, asked };
      });
    const results: Array<NonNullable<Awaited<ReturnType<typeof cut>>>> = [];
    for (let k = 1; ; k += 4) {
      const batch = await Promise.all([k, k + 1, k + 2, k + 3].map(cut));
      results.push(...batch.filter((r) => r !== undefined));
      if (batch.includes(undefined)) break;
    }
    const lostTogether: Array<number> = [];
    for (const { k, killed, second, atKill, log, launches, asked } of results) {
      const where = `cut ${k}`;
      expect([killed, second.stdout, second.stderr], where).toEqual(["SIGKILL", "completed", ""]);
      const { aiStarts: _, ...rest } = owed(log);
      expect(rest, where).toEqual({
        terminals: 1,
        end: "run.completed",
        claimsPerAttempt: 1,
        startsPerExec: 1,
        spawnsPerExec: 1,
        sealsPerExec: 1,
        opensPerGate: 1,
        answersPerGate: 1,
        ships: 1,
      });
      // The items were found once, by whichever process wrote them, and never again.
      const [keys, ...again] = expansions(log);
      expect(again, where).toEqual([]);
      if (expansions(atKill).length > 0) expect([keys], where).toEqual(expansions(atKill));
      // Once they were written no process looked again; the last look is the one in the log.
      expect(new Set(asked).size, where).toBe(asked.length);
      if (expansions(atKill).length > 0) expect(asked, where).toHaveLength(1);
      expect(
        keys!.every((key) => key.endsWith(`-${asked.at(-1)}`)),
        where,
      ).toBe(true);
      expect(
        keys!.map((key) => key.slice(0, 2)),
        where,
      ).toEqual(["a-", "b-", "c-"]);
      expect(new Set(log.flatMap((e) => keyOf(e) ?? [])), where).toEqual(new Set(keys));
      // Each start on record is a claim of its own, and each submission had a start.
      expect(new Set(launches).size, where).toBe(launches.length);
      const claims = log.filter((e) => e.type === "node.started" && e.nodeId === "m");
      expect(
        claims.map((e) => `m ${e.execId}`),
        where,
      ).toEqual(expect.arrayContaining(launches));
      for (const e of log) {
        if (e.type === "exec.sealing") expect(launches, where).toContain(`m ${e.execId}`);
      }
      // An item's AI began again only where the kill cut it off.
      const lost = log.filter((e) => e.type === "node.failed");
      expect(
        lost.every((e) => e.data.failure === "lease_lost" && e.nodeId === "m"),
        where,
      ).toBe(true);
      for (const key of keys!) {
        const count = (list: ReadonlyArray<DurableEvent>) =>
          list.filter((e) => keyOf(e) === key).length;
        expect(count(claims), `${where}: ${key}`).toBe(1 + count(lost));
        expect(count(lost), `${where}: ${key}`).toBeLessThanOrEqual(1);
      }
      lostTogether.push(lost.length);
    }
    // The cuts reach what they are for: before the items were written, and two of them running.
    expect(results.some(({ atKill }) => expansions(atKill).length === 0)).toBe(true);
    expect(Math.max(...lostTogether)).toBe(2);
    expect(lostTogether).toContain(0);
    expect(results.length).toBeGreaterThan(25);
  }, 300_000);
});
