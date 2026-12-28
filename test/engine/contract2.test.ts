import { describe, expect, it } from "@effect/vitest";
import { Context, Effect, Exit, Layer, Result } from "effect";
import { TestClock } from "effect/testing";
import { createHash } from "node:crypto";
import { drive } from "../../src/engine/drive.ts";
import {
  AiExecutor,
  BrokerHost,
  GateDesk,
  MapSource,
  Secrets,
  Shipper,
  ToolRunner,
} from "../../src/engine/services.ts";
import { startRun } from "../../src/engine/start.ts";
import { compileGraph, loop, seq, step } from "../../src/ir/dsl.ts";
import type { Flow } from "../../src/ir/types.ts";
import type { ArtifactRef, DurableEvent } from "../../src/schema/types.ts";
import { type Bells, readRunEvents } from "../../src/store/events.ts";
import { seal } from "../../src/store/executions.ts";
import type { ReadSql, WriteSql } from "../../src/store/sql.ts";
import { ENV } from "../support/hand-log.ts";
import { withStore } from "../support/harness.ts";
import { customAi, customTool, NON_ANTHROPIC_CAST, STRICT_OBJ } from "../support/sim-plans.ts";

/*
 * The contract's addendum 2, part 1 (docs/design/m2-contract.md §12-1; spike REPORT #1,
 * #2): an AI's instruction comes from a registry pinned by digest and recorded with the
 * run, and an AI gets its input from the log: the ports submitted so far and the checks'
 * results with their reports.
 */

type Store = WriteSql | ReadSql | Bells;
const irOf = (flow: Flow) => Effect.runPromise(compileGraph(flow));
const POLICY = { visibility: "private" as const };
const TEMPLATE = "Fix the code until the tests pass.";
const entry = (template: string) => ({
  template,
  digest: createHash("sha256").update(template).digest("hex"),
});

const refusal = (r: Result.Result<unknown, { readonly reason: string }>) =>
  Result.isFailure(r) ? r.failure.reason : "started";

describe("§12-1: the instruction registry", () => {
  it("needs a pinned instruction for every AI of a live run, and records it", async () => {
    const graph = await irOf(step(customAi("x", "@codex_dev")));
    const spec = {
      runId: "r",
      graph,
      cast: NON_ANTHROPIC_CAST,
      policy: POLICY,
      mode: "live" as const,
      env: ENV,
    };
    const out = await withStore(
      Effect.gen(function* () {
        const missing = refusal(yield* Effect.result(startRun(spec)));
        const wrong = refusal(
          yield* Effect.result(
            startRun({
              ...spec,
              instructions: { "exec-x": { template: TEMPLATE, digest: "0".repeat(64) } },
            }),
          ),
        );
        yield* startRun({ ...spec, instructions: { "exec-x": entry(TEMPLATE) } });
        const [created] = yield* Effect.orDie(readRunEvents("r", 0));
        return {
          missing,
          wrong,
          recorded: (created!.data as { instructions?: unknown }).instructions,
        };
      }),
    );
    expect(out).toEqual({
      missing: "no instruction for executor 'exec-x'",
      wrong: "the instruction for executor 'exec-x' does not match its digest",
      recorded: { "exec-x": entry(TEMPLATE) },
    });
  });
});

describe("§12-1: an AI's input, and a check's report", () => {
  it("gives the retried AI its instruction, the last ports and the failed check's report", async () => {
    const graph = await irOf(
      loop(
        { id: "L", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 },
        seq(step(customAi("x", "@codex_dev")), step(customTool("t", "ct"))),
        { repeatOn: ["fail"] },
      ),
    );
    const report: ArtifactRef = {
      artifactId: "report-1",
      kind: "check_report",
      title: "node --test",
      mimeType: "text/plain",
      byteSize: 12,
      sha256: "a".repeat(64),
      uri: "artifacts/report-1.txt",
    };
    const out = await withStore(
      Effect.gen(function* () {
        yield* startRun({
          runId: "r",
          graph,
          cast: NON_ANTHROPIC_CAST,
          policy: POLICY,
          mode: "live",
          env: ENV,
          instructions: { "exec-x": entry(TEMPLATE) },
        });
        const store = yield* Effect.context<Store>();
        const seen: Array<unknown> = [];
        let checks = 0;
        const parts = Layer.mergeAll(
          Layer.succeed(AiExecutor, {
            run: (req) =>
              Effect.gen(function* () {
                seen.push({ instruction: req.instruction, input: req.input });
                yield* seal(req.execId, "done", { ok: seen.length === 1 }).pipe(
                  Effect.provide(store),
                  Effect.orDie,
                );
                return { _tag: "submitted" as const, treeSha: "t", tokens: 0, costUsd: 0 };
              }),
            seal: () => Effect.succeed({ treeSha: `tree-${seen.length}`, tokens: 0, costUsd: 0 }),
          }),
          Layer.succeed(ToolRunner, {
            check: () =>
              Effect.sync(() => {
                checks += 1;
                return checks === 1
                  ? { _tag: "exited" as const, port: "fail", report }
                  : { _tag: "exited" as const, port: "pass" };
              }),
            fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
          }),
          Layer.succeed(GateDesk, { present: () => Effect.die("not called") }),
          Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
          Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
          Layer.succeed(BrokerHost, {
            open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
          }),
          Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
        );
        yield* drive("r", "live").pipe(Effect.provide(parts));
        const log: ReadonlyArray<DurableEvent> = yield* Effect.orDie(readRunEvents("r", 0));
        return { seen, log };
      }),
    );
    const L = (iteration: number) => ({ kind: "loop", node: "L", iteration, humanRound: 0 });
    expect(out.seen).toEqual([
      { instruction: TEMPLATE, input: { ports: [], checks: [], gates: [] } },
      {
        instruction: TEMPLATE,
        input: {
          gates: [],
          ports: [{ nodeId: "x", scope: [L(1)], port: "done", output: { ok: true } }],
          checks: [{ nodeId: "t", scope: [L(1)], checkId: "ct", status: "fail", report }],
        },
      },
    ]);
    const finished = out.log.filter((e) => e.type === "check.finished").map((e) => e.data);
    expect(finished[0]).toMatchObject({ status: "fail", reportId: "report-1" });
    expect(out.log.filter((e) => e.type === "artifact.created").map((e) => e.data)).toEqual([
      { artifact: report },
    ]);
    expect(out.log.at(-1)?.type).toBe("run.completed");
  });
});

