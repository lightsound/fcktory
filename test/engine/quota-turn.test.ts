import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { seq, shadow } from "../../src/ir/dsl.ts";
import type { Cast } from "../../src/ir/types.ts";
import { append } from "../../src/store/events.ts";
import {
  ai,
  bind,
  bindings,
  check,
  cut,
  far,
  G,
  holds,
  later,
  leases,
  MINUTE,
  none,
  of,
  over,
  together,
  world,
  type World,
} from "../support/quota-world.ts";
import { logOf, settle } from "../support/stage.ts";

/*
 * The driver picks a candidate for each AI, waits, or suspends the run
 * (docs/design/m4-quota-switch.md §2, §5; m4-3a3-drive.md §3). The clock is the test's.
 */

describe("which AI a part starts on", () => {
  it("is the next one while the head is cut, on record and in what it is asked", async () => {
    await world(ai("x", "@two"), (w) =>
      Effect.gen(function* () {
        w.stand.set("c", far);
        const fiber = yield* w.drive();
        expect(w.stage.asked.get("x")!.binding).toEqual(G);
        const [started] = yield* of("node.started");
        expect(started!.data.binding).toEqual({
          index: 1,
          vendor: "openai",
          model: "m-g",
          switched: {
            from: { index: 0, vendor: "anthropic", model: "m-c" },
            why: "quota_exhausted",
            resumeAt: 1e12,
          },
        });
        expect((yield* of("actor.spawned"))[0]!.data.harness).toBe("codex");
        expect(w.admits).toEqual(["g"]);
        w.stage.end("x");
        expect(yield* over(fiber)).toMatchObject({ run: { status: "completed" } });
      }),
    );
  });

  it("is the head, and says so, while it can be used", async () => {
    await world(ai("x", "@two"), (w) =>
      Effect.gen(function* () {
        yield* w.drive();
        expect((yield* of("node.started"))[0]!.data.binding).toEqual({
          index: 0,
          vendor: "anthropic",
          model: "m-c",
        });
      }),
    );
  });

  it("is nobody's choice in a run that recorded no settings", async () => {
    await world(
      ai("x", "@two"),
      (w) =>
        Effect.gen(function* () {
          w.stand.set("c", far);
          yield* w.drive();
          expect((yield* of("node.started"))[0]!.data).not.toHaveProperty("binding");
          expect(w.stage.asked.get("x")!.binding.accountId).toBe("c");
        }),
      { quota: false },
    );
  });

  it("runs on the lane of the one it is on, while under way too", async () => {
    const flow = together({ a: ai("a", "@two"), b: ai("b", "@other") });
    await world(
      flow,
      (w) =>
        Effect.gen(function* () {
          w.stand.set("c", far);
          yield* w.drive();
          expect(w.stage.names()).toEqual(["a"]);
          w.stage.end("a");
          yield* settle;
          expect(w.stage.names()).toEqual(["b"]);
        }),
      { lane: ({ cli }) => (cli === "codex" ? "codex" : undefined) },
    );
  });

  it("is chosen again after each start: two branches never take one fallback", async () => {
    const cast: Cast = {
      "@a": bind("anthropic", "claude", "c", G),
      "@b": bind("google", "agy", "y", G),
    };
    const flow = together({ a: ai("a", "@a"), b: ai("b", "@b") }, { join: "allSettled" });
    await world(
      flow,
      (w) =>
        Effect.gen(function* () {
          w.stand.set("c", far).set("y", far);
          yield* w.drive();
          expect(w.stage.names()).toEqual(["a"]);
          expect(yield* holds).toEqual([]);
          w.stage.end("a");
          yield* settle;
          // The other goes missing instead: it ran on nothing.
          expect(yield* bindings).toEqual(["a 1", "b undefined"]);
          expect(w.stage.called).toEqual(["a"]);
        }),
      { cast },
    );
  });

  it("goes by who else is about to start, though it has no slot or is not the head", async () => {
    // c waits for a slot; its own binding is no fallback for a.
    const cast: Cast = {
      "@a": bind("anthropic", "claude", "c", G),
      "@o": bind("google", "agy", "y"),
    };
    const flow = together(
      { a: ai("a", "@a"), b: ai("b", "@o"), c: ai("c", "@other") },
      { join: "allSettled", maxConcurrent: 2 },
    );
    for (const moves of ["all", "head"] as const)
      await world(
        flow,
        (w) =>
          Effect.gen(function* () {
            w.stand.set("c", { why: "quota_exhausted", resumeAt: 30 * MINUTE });
            yield* w.drive(moves);
            expect(w.stage.called).not.toContain("a");
          }),
        { cast: { ...cast, "@other": G } },
      );
  });

  it("is asked of every account, though only the head may start", async () => {
    const flow = together({ a: ai("a", "@two"), b: ai("b", "@agy") });
    await world(flow, (w) =>
      Effect.gen(function* () {
        yield* w.drive("head");
        expect(w.stage.names()).toEqual(["a"]);
      }),
    );
  });

  it("starts when the reset comes, not at the next look at the log", async () => {
    await world(ai("x"), (w) =>
      Effect.gen(function* () {
        yield* w.drive();
        yield* cut(w, "x", 2 * MINUTE + 300);
        yield* later(2 * MINUTE + 300);
        expect(w.stage.names()).toEqual(["x"]);
      }),
    );
  });

  it("is seen anew after each start", async () => {
    const flow = together({ a: ai("a", "@two"), b: ai("b", "@two") });
    await world(flow, (w) =>
      Effect.gen(function* () {
        // The account is gone as soon as the first one is on it.
        w.asking = Effect.sync(() => {
          if (w.admits.length > 0) w.stand.set("c", far);
        });
        yield* w.drive();
        expect(yield* bindings).toEqual(["a 0", "b 1"]);
      }),
    );
  });

  it("is seen anew when the ledger took its time to let one start", async () => {
    const slow = (w: World, ms: number) => {
      w.admitting = Effect.suspend(() =>
        w.admits.at(-1) === "g" ? Effect.sleep(ms) : Effect.void,
      );
    };
    // By then the head is near enough to be waited for.
    await world(ai("x", "@two"), (w) =>
      Effect.gen(function* () {
        w.stand.set("c", { why: "quota_exhausted", resumeAt: 20 * MINUTE });
        slow(w, 10 * MINUTE);
        yield* w.drive();
        yield* later(10 * MINUTE);
        expect(w.stage.names()).toEqual([]);
        expect(yield* holds).toEqual(["waiting x"]);
      }),
    );
    // By then the head is back: it is let go itself, not in the place of the other.
    await world(ai("x", "@two"), (w) =>
      Effect.gen(function* () {
        yield* w.drive();
        slow(w, 25 * MINUTE);
        yield* cut(w, "x", 20 * MINUTE);
        yield* later(25 * MINUTE);
        expect(yield* bindings).toEqual(["x 0", "x 0"]);
        expect(w.admits).toEqual(["c", "g", "c"]);
      }),
    );
  });

  it("keeps the AI of one that is to be tried again, though only the head may start", async () => {
    const cast: Cast = { "@a": bind("anthropic", "claude", "c", G), "@b": G };
    const flow = together({ a: ai("a", "@a"), b: ai("b", "@b") }, { join: "allSettled" });
    await world(
      flow,
      (w) =>
        Effect.gen(function* () {
          w.stand.set("c", far);
          const first = yield* w.drive();
          yield* cut(w, "b", 2 * MINUTE);
          first.interruptUnsafe();
          yield* later(3 * MINUTE);
          yield* w.drive("head");
          // The first cannot start, so the head is the next: on its own AI, which a is not given.
          expect(yield* bindings).toEqual(["b 0", "b 0"]);
          expect(w.stage.called).not.toContain("a");
        }),
      { cast, quota: { onMissing: "suspend" } },
    );
  });

  it("is seen anew once another AI is cut", async () => {
    const flow = together({ a: ai("a"), b: ai("b") }, { maxConcurrent: 1 });
    await world(flow, (w) =>
      Effect.gen(function* () {
        yield* w.drive();
        yield* cut(w, "a", 10 * MINUTE);
        expect(w.stage.names()).toEqual([]);
        yield* later(10 * MINUTE);
        expect(w.stage.names()).toEqual(["a"]);
      }),
    );
  });
});

