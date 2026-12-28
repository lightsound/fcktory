import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Result } from "effect";
import { drive } from "../../src/engine/drive.ts";
import {
  AiExecutor,
  BrokerHost,
  GateDesk,
  MapSource,
  ReviewedFiles,
  Secrets,
  Shipper,
  ToolRunner,
} from "../../src/engine/services.ts";
import { startRun } from "../../src/engine/start.ts";
import { council } from "../../src/ir/council.ts";
import { compileGraph, seq, step } from "../../src/ir/dsl.ts";
import { expandReview, type ReviewSettings } from "../../src/ir/expand-review.ts";
import type { ReviewV1 } from "../../src/ir/findings.ts";
import type { Cast, Flow, NodeIR } from "../../src/ir/types.ts";
import { verify } from "../../src/ir/verify.ts";
import type { DurableEvent, FailureKind } from "../../src/schema/types.ts";
import { append, readRunEvents } from "../../src/store/events.ts";
import { seal } from "../../src/store/executions.ts";
import { aiStep } from "../support/council-world.ts";
import { instructionsFor } from "../support/created.ts";
import { ENV } from "../support/hand-log.ts";
import { type Store, withStore } from "../support/harness.ts";
import { bind } from "../support/quota-world.ts";
import { STRICT_OBJ as S } from "../support/sim-plans.ts";

const HERE = { $review: true } as unknown as Flow;
const TREE = "a".repeat(40);
const CLEAN: ReviewV1 = { findings: [], cleared: [], prior: [] };
const FINDING: ReviewV1 = {
  findings: [
    {
      path: "src/a.ts",
      lines: { from: 1, to: 1, quote: "const a = 1;" },
      category: "correctness",
      severity: "major",
      origin: "change",
      claim: "wrong value",
      evidence: "a is 1",
    },
  ],
  cleared: [],
  prior: [],
};

const gate = step({
  kind: "gate",
  id: "g",
  label: "g",
  station: "control_tower",
  portJsonSchemas: { approve: S },
});

const SETTINGS: ReviewSettings = {
  v: 1,
  reviewers: [{ role: "@r1" }, { role: "@r2" }],
  verify: false,
  stopWhenUnchanged: 2,
};

const CAST: Cast = {
  "@dev": bind("anthropic", "claude", "a"),
  "@r1": bind("openai", "codex", "b"),
  "@r2": bind("google", "agy", "c"),
  "@v": bind("google", "agy", "c"),
};

type ScriptedReply =
  | { readonly port: string; readonly output: unknown }
  | { readonly failed: FailureKind };

/** The council's run to where the drive ends; `reads` are the paths asked of the tree, per read. */
const councilRun = (
  onAi: (nodeId: string, attempt: number) => ScriptedReply,
  runId = "retry-test",
  settings: ReviewSettings = SETTINGS,
  world: { readonly mode?: "live"; readonly hasFiles?: false } = {},
) =>
  withStore(
    Effect.gen(function* () {
      const flow = expandReview(seq(aiStep("impl", { role: "@dev" }), HERE, gate), settings);
      const graph = yield* compileGraph(flow);
      const mode = world.mode ?? "simulate";
      yield* startRun({
        runId,
        graph,
        cast: CAST,
        policy: { visibility: "private" },
        review: settings,
        mode,
        env: { ...ENV, baseTreeSha: TREE },
        ...(mode === "live" ? { instructions: instructionsFor(graph) } : {}),
      });
      const store = yield* Effect.context<Store>();
      const calls = new Map<string, number>();
      const reads: Array<ReadonlyArray<string>> = [];

      const parts = Layer.mergeAll(
        Layer.succeed(AiExecutor, {
          run: (req) =>
            Effect.gen(function* () {
              const n = (calls.get(req.node.id) ?? 0) + 1;
              calls.set(req.node.id, n);
              const reply = onAi(req.node.id, n);
              if ("failed" in reply) {
                return { _tag: "failed" as const, failure: reply.failed, tokens: 1, costUsd: 0 };
              }
              yield* seal(req.execId, reply.port, reply.output).pipe(
                Effect.orDie,
                Effect.provide(store),
              );
              return { _tag: "submitted" as const, treeSha: TREE, tokens: 1, costUsd: 0 };
            }),
          seal: () => Effect.die("unexpected seal"),
        }),
        Layer.succeed(ToolRunner, {
          fingerprint: Effect.succeed({
            toolchainDigest: ENV.toolchainDigest,
            depsDigest: ENV.depsDigest,
          }),
          check: () => Effect.die("no tools"),
        }),
        Layer.succeed(GateDesk, {
          present: (req) =>
            append(runId, [
              {
                type: "gate.resolved",
                scope: req.scope,
                nodeId: req.node.id,
                data: { gateId: req.gateId, port: "approve" },
              },
            ]).pipe(Effect.orDie, Effect.provide(store)),
        }),
        world.hasFiles === false
          ? Layer.empty
          : Layer.succeed(ReviewedFiles, {
              read: (_tree, paths) =>
                Effect.sync(() => {
                  reads.push(paths);
                  return new Map(paths.map((p) => [p, "const a = 1;\n"] as const));
                }),
            }),
        Layer.succeed(Shipper, { ship: () => Effect.die("no ship") }),
        Layer.succeed(MapSource, { keys: () => Effect.die("no map") }),
        Layer.succeed(BrokerHost, {
          open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
        }),
        Layer.succeed(Secrets, { capability: (id) => Effect.succeed(`cap-${id}`) }),
      );

      const end = yield* Effect.result(drive(runId, mode).pipe(Effect.provide(parts)));
      const log: Array<DurableEvent> = [];
      for (let after = 0; ;) {
        const page = yield* Effect.orDie(readRunEvents(runId, after));
        if (page.length === 0) break;
        log.push(...page);
        after = page.at(-1)!.seq;
      }
      return { calls, end, log, reads };
    }),
  );

