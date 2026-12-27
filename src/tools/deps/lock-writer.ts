import { Effect } from "effect";
import { PartDefect } from "../../engine/services.ts";
import { SandboxDriver } from "../../sandbox/types.ts";
import { TreeDiff, type TreeError, TreeStore } from "../../tree/store.ts";
import { filesOf, measureInstall, type RunnerOptions } from "../snapshot-runner.ts";
import { openBunStore } from "./bun-store.ts";
import { LOCKFILE, planLockfile } from "./plan.ts";

/*
 * Gives the tree an AI made its lockfile before it is sealed (docs/design/deps-store.md §12-8):
 * the base's, or one bun writes for the AI's package.json, in a box with the public registry and
 * the manifests alone. What the AI did to the lockfile is lost. All is read from and written to
 * the object store, so no link in the AI's work tree is followed. What cannot be resolved is
 * sealed with the base's lockfile, and the runner fails its checks with the reason (`planInstall`).
 */

// mutator-disable: real boxes and trees only — what is decided is plan.ts and resolved.ts, covered there

/** Given the options of the runner that will check the trees: both go by one store. */
export const openLockWriter = (options: RunnerOptions) =>
  Effect.gen(function* () {
    const driver = yield* SandboxDriver;
    const trees = yield* TreeStore;
    const diff = yield* TreeDiff;
    const { dependencies, toolchain } = options;
    const drainMs = options.drainMs ?? 5000;
    const facts = yield* measureInstall(driver, options, drainMs);
    if (dependencies === undefined || facts === undefined) {
      return yield* new PartDefect({ reason: "a lockfile is written only where bun installs" });
    }
    const store = yield* openBunStore({
      driver,
      bun: dependencies.bun,
      mounts: toolchain.mounts ?? [],
      path: toolchain.path,
      facts,
      store: dependencies.store,
      scratch: options.scratch,
      ...(dependencies.keep === undefined ? {} : { keep: dependencies.keep }),
      drainMs,
    });
    const defect = (error: TreeError) =>
      new PartDefect({ reason: `the lockfile of a sealed tree: ${error.message}` });
    /** `tree` with the lockfile it is to be sealed with. */
    const settle = (base: string, tree: string): Effect.Effect<string, PartDefect> =>
      Effect.gen(function* () {
        const to = yield* filesOf(diff, tree);
        const plan = planLockfile(yield* filesOf(diff, base), to);
        if (plan.kind === "keep") return tree;
        // None as null; what is no file, which none of the factory's is, as undefined.
        const has = to.manifests.has(LOCKFILE) ? (to.manifests.get(LOCKFILE) ?? undefined) : null;
        let lockfile: string | null = plan.kind === "base" ? plan.lockfile : plan.base;
        if (plan.kind === "write") {
          const written = yield* store.write(plan);
          if ("lockfile" in written) ({ lockfile } = written);
        }
        return has === lockfile ? tree : yield* trees.withFile(tree, LOCKFILE, lockfile);
      }).pipe(Effect.catchTag("TreeError", (error) => Effect.fail(defect(error))));

    return { settle };
  });
// mutator-enable
