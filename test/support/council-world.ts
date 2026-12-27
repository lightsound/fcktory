import { Context, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { QuotaLedger } from "../../src/quota/ledger.ts";
import { policyDigestOf } from "../../src/engine/plan.ts";
import { council } from "../../src/ir/council.ts";
import { compileGraph, step } from "../../src/ir/dsl.ts";
import type { Placed, ReviewV1 } from "../../src/ir/findings.ts";
import type { Cast, Flow, GraphIR, StepDef } from "../../src/ir/types.ts";
import type {
  DurableEvent,
  EventDraft,
  FailureKind,
  RunReplay,
  Seg,
} from "../../src/schema/types.ts";
import { append } from "../../src/store/events.ts";
import { created, instructionsFor } from "./created.ts";
import { ENV } from "./hand-log.ts";
import { withStore } from "./harness.ts";
import { bind } from "./quota-world.ts";
import { customAi, STRICT_OBJ as S } from "./sim-plans.ts";
import { logOf, makeStage, settle } from "./stage.ts";

/* A driven run whose councils say what the test makes them say, with review settings recorded. */

export const CAST: Cast = {
  "@dev": bind("google", "agy", "g"),
  "@a": bind("anthropic", "claude", "c"),
  "@b": bind("openai", "codex", "o"),
  "@c": bind("google", "agy", "g"),
  "@va": bind("anthropic", "claude", "c"),
  "@vb": bind("openai", "codex", "o"),
  "@vc": bind("google", "agy", "g"),
  "@sa": { ...bind("anthropic", "claude", "c"), model: "strong" },
  "@sb": { ...bind("openai", "codex", "o"), model: "strong" },
};
export const REVIEW = { v: 1, reviewers: [{ role: "@a" }], verify: false, stopWhenUnchanged: 2 };
export const aiStep = (id: string, more: object = {}) =>
  step({ ...customAi(id, "@dev"), portJsonSchemas: { done: S }, ...more } as StepDef);
export const two = (id: string) =>
  council({ id, reviewers: { a: { role: "@a" }, b: { role: "@b" } }, timeoutMs: 60_000 });
export const gate = step({
  kind: "gate",
  id: "g",
  label: "g",
  station: "control_tower",
  portJsonSchemas: { approve: S },
});
export const inCouncil = (id: string) => {
  const { branches } = two(id) as Extract<Flow, { readonly _tag: "par" }>;
  return { a: branches.a!, b: branches.b! };
};

export const place = (line: number, over: Partial<Placed> = {}): Placed => ({
  path: "a.ts",
  lines: { from: line, to: line, quote: `line ${line};` },
  category: "correctness",
  ...over,
});
export type Severity = ReviewV1["findings"][number]["severity"];
export const says = (
  places: ReadonlyArray<Placed>,
  severity: Severity = "major",
  clear: ReadonlyArray<Placed> = [],
): ReviewV1 => ({
  findings: places.map((p) => ({ ...p, severity, claim: "it breaks", evidence: "e" })),
  cleared: clear.map((p) => ({ ...p, reason: "r" })),
  prior: [],
});
const TEXT = Array.from({ length: 9 }, (_, i) => `line ${i + 1};`).join("\n");

export type End =
  | readonly [name: string, port?: string, output?: unknown]
  | { readonly fail: string; readonly why?: FailureKind; readonly detail?: string }
  | (() => void)
  /** Its quota runs out, and the run goes on without it. */
  | { readonly cut: string }
  /** The driver is stopped as it is, and another takes the run up. */
  | "restart"
  /** So much time goes by. */
  | { readonly ms: number };

/** A ledger that lets all begin, but on the accounts in `spent`. */
const ledgerOf = (spent: ReadonlyArray<string>, resumeAt = 9e15) =>
  Context.make(QuotaLedger, {
    admit: () => Effect.succeed("go" as const),
    observe: () => Effect.void,
    standing: ({ accountId }) =>
      Effect.succeed(
        spent.includes(accountId) ? { why: "quota_exhausted" as const, resumeAt } : ("go" as const),
      ),
  }) as Context.Context<never>;
const QUOTA = { switchAfterMs: 0, waitUpToMs: 0, onMissing: "proceed" };

export const councilWorld = (
  flow: Flow,
  ends: ReadonlyArray<End>,
  options: {
    readonly review?: unknown;
    /** Driven instead of what the flow compiles to. */
    readonly graph?: GraphIR;
    readonly replay?: RunReplay;
    /** The tree an AI leaves. */
    readonly tree?: NonNullable<Parameters<typeof makeStage>[0]>["tree"];
    readonly files?: boolean | (() => Readonly<Record<string, string>> | undefined);
    readonly quota?: boolean;
    /** Other bindings for roles. */
    readonly cast?: Cast;
    /** How the Gates are answered, in turn; approved, unless said. */
    readonly gates?: ReadonlyArray<string>;
    /** When the accounts in `spent` are back; not in this test, unless said. */
    readonly backAt?: number;
    /** The accounts with nothing left, in a run with `quota`. */
    readonly spent?: ReadonlyArray<string>;
    /** What to do then, where that is not to go on. */
    readonly settings?: object;
    /** What ends next, by who is under way, once `ends` are over; until it says undefined. */
    readonly more?: (under: ReadonlyArray<string>) => End | undefined;
    readonly live?: boolean;
    /** The tree each writer (named m…) leaves, by the scope it ran in; the same each time, unless said. */
    readonly trees?: (scope: ReadonlyArray<Seg>, nodeId: string) => string;
    /** The files that differ between two trees; nothing tells, unless said. */
    readonly changed?: (from: string, to: string) => ReadonlyArray<string>;
    readonly keys?: ReadonlyArray<string>;
  } = {},
) =>
  withStore(
    Effect.gen(function* () {
      const graph = options.graph ?? (yield* Effect.orDie(compileGraph(flow)));
      const policy = { visibility: "private", reviewIndependence: "context" } as const;
      const policyDigest = yield* policyDigestOf(policy);
      // A role nobody plays is refused.
      const roles = new Set(Object.values(graph.nodes).map((n) => (n.kind === "ai" ? n.role : "")));
      const cast = Object.fromEntries(
        Object.entries({ ...CAST, ...options.cast }).filter(([role]) => roles.has(role as never)),
      );
      const start = created({ graph, cast, policy, policyDigest, env: ENV });
      const review = "review" in options ? options.review : REVIEW;
      const data = {
        ...(start.data as object),
        ...(review === undefined ? {} : { review }),
        ...(options.replay === undefined
          ? {}
          : { replay: options.replay, parentRunId: options.replay.sourceRunId }),
        ...(options.quota === true ? { quota: { ...QUOTA, ...options.settings } } : {}),
        ...(options.live === true ? { mode: "live", instructions: instructionsFor(graph) } : {}),
      };
      yield* append("r", [
        { ...start, data } as EventDraft,
        { type: "run.started", scope: [], data: {} },
      ]);
      const stage = yield* makeStage({
        tree:
          options.tree ??
          (({ nodeId, scope }, input) =>
            !nodeId.startsWith("m")
              ? input
              : (options.trees?.(scope, nodeId) ?? `tree-${nodeId}${scope.length}`)),
        ...(options.changed === undefined ? {} : { changed: options.changed }),
        ...(options.live === true ? { mode: "live" } : {}),
        ...(options.gates === undefined ? {} : { gates: options.gates }),
        ...(options.keys === undefined ? {} : { keys: options.keys }),
        ...(options.files === false
          ? {}
          : {
              files: typeof options.files === "function" ? options.files : () => ({ "a.ts": TEXT }),
            }),
      });
      const begin =
        options.quota === true
          ? stage.drive("all", ledgerOf(options.spent ?? [], options.backAt))
          : stage.drive();
      let fiber = yield* begin;
      const tell = (end: End) =>
        Effect.gen(function* () {
          if (end === "restart") {
            yield* Fiber.interrupt(fiber);
            fiber = yield* begin;
          } else if (typeof end === "function") end();
          else if ("ms" in end) yield* TestClock.adjust(end.ms);
          else if ("cut" in end) stage.tell(end.cut, { t: "fail", failure: "quota_exhausted" });
          else if ("fail" in end)
            stage.tell(end.fail, {
              t: "fail",
              failure: end.why ?? "timeout",
              ...(end.detail === undefined ? {} : { detail: end.detail }),
            });
          else stage.end(...end);
          yield* settle;
        });
      for (const end of ends) yield* tell(end);
      for (let next = options.more?.(stage.names()); next !== undefined;) {
        yield* tell(next);
        next = options.more!(stage.names());
      }
      const log = yield* logOf();
      return { stage, log, graph };
    }),
  );
export const eventsOf = <T extends DurableEvent["type"]>(
  log: ReadonlyArray<DurableEvent>,
  type: T,
) => log.filter((e): e is Extract<DurableEvent, { readonly type: T }> => e.type === type);
export const idsOf = (log: ReadonlyArray<DurableEvent>, name: string) =>
  eventsOf(log, "exec.sealing").flatMap((e) => (e.nodeId === name ? [e.execId!] : []));
