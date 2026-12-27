import { isUtf8 } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  chmodSync,
  closeSync,
  fstatSync,
  mkdirSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Fiber, Layer, Stream } from "effect";
import { PartDefect, ToolRunner } from "../engine/services.ts";
import { itemKeyOf } from "../engine/tree.ts";
import { redactStrings } from "../sandbox/claude/secret-scan.ts";
import { isCleanAbsolute, isWithin } from "../sandbox/spec.ts";
import { SandboxDriver } from "../sandbox/types.ts";
import type { ArtifactRef, Seg } from "../schema/types.ts";
import { TreeDiff, TreeStore } from "../tree/store.ts";
import { howItEnded, runInBox } from "./box-run.ts";
import {
  bunMode,
  checkOutcome,
  nodeTestMode,
  passedInBun,
  passedInVitest,
  passedTests,
  vitestMode,
} from "./check-outcome.ts";
import { openBunStore, workName } from "./deps/bun-store.ts";
import { isManifestPath } from "./deps/changes.ts";
import { planInstall } from "./deps/plan.ts";
import { type InstallFacts, installDigestOf } from "./deps/store-key.ts";
import { depsDigestOf, probeProblem, toolchainDigestOf, toolchainProblem } from "./fingerprint.ts";

/*
 * The real ToolRunner (REPORT 3b-1; docs/design/m2-contract.md §14): a check runs on a
 * snapshot of its sealed tree, checked out to a throwaway work tree and mounted read-only
 * in a Tool Box with no network. Its exit code is its port (check-outcome.ts); the output
 * of a check whose box ran is kept as its report, whether it exited or failed. For node --test the runner adds a TAP
 * reporter written to a file of its own, and judges zero tests by that file's summary,
 * never by the log (audit 3b-1 B1, B4). Its fingerprint is measured when it is built
 * (REPORT 3b-2; §16): the box's node, the toolchain's table and the lockfile. vitest is
 * observed as node --test is, by its JSON report, and `bun test` by its JUnit one. With `dependencies`, what the tree's own
 * lockfile names is installed into the work tree first, by another box (deps-store.md §12).
 */

/** What a check runs with: the names its argv[0] may use, the box's PATH, its mounts. */
interface Toolchain {
  /** argv[0] names to paths inside the box (REPORT 3b-2); others are refused. */
  readonly commands: Readonly<Record<string, string>>;
  /** The box's PATH (REPORT 3b-5): the toolchain's own directories first. */
  readonly path: ReadonlyArray<string>;
  /**
   * Directories the box reads the toolchain from, mounted read-only at the same path
   * (a Mac Tool Box sees nothing else; review #13).
   */
  readonly mounts?: ReadonlyArray<string>;
}

export interface RunnerOptions {
  readonly toolchain: Toolchain;
  /** Of the mounts, what the driver's own node needs to run (default: all the toolchain's). */
  readonly nodeMounts?: ReadonlyArray<string>;
  /**
   * The lockfile the dependencies the checks run with were installed from (its bytes are
   * the deps digest), or null for a repository with no dependencies.
   */
  readonly lockfile: string | null;
  /**
   * Installs what each checked tree's own lockfile names, before the check (deps-store.md §12):
   * then `lockfile` is null. Without it a check sees no dependencies.
   */
  readonly dependencies?: {
    /** bun itself, not a link or a shim, inside one of the toolchain's mounts. */
    readonly bun: string;
    /** What it must say it is; whatever it says where none is given. */
    readonly version?: string;
    /** Run in turn once the packages are in, each by a name of the toolchain's or as `bun`. */
    readonly afterInstall?: ReadonlyArray<readonly [string, ...Array<string>]>;
    /** Where what was fetched is kept: made by the caller, as `scratch` is. */
    readonly store: string;
    /** How many lockfiles' packages are kept, about 2 GB each (default three). */
    readonly keep?: number;
  };
  /**
   * Where throwaway work trees go. The box must read them and write the runner's TAP file
   * there: on Linux a setgid directory of a group the box's UID shares (review #20).
   */
  readonly scratch: string;
  /** Where reports go. */
  readonly reports: string;
  /** Kept of the output (stdout and stderr together); the middle is cut with a note. */
  readonly maxOutputBytes?: number;
  readonly memoryMaxBytes?: number;
  readonly tasksMax?: number;
  /** How long the output may go on after the box exited (default five seconds). */
  readonly drainMs?: number;
}

export const DEFAULTS = {
  maxOutputBytes: 1 << 20,
  memoryMaxBytes: 2 ** 31,
  tasksMax: 256,
  drainMs: 5000,
};

