import { Clock, Context, Data, Effect, Option, Schedule, type Scope } from "effect";
import type { Cast, NodeIR, RoleBinding, Vendor } from "../ir/types.ts";
import { nodeKey } from "../reducer/reduce-run.ts";
import type {
  ArtifactRef,
  DurableEvent,
  EventDraft,
  FailureKind,
  GateRiskReport,
  QuotaObservation,
  Seg,
} from "../schema/types.ts";
import { append, Bells, readRunEvents } from "../store/events.ts";
import { openExecution } from "../store/executions.ts";
import { DriveFence, ensureFence } from "../store/lease.ts";
import { lookupProof, recordProof } from "../store/proof-cache.ts";
import { type ReadSql, WriteSql } from "../store/sql.ts";
import { inShadow, shipAttestations } from "./attest.ts";
import { bindingOf, cutOf, lossOf, rejectedIn } from "./cut.ts";
import { type Decision, gateOptions } from "./decide.ts";
import { type MachineProof, machineChecked } from "./machine-checked.ts";
import { lineOf } from "../store/line.ts";
import { listed, missingAt, outdatedBy } from "./missing.ts";
import type { Plan } from "./plan.ts";
import { closedByOthers, heardOf, unresolvedAt } from "./prior.ts";
import { reconcile } from "./reconcile.ts";
import {
  comparedFor,
  councilsAround,
  councilsUnder,
  FINDINGS,
  findingsNow,
  isReviewed,
  merged,
  pathsIn,
  REVIEWED,
  reviewsOf,
  withUnheard,
  wordsOf,
} from "./reviews.ts";
import {
  type AiInput,
  AiExecutor,
  BrokerHost,
  GateDesk,
  MapSource,
  Secrets,
  Shipper,
  PartDefect,
  ReviewedFiles,
  ToolRunner,
} from "./services.ts";
import { verifierOf } from "../ir/verify.ts";
import { askedOf, DOUBTS } from "./verify.ts";
import { sharedVendorsOf } from "./shared-vendors.ts";
import { type EngineState, foldEngine } from "./trail.ts";
import { acrossRounds, beside, checkSpecOf, inOrder, itemGone, treeFor } from "./tree.ts";
import { QuotaLedger } from "../quota/ledger.ts";

/*
 * The moves of a run (docs/design/m2-w0c-engine.md §4-1, §4-4): runs one that decide chose, an
 * AI, a check, a Gate, a ship, a map or a Resume, to its end, and writes what came of it to the
 * log. drive.ts decides which move is next, claims it and calls this; nothing here calls back.
 */

export type Store = WriteSql | ReadSql | Bells;
export type Parts = AiExecutor | ToolRunner | GateDesk | Shipper | MapSource | BrokerHost | Secrets;
export type Node<K extends NodeIR["kind"]> = Extract<NodeIR, { readonly kind: K }>;
type Step = Effect.Effect<void, PartDefect | Refused, Store | Parts>;

/** Folds every event past the state's last seq. */
export const catchUp = (
  state: EngineState,
  see: (event: DurableEvent) => void = () => {},
): Effect.Effect<EngineState, never, Store> =>
  Effect.gen(function* () {
    let next = state;
    for (;;) {
      const page = yield* Effect.orDie(readRunEvents(next.run.runId, next.run.asOfSeq));
      if (page.length === 0) return next;
      page.forEach(see);
      next = page.reduce(foldEngine, next);
    }
  });

/**
 * The store refused a write because another writer moved the run on: it ended or was
 * cancelled, a Gate opened, the scope went stale, the broker sealed or failed the attempt.
 * Rule (iii): that is no defect; the driver folds the log again and decides again.
 */
export class Refused extends Data.TaggedError("Refused")<{ readonly reason: string }> {}

const REFUSALS = new Set(["InvalidRunTransition", "StaleScope", "NodeSealed", "NodeNotRunning"]);

/**
 * Appends; a refusal is Refused, any other failure of the store a defect. LeaseLost (another
 * controller took the run, §13) is a defect too, so no step folds it again; `drive` turns
 * it into RunRefused and the run's end is never written for it.
 */
export const write = (runId: string, drafts: Parameters<typeof append>[1]) =>
  append(runId, drafts).pipe(
    Effect.catch((error) =>
      REFUSALS.has(error._tag)
        ? Effect.fail(new Refused({ reason: error._tag }))
        : Effect.die(error),
    ),
    Effect.asVoid,
  );

/** Protected hits always require human review, even if the analyzer understates the tier. */
const withProtectedTier = (risk: GateRiskReport): GateRiskReport =>
  risk.protectedHits.length > 0 ? { ...risk, tier: "tier2" } : risk;

/** A defect the driver itself finds, in words of its own that the log may keep. */
export const ownDefect = (reason: string) => new PartDefect({ reason, detail: reason });

const QUOTA_STATUSES: ReadonlySet<string> = new Set(["allowed", "allowed_warning", "rejected"]);
const QUOTA_VENDORS: ReadonlySet<string> = new Set(["anthropic", "openai", "google", "cognition"]);

