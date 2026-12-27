import type { ChildProcess } from "node:child_process";

// mutator-disable: signals real processes — covered by group.test.ts and the FCK_SANDBOX_IT conformance suite

/** Signals a box's process group; never pid 0 or 1, whose groups mean "every process". */
export const signalGroup = (pid: number | undefined, signal: NodeJS.Signals) => {
  if (pid === undefined || pid < 2) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is already gone.
  }
};

/**
 * The process group a box leads. What is left of it is killed at the very moment the box is known
 * to have ended, and from then on nothing is sent to it: its number may be another group's soon,
 * and the box's timer and release come late. Made right after the spawn, so that it hears of the
 * end before all others do.
 */
export const boxGroup = (
  child: Pick<ChildProcess, "pid" | "once" | "exitCode" | "signalCode">,
  send = signalGroup,
) => {
  let hasEnded = (child.exitCode ?? child.signalCode ?? undefined) !== undefined;
  const last: Array<() => void> = [];
  child.once("exit", () => {
    hasEnded = true;
    for (const run of last) run();
    send(child.pid, "SIGKILL");
  });
  return {
    signal: (signal: NodeJS.Signals) => {
      if (!hasEnded) send(child.pid, signal);
    },
    /** To stop others that would signal it: done before its last signal, or now. */
    atEnd: (run: () => void) => {
      if (hasEnded) run();
      else last.push(run);
    },
  };
};
// mutator-enable