const defect = (what: string) => (error: { readonly message: string }) =>
  new PartDefect({ reason: `${what}: ${error.message}` });

/** Read past each side of a cut, for the rest of a secret the cut goes through. */
const CUT_MARGIN = 64 * 1024;

/**
 * `bytes` with each known secret and each the rules know replaced by "…" (M4 S8), all else as it was. Read as
 * UTF-8, but for what a cut left of a character at either end; else each byte as a character.
 */
const redacted = (bytes: Buffer, knownSecrets: ReadonlyArray<string>): Buffer => {
  for (let from = 0; from <= 3; from += 1)
    for (let less = 0; less <= 3; less += 1) {
      const to = Math.max(from, bytes.length - less);
      const inner = bytes.subarray(from, to);
      if (!isUtf8(inner)) continue;
      const text = inner.toString("utf8");
      const kept = redactStrings(text, knownSecrets);
      if (kept === text) return bytes;
      return Buffer.concat([bytes.subarray(0, from), Buffer.from(kept), bytes.subarray(to)]);
    }
  const text = bytes.toString("latin1");
  const kept = redactStrings(text, knownSecrets);
  // No byte reads as "…": each is a mark, written as in the UTF-8 above.
  return kept === text
    ? bytes
    : Buffer.from(kept.replaceAll("…", Buffer.from("…").toString("latin1")), "latin1");
};

/**
 * The first `size` bytes of `piece` with no secret in them, nor the part of one that goes on
 * past them: only what reads the same with the rest of `piece` there and without it.
 */
const redactedHead = (piece: Buffer, size: number, known: ReadonlyArray<string>): Buffer => {
  const seen = redacted(piece, known);
  const own = piece.subarray(0, size);
  if (seen === piece) return own;
  const alone = redacted(own, known);
  let same = 0;
  while (same < alone.length && alone[same] === seen[same]) same += 1;
  return alone.subarray(0, same);
};

/** The last `size` bytes of `piece`, as `redactedHead` has the first. */
const redactedTail = (piece: Buffer, size: number, known: ReadonlyArray<string>): Buffer => {
  const seen = redacted(piece, known);
  const own = piece.subarray(piece.length - size);
  if (seen === piece) return own;
  const alone = redacted(own, known);
  let same = 0;
  while (same < alone.length && alone.at(-1 - same) === seen.at(-1 - same)) same += 1;
  return alone.subarray(alone.length - same);
};

/**
 * The output of a box, both streams in arrival order, as bytes, its secrets taken out before
 * it is cut. Past `max` bytes the
 * middle is cut: the first half and the last half are kept with a note between. The bytes
 * are kept as the check printed them, split characters and invalid UTF-8 alike, so the
 * report is never larger than `max` and a note (audit B7).
 */
export const collect = (
  max: number,
  headMax = Math.floor(max / 2),
  knownSecrets: ReadonlyArray<string> = [],
) => {
  // The head gets half (rounded down), the tail the rest: exactly `max` bytes kept (R2-N1).
  const tailMax = max - headMax;
  const firstMax = Math.max(max, headMax + CUT_MARGIN);
  const first: Array<Uint8Array> = [];
  let last: Array<Uint8Array> = [];
  let lastBytes = 0;
  let total = 0;
  const take = (chunk: Uint8Array) =>
    Effect.sync(() => {
      if (total < firstMax) first.push(chunk);
      total += chunk.length;
      last.push(chunk);
      lastBytes += chunk.length;
      // Joined only now and then, so that many small chunks cost no more than a few.
      if (lastBytes > 2 * (tailMax + CUT_MARGIN)) {
        last = [Buffer.concat(last).subarray(-(tailMax + CUT_MARGIN))];
        lastBytes = tailMax + CUT_MARGIN;
      }
    });
  const bytes = () => {
    const start = Buffer.concat(first);
    if (total <= max) return redacted(start, knownSecrets);
    return Buffer.concat([
      redactedHead(start.subarray(0, headMax + CUT_MARGIN), headMax, knownSecrets),
      Buffer.from(`\n[fcktory: ${total - max} bytes of output were cut here]\n`),
      redactedTail(Buffer.concat(last).subarray(-(tailMax + CUT_MARGIN)), tailMax, knownSecrets),
    ]);
  };
  return { take, bytes };
};

/** The results the runner reads, and the largest of each (a coverage table follows TAP's summary). */
const OBSERVED = {
  tap: { name: "tap.txt", what: "the TAP file", max: 16 << 20 },
  vitest: { name: "vitest.json", what: "vitest's report", max: 64 << 20 },
  bun: { name: "junit.xml", what: "bun test's report", max: 64 << 20 },
} as const;

