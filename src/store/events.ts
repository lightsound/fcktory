import { Clock, Context, Data, Effect, Layer, Option, PubSub, Schema } from "effect";
import type { SqlClient } from "effect/sql";
import {
  decodeRunSnapshot,
  encodeRunSnapshot,
  initialRun,
  InvalidRunTransition,
  isTerminal,
  RunEvents,
  runStatus,
  transitionRun,
  type RunEvent,
  type RunSnapshot,
} from "../engine/run-machine.ts";
import { lineOf } from "../engine/missing.ts";
import {
  canonicalScope,
  initialRunState,
  isStaleScope,
  isSupersededByLoop,
  nodeKey,
  reduceRun,
} from "../reducer/reduce-run.ts";
import type { NodeStatus, RunState } from "../reducer/types.ts";
import { replayRefusal } from "../schema/replay.ts";
import { DurableEventData, EventEnvelope, formatUlid } from "../schema/event.ts";
import type {
  DurableEvent,
  DurableEventType,
  EphemeralEvent,
  EventDraft,
  Seg,
} from "../schema/types.ts";
import { checkFence } from "./lease.ts";
import { ReadSql, WriteSql } from "./sql.ts";

/** Rung only after a commit: "something at or below this `seq` / `gseq` is durable". */
export interface Bell {
  readonly runId: string;
  readonly seq: number;
  readonly gseq: number;
}

/** The durable wake-up bell and the lossy (sliding) ephemeral channel. */
export class Bells extends Context.Service<
  Bells,
  {
    readonly durable: PubSub.PubSub<Bell>;
    readonly ephemeral: PubSub.PubSub<EphemeralEvent>;
  }
>()("fcktory/store/Bells") {}

export const bellsLayer = Layer.effect(
  Bells,
  Effect.all({
    durable: PubSub.sliding<Bell>(256),
    ephemeral: PubSub.sliding<EphemeralEvent>(1024),
  }),
);

export class UnknownRun extends Data.TaggedError("UnknownRun")<{ readonly runId: string }> {}

class RunExists extends Data.TaggedError("RunExists")<{ readonly runId: string }> {}

class ReservedDraftField extends Data.TaggedError("ReservedDraftField")<{
  readonly field: string;
}> {}

export class StaleScope extends Data.TaggedError("StaleScope")<{ readonly runId: string }> {}

/** Contract audit B4: the node's attempt is not running (another writer ended it already). */
export class NodeNotRunning extends Data.TaggedError("NodeNotRunning")<{
  readonly runId: string;
  readonly nodeId: string;
}> {}

/** Rule (ii): the broker sealed this node's submission, so no node.failed may discard it. */
export class NodeSealed extends Data.TaggedError("NodeSealed")<{
  readonly runId: string;
  readonly nodeId: string;
}> {}

class InvalidAttestation extends Data.TaggedError("InvalidAttestation")<{
  readonly type: DurableEventType;
}> {}

/** A replay's log takes no answer to a Gate and no end of a ship (m4-council-replay.md §4). */
export class ReplayRefused extends Data.TaggedError("ReplayRefused")<{ readonly runId: string }> {
  override readonly message = replayRefusal(this.runId);
}

const RESERVED_DRAFT_KEYS = ["v", "runId", "seq", "gseq", "id", "ts"] as const;

const DRAFT_FIELDS = [
  "type",
  "scope",
  "nodeId",
  "execId",
  "attempt",
  "actorId",
  "parentActorId",
  "causedBy",
  "data",
] as const;

const REQUIRES_RUNNING = new Set<DurableEventType>([
  "loop.iteration.started",
  "node.queued",
  "node.started",
  "exec.sealing",
  "exec.sealed",
  "node.completed",
  "node.failed",
  "run.held",
]);

const UNDER_WAY: ReadonlySet<NodeStatus> = new Set(["queued", "running", "sealing", "sealed"]);

