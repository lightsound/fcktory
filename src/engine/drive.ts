import { Cause, Clock, Effect, Exit, FiberMap, Latch, Option, PubSub } from "effect";
import type { Cast, RoleBinding } from "../ir/types.ts";
import { nodeKey } from "../reducer/reduce-run.ts";
import type { EventDraft, FailureKind, Seg } from "../schema/types.ts";
import { Bells, readSnapshot } from "../store/events.ts";
import {
  acquireDriveLease,
  DriveFence,
  ensureFence,
  LeaseLost,
  releaseDriveLease,
  renewDriveLease,
} from "../store/lease.ts";
import { WriteSql } from "../store/sql.ts";
import { inShadow } from "./attest.ts";
import { bindingOf } from "./cut.ts";
import { type Decision, decide } from "./decide.ts";
import { dependentOn } from "./independent.ts";
import { lineOf } from "../store/line.ts";
import { beforeJoin, leftBehind, missedOf } from "./missing.ts";
import {
  type Store,
  type Parts,
  type Node,
  catchUp,
  Refused,
  write,
  ownDefect,
  eventsOf,
  toAsk,
  reconciledAt,
  type Move,
  execute,
} from "./moves.ts";
import type { Plan } from "./plan.ts";
import { councilsUnder } from "./reviews.ts";
import { reopenRun, RunRefused } from "./start.ts";
import { AiExecutor, Controller, PartDefect, ToolRunner } from "./services.ts";
import { verifierOf } from "../ir/verify.ts";
import { passedOver } from "./verify.ts";
import { begunFirst, slotsOf } from "./slots.ts";
import { type EngineState, initialEngineState } from "./trail.ts";
import type { Standing } from "../quota/choose.ts";
import { QuotaLedger } from "../quota/ledger.ts";
import { accountKey } from "../quota/policy.ts";
import { accountsOf, sinceOf, stopOf, type Turn, turnsOf, untold, waitingOf } from "./turn.ts";

/*
 * The driver (docs/design/m2-w0c-engine.md §4-1, §4-4; m4-parallel.md §2-§6): fold the log,
 * ask decide, write what is decided, claim what can start (node.queued, node.started) and
 * run each claimed part in a fiber of its own, until decide has nothing left or a Gate waits
 * for a person. A restart finds claimed moves as Resume and executes only what is left. The
 * driver keeps nothing that must survive a restart.
 */

/** Whether the run's snapshot says it ended (completed, failed, cancelled). */
const runEnded = (runId: string) =>
  Effect.map(Effect.orDie(readSnapshot(runId)), (snapshot) => {
    const status = Option.getOrUndefined(snapshot)?.state.status;
    return status === "completed" || status === "failed" || status === "cancelled";
  });

/** How often the driver looks at the log without a bell (drive-cancel audit B1). */
const LOOK_MS = 1000;

const PROCESS_CONTROLLER = { id: `ctl-${crypto.randomUUID()}`, leaseMs: 30_000 };

/** A renewal later than this part of the lease's length is told of: 5 s of the 30. */
const LATE_PART = 6;

const lostLease = (cause: Cause.Cause<unknown>): LeaseLost | undefined => {
  for (const reason of cause.reasons)
    if (Cause.isDieReason(reason) && reason.defect instanceof LeaseLost) return reason.defect;
  return undefined;
};

/** The number of the run's last lease. */
const leaseGeneration = (runId: string) =>
  Effect.gen(function* () {
    const sql = yield* WriteSql;
    const rows = yield* sql<{ readonly generation: number }>`SELECT generation
      FROM drive_leases WHERE run_id = ${runId}`;
    return rows[0]?.generation;
  }).pipe(Effect.orDie);

const isJoin = ({ type }: EventDraft): boolean => type === "join.resolved";

/**
 * What the councils that end with the join in `drafts` found, to be written with the join itself,
 * so that a crash leaves both or neither: in a run that recorded review settings, and of the main
 * line alone. A council the join cuts short is told of too, or a Gate would hear nothing of what
 * it was to say. None of it says how the join ends.
 */
const foundBy = (plan: Plan, cast: Cast, state: EngineState, drafts: ReadonlyArray<EventDraft>) => {
  const join = drafts.find(isJoin);
  const councils =
    join === undefined || inShadow(join.scope)
      ? []
      : councilsUnder(plan, state, { scope: join.scope, nodeId: join.nodeId! });
  return reconciledAt(plan, cast, state, councils);
};

/** The longest the zero-slot wait sleeps before it asks the ledger again. */
const QUOTA_RECHECK_MS = 60_000;

/** The id of the run's open Gate, if one is open. */
const openGateId = (state: EngineState): string | undefined =>
  Object.entries(state.run.gates).find(([, g]) => g.status === "open")?.[0];

