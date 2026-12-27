import { closeSync, constants, existsSync, fstatSync, openSync, readSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Clock, Deferred, Effect, Fiber, Layer, PubSub, Stream } from "effect";
import { AiExecutor, PartDefect, Secrets } from "../../engine/services.ts";
import { itemsOf } from "../../engine/tree.ts";
import type { ArtifactRef } from "../../schema/types.ts";
import { Bells, readRunEvents } from "../../store/events.ts";
import { type ExecState, readExecState } from "../../store/executions.ts";
import { liveControllers } from "../../store/lease.ts";
import { ReadSql } from "../../store/sql.ts";
import type { CommandDesk } from "../../tools/command-desk.ts";
import { TreeDiff, TreeStore, type TreeError } from "../../tree/store.ts";
import { removeTreeSync, takeAway, takenOf } from "../remove-tree.ts";
import { type BoxExit, SandboxDriver, type SandboxError } from "../types.ts";
import { execKey } from "../claude/args.ts";
import { refusalOf, type RunFacts, settleOutcome } from "../claude/outcome.ts";
import { SEAL_DEFAULTS } from "../claude/seal.ts";
import { redactStrings, scanSealed } from "../claude/secret-scan.ts";
import { initialLines, takeLines } from "../claude/stream.ts";
import { initialTail, keepTail, lastWords } from "./last-words.ts";
import { bytesOf, textsOf, whereFound, whereSearched } from "./secret-places.ts";
import {
  type AiAdapter,
  defect,
  loginOf,
  readsWork,
  selectAdapter,
  writesWork,
} from "./adapter.ts";

/*
 * The real AiExecutor for boxed AI CLIs (docs/design/m2-sandbox.md §11, §11-1,
 * m4-adapters.md): one box per execution, its CLI started and read through the adapter of
 * the role's binding, and the submission learned from the store alone (the box's stdout is
 * untrusted, audit 3a-3 B1-B3). A shell over the drivers and the pure parts (adapter
 * choice, outcome, scan); the integration tests with a fake claude on Lima and the Mac
 * guard it.
 */

interface Options {
  /** One per CLI; a role bound to any other CLI is a defect. */
  readonly adapters: ReadonlyArray<AiAdapter>;
  /** Where work trees go (`<root>/<execKey>`); a box of another UID writes them (setgid group). */
  readonly workRoot: string;
  /**
   * Gives a leftover work tree back to the control plane before it is removed (Linux: the
   * box's UID wrote it; `openForReadingAs`). Without it, it is removed as this user's.
   */
  readonly openWork?: (dir: string) => Effect.Effect<void, TreeError>;
  readonly limits: {
    readonly memoryMaxBytes: number;
    readonly tasksMax: number;
    readonly cpuQuotaPercent: number;
  };
  /** How long a box may run on after its submission before SIGTERM (default 6 s). */
  readonly drainMs?: number;
  /** From SIGTERM to SIGKILL (default 2 s). */
  readonly killGraceMs?: number;
  /** How long the box may print nothing before it is stopped idle_stalled (default 10 min). */
  readonly idleMs?: number;
  /** How often the store is read without a bell (default 1 s). */
  readonly pollMs?: number;
  /** Globs a submission must not change; `fcktory run` gives none: its Gate looks at them. */
  readonly protectedPaths?: ReadonlyArray<string>;
  /** The text of a check's report for the prompt (default: the end of its file URL). */
  readonly readReport?: (ref: ArtifactRef) => Effect.Effect<string | undefined>;
  /** The most bytes of changed files the secret scan reads; more is sandbox_violation. */
  readonly scanMaxBytes?: number;
  /**
   * What the factory itself writes into the tree of an AI's work before it is sealed: its
   * lockfile (deps-store.md §12-8), and what the settings' `fixes` make of it (do-command.md,
   * stage 6 ①). Asked once no secret was found in the tree, for the names it
   * holds go to the registry; the tree it gives back is searched again.
   */
  readonly settle?: (
    base: string,
    tree: string,
    step: {
      readonly nodeId: string;
      /** Whether a tree would be refused, before the names in it go to the registry. */
      readonly refuses: (tree: string) => Effect.Effect<boolean, PartDefect>;
      /** None for a seal that is resumed. */
      readonly observe?: AiRequest["observe"];
    },
  ) => Effect.Effect<string, PartDefect>;
  /** Whether a tree this step's AI left as it was is settled too: an earlier one may have written. */
  readonly settlesUnchanged?: (nodeId: string) => boolean;
  /** Runs the commands of the AIs of these executors, where they may read their work. */
  readonly commands?: {
    readonly desk: Pick<CommandDesk, "open" | "clear" | "view">;
    readonly executors: ReadonlyArray<string>;
  };
  /** A second search, once our own rules refuse nothing: whether a secret is in the texts. */
  readonly findsSecrets: (
    texts: Iterable<Uint8Array>,
  ) => Effect.Effect<boolean, { readonly message: string }>;
}

