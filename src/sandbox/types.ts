import { Context, Data, type Effect, type Scope, type Stream } from "effect";

/** An absolute path as the boxed process sees it. */
type BoxPath = string;

export interface Mount {
  readonly host: string;
  readonly box: BoxPath;
  readonly mode: "ro" | "rw";
}

/**
 * `none`: no route out at all (Tool Box; on Linux a private loopback only).
 * `loopback`: a Tool Box that serves and reaches loopback (e2e). Linux gives it
 * its own private loopback, as for `none`; Mac opens the host's (trusted repos only).
 * `proxy`: only `CONNECT <allowHosts>:443` through the box's own proxy (AI Box).
 */
type Network =
  | { readonly kind: "none" }
  | { readonly kind: "loopback" }
  | { readonly kind: "proxy"; readonly allowHosts: ReadonlyArray<string> };

interface Limits {
  readonly memoryMaxBytes: number;
  readonly tasksMax: number;
  readonly cpuQuotaPercent: number;
  readonly runtimeMaxSec: number;
}

/** Everything a box is allowed to see and do (docs/design/m2-sandbox.md §1). */
export interface BoxSpec {
  readonly id: string;
  readonly argv: readonly [string, ...Array<string>];
  readonly cwd: BoxPath;
  /** In order; a mount nested in another comes after it. */
  readonly mounts: ReadonlyArray<Mount>;
  /** Paths inside mounts the box must not see. */
  readonly hide: ReadonlyArray<BoxPath>;
  /** The whole environment; nothing is inherited from the host. */
  readonly env: Readonly<Record<string, string>>;
  readonly network: Network;
  /**
   * The broker's Unix socket (MCP over HTTP), mounted like a file. Linux boxes
   * use `/run/fck/broker.sock`; Mac boxes the host path itself.
   */
  readonly broker?: { readonly host: string; readonly box: string };
  /** Lets a Mac box ask the preferences service, which answers it nothing (sbpl.ts). */
  readonly macPreferences?: boolean;
  /** Lets a Mac proxy box listen on loopback, as agy must to start (sbpl.ts, SERVES). */
  readonly macServesLoopback?: boolean;
  /**
   * Lets a box run a browser, and an app on these ports. Mac: of the host's loopback, and no
   * other (sbpl.ts); Linux: the box's loopback is its own, and only `localhost` gets a meaning.
   */
  readonly appPorts?: ReadonlyArray<number>;
  readonly limits: Limits;
}

export interface BoxExit {
  readonly code: number | null;
  readonly signal: string | null;
  /** `reclaimed`: ended by SIGKILL or SIGTERM nobody asked the driver for (a sweep, an operator). */
  readonly reason: "exited" | "oom" | "timeout" | "terminated" | "reclaimed";
}

export class SandboxError extends Data.TaggedError("SandboxError")<{
  readonly kind: "InvalidSpec" | "Unsupported" | "LaunchFailed" | "ReclaimFailed";
  readonly message: string;
}> {}

interface Box {
  readonly writeStdin: (chunk: Uint8Array) => Effect.Effect<void, SandboxError>;
  /** Sends EOF. */
  readonly closeStdin: Effect.Effect<void>;
  readonly stdout: Stream.Stream<Uint8Array, SandboxError>;
  readonly stderr: Stream.Stream<Uint8Array, SandboxError>;
  readonly exit: Effect.Effect<BoxExit, SandboxError>;
  /**
   * Thaws the box if frozen, sends SIGTERM to its processes, and after `graceMs`
   * kills every process of the box.
   */
  readonly terminate: (graceMs: number) => Effect.Effect<BoxExit, SandboxError>;
  /**
   * Stops the processes of the box where they are, with nothing they can catch.
   * Only a driver that `freezesAll` stops every one of them, so that the box's
   * files stop changing; on another, take the sealed tree only from an exited box.
   */
  readonly freeze: Effect.Effect<void, SandboxError>;
  /** Lets a frozen box go on. */
  readonly thaw: Effect.Effect<void, SandboxError>;
  /** Whether the box runs, is frozen, or has exited (every process of it ended). */
  readonly status: Effect.Effect<BoxStatus>;
}

type BoxStatus = "running" | "frozen" | "exited";

/** Properties a driver may lack; the conformance suite checks each declaration either way. */
export interface Capabilities {
  readonly memoryLimit: boolean;
  readonly tasksLimit: boolean;
  readonly reclaimsDetached: boolean;
  readonly privateLoopback: boolean;
  /** A seccomp filter (ptrace, process_vm_*, io_uring, keyring, AF_VSOCK) on every box process. */
  readonly syscallFilter: boolean;
  /**
   * The host's service manager (its service list and environment, such as
   * `SSH_AUTH_SOCK`) is out of the box's sight. Mac: launchd's GUI domain stays
   * readable through the inherited bootstrap port; only `launchctl` is refused.
   */
  readonly hidesHostServices: boolean;
  /**
   * A mount may show a host path at another box path (a work tree at a fixed
   * `/work`, so no host path reaches the AI's view or transcript). Mac boxes see
   * host paths only.
   */
  readonly remapsPaths: boolean;
  /**
   * `freeze` stops every process of the box, whatever session or group it made,
   * so a frozen box's files hold still (Linux: the cgroup freezer). Mac stops the
   * box's process group only: a descendant that left it (setsid) runs on and may
   * wake the rest (audit 3a-2 B4).
   */
  readonly freezesAll: boolean;
}

/** Opens boxes; closing the scope reclaims every process of the box and its proxy. */
export class SandboxDriver extends Context.Service<
  SandboxDriver,
  {
    readonly name: "linux-bwrap" | "mac-seatbelt";
    readonly capabilities: Capabilities;
    /** Where a box finds Node and the MCP bridge (`mcp-bridge.ts`), to name in its argv. */
    readonly boxTools: { readonly node: string; readonly mcpBridge: string };
    readonly open: (spec: BoxSpec) => Effect.Effect<Box, SandboxError, Scope.Scope>;
    /**
     * Kills the boxes left behind (m2-contract §13): those of controllers not in
     * `liveControllers` (the store's controllers holding a live lease), and those
     * of this driver's own controller it did not open itself. It lists the boxes
     * before it reads `liveControllers` (audit 3a-2 N2). Returns what it reclaimed.
     */
    readonly sweep: (
      liveControllers: Effect.Effect<ReadonlyArray<string>>,
    ) => Effect.Effect<ReadonlyArray<string>>;
    /**
     * The ids of the boxes that may still run, whoever opened them (audit 3a-5 B1): the
     * leftovers' sweep never touches their work or HOME. Fails when it cannot tell.
     */
    readonly alive?: Effect.Effect<ReadonlyArray<string>, SandboxError>;
  }
>()("fcktory/sandbox/SandboxDriver") {}