/**
 * One quota window as the CLI reported it, made to fit the schema, or nothing (REPORT 3c-1,
 * audit B4): a window of an unknown vendor or status, or without a string account and
 * window, is dropped; a utilization that is not a finite number is left out, else clamped
 * to 0..1; a resetsAt that is negative, or not a finite number within the safe integers, is
 * left out, else rounded to whole ms. A vendor's new word never crashes a run.
 */
const quotaOf = (o: QuotaObservation): QuotaObservation | undefined => {
  if (
    !QUOTA_VENDORS.has(o.vendor) ||
    !QUOTA_STATUSES.has(o.status) ||
    typeof o.accountId !== "string" ||
    typeof o.window !== "string"
  ) {
    return undefined;
  }
  // A negative or non-finite reset is left out before rounding: written as 0 it would read
  // as a reset already past and lift a rejected window at once (audit 3c B2).
  const raw = o.resetsAt;
  const resetsAt =
    typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.round(raw) : Number.NaN;
  return {
    vendor: o.vendor,
    accountId: o.accountId,
    window: o.window,
    status: o.status,
    ...(Number.isFinite(o.utilization)
      ? { utilization: Math.min(1, Math.max(0, o.utilization!)) }
      : {}),
    ...(Number.isSafeInteger(resetsAt) ? { resetsAt } : {}),
  };
};

/** Records one quota window (quotaOf); what it drops is not written. */
const observeQuota = (
  runId: string,
  ids: { readonly scope: ReadonlyArray<Seg>; readonly nodeId: string; readonly execId: string },
  o: QuotaObservation,
) =>
  Effect.gen(function* () {
    const kept = quotaOf(o);
    if (kept === undefined) return undefined;
    yield* write(runId, [{ type: "quota.observed", ...ids, data: kept }]);
    return kept;
  });

/** What missingAt and outdatedBy read. */
export const MISSING: ReadonlySet<DurableEvent["type"]> = new Set([
  "run.held",
  "join.resolved",
  "edge.traversed",
  "map.expanded",
  "node.queued",
  "node.failed",
]);

/**
 * An AI's input, out of the log (§12-1): each node's last sealed port and value, and
 * each check's last result with its report. A submission counts once exec.sealed confirms
 * it; one the seal refused (secret_detected, sandbox_violation) is never handed on (audit
 * B6). Work in a shadow branch is left out, and so is work beside the reader (m4-parallel.md
 * §9). Later results replace earlier ones of the same
 * node, whatever loop round they came from, and move to the end (audit N1); those of
 * branches side by side go in the spec's order (inOrder). A map that opens again takes away
 * the results of the items it no longer has (itemGone). An AI that gave no answer for
 * want of quota is named until it is asked again (missingAt), and what it and those behind it
 * said in an earlier round is left out (outdatedBy). A review in a run that recorded review
 * settings is also told what the machine checked of `treeSha`, the tree it reads: by the checks
 * it may read of, for a proof itself does not say where it was made. Any other AI there is told
 * what the councils before it found, compared. A review of the main line there is given its own
 * open findings again, and the files that changed since it last read them.
 */
