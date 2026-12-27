import { Data, Effect, Option } from "effect";
import { Digest } from "effect/crypto";
import { doctor } from "../ir/doctor.ts";
import { checkSpecDigestOf } from "../ir/dsl.ts";
import type { Cast, GraphIR, RepoPolicy } from "../ir/types.ts";
import type { QuotaSettings } from "../quota/choose.ts";
import type { DurableEvent, RunReplay } from "../schema/types.ts";
import { append, type Bells, readRunEvents, readSnapshot } from "../store/events.ts";
import type { ReadSql, WriteSql } from "../store/sql.ts";
import { type Plan, policyDigestOf, preparePlan } from "./plan.ts";
import { isRefRunId } from "../tree/git-args.ts";
import { ToolRunner } from "./services.ts";

/*
 * The one way a run starts or comes back (docs/design/m2-contract.md §1 D17, table 9;
 * W0c audit B10): doctor, then the Plan's rules for the mode (D3, D19 and the rest of
 * preparePlan), then run.created records the graph, cast, policy and trees, and the driver
 * works from those alone. A restart, in this process or another, rebuilds the same Plan
 * from run.created and checks it again.
 */

export class RunRefused extends Data.TaggedError("RunRefused")<{
  readonly reason: string;
  /** With `lease_expired`: the number of the lease that ran out. */
  readonly generation?: number;
  readonly code?:
    | "lease_held"
    /** Another took the run since the lease it was to be taken on from. */
    | "lease_taken"
    /** The lease ran out and nobody took it: the run may be taken on. */
    | "lease_expired"
    | "invalid_spec"
    | "toolchain_mismatch"
    | "not_found"
    | "mode_mismatch"
    | "policy_mismatch"
    | "exists";
}> {}

type RunCreated = Extract<DurableEvent, { readonly type: "run.created" }>;

interface RunSpec {
  readonly runId: string;
  readonly graph: GraphIR;
  readonly cast: Cast;
  readonly policy: RepoPolicy;
  readonly mode: "simulate" | "live";
  readonly env: Plan["env"];
  /** executorId -> its instruction template, pinned by the template's SHA-256 (§12-1). */
  readonly instructions?: Readonly<
    Record<string, { readonly template: string; readonly digest: string }>
  >;
  /** What to do when a quota runs out (m4-quota-switch.md §2); a run without it only fails. */
  readonly quota?: QuotaSettings;
  /** The review settings the graph was made by (m4-council-replay.md §7); it is run by them. */
  readonly review?: RunCreated["data"]["review"];
  /** What a replay is of (m4-council-replay.md §4); its source is recorded as its parent. */
  readonly replay?: RunReplay;
}

type Store = WriteSql | ReadSql | Bells;

/**
 * The env a run records (REPORT 3b-3): the fingerprint of the ToolRunner that will drive
 * it, so a caller builds the runner before it starts the run; drive refuses a run whose
 * recorded env is not its runner's.
 */
export const runnerEnv = (baseTreeSha: string): Effect.Effect<Plan["env"], never, ToolRunner> =>
  Effect.gen(function* () {
    const { toolchainDigest, depsDigest } = yield* (yield* ToolRunner).fingerprint;
    return { baseTreeSha, toolchainDigest, depsDigest };
  });

/** D15: run ids appear in URLs, branch names and logs; "." and ".." would be path steps. */
const RUN_ID = /^[A-Za-z0-9._-]{1,128}$/;

/** Reject a name unusable by a live Gate or Shipper before the CLI allocates resources. */
export const invalidRefRunId = (id: string, graph: GraphIR) =>
  !isRefRunId(id) &&
  Object.values(graph.nodes).some((node) => node.kind === "gate" || node.kind === "ship");

/** A review answers of a finding by an id of 300 characters at most, that its run and step name. */
const REVIEWER_NAME = 140;

