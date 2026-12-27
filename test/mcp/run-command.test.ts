import { describe, expect, it } from "vitest";
import {
  ANSWER_SECONDS,
  askedCommand,
  RUN_COMMAND,
  RUN_COMMAND_TOOL,
} from "../../src/mcp/run-command.ts";

describe("askedCommand", () => {
  it("takes a command, with two minutes where no time is said", () => {
    expect(askedCommand({ command: "npm test" })).toEqual({
      command: "npm test",
      timeoutSeconds: 120,
    });
    expect(askedCommand({ command: " a\nb ", timeoutSeconds: 7 })).toEqual({
      command: " a\nb ",
      timeoutSeconds: 7,
    });
  });

  it.each([1, 600])("takes %i seconds", (timeoutSeconds) => {
    expect(askedCommand({ command: "a", timeoutSeconds })).toEqual({
      command: "a",
      timeoutSeconds,
    });
  });

  it.each([0, 601, 1.5, -1, Number.NaN, "60", null])("refuses %j as the time", (timeoutSeconds) => {
    expect(askedCommand({ command: "a", timeoutSeconds })).toEqual({
      problem: "timeoutSeconds must be an integer from 1 to 600",
    });
  });

  it.each([undefined, 1, "", " \n\t", "a\0b", ["ls"]])("refuses %j as the command", (command) => {
    expect(askedCommand({ command })).toEqual({ problem: "command must be a shell command line" });
  });

  it("takes a command of 32 Ki characters, and none longer", () => {
    expect(askedCommand({ command: "a".repeat(32_768) })).not.toHaveProperty("problem");
    expect(askedCommand({ command: "a".repeat(32_769) })).toEqual({
      problem: "command must have at most 32768 characters",
    });
  });

  it.each([undefined, null, "ls", 3])("refuses %j, which is no object", (args) => {
    expect(askedCommand(args)).toEqual({ problem: "the arguments are no object" });
  });

  it("refuses what it does not know, rather than leave it out", () => {
    expect(askedCommand({ command: "a", cwd: "/" })).toEqual({
      problem: "only command and timeoutSeconds are known",
    });
  });
});

describe("the tool", () => {
  it("says to the CLI what askedCommand takes", () => {
    expect(RUN_COMMAND).toBe("run_command");
    expect(RUN_COMMAND_TOOL.name).toBe(RUN_COMMAND);
    expect(RUN_COMMAND_TOOL.inputSchema).toEqual({
      type: "object",
      properties: {
        command: { type: "string" },
        timeoutSeconds: { type: "integer", minimum: 1, maximum: 600 },
      },
      required: ["command"],
      additionalProperties: false,
    });
  });

  it("tells the AI of its limits, and that packages stay as the step began", () => {
    for (const word of ["120", "600", "without network", "as this step began"])
      expect(RUN_COMMAND_TOOL.description).toContain(word);
  });

  // The installation before the first command, and one that waits for another, take time too.
  it("has a CLI wait longer than the longest command", () => {
    expect(ANSWER_SECONDS).toBeGreaterThanOrEqual(2 * 600);
  });
});
