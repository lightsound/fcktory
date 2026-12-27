import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { Effect, Layer, Stream } from "effect";
import type { AiExecutor } from "../../src/engine/services.ts";
import {
  type BoxExit,
  type BoxSpec,
  SandboxDriver,
  SandboxError,
} from "../../src/sandbox/types.ts";
import { fixNews, type FixCommand, openFixer, settler } from "../../src/tools/fixer.ts";
import { EMPTY_TREE, TreeDiff, TreeStore, treeStoreLayer } from "../../src/tree/store.ts";

/*
 * The commands that put an AI's work in order, around stand-in boxes: what is taken of what one
 * did, and what is not. Real boxes are in fixer.it.test.ts.
 */

type AiObservation = Parameters<Parameters<AiExecutor["Service"]["run"]>[0]["observe"]>[0];

const root = mkdtempSync(join(tmpdir(), "fck-fixer-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const NODE = process.execPath;

/** What a box does to the folder it works in, and how it ends: exit 0 where it says nothing. */
type Act = (dir: string, spec: BoxSpec) => Partial<BoxExit> | void;

let world = "";
beforeEach(() => {
  world = mkdtempSync(join(root, "world-"));
  mkdirSync(join(world, "checks"));
});

const fmt = (over: Partial<FixCommand> = {}): FixCommand => ({
  id: "fmt",
  label: "整形",
  command: ["node", "fmt.mjs"],
  timeoutMs: 60_000,
  ...over,
});

type Files = Readonly<Record<string, string>>;
const put = (dir: string, files: Files) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
};

const run = <A, E>(
  acts: ReadonlyArray<Act>,
  use: (tools: {
    readonly fixer: Effect.Success<ReturnType<typeof openFixer>>;
    readonly treeOf: (files: Files, prepare?: (dir: string) => void) => Effect.Effect<string>;
    readonly boxes: ReadonlyArray<BoxSpec>;
    readonly files: (tree: string) => Effect.Effect<Files>;
    readonly readers: ReadonlyArray<BoxSpec>;
    readonly withFile: (tree: string, path: string, text: string) => Effect.Effect<string>;
  }) => Effect.Effect<A, E>,
  /** What the box that reads the work prints, in the place of what it read. */
  forged?: Buffer,
  more: Partial<Parameters<typeof openFixer>[0]> = {},
) => {
  const readers: Array<BoxSpec> = [];
  const boxes: Array<BoxSpec> = [];
  const driver = Layer.succeed(SandboxDriver, {
    name: "mac-seatbelt",
    boxTools: { node: NODE },
    open: (spec: BoxSpec) =>
      Effect.gen(function* () {
        if (spec.argv.includes("-e")) {
          readers.push(spec);
          const [program, ...args] = spec.argv;
          const { status, stdout } = spawnSync(program, args, {
            cwd: spec.cwd,
            maxBuffer: 1 << 30,
          });
          return {
            closeStdin: Effect.void,
            stdout: Stream.make(forged ?? stdout),
            stderr: Stream.empty,
            exit: Effect.succeed({ code: status, signal: null, reason: "exited" }),
          };
        }
        const act = acts[boxes.length];
        boxes.push(spec);
        if (act === undefined) {
          return yield* new SandboxError({ kind: "LaunchFailed", message: "no box" });
        }
        const exit = { code: 0, signal: null, reason: "exited", ...act(spec.cwd, spec) };
        return {
          closeStdin: Effect.void,
          stdout: Stream.make(Buffer.from("said\n")),
          stderr: Stream.empty,
          exit: Effect.succeed(exit),
        };
      }),
  } as never);
  const trees = treeStoreLayer({
    gitDir: join(world, "trees.git"),
    scratch: join(world, "scratch"),
  });
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* TreeStore;
        const diff = yield* TreeDiff;
        const fixer = yield* openFixer({
          toolchain: { commands: { node: NODE }, path: [dirname(NODE)] },
          lockfile: null,
          scratch: join(world, "checks"),
          reports: join(world, "reports"),
          ...more,
        });
        return yield* use({
          fixer,
          boxes,
          readers,
          withFile: (tree, path, text) => Effect.orDie(store.withFile(tree, path, text)),
          treeOf: (files, prepare) =>
            Effect.orDie(
              Effect.gen(function* () {
                const dir = mkdtempSync(join(world, "src-"));
                put(dir, files);
                prepare?.(dir);
                return yield* store.snapshot(dir, EMPTY_TREE);
              }),
            ),
          files: (tree) =>
            Effect.orDie(
              Effect.gen(function* () {
                const paths = yield* diff.pathsOf(tree);
                const texts = yield* diff.filesAt(tree, paths, { each: 1 << 20, all: 1 << 20 });
                return Object.fromEntries(texts);
              }),
            ),
        });
      }),
    ).pipe(Effect.provide(Layer.merge(driver, trees))),
  );
};

