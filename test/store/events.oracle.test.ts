import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import { Effect, Option, PubSub, Result } from "effect";
import { TestClock } from "effect/testing";
import { formatUlid } from "../../src/schema/event.ts";
import type { DurableEvent, EventDraft, Seg } from "../../src/schema/types.ts";
import { recompute } from "../reducer/model.ts";
import { withStore } from "../support/harness.ts";
import { CREATED_DATA, created } from "../support/created.ts";

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

const L1: ReadonlyArray<Seg> = [{ kind: "loop", node: "L", iteration: 1, humanRound: 0 }];
const L2: ReadonlyArray<Seg> = [{ kind: "loop", node: "L", iteration: 2, humanRound: 1 }];
const M1: ReadonlyArray<Seg> = [{ kind: "loop", node: "M", iteration: 1, humanRound: 0 }];

type Name =
  | "created"
  | "started"
  | "open1"
  | "open2"
  | "resolve1"
  | "approve1"
  | "approveSelectedOk"
  | "completed"
  | "failed"
  | "cancelled"
  | "queued"
  | "queuedL1"
  | "nonCanonPar"
  | "loopL2"
  | "loopL1"
  | "nodeStarted"
  | "sealing"
  | "sealed"
  | "nodeCompleted"
  | "nodeFailed"
  | "proof"
  | "incompleteProof"
  | "badProof"
  | "badGateAttestKind"
  | "badGateAttestId"
  | "badGateAttestPort"
  | "badGateAttestSelected"
  | "badGateAttestMissingSelected"
  | "badGateAttestExtraSelected"
  | "reservedV"
  | "reservedRunId"
  | "reservedSeq"
  | "reservedGseq"
  | "reservedId"
  | "reservedTs"
  | "allOpt"
  | "invalid";

