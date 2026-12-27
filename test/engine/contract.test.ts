import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Result } from "effect";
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
import { QuotaLedger } from "../../src/quota/ledger.ts";
import { reopenRun, startRun } from "../../src/engine/start.ts";
import { doctor } from "../../src/ir/doctor.ts";
import { checkSpecDigestOf, compileGraph, loop, map, on, step } from "../../src/ir/dsl.ts";
import type { Cast, Flow, GraphIR, StepDef } from "../../src/ir/types.ts";
import type { DurableEvent } from "../../src/schema/types.ts";
import { append, type Bells, readRunEvents } from "../../src/store/events.ts";
import { seal } from "../../src/store/executions.ts";
import type { ReadSql, WriteSql } from "../../src/store/sql.ts";
import { instructionsFor } from "../support/created.ts";
import { ENV } from "../support/hand-log.ts";
import { withStore } from "../support/harness.ts";
import { customAi, customTool, NON_ANTHROPIC_CAST, STRICT_OBJ } from "../support/sim-plans.ts";

/*
 * The contract commit's engine (docs/design/m2-contract.md §1, §3, §5, table 9): the one
 * entry, the record a restart rebuilds from, checkSpecDigest from the check's content, and
 * rule (ii) as the driver meets it.
 */

type ToolDef = Extract<StepDef, { readonly kind: "tool" }>;
const irOf = (flow: Flow) => Effect.runPromise(compileGraph(flow));
const POLICY = { visibility: "private" as const };
const spec = (
  graph: GraphIR,
  cast: Cast = NON_ANTHROPIC_CAST,
  mode: "simulate" | "live" = "live",
) => ({
  runId: "r",
  graph,
  cast,
  policy: POLICY,
  mode,
  env: ENV,
  instructions: instructionsFor(graph),
});

const refusal = (
  r: Result.Result<unknown, { readonly reason: string; readonly code?: string }>,
  code = "invalid_spec",
) => {
  if (!Result.isFailure(r)) throw new Error("expected a refusal");
  expect(r.failure.code).toBe(code);
  return r.failure.reason;
};

describe("B10: one entry starts every run", () => {
  it("refuses, writing nothing, a run doctor, the mode or the digests refuse", async () => {
    const ai = await irOf(step(customAi("x", "@codex_dev")));
    const withMap = await irOf(
      map({ sourceId: "s" }, step(customTool("a", "ca")), {
        id: "M",
        keySelectorId: "k",
        maxItems: 2,
      }),
    );
    const tool = await irOf(step(customTool("t", "ct")));
    const edited = {
      ...tool,
      nodes: { t: { ...tool.nodes["t"]!, checkSpecDigest: "other" } },
    } as GraphIR;
    const out = await withStore(
      Effect.gen(function* () {
        const reasons = [
          refusal(yield* Effect.result(startRun(spec(ai, {})))),
          refusal(yield* Effect.result(startRun(spec(withMap)))),
          refusal(yield* Effect.result(startRun(spec(edited)))),
          refusal(yield* Effect.result(startRun({ ...spec(tool), runId: ".." }))),
          refusal(yield* Effect.result(reopenRun("r", "live")), "not_found"),
        ];
        const tag = yield* Effect.flip(startRun(spec(ai, {})));
        refusal(yield* Effect.result(startRun({ ...spec(ai), instructions: {} })));
        refusal(
          yield* Effect.result(
            startRun({
              ...spec(ai),
              instructions: { "exec-x": { template: "x", digest: "0".repeat(64) } },
            }),
          ),
        );
        const events = yield* Effect.orDie(readRunEvents("r", 0));
        yield* startRun(spec(tool));
        reasons.push(refusal(yield* Effect.result(startRun(spec(tool))), "exists"));
        expect((yield* Effect.flip(reopenRun("r", "simulate"))).code).toBe("mode_mismatch");
        return { reasons, events, tag: tag._tag };
      }),
    );
    expect(out.reasons).toEqual([
      "doctor failed: UNBOUND_ROLE",
      "plan rejected: LIVE_UNSUPPORTED_MAP_SOURCE on 'M'",
      "plan rejected: CHECK_SPEC_DIGEST_MISMATCH on 't'",
      "invalid run id '..'",
      "run 'r' was never created",
      "run 'r' exists",
    ]);
    expect(out.events).toEqual([]);
    expect(out.tag).toBe("RunRefused");
  });
});