const sanitizeDraft = (draft: EventDraft) => {
  const reserved = RESERVED_DRAFT_KEYS.find((key) => Object.hasOwn(draft, key));
  if (reserved !== undefined) return Effect.fail(new ReservedDraftField({ field: reserved }));
  const record = draft as unknown as Record<string, unknown>;
  const fields = Object.fromEntries(
    DRAFT_FIELDS.flatMap((key) => (record[key] === undefined ? [] : [[key, record[key]]])),
  );
  return Effect.succeed(fields);
};

/** An event of the append under way, and the run as it was right before it. */
interface Taken {
  readonly event: DurableEvent;
  readonly was: RunState;
}

/**
 * m4-quota-switch.md §5: whether `event` is the end of an attempt that ran on nothing, the
 * record of an AI the run goes on without, right after its beginning in the same append
 * (`before`). It has no execId, while the view still names that of the attempt before it, which
 * must have failed: none that runs, submitted or is done is ended or hidden so (audit 3a-3c).
 */
const endsMissed = (event: DurableEvent, before: ReadonlyArray<Taken>): boolean =>
  event.type === "node.failed" &&
  event.data.quota?.missed === true &&
  event.execId === undefined &&
  (["node.queued", "node.started"] as const).every((type, i) => {
    const begun = before.at(i - 2)?.event;
    return (
      begun?.type === type &&
      begun.execId === undefined &&
      begun.attempt === event.attempt &&
      nodeKey(begun.scope, begun.nodeId!) === nodeKey(event.scope, event.nodeId!)
    );
  }) &&
  before.at(-2)!.was.nodes[nodeKey(event.scope, event.nodeId!)]?.status === "failed";