describe("a start while the log moves on", () => {
  /** What an AI under way reports of its account while the ledger lets another start. */
  const report = (w: World, status: "allowed" | "rejected") =>
    Effect.gen(function* () {
      const resetsAt = status === "rejected" ? { resetsAt: 1e12 } : {};
      w.stage.tell("a", { t: "quota", seen: { status, ...resetsAt } });
      yield* settle;
    });

  it("is none on an account that was cut meanwhile", async () => {
    await world(together({ a: ai("a"), b: ai("b") }), (w) =>
      Effect.gen(function* () {
        w.admitting = Effect.gen(function* () {
          if (w.admits.length !== 2) return;
          w.stand.set("c", far);
          yield* report(w, "rejected");
        });
        yield* w.drive();
        for (let i = 0; i < 3; i += 1) yield* later(1000);
        expect(yield* of("quota.observed")).toHaveLength(1);
        expect(w.stage.called).toEqual(["a"]);
        expect(yield* bindings).toEqual(["a 0"]);
      }),
    );
  });

  it("is none either when it was cut while the ledger was asked again", async () => {
    await world(together({ a: ai("a"), b: ai("b") }), (w) =>
      Effect.gen(function* () {
        let again = false;
        w.admitting = Effect.gen(function* () {
          if (w.admits.length !== 2) return;
          again = true;
          yield* report(w, "allowed");
        });
        // The answer is the one from before the report; the next one knows of it.
        let late = false;
        w.asking = Effect.gen(function* () {
          if (late) w.stand.set("c", far);
          if (!again) return;
          again = false;
          yield* report(w, "rejected");
          late = true;
        });
        yield* w.drive();
        for (let i = 0; i < 3; i += 1) yield* later(1000);
        expect(yield* of("quota.observed")).toHaveLength(2);
        expect(w.stage.called).toEqual(["a"]);
      }),
    );
  });

  it("goes ahead though the AI beside it reports without end", async () => {
    await world(together({ a: ai("a"), b: ai("b") }), (w) =>
      Effect.gen(function* () {
        const more = Effect.suspend(() =>
          w.stage.called.includes("a") && w.stage.names().length < 2
            ? report(w, "allowed")
            : Effect.void,
        );
        w.asking = more;
        w.admitting = more;
        yield* w.drive();
        for (let i = 0; i < 3; i += 1) yield* later(1000);
        expect(w.stage.names()).toEqual(["a", "b"]);
        expect(yield* of("quota.observed")).not.toHaveLength(0);
        // One look more, and no second: it was let go once.
        expect(w.admits).toEqual(["c", "c"]);
      }),
    );
  });
});

