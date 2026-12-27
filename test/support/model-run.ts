import { decide, type Decision } from "../../src/engine/decide.ts";
import type { Plan } from "../../src/engine/plan.ts";
import { type EngineState, foldEngine, initialEngineState } from "../../src/engine/trail.ts";
import { treeFor } from "../../src/engine/tree.ts";
import { nodeKey } from "../../src/reducer/reduce-run.ts";
import type { DurableEvent, Seg } from "../../src/schema/types.ts";
import type { Draft } from "./hand-log.ts";

/*
 * A run without a store: decide's moves carried out on the folded log alone, starting and
 * finishing parts in any order the caller picks (docs/design/m2-w0c-engine.md §3-8 E15).
 * Parts answer from a script keyed by node, scope and attempt, never by time. It writes the
 * events the driver writes, less the ones decide does not read. An AI ends in two steps, as
 * its broker and its driver write them: its submission, then its seal.
 */

export const inShadow = (scope: ReadonlyArray<Seg>): boolean =>
  scope.some((s) => s.kind === "par" && s.shadow === true);

/** Where a node ran, by loops and map items only: node ids are unique, so pars add nothing. */
export const placeOf = (scope: ReadonlyArray<Seg>): string =>
  JSON.stringify(
    scope.flatMap((s) =>
      s.kind === "par"
        ? []
        : s.kind === "map"
          ? [[s.node, s.key]]
          : [[s.node, s.iteration, s.humanRound]],
    ),
  );

export interface Script {
  /** The port a tool or an AI ends on, or `crash`, or `missed`: the run goes on without it. */
  readonly answer: (nodeId: string, scope: ReadonlyArray<Seg>, attempt: number) => string;
  readonly keys: ReadonlyArray<string>;
  /** The quota settings of the run: without them no part is missed. */
  readonly quota?: object;
}

export interface ModelRun {
  readonly status: string;
  readonly shipped: ReadonlyArray<string>;
  readonly head: string;
  readonly events: ReadonlyArray<DurableEvent>;
  /** The tree each main-line tool and AI was given, by node, place and attempt. */
  readonly inputs: ReadonlyMap<string, string>;
  /** Breaches of what every run owes, whatever its order (E12, one ship an approval, E16 (1), E17, no loose ends). */
  readonly faults: ReadonlyArray<string>;
}

const POLICY = "p";

/**
 * Runs `plan` to its end. `pick(n)` chooses among n open choices: the moves decide offers,
 * then the parts under way to finish. Without `pick`, only the head move runs, to its end.
 * At the `crashAt`-th choice the process dies with every part under way, and the next one
 * goes on from the log: it fails an AI that had not submitted (lease_lost), and takes up
 * the seals and checks again (§4-4).
 */