/** Drives a one-AI live run with the given AI part; the log and what the Gate desk saw. */
const driveAi = (
  ai: (store: import("effect").Context.Context<Store>) => AiExecutor["Service"],
  flow: Flow = step(customAi("x", "@codex_dev")),
  before: "none" | "claimed" | "sealed" = "none",
  onCapability: (store: import("effect").Context.Context<Store>) => Effect.Effect<void> = () =>
    Effect.void,
) =>
  withStore(
    Effect.gen(function* () {
      const graph = yield* Effect.orDie(compileGraph(flow));
      yield* startRun({
        runId: "r",
        graph,
        cast: NON_ANTHROPIC_CAST,
        policy: POLICY,
        mode: "live",
        env: ENV,
        instructions: { "exec-x": entry(TEMPLATE) },
      });
      const store = yield* Effect.context<Store>();
      if (before !== "none") {
        const ids = { scope: [], nodeId: "x", execId: "r:x1:x", attempt: 1, data: {} };
        const { append } = yield* Effect.promise(() => import("../../src/store/events.ts"));
        const { openExecution } = yield* Effect.promise(
          () => import("../../src/store/executions.ts"),
        );
        yield* Effect.orDie(
          append("r", [
            { type: "node.queued", ...ids },
            { type: "node.started", ...ids },
          ]),
        );
        yield* Effect.orDie(
          openExecution({
            execId: "r:x1:x",
            runId: "r",
            nodeId: "x",
            scope: [],
            ports: { done: { type: "object" } },
            maxSchemaFailures: 1,
            expiresAt: 10_000,
          }),
        );
        if (before === "sealed") yield* sealNow(store, "r:x1:x");
      }
      const desk: Array<unknown> = [];
      const parts = Layer.mergeAll(
        Layer.succeed(AiExecutor, ai(store)),
        Layer.succeed(ToolRunner, {
          check: () => Effect.succeed({ _tag: "exited" as const, port: "pass" }),
          fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
        }),
        Layer.succeed(GateDesk, {
          present: (req) => Effect.sync(() => void desk.push(req.policyDigest)),
        }),
        Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
        Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
        Layer.succeed(BrokerHost, {
          open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
        }),
        Layer.succeed(Secrets, {
          capability: () => onCapability(store).pipe(Effect.as("cap")),
        }),
      );
      const exit = yield* Effect.exit(drive("r", "live").pipe(Effect.provide(parts)));
      const log: ReadonlyArray<DurableEvent> = yield* Effect.orDie(readRunEvents("r", 0));
      return { log, desk, exit };
    }),
  );

const sealNow = (store: import("effect").Context.Context<Store>, execId: string) =>
  seal(execId, "done", { ok: true }).pipe(Effect.provide(store), Effect.orDie);

describe("§12-2: the tree is the one at submit time, and a seal can be refused", () => {
  it("seals with the tree the AI part froze at submit, without calling seal()", async () => {
    const { log } = await driveAi((store) => ({
      run: (req) =>
        sealNow(store, req.execId).pipe(
          Effect.as({ _tag: "submitted" as const, treeSha: "frozen", tokens: 3, costUsd: 0 }),
        ),
      seal: () => Effect.die("not called"),
    }));
    expect(log.find((e) => e.type === "exec.sealed")?.data).toEqual({ treeSha: "frozen" });
    expect(log.at(-1)?.type).toBe("run.completed");
  });

  it("fails a sealed AI whose submission the part refused (secret_detected)", async () => {
    const { log } = await driveAi((store) => ({
      run: (req) =>
        sealNow(store, req.execId).pipe(
          Effect.as({
            _tag: "failed" as const,
            failure: "secret_detected" as const,
            tokens: 0,
            costUsd: 0,
          }),
        ),
      seal: () => Effect.die("not called"),
    }));
    expect(log.filter((e) => e.type === "node.failed").map((e) => e.data)).toEqual([
      { failure: "secret_detected" },
    ]);
    expect(log.at(-1)).toMatchObject({ type: "run.failed", data: { failure: "secret_detected" } });
  });

  it("fails a resumed seal the part refuses (sandbox_violation)", async () => {
    const { log } = await driveAi(
      () => ({
        run: () => Effect.die("not called"),
        seal: () => Effect.succeed({ rejected: "sandbox_violation" as const, detail: "at a.ts" }),
      }),
      undefined,
      "sealed",
    );
    expect(log.filter((e) => e.type === "node.failed").map((e) => e.data)).toEqual([
      { failure: "sandbox_violation", sealRefused: true, detail: "at a.ts" },
    ]);
    expect(log.at(-1)).toMatchObject({
      type: "run.failed",
      data: { failure: "sandbox_violation" },
    });
  });
});

