import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Layer, Option, Result } from "effect";
import fc from "fast-check";
import { decide, type Decision } from "../../src/engine/decide.ts";
import { drive } from "../../src/engine/drive.ts";
import {
  AiExecutor,
  BrokerHost,
  GateDesk,
  MapSource,
  PartDefect,
  Secrets,
  Shipper,
  ToolRunner,
} from "../../src/engine/services.ts";
import { reopenRun } from "../../src/engine/start.ts";
import { foldEngine, initialEngineState } from "../../src/engine/trail.ts";
import { compileGraph, seq, step } from "../../src/ir/dsl.ts";
import type { StepDef } from "../../src/ir/types.ts";
import type { DurableEvent, EventDraft, RunReplay } from "../../src/schema/types.ts";
import { append, readRunEvents, readSnapshot } from "../../src/store/events.ts";
import { lookupProof, recordProof } from "../../src/store/proof-cache.ts";
import { WriteSql } from "../../src/store/sql.ts";
import { created, startFor } from "../support/created.ts";
import { withStore } from "../support/harness.ts";
import { historyArb, picker, planFor, scriptOf, whole } from "../support/histories.ts";
import { modelRun } from "../support/model-run.ts";
import { customTool, STRICT_OBJ } from "../support/sim-plans.ts";

/*
 * A replay never ships and takes no human's answer (docs/design/m4-council-replay.md §4). Each
 * barrier is tested with the others out of the way: decide on logs the store would refuse, the
 * store on drafts no part would write, the drive on a run whose approval got in.
 */

const REPLAY: RunReplay = {
  caseId: "case-1",
  sourceRunId: "source",
  caseDigest: "a".repeat(64),
  scope: "full",
};
const marked = (event: DurableEvent): DurableEvent =>
  event.type === "run.created"
    ? { ...event, data: { ...event.data, parentRunId: "source", replay: REPLAY } }
    : event;
const ships = (d: Decision): boolean =>
  d._tag === "Ship" || (d._tag === "Resume" && d.phase === "shipping");

describe("decide on a replay", () => {
  it("ships from no state, and moves as any other run does until then", async () => {
    const seen = { starts: 0, resumes: 0, others: 0 };
    await fc.assert(
      fc.asyncProperty(historyArb, async (h) => {
        const plan = await planFor(whole(h));
        fc.pre(plan !== undefined);
        // The model writes the approvals and the ships the store refuses a replay.
        const { events } = modelRun(plan!, scriptOf(h), picker(h, 1));
        let plain = initialEngineState("r");
        let replay = initialEngineState("r");
        for (const event of events) {
          plain = foldEngine(plain, event);
          replay = foldEngine(replay, marked(event));
          const usual = decide(plan!, plain);
          const moves = decide(plan!, replay);
          expect(moves.filter(ships)).toEqual([]);
          const ship = usual.find(ships);
          if (ship === undefined) {
            seen.others += 1;
            expect(moves).toEqual(usual);
            continue;
          }
          seen[ship._tag === "Ship" ? "starts" : "resumes"] += 1;
          // It ends there, and says at which ship, rather than wait for one that never comes.
          const drafts = moves.flatMap((d) => (d._tag === "Emit" ? d.drafts : []));
          const last = drafts.at(-1);
          if (last === undefined) {
            expect(moves.every((d) => d._tag === "Resume" && d.phase === "aiSealing")).toBe(true);
          } else {
            // Nothing is left running behind the end, a ship already begun included.
            const running = Object.values(replay.run.nodes).filter((n) => n.status === "running");
            const cut = drafts.filter((d) => d.type === "node.failed");
            expect(cut.map((d) => d.nodeId!).toSorted()).toEqual(
              running.map((n) => n.nodeId).toSorted(),
            );
            expect(last).toMatchObject({
              type: "run.failed",
              data: {
                failure: "refusal",
                cause: { ...("at" in ship ? ship.at : {}), why: "ship_blocked", port: "blocked" },
              },
            });
          }
        }
      }),
      { numRuns: 60 },
    );
    expect(Math.min(...Object.values(seen))).toBeGreaterThan(10);
  }, 60_000);
});

