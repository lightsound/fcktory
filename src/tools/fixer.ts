import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { type AiExecutor, PartDefect } from "../engine/services.ts";
import { type BoxExit, SandboxDriver } from "../sandbox/types.ts";
import { TreeDiff, type TreeError, TreeStore } from "../tree/store.ts";
import { howItEnded, runInBox } from "./box-run.ts";
import { emptyByBox, openBunStore, workName } from "./deps/bun-store.ts";
import { LOCKFILE, planInstall } from "./deps/plan.ts";
import {
  afterInstallOf,
  boxEnv,
  DEFAULTS,
  filesOf,
  measureInstall,
  type RunnerOptions,
  startedBy,
} from "./snapshot-runner.ts";

/*
 * Runs the commands that put an AI's work in order (a formatter, a linter's --fix) before it is
 * sealed (docs/design/do-command.md, stage 6 ①). The box is not trusted: of all a command did,
 * only the contents of the files the run itself changed are taken, each read as a plain file by
 * another box that sees the work alone. A command that does not end by itself leaves the tree as it was.
 */

export interface FixCommand {
  readonly id: string;
  readonly label: string;
  readonly command: readonly [string, ...Array<string>];
  readonly timeoutMs: number;
}

/** What came of one command; `why`: it did not end by itself, and nothing of it was taken. */
interface FixResult {
  readonly label: string;
  readonly files: number;
  readonly exitCode?: number;
  readonly why?: string;
  /** What it printed, its secrets still in it; or the words behind `why`. */
  readonly output: Buffer;
}

/** One line of what came of a command, for a run's progress: 80 characters at most. */
export const fixNews = ({ label, files, why }: FixResult): string => {
  const came =
    why !== undefined
      ? `動かせず、元のまま（${why}）`
      : files === 0
        ? "直すところはありませんでした"
        : `${files} ファイルを直しました`;
  return `自動修正「${label}」: ${came}`.slice(0, 80);
};

type Settle = (base: string, tree: string) => Effect.Effect<string, PartDefect>;
type Observe = Parameters<AiExecutor["Service"]["run"]>[0]["observe"];

/** What is written into the tree of an AI's work before it is sealed: the lockfile, then the fixes. */
export const settler = (parts: {
  readonly writer?: { readonly settle: Settle };
  readonly fixer?: Pick<Effect.Success<ReturnType<typeof openFixer>>, "fix">;
  readonly fixes: ReadonlyArray<FixCommand & { readonly nodeId: string }>;
}) => {
  const { writer, fixer, fixes } = parts;
  const lock: Settle = writer?.settle ?? ((_, tree) => Effect.succeed(tree));
  const fixesOf = (nodeId: string) => fixes.filter((fix) => fix.nodeId === nodeId);
  return {
    settlesUnchanged: (nodeId: string) => fixesOf(nodeId).length > 0,
    settle: (
      base: string,
      tree: string,
      step: {
        readonly nodeId: string;
        readonly refuses: (tree: string) => Effect.Effect<boolean, PartDefect>;
        readonly observe?: Observe;
      },
    ) =>
      Effect.gen(function* () {
        const locked = yield* lock(base, tree);
        const own = fixesOf(step.nodeId);
        if (fixer === undefined || own.length === 0) return locked;
        const fixed = yield* fixer.fix(base, locked, own);
        for (const result of fixed.results) {
          yield* (
            step.observe?.({
              _tag: "activity",
              toolKind: "edit",
              gist80: fixNews(result),
            }) ?? Effect.void
          );
        }
        if (fixed.tree === locked || writer === undefined) return fixed.tree;
        // The names in it go to a registry: one with a secret is given back, to be refused.
        if (yield* step.refuses(fixed.tree)) return fixed.tree;
        // A lockfile goes by the text of its package.json, which a formatter may have changed.
        return yield* writer.settle(base, fixed.tree);
      }),
  };
};

/** The largest file that is fixed, and the most taken of one command. */
const MAX_FILE_BYTES = 8 << 20;
const MAX_TAKEN_BYTES = 32 << 20;

const WHY = {
  install: "依存を入れられない",
  start: "起動できない",
  timeout: "時間切れ",
  oom: "メモリ不足",
  crash: "異常終了",
  take: "結果を取り込めない",
} as const;

/** Why a command that did not end by itself did not. */
const whyOf = ({ reason }: BoxExit): string =>
  reason === "timeout" || reason === "oom" ? WHY[reason] : WHY.crash;

/** What the reader says of a file there is nothing to take of. */
const NOTHING = 0xffffffff;
/**
 * Prints, for each [path, SHA-256] of the list, how long the plain file there is and its bytes; or
 * NOTHING for one that is as it was, too large, no plain file, or behind a link.
 */
