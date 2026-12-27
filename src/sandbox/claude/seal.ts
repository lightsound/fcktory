/**
 * The Graceful Seal & Drain contract for one-shot CLIs such as `claude -p`
 * (docs/technical-decisions.md decision 3): the first `submit_<port>` seals the
 * run and every later MCP call is refused; the CLI gets `drainMs` to exit on its
 * own, then SIGTERM, then SIGKILL after `killGraceMs`. A forced exit is not a
 * failure; it only makes the session not resumable.
 */
export const SEAL_DEFAULTS = { drainMs: 6000, killGraceMs: 2000 } as const;

interface SealConfig {
  readonly drainMs: number;
  readonly killGraceMs: number;
}

interface SealOutcome {
  readonly port: string | null;
  readonly forced: boolean;
  readonly sessionResumable: boolean;
  readonly code: number | null;
  readonly signal: string | null;
}

export type SealState =
  | { readonly phase: "running" }
  | {
      readonly phase: "sealing";
      readonly port: string;
      readonly sealedAt: number;
      readonly termAt: number | null;
      readonly killed: boolean;
    }
  | { readonly phase: "finished"; readonly outcome: SealOutcome };

export type SealEvent =
  | { readonly type: "submit"; readonly port: string; readonly at: number }
  | { readonly type: "mcp_call"; readonly at: number }
  | { readonly type: "tick"; readonly at: number }
  | {
      readonly type: "exited";
      readonly at: number;
      readonly code: number | null;
      readonly signal: string | null;
    };

export type SealAction =
  | { readonly type: "accept_call" }
  | { readonly type: "accept_submit"; readonly port: string }
  | { readonly type: "reject"; readonly reason: "sealed" | "exited" }
  | { readonly type: "signal"; readonly signal: "SIGTERM" | "SIGKILL" }
  | { readonly type: "finish"; readonly outcome: SealOutcome };

export const initialSeal: SealState = { phase: "running" };

const step = (state: SealState, actions: ReadonlyArray<SealAction> = []) => ({ state, actions });

export const sealStep = (
  state: SealState,
  event: SealEvent,
  config: SealConfig,
): { readonly state: SealState; readonly actions: ReadonlyArray<SealAction> } => {
  if (state.phase === "finished") {
    return event.type === "submit" || event.type === "mcp_call"
      ? step(state, [{ type: "reject", reason: "exited" }])
      : step(state);
  }
  if (event.type === "exited") {
    const forced = state.phase === "sealing" && state.termAt !== null;
    const outcome: SealOutcome = {
      port: state.phase === "sealing" ? state.port : null,
      forced,
      sessionResumable: !forced,
      code: event.code,
      signal: event.signal,
    };
    return step({ phase: "finished", outcome }, [{ type: "finish", outcome }]);
  }
  if (state.phase === "running") {
    if (event.type === "submit") {
      return step(
        { phase: "sealing", port: event.port, sealedAt: event.at, termAt: null, killed: false },
        [{ type: "accept_submit", port: event.port }],
      );
    }
    return event.type === "mcp_call" ? step(state, [{ type: "accept_call" }]) : step(state);
  }
  if (event.type !== "tick") return step(state, [{ type: "reject", reason: "sealed" }]);
  if (state.termAt === null) {
    return event.at >= state.sealedAt + config.drainMs
      ? step({ ...state, termAt: event.at }, [{ type: "signal", signal: "SIGTERM" }])
      : step(state);
  }
  return !state.killed && event.at >= state.termAt + config.killGraceMs
    ? step({ ...state, killed: true }, [{ type: "signal", signal: "SIGKILL" }])
    : step(state);
};

/** When the adapter must deliver the next `tick`, if any. */
export const nextDeadline = (state: SealState, config: SealConfig): number | undefined => {
  if (state.phase !== "sealing" || state.killed) return undefined;
  return state.termAt === null
    ? state.sealedAt + config.drainMs
    : state.termAt + config.killGraceMs;
};