type Start = Extract<
  Decision,
  { readonly _tag: "StartAi" | "StartTool" | "OpenGate" | "Ship" | "ExpandMap" }
>;
type Go = Extract<Turn, { readonly _tag: "go" }>;

/**
 * The events that claim a start; expanding a map claims nothing. `turn`: the candidate an AI
 * was given, in a run that says what to do when a quota runs out.
 */
const claimOf = (
  plan: Plan,
  cast: Cast,
  d: Start,
  turn: Go | undefined,
): ReadonlyArray<EventDraft> => {
  if (d._tag === "ExpandMap") return [];
  const { scope, nodeId } = d.at;
  const node = plan.ir.nodes[nodeId]!;
  const { station } = node;
  const ids = {
    scope,
    nodeId,
    ...(d._tag === "StartAi" ? { execId: d.execId } : {}),
    ...("attempt" in d ? { attempt: d.attempt } : {}),
  };
  const queued: ReadonlyArray<EventDraft> = [
    { type: "node.queued", ...ids, data: { station } },
    {
      type: "node.started",
      ...ids,
      data: { station, ...(turn === undefined ? {} : { binding: turn.started }) },
    },
  ];
  if (d._tag !== "StartAi") return queued;
  const { role, workspace } = node as Node<"ai">;
  const writes = workspace === "write_exclusive" || workspace === "isolated_write";
  const actor = { scope, nodeId, execId: d.execId, actorId: `actor-${d.execId}` };
  return [
    ...queued,
    {
      type: "actor.spawned",
      ...actor,
      data: { role, harness: (turn?.binding ?? cast[role]!).cli },
    },
    { type: "actor.activity", ...actor, data: { toolKind: writes ? "edit" : "read" } },
  ];
};

/**
 * Drives a recorded run (contract audit B6): the Plan and cast come from its run.created,
 * never from the caller, in the mode the caller expects (B1), and only on the toolchain the
 * run recorded (B5). It drives until decide has nothing left (the terminal event) or an open
 * Gate stays open after it was presented (waiting_gate, E11).
 */
