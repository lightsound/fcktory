import { describe, expect, it } from "vitest";
import { markExit } from "../../src/sandbox/exit.ts";

const exited = { code: 0, signal: null, reason: "exited" } as const;

describe("markExit", () => {
  it.each([
    [{ timedOut: false, terminated: false }, "exited"],
    [{ timedOut: true, terminated: false }, "timeout"],
    [{ timedOut: false, terminated: true }, "terminated"],
    [{ timedOut: true, terminated: true }, "timeout"],
  ] as const)("marks a plain exit with %j as %s", (flags, reason) => {
    expect(markExit(exited, flags)).toEqual({ ...exited, reason });
  });

  it.each(["oom", "timeout"] as const)("keeps a %s the system reported", (reason) => {
    const exit = { code: null, signal: "SIGKILL", reason } as const;
    expect(markExit(exit, { timedOut: false, terminated: true })).toEqual(exit);
  });
});

describe("markExit: killed from outside (3a-6)", () => {
  const killed = (signal: string) => ({ code: null, signal, reason: "exited" }) as const;

  it.each(["SIGKILL", "SIGTERM"])("marks an unasked %s as reclaimed", (signal) => {
    expect(markExit(killed(signal), { timedOut: false, terminated: false })).toEqual({
      ...killed(signal),
      reason: "reclaimed",
    });
  });

  it.each(["SIGKILL", "SIGTERM"])(
    "keeps %s the driver sent itself as terminated or timeout",
    (signal) => {
      expect(markExit(killed(signal), { timedOut: false, terminated: true }).reason).toBe(
        "terminated",
      );
      expect(markExit(killed(signal), { timedOut: true, terminated: false }).reason).toBe(
        "timeout",
      );
    },
  );

  it.each(["SIGABRT", "SIGSEGV", "SIGINT"])("leaves the box's own %s as exited", (signal) => {
    expect(markExit(killed(signal), { timedOut: false, terminated: false }).reason).toBe("exited");
  });

  it("leaves an exit code of 137 as exited: the box's command, not the box, was killed", () => {
    expect(
      markExit(
        { code: 137, signal: null, reason: "exited" },
        { timedOut: false, terminated: false },
      ).reason,
    ).toBe("exited");
  });
});

describe("SandboxError and SandboxDriver identities", () => {
  it("tags errors and keys the service", async () => {
    const { SandboxDriver, SandboxError } = await import("../../src/sandbox/types.ts");
    expect(new SandboxError({ kind: "LaunchFailed", message: "m" })._tag).toBe("SandboxError");
    expect(SandboxDriver.key).toBe("fcktory/sandbox/SandboxDriver");
  });
});
