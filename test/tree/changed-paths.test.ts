import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Layer } from "effect";
import { afterAll, describe, expect, it } from "vitest";
import { MapSource } from "../../src/engine/services.ts";
import { changedFilesLayer } from "../../src/tree/changed-paths.ts";
import { EMPTY_TREE, TreeStore, treeStoreLayer } from "../../src/tree/store.ts";

/*
 * What a live map runs over (docs/design/m4-parallel.md §12): the files the run changed, from
 * two trees of a real object store.
 */

const roots: Array<string> = [];
/** What the log may say of the last defect. */
let said: string | undefined;
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const files = (dir: string, content: Readonly<Record<string, string | Buffer>>) => {
  for (const [path, body] of Object.entries(content)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
};

/** The keys between two trees `make` builds, or why there are none. */
const keysOf = (
  make: (at: {
    readonly root: string;
    /** A tree of raw `git mktree -z` lines, for what no file system here holds. */
    readonly raw: (...lines: ReadonlyArray<string | Buffer>) => string;
    readonly blob: string;
  }) => Effect.Effect<readonly [base: string, tree: string], unknown, TreeStore>,
) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fck-items-")));
  roots.push(root);
  const git = (args: ReadonlyArray<string>, input: string | Buffer) =>
    execFileSync("git", ["--git-dir", join(root, "trees.git"), ...args], { input })
      .toString()
      .trim();
  const trees = treeStoreLayer({ gitDir: join(root, "trees.git"), scratch: join(root, "s") });
  return Effect.runPromise(
    Effect.gen(function* () {
      const [baseTreeSha, treeSha] = yield* make({
        root,
        blob: git(["hash-object", "-w", "--stdin"], "x\n"),
        raw: (...lines) =>
          git(["mktree", "-z", "--missing"], Buffer.concat(lines.map((l) => Buffer.from(l)))),
      });
      const source = yield* MapSource;
      return yield* source.keys({ mapId: "M", baseTreeSha, treeSha } as never).pipe(
        Effect.map((keys) => keys.toSorted()),
        Effect.catch((defect) => {
          said = defect.detail;
          return Effect.succeed(defect.reason);
        }),
      );
    }).pipe(Effect.provide(changedFilesLayer.pipe(Layer.provideMerge(trees)))),
  );
};

/** The keys after `change` was made to a work tree of `before`. */
const changed = (
  before: Readonly<Record<string, string | Buffer>>,
  change: (dir: string) => void,
) =>
  keysOf(({ root }) =>
    Effect.gen(function* () {
      const store = yield* TreeStore;
      const dir = join(root, "work");
      files(dir, { "keep.ts": "same\n", ...before });
      const base = yield* store.snapshot(dir, EMPTY_TREE);
      change(dir);
      return [base, yield* store.snapshot(dir, base)] as const;
    }),
  );

describe("the changed files as a map's items", () => {
  it("are what was added, edited, made executable or deleted, binary or not", async () => {
    const keys = await changed(
      { "edit.ts": "1\n", "gone.ts": "2\n", "run.sh": "3\n", "pic.png": Buffer.from([0, 1]) },
      (dir) => {
        files(dir, { "edit.ts": "9\n", "src/new.ts": "4\n", "pic.png": Buffer.from([0, 2]) });
        rmSync(join(dir, "gone.ts"));
        chmodSync(join(dir, "run.sh"), 0o755);
      },
    );
    expect(keys).toEqual(["edit.ts", "gone.ts", "pic.png", "run.sh", "src/new.ts"]);
  });

  it("are both paths of a renamed file", async () => {
    const body = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join("");
    const keys = await changed({ "old.ts": body }, (dir) =>
      renameSync(join(dir, "old.ts"), join(dir, "new.ts")),
    );
    expect(keys).toEqual(["new.ts", "old.ts"]);
  });

  it("are a symlink's own path, whatever it points to", async () => {
    const keys = await changed({ "a.ts": "1\n" }, (dir) => {
      symlinkSync("/etc/passwd", join(dir, "out"));
      rmSync(join(dir, "a.ts"));
      symlinkSync("keep.ts", join(dir, "a.ts"));
    });
    expect(keys).toEqual(["a.ts", "out"]);
  });

  it("keep any name as it is: spaces, newlines, quotes, a leading dash, no ASCII", async () => {
    const names = ["-rf", "a\nb.ts", 'q"`$(x)`.ts', "日本 語.ts", "é.ts"];
    const keys = await changed({}, (dir) =>
      files(dir, Object.fromEntries(names.map((name) => [name, "x\n"]))),
    );
    expect(keys).toEqual(names.toSorted());
  });

  it("are none when nothing changed", async () => {
    expect(await changed({}, () => undefined)).toEqual([]);
  });

  it("refuse a name that is not UTF-8, the old name of a rename too", async () => {
    const name = Buffer.concat([Buffer.from("bad_"), Buffer.from([0xfe]), Buffer.from("\0")]);
    expect(
      await keysOf(({ raw, blob }) =>
        Effect.sync(() => [EMPTY_TREE, raw(`100644 blob ${blob}\t`, name)] as const),
      ),
    ).toMatch(/^map 'M': .*bad_.*not UTF-8/);
    // A file's name is not for the log.
    expect(said).toMatch(/^map 'M': a changed path cannot be an item: .*not UTF-8/);
    expect(said).not.toContain("bad_");
    expect(
      await keysOf(({ raw, blob }) =>
        Effect.sync(
          () => [raw(`100644 blob ${blob}\t`, name), raw(`100644 blob ${blob}\tgood\0`)] as const,
        ),
      ),
    ).toMatch(/^map 'M': .*not UTF-8/);
  });

  it("refuse a changed submodule, and take a file that replaced one", async () => {
    const link = `160000 commit ${"1".repeat(40)}\tsub\0`;
    const moved = `160000 commit ${"2".repeat(40)}\tsub\0`;
    for (const [from, to] of [
      [[], [link]],
      [[link], [moved]],
      [[link], []],
    ] as const) {
      expect(
        await keysOf(({ raw }) => Effect.sync(() => [raw(...from), raw(...to)] as const)),
      ).toMatch(/^map 'M': .*"sub".*submodule/);
    }
    expect(
      await keysOf(({ raw, blob }) =>
        Effect.sync(() => [raw(link), raw(`100644 blob ${blob}\tsub\0`)] as const),
      ),
    ).toEqual(["sub"]);
  });

  it("are a defect when git cannot tell", async () => {
    said = "unset";
    expect(await keysOf(() => Effect.succeed([EMPTY_TREE, "3".repeat(40)] as const))).toMatch(
      /^map 'M': git diff-tree/,
    );
    // What git printed is not for the log.
    expect(said).toBe(undefined);
  });
});
