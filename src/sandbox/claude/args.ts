import { createHash } from "node:crypto";
import { isCleanAbsolute } from "../spec.ts";
import { mcpToolsProblem } from "../../mcp/tool-name.ts";

/**
 * The name of an execution's box, work tree and HOME (docs/design/m2-sandbox.md §11-1):
 * an exec id (`<runId>:x<n>:<nodeId>`) is no box id or path segment, its hash is. It
 * depends on the id alone, so a restarted process finds the same work tree.
 */
export const execKey = (execId: string): string =>
  `x${createHash("sha256").update(execId).digest("hex").slice(0, 24)}`;

/**
 * Hosts an AI Box running `claude -p` may CONNECT to. Only the API host until
 * the M0b canary shows the subscription login needs another one.
 */
export const CLAUDE_ALLOW_HOSTS: ReadonlyArray<string> = ["api.anthropic.com"];

/** The descriptor claude reads its login from beside a box that runs commands (`claudeEnv`). */
const LOGIN_FD = 3;

/** `argv` with the file at `path` open as LOGIN_FD, and gone from the disk before it starts. */
export const withLoginFile = (
  path: string,
  argv: ReadonlyArray<string>,
): readonly [string, ...Array<string>] => [
  "/bin/sh",
  "-c",
  `exec ${LOGIN_FD}<"$1" && rm -- "$1" && shift && exec "$@"`,
  "sh",
  path,
  ...argv,
];

/**
 * How the MCP bridge is given its capability: in its environment, or, where another box could
 * read that (a Mac shows a process's to all of its user's; no profile keeps it from them), as
 * the path of a file in the box's HOME.
 */
export const bridgeEnv = (
  capability: string,
  path: string | undefined,
): Readonly<Record<string, string>> =>
  path === undefined ? { FCK_BROKER_TOKEN: capability } : { FCK_BROKER_TOKEN_FILE: path };

/** What `--effort` takes (claude 2.1.357). */
export const CLAUDE_EFFORTS: ReadonlyArray<string> = ["low", "medium", "high", "xhigh", "max"];

interface ClaudeInput {
  /** The unmodified `claude` binary as the box sees it. */
  readonly claude: string;
  readonly model: string;
  /** One of CLAUDE_EFFORTS; claude's own, unless said. */
  readonly effort?: string | undefined;
  readonly sessionId: string;
  /** Built-in tools; the OS sandbox, not the tool list, is the boundary. */
  readonly tools: ReadonlyArray<string>;
  readonly mcpServer: string;
  /**
   * The in-box MCP bridge, as the box sees it (driver.boxTools and the
   * spec's broker.box): a stdio server that posts to the broker's socket.
   */
  readonly mcpBridge: { readonly node: string; readonly script: string; readonly socket: string };
  /** The box's broker capability; it goes in the config file, never in argv. */
  readonly mcpCapability: string;
  /** A file that holds it, for a bridge whose environment is not to (`bridgeEnv`). */
  readonly mcpCapabilityPath?: string | undefined;
  /**
   * Where the box reads the MCP config the caller writes (`mcpConfig`, 0600 in
   * the box's own HOME): argv names only the path, so the capability stays out
   * of argv, `ps` and the unit's description (3a-7; claude 2.1.353 reads a path).
   */
  readonly mcpConfigPath: string;
  readonly mcpTools: ReadonlyArray<string>;
  /** `--max-turns`: a turn bound with room for tool discovery (the canary needed 3 for one call). */
  readonly maxTurns: number;
}

type Built =
  | {
      readonly ok: true;
      readonly argv: ReadonlyArray<string>;
      /** The MCP config to write at `mcpConfigPath` before the run. */
      readonly mcpConfig: string;
    }
  | { readonly ok: false; readonly problems: ReadonlyArray<string> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]*$/;
const TOOL = /^[A-Z][A-Za-z]*$/;
const SERVER = /^[a-z][a-z0-9_]*$/;
const CAPABILITY = /^[A-Za-z0-9_-]{43,}$/;

const distinctMatching = (values: ReadonlyArray<string>, pattern: RegExp) =>
  new Set(values).size === values.length && values.every((value) => pattern.test(value));

const MAX_TURNS = 100;

/**
 * The argv of one `claude -p` run (docs/design/m2-sandbox.md §5): stream-json
 * out, prompt on stdin, only the broker MCP server, no project or local
 * settings from the worktree, and never `--bare` (it skips the subscription login).
 */
