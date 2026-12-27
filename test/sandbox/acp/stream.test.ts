import { describe, expect, it } from "vitest";
import {
  acpFailure,
  type AcpState,
  endAcp,
  LINE_CHARS,
  keepsModes,
  readAcpLine,
  startAcp,
  unreadLine,
} from "../../../src/sandbox/acp/stream.ts";
import type { BoxExit } from "../../../src/sandbox/types.ts";

const SECRET = "fck_cap_SECRETSECRETSECRET";
const RUN = {
  policy: {
    work: "/work",
    reads: true,
    writes: false,
    ownTools: ["fck/submit_done"],
    nameOf: ({ name }: Readonly<Record<string, unknown>>) => name,
  },
  promptId: 4,
  modes: ["default"],
  knownSecrets: [SECRET],
};
const read = (
  lines: ReadonlyArray<unknown>,
  from: AcpState = startAcp(),
  run: Parameters<typeof readAcpLine>[2] = RUN,
) => {
  let state = from;
  const reads = lines.map((line) => {
    const next = readAcpLine(state, typeof line === "string" ? line : JSON.stringify(line), run);
    state = next.state;
    return next;
  });
  return {
    state,
    observations: reads.flatMap(({ observations }) => observations),
    replies: reads.flatMap(({ reply }) => (reply === undefined ? [] : [JSON.parse(reply)])),
    responses: reads.flatMap(({ response }) => (response === undefined ? [] : [response])),
  };
};
const update = (sessionUpdate: string, more: object = {}) => ({
  jsonrpc: "2.0",
  method: "session/update",
  params: { sessionId: "s", update: { sessionUpdate, ...more } },
});
const result = (value: unknown, id: unknown = 4) => ({ jsonrpc: "2.0", id, result: value });
const failed = (code: unknown, message = "m") => ({ id: 4, error: { code, message } });
const exit = (change: Partial<BoxExit> = {}): BoxExit => ({
  code: 0,
  signal: null,
  reason: "exited",
  ...change,
});
const SHELL = { toolCallId: "x", kind: "execute", name: "run_command", title: "touch a" };
const OPTIONS = [
  { optionId: "allow", kind: "allow_once" },
  { optionId: "deny", kind: "reject_once" },
];
const request = (id: unknown, toolCall: object) => ({
  jsonrpc: "2.0",
  id,
  method: "session/request_permission",
  params: { sessionId: "s", toolCall, options: OPTIONS },
});

describe("readAcpLine: the run agy 1.6.1 printed (M0c)", () => {
  it("reads the file, refuses the shell, and ends without a violation", () => {
    const file = {
      toolCallId: "r",
      name: "read_file",
      kind: "read",
      locations: [{ path: "/work/note.txt" }],
    };
    const { state, observations, replies } = read([
      update("usage_update", { used: 0, size: 1048576 }),
      update("agent_thought_chunk", { content: { type: "text", text: "hm" } }),
      update("tool_call", { ...file, status: "in_progress" }),
      update("tool_call_update", { ...file, status: "completed" }),
      update("tool_call", { ...SHELL, status: "in_progress" }),
      update("tool_call_update", { ...SHELL, status: "pending" }),
      request("jetski-acp-front:2", { ...SHELL, status: "pending" }),
      update("tool_call_update", { ...SHELL, status: "in_progress" }),
      update("tool_call_update", { ...SHELL, status: "failed" }),
      result({
        stopReason: "end_turn",
        usage: { inputTokens: 17096, outputTokens: 345, totalTokens: 29704 },
      }),
    ]);
    expect(replies).toEqual([
      {
        jsonrpc: "2.0",
        id: "jetski-acp-front:2",
        result: { outcome: { outcome: "selected", optionId: "deny" } },
      },
    ]);
    expect(observations).toEqual([
      { _tag: "activity", toolKind: "read", gist80: "read_file" },
      { _tag: "activity", toolKind: "execute", gist80: "run_command" },
      { _tag: "usage", tokens: 29704, costUsd: 0 },
    ]);
    expect(state).toMatchObject({ calls: { violated: false }, turns: 1, failed: undefined });
    expect(endAcp(state).calls.violated).toBe(false);
    expect(acpFailure(exit(), state)).toBe("no_submit");
  });
});

