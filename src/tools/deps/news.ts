import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Effect } from "effect";
import { TreeDiff } from "../../tree/store.ts";
import { filesOf } from "../snapshot-runner.ts";
import { keptAt } from "./bun-store.ts";
import { type DependencyNews, dependencyNews, type GivenFiles, type Kept } from "./plan.ts";

/*
 * What an owner is told of the dependencies of what a run made, once it ended (docs/design/
 * deps-store.md §15): read from the object store and the record of what bun wrote, with no box, so
 * that the end of a run, its report and its status, each asked on its own, say the same.
 */

// mutator-disable: reads files only — what is decided is plan.ts, covered there

/** `installs`: the bun the run installed with, where it did; `store`: its folder of packages. */
export const dependencyNewsOf = (options: {
  readonly installs: { readonly bun: string; readonly version: string } | undefined;
  readonly store: string;
  readonly base: string;
  readonly tree: string;
}): Effect.Effect<DependencyNews, never, TreeDiff> =>
  Effect.gen(function* () {
    const { installs, store, base, tree } = options;
    if (base === tree) return { kind: "none" } as const;
    const diff = yield* TreeDiff;
    const from = yield* filesOf(diff, base);
    const to = yield* filesOf(diff, tree);
    const keptOf = (files: GivenFiles): Kept | undefined => {
      if (installs === undefined) return undefined;
      try {
        const facts = {
          manager: "bun",
          version: installs.version,
          sha256: createHash("sha256").update(readFileSync(installs.bun)).digest("hex"),
          platform: process.platform,
          arch: process.arch,
        };
        return keptAt(store, facts, files);
      } catch {
        // That bun is gone, or its record cannot be read: as with none on record.
        return undefined;
      }
    };
    return dependencyNews(from, to, keptOf);
  }).pipe(Effect.catch(() => Effect.succeed({ kind: "unknown" } as const)));
// mutator-enable