export const buildClaudeArgs = (input: ClaudeInput): Built => {
  const problems: Array<string> = [];
  if (!isCleanAbsolute(input.claude)) problems.push("claude must be a clean absolute path");
  if (!MODEL.test(input.model)) problems.push("model must be a model name");
  if (input.effort !== undefined && !CLAUDE_EFFORTS.includes(input.effort))
    problems.push(`effort must be one of ${CLAUDE_EFFORTS.join(", ")}`);
  if (!UUID.test(input.sessionId)) problems.push("sessionId must be a lowercase UUID");
  if (!distinctMatching(input.tools, TOOL)) problems.push("tools must be distinct tool names");
  if (!SERVER.test(input.mcpServer)) problems.push("mcpServer must match ^[a-z][a-z0-9_]*$");
  const { node, script, socket } = input.mcpBridge;
  if (![node, script, socket].every(isCleanAbsolute)) {
    problems.push("mcpBridge node, script and socket must be clean absolute paths");
  }
  if (!Number.isInteger(input.maxTurns) || input.maxTurns < 1 || input.maxTurns > MAX_TURNS) {
    problems.push(`maxTurns must be an integer from 1 to ${MAX_TURNS}`);
  }
  if (!isCleanAbsolute(input.mcpConfigPath)) {
    problems.push("mcpConfigPath must be a clean absolute path");
  }
  if (!CAPABILITY.test(input.mcpCapability))
    problems.push("mcpCapability must be 43+ url-safe chars");
  const badTools = mcpToolsProblem(input.mcpTools);
  if (badTools !== undefined) problems.push(badTools);
  if (problems.length > 0) return { ok: false, problems };
  const mcpConfig = {
    mcpServers: {
      [input.mcpServer]: {
        type: "stdio",
        command: node,
        args: [script, socket],
        env: bridgeEnv(input.mcpCapability, input.mcpCapabilityPath),
      },
    },
  };
  const allowed = [
    ...input.tools,
    ...input.mcpTools.map((tool) => `mcp__${input.mcpServer}__${tool}`),
  ];
  return {
    ok: true,
    mcpConfig: JSON.stringify(mcpConfig),
    argv: [
      input.claude,
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--input-format",
      "text",
      "--model",
      input.model,
      ...(input.effort === undefined ? [] : ["--effort", input.effort]),
      "--session-id",
      input.sessionId,
      "--tools",
      input.tools.join(","),
      "--allowedTools",
      allowed.join(","),
      "--permission-mode",
      "dontAsk",
      "--max-turns",
      String(input.maxTurns),
      "--mcp-config",
      input.mcpConfigPath,
      "--strict-mcp-config",
      "--setting-sources",
      "user",
      "--disable-slash-commands",
    ],
  };
};

/**
 * The whole environment of a `claude -p` box. The login is the `claude setup-token`
 * token as `CLAUDE_CODE_OAUTH_TOKEN` (never a file the box sees). claude 2.1.353
 * already leaves it out of the processes it starts; CLAUDE_CODE_SUBPROCESS_ENV_SCRUB
 * is not set, because it makes claude run Bash only in its own sandbox, which cannot
 * start inside a box (measured 2026-12-20). Any process of the box can still read it
 * from claude's /proc/<pid>/environ: the egress allowlist and the secret scan contain it.
 *
 * Beside a box that runs commands (`run_command`) the token is on a descriptor instead: on a
 * Mac any process of this user reads another's environment, whatever its Seatbelt profile says.
 * CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR is in no list Anthropic publishes (it works in claude
 * 2.1.358): a new version is tried with the canary's FCK_CANARY_LOGIN=fd before it is used.
 */
export const claudeEnv = (
  home: string,
  login: { readonly token: string } | "descriptor",
): Readonly<Record<string, string>> => ({
  HOME: home,
  // It makes a folder for itself there as it starts; its own word is /tmp, which a Mac box has not.
  CLAUDE_CODE_TMPDIR: `${home}/tmp`,
  PATH: "/usr/bin:/bin",
  LANG: "C.UTF-8",
  ...(login === "descriptor"
    ? { CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: String(LOGIN_FD) }
    : { CLAUDE_CODE_OAUTH_TOKEN: login.token }),
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_AUTOUPDATER: "1",
  DISABLE_TELEMETRY: "1",
  DISABLE_ERROR_REPORTING: "1",
});