describe("readAcpLine: what it cannot read", () => {
  const violated = (line: unknown) => read([line]).state.calls.violated;
  it("counts as a violation: it could be a tool", () => {
    for (const line of ["warning: x", '{"method":"session/upd', "[]", "[{}]", "1", "null", '"a"'])
      expect(violated(line)).toBe(true);
    expect(violated("x".repeat(LINE_CHARS + 1))).toBe(true);
    expect(unreadLine(startAcp()).calls.violated).toBe(true);
  });

  it("reads a line of the longest length, and passes blank ones over", () => {
    const line = JSON.stringify(update("agent_message_chunk"));
    expect(violated(line.padEnd(LINE_CHARS))).toBe(false);
    expect(violated(line.padEnd(LINE_CHARS + 1))).toBe(true);
    for (const blank of ["", "  ", "\r"]) expect(violated(blank)).toBe(false);
  });

  it("holds an update to the kinds it knows", () => {
    for (const known of [
      "user_message_chunk",
      "agent_message_chunk",
      "agent_thought_chunk",
      "plan",
      "available_commands_update",
      "session_info_update",
      "usage_update",
    ])
      expect(violated(update(known))).toBe(false);
    for (const odd of ["tool_call_v2", "", "toString"]) expect(violated(update(odd))).toBe(true);
    for (const params of [undefined, {}, { update: null }, { update: {} }])
      expect(violated({ method: "session/update", params })).toBe(true);
  });

  it("counts a notification it does not know, and an object that is no message (audit N7)", () => {
    for (const method of ["session/updates", "fs/changed", "", 5, null])
      expect(violated({ jsonrpc: "2.0", method, params: {} })).toBe(true);
    for (const odd of [{}, { tool_call: {} }, { id: null }, { id: null, result: {} }])
      expect(violated(odd)).toBe(true);
  });

  it("passes over a vendor's own notifications", () => {
    const own = { method: "_cognition.ai/output", params: { tool_call: 1 } };
    expect(read([own])).toMatchObject({ replies: [], responses: [], observations: [] });
    expect(violated(own)).toBe(false);
  });

  it("answers a vendor's own request: only its notifications pass", () => {
    const error = { code: -32601, message: "Method not found" };
    expect(read([{ id: 1, method: "_cognition.ai/ask", params: {} }]).replies).toEqual([
      { jsonrpc: "2.0", id: 1, error },
    ]);
  });
});

describe("readAcpLine: the session's mode", () => {
  const violated = (line: unknown) => read([line]).state.calls.violated;
  const config = (options: unknown) => update("config_option_update", { configOptions: options });
  it("may be one the run was given, and no other", () => {
    expect(violated(update("current_mode_update", { currentModeId: "default" }))).toBe(false);
    for (const currentModeId of ["accept-edits", undefined, 1])
      expect(violated(update("current_mode_update", { currentModeId }))).toBe(true);
    const mode = (currentValue: unknown, key: object) => [{ currentValue, ...key }];
    for (const key of [{ id: "mode" }, { id: "x", category: "mode" }]) {
      expect(violated(config(mode("default", key)))).toBe(false);
      expect(violated(config(mode("auto", key)))).toBe(true);
    }
    expect(violated(config(mode("gemini-helium", { id: "model", category: "model" })))).toBe(false);
    for (const odd of [undefined, {}, [null]]) expect(violated(config(odd))).toBe(true);
  });

  it("is held to every option, wherever the wrong one is", () => {
    const good = { id: "mode", currentValue: "default" };
    const wrong = { id: "x", category: "mode", currentValue: "auto" };
    expect(violated(config([good, wrong]))).toBe(true);
    expect(violated(config([wrong, good]))).toBe(true);
    expect(violated(config([good, good]))).toBe(false);
  });

  it("excuses no other update that says a mode the run was given", () => {
    const mode = { currentModeId: "default" };
    const options = { configOptions: [{ id: "mode", currentValue: "default" }] };
    for (const more of [mode, options, { ...mode, ...options }])
      expect(violated(update("tool_call_v2", more))).toBe(true);
    expect(violated(update("current_mode_update", options))).toBe(true);
    expect(violated(update("config_option_update", mode))).toBe(true);
  });
});

