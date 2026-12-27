import { Data, Effect, type Scope } from "effect";
import { type AiExecutor, PartDefect } from "../../engine/services.ts";
import type { RoleBinding } from "../../ir/types.ts";
import type { AdapterFailure } from "../claude/outcome.ts";
import type { renderPrompt } from "../claude/prompt.ts";
import { type BoxExit, type Mount, SandboxError } from "../types.ts";

/*
 * What one AI CLI does its own way (docs/design/m4-adapters.md). The box executor
 * (box-executor.ts) owns everything that must hold for every CLI: the work tree, the box
 * and its end, the limits, the submission (the store's word only), the seal and its scan.
 */

type AiObservation = Parameters<Parameters<AiExecutor["Service"]["run"]>[0]["observe"]>[0];

/**
 * `open` starts no box: the CLI is unusable (its version, its login), or what the run had
 * to wait for left it too little time (`timeout`).
 */
export class AiRefused extends Data.TaggedError("AiRefused")<{
  readonly failure: AdapterFailure | "timeout";
}> {}

/** One execution, as an adapter needs it to start its CLI. */
export interface AiRun {
  /** The execution's name (`execKey`): a box id and a path segment. */
  readonly key: string;
  /** How long the run was given, and when that ends (Unix ms): the broker takes nothing after. */
  readonly timeoutMs: number;
  readonly deadline: number;
  readonly model: string;
  readonly effort?: string | undefined;
  readonly accountId: string;
  /** The box's broker capability: never in argv. */
  readonly capability: string;
  /** The stdio MCP bridge to the broker, as the box sees it. */
  readonly mcpBridge: { readonly node: string; readonly script: string; readonly socket: string };
  /**
   * The work tree as the box sees it, when the node's AI may read it (`readsWork`): for a
   * CLI that has to be given a way to read. One with tools of its own needs nothing of it.
   */
  readonly files?: string | undefined;
  /** Whether its AI may change them too (`writesWork`). */
  readonly filesWritable?: boolean | undefined;
  /** Whether this step may use the vendor's server-side web search. */
  readonly webSearch?: boolean | undefined;
  /**
   * Whether its AI may run commands, by the broker's `run_command`. They run beside this box as
   * the same user: no secret may be in the environment or the arguments of its processes.
   */
  readonly runsCommands?: boolean | undefined;
  /** Whether they run beside a browser, and the AI is shown images by the broker's `view_image`. */
  readonly browses?: boolean | undefined;
  /** What `renderPrompt` needs but what the adapter says of its CLI; `ports` are the submit tools. */
  readonly prompt: Pick<
    Parameters<typeof renderPrompt>[0],
    "instruction" | "ports" | "items" | "input"
  >;
  /**
   * Values nothing observed may hold: the login's secrets and the capability. The box
   * executor redacts every observation again; an adapter that cuts a text redacts it first.
   */
  readonly knownSecrets: ReadonlyArray<string>;
}

/** The box's stdin. A write to a box that has ended fails. */
interface BoxInput {
  readonly write: (chunk: Uint8Array) => Effect.Effect<void, SandboxError>;
  readonly close: Effect.Effect<void>;
}

/** A CLI ready to start in a box, and how to talk with it. */
export interface AiSession {
  readonly argv: ReadonlyArray<string>;
  /** The box's whole environment. */
  readonly env: Readonly<Record<string, string>>;
  /** The CLI's own mounts, its HOME included; the work tree is added after them. */
  readonly mounts: ReadonlyArray<Mount>;
  readonly allowHosts: ReadonlyArray<string>;
  /** The CLI does not start on a Mac without the preferences service (`BoxSpec`). */
  readonly macPreferences?: boolean;
  /** The CLI does not start on a Mac unless it may listen on loopback (`BoxSpec`). */
  readonly macServesLoopback?: boolean;
  /** Where the CLI starts, inside a mount of its own (default: the work tree). */
  readonly cwd?: string;
  /**
   * Feeds stdin, on a fiber of its own that lives as long as the run at most: a one-shot
   * CLI's writes its prompt and closes; a two-way one's may go on writing what `onLine` asks.
   */
  readonly input: (stdin: BoxInput) => Effect.Effect<void>;
  /** Reads one stdout line (untrusted: anything in the box can write one), in order. */
  readonly onLine: (line: string) => Effect.Effect<ReadonlyArray<AiObservation>>;
  /** The longest stdout line to read, in characters (default 1 Mi). */
  readonly lineChars?: number;
  /** A stdout line was too long to read, and went unread. */
  readonly onDropped?: () => void;
  /** No line is read any more, the box has ended: heard once, before `violated` is last asked. */
  readonly onEnd?: () => void;
  /**
   * Whether the CLI used a tool it was not given: the run is stopped and fails as
   * sandbox_violation, whatever it submitted.
   */
  readonly violated?: () => boolean;
  /**
   * Why a run ended that neither submitted nor met a limit of ours or the box's
   * (`settleOutcome` decides those), from what the CLI said and how it exited.
   */
  readonly failure: (exit: BoxExit) => AdapterFailure;
}

