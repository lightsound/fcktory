import { describe, expect, it } from "@effect/vitest";
import { Effect, Option, Result, Schema } from "effect";
import { DurableEventData, FailureKind } from "../../src/schema/event.ts";
import { append, readRunEvents, readSnapshot } from "../../src/store/events.ts";
import { openExecution, rejectSubmission, seal } from "../../src/store/executions.ts";
import { created } from "../support/created.ts";
import { withStore } from "../support/harness.ts";

/*
 * The contract commit's store and schema (docs/design/m2-contract.md §1, §2, §3, §6):
 * run.created records the Plan's material, run.failed may say why, a check that cannot
 * judge has its own failure, quota.observed exists, and a node's end closes its
 * executions rows (rule (v)) while a sealed node refuses node.failed (rule (ii)).
 */

const tagOf = (r: Result.Result<unknown, unknown>) =>
  Result.isFailure(r) ? (r.failure as { readonly _tag: string })._tag : "ok";

const started = { type: "run.started" as const, scope: [], data: {} };
const claim = (execId: string, attempt: number) => [
  { type: "node.queued" as const, scope: [], nodeId: "impl", execId, attempt, data: {} },
  { type: "node.started" as const, scope: [], nodeId: "impl", execId, attempt, data: {} },
];
const open = (execId: string) =>
  openExecution({
    execId,
    runId: "r",
    nodeId: "impl",
    scope: [],
    ports: { done: { type: "object" } },
    maxSchemaFailures: 2,
    expiresAt: 1000,
  });

describe("rule (v): a node's end closes its executions rows (W0c-R1)", () => {
  it("refuses a late submission of a failed attempt, and the node stays on its retry", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* append("r", [created(), started, ...claim("x1", 1)]);
        yield* open("x1");
        yield* append("r", [
          {
            type: "node.failed",
            scope: [],
            nodeId: "impl",
            execId: "x1",
            data: { failure: "timeout" },
          },
          ...claim("x2", 2),
        ]);
        yield* open("x2");
        const late = yield* seal("x1", "done", {});
        const snapshot = Option.getOrThrow(yield* readSnapshot("r"));
        const node = snapshot.state.nodes[JSON.stringify([[], "impl"])] ?? snapshot.state.nodes;
        return { late, node };
      }),
    );
    expect(out.late).toEqual({ accepted: false, reason: "not_running" });
    expect(out.node).toMatchObject({ execId: "x2", attempt: 2, status: "running" });
  });
});

describe("rule (ii) in the store: a sealed node refuses node.failed", () => {
  it("keeps a submission the broker sealed when the driver's failure comes after it", async () => {
    const out = await withStore(
      Effect.gen(function* () {
        yield* append("r", [created(), started, ...claim("x1", 1)]);
        yield* open("x1");
        yield* seal("x1", "done", {});
        return tagOf(
          yield* Effect.result(
            append("r", [
              {
                type: "node.failed",
                scope: [],
                nodeId: "impl",
                execId: "x1",
                data: { failure: "idle_stalled" },
              },
            ]),
          ),
        );
      }),
    );
    expect(out).toBe("NodeSealed");
  });
});

describe("3a-5: the part's auth_required answer to a resumed seal", () => {
  const failAfterSeal = (data: Record<string, unknown>) =>
    withStore(
      Effect.gen(function* () {
        yield* append("r", [created(), started, ...claim("x1", 1)]);
        yield* open("x1");
        yield* seal("x1", "done", {});
        return tagOf(
          yield* Effect.result(
            append("r", [
              { type: "node.failed", scope: [], nodeId: "impl", execId: "x1", data } as never,
            ]),
          ),
        );
      }),
    );

  it("takes auth_required with sealRefused on a sealing node", async () => {
    expect(await failAfterSeal({ failure: "auth_required", sealRefused: true })).toBe("ok");
  });

  it("refuses auth_required without sealRefused (the driver's, not the seal's)", async () => {
    expect(await failAfterSeal({ failure: "auth_required" })).toBe("NodeSealed");
  });
});