/**
 * The whole of the runner's own file of results, as text, read through the descriptor the runner
 * opened when it made the file: never a path the box could have pointed elsewhere (audit
 * 3b-1 R2-B2). The whole file, since node writes a coverage table after the summary
 * (review #19, #26). A file that is no longer a regular file, larger than `max`, or a
 * short read, is refused.
 */
const readObserved = (
  fd: number,
  { what, max }: { readonly what: string; readonly max: number },
) => {
  const stat = fstatSync(fd);
  if (!stat.isFile()) throw new Error(`${what} is no longer a regular file`);
  if (stat.size > max) throw new Error(`${what} has ${stat.size} bytes, more than ${max}`);
  const buffer = Buffer.alloc(stat.size);
  const read = readSync(fd, buffer, 0, stat.size, 0);
  if (read !== stat.size) throw new Error(`read ${read} of ${stat.size} bytes of ${what}`);
  return buffer.toString("utf8");
};

/** What the box's node prints of itself (REPORT 3b-2): its version, build and platform. */
const PROBE = [
  "-p",
  "JSON.stringify({version:process.version,arch:process.arch,platform:process.platform,versions:process.versions})",
];
const MAX_PROBE_BYTES = 64 << 10;
const PROBE_SECONDS = 30;

/** The largest lockfile the runner reads (audit 3b-2 N1). */
const MAX_LOCKFILE_BYTES = 64 << 20;

/**
 * The SHA-256 of a command the box can start as the host sees it (review #3, audit R2-B3,
 * review #25), or undefined: a clean path strictly inside a mount, with no symlink from
 * the mount down (audit 3b-2 B1: a link could lead out of the mounts, or to another file
 * in the box than on the host), an executable regular file, judged and read through one
 * descriptor.
 */
const mountedHash = (program: string, mounts: ReadonlyArray<string>): string | undefined => {
  const mount = isCleanAbsolute(program)
    ? mounts.find((m) => program !== m && isWithin(program, m))
    : undefined;
  if (mount === undefined) return undefined;
  try {
    let at = mount;
    for (const segment of program.slice(mount.length + 1).split("/")) {
      at = `${at}/${segment}`;
      if (lstatSync(at).isSymbolicLink()) return undefined;
    }
    const fd = openSync(program, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o111) === 0) return undefined;
      return createHash("sha256").update(readFileSync(fd)).digest("hex");
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
};

/**
 * By what a box of these mounts starts a command: the driver's own node, or a file that it sees.
 * Undefined is a command that the runner refuses, and that `do cloud` sends to no machine.
 */
export const startedBy = (program: string, node: string, mounts: ReadonlyArray<string>) => {
  if (program === node) return "node" as const;
  const hash = mountedHash(program, mounts);
  return hash === undefined ? undefined : (`sha256 ${hash}` as const);
};

/** A lockfile's bytes: a regular file of bounded size, read through one descriptor (N1). */
const readLockfile = (path: string) => {
  const fd = openSync(path, "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${path} is not a regular file`);
    if (stat.size > MAX_LOCKFILE_BYTES) {
      throw new Error(`${path} has more than ${MAX_LOCKFILE_BYTES} bytes`);
    }
    const buffer = Buffer.alloc(stat.size);
    const read = readSync(fd, buffer, 0, stat.size, 0);
    if (read !== stat.size) throw new Error(`read ${read} of ${stat.size} bytes of ${path}`);
    return buffer;
  } finally {
    closeSync(fd);
  }
};

/**
 * The box's env: the toolchain's PATH and nothing of the host's; for a check in a map, its
 * item: the nearest map's key as it is (m4-parallel.md §12).
 */
export const boxEnv = (toolchain: Toolchain, scope: ReadonlyArray<Seg> = [], home = "/tmp") => {
  const item = itemKeyOf(scope);
  return {
    PATH: toolchain.path.join(":"),
    HOME: home,
    LANG: "C.UTF-8",
    ...(item === undefined ? {} : { FCK_ITEM: item }),
  };
};

/** Writes a check's output as its report (§12-1). */
const report = (dir: string, checkId: string, bytes: Buffer) =>
  Effect.try({
    try: (): ArtifactRef => {
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const artifactId = `report-${sha256.slice(0, 16)}-${randomBytes(4).toString("hex")}`;
      mkdirSync(dir, { recursive: true });
      const file = resolve(dir, `${artifactId}.txt`);
      writeFileSync(file, bytes);
      return {
        artifactId,
        kind: "check_report",
        title: checkId,
        // The bytes the check printed, but for its secrets; not necessarily UTF-8 (audit B7).
        mimeType: "application/octet-stream",
        byteSize: bytes.length,
        sha256,
        uri: pathToFileURL(file).href,
      };
    },
    catch: (error) => new PartDefect({ reason: `report of check '${checkId}': ${String(error)}` }),
  });