/** A login that is there to use. */
interface AiLogin<Session extends AiSession> {
  /** The secrets the control plane knows of it, looked for in every sealed work tree. */
  readonly secrets: ReadonlyArray<string>;
  /**
   * Prepares the HOME (throwaway or the CLI's own lasting one), the MCP config and the
   * argv. The scope is the run's: it closes once the box has been reclaimed.
   */
  readonly open: (run: AiRun) => Effect.Effect<Session, PartDefect | AiRefused, Scope.Scope>;
}

interface AdapterOf<Session extends AiSession> {
  readonly cli: RoleBinding["cli"];
  /** The one login this adapter holds; a role bound to another is refused. */
  readonly authProfile: RoleBinding["authProfile"];
  /** Its runs share what only one may use at a time (codex's HOME): the driver queues them. */
  readonly oneAtATime?: true;
  /**
   * Looked up for each run, each resumed seal and each submission (`loginOf`); a failure is
   * auth_required, and refuses the submission. It must be interruptible and never hold the
   * thread for long (no long synchronous work): `loginOf` could not cut it short, and every
   * other run would wait with it.
   */
  readonly login: Effect.Effect<AiLogin<Session>, SandboxError>;
}

/**
 * A CLI whose tools show in its stdout alone (M4-2e): `violated` tells of one it was not
 * given to the process that reads the box, and to no other. A resumed seal cannot know the
 * run was clean, so it refuses it.
 */
export interface StreamJudged extends AdapterOf<
  AiSession & {
    readonly violated: () => boolean;
    /** A line left unread could be such a tool: it must count as one (M4-2e audit R2-N1). */
    readonly onDropped: () => void;
    /** A tool still in use at the end could be one: it must be judged then (M4-2i-2). */
    readonly onEnd: () => void;
  }
> {
  readonly violations: "stream";
}

/** A CLI whose adapter looks for no such tool: a resumed seal checks all a run's own does. */
interface NotJudged extends AdapterOf<AiSession & { readonly violated?: never }> {
  readonly violations: "none";
}

/** Each says which it is, and the types hold it to its sessions' `violated`. */
export type AiAdapter = StreamJudged | NotJudged;

/** Below the broker's own limit on a request (serve-socket.ts), so it still answers. */
const LOGIN_TIMEOUT_MS = 10_000;

/** The adapter's login, a failure when it has not come in time (M4-2b audit Opus N1). */
export const loginOf = (adapter: Pick<AdapterOf<AiSession>, "cli" | "login">) =>
  adapter.login.pipe(
    Effect.timeoutOrElse({
      duration: LOGIN_TIMEOUT_MS,
      orElse: () =>
        Effect.fail(
          new SandboxError({
            kind: "LaunchFailed",
            message: `the ${adapter.cli} login did not come in ${LOGIN_TIMEOUT_MS} ms`,
          }),
        ),
    }),
  );

const READING: ReadonlySet<string | undefined> = new Set([
  "readonly",
  "isolated_write",
  "write_exclusive",
]);

/** Whether a node's workspace lets its AI read the work tree; one not known does not. */
export const readsWork = (workspace: string | undefined): boolean => READING.has(workspace);

const WRITING: ReadonlySet<string | undefined> = new Set(["isolated_write", "write_exclusive"]);

/** Whether what a node's AI leaves in the work tree is its work; one not known is not. */
export const writesWork = (workspace: string | undefined): boolean => WRITING.has(workspace);

type Selectable = Pick<AiAdapter, "cli" | "authProfile">;

/** The adapter of a role's binding, or why there is none (a part defect). */
export const selectAdapter = <A extends Selectable>(
  adapters: ReadonlyArray<A>,
  binding: Selectable,
): { readonly ok: true; readonly adapter: A } | { readonly ok: false; readonly reason: string } => {
  const adapter = adapters.find(({ cli }) => cli === binding.cli);
  if (adapter === undefined) {
    const registered = adapters.map(({ cli }) => cli).join("/");
    return { ok: false, reason: `the ${registered} executor got a ${binding.cli} binding` };
  }
  // Audit B3 (M2 final): an adapter holds one login only; a role bound to an API key would
  // spend the subscription instead.
  if (adapter.authProfile !== binding.authProfile) {
    return {
      ok: false,
      reason: `the ${adapter.cli} executor has the ${adapter.authProfile}'s token only, not ${binding.authProfile}`,
    };
  }
  return { ok: true, adapter };
};

/** A failure of the part itself, said with what it was doing. */
export const defect = (what: string) => (error: { readonly message: string }) =>
  new PartDefect({ reason: `${what}: ${error.message}` });