const DRAFTS: Readonly<Record<Name, EventDraft>> = {
  created: created(),
  started: { type: "run.started", scope: [], data: {} },
  open1: { type: "gate.opened", scope: [], nodeId: "review", data: { gateId: "g1" } },
  open2: { type: "gate.opened", scope: [], data: { gateId: "g2" } },
  resolve1: { type: "gate.resolved", scope: [], data: { gateId: "g1", port: "pushback" } },
  approve1: {
    type: "gate.resolved",
    scope: [],
    data: {
      gateId: "g1",
      port: "approve",
      attestation: { kind: "human_approval", gateId: "g1", port: "approve", policyDigest: "p" },
    },
  },
  approveSelectedOk: {
    type: "gate.resolved",
    scope: [],
    data: {
      gateId: "g1",
      port: "approve",
      selectedKey: "A",
      attestation: {
        kind: "human_approval",
        gateId: "g1",
        port: "approve",
        selectedKey: "A",
        policyDigest: "p",
      },
    },
  },
  completed: { type: "run.completed", scope: [], data: {} },
  failed: { type: "run.failed", scope: [], data: { failure: "crash" } },
  cancelled: { type: "run.cancelled", scope: [], data: {} },
  queued: { type: "node.queued", scope: [], nodeId: "impl", attempt: 1, data: {} },
  queuedL1: {
    type: "node.queued",
    scope: L1,
    nodeId: "impl",
    execId: "e-l1",
    attempt: 1,
    data: {},
  },
  nonCanonPar: {
    type: "node.queued",
    scope: [{ shadow: undefined, branch: "a", node: "P", kind: "par" } as unknown as Seg],
    nodeId: "impl",
    data: {},
  },
  loopL2: { type: "loop.iteration.started", scope: L2, data: {} },
  loopL1: { type: "loop.iteration.started", scope: L1, data: {} },
  nodeStarted: { type: "node.started", scope: [], nodeId: "impl", data: {} },
  sealing: { type: "exec.sealing", scope: [], nodeId: "impl", data: { port: "pass", output: {} } },
  sealed: { type: "exec.sealed", scope: [], nodeId: "impl", data: {} },
  nodeCompleted: { type: "node.completed", scope: [], nodeId: "impl", data: { port: "pass" } },
  nodeFailed: { type: "node.failed", scope: [], nodeId: "impl", data: { failure: "crash" } },
  proof: {
    type: "proof.issued",
    scope: [],
    data: {
      attestation: {
        kind: "machine_proof",
        checkId: "lint",
        checkSpecDigest: "s",
        toolchainDigest: "t",
        depsDigest: "d",
        treeSha: "tree",
        treeKind: "source",
        status: "pass",
        covers: ["lint"],
      },
    },
  },
  incompleteProof: {
    type: "proof.issued",
    scope: [],
    data: { attestation: { kind: "machine_proof" } as never },
  },
  badProof: {
    type: "proof.issued",
    scope: [],
    data: {
      attestation: { kind: "human_approval", gateId: "g1", port: "approve", policyDigest: "p" },
    },
  },
  badGateAttestKind: {
    type: "gate.resolved",
    scope: [],
    data: {
      gateId: "g1",
      port: "approve",
      attestation: {
        kind: "machine_proof",
        checkId: "lint",
        checkSpecDigest: "s",
        toolchainDigest: "t",
        depsDigest: "d",
        treeSha: "tree",
        treeKind: "source",
        status: "pass",
        covers: ["lint"],
      },
    },
  },
  badGateAttestId: {
    type: "gate.resolved",
    scope: [],
    data: {
      gateId: "g1",
      port: "approve",
      attestation: { kind: "human_approval", gateId: "g2", port: "approve", policyDigest: "p" },
    },
  },
  badGateAttestPort: {
    type: "gate.resolved",
    scope: [],
    data: {
      gateId: "g1",
      port: "approve",
      attestation: { kind: "human_approval", gateId: "g1", port: "pushback", policyDigest: "p" },
    },
  },
  badGateAttestSelected: {
    type: "gate.resolved",
    scope: [],
    data: {
      gateId: "g1",
      port: "approve",
      selectedKey: "A",
      attestation: {
        kind: "human_approval",
        gateId: "g1",
        port: "approve",
        selectedKey: "B",
        policyDigest: "p",
      },
    },
  },
  badGateAttestMissingSelected: {
    type: "gate.resolved",
    scope: [],
    data: {
      gateId: "g1",
      port: "approve",
      selectedKey: "A",
      attestation: { kind: "human_approval", gateId: "g1", port: "approve", policyDigest: "p" },
    },
  },
  badGateAttestExtraSelected: {
    type: "gate.resolved",
    scope: [],
    data: {
      gateId: "g1",
      port: "approve",
      attestation: {
        kind: "human_approval",
        gateId: "g1",
        port: "approve",
        selectedKey: "A",
        policyDigest: "p",
      },
    },
  },
  reservedV: { type: "node.queued", scope: [], v: 9, data: {} } as unknown as EventDraft,
  reservedRunId: { type: "node.queued", scope: [], runId: "x", data: {} } as unknown as EventDraft,
  reservedSeq: { type: "node.queued", scope: [], seq: 99, data: {} } as unknown as EventDraft,
  reservedGseq: { type: "node.queued", scope: [], gseq: 99, data: {} } as unknown as EventDraft,
  reservedId: { type: "node.queued", scope: [], id: "x", data: {} } as unknown as EventDraft,
  reservedTs: { type: "node.queued", scope: [], ts: 99, data: {} } as unknown as EventDraft,
  allOpt: {
    type: "actor.spawned",
    scope: [],
    nodeId: "impl",
    execId: "e1",
    attempt: 1,
    actorId: "a1",
    parentActorId: "p0",
    causedBy: 1,
    data: { role: "@impl", harness: "claude" },
  },
  invalid: { type: "node.queued", scope: [], attempt: 0, data: {} },
};

interface Batch {
  readonly run: "r1" | "r2";
  readonly names: ReadonlyArray<Name>;
}

const b = (run: "r1" | "r2", ...names: ReadonlyArray<Name>): Batch => ({ run, names });

