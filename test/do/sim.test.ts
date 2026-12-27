import { describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import {
  mergeDoSettings,
  type OverrideSettings,
  type RepoSettings,
} from "../../src/do/settings.ts";
import type { DoRequest } from "../../src/do/request.ts";
import { buildDoSpec, validateDoSpec } from "../../src/do/spec.ts";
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
  type AiInput,
} from "../../src/engine/services.ts";
import { startRun } from "../../src/engine/start.ts";
import type { ReviewV1 } from "../../src/ir/findings.ts";
import type { RoleBinding } from "../../src/ir/types.ts";
import type { VerdictsV1 } from "../../src/ir/verify.ts";
import type { Standing } from "../../src/quota/choose.ts";
import { QuotaLedger } from "../../src/quota/ledger.ts";
import type { DurableEvent, GateRiskReport } from "../../src/schema/types.ts";
import { append, readRunEvents } from "../../src/store/events.ts";
import { seal } from "../../src/store/executions.ts";
import { ENV } from "../support/hand-log.ts";
import { type Store, withStore } from "../support/harness.ts";

const SAMPLE_REQ: DoRequest = {
  request: "ボタンの色を修正してほしい",
  flow: "implement",
  flowReason: "UI の軽微な修正のため",
  criteria: ["ボタンが青になる"],
  start: { ask: false, reason: "軽微な変更のため" },
};

const CLEAN_REVIEW: ReviewV1 = { findings: [], cleared: [], prior: [] };
const REJECT_REVIEW = (line = 1): ReviewV1 => ({
  findings: [
    {
      severity: "major",
      origin: "change",
      category: "correctness",
      path: "a.ts",
      lines: { from: line, to: line, quote: `line ${line};` },
      claim: "broken logic",
      evidence: "observed on line 1",
    },
  ],
  cleared: [],
  prior: [],
});

const LOW_RISK: GateRiskReport = {
  tier: "tier0",
  reasons: ["small change"],
  changedPaths: ["a.ts"],
  deletedPaths: [],
  protectedHits: [],
};

const FILE_TEXT = Array.from({ length: 10 }, (_, i) => `line ${i + 1};`).join("\n") + "\n";

type AiHandler = (req: {
  readonly nodeId: string;
  readonly callCount: number;
  readonly input: AiInput;
}) => { readonly port: string; readonly output: unknown; readonly treeSha?: string };

