import { Clock, Effect, Fiber, Layer, Option } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { canonicalJson, compileGraph } from "../ir/dsl.ts";
import type { Cast, DoctorDiagnostic, Flow, GraphIR, RepoPolicy } from "../ir/types.ts";
import type { RunState } from "../reducer/types.ts";
import { formatUlid } from "../schema/event.ts";
import type { Attestation, DurableEvent } from "../schema/types.ts";
import { readSseUntilTerminal, verifySimulationOutcome } from "./observe.ts";
import { referenceCast, referencePipeline, referenceRepoPolicy } from "./reference.ts";
import { scriptLayer } from "./script.ts";
import { type Bells, readRunEvents } from "../store/events.ts";
import { lookupProof } from "../store/proof-cache.ts";
import type { ReadSql, WriteSql } from "../store/sql.ts";
import { FACTORY_ROUTER_CONFIG, factoryApiLayer } from "../stream/server.ts";
import { drive } from "../engine/drive.ts";
import { policyDigestOf } from "../engine/plan.ts";
import { reopenRun, startRun } from "../engine/start.ts";
import { PartDefect, ToolRunner } from "../engine/services.ts";
import type { EngineState } from "../engine/trail.ts";

export { referenceCast, referencePipeline, referenceRepoPolicy } from "./reference.ts";
export {
  postGateAnswer,
  readSseUntilTerminal,
  submitPortViaMcp,
  verifySimulationOutcome,
} from "./observe.ts";

interface SimulationReport {
  readonly runId: string;
  readonly graphDigest: string;
  readonly doctorDiagnostics: ReadonlyArray<DoctorDiagnostic>;
  readonly asOfSeq: number;
  readonly sseEventCount: number;
  readonly sseMatchesSnapshot: boolean;
  readonly supersededNodeCount: number;
  readonly supersededGateCount: number;
  readonly supersededGateIds: ReadonlyArray<string>;
  readonly proofCacheChecks: {
    readonly round1CachedHit: boolean;
    readonly round2NewTreeMiss: boolean;
    readonly round2RecordedHit: boolean;
  };
  readonly attestations: ReadonlyArray<Attestation>;
  readonly usage: RunState["usage"];
  readonly shipPort: "shipped" | "conflict" | "blocked" | "none";
  readonly finalStatus: RunState["status"];
}

/** The simulator's base tree (the toolchain comes from its ToolRunner). */
const BASE_TREE = "base-tree-0";

type Store = WriteSql | ReadSql | Bells;

let defaultRunSeq = 0;

/**
 * Dynamically interprets any valid compiled `GraphIR` against `Cast` and
 * `RepoPolicy` over real SQLite, `submitBrokerLayer` `/mcp`, and `FactoryApi` HTTP/SSE.
 */
export const simulatePipeline = (
  options: {
    readonly runId?: string;
    readonly pipeline?: Flow;
    readonly cast?: Cast;
    readonly policy?: RepoPolicy;
  } = {},
): Effect.Effect<SimulationReport, PartDefect, WriteSql | ReadSql | Bells> =>
  Effect.gen(function* () {
    const flow = options.pipeline ?? referencePipeline;
    const cast = options.cast ?? referenceCast;
    const policy = options.policy ?? referenceRepoPolicy;
    const ir = yield* compileGraph(flow).pipe(
      Effect.mapError((err) => new PartDefect({ reason: err.message })),
    );
    const now = yield* Clock.currentTimeMillis;
    defaultRunSeq += 1;
    const runId = options.runId ?? `sim-${formatUlid(now, defaultRunSeq)}`;
    return yield* runSimulation(runId, ir, cast, policy);
  }).pipe(Effect.withSpan("fcktory.simulate"));