describe("§12-2: usage as it comes, and the end of an actor cut off", () => {
  it("records observed usage, and actor.finished on a restart's lease_lost", async () => {
    const used = await driveAi((store) => ({
      run: (req) =>
        Effect.gen(function* () {
          yield* req.observe({ _tag: "usage", tokens: 5, costUsd: 0.01 });
          yield* sealNow(store, req.execId);
          return { _tag: "submitted" as const, treeSha: "t", tokens: 0, costUsd: 0 };
        }),
      seal: () => Effect.die("not called"),
    }));
    expect(used.log.filter((e) => e.type === "usage.reported").map((e) => e.data)).toContainEqual({
      tokens: 5,
      costUsd: 0.01,
      station: "forge",
    });
    const cut = await driveAi(
      () => ({ run: () => Effect.die("not called"), seal: () => Effect.die("not called") }),
      undefined,
      "claimed",
    );
    const types = cut.log.map((e) => e.type);
    expect(types.slice(types.indexOf("node.failed"))).toContain("actor.finished");
  });
});

describe("§12-2: quota, reuse and the Gate desk", () => {
  it("records a quota window with ms and in-range values, and drops an unknown status", async () => {
    const { log } = await driveAi((store) => ({
      run: (req) =>
        Effect.gen(function* () {
          yield* req.observe({
            _tag: "quota",
            observation: {
              vendor: "openai",
              accountId: "sub-openai",
              window: "seven_day",
              status: "allowed",
              utilization: 1.3,
              resetsAt: 1_798_228_800_000.5,
            },
          });
          yield* req.observe({
            _tag: "quota",
            observation: {
              vendor: "openai",
              accountId: "sub-openai",
              window: "five_hour",
              status: "weird" as never,
            },
          });
          yield* sealNow(store, req.execId);
          return { _tag: "submitted" as const, treeSha: "t", tokens: 0, costUsd: 0 };
        }),
      seal: () => Effect.die("not called"),
    }));
    expect(log.filter((e) => e.type === "quota.observed").map((e) => e.data)).toEqual([
      {
        vendor: "openai",
        accountId: "sub-openai",
        window: "seven_day",
        status: "allowed",
        utilization: 1,
        resetsAt: 1_798_228_800_001,
      },
    ]);
    expect(log.at(-1)?.type).toBe("run.completed");
  });

  it("hands the Gate desk the run's policy digest", async () => {
    const { desk } = await driveAi(
      () => ({ run: () => Effect.die("not called"), seal: () => Effect.die("not called") }),
      step({
        kind: "gate",
        id: "g",
        label: "g",
        station: "control_tower",
        portJsonSchemas: { approve: STRICT_OBJ },
      }),
    );
    expect(desk).toHaveLength(1);
    expect(typeof desk[0]).toBe("string");
    expect((desk[0] as string).length).toBe(64);
  });
});

describe("§12-2: a reused pass names where it came from (REPORT 3b-1)", () => {
  it("puts the cached run and seq on the second run's proof.issued", async () => {
    const graph = await irOf(step(customTool("t", "ct")));
    const proofs = await withStore(
      Effect.gen(function* () {
        const parts = Layer.mergeAll(
          Layer.succeed(AiExecutor, {
            run: () => Effect.die("not called"),
            seal: () => Effect.die("not called"),
          }),
          Layer.succeed(ToolRunner, {
            check: () => Effect.succeed({ _tag: "exited" as const, port: "pass" }),
            fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
          }),
          Layer.succeed(GateDesk, { present: () => Effect.die("not called") }),
          Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
          Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
          Layer.succeed(BrokerHost, { open: () => Effect.die("not called") }),
          Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
        );
        const proofOf = (runId: string) =>
          Effect.gen(function* () {
            yield* startRun({ runId, graph, cast: {}, policy: POLICY, mode: "live", env: ENV });
            yield* drive(runId, "live").pipe(Effect.provide(parts));
            const log: ReadonlyArray<DurableEvent> = yield* Effect.orDie(readRunEvents(runId, 0));
            return log.find((e) => e.type === "proof.issued")!;
          });
        return [yield* proofOf("one"), yield* proofOf("two")];
      }),
    );
    expect((proofs[0]!.data as { reusedFrom?: unknown }).reusedFrom).toBeUndefined();
    expect((proofs[1]!.data as { reusedFrom?: unknown }).reusedFrom).toEqual({
      runId: "one",
      seq: proofs[0]!.seq,
    });
  });
});

// ---------------------------------------------------------------------------
// The first audit of addendum 2 (Gemini, ledger §23-3)

const failedOut = (failure: "secret_detected" | "schema_unmet", tokens = 0) => ({
  _tag: "failed" as const,
  failure,
  tokens,
  costUsd: 0,
});