/** Each history is a list of append batches; batches may be rejected as a whole. */
const histories: ReadonlyArray<ReadonlyArray<Batch>> = [
  [b("r1", "created", "started", "queued", "allOpt", "completed")],
  [b("r1", "created"), b("r1", "started"), b("r2", "created", "started"), b("r1", "queued")],
  [b("r1", "queued")],
  [b("r1", "created", "queued")],
  [b("r1", "created", "loopL2")],
  [b("r1", "created", "nodeStarted")],
  [b("r1", "created", "sealing")],
  [b("r1", "created", "sealed")],
  [b("r1", "created", "nodeCompleted")],
  [b("r1", "created", "nodeFailed")],
  [b("r1", "created", "started", "open1"), b("r1", "loopL2")],
  [b("r1", "created", "started", "open1"), b("r1", "queued")],
  [b("r1", "created", "started", "loopL2"), b("r1", "queuedL1")],
  [b("r1", "created", "started", "loopL2"), b("r1", "loopL1")],
  [b("r1", "created", "started", "reservedV")],
  [b("r1", "created", "started", "reservedRunId")],
  [b("r1", "created", "started", "reservedSeq")],
  [b("r1", "created", "started", "reservedGseq")],
  [b("r1", "created", "started", "reservedId")],
  [b("r1", "created", "started", "reservedTs")],
  [b("r1", "created", "started", "badProof")],
  [b("r1", "created", "started", "incompleteProof")],
  [b("r1", "created", "started", "open1"), b("r1", "badGateAttestKind")],
  [b("r1", "created", "started", "open1"), b("r1", "badGateAttestId")],
  [b("r1", "created", "started", "open1"), b("r1", "badGateAttestPort")],
  [b("r1", "created", "started", "open1"), b("r1", "badGateAttestSelected")],
  [b("r1", "created", "started", "open1"), b("r1", "badGateAttestMissingSelected")],
  [b("r1", "created", "started", "open1"), b("r1", "badGateAttestExtraSelected")],
  [b("r1", "created", "started", "open1", "approveSelectedOk", "nonCanonPar")],
  [b("r1", "created"), b("r1", "created")],
  [b("r1", "created", "created")],
  [b("r1"), b("r1", "created"), b("r1")],
  [b("r1", "created", "completed"), b("r1", "started")],
  [b("r1", "created", "started"), b("r1", "queued", "invalid"), b("r1", "queued")],
  [b("r1", "created", "started", "open1"), b("r1", "open2"), b("r1", "resolve1", "open2")],
  [b("r1", "created", "started", "open1", "approve1", "proof"), b("r2", "created", "proof")],
  [b("r1", "created", "started", "failed"), b("r1", "cancelled")],
  [b("r1", "created", "cancelled"), b("r2", "created", "started", "open1", "cancelled")],
  [b("r2", "created", "started"), b("r1", "created", "started", "proof", "completed")],
];

const REQUIRES_RUNNING = new Set<string>([
  "loop.iteration.started",
  "node.queued",
  "node.started",
  "exec.sealing",
  "exec.sealed",
  "node.completed",
  "node.failed",
]);

/** The Run lifecycle (docs/technical-decisions.md, RunMachine): which event each status accepts. */
const lifecycle = (status: string, gate: string | null, draft: EventDraft) => {
  if (REQUIRES_RUNNING.has(draft.type) && status !== "running") return undefined;
  const next: Record<string, Record<string, string>> = {
    created: { "run.started": "running", "run.cancelled": "cancelled" },
    running: {
      "gate.opened": "waiting_gate",
      "run.completed": "completed",
      "run.failed": "failed",
      "run.cancelled": "cancelled",
    },
    waiting_gate: { "gate.resolved": "running", "run.cancelled": "cancelled" },
  };
  const target = next[status]?.[draft.type];
  if (draft.type === "gate.resolved" && draft.data.gateId !== gate) return undefined;
  const drives = [
    "run.started",
    "run.completed",
    "run.failed",
    "run.cancelled",
    "gate.opened",
    "gate.resolved",
  ];
  if (!drives.includes(draft.type)) return { status, gate };
  if (target === undefined) return undefined;
  return { status: target, gate: draft.type === "gate.opened" ? draft.data.gateId : null };
};

