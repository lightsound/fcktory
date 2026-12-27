import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { loop, on, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import type { Cast, Flow, StepDef } from "../../src/ir/types.ts";
import type { DurableEvent, Seg } from "../../src/schema/types.ts";
import { append } from "../../src/store/events.ts";
import {
  ai as readerOf,
  bind,
  bindings,
  check,
  cut,
  far,
  G,
  holds,
  later,
  MINUTE,
  of,
  over,
  together,
  type World,
  world,
} from "../support/quota-world.ts";
import { customAi, STRICT_OBJ as S } from "../support/sim-plans.ts";
import { logOf, settle } from "../support/stage.ts";

/*
 * A run that goes on without an AI its quota cut, and says so to whoever comes after
 * (docs/design/m4-quota-switch.md §5; m4-3a3-drive.md §3).
 */

const CAST: Cast = {
  "@a": bind("anthropic", "claude", "c"),
  "@b": G,
  "@y": bind("google", "agy", "y"),
  "@dev": bind("cognition", "devin", "d"),
};
const ai = (id: string, role = `@${id}`) => readerOf(id, role);
const gate = step({
  kind: "gate",
  id: "gate",
  label: "gate",
  station: "control_tower",
  portJsonSchemas: { approve: S },
} as StepDef);
const council = (branches: Record<string, Flow>, more: object = {}) =>
  together(branches, { join: "allSettled", ...more });
const at = (branch: string, node = "P") => [{ kind: "par", node, branch }];
const CUT = { why: "quota_exhausted", vendor: "anthropic", model: "m-c" };
const run = (flow: Flow, use: (w: World) => Effect.Effect<unknown, unknown, any>, more = {}) =>
  world(flow, use, { cast: CAST, ...more });
const missed = Effect.map(of("node.failed"), (all) =>
  all.flatMap(({ nodeId, data }) => (data.quota?.missed === true ? [nodeId] : [])),
);
const opened = Effect.map(of("gate.opened"), ([gate]) => gate!.data);

/** `id` submits and is sealed while no driver looks. */
const endAlone = (id: string) =>
  Effect.gen(function* () {
    const [begun] = (yield* of("node.started")).filter(({ nodeId }) => nodeId === id);
    const ids = { scope: begun!.scope, nodeId: id, execId: begun!.execId! };
    yield* append("r", [
      { type: "exec.sealing", ...ids, data: { port: "done", output: {} } },
      { type: "exec.sealed", ...ids, data: { treeSha: "base" } },
      { type: "node.completed", ...ids, data: { port: "done" } },
    ]);
  });

describe("a council's branch that is cut", () => {
  it("is missed once the rest ended, and the run goes on and says so", async () => {
    await run(seq(council({ a: ai("a"), b: ai("b") }), seq(ai("n", "@y"), gate)), (w) =>
      Effect.gen(function* () {
        const fiber = yield* w.drive();
        yield* cut(w, "a", 40 * MINUTE);
        expect(yield* missed).toEqual([]);
        w.stage.end("b");
        yield* settle;
        expect(yield* missed).toEqual(["a"]);
        const [told] = (yield* of("node.failed")).filter(({ data }) => data.quota?.missed);
        expect(told).toMatchObject({
          attempt: 2,
          data: {
            failure: "quota_exhausted",
            quota: { ...CUT, accountId: "c", resumeAt: 40 * MINUTE, missed: true },
          },
        });
        expect(told).not.toHaveProperty("execId");
        // Nothing of it was started, and it says so of no AI.
        expect((yield* bindings).slice(-2)).toEqual(["a undefined", "n 0"]);
        const part = { ...CUT, nodeId: "a", scope: at("a"), resumeAt: 40 * MINUTE };
        const { input } = w.stage.asked.get("n")!;
        expect(input.missing).toEqual({ parts: [part] });
        expect(input.ports.map(({ nodeId }) => nodeId)).toEqual(["b"]);
        w.stage.end("n");
        expect(yield* over(fiber)).toMatchObject({ run: { status: "completed" } });
        expect((yield* opened).missing).toEqual({ parts: [part] });
        expect(yield* holds).toEqual(["waiting a"]);
      }),
    );
  });

  it("is written with the others that are, in one append, and the join follows", async () => {
    await run(council({ a: ai("a"), b: ai("b"), y: ai("y") }), (w) =>
      Effect.gen(function* () {
        w.stand.set("c", far).set("y", { why: "reserve" });
        const fiber = yield* w.drive();
        yield* later(MINUTE);
        w.stage.end("b");
        expect(yield* over(fiber)).toMatchObject({ run: { status: "completed" } });
        const log = yield* logOf();
        const from = log.findIndex((e) => e.type === "node.queued" && e.execId === undefined);
        expect(log.slice(from, from + 7).map((e) => `${e.type} ${e.nodeId}`)).toEqual([
          ...["a", "y"].flatMap((id) =>
            ["queued", "started", "failed"].map((type) => `node.${type} ${id}`),
          ),
          "join.resolved P",
        ]);
        // Written at once: no other event came between them, whoever wrote.
        const [, , a, , , y] = log.slice(from);
        expect(a!.data).toMatchObject({ failure: "quota_exhausted" });
        expect(y!.data).toMatchObject({ failure: "quota_exhausted", quota: { why: "reserve" } });
        expect(w.stage.called).toEqual(["b"]);
      }),
    );
  });

  it("names a 429 for what it is", async () => {
    await run(council({ a: ai("a"), b: ai("b") }), (w) =>
      Effect.gen(function* () {
        yield* w.drive();
        for (let i = 0; i < 2; i += 1) {
          w.stage.tell("a", { t: "fail", failure: "rate_limited" });
          yield* later(MINUTE);
        }
        w.stage.end("b");
        yield* settle;
        const all = yield* of("node.failed");
        expect(all.at(-1)!.data).toMatchObject({
          failure: "rate_limited",
          quota: { why: "rate_limited", missed: true },
        });
      }),
    );
  });

  it("is not missed when all are: the run stops instead", async () => {
    await run(seq(council({ a: ai("a"), b: ai("b") }), gate), (w) =>
      Effect.gen(function* () {
        const fiber = yield* w.drive();
        yield* cut(w, "a");
        yield* cut(w, "b");
        expect(yield* over(fiber)).toMatchObject({ run: { held: { mode: "suspended" } } });
        expect(yield* missed).toEqual([]);
        expect(yield* holds).toEqual(["suspended a b"]);
        expect(yield* of("gate.opened")).toEqual([]);
      }),
    );
  });

  it("is not missed where the run says to stop for it", async () => {
    const flow = seq(council({ a: ai("a"), b: ai("b") }), gate);
    await run(
      flow,
      (w) =>
        Effect.gen(function* () {
          const fiber = yield* w.drive();
          yield* cut(w, "a");
          w.stage.end("b");
          expect(yield* over(fiber)).toMatchObject({ run: { held: { mode: "suspended" } } });
          expect(yield* missed).toEqual([]);
        }),
      { quota: { onMissing: "suspend" } },
    );
  });

  it("takes what is behind it in its branch along, and a par inside whole", async () => {
    const line = council({ a: seq(ai("a"), check("t")), b: ai("b") });
    const inner = par({ a: ai("a"), y: ai("y") }, { id: "Q", join: "allSettled" });
    for (const [flow, gone] of [
      [line, ["a"]],
      [council({ in: inner, b: ai("b") }), ["a", "y"]],
    ] as const)
      await run(flow, (w) =>
        Effect.gen(function* () {
          w.stand.set("c", far).set("y", far);
          const fiber = yield* w.drive();
          w.stage.end("b");
          expect(yield* over(fiber)).toMatchObject({ run: { status: "completed" } });
          expect(yield* missed).toEqual(gone);
          expect(w.stage.called).toEqual(["b"]);
        }),
      );
  });

  it("is decided again when the process goes before it is written, never after", async () => {
    const flow = seq(council({ a: ai("a"), b: ai("b") }), ai("n", "@y"));
    // Before: the account is back by then, so it is asked after all.
    await run(flow, (w) =>
      Effect.gen(function* () {
        w.stand.set("c", far);
        const first = yield* w.drive();
        first.interruptUnsafe();
        yield* settle;
        w.stand.delete("c");
        yield* w.drive();
        expect(w.stage.names()).toEqual(["a"]);
        expect(yield* missed).toEqual([]);
      }),
    );
    // After: it is not, though the account is back.
    await run(flow, (w) =>
      Effect.gen(function* () {
        w.stand.set("c", far);
        const first = yield* w.drive();
        w.stage.end("b");
        yield* settle;
        first.interruptUnsafe();
        yield* settle;
        w.stand.delete("c");
        yield* w.drive();
        expect(w.stage.called).not.toContain("a");
        expect((yield* of("join.resolved")).length).toBe(1);
      }),
    );
  });

  it("gives its AI to another only once it is on record, wherever the process goes", async () => {
    const cast: Cast = {
      ...CAST,
      "@x": bind("anthropic", "claude", "c", G),
      "@d": bind("cognition", "devin", "d"),
    };
    const flow = seq(council({ x: ai("x"), y: ai("y", "@b"), z: ai("z", "@d") }), ai("n", "@y"));
    // It goes before the record of y, between it and the start of x, or after that.
    for (const goes of ["before", "between", "after"] as const)
      await run(
        flow,
        (w) =>
          Effect.gen(function* () {
            w.stand.set("c", far);
            const first = yield* w.drive();
            for (let i = 0; i < 3; i += 1) {
              yield* cut(w, "y", 2 * MINUTE);
              yield* later(2 * MINUTE);
            }
            expect(w.stage.called).not.toContain("x");
            if (goes === "before") {
              first.interruptUnsafe();
              yield* settle;
              yield* endAlone("z");
            } else {
              // x is let go once y is on record; the process is gone before it starts.
              if (goes === "between")
                w.admitting = Effect.suspend(() =>
                  w.admits.at(-1) === "g" ? Effect.never : Effect.void,
                );
              w.stage.end("z");
              yield* settle;
              yield* later(1000);
              expect(yield* missed).toEqual(["y"]);
              expect(w.stage.names()).toEqual(goes === "between" ? [] : ["x"]);
              first.interruptUnsafe();
              yield* settle;
              w.admitting = Effect.void;
            }
            yield* w.drive();
            yield* later(1000);
            expect(yield* missed).toEqual(["y"]);
            const ran = (yield* of("node.started")).flatMap((e) =>
              e.data.binding === undefined ? [] : [`${e.nodeId} ${e.data.binding.index}`],
            );
            // Whoever ran on it last, it is one voice: y never comes back once x is on it.
            expect(ran.slice(0, 4).toSorted()).toEqual(["y 0", "y 0", "y 0", "z 0"]);
            expect(new Set(ran.slice(4))).toEqual(
              new Set(goes === "after" ? ["x 1", "n 0"] : ["x 1"]),
            );
          }),
        { cast },
      );
  });

  it("is not written over what came in meanwhile", async () => {
    await run(council({ a: ai("a"), b: ai("b") }), (w) =>
      Effect.gen(function* () {
        const store = yield* Effect.context<any>();
        w.stand.set("c", far);
        const fiber = yield* w.drive();
        let done = false;
        w.asking = Effect.gen(function* () {
          const over = (yield* of("node.completed")).length > 0;
          if (!over || done) return;
          done = true;
          yield* append("r", [{ type: "run.cancelled", scope: [], data: {} }]);
        }).pipe(Effect.orDie, Effect.provide(store)) as Effect.Effect<void>;
        w.stage.end("b");
        expect(yield* over(fiber)).toMatchObject({ run: { status: "cancelled" } });
        expect(done).toBe(true);
        expect(yield* missed).toEqual([]);
      }),
    );
  });

  it("is asked of the ledger once more: one that is back starts", async () => {
    await run(council({ a: ai("a"), b: ai("b") }), (w) =>
      Effect.gen(function* () {
        w.stand.set("c", far);
        yield* w.drive();
        w.stage.end("b");
        // The account is back between the choice and what is written of it.
        let asked = 0;
        w.asking = Effect.sync(() => {
          asked += 1;
          if (asked === 2) w.stand.delete("c");
        });
        yield* settle;
        expect(yield* missed).toEqual([]);
        expect(w.stage.names()).toEqual(["a"]);
      }),
    );
  });
});

describe("the round after", () => {
  it("asks a missed review again, from its head, and forgets what it said before", async () => {
    const L = { id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 1 };
    const again = check("again");
    const cast: Cast = {
      ...CAST,
      "@a": bind("anthropic", "claude", "c", bind("cognition", "devin", "d")),
    };
    const flow = loop(L, seq(council({ a: ai("a"), b: ai("b") }), seq(ai("n", "@y"), again)), {
      repeatOn: ["fail"],
    });
    await run(
      flow,
      (w) =>
        Effect.gen(function* () {
          yield* w.drive();
          const names = () => w.stage.asked.get("n")!.input;
          const round = (a: boolean) =>
            Effect.gen(function* () {
              if (a) w.stage.end("a");
              w.stage.end("b");
              yield* settle;
              const { ports, missing } = names();
              w.stage.end("n");
              yield* settle;
              w.stage.end("again", "fail");
              yield* settle;
              return { said: ports.map(({ nodeId }) => nodeId), missing: missing?.parts.length };
            });
          expect(yield* round(true)).toEqual({ said: ["a", "b"], missing: undefined });
          // The second time neither its head nor the other can be used.
          yield* cut(w, "a");
          w.stand.set("c", far).set("d", far);
          expect(w.stage.names()).toContain("a");
          yield* cut(w, "a");
          expect(yield* round(false)).toEqual({ said: ["n", "b"], missing: 1 });
          expect(yield* missed).toEqual(["a"]);
        }),
      { cast },
    );
  });
});

describe("the rounds after one it was missed in (audit 3a-3c)", () => {
  const L = { id: "L", maxAuto: 4, maxHuman: 0, maxTotal: 4, stallFingerprints: 1 };
  const again = (flow: Flow) => loop(L, seq(flow, check("t")), { repeatOn: ["fail"] });
  const reviewer = (id: string) =>
    step({
      ...customAi(id, `@${id}`),
      station: "council_room",
      workspace: "readonly",
      timeoutMs: 600 * MINUTE,
    } as StepDef);
  const roundOf = (scope: ReadonlyArray<Seg>) =>
    scope.flatMap((seg) => (seg.kind === "loop" ? [seg.iteration] : []))[0];
  const seen = (w: World, name: string) => {
    const { ports, checks, missing } = w.stage.asked.get(name)!.input;
    const said = (all: ReadonlyArray<{ nodeId: string; scope: ReadonlyArray<Seg> }>) =>
      all.map(({ nodeId, scope }) => `${nodeId}@${roundOf(scope)}`);
    return { ports: said(ports), checks: said(checks), missing: said(missing?.parts ?? []) };
  };
  const end = (w: World, ...names: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      for (const name of names) {
        w.stage.end(name);
        yield* settle;
      }
    });
  const fail = (w: World) =>
    Effect.andThen(
      Effect.sync(() => w.stage.end("t", "fail")),
      settle,
    );

  it("is told to the next writer, without what it said before, until it is asked again (G1)", async () => {
    await run(again(seq(ai("w", "@y"), council({ a: ai("a"), b: ai("b") }))), (w) =>
      Effect.gen(function* () {
        const fiber = yield* w.drive();
        yield* end(w, "w", "a", "b");
        yield* fail(w);
        w.stand.set("c", far);
        yield* end(w, "w", "b");
        yield* fail(w);
        const third = { ports: ["w@2", "b@2"], checks: ["t@2"], missing: ["a@2"] };
        expect(seen(w, "w")).toEqual(third);
        w.stand.delete("c");
        yield* end(w, "w");
        // Beside it, b is told the same whether a began first or not; a itself is told nothing.
        expect(seen(w, "b")).toEqual({ ...third, ports: ["b@2", "w@3"] });
        expect(seen(w, "a").missing).toEqual([]);
        yield* end(w, "a", "b");
        yield* fail(w);
        expect(seen(w, "w")).toEqual({
          ports: ["w@3", "a@3", "b@3"],
          checks: ["t@3"],
          missing: [],
        });
        yield* end(w, "w", "a", "b", "t");
        expect(yield* over(fiber)).toMatchObject({ run: { status: "completed" } });
      }),
    );
  });

  it("takes what was behind it along: old answers go, and a reviewer there is named (G2)", async () => {
    const line = seq(ai("a"), seq(check("ta"), seq(reviewer("dev"), ai("z", "@y"))));
    await run(seq(again(seq(council({ a: line, b: reviewer("b") }), ai("n", "@y"))), gate), (w) =>
      Effect.gen(function* () {
        const fiber = yield* w.drive();
        yield* end(w, "a", "ta", "dev", "z", "b", "n");
        w.stand.set("c", far);
        yield* fail(w);
        yield* end(w, "b");
        // z is no reviewer: its old answer goes, but nobody waited for its word.
        const parts = ["a@2", "dev@2"];
        expect(seen(w, "n")).toEqual({ ports: ["n@1", "b@2"], checks: ["t@1"], missing: parts });
        yield* end(w, "n", "t");
        expect(yield* over(fiber)).toMatchObject({ run: { status: "completed" } });
        const { missing } = yield* opened;
        // It is behind an AI whose quota ran out, and that is whose it names.
        const [a, dev] = missing!.parts;
        expect(missing!.parts).toHaveLength(2);
        expect(dev).toEqual({ ...a, nodeId: "dev" });
      }),
    );
  });

  it("names no reviewer the run went on to all the same (G2)", async () => {
    // Q goes on without a: that dev is not asked is what the check after it said.
    const Q = par({ a: ai("a"), d: ai("d", "@b") }, { id: "Q", join: "any" });
    const line = seq(Q, on(check("ok"), { fail: reviewer("dev") }));
    await run(seq(together({ l: line, r: ai("r", "@y") }), gate), (w) =>
      Effect.gen(function* () {
        const fiber = yield* w.drive();
        yield* cut(w, "a");
        yield* end(w, "d", "ok", "r");
        yield* over(fiber);
        expect((yield* opened).missing?.parts.map(({ nodeId }) => nodeId)).toEqual(["a"]);
      }),
    );
  });

  it("is told in a drive of one move at a time as in any (Codex B1)", async () => {
    for (const moves of ["head", "all"] as const)
      await run(
        seq(together({ a: ai("a"), b: ai("b") }, { join: "any" }), seq(ai("y"), gate)),
        (w) =>
          Effect.gen(function* () {
            w.stand.set("c", far);
            w.past.set("c", far);
            yield* w.drive(moves);
            yield* end(w, "b");
            expect(seen(w, "y").missing).toEqual(["a@undefined"]);
            yield* end(w, "y");
            expect((yield* opened).missing?.parts.map(({ nodeId }) => nodeId)).toEqual(["a"]);
          }),
      );
  });

  it("is told of each, however many (Codex B2)", async () => {
    const many = Object.fromEntries(
      Array.from({ length: 101 }, (_, i) => [`a${i}`, ai(`a${i}`, "@a")]),
    );
    await run(seq(together({ ...many, b: ai("b") }, { join: "any" }), seq(ai("y"), gate)), (w) =>
      Effect.gen(function* () {
        w.stand.set("c", far);
        yield* w.drive();
        yield* end(w, "b");
        const { missing } = w.stage.asked.get("y")!.input;
        expect([missing?.parts.length, missing?.more]).toEqual([100, 1]);
        yield* end(w, "y");
        expect((yield* opened).missing).toEqual(missing);
      }),
    );
  }, 20_000);
});