/**
 * A live run of one AI, `x`, brought to where it submitted and is not sealed yet; its attempt
 * began with `started` as its record.
 */
const sealingOn = (
  started: Extract<DurableEvent, { readonly type: "node.started" }>["data"] = {},
) =>
  Effect.gen(function* () {
    const graph = yield* Effect.orDie(compileGraph(step(customAi("x", "@codex_dev"))));
    yield* startRun({
      runId: "r",
      graph,
      cast: NON_ANTHROPIC_CAST,
      policy: POLICY,
      mode: "live",
      env: ENV,
      instructions: { "exec-x": entry(TEMPLATE) },
    });
    const { append } = yield* Effect.promise(() => import("../../src/store/events.ts"));
    const { openExecution } = yield* Effect.promise(() => import("../../src/store/executions.ts"));
    const store = yield* Effect.context<Store>();
    const ids = { scope: [], nodeId: "x", execId: "r:x1:x", attempt: 1 };
    yield* Effect.orDie(
      append("r", [
        { type: "node.queued", ...ids, data: {} },
        { type: "node.started", ...ids, data: started },
      ]),
    );
    yield* Effect.orDie(
      openExecution({
        execId: "r:x1:x",
        runId: "r",
        nodeId: "x",
        scope: [],
        ports: { done: { type: "object" } },
        maxSchemaFailures: 1,
        expiresAt: 10_000,
      }),
    );
    yield* sealNow(store, "r:x1:x");
    return { append, ids };
  });
const sealing = sealingOn();

describe("an attempt the log puts on a candidate the cast does not have", () => {
  it("is not sealed: the drive stops with a defect that names the role", async () => {
    const end = await withStore(
      Effect.gen(function* () {
        yield* sealingOn({ binding: { index: 3, vendor: "openai", model: "none such" } });
        const parts = Layer.mergeAll(
          Layer.succeed(AiExecutor, {
            run: () => Effect.die("not called"),
            seal: () => Effect.die("not called"),
          }),
          Layer.succeed(ToolRunner, {
            check: () => Effect.die("not called"),
            fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
          }),
          Layer.succeed(GateDesk, { present: () => Effect.die("not called") }),
          Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
          Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
          Layer.succeed(BrokerHost, { open: () => Effect.die("not called") }),
          Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
        );
        return yield* Effect.result(drive("r", "live").pipe(Effect.provide(parts)));
      }),
    );
    expect(Result.isFailure(end) ? end.failure : "driven").toMatchObject({
      _tag: "PartDefect",
      reason: "the log names no candidate of '@codex_dev'",
    });
  });
});

describe("audit B1: the store seals and completes only the attempt that is sealing", () => {
  it("refuses a second seal, and a seal of an attempt refused for a secret", async () => {
    const tags = await withStore(
      Effect.gen(function* () {
        const { append, ids } = yield* sealing;
        const sealed = [
          { type: "exec.sealed" as const, ...ids, data: { treeSha: "t" } },
          { type: "node.completed" as const, ...ids, data: { port: "done" } },
        ];
        const tag = (r: Result.Result<unknown, unknown>) =>
          Result.isFailure(r) ? (r.failure as { _tag: string })._tag : "ok";
        const first = tag(yield* Effect.result(append("r", sealed)));
        const again = tag(yield* Effect.result(append("r", sealed)));
        return { first, again };
      }),
    );
    expect(tags).toEqual({ first: "ok", again: "NodeNotRunning" });
  });

  it("seals only under the sealing execId, and completes an AI only once it is sealed", async () => {
    const tags = await withStore(
      Effect.gen(function* () {
        const { append, ids } = yield* sealing;
        const tag = (r: Result.Result<unknown, unknown>) =>
          Result.isFailure(r) ? (r.failure as { _tag: string })._tag : "ok";
        const seal = (execId: string) => ({
          type: "exec.sealed" as const,
          ...ids,
          execId,
          data: { treeSha: "t" },
        });
        const complete = { type: "node.completed" as const, ...ids, data: { port: "done" } };
        const otherSeal = tag(yield* Effect.result(append("r", [seal("r:x1:other")])));
        const earlyCompletion = tag(yield* Effect.result(append("r", [complete])));
        const ownSeal = tag(yield* Effect.result(append("r", [seal("r:x1:x")])));
        const completion = tag(yield* Effect.result(append("r", [complete])));
        return { otherSeal, earlyCompletion, ownSeal, completion };
      }),
    );
    expect(tags).toEqual({
      otherSeal: "NodeNotRunning",
      earlyCompletion: "NodeNotRunning",
      ownSeal: "ok",
      completion: "ok",
    });
  });

  it("does not bring back an attempt refused for a secret", async () => {
    const tag = await withStore(
      Effect.gen(function* () {
        const { append, ids } = yield* sealing;
        yield* Effect.orDie(
          append("r", [{ type: "node.failed", ...ids, data: { failure: "secret_detected" } }]),
        );
        const late = yield* Effect.result(
          append("r", [
            { type: "exec.sealed", ...ids, data: { treeSha: "with-secret" } },
            { type: "node.completed", ...ids, data: { port: "done" } },
          ]),
        );
        return Result.isFailure(late) ? (late.failure as { _tag: string })._tag : "ok";
      }),
    );
    expect(tag).toBe("NodeNotRunning");
  });
});

