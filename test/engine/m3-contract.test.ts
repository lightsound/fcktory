import { createHash } from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { drive } from "../../src/engine/drive.ts";
import { policyDigestOf } from "../../src/engine/plan.ts";
import {
  AiExecutor,
  type AiInput,
  BrokerHost,
  GateDesk,
  MapSource,
  Secrets,
  Shipper,
  ToolRunner,
} from "../../src/engine/services.ts";
import { invalidRefRunId, startRun } from "../../src/engine/start.ts";
import { compileGraph, loop, seq, step } from "../../src/ir/dsl.ts";
import { append, readRunEvents } from "../../src/store/events.ts";
import { seal } from "../../src/store/executions.ts";
import { doctor } from "../../src/ir/doctor.ts";
import { ReadSql, WriteSql } from "../../src/store/sql.ts";
import { factoryApiLayer } from "../../src/stream/server.ts";
import { ENV } from "../support/hand-log.ts";
import { instrument, type Store, webHandler, withStore } from "../support/harness.ts";
import { customAi, customTool, NON_ANTHROPIC_CAST, STRICT_OBJ } from "../support/sim-plans.ts";

const policy = { visibility: "private" as const, protectedPaths: ["test/**"] };
const gate = (id: string) =>
  step({
    kind: "gate",
    id,
    label: id,
    station: "control_tower",
    portJsonSchemas: { approve: STRICT_OBJ, pushback: STRICT_OBJ, amend: STRICT_OBJ },
  });
const flow = seq(
  loop(
    { id: "L", maxAuto: 2, maxHuman: 2, maxTotal: 6, stallFingerprints: 1 },
    seq(
      step(customAi("x", "@codex_dev")),
      step(customTool("t", "ct")),
      gate("review"),
      gate("final"),
    ),
    { repeatOn: ["fail", "pushback", "amend"] },
  ),
  step({
    kind: "ship",
    id: "s",
    label: "ship",
    station: "shipping_dock",
    action: "create_pr",
    capabilities: ["github_ship"],
    requiredChecks: ["ct"],
    portJsonSchemas: { shipped: STRICT_OBJ, blocked: STRICT_OBJ, conflict: STRICT_OBJ },
  }),
);
const result = {
  port: "shipped" as const,
  branch: "fcktory/r",
  commitSha: "commit",
  prUrl: "https://example.org/1",
  prNumber: 1,
  attestationsDigest: "digest",
  queued: false,
};
const risk = {
  tier: "tier2" as const,
  reasons: ["protected"],
  changedPaths: [],
  deletedPaths: ["test/a"],
  protectedHits: ["test/a"],
};
const diffArtifact = {
  artifactId: "diff",
  kind: "git_diff" as const,
  title: "diff",
  mimeType: "text/plain",
  byteSize: 3,
  sha256: "abc",
  uri: "diff",
};

