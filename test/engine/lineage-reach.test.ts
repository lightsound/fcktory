import { describe, expect, it } from "@effect/vitest";
import fc from "fast-check";
import { historyArb, picker, planFor, scriptOf, whole } from "../support/histories.ts";
import { type ModelRun, modelRun } from "../support/model-run.ts";

/* The laws of lineage.oracle.test.ts say something only of the manuscripts they are given. */

describe("the generated manuscripts", () => {
  // The laws pass over a manuscript doctor refuses, so enough of them must be accepted.
  // The counts need all 500 histories, 4 s alone and 17 s at a load of 46: the limit is for a hang.
  it("reach every way a run can end, with pars and shadows, in accepted manuscripts", async () => {
    const seen: Record<string, number> = {};
    const count = (k: string) => (seen[k] = (seen[k] ?? 0) + 1);
    for (const h of fc.sample(historyArb, { numRuns: 500, seed: 20261222 })) {
      const plan = await planFor(whole(h));
      if (plan === undefined) continue;
      const r = modelRun(plan, scriptOf(h));
      count("accepted");
      count(r.shipped[0] ?? r.status);
      if (r.shipped.filter((p) => p === "shipped").length > 1) count("shipped again");
      const branches = Object.values(plan.ir.pars).flatMap((p) => p.branches);
      if (branches.length > 0) count("par");
      if (branches.some((b) => b.shadow)) count("shadow");
      const writes = (id: string) => {
        const node = plan.ir.nodes[id]!;
        return node.kind === "ai" && node.workspace === "write_exclusive";
      };
      const racing = Object.values(plan.ir.pars).filter(
        (p) => p.maxConcurrent !== 1 && p.branches.filter((b) => !b.shadow).length > 1,
      );
      if (racing.some((p) => p.branches.some((b) => b.nodeIds.some(writes)))) count("writer");
      const starts = (x: ModelRun) => JSON.stringify([...x.inputs.keys()].toSorted());
      const orders = [0, 1, 2, 3, 4, 5].map((n) => modelRun(plan, scriptOf(h), picker(h, n)));
      if (orders.some((o) => starts(o) !== starts(r))) count("other starts");
      if (r.events.some((e) => e.type === "node.completed" && e.data.port === "alt")) count("alt");
      const cancels = (x: ModelRun) =>
        x.events.some((e) => e.type === "node.failed" && e.data.failure === "cancelled");
      if (orders.some(cancels)) count("cancelled");
    }
    for (const k of ["accepted", "par"]) expect(seen[k], k).toBeGreaterThan(150);
    for (const k of ["shadow", "shipped", "failed"]) {
      expect(seen[k], k).toBeGreaterThan(50);
    }
    for (const k of ["blocked", "writer", "other starts", "alt", "shipped again", "cancelled"]) {
      expect(seen[k], k).toBeGreaterThan(5);
    }
  }, 120_000);
});