/** The Plan a spec runs under, or why it may not run; `fcktory replay` asks before it starts. */
export const checked = (spec: Omit<RunSpec, "runId">) =>
  Effect.gen(function* () {
    const diagnostics = doctor(spec.graph, spec.cast, spec.policy);
    if (diagnostics.length > 0) {
      return yield* new RunRefused({
        code: "invalid_spec",
        reason: `doctor failed: ${diagnostics[0]!.code}`,
      });
    }
    // Every wait up to switchAfter is one the run may make (m4-quota-switch.md §2).
    if (spec.quota !== undefined && spec.quota.switchAfterMs > spec.quota.waitUpToMs) {
      return yield* new RunRefused({
        code: "invalid_spec",
        reason: "quota.switchAfterMs is longer than quota.waitUpToMs",
      });
    }
    const long = Object.values(spec.graph.nodes).find(
      ({ id, station }) => station === "council_room" && id.length > REVIEWER_NAME,
    );
    if (spec.review !== undefined && long !== undefined) {
      return yield* new RunRefused({
        code: "invalid_spec",
        reason: `a review's step has a name of more than ${REVIEWER_NAME} characters, too long to be answered by: ${long.id.slice(0, 40)}…`,
      });
    }
    // W0b-N5: a tool's checkSpecDigest is what compileGraph computes from its content; a
    // graph edited by hand to say otherwise could share another check's cached proof.
    for (const id of Object.keys(spec.graph.nodes).toSorted()) {
      const node = spec.graph.nodes[id]!;
      if (node.kind === "tool" && node.checkSpecDigest !== (yield* checkSpecDigestOf(node))) {
        return yield* new RunRefused({
          code: "invalid_spec",
          reason: `plan rejected: CHECK_SPEC_DIGEST_MISMATCH on '${id}'`,
        });
      }
    }
    // §12-1: an instruction is the template its digest pins; a live AI needs one.
    const instructions = spec.instructions ?? {};
    for (const executorId of Object.keys(instructions).toSorted()) {
      const { template, digest } = instructions[executorId]!;
      if ((yield* sha256(template)) !== digest) {
        return yield* new RunRefused({
          code: "invalid_spec",
          reason: `the instruction for executor '${executorId}' does not match its digest`,
        });
      }
    }
    if (spec.mode === "live") {
      // Audit N2: own keys only, and the first missing executor by name, whatever the
      // graph's order.
      const missing = Object.values(spec.graph.nodes)
        .flatMap((node) =>
          node.kind === "ai" && !Object.hasOwn(instructions, node.executorId)
            ? [node.executorId]
            : [],
        )
        .toSorted()[0];
      if (missing !== undefined) {
        return yield* new RunRefused({
          code: "invalid_spec",
          reason: `no instruction for executor '${missing}'`,
        });
      }
    }
    const policyDigest = yield* policyDigestOf(spec.policy);
    const plan = preparePlan(spec.graph, policyDigest, spec.env, spec.mode);
    if (!("ir" in plan)) {
      return yield* new RunRefused({
        code: "invalid_spec",
        reason: `plan rejected: ${plan.rule} on '${plan.nodeId}'`,
      });
    }
    return {
      ...plan,
      protectedPaths: spec.policy.protectedPaths,
      reviewIndependence: spec.policy.reviewIndependence,
      instructions: Object.fromEntries(
        Object.entries(instructions).map(([id, { template }]) => [id, template]),
      ),
    };
  });

const sha256 = (text: string): Effect.Effect<string> =>
  Effect.gen(function* () {
    const digest = yield* Digest.Digest;
    return yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(text));
  }).pipe(Effect.orDie, Effect.provide(Digest.layerWebCrypto));