const BASE = { "a.js": "a", "src/b.js": "b", "old.js": "ugly" };
const MADE = { ...BASE, "a.js": "a2", "src/b.js": "b2", "src/new.js": "n" };

describe("openFixer", () => {
  it("takes the contents of what the run changed, and nothing else a command did", async () => {
    await run(
      [
        (dir) => {
          put(dir, { "a.js": "A2", "src/new.js": "N", "old.js": "pretty", "cache/x": "x" });
          rmSync(join(dir, "src/b.js"));
          return { code: 1 };
        },
      ],
      ({ fixer, treeOf, files, boxes }) =>
        Effect.gen(function* () {
          const out = yield* fixer.fix(yield* treeOf(BASE), yield* treeOf(MADE), [fmt()]);
          expect(yield* files(out.tree)).toEqual({ ...MADE, "a.js": "A2", "src/new.js": "N" });
          expect(out.results).toMatchObject([{ label: "整形", files: 2, exitCode: 1 }]);
          const [box] = boxes;
          expect(box).toMatchObject({
            argv: [NODE, "fmt.mjs"],
            network: { kind: "none" },
            limits: { runtimeMaxSec: 60 },
          });
          expect(box!.mounts.find(({ box: at }) => at === box!.cwd)?.mode).toBe("rw");
        }),
    );
    expect(readdirSync(join(world, "checks"))).toEqual([]);
  });

  it("keeps an executable one, and bytes that are no UTF-8", async () => {
    await run(
      [(dir) => writeFileSync(join(dir, "tool"), Buffer.from([0xff, 0x00, 0x0a]))],
      ({ fixer, treeOf }) =>
        Effect.gen(function* () {
          const base = yield* treeOf({ "a.js": "a" });
          const made = yield* treeOf({ "a.js": "a", tool: "#!x" }, (dir) =>
            chmodSync(join(dir, "tool"), 0o755),
          );
          const { tree } = yield* fixer.fix(base, made, [fmt()]);
          const wanted = yield* treeOf({ "a.js": "a" }, (at) => {
            writeFileSync(join(at, "tool"), Buffer.from([0xff, 0x00, 0x0a]));
            chmodSync(join(at, "tool"), 0o755);
          });
          expect(tree).toBe(wanted);
        }),
    );
  });

  it("follows no link the box left, in the place of a file or of a folder", async () => {
    const outside = join(world, "outside");
    put(outside, { "b.js": "HOST", "new.js": "HOST" });
    await run(
      [
        (dir) => {
          renameSync(join(dir, "src"), join(dir, "gone"));
          symlinkSync(outside, join(dir, "src"));
          rmSync(join(dir, "a.js"));
          symlinkSync(join(outside, "b.js"), join(dir, "a.js"));
        },
      ],
      ({ fixer, treeOf }) =>
        Effect.gen(function* () {
          const made = yield* treeOf(MADE);
          const out = yield* fixer.fix(yield* treeOf(BASE), made, [fmt()]);
          expect(out.tree).toBe(made);
          expect(out.results).toMatchObject([{ files: 0 }]);
        }),
    );
  });

  it("reads the work in a box that sees it alone, and writes nothing", async () => {
    await run(
      [
        (dir) => {
          writeFileSync(join(dir, "tmp"), "A2", { mode: 0o600 });
          renameSync(join(dir, "tmp"), join(dir, "a.js"));
          rmSync(join(dir, "src/b.js"));
          spawnSync("mkfifo", [join(dir, "src/b.js")]);
        },
      ],
      ({ fixer, treeOf, files, readers }) =>
        Effect.gen(function* () {
          const out = yield* fixer.fix(yield* treeOf(BASE), yield* treeOf(MADE), [fmt()]);
          expect(yield* files(out.tree)).toEqual({ ...MADE, "a.js": "A2" });
          const [reader] = readers;
          expect(readers).toHaveLength(1);
          expect(reader).toMatchObject({ network: { kind: "none" } });
          expect(reader!.mounts.map(({ box, mode }) => [box, mode])).toEqual([
            [reader!.cwd, "ro"],
            [expect.stringContaining("observe-"), "ro"],
            ["/opt/node", "ro"],
          ]);
        }),
      undefined,
      { nodeMounts: ["/opt/node"] },
    );
  });

  it("leaves out a file that is too large, and takes nothing where all are too much", async () => {
    const names = Array.from({ length: 5 }, (_, i) => `f${i}.js`);
    const made = Object.fromEntries(names.map((name) => [name, "x"]));
    await run(
      [
        (dir) => {
          writeFileSync(join(dir, "f0.js"), Buffer.alloc((8 << 20) + 1));
          writeFileSync(join(dir, "f1.js"), Buffer.alloc(8 << 20, "y"));
        },
        (dir) => {
          for (const name of names) writeFileSync(join(dir, name), Buffer.alloc(7 << 20, "z"));
        },
      ],
      ({ fixer, treeOf }) =>
        Effect.gen(function* () {
          const out = yield* fixer.fix(yield* treeOf({}), yield* treeOf(made), [fmt(), fmt()]);
          expect(out.results).toMatchObject([
            { files: 1, exitCode: 0 },
            { files: 0, why: "結果を取り込めない" },
          ]);
        }),
    );
  });

  it("takes nothing of a reader that did not say what was asked, as it was asked", async () => {
    const size = (n: number) => {
      const head = Buffer.alloc(4);
      head.writeUInt32BE(n);
      return head;
    };
    const none = size(0xffffffff);
    for (const forged of [
      Buffer.alloc(0),
      none,
      Buffer.concat([none, none, none, none]),
      Buffer.concat([none, none, size(3), Buffer.from("ab")]),
      Buffer.concat([none, none, size((8 << 20) + 1), Buffer.alloc((8 << 20) + 1)]),
      Buffer.concat([none, none, Buffer.from([0, 0])]),
    ])
      await run(
        [() => {}],
        ({ fixer, treeOf }) =>
          Effect.gen(function* () {
            const made = yield* treeOf(MADE);
            const out = yield* fixer.fix(yield* treeOf(BASE), made, [fmt()]);
            expect(out.tree).toBe(made);
            expect(out.results).toMatchObject([{ files: 0, why: "結果を取り込めない" }]);
          }),
        forged,
      );
  });

  it("leaves alone the files whose names a disk may take for one", async () => {
    await run(
      [(dir) => put(dir, { "a.js": "fixed", "src/b.js": "fixed", "c.js": "fixed" })],
      ({ fixer, treeOf, withFile, files }) =>
        Effect.gen(function* () {
          const one = yield* treeOf({ "a.js": "1", "src/b.js": "1", "c.js": "1" });
          const made = yield* withFile(yield* withFile(one, "A.js", "2"), "SRC/d.js", "2");
          const out = yield* fixer.fix(yield* treeOf({}), made, [fmt()]);
          expect(yield* files(out.tree)).toEqual({ ...(yield* files(made)), "c.js": "fixed" });
        }),
    );
  });

  it("keeps no line of an output that was cut within it", async () => {
    await run(
      [() => {}],
      ({ fixer, treeOf }) =>
        Effect.gen(function* () {
          const [out] = yield* fixer.tryOut(yield* treeOf(BASE), [fmt()]);
          expect(out!.output.toString()).toBe("");
        }),
      undefined,
      { maxOutputBytes: 3 },
    );
  });

  it("leaves bun.lock and links as they are, and opens no box for them alone", async () => {
    await run([], ({ fixer, treeOf, boxes }) =>
      Effect.gen(function* () {
        const made = yield* treeOf({ ...BASE, "bun.lock": "{}" }, (dir) =>
          symlinkSync("a.js", join(dir, "link")),
        );
        const base = yield* treeOf(BASE);
        expect(yield* fixer.fix(base, made, [fmt()])).toEqual({ tree: made, results: [] });
        expect(yield* fixer.fix(made, made, [fmt()])).toEqual({ tree: made, results: [] });
        expect(boxes).toEqual([]);
      }),
    );
  });

  it("goes on from the version before a command that did not end by itself", async () => {
    const seen: Array<string> = [];
    const breaks =
      (exit: Partial<BoxExit>): Act =>
      (dir) => {
        put(dir, { "a.js": "BROKEN" });
        return exit;
      };
    await run(
      [
        (dir) => put(dir, { "a.js": "one" }),
        breaks({ code: null, reason: "timeout" }),
        breaks({ code: null, reason: "oom" }),
        breaks({ code: null, signal: "SIGSEGV" }),
        (dir) => {
          seen.push(readFileSync(join(dir, "a.js"), "utf8"));
          put(dir, { "src/b.js": "two" });
        },
      ],
      ({ fixer, treeOf, files }) =>
        Effect.gen(function* () {
          const out = yield* fixer.fix(yield* treeOf(BASE), yield* treeOf(MADE), [
            fmt({ label: "一" }),
            fmt({ label: "遅い" }),
            fmt({ label: "大きい" }),
            fmt({ label: "落ちる" }),
            fmt({ label: "二" }),
            fmt({ label: "無い", command: ["toString"] }),
            fmt({ label: "箱なし" }),
          ]);
          expect(seen).toEqual(["one"]);
          expect(yield* files(out.tree)).toEqual({ ...MADE, "a.js": "one", "src/b.js": "two" });
          expect(out.results.map(({ why, files }) => why ?? files)).toEqual([
            1,
            "時間切れ",
            "メモリ不足",
            "異常終了",
            1,
            "起動できない",
            "起動できない",
          ]);
        }),
    );
  });

  it("tries each command once on a tree as it is, and keeps nothing", async () => {
    await run(
      [
        (dir) => {
          put(dir, { "old.js": "pretty" });
          return { code: 2 };
        },
        (dir) => expect(readFileSync(join(dir, "old.js"), "utf8")).toBe("ugly"),
      ],
      ({ fixer, treeOf }) =>
        Effect.gen(function* () {
          const [first, second] = yield* fixer.tryOut(yield* treeOf(BASE), [fmt(), fmt()]);
          expect(first).toMatchObject({ exitCode: 2, output: Buffer.from("said\n") });
          expect(second).toMatchObject({ exitCode: 0 });
        }),
    );
    expect(readdirSync(join(world, "checks"))).toEqual([]);
  });
});

