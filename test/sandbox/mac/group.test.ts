import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { boxGroup } from "../../../src/sandbox/mac/group.ts";
import { childExit } from "../../../src/sandbox/process.ts";

/* Signals to a box's process group, its number the group's no longer once the box has ended. */

const setUp = (pid: number | undefined = 4242) => {
  const child = Object.assign(new EventEmitter(), { pid });
  const sent: Array<string> = [];
  const group = boxGroup(child as never, (to, signal) => sent.push(`${to} ${signal}`));
  return { child, sent, group };
};

describe("the process group of a box on a Mac", () => {
  it("is signalled while the box runs, once at its end, and never again", () => {
    const { child, sent, group } = setUp();
    group.signal("SIGSTOP");
    group.signal("SIGCONT");
    expect(sent).toEqual(["4242 SIGSTOP", "4242 SIGCONT"]);
    child.emit("exit", 0, null);
    expect(sent.slice(2)).toEqual(["4242 SIGKILL"]);
    // The number may be another group's by now: the timer, the release and `terminate` come late.
    for (const signal of ["SIGKILL", "SIGTERM", "SIGCONT", "SIGSTOP"] as const)
      group.signal(signal);
    child.emit("exit", 0, null);
    expect(sent).toHaveLength(3);
  });

  it("has whoever watches over it stopped before the group is, also one that comes too late", () => {
    const { child, sent, group } = setUp();
    group.atEnd(() => sent.push("watcher"));
    child.emit("exit", 0, null);
    expect(sent).toEqual(["watcher", "4242 SIGKILL"]);
    group.atEnd(() => sent.push("late watcher"));
    expect(sent.slice(2)).toEqual(["late watcher"]);
  });

  it("knows of the end before anyone who waits for it", async () => {
    const child = spawn("/bin/sh", ["-c", "exit 3"], { stdio: "ignore" });
    const sent: Array<string> = [];
    const group = boxGroup(child, (_, signal) => sent.push(signal));
    expect(await childExit(child)).toEqual({ code: 3, signal: null });
    group.signal("SIGKILL");
    expect(sent).toEqual(["SIGKILL"]);
  });
});