interface ModelRun {
  readonly log: ReadonlyArray<DurableEvent>;
  readonly status: string;
  readonly gate: string | null;
  readonly loops: Readonly<Record<string, number>>;
}

const RUN_EVENT_NAMES: Readonly<Record<string, string>> = {
  "run.started": "Start",
  "run.completed": "Complete",
  "run.failed": "Fail",
  "run.cancelled": "Cancel",
  "gate.opened": "GateOpened",
  "gate.resolved": "GateResolved",
};

const RESERVED = ["v", "runId", "seq", "gseq", "id", "ts"];

const canonSeg = (seg: Seg): Seg => {
  switch (seg.kind) {
    case "loop":
      return {
        kind: "loop",
        node: seg.node,
        iteration: seg.iteration,
        humanRound: seg.humanRound,
      };
    case "map":
      return { kind: "map", node: seg.node, key: seg.key };
    case "par":
      return seg.shadow === undefined
        ? { kind: "par", node: seg.node, branch: seg.branch }
        : { kind: "par", node: seg.node, branch: seg.branch, shadow: seg.shadow };
  }
};

const canon = (scope: ReadonlyArray<Seg>) => scope.map(canonSeg);

const isStaleModel = (loops: Readonly<Record<string, number>>, scope: ReadonlyArray<Seg>) =>
  scope.some((seg, i) => {
    if (seg.kind !== "loop") return false;
    const cur = loops[JSON.stringify([canon(scope.slice(0, i)), seg.node])];
    return cur !== undefined && seg.iteration < cur;
  });

const model = (history: ReadonlyArray<Batch>) => {
  const runs = new Map<string, ModelRun>();
  let gseq = 0;
  const outcomes: Array<unknown> = [];
  const bells: Array<unknown> = [];
  const attestations: Array<unknown> = [];
  for (const batch of history) {
    const staged = new Map(runs);
    const events: Array<DurableEvent> = [];
    const staging: Array<unknown> = [];
    let error: string | undefined;
    let errorRun: string | undefined;
    let errorDetail: Record<string, string> | undefined;
    for (const name of batch.names) {
      const draft = DRAFTS[name];
      const reserved = RESERVED.find((k) => Object.hasOwn(draft, k));
      if (reserved !== undefined) {
        error = "ReservedDraftField";
        errorDetail = { field: reserved };
        break;
      }
      let run = staged.get(batch.run);
      if (draft.type === "run.created") {
        if (run !== undefined) {
          error = "RunExists";
          errorRun = batch.run;
          break;
        }
        run = { log: [], status: "created", gate: null, loops: {} };
      }
      if (run === undefined) {
        error = "UnknownRun";
        errorRun = batch.run;
        break;
      }
      if (name === "invalid" || name === "incompleteProof") {
        error = "SchemaError";
        break;
      }
      if (REQUIRES_RUNNING.has(draft.type) && run.status !== "running") {
        error = "InvalidRunTransition";
        errorDetail = { status: run.status, event: draft.type };
        break;
      }
      if (isStaleModel(run.loops, draft.scope)) {
        error = "StaleScope";
        errorRun = batch.run;
        break;
      }
      if (
        (draft.type === "proof.issued" && draft.data.attestation.kind !== "machine_proof") ||
        (draft.type === "gate.resolved" &&
          draft.data.attestation !== undefined &&
          (draft.data.attestation.kind !== "human_approval" ||
            draft.data.attestation.gateId !== draft.data.gateId ||
            draft.data.attestation.port !== draft.data.port ||
            draft.data.attestation.selectedKey !== draft.data.selectedKey))
      ) {
        error = "InvalidAttestation";
        errorDetail = { type: draft.type };
        break;
      }
      const step = lifecycle(run.status, run.gate, draft);
      if (step === undefined) {
        error = "InvalidRunTransition";
        errorDetail = { status: run.status, event: RUN_EVENT_NAMES[draft.type] ?? draft.type };
        break;
      }
      const seq = run.log.length + 1;
      const evGseq = gseq + events.length + 1;
      const scope = canon(draft.scope);
      const event = {
        ...draft,
        scope,
        v: 1,
        runId: batch.run,
        seq,
        gseq: evGseq,
        id: formatUlid(1234, evGseq),
        ts: 1234,
      } as DurableEvent;
      const attestation =
        draft.type === "gate.resolved" || draft.type === "proof.issued"
          ? draft.data.attestation
          : undefined;
      if (attestation !== undefined) {
        staging.push({
          runId: batch.run,
          seq,
          kind: attestation.kind,
          attestation: { ...attestation, seq },
        });
      }
      const nextLoops = { ...run.loops };
      const last = scope.at(-1);
      if (draft.type === "loop.iteration.started" && last?.kind === "loop") {
        nextLoops[JSON.stringify([scope.slice(0, -1), last.node])] = last.iteration;
      }
      events.push(event);
      staged.set(batch.run, { log: [...run.log, event], ...step, loops: nextLoops });
    }
    if (error !== undefined) {
      outcomes.push({ error, runId: errorRun, ...errorDetail });
      continue;
    }
    outcomes.push({ events });
    for (const [id, run] of staged) runs.set(id, run);
    attestations.push(...staging);
    gseq += events.length;
    const last = events.at(-1);
    if (last !== undefined) bells.push({ runId: batch.run, seq: last.seq, gseq: last.gseq });
  }
  const all = [...runs.values()].flatMap((run) => run.log).toSorted((x, y) => x.gseq - y.gseq);
  const view = (id: string) => {
    const run = runs.get(id);
    return run === undefined
      ? null
      : {
          lastSeq: run.log.length,
          status: run.status,
          state: recompute(id, run.log),
          after0: run.log,
          after1: run.log.slice(1),
          snapshot: { asOfSeq: run.log.length, state: recompute(id, run.log) },
        };
  };
  return {
    outcomes,
    bells,
    attestations,
    runs: { r1: view("r1"), r2: view("r2") },
    feed0: all,
    feed2: all.slice(2),
    rows: all.map((e) => ({ gseq: e.gseq, runId: e.runId, seq: e.seq, id: e.id })),
    ephemeral: [{ runId: "r1", type: "heartbeat", ts: 0, scope: [], data: null }],
  };
};

