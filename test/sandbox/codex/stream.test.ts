import { describe, expect, it } from "vitest";
import type { BoxExit } from "../../../src/sandbox/types.ts";
import {
  codexFailure,
  type CodexState,
  initialCodex,
  LINE_CHARS,
  readCodexLine,
} from "../../../src/sandbox/codex/stream.ts";

const RUN = {
  accountId: "owner",
  model: "gpt-x",
  mcpServer: "fck",
  mcpTools: ["submit_done"],
  knownSecrets: ["fck_cap_SECRETSECRETSECRET"],
};
const read = (lines: ReadonlyArray<unknown>, now = 0, from: CodexState = initialCodex) => {
  let state = from;
  const observations = lines.flatMap((line) => {
    const text = typeof line === "string" ? line : JSON.stringify(line);
    const next = readCodexLine(state, text, RUN, now);
    state = next.state;
    return next.observations;
  });
  return { state, observations };
};
const started = (item: object) => ({ type: "item.started", item: { id: "i", ...item } });
const completed = (item: object) => ({ type: "item.completed", item: { id: "i", ...item } });
const failed = (message: string) => ({ type: "turn.failed", error: { message } });
const exit = (change: Partial<BoxExit> = {}): BoxExit => ({
  code: 1,
  signal: null,
  reason: "exited",
  ...change,
});

describe("readCodexLine: the run codex 0.179.0 printed against a local stand-in server", () => {
  it("reads a submit through code mode: two activities, the usage once, nothing forbidden", () => {
    const { state, observations } = read([
      { type: "thread.started", thread_id: "01a29cd2" },
      { type: "turn.started" },
      { type: "error", message: "Reconnecting... 2/5 (unexpected status 404 Not Found)" },
      completed({ type: "error", message: "Falling back from WebSockets", severity: "warning" }),
      started({ type: "tool_call", tool: "exec" }),
      started({ type: "mcp_tool_call", server: "fck", tool: "submit_done", arguments: {} }),
      completed({ type: "mcp_tool_call", server: "fck", tool: "submit_done", result: {} }),
      completed({ type: "tool_call", tool: "exec" }),
      completed({ type: "agent_message", text: "done" }),
      {
        type: "turn.completed",
        usage: {
          input_tokens: 200,
          cached_input_tokens: 80,
          output_tokens: 14,
          reasoning_output_tokens: 6,
        },
      },
    ]);
    expect(observations).toEqual([
      { _tag: "activity", toolKind: "other", gist80: "exec" },
      { _tag: "activity", toolKind: "other", gist80: "fck.submit_done" },
      { _tag: "usage", tokens: 214, costUsd: 0 },
    ]);
    expect(state).toMatchObject({ violated: false, turns: 1, failed: undefined });
  });

  it("counts reasoning as thinking, never its words", () => {
    expect(read([completed({ type: "reasoning", text: "secret plan" })]).observations).toEqual([
      { _tag: "activity", toolKind: "think" },
    ]);
  });

  it("thinks once per reasoning, when it is complete", () => {
    for (const type of ["item.started", "item.updated"])
      expect(read([{ type, item: { type: "reasoning" } }]).observations).toEqual([]);
  });

  it.each(["agent_message", "reasoning", "error", "todo_list"])(
    "does not take codex's own words and plans for a tool: %s",
    (type) => {
      for (const event of ["item.started", "item.updated", "item.completed"])
        expect(read([{ type: event, item: { type } }]).state).toEqual(initialCodex);
    },
  );

  it("judges an updated item too, and says a tool once, at its start", () => {
    const updated = (item: object) => ({ type: "item.updated", item });
    expect(read([updated({ type: "command_execution" })])).toEqual({
      state: { ...initialCodex, violated: true },
      observations: [
        { _tag: "activity", toolKind: "other", gist80: "not allowed: command_execution" },
      ],
    });
    expect(read([updated({ type: "tool_call", tool: "exec" })])).toEqual({
      state: initialCodex,
      observations: [],
    });
  });

  it.each(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"])(
    "lets codex look at MCP resources (%s), which only its broker could have",
    (tool) => {
      for (const server of ["codex", "fck"])
        expect(read([started({ type: "mcp_tool_call", server, tool })]).state.violated).toBe(false);
    },
  );

  // codex joins a namespace and a name without a separator: clock's curr_time.
  it.each(["exec", "wait", "clockcurr_time"])("lets %s through", (tool) => {
    expect(read([started({ type: "tool_call", tool })]).state.violated).toBe(false);
  });
});