/** Checks a run and records it (run.created, run.started); the driver takes what it returns. */
export const startRun = (
  spec: RunSpec,
): Effect.Effect<{ readonly plan: Plan; readonly cast: Cast }, RunRefused, Store> =>
  Effect.gen(function* () {
    if (!RUN_ID.test(spec.runId) || spec.runId === "." || spec.runId === "..") {
      return yield* new RunRefused({
        code: "invalid_spec",
        reason: `invalid run id '${spec.runId}'`,
      });
    }
    // Contract audit B6: the run works from its own copy; the caller's objects can change
    // afterwards without changing what was checked and recorded (drive reads the record).
    const own = structuredClone(spec);
    const plan = yield* checked(own);
    if (own.mode === "live" && invalidRefRunId(own.runId, plan.ir)) {
      return yield* new RunRefused({
        code: "invalid_spec",
        reason: `invalid run id for Git refs '${own.runId}'`,
      });
    }
    yield* append(own.runId, [
      {
        type: "run.created",
        scope: [],
        data: {
          graph: own.graph,
          mode: own.mode,
          cast: own.cast,
          policy: own.policy as unknown as Readonly<Record<string, unknown>>,
          policyDigest: plan.policyDigest,
          env: own.env,
          ...(own.instructions === undefined ? {} : { instructions: own.instructions }),
          ...(own.quota === undefined ? {} : { quota: own.quota }),
          ...(own.review === undefined ? {} : { review: own.review }),
          ...(own.replay === undefined
            ? {}
            : { parentRunId: own.replay.sourceRunId, replay: own.replay }),
        },
      },
      { type: "run.started", scope: [], data: {} },
    ]).pipe(
      // An existing run is refused; any other failure of the store is a defect.
      Effect.catch((error) =>
        error._tag === "RunExists"
          ? Effect.fail(new RunRefused({ code: "exists", reason: `run '${own.runId}' exists` }))
          : Effect.die(error),
      ),
    );
    return { plan, cast: own.cast };
  });

/**
 * Whether the reviews of a run are recorded in the one version known here: its settings (`v`)
 * and all that was found so far. What reads the log checks no schema, so a rule of another
 * version would be taken for this one's.
 */
const isReviewKnown = (runId: string, v: number) =>
  Effect.gen(function* () {
    let isKnown = v === 1;
    for (let after = 0; isKnown;) {
      const page = yield* Effect.orDie(readRunEvents(runId, after));
      if (page.length === 0) break;
      after = page.at(-1)!.seq;
      isKnown = page.every((e) => e.type !== "findings.reconciled" || e.data.v === 1);
    }
    return isKnown;
  });

/**
 * Rebuilds a recorded run's Plan and cast from its run.created, checking them again. The
 * caller says which mode it drives: the simulator never opens a live run (contract audit B1).
 */
export const reopenRun = (
  runId: string,
  mode: "simulate" | "live",
): Effect.Effect<{ readonly plan: Plan; readonly cast: Cast }, RunRefused, Store> =>
  Effect.gen(function* () {
    const [first] = yield* Effect.orDie(readRunEvents(runId, 0));
    if (first?.type !== "run.created") {
      return yield* new RunRefused({
        code: "not_found",
        reason: `run '${runId}' was never created`,
      });
    }
    const recorded = first.data;
    // The store refuses by the snapshot's mark, decide by the log's: both must have it, or none.
    const kept = Option.getOrUndefined(yield* Effect.orDie(readSnapshot(runId)))?.state.replay;
    if ((kept === undefined) !== (recorded.replay === undefined)) {
      return yield* new RunRefused({
        reason: `run '${runId}' does not agree with its log on whether it is a replay`,
      });
    }
    if (recorded.mode !== mode) {
      return yield* new RunRefused({
        code: "mode_mismatch",
        reason: `run '${runId}' was started ${recorded.mode}, not ${mode}`,
      });
    }
    if (recorded.review !== undefined && !(yield* isReviewKnown(runId, recorded.review.v))) {
      return yield* new RunRefused({
        reason: `run '${runId}' recorded its reviews in a version this fcktory does not know; go on with the version that wrote it`,
      });
    }
    const spec = {
      graph: recorded.graph as GraphIR,
      cast: recorded.cast as Cast,
      policy: recorded.policy as unknown as RepoPolicy,
      mode: recorded.mode,
      env: recorded.env,
      ...(recorded.instructions === undefined ? {} : { instructions: recorded.instructions }),
      ...(recorded.quota === undefined ? {} : { quota: recorded.quota }),
    };
    const plan = yield* checked(spec);
    if (plan.policyDigest !== recorded.policyDigest) {
      return yield* new RunRefused({
        code: "policy_mismatch",
        reason: `run '${runId}' recorded another policy digest`,
      });
    }
    return { plan, cast: spec.cast };
  });