const inputOf = (
  state: EngineState,
  plan: Plan,
  cast: Cast,
  scope: ReadonlyArray<Seg>,
  node: Node<"ai">,
  treeSha: string,
  vendor: Vendor,
) =>
  Effect.gen(function* () {
    const { run } = state;
    const { runId } = run;
    const { ir } = plan;
    let hasReview = false;
    const quota: Array<DurableEvent> = [];
    const said: Array<DurableEvent> = [];
    const ports = new Map<string, AiInput["ports"][number]>();
    const gates = new Map<string, AiInput["gates"][number]>();
    const checks = new Map<string, AiInput["checks"][number]>();
    const reports = new Map<string, ArtifactRef>();
    const submitted = new Map<string, AiInput["ports"][number]>();
    /** The proof each of `checks` issued; and the last check read, which its proof follows. */
    const proofs = new Map<string, MachineProof>();
    let finished = { key: "", seq: 0 };
    const put = <A>(map: Map<string, A>, key: string, value: A) => {
      map.delete(key);
      map.set(key, value);
    };
    for (let after = 0; ;) {
      const page = yield* Effect.orDie(readRunEvents(runId, after));
      if (page.length === 0) break;
      after = page.at(-1)!.seq;
      for (const e of page) {
        if (e.type === "run.created") hasReview = e.data.review !== undefined;
        if (MISSING.has(e.type)) quota.push(e);
        if (FINDINGS.has(e.type)) said.push(e);
        if (inShadow(e.scope) || beside(e.scope, scope)) continue;
        const key = acrossRounds(e.scope, e.nodeId ?? "");
        if (e.type === "map.expanded") {
          for (const results of [ports, gates, checks]) {
            for (const [old, { scope: from }] of results) {
              if (itemGone(from, e.nodeId!, e.scope, e.data.keys)) results.delete(old);
            }
          }
        }
        if (e.type === "artifact.created") reports.set(e.data.artifact.artifactId, e.data.artifact);
        if (e.type === "exec.sealing") {
          submitted.set(e.execId!, {
            nodeId: e.nodeId!,
            scope: e.scope,
            port: e.data.port,
            output: e.data.output,
          });
        }
        if (e.type === "exec.sealed") {
          const port = submitted.get(e.execId!);
          if (port !== undefined) put(ports, key, port);
        }
        if (e.type === "gate.resolved" && e.nodeId !== undefined) {
          const { gateId, port, selectedKey, comment } = e.data;
          put(gates, key, {
            gateId,
            port,
            scope: e.scope,
            nodeId: e.nodeId,
            ...(selectedKey === undefined ? {} : { selectedKey }),
            ...(comment === undefined ? {} : { comment }),
          });
        }
        if (e.type === "check.finished") {
          const report = e.data.reportId === undefined ? undefined : reports.get(e.data.reportId);
          put(checks, key, {
            nodeId: e.nodeId!,
            scope: e.scope,
            checkId: e.data.checkId,
            status: e.data.status,
            ...(report === undefined ? {} : { report }),
          });
          finished = { key, seq: e.seq };
        }
        // Written at once with its result (runTool), so right after it.
        if (e.type === "proof.issued" && e.seq === finished.seq + 1) {
          const { attestation } = e.data;
          if (attestation.kind === "machine_proof") proofs.set(finished.key, attestation);
        }
      }
    }
    const missing = missingAt(ir, run, quota, scope);
    const isOutdated = outdatedBy(ir, quota, scope);
    for (const results of [ports, checks])
      for (const [key, result] of results) if (isOutdated(result)) results.delete(key);
    const checked =
      hasReview &&
      node.station === "council_room" &&
      node.workspace === "readonly" &&
      !inShadow(scope)
        ? machineChecked(
            plan,
            [...checks].map(([key, result]) => ({ ...result, proof: proofs.get(key) })),
            scope,
            treeSha,
          )
        : [];
    const findings = node.station === "council_room" ? undefined : comparedFor(ir, said, scope);
    const isVerifier = verifierOf(node) !== undefined;
    const toVerify = isVerifier ? yield* toAsk(plan, cast, state, node, vendor) : [];
    // It judges the finding by the files, and is not to be swayed by who else said what.
    const read = [...ports.values()].filter(
      (port) => !isVerifier || ir.nodes[port.nodeId]!.station !== "council_room",
    );
    const isAskedAgain =
      hasReview && node.station === "council_room" && !isVerifier && !inShadow(scope);
    const again = isAskedAgain
      ? yield* againFor(state, plan, { scope, nodeId: node.id }, treeSha, said)
      : {};
    let change: AiInput["change"];
    if (node.showsChange === true) {
      const desk = yield* GateDesk;
      if (desk.look === undefined) {
        return yield* ownDefect(`step '${node.id}' asks for the change, but GateDesk cannot look`);
      }
      const looked = yield* desk.look({
        baseTreeSha: plan.env.baseTreeSha,
        sourceTreeSha: treeSha,
        protectedPaths: plan.protectedPaths ?? [],
      });
      change = { ...looked, risk: withProtectedTier(looked.risk) };
    }
    return {
      ...again,
      ...(missing.length === 0 ? {} : { missing: listed(missing) }),
      ...(checked.length === 0 ? {} : { machineChecked: checked }),
      ...(findings === undefined ? {} : { findings }),
      ...(isVerifier ? { toVerify } : {}),
      ...(change === undefined ? {} : { change }),
      ports: inOrder(ir, read),
      checks: inOrder(ir, [...checks.values()]),
      gates: [...gates.values()],
    } satisfies AiInput;
  });

/** The run's events of `types` (all, if undefined), up to `end` at least (where the log ends now, unless said). */
export const eventsOf = (
  runId: string,
  types: ReadonlyArray<DurableEvent["type"]> | undefined,
  end = Number.POSITIVE_INFINITY,
) =>
  Effect.gen(function* () {
    const log: Array<DurableEvent> = [];
    for (let after = 0; after < end;) {
      const page = yield* Effect.orDie(readRunEvents(runId, after));
      if (page.length === 0) break;
      after = page.at(-1)!.seq;
      for (const e of page) if (types?.includes(e.type) !== false) log.push(e);
    }
    return log;
  });

/** What the verifier `node` is to be asked on an AI of `vendor`, as the run is at `state`. */
export const toAsk = (
  plan: Plan,
  cast: Cast,
  state: EngineState,
  node: Node<"ai">,
  vendor: Vendor,
) =>
  Effect.map(eventsOf(state.run.runId, DOUBTS, state.run.asOfSeq), (log) =>
    askedOf(plan, cast, state, log, node, vendor),
  );

/** A tree that cannot be read is tried once more, so much later. */
const READ_AGAIN = { times: 1, schedule: Schedule.spaced("200 millis") } as const;

/** What the review at `at`, about to read `treeSha`, found before, and what changed since. */
const againFor = (
  { trail, run }: EngineState,
  { env }: Plan,
  at: Parameters<typeof heardOf>[1],
  treeSha: string,
  log: ReadonlyArray<DurableEvent>,
) =>
  Effect.gen(function* () {
    const { heard, open, next, names } = heardOf(trail, at);
    const wordOf = wordsOf(log);
    const prior = next.map((id) => ({ id: names.get(id)!, finding: wordOf(id)!.finding }));
    const files = Option.getOrUndefined(yield* Effect.serviceOption(ReviewedFiles));
    const last = heard.at(-1);
    const changed = yield* (
      files
        ?.changed?.(last?.treeSha ?? run.replay?.baseTreeSha ?? env.baseTreeSha, treeSha)
        .pipe(Effect.retry(READ_AGAIN)) ?? Effect.succeed(undefined)
    );
    return {
      ...(prior.length === 0 ? {} : { prior }),
      ...(open.length === next.length ? {} : { priorLeft: open.length - next.length }),
      ...(changed === undefined
        ? {}
        : {
            changed: {
              since: last === undefined ? ("run" as const) : ("review" as const),
              files: changed,
            },
          }),
    };
  });

