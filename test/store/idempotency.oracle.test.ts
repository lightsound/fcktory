import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import { Data, Effect, Result } from "effect";
import { withStore } from "../support/harness.ts";

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

interface Call {
  readonly key: "k1" | "k2";
  readonly request: "A" | "B";
  readonly outcome: "ok" | "fail";
}

const CALLS: ReadonlyArray<Call> = (["k1", "k2"] as const).flatMap((key) =>
  (["A", "B"] as const).flatMap((request) =>
    (["ok", "fail"] as const).map((outcome) => ({ key, request, outcome })),
  ),
);

const histories: ReadonlyArray<ReadonlyArray<Call>> = [
  ...CALLS.map((call) => [call]),
  ...CALLS.flatMap((a) => CALLS.filter((b) => b.key === "k1").map((b) => [a, b])),
  [CALLS[0]!, CALLS[0]!, CALLS[2]!, CALLS[4]!, CALLS[0]!],
];

class Boom extends Data.TaggedError("Boom")<{}> {}

const model = (calls: ReadonlyArray<Call>) => {
  const stored = new Map<string, { request: string; response: unknown }>();
  let runs = 0;
  const results = calls.map((call) => {
    const hit = stored.get(call.key);
    if (hit !== undefined) {
      return hit.request === call.request
        ? { ok: hit.response }
        : { error: "IdempotencyConflict", key: call.key };
    }
    runs += 1;
    if (call.outcome === "fail") return { error: "Boom" };
    const response = { request: call.request, run: runs, nested: [{ deep: true }] };
    stored.set(call.key, { request: call.request, response });
    return { ok: response };
  });
  return { results, runs };
};

oracleProperty({
  id: "idempotent-post",
  law: {
    statement:
      "For each Idempotency-Key, the first request whose effect succeeds stores its response; a retry with an equal request returns that stored response without running the effect again, a different request under the same key fails IdempotencyConflict naming the key, and a failed effect stores nothing, so the next request under that key runs.",
    authority: "M1 Phase 2 brief §1-5 (Idempotency-Key, 409 Conflict)",
    limits: "Two keys, two request bodies, JSON-serialisable responses.",
  },
  histories: { enumerated: histories, states: ["conflict"] },
  label: (calls) => calls.map((c) => `${c.key}:${c.request}:${c.outcome}`).join(" "),
  reached: (calls) =>
    model(calls).results.some((r) => (r as { error?: string }).error === "IdempotencyConflict")
      ? ["conflict"]
      : [],
  model,
  driver: async (calls, observe) => {
    try {
      const { idempotent } = await import("../../src/store/idempotency.ts");
      observe(
        "calls",
        await withStore(
          Effect.gen(function* () {
            let runs = 0;
            const results: Array<unknown> = [];
            for (const call of calls) {
              const effect = Effect.suspend(() => {
                runs += 1;
                return call.outcome === "fail"
                  ? Effect.fail(new Boom())
                  : Effect.succeed({ request: call.request, run: runs, nested: [{ deep: true }] });
              });
              const result = yield* Effect.result(
                idempotent(call.key, { body: call.request }, effect),
              );
              results.push(
                Result.isSuccess(result)
                  ? { ok: result.success }
                  : {
                      error: (result.failure as { _tag: string })._tag,
                      key: (result.failure as { key?: string }).key,
                    },
              );
            }
            return JSON.parse(JSON.stringify({ results, runs }));
          }),
        ),
      );
    } catch (error) {
      observe("calls", { error: String(error) });
    }
  },
  check: (_calls, trace, expected) =>
    differs(
      "calls",
      "idempotency",
      valueAt(trace, "calls"),
      JSON.parse(JSON.stringify(expected)),
    ) ?? pass,
  owns: ["src/store/idempotency.ts"],
});
