import type { Effect, Scope } from "effect";
import type { PartDefect } from "../engine/services.ts";
import type { Image } from "../mcp/browser.ts";

/*
 * The desk where the commands of the AIs are run, as the AI's box and the broker see it. What runs
 * them is src/tools/command-desk.ts.
 */

/** One AI's execution, as its commands need it. */
export interface Step {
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
