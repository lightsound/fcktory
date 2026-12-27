import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import { Effect, Fiber } from "effect";
import { compileGraph } from "../../src/ir/dsl.ts";
import type { DurableEvent } from "../../src/schema/types.ts";
import { WriteSql } from "../../src/store/sql.ts";
import { startFor } from "../support/created.ts";
import { withStore } from "../support/harness.ts";
import {
  type History,
  HISTORY_CAST,
  historyArb,
  picker,
  planFor,
  scriptOf,
  whole,
} from "../support/histories.ts";
import { modelRun, placeOf } from "../support/model-run.ts";
import { type Held, logOf, makeStage, settle } from "../support/stage.ts";

/*
 * The laws of whole runs (test/engine/lineage.oracle.test.ts) on the real driver over a real
 * store (docs/design/m4-parallel.md §1, 1b-2): a script picks which part under way submits
 * or ends next, one or two at a time, and may cut the driver off once and start it again.
 */

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

/** What a log owes, whatever the order its parts ran in. */
const faultsOf = (log: ReadonlyArray<DurableEvent>): ReadonlyArray<string> => {
  const faults: string[] = [];
  const seen = new Set<string>();
  const once = (...id: ReadonlyArray<unknown>) => {
    const key = JSON.stringify(id);
    if (seen.has(key)) faults.push(`twice: ${key}`);
    seen.add(key);
  };
  const running = new Set<string>();
  for (const e of log) {
    const place = JSON.stringify([e.scope, e.nodeId]);
    if (e.type === "node.started") {
      once("start", place, e.attempt);
      if (e.execId !== undefined) once("exec", e.execId);
      running.add(place);
    }
    if (e.type === "node.completed" || e.type === "node.failed") {
      if (!running.delete(place)) faults.push(`ended, not running: ${place}`);
    }
    if (e.type === "actor.finished") once("actor", e.actorId);
    if (e.type === "edge.traversed") once("edge", e.scope, e.data.edgeId);
    if (e.type === "join.resolved") once("join", place);
    // The Gate itself is claimed when it opens.
    if (e.type === "gate.opened" && running.size > 1) faults.push("a Gate over parts under way");
  }
  if (!/^run\.(completed|failed)$/.test(log.at(-1)!.type)) faults.push(`left ${log.at(-1)!.type}`);
  if (running.size > 0) faults.push(`left under way: ${[...running].join()}`);
  return faults;
};

/** The most main-line branches or items one par or map instance has open. */
const crowded = (open: ReadonlyArray<Held>): number => {
  const members = new Map<string, Set<string>>();
  for (const { scope } of open) {
    const from = scope.findLastIndex((s) => s.kind === "par" && s.shadow === true) + 1;
    scope.forEach((s, i) => {
      if (i < from || s.kind === "loop") return;
      const instance = JSON.stringify([scope.slice(0, i), s.node]);
      const member = s.kind === "par" ? s.branch : s.key;
      members.set(instance, (members.get(instance) ?? new Set()).add(member));
    });
  }
  return Math.max(0, ...[...members.values()].map((m) => m.size));
};