/** Where a box that remaps paths sees its work and the broker. */
const WORK_BOX = "/work";
const BROKER_BOX = "/run/fck/broker.sock";
const LINE_CHARS = 1 << 20;
const REPORT_TAIL_BYTES = 64 * 1024;
/** How long the output may go on after the box ended. */
const OUTPUT_DRAIN_MS = 5000;

/**
 * The last bytes of a report kept as a file URL: a regular file only, opened never
 * through a symlink nor waiting on a FIFO, and only the bytes read (review #14).
 */
const readReportTail = (ref: ArtifactRef): Effect.Effect<string | undefined> =>
  Effect.sync(() => {
    try {
      const fd = openSync(
        fileURLToPath(ref.uri),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) return undefined;
        const length = Math.min(stat.size, REPORT_TAIL_BYTES);
        const buffer = Buffer.alloc(length);
        const read = readSync(fd, buffer, 0, length, stat.size - length);
        return buffer.subarray(0, read).toString("utf8");
      } finally {
        closeSync(fd);
      }
    } catch {
      return undefined;
    }
  });

type Refusal = "secret_detected" | "sandbox_violation";
type AiRequest = Parameters<AiExecutor["Service"]["run"]>[0];
/** A tree an AI made, or why its submission is refused. */
type Taken =
  | { readonly tree: string }
  /** `detail`: where its secret is, in words. */
  | { readonly refused: Refusal; readonly detail?: string };
/** `where` is looked for only once somebody is to be told. */
interface Refused {
  readonly refused: Refusal;
  readonly where?: Effect.Effect<string>;
}
const refusedAs = ({ refused, where }: Refused): Effect.Effect<Taken> =>
  where === undefined
    ? Effect.succeed({ refused })
    : Effect.map(where, (detail) => ({ refused, detail }));

const SANDBOX_KINDS: ReadonlySet<TreeError["kind"]> = new Set([
  "SpecialFile",
  "NestedRepository",
  "OverLimit",
]);

