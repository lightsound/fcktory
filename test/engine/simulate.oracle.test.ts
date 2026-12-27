import { createHash } from "node:crypto";
import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import { Effect, Fiber, Layer, Option, Result, Tracer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { canonicalJson, compileGraph } from "../../src/ir/dsl.ts";
import type { Cast } from "../../src/ir/types.ts";
import { initialRunState } from "../../src/reducer/reduce-run.ts";
import type { RunState } from "../../src/reducer/types.ts";
import { append, type Bells, readSnapshot } from "../../src/store/events.ts";
import { openExecution } from "../../src/store/executions.ts";
import { ReadSql, type WriteSql } from "../../src/store/sql.ts";
import { factoryApiLayer } from "../../src/stream/server.ts";
import { withStore } from "../support/harness.ts";
import { type SimPlan, simPlanInput, STRICT_OBJ } from "../support/sim-plans.ts";
import { created } from "../support/created.ts";

/** effect/testing/TestClock's warning, word for word. */
const TEST_CLOCK_WARNING =
  "A test is using time, but is not advancing the test clock, which may result in the " +
  "test hanging. Use TestClock.adjust to manually advance the time.";

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

const simPlans: ReadonlyArray<SimPlan> = [
  { name: "happy-path" },
  { name: "consecutive-default-runs" },
  { name: "non-anthropic-cast" },
  { name: "standalone-tool" },
  { name: "loop-on-exhausted" },
  { name: "loop-exhausted-no-handler" },
  { name: "ship-blocked-fails" },
  { name: "public-repo-blocked" },
  { name: "invalid-pipeline" },
  { name: "rich-schema-and-custom-port" },
  { name: "shadow-and-par-variants" },
  { name: "gate-variants" },
  { name: "loop-around-par-tiebreak" },
  { name: "unwired-failure-tool" },
  { name: "empty-ports-error" },
  { name: "map-tool-only" },
  { name: "round2-same-check-recorded" },
  { name: "unreached-ship-on-fail-branch" },
  { name: "par-all-unhandled-fail-halts" },
];

const simModel = (plan: SimPlan) => {
  switch (plan.name) {
    case "happy-path":
      return {
        ok: true,
        runId: "sim-run-1",
        // Re-pinned for W0b-N5: tools carry their command and a computed checkSpecDigest.
        graphDigest: "6c02307204e5eccd6caf3cd1b79464a332f84e722dcc636c947a2239ac27d106",
        finalStatus: "completed",
        shipPort: "shipped",
        // 215 → 212 at W0c stage 0: findings.reconciled is no longer emitted (D9).
        asOfSeq: 212,
        sseEventCount: 212,
        sseMatchesSnapshot: true,
        supersededNodeCount: 14,
        supersededGateCount: 2,
        supersededGateIds: ["gate_r1", "gate_r2"],
        doctorDiagnostics: [],
        proofCacheChecks: {
          round1CachedHit: true,
          round2NewTreeMiss: true,
          round2RecordedHit: true,
        },
        attestations: [
          { kind: "machine_proof", treeSha: "tree-r1-2", checkId: "vp-check" },
          { kind: "machine_proof", treeSha: "tree-r1-2", checkId: "ast-audit" },
          { kind: "machine_proof", treeSha: "tree-r2-1", checkId: "vp-check" },
          { kind: "machine_proof", treeSha: "tree-r2-1", checkId: "ast-audit" },
          { kind: "machine_proof", treeSha: "tree-r3-1", checkId: "vp-check" },
          { kind: "machine_proof", treeSha: "tree-r3-1", checkId: "ast-audit" },
          { kind: "human_approval", gateId: "gate_r3", treeSha: "tree-r3-1" },
        ],
        tokens: 130,
        costUsd: 0.13,
        gates: { gate_r1: "superseded", gate_r2: "superseded", gate_r3: "resolved" },
        gatePorts: ["pushback", "amend", "approve"],
        gateSourceTrees: ["tree-r1-2", "tree-r2-1", "tree-r3-1"],
        everyEdgeInIr: true,
        allExecsSealedWithPortSchemas: true,
        allHarnessesMatchCast: true,
        allGatesViaHttp: true,
        stdoutQuiet: true,
        // Re-pinned once at W0c stage 0 (D9, and AI attempt = retry number per blueprint §3-2);
        // the old sequence minus exactly those changes equals the new one (ledger §12).
        // Re-pinned for audit B6 (execId `${runId}:x${n}:${nodeId}`); with the old execId the
        // digest is the stage-0 one again (ledger §18).
        // Re-pinned for the contract commit: run.created records cast, policy, mode and env
        // (D17), and checkSpecDigest is computed from the check's content (W0b-N5). Compared
        // event by event with m2-w0c, those are the only differences (ledger §19).
        eventsDigest: "2a98ba1d9b13c5741f8ce560da1fe3a61c0cee9d326172aa525b1a590a5c8630",
        castRoles: 6,
        allSubAccountIdsPrefixed: true,
        allModelsPresent: true,
        policyVisible: "private",
        policyRequireZdr: true,
      };
    case "consecutive-default-runs":
      return {
        ok: true,
        distinctUlids: true,
        bothCompleted: true,
      };
    case "non-anthropic-cast":
      return {
        ok: true,
        finalStatus: "completed",
        harnesses: ["codex"],
        noClaude: true,
        everyEdgeInIr: true,
        allExecsSealedWithPortSchemas: true,
      };
    case "standalone-tool":
      return {
        ok: true,
        finalStatus: "completed",
        shipPort: "none",
        sseMatchesSnapshot: true,
        attestationCount: 1,
        execCount: 0,
        proofCacheChecks: {
          round1CachedHit: true,
          round2NewTreeMiss: false,
          round2RecordedHit: false,
        },
      };
    case "loop-on-exhausted":
      return {
        ok: true,
        finalStatus: "completed",
        harnesses: ["codex"],
        everyEdgeInIr: true,
        traversedEdges: [
          { id: "e1", isBack: true },
          { id: "e2", isBack: false },
          { id: "e11", isBack: false },
          { id: "e5", isBack: true },
          { id: "e3", isBack: false },
          { id: "e4", isBack: false },
          { id: "e10", isBack: false },
        ],
        onExhaustedTraversed: true,
        proofCacheChecks: {
          round1CachedHit: true,
          round2NewTreeMiss: true,
          round2RecordedHit: true,
        },
      };
    case "loop-exhausted-no-handler":
      return {
        ok: false,
        tag: "PartDefect",
        hasReason: true,
      };
    case "ship-blocked-fails":
      return {
        ok: false,
        tag: "PartDefect",
        hasReason: true,
        shipBlockedRecorded: true,
        runFailedRecorded: true,
      };
    case "public-repo-blocked":
      return {
        ok: false,
        tag: "PartDefect",
        reason: "doctor failed: PUBLIC_REPO_SUBSCRIPTION_FORBIDDEN",
      };
    case "invalid-pipeline":
      return {
        ok: false,
        tag: "PartDefect",
        reason: "node bad must not declare secrets",
      };
    case "rich-schema-and-custom-port":
      return {
        ok: true,
        finalStatus: "completed",
        harnesses: ["codex", "codex"],
        // W0c stage 4 (B-B12, D3): the plan's loop repeats on fail, not inconclusive.
        toolAttemptPorts: ["fail", "pass", "pass", "pass"],
        // W0c stage 8 (D3): a tool's ports are pass, fail and inconclusive only.
        toolCustomPort: "pass",
        prefPort: "pass",
        everyEdgeInIr: true,
        allExecsSealedWithPortSchemas: true,
        sealedOutput: {
          value: "base-tree-0",
          sub: { v: 1 },
          selfOpt: { v: 1 },
          onlyNullAny: null,
          mode: "auto",
          kind: "fast",
          pair: [1, true],
          list: [],
          emptyVal: null,
          onlyNullArr: null,
          optStr: "ok",
          deep: { next: { next: { next: "ok" } } },
        },
      };
    case "shadow-and-par-variants":
      return {
        ok: true,
        finalStatus: "completed",
        everyEdgeInIr: true,
        haltedFound: true,
        wrongDoneNotRan: true,
        shadowNodes: ["mid_obs", "q_obs", "sh_fail_obs", "on_obs", "tail_obs"],
        // par_shadow_1 has a main branch, so it records its join by structure (D10).
        joinResolvedIds: ["p_halt", "par_shadow_1", "p_quorum", "p_sh_fail", "par_mp", "p_big"],
        mapExpandedIds: ["m_big", "m_in_par"],
        nestingOk: true,
        onNextCompleted: true,
      };
    case "gate-variants":
      return {
        ok: true,
        finalStatus: "completed",
        gatePorts: [
          "confirm",
          "approve",
          "pushback",
          "approve",
          "pushback",
          "approve",
          "pushback",
          "amend",
          "approve",
          "amend",
          "approve",
          "pushback",
          "approve",
          "approve",
          "approve",
          "confirm",
          "approve", // M3 §3: confirmation alone cannot authorize ship
          "approve",
          "pushback",
          "approve",
          "approve",
        ],
        everyEdgeInIr: true,
        proofCacheChecks: {
          round1CachedHit: false,
          round2NewTreeMiss: false,
          round2RecordedHit: false,
        },
      };
    case "loop-around-par-tiebreak":
      return {
        ok: true,
        finalStatus: "completed",
        everyEdgeInIr: true,
        onExhaustedTraversed: true,
      };
    case "unwired-failure-tool":
      return {
        ok: false,
        tag: "PartDefect",
        hasReason: true,
      };
    case "empty-ports-error":
      return {
        ok: false,
        tag: "PartDefect",
        hasReason: true,
      };
    case "map-tool-only":
      return {
        ok: true,
        finalStatus: "completed",
        proofCacheChecks: {
          round1CachedHit: false,
          round2NewTreeMiss: false,
          round2RecordedHit: false,
        },
      };
    case "round2-same-check-recorded":
      return {
        ok: true,
        finalStatus: "completed",
        proofCacheChecks: {
          round1CachedHit: true,
          round2NewTreeMiss: true,
          round2RecordedHit: true,
        },
      };
    case "unreached-ship-on-fail-branch":
      // W0c stage 8 (B-N3): a run that ends well without reaching its ship completes.
      return { ok: true, finalStatus: "completed", shipPort: "none" };
    case "par-all-unhandled-fail-halts":
      return {
        ok: false,
        tag: "PartDefect",
        hasReason: true,
      };
  }
};

/**
 * Real-time cut for one simulated pipeline, which only a hang reaches. A
 * healthy run takes under 0.4 s, but 2 s and then 5 s failed under mutator's
 * instrumented dry run on a loaded machine. A hanging mutant now ends as
 * Timeout rather than Killed, which mutator counts as detected, not as a gap.
 */
const SIMULATION_DEADLINE_MS = 15_000;

oracleProperty({
  id: "simulate-pipeline",
  law: {
    statement:
      "simulatePipeline dynamically interprets compiled GraphIR against Cast and RepoPolicy over real SQLite, submitBrokerLayer /mcp, and FactoryApi HTTP/SSE: emitting only real EdgeIR traversals, matching actor harnesses to Cast, routing all gates (pushback/amend/approve) through HTTP POST /gates/:gateId/answer, executing standalone tool and onExhausted flows, generating unique default runIds per run, failing with PartDefect on blocked ships or exhausted loops without handlers, and matching SSE state deeply to GET /runs/:id/snapshot.",
    authority: "M1 Phase 3 §1-3",
    limits: "Deterministic mock executor over real SQLite, MCP submit broker, and FactoryApi SSE.",
  },
  histories: simPlans,
  label: (plan) => plan.name,
  model: simModel,
  driver: async (plan, observe) => {
    try {
      const { referenceCast, referencePipeline, referenceRepoPolicy, simulatePipeline } =
        await import("../../src/engine/simulate.ts");
      const spans: Array<string> = [];
      const tracer: Tracer.Tracer = {
        span: (opts) => {
          spans.push(opts.name);
          return Tracer.nativeTracer.span(opts);
        },
      };
      const origLog = console.log;
      const consoleLogs: Array<ReadonlyArray<unknown>> = [];
      console.log = (...args: ReadonlyArray<unknown>) => {
        consoleLogs.push(args);
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("simulation timed out")), SIMULATION_DEADLINE_MS);
      });
      const outcome = await Promise.race([
        withStore(
          Effect.gen(function* () {
            if (plan.name === "consecutive-default-runs") {
              const r1 = yield* simulatePipeline();
              const r2 = yield* simulatePipeline();
              const ulidRe = /^sim-[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
              return {
                ok: true as const,
                distinctUlids:
                  r1.runId !== r2.runId && ulidRe.test(r1.runId) && ulidRe.test(r2.runId),
                bothCompleted:
                  r1.finalStatus === "completed" &&
                  r2.finalStatus === "completed" &&
                  r1.sseMatchesSnapshot &&
                  r2.sseMatchesSnapshot,
              };
            }

            if (plan.name === "ship-blocked-fails") {
              const res = yield* Effect.result(simulatePipeline(simPlanInput(plan.name)));
              const sql = yield* ReadSql;
              const events = yield* sql<{ readonly envelope_json: string }>`
                SELECT envelope_json FROM events WHERE run_id = 'sim-blocked-1' ORDER BY seq ASC`;
              const parsed = events.map(
                (r) =>
                  JSON.parse(r.envelope_json) as {
                    readonly type: string;
                    readonly data: { readonly port?: string };
                  },
              );
              return {
                ok: false as const,
                tag: Result.isFailure(res) ? res.failure._tag : "none",
                hasReason: Result.isFailure(res) && res.failure.reason.length > 0,
                shipBlockedRecorded: parsed.some(
                  (e) => e.type === "ship.completed" && e.data.port === "blocked",
                ),
                runFailedRecorded: parsed.some((e) => e.type === "run.failed"),
              };
            }

            const flowAndOpts = simPlanInput(plan.name);

            const res = yield* Effect.result(
              simulatePipeline(flowAndOpts).pipe(Effect.provideService(Tracer.Tracer, tracer)),
            );
            if (Result.isFailure(res)) {
              return {
                ok: false as const,
                tag: res.failure._tag,
                ...(plan.name === "loop-exhausted-no-handler" ||
                plan.name === "unwired-failure-tool" ||
                plan.name === "empty-ports-error" ||
                plan.name === "unreached-ship-on-fail-branch" ||
                plan.name === "par-all-unhandled-fail-halts"
                  ? {
                      hasReason:
                        res.failure.reason.length > 0 &&
                        (plan.name !== "unreached-ship-on-fail-branch" ||
                          res.failure.reason.includes("simulation invariant failed")) &&
                        (plan.name !== "par-all-unhandled-fail-halts" ||
                          res.failure.reason.includes("unwired non-advancing exit")),
                    }
                  : { reason: res.failure.reason }),
              };
            }

            const r = res.success;
            const ir = yield* Effect.orDie(compileGraph(flowAndOpts.pipeline ?? referencePipeline));
            const activeCast: Cast = flowAndOpts.cast ?? referenceCast;
            const sql = yield* ReadSql;
            const rawRows = yield* sql<{ readonly envelope_json: string }>`
              SELECT envelope_json FROM events WHERE run_id = ${r.runId} ORDER BY seq ASC`;
            const events = rawRows.map(
              (row) =>
                JSON.parse(row.envelope_json) as {
                  readonly seq: number;
                  readonly type: string;
                  readonly scope: unknown;
                  readonly nodeId?: string;
                  readonly execId?: string;
                  readonly attempt?: number;
                  readonly actorId?: string;
                  readonly data: Record<string, unknown>;
                },
            );

            const edgeEvents = events.filter((e) => e.type === "edge.traversed");
            const everyEdgeInIr = edgeEvents.every((e) =>
              ir.edges.some(
                (irEdge) =>
                  irEdge.id === e.data.edgeId &&
                  irEdge.fromPort === e.data.fromPort &&
                  irEdge.toNodeId === e.data.toNodeId &&
                  irEdge.isBackEdge === (e.data.isBackEdge ?? false),
              ),
            );

            const execs = yield* sql<{
              readonly node_id: string;
              readonly ports_json: string;
              readonly status: string;
            }>`SELECT node_id, ports_json, status FROM executions WHERE run_id = ${r.runId}`;
            const allExecsSealedWithPortSchemas = execs.every((ex) => {
              const node = ir.nodes[ex.node_id];
              return (
                // Rule (v): the node's completion closes its sealed row (m2-contract §3).
                ex.status === "closed" &&
                node?.kind === "ai" &&
                ex.ports_json === JSON.stringify(node.portJsonSchemas)
              );
            });

            const spawned = events.filter((e) => e.type === "actor.spawned");
            const harnesses = spawned.map((e) => String(e.data.harness));
            const allHarnessesMatchCast = spawned.every((e) => {
              const role = e.data.role as `@${string}`;
              return activeCast[role]?.cli === e.data.harness;
            });

            if (plan.name === "non-anthropic-cast") {
              return {
                ok: true as const,
                finalStatus: r.finalStatus,
                harnesses,
                noClaude: !harnesses.includes("claude"),
                everyEdgeInIr,
                allExecsSealedWithPortSchemas,
              };
            }

            if (plan.name === "standalone-tool") {
              return {
                ok: true as const,
                finalStatus: r.finalStatus,
                shipPort: r.shipPort,
                sseMatchesSnapshot: r.sseMatchesSnapshot,
                attestationCount: r.attestations.length,
                execCount: execs.length,
                proofCacheChecks: r.proofCacheChecks,
              };
            }

            if (plan.name === "map-tool-only" || plan.name === "round2-same-check-recorded") {
              return {
                ok: true as const,
                finalStatus: r.finalStatus,
                proofCacheChecks: r.proofCacheChecks,
              };
            }

            if (plan.name === "loop-on-exhausted" || plan.name === "loop-around-par-tiebreak") {
              return {
                ok: true as const,
                finalStatus: r.finalStatus,
                ...(plan.name === "loop-on-exhausted"
                  ? {
                      harnesses,
                      traversedEdges: edgeEvents.map((e) => ({
                        id: e.data.edgeId,
                        isBack: e.data.isBackEdge,
                      })),
                      proofCacheChecks: r.proofCacheChecks,
                    }
                  : {}),
                everyEdgeInIr,
                onExhaustedTraversed: edgeEvents.some(
                  (e) => e.data.toNodeId === "ex_node" && e.data.isBackEdge === false,
                ),
              };
            }

            if (plan.name === "rich-schema-and-custom-port") {
              const toolChecks = events.filter((e) => e.type === "check.finished");
              const sealingEvent = events.find((e) => e.type === "exec.sealing");
              const customCompleted = events.find(
                (e) => e.type === "node.completed" && e.nodeId === "t_custom_port",
              );
              const prefCompleted = events.find(
                (e) => e.type === "node.completed" && e.nodeId === "ai_pref",
              );
              return {
                ok: true as const,
                finalStatus: r.finalStatus,
                harnesses,
                toolAttemptPorts: toolChecks.map((e) => String(e.data.status)),
                toolCustomPort: customCompleted?.data.port,
                prefPort: prefCompleted?.data.port,
                everyEdgeInIr,
                allExecsSealedWithPortSchemas,
                sealedOutput: sealingEvent?.data.output,
              };
            }

            if (plan.name === "shadow-and-par-variants") {
              const shadowNodes = events
                .filter(
                  (e) =>
                    e.type === "node.started" &&
                    Array.isArray(e.scope) &&
                    e.scope.some(
                      (s) =>
                        typeof s === "object" &&
                        s !== null &&
                        (s as { readonly shadow?: boolean }).shadow === true,
                    ),
                )
                .map((e) => e.nodeId);
              const joinResolvedIds = events
                .filter((e) => e.type === "join.resolved")
                .map((e) => e.nodeId);
              const mapExpandedIds = events
                .filter((e) => e.type === "map.expanded")
                .map((e) => e.nodeId);
              const mBigEvent = events.find(
                (e) => e.type === "map.expanded" && e.nodeId === "m_big",
              );
              const pBigEvent = events.find(
                (e) => e.type === "join.resolved" && e.nodeId === "p_big",
              );
              return {
                ok: true as const,
                finalStatus: r.finalStatus,
                everyEdgeInIr,
                haltedFound: events.some(
                  (e) =>
                    e.type === "node.completed" &&
                    e.nodeId === "t_fail_only" &&
                    e.data.port === "fail",
                ),
                wrongDoneNotRan: !events.some((e) => e.nodeId === "wrong_done"),
                shadowNodes,
                joinResolvedIds,
                mapExpandedIds,
                nestingOk:
                  Array.isArray(mBigEvent?.scope) &&
                  mBigEvent.scope.length === 0 &&
                  Array.isArray(pBigEvent?.scope) &&
                  pBigEvent.scope.length === 0,
                onNextCompleted: events.some(
                  (e) => e.type === "node.completed" && e.nodeId === "on_next",
                ),
              };
            }

            if (plan.name === "unreached-ship-on-fail-branch") {
              return { ok: true as const, finalStatus: r.finalStatus, shipPort: r.shipPort };
            }

            if (plan.name === "gate-variants") {
              const gateResolved = events.filter((e) => e.type === "gate.resolved");
              return {
                ok: true as const,
                finalStatus: r.finalStatus,
                gatePorts: gateResolved.map((e) => String(e.data.port)),
                everyEdgeInIr,
                proofCacheChecks: r.proofCacheChecks,
              };
            }

            // M3 §1: check the new field separately, retaining the entire M2 digest.
            const gateSourceTrees: unknown[] = [];
            const normalizedEvents = events.map((ev) => {
              const data = { ...ev.data };
              if (ev.type === "gate.opened") {
                gateSourceTrees.push(data.sourceTreeSha);
                delete data.sourceTreeSha;
              }
              return {
                seq: ev.seq,
                type: ev.type,
                scope: ev.scope,
                ...(ev.nodeId === undefined ? {} : { nodeId: ev.nodeId }),
                ...(ev.execId === undefined ? {} : { execId: ev.execId }),
                ...(ev.attempt === undefined ? {} : { attempt: ev.attempt }),
                ...(ev.actorId === undefined ? {} : { actorId: ev.actorId }),
                data,
              };
            });
            const eventsDigest = createHash("sha256")
              .update(canonicalJson(normalizedEvents))
              .digest("hex");

            const snap = Option.getOrUndefined(yield* readSnapshot(r.runId));
            const gates = Object.fromEntries(
              Object.entries(snap?.state.gates ?? {}).map(([id, g]) => [id, g.status]),
            );
            const gateResolved = events.filter((e) => e.type === "gate.resolved");
            const gatePorts = gateResolved.map((e) => String(e.data.port));
            const idem = yield* sql<{ readonly key: string }>`
              SELECT key FROM idempotency_keys WHERE key LIKE ${`${r.runId}-gate-%`} ORDER BY key ASC`;
            const allGatesViaHttp = idem.length === 3 && gateResolved.length === 3;

            return {
              ok: true as const,
              runId: r.runId,
              graphDigest: r.graphDigest,
              finalStatus: r.finalStatus,
              shipPort: r.shipPort,
              asOfSeq: r.asOfSeq,
              sseEventCount: r.sseEventCount,
              sseMatchesSnapshot: r.sseMatchesSnapshot,
              supersededNodeCount: r.supersededNodeCount,
              supersededGateCount: r.supersededGateCount,
              supersededGateIds: r.supersededGateIds,
              doctorDiagnostics: r.doctorDiagnostics,
              proofCacheChecks: r.proofCacheChecks,
              attestations: r.attestations.map((a) =>
                a.kind === "machine_proof"
                  ? { kind: a.kind, treeSha: a.treeSha, checkId: a.checkId }
                  : { kind: a.kind, gateId: a.gateId, treeSha: a.sourceTreeSha },
              ),
              tokens: r.usage.tokens,
              costUsd: Math.round(r.usage.costUsd * 100) / 100,
              gates,
              gateSourceTrees,
              gatePorts,
              everyEdgeInIr,
              allExecsSealedWithPortSchemas,
              allHarnessesMatchCast,
              allGatesViaHttp,
              // The test's own TestClock warns when a run is slow under load (the SSE's
              // 5-second safety timer waits on it); that is the harness, not the simulator.
              // Exactly that one message (audit N5), nothing else.
              stdoutQuiet: consoleLogs.every((args) => args.includes(TEST_CLOCK_WARNING)),
              eventsDigest,
              castRoles: Object.keys(activeCast).length,
              allSubAccountIdsPrefixed: Object.values(activeCast).every(
                (b) => b.accountId === `sub-${b.vendor}`,
              ),
              allModelsPresent: Object.values(activeCast).every((b) => b.model.length > 0),
              policyVisible: referenceRepoPolicy.visibility,
              policyRequireZdr: referenceRepoPolicy.requireZdr,
            };
          }),
        ),
        timeout,
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
        console.log = origLog;
      });
      observe("sim", outcome);
    } catch (error) {
      observe("sim", { error: String(error) });
    }
  },
  check: (_plan, trace, expected) =>
    differs("sim", "simulation", valueAt(trace, "sim"), expected) ?? pass,
  owns: ["src/engine/simulate.ts"],
});