const READER = `
const fs = require("node:fs");
const { join } = require("node:path");
const { createHash } = require("node:crypto");
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
const [list, each, all] = [process.argv[1], Number(process.argv[2]), Number(process.argv[3])];
const read = (path) => {
  const parts = path.split("/");
  for (let to = 1; to < parts.length; to += 1)
    if (!fs.lstatSync(join(...parts.slice(0, to))).isDirectory()) return undefined;
  if (!fs.lstatSync(path).isFile()) return undefined;
  const fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const { size, ...stat } = fs.fstatSync(fd);
    if ((stat.mode & fs.constants.S_IFMT) !== fs.constants.S_IFREG || size > each) return undefined;
    const bytes = Buffer.alloc(size + 1);
    let had = 0;
    for (let got = -1; got !== 0 && had < bytes.length; had += got)
      got = fs.readSync(fd, bytes, had, bytes.length - had, null);
    return had > size ? undefined : bytes.subarray(0, had);
  } finally {
    fs.closeSync(fd);
  }
};
const out = [];
let total = 0;
for (const [path, was] of JSON.parse(fs.readFileSync(list, "utf8"))) {
  let bytes;
  try {
    bytes = read(path);
  } catch {}
  if (bytes !== undefined && createHash("sha256").update(bytes).digest("hex") === was) bytes = undefined;
  const head = Buffer.alloc(4);
  head.writeUInt32BE(bytes === undefined ? ${NOTHING} : bytes.length);
  out.push(head);
  if (bytes === undefined) continue;
  out.push(bytes);
  total += bytes.length;
  if (total > all) break;
}
if (total > all) process.exitCode = 3;
else process.stdout.write(Buffer.concat(out));
`;
const READ_SECONDS = 120;

/** What the reader said of `paths`, or undefined where it is not in the form asked for. */
const readBack = (said: Buffer, paths: ReadonlyArray<string>): Map<string, Buffer> | undefined => {
  const taken = new Map<string, Buffer>();
  let at = 0;
  for (const path of paths) {
    if (at + 4 > said.length) return undefined;
    const size = said.readUInt32BE(at);
    at += 4;
    if (size === NOTHING) continue;
    if (size > MAX_FILE_BYTES || at + size > said.length) return undefined;
    taken.set(path, said.subarray(at, at + size));
    at += size;
  }
  return at === said.length ? taken : undefined;
};

/** Writes the plain file `path` of a clean checkout, no link followed on the way to it. */
const writePlain = (dir: string, path: string, content: Buffer): void => {
  const parts = path.split("/");
  for (let to = 0; to < parts.length; to += 1)
    if (!lstatSync(join(dir, ...parts.slice(0, to))).isDirectory()) return;
  const fd = openSync(join(dir, path), constants.O_WRONLY | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) return;
    ftruncateSync(fd);
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
};

/** Which of `paths` a disk that folds the case of names may take for another, or its folder. */
const foldedIn = (paths: ReadonlyArray<string>): ((path: string) => boolean) => {
  const spelled = new Map<string, string>();
  const folded = new Set<string>();
  const keysOf = (path: string) => {
    const parts = path.split("/");
    return parts.map((_, to) => {
      const name = parts.slice(0, to + 1).join("/");
      return [name.normalize("NFD").toLowerCase(), name] as const;
    });
  };
  for (const path of paths)
    for (const [key, name] of keysOf(path)) {
      if ((spelled.get(key) ?? name) !== name) folded.add(key);
      spelled.set(key, name);
    }
  return (path) => keysOf(path).some(([key]) => folded.has(key));
};