/**
 * What each of `councils` found, as the run is at `state`. The files are read from the tree the
 * reviews read, for a path an AI wrote is never opened on a disk.
 */
export const reconciledAt = (
  plan: Plan,
  cast: Cast,
  state: EngineState,
  councils: ReturnType<typeof councilsUnder>,
) =>
  Effect.gen(function* () {
    if (councils.length === 0) return [];
    const { runId, asOfSeq } = state.run;
    if (!isReviewed(yield* Effect.orDie(readRunEvents(runId, 0)))) return [];
    const files = Option.getOrUndefined(yield* Effect.serviceOption(ReviewedFiles));
    if (files === undefined && plan.mode === "live")
      return yield* ownDefect("a live run that reviews has nothing to read the tree with");
    const log = yield* eventsOf(runId, REVIEWED, asOfSeq);
    const had = reviewsOf(plan, cast, state, log, councils);
    return yield* Effect.forEach(had, ({ scope, nodeId, peers }) =>
      Effect.gen(function* () {
        const parts = yield* Effect.forEach(peers, ({ tree, reviews }) =>
          Effect.gen(function* () {
            const paths = pathsIn(reviews);
            const texts =
              tree === undefined || files === undefined || paths.length === 0
                ? new Map<string, string>()
                : yield* files.read(tree, paths).pipe(Effect.retry(READ_AGAIN));
            return reconcile(reviews, texts);
          }),
        );
        const data = merged(parts, log);
        return { type: "findings.reconciled", scope, nodeId, data } satisfies EventDraft;
      }),
    );
  });

/** The binding an execution runs on; a log that points at none is not driven on. */
const boundTo = (state: EngineState, cast: Cast, node: Node<"ai">, execId: string) => {
  const binding = bindingOf(state, cast, node, execId);
  return binding === undefined
    ? Effect.fail(ownDefect(`the log names no candidate of '${node.role}'`))
    : Effect.succeed(binding);
};

/**
 * Ends an AI in one append: sealed (exec.sealed with its tree, node.completed on the port
 * it submitted), or failed (node.failed); either way actor.finished and the usage the part
 * did not observe already. In a run that recorded what to do then, a failure for want of quota
 * always says whose (m4-quota-switch.md §3), for decide tries only such a one again.
 */
const endAi = (
  state: EngineState,
  scope: ReadonlyArray<Seg>,
  node: Node<"ai">,
  execId: string,
  binding: RoleBinding,
  end: (
    | { readonly treeSha: string }
    | {
        readonly failure: FailureKind;
        readonly sealRefused?: true;
        readonly detail?: string | undefined;
      }
  ) & {
    readonly tokens: number;
    readonly costUsd: number;
  },
) =>
  Effect.gen(function* () {
    const ids = { scope, nodeId: node.id, execId };
    const { runId } = state.run;
    const quota =
      "failure" in end && state.trail.quota !== undefined
        ? cutOf(
            binding,
            end.failure,
            rejectedIn(yield* eventsOf(runId, ["quota.observed"]), execId, binding),
          )
        : undefined;
    yield* write(runId, [
      ...("failure" in end
        ? [
            {
              type: "node.failed" as const,
              ...ids,
              data: {
                failure: end.failure,
                ...(end.sealRefused === undefined ? {} : { sealRefused: end.sealRefused }),
                ...(quota === undefined ? {} : { quota }),
                ...(end.detail ? { detail: lineOf(end.detail) } : {}),
              },
            },
          ]
        : [
            { type: "exec.sealed" as const, ...ids, data: { treeSha: end.treeSha } },
            {
              type: "node.completed" as const,
              ...ids,
              data: { port: state.run.nodes[nodeKey(scope, node.id)]!.port! },
            },
          ]),
      { type: "actor.finished", ...ids, actorId: `actor-${execId}`, data: {} },
      {
        type: "usage.reported",
        scope,
        nodeId: node.id,
        data: { tokens: end.tokens, costUsd: end.costUsd, station: node.station },
      },
    ]);
  });

/** Seals an AI that submitted before a restart; the part may refuse the work (REPORT 3a-9). */
const finishAi = (
  plan: Plan,
  cast: Cast,
  state: EngineState,
  scope: ReadonlyArray<Seg>,
  node: Node<"ai">,
  execId: string,
): Step =>
  Effect.gen(function* () {
    // As it ran, not as the role would start now: the switch may be over (§3).
    const binding = yield* boundTo(state, cast, node, execId);
    yield* ensureFence;
    const out = yield* (yield* AiExecutor).seal({
      scope,
      state,
      node,
      binding,
      timeoutMs: node.timeoutMs,
      execId,
      inputTreeSha: treeFor(plan, state, scope, "work"),
    });
    yield* endAi(
      state,
      scope,
      node,
      execId,
      binding,
      // Only the values each outcome owns (drive-cancel audit B2).
      "rejected" in out
        ? { failure: out.rejected, sealRefused: true, detail: out.detail, tokens: 0, costUsd: 0 }
        : { treeSha: out.treeSha, tokens: out.tokens, costUsd: out.costUsd },
    );
  });