interface ShipCheckCase {
  readonly name: string;
  readonly state: RunState;
  readonly checks?: ReadonlyArray<string>;
  readonly expectedOverrides?: {
    readonly policyDigest?: string;
    readonly toolchainDigest?: string;
    readonly depsDigest?: string;
    readonly checkSpecDigests?: Readonly<Record<string, string>>;
  };
  readonly evidence?: RunState["attestations"];
  readonly expected: "shipped" | "blocked";
}

/** g2 is a main-line Gate, g1 one in a shadow branch (design §3-7). */
const baseState: RunState = {
  ...initialRunState("r"),
  gates: {
    g1: {
      scope: [{ kind: "par", node: "P", branch: "s", shadow: true }],
      nodeId: "g",
      status: "resolved",
      port: "approve",
      selectedKey: null,
    },
    g2: { scope: [], nodeId: "g", status: "resolved", port: "approve", selectedKey: null },
  },
};

const validBothState: RunState = {
  ...baseState,
  attestations: [
    {
      kind: "human_approval",
      gateId: "g2",
      port: "approve",
      sourceTreeSha: "t2",
      policyDigest: "p",
      seq: 1,
    },
    {
      kind: "machine_proof",
      checkId: "vp-check",
      checkSpecDigest: "s",
      toolchainDigest: "t",
      depsDigest: "d",
      treeSha: "t2",
      treeKind: "source",
      status: "pass",
      covers: ["lint"],
      seq: 2,
    },
  ],
};

