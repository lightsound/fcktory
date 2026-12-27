import { existsSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { instructionsWithRules } from "../cli/live-ship.ts";
import { messageOf, refuse } from "../spec/spec-parts.ts";
import { policyDigestOf } from "../engine/plan.ts";
import { canonicalJson } from "../ir/dsl.ts";
import type { DurableEvent } from "../schema/types.ts";
import type { ExpectedRunSpec } from "./outcome.ts";
import type { DoPlanRecord } from "./plan-store.ts";
import { validateDoSpec } from "./spec.ts";

/**
 * What the run of `plan` must have on record to be the plan's. Its AIs were told the plan's
 * instructions, with the repository's rules behind them: read again out of the plan's base tree, so
 * that no other text passes. A run from before there were rules has the plan's alone.
 */
export const expectedRunOf = (
  home: string,
  plan: Pick<DoPlanRecord, "spec" | "baseTreeSha">,
  [created]: ReadonlyArray<DurableEvent>,
) =>
  Effect.gen(function* () {
    const validated = yield* validateDoSpec(plan.spec);
    const control = join(home, "state", "control");
    const dirs = { trees: join(control, "trees.git"), scratch: join(control, "scratch") };
    const isAsPlanned =
      created?.type !== "run.created" ||
      canonicalJson(created.data.instructions ?? null) ===
        canonicalJson(validated.instructions ?? null);
    const instructions =
      isAsPlanned || !existsSync(dirs.trees)
        ? validated.instructions
        : (yield* instructionsWithRules(validated, plan.baseTreeSha, dirs).pipe(
            Effect.mapError((error) =>
              refuse(`リポの決まりを基準の木から読めません: ${messageOf(error)}`, error),
            ),
          )).instructions;
    const expected: ExpectedRunSpec = {
      graph: validated.graph,
      cast: validated.cast,
      policyDigest: yield* policyDigestOf(validated.policy),
      ...(validated.review === undefined ? {} : { review: validated.review }),
      ...(instructions === undefined ? {} : { instructions }),
      ...(validated.quota === undefined ? {} : { quota: validated.quota }),
    };
    return { validated, expected };
  });