/**
 * What a program of the toolchain (`what`) prints of itself, run in a Tool Box of its own like a
 * check's (no network, the toolchain's mounts and PATH, an empty work directory removed after).
 * A probe that does not exit 0 with something printed builds no runner, nor one of a program
 * that printed what `problemOf` finds is not its facts.
 */
const probe = (
  driver: SandboxDriver["Service"],
  options: RunnerOptions,
  drainMs: number,
  {
    what,
    program,
    args,
    problemOf,
  }: {
    readonly what: string;
    readonly program: string;
    readonly args: ReadonlyArray<string>;
    readonly problemOf: (text: string) => string | undefined;
  },
): Effect.Effect<string, PartDefect> =>
  Effect.scoped(
    Effect.gen(function* () {
      const dir = join(options.scratch, workName("probe"));
      yield* Effect.acquireRelease(
        Effect.try({
          // The box's UID reads it through the group, whatever the umask (audit 3b-2 #1).
          try: () => {
            // Not recursive (addendum B4): a scratch this made would not be the box's
            // group's; the caller makes it (Options.scratch).
            mkdirSync(dir);
            chmodSync(dir, 0o2750);
          },
          catch: (error) => new PartDefect({ reason: `${what}: ${String(error)}` }),
        }),
        // A leftover that cannot be removed is no defect (review #18): left for the sweep.
        () =>
          Effect.sync(() => {
            try {
              rmSync(dir, { recursive: true, force: true });
            } catch {
              // Left for the sweep of scratch.
            }
          }),
      );
      const { exit, stdout, isCut } = yield* runInBox(
        driver,
        {
          argv: [program, ...args],
          cwd: dir,
          mounts: [
            ...(options.toolchain.mounts ?? []).map((path) => ({
              host: path,
              box: path,
              mode: "ro" as const,
            })),
            { host: dir, box: dir, mode: "ro" },
          ],
          env: boxEnv(options.toolchain),
          network: { kind: "none" },
          limits: {
            memoryMaxBytes: DEFAULTS.memoryMaxBytes,
            tasksMax: DEFAULTS.tasksMax,
            cpuQuotaPercent: 100,
            runtimeMaxSec: PROBE_SECONDS,
          },
        },
        { what, maxBytes: MAX_PROBE_BYTES, drainMs },
      );
      if (exit.reason !== "exited" || exit.code !== 0) {
        return yield* new PartDefect({
          reason: `${what}: its probe ${howItEnded(exit)}`,
        });
      }
      if (isCut) {
        return yield* new PartDefect({
          reason: `${what}: its probe printed more than ${MAX_PROBE_BYTES} bytes`,
        });
      }
      const text = stdout.toString("utf8").trim();
      if (text === "") {
        return yield* new PartDefect({ reason: `${what}: its probe printed nothing` });
      }
      const why = problemOf(text);
      if (why !== undefined) return yield* new PartDefect({ reason: `${what}: ${why}` });
      return text;
    }),
  );

/** What runs once the packages are in, each program by its place; none that no box can start. */
export const afterInstallOf = ({ dependencies, toolchain }: RunnerOptions, node: string) =>
  (dependencies?.afterInstall ?? []).map(([name, ...args]) => {
    const program = Object.hasOwn(toolchain.commands, name)
      ? toolchain.commands[name]!
      : name === "bun"
        ? dependencies!.bun
        : undefined;
    if (program === undefined || startedBy(program, node, toolchain.mounts ?? []) === undefined) {
      throw new PartDefect({ reason: `afterInstall: the toolchain cannot run '${name}'` });
    }
    return { command: [name, ...args].join(" "), argv: [program, ...args] as const };
  });

/** The bun that installs, as measured, or undefined where nothing is to be installed. */
export const measureInstall = (
  driver: SandboxDriver["Service"],
  options: RunnerOptions,
  drainMs: number,
) =>
  Effect.gen(function* () {
    const { dependencies, toolchain } = options;
    if (dependencies === undefined) return undefined;
    if (options.lockfile !== null) {
      return yield* new PartDefect({
        reason: "dependencies: a runner that installs them takes no lockfile of the host's",
      });
    }
    const { bun } = dependencies;
    const sha256 = mountedHash(bun, toolchain.mounts ?? []);
    if (sha256 === undefined) {
      return yield* new PartDefect({
        reason: `dependencies: bun is no executable file in the toolchain's mounts: ${bun}`,
      });
    }
    const version = yield* probe(driver, options, drainMs, {
      what: "the box's bun",
      program: bun,
      args: ["--version"],
      problemOf: (text) =>
        /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(text)
          ? undefined
          : "its probe printed no version",
    });
    if (dependencies.version !== undefined && dependencies.version !== version) {
      return yield* new PartDefect({
        reason: `dependencies: ${bun} is bun ${version} by now, not the ${dependencies.version} it was to be`,
      });
    }
    yield* Effect.try({
      try: () => afterInstallOf(options, driver.boxTools.node),
      catch: (error) => error as PartDefect,
    });
    const facts: InstallFacts = {
      manager: "bun",
      version,
      sha256,
      platform: process.platform,
      arch: process.arch,
    };
    return facts;
  });