const human = validBothState.attestations[0]!;
const unit = validBothState.attestations.find((att) => att.kind === "machine_proof")!;
const latest = { ...unit, seq: 4 };
const second = { ...unit, checkId: "e2e-check", checkSpecDigest: "s2", seq: 3 };
const shipCases: ReadonlyArray<ShipCheckCase> = [
  {
    name: "latest matching proofs in unique declaration order",
    state: {
      ...baseState,
      attestations: [human, unit, second, latest, { ...unit, treeSha: "old", seq: 5 }],
    },
    checks: ["e2e-check", "vp-check", "e2e-check"],
    expectedOverrides: { checkSpecDigests: { "vp-check": "s", "e2e-check": "s2" } },
    expected: "shipped",
    evidence: [human, second, latest],
  },
  ...["pushback", "amend", "reject", "confirm"].map((port): ShipCheckCase => ({
    name: "final-" + port,
    state: {
      ...validBothState,
      gates: { ...baseState.gates, g3: { ...baseState.gates.g2!, port } },
    },
    expected: "blocked",
  })),
  {
    name: "artifact-only",
    state: {
      ...validBothState,
      attestations: [
        {
          kind: "human_approval",
          gateId: "g2",
          seq: 1,
          port: "approve",
          policyDigest: "p",
          artifactDigest: "art",
        },
        unit,
      ],
    },
    expected: "blocked",
  },
  {
    name: "main approval followed by shadow reject",
    state: {
      ...validBothState,
      gates: { ...baseState.gates, g3: { ...baseState.gates.g1!, port: "reject" } },
    },
    expected: "shipped",
  },

  { name: "no-attestations", state: baseState, expected: "blocked" },
  {
    name: "shadow-gate",
    state: {
      ...baseState,
      attestations: [
        {
          kind: "human_approval",
          gateId: "g1",
          port: "approve",
          sourceTreeSha: "t2",
          policyDigest: "p",
          seq: 1,
        },
        validBothState.attestations[1]!,
      ],
    },
    expected: "blocked",
  },
  {
    name: "wrong-port",
    state: {
      ...baseState,
      attestations: [
        {
          kind: "human_approval",
          gateId: "g2",
          port: "pushback",
          sourceTreeSha: "t2",
          policyDigest: "p",
          seq: 1,
        },
        validBothState.attestations[1]!,
      ],
    },
    expected: "blocked",
  },
  {
    name: "wrong-human-tree",
    state: {
      ...baseState,
      attestations: [
        {
          kind: "human_approval",
          gateId: "g2",
          port: "approve",
          sourceTreeSha: "t1",
          policyDigest: "p",
          seq: 1,
        },
        validBothState.attestations[1]!,
      ],
    },
    expected: "blocked",
  },
  {
    name: "wrong-policy-digest",
    state: validBothState,
    expectedOverrides: { policyDigest: "mismatch" },
    expected: "blocked",
  },
  {
    name: "only-human",
    state: { ...baseState, attestations: [validBothState.attestations[0]!] },
    expected: "blocked",
  },
  {
    name: "wrong-check-id",
    state: {
      ...baseState,
      attestations: [
        validBothState.attestations[0]!,
        {
          kind: "machine_proof",
          checkId: "other-check",
          checkSpecDigest: "s",
          toolchainDigest: "t",
          depsDigest: "d",
          treeSha: "t2",
          treeKind: "source",
          status: "pass",
          covers: ["lint"],
          seq: 2,
        },
      ],
    },
    expected: "blocked",
  },
  {
    name: "wrong-check-spec-digest",
    state: validBothState,
    expectedOverrides: { checkSpecDigests: { "vp-check": "mismatch" } },
    expected: "blocked",
  },
  {
    name: "wrong-toolchain-digest",
    state: validBothState,
    expectedOverrides: { toolchainDigest: "mismatch" },
    expected: "blocked",
  },
  {
    name: "wrong-deps-digest",
    state: validBothState,
    expectedOverrides: { depsDigest: "mismatch" },
    expected: "blocked",
  },
  {
    name: "stale-tree-proof",
    state: {
      ...baseState,
      attestations: [
        validBothState.attestations[0]!,
        {
          kind: "machine_proof",
          checkId: "vp-check",
          checkSpecDigest: "s",
          toolchainDigest: "t",
          depsDigest: "d",
          treeSha: "t1",
          treeKind: "source",
          status: "pass",
          covers: ["lint"],
          seq: 2,
        },
      ],
    },
    expected: "blocked",
  },
  { name: "satisfied", state: validBothState, expected: "shipped" },
  {
    name: "multi-check-missing",
    checks: ["vp-check", "e2e-check"],
    state: validBothState,
    expected: "blocked",
  },
];