// One automatic retry per round. Each answer restarts drive from the durable log.
const scenario = (race: "none" | "before" | "during" | "stale" | "repeat" | "carry") =>
  withStore(
    Effect.gen(function* () {
      const graph = yield* compileGraph(flow);
      const { plan } = yield* startRun({
        runId: "r",
        graph,
        policy,
        cast: NON_ANTHROPIC_CAST,
        mode: "simulate",
        env: ENV,
      });
      const call = yield* webHandler(factoryApiLayer("token"));
      const store = yield* Effect.context<Store>();
      const seen: AiInput[] = [];
      const cards: Parameters<GateDesk["Service"]["present"]>[0][] = [];
      const ships: Parameters<Shipper["Service"]["ship"]>[0][] = [];
      let prepared = 0;
      const cancel = append("r", [{ type: "run.cancelled", scope: [], data: {} }]).pipe(
        Effect.provide(store),
        Effect.orDie,
        Effect.asVoid,
      );
      const parts = Layer.mergeAll(
        Layer.succeed(AiExecutor, {
          run: (req) =>
            Effect.gen(function* () {
              seen.push(req.input);
              yield* seal(req.execId, "done", { ok: true }).pipe(
                Effect.provide(store),
                Effect.orDie,
              );
              return {
                _tag: "submitted" as const,
                treeSha: "tree" + seen.length,
                tokens: 0,
                costUsd: 0,
              };
            }),
          seal: () => Effect.die("unexpected seal"),
        }),
        Layer.succeed(ToolRunner, {
          fingerprint: Effect.succeed(ENV),
          check: () =>
            Effect.succeed({
              _tag: "exited" as const,
              port: seen.length % 2 === 0 ? "pass" : "fail",
            }),
        }),
        Layer.succeed(BrokerHost, {
          open: () => Effect.succeed({ handler: async () => new Response() }),
        }),
        Layer.succeed(MapSource, { keys: () => Effect.die("no map") }),
        Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
        Layer.succeed(GateDesk, {
          prepare: (req) =>
            Effect.sync(() => {
              prepared++;
              expect(req.protectedPaths).toEqual(policy.protectedPaths);
              return {
                risk: { ...risk, tier: "tier0" as const },
                diffArtifact,
                artifacts: [diffArtifact],
              };
            }),
          present: (req) =>
            Effect.sync(() => {
              cards.push(req);
            }),
        }),
        Layer.succeed(Shipper, {
          ship: (req) =>
            Effect.gen(function* () {
              if (race === "before") throw new Error("Shipper called after cancellation");
              ships.push(req);
              if (race === "during") yield* cancel;
              return result;
            }),
        }),
      );
      // Cancel just after the claim's catchUp has read its last (empty) page.
      let claimed = false;
      let injected = false;
      const reads = instrument(ReadSql, yield* ReadSql, (sql, rows) => {
        if (!injected && race === "before" && sql.includes("envelope_json")) {
          if (claimed && Array.isArray(rows) && !rows.length) {
            injected = true;
            return cancel;
          }
          if (
            Array.isArray(rows) &&
            rows.some(
              (row) =>
                JSON.parse(row.envelope).type === "node.started" &&
                JSON.parse(row.envelope).nodeId === "s",
            )
          )
            claimed = true;
        }
        return Effect.void;
      });
      const resume = drive("r", "simulate").pipe(
        Effect.provide(parts),
        Effect.provide(reads.context),
      );
      let state = yield* resume;
      const statuses: number[] = [];
      const answer = (gateId: string, port: string, sourceTreeSha: string) =>
        call(
          new Request("http://fcktory/gates/" + gateId + "/answer", {
            method: "POST",
            headers: {
              authorization: "Bearer token",
              "content-type": "application/json",
              "idempotency-key": "k" + statuses.length,
            },
            body: JSON.stringify({
              runId: "r",
              port,
              selectedKey: "option-7",
              comment: "修正 " + gateId,
              sourceTreeSha,
              policyDigest: plan.policyDigest,
            }),
          }),
        ).pipe(Effect.map((res) => statuses.push(res.status)));
      if (race === "repeat") state = yield* resume;
      for (const port of ["approve", "pushback", "approve", "amend", "approve", "approve"]) {
        const card = cards.at(-1)!;
        if (race === "stale" && card.gateId === "gate_r3") {
          yield* answer("gate_r1", "approve", card.sourceTreeSha);
          yield* answer(card.gateId, "approve", "tree2");
          yield* answer(card.gateId, "approve", card.sourceTreeSha);
          break;
        }
        if ((race === "carry" || race === "repeat") && card.gateId === "gate_r6") break;
        yield* answer(card.gateId, port, card.sourceTreeSha);
        state = yield* resume;
      }
      const log = yield* readRunEvents("r", 0);
      return {
        seen,
        ships,
        cards,
        prepared,
        statuses,
        state: state.run,
        policyDigest: plan.policyDigest,
        opened: log.filter((e) => e.type === "gate.opened").map((e) => e.data),
        completed: log.filter((e) => e.type === "ship.completed").map((e) => e.data),
      };
    }),
  );