export const drive = (
  runId: string,
  mode: "simulate" | "live",
  /** "head" runs the first move of decide's list alone, to its end (the simulator's order). */
  moves: "all" | "head" = "all",
): Effect.Effect<EngineState, PartDefect | RunRefused, Store | Parts> =>
  Effect.gen(function* () {
    const { plan, cast } = yield* reopenRun(runId, mode);
    const runner = yield* (yield* ToolRunner).fingerprint;
    if (
      runner.toolchainDigest !== plan.env.toolchainDigest ||
      runner.depsDigest !== plan.env.depsDigest
    ) {
      return yield* new RunRefused({
        code: "toolchain_mismatch",
        reason:
          `run '${runId}' recorded toolchain ${plan.env.toolchainDigest} and deps ` +
          `${plan.env.depsDigest}, the runner has ${runner.toolchainDigest} and ${runner.depsDigest}`,
      });
    }
    // §13: one controller drives a run at a time; its appends are fenced with the lease it
    // took, renewed a third of the lease's length apart, and let go when the drive ends.
    const controller: Controller["Service"] = Option.getOrElse(
      yield* Effect.serviceOption(Controller),
      () => PROCESS_CONTROLLER,
    );
    if (!(Number.isFinite(controller.leaseMs) && controller.leaseMs > 0)) {
      return yield* new RunRefused({
        code: "invalid_spec",
        reason: "a controller's lease must last a positive number of ms",
      });
    }
    const lease = yield* acquireDriveLease(
      runId,
      controller.id,
      controller.leaseMs,
      controller.after,
    ).pipe(
      Effect.catchTag("RunLeased", ({ holder, isTaken }) =>
        Effect.fail(
          isTaken
            ? new RunRefused({
                code: "lease_taken",
                reason: `run '${runId}' was taken by controller '${holder}' since`,
              })
            : new RunRefused({
                code: "lease_held",
                reason: `run '${runId}' is driven by controller '${holder}'`,
              }),
        ),
      ),
    );
    const lost = new RunRefused({
      reason: `controller '${controller.id}' lost the lease of run '${runId}'`,
    });
    // Each renewal looks at the run's end too (drive-cancel audit B1): a run another
    // writer ended stops the drive as an ended run, whatever it waits on. An end the drive
    // writes itself for a broken part is no such end: from then on the renewals only renew
    // and watch the lease, so the part's cause is what the drive returns (round 2, R2-B1).
    const ending = { own: false };
    const every = Math.max(1, Math.floor(controller.leaseMs / 3));
    const tell = controller.late ?? (() => Effect.void);
    const isLate = (ms: number) => ms >= controller.leaseMs / LATE_PART;
    let dueAt = lease.expiresAt - controller.leaseMs + every;
    let lostAt: number | undefined;
    // What stops then may take its time: that is no part of how late it was.
    const lose = (at: number) =>
      Effect.suspend(() => {
        lostAt = Math.min(at, lostAt ?? at);
        return Effect.fail(lost);
      });
    const renewals: Effect.Effect<EngineState, RunRefused, Store> = Effect.gen(function* () {
      for (;;) {
        yield* Effect.sleep(Math.max(0, dueAt - (yield* Clock.currentTimeMillis)));
        const woke = yield* Clock.currentTimeMillis;
        if (!(yield* renewDriveLease(runId, lease.generation, controller.leaseMs))) {
          return yield* lose(yield* Clock.currentTimeMillis);
        }
        const wrote = yield* Clock.currentTimeMillis;
        // A timer may go off a moment early.
        const [wakeMs, writeMs] = [Math.max(0, woke - dueAt), wrote - woke];
        const lateMs = wakeMs + writeMs;
        dueAt = wrote + every;
        if (isLate(lateMs)) yield* tell({ runId, lateMs, wakeMs, writeMs, lost: false });
        // The mark is looked at again after each read: the drive may have begun its own end
        // while the snapshot or the log was read (audit 3c B5).
        if (!ending.own && (yield* runEnded(runId)) && !ending.own) {
          const ended = yield* catchUp(initialEngineState(runId));
          if (!ending.own) return ended;
        }
      }
    });
    const fenced = driveRecorded(plan, cast, runId, ending, moves).pipe(
      // A part that failed while the lease was lost (its end was not written, being fenced)
      // stops the drive as a lost lease too, not as the part's failure (review #14).
      Effect.catchCause((cause): Effect.Effect<never, PartDefect | RunRefused, WriteSql> =>
        Effect.gen(function* () {
          const found = lostLease(cause);
          if (found !== undefined) return yield* lose(found.at);
          if (!Cause.hasInterruptsOnly(cause)) {
            const held = yield* Effect.exit(ensureFence);
            const now = Exit.isFailure(held) ? lostLease(held.cause) : undefined;
            if (now !== undefined) return yield* lose(now.at);
          }
          return yield* Effect.failCause(cause);
        }),
      ),
      Effect.provideService(DriveFence, { runId, generation: lease.generation }),
    );
    return yield* Effect.raceFirst(fenced, renewals).pipe(
      // By now every part has stopped. A lease nobody took since only ran out: whoever drives
      // may take the run on, which it must not where another did.
      Effect.catchIf(
        (error) => error === lost,
        (error) =>
          Effect.gen(function* () {
            const lateMs = Math.max(0, (lostAt ?? dueAt) - dueAt);
            const { generation } = lease;
            const ranOut = (yield* leaseGeneration(runId)) === generation;
            if (ranOut || isLate(lateMs)) yield* tell({ runId, lateMs, lost: true });
            return yield* ranOut
              ? new RunRefused({ code: "lease_expired", generation, reason: lost.reason })
              : error;
          }),
      ),
      Effect.ensuring(releaseDriveLease(runId, lease.generation)),
    );
  });

const driveRecorded = (
  plan: Plan,
  cast: Cast,
  runId: string,
  ending: { own: boolean },
  moves: "all" | "head",
): Effect.Effect<EngineState, PartDefect, Store | Parts> => {
  // Where the part that broke ran, for the run's cause (D4).
  let at: Place | undefined;
  return steps(plan, cast, runId, moves, (place) => {
    at = place;
  }).pipe(
    // E11, B-N3, W0c-R2, audit B5: a part's failure or defect still ends the run, cancelled
    // while a Gate waits (waiting_gate takes no run.failed) and failed with crash otherwise.
    // An interruption is not an end. A run another writer ended already refuses the write;
    // either way the run fails with its original cause.
    Effect.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause) || lostLease(cause) !== undefined
        ? Effect.void
        : Effect.gen(function* () {
            // Told before the end is written, so no renewal takes it for another's (R2-B1).
            ending.own = true;
            const state = yield* catchUp(initialEngineState(runId));
            const waiting = Object.values(state.run.gates).some((g) => g.status === "open");
            const error = Option.getOrUndefined(Cause.findErrorOption(cause));
            const { detail } = error ?? {};
            const said = detail === undefined || detail === "" ? {} : { detail: lineOf(detail) };
            yield* write(runId, [
              waiting
                ? { type: "run.cancelled", scope: [], data: {} }
                : {
                    type: "run.failed",
                    scope: [],
                    data: {
                      failure: "crash",
                      ...(at === undefined
                        ? {}
                        : { cause: { ...at, why: "defect" as const, ...said } }),
                    },
                  },
            ]);
          }).pipe(Effect.catchCause(() => Effect.void)),
    ),
  );
};