oracleProperty({
  id: "ship-attestations",
  law: {
    statement:
      "shipReady requires that the last resolved main-line Gate approved and its own human_approval matches the tree and the policyDigest, and passing machine_proofs for every required check match checkSpecDigest, toolchainDigest, depsDigest and the tree; an approval from a shadow branch's Gate never counts.",
    authority:
      "M1 Phase 3 §1-3; docs/architecture-blueprint.md invariant 7; docs/design/m2-w0c-engine.md §3-7 (stage 4 retargets this law from the legacy checkShipAttestations to shipReady)",
    limits:
      "Resolved gates and required checks. Evidence is the approval followed by each latest matching proof in unique declaration order.",
  },
  histories: shipCases,
  label: (c) => c.name,
  model: (c) => ({
    ready: c.expected === "shipped",
    evidence: c.expected === "blocked" ? null : (c.evidence ?? validBothState.attestations),
  }),
  driver: async (c, observe) => {
    try {
      const { shipReady, shipAttestations } = await import("../../src/engine/attest.ts");
      const args = [
        c.state,
        c.checks ?? ["vp-check"],
        "t2",
        {
          policyDigest: "p",
          toolchainDigest: "t",
          depsDigest: "d",
          checkSpecDigests: { "vp-check": "s" },
          ...c.expectedOverrides,
        },
      ] as const;
      observe("ship", { ready: shipReady(...args), evidence: shipAttestations(...args) ?? null });
    } catch (error) {
      observe("ship", { error: String(error) });
    }
  },
  check: (_c, trace, expected) =>
    differs("ship", "gate-check", valueAt(trace, "ship"), expected) ?? pass,
  owns: ["src/engine/attest.ts#shipReady", "src/engine/attest.ts#shipAttestations"],
});