describe("D17: a restart rebuilds the run from run.created", () => {
  it("gives back the Plan and cast the run started with", async () => {
    const graph = await irOf(step(customAi("x", "@codex_dev")));
    const out = await withStore(
      Effect.gen(function* () {
        const started = yield* startRun(spec(graph));
        const reopened = yield* reopenRun("r", "live");
        return { started, reopened };
      }),
    );
    expect(out.reopened).toEqual(out.started);
  });

  it("refuses a record whose policy digest is not its policy's", async () => {
    const graph = await irOf(step(customTool("t", "ct")));
    const reason = await withStore(
      Effect.gen(function* () {
        const started = yield* startRun(spec(graph));
        yield* Effect.orDie(
          append("q", [
            {
              type: "run.created",
              scope: [],
              data: {
                graph,
                mode: "live",
                cast: {},
                policy: POLICY,
                policyDigest: `${started.plan.policyDigest}-other`,
                env: ENV,
              },
            },
          ]),
        );
        return refusal(yield* Effect.result(reopenRun("q", "live")), "policy_mismatch");
      }),
    );
    expect(reason).toBe("run 'q' recorded another policy digest");
  });
});

describe("W0b-N5: checkSpecDigest comes from what the check means", () => {
  const digestOf = async (over: Partial<ToolDef>) => {
    const ir = await irOf(step({ ...(customTool("t", "ct") as ToolDef), ...over }));
    const node = ir.nodes["t"]!;
    return node.kind === "tool" ? node.checkSpecDigest : "";
  };

  it("changes with the command, the map, covers or gitMetadata, and nothing else", async () => {
    const base = await digestOf({});
    expect(await digestOf({ label: "another", timeoutMs: 1, station: "lab_deep" })).toBe(base);
    expect(await digestOf({ covers: ["lint", "lint"] })).toBe(base);
    expect(await digestOf({ gitMetadata: "none" })).toBe(base);
    for (const over of [
      { command: ["check", "else"] as const },
      { exitCodePortMap: { "0": "pass" } },
      { covers: ["unit"] },
      { gitMetadata: "sanitized_ro_head" as const },
      { checkId: "other" },
    ]) {
      expect(await digestOf(over)).not.toBe(base);
    }
    const ir = await irOf(step(customTool("t", "ct")));
    const node = ir.nodes["t"]!;
    expect(node.kind === "tool" && (await Effect.runPromise(checkSpecDigestOf(node)))).toBe(base);
  });
});

