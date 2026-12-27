import { describe, expect, it } from "vitest";
import {
  initialStream,
  readStreamLine,
  toolKindOf,
  type StreamState,
} from "../../../src/sandbox/claude/stream.ts";

const ACCOUNT = "owner";

/** Feeds lines in order; every observation and the last state. */
const feed = (lines: ReadonlyArray<unknown>, state: StreamState = initialStream) =>
  lines.reduce(
    (acc: { state: StreamState; seen: Array<unknown> }, line) => {
      const text = typeof line === "string" ? line : JSON.stringify(line);
      const next = readStreamLine(acc.state, text, ACCOUNT);
      return { state: next.state, seen: [...acc.seen, ...next.observations] };
    },
    { state, seen: [] },
  );

const assistant = (id: string, content: ReadonlyArray<unknown>, usage?: unknown) => ({
  type: "assistant",
  message: { id, role: "assistant", content, ...(usage === undefined ? {} : { usage }) },
});

/** The rate_limit_event of the 2026-12-20 canary (claude 2.1.353), verbatim but for ids. */
const RATE_LIMIT = {
  type: "rate_limit_event",
  rate_limit_info: {
    status: "allowed",
    resetsAt: 1798228800,
    rateLimitType: "seven_day",
    overageStatus: "rejected",
    overageDisabledReason: "org_level_disabled_until",
    isUsingOverage: false,
    unifiedWindows: { seven_day: { utilization: 0.55, resetsAt: 1798228800, status: "allowed" } },
    usageScopes: { others: { x: { utilization: 0.16, resets_at: 1798228800, at_limit: false } } },
    fastWeeklyPace: { utilization: 0.55, resetsAt: 1798228800 },
  },
  uuid: "u",
  session_id: "s",
};

/** The result line of the same canary, trimmed to what the reader uses and a few neighbours. */
const RESULT = {
  type: "result",
  subtype: "success",
  is_error: false,
  api_error_status: null,
  num_turns: 3,
  total_cost_usd: 0.00254959,
  usage: {
    input_tokens: 6,
    cache_creation_input_tokens: 9714,
    cache_read_input_tokens: 17919,
    output_tokens: 854,
    output_tokens_details: { thinking_tokens: 427 },
  },
  terminal_reason: "completed",
};

describe("readStreamLine: usage", () => {
  it("counts a message's tokens once, however many lines repeat its usage, and only what grew", () => {
    const usage = {
      input_tokens: 5,
      cache_creation_input_tokens: 10,
      cache_read_input_tokens: 20,
      output_tokens: 1,
    };
    const { seen, state } = feed([
      assistant("m1", [{ type: "thinking", thinking: "…" }], usage),
      assistant("m1", [{ type: "text", text: "hi" }], usage),
      assistant("m1", [{ type: "text", text: "more" }], { ...usage, output_tokens: 4 }),
      assistant("m2", [{ type: "text", text: "x" }], { input_tokens: 1, output_tokens: 2 }),
    ]);
    expect(seen.filter((o) => (o as { _tag: string })._tag === "usage")).toEqual([
      { _tag: "usage", tokens: 36, costUsd: 0 },
      { _tag: "usage", tokens: 3, costUsd: 0 },
      { _tag: "usage", tokens: 3, costUsd: 0 },
    ]);
    expect(state.tokens).toBe(42);
  });

  it("takes the result's cost once, with the tokens it reports beyond those already observed", () => {
    const { seen, state } = feed([
      assistant("m1", [], { input_tokens: 6, cache_read_input_tokens: 17919, output_tokens: 400 }),
      RESULT,
      RESULT,
    ]);
    expect(seen.filter((o) => (o as { _tag: string })._tag === "usage")).toEqual([
      { _tag: "usage", tokens: 18325, costUsd: 0 },
      { _tag: "usage", tokens: 6 + 9714 + 17919 + 854 - 18325, costUsd: 0.00254959 },
    ]);
    expect(state.tokens).toBe(6 + 9714 + 17919 + 854);
    expect(state.costUsd).toBe(0.00254959);
    expect(state.final).toEqual({ subtype: "success", isError: false, apiErrorStatus: null });
  });

  it("observes no usage when nothing grew, and ignores counts that are not non-negative integers", () => {
    const { seen } = feed([
      assistant("m1", [], { input_tokens: -5, output_tokens: 1.5, cache_read_input_tokens: "9" }),
      { ...RESULT, usage: {}, total_cost_usd: -1 },
    ]);
    expect(seen).toEqual([]);
  });

  it("keeps a result's cost within reason", () => {
    const { state } = feed([{ ...RESULT, total_cost_usd: Number.POSITIVE_INFINITY }]);
    expect(state.costUsd).toBe(0);
  });
});

