import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  chownSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Deferred, Effect, Layer, Ref } from "effect";
import { childExit, childStdio, closeStdio, runCommand, startChild } from "../process.ts";
import { openProxy, systemDialer, type Dialer } from "../proxy.ts";
import { isSymlink, kindOf } from "../look.ts";
import { nestedSymlinks, validateSpec } from "../spec.ts";
import { markExit } from "../exit.ts";
import { SandboxDriver, SandboxError, type BoxExit, type BoxSpec } from "../types.ts";
import { BOX_BRIDGE, BOX_HOSTS, boxPasswd, bwrapParts, hiddenKinds } from "./bwrap-args.ts";
import { cgroupProcsPath } from "./cgroup.ts";
import { buildSeccompFilter } from "./seccomp.ts";
import {
  asWorker,
  buildSystemdRunArgs,
  buildWatcherArgs,
  encodeBwrapOptions,
  interpretUnit,
  parseBoxUnits,
  parseShow,
  signalTargets,
  boxOfUnit,
  unitName,
  watcherUnitName,
} from "./systemd-args.ts";
import { controllerGeneration, reclaimable } from "../generation.ts";
import { livingGenerations, withoutLease } from "../leaseless.ts";

// mutator-disable: real process only — covered by the FCK_SANDBOX_IT conformance suite (Lima / macOS)

interface LinuxDriverOptions {
  readonly runDir?: string;
  readonly worker?: string;
  /** The group fck-control shares with the worker only: the box's options file is its to read. */
  readonly group?: string;
  readonly nodePrefix?: string;
  readonly dialer?: Dialer;
  /** The engine's controller id (its `Controller` service); a random one per process otherwise. */
  readonly controllerId?: string;
  /** This controller holds no lease in any store: its boxes are kept while the driver is open. */
  readonly leaseless?: boolean;
}

const RELAY = fileURLToPath(new URL("../relay.ts", import.meta.url));
const BRIDGE = fileURLToPath(new URL("../mcp-bridge.ts", import.meta.url));
const BRIDGE_PARTS = fileURLToPath(new URL("../files", import.meta.url));

const fail = (kind: SandboxError["kind"], message: string) =>
  Effect.fail(new SandboxError({ kind, message }));

const commOf = (pid: number): string | undefined => {
  try {
    return readFileSync(`/proc/${pid}/comm`, "utf8").trim();
  } catch {
    return undefined;
  }
};

/**
 * `LinuxBwrapDriver` (docs/design/m2-sandbox.md §3): each box is a transient
 * `fck-box-<id>.service` running as the worker UID, with `bwrap` inside.
 */