/**
 * Ends the actor of an attempt another writer failed (R2-N1): only when the log says this
 * attempt failed and its actor is still active, so it is written at most once.
 */
const closeFailedActor = (
  state: EngineState,
  scope: ReadonlyArray<Seg>,
  nodeId: string,
  execId: string,
  ids: {
    readonly scope: ReadonlyArray<Seg>;
    readonly nodeId: string;
    readonly execId: string;
    readonly actorId: string;
  },
) =>
  Effect.gen(function* () {
    const now = yield* catchUp(state);
    const view = now.run.nodes[nodeKey(scope, nodeId)];
    if (view?.execId !== execId || view.status !== "failed") return;
    if (now.run.actors[ids.actorId]?.active !== true) return;
    yield* write(now.run.runId, [{ type: "actor.finished", ...ids, data: {} }]);
  });

const startAi = (
  plan: Plan,
  cast: Cast,
  state: EngineState,
  d: Extract<Decision, { readonly _tag: "StartAi" }>,
): Step =>
  Effect.gen(function* () {
    const { scope, nodeId } = d.at;
    const node = plan.ir.nodes[nodeId] as Node<"ai">;
    const runId = state.run.runId;
    const { execId } = d;
    const ids = { scope, nodeId, execId, actorId: `actor-${execId}` };
    const binding = yield* boundTo(state, cast, node, execId);
    const store = yield* Effect.context<Store>();
    const ledger = yield* Effect.serviceOption(QuotaLedger);
    // One instant ends the attempt, for the broker and for the part (m4-parallel.md §11).
    const deadline = (yield* Clock.currentTimeMillis) + node.timeoutMs;
    // The run can move on between the claim and this row (a cancel): a refusal, rule (iii).
    yield* openExecution({
      execId,
      runId,
      nodeId,
      scope,
      ports: node.portJsonSchemas,
      maxSchemaFailures: 2,
      expiresAt: deadline,
    }).pipe(
      Effect.catch((error) =>
        REFUSALS.has(error._tag)
          ? Effect.fail(new Refused({ reason: error._tag }))
          : Effect.die(error),
      ),
    );
    const capability = yield* (yield* Secrets).capability(execId);
    const out = yield* Effect.scoped(
      Effect.gen(function* () {
        // §13: the broker is another writer; its writes carry no driver's fence.
        const broker = yield* (yield* BrokerHost)
          .open(execId, capability)
          .pipe(
            Effect.updateContext((context: Context.Context<Scope.Scope>) =>
              Context.omit(DriveFence)(context),
            ),
          );
        // Audit B2: the AI starts only if the run and this attempt still run; a cancel that
        // came in since the claim spends nothing (rule (iii) folds again). Audit R2-N1: the
        // input is read first, so this is the last look before the start.
        const input = yield* inputOf(
          state,
          plan,
          cast,
          scope,
          node,
          d.inputTreeSha,
          binding.vendor,
        );
        const now = yield* catchUp(state);
        const view = now.run.nodes[nodeKey(scope, nodeId)];
        if (now.run.status !== "running" || view?.status !== "running" || view.execId !== execId) {
          return yield* new Refused({ reason: "the run moved on before the AI started" });
        }
        yield* ensureFence;
        // Addendum 2 R2-N2: the AI runs only while its attempt does. Once the run ends or a
        // join cancels it, the driver interrupts this fiber, which stops its box, and no end
        // is written: its usage came in as observations. A lost lease does the same.
        return yield* (yield* AiExecutor).run({
          scope,
          node,
          // Audit N2: only the run's own instructions, never an inherited property.
          instruction: Object.hasOwn(plan.instructions, node.executorId)
            ? plan.instructions[node.executorId]
            : undefined,
          input,
          binding,
          timeoutMs: node.timeoutMs,
          deadline,
          execId,
          inputTreeSha: d.inputTreeSha,
          capability,
          broker,
          state: now,
          // The part reports; the driver writes (Layers never write events, §4-2).
          observe: (o) =>
            (o._tag === "usage"
              ? write(runId, [
                  {
                    type: "usage.reported",
                    scope,
                    nodeId,
                    data: { tokens: o.tokens, costUsd: o.costUsd, station: node.station },
                  },
                ])
              : o._tag === "activity"
                ? write(runId, [
                    {
                      type: "actor.activity",
                      ...ids,
                      // An absent gist80 is dropped when the event is stored.
                      data: { toolKind: o.toolKind, gist80: o.gist80 },
                    },
                  ])
                : observeQuota(runId, { scope, nodeId, execId }, o.observation).pipe(
                    Effect.tap((kept) =>
                      kept !== undefined && Option.isSome(ledger)
                        ? ledger.value.observe(kept)
                        : Effect.void,
                    ),
                  )
            ).pipe(
              // An observation after the run moved on (ended, cancelled) is dropped.
              Effect.catchTag("Refused", () => Effect.void),
              Effect.provide(store),
            ),
        });
      }),
    );
    // Rule (ii): the log decides. A submission the broker sealed ends with the tree the part
    // froze at submit (REPORT 3a-1); a failure is written only for an attempt still running,
    // or for a sealed one the part refuses (3a-9). The store refuses anything else, and the
    // next fold decides again (iii): a seal the part did not answer resumes as aiSealing.
    const after = yield* catchUp(state);
    const view = after.run.nodes[nodeKey(scope, nodeId)];
    const mine = view?.execId === execId;
    const status = mine ? view.status : undefined;
    // Audit B2 (drive-cancel): only the values each outcome owns are copied; a part's
    // extra field (a sealRefused) is never passed on. Only finishAi marks a seal's refusal.
    const used = { tokens: out.tokens, costUsd: out.costUsd };
    const usage = write(runId, [
      {
        type: "usage.reported",
        scope,
        nodeId,
        data: { ...used, station: node.station },
      },
    ]);
    if (out._tag === "submitted" && status === "sealing") {
      yield* endAi(after, scope, node, execId, binding, { treeSha: out.treeSha, ...used });
    } else if (out._tag === "failed" && (status === "running" || status === "sealing")) {
      // Audit B3 (drive-cancel): a submission that came in first wins over the failure
      // (the store refuses it); the run's usage still counts, once, and the actor's end
      // comes with the seal. Round 2 R2-N1: when the broker failed the attempt after the
      // last read instead (schema_unmet), no seal comes, so the actor ends here, once.
      yield* endAi(after, scope, node, execId, binding, {
        failure: out.failure,
        detail: out.detail,
        ...used,
      }).pipe(
        Effect.catchTag("Refused", (refused) =>
          usage.pipe(
            Effect.andThen(closeFailedActor(state, scope, nodeId, execId, ids)),
            Effect.catchTag("Refused", () => Effect.void),
            Effect.andThen(Effect.fail(refused)),
          ),
        ),
      );
    } else if (status === "failed" || (out._tag === "submitted" && status === "running")) {
      // Audit B3: the broker failed this attempt already (schema_unmet); audit B5: the part
      // says it submitted and the broker took nothing. Either way the actor ended and its
      // usage counts; the second is the part's defect, never a lease_lost to retry. A cancel
      // ended the actor itself.
      yield* write(runId, [
        ...(after.run.actors[ids.actorId]?.active === true
          ? [{ type: "actor.finished" as const, ...ids, data: {} }]
          : []),
        {
          type: "usage.reported",
          scope,
          nodeId,
          data: { tokens: out.tokens, costUsd: out.costUsd, station: node.station },
        },
      ]);
      if (status === "running") {
        return yield* ownDefect(`AI '${nodeId}' submitted nothing`);
      }
    }
  });