/** The largest manifest read, a lockfile of a few thousand packages included. */
const MAX_MANIFEST_BYTES = 16 << 20;

/** What `planInstall` looks at of a tree, from the store alone. */
export const filesOf = (diff: TreeDiff["Service"], tree: string) =>
  Effect.gen(function* () {
    const paths = yield* diff.pathsOf(tree);
    const entries = yield* diff.entriesAt(tree, paths.filter(isManifestPath), MAX_MANIFEST_BYTES);
    const manifests = new Map(
      [...entries].map(([path, entry]) => [
        path,
        entry.kind === "file" && entry.content !== undefined && isUtf8(entry.content)
          ? entry.content.toString("utf8")
          : null,
      ]),
    );
    return { paths, manifests };
  });

/** What the log may say of a tree whose dependencies are not installed: no word of the tree's. */
const REFUSED = {
  modules: "a check's tree has a node_modules of its own",
  manager: "the dependencies of this repository cannot be installed here",
  changed: "the lockfile of a check's tree is not the factory's own",
  lockfile: "the lockfile of a check's tree cannot be installed from",
  settings: "the package manager's settings of this repository hold a credential",
} as const;

/** On the outcome of a check that failed with no box opened: what it checks was never seen to fail. */
export const NEVER_STARTED = { notStarted: true } as const;
export const neverStarted = (outcome: object): boolean => "notStarted" in outcome;

/** What an AI is told where its tree's dependencies cannot be installed. */
const sentBackReport = (reasons: ReadonlyArray<string>): string =>
  [
    "This check did not run: the dependencies of this work cannot be installed.",
    ...reasons.map((reason) => `- ${reason}`),
    "",
    "To add, change or remove a package, edit the dependencies in package.json and nothing else:",
    "a package of the public npm registry by its own name, with a range of versions. The factory",
    "writes bun.lock and installs. Undo any other change named above, or do without the package.",
    "",
  ].join("\n");

/**
 * The runner's fingerprint (REPORT 3b-2; §16): each command by what it is (the driver's
 * node as measured in a box, a file in the mounts by its hash, `unusable` for one the
 * runner refuses to run), the PATH and mounts, the judging rules' version, the lockfile.
 */
const measure = (driver: SandboxDriver["Service"], options: RunnerOptions, drainMs: number) =>
  Effect.gen(function* () {
    const { toolchain } = options;
    const mounts = toolchain.mounts ?? [];
    // Audit 3b-2 B6: no PATH that searches the work tree, no mount the box cannot show.
    const problem = toolchainProblem(toolchain.path, mounts);
    if (problem !== undefined) {
      return yield* new PartDefect({ reason: `toolchain: ${problem}` });
    }
    const names = Object.keys(toolchain.commands);
    const node = names.some((name) => toolchain.commands[name] === driver.boxTools.node)
      ? yield* probe(driver, options, drainMs, {
          what: "the box's node",
          program: driver.boxTools.node,
          args: PROBE,
          problemOf: probeProblem,
        })
      : undefined;
    // Entries, not assignments: a command named "__proto__" stays a command.
    const entries: Array<readonly [string, { readonly path: string; readonly identity: string }]> =
      [];
    for (const name of names) {
      const path = toolchain.commands[name]!;
      const by = startedBy(path, driver.boxTools.node, mounts);
      const identity = by === "node" ? `node ${node}` : (by ?? "unusable");
      entries.push([name, { path, identity }]);
    }
    const commands = Object.fromEntries(entries);
    // Audit 3b-2 B2: the checks run only what was measured runnable here, by its identity.
    const runnable = new Map(
      entries
        .filter(([, { identity }]) => identity !== "unusable")
        .map(([name, { identity }]) => [name, identity] as const),
    );
    const lockfile =
      options.lockfile === null
        ? null
        : yield* Effect.try({
            try: () => readLockfile(options.lockfile!),
            catch: (error) =>
              new PartDefect({
                reason: `lockfile: ${error instanceof Error ? error.message : String(error)}`,
              }),
          });
    const install = yield* measureInstall(driver, options, drainMs);
    return {
      runnable,
      install,
      toolchainDigest: toolchainDigestOf({
        driver: `${driver.name} ${process.arch}`,
        commands,
        path: toolchain.path,
        mounts,
      }),
      depsDigest:
        install === undefined
          ? depsDigestOf(lockfile)
          : installDigestOf(install, options.dependencies?.afterInstall),
    };
  });

