import { describe, expect, it } from "vitest";
import { initialTail, keepTail, lastWords } from "../../../src/sandbox/ai/last-words.ts";

/* Why a CLI ended by itself, in words of the factory's own: nothing it printed is in the log. */

const ended = (over: object = {}) =>
  ({ code: 1, signal: null, reason: "exited", ...over }) as Parameters<typeof lastWords>[0];
const read = (...chunks: ReadonlyArray<string>) => chunks.reduce(keepTail, initialTail);
const said = (text: string) => lastWords(ended(), read(text));

describe("lastWords", () => {
  it("is how the process ended", () => {
    expect(said("")).toBe("exit code 1");
    const killed = { code: null, signal: "SIGKILL" };
    expect(lastWords(ended({ code: null }), "")).toBe("exit code unknown");
    expect(lastWords(ended({ ...killed, signal: "SIGABRT" }), "")).toBe("signal SIGABRT");
    expect(lastWords(ended({ ...killed, reason: "oom" }), "")).toBe(
      "signal SIGKILL (out of memory)",
    );
  });

  it("names the system's own codes, with the call that failed", () => {
    const thrown = `node:fs:12\n    throw err;\n\nError: EPERM: operation not permitted, mkdir '/tmp/claude-501'\n    at mkdirSync\n`;
    expect(said(thrown)).toBe("exit code 1; stderr names: EPERM (mkdir)");
    expect(said("connect ECONNREFUSED 127.0.0.1:443")).toBe(
      "exit code 1; stderr names: ECONNREFUSED",
    );
    expect(said("ENOENT: no such file or directory, frobnicate 'x'")).toMatch(/: ENOENT$/);
  });

  it("knows the usual complaints whatever the CLI's words around them", () => {
    for (const [text, name] of [
      ["error: unknown option '--effrt'", "unknown option"],
      ["error: unexpected argument '--foo' found", "unknown option"],
      ["error: invalid value 'x' for '--model <MODEL>'", "invalid option value"],
      ["Error: Cannot find module '/x/y.js'", "module not found"],
      ["FATAL ERROR: Reached heap limit - JavaScript heap out of memory", "heap out of memory"],
      ["thread 'main' panicked at src/main.rs:1:1:", "panicked"],
      ["mkdir: /tmp/x: Permission denied", "EACCES"],
      ["mkdir: /tmp/x: Operation not permitted", "EPERM"],
      ["cat: x: No such file or directory", "ENOENT"],
    ] as const)
      expect(said(text)).toBe(`exit code 1; stderr names: ${name}`);
  });

  it("knows them in any case, and in the midst of a longer output", () => {
    for (const [text, name] of [
      ["Error: Unknown option '--x'", "unknown option"],
      ["Error: Invalid value for x", "invalid option value"],
      ["Heap out of memory", "heap out of memory"],
      ["mkdir: x: Permission denied\nbye", "EACCES"],
      ["mkdir: x: Operation not permitted\nbye", "EPERM"],
      ["cat: x: No such file or directory\nbye", "ENOENT"],
    ] as const)
      expect(said(text)).toBe(`exit code 1; stderr names: ${name}`);
    // Only as the last words of a line: else it may be a file's.
    expect(said("x: no such file or directory exists")).toBe("exit code 1");
    expect(read("a")).toBe("a");
  });

  it("quotes nothing: no secret the factory does not know, no line of a file", () => {
    for (const text of [
      "Error: Authorization: Bearer hunter2-hunter2",
      "Error: GET https://x.test/?access_token=hunter2 failed",
      "Error: Cookie: session=hunter2",
      "Error: password hunter2",
      `Error: sk-ant-oat01-${"T".repeat(80)}`,
      "const hunter2 = 1;",
      "EHUNTER2: hunter2",
      "NOTENOENT ENOENTRY xEPERM",
    ])
      expect(said(text)).toBe("exit code 1");
    const mixed = "Error: EACCES: permission denied, open '/home/hunter2/token=hunter2'";
    expect(said(mixed)).toBe("exit code 1; stderr names: EACCES (open)");
  });

  it("names three at the most, the last ones, each once", () => {
    expect(said("ENOENT\nEPERM\nEACCES\nENOENT\nENOSPC\nENOSPC")).toBe(
      "exit code 1; stderr names: EACCES, ENOENT, ENOSPC",
    );
  });

  it("goes by the end of a long output, however it comes in pieces", () => {
    const long = read("EPERM\n", "y".repeat(40_000), "\nerror: unk", "nown option 'x'\n");
    expect(lastWords(ended(), long)).toMatch(/: unknown option$/);
    expect(long.length).toBeLessThan(20_000);
  });
});