describe("readAcpLine: requests and responses", () => {
  it("serves nothing but permissions", () => {
    const methods = ["fs/read_text_file", "fs/write_text_file", "terminal/create", "odd"];
    const { replies, state } = read(methods.map((method, id) => ({ id, method, params: {} })));
    expect(replies).toEqual(
      methods.map((_, id) => ({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Method not found" },
      })),
    );
    expect(state.calls.violated).toBe(false);
  });

  it("cannot answer a request without a usable id, and grants nothing on it", () => {
    const file = { toolCallId: "r", kind: "read", locations: [{ path: "/work/a" }] };
    for (const id of [undefined, null, {}, [1], "i".repeat(257)]) {
      const { replies, state } = read([update("tool_call", file), request(id, file)]);
      expect(replies).toEqual([]);
      expect(state.calls.violated).toBe(true);
    }
  });

  it("answers no request with an id too long to send back", () => {
    const ask = (id: string) => read([{ id, method: "fs/read_text_file", params: {} }]);
    expect(ask("i".repeat(256))).toMatchObject({ replies: [{ id: "i".repeat(256) }] });
    const long = ask("i".repeat(257));
    expect(long).toMatchObject({ replies: [], state: { calls: { violated: true } } });
  });

  it("refuses a request with no params", () => {
    const { replies } = read([{ id: 0, method: "session/request_permission" }]);
    expect(replies).toEqual([
      { jsonrpc: "2.0", id: 0, result: { outcome: { outcome: "cancelled" } } },
    ]);
  });

  it("hands on the responses to the adapter's own requests, and ends no turn on them", () => {
    const { responses, state } = read([
      result({ sessionId: "s" }, 2),
      { id: 3, error: { code: -32602, message: "no" } },
    ]);
    expect(responses).toEqual([
      { id: 2, ok: true, value: { sessionId: "s" } },
      { id: 3, ok: false, value: { code: -32602, message: "no" } },
    ]);
    expect(state).toMatchObject({ turns: 0 });
    expect(read([result({}, "4")]).state.turns).toBe(0);
  });
});

describe("readAcpLine: a request of the adapter's own that failed (audit N1)", () => {
  const refused = (id: unknown, code: number, message = "m") => ({ id, error: { code, message } });
  const auth = refused(2, -32000, "Authentication required");
  const end = result({ stopReason: "end_turn" });
  it("says why the run ended, when no turn did: agy's session/new without a login", () => {
    const { state, observations } = read([auth]);
    expect(state).toMatchObject({ failed: "auth_required", unconfirmed: false, turns: 0 });
    expect(observations).toEqual([]);
    expect(acpFailure(exit(), state)).toBe("auth_required");
    expect(read([refused(3, -32602)])).toMatchObject({
      state: { failed: "crash", unconfirmed: true },
      observations: [{ _tag: "activity", toolKind: "other", gist80: "unconfirmed error -32602" }],
    });
  });

  it("believes the first, and the turn's end over it", () => {
    expect(read([auth, refused(3, -1)]).state).toMatchObject({
      failed: "auth_required",
      unconfirmed: false,
    });
    expect(read([refused(3, -1), auth]).state.failed).toBe("crash");
    expect(acpFailure(exit(), read([auth, end]).state)).toBe("no_submit");
    expect(read([end, auth]).state.failed).toBeUndefined();
  });

  it("takes an error for no id as our own line, not read", () => {
    const { state, observations, responses } = read([refused(null, -32700)]);
    expect(state).toMatchObject({
      failed: "crash",
      unconfirmed: false,
      calls: { violated: false },
    });
    expect(observations).toEqual([
      { _tag: "activity", toolKind: "other", gist80: "our line was not read -32700" },
    ]);
    expect(responses).toEqual([]);
  });
});

describe("startAcp", () => {
  it("claims nothing of the run", () => {
    expect(startAcp()).toMatchObject({
      calls: { violated: false },
      turns: 0,
      failed: undefined,
      unconfirmed: false,
    });
  });
});