const simulateDoRun = (options: {
  readonly repo?: RepoSettings;
  readonly override?: OverrideSettings;
  readonly request?: DoRequest;
  readonly onAi: AiHandler;
  readonly onTool?: (checkId: string, callCount: number) => "pass" | "fail";
  readonly gateAnswers?: ReadonlyArray<string>;
  readonly quotaStanding?: (binding: RoleBinding) => Standing;
}) =>
  withStore(
    Effect.gen(function* () {
      const { settings } = yield* mergeDoSettings({
        ...(options.repo === undefined ? {} : { repo: options.repo }),
        ...(options.override === undefined ? {} : { override: options.override }),
      });
      const req = options.request ?? SAMPLE_REQ;
      const spec = buildDoSpec(settings, req, "0".repeat(40));
      const validated = yield* validateDoSpec(spec);

      const runId = "sim-do-1";
      yield* startRun({
        runId,
        graph: validated.graph,
        cast: validated.cast,
        policy: validated.policy,
        instructions: validated.instructions,
        ...(validated.review === undefined ? {} : { review: validated.review }),
        quota: validated.quota,
        mode: "simulate",
        env: ENV,
      });

      const store = yield* Effect.context<Store>();
      const counts = new Map<string, number>();
      const order: Array<string> = [];
      const seenInputs = new Map<string, AiInput>();
      const openedGates: Array<string> = [];
      const gateQueue = [...(options.gateAnswers ?? ["approve"])];
      let treeSeq = 0;

      const baseParts = Layer.mergeAll(
        Layer.succeed(AiExecutor, {
          run: (aiReq) =>
            Effect.gen(function* () {
              const n = (counts.get(aiReq.node.id) ?? 0) + 1;
              counts.set(aiReq.node.id, n);
              order.push(aiReq.node.id);
              seenInputs.set(aiReq.node.id, aiReq.input);
              const reply = options.onAi({
                nodeId: aiReq.node.id,
                callCount: n,
                input: aiReq.input,
              });
              yield* seal(aiReq.execId, reply.port, reply.output).pipe(
                Effect.orDie,
                Effect.provide(store),
              );
              const treeSha =
                reply.treeSha ??
                (aiReq.node.workspace === "write_exclusive"
                  ? `${(++treeSeq).toString(16).padStart(40, "a")}`
                  : aiReq.inputTreeSha);
              return { _tag: "submitted" as const, treeSha, tokens: 1, costUsd: 0 };
            }),
          seal: () => Effect.die("unexpected seal"),
        }),
        Layer.succeed(ToolRunner, {
          fingerprint: Effect.succeed({
            toolchainDigest: ENV.toolchainDigest,
            depsDigest: ENV.depsDigest,
          }),
          check: (toolReq) => {
            const n = (counts.get(toolReq.node.id) ?? 0) + 1;
            counts.set(toolReq.node.id, n);
            order.push(toolReq.node.id);
            const port = options.onTool?.(toolReq.node.checkId, n) ?? "pass";
            return Effect.succeed({ _tag: "exited" as const, port });
          },
        }),
        Layer.succeed(GateDesk, {
          present: (gateReq) =>
            Effect.gen(function* () {
              openedGates.push(gateReq.node.id);
              order.push(`gate:${gateReq.node.id}`);
              const port = gateQueue.shift() ?? "approve";
              yield* append(runId, [
                {
                  type: "gate.resolved",
                  scope: gateReq.scope,
                  nodeId: gateReq.node.id,
                  data: { gateId: gateReq.gateId, port },
                },
              ]).pipe(Effect.orDie, Effect.provide(store));
            }),
          look: () =>
            Effect.succeed({
              risk: LOW_RISK,
              diff: { text: "diff --git a/a.ts b/a.ts\n+change\n", isCut: false },
            }),
        }),
        Layer.succeed(ReviewedFiles, {
          read: (_treeSha, paths) =>
            Effect.succeed(new Map(paths.map((p) => [p, FILE_TEXT] as const))),
        }),
        Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
        Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
        Layer.succeed(BrokerHost, {
          open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
        }),
        Layer.succeed(Secrets, { capability: (id) => Effect.succeed(`cap-${id}`) }),
      );
      const parts =
        options.quotaStanding === undefined
          ? baseParts
          : Layer.merge(
              baseParts,
              Layer.succeed(QuotaLedger, {
                admit: () => Effect.succeed("go" as const),
                observe: () => Effect.void,
                standing: (binding) => Effect.succeed(options.quotaStanding!(binding)),
              }),
            );

      const finalState = yield* drive(runId, "simulate").pipe(Effect.provide(parts));
      const log: Array<DurableEvent> = [];
      for (let after = 0; ;) {
        const page = yield* Effect.orDie(readRunEvents(runId, after));
        if (page.length === 0) break;
        log.push(...page);
        after = page.at(-1)!.seq;
      }
      return { finalState, order, seenInputs, openedGates, log };
    }),
  );

