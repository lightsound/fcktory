import { chmodSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { Effect, Exit, Fiber, Scope, Semaphore } from "effect";
import { PartDefect } from "../engine/services.ts";
import { type Image, imageOf, MAX_IMAGE } from "../mcp/browser.ts";
import { type AskedCommand, askedCommand } from "../mcp/run-command.ts";
import { takeAway } from "../sandbox/remove-tree.ts";
import { redactStrings } from "../sandbox/claude/secret-scan.ts";
import { SandboxDriver } from "../sandbox/types.ts";
import { TreeDiff, TreeStore } from "../tree/store.ts";
import { howItEnded, runInBox } from "./box-run.ts";
import { kitEnv } from "./browser-kit.ts";
import { emptyByBox, openBunStore, workName } from "./deps/bun-store.ts";
import { planInstall } from "./deps/plan.ts";
import { NoPorts, openLiveBox, openPorts } from "./live-box.ts";
import {
  afterInstallOf,
  boxEnv,
  collect,
  DEFAULTS,
  filesOf,
  measureInstall,
  type RunnerOptions,
} from "./snapshot-runner.ts";

/*
 * Runs the commands an AI asks for while it works (docs/design/do-command.md, stage 6 ② and ③), in
 * one box for each step that has the work tree, the checks' tools and node_modules, and neither
 * the AI's login and broker nor a network. An AI that writes runs them in its own work tree; one
 * that only reads, in a copy that is thrown away. All of them have ended before the work is sealed.
 */

/** What an AI is given back of a command's output: a CLI cuts more by itself, in its own way. */
const MAX_OUTPUT = 24 << 10;
const HEAD_OUTPUT = 4 << 10;
/** The packages' folder in a tree. */
const MODULES = "node_modules";
/** Where a box that remaps paths sees the work, as the AI's box does. */
const WORK_BOX = "/work";
/** The ports of an app in a box that has a network of its own. */
const BOX_PORTS = [21_001, 21_002, 21_003, 21_004];
const LIMITS = { memoryMaxBytes: 4 * 2 ** 30, tasksMax: 1024, cpuQuotaPercent: 400 };
const CLEAR_SECONDS = 120;

/** One AI's execution, as its commands need it. */
interface Step {
  readonly execId: string;
  /** The tree the run began from, and the one the AI was given. */
  readonly baseTreeSha: string;
  readonly inputTreeSha: string;
  /** The AI's work tree on the host. */
  readonly work: string;
  /** Whether what a command changes there is the AI's work. */
  readonly writable: boolean;
  /** When the execution's time is over (Unix ms). */
  readonly deadline: number;
  readonly knownSecrets: ReadonlyArray<string>;
}

export interface CommandSession {
  /** Whether a command runs, or its packages are being installed. */
  readonly busy: () => boolean;
  /** Takes no more commands, and ends those that run: when it returns, none is left. */
  readonly close: Effect.Effect<void>;
  /**
   * Takes out of the work tree what a command leaves that is no work, once nothing writes it any
   * more, and throws it away: every node_modules (the factory's, too large to be looked through,
   * and not kept out of a tree by all `.gitignore`s) and every .git (a test's, say: no tree may
   * hold another repository, and the whole work would be refused for it). Gives where the work
   * is now: moved first, where a process a command left may live on (`takeAway`).
   */
  readonly clear: Effect.Effect<string, PartDefect>;
}

export interface CommandDesk {
  readonly open: (step: Step) => Effect.Effect<CommandSession, never, Scope.Scope>;
  /** The same for a work tree an earlier process left, whose boxes were swept. */
  readonly clear: (work: string, inputTreeSha: string) => Effect.Effect<string, PartDefect>;
  /** Whether the AI of an execution may run commands now. */
  readonly has: (execId: string) => boolean;
  /** Runs what a call asked for, if `isRunning` yet once its turn comes: what the AI is told. */
  readonly run: (
    execId: string,
    args: unknown,
    isRunning: Effect.Effect<boolean>,
  ) => Effect.Effect<string>;
  /** An image a command made, or why there is none; where the AIs have a browser alone. */
  readonly view?: (execId: string, args: unknown) => Effect.Effect<Image | string>;
}

/** Said where the box had ended between two commands, by whether all of it is gone for certain. */
const renewed = (isSwept: boolean) =>
  `[the sandbox had ended: this command ran in a new one${isSwept ? ", and nothing of before runs in the background" : ". What ran in the background may still run"}]`;
/** Said where the box ended with a command: that ended it, or was given up on. */
const gone = (isSwept: boolean) =>
  `[the sandbox ended with it${isSwept ? ", and all that ran in the background" : ""}: the next command gets a new one${isSwept ? "" : ". What ran in the background may still run"}]`;
const NO_PORTS =
  "Not run: no ports of this machine could be kept from others for an app. Try again, or do without.";

const STUCK =
  "Not run: the packages could not be installed, and what is left of them could not be taken away. No command runs in this step.";

const CLOSED = "No command runs any more: the work was submitted, or its time is over.";

/** How a command ended, as far as that is known: the end of the box is not the command's own. */
const endOf = (
  end: Effect.Success<ReturnType<Effect.Success<ReturnType<typeof openLiveBox>>["ask"]>>,
  timeoutSeconds: number,
): string => {
  if ("lost" in end)
    return end.lost === "time"
      ? `stopped after ${timeoutSeconds} s: it did not end in time, and its result is not known`
      : "stopped: the sandbox answers no more, and its result is not known";
  if ("box" in end)
    return end.box.reason === "oom"
      ? "stopped: it used more memory than it may"
      : end.box.reason === "exited"
        ? "stopped: the sandbox ended before it, and its result is not known"
        : end.box.reason === "timeout"
          ? `stopped after ${timeoutSeconds} s: it did not end in time`
          : `stopped (${end.box.reason})`;
  return end.isLate === true
    ? `stopped after ${timeoutSeconds} s: it did not end in time`
    : `exit code ${end.code ?? `none (${end.signal ?? end.error ?? null})`}`;
};

/** What git keeps a repository in. */
const REPOSITORY = ".git";

/**
 * Finds each topmost entry of the given names (a JSON list, in lower case) below the working
 * directory, following no link, and opens them and the folders on the way to them, for the group
 * too: a command may have locked them. With a folder given it moves them there; without one it
 * prints where they are.
 */
const CLEARER = `
const fs = require("node:fs");
const { dirname, join } = require("node:path");
const [names, to] = process.argv.slice(1);
const wanted = JSON.parse(names);
const found = [];
const open = (dir) => {
  // One that is not of this user is the control plane's own.
  try { fs.chmodSync(dir, 0o2770); } catch (error) { if (error.code !== "EPERM") throw error; }
};
const list = (dir) => fs.readdirSync(dir, { withFileTypes: true });
const walk = (dir) => {
  let entries;
  try { entries = list(dir); } catch (error) {
    if (error.code !== "EACCES") throw error;
    open(dir);
    entries = list(dir);
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (wanted.includes(entry.name.toLowerCase())) {
      for (let at = dir; ; at = dirname(at)) {
        open(at);
        if (at === ".") break;
      }
      if (entry.isDirectory()) open(path);
      if (to !== undefined) fs.renameSync(path, join(to, String(found.length)));
      found.push(path);
    } else if (entry.isDirectory()) {
      try { walk(path); } catch (error) { if (error.code !== "EACCES") throw error; }
    }
  }
};
walk(".");
process.stdout.write(JSON.stringify(found));
`;

/**
 * Given the options of the runner that will check the trees: the same tools and packages. With the
 * folder of a browser (browser-kit.ts) the commands have that too, and ports for an app.
 */
export const openCommandDesk = (options: RunnerOptions, kit?: string) =>
  Effect.gen(function* () {
    const driver = yield* SandboxDriver;
    const trees = yield* TreeStore;
    const diff = yield* TreeDiff;
    const { dependencies, toolchain, scratch } = options;
    const drainMs = options.drainMs ?? DEFAULTS.drainMs;
    const mounts = toolchain.mounts ?? [];
    const remaps = driver.capabilities.remapsPaths;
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
    const discard = (dirs: ReadonlyArray<string>) =>
      store !== undefined
        ? store.discard(dirs)
        : Effect.forEach(
            dirs,
            (dir) => {
              const gone = join(scratch, workName("trash"));
              return Effect.try(() => renameSync(dir, gone)).pipe(
                Effect.andThen(
                  Effect.try(() => rmSync(gone, { recursive: true, force: true })).pipe(
                    Effect.catch(() => emptyByBox(driver, gone, drainMs)),
                  ),
                ),
                Effect.ignore,
              );
            },
            { discard: true },
          );
    const shared = (what: "home" | "trash" | "check") => {
      const dir = join(scratch, workName(what));
      mkdirSync(dir);
      chmodSync(dir, 0o2770);
      return dir;
    };

    const BROKEN = { isBroken: true, missing: "they could not be installed" };
    /** For the log alone: the words may name the host's folders. */
    const warn = ({ knownSecrets }: Step, error: unknown) =>
      Effect.logWarning(
        "the packages of an AI's commands",
        redactStrings(error instanceof PartDefect ? error.reason : String(error), knownSecrets),
      );

    /** Installs into `dir` what the AI's input tree names; why it did not, in words for the AI. */
    const install = (step: Step, dir: string, home: string) =>
      Effect.gen(function* () {
        if (store === undefined || facts === undefined) return { missing: undefined };
        const plan = planInstall(
          yield* filesOf(diff, step.baseTreeSha),
          yield* filesOf(diff, step.inputTreeSha),
          facts.version,
          store.writtenFor,
        );
        if (plan.kind === "none") return { missing: undefined };
        if (plan.kind === "refused") return { missing: plan.why };
        if (plan.kind === "sentBack") return { missing: plan.reasons.join("; ") };
        return yield* store.installInto(plan, dir, home, step.knownSecrets).pipe(
          Effect.as({ missing: undefined }),
          Effect.catchDefect((error) => Effect.fail(error)),
          // No command runs on a part of them.
          Effect.catch((error) =>
            Effect.andThen(
              warn(step, error),
              store.takeOut(plan, dir).pipe(
                Effect.as(BROKEN),
                Effect.catch((why) => Effect.as(warn(step, why), { ...BROKEN, isStuck: true })),
              ),
            ),
          ),
        );
      }).pipe(Effect.catch((error) => Effect.as(warn(step, error), BROKEN)));

    /** A folder with the step's files for its commands, a HOME they share, and what to say of it. */
    const prepare = (step: Step) =>
      Effect.gen(function* () {
        const home = yield* Effect.acquireRelease(
          Effect.sync(() => shared("home")),
          (dir) => discard([dir]),
        );
        const dir = step.writable
          ? step.work
          : yield* Effect.acquireRelease(
              Effect.sync(() => join(scratch, workName("check"))),
              (copy) => discard([copy]),
            );
        if (!step.writable) yield* trees.materialize(step.inputTreeSha, dir);
        return { dir, home };
      });
    type Place = Effect.Success<ReturnType<typeof prepare>>;

    /** The step's one box, for all its commands. */
    const openLive = ({ dir, home }: Place, step: Step) =>
      Effect.gen(function* () {
        const at = remaps ? WORK_BOX : dir;
        let opened: { readonly isSwept: () => boolean } | undefined;
        const app =
          kit === undefined
            ? undefined
            : remaps
              ? { ports: BOX_PORTS, guard: Effect.succeed(true) }
              : yield* openPorts(undefined, () => opened?.isSwept() !== false);
        const path = [
          ...(kit === undefined ? [] : [join(kit, "bin")]),
          ...toolchain.path,
          ...(dependencies === undefined ? [] : [dirname(dependencies.bun)]),
          `${at}/${MODULES}/.bin`,
        ];
        // The keeper runs on the driver's node, whatever the checks' tools are. A folder goes before
        // those within it.
        const tools = [
          ...(options.nodeMounts ?? []),
          ...mounts,
          ...(kit === undefined ? [] : [kit]),
        ];
        const box = yield* openLiveBox(
          driver,
          {
            cwd: at,
            mounts: [
              ...[...new Set(tools)]
                .toSorted()
                .map((path) => ({ host: path, box: path, mode: "ro" as const })),
              { host: dir, box: at, mode: "rw" },
              { host: home, box: home, mode: "rw" },
            ],
            env: {
              ...boxEnv({ ...toolchain, path: [...new Set(path)] }, [], home),
              CI: "1",
              ...(kit === undefined || app === undefined ? {} : kitEnv(kit, home, app.ports)),
            },
            network: { kind: "none" },
            ...(app === undefined ? {} : { appPorts: app.ports }),
            limits: {
              ...LIMITS,
              runtimeMaxSec: Math.max(1, Math.ceil((step.deadline - Date.now()) / 1000)),
            },
          },
          drainMs,
        );
        opened = box;
        return { ...box, guard: app?.guard ?? Effect.succeed(true) };
      });
    type Live = Effect.Success<ReturnType<typeof openLive>>;

    const sessions = new Map<
      string,
      {
        readonly view: (path: string) => Effect.Effect<Image | string>;
        readonly run: (
          asked: AskedCommand,
          isRunning: Effect.Effect<boolean>,
        ) => Effect.Effect<string>;
      }
    >();

    const clear = (given: string, inputTreeSha: string): Effect.Effect<string, PartDefect> =>
      Effect.gen(function* () {
        const work = driver.capabilities.reclaimsDetached ? given : takeAway(given);
        if (!existsSync(work)) return work;
        // Packages of the repository's own are its files; nothing is installed over them.
        const own = (yield* diff.pathsOf(inputTreeSha)).some((path) =>
          path.split("/").some((part) => part.toLowerCase() === MODULES),
        );
        const names = own ? [REPOSITORY] : [MODULES, REPOSITORY];
        const trash = shared("trash");
        yield* Effect.gen(function* () {
          // A box, for a Mac's may have left a process that swaps a folder for a link. On Linux
          // no process is left, and no rename goes from one mount to another.
          const { exit, stdout, isCut } = yield* runInBox(
            driver,
            {
              argv: [
                driver.boxTools.node,
                "-e",
                CLEARER,
                JSON.stringify(names),
                ...(remaps ? [] : [trash]),
              ],
              cwd: work,
              mounts: [
                ...(options.nodeMounts ?? mounts).map((path) => ({
                  host: path,
                  box: path,
                  mode: "ro" as const,
                })),
                ...[work, trash].map((path) => ({ host: path, box: path, mode: "rw" as const })),
              ],
              env: boxEnv(toolchain),
              network: { kind: "none" },
              limits: { ...LIMITS, runtimeMaxSec: CLEAR_SECONDS },
            },
            { what: "clear", maxBytes: 1 << 20, drainMs },
          );
          if (exit.reason !== "exited" || exit.code !== 0 || isCut)
            return yield* new PartDefect({
              reason: `what the commands left could not be taken out of the work: the box ${howItEnded(exit)}`,
            });
          if (remaps) {
            const found = JSON.parse(stdout.toString("utf8")) as ReadonlyArray<string>;
            for (const [at, path] of found.entries())
              renameSync(join(work, path), join(trash, String(at)));
          }
        }).pipe(Effect.ensuring(discard([trash])));
        return work;
      }).pipe(
        Effect.catchDefect((error) => Effect.fail(error)),
        Effect.mapError((error) =>
          error instanceof PartDefect
            ? error
            : new PartDefect({ reason: `clearing the work tree: ${String(error)}` }),
        ),
      );

    const open = (step: Step) =>
      Effect.gen(function* () {
        const outer = yield* Effect.scope;
        // The folders outlast the commands: a box that is ending still has them.
        const folders = yield* Scope.fork(outer);
        const running = yield* Scope.fork(outer);
        const one = yield* Semaphore.make(1);
        let isOpen = true;
        let count = 0;
        let wasUsed = false;
        let place: Place | undefined;
        /** Why there are no packages; not known before they were tried, nor after a try that broke. */
        let packages:
          | { readonly missing: string | undefined; readonly isStuck?: boolean }
          | undefined;
        let live:
          | { readonly box: Live; readonly scope: Scope.Closeable; isUsed: boolean }
          | undefined;
        /** The last box that commands ran in, until the AI is told that it is gone. */
        let past: Live | undefined;
        const leave = (one: NonNullable<typeof live>) =>
          Effect.suspend(() => {
            if (live === one) {
              live = undefined;
              if (one.isUsed) past = one.box;
            }
            return Scope.close(one.scope, Exit.void);
          });
        /** A box whose ports are its own alone: another one, once, where those of the last are not. */
        const enter = (given: Place) =>
          Effect.gen(function* () {
            if (live?.box.hasEnded() === true) yield* leave(live);
            for (const isLast of [false, true]) {
              if (live === undefined) {
                const scope = yield* Scope.fork(running);
                const box = yield* openLive(given, step).pipe(
                  Scope.provide(scope),
                  // Nothing ran in one that did not open: its ports go back at once.
                  Effect.onError(() => Scope.close(scope, Exit.void)),
                );
                live = { box, scope, isUsed: false };
              }
              const one = live;
              if (yield* one.box.guard) return one;
              yield* leave(one);
              if (isLast) break;
            }
            return yield* new NoPorts();
          });
        /** What a command came to; nothing, where none was sent. */
        const runIn = (
          given: Place,
          { command, timeoutSeconds }: AskedCommand,
          mayRun: Effect.Effect<boolean>,
        ) =>
          Effect.gen(function* () {
            const one = yield* enter(given);
            // Asked again: to open the box took its time.
            if (!(yield* mayRun)) return undefined;
            const before = past;
            past = undefined;
            one.isUsed = true;
            const out = collect(MAX_OUTPUT, HEAD_OUTPUT, step.knownSecrets);
            const timeoutMs = Math.min(timeoutSeconds * 1000, step.deadline - Date.now());
            const end = yield* one.box.ask({ command, timeoutMs }, (chunk) =>
              Effect.runSync(out.take(chunk)),
            );
            const isGone = "box" in end || "lost" in end;
            if (isGone) {
              yield* leave(one);
              past = undefined;
            }
            const notes = [
              ...(before === undefined ? [] : [renewed(before.isSwept())]),
              ...(isGone ? [gone(one.box.isSwept())] : []),
            ];
            const how = redactStrings(endOf(end, timeoutSeconds), step.knownSecrets);
            return { how, notes, output: out.bytes().toString("utf8"), isGone };
          });
        const look = (path: string) =>
          Effect.gen(function* () {
            // Asked in its turn, as of a command.
            if (!isOpen || Date.now() >= step.deadline) return CLOSED;
            if (live === undefined) return "No command has run yet: there is no image.";
            const one = live;
            const chunks: Array<Buffer> = [];
            let size = 0;
            const end = yield* one.box.ask({ image: path }, (chunk) => {
              size += chunk.length;
              if (size <= MAX_IMAGE) chunks.push(chunk);
            });
            if ("box" in end) return "The sandbox ended.";
            if ("lost" in end) {
              yield* leave(one);
              return "Not shown: the sandbox did not answer.";
            }
            if (end.error !== undefined)
              return `Not shown: ${redactStrings(end.error, step.knownSecrets)}`;
            if (size > MAX_IMAGE) return "Not shown: it has more than 3 MB.";
            const data = Buffer.concat(chunks);
            // As it is written alone: what is drawn in it no scan sees.
            if (step.knownSecrets.some((secret) => secret !== "" && data.includes(secret)))
              return "Not shown: a login is written in it.";
            return imageOf(data) ?? "Not shown: it is no PNG or JPEG file.";
          });
        const body = (asked: AskedCommand, isRunning: Effect.Effect<boolean>) =>
          Effect.gen(function* () {
            const mayRun = Effect.map(
              isRunning,
              (runs) => runs && isOpen && Date.now() < step.deadline,
            );
            // Asked here, not when the call came: it may have waited for others.
            if (!(yield* mayRun)) return CLOSED;
            place ??= yield* prepare(step).pipe(Scope.provide(folders));
            // Tried again: with nothing of the last command at work on them.
            if (packages === undefined && live !== undefined) yield* leave(live);
            const installed =
              packages ??
              (yield* install(step, place.dir, place.home).pipe(Scope.provide(folders)));
            if (!("isBroken" in installed) || "isStuck" in installed) packages = installed;
            if ("isStuck" in installed) return STUCK;
            if (!(yield* mayRun)) return CLOSED;
            const began = Date.now();
            const ran = yield* runIn(place, asked, mayRun);
            // The box ends with the step, and what it ran then is told of as before.
            if (ran === undefined || !isOpen || (ran.isGone && Date.now() >= step.deadline))
              return CLOSED;
            const seconds = ((Date.now() - began) / 1000).toFixed(1);
            const missing =
              installed.missing === undefined ? "" : `\n[no ${MODULES} here: ${installed.missing}]`;
            const { how, notes, output } = ran;
            return `${how} (${seconds} s)${missing}${notes.map((note) => `\n${note}`).join("")}\n${output === "" ? "[no output]" : output}`;
          }).pipe(Effect.catchTag("NoPorts", () => Effect.succeed(NO_PORTS)));
        /** Of the step, not of the call: a CLI that hangs up leaves no command unwatched. */
        const inStep = <A>(
          answer: Effect.Effect<A, unknown, never>,
          broken: string,
        ): Effect.Effect<A | string> =>
          Effect.forkIn(answer, running).pipe(
            Effect.flatMap(Fiber.await),
            Effect.map((exit) => (Exit.isSuccess(exit) ? exit.value : isOpen ? broken : CLOSED)),
          );
        const view = (path: string): Effect.Effect<Image | string> =>
          Effect.suspend(() =>
            // In turn with the commands: the box may have to end, and none may open before it has.
            isOpen ? inStep(one.withPermit(look(path)), "Not shown.") : Effect.succeed(CLOSED),
          );
        const run = (
          asked: AskedCommand,
          isRunning: Effect.Effect<boolean>,
        ): Effect.Effect<string> =>
          Effect.suspend(() => {
            if (!isOpen) return Effect.succeed(CLOSED);
            count += 1;
            wasUsed = true;
            return inStep(
              one
                .withPermit(body(asked, isRunning))
                .pipe(Effect.ensuring(Effect.sync(() => void (count -= 1)))),
              "The command could not be started. This is the factory's fault, not the command's.",
            );
          });
        const close = Effect.suspend(() => {
          isOpen = false;
          return Scope.close(running, Exit.void);
        });
        yield* Effect.acquireRelease(
          Effect.sync(() => sessions.set(step.execId, { run, view })),
          () =>
            Effect.andThen(
              Effect.sync(() => sessions.delete(step.execId)),
              close,
            ),
        );
        return {
          busy: () => count > 0,
          close,
          clear: Effect.suspend(() =>
            wasUsed && step.writable
              ? clear(step.work, step.inputTreeSha)
              : Effect.succeed(step.work),
          ),
        } satisfies CommandSession;
      });

    return {
      open,
      clear,
      has: (execId) => sessions.has(execId),
      run: (execId, args, isRunning) => {
        const asked = askedCommand(args);
        if ("problem" in asked) return Effect.succeed(`Not run: ${asked.problem}.`);
        return sessions.get(execId)?.run(asked, isRunning) ?? Effect.succeed(CLOSED);
      },
      ...(kit === undefined
        ? {}
        : {
            view: (execId: string, args: unknown) => {
              const { path } = (args ?? {}) as { readonly path?: unknown };
              if (typeof path !== "string" || path === "" || path.includes("\0"))
                return Effect.succeed("Not shown: path must be the path of a file.");
              return sessions.get(execId)?.view(path) ?? Effect.succeed(CLOSED);
            },
          }),
    } satisfies CommandDesk;
  });
