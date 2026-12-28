import { describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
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
  type AiInput,
} from "../../src/engine/services.ts";
import { startRun } from "../../src/engine/start.ts";
import { compileGraph, seq, step } from "../../src/ir/dsl.ts";
import type { Cast, StepDef } from "../../src/ir/types.ts";
import type { GateRiskReport } from "../../src/schema/types.ts";
import { seal } from "../../src/store/executions.ts";
import { ENV } from "../support/hand-log.ts";
import { type Store, withStore } from "../support/harness.ts";
import { customAi } from "../support/sim-plans.ts";

const CAST: Cast = {
  "@dev": {
    vendor: "anthropic",
    cli: "claude",
    accountId: "sub-a",
    model: "claude-sonnet-5-6",
    authProfile: "subscription",
  },
  "@rev": {
    vendor: "openai",
    cli: "codex",
    accountId: "sub-o",
    model: "gpt-6-luna",
    authProfile: "subscription",
  },
};

const makeGraph = (showsChange?: true) =>
  compileGraph(
    seq(
      step(customAi("impl", "@dev")),
      step({
        ...customAi("judge", "@rev"),
        workspace: "readonly",
        station: "lab_deep",
        ...(showsChange === undefined ? {} : { showsChange }),
      } as StepDef),
    ),
  );

const baseParts = (overrides: {
  readonly ai?: Partial<AiExecutor["Service"]>;
  readonly desk?: GateDesk["Service"];
}) =>
  Layer.mergeAll(
    Layer.succeed(AiExecutor, {
      run: () => Effect.die("unexpected run"),
      seal: () => Effect.die("unexpected seal"),
      ...overrides.ai,
    }),
    Layer.succeed(ToolRunner, {
      fingerprint: Effect.succeed({
        toolchainDigest: ENV.toolchainDigest,
        depsDigest: ENV.depsDigest,
      }),
      check: () => Effect.die("not called"),
    }),
    Layer.succeed(GateDesk, overrides.desk ?? { present: () => Effect.die("not called") }),
    Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
    Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
    Layer.succeed(BrokerHost, {
      open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
    }),
    Layer.succeed(Secrets, { capability: (id) => Effect.succeed(`cap-${id}`) }),
  );

const policy = { visibility: "private" as const, protectedPaths: ["secret/**"] };