export const snapshotToolRunnerLayer = (options: RunnerOptions) => {
  // A copy taken when the options are given (audit 3b-2 #2, addendum N1): the checks run
  // with the toolchain that was fingerprinted, whatever the caller changes later.
  const toolchain = structuredClone(options.toolchain);
  return Layer.effect(
    ToolRunner,
    Effect.gen(function* () {
      const driver = yield* SandboxDriver;
      const trees = yield* TreeStore;
      const diff = yield* TreeDiff;
      const limits = { ...DEFAULTS, ...options };
      const mounts = toolchain.mounts ?? [];
      // REPORT 3b-2: measured once, before any run is started on this runner (3b-3).
      const { runnable, install, ...fingerprint } = yield* measure(
        driver,
        { ...options, toolchain },
        limits.drainMs,
      );
      const dependencies = options.dependencies;
      const bun =
        dependencies === undefined || install === undefined
          ? undefined
          : {
              facts: install,
              program: dependencies.bun,
              store: yield* openBunStore({
                driver,
                afterInstall: afterInstallOf({ ...options, toolchain }, driver.boxTools.node),
                bun: dependencies.bun,
                mounts,
                path: toolchain.path,
                facts: install,
                store: dependencies.store,
                scratch: options.scratch,
                ...(dependencies.keep === undefined ? {} : { keep: dependencies.keep }),
                drainMs: limits.drainMs,
              }),
            };
      /** What is to be installed for a check, or why its tree is not checked. */
      const planOf = (req: { readonly treeSha: string; readonly baseTreeSha: string }) =>
        Effect.gen(function* () {
          if (bun === undefined) return undefined;
          const still = mountedHash(bun.program, mounts) === bun.facts.sha256;
          if (!still) {
            return yield* new PartDefect({
              reason: `dependencies: bun is not the file that was measured: ${bun.program}`,
            });
          }
          const base = yield* filesOf(diff, req.baseTreeSha);
          const tree = yield* filesOf(diff, req.treeSha);
          const plan = planInstall(base, tree, bun.facts.version, bun.store.writtenFor);
          if (plan.kind === "none") return undefined;
          if (plan.kind === "refused") {
            return yield* new PartDefect({
              reason: `dependencies: ${plan.why}`,
              detail: REFUSED[plan.about],
            });
          }
          if (plan.kind === "sentBack") return plan;
          return { kind: "install", plan, store: bun.store } as const;
        }).pipe(
          Effect.catchTag("TreeError", (error) => Effect.fail(defect("dependencies")(error))),
        );
      return {
        fingerprint: Effect.succeed(fingerprint),
        check: (req) =>
          Effect.gen(function* () {
            const [name, ...args] = req.node.command;
            // Own names only (review #5, #12): "toString" is no command. The bun that installs
            // goes by its name as well: its version and bytes are in the digest of the
            // dependencies, so the toolchain's stays as it was.
            const isOwn = name !== undefined && Object.hasOwn(toolchain.commands, name);
            const program = isOwn
              ? toolchain.commands[name]
              : name === "bun"
                ? bun?.program
                : undefined;
            if (program === undefined) {
              return yield* new PartDefect({
                reason: `check '${req.node.checkId}': the toolchain has no command '${name}'`,
              });
            }
            // A command the box cannot start would exit like a check (review #3, audit
            // R2-B3, review #25): it is the driver's own node, or an executable regular file
            // inside one of the toolchain's mounts (seen at the same path in the box), as
            // measured when the runner was built: never one it fingerprinted as unusable
            // (audit 3b-2 B1, B2).
            // And still is (addendum B2): a mounted file is checked again just before it
            // runs, the same file with no symlink, or it is not run.
            const measured = isOwn ? runnable.get(name) : `sha256 ${bun?.facts.sha256}`;
            const asMeasured = Effect.suspend(() =>
              measured !== undefined &&
              (program === driver.boxTools.node ||
                measured === `sha256 ${mountedHash(program, mounts) ?? "none"}`)
                ? Effect.void
                : Effect.fail(
                    new PartDefect({
                      reason: `check '${req.node.checkId}': the toolchain's '${name}' is neither the driver's node nor an executable file in its mounts: ${program}`,
                    }),
                  ),
            );
            yield* asMeasured;
            // A sanitized read-only .git is not built yet (review #14): refused, never run
            // without it under its digest.
            if (req.node.gitMetadata === "sanitized_ro_head") {
              return yield* new PartDefect({
                reason: `check '${req.node.checkId}': gitMetadata 'sanitized_ro_head' is not supported yet`,
              });
            }
            // node --test is observed (audit B1, B4): the runner adds its own TAP reporter,
            // written to a file the runner made, and reads only that file's summary. A check
            // that picks its own reporters is refused, so the pairing of reporters and
            // destinations stays the runner's.
            // The driver's node under any name is node (audit 3b-2 B3), as measure() saw it.
            const mode =
              name === "node" || program === driver.boxTools.node
                ? nodeTestMode(args)
                : { mode: "plain" as const };
            if (mode.mode === "refused") {
              return yield* new PartDefect({ reason: `check '${req.node.checkId}': ${mode.why}` });
            }
            const nodeTest = mode.mode === "test";
            const vitest =
              (name === "node" || program === driver.boxTools.node) && !nodeTest
                ? vitestMode(args)
                : { mode: "plain" as const };
            // Known by its bytes, as the proof's key knows it: the key does not say where it is.
            const bunRun =
              bun !== undefined && measured === `sha256 ${bun.facts.sha256}`
                ? bunMode(args)
                : { mode: "plain" as const };
            const why =
              vitest.mode === "refused"
                ? vitest.why
                : bunRun.mode === "refused"
                  ? bunRun.why
                  : undefined;
            if (why !== undefined) {
              return yield* new PartDefect({ reason: `check '${req.node.checkId}': ${why}` });
            }
            const bunTest = bunRun.mode === "test";
            const isObserved = nodeTest || vitest.mode === "test" || bunTest;
            const install = yield* planOf(req);
            if (install?.kind === "sentBack") {
              // The tree's own fault, so its check failed: the AI reads why, and tries again as
              // often as it may for any check (deps-store.md §11-3).
              if (!Object.values(req.node.exitCodePortMap).includes("fail")) {
                return yield* new PartDefect({
                  reason: `check '${req.node.checkId}': ${install.reasons.join("; ")}`,
                  detail: "a check's dependencies cannot be installed, and it has no port for that",
                });
              }
              const text = Buffer.from(sentBackReport(install.reasons));
              return {
                _tag: "exited" as const,
                port: "fail",
                report: yield* report(options.reports, req.node.checkId, redacted(text, [])),
                ...NEVER_STARTED,
              };
            }
            const id = randomBytes(8).toString("hex");
            const dir = join(options.scratch, workName("check", id));
            const observations = join(options.scratch, workName("observe", id));
            // The file the check's own test runner writes its result to.
            const observed = nodeTest ? OBSERVED.tap : bunTest ? OBSERVED.bun : OBSERVED.vitest;
            const seen = join(observations, observed.name);
            const home = join(options.scratch, workName("home", id));
            const out = collect(limits.maxOutputBytes);
            const exit = yield* Effect.scoped(
              Effect.gen(function* () {
                // A leftover that cannot be removed is no failure of the check (review #18).
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    for (const path of [dir, observations]) {
                      try {
                        rmSync(path, { recursive: true, force: true });
                      } catch {
                        // Left for the sweep of scratch.
                      }
                    }
                  }),
                );
                if (install !== undefined) {
                  // On Linux what the boxes wrote is their own user's: a box removes it, after
                  // the check has given its result.
                  yield* Effect.addFinalizer(() => install.store.discard([dir, home]));
                }
                yield* trees.materialize(req.treeSha, dir).pipe(Effect.mapError(defect("tree")));
                const writable =
                  install === undefined
                    ? []
                    : yield* Effect.gen(function* () {
                        yield* Effect.try({
                          try: () => {
                            mkdirSync(home);
                            chmodSync(home, 0o2770);
                          },
                          catch: (error) => new PartDefect({ reason: `home: ${String(error)}` }),
                        });
                        const made = yield* install.store.installInto(install.plan, dir, home);
                        return [...made, home];
                      });
                // Made by the runner and group-writable, so a box of another UID writes into it
                // (node truncates, it does not recreate); the runner keeps a descriptor on it.
                const seenFd = isObserved
                  ? yield* Effect.acquireRelease(
                      Effect.try({
                        try: () => {
                          mkdirSync(observations);
                          chmodSync(observations, 0o2770);
                          writeFileSync(seen, "");
                          chmodSync(seen, 0o660);
                          return openSync(seen, "r");
                        },
                        catch: (error) =>
                          new PartDefect({ reason: `observation: ${String(error)}` }),
                      }),
                      (fd) => Effect.sync(() => closeSync(fd)),
                    )
                  : undefined;
                // Its packages can take minutes to come: long enough to be upgraded in.
                if (install !== undefined) yield* asMeasured;
                const box = yield* driver
                  .open({
                    id: `tool-${randomBytes(6).toString("hex")}`,
                    argv: nodeTest
                      ? [
                          program,
                          "--test-reporter=spec",
                          "--test-reporter-destination=stdout",
                          "--test-reporter=tap",
                          `--test-reporter-destination=${seen}`,
                          ...args,
                        ]
                      : vitest.mode === "test"
                        ? [
                            program,
                            ...args.slice(0, vitest.at),
                            "--reporter=default",
                            "--reporter=json",
                            `--outputFile.json=${seen}`,
                            ...args.slice(vitest.at),
                          ]
                        : bunTest
                          ? [
                              program,
                              "test",
                              "--reporter=junit",
                              `--reporter-outfile=${seen}`,
                              ...args.slice(1),
                            ]
                          : [program, ...args],
                    cwd: dir,
                    mounts: [
                      ...mounts.map((path) => ({
                        host: path,
                        box: path,
                        mode: "ro" as const,
                      })),
                      { host: dir, box: dir, mode: "ro" },
                      ...writable.map((path) => ({ host: path, box: path, mode: "rw" as const })),
                      ...(isObserved
                        ? // The file alone, not its directory (review #17, #18, #23): the box
                          // writes into it but cannot replace it, put a FIFO or a link in
                          // its place, or leave anything beside it.
                          [{ host: seen, box: seen, mode: "rw" as const }]
                        : []),
                    ],
                    hide: [],
                    env: boxEnv(toolchain, req.scope, install === undefined ? undefined : home),
                    network: { kind: "none" },
                    limits: {
                      memoryMaxBytes: limits.memoryMaxBytes,
                      tasksMax: limits.tasksMax,
                      cpuQuotaPercent: 100,
                      runtimeMaxSec: Math.max(1, Math.ceil(req.node.timeoutMs / 1000)),
                    },
                  })
                  .pipe(Effect.mapError(defect("tool box")));
                yield* box.closeStdin;
                const readers = [
                  yield* Effect.forkScoped(Stream.runForEach(box.stdout, out.take)),
                  yield* Effect.forkScoped(Stream.runForEach(box.stderr, out.take)),
                ];
                const exit = yield* box.exit.pipe(Effect.mapError(defect("tool box")));
                // The streams end with the box. Their last chunks are read before the
                // outcome; an output that fails, or never ends (a detached child holding
                // the pipes), is the part's defect, never a pass on a part of it (review #11).
                // One deadline from the box's exit for both streams (R2-B5).
                yield* Effect.forEach(readers, (reader) =>
                  Fiber.join(reader).pipe(Effect.mapError(defect("tool box output"))),
                ).pipe(
                  Effect.timeoutOrElse({
                    duration: limits.drainMs,
                    orElse: () =>
                      Effect.fail(
                        new PartDefect({
                          reason: `check '${req.node.checkId}': its output did not end with its box`,
                        }),
                      ),
                  }),
                );
                // The observed summary, read before the work trees go (a summary is at the end).
                const observedText =
                  seenFd === undefined
                    ? undefined
                    : yield* Effect.try({
                        try: () => readObserved(seenFd, observed),
                        catch: (error) =>
                          new PartDefect({ reason: `observation: ${String(error)}` }),
                      });
                // node writes its TAP header first: an exit with no header is a node that
                // never started (the launcher failed), not a check's end (R2-B3).
                if (
                  nodeTest &&
                  observedText !== undefined &&
                  exit.reason === "exited" &&
                  !/^TAP version /m.test(observedText)
                ) {
                  return yield* new PartDefect({
                    reason: `check '${req.node.checkId}': node --test did not start`,
                  });
                }
                const passedIn = nodeTest ? passedTests : bunTest ? passedInBun : passedInVitest;
                const counted =
                  observedText === undefined ? undefined : { passed: passedIn(observedText) };
                return { exit, observed: counted };
              }),
            );
            const outcome = checkOutcome(req.node.exitCodePortMap, exit.exit, exit.observed);
            // The box ran: its output is the report, whether the check exited or failed
            // (a timeout, a crash, an exit code nothing declares; review #6).
            return {
              ...outcome,
              report: yield* report(options.reports, req.node.checkId, out.bytes()),
            };
          }),
      } satisfies ToolRunner["Service"];
    }),
  );
};
