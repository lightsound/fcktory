import { isObject } from "../acp/firewall.ts";
import { bridgeEnv } from "../claude/args.ts";
import { keepsModes } from "../acp/stream.ts";

/*
 * What we ask of `agy acp`, in order (docs/design/m4-adapters.md §7): a session with our MCP
 * server, the role's model and effort, then one prompt. Each answer is checked before the
 * next: a prompt to a session that is not as asked would spend the quota on another model,
 * or let agy change files without asking.
 */

/** The one mode in which agy asks before it changes anything. */
export const AGY_MODES: ReadonlyArray<string> = ["default"];
/** The id of our `session/prompt`; those before it are counted from 1. */
export const PROMPT_ID = 9;
const MAX_SESSION_ID = 256;

interface Ask {
  readonly model: string;
  readonly effort?: string | undefined;
  /** An empty folder: agy runs the hooks, and takes the agents, of the one it works in. */
  readonly cwd: string;
  readonly mcp: {
    readonly name: string;
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    /** The box's broker capability. */
    readonly token: string;
    /** Whether agy has it from its HOME (`mcpFile`), not from the session. */
    readonly inHome?: boolean | undefined;
  };
  readonly prompt: string;
}

/** The answer to a request of ours (acp/stream.ts, `response`). */
interface Answer {
  readonly id: number;
  readonly ok: boolean;
  readonly value: unknown;
}

interface Talk {
  readonly ask: Ask;
  /** The id of the request whose answer is awaited; none once the prompt is sent, or never will be. */
  readonly awaits: number | undefined;
  readonly sessionId: string;
}

const request = (id: number, method: string, params: object) =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params });

/** The first line to send. */
export const openTalk = (ask: Ask): { readonly talk: Talk; readonly line: string } => ({
  talk: { ask, awaits: 1, sessionId: "" },
  line: request(1, "initialize", {
    protocolVersion: 1,
    clientInfo: { name: "fcktory", version: "1" },
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  }),
});

const newSession = ({ cwd, mcp }: Ask) =>
  request(2, "session/new", {
    cwd,
    mcpServers:
      mcp.inHome === true
        ? []
        : [
            {
              name: mcp.name,
              command: mcp.command,
              args: mcp.args,
              env: Object.entries(bridgeEnv(mcp.token, undefined)).map(([name, value]) => ({
                name,
                value,
              })),
            },
          ],
    // Its tools go to the model as they are, not behind `call_mcp_tool`.
    _meta: { antigravity: { eagerMcpServers: [mcp.name] } },
  });

/** Whether an answer says, once, that an option has this value. */
const isSet = (answer: unknown, option: string, value: string): boolean => {
  const options = isObject(answer) ? answer.configOptions : undefined;
  if (!Array.isArray(options)) return false;
  const said = options.filter((one) => isObject(one) && one.id === option);
  return said.length === 1 && said[0].currentValue === value;
};

const sessionIdOf = (answer: unknown): string | undefined => {
  const id = isObject(answer) ? answer.sessionId : undefined;
  return typeof id === "string" && id !== "" && id.length <= MAX_SESSION_ID ? id : undefined;
};

interface Heard {
  readonly talk: Talk;
  /** The next line to send. */
  readonly line?: string;
  /** Why there will be no prompt, in our words. */
  readonly refused?: string;
}

/** Takes the answer to a request of ours; nothing is sent after the prompt. */
export const hear = (talk: Talk, { id, ok, value }: Answer): Heard => {
  const { ask, awaits } = talk;
  if (awaits === undefined) return { talk };
  const refuse = (why: string): Heard => ({
    talk: { ...talk, awaits: undefined },
    refused: `agy: ${why}`,
  });
  if (id !== awaits) return refuse("answered what was not asked");
  if (!ok) return refuse(`request ${id} failed`);
  const set = (next: number, sessionId: string, configId: string, option: string): Heard => ({
    talk: { ...talk, awaits: next, sessionId },
    line: request(next, "session/set_config_option", { sessionId, configId, value: option }),
  });
  const prompt = (): Heard => ({
    talk: { ...talk, awaits: undefined },
    line: request(PROMPT_ID, "session/prompt", {
      sessionId: talk.sessionId,
      prompt: [{ type: "text", text: ask.prompt }],
    }),
  });
  if (id === 1)
    return isObject(value) && value.protocolVersion === 1
      ? { talk: { ...talk, awaits: 2 }, line: newSession(ask) }
      : refuse("speaks another protocol");
  if (!keepsModes(value, AGY_MODES)) return refuse("the session is in another mode");
  if (id === 2) {
    const sessionId = sessionIdOf(value);
    return sessionId === undefined
      ? refuse("no usable session id")
      : set(3, sessionId, "model", ask.model);
  }
  if (!isSet(value, "model", ask.model)) return refuse("the model was not set");
  if (id === 3 && ask.effort !== undefined)
    return set(4, talk.sessionId, "thought_level", ask.effort);
  if (ask.effort !== undefined && !isSet(value, "thought_level", ask.effort))
    return refuse("the effort was not set");
  return prompt();
};
