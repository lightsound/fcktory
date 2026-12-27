import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Effect, Exit } from "effect";
import {
  EMPTY_TREE,
  TreeDiff,
  TreeStore,
  treeStoreLayer,
  type TreeError,
} from "../../src/tree/store.ts";

const roots: Array<string> = [];
const fifoHolders: Array<ChildProcess> = [];
afterEach(() => {
  for (const holder of fifoHolders.splice(0)) holder.kill("SIGKILL");
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const fresh = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fck-tree-")));
  roots.push(root);
  return root;
};

/**
 * A FIFO at `path`, held open for reading and writing by a process of its own, so a git that
 * opens it (the store's check broken, as under mutation) finds a writer and does not wait.
 * The holder outlives a killed test worker, which may die between starting git and git's
 * open, and ends by itself after a minute.
 */
const plantFifo = (path: string) => {
  execFileSync("mkfifo", [path]);
  const fd = openSync(path, constants.O_RDWR | constants.O_NONBLOCK);
  try {
    fifoHolders.push(spawn("sleep", ["60"], { stdio: [fd, "ignore", "ignore"] }));
  } finally {
    closeSync(fd);
  }
};

/** Writes `files` (path → content) under `dir`. */
const write = (dir: string, files: Readonly<Record<string, string>>) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
};

const withStore = <A>(
  root: string,
  use: Effect.Effect<A, TreeError, TreeStore | TreeDiff>,
  options: Partial<Parameters<typeof treeStoreLayer>[0]> = {},
) =>
  Effect.runPromiseExit(
    use.pipe(
      Effect.provide(
        treeStoreLayer({
          gitDir: join(root, "trees.git"),
          scratch: join(root, "scratch"),
          ...options,
        }),
      ),
    ),
  );

const value = <A>(exit: Exit.Exit<A, TreeError>): A => {
  if (Exit.isFailure(exit)) throw new Error(`expected success: ${JSON.stringify(exit.cause)}`);
  return exit.value;
};

const failureKind = <A>(exit: Exit.Exit<A, TreeError>) =>
  Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
    ? (exit.cause.reasons[0].error as TreeError).kind
    : undefined;

const messageOf = <A>(exit: Exit.Exit<A, TreeError>) =>
  Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
    ? (exit.cause.reasons[0].error as TreeError).message
    : "";

