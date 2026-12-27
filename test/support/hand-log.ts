import { Effect } from "effect";
import { decide } from "../../src/engine/decide.ts";
import { planOf } from "../../src/engine/plan.ts";
import { foldEvents } from "../../src/engine/trail.ts";
import { compileGraph } from "../../src/ir/dsl.ts";
import type { Flow, StepDef } from "../../src/ir/types.ts";
import type { DurableEvent, Seg } from "../../src/schema/types.ts";

/*
 * Hand-built logs for decide: shapes the legacy logs never contain (reviews of stage 3,
 * Codex audit of 2026-12-20). A log starts with run.created and run.started.
 */

export const ENV = { baseTreeSha: "base", toolchainDigest: "t", depsDigest: "d" } as const;

/** A tool with every port a check may end on, so a history can pick any of them. */
export const tool = (id: string, checkId = `chk-${id}`): StepDef => ({
  kind: "tool",
  id,
  checkId,
  command: ["check", checkId],
  label: id,
  station: "lab_fast",
  exitCodePortMap: { "0": "pass", "1": "fail", "2": "reject", "3": "inconclusive" },
  covers: ["lint"],
  timeoutMs: 1000,
});

export type Draft = Pick<DurableEvent, "type" | "scope"> &
  Partial<Pick<DurableEvent, "nodeId" | "execId">> & {
    readonly data?: unknown;
  };

export const log = (drafts: ReadonlyArray<Draft>): ReadonlyArray<DurableEvent> =>
  [
    { type: "run.created", scope: [], data: { graph: {} } },
    { type: "run.started", scope: [], data: {} },
    ...drafts,
  ].map(
    (d, i) =>
      ({
        v: 1,
        runId: "r",
        seq: i + 1,
        gseq: i + 1,
        id: `e${i + 1}`,
        ts: 0,
        data: {},
        ...d,
      }) as DurableEvent,
  );

/** A node that ran to `port` at `scope`. */
export const ran = (
  nodeId: string,
  scope: ReadonlyArray<Seg>,
  port: string,
): ReadonlyArray<Draft> => [
  { type: "node.queued", scope, nodeId },
  { type: "node.started", scope, nodeId },
  { type: "node.completed", scope, nodeId, data: { port } },
];

/** A node whose execution failed with `crash`. */
export const crashed = (nodeId: string, scope: ReadonlyArray<Seg>): ReadonlyArray<Draft> => [
  { type: "node.queued", scope, nodeId },
  { type: "node.started", scope, nodeId },
  { type: "node.failed", scope, nodeId, data: { failure: "crash" } },
];

/** decide's moves for `flow` after the hand-built `drafts`. */
export const movesOf = async (flow: Flow, drafts: ReadonlyArray<Draft>) => {
  const ir = await Effect.runPromise(compileGraph(flow));
  const plan = planOf(ir, "p", ENV)!;
  return { ir, moves: decide(plan, foldEvents("r", log(drafts))) };
};
