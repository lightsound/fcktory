import { describe, expect, it } from "@effect/vitest";
import { Cause, Clock, Context, Effect, Exit, type Fiber } from "effect";
import { TestClock } from "effect/testing";
import type { DurableEvent } from "../../src/schema/types.ts";
import { QuotaLedger } from "../../src/quota/ledger.ts";
import { reopenRun, startRun } from "../../src/engine/start.ts";
import { compileGraph, par, step } from "../../src/ir/dsl.ts";
import type { Cast, Flow, RoleBinding, StepDef } from "../../src/ir/types.ts";
import { append } from "../../src/store/events.ts";
import { openExecution, seal } from "../../src/store/executions.ts";
import { startFor } from "../support/created.ts";
import { ENV, type Draft } from "../support/hand-log.ts";
import { withStore } from "../support/harness.ts";
import { customAi, STRICT_OBJ as S } from "../support/sim-plans.ts";
import { ended, logOf, makeStage, settle } from "../support/stage.ts";

/*
 * What the driver records of a quota, and which binding it takes an execution to run on
 * (docs/design/m4-quota-switch.md §3). Which one it starts on: quota-turn.test.ts.
 */

const QUOTA = { switchAfterMs: 900_000, waitUpToMs: 18_000_000, onMissing: "proceed" } as const;
const SECOND: RoleBinding = {
  vendor: "openai",
  cli: "codex",
  accountId: "o",
  model: "g",
  authProfile: "subscription",
};
const HEAD: RoleBinding = {
  vendor: "anthropic",
  cli: "claude",
  accountId: "a",
  model: "c",
  authProfile: "subscription",
  fallback: SECOND,
};
const CAST: Cast = { "@dev": HEAD, "@other": SECOND };
const ai = (id: string, role: "@dev" | "@other" = "@dev") =>
  step({ ...customAi(id, role), workspace: "readonly", portJsonSchemas: { done: S } } as StepDef);

type Stage = Effect.Success<ReturnType<typeof makeStage>>;
type Options = Parameters<typeof makeStage>[0];

/** Starts `flow`, with the recorded settings unless `quota` is false, and hands over its stage. */
const staged = <A>(
  use: (stage: Stage) => Effect.Effect<A, unknown, any>,
  { flow = ai("x"), quota = true, ...options }: { flow?: Flow; quota?: boolean } & Options = {},
) =>
  withStore(
    Effect.gen(function* () {
      const graph = yield* Effect.orDie(compileGraph(flow));
      yield* startFor(graph, { cast: CAST, ...(quota ? { quota: QUOTA } : {}) });
      return yield* use(yield* makeStage(options)) as Effect.Effect<A, unknown>;
    }),
  );

const at = (nodeId: string, scope: Draft["scope"] = []) => ({
  scope,
  nodeId,
  execId: `r:x1:${nodeId}`,
});
/** The log of an execution under way when the process went, on candidate `binding`. */
const begun = (nodeId: string, binding?: object, scope: Draft["scope"] = []) =>
  Effect.orDie(
    append("r", [
      { type: "node.queued", ...at(nodeId, scope), attempt: 1, data: {} },
      {
        type: "node.started",
        ...at(nodeId, scope),
        attempt: 1,
        data: binding === undefined ? {} : { binding },
      },
    ] as never),
  );
const saw = (nodeId: string, data: object = {}) =>
  Effect.orDie(
    append("r", [
      {
        type: "quota.observed",
        ...at(nodeId),
        data: { vendor: "anthropic", accountId: "a", window: "w", status: "rejected", ...data },
      },
    ] as never),
  );
const submitted = (nodeId: string, scope: Draft["scope"] = []) =>
  Effect.gen(function* () {
    yield* openExecution({
      ...at(nodeId, scope),
      runId: "r",
      ports: { done: S },
      maxSchemaFailures: 2,
      expiresAt: 1e9,
    });
    yield* seal(`r:x1:${nodeId}`, "done", {});
  }).pipe(Effect.orDie);
const INDEX_1 = { index: 1, vendor: "openai", model: "g" };

const failures = Effect.map(logOf(), (log) =>
  log.flatMap((e) => (e.type === "node.failed" ? [e.data] : [])),
);
const endOf = (log: ReadonlyArray<DurableEvent>) => log.at(-1)!;
const finish = <A, E>(stage: Stage, fiber: Fiber.Fiber<A, E>) =>
  Effect.andThen(
    Effect.sync(() => stage.end("x")),
    ended(fiber),
  );

