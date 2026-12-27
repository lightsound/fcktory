import type { BoxExit, BoxSpec } from "../types.ts";

/**
 * A box's unit: the generation (16 hex, the controller's; `controllerGeneration`)
 * lets a sweep reclaim only the boxes of controllers holding no live lease.
 */
export const unitName = (generation: string, id: string): string =>
  `fck-box-${generation}-${id}.service`;

/**
 * The watcher of a box's control process (`buildWatcherArgs`), a unit of its own,
 * named afresh by each `open` (`nonce`): a unit left from an earlier box of the same
 * id is never taken for this one's (audit 3a-3 N1).
 */
export const watcherUnitName = (generation: string, id: string, nonce: string): string =>
  `fck-watch-${generation}-${id}-${nonce}.service`;

/**
 * The generation and box id in a box unit's name; a name without a generation
 * (an older control process) has none. Undefined for anything else, ids being
 * what a spec allows (audit 3a-2 B2: the one reading of a box unit's name).
 */
export const boxOfUnit = (
  unit: string,
): { readonly generation: string | undefined; readonly id: string } | undefined => {
  const match = /^fck-box-(?:([0-9a-f]{16})-)?([a-z0-9][a-z0-9-]{0,31})\.service$/.exec(unit);
  return match === null ? undefined : { generation: match[1], id: match[2]! };
};

/**
 * The outer shell of a box: bwrap with the filter ($0) on fd 3 and its options,
 * the box's environment among them, read from the file $1 on fd 4 (NUL-separated),
 * so no command line, unit property or log line holds them (audit 3a-2 B1).
 */
const EXEC_BWRAP = 'exec 4<"$1"; shift; exec /usr/bin/bwrap --seccomp 3 --args 4 "$@" 3<"$0"';

/** bwrap's options as its `--args` file: every one ended by NUL. */
export const encodeBwrapOptions = (options: ReadonlyArray<string>): string =>
  options.map((option) => `${option}\u0000`).join("");

/**
 * systemd expands `${VAR}` and turns `$$` into `$` in a unit's command line
 * (2026-12-20, systemd 255), so every argument after `--` is passed with `$`
 * doubled: the box gets its argv exactly as written.
 */
const escapeDollars = (arg: string): string => arg.replaceAll("$", () => "$$");

interface RunInput {
  readonly generation: string;
  readonly id: string;
  readonly limits: BoxSpec["limits"];
  readonly filterPath: string;
  /** The file of bwrap's options (`encodeBwrapOptions`), readable by the worker only. */
  readonly optionsPath: string;
  /** What bwrap runs, after `--`: the box's argv, which holds no secret (3a-7). */
  readonly command: ReadonlyArray<string>;
}

/**
 * The `systemd-run` command line for the outer shell of a box (docs/design/m2-sandbox.md §3),
 * run as the worker against its own user manager: cgroup limits, whole-cgroup
 * reclaim, and `bwrap` with the seccomp filter on fd 3 and its options on fd 4.
 * The description is the unit's name, never the command line systemd would show.
 */
export const buildSystemdRunArgs = (input: RunInput): ReadonlyArray<string> => [
  "systemd-run",
  "--user",
  "--quiet",
  "--pipe",
  "--wait",
  `--unit=${unitName(input.generation, input.id)}`,
  `--description=${unitName(input.generation, input.id)}`,
  ...[
    `MemoryMax=${input.limits.memoryMaxBytes}`,
    "MemorySwapMax=0",
    `TasksMax=${input.limits.tasksMax}`,
    `CPUQuota=${input.limits.cpuQuotaPercent}%`,
    `RuntimeMaxSec=${input.limits.runtimeMaxSec}`,
    "KillMode=control-group",
    "OOMPolicy=kill",
    "SendSIGKILL=yes",
    "TimeoutStopSec=2",
    "RestrictAddressFamilies=~AF_VSOCK",
  ].flatMap((property) => ["-p", property]),
  "--",
  ...["/bin/sh", "-c", EXEC_BWRAP, input.filterPath, input.optionsPath, "--", ...input.command].map(
    escapeDollars,
  ),
];

/**
 * The watcher's shell: its stdin is a pipe the control process holds. A clean
 * close writes one byte first and the watcher just ends; EOF without it means
 * the control process died, and the watcher kills the box's unit, again for a
 * while, in case the unit was still starting ($0: the unit).
 */
