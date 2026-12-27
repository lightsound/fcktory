import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildClaudeArgs,
  CLAUDE_ALLOW_HOSTS,
  bridgeEnv,
  claudeEnv,
  withLoginFile,
} from "../../../src/sandbox/claude/args.ts";

const INPUT = {
  claude: "/opt/fck/vendors/claude/bin/claude",
  model: "claude-opus-5-5",
  sessionId: "0f8fad5b-d9cb-469f-a165-70867728950e",
  tools: ["Read", "Edit", "Write", "Glob", "Grep", "Bash"],
  mcpServer: "fck",
  mcpBridge: {
    node: "/opt/fck/node/bin/node",
    script: "/opt/fck/mcp-bridge.mts",
    socket: "/run/fck/broker.sock",
  },
  mcpCapability: "c".repeat(43),
  mcpConfigPath: "/home/fck/.claude/fck-mcp.json",
  mcpTools: ["submit_pass", "submit_fail", "run_check"],
  maxTurns: 8,
};

describe("the effort", () => {
  it("is given to claude as it is, and none where none is said", () => {
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      const built = buildClaudeArgs({ ...INPUT, effort });
      if (!built.ok) throw new Error(built.problems.join());
      expect(built.argv[built.argv.indexOf("--effort") + 1]).toBe(effort);
    }
    const none = buildClaudeArgs(INPUT);
    expect(none.ok && none.argv).not.toContain("--effort");
  });

  it("is refused where claude knows no such one", () => {
    for (const effort of ["", "Low", "minimal", "--resume"])
      expect(buildClaudeArgs({ ...INPUT, effort })).toEqual({
        ok: false,
        problems: ["effort must be one of low, medium, high, xhigh, max"],
      });
  });
});

describe("buildClaudeArgs", () => {
  const built = buildClaudeArgs(INPUT);

  it("builds a print-mode, stream-json run with only the broker MCP server, over the stdio bridge", () => {
    expect(built).toEqual({
      ok: true,
      mcpConfig: JSON.stringify({
        mcpServers: {
          fck: {
            type: "stdio",
            command: "/opt/fck/node/bin/node",
            args: ["/opt/fck/mcp-bridge.mts", "/run/fck/broker.sock"],
            env: { FCK_BROKER_TOKEN: "c".repeat(43) },
          },
        },
      }),
      argv: [
        "/opt/fck/vendors/claude/bin/claude",
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--input-format",
        "text",
        "--model",
        "claude-opus-5-5",
        "--session-id",
        "0f8fad5b-d9cb-469f-a165-70867728950e",
        "--tools",
        "Read,Edit,Write,Glob,Grep,Bash",
        "--allowedTools",
        "Read,Edit,Write,Glob,Grep,Bash,mcp__fck__submit_pass,mcp__fck__submit_fail,mcp__fck__run_check",
        "--permission-mode",
        "dontAsk",
        "--max-turns",
        "8",
        "--mcp-config",
        "/home/fck/.claude/fck-mcp.json",
        "--strict-mcp-config",
        "--setting-sources",
        "user",
        "--disable-slash-commands",
      ],
    });
  });

  it("never asks for --bare (subscription login) or skips permissions", () => {
    if (!built.ok) throw new Error("expected ok");
    expect(built.argv).not.toContain("--bare");
    expect(built.argv).not.toContain("--dangerously-skip-permissions");
    expect(built.argv).not.toContain("bypassPermissions");
    expect(built.argv.some((arg) => arg.includes("project") || arg.includes("local"))).toBe(false);
  });

  it("passes the prompt on stdin, never in argv", () => {
    if (!built.ok) throw new Error("expected ok");
    expect(built.argv.filter((arg) => !arg.startsWith("-")).length).toBe(11);
  });

  it("keeps the capability out of argv: it is in the config file the caller writes (3a-7)", () => {
    if (!built.ok) throw new Error("expected ok");
    expect(built.argv.join(" ")).not.toContain("c".repeat(43));
    expect(built.mcpConfig).toContain("c".repeat(43));
  });

  it("allows no built-in tools when given none", () => {
    const none = buildClaudeArgs({ ...INPUT, tools: [] });
    if (!none.ok) throw new Error("expected ok");
    expect(none.argv[none.argv.indexOf("--tools") + 1]).toBe("");
    expect(none.argv[none.argv.indexOf("--allowedTools") + 1]).toBe(
      "mcp__fck__submit_pass,mcp__fck__submit_fail,mcp__fck__run_check",
    );
  });

  it.each([
    [{ claude: "claude" }, "claude"],
    [{ claude: "/opt/../claude" }, "claude"],
    [{ model: "" }, "model"],
    [{ model: "opus 5" }, "model"],
    [{ model: "-p" }, "model"],
    [{ sessionId: "not-a-uuid" }, "sessionId"],
    [{ sessionId: "0F8FAD5B-D9CB-469F-A165-70867728950E" }, "sessionId"],
    [{ sessionId: "0f8fad5b-d9cb-469f-a165-70867728950e\n" }, "sessionId"],
    [{ tools: ["Bash(rm *)"] }, "tools"],
    [{ tools: ["Read", "Read"] }, "tools"],
    [{ tools: [""] }, "tools"],
    [{ tools: ["read"] }, "tools"],
    [{ mcpServer: "fck tools" }, "mcpServer"],
    [{ mcpServer: "" }, "mcpServer"],
    [{ mcpServer: "Fck" }, "mcpServer"],
    [{ mcpTools: [] }, "mcpTools"],
    [{ mcpTools: ["submit-pass"] }, "mcpTools"],
    [{ mcpTools: ["Submit"] }, "mcpTools"],
    [{ mcpTools: ["a", "a"] }, "mcpTools"],
    [{ mcpBridge: { ...INPUT.mcpBridge, node: "node" } }, "mcpBridge"],
    [{ mcpBridge: { ...INPUT.mcpBridge, script: "/opt/fck/../x.mts" } }, "mcpBridge"],
    [{ mcpBridge: { ...INPUT.mcpBridge, socket: "broker.sock" } }, "mcpBridge"],
    [{ maxTurns: 0 }, "maxTurns"],
    [{ maxTurns: 1.5 }, "maxTurns"],
    [{ maxTurns: 101 }, "maxTurns"],
    [{ mcpCapability: "short" }, "mcpCapability"],
    [{ mcpConfigPath: "fck-mcp.json" }, "mcpConfigPath"],
    [{ mcpConfigPath: "/home/../x.json" }, "mcpConfigPath"],
    [{ mcpCapability: `${"c".repeat(42)} ` }, "mcpCapability"],
  ] as const)("refuses %j", (patch, field) => {
    const result = buildClaudeArgs({ ...INPUT, ...patch } as typeof INPUT);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problems).toEqual([expect.stringContaining(field)]);
  });

  it.each([
    "opus",
    "claude-sonnet-5-5",
    "claude-opus-5-5[1m]",
    "us.anthropic.claude-opus-5-5-v1:0",
  ])("accepts the model %j", (model) => {
    expect(buildClaudeArgs({ ...INPUT, model }).ok).toBe(true);
  });
});