interface Place {
  readonly nodeId: string;
  readonly scope: ReadonlyArray<Seg>;
}

/** A move under way in a fiber of its own. */
interface Part {
  /** Its execId; what has none (a check, a Gate, a ship, a map) goes by its place. */
  readonly key: string;
  readonly move: Move;
  readonly scope: ReadonlyArray<Seg>;
  /** The log's end when the move was decided. */
  readonly seq: number;
  /** Interrupted by the driver, because the log no longer wants it. */
  dropped: boolean;
}

const scopeOf = (d: Move): ReadonlyArray<Seg> =>
  d._tag === "Await" ? [] : d._tag === "ExpandMap" ? d.scope : d.at.scope;

/** The place of a start, which its execId and tree may change under. */
const startKey = (d: Start): string =>
  JSON.stringify([scopeOf(d), "at" in d ? d.at.nodeId : d.mapId]);

const partKey = (d: Move): string =>
  d._tag === "Await"
    ? "await"
    : d._tag === "ExpandMap"
      ? nodeKey(d.scope, d.mapId)
      : (("execId" in d ? d.execId : undefined) ?? nodeKey(d.at.scope, d.at.nodeId));

const isStart = (d: Decision): d is Start =>
  d._tag !== "Emit" && d._tag !== "Resume" && d._tag !== "Await";

/** The main line's starts first; a shadow only watches (§6). */
const lineFirst = (starts: ReadonlyArray<Start>): ReadonlyArray<Start> =>
  starts.toSorted((a, b) => Number(inShadow(scopeOf(a))) - Number(inShadow(scopeOf(b))));

/** The failure that ended the attempt a part runs, once the log has one. */
const failureOf = (state: EngineState, { key, move }: Part): FailureKind | undefined => {
  if (!("at" in move)) return undefined;
  const view = state.run.nodes[nodeKey(move.at.scope, move.at.nodeId)];
  const own = view?.execId === null || view?.execId === key;
  return own && view?.status === "failed" ? view.failure! : undefined;
};

/**
 * The driver's loop (m4-parallel.md §2). Only the loop decides and claims; a part's fiber
 * writes that part's own results, and the store settles a race between an end and a cancel.
 * Leaving the loop, whatever the reason, interrupts every part and waits until it stopped.
 */