/** Drives the history with the script's answers, in the order `pick` says. */
const driven = (h: History, pick: (n: number) => number, limit?: number, crashAt?: number) =>
  withStore(
    Effect.gen(function* () {
      const graph = yield* Effect.orDie(
        compileGraph(whole(h, limit === undefined ? {} : { limit })),
      );
      yield* startFor(graph, { cast: HISTORY_CAST });
      // The script answers by place, so one check may pass and fail on one tree; a cached pass
      // would hide the second answer (B12), so the cache keeps nothing here.
      const sql = yield* WriteSql;
      yield* Effect.orDie(
        sql.unsafe(`CREATE TRIGGER forget AFTER INSERT ON proof_cache
          BEGIN DELETE FROM proof_cache; END`),
      );
      const script = scriptOf(h);
      const writes = (id: string) => {
        const node = graph.nodes[id]!;
        return node.kind === "ai" && /write/.test(node.workspace);
      };
      const stage = yield* makeStage({
        keys: script.keys,
        tree: ({ nodeId, scope, attempt }, input) =>
          writes(nodeId) ? `${nodeId}${placeOf(scope)}#${attempt}<${input}` : input,
      });
      /** The part's next step: an AI submits first and ends after, as two steps. */
      const next = (held: Held) => {
        const port = script.answer(held.nodeId, held.scope, held.attempt);
        if (port === "crash") stage.tell(held.name, { t: "fail", failure: "crash" });
        else if (held.execId === undefined || held.submitted) {
          stage.tell(held.name, { t: "end", port });
        } else stage.tell(held.name, { t: "submit", port });
      };
      let fiber = yield* stage.drive();
      const faults: string[] = [];
      for (let i = 0; fiber.pollUnsafe() === undefined; i += 1) {
        if (i === crashAt) {
          yield* Fiber.interrupt(fiber);
          if (stage.open.size > 0) faults.push("a Box outlived its driver");
          fiber = yield* stage.drive();
          continue;
        }
        const open = [...stage.open.keys()];
        if (open.length === 0) {
          faults.push("stuck");
          yield* Fiber.interrupt(fiber);
          break;
        }
        // A Box is open only as long as the log has its part running or sealing.
        const over = new Set(
          (yield* logOf()).flatMap((e) =>
            e.type === "node.failed" || e.type === "node.completed"
              ? [JSON.stringify([e.scope, e.nodeId, e.execId])]
              : [],
          ),
        );
        for (const { name, scope, nodeId, execId } of open) {
          if (execId !== undefined && over.has(JSON.stringify([scope, nodeId, execId]))) {
            faults.push(`the Box of ${name} outlived its attempt`);
          }
        }
        if (limit !== undefined && crowded(open) > limit) faults.push("over maxConcurrent");
        const first = pick(open.length);
        next(open[first]!);
        // Now and then another part goes on before the driver has seen the first.
        if (open.length > 1 && pick(3) === 0) next(open[(first + 1) % open.length]!);
        yield* settle;
      }
      const log = yield* logOf();
      const heads = log.flatMap((e) => {
        const node = e.type === "exec.sealed" ? graph.nodes[e.nodeId!] : undefined;
        return node?.kind === "ai" && node.workspace === "write_exclusive"
          ? [(e.data as { treeSha: string }).treeSha]
          : [];
      });
      return {
        end: {
          status: log.at(-1)!.type === "run.completed" ? "completed" : "failed",
          shipped: log.flatMap((e) => (e.type === "ship.completed" ? [e.data.port] : [])),
          head: heads.at(-1) ?? "base",
        },
        faults: [
          ...faults,
          ...stage.faults,
          ...(stage.open.size > 0 ? ["a Box outlived the run"] : []),
          ...faultsOf(log),
        ],
      };
    }),
  );

oracleProperty({
  id: "driven-runs-end-as-the-model",
  law: {
    statement:
      "For every manuscript doctor accepts, the driver over a real store, with its parts submitting and ending in any order, ends the run with the status, ship results and main-line tree of the model running the head move alone; no attempt, execId, edge, join or actor's end is written twice, no part ends without running, no Gate opens over a part under way or an open Box, no par or map runs more branches or items than its maxConcurrent, no AI's Box outlives its attempt, and nothing is left under way, in the log or as a Box. Cut off once and driven again, all but the way it ends still holds.",
    authority:
      "docs/design/m4-parallel.md §1 (1b-2), §2-§5; docs/design/m2-w0c-engine.md §3-8 E11, E15, E17, §4-1",
    limits:
      "Manuscripts of depth 3, one free order, one with maxConcurrent 2 and one cut each; no quota wait (concurrent-drive.test.ts) and no proof cache; the cut is an interrupt, so the store's process survives it.",
  },
  histories: {
    arbitrary: historyArb,
    runs: 15,
    fixedSeeds: [20261222],
  },
  model: () => [],
  driver: async (h, observe) => {
    const plan = await planFor(whole(h));
    if (plan === undefined) return observe("differences", []);
    const { status, shipped, head } = modelRun(plan, scriptOf(h));
    const alone = JSON.stringify({ status, shipped, head });
    const differences: unknown[] = [];
    for (const salt of [0, 1]) {
      const run = await driven(h, picker(h, salt), salt === 0 ? undefined : 2);
      differences.push(...run.faults);
      if (JSON.stringify(run.end) !== alone) differences.push([alone, run.end]);
    }
    differences.push(...(await driven(h, picker(h, 2), undefined, h.picks[2]! % 12)).faults);
    observe("differences", differences);
  },
  check: (_h, trace, expected) =>
    differs("differences", "driven", valueAt(trace, "differences"), expected) ?? pass,
  owns: ["src/engine/drive.ts#drive"],
});