const readAll = (runId: string): Effect.Effect<ReadonlyArray<DurableEvent>, never, Store> =>
  Effect.gen(function* () {
    const events: Array<DurableEvent> = [];
    for (;;) {
      const page = yield* Effect.orDie(readRunEvents(runId, events.at(-1)?.seq ?? 0));
      if (page.length === 0) return events;
      events.push(...page);
    }
  });

/** Why a failed run failed, in the words the legacy simulator used, from its cause (D4). */
const failureReason = (events: ReadonlyArray<DurableEvent>, end: EngineState) => {
  const failed = events.findLast((e) => e.type === "run.failed");
  const cause = failed?.type === "run.failed" ? failed.data.cause : undefined;
  return cause?.why === "ship_blocked"
    ? `ship '${cause.nodeId}' returned ${cause.port}`
    : cause?.why === "unwired_port"
      ? `unwired non-advancing exit '${cause.port}' on node '${cause.nodeId}'`
      : `run failed: ${end.run.failure}`;
};

/**
 * The legacy report's proof-cache flags, from the log and the cache rows (D14): a check
 * outside any map passed in the first human round; and for the first such check in a
 * later round, whether this run wrote its cache row and whether the row is there.
 */
const proofChecks = (runId: string, events: ReadonlyArray<DurableEvent>) =>
  Effect.gen(function* () {
    let round1CachedHit = false;
    let later: DurableEvent | undefined;
    let laterRound: boolean | undefined;
    for (const e of events) {
      // A check's result comes right before its proof; its scope says map and round.
      if (e.type === "check.finished") {
        laterRound = e.scope.some((seg) => seg.kind === "map")
          ? undefined
          : e.scope.some((seg) => seg.kind === "loop" && seg.humanRound > 0);
      }
      // A passing check's proof comes right before its completion, in one transaction.
      if (e.type === "proof.issued" && laterRound !== undefined) {
        if (!laterRound) round1CachedHit = true;
        else later ??= e;
        laterRound = undefined;
      }
    }
    if (later?.type !== "proof.issued" || later.data.attestation.kind !== "machine_proof") {
      return { round1CachedHit, round2NewTreeMiss: false, round2RecordedHit: false };
    }
    const proof = later;
    const row = yield* Effect.orDie(
      lookupProof({ ...later.data.attestation, baseTreeSha: BASE_TREE, mode: "simulate" }),
    );
    return {
      round1CachedHit,
      round2NewTreeMiss: Option.exists(row, (r) => r.runId === runId && r.seq === proof.seq),
      round2RecordedHit: Option.isSome(row),
    };
  });

/**
 * The simulator around a run's log: the FactoryApi web handler (SSE, snapshot, Gate answers)
 * and the driver with the script's parts. Driving it on an existing log is a restart (§4-4).
 */
export const simulator = (runId: string, ir: GraphIR, cast: Cast, policy: RepoPolicy) =>
  Effect.gen(function* () {
    const ownerToken = "sim-owner-token";
    const policyDigest = yield* policyDigestOf(policy);
    const context = yield* Effect.context<Store>();
    const routes = factoryApiLayer(ownerToken).pipe(
      Layer.provideMerge(Layer.succeedContext(context)),
      Layer.provide(HttpServer.layerServices),
    );
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(routes as never, {
          disableLogger: true,
          routerConfig: FACTORY_ROUTER_CONFIG,
        }),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );
    const parts = scriptLayer({ ir, runId, policyDigest, ownerToken, handler });
    const toolchain = yield* Effect.gen(function* () {
      return yield* (yield* ToolRunner).fingerprint;
    }).pipe(Effect.provide(parts));
    // B10: a new run starts through the one entry; a run with a log comes back from it (D17).
    const [first] = yield* Effect.orDie(readRunEvents(runId, 0));
    yield* (
      first === undefined
        ? startRun({
            runId,
            graph: ir,
            cast,
            policy,
            mode: "simulate",
            env: { baseTreeSha: BASE_TREE, ...toolchain },
          })
        : reopenRun(runId, "simulate").pipe(
            // Contract audit B2: the script, the Gate answers and the report all read this
            // call's graph, cast and policy, so they must be the ones the run recorded.
            Effect.flatMap((recorded) =>
              recorded.plan.ir.graphDigest !== ir.graphDigest
                ? Effect.fail({ reason: `run '${runId}' was started on another graph` })
                : // Round two R2-B3: the record is JSON, so an option set to undefined is unset.
                  canonicalJson(recorded.cast) !== canonicalJson(JSON.parse(JSON.stringify(cast)))
                  ? Effect.fail({ reason: `run '${runId}' was started with another cast` })
                  : recorded.plan.policyDigest !== policyDigest
                    ? Effect.fail({ reason: `run '${runId}' was started under another policy` })
                    : Effect.void,
            ),
          )
    ).pipe(Effect.mapError((refused) => new PartDefect({ reason: refused.reason })));
    return {
      ownerToken,
      handler,
      // The script answers by the order parts run in, so one runs at a time.
      drive: drive(runId, "simulate", "head").pipe(
        Effect.catchTag("RunRefused", (refused) =>
          Effect.fail(new PartDefect({ reason: refused.reason })),
        ),
        Effect.provide(parts),
      ),
    };
  });

