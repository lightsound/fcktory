import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { Deferred, Effect, Layer, Ref } from "effect";
import { canonicalizeWithMissingTail } from "../paths.ts";
import { childExit, childStdio, closeStdio, startChild } from "../process.ts";
import { openProxy, systemDialer, type Dialer } from "../proxy.ts";
import { isSymlink } from "../look.ts";
import { nestedSymlinks, validateSpec } from "../spec.ts";
import { markExit } from "../exit.ts";
import { removeTreeSync, takeAway } from "../remove-tree.ts";
import { SandboxDriver, SandboxError, type BoxExit, type BoxSpec } from "../types.ts";
import { boxGroup, signalGroup } from "./group.ts";
import { MAC_RECORDS_DIR, ownDirWithin } from "./own-dirs.ts";
import { isPartialName, isRecordName, parseRecord, runningBoxes, staleGroups } from "./records.ts";
import { controllerGeneration, reclaimable } from "../generation.ts";
import { livingGenerations, withoutLease } from "../leaseless.ts";
import { buildSeatbeltProfile, macEnv, macProfileInput } from "./sbpl.ts";

// mutator-disable: real process only — covered by the FCK_SANDBOX_IT conformance suite (Lima / macOS)

const NODE = realpathSync(process.execPath);
const NODE_PREFIX = dirname(dirname(NODE));
/** A record still being written (its name starts with ".") is a dead factory's after this. */
const PARTIAL_MS = 3_600_000;

/**
 * Holds the box back until the factory says "go" on fd 3, once the box is recorded and
 * watched: a factory that dies before that ends the pipe, and nothing has run. The shell
 * becomes sandbox-exec, so the pid, its group and its start time stay the box's.
 */
const gate = (env: Readonly<Record<string, string>>) =>
  // dash sets PWD itself, and nothing else.
  `read -r go <&3 && [ "$go" = go ] || exit 125; exec 3<&-; ${"PWD" in env ? "" : "unset PWD; "}exec /usr/bin/sandbox-exec "$@"`;

const startOf = (pid: number): string | undefined => {
  try {
    return (
      execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8",
        // UTC: the same time reads the same after the system's time zone changes.
        env: { LC_ALL: "C", PATH: "/bin:/usr/bin", TZ: "UTC" },
      }).trim() || undefined
    );
  } catch {
    return undefined;
  }
};

const BRIDGE_SOURCE = fileURLToPath(new URL("../mcp-bridge.ts", import.meta.url));
/** What the bridge imports, copied beside it. */
const BRIDGE_PARTS = fileURLToPath(new URL("../files", import.meta.url));

/**
 * A read-only copy of the MCP bridge and what it imports. Node looks for a `package.json`
 * from a `.ts` file upwards, and gives up on one above that the profile does not let it
 * read: the copy has its own.
 */
const bridgeCopy = Effect.acquireRelease(
  Effect.sync(() => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "fck-tools-")));
    const bridge = join(dir, "mcp-bridge.mts");
    copyFileSync(BRIDGE_SOURCE, bridge);
    chmodSync(bridge, 0o444);
    cpSync(BRIDGE_PARTS, join(dir, "files"), { recursive: true });
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    return { dir, bridge };
  }),
  ({ dir }) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
);

interface MacDriverOptions {
  readonly dialer?: Dialer;
  /** The engine's controller id (its `Controller` service); a random one per process otherwise. */
  readonly controllerId?: string;
  /** This controller holds no lease in any store: its boxes are kept while the driver is open. */
  readonly leaseless?: boolean;
}

const fail = (kind: SandboxError["kind"], message: string) =>
  Effect.fail(new SandboxError({ kind, message }));

/** Both spellings of a path: as written and canonical (Seatbelt matches the latter). */
const spellings = (path: string): ReadonlyArray<string> => {
  const canonical = canonicalizeWithMissingTail(path, (p) => realpathSync.native(p));
  return canonical === path ? [path] : [path, canonical];
};

const groupExists = (pid: number): boolean => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    // Anything else (EPERM) is a group that is there.
    return (error as { code?: unknown }).code !== "ESRCH";
  }
};