describe("audit B2: a cancelled run starts no AI", () => {
  it("does not call the AI when the run is cancelled after the claim", async () => {
    let runs = 0;
    const { log } = await driveAi(
      () => ({
        run: () =>
          Effect.sync(() => {
            runs += 1;
            return failedOut("secret_detected");
          }),
        seal: () => Effect.die("not called"),
      }),
      undefined,
      "none",
      (store) =>
        Effect.promise(() => import("../../src/store/events.ts")).pipe(
          Effect.flatMap(({ append }) =>
            append("r", [{ type: "run.cancelled", scope: [], data: {} }]),
          ),
          Effect.provide(store),
          Effect.orDie,
          Effect.asVoid,
        ),
    );
    expect(runs).toBe(0);
    expect(log.at(-1)?.type).toBe("run.cancelled");
  });
});

describe("audit B3, B5: an AI's end is recorded however it ended", () => {
  it("records the usage and the actor's end after the broker failed the attempt", async () => {
    const { log } = await driveAi((store) => ({
      run: (req) =>
        Effect.gen(function* () {
          const { rejectSubmission } = yield* Effect.promise(
            () => import("../../src/store/executions.ts"),
          );
          yield* rejectSubmission(req.execId, ["bad"]).pipe(Effect.provide(store), Effect.orDie);
          yield* rejectSubmission(req.execId, ["bad"]).pipe(Effect.provide(store), Effect.orDie);
          return failedOut("schema_unmet", 77);
        }),
      seal: () => Effect.die("not called"),
    }));
    const types = log.map((e) => e.type);
    expect(types).toContain("actor.finished");
    // In one append, as any end of an AI: the actor's end, then what it used.
    expect(types.slice(-4)).toEqual([
      "node.failed",
      "actor.finished",
      "usage.reported",
      "run.failed",
    ]);
    expect(log.filter((e) => e.type === "usage.reported").map((e) => e.data)).toContainEqual({
      tokens: 77,
      costUsd: 0,
      station: "forge",
    });
  });

  it("stops with a defect, not lease_lost, when the AI says it submitted and nothing was", async () => {
    let runs = 0;
    const { log } = await driveAi(
      () => ({
        run: () =>
          Effect.sync(() => {
            runs += 1;
            return { _tag: "submitted" as const, treeSha: "ghost", tokens: 50, costUsd: 0 };
          }),
        seal: () => Effect.die("not called"),
      }),
      step({
        ...(customAi("x", "@codex_dev") as Extract<
          import("../../src/ir/types.ts").StepDef,
          { kind: "ai" }
        >),
        retry: { max: 1, on: ["lease_lost"] },
      }),
    );
    expect(runs).toBe(1);
    expect(log.filter((e) => e.type === "node.failed")).toEqual([]);
    expect(log.map((e) => e.type)).toContain("actor.finished");
    expect(log.at(-1)).toMatchObject({ type: "run.failed", data: { failure: "crash" } });
  });
});

describe("audit B4: a quota value from outside never crashes the run", () => {
  it("drops or keeps in range what the schema could not take", async () => {
    const { log } = await driveAi((store) => ({
      run: (req) =>
        Effect.gen(function* () {
          for (const observation of [
            { vendor: "openai", accountId: "a", window: "w1", status: "allowed", resetsAt: 1e20 },
            {
              vendor: "openai",
              accountId: "a",
              window: "w2",
              status: "allowed",
              resetsAt: Infinity,
            },
            { vendor: "openai", accountId: "a", window: "w3", status: "allowed", utilization: NaN },
            { vendor: "someone", accountId: "a", window: "w4", status: "allowed" },
            { vendor: "openai", accountId: "a", window: 5, status: "allowed" },
            { vendor: "openai", accountId: 5, window: "w6", status: "allowed" },
            { vendor: "openai", accountId: "a", window: "w7", status: "soon" },
            { vendor: "cognition", accountId: "a", window: "w8", status: "allowed" },
            { vendor: "openai", accountId: "a", window: "w9", status: "allowed", resetsAt: 0 },
          ]) {
            yield* req.observe({ _tag: "quota", observation: observation as never });
          }
          yield* sealNow(store, req.execId);
          return { _tag: "submitted" as const, treeSha: "t", tokens: 0, costUsd: 0 };
        }),
      seal: () => Effect.die("not called"),
    }));
    expect(log.filter((e) => e.type === "quota.observed").map((e) => e.data)).toEqual([
      { vendor: "openai", accountId: "a", window: "w1", status: "allowed" },
      { vendor: "openai", accountId: "a", window: "w2", status: "allowed" },
      { vendor: "openai", accountId: "a", window: "w3", status: "allowed" },
      { vendor: "cognition", accountId: "a", window: "w8", status: "allowed" },
      { vendor: "openai", accountId: "a", window: "w9", status: "allowed", resetsAt: 0 },
    ]);
    expect(log.at(-1)?.type).toBe("run.completed");
  });
});

