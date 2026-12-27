import { afterEach, describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReviewedFiles } from "../../src/engine/services.ts";
import { reviewedFilesLayer } from "../../src/tree/reviewed-files.ts";
import { EMPTY_TREE, TreeStore, treeStoreLayer } from "../../src/tree/store.ts";

/* What a council's quotes are looked for in, out of a real store of trees. */

const MiB = 2 ** 20;
const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Reads all of a tree with files of these sizes; the paths of those that were read. */
const readable = (sizes: Readonly<Record<string, number>>) => {
  const root = mkdtempSync(join(tmpdir(), "fck-reviewed-"));
  roots.push(root);
  const dir = join(root, "work");
  mkdirSync(dir);
  for (const [path, size] of Object.entries(sizes))
    writeFileSync(join(dir, path), Buffer.alloc(size, 0x61));
  const trees = treeStoreLayer({ gitDir: join(root, "trees.git"), scratch: join(root, "s") });
  return Effect.runPromise(
    Effect.gen(function* () {
      const tree = yield* (yield* TreeStore).snapshot(dir, EMPTY_TREE);
      const found = yield* (yield* ReviewedFiles).read(tree, Object.keys(sizes));
      return [...found].map(([path, text]) => [path, text.length]);
    }).pipe(Effect.provide(Layer.provideMerge(reviewedFilesLayer, trees))),
  );
};

describe("the files a council speaks of", () => {
  it("are read up to 4 MiB each", async () => {
    expect(await readable({ big: 4 * MiB, over: 4 * MiB + 1, small: 1 })).toEqual([
      ["big", 4 * MiB],
      ["small", 1],
    ]);
  });

  it("are read up to 64 MiB in all", async () => {
    const full = Object.fromEntries(
      Array.from({ length: 16 }, (_, i) => [`f${String(i).padStart(2, "0")}`, 4 * MiB]),
    );
    const read = await readable({ ...full, z: 1 });
    expect(read.map(([path]) => path)).toEqual(Object.keys(full));
  });

  it("that cannot be read are told in words that name no more than that", async () => {
    const root = mkdtempSync(join(tmpdir(), "fck-reviewed-"));
    roots.push(root);
    const trees = treeStoreLayer({ gitDir: join(root, "trees.git"), scratch: join(root, "s") });
    const error = await Effect.runPromise(
      ReviewedFiles.use((files) => Effect.flip(files.read("HEAD", ["a"]))).pipe(
        Effect.provide(Layer.provide(reviewedFilesLayer, trees)),
      ),
    );
    expect(error).toMatchObject({
      _tag: "PartDefect",
      reason: "the files a council speaks of: not a tree name: HEAD",
      detail: "the files a council speaks of cannot be read from their tree",
    });
  });

  it("are told by name where they differ between two trees, and which way", async () => {
    const root = mkdtempSync(join(tmpdir(), "fck-reviewed-"));
    roots.push(root);
    const dir = join(root, "work");
    mkdirSync(dir);
    const trees = treeStoreLayer({ gitDir: join(root, "trees.git"), scratch: join(root, "s") });
    const text = "one\ntwo\nthree\nfour\n";
    const found = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* TreeStore;
        writeFileSync(join(dir, "kept"), "k");
        writeFileSync(join(dir, "gone"), "g");
        writeFileSync(join(dir, "old"), text);
        const from = yield* store.snapshot(dir, EMPTY_TREE);
        rmSync(join(dir, "gone"));
        rmSync(join(dir, "old"));
        writeFileSync(join(dir, "new"), text);
        writeFileSync(join(dir, "added"), "a");
        const to = yield* store.snapshot(dir, from);
        const files = yield* ReviewedFiles;
        return [yield* files.changed!(from, to), yield* Effect.flip(files.changed!("HEAD", to))];
      }).pipe(Effect.provide(Layer.provideMerge(reviewedFilesLayer, trees))),
    );
    expect(found[0]).toEqual(
      expect.arrayContaining([
        { path: "added", status: "added" },
        { path: "gone", status: "deleted" },
        { path: "new", status: "renamed", oldPath: "old" },
      ]),
    );
    expect(found[0]).toHaveLength(3);
    expect(found[1]).toMatchObject({
      _tag: "PartDefect",
      detail: "the files that changed between two rounds cannot be read",
    });
  });
});