describe("readAcpLine: the end of the turn", () => {
  const ended = (line: unknown) => {
    const { state } = read([line]);
    return [state.turns, state.failed, state.unconfirmed];
  };
  it("takes its reason", () => {
    for (const stopReason of ["end_turn", "max_tokens", "max_turn_requests"])
      expect(ended(result({ stopReason }))).toEqual([1, undefined, false]);
    expect(ended(result({ stopReason: "refusal" }))).toEqual([1, "refusal", false]);
    for (const value of [{ stopReason: "cancelled" }, { stopReason: "odd" }, {}, null, "end_turn"])
      expect(ended(result(value))).toEqual([1, "crash", false]);
  });

  it("knows a missing login, and guesses no other error: no exhausted quota is claimed", () => {
    expect(ended(failed(-32000, "Authentication required"))).toEqual([1, "auth_required", false]);
    for (const line of [
      failed(-32000, "RESOURCE_EXHAUSTED: You've reached your quota limit"),
      failed(-32603, "429 rate limit"),
      failed(-32603, "Authentication required"),
      failed("x"),
      { id: 4, error: null },
    ])
      expect(ended(line)).toEqual([1, "crash", true]);
  });

  it("says an unknown error by its code, never by its words", () => {
    expect(read([failed(-32603, "of owner@example.com")]).observations).toEqual([
      { _tag: "activity", toolKind: "other", gist80: "unconfirmed error -32603" },
    ]);
    expect(read([failed("words")]).observations).toEqual([
      { _tag: "activity", toolKind: "other", gist80: "unconfirmed error" },
    ]);
  });

  it("ends the calls with it", () => {
    const end = result({ stopReason: "end_turn" });
    expect(read([update("tool_call", SHELL), end]).state.calls.violated).toBe(true);
    expect(read([update("tool_call", SHELL)]).state.calls.violated).toBe(false);
    expect(endAcp(read([update("tool_call", SHELL)]).state).calls.violated).toBe(true);
  });

  it("counts its tokens once, however they are said", () => {
    const tokens = (usage: unknown) =>
      read([result({ stopReason: "end_turn", usage })]).observations;
    const said = (n: number) => [{ _tag: "usage", tokens: n, costUsd: 0 }];
    expect(tokens({ totalTokens: 9, inputTokens: 1, outputTokens: 1 })).toEqual(said(9));
    expect(tokens({ inputTokens: 5, outputTokens: 2 })).toEqual(said(7));
    expect(tokens({ totalTokens: 1e12 })).toEqual(said(1e9));
    for (const usage of [undefined, null, { totalTokens: -1 }, { totalTokens: "9" }, {}])
      expect(tokens(usage)).toEqual([]);
    const twice = result({ stopReason: "end_turn", usage: { totalTokens: 9 } });
    expect(read([twice, twice]).observations).toEqual(said(9));
    // The first end's are believed even so (audit Codex N1): a count, not a reason to fail.
    expect(read([failed(-1), twice]).observations).toHaveLength(1);
  });
});

describe("readAcpLine: what it says of a tool", () => {
  it("hides a secret before it cuts, and says when one was not allowed", () => {
    const name = `${"n".repeat(70)}${SECRET}`;
    const { observations } = read([
      update("tool_call", { ...SHELL, name }),
      update("tool_call_update", { toolCallId: "x", status: "completed" }),
    ]);
    expect(observations).toHaveLength(2);
    expect(JSON.stringify(observations)).not.toContain("fck_cap");
    expect(observations[1]).toMatchObject({
      toolKind: "execute",
      gist80: `not allowed: ${"n".repeat(67)}`,
    });
  });

  it("calls a kind it does not know `other`", () => {
    expect(read([update("tool_call", { ...SHELL, kind: "odd" })]).observations).toEqual([
      { _tag: "activity", toolKind: "other", gist80: "run_command" },
    ]);
  });
});