/** Given the options of the runner that will check the trees: the same box and dependencies. */
export const openFixer = (options: RunnerOptions) =>
  Effect.gen(function* () {
    const driver = yield* SandboxDriver;
    const trees = yield* TreeStore;
    const diff = yield* TreeDiff;
    const { dependencies, toolchain, scratch } = options;
    const limits = { ...DEFAULTS, ...options };
    const { drainMs } = limits;
    const mounts = toolchain.mounts ?? [];
    const facts = yield* measureInstall(driver, options, drainMs);
    const store =
      dependencies === undefined || facts === undefined
        ? undefined
        : yield* openBunStore({
            driver,
            afterInstall: afterInstallOf(options, driver.boxTools.node),
            bun: dependencies.bun,
            mounts,
            path: toolchain.path,
            facts,
            store: dependencies.store,
            scratch,
            ...(dependencies.keep === undefined ? {} : { keep: dependencies.keep }),
            drainMs,
          });

    const failed = (why: string) => (error: unknown) => ({
      why,
      output: Buffer.from(
        error instanceof PartDefect
          ? error.reason
          : String((error as { readonly message?: unknown }).message ?? error),
      ),
    });
    type Failed = ReturnType<ReturnType<typeof failed>>;
    /** What throws in `effect` fails as `why` too: nothing of a fix ends the run. */
    const orElse =
      (why: string) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, Failed, R> =>
        effect.pipe(
          Effect.catchDefect((error) => Effect.fail(error)),
          Effect.mapError(failed(why)),
        );

    const removed = (dir: string) =>
      Effect.try(() => rmSync(dir, { recursive: true, force: true })).pipe(
        Effect.catch(() => emptyByBox(driver, dir, drainMs)),
      );
    /** New folders of the scratch, gone when the scope closes. */
    const folders = (names: ReadonlyArray<string>) =>
      Effect.acquireRelease(Effect.succeed(names.map((name) => join(scratch, name))), (dirs) =>
        store !== undefined
          ? store.discard(dirs)
          : Effect.forEach(dirs, removed, { discard: true }),
      );

    /** `tree` checked out for a command, with the dependencies `base` and it are checked with. */
    const prepare = (base: string, tree: string) =>
      Effect.gen(function* () {
        const id = randomBytes(8).toString("hex");
        const [dir, home] = yield* folders([workName("check", id), workName("home", id)]);
        yield* trees.materialize(tree, dir!);
        mkdirSync(home!);
        chmodSync(home!, 0o2770);
        if (store !== undefined && facts !== undefined) {
          const plan = planInstall(
            yield* filesOf(diff, base),
            yield* filesOf(diff, tree),
            facts.version,
            store.writtenFor,
          );
          if (plan.kind === "install") yield* store.installInto(plan, dir!, home!);
          else if (plan.kind !== "none") {
            const why = plan.kind === "refused" ? plan.why : plan.reasons.join("; ");
            return yield* new PartDefect({ reason: why });
          }
        }
        return { dir: dir!, home: home! };
      }).pipe(orElse(WHY.install));
    type Work = Effect.Success<ReturnType<typeof prepare>>;

    /** Runs a command in `work`: how it ended by itself, or why it did not. */
    const runIn = ({ dir, home }: Work, { command, timeoutMs }: FixCommand) =>
      Effect.gen(function* () {
        const [name, ...args] = command;
        const program = Object.hasOwn(toolchain.commands, name)
          ? toolchain.commands[name]
          : undefined;
        if (
          program === undefined ||
          startedBy(program, driver.boxTools.node, mounts) === undefined
        ) {
          return yield* new PartDefect({ reason: `the toolchain cannot run '${name}'` });
        }
        return yield* runInBox(
          driver,
          {
            argv: [program, ...args],
            cwd: dir,
            mounts: [
              ...mounts.map((path) => ({ host: path, box: path, mode: "ro" as const })),
              ...[dir, home].map((path) => ({ host: path, box: path, mode: "rw" as const })),
            ],
            env: boxEnv(toolchain, [], home),
            network: { kind: "none" },
            limits: {
              memoryMaxBytes: limits.memoryMaxBytes,
              tasksMax: limits.tasksMax,
              cpuQuotaPercent: 100,
              runtimeMaxSec: Math.max(1, Math.ceil(timeoutMs / 1000)),
            },
          },
          { what: "fix", maxBytes: limits.maxOutputBytes, drainMs },
        );
      }).pipe(
        orElse(WHY.start),
        Effect.flatMap(({ exit, stdout, stderr, isCut }) => {
          // The line a cut goes through may be the first part of a secret no rule knows it by.
          const output = Buffer.concat(
            [stdout, stderr].map((said) =>
              isCut ? said.subarray(0, said.lastIndexOf("\n") + 1) : said,
            ),
          );
          return exit.reason === "exited" && exit.code !== null
            ? Effect.succeed({ exitCode: exit.code, output })
            : Effect.fail({ why: whyOf(exit), output });
        }),
      );

    /**
     * What `dir` has by now of the files of `was`, read by a box of its own that sees no more than
     * it: a process the command left could point a folder elsewhere while the host reads, and on
     * Linux the host may not read all the box's user wrote.
     */
    const readIn = (dir: string, was: ReadonlyMap<string, Buffer>) =>
      Effect.scoped(
        Effect.gen(function* () {
          const [asked] = yield* folders([workName("observe")]);
          mkdirSync(asked!);
          chmodSync(asked!, 0o2770);
          const list = join(asked!, "list.json");
          const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
          writeFileSync(list, JSON.stringify([...was].map(([path, had]) => [path, sha256(had)])));
          chmodSync(list, 0o640);
          const { exit, stdout, isCut } = yield* runInBox(
            driver,
            {
              argv: [
                driver.boxTools.node,
                "-e",
                READER,
                list,
                String(MAX_FILE_BYTES),
                String(MAX_TAKEN_BYTES),
              ],
              cwd: dir,
              mounts: [dir, asked!, ...(options.nodeMounts ?? mounts)].map((path) => ({
                host: path,
                box: path,
                mode: "ro" as const,
              })),
              env: boxEnv(toolchain),
              network: { kind: "none" },
              limits: {
                memoryMaxBytes: limits.memoryMaxBytes,
                tasksMax: limits.tasksMax,
                cpuQuotaPercent: 100,
                runtimeMaxSec: READ_SECONDS,
              },
            },
            { what: "read", maxBytes: MAX_TAKEN_BYTES + 4 * was.size, drainMs },
          );
          const isDone = exit.reason === "exited" && exit.code === 0 && !isCut;
          const taken = isDone ? readBack(stdout, [...was.keys()]) : undefined;
          return (
            taken ??
            (yield* new PartDefect({
              reason: `the fixed files could not be read: the box ${howItEnded(exit)}`,
            }))
          );
        }),
      );

    /** `tree` with the contents `dir` has of the files of `was`, and which are not as they were. */
    const take = (tree: string, was: ReadonlyMap<string, Buffer>, dir: string) =>
      Effect.gen(function* () {
        const taken = yield* readIn(dir, was);
        if (taken.size === 0) return { tree, taken, files: 0 };
        const next = yield* Effect.scoped(
          Effect.gen(function* () {
            const [clean] = yield* folders([workName("check")]);
            yield* trees.materialize(tree, clean!);
            for (const [path, content] of taken) writePlain(clean!, path, content);
            return yield* trees.snapshot(clean!, tree);
          }),
        );
        // On a disk that folds two names into one, a file could go under another's.
        const changes = yield* diff.treeChanges(tree, next);
        const other = changes.find(({ status, path }) => status !== "modified" || !taken.has(path));
        if (other !== undefined) {
          return yield* new PartDefect({ reason: `it changed '${other.path}' too` });
        }
        return { tree: next, taken, files: changes.length };
      }).pipe(orElse(WHY.take));

    /** The files of `tree` a run changed from `base`, that a command may put in order. */
    const targetsOf = (base: string, tree: string) =>
      Effect.gen(function* () {
        const isFolded = foldedIn(yield* diff.pathsOf(tree));
        const paths = (yield* diff.treeChanges(base, tree)).flatMap((change) =>
          change.status === "deleted" ||
          change.nonUtf8Path === true ||
          change.path === LOCKFILE ||
          isFolded(change.path)
            ? []
            : [change.path],
        );
        const entries = yield* diff.entriesAt(tree, paths, MAX_FILE_BYTES);
        return new Map(
          [...entries].flatMap(([path, entry]) =>
            entry.kind === "file" && entry.content !== undefined ? [[path, entry.content]] : [],
          ),
        );
      });

    /** `tree` as the commands leave the files the run changed from `base`, one after another. */
    const fix = (
      base: string,
      tree: string,
      commands: ReadonlyArray<FixCommand>,
    ): Effect.Effect<
      { readonly tree: string; readonly results: ReadonlyArray<FixResult> },
      PartDefect
    > =>
      Effect.scoped(
        Effect.gen(function* () {
          const files = yield* targetsOf(base, tree);
          const results: Array<FixResult> = [];
          if (files.size === 0) return { tree, results };
          let now = tree;
          // One folder for them all, but a new one after a command nothing was taken of.
          let work: Work | undefined;
          for (const command of commands) {
            const { label } = command;
            const done = yield* Effect.result(
              Effect.gen(function* () {
                work ??= yield* prepare(base, now);
                const ended = yield* runIn(work, command);
                return { ...ended, ...(yield* take(now, files, work.dir)) };
              }),
            );
            if (done._tag === "Failure") {
              work = undefined;
              results.push({ label, files: 0, ...done.failure });
              continue;
            }
            const { tree: next, taken, files: count, exitCode, output } = done.success;
            now = next;
            for (const [path, content] of taken) files.set(path, content);
            results.push({ label, files: count, exitCode, output });
          }
          return { tree: now, results };
        }),
      ).pipe(
        Effect.catchTag("TreeError", (error: TreeError) =>
          Effect.fail(new PartDefect({ reason: `the fixes of a tree: ${error.message}` })),
        ),
      );

    /** How each command ends on `tree`, on its own; nothing is kept of what it did. */
    const tryOut = (tree: string, commands: ReadonlyArray<FixCommand>) =>
      Effect.forEach(commands, (command) =>
        Effect.scoped(Effect.flatMap(prepare(tree, tree), (work) => runIn(work, command))).pipe(
          Effect.catch((failure) => Effect.succeed(failure)),
          Effect.map((came): FixResult => ({ label: command.label, files: 0, ...came })),
        ),
      );

    return { fix, tryOut };
  });