/** The records on this machine, every factory's of this user. */
const readRecords = () => {
  mkdirSync(MAC_RECORDS_DIR, { recursive: true, mode: 0o700 });
  // A name starting with "." is a record still being written (N3).
  return readdirSync(MAC_RECORDS_DIR)
    .filter((name) => !name.startsWith("."))
    .flatMap((name) => {
      try {
        const text = readFileSync(join(MAC_RECORDS_DIR, name), "utf8");
        return [{ name, record: parseRecord(text) }];
      } catch {
        return []; // removed by its box meanwhile (N3)
      }
    });
};

/**
 * Removes what a factory killed while it wrote a record left; its box never started. Only
 * under the name the driver gives it: any other file is not the factory's (#32).
 */
const removePartials = () => {
  for (const name of readdirSync(MAC_RECORDS_DIR).filter(isPartialName)) {
    try {
      const file = join(MAC_RECORDS_DIR, name);
      if (Date.now() - lstatSync(file).mtimeMs > PARTIAL_MS) rmSync(file, { force: true });
    } catch {
      // Finished or removed meanwhile.
    }
  }
};

/**
 * `MacSeatbeltDriver` (docs/design/m2-sandbox.md §6), Mode A for trusted
 * repositories: no memory or task limits, and processes that leave the box's
 * process group are not reclaimed (declared in `capabilities`).
 */