describe("a wait", () => {
  it("is said but once, with the join, of a branch that is not needed any more", async () => {
    const flow = together({ a: ai("a"), b: ai("b", "@other") }, { join: "any" });
    await world(flow, (w) =>
      Effect.gen(function* () {
        w.stand.set("c", { why: "quota_exhausted", resumeAt: 10 * MINUTE });
        w.asking = Effect.suspend(() => {
          if (!w.stage.names().includes("b")) return Effect.void;
          w.stage.end("b");
          return settle;
        });
        expect(yield* over(yield* w.drive())).toMatchObject({ run: { status: "completed" } });
        // Not as a wait: for whoever comes after, who is to know that a gave no answer (§5).
        expect(yield* holds).toEqual(["waiting a"]);
        const types = (yield* logOf()).map(({ type }) => type);
        expect(types[types.indexOf("run.held") + 1]).toBe("join.resolved");
      }),
    );
  });

  it("is on record once, and ends with the same AI at the reset", async () => {
    await world(ai("x", "@two"), (w) =>
      Effect.gen(function* () {
        yield* w.drive();
        yield* cut(w, "x", 10 * MINUTE);
        expect((yield* of("run.held")).map(({ data }) => data)).toEqual([
          {
            mode: "waiting",
            parts: [
              {
                nodeId: "x",
                scope: [],
                why: "quota_exhausted",
                vendor: "anthropic",
                model: "m-c",
                resumeAt: 10 * MINUTE,
              },
            ],
          },
        ]);
        yield* later(10 * MINUTE - 1);
        expect(w.stage.names()).toEqual([]);
        yield* later(1);
        expect(w.stage.names()).toEqual(["x"]);
        expect(yield* bindings).toEqual(["x 0", "x 0"]);
        expect(yield* holds).toEqual(["waiting x"]);
      }),
    );
  });

  it("is not told of when a minute or less, nor told anew for a minute's change", async () => {
    await world(ai("x"), (w) =>
      Effect.gen(function* () {
        const until = (resumeAt: number) =>
          Effect.andThen(
            Effect.sync(() => w.stand.set("c", { why: "quota_exhausted", resumeAt })),
            later(1000),
          );
        w.stand.set("c", { why: "quota_exhausted", resumeAt: MINUTE });
        yield* w.drive();
        expect(yield* holds).toEqual([]);
        yield* until(MINUTE + 1);
        yield* until(2 * MINUTE + 1);
        yield* until(MINUTE / 2);
        expect((yield* of("run.held")).map(({ data }) => data.parts[0]?.resumeAt)).toEqual([
          MINUTE + 1,
        ]);
      }),
    );
    await world(ai("x"), (w) =>
      Effect.gen(function* () {
        w.stand.set("c", { why: "quota_exhausted", resumeAt: 5 * MINUTE });
        yield* w.drive();
        w.stand.set("c", { why: "quota_exhausted", resumeAt: 6 * MINUTE + 1 });
        yield* later(1000);
        expect(yield* holds).toEqual(["waiting x", "waiting x"]);
      }),
    );
  });

  it("put off again and again ends all the same: at the fallback, else suspended", async () => {
    for (const role of ["@two", "@one"])
      await world(
        ai("x", role),
        (w) =>
          Effect.gen(function* () {
            const putOff = (at: number) =>
              w.stand.set("c", { why: "quota_exhausted", resumeAt: at + 2 * MINUTE });
            putOff(0);
            const fiber = yield* w.drive();
            for (let at = MINUTE; at <= 6 * MINUTE; at += MINUTE) {
              putOff(at);
              yield* later(MINUTE);
              if (at < 3 * MINUTE) expect(w.stage.names()).toEqual([]);
            }
            if (role === "@two") expect(yield* bindings).toEqual(["x 1"]);
            else {
              expect(yield* over(fiber)).toMatchObject({ run: { held: { mode: "suspended" } } });
            }
          }),
        { quota: { switchAfterMs: 4 * MINUTE, waitUpToMs: 6 * MINUTE } },
      );
  });

  it("for a slot, or for the AIs beside it, is none of a quota", async () => {
    const flow = together({ a: ai("a", "@two"), b: ai("b", "@two") }, { maxConcurrent: 1 });
    await world(flow, (w) =>
      Effect.gen(function* () {
        yield* w.drive();
        yield* later(30 * MINUTE);
        expect(w.stage.names()).toEqual(["a"]);
        expect(yield* holds).toEqual([]);
        // Its wait is counted from now, not from when it first wanted to start.
        const now = 30 * MINUTE;
        w.stand.set("c", { why: "quota_exhausted", resumeAt: now + 10 * MINUTE });
        w.stage.end("a");
        yield* settle;
        expect(w.stage.names()).toEqual([]);
        yield* later(10 * MINUTE);
        w.stand.delete("c");
        yield* later(1000);
        expect(yield* bindings).toEqual(["a 0", "b 0"]);
      }),
    );
  });

  it("of many is told as it is, down to none", async () => {
    const ids = Array.from({ length: 102 }, (_, i) => `n${String(i).padStart(3, "0")}`);
    const cast: Cast = {
      "@one": bind("anthropic", "claude", "c"),
      "@last": bind("openai", "codex", "z"),
    };
    const flow = together(
      Object.fromEntries(
        ids.map((id, i) => [id, seq(ai(id, i < 101 ? "@one" : "@last"), check(`t${id}`))]),
      ),
    );
    await world(
      flow,
      (w) =>
        Effect.gen(function* () {
          const soon = { why: "quota_exhausted", resumeAt: 10 * MINUTE } as const;
          w.stand.set("c", soon).set("z", soon);
          yield* w.drive();
          const told = Effect.map(of("run.held"), (all) =>
            all.map(({ data }) => [data.mode, data.parts.length, data.more]),
          );
          expect(yield* told).toEqual([["waiting", 100, 2]]);
          w.stand.delete("z");
          yield* later(1000);
          expect(w.stage.names()).toEqual([ids[101]]);
          expect(yield* told).toEqual([
            ["waiting", 100, 2],
            ["waiting", 100, 1],
          ]);
          w.stand.delete("c");
          yield* later(1000);
          // So many take more turns of the event loop than one settle has, on a busy machine.
          for (let i = 0; i < 40 && w.stage.names().length < 102; i += 1) yield* settle;
          expect(w.stage.names()).toHaveLength(102);
          yield* settle;
          expect((yield* told).at(-1)).toEqual(["waiting", 0, undefined]);
        }),
      { cast },
    );
  });
});