export const boxExecutorLayer = (options: Options) =>
  Layer.effect(
    AiExecutor,
    Effect.gen(function* () {
      const driver = yield* SandboxDriver;
      const trees = yield* TreeStore;
      const diff = yield* TreeDiff;
      const store = yield* Effect.context<ReadSql | Bells>();
      const bells = yield* Bells;
      const drainMs = options.drainMs ?? SEAL_DEFAULTS.drainMs;
      const killGraceMs = options.killGraceMs ?? SEAL_DEFAULTS.killGraceMs;
      const pollMs = options.pollMs ?? 1000;
      const readReport = options.readReport ?? readReportTail;
      const scanMaxBytes = options.scanMaxBytes ?? 64 * 2 ** 20;
      const remaps = driver.capabilities.remapsPaths;
      /** The adapter of the role's CLI; none, or one with another login, is a defect. */
      const adapterOf = (binding: AiRequest["binding"]) => {
        const selected = selectAdapter(options.adapters, binding);
        return selected.ok
          ? Effect.succeed(selected.adapter)
          : Effect.fail(new PartDefect({ reason: selected.reason }));
      };
      /** What runs the commands of a node's AI; none where it may run none. */
      const deskOf = ({ executorId, workspace }: AiRequest["node"]) =>
        options.commands?.executors.includes(executorId) === true && readsWork(workspace)
          ? options.commands.desk
          : undefined;
      const stateOf = (execId: string) =>
        readExecState(execId).pipe(Effect.provideContext(store), Effect.mapError(defect("store")));

      /** Why `tree` and the submitted value are refused for what they hold, if they are (§11-1). */
      const search = (
        inputTreeSha: string,
        tree: string,
        output: unknown,
        knownSecrets: ReadonlyArray<string>,
      ): Effect.Effect<Refused | undefined, PartDefect> =>
        Effect.gen(function* () {
          const files = yield* Effect.result(diff.changedFiles(inputTreeSha, tree, scanMaxBytes));
          if (files._tag === "Failure") {
            if (files.failure.kind === "OverLimit") return { refused: "sandbox_violation" };
            return yield* defect("scan")(files.failure);
          }
          // Audit 3a-4 N3: a deleted protected path is a change to it as well.
          const deleted = yield* diff
            .deletedPaths(inputTreeSha, tree)
            .pipe(Effect.mapError(defect("scan")));
          const changedPaths = [...files.success.map(({ path }) => path), ...deleted];
          const findings = scanSealed({
            files: files.success,
            changedPaths,
            protectedPaths: options.protectedPaths ?? [],
            knownSecrets,
            submission: output,
          });
          const { findsSecrets } = options;
          const refused = refusalOf(findings);
          if (refused === "secret_detected")
            return { refused, where: whereFound(findings, findsSecrets, knownSecrets) };
          if (refused !== undefined) return { refused };
          const texts = textsOf(files.success, changedPaths, output);
          const found = yield* findsSecrets(bytesOf(texts)).pipe(Effect.mapError(defect("scan")));
          return found
            ? {
                refused: "secret_detected",
                where: whereSearched(texts, findsSecrets, knownSecrets),
              }
            : undefined;
        });

      /** The tree the run began from: what its checks compare with. */
      const baseOf = (runId: string) =>
        Effect.gen(function* () {
          const [first] = yield* readRunEvents(runId, 0).pipe(
            Effect.provideContext(store),
            Effect.mapError(defect("store")),
          );
          return first?.type === "run.created"
            ? first.data.env.baseTreeSha
            : yield* new PartDefect({ reason: `run ${runId} has no beginning` });
        });

      /**
       * The work tree as it is, or why the submission is refused. The box must be stopped (frozen
       * or ended) first.
       */
      const snapshotOf = (work: string, inputTreeSha: string): Effect.Effect<Taken, PartDefect> =>
        Effect.flatMap(Effect.result(trees.snapshot(work, inputTreeSha)), (snapshot) =>
          snapshot._tag === "Success"
            ? Effect.succeed<Taken>({ tree: snapshot.success })
            : SANDBOX_KINDS.has(snapshot.failure.kind)
              ? Effect.succeed<Taken>({ refused: "sandbox_violation" })
              : Effect.fail(defect("snapshot")(snapshot.failure)),
        );

      /**
       * Searches what was taken and the submitted value (§11-1), and has the factory's own part
       * of it written: a tree, or why the submission is refused. It may take long, and needs no box.
       */
      const settleTree = (
        taken: Taken,
        req: Pick<AiRequest, "inputTreeSha" | "state" | "node"> &
          Partial<Pick<AiRequest, "observe">>,
        output: unknown,
        knownSecrets: ReadonlyArray<string>,
      ): Effect.Effect<Taken, PartDefect> =>
        Effect.gen(function* () {
          const { inputTreeSha, state, node, observe } = req;
          if ("refused" in taken) return taken;
          const made = taken.tree;
          const refused = yield* search(inputTreeSha, made, output, knownSecrets);
          if (refused !== undefined) return yield* refusedAs(refused);
          const isSettled = made === inputTreeSha && options.settlesUnchanged?.(node.id) !== true;
          if (options.settle === undefined || isSettled) return { tree: made };
          const tree = yield* options.settle(yield* baseOf(state.run.runId), made, {
            nodeId: node.id,
            refuses: (tree) =>
              Effect.map(
                search(inputTreeSha, tree, output, knownSecrets),
                (why) => why !== undefined,
              ),
            ...(observe === undefined
              ? {}
              : { observe: (told) => observe(redactStrings(told, knownSecrets)) }),
          });
          const again =
            tree === made ? undefined : yield* search(inputTreeSha, tree, output, knownSecrets);
          return again === undefined ? { tree } : yield* refusedAs(again);
        });

      const run: AiExecutor["Service"]["run"] = (req) =>
        Effect.gen(function* () {
          const adapter = yield* adapterOf(req.binding);
          if (!("socketPath" in req.broker)) {
            return yield* new PartDefect({ reason: "a box reaches its broker only on a socket" });
          }
          const socket = req.broker.socketPath;
          const nothing = { tokens: 0, costUsd: 0 } as const;
          const login = yield* Effect.result(loginOf(adapter));
          if (login._tag === "Failure") {
            return { _tag: "failed", failure: "auth_required", ...nothing } as const;
          }
          const knownSecrets = [...login.success.secrets, req.capability];
          const key = execKey(req.execId);
          const work = join(options.workRoot, key);
          const checks = yield* Effect.forEach(req.input.checks, (check) =>
            check.report === undefined
              ? Effect.succeed({ ...check, report: undefined })
              : Effect.map(readReport(check.report), (report) => ({ ...check, report })),
          );
          const prompt = {
            instruction: req.instruction,
            ports: req.node.portJsonSchemas,
            items: itemsOf(req.scope),
            input: {
              gates: req.input.gates,
              ports: req.input.ports,
              checks: checks.map(({ report, ...check }) =>
                report === undefined ? check : { ...check, report },
              ),
              missing: req.input.missing,
              machineChecked: req.input.machineChecked,
              toVerify: req.input.toVerify,
              prior: req.input.prior,
              priorLeft: req.input.priorLeft,
              changed: req.input.changed,
              change: req.input.change,
              findings: req.input.findings,
            },
          };

          return yield* Effect.scoped(
            Effect.gen(function* () {
              // A fresh work tree each time; a leftover of this id (a crashed try) goes first,
              // even what its box locked (review #13).
              const broken = (error: unknown) =>
                new PartDefect({ reason: `work tree: ${String(error)}` });
              if (!driver.capabilities.reclaimsDetached)
                yield* Effect.try({ try: () => takeAway(work), catch: broken });
              for (const left of [work, takenOf(work)]) {
                if (existsSync(left) && options.openWork !== undefined) {
                  yield* options.openWork(left).pipe(Effect.mapError(defect("work tree")));
                }
                yield* Effect.try({
                  try: () =>
                    options.openWork === undefined
                      ? removeTreeSync(left)
                      : rmSync(left, { recursive: true, force: true }),
                  catch: broken,
                });
              }
              yield* trees
                .materialize(req.inputTreeSha, work)
                .pipe(Effect.mapError(defect("work tree")));
              const desk = deskOf(req.node);
              const commands =
                desk === undefined
                  ? undefined
                  : yield* desk.open({
                      execId: req.execId,
                      baseTreeSha: yield* baseOf(req.state.run.runId),
                      inputTreeSha: req.inputTreeSha,
                      work,
                      writable: writesWork(req.node.workspace),
                      deadline: req.deadline,
                      knownSecrets,
                    });
              const brokerBox = remaps ? BROKER_BOX : socket;
              const workBox = remaps ? WORK_BOX : work;
              const session = yield* login.success.open({
                key,
                timeoutMs: req.timeoutMs,
                deadline: req.deadline,
                model: req.binding.model,
                effort: req.binding.effort,
                accountId: req.binding.accountId,
                capability: req.capability,
                mcpBridge: {
                  node: driver.boxTools.node,
                  script: driver.boxTools.mcpBridge,
                  socket: brokerBox,
                },
                files: readsWork(req.node.workspace) ? workBox : undefined,
                filesWritable: writesWork(req.node.workspace),
                ...(req.node.webSearch === true ? { webSearch: true } : {}),
                ...(commands === undefined ? {} : { runsCommands: true }),
                ...(commands === undefined || desk?.view === undefined ? {} : { browses: true }),
                prompt,
                knownSecrets,
              });
              const box = yield* driver
                .open({
                  id: key,
                  argv: session.argv as unknown as readonly [string, ...Array<string>],
                  cwd: session.cwd ?? workBox,
                  mounts: [...session.mounts, { host: work, box: workBox, mode: "rw" }],
                  hide: [],
                  env: session.env,
                  network: { kind: "proxy", allowHosts: session.allowHosts },
                  broker: { host: socket, box: brokerBox },
                  ...(session.macPreferences === true ? { macPreferences: true } : {}),
                  ...(session.macServesLoopback === true ? { macServesLoopback: true } : {}),
                  limits: {
                    ...options.limits,
                    // The box's own cap is a backstop past ours and the drain.
                    runtimeMaxSec: Math.ceil((req.timeoutMs + drainMs + killGraceMs) / 1000) + 60,
                  },
                })
                .pipe(Effect.mapError(defect("box")));
              // Interrupted (a cancel, a lost lease), the box ends here; the driver's scope
              // reclaims whatever is left, then what the adapter opened (a throwaway HOME)
              // goes. The work tree stays (3a-5).
              yield* Effect.addFinalizer(() =>
                Effect.flatMap(box.status, (status) =>
                  status === "exited" ? Effect.void : Effect.ignore(box.terminate(drainMs)),
                ),
              );

              // stdout: lines → observations, in order, each winding the idle clock back.
              let lastLineAt = yield* Clock.currentTimeMillis;
              let lines = initialLines;
              let readToEnd = false;
              const decoder = new TextDecoder();
              const onLine = (line: string) =>
                Effect.gen(function* () {
                  lastLineAt = yield* Clock.currentTimeMillis;
                  for (const observation of yield* session.onLine(line))
                    // Whatever the adapter forgot to redact stops here (M4-2b).
                    yield* req.observe(redactStrings(observation, knownSecrets));
                });
              const lineChars = session.lineChars ?? LINE_CHARS;
              const reader = yield* Effect.forkScoped(
                Stream.runForEach(box.stdout, (chunk) =>
                  Effect.suspend(() => {
                    const taken = takeLines(
                      lines,
                      decoder.decode(chunk, { stream: true }),
                      lineChars,
                    );
                    lines = taken.state;
                    if (taken.dropped) session.onDropped?.();
                    return Effect.forEach(taken.lines, onLine, { discard: true });
                  }),
                ).pipe(
                  // Audit 3a-4 N2: at the end, the decoder's last bytes and a last line
                  // without its newline are read too.
                  Effect.andThen(
                    Effect.suspend(() => {
                      const taken = takeLines(lines, `${decoder.decode()}\n`, lineChars);
                      lines = taken.state;
                      if (taken.dropped) session.onDropped?.();
                      return Effect.forEach(
                        taken.lines.filter((line) => line !== ""),
                        onLine,
                        { discard: true },
                      );
                    }),
                  ),
                  Effect.andThen(Effect.sync(() => void (readToEnd = true))),
                ),
              );
              // stderr may quote the box's files: its end is kept for lastWords alone, which
              // names what it knows in there where the CLI ended by itself, and quotes nothing.
              let complaints = initialTail;
              const errors = new TextDecoder();
              const complaining = yield* Effect.forkScoped(
                Effect.ignore(
                  Stream.runForEach(box.stderr, (chunk) =>
                    Effect.sync(() => {
                      complaints = keepTail(complaints, errors.decode(chunk, { stream: true }));
                    }),
                  ),
                ),
              );
              // Review #7: the input goes in on its own fiber, after the readers start, so a
              // box that never reads it is still bounded by our limits.
              yield* Effect.forkScoped(
                session.input({ write: box.writeStdin, close: box.closeStdin }),
              );
              const exited = yield* Deferred.make<BoxExit, SandboxError>();
              yield* Effect.forkScoped(
                Effect.exit(box.exit).pipe(Effect.flatMap((exit) => Deferred.done(exited, exit))),
              );

              // Wait for a submission (the store, at each bell and every pollMs), the box's
              // end, or one of our limits.
              const bell = yield* PubSub.subscribe(bells.durable);
              const { deadline } = req;
              const idleMs = req.node.idleTimeoutMs ?? options.idleMs ?? 600_000;
              let state: ExecState;
              let limit: RunFacts["limit"];
              const violated = () => session.violated?.() === true;
              for (;;) {
                // Looked at before the store, so a submission made before the box ended is seen.
                const done = yield* Deferred.isDone(exited);
                state = yield* stateOf(req.execId);
                if (state._tag !== "running" || done || violated()) break;
                const now = yield* Clock.currentTimeMillis;
                // The CLI says nothing while it waits for a command, which has a limit of its own.
                if (commands?.busy() === true) lastLineAt = now;
                if (now >= deadline) {
                  limit = "timeout";
                  break;
                }
                if (now - lastLineAt >= idleMs) {
                  limit = "idle_stalled";
                  break;
                }
                const wait = Math.max(
                  1,
                  Math.min(pollMs, deadline - now, lastLineAt + idleMs - now),
                );
                yield* Effect.raceFirst(
                  Effect.raceFirst(Effect.asVoid(PubSub.take(bell)), Effect.sleep(wait)),
                  Effect.ignore(Deferred.await(exited)),
                );
              }

              // Before the work is read, whatever ended the wait: nothing but the AI's box writes it now.
              if (commands !== undefined) yield* commands.close;

              const endBox = (graceMs: number) =>
                Effect.gen(function* () {
                  if (!(yield* Deferred.isDone(exited)))
                    yield* Effect.ignore(box.terminate(graceMs));
                });
              /** Waits `drainMs` for the box to end by itself, then terminates it. */
              const drain = Effect.raceFirst(
                Effect.ignore(Deferred.await(exited)),
                Effect.andThen(Effect.sleep(drainMs), endBox(killGraceMs)),
              );
              const take = Effect.flatMap(commands?.clear ?? Effect.succeed(work), (dir) =>
                snapshotOf(dir, req.inputTreeSha),
              );

              if (state._tag === "running") {
                // A limit or the box's end: stop it, then look once more (review #1, #11). A
                // submission that landed while it was stopping still decides.
                yield* endBox(killGraceMs);
                state = yield* stateOf(req.execId);
              }
              let taken: Taken | undefined;
              if (state._tag === "sealing") {
                const { output } = state;
                let made: Taken;
                if (driver.capabilities.freezesAll && !(yield* Deferred.isDone(exited))) {
                  // The tree at submit time: every process stopped while it is taken.
                  const frozen = yield* Effect.result(box.freeze);
                  if (frozen._tag === "Failure" && !(yield* Deferred.isDone(exited))) {
                    return yield* defect("freeze")(frozen.failure);
                  }
                  made = yield* take;
                  yield* Effect.ignore(box.thaw);
                  yield* drain;
                } else {
                  // Mode A (Mac): a box not every process of which freezes ends first.
                  yield* drain;
                  made = yield* take;
                }
                // The box is gone by now: this may take as long as the settings' fixes do.
                taken = yield* settleTree(made, req, output, knownSecrets);
              } else if (state._tag === "ended" && state.status === "failed") {
                limit = "schema_unmet";
                yield* endBox(killGraceMs);
              } else {
                yield* endBox(killGraceMs);
              }
              const exit = yield* Deferred.await(exited).pipe(Effect.mapError(defect("box")));
              // The result line's cost is observed before the outcome; output a detached
              // child keeps open is cut after a while (the box itself has ended). Cut, or
              // failed, it may have held a violation: `unread` says so (M4-2e audit N1).
              yield* Fiber.join(reader).pipe(
                Effect.ignore,
                Effect.timeoutOrElse({
                  duration: OUTPUT_DRAIN_MS,
                  orElse: () => Fiber.interrupt(reader),
                }),
              );
              session.onEnd?.();
              const outcome = settleOutcome(
                {
                  taken,
                  limit,
                  exit,
                  violated: violated(),
                  unread: adapter.violations === "stream" && !readToEnd,
                },
                session.failure,
              );
              if (
                outcome._tag !== "failed" ||
                (outcome.failure !== "crash" && outcome.failure !== "no_submit")
              ) {
                const where = taken !== undefined && "refused" in taken ? taken.detail : undefined;
                return {
                  ...outcome,
                  ...(where === undefined ? {} : { detail: where }),
                  ...nothing,
                };
              }
              yield* Effect.timeoutOption(Fiber.await(complaining), OUTPUT_DRAIN_MS);
              const detail = lastWords(exit, complaints);
              return { ...outcome, detail, ...nothing };
            }),
          ).pipe(
            Effect.catchTag("AiRefused", ({ failure }) =>
              Effect.succeed({ _tag: "failed", failure, ...nothing } as const),
            ),
          );
        });

      /**
       * The resumed seal (§11, 3a-5): after a restart, the work tree an earlier box left is
       * taken and scanned again. The boxes left behind are swept first, so the tree no
       * longer changes (a live other controller's box is its own lease's to stop: it lost
       * this run's lease, so its drive interrupts it). No work tree is lease_lost, and so is
       * a CLI whose violations only its stream tells: what the lost process had read of it,
       * or not yet, is in no store (M4-2e).
       */
      const seal: AiExecutor["Service"]["seal"] = (req) =>
        Effect.gen(function* () {
          // Audit 3a-5 N3: the binding first, then the boxes, then the store, then the tree.
          const adapter = yield* adapterOf(req.binding);
          yield* driver
            .sweep(liveControllers.pipe(Effect.provideContext(store), Effect.orDie))
            .pipe(
              Effect.catchDefect((cause) =>
                Effect.fail(new PartDefect({ reason: `sweep: ${String(cause)}` })),
              ),
            );
          const state = yield* stateOf(req.execId);
          if (state._tag !== "sealing") {
            return yield* new PartDefect({
              reason: `a resumed seal of an execution that is not sealing (${state._tag})`,
            });
          }
          if (adapter.violations === "stream") return { rejected: "lease_lost" } as const;
          const work = join(options.workRoot, execKey(req.execId));
          // The lost process may have moved it (`takeAway`).
          const left = [takenOf(work), work].find((dir) => existsSync(dir));
          if (left === undefined) return { rejected: "lease_lost" } as const;
          // Without the login its fragments could not be looked for: refused as auth_required
          // (as run would be), never a seal on a partial scan. A defect would end the run as a
          // crash for good (review #1, #7); a refusal leaves it to the node's retry.
          const login = yield* Effect.result(loginOf(adapter));
          if (login._tag === "Failure") return { rejected: "auth_required" } as const;
          // Audit 3a-5 B3: Secrets is the caller's (the drive's context), looked up here; the
          // capability rule finds one by its prefix even when no Secrets knows it any more.
          const secrets = yield* Effect.serviceOption(Secrets);
          const capability =
            secrets._tag === "Some" ? [yield* secrets.value.capability(req.execId)] : [];
          const desk = deskOf(req.node);
          const cleared =
            desk !== undefined && writesWork(req.node.workspace)
              ? yield* desk.clear(work, req.inputTreeSha)
              : left;
          const made = yield* snapshotOf(cleared, req.inputTreeSha);
          const taken = yield* settleTree(made, req, state.output, [
            ...login.success.secrets,
            ...capability,
          ]);
          return "tree" in taken
            ? { treeSha: taken.tree, tokens: 0, costUsd: 0 }
            : {
                rejected: taken.refused,
                ...(taken.detail === undefined ? {} : { detail: taken.detail }),
              };
        });

      return {
        lane: (binding) =>
          options.adapters.find(({ cli, oneAtATime }) => cli === binding.cli && oneAtATime)?.cli,
        run,
        seal,
      } satisfies AiExecutor["Service"];
    }),
  );