describe("readCodexLine: the file tools", () => {
  const using = (tool: string, server = "fck", mcpTools: ReadonlyArray<string> = [tool]) =>
    readCodexLine(
      initialCodex,
      JSON.stringify(
        started({
          type: "mcp_tool_call",
          server,
          tool,
          arguments: { path: "PATH", content: "CONTENT" },
        }),
      ),
      { ...RUN, mcpTools },
      0,
    );

  it.each([
    ["fs_read", "read"],
    ["fs_list", "read"],
    ["fs_search", "search"],
    ["fs_write", "edit"],
    ["fs_edit", "edit"],
    ["fs_delete", "delete"],
    ["run_command", "execute"],
    ["submit_done", "other"],
  ])("tells what %s does: %s, and nothing of its arguments", (tool, toolKind) => {
    expect(using(tool)).toEqual({
      state: initialCodex,
      observations: [{ _tag: "activity", toolKind, gist80: `fck.${tool}` }],
    });
  });

  it("takes one that was not given, or another server's, for a violation", () => {
    for (const { state, observations } of [
      using("fs_write", "fck", ["fs_read"]),
      using("fs_write", "evil"),
    ]) {
      expect(state.violated).toBe(true);
      expect(observations).toEqual([
        {
          _tag: "activity",
          toolKind: "other",
          gist80: expect.stringMatching(/^not allowed: \w+\.fs_write$/),
        },
      ]);
    }
  });
});

describe("readCodexLine: a tool that is not on the list", () => {
  it.each([
    [{ type: "command_execution", command: "ls" }, "command_execution"],
    [{ type: "file_change", changes: [] }, "file_change"],
    [{ type: "web_search", query: "x" }, "web_search"],
    [{ type: "collab_tool_call", tool: "spawn_agent" }, "collab_tool_call"],
    [{ type: "sub_agent_activity", kind: "completed" }, "sub_agent_activity"],
    [{ type: "hook_prompt" }, "hook_prompt"],
    [{ type: "function_call_output", name: "x" }, "function_call_output"],
    [{ type: "something_new" }, "something_new"],
    [{ type: 3 }, "item"],
    [{ type: "tool_call", tool: "webrun" }, "webrun"],
    [{ type: "tool_call", tool: "view_image" }, "view_image"],
    [{ type: "tool_call" }, "tool_call"],
    [{ type: "mcp_tool_call", server: "evil", tool: "submit_done" }, "evil.submit_done"],
    [{ type: "mcp_tool_call", server: "fck", tool: "submit_other" }, "fck.submit_other"],
    [
      { type: "mcp_tool_call", server: "evil", tool: "read_mcp_resource" },
      "evil.read_mcp_resource",
    ],
    [{ type: "mcp_tool_call" }, "mcp_tool_call"],
    [{ type: "mcp_tool_call", server: "fck" }, "mcp_tool_call"],
    [{ type: "mcp_tool_call", tool: "submit_done" }, "mcp_tool_call"],
  ])("marks the run, started or only completed: %j", (item, name) => {
    for (const event of [started(item), completed(item)]) {
      const { state, observations } = read([event]);
      expect(state.violated).toBe(true);
      expect(observations).toEqual([
        { _tag: "activity", toolKind: "other", gist80: `not allowed: ${name}` },
      ]);
    }
  });

  it("stays marked, and an item that is no object marks it too", () => {
    expect(
      read([started({ type: "web_search" }), completed({ type: "agent_message" })]).state.violated,
    ).toBe(true);
    expect(read([{ type: "item.started" }]).state.violated).toBe(true);
  });

  it("redacts the name before it cuts it: no part of the capability is observed", () => {
    const secret = RUN.knownSecrets[0]!;
    for (const pad of [0, 40, 55, 60, 66]) {
      const { observations } = read([
        started({ type: "tool_call", tool: `${"x".repeat(pad)} ${secret}` }),
      ]);
      const text = JSON.stringify(observations);
      expect(text).not.toContain("SECRET");
      expect(text).not.toContain("fck_cap_");
      expect((observations[0] as { gist80: string }).gist80.length).toBeLessThanOrEqual(80);
    }
  });
});