const runCouncil = (...script: Parameters<typeof councilRun>) =>
  councilRun(...script).then(({ end, ...rest }) => ({
    ...rest,
    finalState: Result.getOrThrow(end),
  }));

describe("Part A: review council retry on no_submit", () => {
  it("keeps manual council() default without retry, and accepts optional retry", async () => {
    const manual = await Effect.runPromise(
      compileGraph(council({ id: "c", reviewers: { a: { role: "@r1" } }, timeoutMs: 1_000 })),
    );
    expect("retry" in manual.nodes["c_a"]!).toBe(false);

    const withRetry = await Effect.runPromise(
      compileGraph(
        council({
          id: "c",
          reviewers: { a: { role: "@r1" } },
          timeoutMs: 1_000,
          retry: { max: 1, on: ["no_submit"] },
        }),
      ),
    );
    expect((withRetry.nodes["c_a"] as Extract<NodeIR, { kind: "ai" }>).retry).toEqual({
      max: 1,
      on: ["no_submit"],
    });
  });

  it("keeps a verify() written by hand without retry", () => {
    const flow = verify({ id: "v", roles: [{ role: "@v" }], timeoutMs: 1_000 });
    expect(flow._tag === "step" && "retry" in flow.def).toBe(false);
  });

  it("attaches retry { max: 1, on: ['no_submit'] } on expandReview council reviewers", async () => {
    const graph = await Effect.runPromise(
      compileGraph(expandReview(seq(aiStep("impl", { role: "@dev" }), HERE, gate), SETTINGS)),
    );
    for (const id of ["review_1", "review_2"]) {
      const node = graph.nodes[id] as Extract<NodeIR, { kind: "ai" }>;
      expect(node.retry).toEqual({ max: 1, on: ["no_submit"] });
    }
  });

  it("retries a reviewer once on no_submit and counts its second attempt's answer", async () => {
    const { calls, log, finalState } = await runCouncil((nodeId, attempt) => {
      if (nodeId === "impl") return { port: "done", output: {} };
      if (nodeId === "review_1") {
        return attempt === 1 ? { failed: "no_submit" } : { port: "rejected", output: FINDING };
      }
      return { port: "approved", output: CLEAN };
    }, "retry-once");

    expect(calls.get("review_1")).toBe(2);
    expect(calls.get("review_2")).toBe(1);
    const reconciled = log.find((e) => e.type === "findings.reconciled");
    expect(reconciled?.type).toBe("findings.reconciled");
    if (reconciled?.type === "findings.reconciled") {
      expect(reconciled.data.unread).toEqual([]);
      expect(reconciled.data.solo.length).toBe(1);
    }
    // Second attempt rejected, so unopposed join did not advance to gate.
    expect(finalState.run.status).toBe("failed");
  });

  it("proceeds with reviewer missing when both attempts end with no_submit", async () => {
    const { calls, log, finalState } = await runCouncil((nodeId) => {
      if (nodeId === "impl") return { port: "done", output: {} };
      if (nodeId === "review_1") return { failed: "no_submit" };
      return { port: "approved", output: CLEAN };
    }, "retry-twice-fail");

    expect(calls.get("review_1")).toBe(2);
    expect(calls.get("review_2")).toBe(1);
    const reconciled = log.find((e) => e.type === "findings.reconciled");
    expect(reconciled?.type).toBe("findings.reconciled");
    if (reconciled?.type === "findings.reconciled") {
      expect(reconciled.data.unread?.map((u) => u.nodeId)).toEqual(["review_1"]);
    }
    expect(finalState.run.status).toBe("completed");
  });

  it.each(["crash", "sandbox_violation", "secret_detected", "quota_exhausted"] as const)(
    "does not retry reviewer on %s",
    async (failure) => {
      const { calls } = await runCouncil((nodeId) => {
        if (nodeId === "impl") return { port: "done", output: {} };
        if (nodeId === "review_1") return { failed: failure };
        return { port: "approved", output: CLEAN };
      }, `no-retry-${failure}`);
      expect(calls.get("review_1")).toBe(1);
    },
  );

  const withVerify: ReviewSettings = { ...SETTINGS, verify: { roles: [{ role: "@v" }] } };
  const verified = (onVerify: (attempt: number) => ScriptedReply, runId: string) =>
    runCouncil(
      (nodeId, attempt) => {
        if (nodeId === "impl") return { port: "done", output: {} };
        if (nodeId === "review_1") return { port: "approved", output: FINDING };
        if (nodeId === "g_verify_1") return onVerify(attempt);
        return { port: "approved", output: CLEAN };
      },
      runId,
      withVerify,
    );

  it("asks a verifier once more on no_submit, then goes on without it", async () => {
    const { calls, finalState } = await verified(() => ({ failed: "no_submit" }), "verify-twice");
    expect(calls.get("g_verify_1")).toBe(2);
    expect(finalState.run.status).toBe("completed");
  });

  it.each(["crash", "quota_exhausted"] as const)(
    "goes on without a verifier at once on %s",
    async (failure) => {
      const { calls, finalState } = await verified(
        () => ({ failed: failure }),
        `verify-${failure}`,
      );
      expect(calls.get("g_verify_1")).toBe(1);
      expect(finalState.run.status).toBe("completed");
    },
  );
});

