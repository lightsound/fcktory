import { describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import {
  evaluateDoOutcome,
  type DoOutcomeKind,
  type ExpectedRunSpec,
} from "../../src/do/outcome.ts";
import { renderDoReport } from "../../src/do/report.ts";
import type { DoPlanRecord } from "../../src/do/plan-store.ts";
import type { DoRequest } from "../../src/do/request.ts";
import {
  mergeDoSettings,
  type OverrideSettings,
  type RepoSettings,
} from "../../src/do/settings.ts";
import { buildDoSpec, validateDoSpec } from "../../src/do/spec.ts";
import { drive } from "../../src/engine/drive.ts";
import { policyDigestOf } from "../../src/engine/plan.ts";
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
import type { DurableEvent, FailureKind, GateRiskReport } from "../../src/schema/types.ts";
import { append, readRunEvents } from "../../src/store/events.ts";
import { seal } from "../../src/store/executions.ts";
import { ENV } from "../support/hand-log.ts";
import { type Store, withStore } from "../support/harness.ts";

const BASE_COMMIT = "1".repeat(40);
const BASE_TREE = "0".repeat(40);

const SAMPLE_REQ: DoRequest = {
  request: "ボタンの色を青に修正してほしい",
  flow: "implement",
  flowReason: "コード変更を伴う実装のため",
  criteria: ["ボタンが青になる", "テストが通る"],
  start: { ask: false, reason: "軽微な変更のため" },
};

const SAMPLE_TEST_AUTHOR = {
  summary: "合格条件のテストを追加",
  tests: [{ criteria: [1], path: "a.test.ts", name: "ボタンが青になる" }],
  notCovered: [],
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
      evidence: `observed on line ${line}`,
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

const PROTECTED_RISK: GateRiskReport = {
  tier: "tier2",
  reasons: ["protected paths touched: secrets/key.txt"],
  changedPaths: ["a.ts", "secrets/key.txt"],
  deletedPaths: [],
  protectedHits: ["secrets/key.txt"],
};

const FILE_TEXT = Array.from({ length: 10 }, (_, i) => `line ${i + 1};`).join("\n") + "\n";

type AiReply =
  | { readonly port: string; readonly output: unknown; readonly treeSha?: string }
  | { readonly failed: FailureKind; readonly detail?: string };

const simulateDo = (options: {
  readonly repo?: RepoSettings;
  readonly override?: OverrideSettings;
  readonly request?: DoRequest;
  readonly onAi: (req: {
    readonly nodeId: string;
    readonly callCount: number;
    readonly input: AiInput;
  }) => AiReply;
  readonly onTool?: (checkId: string, callCount: number) => "pass" | "fail";
  readonly gateAnswers?: ReadonlyArray<{
    readonly port: string;
    readonly comment?: string;
    readonly omitAttestation?: boolean;
    readonly wrongTreeSha?: string;
  }>;
  readonly quotaStanding?: (binding: RoleBinding) => Standing;
  readonly risk?: GateRiskReport;
  readonly leaveGateOpen?: boolean;
  readonly cancelAfterStart?: boolean;
}) =>
  withStore(
    Effect.gen(function* () {
      const { settings } = yield* mergeDoSettings({
        ...(options.repo === undefined ? {} : { repo: options.repo }),
        ...(options.override === undefined ? {} : { override: options.override }),
      });
      const req = options.request ?? SAMPLE_REQ;
      const spec = buildDoSpec(settings, req, BASE_TREE);
      const validated = yield* validateDoSpec(spec);
      const policyDigest = yield* policyDigestOf(validated.policy);
      const runId = "sim-u5-1";

      yield* startRun({
        runId,
        graph: validated.graph,
        cast: validated.cast,
        policy: validated.policy,
        instructions: validated.instructions,
        ...(validated.review === undefined ? {} : { review: validated.review }),
        quota: validated.quota,
        mode: "simulate",
        env: { ...ENV, baseTreeSha: BASE_TREE },
      });

      if (options.cancelAfterStart) {
        yield* Effect.orDie(append(runId, [{ type: "run.cancelled", scope: [], data: {} }]));
      }

      const store = yield* Effect.context<Store>();
      const counts = new Map<string, number>();
      const gateQueue = [...(options.gateAnswers ?? [{ port: "approve" }])];
      let treeSeq = 0;

      const baseParts = Layer.mergeAll(
        Layer.succeed(AiExecutor, {
          run: (aiReq) =>
            Effect.gen(function* () {
              const n = (counts.get(aiReq.node.id) ?? 0) + 1;
              counts.set(aiReq.node.id, n);
              const reply = options.onAi({
                nodeId: aiReq.node.id,
                callCount: n,
                input: aiReq.input,
              });
              if ("failed" in reply) {
                return {
                  _tag: "failed" as const,
                  failure: reply.failed,
                  ...(reply.detail === undefined ? {} : { detail: reply.detail }),
                  tokens: 1,
                  costUsd: 0,
                };
              }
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
            const port = options.onTool?.(toolReq.node.checkId, n) ?? "pass";
            return Effect.succeed({ _tag: "exited" as const, port });
          },
        }),
        Layer.succeed(GateDesk, {
          present: (gateReq) =>
            Effect.gen(function* () {
              if (options.leaveGateOpen) return;
              const next = gateQueue.shift() ?? { port: "approve" };
              const attestation = next.omitAttestation
                ? undefined
                : {
                    kind: "human_approval" as const,
                    gateId: gateReq.gateId,
                    port: next.port,
                    sourceTreeSha: next.wrongTreeSha ?? gateReq.sourceTreeSha,
                    policyDigest: gateReq.policyDigest,
                  };
              yield* append(runId, [
                {
                  type: "gate.resolved",
                  scope: gateReq.scope,
                  nodeId: gateReq.node.id,
                  data: {
                    gateId: gateReq.gateId,
                    port: next.port,
                    ...(next.comment === undefined ? {} : { comment: next.comment }),
                    ...(attestation === undefined ? {} : { attestation }),
                  },
                },
              ]).pipe(Effect.orDie, Effect.provide(store));
            }),
          look: () =>
            Effect.succeed({
              risk: options.risk ?? LOW_RISK,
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

      if (!options.cancelAfterStart) {
        yield* drive(runId, "simulate").pipe(Effect.provide(parts));
      }

      const log: Array<DurableEvent> = [];
      for (let after = 0; ;) {
        const page = yield* Effect.orDie(readRunEvents(runId, after));
        if (page.length === 0) break;
        log.push(...page);
        after = page.at(-1)!.seq;
      }

      const plan: DoPlanRecord = {
        version: 1,
        planId: "p-u5-test",
        createdAt: "2026-12-26T00:00:00.000Z",
        request: req,
        settings,
        spec,
        worktreeRoot: "/tmp/repo",
        repoRoot: "/tmp/repo",
        baseCommitSha: BASE_COMMIT,
        baseTreeSha: BASE_TREE,
        runId,
        summary: "plan summary",
        askBeforeStart: false,
        specSha256: "f".repeat(64),
      };
      const expected: ExpectedRunSpec = {
        graph: validated.graph,
        cast: validated.cast,
        policyDigest,
        ...(validated.review === undefined ? {} : { review: validated.review }),
        ...(validated.instructions === undefined ? {} : { instructions: validated.instructions }),
        ...(validated.quota === undefined ? {} : { quota: validated.quota }),
      };

      return { plan, expected, log };
    }),
  );

describe("unit 5: evaluateDoOutcome table (real buildDoFlow simulations)", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly expectedKind: DoOutcomeKind;
    readonly run: () => Promise<{
      readonly plan: DoPlanRecord;
      readonly expected: ExpectedRunSpec;
      readonly log: ReadonlyArray<DurableEvent>;
      readonly risk?: GateRiskReport;
    }>;
    readonly check?: (outcome: ReturnType<typeof evaluateDoOutcome>, report: string) => void;
  }> = [
    {
      name: "差し戻しの後に AI が skip → deliver",
      expectedKind: "deliver",
      run: async () => ({
        ...(await simulateDo({
          repo: { visibility: "private", tests: [{ id: "unit", command: ["node", "--test"] }] },
          onAi: ({ nodeId, callCount }) => {
            if (nodeId === "test_author") return { port: "done", output: SAMPLE_TEST_AUTHOR };
            if (nodeId === "impl")
              return { port: "done", output: { summary: `fix round ${callCount}` } };
            if (nodeId.startsWith("review_")) return { port: "approved", output: CLEAN_REVIEW };
            if (nodeId === "judge") {
              return callCount === 1
                ? { port: "ask", output: { reason: "初回確認" } }
                : { port: "skip", output: { reason: "差し戻し事項を修正済み" } };
            }
            throw new Error(`unexpected ${nodeId}`);
          },
          gateAnswers: [{ port: "pushback", comment: "色をもっと濃くして" }],
        })),
        risk: LOW_RISK,
      }),
      check: (outcome, report) => {
        expect(outcome.facts.pushbackCount).toBe(1);
        expect(outcome.facts.approvalMode).toBe("judge_skip");
        expect(report).toContain("差し戻し");
        expect(report).toContain("差し戻し事項を修正済み");
      },
    },
    {
      name: "審査が一部欠けて skip → deliver（報告に欠けたことが出る）",
      expectedKind: "deliver",
      run: async () => {
        const googleJudge: RoleBinding = {
          vendor: "google",
          cli: "agy",
          accountId: "default",
          model: "gemini-helium",
          authProfile: "subscription",
          effort: "low",
        };
        return {
          ...(await simulateDo({
            repo: {
              visibility: "private",
              confirm: { finish: "auto" },
              agents: { judge: googleJudge },
            },
            quotaStanding: (b) => (b.vendor === "openai" ? { why: "reserve" } : "go"),
            onAi: ({ nodeId }) => {
              if (nodeId === "impl") return { port: "done", output: { summary: "updated button" } };
              if (nodeId === "review_2") return { port: "approved", output: CLEAN_REVIEW };
              if (nodeId === "judge") {
                return { port: "skip", output: { reason: "review_1 は欠けたが残りで確認済み" } };
              }
              throw new Error(`unexpected ${nodeId}`);
            },
          })),
          risk: LOW_RISK,
        };
      },
      check: (outcome, report) => {
        expect(outcome.facts.review?.missing).toHaveLength(1);
        expect(report).toContain("review_1");
        expect(report).toContain("欠け");
      },
    },
    {
      name: "protectedHits あり＋skip → ask",
      expectedKind: "ask",
      run: async () => ({
        ...(await simulateDo({
          repo: { visibility: "private", protectedPaths: ["secrets/**"] },
          risk: PROTECTED_RISK,
          onAi: ({ nodeId }) => {
            if (nodeId === "impl") return { port: "done", output: { summary: "touched secret" } };
            if (nodeId.startsWith("review_")) return { port: "approved", output: CLEAN_REVIEW };
            if (nodeId === "judge") return { port: "skip", output: { reason: "問題なし" } };
            throw new Error(`unexpected ${nodeId}`);
          },
        })),
        risk: PROTECTED_RISK,
      }),
      check: (outcome, report) => {
        expect(outcome.askTriggers).toContain("protected_paths");
        expect(report).toContain("secrets/key.txt");
        expect(report).toContain("--approve");
      },
    },
    {
      name: "never＋protectedHits → ask",
      expectedKind: "ask",
      run: async () => ({
        ...(await simulateDo({
          repo: {
            visibility: "private",
            confirm: { finish: "never" },
            protectedPaths: ["secrets/**"],
          },
          risk: PROTECTED_RISK,
          onAi: ({ nodeId }) => {
            if (nodeId === "impl") return { port: "done", output: { summary: "touched secret" } };
            if (nodeId.startsWith("review_")) return { port: "approved", output: CLEAN_REVIEW };
            throw new Error(`unexpected ${nodeId}`);
          },
        })),
        risk: PROTECTED_RISK,
      }),
      check: (outcome) => {
        expect(outcome.askTriggers).toContain("protected_paths");
      },
    },
    {
      name: "always で承認済み＋protectedHits → deliver",
      expectedKind: "deliver",
      run: async () => ({
        ...(await simulateDo({
          repo: {
            visibility: "private",
            confirm: { finish: "always" },
            protectedPaths: ["secrets/**"],
          },
          risk: PROTECTED_RISK,
          onAi: ({ nodeId }) => {
            if (nodeId === "impl") return { port: "done", output: { summary: "rotated key" } };
            if (nodeId.startsWith("review_")) return { port: "approved", output: CLEAN_REVIEW };
            throw new Error(`unexpected ${nodeId}`);
          },
          gateAnswers: [{ port: "approve", comment: "確認しました" }],
        })),
        risk: PROTECTED_RISK,
      }),
      check: (outcome, report) => {
        expect(outcome.facts.approvalMode).toBe("human_gate");
        expect(outcome.facts.human?.comment).toBe("確認しました");
        expect(report).toContain("確認しました");
      },
    },
    {
      name: "上限切れで last が approve → deliver（不合格の項目が報告に出る）",
      expectedKind: "deliver",
      run: async () => ({
        ...(await simulateDo({
          repo: {
            visibility: "private",
            confirm: { finish: "auto" },
            rounds: { auto: 1, human: 0 },
            tests: [{ id: "unit", command: ["node", "--test"] }],
          },
          onAi: ({ nodeId }) => {
            if (nodeId === "test_author") return { port: "done", output: SAMPLE_TEST_AUTHOR };
            if (nodeId === "impl") return { port: "done", output: { summary: "partial fix" } };
            if (nodeId === "review_1") return { port: "rejected", output: REJECT_REVIEW(1) };
            if (nodeId === "review_2") return { port: "approved", output: CLEAN_REVIEW };
            if (nodeId.includes("_verify_")) {
              return { port: "checked", output: { verdicts: [] } satisfies VerdictsV1 };
            }
            throw new Error(`unexpected ${nodeId}`);
          },
          onTool: () => "fail",
          gateAnswers: [{ port: "approve", comment: "このまま引き取る" }],
        })),
        risk: LOW_RISK,
      }),
      check: (outcome, report) => {
        expect(outcome.facts.exhausted).toBe(true);
        expect(outcome.facts.tests.failed).toEqual(["unit"]);
        expect(report).toContain("unit");
        expect(report).toContain("合格していないもの");
      },
    },
    {
      name: "last が discard → discarded",
      expectedKind: "discarded",
      run: async () => ({
        ...(await simulateDo({
          repo: { visibility: "private", rounds: { auto: 1, human: 0 } },
          onAi: ({ nodeId }) => {
            if (nodeId === "impl") return { port: "done", output: { summary: "bad try" } };
            if (nodeId === "review_1") return { port: "rejected", output: REJECT_REVIEW(1) };
            if (nodeId === "review_2") return { port: "approved", output: CLEAN_REVIEW };
            if (nodeId.includes("_verify_")) {
              return { port: "checked", output: { verdicts: [] } satisfies VerdictsV1 };
            }
            throw new Error(`unexpected ${nodeId}`);
          },
          gateAnswers: [{ port: "discard" }],
        })),
        risk: LOW_RISK,
      }),
    },
    {
      name: "judge が失敗 → ask",
      expectedKind: "ask",
      run: async () => ({
        ...(await simulateDo({
          repo: { visibility: "private", tests: [{ id: "unit", command: ["node", "--test"] }] },
          onAi: ({ nodeId }) => {
            if (nodeId === "test_author") return { port: "done", output: SAMPLE_TEST_AUTHOR };
            if (nodeId === "impl") return { port: "done", output: { summary: "done work" } };
            if (nodeId.startsWith("review_")) return { port: "approved", output: CLEAN_REVIEW };
            if (nodeId === "judge") return { failed: "timeout", detail: "judge timed out" };
            throw new Error(`unexpected ${nodeId}`);
          },
        })),
        risk: LOW_RISK,
      }),
      check: (outcome, report) => {
        expect(outcome.askTriggers).toContain("judge_failed");
        expect(outcome.facts.judge?.status).toBe("failed");
        expect(report).toContain("判断");
      },
    },
    {
      name: "impl の失敗 → failed",
      expectedKind: "failed",
      run: async () => ({
        ...(await simulateDo({
          repo: { visibility: "private" },
          onAi: ({ nodeId }) => {
            if (nodeId === "impl") return { failed: "crash", detail: "impl crashed" };
            throw new Error(`unexpected ${nodeId}`);
          },
        })),
        risk: LOW_RISK,
      }),
    },
    {
      name: "変更が 0 件（lastTreeSha === baseTreeSha）→ empty",
      expectedKind: "empty",
      run: async () => ({
        ...(await simulateDo({
          repo: { visibility: "private", confirm: { finish: "never" }, agents: { review: [] } },
          onAi: ({ nodeId }) => {
            if (nodeId === "impl") {
              return { port: "done", output: { summary: "no changes needed" }, treeSha: BASE_TREE };
            }
            throw new Error(`unexpected ${nodeId}`);
          },
        })),
      }),
    },
    {
      name: "Gate 待ち → stopped",
      expectedKind: "stopped",
      run: async () => ({
        ...(await simulateDo({
          repo: { visibility: "private", confirm: { finish: "always" } },
          leaveGateOpen: true,
          onAi: ({ nodeId }) => {
            if (nodeId === "impl") return { port: "done", output: { summary: "waiting gate" } };
            if (nodeId.startsWith("review_")) return { port: "approved", output: CLEAN_REVIEW };
            throw new Error(`unexpected ${nodeId}`);
          },
        })),
        risk: LOW_RISK,
      }),
    },
    {
      name: "取り消し済み → stopped",
      expectedKind: "stopped",
      run: async () => ({
        ...(await simulateDo({
          repo: { visibility: "private" },
          cancelAfterStart: true,
          onAi: () => {
            throw new Error("should not run");
          },
        })),
      }),
    },
    {
      name: "調査工程で check 合格＋judge skip → deliver（報告と根拠が出る）",
      expectedKind: "deliver",
      run: async () => ({
        ...(await simulateDo({
          repo: { visibility: "private", confirm: { finish: "auto" } },
          request: { ...SAMPLE_REQ, flow: "investigate" },
          onAi: ({ nodeId }) => {
            if (nodeId === "investigate") {
              return {
                port: "done",
                output: {
                  report: "原因はボタン CSS の上書きです",
                  sources: [{ path: "src/btn.css", lines: "10-14", why: "色指定の上書き" }],
                },
              };
            }
            if (nodeId === "check") return { port: "approved", output: { note: "根拠を確認済み" } };
            if (nodeId === "judge") return { port: "skip", output: { reason: "根拠が十分" } };
            throw new Error(`unexpected ${nodeId}`);
          },
        })),
      }),
      check: (outcome, report) => {
        expect(outcome.facts.investigation?.report).toContain("原因はボタン CSS");
        expect(report).toContain("src/btn.css");
        expect(report).toContain("10-14");
      },
    },
  ];

  it.each(cases)("$name", async ({ expectedKind, run, check }) => {
    const { plan, expected, log, risk } = await run();
    const outcome = evaluateDoOutcome({ plan, expected, log, ...(risk ? { risk } : {}) });
    expect(outcome.kind).toBe(expectedKind);
    const report = renderDoReport({ plan, outcome });
    expect(report.split("\n")[0]).toContain("結論");
    check?.(outcome, report);
  });
});

describe("unit 5: evidence mismatches & sanitization", () => {
  it("refuses deliver when approved tree differs from last tree", async () => {
    const { plan, expected, log } = await simulateDo({
      repo: { visibility: "private", confirm: { finish: "always" } },
      onAi: ({ nodeId }) => {
        if (nodeId === "impl") return { port: "done", output: { summary: "changed" } };
        if (nodeId.startsWith("review_")) return { port: "approved", output: CLEAN_REVIEW };
        throw new Error(`unexpected ${nodeId}`);
      },
      gateAnswers: [{ port: "approve" }],
    });
    const wrongTree = "9".repeat(40);
    const tampered = log.map((e) => {
      if (e.type === "gate.opened") {
        return { ...e, data: { ...e.data, sourceTreeSha: wrongTree } };
      }
      if (e.type === "gate.resolved" && e.data.attestation?.kind === "human_approval") {
        return {
          ...e,
          data: {
            ...e.data,
            attestation: { ...e.data.attestation, sourceTreeSha: wrongTree },
          },
        };
      }
      return e;
    });
    const outcome = evaluateDoOutcome({ plan, expected, log: tampered, risk: LOW_RISK });
    expect(outcome.kind).toBe("failed");
    expect(outcome.mismatches?.join(" ")).toContain("一致しません");
  });

  it("refuses deliver when test proof is for a different tree in non-exhausted run", async () => {
    const { plan, expected, log } = await simulateDo({
      repo: {
        visibility: "private",
        confirm: { finish: "never" },
        agents: { review: [] },
        tests: [{ id: "unit", command: ["node", "--test"] }],
      },
      onAi: ({ nodeId }) => {
        if (nodeId === "test_author") return { port: "done", output: SAMPLE_TEST_AUTHOR };
        if (nodeId === "impl") return { port: "done", output: { summary: "changed" } };
        throw new Error(`unexpected ${nodeId}`);
      },
    });
    // Tamper the machine_proof treeSha in log to simulate proof for an older tree.
    const tampered = log.map((e) =>
      e.type === "proof.issued" && e.data.attestation.kind === "machine_proof"
        ? {
            ...e,
            data: {
              ...e.data,
              attestation: { ...e.data.attestation, treeSha: "8".repeat(40) },
            },
          }
        : e,
    );
    const outcome = evaluateDoOutcome({ plan, expected, log: tampered, risk: LOW_RISK });
    expect(outcome.kind).toBe("failed");
    expect(outcome.mismatches?.join(" ")).toContain("unit");
  });

  it("refuses deliver when plan baseTreeSha or spec differs from run.created", async () => {
    const { plan, expected, log } = await simulateDo({
      repo: { visibility: "private", confirm: { finish: "never" }, agents: { review: [] } },
      onAi: ({ nodeId }) => {
        if (nodeId === "test_author") return { port: "done", output: SAMPLE_TEST_AUTHOR };
        if (nodeId === "impl") return { port: "done", output: { summary: "changed" } };
        throw new Error(`unexpected ${nodeId}`);
      },
    });
    const wrongBase = evaluateDoOutcome({
      plan: { ...plan, baseTreeSha: "7".repeat(40) },
      expected,
      log,
      risk: LOW_RISK,
    });
    expect(wrongBase.kind).toBe("failed");
    expect(wrongBase.mismatches?.join(" ")).toContain("baseTreeSha");

    const wrongPolicy = evaluateDoOutcome({
      plan,
      expected: { ...expected, policyDigest: "e".repeat(64) },
      log,
      risk: LOW_RISK,
    });
    expect(wrongPolicy.kind).toBe("failed");
    expect(wrongPolicy.mismatches?.join(" ")).toContain("policyDigest");
  });

  it("escapes invisible/control characters from AI text in rendered reports", async () => {
    const { plan, expected, log } = await simulateDo({
      repo: { visibility: "private", confirm: { finish: "auto" } },
      request: { ...SAMPLE_REQ, flow: "investigate" },
      onAi: ({ nodeId }) => {
        if (nodeId === "investigate") {
          return {
            port: "done",
            output: {
              report: "報告\u202e偽装\u200bテキスト",
              sources: [{ path: "a.ts", lines: "1-2", why: "理由\u202eテスト" }],
            },
          };
        }
        if (nodeId === "check") return { port: "approved", output: { note: "OK\u200b" } };
        if (nodeId === "judge") return { port: "skip", output: { reason: "安全\u202e確認" } };
        throw new Error(`unexpected ${nodeId}`);
      },
    });
    const outcome = evaluateDoOutcome({ plan, expected, log });
    const report = renderDoReport({ plan, outcome });
    expect(report).not.toContain("\u202e");
    expect(report).not.toContain("\u200b");
    expect(report).toContain("\\u202e");
  });

  it("reports verification verdicts and counts fixed findings without listing fixed details", async () => {
    let firstExecId = "";
    const { plan, expected, log } = await simulateDo({
      repo: { visibility: "private", confirm: { finish: "auto" } },
      onAi: ({ nodeId, callCount, input }) => {
        if (nodeId === "impl") return { port: "done", output: { summary: `round ${callCount}` } };
        if (nodeId === "review_1") {
          if (callCount === 1) return { port: "rejected", output: REJECT_REVIEW(1) };
          return {
            port: "approved",
            output: {
              findings: REJECT_REVIEW(2).findings,
              cleared: [],
              prior: firstExecId
                ? [{ id: `${firstExecId}#0`, state: "resolved" as const, reason: "fixed" }]
                : [],
            } satisfies ReviewV1,
          };
        }
        if (nodeId === "review_2") return { port: "approved", output: CLEAN_REVIEW };
        if (nodeId === "judge_verify_1") {
          const asked = input.toVerify ?? [];
          return {
            port: "checked",
            output: {
              verdicts: asked.map((a) => ({
                id: a.id,
                answer: "confirmed" as const,
                reason: "line 2 confirmed",
              })),
            } satisfies VerdictsV1,
          };
        }
        if (nodeId === "judge") return { port: "skip", output: { reason: "軽微と判断" } };
        throw new Error(`unexpected ${nodeId}`);
      },
    });
    const firstReviewSealing = log.find(
      (e) => e.type === "exec.sealing" && e.nodeId === "review_1",
    );
    firstExecId = firstReviewSealing?.execId ?? "";
    const outcome = evaluateDoOutcome({ plan, expected, log, risk: LOW_RISK });
    expect(outcome.kind).toBe("deliver");
    expect(outcome.facts.review?.openFindings.length).toBeGreaterThan(0);
    const report = renderDoReport({ plan, outcome });
    expect(report).toContain("裏付けあり");
    expect(report).toContain("line 2 confirmed");
  });

  it("refuses when plan.settings.confirm.finish disagrees with the validated spec graph", async () => {
    const { plan, expected, log } = await simulateDo({
      repo: { visibility: "private", confirm: { finish: "always" }, agents: { review: [] } },
      onAi: ({ nodeId }) => {
        if (nodeId === "test_author") return { port: "done", output: SAMPLE_TEST_AUTHOR };
        if (nodeId === "impl") return { port: "done", output: { summary: "changed" } };
        throw new Error(`unexpected ${nodeId}`);
      },
      gateAnswers: [{ port: "approve" }],
    });
    const tamperedPlan: DoPlanRecord = {
      ...plan,
      settings: {
        ...plan.settings,
        confirm: { ...plan.settings.confirm, finish: "never" },
      },
    };
    const outcome = evaluateDoOutcome({ plan: tamperedPlan, expected, log, risk: LOW_RISK });
    expect(outcome.kind).toBe("failed");
    expect(outcome.mismatches?.join(" ")).toContain("confirm.finish");
  });

  it("reports unavailable facts as '確かめられませんでした' instead of '設定で省きました' or '設定なし'", async () => {
    const { plan, expected, log } = await simulateDo({
      repo: { visibility: "private", confirm: { finish: "never" }, agents: { review: [] } },
      onAi: ({ nodeId }) => {
        if (nodeId === "test_author") return { port: "done", output: SAMPLE_TEST_AUTHOR };
        if (nodeId === "impl") return { port: "done", output: { summary: "changed" } };
        throw new Error(`unexpected ${nodeId}`);
      },
    });
    const outcome = evaluateDoOutcome({
      plan: { ...plan, baseTreeSha: "7".repeat(40) },
      expected,
      log,
      risk: LOW_RISK,
    });
    expect(outcome.kind).toBe("failed");
    const report = renderDoReport({ plan, outcome });
    expect(report).toContain("確かめられませんでした");
    expect(report).not.toContain("設定で省きました");
    expect(report).not.toContain("設定なし");
  });

  it("8b/8d/8e: renders Japanese AI role labels, Japanese risk tier (JSON unchanged), checker note, and git -C diff command", async () => {
    const inv = await simulateDo({
      repo: { visibility: "private", confirm: { finish: "auto" } },
      request: { ...SAMPLE_REQ, flow: "investigate" },
      onAi: ({ nodeId }) => {
        if (nodeId === "investigate") {
          return {
            port: "done",
            output: {
              report: "原因は CSS の上書きです",
              sources: [{ path: "src/btn.css", lines: "10-14", why: "色指定の上書き" }],
            },
          };
        }
        if (nodeId === "check") {
          return { port: "approved", output: { note: "隣接コンポーネントも要確認" } };
        }
        if (nodeId === "judge") return { port: "skip", output: { reason: "根拠あり" } };
        throw new Error(`unexpected ${nodeId}`);
      },
    });
    const invOutcome = evaluateDoOutcome(inv);
    const invReport = renderDoReport({ plan: inv.plan, outcome: invOutcome });
    expect(invReport).toContain("確認役の補足: 隣接コンポーネントも要確認");
    expect(invReport).toContain("調査=");
    expect(invReport).toContain("根拠の確認=");
    expect(invReport).toContain("承認の判断=");
    expect(invReport).not.toContain("investigate=");
    expect(invReport).not.toContain("check=");
    expect(invReport).not.toContain("judge=");

    const impl = await simulateDo({
      repo: { visibility: "private", confirm: { finish: "auto" } },
      onAi: ({ nodeId, input }) => {
        if (nodeId === "impl") return { port: "done", output: { summary: "changed" } };
        if (nodeId === "review_1") return { port: "approved", output: REJECT_REVIEW(1) };
        if (nodeId === "review_2") return { port: "approved", output: CLEAN_REVIEW };
        if (nodeId === "judge_verify_1") {
          return {
            port: "checked",
            output: {
              verdicts: (input.toVerify ?? []).map((a) => ({
                id: a.id,
                answer: "confirmed" as const,
                reason: "ok",
              })),
            } satisfies VerdictsV1,
          };
        }
        if (nodeId === "judge") return { port: "skip", output: { reason: "軽微" } };
        throw new Error(`unexpected ${nodeId}`);
      },
    });
    const implOutcome = evaluateDoOutcome({ ...impl, risk: PROTECTED_RISK });
    // JSON/facts keeps raw tier2 while report text shows plain Japanese
    expect(implOutcome.facts.risk?.tier).toBe("tier2");
    const implReport = renderDoReport({
      plan: { ...impl.plan, worktreeRoot: "/tmp/my repo" },
      outcome: implOutcome,
      delivery: {
        status: "created",
        branch: "fcktory/sim-u5-1",
        branchRef: "refs/heads/fcktory/sim-u5-1",
        commitSha: "2".repeat(40),
        treeSha: implOutcome.facts.lastTreeSha,
        parentCommitSha: BASE_COMMIT,
      },
    });
    expect(implReport).toContain("実装=");
    expect(implReport).toContain("審査 1=");
    expect(implReport).toContain("指摘の確かめ 1=");
    expect(implReport).toContain("承認の判断=");
    expect(implReport).not.toContain("impl=");
    expect(implReport).not.toContain("judge_verify_1=");
    expect(implReport).not.toContain("危険度: tier2");
    expect(implReport).toContain("危険度: 高い");
    expect(implReport).toContain(
      `git -C '/tmp/my repo' diff ${BASE_COMMIT.slice(0, 12)}..fcktory/sim-u5-1`,
    );
  });

  it("8f: appends Japanese Gemini busy hint while keeping original agy home/lock error", async () => {
    const rawDetail = "agy: home: /Users/me/.fcktory/state/agy-home is not empty";
    const { plan, expected, log } = await simulateDo({
      repo: { visibility: "private", confirm: { finish: "auto" } },
      onAi: ({ nodeId }) => {
        if (nodeId === "impl") return { failed: "crash", detail: rawDetail };
        throw new Error(`unexpected ${nodeId}`);
      },
    });
    const outcome = evaluateDoOutcome({ plan, expected, log, risk: LOW_RISK });
    expect(outcome.kind).toBe("failed");
    const report = renderDoReport({ plan, outcome });
    expect(report).toContain(
      "同じログインを使う別の Gemini が動いているようです。終わってから、もう一度頼んでください",
    );
    expect(report).toContain(rawDetail);
  });
});