describe("readStreamLine: activity", () => {
  it("reports each tool call as its kind, with a short, safe gist", () => {
    const { seen } = feed([
      assistant("m1", [
        { type: "thinking", thinking: "…" },
        { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/work/src/a.ts" } },
        {
          type: "tool_use",
          id: "t2",
          name: "Bash",
          input: {
            command: "npm test -- --token sk-ant-oat01-AAAAAAAAAAAAAAAAAAAAAAAA",
            description: "Run the tests",
          },
        },
        { type: "tool_use", id: "t3", name: "Bash", input: { command: "cat /proc/1/environ" } },
        { type: "tool_use", id: "t4", name: "mcp__fck__submit_done", input: { answer: "secret" } },
        {
          type: "tool_use",
          id: "t5",
          name: "Edit",
          input: { file_path: `/work/${"d/".repeat(60)}x.ts` },
        },
      ]),
    ]);
    expect(seen).toEqual([
      { _tag: "activity", toolKind: "think" },
      { _tag: "activity", toolKind: "read", gist80: "/work/src/a.ts" },
      { _tag: "activity", toolKind: "execute", gist80: "Run the tests" },
      { _tag: "activity", toolKind: "execute", gist80: "cat" },
      { _tag: "activity", toolKind: "other", gist80: "mcp__fck__submit_done" },
      { _tag: "activity", toolKind: "edit", gist80: `/work/${"d/".repeat(60)}x.ts`.slice(-80) },
    ]);
  });

  it("never carries a token-like string, a control character or more than 80 characters", () => {
    const { seen } = feed([
      assistant("m1", [
        {
          type: "tool_use",
          id: "t1",
          name: "Bash",
          input: {
            command: "x",
            description: "use sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV now\n\u001b[31m",
          },
        },
      ]),
    ]);
    expect(seen).toEqual([{ _tag: "activity", toolKind: "execute", gist80: "use sk-ant-… now" }]);
  });

  it.each([
    ["Read", "read"],
    ["NotebookRead", "read"],
    ["Edit", "edit"],
    ["MultiEdit", "edit"],
    ["Write", "edit"],
    ["NotebookEdit", "edit"],
    ["Bash", "execute"],
    ["BashOutput", "execute"],
    ["KillShell", "execute"],
    ["Grep", "search"],
    ["Glob", "search"],
    ["LS", "search"],
    ["WebFetch", "fetch"],
    ["WebSearch", "fetch"],
    ["TodoWrite", "think"],
    ["ExitPlanMode", "switch_mode"],
    ["Task", "other"],
    ["mcp__fck__submit_x", "other"],
    ["toString", "other"],
  ])("names %s a %s", (name, kind) => {
    expect(toolKindOf(name)).toBe(kind);
  });
});

describe("readStreamLine: quota", () => {
  it("turns each window of a rate_limit_event into one observation, resetsAt in ms", () => {
    const { seen, state } = feed([RATE_LIMIT]);
    expect(seen).toEqual([
      {
        _tag: "quota",
        observation: {
          vendor: "anthropic",
          accountId: ACCOUNT,
          status: "allowed",
          utilization: 0.55,
          resetsAt: 1798228800_000,
          window: "seven_day",
        },
      },
    ]);
    expect(state.quotaRejected).toBe(false);
  });

  it("falls back to the event's own window, and remembers a rejected one", () => {
    const { seen, state } = feed([
      {
        type: "rate_limit_event",
        rate_limit_info: { status: "rejected", resetsAt: 1798228800, rateLimitType: "five_hour" },
      },
    ]);
    expect(seen).toEqual([
      {
        _tag: "quota",
        observation: {
          vendor: "anthropic",
          accountId: ACCOUNT,
          status: "rejected",
          resetsAt: 1798228800_000,
          window: "five_hour",
        },
      },
    ]);
    expect(state.quotaRejected).toBe(true);
  });

  it("drops what it cannot trust instead of failing: unknown status, odd numbers, no window", () => {
    const { seen } = feed([
      {
        type: "rate_limit_event",
        rate_limit_info: {
          unifiedWindows: {
            a: { status: "maybe", utilization: 0.1 },
            b: { status: "allowed_warning", utilization: 7, resetsAt: -3 },
            c: { status: "allowed", utilization: Number.NaN, resetsAt: "soon" },
            "": { status: "allowed" },
          },
        },
      },
      { type: "rate_limit_event", rate_limit_info: { status: "allowed" } },
      { type: "rate_limit_event" },
    ]);
    expect(seen).toEqual([
      {
        _tag: "quota",
        observation: {
          vendor: "anthropic",
          accountId: ACCOUNT,
          status: "allowed_warning",
          utilization: 1,
          window: "b",
        },
      },
      {
        _tag: "quota",
        observation: { vendor: "anthropic", accountId: ACCOUNT, status: "allowed", window: "c" },
      },
    ]);
  });
});

describe("readStreamLine: anything else", () => {
  it.each([
    ["not JSON", "BRIDGE {…"],
    ["a JSON non-object", "[1,2]"],
    ["null", "null"],
    ["an unknown type", JSON.stringify({ type: "system", subtype: "init", tools: [] })],
    ["an assistant line without a message", JSON.stringify({ type: "assistant" })],
    ["a message with odd content", JSON.stringify(assistant("m", "text" as never))],
    [
      "a tool call without a name",
      JSON.stringify(assistant("m", [{ type: "tool_use", input: {} }])),
    ],
  ])("ignores %s", (_, line) => {
    expect(readStreamLine(initialStream, line, ACCOUNT)).toEqual({
      state: initialStream,
      observations: [],
    });
  });
});

/** Feeds raw lines exactly as written, so Infinity and NaN reach the reader (audit 3a-3 B4). */
const feedRaw = (lines: ReadonlyArray<string>) => feed(lines);

describe("audit 3a-3 B1: a gist never carries a token, however it is split", () => {
  it.each([
    [
      "a NUL inside the prefix",
      "use sk-\u0000ant-oat01-SECRET12345678901234567890",
      "use sk-ant-…",
    ],
    [
      "an escape after the prefix",
      "use sk-ant-\u001boat01-SECRET12345678901234567890",
      "use sk-ant-…",
    ],
    ["a zero-width space", "use sk-\u200bant-oat01-SECRET12345678901234567890", "use sk-ant-…"],
    ["a soft hyphen", "use sk-ant\u00ad-oat01-SECRET12345678901234567890", "use sk-ant-…"],
    ["a whole token, by its name", `use sk-ant-api03-${"aB3x".repeat(10)} now`, "use sk-ant-… now"],
    ["a GitHub token", `push with ghp_${"A".repeat(36)} now`, "push with … now"],
    ["an AWS key", "key AKIAABCDEFGHIJKLMNOP here", "key … here"],
  ])("hides %s", (_, description, gist80) => {
    const { seen } = feed([
      assistant("m1", [
        { type: "tool_use", id: "t", name: "Bash", input: { command: "x", description } },
      ]),
    ]);
    expect(seen).toEqual([{ _tag: "activity", toolKind: "execute", gist80 }]);
  });

  it("hides a token in a path too", () => {
    const { seen } = feed([
      assistant("m1", [
        {
          type: "tool_use",
          id: "t",
          name: "Read",
          input: { file_path: "/work/sk-ant-\u001boat01-SECRET12345678901234567890" },
        },
      ]),
    ]);
    expect(seen).toEqual([{ _tag: "activity", toolKind: "read", gist80: "/work/sk-ant-…" }]);
  });
});

describe("audit 3a-3 B2: bounded work for whatever the box prints", () => {
  it("reads thousands of lines of distinct messages in linear time", () => {
    const lines = Array.from({ length: 5000 }, (_, i) =>
      JSON.stringify({ type: "assistant", message: { id: `m${i}`, usage: { input_tokens: 1 } } }),
    );
    const started = performance.now();
    const { state } = feedRaw(lines);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(state.tokens).toBe(5000);
  });

  it("takes at most 32 activities from one line and 16 windows from one event", () => {
    const many = feed([
      assistant(
        "m1",
        Array.from({ length: 10_000 }, () => ({ type: "thinking" })),
      ),
    ]);
    expect(many.seen).toHaveLength(32);
    const windows = Object.fromEntries(
      Array.from({ length: 100 }, (_, i) => [`w${i}`, { status: "allowed" }]),
    );
    const quota = feed([
      { type: "rate_limit_event", rate_limit_info: { unifiedWindows: windows } },
    ]);
    expect(quota.seen).toHaveLength(16);
  });

  it("drops a window whose name is long or odd, and ignores a line over 1 MiB", () => {
    const { seen } = feed([
      {
        type: "rate_limit_event",
        rate_limit_info: { status: "allowed", rateLimitType: "w".repeat(65) },
      },
      { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "a b" } },
      {
        type: "rate_limit_event",
        rate_limit_info: { status: "allowed", rateLimitType: "seven_day:opus.1-x" },
      },
    ]);
    expect(seen.map((o) => (o as { observation: { window: string } }).observation.window)).toEqual([
      "seven_day:opus.1-x",
    ]);
    const huge = JSON.stringify(
      assistant("m", [{ type: "text", text: "x".repeat(1 << 20) }], { input_tokens: 5 }),
    );
    expect(readStreamLine(initialStream, huge, ACCOUNT)).toEqual({
      state: initialStream,
      observations: [],
    });
  });
});