describe("M3 human loops and delivery", () => {
  it("carries only the latest answer per Gate across retries and restarts, resetting maxAuto", async () => {
    const { seen, statuses, state } = await scenario("carry");
    expect(statuses).toEqual([200, 200, 200, 200, 200]);
    expect(seen).toHaveLength(6);
    for (const [i, port, n] of [
      [2, "pushback", 2],
      [4, "amend", 4],
    ] as const) {
      const expected = {
        nodeId: "final",
        gateId: "gate_r" + n,
        port,
        selectedKey: "option-7",
        comment: "修正 gate_r" + n,
        scope: [{ kind: "loop", node: "L", iteration: n, humanRound: i / 2 - 1 }],
      };
      expect(seen[i]!.gates).toHaveLength(2);
      expect(seen[i]!.gates.at(-1)).toEqual(expected);
      expect(seen[i + 1]!.gates).toEqual(seen[i]!.gates);
    }
    expect(
      state.attestations.filter((a) => a.kind === "human_approval").map((a) => a.sourceTreeSha),
    ).toEqual(["tree6"]);
  });
  it("keeps the card on replay and uses superseded approvals only for diff focus", async () => {
    const { cards, prepared, opened } = await scenario("repeat");
    expect(prepared).toBe(6);
    expect(opened[0]).toMatchObject({
      sourceTreeSha: "tree2",
      risk,
      diffArtifact,
      artifacts: [diffArtifact],
    });
    expect(cards[1]).toMatchObject(opened[0]!);
    expect(opened[2]).toMatchObject({ sourceTreeSha: "tree4", previousApprovedTreeSha: "tree2" });
    expect(opened[4]).toMatchObject({ sourceTreeSha: "tree6", previousApprovedTreeSha: "tree4" });
  });
  it("rejects the previous gate id and the previous tree without closing the new card", async () => {
    const { statuses, ships } = await scenario("stale");
    expect(statuses).toEqual([200, 200, 409, 409, 200]);
    expect(ships).toEqual([]);
  });
  it("passes only the latest approval and required proof and persists the ship receipt", async () => {
    const { ships, completed, policyDigest } = await scenario("none");
    expect(completed).toEqual([result]);
    expect(ships).toHaveLength(1);
    expect(ships[0]).toMatchObject({
      runId: "r",
      node: { id: "s" },
      treeSha: "tree6",
      baseTreeSha: "base",
      policyDigest,
      env: ENV,
      attestations: [
        { kind: "human_approval", gateId: "gate_r6", sourceTreeSha: "tree6" },
        { kind: "machine_proof", treeSha: "tree6", checkId: "ct" },
      ],
    });
  });
  for (const timing of ["before", "during"] as const)
    it("honours cancellation " + timing + " ship", async () => {
      const { ships, state, completed } = await scenario(timing);
      expect(state.status).toBe("cancelled");
      expect(ships).toHaveLength(timing === "before" ? 0 : 1);
      expect(completed).toEqual([]);
    });
  it("refuses an unsafe live pin name before doing any work, while simulate accepts D15 names", async () => {
    const template = "do x";
    const digest = createHash("sha256").update(template).digest("hex");
    const { refused, mixedInvalid, simulatedRunId } = await withStore(
      Effect.gen(function* () {
        const mixed = yield* compileGraph(seq(step(customAi("x", "@codex_dev")), gate("review")));
        const mixedInvalid = invalidRefRunId("bad..name", mixed);
        const refused = yield* Effect.flip(
          startRun({
            runId: "bad..name",
            graph: mixed,
            policy,
            cast: NON_ANTHROPIC_CAST,
            mode: "live",
            env: ENV,
            instructions: { "exec-x": { template, digest } },
          }),
        );
        const started = yield* startRun({
          runId: "bad..name",
          graph: mixed,
          policy,
          cast: NON_ANTHROPIC_CAST,
          mode: "simulate",
          env: ENV,
        });
        return { refused, mixedInvalid, simulatedRunId: started.plan.mode };
      }),
    );
    expect(mixedInvalid).toBe(true);
    expect(refused.code).toBe("invalid_spec");
    expect(refused.reason).toBe("invalid run id for Git refs 'bad..name'");
    expect(simulatedRunId).toBe("simulate");
  });
  it("binds protectedPaths into the policy digest", async () => {
    const digest = await Effect.runPromise(policyDigestOf(policy));
    expect(digest).not.toBe(await Effect.runPromise(policyDigestOf({ visibility: "private" })));
    expect(digest).not.toBe(
      await Effect.runPromise(policyDigestOf({ ...policy, protectedPaths: ["src/**"] })),
    );
  });
});