describe("audit B6, N1: an AI's input holds only sealed work, the last per node", () => {
  it("does not hand a retry the submission refused for a secret", async () => {
    const seen: Array<unknown> = [];
    await driveAi(
      (store) => ({
        run: (req) =>
          Effect.gen(function* () {
            seen.push(req.input.ports);
            yield* sealNow(store, req.execId);
            return seen.length === 1
              ? failedOut("secret_detected")
              : { _tag: "submitted" as const, treeSha: "t", tokens: 0, costUsd: 0 };
          }),
        seal: () => Effect.die("not called"),
      }),
      step({
        ...(customAi("x", "@codex_dev") as Extract<
          import("../../src/ir/types.ts").StepDef,
          { kind: "ai" }
        >),
        retry: { max: 1, on: ["secret_detected"] },
      }),
    );
    expect(seen).toEqual([[], []]);
  });

  it("gives the third round's AI only the last round's port and check", async () => {
    const seen: Array<{ ports: number; checks: number }> = [];
    let checks = 0;
    await withStore(
      Effect.gen(function* () {
        const graph = yield* Effect.orDie(
          compileGraph(
            loop(
              { id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 1 },
              seq(step(customAi("x", "@codex_dev")), step(customTool("t", "ct"))),
              { repeatOn: ["fail"] },
            ),
          ),
        );
        yield* startRun({
          runId: "r",
          graph,
          cast: NON_ANTHROPIC_CAST,
          policy: POLICY,
          mode: "live",
          env: ENV,
          instructions: { "exec-x": entry(TEMPLATE) },
        });
        const store = yield* Effect.context<Store>();
        const parts = Layer.mergeAll(
          Layer.succeed(AiExecutor, {
            run: (req) =>
              Effect.gen(function* () {
                seen.push({ ports: req.input.ports.length, checks: req.input.checks.length });
                yield* sealNow(store, req.execId);
                return {
                  _tag: "submitted" as const,
                  treeSha: `t${seen.length}`,
                  tokens: 0,
                  costUsd: 0,
                };
              }),
            seal: () => Effect.die("not called"),
          }),
          Layer.succeed(ToolRunner, {
            check: () =>
              Effect.sync(() => {
                checks += 1;
                return { _tag: "exited" as const, port: checks < 3 ? "fail" : "pass" };
              }),
            fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
          }),
          Layer.succeed(GateDesk, { present: () => Effect.die("not called") }),
          Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
          Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
          Layer.succeed(BrokerHost, {
            open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
          }),
          Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
        );
        yield* drive("r", "live").pipe(Effect.provide(parts));
      }),
    );
    expect(seen).toEqual([
      { ports: 0, checks: 0 },
      { ports: 1, checks: 1 },
      { ports: 1, checks: 1 },
    ]);
  });
});

describe("audit N2: a missing instruction is named the same way whatever the graph's order", () => {
  it("names the first missing executor by name, and an inherited name is missing too", async () => {
    const refusedFor = (flow: Flow, instructions?: Record<string, ReturnType<typeof entry>>) =>
      withStore(
        Effect.gen(function* () {
          const graph = yield* Effect.orDie(compileGraph(flow));
          return refusal(
            yield* Effect.result(
              startRun({
                runId: "r",
                graph,
                cast: NON_ANTHROPIC_CAST,
                policy: POLICY,
                mode: "live",
                env: ENV,
                ...(instructions === undefined ? {} : { instructions }),
              }),
            ),
          );
        }),
      );
    const ai = (id: string, executorId?: string) =>
      step({
        ...(customAi(id, "@codex_dev") as Extract<
          import("../../src/ir/types.ts").StepDef,
          { kind: "ai" }
        >),
        ...(executorId === undefined ? {} : { executorId }),
      });
    expect(
      await Promise.all([
        refusedFor(seq(ai("b"), ai("a"))),
        refusedFor(seq(ai("a"), ai("b"))),
        refusedFor(ai("x", "toString"), {}),
      ]),
    ).toEqual([
      "no instruction for executor 'exec-a'",
      "no instruction for executor 'exec-a'",
      "no instruction for executor 'toString'",
    ]);
  });
});

describe("audit N2: an AI is handed the run's own instruction alone", () => {
  it("hands none to an executor whose name every object inherits", async () => {
    const seen: Array<unknown> = [];
    await withStore(
      Effect.gen(function* () {
        const graph = yield* Effect.orDie(
          compileGraph(step({ ...customAi("x", "@codex_dev"), executorId: "toString" } as never)),
        );
        // A simulated run needs no instruction, so this one records none.
        yield* startRun({
          runId: "r",
          graph,
          cast: NON_ANTHROPIC_CAST,
          policy: POLICY,
          mode: "simulate",
          env: ENV,
        });
        const parts = Layer.mergeAll(
          Layer.succeed(AiExecutor, {
            run: (req) =>
              Effect.sync(() => {
                seen.push(req.instruction);
                return {
                  _tag: "failed" as const,
                  failure: "timeout" as const,
                  tokens: 0,
                  costUsd: 0,
                };
              }),
            seal: () => Effect.die("not called"),
          }),
          Layer.succeed(ToolRunner, {
            check: () => Effect.die("not called"),
            fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
          }),
          Layer.succeed(GateDesk, { present: () => Effect.die("not called") }),
          Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
          Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
          Layer.succeed(BrokerHost, {
            open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
          }),
          Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
        );
        yield* Effect.exit(drive("r", "simulate").pipe(Effect.provide(parts)));
      }),
    );
    expect(seen).toEqual([undefined]);
  });
});