describe("a shadow that cannot start", () => {
  it("is passed over once, and stops nothing", async () => {
    const flow = seq(together({ b: ai("b"), s: shadow(ai("s", "@a")) }), gate);
    for (const onMissing of ["proceed", "suspend"])
      await run(
        flow,
        (w) =>
          Effect.gen(function* () {
            w.stand.set("c", far);
            const fiber = yield* w.drive();
            expect(yield* missed).toEqual(["s"]);
            w.stage.end("b");
            expect(yield* over(fiber)).toMatchObject({ run: { status: "completed" } });
            expect(yield* missed).toEqual(["s"]);
            // It is no review anybody counts on.
            expect(yield* opened).not.toHaveProperty("missing");
          }),
        { quota: { onMissing } },
      );
  });
});

describe("what a Gate is told is missing", () => {
  it("is nothing when nothing is", async () => {
    await run(seq(council({ a: ai("a"), b: ai("b") }), gate), (w) =>
      Effect.gen(function* () {
        const fiber = yield* w.drive();
        w.stage.end("a");
        w.stage.end("b");
        yield* over(fiber);
        expect(yield* opened).not.toHaveProperty("missing");
        expect(yield* of("run.held")).toEqual([]);
      }),
    );
  });

  it("is a branch the join went on without, cut or never begun", async () => {
    for (const [join, more] of [
      ["any", {}],
      ["quorum", { quorum: 1 }],
    ] as const)
      for (const begun of [true, false])
        await run(seq(together({ a: ai("a"), b: ai("b") }, { join, ...more }), gate), (w) =>
          Effect.gen(function* () {
            if (!begun) w.stand.set("c", far);
            const fiber = yield* w.drive();
            if (begun) yield* cut(w, "a", 40 * MINUTE);
            w.stage.end("b");
            expect(yield* over(fiber)).toMatchObject({ run: { status: "completed" } });
            const resumeAt = begun ? 40 * MINUTE : 1e12;
            expect((yield* opened).missing).toEqual({
              parts: [{ ...CUT, nodeId: "a", scope: at("a"), resumeAt }],
            });
            // The desk shows what is on record.
            expect(w.stage.shown).toEqual([(yield* opened).missing]);
            expect(yield* missed).toEqual([]);
          }),
        );
  });

  it("is one never begun too, when the process went before its join was written", async () => {
    // The account is still out, or back since: it was out when the join was settled.
    for (const isBack of [false, true])
      await run(seq(together({ a: ai("a"), b: ai("b") }, { join: "any" }), gate), (w) =>
        Effect.gen(function* () {
          w.stand.set("c", far);
          w.past.set("c", far);
          const first = yield* w.drive();
          first.interruptUnsafe();
          yield* settle;
          expect(yield* holds).toEqual([]);
          yield* endAlone("b");
          if (isBack) w.stand.delete("c");
          expect(yield* over(yield* w.drive())).toMatchObject({ run: { status: "completed" } });
          expect((yield* opened).missing?.parts).toEqual([
            { ...CUT, nodeId: "a", scope: at("a"), resumeAt: 1e12 },
          ]);
          expect(w.stage.called).toEqual(["b"]);
        }),
      );
    // One that only had no time to start is not missing for want of a quota.
    await run(
      seq(together({ a: ai("a"), b: ai("b") }, { join: "any", maxConcurrent: 1 }), gate),
      (w) =>
        Effect.gen(function* () {
          const first = yield* w.drive();
          expect(w.stage.names()).toEqual(["a"]);
          first.interruptUnsafe();
          yield* settle;
          yield* endAlone("a");
          w.stand.set("g", far);
          w.past.set("g", "go");
          yield* over(yield* w.drive());
          expect(yield* opened).not.toHaveProperty("missing");
        }),
    );
  });

  it("is none that waited for a slot alone, nor one that answered after all", async () => {
    const flow = seq(
      par({ a: ai("a"), b: ai("b"), y: ai("y") }, { id: "P", join: "any", maxConcurrent: 2 }),
      gate,
    );
    await run(flow, (w) =>
      Effect.gen(function* () {
        const fiber = yield* w.drive();
        w.stage.end("b");
        yield* over(fiber);
        expect(yield* opened).not.toHaveProperty("missing");
      }),
    );
    await run(seq(ai("a"), gate), (w) =>
      Effect.gen(function* () {
        const fiber = yield* w.drive();
        yield* cut(w, "a", 2 * MINUTE);
        yield* later(2 * MINUTE);
        w.stage.end("a");
        yield* over(fiber);
        expect(yield* opened).not.toHaveProperty("missing");
      }),
    );
  });

  it("is told of another par's wait no less for it", async () => {
    // y waits on in the other branch while the join inside a is decided without c's AI.
    const inner = par({ a: ai("a"), b: ai("b") }, { id: "Q", join: "any" });
    await run(seq(together({ in: inner, y: ai("y") }), gate), (w) =>
      Effect.gen(function* () {
        w.stand.set("c", far).set("y", { why: "quota_exhausted", resumeAt: 5 * MINUTE });
        const fiber = yield* w.drive();
        w.stage.end("b");
        yield* settle;
        expect((yield* holds).at(-1)).toMatch(/^waiting .*y/);
        w.stand.delete("y");
        yield* later(5 * MINUTE);
        w.stage.end("y");
        yield* over(fiber);
        const { missing } = yield* opened;
        expect(missing?.parts.map(({ nodeId }) => nodeId)).toEqual(["a"]);
      }),
    );
  });

  it("is told to a Gate whatever branch it is in, and to no AI beside it", async () => {
    // One branch at a time: a Gate may be in one.
    const flow = par({ l: council({ a: ai("a"), b: ai("b") }), r: seq(ai("n", "@y"), gate) }, {
      id: "O",
      join: "all",
      maxConcurrent: 1,
    } as never);
    await run(flow, (w) =>
      Effect.gen(function* () {
        w.stand.set("c", far);
        yield* w.drive();
        w.stage.end("b");
        yield* settle;
        expect(yield* missed).toEqual(["a"]);
        expect(w.stage.asked.get("n")!.input).not.toHaveProperty("missing");
        w.stage.end("n");
        yield* settle;
        expect((yield* opened).missing?.parts.map(({ nodeId }) => nodeId)).toEqual(["a"]);
      }),
    );
  });

  it("is what nobody is told of a run without the settings", async () => {
    await run(
      seq(together({ a: ai("a"), b: ai("b") }, { join: "any" }), gate),
      (w) =>
        Effect.gen(function* () {
          const fiber = yield* w.drive();
          yield* cut(w, "a");
          w.stage.end("b");
          yield* over(fiber);
          expect(yield* opened).not.toHaveProperty("missing");
          expect(yield* of("run.held")).toEqual([]);
        }),
      { quota: false },
    );
  });
});