describe("acpFailure", () => {
  const after = (...lines: ReadonlyArray<unknown>) => read(lines).state;
  const auth = failed(-32000, "Authentication required");
  it("believes one end of the turn, and none of several", () => {
    expect(acpFailure(exit(), after(auth))).toBe("auth_required");
    expect(acpFailure(exit(), after(result({ stopReason: "refusal" })))).toBe("refusal");
    expect(acpFailure(exit(), after(auth, auth))).toBe("no_submit");
    expect(acpFailure(exit(), after(failed(-1)))).toBe("crash");
  });

  it("knows a box another controller took, unless the CLI said why", () => {
    const reclaimed = exit({ code: null, signal: "SIGKILL", reason: "reclaimed" });
    expect(acpFailure(reclaimed, after())).toBe("lease_lost");
    expect(acpFailure(reclaimed, after(failed(-1)))).toBe("lease_lost");
    expect(acpFailure(reclaimed, after(auth))).toBe("auth_required");
  });

  it("is a crash without the turn's end, whatever the exit code", () => {
    expect(acpFailure(exit(), after())).toBe("crash");
    expect(acpFailure(exit({ code: 1 }), after())).toBe("crash");
    expect(acpFailure(exit({ code: 1 }), after(result({ stopReason: "end_turn" })))).toBe(
      "no_submit",
    );
  });
});

describe("a turn that ended without its usage (M4-2i-2)", () => {
  const ends = (value: unknown, saysUsage: boolean | undefined) => {
    const run = saysUsage === undefined ? RUN : { ...RUN, saysUsage };
    const { state } = read([result(value)], startAcp(), run);
    return [acpFailure(exit(), state), state.unconfirmed];
  };

  it("is the CLI's failure when that CLI always tells it (agy: 429, 401, 400)", () => {
    for (const stopReason of ["end_turn", "max_tokens", "max_turn_requests"])
      for (const usage of [undefined, null, 7])
        expect(ends({ stopReason, usage }, true)).toEqual(["crash", true]);
    expect(ends({ stopReason: "end_turn", usage: {} }, true)).toEqual(["no_submit", false]);
    expect(ends({ stopReason: "refusal" }, true)).toEqual(["refusal", false]);
    expect(ends({ stopReason: "cancelled" }, true)).toEqual(["crash", false]);
  });

  it("is nothing special for any other", () => {
    for (const saysUsage of [undefined, false])
      expect(ends({ stopReason: "end_turn" }, saysUsage)).toEqual(["no_submit", false]);
  });
});