describe("showsChange in moves.ts", () => {
  it("passes look result to showsChange AI, and escalates protectedHits to tier2", async () => {
    await withStore(
      Effect.gen(function* () {
        const graph = yield* makeGraph(true);
        yield* startRun({
          runId: "sc-1",
          graph,
          cast: CAST,
          policy,
          mode: "simulate",
          env: ENV,
        });

        const seenInputs = new Map<string, AiInput>();
        const lookCalls: Array<{
          readonly baseTreeSha: string;
          readonly sourceTreeSha: string;
          readonly protectedPaths: ReadonlyArray<string>;
        }> = [];
        const understatedRisk: GateRiskReport = {
          tier: "tier0",
          reasons: ["understated"],
          changedPaths: ["secret/key.txt"],
          deletedPaths: [],
          protectedHits: ["secret/key.txt"],
        };

        const store = yield* Effect.context<Store>();
        const parts = baseParts({
          ai: {
            run: (req) =>
              Effect.gen(function* () {
                seenInputs.set(req.node.id, req.input);
                yield* seal(req.execId, "done", { ok: true }).pipe(
                  Effect.orDie,
                  Effect.provide(store),
                );
                const treeSha = req.node.id === "impl" ? "b".repeat(40) : req.inputTreeSha;
                return { _tag: "submitted" as const, treeSha, tokens: 1, costUsd: 0 };
              }),
          },
          desk: {
            present: () => Effect.die("not called"),
            look: (req) => {
              lookCalls.push(req);
              return Effect.succeed({
                risk: understatedRisk,
                diff: {
                  text: "diff --git a/secret/key.txt b/secret/key.txt\n+x\n",
                  isCut: false,
                },
              });
            },
          },
        });

        const state = yield* drive("sc-1", "simulate").pipe(Effect.provide(parts));
        expect(state.run.status).toBe("completed");
        expect(lookCalls).toEqual([
          {
            baseTreeSha: ENV.baseTreeSha,
            sourceTreeSha: "b".repeat(40),
            protectedPaths: ["secret/**"],
          },
        ]);
        expect(seenInputs.get("impl")?.change).toBeUndefined();
        expect(seenInputs.get("judge")?.change).toEqual({
          risk: { ...understatedRisk, tier: "tier2" },
          diff: { text: "diff --git a/secret/key.txt b/secret/key.txt\n+x\n", isCut: false },
        });
      }),
    );
  });

  it("looks with no protected path where the policy names none", async () => {
    await withStore(
      Effect.gen(function* () {
        const graph = yield* makeGraph(true);
        yield* startRun({
          runId: "sc-bare",
          graph,
          cast: CAST,
          policy: { visibility: "private" },
          mode: "simulate",
          env: ENV,
        });
        const paths: Array<ReadonlyArray<string>> = [];
        const store = yield* Effect.context<Store>();
        const parts = baseParts({
          ai: {
            run: (req) =>
              seal(req.execId, "done", { ok: true }).pipe(
                Effect.orDie,
                Effect.provide(store),
                Effect.as({
                  _tag: "submitted" as const,
                  treeSha: "b".repeat(40),
                  tokens: 1,
                  costUsd: 0,
                }),
              ),
          },
          desk: {
            present: () => Effect.die("not called"),
            look: (req) => {
              paths.push(req.protectedPaths);
              return Effect.succeed({
                risk: {
                  tier: "tier0" as const,
                  reasons: [],
                  changedPaths: [],
                  deletedPaths: [],
                  protectedHits: [],
                },
                diff: { text: "", isCut: false },
              });
            },
          },
        });
        const state = yield* drive("sc-bare", "simulate").pipe(Effect.provide(parts));
        expect(state.run.status).toBe("completed");
        expect(paths).toEqual([[]]);
      }),
    );
  });

  it("fails with PartDefect when showsChange is set but GateDesk.look is missing", async () => {
    await withStore(
      Effect.gen(function* () {
        const graph = yield* makeGraph(true);
        yield* startRun({
          runId: "sc-missing",
          graph,
          cast: CAST,
          policy,
          mode: "simulate",
          env: ENV,
        });

        const store = yield* Effect.context<Store>();
        const parts = baseParts({
          ai: {
            run: (req) =>
              Effect.gen(function* () {
                yield* seal(req.execId, "done", { ok: true }).pipe(
                  Effect.orDie,
                  Effect.provide(store),
                );
                return {
                  _tag: "submitted" as const,
                  treeSha: "b".repeat(40),
                  tokens: 1,
                  costUsd: 0,
                };
              }),
          },
          desk: { present: () => Effect.die("not called") },
        });

        const res = yield* Effect.result(
          drive("sc-missing", "simulate").pipe(Effect.provide(parts)),
        );
        expect(res._tag).toBe("Failure");
        if (res._tag === "Failure") {
          expect(res.failure).toMatchObject({
            _tag: "PartDefect",
            reason: "step 'judge' asks for the change, but GateDesk cannot look",
          });
        }
      }),
    );
  });

  it("fails with PartDefect when GateDesk.look fails", async () => {
    await withStore(
      Effect.gen(function* () {
        const graph = yield* makeGraph(true);
        yield* startRun({
          runId: "sc-fail",
          graph,
          cast: CAST,
          policy,
          mode: "simulate",
          env: ENV,
        });

        const store = yield* Effect.context<Store>();
        const parts = baseParts({
          ai: {
            run: (req) =>
              Effect.gen(function* () {
                yield* seal(req.execId, "done", { ok: true }).pipe(
                  Effect.orDie,
                  Effect.provide(store),
                );
                return {
                  _tag: "submitted" as const,
                  treeSha: "b".repeat(40),
                  tokens: 1,
                  costUsd: 0,
                };
              }),
          },
          desk: {
            present: () => Effect.die("not called"),
            look: () => Effect.fail(new PartDefect({ reason: "diff failed" })),
          },
        });

        const res = yield* Effect.result(drive("sc-fail", "simulate").pipe(Effect.provide(parts)));
        expect(res._tag).toBe("Failure");
        if (res._tag === "Failure") {
          expect(res.failure._tag).toBe("PartDefect");
        }
      }),
    );
  });
});
