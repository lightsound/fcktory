import { describe, expect, it } from "vitest";
import {
  buildCodex,
  CODEX_ALLOW_HOSTS,
  codexEnv,
  isCodexVersion,
  isSubscriptionLogin,
} from "../../../src/sandbox/codex/policy.ts";

const CAPABILITY = `fck_cap_${"c".repeat(43)}`;
const INPUT = {
  codex: "/opt/vendors/codex/bin/codex",
  model: "gpt-6-luna",
  effort: "low",
  mcpServer: "fck",
  mcpBridge: { node: "/opt/node", script: "/opt/bridge.mts", socket: "/run/fck/broker.sock" },
  mcpCapability: CAPABILITY,
  mcpTools: ["submit_done", "submit_failed"],
};
const built = (change: Partial<Parameters<typeof buildCodex>[0]> = {}) => {
  const result = buildCodex({ ...INPUT, ...change });
  if (!result.ok) throw new Error(result.problems.join("; "));
  return result;
};

describe("buildCodex", () => {
  it("runs one ephemeral, read-only, never-asking exec with the prompt on stdin", () => {
    expect(built().argv).toEqual([
      "/opt/vendors/codex/bin/codex",
      "exec",
      "--json",
      "--ephemeral",
      "--skip-git-repo-check",
      "--strict-config",
      "--ignore-rules",
      "--color",
      "never",
      "--sandbox",
      "read-only",
      "-c",
      'approval_policy="never"',
      "--model",
      "gpt-6-luna",
      "-",
    ]);
  });

  it("keeps the capability out of argv: it is in the config alone", () => {
    const { argv, config } = built();
    expect(argv.join(" ")).not.toContain(CAPABILITY);
    expect(config).toContain(`env = { FCK_BROKER_TOKEN = "${CAPABILITY}" }`);
  });

  it("waits for a command as long as one takes, and keeps the capability out of the bridge's environment", () => {
    expect(built().config).toContain("\ntool_timeout_sec = 120\n");
    expect(built({ runsCommands: false }).config).toContain("\ntool_timeout_sec = 120\n");
    const { config } = built({ runsCommands: true, mcpCapabilityPath: "/home/fck/capability" });
    expect(config).toContain("\ntool_timeout_sec = 1200\n");
    expect(config).toContain('env = { FCK_BROKER_TOKEN_FILE = "/home/fck/capability" }');
    expect(config).not.toContain(CAPABILITY);
  });

  it("gives the broker's submit tools alone, required and never asked about", () => {
    const { config } = built();
    expect(config.match(/^\[mcp_servers\..*$/gm)).toEqual(["[mcp_servers.fck]"]);
    expect(config).toContain('command = "/opt/node"');
    expect(config).toContain('args = ["/opt/bridge.mts", "/run/fck/broker.sock"]');
    expect(config).toContain('enabled_tools = ["submit_done", "submit_failed"]');
    expect(config).toContain("required = true");
    expect(config).toContain('default_tools_approval_mode = "approve"');
  });

  it("gives the bridge the work tree and enables the file tools with it, or neither", () => {
    const { config } = built({ files: "/work" });
    expect(config).toContain('args = ["/opt/bridge.mts", "/run/fck/broker.sock", "/work"]');
    expect(config).toContain(
      'enabled_tools = ["submit_done", "submit_failed", "fs_read", "fs_list", "fs_search"]',
    );
    expect(built().config).not.toContain("fs_");
    expect(buildCodex({ ...INPUT, files: "work" })).toEqual({
      ok: false,
      problems: ["files must be a clean absolute path other than /"],
    });
    expect(buildCodex({ ...INPUT, files: "/" }).ok).toBe(false);
  });

  it("enables the tools that write, and tells the bridge so, only for files it may write", () => {
    const { config } = built({ files: "/work", filesWritable: true });
    expect(config).toContain(
      'args = ["/opt/bridge.mts", "/run/fck/broker.sock", "/work", "write"]',
    );
    expect(config).toContain(
      'enabled_tools = ["submit_done", "submit_failed", "fs_read", "fs_list", "fs_search", "fs_write", "fs_edit", "fs_delete"]',
    );
    expect(built({ files: "/work", filesWritable: false })).toEqual(built({ files: "/work" }));
    expect(built({ filesWritable: true })).toEqual(built());
  });

  it("turns off every shell, web, browser, app and agent tool, and no project file is read", () => {
    const { config } = built();
    const features = config.split("[features]\n")[1]!.split("\n\n")[0]!.split("\n");
    for (const name of [
      "shell_tool",
      "unified_exec",
      "view_image",
      "image_generation",
      "apps",
      "plugins",
      "remote_plugin",
      "hooks",
      "goals",
      "memories",
      "browser_use",
      "browser_use_external",
      "computer_use",
      "in_app_browser",
      "sleep_tool",
      "tool_suggest",
      "model_catalog_lookup",
      // No snapshot of the user's shell, no way round the browser tools that are off, and
      // nothing codex would fetch for a skill or a workspace.
      "shell_snapshot",
      "browser_use_full_cdp_access",
      "plugin_sharing",
      "skill_mcp_dependency_install",
      "workspace_dependencies",
    ])
      expect(features).toContain(`${name} = false`);
    // Each line turns one named feature off: --strict-config refuses a config with any other.
    for (const line of features) expect(line).toMatch(/^[a-z][a-z_]* = false$/);
    expect(config).toContain('web_search = "disabled"');
    expect(config).toContain('approval_policy = "never"');
    expect(config).toContain('sandbox_mode = "read-only"');
    expect(config).toContain("project_doc_max_bytes = 0");
    expect(config).toContain('forced_login_method = "chatgpt"');
    expect(config).toContain('cli_auth_credentials_store = "file"');
    expect(config).toContain("[agents]\nenabled = false");
    expect(config).toContain("[tools.experimental_request_user_input]\nenabled = false");
    expect(config).toContain("[skills.bundled]\nenabled = false");
  });

  it("leaves code_mode_host alone: without it codex cannot call an MCP tool (M0c fact 1)", () => {
    expect(built().config).not.toContain("code_mode");
  });

  it("passes the role's effort, and none when it has none", () => {
    expect(built().config).toContain('model_reasoning_effort = "low"');
    // Nothing in its place either: the rest of the config is the same.
    expect(built({ effort: undefined }).config).toBe(
      built().config.replace('model_reasoning_effort = "low"\n', ""),
    );
  });

  it.each([
    [{ codex: "codex" }, "codex must be a clean absolute path"],
    [{ model: "-m" }, "model must be a model name"],
    [{ model: 'x"' }, "model must be a model name"],
    [{ effort: 'low"\n[x]' }, "effort must be a lowercase word"],
    [{ effort: "Low" }, "effort must be a lowercase word"],
    [{ mcpServer: "a.b" }, "mcpServer must match ^[a-z][a-z0-9_]*$"],
    [{ mcpServer: "x-a" }, "mcpServer must match ^[a-z][a-z0-9_]*$"],
    [
      { mcpBridge: { ...INPUT.mcpBridge, socket: "a" } },
      "mcpBridge node, script and socket must be clean absolute paths",
    ],
    [{ mcpCapability: "short" }, "mcpCapability must be 43+ url-safe chars"],
    [{ mcpCapability: `"${CAPABILITY}` }, "mcpCapability must be 43+ url-safe chars"],
    [{ mcpCapability: `${CAPABILITY}"` }, "mcpCapability must be 43+ url-safe chars"],
    [{ mcpTools: [] }, "mcpTools must be distinct, non-empty tool names"],
    [{ mcpTools: ["a", "a"] }, "mcpTools must be distinct, non-empty tool names"],
    [{ mcpTools: ["a", 'b"'] }, "mcpTools must be distinct, non-empty tool names"],
  ])("refuses %j", (change, problem) => {
    expect(buildCodex({ ...INPUT, ...change })).toEqual({ ok: false, problems: [problem] });
  });
});

describe("codexEnv", () => {
  it("is the whole environment: the factory's HOME twice, no key and no token", () => {
    expect(codexEnv("/h")).toEqual({
      HOME: "/h",
      CODEX_HOME: "/h",
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
      TZ: "UTC0",
      CODEX_CA_CERTIFICATE: "/h/ca.pem",
    });
  });
});

describe("CODEX_ALLOW_HOSTS", () => {
  it("is the subscription's API and its login only", () => {
    expect(CODEX_ALLOW_HOSTS).toEqual(["chatgpt.com", "auth.openai.com"]);
  });
});

describe("isCodexVersion", () => {
  it("takes the pinned version's own line alone", () => {
    expect(isCodexVersion("codex-cli 0.179.0\n")).toBe(true);
    for (const other of [
      "",
      "codex-cli 0.179.1\n",
      "codex-cli 0.179.0-alpha.1\n",
      "x codex-cli 0.179.0\n",
      "codex-cli 0.179.0\ncodex-cli 0.180.0\n",
    ])
      expect(isCodexVersion(other)).toBe(false);
  });
});

describe("isSubscriptionLogin", () => {
  it("takes the ChatGPT login, among warnings, never an API key or another login", () => {
    expect(isSubscriptionLogin("Logged in using ChatGPT\n")).toBe(true);
    expect(isSubscriptionLogin("WARNING: x\nLogged in using ChatGPT\n")).toBe(true);
    for (const other of [
      "",
      "Not logged in\n",
      "API key configured - sk-***\n",
      "Logged in using access token\n",
      "not Logged in using ChatGPT\n",
      "Logged in using ChatGPT too\n",
    ])
      expect(isSubscriptionLogin(other)).toBe(false);
  });
});
