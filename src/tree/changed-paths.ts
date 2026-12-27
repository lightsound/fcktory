import { Effect, Layer } from "effect";
import { MapSource, PartDefect } from "../engine/services.ts";
import { type TreeChange, TreeDiff } from "./store.ts";

/*
 * The items of a live map (docs/design/m4-parallel.md §12): the paths of the files the run
 * changed, from its base tree to the tree the items read. One that no key can name, or that
 * is no file, fails the map; none is ever left out in silence.
 */

/** Why a change cannot be an item, or undefined. */
const problemOf = (change: TreeChange): string | undefined => {
  if (change.nonUtf8Path === true) return "a name in it is not UTF-8";
  // Only a submodule has no bytes on either side.
  if (change.byteSize === undefined) return "it is a submodule, not a file";
  return undefined;
};

/** Both paths of a rename: whether git takes two files for one never changes the items. */
const pathsOf = ({ path, oldPath }: TreeChange) =>
  oldPath === undefined ? [path] : [oldPath, path];

export const changedFilesLayer = Layer.effect(
  MapSource,
  Effect.map(TreeDiff, (diff) => ({
    keys: ({ mapId, baseTreeSha, treeSha }) =>
      Effect.gen(function* () {
        const refused = (why: string, detail?: string) =>
          new PartDefect({
            reason: `map '${mapId}': ${why}`,
            ...(detail === undefined ? {} : { detail: `map '${mapId}': ${detail}` }),
          });
        const changes = yield* diff
          .treeChanges(baseTreeSha, treeSha)
          .pipe(Effect.mapError((error) => refused(error.message)));
        for (const change of changes) {
          const problem = problemOf(change);
          if (problem !== undefined) {
            return yield* refused(
              `the changed path ${JSON.stringify(change.path)} cannot be an item: ${problem}`,
              `a changed path cannot be an item: ${problem}`,
            );
          }
        }
        return changes.flatMap(pathsOf);
      }),
  })),
);