const started: EventDraft = { type: "run.started", scope: [], data: {} };
const opened: EventDraft = {
  type: "gate.opened",
  scope: [],
  nodeId: "g",
  data: { gateId: "g1", sourceTreeSha: "base" },
};
const approval: EventDraft = {
  type: "gate.resolved",
  scope: [],
  nodeId: "g",
  data: {
    gateId: "g1",
    port: "approve",
    attestation: {
      kind: "human_approval",
      gateId: "g1",
      port: "approve",
      sourceTreeSha: "base",
      policyDigest: "p",
    },
  },
};
const shipped: ReadonlyArray<EventDraft> = [
  { type: "ship.completed", scope: [], nodeId: "s", data: { port: "blocked" } },
  {
    type: "ship.completed",
    scope: [],
    nodeId: "s",
    data: { port: "shipped", prUrl: "u", commitSha: "c" },
  },
];
const replayCreated = created({ parentRunId: "source", replay: REPLAY } as object);

const tagOf = (out: Result.Result<unknown, unknown>) =>
  Result.isFailure(out) ? (out.failure as { readonly _tag: string })._tag : "ok";

describe("the store on a replay", () => {
  const taken = (first: EventDraft, before: ReadonlyArray<EventDraft>, last: EventDraft) =>
    withStore(
      Effect.gen(function* () {
        yield* append("r", [first, started, ...before]);
        const tag = tagOf(yield* Effect.result(append("r", [last])));
        const sql = yield* WriteSql;
        const proofs = yield* sql`SELECT 1 FROM attestations`;
        const { asOfSeq } = Option.getOrThrow(yield* readSnapshot("r"));
        return { tag, wrote: asOfSeq - 2 - before.length, proofs: proofs.length };
      }),
    );

  it("takes no answer to a Gate and no end of a ship, whatever it says", async () => {
    const pushback = { ...approval, data: { gateId: "g1", port: "pushback" } } as EventDraft;
    for (const answer of [approval, pushback])
      expect(await taken(replayCreated, [opened], answer)).toEqual({
        tag: "ReplayRefused",
        wrote: 0,
        proofs: 0,
      });
    for (const end of shipped) {
      expect(await taken(replayCreated, [], end)).toMatchObject({ tag: "ReplayRefused", wrote: 0 });
      expect((await taken(created(), [], end)).tag).toBe("ok");
    }
    expect((await taken(created(), [opened], approval)).tag).toBe("ok");
  });

  it("takes none in the append that creates the run either, and keeps nothing of it", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        const tag = tagOf(
          yield* Effect.result(append("r", [replayCreated, started, opened, approval])),
        );
        return { tag, run: Option.isSome(yield* readSnapshot("r")) };
      }),
    );
    expect(out).toEqual({ tag: "ReplayRefused", run: false });
  });

  it("still opens its Gate and cancels it", async () => {
    const cancelled: EventDraft = { type: "run.cancelled", scope: [], data: {} };
    expect((await taken(replayCreated, [opened], cancelled)).tag).toBe("ok");
  });
});

describe("the checks of a replay", () => {
  const key = {
    checkId: "c",
    checkSpecDigest: "s",
    toolchainDigest: "t",
    depsDigest: "d",
    treeSha: "tree",
    baseTreeSha: "",
    mode: "live",
  } as const;

  it("stand on the passes of other runs, and leave none for them", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* append("r", [replayCreated, started]);
        yield* append("q", [created(), started]);
        const own = yield* recordProof("r", key, "source", ["a"]);
        const after = Option.isSome(yield* lookupProof(key));
        const plain = yield* recordProof("q", key, "source", ["a"]);
        const hit = Option.getOrThrow(yield* lookupProof(key));
        yield* recordProof("r", key, "source", ["b"], hit);
        const kept = Option.getOrThrow(yield* lookupProof(key));
        const { state } = Option.getOrThrow(yield* readSnapshot("r"));
        return { own: own.type, after, seq: plain.seq, hit, kept, had: state.attestations.length };
      }),
    );
    // Its own log has the pass all the same: its reviews are shown it, and it is compared.
    expect(out).toMatchObject({ own: "proof.issued", after: false, had: 2 });
    expect(out.hit).toEqual({ covers: ["a"], runId: "q", seq: out.seq });
    expect(out.kept).toEqual(out.hit);
  });
});