// The seal inside the fold-to-write gap is the store's case (test/store/contract.test.ts:
// NodeSealed); here the seal comes before the executor answers, as the driver sees it.
describe("rule (ii): a seal before the executor's failure wins", () => {
  it("completes the AI and writes no node.failed", async () => {
    const graph = await irOf(step(customAi("x", "@codex_dev")));
    const events = await withStore(
      Effect.gen(function* () {
        yield* startRun(spec(graph));
        const store = yield* Effect.context<WriteSql | ReadSql | Bells>();
        const parts = Layer.mergeAll(
          Layer.succeed(AiExecutor, {
            // The broker seals the submission, and then the executor reports a stall.
            run: (req) =>
              seal(req.execId, "done", { ok: true }).pipe(
                Effect.provide(store),
                Effect.orDie,
                Effect.as({
                  _tag: "failed" as const,
                  failure: "idle_stalled" as const,
                  tokens: 0,
                  costUsd: 0,
                }),
              ),
            seal: () => Effect.succeed({ treeSha: "sealed-tree", tokens: 1, costUsd: 0 }),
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
        yield* drive("r", "live").pipe(Effect.provide(parts));
        const all: ReadonlyArray<DurableEvent> = yield* Effect.orDie(readRunEvents("r", 0));
        return all;
      }),
    );
    expect(events.filter((e) => e.type === "node.failed")).toEqual([]);
    expect(events.at(-1)?.type).toBe("run.completed");
  });
});

describe("D4: run.failed says why", () => {
  const S = STRICT_OBJ;
  const gate = (ports: ReadonlyArray<string>) =>
    step({
      kind: "gate",
      id: "g",
      label: "g",
      station: "control_tower",
      portJsonSchemas: Object.fromEntries(ports.map((p) => [p, S])),
    });
  const ship = step({
    kind: "ship",
    id: "s",
    label: "s",
    station: "shipping_dock",
    action: "create_pr",
    capabilities: ["github_ship"],
    requiredChecks: [],
    portJsonSchemas: { shipped: S, conflict: S, blocked: S },
  });
  /** Drives `flow` with a tool that answers `port`, a desk that answers `answer`. */
  const endOf = (flow: Flow, port: string, answer = "approve", ai = "timeout" as const) =>
    withStore(
      Effect.gen(function* () {
        const graph = yield* Effect.orDie(compileGraph(flow));
        yield* startRun(spec(graph, NON_ANTHROPIC_CAST, "simulate"));
        const store = yield* Effect.context<WriteSql | ReadSql | Bells>();
        const parts = Layer.mergeAll(
          Layer.succeed(AiExecutor, {
            run: () => Effect.succeed({ _tag: "failed", failure: ai, tokens: 0, costUsd: 0 }),
            seal: () => Effect.die("not called"),
          }),
          Layer.succeed(ToolRunner, {
            check: () => Effect.succeed({ _tag: "exited", port }),
            fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
          }),
          Layer.succeed(GateDesk, {
            present: ({ scope, node, gateId }) =>
              append("r", [
                {
                  type: "gate.resolved",
                  scope,
                  nodeId: node.id,
                  data: { gateId, port: answer },
                },
              ]).pipe(Effect.provide(store), Effect.orDie, Effect.asVoid),
          }),
          Layer.succeed(Shipper, { ship: () => Effect.succeed({ port: "shipped" as const }) }),
          Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
          Layer.succeed(BrokerHost, {
            open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
          }),
          Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
        );
        yield* Effect.exit(drive("r", "simulate").pipe(Effect.provide(parts)));
        const all: ReadonlyArray<DurableEvent> = yield* Effect.orDie(readRunEvents("r", 0));
        return all.at(-1)?.data;
      }),
    );
  const tool3 = step({
    ...(customTool("t", "ct") as ToolDef),
    exitCodePortMap: { "0": "pass", "1": "fail", "2": "inconclusive" },
  });

  it("names a check that could not judge", async () => {
    expect(await endOf(tool3, "inconclusive")).toEqual({
      failure: "check_inconclusive",
      cause: { nodeId: "t", scope: [], why: "node_failed" },
    });
  });

  it("names an unwired port", async () => {
    expect(await endOf(gate(["approve", "reject"]), "pass", "reject")).toEqual({
      failure: "refusal",
      cause: { nodeId: "g", scope: [], why: "unwired_port", port: "reject" },
    });
  });

  it("names a blocked ship", async () => {
    expect(await endOf(ship, "pass")).toEqual({
      failure: "refusal",
      cause: { nodeId: "s", scope: [], why: "ship_blocked", port: "blocked" },
    });
  });

  it("names a node that failed", async () => {
    expect(await endOf(step(customAi("x", "@codex_dev")), "pass")).toEqual({
      failure: "timeout",
      cause: { nodeId: "x", scope: [], why: "node_failed" },
    });
  });
});

describe("D4: a part's defect names the move it broke in", () => {
  it("fails with crash and the node whose part broke", async () => {
    const graph = await irOf(step(customTool("t", "ct")));
    const last = await withStore(
      Effect.gen(function* () {
        yield* startRun(spec(graph));
        const parts = Layer.mergeAll(
          Layer.succeed(AiExecutor, {
            run: () => Effect.die("not called"),
            seal: () => Effect.die("not called"),
          }),
          Layer.succeed(ToolRunner, {
            check: () => Effect.die("broken"),
            fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
          }),
          Layer.succeed(GateDesk, { present: () => Effect.die("not called") }),
          Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
          Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
          Layer.succeed(BrokerHost, { open: () => Effect.die("not called") }),
          Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
        );
        yield* Effect.exit(drive("r", "live").pipe(Effect.provide(parts)));
        const all: ReadonlyArray<DurableEvent> = yield* Effect.orDie(readRunEvents("r", 0));
        return all.at(-1)?.data;
      }),
    );
    expect(last).toEqual({
      failure: "crash",
      cause: { nodeId: "t", scope: [], why: "defect" },
    });
  });
});

describe("B12: a valid cached pass is not run again", () => {
  it("reuses run one's pass in run two, fresh and resumed, in the same store", async () => {
    const graph = await irOf(step(customTool("t", "ct")));
    const out = await withStore(
      Effect.gen(function* () {
        let checks = 0;
        const parts = Layer.mergeAll(
          Layer.succeed(AiExecutor, {
            run: () => Effect.die("not called"),
            seal: () => Effect.die("not called"),
          }),
          Layer.succeed(ToolRunner, {
            check: () =>
              Effect.sync(() => {
                checks += 1;
                return { _tag: "exited" as const, port: "pass" };
              }),
            fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
          }),
          Layer.succeed(GateDesk, { present: () => Effect.die("not called") }),
          Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
          Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
          Layer.succeed(BrokerHost, { open: () => Effect.die("not called") }),
          Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
        );
        const runOnce = (runId: string, claimFirst: boolean) =>
          Effect.gen(function* () {
            yield* startRun({ ...spec(graph), runId });
            if (claimFirst) {
              yield* Effect.orDie(
                append(runId, [
                  { type: "node.queued", scope: [], nodeId: "t", attempt: 1, data: {} },
                  { type: "node.started", scope: [], nodeId: "t", attempt: 1, data: {} },
                ]),
              );
            }
            yield* drive(runId, "live").pipe(Effect.provide(parts));
            const all: ReadonlyArray<DurableEvent> = yield* Effect.orDie(readRunEvents(runId, 0));
            return all.map((e) => e.type);
          });
        const one = yield* runOnce("one", false);
        const afterOne = checks;
        const two = yield* runOnce("two", false);
        const three = yield* runOnce("three", true);
        return { afterOne, checks, one, two, three };
      }),
    );
    expect(out.afterOne).toBe(1);
    expect(out.checks).toBe(1);
    expect(out.two).toEqual(out.one);
    expect(out.three.at(-1)).toBe("run.completed");
    expect(out.three.filter((t) => t === "proof.issued")).toHaveLength(1);
  });
});

describe("§7: what a real part needs, and what it reports", () => {
  it("hands the AI its binding and limit, writes what it observes, and asks the quota ledger", async () => {
    const graph = await irOf(step(customAi("x", "@codex_dev")));
    const out = await withStore(
      Effect.gen(function* () {
        yield* startRun(spec(graph));
        const seen: Array<unknown> = [];
        const ledger: Array<string> = [];
        const parts = Layer.mergeAll(
          Layer.succeed(AiExecutor, {
            run: (req) =>
              Effect.gen(function* () {
                seen.push({ binding: req.binding, timeoutMs: req.timeoutMs });
                yield* req.observe({ _tag: "activity", toolKind: "edit", gist80: "editing" });
                yield* req.observe({
                  _tag: "quota",
                  observation: {
                    vendor: "openai",
                    accountId: "sub-openai",
                    window: "seven_day",
                    status: "allowed_warning",
                    utilization: 0.9,
                  },
                });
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
          Layer.succeed(QuotaLedger, {
            standing: () => Effect.die("not asked"),
            admit: (binding) =>
              Effect.sync(() => {
                ledger.push(`admit ${binding.accountId}`);
                return "go" as const;
              }),
            observe: (o) =>
              Effect.sync(() => {
                ledger.push(`observe ${o.status}`);
              }),
          }),
        );
        yield* Effect.exit(drive("r", "live").pipe(Effect.provide(parts)));
        const all: ReadonlyArray<DurableEvent> = yield* Effect.orDie(readRunEvents("r", 0));
        return { seen, ledger, all };
      }),
    );
    expect(out.seen).toEqual([{ binding: NON_ANTHROPIC_CAST["@codex_dev"], timeoutMs: 10_000 }]);
    expect(out.ledger).toEqual(["admit sub-openai", "observe allowed_warning"]);
    expect(
      out.all
        .filter((e) => e.type === "quota.observed" || e.type === "actor.activity")
        .map((e) => [e.type, e.nodeId, e.execId, e.data]),
    ).toEqual([
      ["actor.activity", "x", "r:x1:x", { toolKind: "edit" }],
      ["actor.activity", "x", "r:x1:x", { toolKind: "edit", gist80: "editing" }],
      [
        "quota.observed",
        "x",
        "r:x1:x",
        {
          vendor: "openai",
          accountId: "sub-openai",
          window: "seven_day",
          status: "allowed_warning",
          utilization: 0.9,
        },
      ],
    ]);
  });
});

describe("W0b-N5: doctor wants a command and a map of strings", () => {
  it("calls a tool without a command, or with a non-string in it, malformed", async () => {
    const ir = await irOf(step(customTool("t", "ct")));
    const codesWith = (command: unknown) =>
      doctor({ ...ir, nodes: { t: { ...ir.nodes["t"]!, command } } } as GraphIR, {}, POLICY).map(
        (d) => [d.code, d.nodeId],
      );
    expect(codesWith([])).toContainEqual(["MALFORMED_GRAPH_IR", "t"]);
    expect(codesWith(["check", 1])).toContainEqual(["MALFORMED_GRAPH_IR", "t"]);
    expect(codesWith(["check"])).toEqual([]);
    // A map with a non-string port is malformed as a whole, not a D3 port problem.
    const mixed = doctor(
      {
        ...ir,
        nodes: { t: { ...ir.nodes["t"]!, exitCodePortMap: { "0": "pass", "1": 1 } } },
      } as never,
      {},
      POLICY,
    ).map((d) => [d.code, d.nodeId]);
    expect(mixed).toContainEqual(["MALFORMED_GRAPH_IR", "t"]);
  });
});

describe("D4: the cause's scope is where that node ended that way", () => {
  it("names the looped check, not an earlier node that ended on the same port", async () => {
    const graph = await irOf(
      on(step(customTool("a", "ca")), {
        fail: loop(
          { id: "L", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
          step(customTool("t", "ct")),
          { repeatOn: ["fail"] },
        ),
      }),
    );
    const last = await withStore(
      Effect.gen(function* () {
        yield* startRun(spec(graph));
        const parts = Layer.mergeAll(
          Layer.succeed(AiExecutor, {
            run: () => Effect.die("not called"),
            seal: () => Effect.die("not called"),
          }),
          Layer.succeed(ToolRunner, {
            check: () => Effect.succeed({ _tag: "exited" as const, port: "fail" }),
            fingerprint: Effect.succeed({ toolchainDigest: "t", depsDigest: "d" }),
          }),
          Layer.succeed(GateDesk, { present: () => Effect.die("not called") }),
          Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
          Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
          Layer.succeed(BrokerHost, { open: () => Effect.die("not called") }),
          Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
        );
        yield* drive("r", "live").pipe(Effect.provide(parts));
        const all: ReadonlyArray<DurableEvent> = yield* Effect.orDie(readRunEvents("r", 0));
        return all.at(-1)?.data;
      }),
    );
    expect(last).toEqual({
      failure: "budget_exceeded",
      cause: {
        nodeId: "t",
        scope: [{ kind: "loop", node: "L", iteration: 1, humanRound: 0 }],
        why: "budget",
      },
    });
  });
});