const validateDraft = (
  run: { machine: RunSnapshot; state: RunState },
  event: DurableEvent,
  before: ReadonlyArray<Taken>,
) => {
  if (
    run.state.replay !== undefined &&
    (event.type === "gate.resolved" || event.type === "ship.completed")
  ) {
    return Effect.fail(new ReplayRefused({ runId: run.state.runId }));
  }
  // A terminal run takes nothing more: its terminal event is its last (review of m2-resume;
  // a late observation or a stale move after a cancel is refused, and the driver folds
  // again). A lifecycle event is refused by RunMachine itself, by its transition's name.
  if (
    (REQUIRES_RUNNING.has(event.type) && runStatus(run.machine) !== "running") ||
    (isTerminal(run.machine) && runEventOf(event) === undefined)
  ) {
    return Effect.fail(
      new InvalidRunTransition({ status: runStatus(run.machine), event: event.type }),
    );
  }
  if (isStaleScope(run.state, event.scope)) {
    return Effect.fail(new StaleScope({ runId: run.state.runId }));
  }
  // m4-quota-switch.md §6: a run stops for want of quota only once nothing of it runs.
  if (event.type === "run.held" && event.data.mode === "suspended") {
    if (Object.values(run.state.nodes).some(({ status }) => UNDER_WAY.has(status))) {
      return Effect.fail(
        new InvalidRunTransition({ status: runStatus(run.machine), event: event.type }),
      );
    }
  }
  // Addendum 2 audit B1: a seal is the sealing attempt's, a completion the attempt's that is
  // sealed (an AI's) or running with no execution (a check, a Gate, a ship). A second seal,
  // or a seal after the attempt was refused or failed, is refused: the log never brings an
  // ended attempt back, whichever driver writes late.
  // Lease audit B3: a submission (exec.sealing) is the running attempt's too.
  if (
    event.type === "exec.sealing" ||
    event.type === "exec.sealed" ||
    event.type === "node.completed"
  ) {
    const view = run.state.nodes[nodeKey(event.scope, event.nodeId!)];
    const ids = { runId: run.state.runId, nodeId: event.nodeId! };
    const ai = typeof view?.execId === "string";
    const owed =
      event.type === "exec.sealing"
        ? "running"
        : event.type === "exec.sealed"
          ? "sealing"
          : ai
            ? "sealed"
            : "running";
    if (view?.status !== owed || (event.execId ?? null) !== view.execId) {
      return Effect.fail(new NodeNotRunning(ids));
    }
  }
  if (event.type === "node.failed") {
    // Every node.failed names its node (the driver's and the broker's alike).
    const view = run.state.nodes[nodeKey(event.scope, event.nodeId!)];
    const ids = { runId: run.state.runId, nodeId: event.nodeId! };
    // §12-2 (REPORT 3a-9): a sealed submission fails only when the part refuses it after
    // looking at the work (a secret in it, a sandbox violation) or finds no work tree to
    // read (lease_lost, drive-cancel); nothing else discards it.
    // A lease_lost must say it is the part's answer to the seal (sealRefused): the restart's
    // lease_lost for an attempt it found running loses to a submission that came in first
    // (contract audit B3). So must an auth_required (3a-5: no token to scan the work with).
    const refusesSeal =
      event.data.failure === "secret_detected" ||
      event.data.failure === "sandbox_violation" ||
      ((event.data.failure === "lease_lost" || event.data.failure === "auth_required") &&
        event.data.sealRefused === true);
    if (view?.status === "sealing" && !refusesSeal) return Effect.fail(new NodeSealed(ids));
    // Contract audit B4: a failure belongs to the attempt that is running now (a claim
    // writes queued and started together). Once one writer ended the attempt (the broker's
    // schema_unmet, a seal), another writer's failure is refused.
    // Round two R2-B2: an AI's attempt has an execId, and its failure must carry it (and
    // the attempt, when given, must be the running one); a tool's or a Gate's has none.
    if (
      !(view?.status === "running" || view?.status === "sealing") ||
      ((event.execId ?? null) !== view.execId && !endsMissed(event, before)) ||
      (event.attempt !== undefined && event.attempt !== view.attempt)
    ) {
      return Effect.fail(new NodeNotRunning(ids));
    }
  }
  if (event.type === "proof.issued" && event.data.attestation.kind !== "machine_proof") {
    return Effect.fail(new InvalidAttestation({ type: event.type }));
  }
  if (event.type === "gate.resolved" && event.data.attestation !== undefined) {
    const att = event.data.attestation;
    if (
      att.kind !== "human_approval" ||
      att.gateId !== event.data.gateId ||
      att.port !== event.data.port ||
      att.selectedKey !== event.data.selectedKey
    ) {
      return Effect.fail(new InvalidAttestation({ type: event.type }));
    }
    const source = run.state.gates[event.data.gateId]?.sourceTreeSha;
    if (source !== undefined && att.sourceTreeSha !== undefined && att.sourceTreeSha !== source) {
      return Effect.fail(
        new InvalidRunTransition({ status: runStatus(run.machine), event: "GateResolved" }),
      );
    }
  }
  return Effect.void;
};

const validateResolvedGate = (
  run: { machine: RunSnapshot; state: RunState },
  event: DurableEvent,
) =>
  event.type === "gate.resolved" && run.state.gates[event.data.gateId]?.status !== "open"
    ? Effect.fail(
        new InvalidRunTransition({ status: runStatus(run.machine), event: "GateResolved" }),
      )
    : Effect.void;

/** The Run lifecycle event a durable event drives, if any. */
const runEventOf = (event: DurableEvent): RunEvent | undefined => {
  switch (event.type) {
    case "run.started":
      return RunEvents.Start();
    case "run.completed":
      return RunEvents.Complete();
    case "run.failed":
      return RunEvents.Fail({ reason: event.data.failure });
    case "run.cancelled":
      return RunEvents.Cancel();
    case "gate.opened":
      return RunEvents.GateOpened({ gateId: event.data.gateId });
    case "gate.resolved":
      return RunEvents.GateResolved({ gateId: event.data.gateId });
    default:
      return undefined;
  }
};

