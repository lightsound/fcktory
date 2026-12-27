/*
 * The tool an AI runs a shell command by (docs/design/do-command.md, stage 6 ②). The control
 * plane runs it, in a box that is not the AI's: with the work tree and the checks' tools, and
 * with no login, no broker and no network.
 */

export const RUN_COMMAND = "run_command";

/** Every CLI's own limit on a tool's answer must be longer: a call it gave up on would go on. */
const MOST_SECONDS = 600;
/** What a CLI is told to wait for an answer: the longest command, the installation before it too. */
export const ANSWER_SECONDS = 1200;
const SECONDS = 120;
const MAX_COMMAND_CHARS = 32 << 10;

export const RUN_COMMAND_TOOL = {
  name: RUN_COMMAND,
  description: `Runs one shell command line (/bin/sh -c) at the top of the work tree and gives back its exit code and its output, the end of it where it is long. Every call is a new shell, but all calls of this step share one sandbox, without network, login or git repository. What a call leaves in the background lives until the step ends. Where the factory could install the repository's packages they are in node_modules, as this step began: a change to package.json does not change them. It is stopped after timeoutSeconds (default ${SECONDS}, at most ${MOST_SECONDS}).`,
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string" },
      timeoutSeconds: { type: "integer", minimum: 1, maximum: MOST_SECONDS },
    },
    required: ["command"],
    additionalProperties: false,
  },
} as const;

export interface AskedCommand {
  readonly command: string;
  readonly timeoutSeconds: number;
}

/** What a call asks for, or why it asks for nothing that can be run. */
export const askedCommand = (args: unknown): AskedCommand | { readonly problem: string } => {
  if (typeof args !== "object" || args === null) return { problem: "the arguments are no object" };
  const { command, timeoutSeconds = SECONDS, ...rest } = args as Readonly<Record<string, unknown>>;
  const [unknown] = Object.keys(rest);
  if (unknown !== undefined) return { problem: "only command and timeoutSeconds are known" };
  if (typeof command !== "string" || command.trim() === "" || command.includes("\0"))
    return { problem: "command must be a shell command line" };
  if (command.length > MAX_COMMAND_CHARS)
    return { problem: `command must have at most ${MAX_COMMAND_CHARS} characters` };
  if (
    typeof timeoutSeconds !== "number" ||
    !Number.isInteger(timeoutSeconds) ||
    timeoutSeconds < 1 ||
    timeoutSeconds > MOST_SECONDS
  )
    return { problem: `timeoutSeconds must be an integer from 1 to ${MOST_SECONDS}` };
  return { command, timeoutSeconds };
};