describe("do workflow simulation", () => {
  it("completes without opening any Gate when judge returns skip", async () => {
    const res = await simulateDoRun({
      repo: { visibility: "private", tests: [{ id: "unit", command: ["node", "--test"] }] },
      onAi: ({ nodeId }) => {
        if (nodeId === "test_author") {
          return {
            port: "done",
            output: {
              summary: "ボタン色のテストを作成",
              tests: [{ criteria: [1], path: "a.test.ts", name: "ボタンが青になる" }],
              notCovered: [],
            },
          };
        }
        if (nodeId === "impl") return { port: "done", output: { summary: "changed color" } };
        if (nodeId.startsWith("review_")) return { port: "approved", output: CLEAN_REVIEW };
        if (nodeId === "judge")
          return { port: "skip", output: { reason: "小さく安全な変更のため" } };
        throw new Error(`unexpected node ${nodeId}`);
      },
    });
    expect(res.finalState.run.status).toBe("completed");
    expect(res.openedGates).toEqual([]);
    expect(res.order).toContain("judge");
  });

  it("opens Gate human when judge returns ask and completes on approve", async () => {
    const res = await simulateDoRun({
      repo: { visibility: "private" },
      onAi: ({ nodeId }) => {
        if (nodeId === "impl") return { port: "done", output: { summary: "changed auth" } };
        if (nodeId.startsWith("review_")) return { port: "approved", output: CLEAN_REVIEW };
        if (nodeId === "judge")
          return { port: "ask", output: { reason: "認証に関わる変更のため" } };
        throw new Error(`unexpected node ${nodeId}`);
      },
      gateAnswers: ["approve"],
    });
    expect(res.finalState.run.status).toBe("completed");
    expect(res.openedGates).toEqual(["human"]);
  });

  it("loops back to impl when review rejects, then completes once fixed", async () => {
    const res = await simulateDoRun({
      repo: { visibility: "private" },
      onAi: ({ nodeId, callCount }) => {
        if (nodeId === "impl") return { port: "done", output: { summary: `round ${callCount}` } };
        if (nodeId === "review_1" && callCount === 1) {
          return { port: "rejected", output: REJECT_REVIEW(1) };
        }
        if (nodeId.startsWith("review_")) return { port: "approved", output: CLEAN_REVIEW };
        if (nodeId === "judge") return { port: "skip", output: { reason: "修正を確認済み" } };
        throw new Error(`unexpected node ${nodeId}`);
      },
    });
    expect(res.finalState.run.status).toBe("completed");
    expect(res.order.filter((id) => id === "impl")).toHaveLength(2);
    expect(res.openedGates).toEqual([]);
  });

  it("goes round again when one of the repository's checks fails, and runs all of them anew", async () => {
    const res = await simulateDoRun({
      repo: {
        visibility: "private",
        tests: [],
        checks: [
          { id: "lint", label: "lint", run: ["node", "lint.mjs"] },
          { id: "types", label: "型", run: ["node", "types.mjs"] },
        ],
      },
      onAi: ({ nodeId, callCount }) => {
        if (nodeId === "impl") return { port: "done", output: { summary: `round ${callCount}` } };
        if (nodeId.startsWith("review_")) return { port: "approved", output: CLEAN_REVIEW };
        if (nodeId === "judge") return { port: "skip", output: { reason: "小さい" } };
        throw new Error(`unexpected node ${nodeId}`);
      },
      onTool: (checkId, n) => (checkId === "cmd_lint" && n === 1 ? "fail" : "pass"),
    });
    expect(res.finalState.run.status).toBe("completed");
    const at = (id: string) => res.order.flatMap((one, i) => (one === id ? [i] : []));
    const impl = at("impl");
    expect(impl).toHaveLength(2);
    for (const id of ["cmd_lint", "cmd_types"]) {
      expect(at(id)).toHaveLength(2);
      expect(at(id)[1]).toBeGreaterThan(impl[1]!);
    }
    // Not looked at before it passes.
    expect(at("review_1")).toHaveLength(1);
  });

  it("opens Gate last (with approve and discard) on auto exhaustion and completes without opening Gate human", async () => {
    for (const answer of ["approve", "discard"] as const) {
      const res = await simulateDoRun({
        repo: {
          visibility: "private",
          confirm: { finish: "always" },
          rounds: { auto: 2, human: 1 },
        },
        onAi: ({ nodeId, callCount }) => {
          if (nodeId === "impl")
            return { port: "done", output: { summary: `attempt ${callCount}` } };
          if (nodeId === "review_1") return { port: "rejected", output: REJECT_REVIEW(callCount) };
          if (nodeId === "review_2") return { port: "approved", output: CLEAN_REVIEW };
          if (nodeId.includes("_verify_")) {
            return { port: "checked", output: { verdicts: [] } satisfies VerdictsV1 };
          }
          throw new Error(`unexpected node ${nodeId}`);
        },
        gateAnswers: [answer],
      });
      expect(res.finalState.run.status).toBe("completed");
      expect(res.openedGates).toEqual(["last"]);
      const opened = res.log.find((e) => e.type === "gate.opened" && e.nodeId === "last");
      expect(opened?.type === "gate.opened" && opened.data.options).toEqual(["approve", "discard"]);
      const resolved = res.log.find((e) => e.type === "gate.resolved" && e.nodeId === "last");
      expect(resolved?.type === "gate.resolved" && resolved.data.port).toBe(answer);
    }
  });

  it("exhausts immediately on pushback when finish=always and human=0, then finishes at Gate last with no second human Gate", async () => {
    for (const answer of ["approve", "discard"] as const) {
      const res = await simulateDoRun({
        repo: {
          visibility: "private",
          confirm: { finish: "always" },
          rounds: { auto: 2, human: 0 },
        },
        onAi: ({ nodeId, callCount }) => {
          if (nodeId === "impl")
            return { port: "done", output: { summary: `attempt ${callCount}` } };
          if (nodeId.startsWith("review_")) return { port: "approved", output: CLEAN_REVIEW };
          throw new Error(`unexpected node ${nodeId}`);
        },
        gateAnswers: ["pushback", answer],
      });
      expect(res.finalState.run.status).toBe("completed");
      expect(res.openedGates).toEqual(["human", "last"]);
      const resolved = res.log.find((e) => e.type === "gate.resolved" && e.nodeId === "last");
      expect(resolved?.type === "gate.resolved" && resolved.data.port).toBe(answer);
    }
  });

  it("exhausts on 2nd pushback when finish=always and human=1, then finishes at Gate last without another approval Gate", async () => {
    const res = await simulateDoRun({
      repo: { visibility: "private", confirm: { finish: "always" }, rounds: { auto: 2, human: 1 } },
      onAi: ({ nodeId, callCount }) => {
        if (nodeId === "impl") return { port: "done", output: { summary: `attempt ${callCount}` } };
        if (nodeId.startsWith("review_")) return { port: "approved", output: CLEAN_REVIEW };
        throw new Error(`unexpected node ${nodeId}`);
      },
      gateAnswers: ["pushback", "pushback", "discard"],
    });
    expect(res.finalState.run.status).toBe("completed");
    expect(res.openedGates).toEqual(["human", "human", "last"]);
    const resolved = res.log.find((e) => e.type === "gate.resolved" && e.nodeId === "last");
    expect(resolved?.type === "gate.resolved" && resolved.data.port).toBe("discard");
  });

  it("allows full rounds.auto AI attempts again after a human pushback (maxTotal = auto * (human + 1))", async () => {
    const res = await simulateDoRun({
      repo: { visibility: "private", confirm: { finish: "always" }, rounds: { auto: 3, human: 1 } },
      onAi: ({ nodeId, callCount }) => {
        if (nodeId === "impl") return { port: "done", output: { summary: `attempt ${callCount}` } };
        // Reject attempts 1, 2 (round 0) and 4, 5 (round 1); approve attempts 3 and 6.
        if (nodeId === "review_1") {
          return callCount === 3 || callCount === 6
            ? { port: "approved", output: CLEAN_REVIEW }
            : { port: "rejected", output: REJECT_REVIEW(callCount) };
        }
        if (nodeId === "review_2") return { port: "approved", output: CLEAN_REVIEW };
        throw new Error(`unexpected node ${nodeId}`);
      },
      gateAnswers: ["pushback", "approve"],
    });
    expect(res.finalState.run.status).toBe("completed");
    expect(res.order.filter((id) => id === "impl")).toHaveLength(6);
    expect(res.openedGates).toEqual(["human", "human"]);
  });

  it("still opens Gate last on exhaustion even when confirm.finish is never", async () => {
    const res = await simulateDoRun({
      repo: { visibility: "private", confirm: { finish: "never" }, rounds: { auto: 1, human: 0 } },
      onAi: ({ nodeId }) => {
        if (nodeId === "impl") return { port: "done", output: { summary: "try" } };
        if (nodeId === "review_1") return { port: "rejected", output: REJECT_REVIEW(1) };
        if (nodeId === "review_2") return { port: "approved", output: CLEAN_REVIEW };
        if (nodeId.includes("_verify_")) {
          return { port: "checked", output: { verdicts: [] } satisfies VerdictsV1 };
        }
        throw new Error(`unexpected node ${nodeId}`);
      },
      gateAnswers: ["approve"],
    });
    expect(res.finalState.run.status).toBe("completed");
    expect(res.openedGates).toEqual(["last"]);
  });

  it("runs verify BEFORE judge and passes verified verdicts into judge input (and does not re-verify before Gate human)", async () => {
    const res = await simulateDoRun({
      repo: { visibility: "private", confirm: { finish: "auto" } },
      onAi: ({ nodeId, input }) => {
        if (nodeId === "impl") return { port: "done", output: { summary: "edited a.ts" } };
        // review_1 (openai) reports a solo major finding while approving (preexisting or note-style),
        // review_2 (google) approves cleanly -> creates a solo major doubt for google verifier!
        if (nodeId === "review_1") return { port: "approved", output: REJECT_REVIEW(1) };
        if (nodeId === "review_2") return { port: "approved", output: CLEAN_REVIEW };
        if (nodeId === "judge_verify_1") {
          const asked = input.toVerify ?? [];
          expect(asked.length).toBeGreaterThan(0);
          return {
            port: "checked",
            output: {
              verdicts: asked.map((a) => ({
                id: a.id,
                answer: "confirmed",
                reason: "line 1 confirmed in a.ts",
              })),
            } satisfies VerdictsV1,
          };
        }
        if (nodeId === "judge") {
          return {
            port: "ask",
            output: { reason: "確かめ済みの指摘があるため確認をお願いします" },
          };
        }
        throw new Error(`unexpected node ${nodeId}`);
      },
      gateAnswers: ["approve"],
    });

    expect(res.finalState.run.status).toBe("completed");
    const verifyIdx = res.order.indexOf("judge_verify_1");
    const judgeIdx = res.order.indexOf("judge");
    expect(verifyIdx).toBeGreaterThan(-1);
    expect(judgeIdx).toBeGreaterThan(verifyIdx);
    // No second verify between judge and gate:human
    expect(res.order.filter((id) => id.includes("_verify_"))).toEqual(["judge_verify_1"]);
    expect(res.openedGates).toEqual(["human"]);

    // judge received the verified verdicts in its input.ports!
    const judgeInput = res.seenInputs.get("judge");
    expect(judgeInput).toBeDefined();
    const verifyPort = judgeInput!.ports.find((p) => p.nodeId === "judge_verify_1");
    expect(verifyPort).toBeDefined();
    expect(verifyPort!.port).toBe("checked");
    expect(verifyPort!.output).toMatchObject({
      verdicts: [{ answer: "confirmed", reason: "line 1 confirmed in a.ts" }],
    });
  });

  it("delivers missing review info to judge input when one reviewer is cut for quota", async () => {
    const googleJudge = {
      vendor: "google" as const,
      cli: "agy" as const,
      accountId: "default",
      model: "gemini-helium",
      authProfile: "subscription" as const,
      effort: "low",
    };
    const res = await simulateDoRun({
      repo: {
        visibility: "private",
        confirm: { finish: "auto" },
        agents: { judge: googleJudge },
      },
      quotaStanding: (binding) => (binding.vendor === "openai" ? { why: "reserve" } : "go"),
      onAi: ({ nodeId }) => {
        if (nodeId === "impl") return { port: "done", output: { summary: "edited a.ts" } };
        if (nodeId === "review_2") return { port: "approved", output: CLEAN_REVIEW };
        if (nodeId === "judge") {
          return {
            port: "skip",
            output: { reason: "review_1 が枠切れで欠けたが、残りの審査と変更から問題なし" },
          };
        }
        throw new Error(`unexpected node ${nodeId}`);
      },
    });
    expect(res.finalState.run.status).toBe("completed");
    expect(res.openedGates).toEqual([]);
    const judgeInput = res.seenInputs.get("judge");
    expect(judgeInput?.missing?.parts).toHaveLength(1);
    expect(judgeInput?.missing?.parts[0]).toMatchObject({
      nodeId: "review_1",
      vendor: "openai",
      model: "gpt-6-luna",
    });
  });

  it("runs investigate -> check reject -> investigate -> check approve -> judge skip without showsChange", async () => {
    const res = await simulateDoRun({
      repo: { visibility: "private", confirm: { finish: "auto" } },
      request: { ...SAMPLE_REQ, flow: "investigate" },
      onAi: ({ nodeId, callCount }) => {
        if (nodeId === "investigate") {
          return {
            port: "done",
            output: {
              report: `調査報告 ${callCount}`,
              sources: [{ path: "a.ts", lines: "1-2", why: "該当箇所" }],
            },
          };
        }
        if (nodeId === "check") {
          return callCount === 1
            ? { port: "rejected", output: { problems: ["行番号の根拠が不足"] } }
            : { port: "approved", output: { note: "根拠を確認済み" } };
        }
        if (nodeId === "judge") {
          return { port: "skip", output: { reason: "根拠が確かめられ依頼に回答済み" } };
        }
        throw new Error(`unexpected node ${nodeId}`);
      },
    });
    expect(res.finalState.run.status).toBe("completed");
    expect(res.order).toEqual(["investigate", "check", "investigate", "check", "judge"]);
    expect(res.openedGates).toEqual([]);
    expect(res.seenInputs.get("judge")?.change).toBeUndefined();
  });
});
