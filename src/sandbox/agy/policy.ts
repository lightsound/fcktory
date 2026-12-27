import { basename, dirname } from "node:path";
import { isObject, type AcpPolicy } from "../acp/firewall.ts";
import type { HomeLayout } from "../ai/home-policy.ts";
import { commandToolNames, imageOf, MAX_IMAGE } from "../../mcp/browser.ts";
import { ANSWER_SECONDS } from "../../mcp/run-command.ts";
import { fileToolsOf } from "../files/policy.ts";

/*
 * What an `agy acp` box is allowed (docs/design/m4-adapters.md §7): agy's own file tools and
 * the broker's, its hosts, and what of its HOME outlives a run. Every fact here was measured
 * on agy 1.6.2, so no other version is started.
 */

const AGY_VERSION = "1.6.2";

export const AGY_MCP_SERVER = "fck";
/** agy names an MCP tool so when its server is an eager one (talk.ts). */
export const AGY_TOOL_PREFIX = `mcp_${AGY_MCP_SERVER}_`;

/** The agent API of a Google login, and the service that renews its token. */
export const AGY_ALLOW_HOSTS: ReadonlyArray<string> = [
  "daily-cloudcode-pa.googleapis.com",
  "aicode.googleapis.com",
  "oauth2.googleapis.com",
];

const LOGIN = ".gemini/antigravity-cli/antigravity-oauth-token-unified";

/** What of the factory's HOME for agy outlives a run. */
export const AGY_HOME: HomeLayout = {
  mark: ".fcktory-agy-home",
  login: LOGIN,
  besides: [`${LOGIN}-session`],
};

/** Whether `agy --version` printed the pinned version, and nothing else. */
export const isAgyVersion = (stdout: string): boolean => stdout === `${AGY_VERSION}\n`;

/**
 * The whole environment of agy, in the box and out of it. No GEMINI_API_KEY: with one, a run
 * would be billed by use, not to the subscription.
 */
export const agyEnv = (home: string): Readonly<Record<string, string>> => ({
  HOME: home,
  PATH: "/usr/bin:/bin",
  LANG: "C.UTF-8",
  // A box cannot read the system's certificates.
  SSL_CERT_FILE: `${home}/ca.pem`,
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
  AGY_CLI_DISABLE_AUTO_UPDATE: "1",
});

interface Files {
  /** The work tree, canonical; without it the run has no files. */
  readonly files?: string | undefined;
  /** Whether it may change them. */
  readonly filesWritable?: boolean | undefined;
  /** Whether server-side web search is enabled for this run. */
  readonly webSearch?: boolean | undefined;
}

export const AGENT = "fcktory";
export const AGENT_PATH = `.gemini/config/agents/${AGENT}.md`;

/**
 * The main agent's definition: its `tools` take the shell, the web and the subagents off the
 * list. agy goes back to all its tools, without a word, when it does not find it: the
 * firewall refuses those (`agyPolicy`).
 */
export const agentFile = ({ files, filesWritable, webSearch }: Files): string => {
  const tools = [
    ...(files === undefined
      ? []
      : ["read_file", ...(filesWritable === true ? ["write_file", "edit_file"] : [])]),
    ...(webSearch === true ? ["search_web"] : []),
  ];
  return `---
name: ${AGENT}
description: Does one step of a software factory's run
mainAgent: true
subagent: false
tools: [${tools.join(", ")}]
---

You do one step of a software factory's run, alone: nobody answers questions. Do the whole task yourself with the tools you have, then submit its result with the tool the task names.
`;
};

export const MCP_PATH = ".gemini/config/mcp_config.json";

/**
 * The broker for a run with `run_command`, in agy's HOME: agy ends every call to a server of
 * `session/new` after 3 minutes, and has a longer limit only for one it reads here. `tools` is
 * by tool: with any other shape agy drops the server without a word.
 */
export const mcpFile = ({
  tools,
  ...server
}: {
  /** The names of its tools, without a prefix: each goes to the model as it is. */
  readonly tools: ReadonlyArray<string>;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}): string =>
  JSON.stringify({
    mcpServers: {
      [AGY_MCP_SERVER]: {
        ...server,
        timeoutSeconds: ANSWER_SECONDS,
        tools: Object.fromEntries(tools.map((tool) => [tool, { eager: true }])),
      },
    },
  });