describe("the settings of a run", () => {
  const start = (quota?: object) =>
    withStore(
      Effect.gen(function* () {
        const graph = yield* Effect.orDie(compileGraph(ai("x")));
        const more = quota === undefined ? {} : { quota: quota as typeof QUOTA };
        const out = yield* Effect.exit(
          startRun({
            runId: "r",
            graph,
            cast: CAST,
            policy: { visibility: "private" },
            mode: "simulate",
            env: ENV,
            ...more,
          }),
        );
        const [first] = yield* logOf();
        const again =
          first === undefined ? undefined : yield* Effect.exit(reopenRun("r", "simulate"));
        const why = Exit.isFailure(out) ? Cause.squash(out.cause) : undefined;
        return { ok: out._tag, data: first?.data, again: again?._tag, why };
      }),
    );

  it("are recorded, and stand when the run is opened again", async () => {
    expect(await start(QUOTA)).toMatchObject({
      ok: "Success",
      data: { quota: QUOTA },
      again: "Success",
    });
    expect((await start()).data).not.toHaveProperty("quota");
  });

  it("are refused before anything is recorded when a switch waits longer than a wait may", async () => {
    const bad = { ...QUOTA, switchAfterMs: 2, waitUpToMs: 1 };
    expect(await start(bad)).toEqual({
      ok: "Failure",
      data: undefined,
      again: undefined,
      why: expect.objectContaining({
        code: "invalid_spec",
        reason: "quota.switchAfterMs is longer than quota.waitUpToMs",
      }),
    });
    expect(await start({ ...bad, waitUpToMs: 2 })).toMatchObject({ ok: "Success" });
  });
});

describe("a run that reviews", () => {
  it("is refused where a review's step has too long a name to be answered by", async () => {
    const start = (length: number, review: object | undefined, station = "council_room") =>
      withStore(
        Effect.gen(function* () {
          const def = {
            ...customAi("x".repeat(length), "@dev"),
            workspace: "readonly",
            station,
          } as StepDef;
          const graph = yield* Effect.orDie(compileGraph(step(def)));
          const out = yield* Effect.exit(
            startRun({
              runId: "r",
              graph,
              cast: CAST,
              policy: { visibility: "private" },
              mode: "simulate",
              env: ENV,
              ...(review === undefined ? {} : { review: review as never }),
            }),
          );
          const why = Exit.isFailure(out) ? Cause.squash(out.cause) : undefined;
          return (why as { readonly reason?: string } | undefined)?.reason;
        }),
      );
    const review = { v: 1, reviewers: [{ role: "@a" }], verify: false, stopWhenUnchanged: 2 };
    expect(await start(141, review)).toBe(
      `a review's step has a name of more than 140 characters, too long to be answered by: ${"x".repeat(40)}…`,
    );
    expect(await start(140, review)).toBeUndefined();
    expect(await start(141, undefined)).toBeUndefined();
    expect(await start(141, review, "forge")).toBeUndefined();
    // What is left of the 300 is enough for the longest name of a run, and any count.
    expect(`${"r".repeat(128)}:x9999999.999:${"x".repeat(140)}#99`.length).toBeLessThan(300);
  });
});

describe("a record with settings no run may have", () => {
  it("is not opened again", async () => {
    const out = await staged(() =>
      Effect.gen(function* () {
        const [first] = yield* logOf();
        const { data } = first as Extract<DurableEvent, { type: "run.created" }>;
        const open = (id: string, quota: object) =>
          Effect.gen(function* () {
            yield* append(id, [
              { type: "run.created", scope: [], data: { ...data, quota: { ...QUOTA, ...quota } } },
            ]);
            return (yield* Effect.exit(reopenRun(id, "simulate")))._tag;
          });
        return [yield* open("good", {}), yield* open("bad", { waitUpToMs: 1 })];
      }),
    );
    expect(out).toEqual(["Success", "Failure"]);
  });
});

describe("the binding of an execution", () => {
  it("is the candidate it began on: its seal after a restart", async () => {
    const asked = await staged((stage) =>
      Effect.gen(function* () {
        yield* begun("x", INDEX_1);
        yield* submitted("x");
        yield* ended(yield* stage.drive());
        return stage.sealed.map(({ binding }) => binding);
      }),
    );
    expect(asked).toEqual([SECOND]);
  });

  it("is the role's own when the log names none", async () => {
    const asked = await staged((stage) =>
      Effect.gen(function* () {
        yield* begun("x");
        yield* submitted("x");
        yield* ended(yield* stage.drive());
        return stage.sealed.map(({ binding }) => binding);
      }),
    );
    expect(asked).toEqual([HEAD]);
  });

  it("counts for the account of what is under way", async () => {
    const beside: Array<string> = [];
    const flow = par({ a: ai("a"), b: ai("b", "@other") }, { id: "P", join: "all" });
    const a = [{ kind: "par", node: "P", branch: "a" }] as const;
    await staged(
      (stage) =>
        Effect.gen(function* () {
          yield* begun("a", INDEX_1, a);
          yield* submitted("a", a);
          const ledger = Context.make(QuotaLedger, {
            admit: (binding, n) =>
              Effect.sync(() => {
                beside.push(`${binding.accountId}+${n}`);
                return "go" as const;
              }),
            observe: () => Effect.void,
            standing: () => Effect.succeed("go" as const),
          }) as Context.Context<never>;
          yield* stage.drive("all", ledger);
          expect(stage.names()).toEqual(["b"]);
        }),
      { flow, sealing: Effect.never },
    );
    expect(beside).toEqual(["o+1"]);
  });

  for (const [name, binding] of [
    ["out of range", { ...INDEX_1, index: 2 }],
    ["of another vendor", { ...INDEX_1, vendor: "google" }],
  ] as const)
    it(`that is none (${name}) breaks the run, whether it ran or submitted`, async () => {
      for (const sealing of [false, true]) {
        const last = await staged((stage) =>
          Effect.gen(function* () {
            yield* begun("x", binding);
            if (sealing)
              yield* Effect.orDie(
                append("r", [
                  { type: "exec.sealing", ...at("x"), data: { port: "done", output: {} } },
                ] as never),
              );
            yield* ended(yield* stage.drive());
            expect(stage.sealed).toEqual([]);
            return endOf(yield* logOf());
          }),
        );
        expect(last).toMatchObject({
          type: "run.failed",
          data: { failure: "crash", cause: { nodeId: "x", why: "defect" } },
        });
      }
    });
});