/** `draft`; the end of an AI that was refused a submission says that too, and says it first. */
const withRefused = (sql: SqlClient.SqlClient, draft: EventDraft) =>
  Effect.gen(function* () {
    if (draft.type !== "node.failed" || draft.execId === undefined) return draft;
    const [refused] = yield* sql<{ readonly detail: string }>`
      SELECT detail FROM refused_submissions WHERE exec_id = ${draft.execId}`;
    if (refused === undefined) return draft;
    const { detail } = draft.data;
    const all = detail === undefined ? refused.detail : `${refused.detail} / ${detail}`;
    return { ...draft, data: { ...draft.data, detail: lineOf(all) } };
  });

/**
 * Appends events to one Run in a single write transaction: dense `seq` and
 * `gseq`, the Run machine step, the reduced state and the attestations are
 * committed together, and the durable bell rings only after the commit. A
 * rejected event rolls the whole batch back, so no number is ever skipped.
 */
export const append = (runId: string, drafts: ReadonlyArray<EventDraft>) =>
  Effect.gen(function* () {
    const sql = yield* WriteSql;
    const { durable } = yield* Bells;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* checkFence(sql, runId);
        const [row] = yield* sql<{ lastSeq: number; machine: string; state: string }>`
          SELECT last_seq AS lastSeq, machine_snapshot_json AS machine, reduced_state_json AS state
          FROM runs WHERE run_id = ${runId}`;
        let run =
          row === undefined
            ? undefined
            : {
                machine: yield* decodeRunSnapshot(JSON.parse(row.machine)),
                state: JSON.parse(row.state) as RunState,
              };
        const [top] = yield* sql<{ last: number }>`
          SELECT COALESCE(MAX(gseq), 0) AS last FROM events`;
        const ts = yield* Clock.currentTimeMillis;
        const events: Array<DurableEvent> = [];
        const before: Array<Taken> = [];
        const start = Effect.as(
          sql`INSERT INTO runs (run_id, last_seq, machine_snapshot_json, reduced_state_json)
            VALUES (${runId}, 0, '', '')`,
          { machine: yield* initialRun(runId), state: initialRunState(runId) },
        );
        for (const draft of drafts) {
          const allowed = yield* sanitizeDraft(yield* withRefused(sql, draft));
          run =
            draft.type === "run.created"
              ? yield* run === undefined ? start : Effect.fail(new RunExists({ runId }))
              : (run ?? (yield* Effect.fail(new UnknownRun({ runId }))));
          const seq = run.state.asOfSeq + 1;
          const gseq = top!.last + events.length + 1;
          const decoded = (yield* Schema.decodeUnknownEffect(EventEnvelope)({
            ...allowed,
            v: 1,
            runId,
            seq,
            gseq,
            id: formatUlid(ts, gseq),
            ts,
          })) as DurableEvent;
          const data = yield* Schema.decodeUnknownEffect(
            DurableEventData[decoded.type] as Schema.Codec<unknown>,
          )(decoded.data);
          const event = {
            ...decoded,
            scope: canonicalScope(decoded.scope),
            data,
          } as DurableEvent;
          yield* validateDraft(run, event, before);
          before.push({ event, was: run.state });
          const step = runEventOf(event);
          const nextMachine =
            step === undefined ? run.machine : yield* transitionRun(run.machine, step);
          yield* validateResolvedGate(run, event);
          run = {
            machine: nextMachine,
            state: reduceRun(run.state, event),
          };
          yield* sql`INSERT INTO events (gseq, run_id, seq, id, envelope_json)
            VALUES (${gseq}, ${runId}, ${seq}, ${event.id}, ${JSON.stringify(event)})`;
          const attestation =
            event.type === "gate.resolved" || event.type === "proof.issued"
              ? event.data.attestation
              : undefined;
          if (attestation !== undefined) {
            yield* sql`INSERT INTO attestations (run_id, seq, kind, attestation_json)
              VALUES (${runId}, ${seq}, ${attestation.kind}, ${JSON.stringify({ ...attestation, seq })})`;
          }
          // Rule (v), W0c-R1: a node's end closes its executions in the same transaction,
          // so a late submission of a failed or finished attempt finds no running row.
          if (event.type === "node.failed" || event.type === "node.completed") {
            yield* sql`UPDATE executions SET status = 'closed'
              WHERE run_id = ${runId} AND node_id = ${event.nodeId!}
                AND scope_json = ${JSON.stringify(event.scope)}
                AND status IN ('running', 'sealing')`;
          }
          if (event.type === "run.cancelled") {
            yield* sql`UPDATE executions SET status = 'cancelled'
              WHERE run_id = ${runId} AND status = 'running'`;
          } else if (event.type === "run.failed" || event.type === "run.completed") {
            yield* sql`UPDATE executions SET status = 'closed'
              WHERE run_id = ${runId} AND status = 'running'`;
          } else if (event.type === "loop.iteration.started") {
            const loop = event.scope.at(-1);
            if (loop?.kind === "loop") {
              const depth = event.scope.length - 1;
              const parent = JSON.stringify(event.scope.slice(0, depth));
              const running = yield* sql<{ execId: string; scope: string }>`
                SELECT exec_id AS execId, scope_json AS scope FROM executions
                WHERE run_id = ${runId} AND status = 'running'
                  AND instr(scope_json, ${JSON.stringify(loop.node)}) > 0`;
              for (const exec of running) {
                if (
                  isSupersededByLoop(
                    loop,
                    depth,
                    parent,
                    JSON.parse(exec.scope) as ReadonlyArray<Seg>,
                  )
                ) {
                  yield* sql`UPDATE executions SET status = 'superseded' WHERE exec_id = ${exec.execId}`;
                }
              }
            }
          }
          events.push(event);
        }
        const tail = events.at(-1);
        if (tail === undefined) return events;
        const machine = JSON.stringify(yield* encodeRunSnapshot(run!.machine));
        yield* sql`UPDATE runs SET last_seq = ${tail.seq}, machine_snapshot_json = ${machine},
          reduced_state_json = ${JSON.stringify(run!.state)} WHERE run_id = ${runId}`;
        yield* sql.afterCommit(
          Effect.asVoid(PubSub.publish(durable, { runId, seq: tail.seq, gseq: tail.gseq })),
        );
        return events;
      }),
    );
  });