describe("a suspension", () => {
  it("gives the run back with its lease, and goes on when driven again", async () => {
    await world(ai("x"), (w) =>
      Effect.gen(function* () {
        const first = yield* w.drive();
        yield* cut(w, "x");
        expect(yield* over(first)).toMatchObject({
          run: { status: "running", held: { mode: "suspended" } },
        });
        expect(yield* holds).toEqual(["suspended x"]);
        expect(yield* leases).toBe(0);
        const again = yield* w.drive();
        expect(w.stage.names()).toEqual(["x"]);
        w.stage.end("x");
        expect(yield* over(again)).toMatchObject({ run: { status: "completed" } });
      }),
    );
  });

  it("is not told twice when nothing changed", async () => {
    await world(ai("x"), (w) =>
      Effect.gen(function* () {
        w.stand.set("c", far);
        for (let i = 0; i < 2; i += 1)
          expect(yield* over(yield* w.drive())).toMatchObject({ run: { status: "running" } });
        expect(yield* holds).toEqual(["suspended x"]);
        expect(w.stage.called).toEqual([]);
      }),
    );
  });

  it("comes after all that runs, and names all that were cut, in one record", async () => {
    const flow = together({ a: ai("a"), b: ai("b"), c: check("t"), d: ai("d", "@other") });
    await world(flow, (w) =>
      Effect.gen(function* () {
        const fiber = yield* w.drive();
        yield* cut(w, "a");
        yield* cut(w, "b");
        w.stage.end("d");
        yield* later(1000);
        expect(yield* holds).toEqual([]);
        w.stage.end("t");
        expect(yield* over(fiber)).toMatchObject({ run: { status: "running" } });
        expect(yield* holds).toEqual(["suspended a b"]);
        yield* w.drive();
        expect(w.stage.names()).toEqual(["a", "b"]);
      }),
    );
  });

  it("lets a node cut three times be tried again, once it is resumed", async () => {
    await world(ai("x"), (w) =>
      Effect.gen(function* () {
        const fiber = yield* w.drive();
        for (let i = 0; i < 3; i += 1) {
          yield* cut(w, "x", 2 * MINUTE);
          expect(yield* holds).toHaveLength(i + 1);
          yield* later(2 * MINUTE);
        }
        expect((yield* holds).at(-1)).toBe("suspended x");
        yield* over(fiber);
        yield* w.drive();
        expect(w.stage.names()).toEqual(["x"]);
      }),
    );
  });

  it("keeps a node's own AI from the other branches, before and after", async () => {
    const cast: Cast = { "@y": G, "@x": bind("anthropic", "claude", "c", G) };
    const flow = together({ x: ai("x", "@x"), y: ai("y", "@y") }, { join: "allSettled" });
    await world(
      flow,
      (w) =>
        Effect.gen(function* () {
          w.stand.set("c", far);
          const fiber = yield* w.drive();
          for (let i = 0; i < 3; i += 1) {
            yield* cut(w, "y", 2 * MINUTE);
            yield* later(2 * MINUTE);
          }
          yield* over(fiber);
          expect((yield* holds).at(-1)).toBe("suspended x y");
          yield* w.drive();
          expect(w.stage.names()).toEqual(["y"]);
          expect(w.stage.called).not.toContain("x");
        }),
      { cast, quota: { onMissing: "suspend" } },
    );
  });

  it("is none while the main line can start, though only the head may and is a shadow", async () => {
    const flow = together({ s: shadow(ai("s")), a: ai("a", "@other") });
    await world(flow, (w) =>
      Effect.gen(function* () {
        w.stand.set("c", far);
        yield* w.drive("head");
        expect(yield* holds).toEqual([]);
        expect(w.stage.names()).toEqual(["a"]);
      }),
    );
    // Nor while it waits; and it names all when none can.
    await world(flow, (w) =>
      Effect.gen(function* () {
        w.stand.set("c", far).set("g", { why: "quota_exhausted", resumeAt: 10 * MINUTE });
        yield* w.drive("head");
        expect(yield* holds).toEqual(["waiting a"]);
        w.stand.delete("g");
        yield* later(10 * MINUTE);
        expect(w.stage.names()).toEqual(["a"]);
      }),
    );
    await world(together({ a: ai("a"), b: ai("b") }), (w) =>
      Effect.gen(function* () {
        w.stand.set("c", far);
        expect(yield* over(yield* w.drive("head"))).toMatchObject({ run: { status: "running" } });
        expect(yield* holds).toEqual(["suspended a b"]);
      }),
    );
  });

  it("waits for a shadow that runs, not for one that waits", async () => {
    const flow = together({
      a: ai("a"),
      s: shadow(ai("s", "@other")),
      z: shadow(ai("z", "@agy")),
    });
    await world(flow, (w) =>
      Effect.gen(function* () {
        w.stand.set("y", { why: "quota_exhausted", resumeAt: 5 * MINUTE });
        const fiber = yield* w.drive();
        yield* cut(w, "a");
        yield* later(1000);
        expect(w.stage.names()).toEqual(["s"]);
        expect((yield* holds).filter((h) => h.startsWith("suspended"))).toEqual([]);
        w.stage.end("s");
        expect(yield* over(fiber)).toMatchObject({ run: { status: "running" } });
        expect((yield* holds).at(-1)).toBe("suspended a");
        const shadowed = yield* of("node.failed");
        expect(shadowed.map(({ nodeId }) => nodeId)).toEqual(["a"]);
      }),
    );
  });

  it("does not stop for a shadow alone that waits", async () => {
    const watched = together({ a: ai("a", "@other"), s: shadow(ai("s")) });
    const flow = seq(watched, ai("n", "@other"));
    await world(flow, (w) =>
      Effect.gen(function* () {
        w.stand.set("c", { why: "quota_exhausted", resumeAt: 5 * MINUTE });
        const fiber = yield* w.drive();
        w.stage.end("a");
        expect(yield* over(fiber)).toBe("stuck");
        expect(yield* holds).toEqual(["waiting s"]);
        w.stand.delete("c");
        yield* later(1000);
        w.stage.end("s");
        yield* settle;
        w.stage.end("n");
        expect(yield* over(fiber)).toMatchObject({ run: { status: "completed" } });
      }),
    );
  });

  it("is not written over what came in meanwhile", async () => {
    for (const status of ["cancelled", "again"] as const)
      await world(ai("x"), (w) =>
        Effect.gen(function* () {
          const store = yield* Effect.context<any>();
          let asked = 0;
          w.stand.set("c", far);
          w.asking = Effect.suspend(() => {
            asked += 1;
            if (asked > 1) return Effect.void;
            return status === "cancelled"
              ? append("r", [{ type: "run.cancelled", scope: [], data: {} }])
              : append("r", [
                  {
                    type: "run.held",
                    scope: [],
                    data: {
                      mode: "suspended",
                      parts: [
                        {
                          nodeId: "x",
                          scope: [],
                          why: "quota_exhausted",
                          vendor: "anthropic",
                          model: "m-c",
                          resumeAt: 1e12,
                        },
                      ],
                    },
                  },
                ]);
          }).pipe(Effect.orDie, Effect.asVoid, Effect.provide(store)) as Effect.Effect<void>;
          const out = yield* over(yield* w.drive());
          expect(out).toMatchObject({
            run: { status: status === "cancelled" ? "cancelled" : "running" },
          });
          expect(yield* holds).toHaveLength(status === "cancelled" ? 0 : 1);
        }),
      );
  });

  it("leaves nothing to be started twice when the process goes around it", async () => {
    await world(ai("x", "@two"), (w) =>
      Effect.gen(function* () {
        const first = yield* w.drive();
        yield* cut(w, "x", 10 * MINUTE);
        first.interruptUnsafe();
        yield* settle;
        yield* w.drive();
        expect(w.stage.names()).toEqual([]);
        expect(yield* holds).toEqual(["waiting x"]);
        yield* later(10 * MINUTE);
        expect(w.stage.names()).toEqual(["x"]);
        const ids = (yield* of("node.started")).map(({ execId }) => execId);
        expect(new Set(ids).size).toBe(ids.length);
      }),
    );
  });
});