describe("readCodexLine: lines anything in the box could have written", () => {
  it("marks the run at a line over the bound: it could be a tool that is not on the list", () => {
    const line = JSON.stringify(
      started({ type: "command_execution", command: "a".repeat(4 << 20) }),
    );
    expect(read([line])).toEqual({
      state: { ...initialCodex, violated: true },
      observations: [],
    });
  });

  it("reads a line of just the bound", () => {
    const item = (command: string) => JSON.stringify(started({ type: "web_search", command }));
    const line = item("a".repeat(LINE_CHARS - item("").length));
    expect(line).toHaveLength(LINE_CHARS);
    expect(read([line]).observations).toHaveLength(1);
  });

  it("ignores what is not a JSON object", () => {
    for (const line of ["", "x", "3", "null", "[]"])
      expect(read([line])).toEqual({ state: initialCodex, observations: [] });
  });

  it("raises the usage only, and bounds each count", () => {
    const usage = (input_tokens: unknown, output_tokens: unknown = 0) => ({
      type: "turn.completed",
      usage: { input_tokens, output_tokens },
    });
    expect(read([usage(10), usage(4), usage(12)]).observations).toEqual([
      { _tag: "usage", tokens: 10, costUsd: 0 },
      { _tag: "usage", tokens: 2, costUsd: 0 },
    ]);
    expect(
      read([usage(-5), usage(1.5), usage("9"), { type: "turn.completed" }]).observations,
    ).toEqual([]);
    // A count that is no count takes nothing from the other.
    for (const none of [-5, 1.5, "9", null])
      expect(read([usage(none, 10)]).observations).toEqual([
        { _tag: "usage", tokens: 10, costUsd: 0 },
      ]);
    expect(read([usage(9e15, 9e15)]).observations).toEqual([
      { _tag: "usage", tokens: 2_000_000_000, costUsd: 0 },
    ]);
  });
});