describe("audit R2-N1: the AI's input is read before the last look at the run", () => {
  it("does not call the AI when the run is cancelled while its input is read", async () => {
    let runs = 0;
    const last = await withStore(
      Effect.gen(function* () {
        const graph = yield* Effect.orDie(compileGraph(step(customAi("x", "@codex_dev"))));
        yield* startRun({
          runId: "r",
          graph,
          cast: NON_ANTHROPIC_CAST,
          policy: POLICY,
          mode: "live",
          env: ENV,
          instructions: { "exec-x": entry(TEMPLATE) },
        });
        const store = yield* Effect.context<Store>();
        const { append } = yield* Effect.promise(() => import("../../src/store/events.ts"));
        const { instrument } = yield* Effect.promise(() => import("../support/harness.ts"));
        const { ReadSql } = yield* Effect.promise(() => import("../../src/store/sql.ts"));
        // The broker is open; the next read from the log's start is the AI's input. A cancel
        // lands while it is read.
        let open = false;
        const { context: reads } = instrument(ReadSql, yield* ReadSql, (_sql, rows) => {
          const first = (rows as ReadonlyArray<{ envelope?: string }>)[0]?.envelope;
          if (!open || first === undefined || (JSON.parse(first) as { seq: number }).seq !== 1) {
            return Effect.void;
          }
          open = false;
          return append("r", [{ type: "run.cancelled", scope: [], data: {} }]).pipe(
            Effect.provide(store),
            Effect.orDie,
            Effect.asVoid,
          );
        });
        const parts = Layer.mergeAll(
          Layer.succeed(AiExecutor, {
            run: () =>
              Effect.sync(() => {
                runs += 1;
                return failedOut("secret_detected");
              }),
            seal: () => Effect.die("not called"),
          }),
          Layer.succeed(ToolRunner, {
            check: () => Effect.die("not called"),
            fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
          }),
          Layer.succeed(GateDesk, { present: () => Effect.die("not called") }),
          Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
          Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
          Layer.succeed(BrokerHost, {
            open: () =>
              Effect.sync(() => {
                open = true;
                return { handler: () => Promise.resolve(new Response()) };
              }),
          }),
          Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
        );
        yield* Effect.exit(drive("r", "live").pipe(Effect.provide(parts), Effect.provide(reads)));
        return (yield* Effect.orDie(readRunEvents("r", 0))).at(-1)?.type;
      }),
    );
    expect({ runs, last }).toEqual({ runs: 0, last: "run.cancelled" });
  });
});

describe("drive-cancel: a cancel stops a running AI (addendum 2 R2-N2)", () => {
  /** An AI that cancels its run through `bells` (ours or another server's), then runs on. */
  const cancelling = (own: boolean) => {
    let interrupted = 0;
    const ai = (store: import("effect").Context.Context<Store>): AiExecutor["Service"] => ({
      run: () =>
        Effect.gen(function* () {
          const events = yield* Effect.promise(() => import("../../src/store/events.ts"));
          const { WriteSql, ReadSql } = yield* Effect.promise(
            () => import("../../src/store/sql.ts"),
          );
          const cancel = events.append("r", [{ type: "run.cancelled", scope: [], data: {} }]);
          yield* own
            ? cancel.pipe(Effect.provide(store), Effect.orDie)
            : // Another server's bells: the same store, none of the driver's bells ring.
              cancel.pipe(
                Effect.provide(Layer.fresh(events.bellsLayer)),
                Effect.provideService(WriteSql, Context.get(store, WriteSql)),
                Effect.provideService(ReadSql, Context.get(store, ReadSql)),
                Effect.orDie,
              );
          // No other write follows; only the driver's own second look can see the end.
          yield* TestClock.adjust(1000);
          return yield* Effect.never;
        }).pipe(Effect.onInterrupt(() => Effect.sync(() => void (interrupted += 1)))),
      seal: () => Effect.die("not called"),
    });
    return { ai, interrupted: () => interrupted };
  };

  for (const own of [true, false]) {
    it(`interrupts the AI once the run is cancelled (${own ? "our bells" : "another server's bells"}), writes nothing after, and returns the cancelled run (audit B1, N3)`, async () => {
      const { ai, interrupted } = cancelling(own);
      const { log, exit } = await driveAi(ai);
      expect(interrupted()).toBe(1);
      expect(log.at(-1)?.type).toBe("run.cancelled");
      expect(Exit.isSuccess(exit) && exit.value.run.status).toBe("cancelled");
    }, 5000);
  }
});