oracleProperty({
  id: "sse-chunk-reader",
  law: {
    statement:
      "readSseUntilTerminal decodes UTF-8 across arbitrary 1-byte chunk boundaries, normalizes CRLF, handles multi-line data and comment frames, rejects non-OK or prematurely closed/empty SSE responses with PartDefect, and cancels the response body (awaiting the cancellation) after a terminal event or when the reader fiber is interrupted.",
    authority: "M1 Phase 3 audit Blocking #3",
    limits: "Synthetic ReadableStream and HTTP Response fixtures.",
  },
  histories: [
    { name: "one-byte-utf8-crlf-multiline" },
    { name: "non-ok-500" },
    { name: "null-body-200" },
    { name: "empty-stream" },
    { name: "bad-json-stream" },
    { name: "terminal-left-open" },
    { name: "interrupted-left-open" },
  ],
  label: (c) => c.name,
  model: (c) =>
    c.name === "terminal-left-open"
      ? { ok: true, status: "completed", cancelSettled: true }
      : c.name === "interrupted-left-open"
        ? { cancels: 1 }
        : c.name === "one-byte-utf8-crlf-multiline"
          ? {
              ok: true,
              count: 2,
              status: "completed",
              gateKeys: ["チェック-日本語"],
              bodyLocked: false,
            }
          : {
              ok: false,
              tag: "PartDefect",
              hasReason: true,
              reqFailed: c.name === "non-ok-500" || c.name === "null-body-200",
            },
  driver: async (c, observe) => {
    try {
      const { readSseUntilTerminal } = await import("../../src/engine/simulate.ts");
      const openStream = (text: string, onCancel: () => Promise<void>) =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(text));
          },
          cancel: onCancel,
        });
      if (c.name === "terminal-left-open") {
        let cancelSettled = false;
        const res = await Effect.runPromise(
          readSseUntilTerminal(
            new Response(
              openStream(
                'data: {"v":1,"runId":"r","seq":1,"gseq":1,"id":"01ARZ3NDEKTSV4RRFFQ69G5FAW","ts":0,"type":"run.completed","scope":[],"data":{}}\n\n',
                () =>
                  new Promise<void>((resolve) =>
                    setTimeout(() => {
                      cancelSettled = true;
                      resolve();
                    }, 20),
                  ),
              ),
              { status: 200 },
            ),
            "r",
          ),
        );
        observe("sse", { ok: true, status: res.state.status, cancelSettled });
        return;
      }
      if (c.name === "interrupted-left-open") {
        let cancels = 0;
        await Effect.runPromise(
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(
              readSseUntilTerminal(
                new Response(
                  openStream(": keepalive\n\n", async () => {
                    cancels += 1;
                  }),
                  { status: 200 },
                ),
                "r",
              ),
            );
            yield* Effect.sleep("10 millis");
            yield* Fiber.interrupt(fiber);
            yield* Effect.sleep("10 millis");
          }),
        );
        observe("sse", { cancels });
        return;
      }
      const response = (() => {
        if (c.name === "non-ok-500") {
          return new Response(
            'data: {"v":1,"runId":"r","seq":1,"gseq":1,"id":"01ARZ3NDEKTSV4RRFFQ69G5FAW","ts":0,"type":"run.completed","scope":[],"data":{}}\n\n',
            { status: 500 },
          );
        }
        if (c.name === "null-body-200") return new Response(null, { status: 200 });
        if (c.name === "empty-stream") return new Response("", { status: 200 });
        if (c.name === "bad-json-stream") return new Response("data: {broken\n\n", { status: 200 });
        const raw =
          ": keepalive\r\n\r\n" +
          `id: 1\r\ndata: {"v":1,"runId":"r","seq":1,"gseq":1,"id":"01ARZ3NDEKTSV4RRFFQ69G5FAV","ts":0,"type":"gate.opened",\r\ndata: "scope":[],"nodeId":"g","data":{"gateId":"チェック-日本語","options":["approve"]}}\r\n\r\n` +
          `id: 2\ndata: {"v":1,"runId":"r","seq":2,"gseq":2,"id":"01ARZ3NDEKTSV4RRFFQ69G5FAW","ts":0,"type":"run.completed","scope":[],"data":{}}\n\n`;
        const bytes = new TextEncoder().encode(raw);
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const b of bytes) controller.enqueue(new Uint8Array([b]));
              controller.close();
            },
          }),
          { status: 200 },
        );
      })();
      const res = await Effect.runPromise(Effect.result(readSseUntilTerminal(response, "r")));
      if (Result.isFailure(res)) {
        observe("sse", {
          ok: false,
          tag: res.failure._tag,
          hasReason: res.failure.reason.length > 0 && !res.failure.reason.includes("undefined"),
          reqFailed: res.failure.reason.startsWith("SSE request failed"),
        });
      } else {
        observe("sse", {
          ok: true,
          count: res.success.count,
          status: res.success.state.status,
          gateKeys: Object.keys(res.success.state.gates),
          bodyLocked: response.body?.locked ?? false,
        });
      }
    } catch (error) {
      observe("sse", { error: String(error) });
    }
  },
  check: (_c, trace, expected) =>
    differs("sse", "sse-read", valueAt(trace, "sse"), expected) ?? pass,
  owns: ["src/engine/simulate.ts#readSseUntilTerminal"],
});