describe("audit 3a-3 B3: a result line the box forged hides no cost and decides nothing", () => {
  it("keeps the largest cost and every token, whichever result line came first", () => {
    const { state } = feed([
      {
        type: "result",
        subtype: "success",
        is_error: false,
        api_error_status: null,
        total_cost_usd: 0,
        usage: {},
      },
      {
        type: "result",
        subtype: "error",
        is_error: true,
        api_error_status: 401,
        total_cost_usd: 2.5,
        usage: { input_tokens: 50_000, output_tokens: 5000 },
      },
    ]);
    expect(state.costUsd).toBe(2.5);
    expect(state.tokens).toBe(55_000);
    expect(state.results).toBe(2);
  });

  it("counts a repeated result once", () => {
    const { state, seen } = feed([RESULT, RESULT]);
    expect(state.costUsd).toBe(0.00254959);
    expect(seen).toHaveLength(1);
  });
});

describe("audit 3a-3 B4: numbers JSON cannot stringify, read from raw lines", () => {
  it.each([
    ['{"type":"result","total_cost_usd":1e309}', 0],
    ['{"type":"result","total_cost_usd":1000000}', 0],
    ['{"type":"result","total_cost_usd":999999.5}', 999999.5],
    ['{"type":"result","total_cost_usd":-0.5}', 0],
  ])("reads the cost of %s as %d", (line, cost) => {
    expect(feedRaw([line]).state.costUsd).toBe(cost);
  });

  it.each([
    ["1e309", undefined],
    ["-1e309", undefined],
    ["-0.5", 0],
    ["1.5", 1],
  ])("reads a utilization of %s as %s", (raw, utilization) => {
    const line = `{"type":"rate_limit_event","rate_limit_info":{"unifiedWindows":{"w":{"status":"allowed","utilization":${raw}}}}}`;
    const { seen } = feedRaw([line]);
    expect((seen[0] as { observation: { utilization?: number } }).observation.utilization).toBe(
      utilization,
    );
  });
});