const runTool = (
  plan: Plan,
  state: EngineState,
  scope: ReadonlyArray<Seg>,
  node: Node<"tool">,
  treeSha: string,
): Step =>
  Effect.gen(function* () {
    const runId = state.run.runId;
    const nodeId = node.id;
    const key = {
      checkId: node.checkId,
      checkSpecDigest: checkSpecOf(plan, node.checkId, scope),
      toolchainDigest: plan.env.toolchainDigest,
      depsDigest: plan.env.depsDigest,
      treeSha,
      baseTreeSha: plan.env.baseTreeSha,
      mode: plan.mode,
    };
    // B12, §4-4: a pass cached under the same six keys (W0b-N5 makes the digest the check's
    // content) stands for this check, fresh or resumed; the runner is not called.
    const hit = yield* Effect.orDie(lookupProof(key));
    const cached = Option.isSome(hit);
    if (!cached) yield* ensureFence;
    const out = cached
      ? { _tag: "exited" as const, port: "pass" }
      : yield* (yield* ToolRunner).check({
          scope,
          state,
          node,
          treeSha,
          baseTreeSha: plan.env.baseTreeSha,
        });
    if (out._tag === "failed") {
      // §12-1: the output of a check that ran and failed goes in too, before its end.
      return yield* write(runId, [
        ...(out.report === undefined
          ? []
          : [
              {
                type: "artifact.created" as const,
                scope,
                nodeId,
                data: { artifact: out.report },
              },
            ]),
        { type: "node.failed", scope, nodeId, data: { failure: out.failure } },
      ]);
    }
    // Audit B3: only a port of the check's own map counts, and D3 makes those pass, fail and
    // inconclusive; anything else is the runner's defect, and only an explicit pass proves.
    const port = out.port as "pass" | "fail" | "inconclusive";
    if (!Object.values(node.exitCodePortMap).includes(port)) {
      return yield* new PartDefect({ reason: `check '${nodeId}' answered '${port}'` });
    }
    const report = out.report;
    const finished = {
      checkId: node.checkId,
      status: port,
      covers: node.covers,
      ...(report === undefined ? {} : { reportId: report.artifactId }),
    } as const;
    // §2-4: the result, its proof and the completion go in one transaction.
    yield* (yield* WriteSql)
      .withTransaction(
        Effect.gen(function* () {
          // §12-1: the report goes in before the result that names it.
          yield* write(runId, [
            ...(report === undefined
              ? []
              : [{ type: "artifact.created" as const, scope, nodeId, data: { artifact: report } }]),
            { type: "check.finished", scope, nodeId, data: finished },
          ]);
          // W0c-A-B5: a shadow's pass is no evidence, nor a cached one for the main line.
          if (port === "pass" && !inShadow(scope)) {
            // REPORT 3b-1: a reused pass names the run and seq it stands on.
            yield* Effect.orDie(
              recordProof(
                runId,
                key,
                "source",
                node.covers,
                Option.match(hit, {
                  onNone: () => undefined,
                  onSome: ({ runId: from, seq }) => ({ runId: from, seq }),
                }),
              ),
            );
          }
          yield* write(runId, [{ type: "node.completed", scope, nodeId, data: { port } }]);
        }),
      )
      .pipe(
        Effect.catch((error) =>
          error._tag === "Refused" ? Effect.fail(error) : Effect.die(error),
        ),
      );
  });

