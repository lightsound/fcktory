import type { AiRun } from "../ai/adapter.ts";
import { bridgeEnv } from "../claude/args.ts";
import type { HomeLayout } from "../ai/home-policy.ts";
import { fileToolsOf } from "../files/policy.ts";
import { isCleanAbsolute } from "../spec.ts";
import { ANSWER_SECONDS } from "../../mcp/run-command.ts";
import { mcpToolsProblem } from "../../mcp/tool-name.ts";

/*
 * What a `codex exec` box is allowed (docs/design/m4-adapters.md "codex"): its argv, its
 * config.toml, its hosts, and how the control plane reads the answers of codex itself.
 * Every fact here was measured on codex 0.179.0, so no other version is started.
 */

const CODEX_VERSION = "0.179.0";

/** The subscription's API, and the login service that renews its token. */
export const CODEX_ALLOW_HOSTS: ReadonlyArray<string> = ["chatgpt.com", "auth.openai.com"];

interface CodexInput {
  /** The codex binary as the box sees it. */
  readonly codex: string;
  readonly model: string;
  readonly effort?: string | undefined;
  readonly mcpServer: string;
  readonly mcpBridge: AiRun["mcpBridge"];
  /** The box's broker capability; it goes in the config (0600), never in argv. */
  readonly mcpCapability: string;
  /** A file that holds it, for a bridge whose environment is not to (`bridgeEnv`). */
  readonly mcpCapabilityPath?: string | undefined;
  readonly mcpTools: ReadonlyArray<string>;
  /** The work tree the bridge's file tools read; without it there are none. */
  readonly files?: string | undefined;
  /** Whether they change it too. */
  readonly filesWritable?: boolean | undefined;
  /** Whether the broker's tools run commands, which take as long as they do. */
  readonly runsCommands?: boolean | undefined;
  /** Whether server-side web search is enabled for this run. */
  readonly webSearch?: boolean | undefined;
}

/** The names of the file tools a run has: codex has no shell to read or write with. */
export const codexFileTools = ({
  files,
  filesWritable,
}: Pick<CodexInput, "files" | "filesWritable">): ReadonlyArray<string> =>
  files === undefined ? [] : fileToolsOf(filesWritable === true).map(({ name }) => name);

type Built =
  | { readonly ok: true; readonly argv: ReadonlyArray<string>; readonly config: string }
  | { readonly ok: false; readonly problems: ReadonlyArray<string> };

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]*$/;
const EFFORT = /^[a-z]+$/;
const NAME = /^[a-z][a-z0-9_]*$/;
const CAPABILITY = /^[A-Za-z0-9_-]{43,}$/;

/**
 * codex's features that give the model a tool, or run or load something of their own.
 * `code_mode` and its host stay as they are: without them it cannot call an MCP tool.
 */
const FEATURES_OFF = [
  "shell_tool",
  "unified_exec",
  "shell_snapshot",
  "view_image",
  "image_generation",
  "apps",
  "plugins",
  "remote_plugin",
  "plugin_sharing",
  "hooks",
  "goals",
  "memories",
  "model_catalog_lookup",
  "browser_use",
  "browser_use_external",
  "browser_use_full_cdp_access",
  "computer_use",
  "in_app_browser",
  "tool_suggest",
  "skill_mcp_dependency_install",
  "sleep_tool",
  "workspace_dependencies",
];

/** A TOML basic string: JSON's escapes are TOML's too. */
const text = (value: string) => JSON.stringify(value);
const list = (values: ReadonlyArray<string>) => `[${values.map(text).join(", ")}]`;

/** The argv of one `codex exec` run (prompt on stdin) and the config.toml it reads. */
export const buildCodex = (input: CodexInput): Built => {
  const { node, script, socket } = input.mcpBridge;
  const { effort, files, mcpTools } = input;
  const bridged = files === undefined ? [] : [files, ...(input.filesWritable ? ["write"] : [])];
  const problems: Array<string> = [];
  if (!isCleanAbsolute(input.codex)) problems.push("codex must be a clean absolute path");
  if (!MODEL.test(input.model)) problems.push("model must be a model name");
  if (effort !== undefined && !EFFORT.test(effort))
    problems.push("effort must be a lowercase word");
  if (!NAME.test(input.mcpServer)) problems.push("mcpServer must match ^[a-z][a-z0-9_]*$");
  if (![node, script, socket].every(isCleanAbsolute))
    problems.push("mcpBridge node, script and socket must be clean absolute paths");
  if (files !== undefined && (!isCleanAbsolute(files) || files === "/"))
    problems.push("files must be a clean absolute path other than /");
  if (!CAPABILITY.test(input.mcpCapability))
    problems.push("mcpCapability must be 43+ url-safe chars");
  const badTools = mcpToolsProblem(mcpTools);
  if (badTools !== undefined) problems.push(badTools);
  if (problems.length > 0) return { ok: false, problems };
  const env = Object.entries(bridgeEnv(input.mcpCapability, input.mcpCapabilityPath))
    .map(([name, value]) => `${name} = ${text(value)}`)
    .join(", ");
  const config = `approval_policy = "never"
sandbox_mode = "read-only"
web_search = ${input.webSearch === true ? '"live"' : '"disabled"'}
project_doc_max_bytes = 0
check_for_update_on_startup = false
cli_auth_credentials_store = "file"
forced_login_method = "chatgpt"
${effort === undefined ? "" : `model_reasoning_effort = ${text(effort)}\n`}
[history]
persistence = "none"

[analytics]
enabled = false

[feedback]
enabled = false

[agents]
enabled = false

[skills]
include_instructions = false

[skills.bundled]
enabled = false

[tools.update_plan]
enabled = false

[tools.experimental_request_user_input]
enabled = false

[features]
${FEATURES_OFF.map((name) => `${name} = false`).join("\n")}

[mcp_servers.${input.mcpServer}]
command = ${text(node)}
args = ${list([script, socket, ...bridged])}
env = { ${env} }
enabled_tools = ${list([...mcpTools, ...codexFileTools(input)])}
required = true
default_tools_approval_mode = "approve"
startup_timeout_sec = 30
tool_timeout_sec = ${input.runsCommands === true ? ANSWER_SECONDS : 120}
`;
  return {
    ok: true,
    config,
    argv: [
      input.codex,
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
      input.model,
      "-",
    ],
  };
};

/** The whole environment of codex, in the box and out of it: no key and no token. */
export const codexEnv = (home: string): Readonly<Record<string, string>> => ({
  HOME: home,
  CODEX_HOME: home,
  PATH: "/usr/bin:/bin",
  LANG: "C.UTF-8",
  // The clock codex tells a reset by, without its zone (`resetOf`, stream.ts). It reads no file.
  TZ: "UTC0",
  // A box cannot read the system's certificates.
  CODEX_CA_CERTIFICATE: `${home}/ca.pem`,
});

/** Whether `codex --version` printed the pinned version, and nothing else. */
export const isCodexVersion = (stdout: string): boolean =>
  stdout === `codex-cli ${CODEX_VERSION}\n`;

/** Whether `codex login status` named the subscription (an API key answers exit 0 too). */
export const isSubscriptionLogin = (stderr: string): boolean =>
  stderr.split("\n").includes("Logged in using ChatGPT");

/** What of the factory's CODEX_HOME outlives a run. */
export const CODEX_HOME: HomeLayout = { mark: ".fcktory-codex-home", login: "auth.json" };
