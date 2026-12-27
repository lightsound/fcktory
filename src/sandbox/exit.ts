import type { BoxExit } from "./types.ts";

/**
 * The final reason of a box: a reason the system reported (`oom`, `timeout`)
 * stands; a plain exit becomes `timeout` when the driver's own timer fired,
 * `terminated` when `terminate` was called, and `reclaimed` when SIGKILL or
 * SIGTERM ended it unasked (a sweep or an operator; the box's own crash
 * signals stay `exited`).
 */
export const markExit = (
  exit: BoxExit,
  flags: { readonly timedOut: boolean; readonly terminated: boolean },
): BoxExit => {
  if (exit.reason !== "exited") return exit;
  if (flags.timedOut) return { ...exit, reason: "timeout" };
  if (flags.terminated) return { ...exit, reason: "terminated" };
  if (exit.signal === "SIGKILL" || exit.signal === "SIGTERM")
    return { ...exit, reason: "reclaimed" };
  return exit;
};