const drive = async (history: ReadonlyArray<Batch>) => {
  const events = await import("../../src/store/events.ts");
  const sql = await import("../../src/store/sql.ts");
  const run = await import("../../src/engine/run-machine.ts");
  return withStore(
    Effect.gen(function* () {
      const bells = yield* events.Bells;
      const bellSub = yield* PubSub.subscribe(bells.durable);
      const ephemeralSub = yield* PubSub.subscribe(bells.ephemeral);
      yield* TestClock.setTime(1234);
      const outcomes: Array<unknown> = [];
      const rung: Array<unknown> = [];
      for (const batch of history) {
        const result = yield* Effect.result(
          events.append(
            batch.run,
            batch.names.map((name) => DRAFTS[name]),
          ),
        );
        outcomes.push(
          Result.isSuccess(result)
            ? {
                events: result.success.map((e) => {
                  if (
                    Object.values(e).some((v) => v === undefined) ||
                    e.scope.some((seg) => Object.values(seg).some((v) => v === undefined))
                  ) {
                    throw new Error("unexpected undefined field on appended event");
                  }
                  return e;
                }),
              }
            : (() => {
                const failure = result.failure as {
                  _tag: string;
                  runId?: string;
                  field?: string;
                  type?: string;
                  status?: string;
                  event?: string;
                };
                return {
                  error: failure._tag,
                  runId: failure.runId,
                  ...(failure.field === undefined ? {} : { field: failure.field }),
                  ...(failure.type === undefined ? {} : { type: failure.type }),
                  ...(failure.status === undefined ? {} : { status: failure.status }),
                  ...(failure.event === undefined ? {} : { event: failure.event }),
                };
              })(),
        );
        rung.push(...(yield* PubSub.takeUpTo(bellSub, 10)));
      }
      yield* events.publishEphemeral({
        runId: "r1",
        type: "heartbeat",
        ts: 0,
        scope: [],
        data: null,
      });
      const write = yield* sql.WriteSql;
      const view = (id: string) =>
        Effect.gen(function* () {
          const [row] = yield* write<{ lastSeq: number; machine: string; state: string }>`
            SELECT last_seq AS lastSeq, machine_snapshot_json AS machine, reduced_state_json AS state
            FROM runs WHERE run_id = ${id}`;
          if (row === undefined) return null;
          const machine = yield* run.decodeRunSnapshot(JSON.parse(row.machine));
          return {
            lastSeq: row.lastSeq,
            status: run.runStatus(machine),
            state: JSON.parse(row.state),
            after0: yield* events.readRunEvents(id, 0),
            after1: yield* events.readRunEvents(id, 1),
            snapshot: Option.getOrNull(yield* events.readSnapshot(id)),
          };
        });
      const attestations = yield* write<{ runId: string; seq: number; kind: string; json: string }>`
        SELECT run_id AS runId, seq, kind, attestation_json AS json FROM attestations
        ORDER BY run_id, seq`;
      return {
        outcomes,
        bells: rung,
        attestations: attestations.map(({ json, ...row }) => ({
          ...row,
          attestation: JSON.parse(json),
        })),
        runs: { r1: yield* view("r1"), r2: yield* view("r2") },
        feed0: yield* events.readFeed(0),
        feed2: yield* events.readFeed(2),
        rows: yield* write`SELECT gseq, run_id AS runId, seq, id FROM events ORDER BY gseq`,
        ephemeral: yield* PubSub.takeUpTo(ephemeralSub, 10),
      };
    }),
  );
};

