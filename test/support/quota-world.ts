import { Clock, Context, Effect } from "effect";
import { TestClock } from "effect/testing";
import type { DurableEvent } from "../../src/schema/types.ts";
import type { Standing } from "../../src/quota/choose.ts";
import { QuotaLedger } from "../../src/quota/ledger.ts";
import { compileGraph, par, step } from "../../src/ir/dsl.ts";
import type { Cast, Flow, RoleBinding, StepDef } from "../../src/ir/types.ts";
import { ReadSql } from "../../src/store/sql.ts";
import { startFor } from "./created.ts";
import { withStore } from "./harness.ts";
import { customAi, customTool, STRICT_OBJ as S } from "./sim-plans.ts";
import { ended, logOf, makeStage, settle } from "./stage.ts";

/* A driven run that recorded quota settings, over a ledger the test writes and its clock. */

export const MINUTE = 60_000;
const QUOTA = { switchAfterMs: 15 * MINUTE, waitUpToMs: 60 * MINUTE, onMissing: "proceed" };
export const bind = (vendor: string, cli: string, accountId: string, fallback?: RoleBinding) =>
  ({
    vendor,
    cli,
    accountId,
    model: `m-${accountId}`,
    authProfile: "subscription",
    ...(fallback === undefined ? {} : { fallback }),
  }) as RoleBinding;
export const G = bind("openai", "codex", "g");
const CAST: Cast = {
  "@two": bind("anthropic", "claude", "c", G),
  "@one": bind("anthropic", "claude", "c"),
  "@other": G,
  "@agy": bind("google", "agy", "y"),
  "@agy_two": bind("google", "agy", "y", G),
};
export const ai = (id: string, role = "@one") =>
  step({
    ...customAi(id, role as "@one"),
    workspace: "readonly",
    portJsonSchemas: { done: S },
    timeoutMs: 600 * MINUTE,
  } as StepDef);
export const check = (id: string) => step(customTool(id, id));
export const together = (branches: Record<string, Flow>, more: object = {}) =>
  par(branches, { id: "P", join: "all", ...more } as Parameters<typeof par>[1]);

type Stage = Effect.Success<ReturnType<typeof makeStage>>;
export interface World {
  readonly stage: Stage;
  /** What the ledger says of an account; "go", unless said. */
  readonly stand: Map<string, Standing>;
  /** What it said of one before, where that was not what it says now. */
  readonly past: Map<string, Standing>;
  /** Drives it until told, waits or ends. */
  readonly drive: (moves?: "all" | "head") => ReturnType<Stage["drive"]>;
  /** What the ledger does each time it is asked where an account stands. */
  asking: Effect.Effect<void>;
  /** What it does each time it is asked to let one start. */
  admitting: Effect.Effect<void>;
  /** What the ledger was asked to admit. */
  readonly admits: Array<string>;
}

export const world = <A>(
  flow: Flow,
  use: (w: World) => Effect.Effect<A, unknown, any>,
  options: { quota?: object | false; cast?: Cast } & Parameters<typeof makeStage>[0] = {},
) =>
  withStore(
    Effect.gen(function* () {
      const { quota = {}, cast = CAST, ...more } = options;
      const graph = yield* Effect.orDie(compileGraph(flow));
      const settings = quota === false ? {} : { quota: { ...QUOTA, ...quota } as never };
      yield* startFor(graph, { cast, ...settings });
      const stage = yield* makeStage(more);
      const stand = new Map<string, Standing>();
      const past = new Map<string, Standing>();
      const admits: Array<string> = [];
      const w: World = {
        stage,
        stand,
        past,
        admits,
        asking: Effect.void,
        admitting: Effect.void,
        drive: (moves) =>
          stage.drive(
            moves,
            Context.make(QuotaLedger, {
              admit: (binding) =>
                Effect.suspend(() => {
                  admits.push(binding.accountId);
                  return Effect.as(w.admitting, "go" as const);
                }),
              observe: () => Effect.void,
              standing: (binding, then) =>
                Effect.map(
                  Effect.suspend(() => w.asking),
                  () =>
                    (then === undefined ? undefined : past.get(binding.accountId)) ??
                    stand.get(binding.accountId) ??
                    "go",
                ),
            }) as Context.Context<never>,
          ),
      };
      return yield* use(w) as Effect.Effect<A, unknown>;
    }),
  );

export const later = (ms: number) => Effect.andThen(TestClock.adjust(ms), settle);
/** The AI is cut, back `inMs` from now if said. */
export const cut = (w: World, name: string, inMs?: number, failure = "quota_exhausted" as const) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    w.stage.tell(
      name,
      ...(inMs === undefined
        ? []
        : [{ t: "quota" as const, seen: { status: "rejected" as const, resetsAt: now + inMs } }]),
      { t: "fail", failure },
    );
    yield* settle;
  });
export const of = <T extends DurableEvent["type"]>(type: T) =>
  Effect.map(logOf(), (log) =>
    log.filter((e): e is Extract<DurableEvent, { type: T }> => e.type === type),
  );
export const holds = Effect.map(of("run.held"), (all) =>
  all.map(({ data }) => [data.mode, ...data.parts.map(({ nodeId }) => nodeId)].join(" ")),
);
export const bindings = Effect.map(of("node.started"), (all) =>
  all.map(({ nodeId, data }) => `${nodeId} ${data.binding?.index}`),
);
/** What a drive gave back, or "stuck" while it goes on. */
export const over = (fiber: Effect.Success<ReturnType<World["drive"]>>) =>
  Effect.flatMap(ended(fiber), (out) =>
    Effect.gen(function* () {
      return out === "stuck" ? out : yield* out;
    }),
  );
export const leases = Effect.gen(function* () {
  const sql = yield* ReadSql;
  return (yield* sql`SELECT 1 FROM drive_leases WHERE expires_at > 0`).length;
});
export const far = { why: "quota_exhausted", resumeAt: 1e12 } as const;
export const none = { why: "quota_exhausted" } as const;