/** Where agy 1.6.2 puts an image of an MCP tool's answer, for its own `read_file`: from its HOME. */
const MEDIA =
  /\/\.gemini\/antigravity-cli\/brain\/[0-9a-f-]{36}\/\.system_generated\/steps\/\d{1,9}\/media_\d{1,9}\.(?:png|jpe?g)/;
const ONE_MEDIA = new RegExp(`^${MEDIA.source}$`);
const EACH_MEDIA = new RegExp(`${MEDIA.source}(?=")`, "g");

/** The paths in a message of agy's that may be images of its own: a few at most, each once. */
export const mediaIn = (home: string, line: string): ReadonlyArray<string> =>
  [
    ...new Set(
      [...line.matchAll(EACH_MEDIA)]
        .filter(({ index }) => line.slice(0, index).endsWith(`"${home}`))
        .map(([path]) => `${home}${path}`),
    ),
  ].slice(0, 4);

/**
 * Says of a path from `mediaIn`, as the box's user: its size and its first bytes, for a plain file
 * in that very folder of the HOME. Nothing for one that a link leads to or away from.
 */
export const lookAtMedia = (home: string, path: string): ReadonlyArray<string> => [
  "/bin/sh",
  "-c",
  `cd "$1" && at=$(pwd -P) && cd "$1/$2" && [ "$(pwd -P)" = "$at/$2" ] && [ -f "$3" ] && [ ! -L "$3" ] && wc -c < "$3" && head -c 8 "$3" | od -An -tx1`,
  "sh",
  home,
  dirname(path).slice(home.length + 1),
  basename(path),
];

/** Whether what `lookAtMedia` said is of an image that a tool of ours may have shown. */
export const isMedia = (said: string): boolean => {
  const [size = "", ...bytes] = said.trim().split(/\s+/);
  return (
    /^\d+$/.test(size) &&
    Number(size) <= MAX_IMAGE &&
    imageOf(Buffer.from(bytes.join(""), "hex")) !== undefined
  );
};

/** What agy may do: its own tools in the work tree, as the workspace allows, and the broker's. */
export const agyPolicy = ({
  submits,
  files,
  filesWritable,
  webSearch,
  runsCommands,
  images,
}: Files & {
  /** Whether it has the broker's `run_command`. */
  readonly runsCommands?: boolean | undefined;
  /** For a run with the broker's `view_image` too: the images agy kept of it, once looked at. */
  readonly images?: { readonly home: string; readonly seen: ReadonlySet<string> } | undefined;
  /** The submit tools, as the broker names them. */
  readonly submits: ReadonlyArray<string>;
}): AcpPolicy => {
  const has = files !== undefined;
  const ours = (tools: ReadonlyArray<string>) => tools.map((tool) => `${AGY_TOOL_PREFIX}${tool}`);
  const fileTools = has ? fileToolsOf(filesWritable === true).map(({ name }) => name) : [];
  return {
    work: files ?? "",
    reads: has,
    writes: has && filesWritable === true,
    ownTools: ours([
      ...submits,
      ...(runsCommands === true ? commandToolNames(images !== undefined) : []),
      ...fileTools,
    ]),
    submits: ours(submits),
    ...(images === undefined
      ? {}
      : {
          shows: (path: string) =>
            images.seen.has(path) &&
            path.startsWith(images.home) &&
            ONE_MEDIA.test(path.slice(images.home.length)),
        }),
    // They stay whatever `tools` says: the first two reach our MCP server alone, and there is
    // no task to manage.
    harmless: [
      ["list_resources", "other"],
      ["read_resource", "read"],
      ["manage_task", "other"],
      ...(webSearch === true ? ([["search_web", "search"]] as const) : []),
    ],
    nameOf: (call) => call.name,
    detailOf: ({ name, args }) =>
      name === "search_web" && isObject(args) ? args.query : undefined,
  };
};