export const linuxBwrapDriver = (options: LinuxDriverOptions = {}) =>
  Layer.effect(
    SandboxDriver,
    Effect.gen(function* () {
      const runDir = options.runDir ?? "/run/fck";
      const worker = options.worker ?? "fck-worker";
      const nodePrefix = options.nodePrefix ?? "/opt/fck/node";
      const dialer = options.dialer ?? systemDialer;
      const uid = Number((yield* runCommand("id", ["-u", worker])).stdout.trim());
      const gid = Number((yield* runCommand("id", ["-g", worker])).stdout.trim());
      if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(gid)) {
        return yield* fail("LaunchFailed", `no such worker user ${worker}`);
      }
      const group = options.group ?? "fck-tree";
      const shared = (yield* runCommand("getent", ["group", group])).stdout.split(":");
      const sharedGid = Number(shared[2]);
      if (shared.length < 4 || !Number.isSafeInteger(sharedGid)) {
        return yield* fail("LaunchFailed", `no such group ${group}`);
      }
      const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
      // The controller's generation: its boxes are fck-box-<generation>-<id> (m2-contract §13).
      const generation = controllerGeneration(options.controllerId ?? `ctl-${randomUUID()}`);
      if (options.leaseless === true) yield* withoutLease(runDir, generation);
      /** The boxes this process opened: a sweep never reclaims them. */
      const opened = new Set<string>();
      const workerArgv = (argv: ReadonlyArray<string>) => asWorker(worker, uid, argv);
      const systemctl = (...args: ReadonlyArray<string>) => {
        const [file, ...rest] = workerArgv(["systemctl", "--user", ...args]);
        return runCommand(file!, rest);
      };
      const showUnit = (unit: string) =>
        Effect.map(
          systemctl("show", "-p", "LoadState,Result,ExecMainCode,ExecMainStatus", unit),
          ({ stdout }) => parseShow(stdout),
        );
      /** Kills the unit's whole cgroup and forgets it; best effort, never fails. */
      const reclaim = (unit: string) =>
        Effect.gen(function* () {
          yield* systemctl("kill", "--signal=SIGKILL", unit);
          yield* systemctl("stop", unit);
          yield* systemctl("reset-failed", unit);
        });

      const open = (spec: BoxSpec) =>
        Effect.gen(function* () {
          const problems = validateSpec(spec);
          if (problems.length > 0) return yield* fail("InvalidSpec", problems.join("; "));
          const { links, hidden } = yield* Effect.try({
            try: () => ({
              links: nestedSymlinks(spec, isSymlink),
              hidden: hiddenKinds(spec, kindOf),
            }),
            catch: (cause) =>
              new SandboxError({
                kind: "LaunchFailed",
                message: `cannot look inside a mount: ${String(cause)}`,
              }),
          });
          if (links.length > 0) {
            return yield* fail("LaunchFailed", `symlinks inside mounts: ${links.join(", ")}`);
          }
          const unit = unitName(generation, spec.id);
          const boxDir = join(runDir, `box-${generation}-${spec.id}`);
          yield* Effect.acquireRelease(
            Effect.sync(() => opened.add(spec.id)),
            () => Effect.sync(() => opened.delete(spec.id)),
          );
          yield* Effect.acquireRelease(
            Effect.try({
              try: () => {
                mkdirSync(boxDir, { mode: 0o711 });
                chmodSync(boxDir, 0o711);
                const files = boxPasswd(uid, gid, spec.env.HOME ?? "/tmp");
                writeFileSync(join(boxDir, "passwd"), files.passwd, { mode: 0o644 });
                writeFileSync(join(boxDir, "group"), files.group, { mode: 0o644 });
                if (spec.appPorts !== undefined)
                  writeFileSync(join(boxDir, "hosts"), BOX_HOSTS, { mode: 0o644 });
                writeFileSync(join(boxDir, "filter.bpf"), buildSeccompFilter(arch), {
                  mode: 0o644,
                });
              },
              catch: (cause) =>
                new SandboxError({ kind: "LaunchFailed", message: `box dir: ${String(cause)}` }),
            }),
            () => Effect.sync(() => rmSync(boxDir, { recursive: true, force: true })),
          );
          if (spec.network.kind === "proxy") {
            const socket = join(boxDir, "proxy.sock");
            yield* openProxy({
              listen: { path: socket },
              allowHosts: spec.network.allowHosts,
              dialer,
            });
            chmodSync(socket, 0o666);
          }
          const parts = bwrapParts(
            spec,
            {
              arch,
              nodePrefix,
              boxDir,
              relayScript: RELAY,
              bridgeScript: BRIDGE,
              bridgeParts: BRIDGE_PARTS,
            },
            hidden,
          );
          // bwrap's options, the environment among them, in a file of the box dir only the
          // worker and fck-control may read: never on a command line or in a unit (audit B1).
          const optionsPath = join(boxDir, "options");
          yield* Effect.try({
            try: () => {
              writeFileSync(optionsPath, encodeBwrapOptions(parts.options), {
                mode: 0o600,
                flag: "wx",
              });
              chownSync(optionsPath, process.getuid?.() ?? -1, sharedGid);
              chmodSync(optionsPath, 0o640);
            },
            catch: (cause) =>
              new SandboxError({ kind: "LaunchFailed", message: `box options: ${String(cause)}` }),
          });
          // The watcher first, in a unit of its own: once this process dies, its pipe ends
          // and it kills the box, frozen or not (audit B3). A clean close says so first.
          const nonce = randomBytes(4).toString("hex");
          const watcherUnit = watcherUnitName(generation, spec.id, nonce);
          const [watchFile, ...watchArgs] = workerArgv(
            buildWatcherArgs(generation, spec.id, nonce),
          );
          const watcherProcess = yield* Effect.acquireRelease(
            startChild(() =>
              spawn(watchFile!, watchArgs, {
                stdio: ["pipe", "ignore", "ignore"],
                env: { PATH: "/usr/bin:/bin" },
              }),
            ),
            (watcher) =>
              Effect.gen(function* () {
                watcher.stdin.on("error", () => undefined);
                watcher.stdin.end("q");
                const ended = yield* Effect.timeoutOption(
                  Effect.promise(
                    () =>
                      new Promise((resolve) => {
                        if (watcher.exitCode !== null || watcher.signalCode !== null) resolve(0);
                        else watcher.once("exit", resolve);
                      }),
                  ),
                  5000,
                );
                // One that does not end is ended (audit 3a-3 N1).
                if (ended._tag === "None") {
                  watcher.kill("SIGKILL");
                  yield* systemctl("stop", watcherUnit);
                }
              }),
          );
          // Audit 3a-2 R2-N1: no box without its watcher. Wait until the watcher's unit is
          // active; a systemd-run that ends first (or never gets there) stops the launch.
          const failedToStart = () =>
            watcherProcess.exitCode !== null && watcherProcess.exitCode !== 0;
          const watching = yield* Effect.gen(function* () {
            for (let attempt = 0; attempt < 100; attempt += 1) {
              // The process first (audit 3a-3 N1): a systemd-run that failed is no watcher.
              if (failedToStart() || watcherProcess.signalCode !== null) return false;
              const state = (yield* systemctl("is-active", watcherUnit)).stdout.trim();
              if (state === "active") return !failedToStart();
              if (watcherProcess.exitCode !== null) return false;
              yield* Effect.sleep(50);
            }
            return false;
          });
          if (!watching) return yield* fail("LaunchFailed", `watcher ${watcherUnit} did not start`);
          const [file, ...args] = workerArgv(
            buildSystemdRunArgs({
              generation,
              id: spec.id,
              limits: spec.limits,
              filterPath: join(boxDir, "filter.bpf"),
              optionsPath,
              command: parts.command,
            }),
          );
          const terminated = yield* Ref.make(false);
          const exited = yield* Deferred.make<BoxExit>();
          const child = yield* Effect.acquireRelease(
            startChild(() => spawn(file!, args, { stdio: "pipe", env: { PATH: "/usr/bin:/bin" } })),
            (started) =>
              Effect.ensuring(
                reclaim(unit),
                Effect.sync(() => closeStdio(started)),
              ),
          );
          const stdio = childStdio(child);
          yield* Effect.forkScoped(
            Effect.gen(function* () {
              const { code } = yield* Effect.promise(() => childExit(child));
              const props = yield* showUnit(unit);
              yield* systemctl("reset-failed", unit);
              const flags = { timedOut: false, terminated: yield* Ref.get(terminated) };
              yield* Deferred.succeed(exited, markExit(interpretUnit(props, code ?? 1), flags));
            }),
          );
          const exit = Deferred.await(exited);
          /**
           * freeze or thaw the unit's cgroup; nothing to do once the box has exited. Right
           * after `open` the unit may not be loaded yet: try again for a few seconds.
           */
          const freezer = (verb: "freeze" | "thaw") =>
            Effect.gen(function* () {
              for (let attempt = 0; attempt < 50; attempt += 1) {
                const { status } = yield* systemctl(verb, unit);
                if (status === 0 || (yield* Deferred.isDone(exited))) return;
                yield* Effect.sleep(100);
              }
              return yield* fail("LaunchFailed", `${verb} ${unit} failed`);
            });
          const thaw = freezer("thaw");
          const status = Effect.gen(function* () {
            if (yield* Deferred.isDone(exited)) return "exited" as const;
            const state = (yield* systemctl(
              "show",
              "-p",
              "FreezerState",
              "--value",
              unit,
            )).stdout.trim();
            return state === "frozen" || state === "freezing"
              ? ("frozen" as const)
              : ("running" as const);
          });
          const terminate = (graceMs: number) =>
            Effect.gen(function* () {
              yield* Ref.set(terminated, true);
              // A frozen box gets no signal until thawed; let it handle SIGTERM first.
              if ((yield* status) === "frozen") yield* Effect.ignore(thaw);
              const group = yield* systemctl("show", "-p", "ControlGroup", "--value", unit);
              const procs = yield* Effect.sync(() => {
                const path = cgroupProcsPath(group.stdout, unit);
                if (path === undefined) return "";
                try {
                  return readFileSync(path, "utf8");
                } catch {
                  return "";
                }
              });
              const targets = signalTargets(procs, commOf);
              if (targets.length > 0) {
                const [kill, ...rest] = workerArgv(["kill", "-TERM", ...targets.map(String)]);
                yield* runCommand(kill!, rest);
              }
              const graceful = yield* Effect.timeoutOption(exit, graceMs);
              if (graceful._tag === "Some") return graceful.value;
              yield* systemctl("kill", "--signal=SIGKILL", unit);
              return yield* exit;
            });
          return { ...stdio, exit, terminate, freeze: freezer("freeze"), thaw, status };
        });

      return {
        name: "linux-bwrap" as const,
        capabilities: {
          memoryLimit: true,
          tasksLimit: true,
          reclaimsDetached: true,
          privateLoopback: true,
          syscallFilter: true,
          hidesHostServices: true,
          remapsPaths: true,
          freezesAll: true,
        },
        boxTools: { node: "/opt/fck/node/bin/node", mcpBridge: BOX_BRIDGE },
        // Every box unit still loaded, active or stopping (a collected one has ended).
        alive: Effect.flatMap(
          systemctl("list-units", "--all", "--plain", "--no-legend", "fck-box-*"),
          ({ status, stdout }) =>
            status === 0
              ? Effect.succeed(parseBoxUnits(stdout).flatMap((unit) => boxOfUnit(unit)?.id ?? []))
              : Effect.fail(
                  new SandboxError({ kind: "ReclaimFailed", message: "cannot list the boxes" }),
                ),
        ),
        sweep: (liveControllers: Effect.Effect<ReadonlyArray<string>>) =>
          Effect.gen(function* () {
            // The boxes first, then who is alive (audit 3a-2 N2): a box opened after the
            // listing is not in it, so a controller that took its lease since is never missed.
            const listed = yield* systemctl(
              "list-units",
              "--all",
              "--plain",
              "--no-legend",
              "fck-box-*",
            );
            const dirs = yield* Effect.sync(() => readdirSync(runDir));
            const live = yield* livingGenerations(runDir, liveControllers);
            const own = { generation, opened };
            const units = parseBoxUnits(listed.stdout).filter((unit) => {
              const box = boxOfUnit(unit);
              return box !== undefined && reclaimable(box, live, own);
            });
            for (const unit of units) yield* reclaim(unit);
            yield* Effect.sync(() => {
              for (const entry of dirs) {
                if (!entry.startsWith("box-")) continue;
                const box = boxOfUnit(`fck-${entry}.service`);
                if (box === undefined || reclaimable(box, live, own)) {
                  rmSync(join(runDir, entry), { recursive: true, force: true });
                }
              }
            });
            return units;
          }),
        open,
      };
    }),
  );
// mutator-enable