describe("audit 3a-3 N3: counts within reason, and messages without an id", () => {
  it("caps each count, so the total stays a safe integer", () => {
    const max = Number.MAX_SAFE_INTEGER;
    const { state } = feed([
      assistant("m1", [], {
        input_tokens: max,
        output_tokens: max,
        cache_creation_input_tokens: max,
        cache_read_input_tokens: max,
      }),
    ]);
    expect(Number.isSafeInteger(state.tokens)).toBe(true);
  });

  it("does not merge two messages that have no id", () => {
    const { state } = feed([
      assistant(undefined as never, [], { input_tokens: 5 }),
      assistant(undefined as never, [], { input_tokens: 7 }),
    ]);
    expect(state.tokens).toBe(12);
  });
});

describe("readStreamLine edges (core mutation gaps)", () => {
  const bash = (input: unknown) =>
    feed([assistant("m1", [{ type: "tool_use", id: "t", name: "Bash", input }])]).seen;

  it("counts the valid counts of a usage block and skips a negative one", () => {
    expect(feed([assistant("m1", [], { input_tokens: -5, output_tokens: 10 })]).state.tokens).toBe(
      10,
    );
  });

  it("removes every control character and hides every token of a gist, then trims it", () => {
    expect(bash({ description: "  a\u0000b\u0001c sk-ant-x1 and sk-ant-x2  " })).toEqual([
      { _tag: "activity", toolKind: "execute", gist80: "abc sk-ant-… and sk-ant-…" },
    ]);
    expect(bash({ description: `push ghp_${"A".repeat(36)} ghp_${"B".repeat(36)}` })).toEqual([
      { _tag: "activity", toolKind: "execute", gist80: "push … …" },
    ]);
  });

  it("keeps the start of a long description, command word or tool name", () => {
    const long = `${"a".repeat(80)}${"z".repeat(20)}`;
    expect(bash({ description: long })).toEqual([
      { _tag: "activity", toolKind: "execute", gist80: "a".repeat(80) },
    ]);
    expect(bash({ command: `  ${long} --flag` })).toEqual([
      { _tag: "activity", toolKind: "execute", gist80: "a".repeat(80) },
    ]);
    const { seen } = feed([
      assistant("m1", [{ type: "tool_use", id: "t", name: long, input: {} }]),
    ]);
    expect(seen).toEqual([{ _tag: "activity", toolKind: "other", gist80: "a".repeat(80) }]);
  });

  it("leaves the gist out when nothing is left of it, or there is nothing to say", () => {
    expect(bash({ description: "\u0000\u200b" })).toStrictEqual([
      { _tag: "activity", toolKind: "execute" },
    ]);
    expect(bash({})).toStrictEqual([{ _tag: "activity", toolKind: "execute" }]);
  });

  it("reports only tool calls and thinking, whatever name another block has", () => {
    expect(feed([assistant("m1", [{ type: "text", name: "Read", input: {} }])]).seen).toEqual([]);
  });

  it("counts only assistant messages", () => {
    expect(feed([{ type: "user", message: { id: "u", usage: { input_tokens: 9 } } }]).seen).toEqual(
      [],
    );
  });

  it("merges the lines of one message by its id up to 128 characters, and never an empty or longer id", () => {
    const at = (id: string) =>
      feed([assistant(id, [], { input_tokens: 5 }), assistant(id, [], { input_tokens: 5 })]).state
        .tokens;
    expect(at("i".repeat(128))).toBe(5);
    expect(at("i".repeat(129))).toBe(10);
    expect(at("")).toBe(10);
  });

  it("remembers a message's latest count, and the latest 64 messages only", () => {
    const grow = feed([
      assistant("m1", [], { input_tokens: 10 }),
      assistant("m1", [], { input_tokens: 20 }),
      assistant("m1", [], { input_tokens: 30 }),
    ]);
    expect(grow.state.tokens).toBe(30);
    const lines = [
      ...Array.from({ length: 65 }, (_, i) => assistant(`m${i}`, [], { input_tokens: 1 })),
      assistant("m0", [], { input_tokens: 1 }),
      assistant("m64", [], { input_tokens: 1 }),
    ];
    expect(feed(lines).state.tokens).toBe(66);
  });

  it("reads a line of exactly 1 MiB", () => {
    const prefix = '{"type":"assistant","message":{"id":"m","usage":{"input_tokens":3},"pad":"';
    const line = `${prefix}${"x".repeat((1 << 20) - prefix.length - 3)}"}}`;
    expect(line.length).toBe(1 << 20);
    expect(readStreamLine(initialStream, line, ACCOUNT).state.tokens).toBe(3);
  });

  it("drops a reset time of 0 or from 1e11 seconds on, and keeps one just under", () => {
    const at = (resetsAt: number) =>
      (
        feed([
          {
            type: "rate_limit_event",
            rate_limit_info: { unifiedWindows: { w: { status: "allowed", resetsAt } } },
          },
        ]).seen[0] as {
          observation: unknown;
        }
      ).observation;
    expect(at(0)).toStrictEqual({
      vendor: "anthropic",
      accountId: ACCOUNT,
      status: "allowed",
      window: "w",
    });
    expect(at(1e11)).toStrictEqual({
      vendor: "anthropic",
      accountId: ACCOUNT,
      status: "allowed",
      window: "w",
    });
    expect(at(1e11 - 1)).toStrictEqual({
      vendor: "anthropic",
      accountId: ACCOUNT,
      status: "allowed",
      resetsAt: (1e11 - 1) * 1000,
      window: "w",
    });
  });

  it("marks the quota rejected when any one window is", () => {
    const { state } = feed([
      {
        type: "rate_limit_event",
        rate_limit_info: {
          unifiedWindows: { a: { status: "allowed" }, b: { status: "rejected" } },
        },
      },
    ]);
    expect(state.quotaRejected).toBe(true);
  });

  it("keeps a result's subtype, error flag and status as written", () => {
    expect(feed([{ type: "result", is_error: true }]).state.final).toEqual({
      subtype: "",
      isError: true,
      apiErrorStatus: null,
    });
  });

  it("reports a result's usage when only its tokens or only its cost grew", () => {
    expect(feed([{ type: "result", usage: { input_tokens: 4 } }]).seen).toEqual([
      { _tag: "usage", tokens: 4, costUsd: 0 },
    ]);
    expect(feed([{ type: "result", total_cost_usd: 0.5 }]).seen).toEqual([
      { _tag: "usage", tokens: 0, costUsd: 0.5 },
    ]);
  });
});

describe("a gist's token right after a hidden character (M4-2b audit Opus B1)", () => {
  it.each(["\t", "\u200b", "\u0000", "\u{E0020}"])("goes, split or whole, after %j", (hidden) => {
    const token = `at-${"aB3x".repeat(10)}`;
    const splits = ["\u200b", "\u{E0020}"].map(
      (by) => `${token.slice(0, 9)}${by}${token.slice(9)}`,
    );
    for (const written of [token, ...splits]) {
      const { seen } = feed([
        assistant("m", [
          {
            type: "tool_use",
            name: "Bash",
            input: { description: `login${hidden}${written} now` },
          },
        ]),
      ]);
      expect(seen).toEqual([{ _tag: "activity", toolKind: "execute", gist80: "login… now" }]);
    }
  });
});