const runSimulation = (
  runId: string,
  ir: GraphIR,
  cast: Cast,
  policy: RepoPolicy,
): Effect.Effect<SimulationReport, PartDefect, Store> =>
  Effect.scoped(
    Effect.gen(function* () {
      const { ownerToken, handler, drive: driveRun } = yield* simulator(runId, ir, cast, policy);
      const sseResponse = yield* Effect.promise(() =>
        handler(
          new Request(`http://fcktory/runs/${runId}/events?after=0&ephemeral=0`, {
            headers: { authorization: `Bearer ${ownerToken}` },
          }),
        ),
      );
      const sseFiber = yield* Effect.forkChild(readSseUntilTerminal(sseResponse, runId));
      yield* Effect.yieldNow;
      const end = yield* driveRun.pipe(
        Effect.catch((err) => Fiber.interrupt(sseFiber).pipe(Effect.andThen(Effect.fail(err)))),
      );
      const events = yield* readAll(runId);
      const shipped = events.findLast((e) => e.type === "ship.completed");
      const shipPort = shipped?.type === "ship.completed" ? shipped.data.port : "none";
      if (end.run.status === "failed") {
        yield* Effect.exit(Fiber.join(sseFiber));
        return yield* Effect.fail(new PartDefect({ reason: failureReason(events, end) }));
      }
      const sseResult = yield* Fiber.join(sseFiber);
      const snapshotRes = yield* Effect.promise(() =>
        handler(
          new Request(`http://fcktory/runs/${runId}/snapshot`, {
            headers: { authorization: `Bearer ${ownerToken}` },
          }),
        ),
      );
      // B-N3: a run may end well without reaching its ship, so the port is not checked here.
      const verified = yield* verifySimulationOutcome(sseResult, snapshotRes);
      const supersededGateIds = Object.entries(verified.state.gates)
        .filter(([, g]) => g.status === "superseded")
        .map(([id]) => id);
      return {
        runId,
        graphDigest: ir.graphDigest,
        // The entry refuses a run with any (B10), so a report has none.
        doctorDiagnostics: [],
        asOfSeq: verified.asOfSeq,
        sseEventCount: sseResult.count,
        sseMatchesSnapshot: verified.sseMatchesSnapshot,
        supersededNodeCount: Object.values(verified.state.nodes).filter(
          (n) => n.status === "superseded",
        ).length,
        supersededGateCount: supersededGateIds.length,
        supersededGateIds,
        proofCacheChecks: yield* proofChecks(runId, events),
        attestations: verified.state.attestations,
        usage: verified.state.usage,
        shipPort,
        finalStatus: verified.state.status,
      };
    }),
  );