oracleProperty({
  id: "simulate-transport-and-invariants",
  law: {
    statement:
      "submitPortViaMcp, postGateAnswer, and verifySimulationOutcome reject unauthorized requests, rejected/mismatched MCP tool calls, non-OK/unparseable snapshots, zero/mismatched SSE counts, snapshot state mismatches, and non-completed runs with PartDefect (W0c stage 8, B-N3: a run that ends well without reaching its ship is no longer refused).",
    authority: "M1 Phase 3 Blocking #2, #3, #4",
    limits:
      "Direct boundary calls over real submitBrokerLayer, factoryApiLayer, and Response fixtures.",
  },
  histories: [
    { name: "mcp-unauthorized-401" },
    { name: "mcp-rejected-bad-payload" },
    { name: "mcp-wrong-port" },
    { name: "mcp-handshake-wire" },
    { name: "mcp-bad-init-id" },
    { name: "gate-unauthorized-401" },
    { name: "snapshot-500" },
    { name: "snapshot-bad-json" },
    { name: "invariant-zero-count" },
    { name: "invariant-count-mismatch" },
    { name: "invariant-state-mismatch" },
    { name: "invariant-not-completed" },
    { name: "invariant-ok" },
  ],
  label: (c) => c.name,
  model: (c) =>
    c.name === "invariant-ok"
      ? { ok: true, asOfSeq: 2, sseMatchesSnapshot: true }
      : c.name === "mcp-handshake-wire"
        ? {
            ok: true,
            protos: ["2025-11-25", "2025-11-25", "2025-11-25"],
            rpcs: [
              { jsonrpc: "2.0", method: "initialize" },
              { jsonrpc: "2.0", method: "notifications/initialized" },
              { jsonrpc: "2.0", method: "tools/call" },
            ],
          }
        : { ok: false, tag: "PartDefect", hasReason: true },
  driver: async (c, observe) => {
    try {
      const { postGateAnswer, submitPortViaMcp, verifySimulationOutcome } =
        await import("../../src/engine/simulate.ts");
      if (c.name === "mcp-bad-init-id") {
        const res = await withStore(
          Effect.result(
            submitPortViaMcp("exec-w", "cap-w", "done", { ok: true }, "cap-w", async (req) => {
              const parsed = JSON.parse(await req.text()) as { readonly method?: unknown };
              if (parsed.method === "initialize") {
                return new Response(JSON.stringify({ jsonrpc: "2.0", id: 99, result: {} }), {
                  status: 200,
                  headers: { "mcp-session-id": "sess-1", "content-type": "application/json" },
                });
              }
              return new Response(JSON.stringify({}), { status: 200 });
            }),
          ),
        );
        observe("edge", {
          ok: Result.isSuccess(res),
          ...(Result.isFailure(res)
            ? {
                tag: res.failure._tag,
                hasReason: res.failure.reason.includes("missing matching id"),
              }
            : {}),
        });
        return;
      }
      if (c.name === "mcp-handshake-wire") {
        const protos: Array<string | null> = [];
        const rpcs: Array<{ readonly jsonrpc?: unknown; readonly method?: unknown }> = [];
        const res = await withStore(
          submitPortViaMcp("exec-w", "cap-w", "done", { ok: true }, "cap-w", async (req) => {
            protos.push(req.headers.get("mcp-protocol-version"));
            const parsed = JSON.parse(await req.text()) as {
              readonly jsonrpc?: unknown;
              readonly id?: number;
              readonly method?: unknown;
            };
            rpcs.push({ jsonrpc: parsed.jsonrpc, method: parsed.method });
            if (parsed.method === "initialize") {
              return new Response(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }), {
                status: 200,
                headers: { "mcp-session-id": "sess-1", "content-type": "application/json" },
              });
            }
            if (parsed.method === "notifications/initialized") {
              return new Response(null, { status: 202 });
            }
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: parsed.id,
                result: { structuredContent: { accepted: true, port: "done" } },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }),
        );
        observe("edge", { ok: res === undefined, protos, rpcs });
        return;
      }
      if (c.name.startsWith("mcp-")) {
        const res = await withStore(
          Effect.gen(function* () {
            yield* append("run-t", [created(), { type: "run.started", scope: [], data: {} }]);
            yield* openExecution({
              execId: "exec-t",
              runId: "run-t",
              nodeId: "n-t",
              scope: [],
              ports: { done: STRICT_OBJ },
              maxSchemaFailures: 2,
              expiresAt: Date.now() + 60_000,
            });
            const authHeader = c.name === "mcp-unauthorized-401" ? "wrong-cap" : "good-cap";
            const port = c.name === "mcp-wrong-port" ? "other" : "done";
            const payload = c.name === "mcp-rejected-bad-payload" ? { ok: "bad" } : { ok: true };
            const ctx = yield* Effect.context<WriteSql | ReadSql | Bells>();
            return yield* Effect.promise(() =>
              Promise.race([
                Effect.runPromise(
                  Effect.result(
                    submitPortViaMcp("exec-t", "good-cap", port, payload, authHeader),
                  ).pipe(Effect.provideContext(ctx)),
                ),
                new Promise<never>((_, reject) => {
                  const t = setTimeout(() => reject(new Error("MCP call timed out")), 10_000);
                  t.unref();
                }),
              ]),
            );
          }),
        );
        observe("edge", {
          ok: Result.isSuccess(res),
          ...(Result.isFailure(res)
            ? {
                tag: res.failure._tag,
                hasReason:
                  res.failure.reason.length > 0 &&
                  !res.failure.reason.includes("undefined") &&
                  (c.name !== "mcp-rejected-bad-payload" ||
                    res.failure.reason.includes('"accepted":false')) &&
                  (c.name !== "mcp-unauthorized-401" ||
                    res.failure.reason.includes("MCP returned 401")),
              }
            : {}),
        });
        return;
      }
      if (c.name === "gate-unauthorized-401") {
        const res = await withStore(
          Effect.gen(function* () {
            const ctx = yield* Effect.context<WriteSql | ReadSql | Bells>();
            const routes = factoryApiLayer("secret-token").pipe(
              Layer.provideMerge(Layer.succeedContext(ctx)),
              Layer.provide(HttpServer.layerServices),
            );
            return yield* Effect.scoped(
              Effect.gen(function* () {
                const { handler } = yield* Effect.acquireRelease(
                  Effect.sync(() =>
                    HttpRouter.toWebHandler(routes as never, { disableLogger: true }),
                  ),
                  ({ dispose }) => Effect.promise(dispose),
                );
                return yield* Effect.result(
                  postGateAnswer(handler, "bad-token", "g1", "k1", {
                    runId: "r1",
                    port: "approve",
                  }),
                );
              }),
            );
          }),
        );
        observe("edge", {
          ok: Result.isSuccess(res),
          ...(Result.isFailure(res)
            ? {
                tag: res.failure._tag,
                hasReason:
                  res.failure.reason.length > 0 && !res.failure.reason.includes("undefined"),
              }
            : {}),
        });
        return;
      }
      const baseRunState: RunState = { ...initialRunState("r"), status: "completed" };
      const sseState = c.name === "invariant-state-mismatch" ? initialRunState("r") : baseRunState;
      const sseCount =
        c.name === "invariant-zero-count" ? 0 : c.name === "invariant-count-mismatch" ? 1 : 2;
      const snapRes = (() => {
        if (c.name === "snapshot-500") {
          return new Response(JSON.stringify({ asOfSeq: 2, state: baseRunState }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        }
        if (c.name === "snapshot-bad-json") return new Response("{not-json", { status: 200 });
        const snapState: RunState =
          c.name === "invariant-not-completed"
            ? { ...baseRunState, status: "running" }
            : baseRunState;
        const asOfSeq = c.name === "invariant-zero-count" ? 0 : 2;
        return new Response(JSON.stringify({ asOfSeq, state: snapState }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      })();
      const res = await Effect.runPromise(
        Effect.result(verifySimulationOutcome({ state: sseState, count: sseCount }, snapRes)),
      );
      if (Result.isFailure(res)) {
        observe("edge", {
          ok: false,
          tag: res.failure._tag,
          hasReason:
            res.failure.reason.length > 0 &&
            !res.failure.reason.includes("undefined") &&
            (c.name !== "snapshot-500" || res.failure.reason.includes("status 500")),
        });
      } else {
        observe("edge", {
          ok: true,
          asOfSeq: res.success.asOfSeq,
          sseMatchesSnapshot: res.success.sseMatchesSnapshot,
        });
      }
    } catch (error) {
      observe("edge", { error: String(error) });
    }
  },
  check: (_c, trace, expected) =>
    differs("edge", "transport-invariant", valueAt(trace, "edge"), expected) ?? pass,
  owns: [
    "src/engine/simulate.ts#submitPortViaMcp",
    "src/engine/simulate.ts#postGateAnswer",
    "src/engine/simulate.ts#verifySimulationOutcome",
  ],
});