const send = step({
  kind: "ship",
  id: "deliver",
  label: "deliver",
  station: "shipping_dock",
  action: "create_pr",
  capabilities: ["github_ship"],
  requiredChecks: [],
  portJsonSchemas: { shipped: STRICT_OBJ, blocked: STRICT_OBJ, conflict: STRICT_OBJ },
});
const review = step({
  kind: "gate",
  id: "review",
  label: "review",
  station: "control_tower",
  portJsonSchemas: { approve: STRICT_OBJ },
});
const last = step({
  kind: "gate",
  id: "final",
  label: "final",
  station: "control_tower",
  portJsonSchemas: { pushback: STRICT_OBJ, amend: STRICT_OBJ, approve: STRICT_OBJ },
});

const reviewRun = (
  which: "pushback" | "amend" | "artifact" | "resumeCancel" | "resumeLease" | "prepareCancel",
) =>
  withStore(
    Effect.gen(function* () {
      const exhausted = which === "pushback" || which === "amend";
      const graph = yield* compileGraph(
        exhausted
          ? loop(
              {
                id: "ex",
                maxAuto: 1,
                maxHuman: 0,
                maxTotal: 1,
                stallFingerprints: 1,
                onExhausted: send,
              },
              seq(review, last),
              { repeatOn: ["pushback", "amend"] },
            )
          : seq(review, send),
      );
      expect(doctor(graph, {}, policy)).toEqual([]);
      yield* startRun({ runId: "r", graph, policy, cast: {}, mode: "simulate", env: ENV });
      const store = yield* Effect.context<Store>();
      const web = yield* webHandler(factoryApiLayer("token"));
      const statuses: number[] = [];
      const tiers: string[] = [];
      let prepared = 0;
      let dispatched = 0;
      const restart = which === "resumeCancel" || which === "resumeLease";
      const unused = () => Effect.die("unexpected part");
      const parts = Layer.mergeAll(
        Layer.succeed(AiExecutor, { run: unused, seal: unused }),
        Layer.succeed(ToolRunner, { fingerprint: Effect.succeed(ENV), check: unused }),
        Layer.succeed(BrokerHost, { open: unused }),
        Layer.succeed(MapSource, { keys: unused }),
        Layer.succeed(Secrets, { capability: unused }),
        Layer.succeed(GateDesk, {
          prepare: () =>
            Effect.sync(() => {
              prepared++;
              return { risk: { ...risk, tier: "tier0" as const, protectedHits: [] } };
            }),
          present: ({ gateId, node, sourceTreeSha, policyDigest, risk }) =>
            Effect.gen(function* () {
              tiers.push(risk!.tier);
              const res = yield* web(
                new Request("http://fcktory/gates/" + gateId + "/answer", {
                  method: "POST",
                  headers: {
                    authorization: "Bearer token",
                    "content-type": "application/json",
                    "idempotency-key": gateId,
                  },
                  body: JSON.stringify({
                    runId: "r",
                    port: node.id === "final" ? which : "approve",
                    policyDigest,
                    ...(which === "artifact"
                      ? { artifactDigest: "a".repeat(64) }
                      : { sourceTreeSha }),
                  }),
                }),
              );
              statuses.push(res.status);
            }),
        }),
        Layer.succeed(Shipper, {
          ship: () =>
            Effect.suspend(() => {
              dispatched++;
              return restart && dispatched === 1 ? Effect.interrupt : Effect.succeed(result);
            }),
        }),
      );
      const run = drive("r", "simulate").pipe(Effect.provide(parts));
      if (restart) {
        const cut = yield* Effect.exit(run);
        expect(cut._tag).toBe("Failure");
        const claim = (yield* readRunEvents("r", 0)).at(-1);
        expect(claim).toMatchObject({ type: "node.started", nodeId: "deliver" });
      }
      const write = yield* WriteSql;
      let injected = false;
      let armed = restart;
      // On lease loss, let the loop check its fence and revoke just after ship's own fold.
      let skipReads = which === "resumeLease" ? 1 : 0;
      // Inject only once, after the read that leaves the driver with a claimed move.
      const reads = instrument(ReadSql, yield* ReadSql, (sql, rows) => {
        if (
          !injected &&
          (which === "prepareCancel" || restart) &&
          sql.includes("envelope_json") &&
          Array.isArray(rows)
        ) {
          if (rows.some((row) => JSON.parse(row.envelope).type === "node.started")) armed = true;
          if (armed && rows.length === 0 && skipReads-- === 0) {
            injected = true;
            return which === "resumeLease"
              ? write`UPDATE drive_leases SET generation=generation+1`.pipe(
                  Effect.orDie,
                  Effect.asVoid,
                )
              : append("r", [{ type: "run.cancelled", scope: [], data: {} }]).pipe(
                  Effect.provide(store),
                  Effect.orDie,
                  Effect.asVoid,
                );
          }
        }
        return Effect.void;
      });
      const outcome = yield* Effect.result(run.pipe(Effect.provide(reads.context)));
      const log = yield* readRunEvents("r", 0);
      return {
        statuses,
        tiers,
        prepared,
        dispatched,
        injected,
        reason: outcome._tag === "Failure" ? outcome.failure.reason : outcome.success.run.status,
        completed: log.filter((e) => e.type === "ship.completed").map((e) => e.data.port),
        end: log.at(-1)?.type,
      };
    }),
  );