describe("an AI cut by its quota", () => {
  const CUT = { vendor: "anthropic", accountId: "a", model: "c" };

  it("ends with the account, why, and when it is back, by its own reports alone", async () => {
    await staged((stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive();
        stage.tell(
          "x",
          { t: "quota", seen: { status: "rejected", resetsAt: 9_000 } },
          { t: "quota", seen: { status: "rejected", resetsAt: 5_000 }, window: "v" },
          { t: "fail", failure: "quota_exhausted" },
        );
        yield* settle;
        // Tried again at the last of them, and cut without a word of when.
        yield* Effect.andThen(TestClock.adjust(9_000), settle);
        stage.tell("x", { t: "fail", failure: "rate_limited" });
        yield* settle;
        expect(yield* failures).toEqual([
          {
            failure: "quota_exhausted",
            quota: { ...CUT, why: "quota_exhausted", resumeAt: 9_000 },
          },
          { failure: "rate_limited", quota: { ...CUT, why: "rate_limited" } },
        ]);
        yield* Effect.andThen(TestClock.adjust(60_000), settle);
        yield* finish(stage, fiber);
        expect(endOf(yield* logOf()).type).toBe("run.completed");
      }),
    );
  });

  it("knows no reset that is not after its report", async () => {
    await staged((stage) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const fiber = yield* stage.drive();
        stage.tell(
          "x",
          { t: "quota", seen: { status: "rejected", resetsAt: now } },
          { t: "fail", failure: "quota_exhausted" },
        );
        yield* settle;
        expect(yield* failures).toEqual([
          { failure: "quota_exhausted", quota: { ...CUT, why: "quota_exhausted" } },
        ]);
        yield* finish(stage, fiber);
      }),
    );
  });

  it("leaves no such word on another failure, nor in a run that recorded no settings", async () => {
    const fail = (failure: "crash" | "quota_exhausted", quota: boolean) =>
      staged(
        (stage) =>
          Effect.gen(function* () {
            const fiber = yield* stage.drive();
            stage.tell(
              "x",
              { t: "quota", seen: { status: "rejected", resetsAt: 9_000 } },
              { t: "fail", failure },
            );
            yield* ended(fiber);
            return yield* failures;
          }),
        { quota },
      );
    expect(await fail("crash", true)).toEqual([{ failure: "crash" }]);
    expect(await fail("quota_exhausted", false)).toEqual([{ failure: "quota_exhausted" }]);
  });

  it("whose process went before it could say so is found cut by the next drive", async () => {
    const found = (report: Effect.Effect<unknown, never, any>, quota = true) =>
      staged(
        (stage) =>
          Effect.gen(function* () {
            yield* begun("x");
            yield* report;
            yield* stage.drive();
            const failed = yield* failures;
            yield* Effect.andThen(TestClock.adjust(9_000), settle);
            return { failed, open: stage.names() };
          }),
        { quota },
      );
    expect(await found(saw("x", { resetsAt: 9_000 }))).toEqual({
      failed: [
        { failure: "quota_exhausted", quota: { ...CUT, why: "quota_exhausted", resumeAt: 9_000 } },
      ],
      open: ["x"],
    });
    const lost = { failed: [{ failure: "lease_lost" }], open: [] };
    expect(await found(Effect.void)).toEqual(lost);
    expect(await found(saw("x", { status: "allowed" }))).toEqual(lost);
    // The window let it on again before it went; another one did not.
    const back = Effect.andThen(saw("x"), saw("x", { status: "allowed" }));
    expect(await found(back)).toEqual(lost);
    expect((await found(Effect.andThen(back, saw("x", { window: "v" })))).failed).toMatchObject([
      { failure: "quota_exhausted" },
    ]);
    expect(await found(saw("x"), false)).toEqual(lost);
  });

  it("that had submitted first is sealed all the same", async () => {
    const log = await staged((stage) =>
      Effect.gen(function* () {
        const fiber = yield* stage.drive();
        stage.tell("x", { t: "submit", port: "done" }, { t: "fail", failure: "quota_exhausted" });
        yield* ended(fiber);
        return yield* logOf();
      }),
    );
    expect(log.filter((e) => e.type === "node.failed")).toEqual([]);
    expect(endOf(log).type).toBe("run.completed");
  });
});