describe("the vendor stopped the account (M4-2i-2)", () => {
  const SUSPENDED =
    "Gemini has been disabled in this account for violation of Terms of Service.\n\nSubmit Appeal: https://x.example/appeal";
  const chunk = (text: unknown, type = "agent_message_chunk") =>
    update(type, { content: { type: "text", text } });
  const after = (...lines: ReadonlyArray<unknown>) => read(lines).state;

  it.each([
    `\n\u26a0 ${SUSPENDED}\n`,
    `\u26a0\ufe0f ${SUSPENDED}`,
    "\u26a0 This account is blocked due to a terms of service violation",
    "\u26a0 PERMISSION_DENIED (code 403): TOS_VIOLATION",
    "\u26a0 Verification Required",
    "\u26a0Verification Required",
    "\u26a0\ufe0f  Verification Required",
    `\u26a0 ${SUSPENDED}`.padEnd(4096, "."),
    "\u26a0 FORBIDDEN: VALIDATION_REQUIRED",
  ])("is seen in the notice %j", (text) => {
    expect(startAcp().stopped).toBe(false);
    const state = after(chunk(text), result({ stopReason: "end_turn" }));
    expect(state.stopped).toBe(true);
    expect(acpFailure(exit(), state)).toBe("auth_required");
  });

  it("is seen in an error of any request, its data included", () => {
    expect(after({ id: 2, error: { code: 7, message: SUSPENDED } }).stopped).toBe(true);
    expect(after(failed(7, SUSPENDED)).stopped).toBe(true);
    const data = { details: [{ reason: "TOS_VIOLATION" }] };
    expect(after({ id: null, error: { code: 7, message: "m", data } }).stopped).toBe(true);
  });

  it("is seen in an error that says a notice's whole words, wherever it has them (Codex B1)", () => {
    const notice = "\u26a0\ufe0f Verification Required";
    const id = 2;
    for (const error of [
      { code: 7, message: notice },
      { code: 7, message: ` ${notice}\n` },
      { code: 7, message: "m", data: notice },
      { code: 7, message: "m", data: { details: [{ text: notice }] } },
      { code: 7, message: "m", data: { TOS_VIOLATION: true } },
    ]) {
      expect(after({ id, error }).stopped, JSON.stringify(error)).toBe(true);
      expect(acpFailure(exit(), after({ id, error }))).toBe("auth_required");
    }
    for (const message of [`${notice} by the build step`, `The file says: ${notice}`, 7])
      expect(after({ id, error: { code: 7, message, data: [null, 1, {}] } }).stopped).toBe(false);
  });

  it("is looked for in an error nested deeper than a call stack", () => {
    const deep = `${"[".repeat(200_000)}"TOS_VIOLATION"${"]".repeat(200_000)}`;
    const line = `{"jsonrpc":"2.0","id":2,"error":{"code":7,"message":"m","data":${deep}}}`;
    expect(readAcpLine(startAcp(), line, RUN).state.stopped).toBe(true);
  });

  it("is never forgotten, and decides over what else was said", () => {
    const state = after(
      chunk(`\u26a0 ${SUSPENDED}`),
      chunk("fine"),
      result({ stopReason: "end_turn" }),
      result({ stopReason: "refusal" }),
    );
    expect(state.stopped).toBe(true);
    expect(acpFailure(exit(), state)).toBe("auth_required");
    expect(acpFailure(exit({ reason: "reclaimed" }), after(chunk(`\u26a0 ${SUSPENDED}`)))).toBe(
      "auth_required",
    );
  });

  it.each([
    chunk(SUSPENDED),
    chunk(`The file says: \u26a0 ${SUSPENDED}`),
    chunk("\u26a0 agent executor error: Error 429, RESOURCE_EXHAUSTED"),
    chunk("\u26a0 Verification Required by the build step"),
    chunk(`\u26a0 ${SUSPENDED}`.padEnd(4097, ".")),
    chunk(`\u26a0 ${SUSPENDED}`, "agent_thought_chunk"),
    chunk(`\u26a0 ${SUSPENDED}`, "user_message_chunk"),
    chunk(7),
    update("agent_message_chunk"),
    failed(-32603, "Internal error"),
  ])("is not seen in other words", (line) => {
    expect(after(line).stopped).toBe(false);
  });
});

