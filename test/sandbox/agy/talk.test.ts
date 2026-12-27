import { describe, expect, it } from "vitest";
import { hear, openTalk, PROMPT_ID } from "../../../src/sandbox/agy/talk.ts";

const ASK = {
  model: "gemini-4-hydrogen",
  effort: "low",
  cwd: "/home/work",
  mcp: { name: "fck", command: "/opt/node", args: ["/opt/bridge.mts"], token: "t" },
  prompt: "Do it.",
};
const options = (model: string, thought: string, mode = "default") => [
  { id: "model", currentValue: model },
  { id: "thought_level", currentValue: thought },
  { id: "mode", currentValue: mode },
];
const ok = (id: number, value: unknown) => ({ id, ok: true, value });
const NEW = { sessionId: "s1", configOptions: options("gemini-4-neon", "high") };
const HONEST = [
  ok(1, { protocolVersion: 1 }),
  ok(2, NEW),
  ok(3, { configOptions: options("gemini-4-hydrogen", "high") }),
  ok(4, { configOptions: options("gemini-4-hydrogen", "low") }),
];

/** The lines sent for these answers, and how the last one was heard. */
const talk = (answers: ReadonlyArray<Parameters<typeof hear>[1]>, ask: typeof ASK = ASK) => {
  const opened = openTalk(ask);
  const lines = [opened.line];
  let state = opened.talk;
  let refused: string | undefined;
  for (const answer of answers) {
    const heard = hear(state, answer);
    state = heard.talk;
    if (heard.line !== undefined) lines.push(heard.line);
    refused = heard.refused;
  }
  return { sent: lines.map((line) => JSON.parse(line) as Record<string, unknown>), refused };
};
const prompted = ({ sent }: ReturnType<typeof talk>) =>
  sent.filter(({ method }) => method === "session/prompt").length;

describe("agy's opening", () => {
  it("opens a session with our MCP server alone, sets the model, then the effort, then prompts", () => {
    const { sent, refused } = talk(HONEST);
    expect(refused).toBeUndefined();
    expect(sent).toEqual([
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: 1,
          clientInfo: { name: "fcktory", version: "1" },
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "session/new",
        params: {
          cwd: "/home/work",
          mcpServers: [
            {
              name: "fck",
              command: "/opt/node",
              args: ["/opt/bridge.mts"],
              env: [{ name: "FCK_BROKER_TOKEN", value: "t" }],
            },
          ],
          _meta: { antigravity: { eagerMcpServers: ["fck"] } },
        },
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "session/set_config_option",
        params: { sessionId: "s1", configId: "model", value: "gemini-4-hydrogen" },
      },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "session/set_config_option",
        params: { sessionId: "s1", configId: "thought_level", value: "low" },
      },
      {
        jsonrpc: "2.0",
        id: PROMPT_ID,
        method: "session/prompt",
        params: { sessionId: "s1", prompt: [{ type: "text", text: "Do it." }] },
      },
    ]);
  });

  it("names no server that agy has from its HOME, and still wants its tools as they are", () => {
    for (const [inHome, count] of [
      [true, 0],
      [false, 1],
    ] as const) {
      const { sent } = talk(HONEST, { ...ASK, mcp: { ...ASK.mcp, inHome } } as typeof ASK);
      const params = sent[1]!.params as { mcpServers: ReadonlyArray<object>; _meta: object };
      expect(params.mcpServers).toHaveLength(count);
      expect(params._meta).toEqual({ antigravity: { eagerMcpServers: ["fck"] } });
      if (inHome) expect(JSON.stringify(sent)).not.toContain('"value":"t"');
    }
  });

  it("asks for no effort when the role names none", () => {
    const { effort: _, ...ask } = ASK;
    const { sent } = talk(HONEST.slice(0, 3), ask as typeof ASK);
    expect(sent.map(({ id }) => id)).toEqual([1, 2, 3, PROMPT_ID]);
  });

  it.each<[string, string, ReadonlyArray<Parameters<typeof hear>[1]>]>([
    ["another protocol", "speaks another protocol", [ok(1, { protocolVersion: 2 })]],
    ["no session id", "no usable session id", [HONEST[0]!, ok(2, { ...NEW, sessionId: "" })]],
    [
      "a session id too long to send back",
      "no usable session id",
      [HONEST[0]!, ok(2, { ...NEW, sessionId: "s".repeat(257) })],
    ],
    [
      "a session in another mode",
      "the session is in another mode",
      [HONEST[0]!, ok(2, { ...NEW, configOptions: options("m", "high", "accept-edits") })],
    ],
    [
      "a session that tells no mode",
      "the session is in another mode",
      [HONEST[0]!, ok(2, { sessionId: "s1" })],
    ],
    [
      "another model",
      "the model was not set",
      [...HONEST.slice(0, 2), ok(3, { configOptions: options("gemini-4-neon", "high") })],
    ],
    [
      "a model that is not told",
      "the model was not set",
      [...HONEST.slice(0, 2), ok(3, { configOptions: options("x", "x").slice(2) })],
    ],
    [
      "a model told twice",
      "the model was not set",
      [
        ...HONEST.slice(0, 2),
        ok(3, {
          configOptions: [
            ...options("gemini-4-hydrogen", "high"),
            { id: "model", currentValue: "gemini-4-neon" },
          ],
        }),
      ],
    ],
    [
      "another effort",
      "the effort was not set",
      [...HONEST.slice(0, 3), ok(4, { configOptions: options("gemini-4-hydrogen", "high") })],
    ],
    [
      "a model that went back when the effort was set",
      "the model was not set",
      [...HONEST.slice(0, 3), ok(4, { configOptions: options("gemini-4-neon", "low") })],
    ],
    [
      "a mode that changed with the model",
      "the session is in another mode",
      [
        ...HONEST.slice(0, 2),
        ok(3, { configOptions: options("gemini-4-hydrogen", "high", "plan") }),
      ],
    ],
    [
      "a model set with no list of options",
      "the model was not set",
      [...HONEST.slice(0, 2), ok(3, { modes: { currentModeId: "default" } })],
    ],
    [
      "an effort set with no list of options",
      "the model was not set",
      [...HONEST.slice(0, 3), ok(4, { modes: { currentModeId: "default" } })],
    ],
    [
      "an error",
      "request 3 failed",
      [...HONEST.slice(0, 2), { id: 3, ok: false, value: { code: -32602 } }],
    ],
    [
      "an answer to what was not asked yet",
      "answered what was not asked",
      [HONEST[0]!, HONEST[2]!],
    ],
  ])("sends no prompt on %s, nor after it, and says why", (_, why, answers) => {
    const cut = talk(answers);
    expect(cut.refused).toBe(`agy: ${why}`);
    expect(prompted(cut)).toBe(0);
    expect(prompted(talk([...answers, ...HONEST]))).toBe(0);
  });

  it("takes a session id of the longest length", () => {
    const sessionId = "s".repeat(256);
    const { sent } = talk([HONEST[0]!, ok(2, { ...NEW, sessionId }), ...HONEST.slice(2)]);
    expect(sent.at(-1)).toMatchObject({ method: "session/prompt", params: { sessionId } });
  });

  it("prompts once, whatever is answered after it", () => {
    const again = talk([...HONEST, ...HONEST, HONEST[3]!]);
    expect(prompted(again)).toBe(1);
    expect(again.refused).toBeUndefined();
  });
});