describe("why a run failed", () => {
  const causeOf = (log: ReadonlyArray<DurableEvent>) => {
    const end = log.at(-1)!;
    return end.type === "run.failed" ? end.data.cause : undefined;
  };
  it("says what the factory itself found, and nothing of a part's own words", async () => {
    await run(seq(ai("b"), on(check("t"), { pass: ai("a") })), (w) =>
      Effect.gen(function* () {
        const fiber = yield* w.drive();
        w.stage.tell("b", { t: "defect" });
        yield* Effect.exit(over(fiber));
        expect(causeOf(yield* logOf())).toEqual({ nodeId: "b", scope: [], why: "defect" });
      }),
    );
    // What a part has for the log, on one line; never its reason.
    await run(ai("b"), (w) =>
      Effect.gen(function* () {
        const fiber = yield* w.drive();
        w.stage.tell("b", { t: "defect", detail: "two\nlines" });
        yield* Effect.exit(over(fiber));
        expect(causeOf(yield* logOf())).toMatchObject({ detail: "two\uFFFDlines" });
      }),
    );
    await run(ai("b"), (w) =>
      Effect.gen(function* () {
        const fiber = yield* w.drive();
        w.stage.tell("b", { t: "end", port: "done" });
        yield* Effect.exit(over(fiber));
        expect(causeOf(yield* logOf())).toMatchObject({ detail: "AI 'b' submitted nothing" });
      }),
    );
  });
});