oracleProperty({
  id: "event-store-guards",
  law: {
    statement:
      "run.cancelled expires running executions to cancelled, run.completed and run.failed expire them to closed, and loop.iteration.started expires only running executions in earlier iterations of the same loop and parent scope to superseded, causing subsequent seal and rejectSubmission calls to return not_running; gate.resolved also refuses when reduced state shows the gate is not open.",
    authority: "M1 Phase 2 audit B2 & B3",
    limits: "Single run with four scoped executions across two loops.",
  },
  histories: [
    { ending: "loop-then-cancel" as const },
    { ending: "complete" as const },
    { ending: "fail" as const },
    { ending: "divergent-gate" as const },
    { ending: "missing-gate" as const },
    { ending: "sneaky-attestation" as const },
    { ending: "non-canonical-map-loop" as const },
  ],
  label: (plan) => plan.ending,
  model: (plan) => {
    if (plan.ending === "sneaky-attestation") return { attestations: 0, queuedData: {} };
    if (plan.ending === "non-canonical-map-loop") {
      return {
        before: { e_map1: "running" },
        after: { e_map1: "superseded" },
      };
    }
    if (plan.ending === "divergent-gate" || plan.ending === "missing-gate") {
      return { error: "InvalidRunTransition", status: "waiting_gate", event: "GateResolved" };
    }
    if (plan.ending === "loop-then-cancel") {
      return {
        beforeLoop: {
          e_l1: "running",
          e_m1: "running",
          e_l2: "running",
          e_root: "running",
        },
        afterLoop: {
          e_l1: "superseded",
          e_m1: "running",
          e_l2: "running",
          e_root: "running",
          sealL1: { accepted: false, reason: "not_running" },
          rejectL1: { accepted: false, reason: "not_running" },
        },
        afterEnd: {
          e_l1: "superseded",
          e_m1: "cancelled",
          e_l2: "cancelled",
          e_root: "cancelled",
          sealRoot: { accepted: false, reason: "not_running" },
          rejectRoot: { accepted: false, reason: "not_running" },
        },
      };
    }
    return {
      afterEnd: {
        e_l1: "closed",
        e_m1: "closed",
        e_l2: "closed",
        e_root: "closed",
        sealRoot: { accepted: false, reason: "not_running" },
        rejectRoot: { accepted: false, reason: "not_running" },
      },
    };
  },
  driver: async (plan, observe) => {
    try {
      const events = await import("../../src/store/events.ts");
      const executions = await import("../../src/store/executions.ts");
      const { WriteSql } = await import("../../src/store/sql.ts");
      const result = await withStore(
        Effect.gen(function* () {
          if (plan.ending === "sneaky-attestation") {
            yield* events.append("r1", [
              {
                type: "run.created",
                scope: [],
                data: {
                  ...CREATED_DATA,
                  attestation: {
                    kind: "human_approval",
                    gateId: "g1",
                    port: "approve",
                    policyDigest: "p",
                  },
                } as never,
              },
              {
                type: "run.started",
                scope: [],
                data: {
                  attestation: {
                    kind: "human_approval",
                    gateId: "g1",
                    port: "approve",
                    policyDigest: "p",
                  },
                } as never,
              },
              {
                type: "node.queued",
                scope: [],
                nodeId: "n",
                data: {
                  attestation: {
                    kind: "human_approval",
                    gateId: "g1",
                    port: "approve",
                    policyDigest: "p",
                  },
                } as never,
              },
            ]);
            const sql = yield* WriteSql;
            const rows = yield* sql`SELECT seq FROM attestations WHERE run_id = 'r1'`;
            const [queuedRow] = yield* sql<{ json: string }>`
              SELECT envelope_json AS json FROM events WHERE run_id = 'r1' AND seq = 3`;
            return {
              attestations: rows.length,
              queuedData: JSON.parse(queuedRow!.json).data,
            };
          }
          if (plan.ending === "non-canonical-map-loop") {
            yield* events.append("r1", [created(), { type: "run.started", scope: [], data: {} }]);
            const revScope = [
              { key: "k", node: "X", kind: "map" },
              { humanRound: 0, iteration: 1, node: "L", kind: "loop" },
            ] as unknown as ReadonlyArray<Seg>;
            const canonLoop2: ReadonlyArray<Seg> = [
              { kind: "map", node: "X", key: "k" },
              { kind: "loop", node: "L", iteration: 2, humanRound: 1 },
            ];
            yield* executions.openExecution({
              execId: "e_map1",
              runId: "r1",
              nodeId: "impl",
              scope: revScope,
              ports: { pass: { type: "object" } },
              maxSchemaFailures: 1,
              expiresAt: 1000,
            });
            const sql = yield* WriteSql;
            const statuses = () =>
              Effect.map(
                sql<{ id: string; status: string }>`
                  SELECT exec_id AS id, status FROM executions ORDER BY exec_id`,
                (rows) => Object.fromEntries(rows.map((r) => [r.id, r.status])),
              );
            const before = yield* statuses();
            yield* events.append("r1", [
              { type: "loop.iteration.started", scope: canonLoop2, data: {} },
            ]);
            const after = yield* statuses();
            return { before, after };
          }
          yield* events.append("r1", [created(), { type: "run.started", scope: [], data: {} }]);
          if (plan.ending === "divergent-gate" || plan.ending === "missing-gate") {
            yield* events.append("r1", [
              { type: "gate.opened", scope: [], data: { gateId: "g1" } },
            ]);
            const sql = yield* WriteSql;
            const [row] = yield* sql<{ state: string }>`
              SELECT reduced_state_json AS state FROM runs WHERE run_id = 'r1'`;
            const parsed = JSON.parse(row!.state);
            if (plan.ending === "divergent-gate") parsed.gates.g1.status = "superseded";
            else delete parsed.gates.g1;
            yield* sql`UPDATE runs SET reduced_state_json = ${JSON.stringify(parsed)} WHERE run_id = 'r1'`;
            const res = yield* Effect.result(
              events.append("r1", [
                { type: "gate.resolved", scope: [], data: { gateId: "g1", port: "approve" } },
              ]),
            );
            return Result.isFailure(res)
              ? {
                  error: (res.failure as { _tag: string })._tag,
                  status: (res.failure as { status?: string }).status,
                  event: (res.failure as { event?: string }).event,
                }
              : { error: "accepted" };
          }
          const ports = { pass: { type: "object" } };
          for (const [execId, scope] of [
            ["e_l1", L1],
            ["e_m1", M1],
            ["e_l2", L2],
            ["e_root", [] as ReadonlyArray<Seg>],
          ] as const) {
            yield* executions.openExecution({
              execId,
              runId: "r1",
              nodeId: "impl",
              scope,
              ports,
              maxSchemaFailures: 2,
              expiresAt: 1000,
            });
          }
          const sql = yield* WriteSql;
          const statuses = () =>
            Effect.map(
              sql<{ id: string; status: string }>`
                SELECT exec_id AS id, status FROM executions ORDER BY exec_id`,
              (rows) => Object.fromEntries(rows.map((r) => [r.id, r.status])),
            );
          let beforeLoop: unknown;
          let afterLoop: unknown;
          if (plan.ending === "loop-then-cancel") {
            yield* events.append("r1", [
              { type: "node.queued", scope: L2, nodeId: "n", data: {} },
              { type: "loop.iteration.started", scope: [], data: {} },
            ]);
            beforeLoop = yield* statuses();
            yield* events.append("r1", [{ type: "loop.iteration.started", scope: L2, data: {} }]);
            afterLoop = {
              ...(yield* statuses()),
              sealL1: yield* executions.seal("e_l1", "pass", {}),
              rejectL1: yield* executions.rejectSubmission("e_l1", ["bad"]),
            };
            yield* events.append("r1", [{ type: "run.cancelled", scope: [], data: {} }]);
          } else if (plan.ending === "complete") {
            yield* events.append("r1", [{ type: "run.completed", scope: [], data: {} }]);
          } else {
            yield* events.append("r1", [
              { type: "run.failed", scope: [], data: { failure: "crash" } },
            ]);
          }
          const afterEnd = {
            ...(yield* statuses()),
            sealRoot: yield* executions.seal("e_root", "pass", {}),
            rejectRoot: yield* executions.rejectSubmission("e_root", ["bad"]),
          };
          return afterLoop === undefined ? { afterEnd } : { beforeLoop, afterLoop, afterEnd };
        }),
      );
      observe("guards", JSON.parse(JSON.stringify(result)));
    } catch (error) {
      observe("guards", { error: String(error) });
    }
  },
  check: (_plan, trace, expected) =>
    differs("guards", "expiry", valueAt(trace, "guards"), expected) ?? pass,
  owns: ["src/store/events.ts"],
});