describe("drive-cancel audit B2, B3: what a run returns, once a submission came in", () => {
  /** An AI that submits, then returns `failed` with `extra` fields and unobserved usage. */
  const submittedThenFailed = (extra: Record<string, unknown>) => {
    const calls = { runs: 0, seals: 0 };
    const ai = (store: import("effect").Context.Context<Store>): AiExecutor["Service"] => ({
      run: (req) =>
        Effect.gen(function* () {
          calls.runs += 1;
          yield* req.observe({ _tag: "usage", tokens: 5, costUsd: 0.05 });
          yield* sealNow(store, req.execId);
          return {
            _tag: "failed" as const,
            failure: "lease_lost" as const,
            tokens: 7,
            costUsd: 0.07,
            ...extra,
          };
        }),
      seal: () =>
        Effect.sync(() => {
          calls.seals += 1;
          return { treeSha: "tree1", tokens: 0, costUsd: 0 };
        }),
    });
    return { ai, calls };
  };
  const retried = step({
    ...(customAi("x", "@codex_dev") as Extract<
      import("../../src/ir/types.ts").StepDef,
      { kind: "ai" }
    >),
    retry: { max: 1, on: ["lease_lost"] },
  });

  it("never takes a part's own sealRefused: the submission wins and is sealed (B2)", async () => {
    for (const extra of [{}, { sealRefused: true }]) {
      const { ai, calls } = submittedThenFailed(extra);
      const { log } = await driveAi(ai, retried);
      expect(calls).toEqual({ runs: 1, seals: 1 });
      expect(log.filter((e) => e.type === "node.failed")).toEqual([]);
      expect(log.find((e) => e.type === "exec.sealed")?.data).toEqual({ treeSha: "tree1" });
      expect(log.at(-1)?.type).toBe("run.completed");
    }
  });

  it("fails it once as lease_lost, sealing nothing, when the seal refuses it too (M4-2e)", async () => {
    const { ai } = submittedThenFailed({});
    const { log } = await driveAi(
      (store) => ({
        ...ai(store),
        seal: () => Effect.succeed({ rejected: "lease_lost" as const }),
      }),
      step(customAi("x", "@codex_dev")),
    );
    expect(log.filter((e) => e.type === "node.failed").map((e) => e.data)).toEqual([
      { failure: "lease_lost", sealRefused: true },
    ]);
    expect(log.filter((e) => e.type === "exec.sealed")).toEqual([]);
    expect(log.filter((e) => e.type === "actor.finished")).toHaveLength(1);
    expect(log.at(-1)).toMatchObject({ type: "run.failed", data: { failure: "lease_lost" } });
  });

  it("counts the run's unobserved usage once when its failure loses to the submission (B3)", async () => {
    const { ai } = submittedThenFailed({});
    const { log } = await driveAi(ai, retried);
    const usage = log.filter((e) => e.type === "usage.reported").map((e) => e.data.tokens);
    expect(usage.reduce((a, b) => a + b, 0)).toBe(12);
    expect(log.filter((e) => e.type === "actor.finished")).toHaveLength(1);
  });
});

describe("drive-cancel: a resumed seal with no work tree left", () => {
  it("fails the sealed attempt as lease_lost, which the graph's retry may run again", async () => {
    let runs = 0;
    const { log } = await driveAi(
      (store) => ({
        run: (req) =>
          Effect.gen(function* () {
            runs += 1;
            yield* sealNow(store, req.execId);
            return { _tag: "submitted" as const, treeSha: "t2", tokens: 0, costUsd: 0 };
          }),
        seal: () => Effect.succeed({ rejected: "lease_lost" as const }),
      }),
      step({
        ...(customAi("x", "@codex_dev") as Extract<
          import("../../src/ir/types.ts").StepDef,
          { kind: "ai" }
        >),
        retry: { max: 1, on: ["lease_lost"] },
      }),
      "sealed",
    );
    expect(log.filter((e) => e.type === "node.failed").map((e) => e.data)).toEqual([
      { failure: "lease_lost", sealRefused: true },
    ]);
    expect(runs).toBe(1);
    expect(log.at(-1)?.type).toBe("run.completed");
  });
});

describe("3a-5: a resumed seal refused for want of the token", () => {
  it("fails the sealed attempt as auth_required (sealRefused), which the graph's retry may run again", async () => {
    let runs = 0;
    const { log } = await driveAi(
      (store) => ({
        run: (req) =>
          Effect.gen(function* () {
            runs += 1;
            yield* sealNow(store, req.execId);
            return { _tag: "submitted" as const, treeSha: "t2", tokens: 0, costUsd: 0 };
          }),
        seal: () => Effect.succeed({ rejected: "auth_required" as const }),
      }),
      step({
        ...(customAi("x", "@codex_dev") as Extract<
          import("../../src/ir/types.ts").StepDef,
          { kind: "ai" }
        >),
        retry: { max: 1, on: ["auth_required"] },
      }),
      "sealed",
    );
    expect(log.filter((e) => e.type === "node.failed").map((e) => e.data)).toEqual([
      { failure: "auth_required", sealRefused: true },
    ]);
    expect(runs).toBe(1);
    expect(log.at(-1)?.type).toBe("run.completed");
  });
});

describe("drive-cancel: only the part's answer to a seal may fail a sealed attempt", () => {
  it("refuses a lease_lost without sealRefused on a sealing node, and takes one with it", async () => {
    const tags = await withStore(
      Effect.gen(function* () {
        const { append, ids } = yield* sealing;
        const tag = (r: Result.Result<unknown, unknown>) =>
          Result.isFailure(r) ? (r.failure as { _tag: string })._tag : "ok";
        const failed = (data: { failure: "lease_lost" | "crash"; sealRefused?: true }) =>
          Effect.result(append("r", [{ type: "node.failed", ...ids, data }]));
        return {
          restart: tag(yield* failed({ failure: "lease_lost" })),
          // The mark makes no other kind a seal's answer.
          crash: tag(yield* failed({ failure: "crash", sealRefused: true })),
          seal: tag(yield* failed({ failure: "lease_lost", sealRefused: true })),
        };
      }),
    );
    expect(tags).toEqual({ restart: "NodeSealed", crash: "NodeSealed", seal: "ok" });
  });
});