describe("a Gate of a run whose policy protects no path", () => {
  it("is prepared with no protected path", async () => {
    const paths = await withStore(
      Effect.gen(function* () {
        const graph = yield* Effect.orDie(compileGraph(gate("g")));
        yield* startRun({
          runId: "r",
          graph,
          policy: { visibility: "private" },
          cast: {},
          mode: "simulate",
          env: ENV,
        });
        const store = yield* Effect.context<Store>();
        const seen: Array<ReadonlyArray<string>> = [];
        const unused = () => Effect.die("unexpected part");
        const parts = Layer.mergeAll(
          Layer.succeed(AiExecutor, { run: unused, seal: unused }),
          Layer.succeed(ToolRunner, { fingerprint: Effect.succeed(ENV), check: unused }),
          Layer.succeed(BrokerHost, { open: unused }),
          Layer.succeed(MapSource, { keys: unused }),
          Layer.succeed(Secrets, { capability: unused }),
          Layer.succeed(Shipper, { ship: unused }),
          Layer.succeed(GateDesk, {
            prepare: (req) =>
              Effect.sync(() => {
                seen.push(req.protectedPaths);
                return {};
              }),
            present: ({ scope, node, gateId }) =>
              append("r", [
                {
                  type: "gate.resolved",
                  scope,
                  nodeId: node.id,
                  data: { gateId, port: "approve" },
                },
              ]).pipe(Effect.provide(store), Effect.orDie, Effect.asVoid),
          }),
        );
        const state = yield* drive("r", "simulate").pipe(Effect.provide(parts));
        expect(state.run.status).toBe("completed");
        return seen;
      }),
    );
    expect(paths).toEqual([[]]);
  });
});

describe("M3 audit: the final decision and claim races", () => {
  for (const port of ["pushback", "amend"] as const)
    it("blocks onExhausted ship after " + port, async () => {
      expect(await reviewRun(port)).toMatchObject({
        statuses: [200, 200],
        tiers: ["tier0", "tier0"],
        dispatched: 0,
        completed: ["blocked"],
      });
    });
  it("accepts an artifact approval over HTTP without authorizing the source tree", async () => {
    expect(await reviewRun("artifact")).toMatchObject({
      statuses: [200],
      tiers: ["tier0"],
      dispatched: 0,
      completed: ["blocked"],
    });
  });
  it("skips prepare when cancellation wins after the Gate claim", async () => {
    expect(await reviewRun("prepareCancel")).toMatchObject({
      injected: true,
      prepared: 0,
      tiers: [],
      end: "run.cancelled",
    });
  });
  for (const race of ["resumeLease", "resumeCancel"] as const)
    it("rechecks " + race + " on Resume(shipping)", async () => {
      const out = await reviewRun(race);
      expect(out).toMatchObject({
        injected: true,
        dispatched: 1,
        completed: [],
        end: race === "resumeLease" ? "node.started" : "run.cancelled",
      });
      expect(out.reason).toMatch(race === "resumeLease" ? /lost the lease/ : /^cancelled$/);
    });
});