const steps = (
  plan: Plan,
  cast: Cast,
  runId: string,
  mode: "all" | "head",
  onBreak: (at: Place | undefined) => void,
): Effect.Effect<EngineState, PartDefect, Store | Parts> =>
  Effect.scoped(
    Effect.gen(function* () {
      // §4-1 rule (iv): subscribed before the first fold. The latch keeps a ring that comes
      // while the loop is busy; any bell counts, as a flood may push this run's own out.
      const wake = Latch.makeUnsafe();
      const bell = yield* PubSub.subscribe((yield* Bells).durable);
      yield* Effect.raceFirst(Effect.asVoid(PubSub.take(bell)), Effect.sleep(LOOK_MS)).pipe(
        Effect.andThen(wake.open),
        Effect.forever,
        Effect.forkScoped,
      );
      const fibers = yield* FiberMap.make<string>();
      const under = new Map<string, Part>();
      const ended: Array<{ readonly part: Part; readonly exit: Exit.Exit<void, unknown> }> = [];
      const ledger = yield* Effect.serviceOption(QuotaLedger);
      const { lane } = yield* AiExecutor;
      /** What becomes of the AIs to start, by place; none in a run without the settings (§2). */
      let turns: ReadonlyArray<Turn> = [];
      /** Since when a quota holds each of them back. A restart counts anew. */
      let since: ReadonlyMap<string, number> = new Map();
      /** What it was before a join that is settled now: none it leaves unstarted is listed since. */
      let beforeSettled: ReadonlyArray<Turn> | undefined;
      const turnOf = (d: Move): Turn | undefined =>
        d._tag === "StartAi"
          ? turns.find(({ key }) => key === nodeKey(d.at.scope, d.at.nodeId))
          : undefined;
      const goOf = (d: Move): Go | undefined => {
        const turn = turnOf(d);
        return turn?._tag === "go" ? turn : undefined;
      };
      /** What an AI runs on, or is to; none of a log that names none, which its part refuses. */
      const usedBy = (d: Move): RoleBinding | undefined => {
        const node = "at" in d ? plan.ir.nodes[d.at.nodeId]! : undefined;
        if (node?.kind !== "ai" || !("execId" in d)) return undefined;
        return goOf(d)?.binding ?? bindingOf(state, cast, node, d.execId!);
      };
      /** The lane of an AI's start (§10); undefined when it may run beside any other. */
      const laneOf = (d: Move) => {
        const binding = d._tag === "StartAi" ? usedBy(d) : undefined;
        return binding === undefined ? undefined : lane?.(binding);
      };
      /** The account an AI uses, one whose seal is taken up again too. */
      const accountOf = (d: Move): string | undefined => {
        const binding = usedBy(d);
        return binding === undefined ? undefined : accountKey(binding.vendor, binding.accountId);
      };
      /** How many quota reports of each account came in from this drive's AIs. */
      const reports = new Map<string, number>();
      /**
       * §17, the zero-slot wait: when to ask the ledger again about a start it held back, and
       * what it was asked on. Sooner than that once its account reported, or has fewer AIs
       * under way than were counted (audit F1).
       */
      const held = new Map<
        string,
        { readonly until: number; readonly beside: number; readonly reports: number }
      >();
      let state = initialEngineState(runId);
      // Audit B9: a Gate this drive opened was presented then; waiting on it presents nothing
      // more. The next drive presents it again (the notice after a restart).
      let presented: string | undefined;

      /** The part of decide's list this drive goes by: "head" passes over what cannot start. */
      const shown = (list: ReadonlyArray<Decision>) => {
        if (mode !== "head") return list;
        const able = list.filter(
          (d) => d._tag !== "StartAi" || turnOf(d) === undefined || goOf(d) !== undefined,
        );
        return (able.length > 0 ? able : list).slice(0, 1);
      };
      /** What the log holds of each account's quota: how many reports, how many of a cut. */
      const told = new Map<string, { readonly all: number; readonly cuts: number }>();
      const toldOf = (account: string | undefined) =>
        told.get(account ?? "") ?? { all: 0, cuts: 0 };
      const fold = Effect.gen(function* () {
        state = yield* catchUp(state, (e) => {
          if (e.type !== "quota.observed") return;
          const account = accountKey(e.data.vendor, e.data.accountId);
          const { all, cuts } = toldOf(account);
          told.set(account, {
            all: all + 1,
            cuts: cuts + (e.data.status === "rejected" ? 1 : 0),
          });
        });
      });
      /**
       * Rule (iii): a refusal is answered by the next fold. Only a refusal no other writer
       * explains (the log did not move since `seq`) is a defect: decide asked for a write
       * the store will never take, and deciding again would ask for it again.
       */
      const explained = (refused: Refused, seq: number) =>
        state.run.asOfSeq === seq
          ? Effect.fail(new PartDefect({ reason: `the store refused a move: ${refused.reason}` }))
          : Effect.void;
      /**
       * Runs a step of the loop that a break of is `at`'s; any other break of the loop names
       * no part, so a place never stays behind for a later one.
       */
      const blaming = <A, E, R>(at: Place | undefined, step: Effect.Effect<A, E, R>) =>
        Effect.suspend(() => {
          onBreak(at);
          return Effect.tap(step, () => Effect.sync(() => onBreak(undefined)));
        });
      /** Appends for the loop itself; false when the store refused it. */
      const put = (drafts: ReadonlyArray<EventDraft>, at?: Place) =>
        Effect.suspend(() => {
          const seq = state.run.asOfSeq;
          return blaming(at, write(runId, drafts)).pipe(
            Effect.andThen(fold),
            Effect.as(true),
            Effect.catchTag("Refused", (refused) =>
              blaming(undefined, fold).pipe(
                Effect.andThen(Effect.suspend(() => blaming(at, explained(refused, seq)))),
                Effect.as(false),
              ),
            ),
          );
        });
      const launch = (move: Move, seq: number) => {
        const part: Part = { key: partKey(move), move, scope: scopeOf(move), seq, dropped: false };
        under.set(part.key, part);
        const step = execute(plan, cast, state, move);
        const run = Option.isNone(ledger)
          ? step
          : Effect.provideService(step, QuotaLedger, {
              ...ledger.value,
              observe: (seen) =>
                Effect.tap(ledger.value.observe(seen), () => {
                  const account = accountKey(seen.vendor, seen.accountId);
                  reports.set(account, (reports.get(account) ?? 0) + 1);
                  return wake.open;
                }),
            });
        return FiberMap.run(
          fibers,
          part.key,
          ("at" in move
            ? run.pipe(Effect.withSpan(`fcktory.engine.node.${move.at.nodeId}`))
            : run
          ).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                ended.push({ part, exit });
                wake.openUnsafe();
              }),
            ),
            Effect.exit,
          ),
        );
      };
      /** Takes the parts that ended off the books; one that broke ends the loop with its cause. */
      const settle = Effect.gen(function* () {
        const over = ended.splice(0);
        for (const { part } of over) under.delete(part.key);
        yield* fold;
        for (const { part, exit } of over) {
          if (Exit.isSuccess(exit) || (part.dropped && Cause.hasInterruptsOnly(exit.cause))) {
            continue;
          }
          const { move } = part;
          const at =
            "at" in move
              ? move.at
              : move._tag === "ExpandMap"
                ? { nodeId: move.mapId, scope: move.scope }
                : undefined;
          const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
          if (error instanceof Refused) yield* blaming(at, explained(error, part.seq));
          else return yield* blaming(at, Effect.failCause(exit.cause as Cause.Cause<PartDefect>));
        }
        if (over.length > 0) presented = openGateId(state);
      });
      /** What a start was let go on: another candidate since is another start. */
      const asked = (d: Start): string => String(goOf(d)?.started.index);
      /** The places of the starts with a slot (§6) and a free lane (§10) the ledger lets go (§17). */
      const admitted = (starts: ReadonlyArray<Start>) =>
        Effect.gen(function* () {
          const slots = slotsOf(
            plan.ir,
            [...under.values()].map((p) => p.scope),
          );
          const lanes = new Set([...under.values()].map((p) => laneOf(p.move)));
          /** The AIs of each account under way, stopping ones too, and those let go here. */
          const using = new Map<string, number>();
          const use = (account: string | undefined) => {
            if (account !== undefined) using.set(account, (using.get(account) ?? 0) + 1);
          };
          for (const part of under.values()) use(accountOf(part.move));
          const offered = new Set(starts.map(startKey));
          // A start that left the list while it waited is dropped, its wait with it.
          for (const place of held.keys()) if (!offered.has(place)) held.delete(place);
          const go = new Map<string, string>();
          const order = begunFirst(plan.ir, state.run.nodes, starts, scopeOf);
          for (const d of lineFirst(order)) {
            const now = yield* Clock.currentTimeMillis;
            const place = startKey(d);
            const account = accountOf(d);
            const asking = {
              beside: using.get(account ?? "") ?? 0,
              reports: reports.get(account ?? "") ?? 0,
            };
            const wait = held.get(place);
            if (
              wait !== undefined &&
              wait.until > now &&
              wait.beside <= asking.beside &&
              wait.reports === asking.reports
            ) {
              continue;
            }
            // One AI at a time where the next is chosen by what this one starts on (§5 there).
            if (goOf(d) !== undefined && go.size > 0) continue;
            // Its wait is over: asked again now, or, without a slot, once it has one.
            held.delete(place);
            if (!slots.free(scopeOf(d))) continue;
            // Free again once a part under way ends, which wakes the loop.
            const own = laneOf(d);
            if (own !== undefined && lanes.has(own)) continue;
            if (d._tag === "StartAi" && Option.isSome(ledger)) {
              const answer = yield* blaming(d.at, ledger.value.admit(usedBy(d)!, asking.beside));
              if (answer !== "go") {
                // A ledger's wait that is no length still waits, at least 1 ms (never a busy
                // loop); a long one is asked again each minute, so another run's report
                // counts (audit 3c #6).
                const waitMs = answer.waitMs >= 1 ? Math.min(answer.waitMs, QUOTA_RECHECK_MS) : 1;
                held.set(place, { until: now + waitMs, ...asking });
                continue;
              }
            }
            slots.take(scopeOf(d));
            lanes.add(own);
            use(account);
            go.set(place, asked(d));
          }
          return go;
        });
      /** Sleeps until something happens, or the ledger is to be asked again. */
      const sleep = Effect.gen(function* () {
        const until = [
          ...[...held.values()].map((w) => w.until),
          ...turns.flatMap((turn) => (turn._tag === "wait" ? [turn.until] : [])),
        ];
        if (until.length === 0) return yield* wake.await;
        const now = yield* Clock.currentTimeMillis;
        yield* Effect.raceFirst(wake.await, Effect.sleep(Math.max(1, Math.min(...until) - now)));
      });
      /** What the ledger says of every account an AI of `list` may start on. */
      const standingsOf = (
        list: ReadonlyArray<Decision>,
        then?: { readonly gseq: number; readonly now: number },
      ) =>
        Effect.gen(function* () {
          const out = new Map<string, Standing>();
          for (const [account, binding] of accountsOf(plan, cast, list))
            out.set(
              account,
              Option.isSome(ledger) ? yield* ledger.value.standing(binding, then) : ("go" as const),
            );
          return out;
        });
      /** Chooses for `list` as the log is now; false when the ledger is to be asked again. */
      const choose = (list: ReadonlyArray<Decision>, standings: ReadonlyMap<string, Standing>) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          const next = turnsOf(plan, cast, state, list, { standings, since, now });
          if (next === undefined) return false;
          turns = next;
          since = sinceOf(since, turns, now);
          if (!list.some((d) => d._tag === "Emit" && d.drafts.some(isJoin))) beforeSettled = next;
          return true;
        });
      /**
       * What was to become of the AIs right before `drafts` settled their join, for a drive
       * that chose nothing yet: the one before went without saying who could not start.
       */
      const turnsBefore = (drafts: ReadonlyArray<EventDraft>) =>
        Effect.gen(function* () {
          if (!drafts.some(isJoin)) return [];
          const log = yield* eventsOf(state.run.runId, undefined);
          const before = beforeJoin(plan, log, drafts);
          if (before === undefined) return [];
          const { list, by } = before;
          const now = by.ts;
          const standings = yield* standingsOf(list, { gseq: by.gseq, now });
          return (
            turnsOf(plan, cast, before.state, list, { standings, since: new Map(), now }) ?? []
          );
        });
      /** Claims `starts` in one append and runs them; false when the store refused. */
      const begin = (starts: ReadonlyArray<Start>) =>
        Effect.gen(function* () {
          const seq = state.run.asOfSeq;
          const claims = starts.flatMap((d) => claimOf(plan, cast, d, goOf(d)));
          // A claim of several names none of them when it breaks.
          const [first] = starts;
          const only = starts.length === 1 && "at" in first! ? first.at : undefined;
          if (!(yield* put(claims, only))) return false;
          for (const d of lineFirst(starts)) yield* launch(d, seq);
          return true;
        });
      /**
       * Nothing runs and nothing started: suspends the run once AIs that cannot start are all
       * that is left (§5 there), whatever only the head may start. The ledger is asked and the
       * log read again first, and all is chosen anew when it moved on. No Gate is ever beside
       * them: doctor lets none be in a concurrent par or map.
       */
      const stop = (before: ReadonlyArray<Decision>) =>
        Effect.gen(function* () {
          const standings = yield* standingsOf(before);
          yield* fold;
          const list = decide(plan, state);
          if (!(yield* choose(list, standings))) return "again" as const;
          const held = stopOf(list, turns);
          if (held === undefined) return "wait" as const;
          const data = untold(state.run.held, held);
          const isTold =
            data === undefined || (yield* put([{ type: "run.held", scope: [], data }]));
          return isTold ? ("over" as const) : ("again" as const);
        });

      for (;;) {
        // Closed before the log is read, so what comes in from here on wakes the loop again.
        wake.closeUnsafe();
        // §13: a holder whose lease another took runs no move, not even one it would resume.
        yield* ensureFence;
        yield* settle;
        const list = decide(plan, state);
        // The run is over; leaving stops whatever another writer's end left under way.
        if (list.length === 0) return state;
        // §3: a part the log cancelled is stopped, Box and all, before anything else goes on.
        const keys = new Set(list.flatMap((d) => (d._tag === "Emit" ? [] : [partKey(d)])));
        const dropped = [...under.values()].filter((p) =>
          p.move._tag === "ExpandMap" ? !keys.has(p.key) : failureOf(state, p) === "cancelled",
        );
        if (dropped.length > 0) {
          for (const part of dropped) part.dropped = true;
          yield* Effect.forEach(dropped, (part) => FiberMap.remove(fibers, part.key), {
            concurrency: "unbounded",
          });
          continue;
        }
        // An attempt the broker failed (schema_unmet) ends by itself: its part still reports
        // the usage and closes the actor, so nothing moves on before it is over.
        const closing = [...under.values()].some((p) => failureOf(state, p) !== undefined);
        if (closing || (mode === "head" && under.size > 0)) {
          yield* wake.await;
          continue;
        }
        const choosing = state.trail.quota !== undefined;
        if (choosing && mode === "head") yield* choose(list, yield* standingsOf(list));
        const offered = shown(list);
        const decided = offered.find((d) => d._tag === "Emit");
        if (decided !== undefined) {
          const known = choosing ? (beforeSettled ?? (yield* turnsBefore(decided.drafts))) : [];
          const at = decided.drafts.find(isJoin);
          const found = yield* blaming(
            at === undefined ? undefined : { scope: at.scope, nodeId: at.nodeId! },
            foundBy(plan, cast, state, decided.drafts),
          );
          yield* put([...leftBehind(state, known, decided.drafts), ...decided.drafts, ...found]);
          continue;
        }
        if (offered[0]!._tag === "Await") {
          // An open Gate this drive presented waits for a person (waiting_gate, E11); after
          // presenting, an answer already in the log lets the drive go on.
          if (under.size === 0) {
            if (openGateId(state) === presented) return state;
            yield* launch(offered[0]!, state.run.asOfSeq);
          }
          yield* wake.await;
          continue;
        }
        for (const d of offered) {
          if (d._tag === "Resume" && !under.has(partKey(d))) yield* launch(d, state.run.asOfSeq);
        }
        // The AIs a crash cut off fail first, all of them: their ends may settle a join, and
        // spare the starts (audit N2).
        if (
          [...under.values()].some(({ move: m }) => m._tag === "Resume" && m.phase === "aiRunning")
        ) {
          yield* wake.await;
          continue;
        }
        // All that decide lists, for one without a slot yet keeps its own binding too.
        let standings = choosing ? yield* standingsOf(list) : new Map<string, Standing>();
        yield* choose(list, standings);
        // A verifier with nothing to be asked is done, whatever its account has left.
        const idle: Array<EventDraft> = [];
        for (const d of offered) {
          const node = d._tag === "StartAi" ? plan.ir.nodes[d.at.nodeId] : undefined;
          if (d._tag !== "StartAi" || node?.kind !== "ai" || verifierOf(node) === undefined)
            continue;
          if ((yield* toAsk(plan, cast, state, node, usedBy(d)!.vendor)).length === 0)
            idle.push(...passedOver(node, d.at.scope, d.attempt));
        }
        if (idle.length > 0) {
          yield* put(idle);
          continue;
        }
        // Those the run goes on without are written first, all in one append: the ledger is
        // asked and then the log read again, for an account may be back or the log have moved on.
        if (turns.some((turn) => turn._tag === "miss")) {
          const fresh = yield* standingsOf(list);
          yield* fold;
          const latest = decide(plan, state);
          const known = yield* choose(latest, fresh);
          const missed = known ? missedOf(plan.ir, latest, turns) : [];
          if (missed.length > 0) yield* put(missed);
          continue;
        }
        /** Of the accounts the choice is to start on, what the log held when it was made. */
        const known = new Map(
          offered.flatMap((d) => {
            const account = isStart(d) ? accountOf(d) : undefined;
            return account === undefined ? [] : [[account, toldOf(account)] as const];
          }),
        );
        const isNews = (count: "all" | "cuts") =>
          choosing && [...known].some(([account, then]) => toldOf(account)[count] > then[count]);
        const go = yield* admitted(
          offered
            .filter(isStart)
            .filter((d) => !under.has(partKey(d)))
            .filter((d) => !choosing || d._tag !== "StartAi" || goOf(d) !== undefined),
        );
        if (go.size > 0) {
          // Audit N1: the log may have moved on while the ledger answered. What it decides, or a
          // part that broke, comes first; else the claims are the list's as it is now. Reports
          // alone never send the loop round again, so they cannot keep a start back.
          yield* fold;
          // Audit 3a-3b B1: a report of its account is put to the ledger first, once. One of a
          // cut that comes in while it answers is chosen by anew: the ledger holds that account
          // from then on, so this ends too.
          if (isNews("all")) {
            standings = yield* standingsOf(decide(plan, state));
            for (const account of known.keys()) known.set(account, toldOf(account));
            yield* fold;
            if (isNews("cuts")) continue;
          }
          const all = decide(plan, state);
          if (!(yield* choose(all, standings))) continue;
          const latest = shown(all);
          const starts = latest.filter(isStart).filter((d) => go.get(startKey(d)) === asked(d));
          if (
            starts.length === 0 ||
            latest.some((d) => d._tag === "Emit") ||
            [...under.values()].some((p) => failureOf(state, p) !== undefined) ||
            ended.some(({ exit }) => Exit.isFailure(exit))
          ) {
            continue;
          }
          for (const d of starts) {
            if (d._tag !== "StartAi") continue;
            const why = dependentOn(plan, cast, state, { ...d.at, execId: d.execId }, usedBy(d)!);
            if (why !== undefined) return yield* blaming(d.at, Effect.fail(ownDefect(why)));
          }
          if (!(yield* begin(starts)) || choosing) continue;
        }
        if (choosing) {
          if (under.size === 0) {
            const next = yield* stop(list);
            if (next === "over") return state;
            if (next === "again") continue;
          } else {
            // Audit 3a-3b (Gemini): the store takes a wait whatever the log says by now, so it
            // is read again here as well.
            yield* fold;
            if (!(yield* choose(decide(plan, state), standings))) continue;
          }
          const data = waitingOf(state.run.held, turns, since);
          if (data !== undefined) {
            yield* put([{ type: "run.held", scope: [], data }]);
            continue;
          }
        }
        yield* sleep;
      }
    }),
  );