describe("the files a council's findings are read against", () => {
  const found = (nodeId: string): ScriptedReply =>
    nodeId === "impl"
      ? { port: "done", output: {} }
      : nodeId === "review_1"
        ? { port: "rejected", output: FINDING }
        : { port: "approved", output: CLEAN };
  const clean = (nodeId: string): ScriptedReply =>
    nodeId === "impl" ? { port: "done", output: {} } : { port: "approved", output: CLEAN };

  it("are read in a live run that has them, of the paths the findings name alone", async () => {
    const { end, log, reads } = await councilRun(found, "live-files", SETTINGS, { mode: "live" });
    expect(Result.isSuccess(end)).toBe(true);
    expect(log.map((e) => e.type)).toContain("findings.reconciled");
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((paths) => paths.join() === "src/a.ts")).toBe(true);
  });

  it("are not asked for where no finding names a path", async () => {
    const { log, reads } = await councilRun(clean, "no-paths");
    expect(log.map((e) => e.type)).toContain("findings.reconciled");
    expect(reads).toEqual([]);
  });

  it("are a defect to be without in a live run, and none in a simulated one", async () => {
    const live = await councilRun(found, "live-bare", SETTINGS, { mode: "live", hasFiles: false });
    expect(Result.isFailure(live.end) ? live.end.failure : "driven").toMatchObject({
      _tag: "PartDefect",
      reason: "a live run that reviews has nothing to read the tree with",
    });
    const simulated = await councilRun(found, "sim-bare", SETTINGS, { hasFiles: false });
    expect(Result.isSuccess(simulated.end)).toBe(true);
  });
});