export const macSeatbeltDriver = (options: MacDriverOptions = {}) =>
  Layer.effect(
    SandboxDriver,
    Effect.gen(function* () {
      const { dir, bridge } = yield* bridgeCopy;
      // The controller's generation, written into each box record (m2-contract §13).
      const generation = controllerGeneration(options.controllerId ?? `ctl-${randomUUID()}`);
      // In the TMPDIR: a sweep leaves the boxes of another one alone.
      if (options.leaseless === true) yield* withoutLease(realpathSync(tmpdir()), generation);
      /** The boxes this process opened: a sweep never reclaims them. */
      const opened = new Set<string>();
      const sweep = (liveControllers: Effect.Effect<ReadonlyArray<string>>) =>
        Effect.gen(function* () {
          // The records first, then who is alive (audit 3a-2 N2).
          const entries = yield* Effect.sync(() => {
            const found = readRecords();
            removePartials();
            return found;
          });
          const live = yield* livingGenerations(realpathSync(tmpdir()), liveControllers);
          return yield* Effect.sync(() => reclaim(entries, live));
        });
      const reclaim = (entries: ReturnType<typeof readRecords>, live: ReadonlySet<string>) => {
        const own = { generation, opened };
        const temporary = realpathSync(tmpdir());
        // A lease is known within one store, and stores are claimed per TMPDIR: a box recorded
        // from another one may be a living factory's. Only `alive` counts it.
        const foreign = (tmp: string | undefined) =>
          tmp !== undefined && dirname(tmp) !== temporary;
        const chosen = entries.flatMap(({ record }) =>
          record !== undefined &&
          !foreign(record.tmp) &&
          reclaimable({ generation: record.owner, id: record.id }, live, own)
            ? [record]
            : [],
        );
        const whole = staleGroups(chosen, startOf);
        // A group whose leader has ended may be the box's processes or, the pid reused, someone
        // else's: neither killed nor forgotten, so `alive` counts the box until they end.
        const kept = new Set(
          runningBoxes(
            chosen.filter(({ pid }) => !whole.includes(pid)),
            startOf,
            groupExists,
          ),
        );
        const reclaimed = chosen.filter(({ id }) => !kept.has(id));
        for (const pid of whole) signalGroup(pid, "SIGKILL");
        for (const { name, record } of entries) {
          // Not a record, nor named like one: someone else's file, never deleted (#32).
          if (record === undefined && !isRecordName(name)) continue;
          // Nothing is left of another TMPDIR's box: its record would stay for ever.
          const over =
            record !== undefined &&
            foreign(record.tmp) &&
            !existsSync(record.tmp!) &&
            runningBoxes([record], startOf, groupExists).length === 0;
          if (record !== undefined && !reclaimed.includes(record) && !over) continue;
          // One record that cannot be cleaned never stops the others (audit 3a-2 B5).
          try {
            // Only a box's own temporary directory, never a path a record merely names.
            const tmp = record?.tmp;
            if (
              tmp !== undefined &&
              /^fck-[A-Za-z0-9]+$/.test(basename(tmp)) &&
              dirname(tmp) === temporary
            ) {
              removeTreeSync(takeAway(tmp));
            }
            rmSync(join(MAC_RECORDS_DIR, name), { force: true });
          } catch {
            // Left for the next sweep.
          }
        }
        return reclaimed.map((record) => record.id);
      };
      return {
        name: "mac-seatbelt" as const,
        capabilities: {
          memoryLimit: false,
          tasksLimit: false,
          reclaimsDetached: false,
          privateLoopback: false,
          syscallFilter: false,
          hidesHostServices: false,
          remapsPaths: false,
          freezesAll: false,
        },
        boxTools: { node: NODE, mcpBridge: bridge },
        sweep,
        // Every factory's boxes, this user's: a box starts only once it is recorded.
        alive: Effect.try({
          try: () =>
            runningBoxes(
              readRecords().flatMap(({ record }) => (record === undefined ? [] : [record])),
              startOf,
              groupExists,
            ),
          catch: () =>
            new SandboxError({ kind: "ReclaimFailed", message: "cannot list the boxes" }),
        }),
        open: (spec: BoxSpec) =>
          Effect.gen(function* () {
            const problems = validateSpec(spec);
            if (problems.length > 0) return yield* fail("InvalidSpec", problems.join("; "));
            if (spec.mounts.some((mount) => mount.host !== mount.box)) {
              return yield* fail(
                "Unsupported",
                "Mac boxes see host paths only (host must equal box)",
              );
            }
            if (spec.broker !== undefined && spec.broker.host !== spec.broker.box) {
              return yield* fail(
                "Unsupported",
                "Mac boxes reach the broker at its host path (host must equal box)",
              );
            }
            for (const { host } of spec.mounts) {
              const own = ownDirWithin(host);
              if (own !== undefined) {
                return yield* fail(
                  "InvalidSpec",
                  `mount ${host} would show ${own}, the factory's own`,
                );
              }
            }
            const links = yield* Effect.try({
              try: () => nestedSymlinks(spec, isSymlink),
              catch: (cause) =>
                new SandboxError({
                  kind: "LaunchFailed",
                  message: `cannot look inside a mount: ${String(cause)}`,
                }),
            });
            if (links.length > 0) {
              return yield* fail("LaunchFailed", `symlinks inside mounts: ${links.join(", ")}`);
            }
            const boxTmp = yield* Effect.acquireRelease(
              Effect.sync(() =>
                // Short: a Unix socket path in it must stay under macOS's 104 bytes.
                realpathSync(mkdtempSync(join(tmpdir(), "fck-"))),
              ),
              // Even what the box locked in it (audit 3a-2 B5); a failure is the sweep's to retry.
              (dir) => Effect.ignore(Effect.try(() => removeTreeSync(takeAway(dir)))),
            );
            let network: Parameters<typeof buildSeatbeltProfile>[0]["network"] =
              spec.network.kind === "loopback" ? { kind: "loopback" } : { kind: "none" };
            let proxyUrl: string | undefined;
            if (spec.network.kind === "proxy") {
              const token = randomBytes(16).toString("hex");
              const address = yield* openProxy({
                listen: { loopbackPort: true },
                allowHosts: spec.network.allowHosts,
                token,
                dialer: options.dialer ?? systemDialer,
              });
              const port = "port" in address ? address.port : 0;
              proxyUrl = `http://fck:${token}@127.0.0.1:${port}`;
              network = { kind: "proxy", port };
            }
            const env = macEnv(spec.env, boxTmp, proxyUrl);
            const { profile, params } = yield* Effect.try({
              try: () =>
                buildSeatbeltProfile(
                  macProfileInput(
                    spec,
                    boxTmp,
                    network,
                    spellings,
                    spec.broker === undefined ? [] : [NODE_PREFIX, dir],
                  ),
                ),
              catch: (cause) => new SandboxError({ kind: "LaunchFailed", message: String(cause) }),
            });
            const args = [
              "-p",
              profile,
              ...params.flatMap(([name, value]) => ["-D", `${name}=${value}`]),
              ...spec.argv,
            ];
            const terminated = yield* Ref.make(false);
            const timedOut = yield* Ref.make(false);
            const exited = yield* Deferred.make<BoxExit>();
            yield* Effect.acquireRelease(
              Effect.sync(() => opened.add(spec.id)),
              () => Effect.sync(() => opened.delete(spec.id)),
            );
            const { child, group } = yield* Effect.acquireRelease(
              Effect.map(
                startChild(
                  () =>
                    // Every stdio is a pipe, fd 3 the gate's.
                    spawn("/bin/dash", ["-c", gate(env), "gate", ...args], {
                      cwd: spec.cwd,
                      env,
                      stdio: ["pipe", "pipe", "pipe", "pipe"],
                      detached: true,
                    }) as ChildProcessWithoutNullStreams,
                ),
                (child) => ({ child, group: boxGroup(child) }),
              ),
              ({ child: started, group }) =>
                Effect.gen(function* () {
                  group.signal("SIGKILL");
                  // The child itself, not `exited`: that is filled by a fiber forked after this.
                  yield* Effect.promise(() => childExit(started));
                  closeStdio(started);
                  rmSync(join(MAC_RECORDS_DIR, `${generation}-${spec.id}.json`), { force: true });
                }),
            );
            const stdio = childStdio(child);
            const go = child.stdio[3] as Writable;
            go.on("error", () => undefined); // the box ended first: its exit says so
            const started = child.pid === undefined ? undefined : startOf(child.pid);
            if (started === undefined) return yield* fail("LaunchFailed", "the box did not start");
            const recorded = yield* Effect.result(
              Effect.try(() => {
                mkdirSync(MAC_RECORDS_DIR, { recursive: true, mode: 0o700 });
                // Whole or not at all (N3): a sweep skips names starting with ".".
                const name = `${generation}-${spec.id}.json`;
                const partial = join(MAC_RECORDS_DIR, `.${name}.${randomBytes(6).toString("hex")}`);
                writeFileSync(
                  partial,
                  JSON.stringify({
                    id: spec.id,
                    pid: child.pid,
                    started,
                    owner: generation,
                    tmp: boxTmp,
                  }),
                  { flag: "wx" },
                );
                renameSync(partial, join(MAC_RECORDS_DIR, name));
              }),
            );
            if (recorded._tag === "Failure") {
              return yield* fail("LaunchFailed", "the box could not be recorded");
            }
            // The lifeline: a watcher outside the box, in its own group, whose stdin this
            // process holds. When this process dies, stdin ends and it kills the box's group.
            const watcher = yield* Effect.acquireRelease(
              startChild(() =>
                spawn(
                  "/bin/sh",
                  ["-c", 'cat >/dev/null; kill -KILL -- "-$1"', "lifeline", String(child.pid)],
                  {
                    stdio: ["pipe", "ignore", "ignore"],
                    detached: true,
                    env: { PATH: "/bin:/usr/bin" },
                  },
                ),
              ),
              (lifeline) => Effect.sync(() => lifeline.kill("SIGKILL")),
            );
            group.atEnd(() => void watcher.kill("SIGKILL"));
            go.end("go\n");
            yield* Effect.forkScoped(
              Effect.gen(function* () {
                const { code, signal } = yield* Effect.promise(() => childExit(child));
                const flags = {
                  timedOut: yield* Ref.get(timedOut),
                  terminated: yield* Ref.get(terminated),
                };
                yield* Deferred.succeed(
                  exited,
                  markExit({ code, signal, reason: "exited" }, flags),
                );
              }),
            );
            yield* Effect.forkScoped(
              Effect.gen(function* () {
                yield* Effect.sleep(spec.limits.runtimeMaxSec * 1000);
                yield* Ref.set(timedOut, true);
                group.signal("SIGKILL");
              }),
            );
            const exit = Deferred.await(exited);
            // SIGSTOP and SIGCONT to the box's process group (it cannot catch SIGSTOP).
            const frozen = yield* Ref.make(false);
            const freeze = Effect.gen(function* () {
              if (yield* Deferred.isDone(exited)) return;
              group.signal("SIGSTOP");
              yield* Ref.set(frozen, true);
            });
            const thaw = Effect.gen(function* () {
              group.signal("SIGCONT");
              yield* Ref.set(frozen, false);
            });
            const status = Effect.gen(function* () {
              if (yield* Deferred.isDone(exited)) return "exited" as const;
              return (yield* Ref.get(frozen)) ? ("frozen" as const) : ("running" as const);
            });
            const terminate = (graceMs: number) =>
              Effect.gen(function* () {
                yield* Ref.set(terminated, true);
                // A stopped process gets SIGTERM only once continued.
                yield* thaw;
                group.signal("SIGTERM");
                const graceful = yield* Effect.timeoutOption(exit, graceMs);
                if (graceful._tag === "Some") return graceful.value;
                group.signal("SIGKILL");
                return yield* exit;
              });
            return { ...stdio, exit, terminate, freeze, thaw, status };
          }),
      };
    }),
  );
// mutator-enable