/** Publishes a never-stored event to live subscribers only. */
export const publishEphemeral = (event: EphemeralEvent) =>
  Bells.use(({ ephemeral }) => Effect.asVoid(PubSub.publish(ephemeral, event)));

const PAGE = 256;

const parse = (rows: ReadonlyArray<{ readonly envelope: string }>): ReadonlyArray<DurableEvent> =>
  rows.map((row) => JSON.parse(row.envelope) as DurableEvent);

/** One page of a Run's events with `seq > after`, in `seq` order. */
export const readRunEvents = (runId: string, after: number) =>
  ReadSql.use((sql) =>
    Effect.map(
      sql<{ envelope: string }>`SELECT envelope_json AS envelope FROM events
        WHERE run_id = ${runId} AND seq > ${after} ORDER BY seq LIMIT ${PAGE}`,
      parse,
    ),
  );

/** One page of every Run's events with `gseq > after`, in `gseq` order. */
export const readFeed = (after: number) =>
  ReadSql.use((sql) =>
    Effect.map(
      sql<{ envelope: string }>`SELECT envelope_json AS envelope FROM events
        WHERE gseq > ${after} ORDER BY gseq LIMIT ${PAGE}`,
      parse,
    ),
  );

/** The reduced state as of the last committed `seq`, read in one statement. */
export const readSnapshot = (runId: string) =>
  ReadSql.use((sql) =>
    Effect.map(
      sql<{ state: string }>`SELECT reduced_state_json AS state FROM runs WHERE run_id = ${runId}`,
      ([row]) =>
        Option.map(Option.fromUndefinedOr(row), ({ state }) => {
          const parsed = JSON.parse(state) as RunState;
          return { asOfSeq: parsed.asOfSeq, state: parsed };
        }),
    ),
  );