oracleProperty({
  id: "event-store",
  law: {
    statement:
      "An append batch commits atomically or not at all: accepted events get the Run's next dense seq (1..N) and the next dense global gseq (1..M), id `<runId>:<seq>`, the clock's ts and the draft's fields; run.created starts a Run and fails RunExists for an existing one, any other event of an unknown Run fails UnknownRun, an envelope that fails the schema or an event the Run lifecycle refuses rolls the whole batch back without consuming a number; the runs row holds the last seq, the Run machine status and the reduced state; attestations are stored with their event's seq; exactly one durable bell (runId, last seq, last gseq) rings per committed non-empty batch; reads page by seq per Run and by gseq across Runs; ephemeral events reach live subscribers only.",
    authority: "M1 Phase 2 brief §1-2 and docs/architecture-blueprint.md invariants 3 and 7",
    limits: "Two Runs, batches of at most six drafts, one page (under 256 events).",
  },
  histories: { enumerated: histories, states: ["rejected"] },
  label: (history) => history.map((batch) => `${batch.run}[${batch.names.join(",")}]`).join(" "),
  reached: (history) =>
    model(history).outcomes.some((o) => (o as { error?: string }).error !== undefined)
      ? ["rejected"]
      : [],
  model,
  driver: async (history, observe) => {
    try {
      observe("store", JSON.parse(JSON.stringify(await drive(history))));
    } catch (error) {
      observe("store", { error: String(error) });
    }
  },
  check: (_history, trace, expected) =>
    differs("store", "append", valueAt(trace, "store"), JSON.parse(JSON.stringify(expected))) ??
    pass,
  owns: ["src/store/events.ts"],
});