const gate = step({
  kind: "gate",
  id: "g",
  label: "g",
  station: "control_tower",
  portJsonSchemas: { approve: STRICT_OBJ },
} as StepDef);
const ship = step({
  kind: "ship",
  id: "s",
  label: "s",
  station: "shipping_dock",
  action: "create_pr",
  capabilities: ["github_ship"],
  requiredChecks: ["c"],
  portJsonSchemas: { shipped: STRICT_OBJ, conflict: STRICT_OBJ, blocked: STRICT_OBJ },
} as StepDef);
const graphOf = () => Effect.runPromise(compileGraph(seq(step(customTool("t", "c")), gate, ship)));

describe("the mark of a replay", () => {
  it("is recorded as the run starts, with its source for a parent", async () => {
    const ir = await graphOf();
    const [replay, plain] = await withStore(
      Effect.gen(function* () {
        yield* startFor(ir, { replay: REPLAY });
        yield* startFor(ir, { runId: "q" });
        return [(yield* readRunEvents("r", 0))[0]!.data, (yield* readRunEvents("q", 0))[0]!.data];
      }),
    );
    expect(replay).toMatchObject({ parentRunId: "source", replay: REPLAY });
    expect(Object.keys(plain!)).not.toContain("replay");
    expect(Object.keys(plain!)).not.toContain("parentRunId");
  });

  it("is neither taken off nor put on as a run is started again or comes back", async () => {
    const ir = await graphOf();
    const reason = (e: { readonly reason: string }) => e.reason;
    const out = await withStore(
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        yield* startFor(ir, { replay: REPLAY });
        yield* startFor(ir, { runId: "q" });
        const again = [
          tagOf(yield* Effect.result(append("r", [created()]))),
          tagOf(yield* Effect.result(append("q", [replayCreated]))),
        ];
        const well = [
          tagOf(yield* Effect.result(reopenRun("r", "simulate"))),
          tagOf(yield* Effect.result(reopenRun("q", "simulate"))),
        ];
        // What the store goes by and what decide goes by must say the same.
        yield* sql`UPDATE runs SET reduced_state_json = json_remove(reduced_state_json, '$.replay')
          WHERE run_id = 'r'`;
        yield* sql`UPDATE runs SET reduced_state_json = json_set(reduced_state_json, '$.replay',
          json(${JSON.stringify(REPLAY)})) WHERE run_id = 'q'`;
        const refused = [
          reason(yield* Effect.flip(reopenRun("r", "simulate"))),
          reason(yield* Effect.flip(reopenRun("q", "simulate"))),
        ];
        return { again, well, refused };
      }),
    );
    expect(out.again).toEqual(["RunExists", "RunExists"]);
    expect(out.well).toEqual(["ok", "ok"]);
    expect(out.refused).toEqual([
      "run 'r' does not agree with its log on whether it is a replay",
      "run 'q' does not agree with its log on whether it is a replay",
    ]);
  });
});