describe("TreeStore", () => {
  it("round-trips files, directories, the executable bit and symlinks", async () => {
    const root = fresh();
    const source = join(root, "source");
    write(source, { "a.txt": "a\n", "sub/deep/b.txt": "b\n", "run.sh": "#!/bin/sh\n" });
    chmodSync(join(source, "run.sh"), 0o755);
    symlinkSync("sub/deep/b.txt", join(source, "link"));
    const out = join(root, "out");
    const tree = value(
      await withStore(
        root,
        Effect.gen(function* () {
          const store = yield* TreeStore;
          const tree = yield* store.snapshot(source, EMPTY_TREE);
          yield* store.materialize(tree, out);
          return tree;
        }),
      ),
    );
    expect(tree).toMatch(/^[0-9a-f]{40}$/);
    expect(readFileSync(join(out, "sub/deep/b.txt"), "utf8")).toBe("b\n");
    expect(readFileSync(join(out, "a.txt"), "utf8")).toBe("a\n");
    expect(lstatSync(join(out, "run.sh")).mode & 0o111).not.toBe(0);
    expect(lstatSync(join(out, "a.txt")).mode & 0o111).toBe(0);
    expect(readlinkSync(join(out, "link"))).toBe("sub/deep/b.txt");
  });

  it("keeps tracked files a box-written .gitignore names, and leaves ignored new files out", async () => {
    const root = fresh();
    const work = join(root, "work");
    const result = value(
      await withStore(
        root,
        Effect.gen(function* () {
          const store = yield* TreeStore;
          const seed = join(root, "seed");
          write(seed, { "math.js": "x\n", "test/math.test.js": "t\n", "old.txt": "o\n" });
          const base = yield* store.snapshot(seed, EMPTY_TREE);
          yield* store.materialize(base, work);
          write(work, {
            ".gitignore": "test/\nsecret.log\n",
            "test/new.js": "n\n",
            "secret.log": "s\n",
          });
          writeFileSync(join(work, "math.js"), "fixed\n");
          rmSync(join(work, "old.txt"));
          const sealed = yield* store.snapshot(work, base);
          const check = join(root, "check");
          yield* store.materialize(sealed, check);
          return check;
        }),
      ),
    );
    expect(readFileSync(join(result, "test/math.test.js"), "utf8")).toBe("t\n");
    expect(readFileSync(join(result, "math.js"), "utf8")).toBe("fixed\n");
    expect(existsSync(join(result, "old.txt"))).toBe(false);
    expect(existsSync(join(result, "test/new.js"))).toBe(false);
    expect(existsSync(join(result, "secret.log"))).toBe(false);
    expect(readFileSync(join(result, ".gitignore"), "utf8")).toBe("test/\nsecret.log\n");
  });

  it("refuses a work tree holding another repository, whose files would vanish as a submodule", async () => {
    const root = fresh();
    const work = join(root, "work");
    write(work, { "a.txt": "a\n" });
    const exit = await withStore(
      root,
      Effect.gen(function* () {
        const store = yield* TreeStore;
        const base = yield* store.snapshot(work, EMPTY_TREE);
        const inner = join(work, "vendored");
        write(inner, { "lib.js": "l\n" });
        yield* Effect.promise(async () => {
          const { execFileSync } = await import("node:child_process");
          execFileSync("git", ["init", "-q", inner]);
          execFileSync("git", ["-C", inner, "add", "-A"]);
          execFileSync(
            "git",
            ["-C", inner, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"],
            { env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent" } },
          );
        });
        return yield* store.snapshot(work, base);
      }),
    );
    expect(failureKind(exit)).toBe("NestedRepository");
  });

  it("takes the root .git of a work tree for an ordinary ignored name, not a repository", async () => {
    const root = fresh();
    const work = join(root, "work");
    write(work, { "a.txt": "a\n", ".git": "gitdir: /elsewhere\n" });
    const listed = value(
      await withStore(
        root,
        Effect.gen(function* () {
          const store = yield* TreeStore;
          const tree = yield* store.snapshot(work, EMPTY_TREE);
          const out = join(root, "out");
          yield* store.materialize(tree, out);
          return out;
        }),
      ),
    );
    expect(existsSync(join(listed, "a.txt"))).toBe(true);
    expect(existsSync(join(listed, ".git"))).toBe(false);
  });

  it.each(["HEAD", "-q", "a".repeat(39)])(
    "refuses the tree name %j before running git",
    async (name) => {
      const root = fresh();
      // One store at a time: two layers would race to create the same object store.
      const snapshot = await withStore(
        root,
        Effect.flatMap(TreeStore, (store) => store.snapshot(fresh(), name)),
      );
      const materialize = await withStore(
        root,
        Effect.flatMap(TreeStore, (store) => store.materialize(name, join(root, "x"))),
      );
      expect([failureKind(snapshot), failureKind(materialize)]).toEqual(["BadTree", "BadTree"]);
    },
  );

  it("refuses to check out into a directory that is not empty", async () => {
    const root = fresh();
    const work = join(root, "work");
    write(work, { "keep.txt": "k\n" });
    const exit = await withStore(
      root,
      Effect.flatMap(TreeStore, (store) => store.materialize(EMPTY_TREE, work)),
    );
    expect(failureKind(exit)).toBe("NotEmpty");
    expect(readFileSync(join(work, "keep.txt"), "utf8")).toBe("k\n");
  });

  it("reports git's own failure, such as a tree it does not have", async () => {
    const root = fresh();
    const exit = await withStore(
      root,
      Effect.flatMap(TreeStore, (store) => store.materialize("1".repeat(40), join(root, "x"))),
    );
    expect(failureKind(exit)).toBe("GitFailed");
  });

  it("runs the reading hook before git reads the work tree", async () => {
    const root = fresh();
    const work = join(root, "work");
    write(work, { "late.txt": "l\n" });
    const seen: Array<string> = [];
    const out = join(root, "out");
    value(
      await withStore(
        root,
        Effect.gen(function* () {
          const store = yield* TreeStore;
          const tree = yield* store.snapshot(work, EMPTY_TREE);
          yield* store.materialize(tree, out);
        }),
        {
          openForReading: (dir) =>
            Effect.sync(() => {
              seen.push(dir);
              writeFileSync(join(dir, "from-hook.txt"), "h\n");
            }),
        },
      ),
    );
    expect(seen).toEqual([work]);
    expect(readFileSync(join(out, "from-hook.txt"), "utf8")).toBe("h\n");
  });

  it("shares checked-out files with the group when asked, symlinks left alone", async () => {
    const root = fresh();
    const source = join(root, "source");
    write(source, { "sub/a.txt": "a\n" });
    symlinkSync("sub/a.txt", join(source, "link"));
    const out = join(root, "out");
    const plain = join(root, "plain");
    value(
      await withStore(
        root,
        Effect.gen(function* () {
          const store = yield* TreeStore;
          const tree = yield* store.snapshot(source, EMPTY_TREE);
          yield* store.materialize(tree, out);
        }),
        { groupWritable: true },
      ),
    );
    value(
      await withStore(
        root,
        Effect.gen(function* () {
          const store = yield* TreeStore;
          const tree = yield* store.snapshot(source, EMPTY_TREE);
          yield* store.materialize(tree, plain);
        }),
      ),
    );
    expect(lstatSync(out).mode & 0o2070).toBe(0o2070);
    expect(lstatSync(join(out, "sub")).mode & 0o2070).toBe(0o2070);
    expect(lstatSync(join(out, "sub/a.txt")).mode & 0o060).toBe(0o060);
    expect(lstatSync(join(out, "sub/a.txt")).mode & 0o2000).toBe(0);
    expect(lstatSync(join(out, "link")).isSymbolicLink()).toBe(true);
    // The umask decides the group bits without the option; only the setgid bit is its own.
    expect(lstatSync(join(plain, "sub")).mode & 0o2000).toBe(0);
  });

  it("gives concurrent snapshots their own index and leaves no index behind", async () => {
    const root = fresh();
    const a = join(root, "a");
    const b = join(root, "b");
    write(a, { "only-a.txt": "a\n" });
    write(b, { "only-b.txt": "b\n" });
    const [ta, tb] = value(
      await withStore(
        root,
        Effect.gen(function* () {
          const store = yield* TreeStore;
          return yield* Effect.all([store.snapshot(a, EMPTY_TREE), store.snapshot(b, EMPTY_TREE)], {
            concurrency: "unbounded",
          });
        }),
      ),
    );
    expect(ta).not.toBe(tb);
    const { readdirSync } = await import("node:fs");
    expect(readdirSync(join(root, "scratch"))).toEqual([]);
  });
});

describe("TreeStore ignores attributes the box writes (audit 3a-1 B4)", () => {
  it.each([
    ["* text eol=crlf", "protected.sh", "#!/bin/sh\necho ok\n"],
    ["* text eol=crlf ident", "script.sh", "#!/bin/sh\necho $Id$\n"],
    ["*.txt working-tree-encoding=ISO-8859-1", "doc.txt", "café\n"],
  ])("keeps %j from changing files in or out of the store", async (attributes, path, content) => {
    const root = fresh();
    const seed = join(root, "seed");
    write(seed, { [path]: content });
    const result = value(
      await withStore(
        root,
        Effect.gen(function* () {
          const store = yield* TreeStore;
          const base = yield* store.snapshot(seed, EMPTY_TREE);
          const work = join(root, "work");
          yield* store.materialize(base, work);
          writeFileSync(join(work, ".gitattributes"), `${attributes}\n`);
          const sealed = yield* store.snapshot(work, base);
          const out = join(root, "out");
          yield* store.materialize(sealed, out);
          // A second round, as the next box would see it with the attributes file in the tree.
          const again = yield* store.snapshot(out, sealed);
          const blob = (tree: string) =>
            execFileSync(
              "git",
              ["--git-dir", join(root, "trees.git"), "rev-parse", `${tree}:${path}`],
              {
                encoding: "utf8",
              },
            ).trim();
          return { out, sealed, again, sameBlob: blob(base) === blob(sealed) };
        }),
      ),
    );
    expect(readFileSync(join(result.out, path), "utf8")).toBe(content);
    expect(result.again).toBe(result.sealed);
    expect(result.sameBlob).toBe(true);
  });
});

describe("TreeStore boundaries from the audit (3a-1 N2, N4)", () => {
  it("lets the group run what may be run, whatever the control plane's umask", async () => {
    const root = fresh();
    const source = join(root, "source");
    write(source, { "run.sh": "#!/bin/sh\n", "data.txt": "d\n" });
    chmodSync(join(source, "run.sh"), 0o755);
    const out = join(root, "out");
    const previous = process.umask(0o077);
    try {
      value(
        await withStore(
          root,
          Effect.gen(function* () {
            const store = yield* TreeStore;
            yield* store.materialize(yield* store.snapshot(source, EMPTY_TREE), out);
          }),
          { groupWritable: true },
        ),
      );
    } finally {
      process.umask(previous);
    }
    expect(lstatSync(join(out, "run.sh")).mode & 0o070).toBe(0o070);
    expect(lstatSync(join(out, "data.txt")).mode & 0o070).toBe(0o060);
  });

  it.each([
    ["a repository without a commit", (sub: string) => execFileSync("git", ["init", "-q", sub])],
    [
      "a .git file pointing elsewhere",
      (sub: string) => {
        mkdirSync(sub, { recursive: true });
        writeFileSync(join(sub, ".git"), "gitdir: /tmp/elsewhere\n");
      },
    ],
    [
      "a .git symlink",
      (sub: string) => {
        mkdirSync(sub, { recursive: true });
        symlinkSync("/etc", join(sub, ".git"));
      },
    ],
    [
      "a deeper .git directory",
      (sub: string) => mkdirSync(join(sub, "deep", ".git"), { recursive: true }),
    ],
  ])("refuses %s inside the work tree before git reads it", async (_, plant) => {
    const root = fresh();
    const work = join(root, "work");
    write(work, { "a.txt": "a\n" });
    const exit = await withStore(
      root,
      Effect.gen(function* () {
        const store = yield* TreeStore;
        const base = yield* store.snapshot(work, EMPTY_TREE);
        write(join(work, "sub"), { "f.txt": "f\n" });
        plant(join(work, "sub"));
        return yield* store.snapshot(work, base);
      }),
    );
    expect(failureKind(exit)).toBe("NestedRepository");
  });
});

describe("TreeStore never follows a tree's symlinks out of the work tree", () => {
  it("shares only what lies in the work tree, not what a directory symlink points at", async () => {
    const root = fresh();
    const outside = join(root, "outside");
    write(outside, { "keep.txt": "k\n" });
    chmodSync(join(outside, "keep.txt"), 0o600);
    const source = join(root, "source");
    write(source, { "a.txt": "a\n" });
    symlinkSync(outside, join(source, "link"));
    value(
      await withStore(
        root,
        Effect.gen(function* () {
          const store = yield* TreeStore;
          yield* store.materialize(yield* store.snapshot(source, EMPTY_TREE), join(root, "out"));
        }),
        { groupWritable: true },
      ),
    );
    expect(lstatSync(join(outside, "keep.txt")).mode & 0o777).toBe(0o600);
  });
});

describe("TreeStore.withFile", () => {
  it("puts a plain file in a tree, in place of a link or a folder, and writes nowhere else", async () => {
    const root = fresh();
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "untouched");
    const link = join(root, "link");
    const folder = join(root, "folder");
    for (const dir of [link, folder]) {
      mkdirSync(dir);
      writeFileSync(join(dir, "a.txt"), "a");
    }
    symlinkSync(outside, join(link, "bun.lock"));
    mkdirSync(join(folder, "bun.lock"));
    writeFileSync(join(folder, "bun.lock", "x"), "x");
    const text = "{ é }\r\n";
    const exit = await withStore(
      root,
      Effect.gen(function* () {
        const store = yield* TreeStore;
        const diff = yield* TreeDiff;
        return yield* Effect.forEach([link, folder], (dir) =>
          Effect.gen(function* () {
            const tree = yield* store.withFile(
              yield* store.snapshot(dir, EMPTY_TREE),
              "bun.lock",
              text,
            );
            const paths = yield* diff.pathsOf(tree);
            return { paths, entries: yield* diff.entriesAt(tree, paths, 100) };
          }),
        );
      }),
    );
    if (Exit.isFailure(exit)) throw new Error(JSON.stringify(exit));
    for (const { paths, entries: found } of exit.value) {
      expect(paths).toEqual(["a.txt", "bun.lock"]);
      expect(found.get("bun.lock")).toEqual({
        kind: "file",
        size: Buffer.byteLength(text),
        content: Buffer.from(text),
      });
    }
    expect(readFileSync(outside, "utf8")).toBe("untouched");
  });

  it("takes away what is at the path, whatever it is, for no text", async () => {
    const root = fresh();
    const dir = join(root, "work");
    write(dir, { "a.txt": "a", "bun.lock/x": "x", "sub/bun.lock": "s" });
    const exit = await withStore(
      root,
      Effect.gen(function* () {
        const store = yield* TreeStore;
        const diff = yield* TreeDiff;
        const without = yield* store.withFile(
          yield* store.snapshot(dir, EMPTY_TREE),
          "bun.lock",
          null,
        );
        const again = yield* store.withFile(without, "bun.lock", null);
        return { paths: yield* diff.pathsOf(without), isSame: again === without };
      }),
    );
    if (Exit.isFailure(exit)) throw new Error(JSON.stringify(exit));
    expect(exit.value).toEqual({ paths: ["a.txt", "sub/bun.lock"], isSame: true });
  });
});

describe("TreeStore: boundaries found by mutation", () => {
  const message = <A>(exit: Exit.Exit<A, TreeError>) =>
    Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
      ? (exit.cause.reasons[0].error as TreeError).message
      : "";

  it("names its error and its service", async () => {
    const { TreeError: Error_ } = await import("../../src/tree/store.ts");
    expect(new Error_({ kind: "BadTree", message: "m" })._tag).toBe("TreeError");
    expect(TreeStore.key).toBe("fcktory/tree/TreeStore");
  });

  it("says which tree, directory or entries it refused, and passes git's own words on", async () => {
    const root = fresh();
    const bad = await withStore(
      root,
      Effect.flatMap(TreeStore, (store) => store.materialize("HEAD", join(root, "x"))),
    );
    expect(message(bad)).toBe("not a tree name: HEAD");
    const full = join(root, "full");
    write(full, { "k.txt": "k" });
    const notEmpty = await withStore(
      root,
      Effect.flatMap(TreeStore, (store) => store.materialize(EMPTY_TREE, full)),
    );
    expect(message(notEmpty)).toBe(`${full} is not empty`);
    const work = join(root, "work");
    mkdirSync(join(work, "a/.git"), { recursive: true });
    mkdirSync(join(work, "b/.git"), { recursive: true });
    const nested = await withStore(
      root,
      Effect.flatMap(TreeStore, (store) => store.snapshot(work, EMPTY_TREE)),
    );
    expect(message(nested)).toBe("repositories inside the work tree: a/.git, b/.git");
    const missing = await withStore(
      root,
      Effect.flatMap(TreeStore, (store) => store.materialize("1".repeat(40), join(root, "y"))),
    );
    expect(message(missing)).toMatch(/^git read-tree: fatal: /);
    expect(message(missing)).not.toMatch(/Command failed|\n$/);
  });

  it("leaves the mode of what a tree's symlink points at alone", async () => {
    const root = fresh();
    const outside = join(root, "outside");
    mkdirSync(outside, { mode: 0o700 });
    chmodSync(outside, 0o700);
    const source = join(root, "source");
    write(source, { "a.txt": "a\n" });
    symlinkSync(outside, join(source, "link"));
    value(
      await withStore(
        root,
        Effect.gen(function* () {
          const store = yield* TreeStore;
          yield* store.materialize(yield* store.snapshot(source, EMPTY_TREE), join(root, "out"));
        }),
        { groupWritable: true },
      ),
    );
    expect(lstatSync(outside).mode & 0o7777).toBe(0o700);
  });
});

describe("TreeStore against a box that plants traps (audit 3a-1 R2)", () => {
  it("refuses a repository whose .git is spelled in capitals", async () => {
    const root = fresh();
    const work = join(root, "work");
    write(work, { "a.txt": "a\n" });
    const exit = await withStore(
      root,
      Effect.gen(function* () {
        const store = yield* TreeStore;
        const base = yield* store.snapshot(work, EMPTY_TREE);
        mkdirSync(join(work, "sub/.GIT"), { recursive: true });
        writeFileSync(join(work, "sub/hidden.txt"), "h\n");
        return yield* store.snapshot(work, base);
      }),
    );
    expect(failureKind(exit)).toBe("NestedRepository");
  });

  it.each([".gitignore", "sub/.gitignore", "pipe"])(
    "refuses a FIFO at %j instead of hanging git",
    async (path) => {
      const root = fresh();
      const work = join(root, "work");
      write(work, { "a.txt": "a\n", "sub/b.txt": "b\n" });
      plantFifo(join(work, path));
      const exit = await withStore(
        root,
        Effect.flatMap(TreeStore, (store) => store.snapshot(work, EMPTY_TREE)),
      );
      expect(failureKind(exit)).toBe("SpecialFile");
    },
  );

  it("stops a git call that runs past its time", async () => {
    const root = fresh();
    const work = join(root, "work");
    // Enough files that no git call over them ends within 1 ms on any machine.
    write(
      work,
      Object.fromEntries(
        Array.from({ length: 2000 }, (_, n) => [`d${n % 40}/f${n}.txt`, `${n}\n`]),
      ),
    );
    const exit = await withStore(
      root,
      Effect.flatMap(TreeStore, (store) => store.snapshot(work, EMPTY_TREE)),
      { gitTimeoutMs: 1 },
    );
    expect(failureKind(exit)).toBe("GitFailed");
    const error =
      Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
        ? exit.cause.reasons[0].error
        : undefined;
    expect((error as TreeError | undefined)?.message).toMatch(/: stopped after 1 ms$/);
  });
});

describe("TreeStore errors after the round-2 fixes: boundaries found by mutation", () => {
  const message = <A>(exit: Exit.Exit<A, TreeError>) =>
    Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
      ? (exit.cause.reasons[0].error as TreeError).message
      : "";

  it("names the special files it refused", async () => {
    const root = fresh();
    const work = join(root, "work");
    write(work, { "a.txt": "a\n" });
    plantFifo(join(work, "p1"));
    plantFifo(join(work, "p2"));
    const exit = await withStore(
      root,
      Effect.flatMap(TreeStore, (store) => store.snapshot(work, EMPTY_TREE)),
    );
    expect(message(exit)).toBe("not a file, directory or symlink: p1, p2");
  });

  it("keeps git's words out when git fails reading the work tree", async () => {
    const root = fresh();
    const work = join(root, "work");
    write(work, { "a.txt": "a\n", "secret-name.txt": "s\n" });
    chmodSync(join(work, "secret-name.txt"), 0o000);
    const exit = await withStore(
      root,
      Effect.flatMap(TreeStore, (store) => store.snapshot(work, EMPTY_TREE)),
    );
    chmodSync(join(work, "secret-name.txt"), 0o600);
    expect(failureKind(exit)).toBe("GitFailed");
    expect(message(exit)).toMatch(/^git add: exit \d+$/);
  });
});

describe("TreeStore limits on what a box left (audit 3a-1 N3)", () => {
  const snapshotWith = (
    root: string,
    work: string,
    limits: Partial<NonNullable<Parameters<typeof treeStoreLayer>[0]["snapshotLimits"]>>,
    extra: Partial<Parameters<typeof treeStoreLayer>[0]> = {},
  ) =>
    withStore(
      root,
      Effect.flatMap(TreeStore, (store) => store.snapshot(work, EMPTY_TREE)),
      {
        snapshotLimits: { maxEntries: 1000, maxBytes: 1 << 20, maxMs: 60_000, ...limits },
        ...extra,
      },
    );

  it("takes a tree of exactly as many entries as allowed, and refuses one more", async () => {
    const root = fresh();
    const work = join(root, "work");
    // Three entries: a directory and two files in it.
    write(work, { "d/a.txt": "a\n", "d/b.txt": "b\n" });
    expect(value(await snapshotWith(root, work, { maxEntries: 3 }))).toMatch(/^[0-9a-f]{40}$/);
    const over = await snapshotWith(root, work, { maxEntries: 2 });
    expect(failureKind(over)).toBe("OverLimit");
    expect(messageOf(over)).toBe("more than 2 entries in the work tree");
  });

  it("takes files of exactly as many bytes as allowed, and refuses one byte more", async () => {
    const root = fresh();
    const work = join(root, "work");
    write(work, { "a.txt": "12345", "sub/b.txt": "67890" });
    expect(value(await snapshotWith(root, work, { maxBytes: 10 }))).toMatch(/^[0-9a-f]{40}$/);
    const over = await snapshotWith(root, work, { maxBytes: 9 });
    expect(failureKind(over)).toBe("OverLimit");
    expect(messageOf(over)).toBe("more than 9 bytes in the work tree");
  });

  it("counts a symlink's own size, never what it points to", async () => {
    const root = fresh();
    const work = join(root, "work");
    write(work, { "a.txt": "1" });
    write(root, { "big.txt": "x".repeat(1000) });
    symlinkSync(join(root, "big.txt"), join(work, "link"));
    expect(
      value(await snapshotWith(root, work, { maxBytes: 1 + join(root, "big.txt").length })),
    ).toMatch(/^[0-9a-f]{40}$/);
  });

  it("refuses a snapshot that takes longer than allowed", async () => {
    const root = fresh();
    const work = join(root, "work");
    write(work, { "a.txt": "a\n" });
    const slow = await snapshotWith(
      root,
      work,
      { maxMs: 50 },
      { openForReading: () => Effect.sleep(2000) },
    );
    expect(failureKind(slow)).toBe("OverLimit");
    expect(messageOf(slow)).toBe("the snapshot took longer than 50 ms");
  });
});

describe("TreeDiff.filesAt (what a council's quotes are looked for in)", () => {
  const BIG = { each: 1 << 20, all: 1 << 20 };
  const run = async <A>(root: string, use: Effect.Effect<A, TreeError, TreeStore | TreeDiff>) =>
    value(await withStore(root, use));
  const names = ["b.ts", "dir/日本 a.ts", "-rf", ":(glob)*", "dir", "link", "gone", ".git/config"];

  it("reads the files named, from the tree alone", async () => {
    const root = fresh();
    const dir = join(root, "work");
    const files = { "a.ts": "not asked", "b.ts": "b\n", "dir/日本 a.ts": "あ\n" };
    write(dir, { ...files, "-rf": "dash", ":(glob)*": "magic" });
    chmodSync(join(dir, "b.ts"), 0o755);
    symlinkSync("b.ts", join(dir, "link"));
    const found = await run(
      root,
      Effect.gen(function* () {
        const tree = yield* (yield* TreeStore).snapshot(dir, EMPTY_TREE);
        rmSync(dir, { recursive: true });
        return yield* (yield* TreeDiff).filesAt(tree, names, BIG);
      }),
    );
    expect(Object.fromEntries(found)).toEqual({
      "b.ts": "b\n",
      "dir/日本 a.ts": "あ\n",
      "-rf": "dash",
      ":(glob)*": "magic",
    });
  });

  it("leaves out one too big, and those there is no room for", async () => {
    const root = fresh();
    const dir = join(root, "work");
    write(dir, { a: "12345", b: "123456", c: "1234", d: "1" });
    const read = (each: number, all: number) =>
      run(
        root,
        Effect.gen(function* () {
          const tree = yield* (yield* TreeStore).snapshot(dir, EMPTY_TREE);
          const found = yield* (yield* TreeDiff).filesAt(tree, ["d", "c", "b", "a"], { each, all });
          return [...found.keys()];
        }),
      );
    expect(await read(5, 100)).toEqual(["a", "c", "d"]);
    expect(await read(6, 9)).toEqual(["a", "c"]);
    expect(await read(6, 10)).toEqual(["a", "c", "d"]);
    expect(await read(0, 0)).toEqual([]);
  });

  it("takes no name that is not UTF-8 for one that is, and splits none at what looks like a NUL", async () => {
    const root = fresh();
    const dir = join(root, "work");
    write(dir, { a: "good" });
    const bad = "bad \uFFFD";
    const found = await run(
      root,
      Effect.gen(function* () {
        const store = yield* TreeStore;
        yield* store.snapshot(dir, EMPTY_TREE);
        const git = (args: ReadonlyArray<string>, input: Buffer | string) =>
          execFileSync("git", ["--git-dir", join(root, "trees.git"), ...args], { input })
            .toString()
            .trim();
        const sha = git(["hash-object", "-w", "--stdin"], "text");
        const entry = (name: Buffer) =>
          Buffer.concat([Buffer.from(`100644 blob ${sha}\t`), name, Buffer.from([0])]);
        const tree = git(
          ["mktree", "-z"],
          Buffer.concat([
            entry(Buffer.from("a\tb")),
            entry(Buffer.from([...Buffer.from("bad "), 0xff])),
          ]),
        );
        return yield* (yield* TreeDiff).filesAt(
          tree,
          [
            bad,
            `${bad} [hex:${Buffer.from([...Buffer.from("bad "), 0xff]).toString("hex")}]`,
            "a\tb",
          ],
          BIG,
        );
      }),
    );
    expect([...found]).toEqual([["a\tb", "text"]]);
  });

  it("takes nothing for a tree but its name", async () => {
    const asked = Effect.flatMap(TreeDiff, (diff) => diff.filesAt("HEAD", ["a"], BIG));
    expect(failureKind(await withStore(fresh(), asked))).toBe("BadTree");
  });
});

describe("TreeDiff.entriesAt (what a repository's rules are read with)", () => {
  const LIMIT = 8;
  /** What each of `paths` is in the tree `make` leaves in a fresh store. */
  const read = async (
    make: (dir: string, git: (args: ReadonlyArray<string>, input?: string) => string) => void,
    paths: ReadonlyArray<string>,
    plant?: (git: (args: ReadonlyArray<string>, input?: string) => string) => string,
  ) => {
    const root = fresh();
    const dir = join(root, "work");
    mkdirSync(dir);
    const git = (args: ReadonlyArray<string>, input = "") =>
      execFileSync("git", ["--git-dir", join(root, "trees.git"), ...args], { input })
        .toString()
        .trim();
    make(dir, git);
    return value(
      await withStore(
        root,
        Effect.gen(function* () {
          const sealed = yield* (yield* TreeStore).snapshot(dir, EMPTY_TREE);
          rmSync(dir, { recursive: true });
          const tree = plant === undefined ? sealed : plant(git);
          return yield* (yield* TreeDiff).entriesAt(tree, paths, LIMIT);
        }),
      ),
    );
  };
  const file = (text: string) => ({
    kind: "file",
    size: Buffer.byteLength(text),
    content: Buffer.from(text),
  });

  it("tells a file, an executable, a link and a folder apart, and a path that is not there", async () => {
    const found = await read(
      (dir) => {
        write(dir, {
          "A.md": "a",
          "docs/V.md": "deep",
          "-n.md": "dash",
          run: "x",
          "other.md": "o",
        });
        chmodSync(join(dir, "run"), 0o755);
        symlinkSync("./A.md", join(dir, "link"));
      },
      ["A.md", "a.md", "docs/V.md", "-n.md", "run", "link", "docs", "gone", "link/A.md"],
    );
    expect(Object.fromEntries(found)).toEqual({
      "A.md": file("a"),
      "docs/V.md": file("deep"),
      "-n.md": file("dash"),
      run: file("x"),
      link: { kind: "link", target: "./A.md" },
      docs: { kind: "other" },
    });
  });

  it("keeps the bytes as they are, those that are no UTF-8 too", async () => {
    const bytes = Buffer.from([0xef, 0xbb, 0xbf, 0xff, 0, 0x0a]);
    const found = await read((dir) => writeFileSync(join(dir, "A.md"), bytes), ["A.md"]);
    expect(found.get("A.md")).toEqual({ kind: "file", size: 6, content: bytes });
  });

  it("gives the size alone of a file past the limit, and reads the others", async () => {
    const found = await read(
      (dir) => write(dir, { big: "123456789", fits: "12345678", last: "z" }),
      ["big", "fits", "last"],
    );
    expect(Object.fromEntries(found)).toStrictEqual({
      big: { kind: "file", size: 9 },
      fits: file("12345678"),
      last: file("z"),
    });
  });

  it("reads no link whose target is longer than the limit, and takes a submodule for neither", async () => {
    const found = await read(
      () => undefined,
      ["long", "sub"],
      (git) => {
        const blob = git(["hash-object", "-w", "--stdin"], "123456789");
        return git(
          ["mktree", "-z", "--missing"],
          [`120000 blob ${blob}\tlong`, `160000 commit ${"1".repeat(40)}\tsub`, ""].join("\0"),
        );
      },
    );
    expect(Object.fromEntries(found)).toEqual({ long: { kind: "other" }, sub: { kind: "other" } });
  });

  it("fails for a tree that is not there, which is no tree without the path", async () => {
    const ask = (tree: string) =>
      Effect.flatMap(TreeDiff, (diff) => diff.entriesAt(tree, ["A.md"], LIMIT));
    expect(failureKind(await withStore(fresh(), ask("HEAD")))).toBe("BadTree");
    expect(failureKind(await withStore(fresh(), ask("1".repeat(40))))).toBe("GitFailed");
    expect([...value(await withStore(fresh(), ask(EMPTY_TREE)))]).toEqual([]);
  });
});

describe("TreeDiff.pathsOf (what a tree's dependencies are judged by)", () => {
  it("names every file, link and submodule at any depth as the tree has it, no folder", async () => {
    const root = fresh();
    const dir = join(root, "work");
    write(dir, { "a/b/c.txt": "", "名 前\n.ts": "" });
    symlinkSync("a", join(dir, "link"));
    const git = (args: ReadonlyArray<string>, input = "") =>
      execFileSync("git", ["--git-dir", join(root, "trees.git"), ...args], { input })
        .toString()
        .trim();
    const [sealed, both] = value(
      await withStore(
        root,
        Effect.gen(function* () {
          const diff = yield* TreeDiff;
          const tree = yield* (yield* TreeStore).snapshot(dir, EMPTY_TREE);
          // Two names a Mac's disk takes for one.
          const blob = git(["hash-object", "-w", "--stdin"], "x");
          const twins = git(["mktree"], `100644 blob ${blob}\tA.txt\n100644 blob ${blob}\ta.txt\n`);
          return [yield* diff.pathsOf(tree), yield* diff.pathsOf(twins)] as const;
        }),
      ),
    );
    expect(sealed.toSorted()).toEqual(["a/b/c.txt", "link", "名 前\n.ts"]);
    expect(both).toEqual(["A.txt", "a.txt"]);
    const none = await withStore(
      root,
      Effect.flatMap(TreeDiff, (diff) => diff.pathsOf("HEAD")),
    );
    expect(failureKind(none)).toBe("BadTree");
  });
});

describe("TreeStore.changedFiles (what the secret scan reads)", () => {
  it("reads the added, changed and retyped files of a tree against its base, symlinks as their target", async () => {
    const root = fresh();
    const files = value(
      await withStore(
        root,
        Effect.gen(function* () {
          const store = yield* TreeStore;
          const seed = join(root, "seed");
          write(seed, { "same.txt": "s\n", "edit.txt": "old\n", "gone.txt": "g\n", kind: "k\n" });
          const base = yield* store.snapshot(seed, EMPTY_TREE);
          const work = join(root, "work");
          yield* store.materialize(base, work);
          writeFileSync(join(work, "edit.txt"), "new\n");
          rmSync(join(work, "gone.txt"));
          rmSync(join(work, "kind"));
          symlinkSync("same.txt", join(work, "kind"));
          write(work, { "dir/added.txt": "added\n" });
          writeFileSync(join(work, "bin"), Buffer.from([0, 0xff, 0x41, 0x0a]));
          const tree = yield* store.snapshot(work, base);
          return yield* (yield* TreeDiff).changedFiles(base, tree, 1 << 20);
        }),
      ),
    );
    expect(files).toEqual([
      { path: "bin", content: Buffer.from([0, 0xff, 0x41, 0x0a]).toString("latin1") },
      { path: "dir/added.txt", content: "added\n" },
      { path: "edit.txt", content: "new\n" },
      { path: "kind", content: "same.txt" },
    ]);
  });

  it("reads exactly as many bytes as allowed, and refuses one more", async () => {
    const root = fresh();
    const read = (max: number) =>
      withStore(
        root,
        Effect.gen(function* () {
          const store = yield* TreeStore;
          const seed = join(root, `seed-${max}`);
          write(seed, { "a.txt": "12345", "b.txt": "678" });
          const tree = yield* store.snapshot(seed, EMPTY_TREE);
          return yield* (yield* TreeDiff).changedFiles(EMPTY_TREE, tree, max);
        }),
      );
    expect(value(await read(8)).map(({ path }) => path)).toEqual(["a.txt", "b.txt"]);
    const over = await read(7);
    expect(failureKind(over)).toBe("OverLimit");
    expect(messageOf(over)).toBe("the changed files hold more than 7 bytes");
  });

  it("refuses names that are not trees before calling git", async () => {
    const root = fresh();
    const exit = await withStore(
      root,
      Effect.flatMap(TreeDiff, (diff) => diff.changedFiles("HEAD", EMPTY_TREE, 10)),
    );
    expect(failureKind(exit)).toBe("BadTree");
  });
});

describe("TreeStore against a hostile work tree (audit 3a-4 B5, B6, N1, N3)", () => {
  it("refuses a tree deeper than a path can name as OverLimit, not a git failure (B5)", async () => {
    const root = fresh();
    const work = join(root, "work");
    let dir = work;
    mkdirSync(dir, { recursive: true });
    // Built relative to the last level, so the whole path may pass PATH_MAX.
    const cwd = process.cwd();
    try {
      process.chdir(work);
      // Past PATH_MAX, two bytes a level: 1024 on the Mac (where deep trees are slow to
      // make), 4096 on Linux.
      const levels = process.platform === "darwin" ? 600 : 2100;
      for (let level = 0; level < levels; level += 1) {
        mkdirSync("a");
        process.chdir("a");
      }
    } finally {
      process.chdir(cwd);
    }
    dir = work;
    const exit = await withStore(
      root,
      Effect.flatMap(TreeStore, (store) => store.snapshot(dir, EMPTY_TREE)),
    );
    expect(failureKind(exit)).toBe("OverLimit");
    expect(messageOf(exit)).toBe("a path in the work tree is longer than the system allows");
    // The test's own clean-up cannot name the deepest levels either.
    execFileSync("rm", ["-rf", work]);
  });

  it("refuses a long name right below a directory that is just short enough as OverLimit (3a-4 R2-N1)", async () => {
    const root = fresh();
    const work = join(root, "work");
    mkdirSync(work, { recursive: true });
    const pathMax = process.platform === "darwin" ? 1024 : 4096;
    // The directory itself can be read (under PATH_MAX); the file's whole path cannot.
    const levels = Math.floor((pathMax - 100 - work.length) / 2);
    const cwd = process.cwd();
    try {
      process.chdir(work);
      for (let level = 0; level < levels; level += 1) {
        mkdirSync("a");
        process.chdir("a");
      }
      writeFileSync("f".repeat(200), "x");
    } finally {
      process.chdir(cwd);
    }
    const exit = await withStore(
      root,
      Effect.flatMap(TreeStore, (store) => store.snapshot(work, EMPTY_TREE)),
    );
    expect(failureKind(exit)).toBe("OverLimit");
    expect(messageOf(exit)).toBe("a path in the work tree is longer than the system allows");
    execFileSync("rm", ["-rf", work]);
  });

  it("stops walking a tree once the snapshot's time is up, not after the walk (B6)", async () => {
    const root = fresh();
    const work = join(root, "work");
    for (let i = 0; i < 3000; i += 1) write(work, { [`d${i}/f`]: "x" });
    const started = Date.now();
    const exit = await withStore(
      root,
      Effect.flatMap(TreeStore, (store) => store.snapshot(work, EMPTY_TREE)),
      { snapshotLimits: { maxEntries: 1_000_000, maxBytes: 1 << 30, maxMs: 1 } },
    );
    expect(failureKind(exit)).toBe("OverLimit");
    expect(messageOf(exit)).toBe("the snapshot took longer than 1 ms");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("lists the paths a tree deleted, for the protected paths (N3)", async () => {
    const root = fresh();
    const deleted = value(
      await withStore(
        root,
        Effect.gen(function* () {
          const store = yield* TreeStore;
          const seed = join(root, "seed");
          write(seed, { "keep.txt": "k", ".github/ci.yml": "c", "gone/x.txt": "x" });
          const base = yield* store.snapshot(seed, EMPTY_TREE);
          rmSync(join(seed, ".github"), { recursive: true });
          rmSync(join(seed, "gone"), { recursive: true });
          const tree = yield* store.snapshot(seed, base);
          return yield* (yield* TreeDiff).deletedPaths(base, tree);
        }),
      ),
    );
    expect(deleted).toEqual([".github/ci.yml", "gone/x.txt"]);
  });

  it("fails closed on a maxBytes that is not a byte count (N1)", async () => {
    const root = fresh();
    const exit = await withStore(
      root,
      Effect.gen(function* () {
        const seed = join(root, "seed");
        write(seed, { "a.txt": "a" });
        const tree = yield* (yield* TreeStore).snapshot(seed, EMPTY_TREE);
        return yield* (yield* TreeDiff).changedFiles(EMPTY_TREE, tree, Number.NaN);
      }),
    );
    expect(failureKind(exit)).toBe("OverLimit");
  });
});

describe("TreeStore edges (core mutation gaps, 3a-4)", () => {
  it("names a path too long for the system in its refusal", async () => {
    // Covered above by depth; here only the error text of a plain unreadable directory.
    const root = fresh();
    const work = join(root, "work");
    write(work, { "locked/a.txt": "a" });
    chmodSync(join(work, "locked"), 0o000);
    const exit = await withStore(
      root,
      Effect.flatMap(TreeStore, (store) => store.snapshot(work, EMPTY_TREE)),
    );
    chmodSync(join(work, "locked"), 0o700);
    // Not ENAMETOOLONG: an unreadable directory without openForReading is a git failure.
    expect(failureKind(exit)).toBe("GitFailed");
    expect(messageOf(exit)).toMatch(/^cannot read /);
  });

  it("fails closed when the store has lost an object a changed file names (N1)", async () => {
    const root = fresh();
    const exit = await withStore(
      root,
      Effect.gen(function* () {
        const seed = join(root, "seed");
        // Two files, one of them lost: one bad answer is enough to fail.
        write(seed, { "a.txt": "only here\n", "b.txt": "still here\n" });
        const tree = yield* (yield* TreeStore).snapshot(seed, EMPTY_TREE);
        const blob = execFileSync(
          "git",
          ["--git-dir", join(root, "trees.git"), "rev-parse", `${tree}:a.txt`],
          { encoding: "utf8" },
        ).trim();
        rmSync(join(root, "trees.git", "objects", blob.slice(0, 2), blob.slice(2)), {
          force: true,
        });
        return yield* (yield* TreeDiff).changedFiles(EMPTY_TREE, tree, 1 << 20);
      }),
    );
    expect(failureKind(exit)).toBe("GitFailed");
    expect(messageOf(exit)).toBe("git cat-file: unexpected answers");
  });
});

it("pins only trees at safe, immutable pin refs and protects them across GC", async () => {
  const root = fresh();
  const source = join(root, "source");
  write(source, { a: "pinned" });
  const prefix = "refs/fcktory/pins/";
  const ref = prefix + "run.1/42";
  const git = (...args: string[]) =>
    execFileSync("git", ["--git-dir", join(root, "trees.git"), ...args], {
      encoding: "utf8",
    }).trim();
  value(
    await withStore(
      root,
      Effect.gen(function* () {
        const store = yield* TreeStore;
        const tree = yield* store.snapshot(source, EMPTY_TREE);
        for (const name of [
          "refs/heads/main",
          "foo/refs/fcktory/pins/run1/1",
          prefix + "a..b/1",
          prefix + "a\n/1",
          prefix + "a/1/2",
          prefix + "a.lock/1",
          prefix + "a/0",
          prefix + "a/-1",
          prefix + ".hidden/1",
          prefix + "a./1",
          prefix + "a/1\n",
        ]) {
          const exit = yield* Effect.exit(store.pin(name, tree));
          expect(failureKind(exit)).toBe("BadRef");
          expect(messageOf(exit)).toBe("invalid pin ref");
        }
        for (const sha of ["HEAD", "0".repeat(40)]) {
          expect(Exit.isFailure(yield* Effect.exit(store.pin(ref, sha)))).toBe(true);
        }
        const blobExit = yield* Effect.exit(store.pin(ref, git("rev-parse", tree + ":a")));
        expect(failureKind(blobExit)).toBe("BadTree");
        expect(messageOf(blobExit)).toBe("pin target is not a tree");
        yield* store.pin(ref, tree);
        yield* store.pin(ref, tree);
        write(source, { a: "other" });
        const other = yield* store.snapshot(source, tree);
        expect(Exit.isFailure(yield* Effect.exit(store.pin(ref, other)))).toBe(true);
        git("gc", "--prune=now", "--quiet");
        expect(git("rev-parse", ref)).toBe(tree);
        expect(git("show", tree + ":a")).toBe("pinned");
      }),
    ),
  );
});

describe("M3 B1/N4: immutable pin retries", () => {
  it("never treats a symbolic ref as its own pin, even on the same object", async () => {
    const root = fresh();
    const git = (...args: string[]) =>
      execFileSync("git", ["--git-dir", join(root, "trees.git"), ...args], {
        encoding: "utf8",
      }).trim();
    const prefix = "refs/fcktory/pins/test/";
    const pin = (name: string) =>
      withStore(
        root,
        TreeStore.use((s) => s.pin(prefix + name, EMPTY_TREE)),
      );
    value(await pin("1"));
    git("symbolic-ref", prefix + "2", prefix + "1");
    expect(failureKind(await pin("2"))).toMatch(/^(BadRef|GitFailed)$/);
    expect(git("symbolic-ref", prefix + "2")).toBe(prefix + "1");
    git("symbolic-ref", prefix + "3", prefix + "4");
    expect(failureKind(await pin("3"))).toMatch(/^(BadRef|GitFailed)$/);
    expect(git("symbolic-ref", prefix + "3")).toBe(prefix + "4");
  });
  it("reports the original update-ref error when the pin cannot be created", async () => {
    const root = fresh();
    const ref = "refs/fcktory/pins/run/2";
    const exit = await withStore(
      root,
      Effect.gen(function* () {
        const store = yield* TreeStore;
        write(join(root, "trees.git"), { [ref + ".lock"]: "" });
        yield* store.pin(ref, EMPTY_TREE);
      }),
    );
    expect(failureKind(exit)).toBe("GitFailed");
    expect(messageOf(exit)).toContain("git update-ref:");
    expect(messageOf(exit)).toContain("lock");
  });
  it("pins the empty tree at the safe integer limit and rejects invalid components", async () => {
    const root = fresh();
    const pin = (suffix: string) =>
      withStore(
        root,
        TreeStore.use((s) => s.pin("refs/fcktory/pins/" + suffix, EMPTY_TREE)),
      );
    for (const suffix of [
      "a.LOCK/1",
      "a.Lock/1",
      "a/9007199254740992",
      "a/01",
      "a/1x",
      "a:/1",
      "a\t/1",
      "a/1/",
      "a".repeat(129) + "/1",
    ]) {
      expect(failureKind(await pin(suffix))).toBe("BadRef");
    }
    const suffix = "a".repeat(128) + "/9007199254740991";
    value(await pin(suffix));
    value(await pin(suffix));
    expect(
      execFileSync(
        "git",
        ["--git-dir", join(root, "trees.git"), "rev-parse", "refs/fcktory/pins/" + suffix],
        { encoding: "utf8" },
      ).trim(),
    ).toBe(EMPTY_TREE);
  });

  it("materializes the empty tree object on disk when pinning it in a fresh bare repo", async () => {
    const root = fresh();
    const ref = "refs/fcktory/pins/run-empty/1";
    value(
      await withStore(
        root,
        TreeStore.use((s) => s.pin(ref, EMPTY_TREE)),
      ),
    );
    const git = (...args: string[]) =>
      execFileSync("git", ["--git-dir", join(root, "trees.git"), ...args], {
        encoding: "utf8",
      }).trim();
    expect(git("rev-parse", ref)).toBe(EMPTY_TREE);
    expect(() => git("fsck", "--strict")).not.toThrow();
  });
});

describe("TreeDiff gate helpers (treeChanges, readBlobs, unifiedDiff)", () => {
  it("reports added, modified, deleted, renamed, and binary entries with line counts", async () => {
    const root = fresh();
    const result = value(
      await withStore(
        root,
        Effect.gen(function* () {
          const store = yield* TreeStore;
          const diff = yield* TreeDiff;
          const baseDir = join(root, "base");
          const body = Array.from({ length: 10 }, (_, i) => `line-${i}`).join("\n") + "\n";
          write(baseDir, {
            "edit.ts": "export const a = 1;\n",
            "gone.ts": "export const g = 1;\n",
            "move-old.ts": body,
          });
          const base = yield* store.snapshot(baseDir, EMPTY_TREE);
          const nextDir = join(root, "next");
          yield* store.materialize(base, nextDir);
          writeFileSync(join(nextDir, "edit.ts"), "export const a = 2;\nexport const b = 3;\n");
          rmSync(join(nextDir, "gone.ts"));
          rmSync(join(nextDir, "move-old.ts"));
          writeFileSync(join(nextDir, "move-new.ts"), body);
          writeFileSync(join(nextDir, "bin.dat"), Buffer.from([0, 1, 2, 3, 0xff]));
          const next = yield* store.snapshot(nextDir, base);

          const same = yield* diff.treeChanges(base, base);
          const changes = yield* diff.treeChanges(base, next);
          const blobs = yield* diff.readBlobs(
            changes.flatMap((c) =>
              [c.oldBlob, c.newBlob].filter((s): s is string => s !== undefined),
            ),
            12,
          );
          const sameDiff = yield* diff.unifiedDiff(base, base, 1024);
          return { same, changes, blobs, sameDiff };
        }),
      ),
    );

    expect(result.same).toEqual([]);
    expect(result.sameDiff).toEqual({ bytes: Buffer.alloc(0), truncated: false });
    expect(result.changes).toMatchObject([
      { status: "added", path: "bin.dat", binary: true },
      { status: "modified", path: "edit.ts", addedLines: 2, deletedLines: 1, binary: false },
      { status: "deleted", path: "gone.ts", addedLines: 0, deletedLines: 1, binary: false },
      {
        status: "renamed",
        oldPath: "move-old.ts",
        path: "move-new.ts",
        addedLines: 0,
        deletedLines: 0,
        binary: false,
      },
    ]);
    const bin = result.changes.find((c) => c.path === "bin.dat")!;
    expect(bin.addedLines).toBeUndefined();
    expect(bin.deletedLines).toBeUndefined();
    expect(bin.byteSize).toBe(5);
    const moved = result.changes.find((c) => c.path === "move-new.ts")!;
    // move-old/new body exceeds 12 bytes -> null (oversized), bin.dat is 5 bytes -> string
    expect(result.blobs.get(moved.newBlob!)).toBeNull();
    expect(result.blobs.get(bin.newBlob!)).toBeTypeOf("string");
  });

  it("truncates unifiedDiff on every 1/2/3/4-byte UTF-8 boundary, handles 1 MiB, and stops streaming early (B6, N2)", async () => {
    const root = fresh();
    const out = value(
      await withStore(
        root,
        Effect.gen(function* () {
          const store = yield* TreeStore;
          const diff = yield* TreeDiff;
          const d1 = join(root, "d1");
          const d2 = join(root, "d2");
          write(d1, { "doc.md": "a\n" });
          write(d2, { "doc.md": "a\ncafé あいう 🚀 end\n" });
          const t1 = yield* store.snapshot(d1, EMPTY_TREE);
          const t2 = yield* store.snapshot(d2, t1);
          const full = yield* diff.unifiedDiff(t1, t2, 4096);
          const cuts: Array<{
            readonly limit: number;
            readonly bytes: Buffer;
            readonly truncated: boolean;
          }> = [];
          for (let limit = 0; limit <= full.bytes.length; limit += 1) {
            const c = yield* diff.unifiedDiff(t1, t2, limit);
            cuts.push({ limit, ...c });
          }

          // 1 MiB boundary + bounded streaming (N2)
          const bigDir = join(root, "big");
          write(bigDir, { "big.txt": `${"0123456789abcdef\n".repeat(70_000)}` });
          const bigTree = yield* store.snapshot(bigDir, EMPTY_TREE);
          const at1MiB = yield* diff.unifiedDiff(EMPTY_TREE, bigTree, 1 << 20);
          return { full, cuts, at1MiB };
        }),
      ),
    );
    expect(out.full.truncated).toBe(false);
    for (const c of out.cuts) {
      expect(c.truncated).toBe(c.limit < out.full.bytes.length);
      expect(c.bytes.length).toBeLessThanOrEqual(c.limit);
      expect(c.bytes.toString("utf8")).not.toContain("\uFFFD");
      expect(out.full.bytes.subarray(0, c.bytes.length).equals(c.bytes)).toBe(true);
    }
    expect(out.at1MiB.truncated).toBe(true);
    expect(out.at1MiB.bytes.length).toBeLessThanOrEqual(1 << 20);
    expect(out.at1MiB.bytes.toString("utf8")).not.toContain("\uFFFD");

    expect(
      failureKind(
        await withStore(
          root,
          TreeDiff.use((d) => d.treeChanges("HEAD", EMPTY_TREE)),
        ),
      ),
    ).toBe("BadTree");
    expect(
      failureKind(
        await withStore(
          root,
          TreeDiff.use((d) => d.readBlobs([], -1)),
        ),
      ),
    ).toBe("OverLimit");
    expect(
      failureKind(
        await withStore(
          root,
          TreeDiff.use((d) => d.unifiedDiff(EMPTY_TREE, EMPTY_TREE, -1)),
        ),
      ),
    ).toBe("OverLimit");
  });

  it("keeps distinct non-UTF-8 paths without colliding and flags nonUtf8Path (B8)", async () => {
    const root = fresh();
    const gitDir = join(root, "trees.git");
    const changes = value(
      await withStore(
        root,
        Effect.gen(function* () {
          const diff = yield* TreeDiff;
          const blobSha = execFileSync(
            "git",
            ["--git-dir", gitDir, "hash-object", "-w", "--stdin"],
            {
              input: "body\n",
              encoding: "utf8",
            },
          ).trim();
          const treeSha = execFileSync("git", ["--git-dir", gitDir, "mktree", "-z"], {
            input: Buffer.concat([
              Buffer.from(`100644 blob ${blobSha}\t`),
              Buffer.from([0x78, 0xfe, 0x2e, 0x6d, 0x64, 0x00]),
              Buffer.from(`100644 blob ${blobSha}\t`),
              Buffer.from([0x78, 0xff, 0x2e, 0x6d, 0x64, 0x00]),
            ]),
            encoding: "utf8",
          }).trim();
          return yield* diff.treeChanges(treeSha, EMPTY_TREE);
        }),
      ),
    );
    expect(changes).toHaveLength(2);
    expect(changes[0]!.path).not.toBe(changes[1]!.path);
    expect(changes.every((c) => c.nonUtf8Path === true)).toBe(true);
  });

  it("preserves leading U+FEFF (UTF-8 BOM) in filenames without colliding with non-BOM paths (Codex R2 B1/B8)", async () => {
    const root = fresh();
    const gitDir = join(root, "trees.git");
    const changes = value(
      await withStore(
        root,
        Effect.gen(function* () {
          const diff = yield* TreeDiff;
          const blobSha = execFileSync(
            "git",
            ["--git-dir", gitDir, "hash-object", "-w", "--stdin"],
            { input: "doc\n", encoding: "utf8" },
          ).trim();
          const bomSub = execFileSync("git", ["--git-dir", gitDir, "mktree", "-z"], {
            input: Buffer.from(`100644 blob ${blobSha}\ta.md\0`),
            encoding: "utf8",
          }).trim();
          const treeSha = execFileSync("git", ["--git-dir", gitDir, "mktree", "-z"], {
            input: Buffer.concat([
              Buffer.from(`040000 tree ${bomSub}\ttest\0`),
              Buffer.from(`040000 tree ${bomSub}\t`),
              Buffer.from([0xef, 0xbb, 0xbf]),
              Buffer.from("test\0"),
            ]),
            encoding: "utf8",
          }).trim();
          return yield* diff.treeChanges(EMPTY_TREE, treeSha);
        }),
      ),
    );
    expect(changes.map((c) => c.path).sort()).toEqual(["test/a.md", "\uFEFFtest/a.md"]);
    expect(changes.every((c) => c.nonUtf8Path === undefined)).toBe(true);
  });

  it("marks symlinks (added/modified/replaced) and exposes undecorated matchPath for non-UTF-8 paths (#9, #17, #18)", async () => {
    const root = fresh();
    const gitDir = join(root, "trees.git");
    const out = value(
      await withStore(
        root,
        Effect.gen(function* () {
          const store = yield* TreeStore;
          const diff = yield* TreeDiff;
          const d1 = join(root, "sym1");
          mkdirSync(join(d1, "src"), { recursive: true });
          symlinkSync("./a.ts", join(d1, "src/index.ts"));
          const t1 = yield* store.snapshot(d1, EMPTY_TREE);
          const d2 = join(root, "sym2");
          mkdirSync(join(d2, "src"), { recursive: true });
          mkdirSync(join(d2, "docs"), { recursive: true });
          symlinkSync("./b.ts", join(d2, "src/index.ts"));
          symlinkSync("../.env", join(d2, "docs/readme.md"));
          const t2 = yield* store.snapshot(d2, t1);
          const symChanges = yield* diff.treeChanges(t1, t2);

          const blobSha = execFileSync(
            "git",
            ["--git-dir", gitDir, "hash-object", "-w", "--stdin"],
            { input: "x\n", encoding: "utf8" },
          ).trim();
          const nonUtf8Tree = execFileSync("git", ["--git-dir", gitDir, "mktree", "-z"], {
            input: Buffer.concat([
              Buffer.from(`100644 blob ${blobSha}\tguard_`),
              Buffer.from([0xfe]),
              Buffer.from(".ts\0"),
            ]),
            encoding: "utf8",
          }).trim();
          const nonUtf8Changes = yield* diff.treeChanges(EMPTY_TREE, nonUtf8Tree);
          return { symChanges, nonUtf8Changes };
        }),
      ),
    );
    expect(out.symChanges).toMatchObject([
      { status: "added", path: "docs/readme.md", symlink: true },
      { status: "modified", path: "src/index.ts", symlink: true },
    ]);
    expect(out.nonUtf8Changes).toHaveLength(1);
    expect(out.nonUtf8Changes[0]!.nonUtf8Path).toBe(true);
    expect(out.nonUtf8Changes[0]!.matchPath).toBe("guard_\uFFFD.ts");
  });

  it("tells a file that became a symlink from a symlink that became a file, and reads executables", async () => {
    const root = fresh();
    const changes = value(
      await withStore(
        root,
        Effect.gen(function* () {
          const store = yield* TreeStore;
          const diff = yield* TreeDiff;
          const before = join(root, "before");
          mkdirSync(before);
          writeFileSync(join(before, "to-link"), "x\n");
          symlinkSync("to-link", join(before, "to-file"));
          writeFileSync(join(before, "run.sh"), "echo 1\n");
          chmodSync(join(before, "run.sh"), 0o755);
          const from = yield* store.snapshot(before, EMPTY_TREE);
          const after = join(root, "after");
          mkdirSync(after);
          symlinkSync("to-file", join(after, "to-link"));
          writeFileSync(join(after, "to-file"), "x\n");
          writeFileSync(join(after, "run.sh"), "echo 2\n");
          chmodSync(join(after, "run.sh"), 0o755);
          return yield* diff.treeChanges(from, yield* store.snapshot(after, from));
        }),
      ),
    );
    const of = (path: string) => {
      const { status, symlink, replacedWithNonFile, oldBlob, newBlob } = changes.find(
        (change) => change.path === path,
      )!;
      return {
        status,
        symlink: symlink === true,
        replaced: replacedWithNonFile === true,
        blobs: [oldBlob !== undefined, newBlob !== undefined],
      };
    };
    expect(of("to-link")).toEqual({
      status: "type_changed",
      symlink: true,
      replaced: true,
      blobs: [true, false],
    });
    expect(of("to-file")).toEqual({
      status: "type_changed",
      symlink: true,
      replaced: false,
      blobs: [false, true],
    });
    expect(of("run.sh")).toEqual({
      status: "modified",
      symlink: false,
      replaced: false,
      blobs: [true, true],
    });
  });

  it("reads every change after a rename, and a blob whose name starts with 0", async () => {
    const root = fresh();
    // A blob's name is the SHA-1 of its header and content; one in sixteen starts with 0.
    const zero = Array.from({ length: 1000 }, (_, i) => `v${i}\n`).find((text) =>
      createHash("sha1").update(`blob ${text.length}\0${text}`).digest("hex").startsWith("0"),
    )!;
    const changes = value(
      await withStore(
        root,
        Effect.gen(function* () {
          const store = yield* TreeStore;
          const diff = yield* TreeDiff;
          const moved = "one\ntwo\nthree\nfour\nfive\n";
          const before = join(root, "before");
          mkdirSync(before);
          writeFileSync(join(before, "a.ts"), moved);
          writeFileSync(join(before, "z.ts"), "old\n");
          const from = yield* store.snapshot(before, EMPTY_TREE);
          const after = join(root, "after");
          mkdirSync(after);
          writeFileSync(join(after, "b.ts"), moved);
          writeFileSync(join(after, "z.ts"), zero);
          return yield* diff.treeChanges(from, yield* store.snapshot(after, from));
        }),
      ),
    );
    expect(changes).toMatchObject([
      { status: "renamed", oldPath: "a.ts", path: "b.ts" },
      { status: "modified", path: "z.ts", newBlob: expect.stringMatching(/^0/) },
    ]);
  });

  it("M1: skips git init and does not create scratch when gitDir is already a valid bare sha1 repo", async () => {
    const root = fresh();
    const source = join(root, "source");
    write(source, { "a.txt": "hello\n" });
    const tree = value(
      await withStore(
        root,
        Effect.flatMap(TreeStore, (store) => store.snapshot(source, EMPTY_TREE)),
      ),
    );
    const gitDir = join(root, "trees.git");
    const scratch = join(root, "scratch");
    const configPath = join(gitDir, "config");
    rmSync(scratch, { recursive: true, force: true });
    chmodSync(configPath, 0o400);
    chmodSync(gitDir, 0o500);
    try {
      const changes = value(
        await withStore(
          root,
          Effect.flatMap(TreeDiff, (diff) => diff.treeChanges(EMPTY_TREE, tree)),
        ),
      );
      expect(changes).toHaveLength(1);
      expect(changes[0]?.path).toBe("a.txt");
      expect(existsSync(scratch)).toBe(false);
    } finally {
      chmodSync(gitDir, 0o700);
      chmodSync(configPath, 0o600);
    }
  });

  it("M1: re-initializes gitDir as bare when an existing non-bare .git directory is given", async () => {
    const root = fresh();
    const nonBare = join(root, "non-bare");
    mkdirSync(nonBare, { recursive: true });
    execFileSync("git", ["init", "-q", nonBare]);
    const nonBareGitDir = join(nonBare, ".git");
    const source = join(root, "source");
    write(source, { "b.txt": "ok\n" });
    const exit = await withStore(
      root,
      Effect.flatMap(TreeStore, (store) => store.snapshot(source, EMPTY_TREE)),
      { gitDir: nonBareGitDir },
    );
    expect(value(exit)).toMatch(/^[0-9a-f]{40}$/);
    expect(
      execFileSync("git", ["--git-dir", nonBareGitDir, "rev-parse", "--is-bare-repository"], {
        encoding: "utf8",
      }).trim(),
    ).toBe("true");
  });
});