/** Who both made and reviewed what a Gate at `scope` shows, from the run's log. */
const sharedVendorsAt = (plan: Plan, cast: Cast, { run }: EngineState, scope: ReadonlyArray<Seg>) =>
  Effect.gen(function* () {
    const log = yield* eventsOf(run.runId, ["node.started", "exec.sealed"], run.asOfSeq);
    return sharedVendorsOf(plan.ir, cast, run, scope, log);
  });

const openGate = (
  plan: Plan,
  cast: Cast,
  claimed: EngineState,
  scope: ReadonlyArray<Seg>,
  node: Node<"gate">,
): Step =>
  Effect.gen(function* () {
    const state = yield* catchUp(claimed);
    if (state.run.status !== "running")
      return yield* new Refused({ reason: "run ended before Gate preparation" });
    const gateId = `gate_r${state.trail.gateCount + 1}`;
    const options = gateOptions(node);
    const sourceTreeSha = treeFor(plan, state, scope, "main");
    const key = acrossRounds(scope, node.id);
    const previousApprovedTreeSha = Object.values(state.run.gates).findLast(
      (g) =>
        g.approvedSource?.policyDigest === plan.policyDigest &&
        g.nodeId !== null &&
        acrossRounds(g.scope, g.nodeId) === key,
    )?.approvedSource?.treeSha;
    const desk = yield* GateDesk;
    const request = {
      scope,
      state,
      node,
      gateId,
      options,
      sourceTreeSha,
      previousApprovedTreeSha,
      policyDigest: plan.policyDigest,
    };
    yield* ensureFence;
    const { risk, diffArtifact, artifacts } =
      desk.prepare === undefined
        ? {}
        : yield* desk.prepare({
            ...request,
            baseTreeSha: plan.env.baseTreeSha,
            protectedPaths: plan.protectedPaths ?? [],
          });
    const sharedVendors = yield* sharedVendorsAt(plan, cast, state, scope);
    // All of the round, whatever branch it was in: nobody is to approve unaware of it.
    const log = yield* eventsOf(state.run.runId, [...MISSING, ...FINDINGS]);
    const missing = missingAt(plan.ir, state.run, log, undefined);
    const around = councilsAround(plan, state, scope);
    const found = findingsNow(plan.ir, state.run, [
      ...log,
      ...(yield* reconciledAt(plan, cast, state, around)),
    ]);
    // A review that left something open and has not come to speak again is one that gave no result.
    const findings = withUnheard(
      found,
      unresolvedAt(plan, state),
      closedByOthers(plan, cast, state),
    );
    yield* write(state.run.runId, [
      {
        type: "gate.opened",
        scope,
        nodeId: node.id,
        data: {
          gateId,
          options,
          sourceTreeSha,
          previousApprovedTreeSha,
          risk: risk === undefined ? undefined : withProtectedTier(risk),
          diffArtifact,
          artifacts,
          ...(sharedVendors.length === 0 ? {} : { sharedVendors }),
          ...(missing.length === 0 ? {} : { missing: listed(missing) }),
          ...(findings === undefined ? {} : { findings }),
        },
      },
      // m4-council-replay.md §4: a replay ends where a human would answer, in this very append.
      // Between two, a crash would leave it waiting on an answer the store refuses.
      ...(state.run.replay === undefined
        ? []
        : [{ type: "run.cancelled" as const, scope: [], data: {} }]),
    ]);
    const now = yield* catchUp(state);
    if (now.run.gates[gateId]?.status === "open") yield* presentAgain(plan, now);
  });