describe("the schema of the contract (D17, D4, quota)", () => {
  const decodes = (type: keyof typeof DurableEventData, data: unknown) =>
    Result.isSuccess(
      Schema.decodeUnknownResult(DurableEventData[type] as Schema.Codec<unknown>)(data),
    );

  it("run.created needs the Plan's material", () => {
    expect(decodes("run.created", created().data)).toBe(true);
    expect(decodes("run.created", {})).toBe(false);
    const { cast: _cast, ...noCast } = created().data as Record<string, unknown>;
    expect(decodes("run.created", noCast)).toBe(false);
  });

  it("run.failed may say why, and a check that cannot judge has its own failure", () => {
    expect(Schema.is(FailureKind)("check_inconclusive")).toBe(true);
    expect(
      decodes("run.failed", {
        failure: "check_inconclusive",
        cause: { nodeId: "t", scope: [], why: "node_failed" },
      }),
    ).toBe(true);
    expect(
      decodes("run.failed", {
        failure: "refusal",
        cause: { nodeId: "t", scope: [], why: "unwired_port", port: "reject" },
      }),
    ).toBe(true);
    expect(
      decodes("run.failed", { failure: "refusal", cause: { nodeId: "t", scope: [], why: "x" } }),
    ).toBe(false);
  });

  it("records quota.observed", () => {
    expect(
      decodes("quota.observed", {
        vendor: "anthropic",
        accountId: "a",
        status: "allowed_warning",
        utilization: 0.8,
        resetsAt: 1,
        window: "seven_day",
      }),
    ).toBe(true);
    expect(decodes("quota.observed", { vendor: "anthropic", accountId: "a", status: "x" })).toBe(
      false,
    );
  });
});

describe("contract audit B4: a failure names the attempt that is running", () => {
  it("refuses a failure of an earlier attempt once the retry runs", async () => {
    const tag = await withStore(
      Effect.gen(function* () {
        yield* append("r", [created(), started, ...claim("x1", 1)]);
        yield* append("r", [
          {
            type: "node.failed",
            scope: [],
            nodeId: "impl",
            execId: "x1",
            data: { failure: "timeout" },
          },
          ...claim("x2", 2),
        ]);
        return tagOf(
          yield* Effect.result(
            append("r", [
              {
                type: "node.failed",
                scope: [],
                nodeId: "impl",
                execId: "x1",
                data: { failure: "lease_lost" },
              },
            ]),
          ),
        );
      }),
    );
    expect(tag).toBe("NodeNotRunning");
  });
});

describe("contract audit round two R2-B2: a failure must name the running attempt", () => {
  const failed = (over: Record<string, unknown>) =>
    append("r", [
      { type: "node.failed", scope: [], nodeId: "impl", data: { failure: "timeout" }, ...over },
    ]);
  it("refuses a failure without the attempt's execId, or with another attempt", async () => {
    const tags = await withStore(
      Effect.gen(function* () {
        yield* append("r", [created(), started, ...claim("x1", 1)]);
        yield* append("r", [
          {
            type: "node.failed",
            scope: [],
            nodeId: "impl",
            execId: "x1",
            data: { failure: "timeout" },
          },
          ...claim("x2", 2),
        ]);
        return [
          tagOf(yield* Effect.result(failed({ attempt: 1 }))),
          tagOf(yield* Effect.result(failed({ execId: "x2", attempt: 1 }))),
          tagOf(yield* Effect.result(failed({ execId: "x2", attempt: 2 }))),
        ];
      }),
    );
    expect(tags).toEqual(["NodeNotRunning", "NodeNotRunning", "ok"]);
  });

  it("still takes a tool's or a Gate's failure, which has no execId", async () => {
    const tag = await withStore(
      Effect.gen(function* () {
        yield* append("r", [
          created(),
          started,
          { type: "node.queued", scope: [], nodeId: "t", attempt: 1, data: {} },
          { type: "node.started", scope: [], nodeId: "t", attempt: 1, data: {} },
        ]);
        return tagOf(
          yield* Effect.result(
            append("r", [
              { type: "node.failed", scope: [], nodeId: "t", data: { failure: "timeout" } },
            ]),
          ),
        );
      }),
    );
    expect(tag).toBe("ok");
  });
});

describe("contract audit round two R2-B1: node ids survive the store", () => {
  it("fails an attempt at its schema limit once, whatever characters its id holds", async () => {
    for (const nodeId of ["x", "x\u{1F600}"]) {
      const out = await withStore(
        Effect.gen(function* () {
          const ids = { scope: [], nodeId, execId: "e1", attempt: 1, data: {} };
          yield* append("r", [
            created(),
            started,
            { type: "node.queued" as const, ...ids },
            { type: "node.started" as const, ...ids },
          ]);
          yield* openExecution({
            execId: "e1",
            runId: "r",
            nodeId,
            scope: [],
            ports: { done: { type: "object" } },
            maxSchemaFailures: 1,
            expiresAt: 1000,
          });
          const answer = yield* rejectSubmission("e1", ["bad"]);
          const all = yield* readRunEvents("r", 0);
          return {
            answer,
            failures: all.filter((e) => e.type === "node.failed").map((e) => e.nodeId),
          };
        }),
      );
      expect(out).toEqual({
        answer: { accepted: false, reason: "schema_unmet", errors: ["bad"] },
        failures: [nodeId],
      });
    }
  });
});