describe("claudeEnv", () => {
  it("is the box HOME, the login token and switches that keep the CLI off non-API hosts", () => {
    expect(claudeEnv("/var/lib/fck/box-homes/x", { token: "sk-ant-oat01-T" })).toEqual({
      HOME: "/var/lib/fck/box-homes/x",
      // Else it makes /tmp/claude-<uid> as it starts, which no Mac box may write, and ends there.
      CLAUDE_CODE_TMPDIR: "/var/lib/fck/box-homes/x/tmp",
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-T",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
    });
  });
});

describe("a login that is in no environment", () => {
  it("is told by its descriptor alone, the rest as ever", () => {
    const { CLAUDE_CODE_OAUTH_TOKEN: _, ...rest } = claudeEnv("/h", { token: "T" });
    expect(claudeEnv("/h", "descriptor")).toEqual({
      ...rest,
      CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3",
    });
  });

  it("is read from that descriptor once its file is gone, by the very command given", () => {
    const root = mkdtempSync(join(tmpdir(), "fck-login-"));
    try {
      const file = join(root, "a login");
      writeFileSync(file, "LOGIN");
      const [program, ...args] = withLoginFile(file, [
        "/bin/sh",
        "-c",
        'ls "$1"; cat <&3; echo " $# $2"',
        "sh",
        root,
        "two words",
      ]);
      expect([program, ...args].join(" ")).not.toContain("LOGIN");
      const { stdout, status } = spawnSync(program, args, { encoding: "utf8" });
      expect([status, stdout]).toEqual([0, "LOGIN 2 two words\n"]);
      expect(existsSync(file)).toBe(false);
      // Without the file nothing is started.
      const without = spawnSync(program, args, { encoding: "utf8" });
      expect(without.status).not.toBe(0);
      expect(without.stdout).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("bridgeEnv", () => {
  it("holds the capability, or only where it is", () => {
    expect(bridgeEnv("cap", undefined)).toEqual({ FCK_BROKER_TOKEN: "cap" });
    expect(bridgeEnv("cap", "/h/c")).toEqual({ FCK_BROKER_TOKEN_FILE: "/h/c" });
  });

  it("is what claude's config gives the bridge", () => {
    const envOf = (more: object) => {
      const built = buildClaudeArgs({ ...INPUT, ...more });
      if (!built.ok) throw new Error(built.problems.join());
      return JSON.parse(built.mcpConfig).mcpServers.fck.env;
    };
    expect(envOf({})).toEqual({ FCK_BROKER_TOKEN: INPUT.mcpCapability });
    expect(envOf({ mcpCapabilityPath: "/h/c" })).toEqual({ FCK_BROKER_TOKEN_FILE: "/h/c" });
  });
});

describe("CLAUDE_ALLOW_HOSTS", () => {
  it("starts with the API host only; the canary decides any more", () => {
    expect(CLAUDE_ALLOW_HOSTS).toEqual(["api.anthropic.com"]);
  });
});

describe("buildClaudeArgs anchors", () => {
  it.each([
    [{ sessionId: "x0f8fad5b-d9cb-469f-a165-70867728950e" }, "sessionId"],
    [{ tools: ["1Read"] }, "tools"],
    [{ mcpCapability: `!${"c".repeat(43)}` }, "mcpCapability"],
    [{ mcpCapability: `${"c".repeat(43)}!` }, "mcpCapability"],
  ] as const)("refuses %j", (patch, field) => {
    const result = buildClaudeArgs({ ...INPUT, ...patch } as typeof INPUT);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problems).toEqual([expect.stringContaining(field)]);
  });

  it("accepts a capability longer than 43 characters", () => {
    expect(buildClaudeArgs({ ...INPUT, mcpCapability: "c".repeat(64) }).ok).toBe(true);
  });

  it.each([1, 100])("accepts %i turns", (maxTurns) => {
    expect(buildClaudeArgs({ ...INPUT, maxTurns }).ok).toBe(true);
  });
});
