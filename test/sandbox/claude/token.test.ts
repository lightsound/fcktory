import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Effect, Exit } from "effect";
import {
  CLAUDE_TOKEN_FILE,
  defaultTokenFile,
  readClaudeToken,
} from "../../../src/sandbox/claude/token.ts";

const TOKEN = `sk-ant-oat01-${"Q".repeat(95)}`;
const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const fresh = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fck-token-")));
  roots.push(root);
  return root;
};
const message = (exit: Exit.Exit<string, unknown>) =>
  Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail"
    ? (exit.cause.reasons[0].error as { message: string }).message
    : "";

describe("readClaudeToken", () => {
  it("reads the control plane's token file, newline and all", async () => {
    const path = join(fresh(), "token");
    writeFileSync(path, `${TOKEN}\n`, { mode: 0o600 });
    expect(await Effect.runPromise(readClaudeToken(path))).toBe(TOKEN);
  });

  it("keeps its place by default", () => {
    expect(CLAUDE_TOKEN_FILE).toBe("/var/lib/fck-control/claude-oauth-token");
    expect(defaultTokenFile("linux", "/home/k")).toBe(CLAUDE_TOKEN_FILE);
    // Where scripts/mac/claude-token.sh puts it.
    expect(defaultTokenFile("mac", "/Users/k")).toBe("/Users/k/.fcktory-claude/oauth-token");
  });

  it.each([
    [
      "a symlink",
      (path: string, root: string) => {
        writeFileSync(join(root, "real"), TOKEN);
        symlinkSync(join(root, "real"), path);
      },
    ],
    ["a FIFO (without waiting on it)", (path: string) => execFileSync("mkfifo", [path])],
    ["a large file", (path: string) => writeFileSync(path, `${TOKEN}${"x".repeat(5000)}`)],
    ["something else", (path: string) => writeFileSync(path, "SECRET#not-a-token")],
    [
      "a file the group or others may read (audit 3a-2 H1)",
      (path: string) => {
        writeFileSync(path, TOKEN);
        chmodSync(path, 0o640);
      },
    ],
    ["nothing", () => undefined],
  ])("refuses %s, saying nothing of its content", async (_, plant) => {
    const root = fresh();
    const path = join(root, "token");
    plant(path, root);
    const exit = await Effect.runPromiseExit(
      readClaudeToken(path).pipe(Effect.timeout("5 seconds")),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(message(exit)).toMatch(/^claude token /);
    expect(message(exit)).not.toMatch(/SECRET|QQQQ/);
  });
});