/** Compact run list row for read-only viewer APIs. */
interface RunListItem {
  readonly runId: string;
  readonly title: string | null;
  readonly status: RunState["status"];
  readonly lastSeq: number;
  readonly startedAt: number | null;
  readonly updatedAt: number | null;
  readonly tokens: number;
  readonly costUsd: number;
  readonly parentRunId: string | null;
  readonly cursor: number;
}

const DEFAULT_RUN_LIMIT = 50;
const MAX_RUN_LIMIT = 200;

/** Lists runs newest-first from `ReadSql`, with optional keyset pagination by `rowid`. */
export const readRuns = (options?: { readonly limit?: number; readonly before?: number }) => {
  const limit = Math.max(1, Math.min(MAX_RUN_LIMIT, options?.limit ?? DEFAULT_RUN_LIMIT));
  const before = options?.before;
  return ReadSql.use((sql) =>
    Effect.map(
      before === undefined
        ? sql<{
            rowid: number;
            runId: string;
            lastSeq: number;
            stateJson: string;
            firstEnvelope: string | null;
            lastEnvelope: string | null;
          }>`SELECT
              r.rowid AS rowid,
              r.run_id AS runId,
              r.last_seq AS lastSeq,
              r.reduced_state_json AS stateJson,
              (SELECT e.envelope_json FROM events e WHERE e.run_id = r.run_id AND e.seq = 1 LIMIT 1) AS firstEnvelope,
              (SELECT e.envelope_json FROM events e WHERE e.run_id = r.run_id AND e.seq = r.last_seq LIMIT 1) AS lastEnvelope
            FROM runs r
            ORDER BY r.rowid DESC
            LIMIT ${limit}`
        : sql<{
            rowid: number;
            runId: string;
            lastSeq: number;
            stateJson: string;
            firstEnvelope: string | null;
            lastEnvelope: string | null;
          }>`SELECT
              r.rowid AS rowid,
              r.run_id AS runId,
              r.last_seq AS lastSeq,
              r.reduced_state_json AS stateJson,
              (SELECT e.envelope_json FROM events e WHERE e.run_id = r.run_id AND e.seq = 1 LIMIT 1) AS firstEnvelope,
              (SELECT e.envelope_json FROM events e WHERE e.run_id = r.run_id AND e.seq = r.last_seq LIMIT 1) AS lastEnvelope
            FROM runs r
            WHERE r.rowid < ${before}
            ORDER BY r.rowid DESC
            LIMIT ${limit}`,
      (rows): ReadonlyArray<RunListItem> =>
        rows.map((row) => {
          const state = JSON.parse(row.stateJson) as RunState;
          const first =
            row.firstEnvelope === null
              ? undefined
              : (JSON.parse(row.firstEnvelope) as DurableEvent);
          const last =
            row.lastEnvelope === null ? undefined : (JSON.parse(row.lastEnvelope) as DurableEvent);
          const created = first?.type === "run.created" ? first.data : undefined;
          return {
            runId: row.runId,
            title:
              typeof created?.title === "string" && created.title.trim() !== ""
                ? created.title
                : null,
            status: state.status,
            lastSeq: row.lastSeq,
            startedAt: first?.ts ?? null,
            updatedAt: last?.ts ?? first?.ts ?? null,
            tokens: state.usage.tokens,
            costUsd: state.usage.costUsd,
            parentRunId: typeof created?.parentRunId === "string" ? created.parentRunId : null,
            cursor: row.rowid,
          };
        }),
    ),
  );
};

/** Removes `accountId` properties recursively so viewer endpoints never expose account identifiers. */
export const stripAccountIds = <T>(value: T): T => {
  if (Array.isArray(value)) return value.map((item) => stripAccountIds(item)) as unknown as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "accountId") continue;
      out[k] = stripAccountIds(v);
    }
    return out as T;
  }
  return value;
};