describe("agy, which may not be sent the same again unasked", () => {
  it("is not waited for once it was sent and cut: the run stops at once", async () => {
    await world(ai("x", "@agy"), (w) =>
      Effect.gen(function* () {
        const fiber = yield* w.drive();
        yield* cut(w, "x", 5 * MINUTE);
        expect(yield* over(fiber)).toMatchObject({ run: { status: "running" } });
        const [held, ...more] = yield* of("run.held");
        expect(more).toEqual([]);
        // It says when all the same: whoever resumes it wants to know.
        expect(held!.data).toMatchObject({
          mode: "suspended",
          parts: [{ nodeId: "x", vendor: "google", resumeAt: 5 * MINUTE }],
        });
        yield* later(6 * MINUTE);
        yield* w.drive();
        expect(w.stage.names()).toEqual(["x"]);
      }),
    );
  });

  it("hands over to another at once", async () => {
    await world(ai("x", "@agy_two"), (w) =>
      Effect.gen(function* () {
        yield* w.drive();
        yield* cut(w, "x", 5 * MINUTE);
        expect(yield* bindings).toEqual(["x 0", "x 1"]);
      }),
    );
  });

  it("is waited for as any other when the ledger said so before it was sent", async () => {
    await world(ai("x", "@agy_two"), (w) =>
      Effect.gen(function* () {
        w.stand.set("y", { why: "quota_exhausted", resumeAt: 5 * MINUTE });
        yield* w.drive();
        expect(yield* holds).toEqual(["waiting x"]);
        w.stand.delete("y");
        yield* later(1000);
        expect(yield* bindings).toEqual(["x 0"]);
      }),
    );
  });
});

describe("a cut its CLI gave no window for", () => {
  it("is on record without a time, and breaks nothing", async () => {
    await world(ai("x"), (w) =>
      Effect.gen(function* () {
        w.stand.set("other", none);
        yield* w.drive();
        yield* cut(w, "x");
        const [failed] = yield* of("node.failed");
        expect(failed!.data.quota).toEqual({
          vendor: "anthropic",
          accountId: "c",
          model: "m-c",
          why: "quota_exhausted",
        });
        expect(yield* of("run.failed")).toEqual([]);
      }),
    );
  });
});