export const modelRun = (
  plan: Plan,
  script: Script,
  pick?: (n: number) => number,
  crashAt?: number,
): ModelRun => {
  let state: EngineState = initialEngineState("r");
  const events: DurableEvent[] = [];
  const faults: string[] = [];
  /** The steps left of each part under way. */
  const running = new Map<string, ReadonlyArray<() => ReadonlyArray<Draft>>>();
  /** The parts a crash cut off, not taken up again yet. */
  const lost = new Map<string, ReadonlyArray<() => ReadonlyArray<Draft>>>();
  const shipped: string[] = [];
  const inputs = new Map<string, string>();
  let head = plan.env.baseTreeSha;
  let approved: string | undefined;
  let outOnApproval = 0;
  const proven = new Set<string>();

  const keyOf = (scope: ReadonlyArray<Seg>, nodeId: string) => JSON.stringify([scope, nodeId]);
  const write = (drafts: ReadonlyArray<Draft>) => {
    for (const d of drafts) {
      if (d.type === "node.failed" && (d.data as { failure: string }).failure === "cancelled") {
        const key = keyOf(d.scope, d.nodeId!);
        // The store refuses a failure of a part that is not running, or whose work is sealed.
        const status = state.run.nodes[nodeKey(d.scope, d.nodeId!)]?.status;
        if (status !== "running") faults.push(`cancelled while ${status}: ${key}`);
        running.delete(key);
        lost.delete(key);
      }
      const seq = events.length + 1;
      const event = { v: 1, runId: "r", seq, gseq: seq, id: `e${seq}`, ts: 0, data: {}, ...d };
      events.push(event as unknown as DurableEvent);
      state = foldEngine(state, event as unknown as DurableEvent);
    }
  };

  const begin = (d: Exclude<Decision, { readonly _tag: "Emit" | "Resume" | "Await" }>) => {
    if (d._tag === "ExpandMap") {
      const { scope, mapId } = d;
      write([{ type: "map.expanded", scope, nodeId: mapId, data: { keys: script.keys } }]);
      return;
    }
    const { scope, nodeId } = d.at;
    const node = plan.ir.nodes[nodeId]!;
    const attempt = "attempt" in d ? d.attempt : 1;
    const ids = d._tag === "StartAi" ? { execId: d.execId, attempt } : { attempt };
    const at = { scope, nodeId, ...ids };
    write([
      { type: "node.queued", ...at },
      { type: "node.started", ...at },
    ]);
    const key = keyOf(scope, nodeId);
    if (running.has(key) || lost.has(key)) faults.push(`started twice at once: ${key}`);
    if (d._tag === "OpenGate") {
      // D7: a Gate opens once nothing is under way.
      if (running.size + lost.size > 0) faults.push("a Gate opened over parts under way");
      const gateId = `g${events.length}`;
      const { options, sourceTreeSha } = d;
      write([{ type: "gate.opened", ...at, data: { gateId, options, sourceTreeSha } }]);
      const waiting = decide(plan, state);
      if (waiting.length !== 1 || waiting[0]!._tag !== "Await") faults.push("moved under a Gate");
      if (sourceTreeSha !== head) faults.push(`Gate shows ${sourceTreeSha}, not ${head}`);
      approved = sourceTreeSha;
      outOnApproval = 0;
      const attestation = {
        kind: "human_approval",
        gateId,
        port: "approve",
        sourceTreeSha,
        policyDigest: POLICY,
      };
      write([{ type: "gate.resolved", ...at, data: { gateId, port: "approve", attestation } }]);
      return;
    }
    if (d._tag === "Ship") {
      const required = node.kind === "ship" ? node.requiredChecks : [];
      const owed = approved === head && required.every((c) => proven.has(`${c}@${head}`));
      if ((d.verdict === "ready") !== owed) faults.push(`ship ${d.verdict}, owed ${owed}`);
      if (d.treeSha !== head) faults.push(`ship of ${d.treeSha}, not ${head}`);
      const port = d.verdict === "ready" ? "shipped" : "blocked";
      shipped.push(port);
      if (port === "shipped") outOnApproval += 1;
      if (outOnApproval > 1) faults.push("shipped twice on one approval");
      write([
        { type: "ship.completed", ...at, data: { port } },
        { type: "node.completed", ...at, data: { port } },
      ]);
      return;
    }
    const input = d._tag === "StartAi" ? d.inputTreeSha : d.treeSha;
    if (!inShadow(scope)) inputs.set(`${nodeId}${placeOf(scope)}#${attempt}`, input);
    const port = script.answer(nodeId, scope, attempt);
    if (port === "crash") {
      running.set(key, [() => [{ type: "node.failed", ...at, data: { failure: "crash" } }]]);
      return;
    }
    if (port === "missed") {
      const data = { failure: "quota_exhausted", quota: { missed: true } };
      running.set(key, [() => [{ type: "node.failed", ...at, data }]]);
      return;
    }
    if (node.kind === "ai") {
      const writes = node.workspace === "write_exclusive" || node.workspace === "isolated_write";
      const treeSha = writes ? `${nodeId}${placeOf(scope)}#${attempt}<${input}` : input;
      running.set(key, [
        () => [{ type: "exec.sealing", ...at, data: { port, output: {} } }],
        () => {
          if (node.workspace === "write_exclusive") head = treeSha;
          return [
            { type: "exec.sealed", ...at, data: { treeSha } },
            { type: "node.completed", ...at, data: { port } },
          ];
        },
      ]);
      return;
    }
    if (node.kind !== "tool") return;
    const { checkId, checkSpecDigest, covers } = node;
    const proof = port === "pass" && !inShadow(scope);
    const attestation = {
      kind: "machine_proof",
      checkId,
      checkSpecDigest,
      toolchainDigest: plan.env.toolchainDigest,
      depsDigest: plan.env.depsDigest,
      treeSha: input,
      treeKind: "source",
      status: "pass",
      covers,
    };
    running.set(key, [
      () => {
        if (proof) proven.add(`${checkId}@${input}`);
        return [
          { type: "check.finished", ...at, data: { checkId, status: port, covers } },
          ...(proof ? [{ type: "proof.issued" as const, scope: [], data: { attestation } }] : []),
          { type: "node.completed", ...at, data: { port } },
        ];
      },
    ]);
  };

  const finish = (key: string) => {
    const [end, ...rest] = running.get(key)!;
    running.delete(key);
    write(end!());
    if (rest.length > 0) running.set(key, rest);
  };

  /** Takes up a part the crash cut off, as the driver's Resume does. */
  const takeUp = (d: Extract<Decision, { readonly _tag: "Resume" }>) => {
    const key = keyOf(d.at.scope, d.at.nodeId);
    if (d.phase === "aiRunning") {
      write([{ type: "node.failed", ...d.at, execId: d.execId!, data: { failure: "lease_lost" } }]);
    } else running.set(key, lost.get(key)!);
    lost.delete(key);
  };

  write([
    { type: "run.created", scope: [], data: { graph: {}, quota: script.quota } },
    { type: "run.started", scope: [], data: {} },
  ]);
  for (let guard = 0; state.run.status === "running"; guard += 1) {
    if (guard > 5000) throw new Error("the model run did not end");
    if (guard === crashAt) {
      for (const [key, steps] of running) lost.set(key, steps);
      running.clear();
    }
    const open = decide(plan, state).filter(
      (d) =>
        d._tag !== "Await" && (d._tag !== "Resume" || lost.has(keyOf(d.at.scope, d.at.nodeId))),
    );
    const keys = [...running.keys()];
    if (open.length + keys.length === 0) {
      faults.push("stuck");
      break;
    }
    const i = pick === undefined ? 0 : pick(open.length + keys.length);
    const d = open[i];
    if (d === undefined) finish(keys[i - open.length]!);
    else if (d._tag === "Emit") write(d.drafts as ReadonlyArray<Draft>);
    else if (d._tag === "Resume") takeUp(d);
    else if (d._tag !== "Await") begin(d);
    if (pick === undefined) for (const key of running.keys()) finish(key);
  }
  if (running.size + lost.size > 0) faults.push("the run ended with parts under way");
  const seen = new Set<string>();
  for (const e of events) {
    const once =
      e.type === "node.started"
        ? ["start", e.scope, e.nodeId, e.attempt]
        : e.type === "edge.traversed"
          ? ["edge", e.scope, e.data.edgeId]
          : undefined;
    const ids = [once, e.type === "node.started" && e.execId ? ["exec", e.execId] : undefined];
    for (const id of ids) {
      if (id === undefined) continue;
      const key = JSON.stringify(id);
      if (seen.has(key)) faults.push(`twice: ${key}`);
      seen.add(key);
    }
  }
  return {
    status: state.run.status,
    shipped,
    head: treeFor(plan, state, [], "main"),
    events,
    inputs,
    faults,
  };
};