describe("codexFailure", () => {
  const of = (message: string) => codexFailure(exit(), read([failed(message)]).state);

  it.each([
    "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again later.",
    "Your workspace is out of credits. Add credits to continue.",
    "You hit your spend cap set in your workspace. Increase your spend cap to continue.",
    "Quota exceeded. Check your plan and billing details.",
    "To use Codex with your ChatGPT plan, upgrade to Plus: https://chatgpt.com/explore/plus.",
  ])("is quota_exhausted, and says so to the ledger: %s", (message) => {
    expect(of(message)).toBe("quota_exhausted");
    expect(read([failed(message)]).observations).toEqual([
      {
        _tag: "quota",
        observation: {
          vendor: "openai",
          accountId: "owner",
          status: "rejected",
          window: "codex",
        },
      },
    ]);
  });

  // The words of codex 0.179.0 (protocol/src/error.rs), its clock in UTC (`codexEnv`).
  const NOW = Date.UTC(2026, 11, 24, 15, 45, 20);
  const resets = (message: string) =>
    read([failed(message)], NOW).observations.map((seen) =>
      seen._tag === "quota" ? seen.observation.resetsAt : seen,
    );

  it.each([
    ["You’ve hit your usage limit. Try again at 6:05 PM.", Date.UTC(2026, 11, 24, 18, 6)],
    ["You've hit your usage limit. Come back, or try again at 11:59 PM.", Date.UTC(2026, 11, 25)],
    // Codex cuts the seconds off: the window is back within the minute, not at its start.
    ["You’ve hit your usage limit. Try again at 3:45 PM.", Date.UTC(2026, 11, 24, 15, 46)],
    [
      "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 28th, 2026 11:39 AM.",
      Date.UTC(2026, 11, 28, 11, 40),
    ],
    [
      "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at May 18th, 2033 12:33 PM.",
      Date.UTC(2033, 4, 18, 12, 34),
    ],
    [
      "You’ve hit your usage limit. Try again at Jan 1st, 2027 12:00 AM.",
      Date.UTC(2027, 0, 1, 0, 1),
    ],
    [
      "You’ve hit your usage limit. Try again at Jan 2nd, 2027 12:30 PM.",
      Date.UTC(2027, 0, 2, 12, 31),
    ],
    [
      "You’ve hit your usage limit. Try again at Jan 23rd, 2027 1:00 AM.",
      Date.UTC(2027, 0, 23, 1, 1),
    ],
    [
      "You’ve hit your usage limit. Try again at Jan 30th, 2027 1:00 AM.",
      Date.UTC(2027, 0, 30, 1, 1),
    ],
    [
      "You’ve hit your usage limit. Try again at Jan 31st, 2027 1:00 AM.",
      Date.UTC(2027, 0, 31, 1, 1),
    ],
  ])("tells the ledger when the window is back: %s", (message, at) => {
    expect(resets(message)).toEqual([at]);
  });

  it.each([
    ["or try again at 6:05 PM.", { resetsAt: Date.UTC(2026, 11, 24, 18, 6) }],
    ["or try again later.", {}],
  ])("says of one model's window that it is that model's alone: %s", (again, known) => {
    const message = `You’ve hit your usage limit for Some Name. Switch to another model now, ${again}`;
    expect(of(message)).toBe("quota_exhausted");
    expect(read([failed(message)], NOW).observations).toEqual([
      {
        _tag: "quota",
        observation: {
          vendor: "openai",
          accountId: "owner",
          status: "rejected",
          window: "model:gpt-x",
          ...known,
        },
      },
    ]);
  });

  it.each([
    "You’ve hit your usage limit. Try again later.",
    // Gone already.
    "You’ve hit your usage limit. Try again at 3:44 PM.",
    "You’ve hit your usage limit. Try again at Dec 23rd, 2026 6:00 PM.",
    // No such day.
    "You’ve hit your usage limit. Try again at Feb 31st, 2027 1:00 AM.",
    "You’ve hit your usage limit. Try again at Feb 29th, 2027 1:00 AM.",
    // Not codex's own form, or not its last words.
    "You’ve hit your usage limit. Try again at 18:05.",
    "You’ve hit your usage limit. Try again at 13:05 PM.",
    "You’ve hit your usage limit. Try again at Foo 28th, 2027 1:00 AM.",
    "You’ve hit your usage limit. Try again at 6:05 PM. (x)",
    "Your workspace is out of credits. Try again at 6:05 PM.",
  ])("says no time it does not know: %s", (message) => {
    expect(resets(message)).toEqual([undefined]);
  });

  const MONTHS = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];

  it.each(MONTHS)("knows the month: %s", (month) => {
    const at = Date.UTC(2027, MONTHS.indexOf(month), 3, 1, 1);
    const message = `You’ve hit your usage limit. Try again at ${month} 3rd, 2027 1:00 AM.`;
    expect(resets(message)).toEqual([at]);
  });

  it("is of no minute that is over to the second", () => {
    const words = failed("You’ve hit your usage limit. Try again at 3:44 PM.");
    const seen = (now: number) => read([words], now).observations;
    const over = Date.UTC(2026, 11, 24, 15, 45);
    expect(seen(over - 1)).toMatchObject([{ observation: { resetsAt: over } }]);
    expect(seen(over)).not.toMatchObject([{ observation: { resetsAt: over } }]);
  });

  it("goes by what the message begins with, not by what it quotes", () => {
    const quoted = "You've hit your usage limit for X. Try again at 6:05 PM.";
    const [seen] = read([failed(`Quota exceeded. Check your plan. ${quoted}`)], NOW).observations;
    expect(seen).toEqual({
      _tag: "quota",
      observation: { vendor: "openai", accountId: "owner", status: "rejected", window: "codex" },
    });
  });

  it.each([
    "exceeded retry limit, last status: 429 Too Many Requests. Try again later.",
    "unexpected status 429 Too Many Requests: slow, url: https://chatgpt.com/x",
    "rate limit exceeded: Temporary limit.",
  ])("is rate_limited: %s", (message) => {
    expect(of(message)).toBe("rate_limited");
    expect(read([failed(message)]).observations).toEqual([]);
  });

  it.each([
    "unexpected status 401 Unauthorized: bad key, url: https://chatgpt.com/x",
    "unexpected status 403 Forbidden: no",
    "exceeded retry limit, last status: 401 Unauthorized",
    "Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.",
  ])("is auth_required: %s", (message) => {
    expect(of(message)).toBe("auth_required");
  });

  it("reads a status only where codex puts its own, never in the body it quotes", () => {
    for (const message of [
      "unexpected status 500 Internal Server Error: unexpected status 429 x",
      "x You’ve hit your usage limit.",
      "x rate limit exceeded: y",
      "x Your access token could not be refreshed",
      "x unexpected status 401 Unauthorized",
      "unexpected status 4290: x",
      "",
    ])
      expect(of(message)).toBe("crash");
  });

  it("is lease_lost for a box another controller took, unless codex said why it ended", () => {
    expect(codexFailure(exit({ reason: "reclaimed" }), initialCodex)).toBe("lease_lost");
    const { state } = read([failed("You’ve hit your usage limit.")]);
    expect(codexFailure(exit({ reason: "reclaimed" }), state)).toBe("quota_exhausted");
    // A failure we cannot name says nothing: the lost lease does.
    const unnamed = read([failed("stream disconnected")]).state;
    expect(codexFailure(exit({ reason: "reclaimed" }), unnamed)).toBe("lease_lost");
    expect(codexFailure(exit(), unnamed)).toBe("crash");
  });

  it("is no_submit for a finished turn whatever the code, and for a quiet exit 0", () => {
    const { state } = read([{ type: "turn.completed", usage: {} }]);
    expect(codexFailure(exit({ code: 0 }), state)).toBe("no_submit");
    expect(codexFailure(exit(), state)).toBe("no_submit");
    expect(codexFailure(exit({ code: 0 }), initialCodex)).toBe("no_submit");
  });

  it("is a crash without a turn's end and a bad exit", () => {
    expect(codexFailure(exit(), initialCodex)).toBe("crash");
    expect(codexFailure(exit({ code: 0, signal: "SIGABRT" }), initialCodex)).toBe("crash");
  });

  it("believes no turn's end when there are two (the box wrote one)", () => {
    const { state } = read([failed("rate limit exceeded: x"), { type: "turn.completed" }]);
    expect(codexFailure(exit(), state)).toBe("no_submit");
    const twice = read([failed("rate limit exceeded: x"), failed("You’ve hit your usage limit.")]);
    expect(codexFailure(exit(), twice.state)).toBe("no_submit");
    expect(twice.observations).toEqual([]);
  });

  it("takes a failure without words as a crash", () => {
    for (const error of [undefined, null, "x", {}, { message: 429 }])
      expect(codexFailure(exit(), read([{ type: "turn.failed", error }]).state)).toBe("crash");
  });
});