const WATCH =
  '[ -n "$(head -c 1)" ] && exit 0; i=0; while [ $i -lt 10 ]; do systemctl --user kill --signal=SIGKILL "$0" 2>/dev/null; sleep 1; i=$((i+1)); done';

/**
 * The `systemd-run` command line for a box's watcher (audit 3a-2 B3): a unit of
 * its own, outside the box's cgroup, so it is never frozen with the box nor
 * counted in its tasks, and outside the control process's cgroup, so it outlives
 * it. It reads no `/proc` of another user (hidepid).
 */
export const buildWatcherArgs = (
  generation: string,
  id: string,
  nonce: string,
): ReadonlyArray<string> => [
  "systemd-run",
  "--user",
  "--quiet",
  "--pipe",
  "--collect",
  `--unit=${watcherUnitName(generation, id, nonce)}`,
  `--description=${watcherUnitName(generation, id, nonce)}`,
  "-p",
  "TasksMax=8",
  "--",
  ...["/bin/sh", "-c", WATCH, unitName(generation, id)].map(escapeDollars),
];

/** `argv` run as the worker UID on its user bus; fck-control may sudo to fck-worker only. */
export const asWorker = (
  worker: string,
  uid: number,
  argv: ReadonlyArray<string>,
): ReadonlyArray<string> => [
  "sudo",
  "-n",
  "-u",
  worker,
  "--",
  "/usr/bin/env",
  `XDG_RUNTIME_DIR=/run/user/${uid}`,
  ...argv,
];

/** Linux signal numbers, whatever platform the control plane runs on. */
const SIGNALS: Readonly<Record<string, string>> = {
  "1": "SIGHUP",
  "2": "SIGINT",
  "3": "SIGQUIT",
  "4": "SIGILL",
  "6": "SIGABRT",
  "7": "SIGBUS",
  "8": "SIGFPE",
  "9": "SIGKILL",
  "10": "SIGUSR1",
  "11": "SIGSEGV",
  "12": "SIGUSR2",
  "13": "SIGPIPE",
  "14": "SIGALRM",
  "15": "SIGTERM",
  "24": "SIGXCPU",
  "25": "SIGXFSZ",
  "31": "SIGSYS",
};

/** `CLD_KILLED` and `CLD_DUMPED`: the main process ended on a signal. */
const BY_SIGNAL = new Set(["2", "3"]);

/**
 * How a box ended, from `systemctl show -p LoadState,Result,ExecMainCode,ExecMainStatus`
 * of its unit and the exit code of `systemd-run --wait`. A unit that succeeded is
 * already unloaded, so its exit code is systemd-run's own.
 */
export const interpretUnit = (
  props: Readonly<Record<string, string>>,
  runExit: number,
): BoxExit => {
  const loaded = props.LoadState !== "not-found" && props.ExecMainCode !== undefined;
  const reason =
    props.Result === "oom-kill" ? "oom" : props.Result === "timeout" ? "timeout" : "exited";
  if (!loaded || props.ExecMainCode === "0") return { code: runExit, signal: null, reason };
  if (BY_SIGNAL.has(props.ExecMainCode!)) {
    const number = props.ExecMainStatus ?? "";
    return { code: null, signal: SIGNALS[number] ?? number, reason };
  }
  return { code: Number(props.ExecMainStatus), signal: null, reason };
};

/** The properties of `systemctl show -p …` output. */
export const parseShow = (stdout: string): Record<string, string> =>
  Object.fromEntries(
    stdout
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );

/** Box units in `systemctl --user list-units --all --plain --no-legend` output. */
export const parseBoxUnits = (stdout: string): ReadonlyArray<string> =>
  stdout
    .split("\n")
    .map((line) => line.trim().split(/\s/)[0]!)
    .filter((unit) => boxOfUnit(unit) !== undefined);

/**
 * The processes of a box's cgroup (`cgroup.procs`) that `terminate` sends
 * SIGTERM to: all but `bwrap`. A bwrap killed by SIGTERM ends the unit as a
 * clean stop (exit 0, the unit collected) and starts its stop timeout early;
 * left alone, it exits with the command's own status (128 + signal if killed).
 */
export const signalTargets = (
  procs: string,
  commOf: (pid: number) => string | undefined,
): ReadonlyArray<number> =>
  procs
    .split("\n")
    .filter((line) => /^[1-9]\d*$/.test(line))
    .map(Number)
    .filter((pid) => {
      const comm = commOf(pid);
      return comm !== undefined && comm !== "bwrap";
    });