describe("fixNews", () => {
  it("says what came of a command in 80 characters at most", () => {
    const of = (more: object) =>
      fixNews({ label: "整形", files: 0, output: Buffer.alloc(0), ...more });
    expect(of({ files: 2, exitCode: 0 })).toBe("自動修正「整形」: 2 ファイルを直しました");
    expect(of({ exitCode: 0 })).toBe("自動修正「整形」: 直すところはありませんでした");
    expect(of({ why: "時間切れ" })).toBe("自動修正「整形」: 動かせず、元のまま（時間切れ）");
    expect(of({ label: "あ".repeat(40), why: "依存を入れられない" }).length).toBeLessThanOrEqual(
      80,
    );
  });
});

describe("settler", () => {
  const fixes = [{ ...fmt(), nodeId: "impl" }];
  const world2 = () => {
    const calls: Array<string> = [];
    const news: Array<AiObservation> = [];
    const step = (nodeId: string, isRefused = false) => ({
      nodeId,
      refuses: (tree: string) =>
        Effect.sync(() => {
          calls.push(`search ${tree}`);
          return isRefused;
        }),
      observe: (o: AiObservation) => Effect.sync(() => void news.push(o)),
    });
    const writer = {
      settle: (base: string, tree: string) =>
        Effect.sync(() => {
          calls.push(`lock ${base} ${tree}`);
          return `${tree}+lock`;
        }),
    };
    const fixer = (to: (tree: string) => string) => ({
      fix: (_: string, tree: string, commands: ReadonlyArray<FixCommand>) =>
        Effect.sync(() => {
          calls.push(`fix ${tree} ${commands.map(({ id }) => id).join()}`);
          return {
            tree: to(tree),
            results: [{ label: "整形", files: 1, exitCode: 0, output: Buffer.alloc(0) }],
          };
        }),
    });
    return { calls, news, step, writer, fixer };
  };

  it("fixes the work of its own step alone, after the lockfile, which it then looks at again", async () => {
    const { calls, news, step, writer, fixer } = world2();
    const made = settler({ writer, fixer: fixer((tree) => `${tree}+fix`), fixes });
    expect(await Effect.runPromise(made.settle("base", "t", step("other")))).toBe("t+lock");
    expect(calls.splice(0)).toEqual(["lock base t"]);
    expect(news).toEqual([]);
    expect(await Effect.runPromise(made.settle("base", "t", step("impl")))).toBe("t+lock+fix+lock");
    expect(calls).toEqual([
      "lock base t",
      "fix t+lock fmt",
      "search t+lock+fix",
      "lock base t+lock+fix",
    ]);
    expect(news).toEqual([
      {
        _tag: "activity",
        toolKind: "edit",
        gist80: "自動修正「整形」: 1 ファイルを直しました",
      },
    ]);
    expect([made.settlesUnchanged("impl"), made.settlesUnchanged("other")]).toEqual([true, false]);
  });

  it("asks no registry of a fixed tree a secret is in: it is refused as it is", async () => {
    const { calls, step, writer, fixer } = world2();
    const made = settler({ writer, fixer: fixer((tree) => `${tree}+fix`), fixes });
    const tree = await Effect.runPromise(made.settle("base", "t", step("impl", true)));
    expect(tree).toBe("t+lock+fix");
    expect(calls).toEqual(["lock base t", "fix t+lock fmt", "search t+lock+fix"]);
  });

  it("asks for the lockfile once where nothing was fixed, and needs no writer", async () => {
    const { calls, step, writer, fixer } = world2();
    const same = fixer((tree) => tree);
    await Effect.runPromise(settler({ writer, fixer: same, fixes }).settle("b", "t", step("impl")));
    expect(calls.splice(0)).toEqual(["lock b t", "fix t+lock fmt"]);
    await Effect.runPromise(settler({ fixer: same, fixes }).settle("b", "t", step("impl")));
    expect(calls).toEqual(["fix t fmt"]);
  });
});
