import { Clock, Context, Effect, Layer, Semaphore } from "effect";
import type { RoleBinding } from "../ir/types.ts";
import type { QuotaObservation } from "../schema/types.ts";
import { readFeed } from "../store/events.ts";
import { ReadSql } from "../store/sql.ts";
import type { Standing } from "./choose.ts";
import { admitOf, EMPTY_QUOTA, policyOf, type QuotaPolicy, record, standingOf } from "./policy.ts";

/*
 * The quota ledger's seam (docs/design/m2-contract.md §6, §7, §17; technical-decisions
 * QuotaLedger). The driver writes what the CLIs say (quota.observed) and tells the ledger;
 * the ledger holds a start back while the account's windows are past the reserve (the
 * zero-slot wait). Moving a role to another vendor is M4. A run without a ledger goes ahead.
 */

/** Asked before an AI starts, and told what its CLI reported. */
export class QuotaLedger extends Context.Service<
  QuotaLedger,
  {
    /**
     * "go", or how long to wait before starting (zero-slot wait). `beside`: how many AIs of
     * the binding's account run already, none unless said.
     */
    readonly admit: (
      binding: RoleBinding,
      beside?: number,
    ) => Effect.Effect<"go" | { readonly waitMs: number }>;
    readonly observe: (observation: QuotaObservation) => Effect.Effect<void>;
    /**
     * Whether the binding's account can be used, and when again (m4-quota-switch.md §2): what
     * the choice of a candidate goes by. AIs beside it are for admit. `then`: as it was at an
     * earlier time, by the log before that event.
     */
    readonly standing: (
      binding: RoleBinding,
      then?: { readonly gseq: number; readonly now: number },
    ) => Effect.Effect<Standing>;
  }
>()("fcktory/quota/QuotaLedger") {}

/** Lets every start go and keeps nothing (tests, and a factory that sets no reserve). */
export const QuotaLedgerNoop = Layer.succeed(QuotaLedger, {
  admit: () => Effect.succeed("go" as const),
  observe: () => Effect.void,
  standing: () => Effect.succeed("go" as const),
});

/**
 * The ledger with a reserve (§17). It knows what the log knows: each call first folds the
 * quota.observed written since its last look, across runs in gseq order (the store's
 * order, never the clock's: audit 3c #9), so another drive's or process's reports count
 * too (#7). A report is seen at when it was written, or now if that is later (a clock
 * that went back never stamps one in the future, #10). observe has nothing more to add:
 * the driver wrote the report before telling it. The state lives in memory; a restart
 * rebuilds it from the log.
 */
export const quotaLedgerLayer = (options: Partial<QuotaPolicy> = {}) =>
  Layer.effect(
    QuotaLedger,
    Effect.gen(function* () {
      const policy = policyOf(options);
      const reads = yield* ReadSql;
      const lock = yield* Semaphore.make(1);
      let state = EMPTY_QUOTA;
      let after = 0;
      const catchUp = Effect.gen(function* () {
        for (;;) {
          const page = yield* Effect.orDie(readFeed(after));
          if (page.length === 0) return;
          const now = yield* Clock.currentTimeMillis;
          for (const event of page) {
            after = event.gseq;
            if (event.type === "quota.observed") {
              state = record(state, event.data, Math.min(event.ts, now));
            }
          }
        }
      }).pipe(Effect.provideService(ReadSql, reads), lock.withPermits(1));
      yield* catchUp;
      return {
        admit: (binding: RoleBinding, beside?: number) =>
          catchUp.pipe(
            Effect.andThen(Clock.currentTimeMillis),
            Effect.map((now) => admitOf(state, binding, now, policy, beside)),
          ),
        observe: () => catchUp,
        standing: (binding: RoleBinding, then?: { readonly gseq: number; readonly now: number }) =>
          then === undefined
            ? catchUp.pipe(
                Effect.andThen(Clock.currentTimeMillis),
                Effect.map((now) => standingOf(state, binding, now, policy)),
              )
            : Effect.gen(function* () {
                let was = EMPTY_QUOTA;
                for (let from = 0; ;) {
                  const page = yield* Effect.orDie(readFeed(from));
                  for (const event of page) {
                    if (event.type === "quota.observed" && event.gseq < then.gseq)
                      was = record(was, event.data, Math.min(event.ts, then.now));
                  }
                  from = page.at(-1)?.gseq ?? then.gseq;
                  if (from >= then.gseq) return standingOf(was, binding, then.now, policy);
                }
              }).pipe(Effect.provideService(ReadSql, reads)),
      };
    }),
  ) satisfies Layer.Layer<QuotaLedger, never, ReadSql>;