describe("what agy says of a turn that broke off", () => {
  const chunk = (text: unknown, type = "agent_message_chunk") =>
    update(type, { content: { type: "text", text } });
  const gists = (text: unknown, type?: string) =>
    read([chunk(text, type)]).observations.map((seen) => ("gist80" in seen ? seen.gist80 : seen));
  // Both as agy 1.6.2 printed them, the first cut in the middle (2026-12-24).
  const SCHEMA = `\n\u26a0 agent executor error: building toolbox: tool "mcp_fck_submit_approved" advertises an invalid parameter schema: "schema://schema.json#" is not valid against metaschema: jsonschema validation failed with 'https://json-schema.org/draft/2020-12/schema#'\n- at '': 'allOf' failed\n  - at '/properties/path/pattern': '^(?!/)' is not valid regex: error parsing regexp: invalid or unsupported Perl syntax: \`(?!\`\n`;
  const REFUSED =
    "\n\u26a0 agent executor error: generating and executing: Error 400, Message: The specified schema produces a constraint that has too many states for serving., Status: INVALID_ARGUMENT, Details: []\n";

  it("is kept as an activity, its beginning and its end: the cause is said last, or first", () => {
    expect(read([chunk(SCHEMA)]).observations).toEqual([
      {
        _tag: "activity",
        toolKind: "other",
        gist80:
          'error: building toolbox: tool "mcp_fck_sub\u2026lid or unsupported Perl syntax: `(?!`',
      },
    ]);
    expect(gists(REFUSED)).toEqual([
      "error: generating and executing: Error 400\u2026Status: INVALID_ARGUMENT, Details: []",
    ]);
    for (const text of [SCHEMA, REFUSED])
      for (const gist of gists(text)) expect(gist).toHaveProperty("length", 80);
  });

  it("is kept whole when it fits, on one line", () => {
    const said = (text: string) => gists(`\u26a0\ufe0f agent executor error: ${text}`);
    expect(said("a\n  b")).toEqual(["error: a b"]);
    expect(said("x".repeat(73))).toEqual([`error: ${"x".repeat(73)}`]);
    expect(said(`${"x".repeat(37)}${"y".repeat(37)}`)).toEqual([
      `error: ${"x".repeat(35)}\u2026${"y".repeat(37)}`,
    ]);
  });

  it("is known however wide the space after its sign is", () => {
    for (const space of ["", " ", "  ", "\n"])
      expect(gists(`\u26a0${space}agent executor error: x`)).toEqual(["error: x"]);
  });

  it("shows no secret, nor the part of one that a cut would leave", () => {
    for (const text of [
      `${"n".repeat(25)}${SECRET}${"n".repeat(80)}`,
      `${"n".repeat(80)}${SECRET}${"n".repeat(25)}`,
      `${"n".repeat(5000)} ${SECRET}`,
    ]) {
      const [gist] = gists(`\u26a0 agent executor error: ${text}`);
      expect(gist).toMatch(/^error: n/);
      expect(gist).not.toMatch(/fck|SECRET/);
    }
  });

  it.each([
    ["words around it", `The log says: ${REFUSED}`, undefined],
    ["another notice", "\u26a0 something else: agent executor error: x", undefined],
    ["no sign", REFUSED.replace("\u26a0 ", ""), undefined],
    ["a thought", REFUSED, "agent_thought_chunk"],
    ["our own words", REFUSED, "user_message_chunk"],
    ["no text", 7, undefined],
  ])("is not seen in %s", (_, text, type) => {
    expect(gists(text, type)).toEqual([]);
  });

  it("changes nothing of how the run ends, the model's own words or not", () => {
    const run = { ...RUN, saysUsage: true };
    const usage = { totalTokens: 3 };
    for (const text of [
      SCHEMA,
      REFUSED,
      "\u26a0 agent executor error: Error 429, RESOURCE_EXHAUSTED",
    ])
      for (const end of [
        result({ stopReason: "end_turn", usage }),
        result({ stopReason: "end_turn" }),
        result({ stopReason: "refusal" }),
        failed(-32603),
      ]) {
        const without = read([end], startAcp(), run).state;
        const { state } = read([chunk(text), end], startAcp(), run);
        expect(state).toEqual(without);
        expect(acpFailure(exit(), state)).toBe(acpFailure(exit(), without));
      }
  });

  it("is a stop all the same when it says that the account was", () => {
    const { state, observations } = read([
      chunk("\u26a0 agent executor error: Error 403: TOS_VIOLATION"),
    ]);
    expect(state.stopped).toBe(true);
    expect(observations).toEqual([]);
  });
});

describe("keepsModes: what the session answers with (M4-2i-2)", () => {
  const mode = (currentValue: unknown) => ({ id: "mode", category: "mode", currentValue });
  const model = { id: "model", category: "model", currentValue: "m" };
  const of = (value: unknown) => keepsModes(value, ["default"]);

  it("holds when every mode it tells is one we want, and it tells one", () => {
    expect(
      of({ modes: { currentModeId: "default" }, configOptions: [model, mode("default")] }),
    ).toBe(true);
    expect(of({ modes: { currentModeId: "default" } })).toBe(true);
    expect(of({ modes: { currentModeId: "default" }, configOptions: [model] })).toBe(true);
    expect(of({ configOptions: [model, mode("default")] })).toBe(true);
  });

  it.each([
    { modes: { currentModeId: "accept-edits" }, configOptions: [mode("default")] },
    { modes: { currentModeId: "default" }, configOptions: [mode("accept-edits")] },
    { modes: {}, configOptions: [mode("default")] },
    { modes: "default", configOptions: [mode("default")] },
    { configOptions: [mode("default"), mode("plan")] },
    { modes: { currentModeId: "default" }, configOptions: [null] },
    { modes: { currentModeId: "default" }, configOptions: "mode" },
    { configOptions: [model] },
    { configOptions: [] },
    {},
    null,
    undefined,
    "default",
  ])("does not for %j", (value) => {
    expect(of(value)).toBe(false);
  });
});