describe("a replay driven to its ship", () => {
  /** Drives `t → g → s`, the desk answering each Gate by an append, as a surface would. */
  const run = (replay: RunReplay | undefined, forced: boolean) =>
    withStore(
      Effect.gen(function* () {
        const sql = yield* WriteSql;
        const context = yield* Effect.context<never>();
        const calls = { ships: 0, answers: [] as Array<string>, prepared: 0 };
        const answered = yield* Deferred.make<void>();
        const never = () => Effect.fail(new PartDefect({ reason: "not called" }));
        const answer = (gateId: string, sourceTreeSha: string, policyDigest: string) =>
          append("r", [
            {
              ...approval,
              data: {
                gateId,
                port: "approve",
                attestation: {
                  kind: "human_approval",
                  gateId,
                  port: "approve",
                  sourceTreeSha,
                  policyDigest,
                },
              },
            } as EventDraft,
          ]);
        /** Marks the run a replay behind the store's back, in its log and in its state. */
        const mark = Effect.gen(function* () {
          const replay = JSON.stringify(REPLAY);
          yield* sql`UPDATE runs SET reduced_state_json =
            json_set(reduced_state_json, '$.replay', json(${replay}))`;
          yield* sql`UPDATE events SET envelope_json = json_set(envelope_json,
            '$.data.replay', json(${replay}), '$.data.parentRunId', 'source') WHERE seq = 1`;
        });
        const parts = Layer.mergeAll(
          Layer.succeed(AiExecutor, { run: never, seal: never }),
          Layer.succeed(ToolRunner, {
            check: () => Effect.succeed({ _tag: "exited" as const, port: "pass" }),
            fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
          }),
          Layer.succeed(GateDesk, {
            prepare: () =>
              Effect.sync(() => {
                calls.prepared += 1;
                return {};
              }),
            present: (req) =>
              Effect.gen(function* () {
                const out = yield* Effect.result(
                  answer(req.gateId, req.sourceTreeSha, req.policyDigest),
                );
                calls.answers.push(tagOf(out));
                if (!forced) return;
                yield* Deferred.succeed(answered, undefined);
                return yield* Effect.never;
              }).pipe(Effect.orDie, Effect.provide(context as never)) as Effect.Effect<void>,
          }),
          Layer.succeed(Shipper, {
            ship: () =>
              Effect.sync(() => {
                calls.ships += 1;
                return { port: "conflict" } as never;
              }),
          }),
          Layer.succeed(MapSource, { keys: never }),
          Layer.succeed(BrokerHost, { open: () => Effect.die("not called") }),
          Layer.succeed(Secrets, { capability: (execId) => Effect.succeed(execId) }),
        );
        yield* startFor(yield* Effect.promise(graphOf), replay === undefined ? {} : { replay });
        const driven = drive("r", "simulate").pipe(Effect.provide(parts));
        if (forced) {
          // Approved as any run is, then marked: as if the store had let the answer in.
          yield* Effect.raceFirst(driven, Deferred.await(answered));
          yield* mark;
        }
        const end = yield* driven;
        // Another drive, as after a restart, finds nothing left to do.
        const again = yield* driven;
        const events = yield* readRunEvents("r", 0);
        return {
          ...calls,
          status: end.run.status,
          gates: Object.values(end.run.gates).map((g) => g.status),
          tried: events.some((e) => e.type === "node.started" && e.nodeId === "s"),
          last: events.at(-1),
          types: events.slice(-2).map((e) => e.type),
          same: again.run.asOfSeq === end.run.asOfSeq,
        };
      }),
    );

  it("ends where its Gate opens, in the same append, and asks nobody", async () => {
    expect(await run(REPLAY, false)).toMatchObject({
      ships: 0,
      answers: [],
      prepared: 1,
      status: "cancelled",
      gates: ["cancelled"],
      tried: false,
      types: ["gate.opened", "run.cancelled"],
      same: true,
    });
  });

  it("is never left with an open Gate, wherever its log is cut off", async () => {
    // The store takes an append whole or not at all: the one with the Gate has the end too.
    const appends = await withStore(
      Effect.gen(function* () {
        yield* append("r", [replayCreated, started]);
        const out = yield* Effect.result(
          append("r", [opened, { type: "run.cancelled", scope: [], data: {} }, started]),
        );
        const { asOfSeq } = Option.getOrThrow(yield* readSnapshot("r"));
        return { tag: tagOf(out), asOfSeq };
      }),
    );
    expect(appends.tag).not.toBe("ok");
    expect(appends.asOfSeq).toBe(2);
  });

  it("ends before its ship even with an approval on record", async () => {
    expect(await run(undefined, true)).toMatchObject({
      ships: 0,
      answers: ["ok"],
      status: "failed",
      tried: false,
      last: {
        type: "run.failed",
        data: { failure: "refusal", cause: { nodeId: "s", why: "ship_blocked" } },
      },
    });
  });

  it("is what stops it: the same run without the mark reaches the shipper", async () => {
    expect(await run(undefined, false)).toMatchObject({ ships: 1, answers: ["ok"], tried: true });
  });
});

describe("the review settings of a run", () => {
  it("are recorded as they are given, and not at all where none are", async () => {
    const graph = await Effect.runPromise(compileGraph(step(customTool("t", "t"))));
    const review = {
      v: 1,
      reviewers: [{ role: "@a", focus: "races" }],
      verify: false,
      stopWhenUnchanged: 2,
    } as const;
    const recorded = (options: object) =>
      withStore(
        Effect.gen(function* () {
          yield* startFor(graph, { mode: "simulate", ...options });
          const [first] = yield* readRunEvents("r", 0);
          return first!.data;
        }),
      );
    expect(await recorded({ review })).toMatchObject({ review });
    expect(await recorded({})).not.toHaveProperty("review");
  });
});
