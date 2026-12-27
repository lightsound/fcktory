import { Effect, Layer } from "effect";
import { PartDefect, ReviewedFiles } from "../engine/services.ts";
import { TreeDiff } from "./store.ts";

/** What a council's quotes are looked for in: no source file is so big, and memory has an end. */
const MAX_BYTES = { each: 4 * 2 ** 20, all: 64 * 2 ** 20 } as const;

/** The files reviews spoke of, out of the store of trees (docs/design/m4-council-replay.md §3). */
export const reviewedFilesLayer = Layer.effect(
  ReviewedFiles,
  Effect.map(TreeDiff, (diff) => ({
    read: (treeSha, paths) =>
      diff.filesAt(treeSha, paths, MAX_BYTES).pipe(
        Effect.mapError(
          ({ message }) =>
            new PartDefect({
              reason: `the files a council speaks of: ${message}`,
              detail: "the files a council speaks of cannot be read from their tree",
            }),
        ),
      ),
    changed: (from, to) =>
      diff.treeChanges(from, to).pipe(
        Effect.map((changes) =>
          changes.map(({ path, status, oldPath }) => ({
            path,
            status,
            ...(oldPath === undefined ? {} : { oldPath }),
          })),
        ),
        Effect.mapError(
          ({ message }) =>
            new PartDefect({
              reason: `the files that changed between two rounds: ${message}`,
              detail: "the files that changed between two rounds cannot be read",
            }),
        ),
      ),
  })),
);