const ship = (
  plan: Plan,
  state: EngineState,
  scope: ReadonlyArray<Seg>,
  node: Node<"ship">,
): Step =>
  Effect.gen(function* () {
    // H1: a cancellation can land after the claim (also on Resume).
    const now = yield* catchUp(state);
    if (now.run.status !== "running")
      return yield* new Refused({ reason: "run ended before ship" });
    const treeSha = treeFor(plan, now, scope, "main");
    const attestations = shipAttestations(now.run, node.requiredChecks, treeSha, {
      policyDigest: plan.policyDigest,
      toolchainDigest: plan.env.toolchainDigest,
      depsDigest: plan.env.depsDigest,
      checkSpecDigests: plan.checkSpecDigests,
    });
    const runId = now.run.runId;
    if (attestations !== undefined) yield* ensureFence;
    const data =
      attestations === undefined
        ? { port: "blocked" as const }
        : yield* (yield* Shipper).ship({
            scope,
            state: now,
            node,
            treeSha,
            runId,
            attestations,
            baseTreeSha: plan.env.baseTreeSha,
            policyDigest: plan.policyDigest,
            env: plan.env,
            checkSpecDigests: plan.checkSpecDigests,
          });
    yield* write(runId, [
      { type: "ship.completed", scope, nodeId: node.id, data },
      { type: "node.completed", scope, nodeId: node.id, data: { port: data.port } },
    ]);
  });

/**
 * Ends an AI a crash cut off before it submitted. One its account rejected, and did not let
 * on again, was cut by its quota, in a run that recorded what to do with that (m4-quota-switch.md §3).
 */
const endCutOff = (
  cast: Cast,
  state: EngineState,
  scope: ReadonlyArray<Seg>,
  node: Node<"ai">,
  execId: string,
): Step =>
  Effect.gen(function* () {
    const binding = yield* boundTo(state, cast, node, execId);
    const failure =
      state.trail.quota === undefined
        ? "lease_lost"
        : lossOf(yield* eventsOf(state.run.runId, ["quota.observed"]), execId, binding);
    yield* endAi(state, scope, node, execId, binding, { failure, tokens: 0, costUsd: 0 });
  });

/** Executes a move decide found claimed but unfinished (§4-4). */
const resume = (
  plan: Plan,
  cast: Cast,
  state: EngineState,
  d: Extract<Decision, { readonly _tag: "Resume" }>,
): Step => {
  const { scope } = d.at;
  const node = plan.ir.nodes[d.at.nodeId]!;
  switch (d.phase) {
    case "aiRunning":
      // D16: an AI cut off before it submitted is not run again on its own. Its actor ends
      // too (REPORT 3a-3); the usage it observed is in the log already.
      return endCutOff(cast, state, scope, node as Node<"ai">, d.execId!);
    case "aiSealing":
      return finishAi(plan, cast, state, scope, node as Node<"ai">, d.execId!);
    case "toolRunning":
      return runTool(plan, state, scope, node as Node<"tool">, treeFor(plan, state, scope, "work"));
    case "gateOpening":
      return openGate(plan, cast, state, scope, node as Node<"gate">);
    case "shipping":
      return ship(plan, state, scope, node as Node<"ship">);
  }
};

export type Move = Exclude<Decision, { readonly _tag: "Emit" }>;

/** Executes one move, claimed already, to its end. */
export const execute = (plan: Plan, cast: Cast, state: EngineState, d: Move): Step => {
  switch (d._tag) {
    case "StartAi":
      return startAi(plan, cast, state, d);
    case "StartTool":
      return runTool(
        plan,
        state,
        d.at.scope,
        plan.ir.nodes[d.at.nodeId] as Node<"tool">,
        d.treeSha,
      );
    case "OpenGate":
      return openGate(plan, cast, state, d.at.scope, plan.ir.nodes[d.at.nodeId] as Node<"gate">);
    case "Ship":
      return ship(plan, state, d.at.scope, plan.ir.nodes[d.at.nodeId] as Node<"ship">);
    case "ExpandMap":
      return Effect.gen(function* () {
        yield* ensureFence;
        const map = plan.ir.maps[d.mapId]!;
        const found = yield* (yield* MapSource).keys({
          ...d,
          state,
          map,
          baseTreeSha: plan.env.baseTreeSha,
        });
        // §3-4: each once, in code-unit order. Never a part of them alone (m4-parallel.md §12).
        const keys = [...new Set(found)].toSorted();
        if (keys.length > map.maxItems) {
          return yield* ownDefect(
            `map '${d.mapId}' has ${keys.length} items, more than its maxItems ${map.maxItems}`,
          );
        }
        yield* write(state.run.runId, [
          { type: "map.expanded", scope: d.scope, nodeId: d.mapId, data: { keys } },
        ]);
      });
    case "Resume":
      return resume(plan, cast, state, d);
    case "Await":
      return presentAgain(plan, state);
  }
};

/** Presents a waiting run's open Gate again, as after a restart (§4-4; idempotent). */
const presentAgain = (plan: Plan, state: EngineState): Step =>
  Effect.gen(function* () {
    const [gateId, gate] = Object.entries(state.run.gates).find(([, g]) => g.status === "open")!;
    const node = plan.ir.nodes[gate.nodeId!] as Node<"gate">;
    yield* ensureFence;
    yield* (yield* GateDesk).present({
      scope: gate.scope,
      state,
      node,
      gateId,
      options: gateOptions(node),
      sourceTreeSha: gate.sourceTreeSha ?? treeFor(plan, state, gate.scope, "main"),
      previousApprovedTreeSha: gate.previousApprovedTreeSha,
      risk: gate.risk,
      diffArtifact: gate.diffArtifact,
      artifacts: gate.artifacts,
      sharedVendors: gate.sharedVendors,
      missing: gate.missing,
      findings: gate.findings,
      policyDigest: plan.policyDigest,
    });
  });
