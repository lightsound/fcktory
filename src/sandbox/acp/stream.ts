import type { ToolKind } from "../../schema/types.ts";
import type { AdapterFailure } from "../claude/outcome.ts";
import { searchGist } from "../ai/search-gist.ts";
import { redactStrings } from "../claude/secret-scan.ts";
import type { BoxExit } from "../types.ts";
import {
  type AcpCalls,
  type AcpPolicy,
  answerPermission,
  endCalls,
  isObject,
  type Json,
  seeCall,
  startCalls,
} from "./firewall.ts";

/*
 * Reads what an agent prints that speaks ACP v1 (docs/design/m4-adapters.md §6), one JSON-RPC
 * message a line, and says what to answer. The box's stdout is untrusted: anything in the box
 * can write a line. What cannot be read could be a tool, so it is a violation.
 */

/**
 * A longer line is not read. agy says a tool's arguments twice on one line (`args` and
 * `rawInput`): twice codex's bound, for the largest submission the broker takes.
 */
export const LINE_CHARS = 8 << 20;
/** The longest id of a request that is sent back. */
const MAX_ID = 256;
/** The most one usage count is believed. */
const MAX_COUNT = 1_000_000_000;

type AcpObservation =
  | { readonly _tag: "activity"; readonly toolKind: ToolKind; readonly gist80: string }
  | { readonly _tag: "usage"; readonly tokens: number; readonly costUsd: number };

/** What the reader keeps between lines. */
export interface AcpState {
  readonly calls: AcpCalls;
  /** Ends of our turn seen. We ask for one; with more, the box wrote some: no reason is believed. */
  readonly turns: number;
  /** Why the turn failed, or before it the first request of ours that did, in our words. */
  readonly failed: AdapterFailure | undefined;
  /** It failed with an error whose meaning nobody has measured: `failed` is `crash`. */
  readonly unconfirmed: boolean;
  /** The vendor said it stopped the account: no other run may start until a person looked. */
  readonly stopped: boolean;
}

export const startAcp = (): AcpState => ({
  calls: startCalls(),
  turns: 0,
  failed: undefined,
  unconfirmed: false,
  stopped: false,
});

interface AcpRun {
  readonly policy: AcpPolicy;
  /** The id of our `session/prompt`. */
  readonly promptId: number;
  /** The modes the session may be in: in another, the agent may stop asking. */
  readonly modes: ReadonlyArray<string>;
  readonly knownSecrets: ReadonlyArray<string>;
  /** The CLI tells the usage of each turn its model answered: without it, none did (agy). */
  readonly saysUsage?: boolean;
}

interface AcpRead {
  readonly state: AcpState;
  readonly observations: ReadonlyArray<AcpObservation>;
  /** The line to write back, without its newline. */
  readonly reply?: string;
  /** The answer to a request of the adapter's own, other than the prompt. */
  readonly response?: { readonly id: number; readonly ok: boolean; readonly value: unknown };
}

const violated = (state: AcpState): AcpState => ({
  ...state,
  calls: { ...state.calls, violated: true },
});

/** A line went unread: it could be a tool the run was not given. */
export const unreadLine = violated;

/** Nothing more is to come: the calls still open are judged (`endCalls`). */
export const endAcp = (state: AcpState): AcpState => ({
  ...state,
  calls: endCalls(state.calls),
});

const parse = (line: string): Json | undefined => {
  try {
    const parsed: unknown = JSON.parse(line);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

const activity = (toolKind: ToolKind, text: string, run: AcpRun): AcpObservation => ({
  _tag: "activity",
  toolKind,
  // Redacted before it is cut: no part of a secret is left at the cut.
  gist80: redactStrings(text, run.knownSecrets).slice(0, 80),
});

/** Updates that are words and settings, not tools. */
const WORDS = new Set<unknown>([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "plan",
  "available_commands_update",
  "session_info_update",
  "usage_update",
]);

/**
 * What agy says when Google suspended the account, or wants its owner verified. In the words
 * hov-router and Orca match (2026-12-23): nobody here has seen one. A model that writes the
 * same stops the runs too, which a person undoes.
 */
const STOPPED =
  /disabled in this account for violation of Terms of Service|account is blocked due to a Terms of Service violation|\bTOS_VIOLATION\b|\bVALIDATION_REQUIRED\b|^\u26a0\ufe0f?\s*Verification Required$/i;
/** A notice is a chunk of its own that begins so; it is no longer than this. */
const NOTICE = "\u26a0";
const NOTICE_CHARS = 4096;

const isStop = ({ content }: Json): boolean => {
  const text = isObject(content) ? content.text : undefined;
  if (typeof text !== "string" || text.length > NOTICE_CHARS) return false;
  const notice = text.trim();
  return notice.startsWith(NOTICE) && STOPPED.test(notice);
};

/** How agy begins the notice that a turn broke off: a chunk of its own, not the model's. */
const BROKE = /^\s*\u26a0\ufe0f?\s*agent executor error:/;
/** What is kept of the two ends of a longer one: 80 characters with `error: ` and the "…". */
const HEAD = 35;
const TAIL = 37;

/**
 * Why a turn broke off, as agy says it, short enough for an activity. Go puts the cause last, and
 * Google's status comes last too, so both ends are kept. It is for a person to read: a model can
 * write the same, so nothing is decided by it.
 */
const brokeOff = ({ content }: Json, knownSecrets: ReadonlyArray<string>): string | undefined => {
  const text = isObject(content) ? content.text : undefined;
  if (typeof text !== "string" || !BROKE.test(text)) return undefined;
  // Redacted before it is cut, as in `activity`.
  const why = redactStrings(text.replace(BROKE, ""), knownSecrets).replace(/\s+/g, " ").trim();
  const short =
    why.length <= HEAD + 1 + TAIL ? why : `${why.slice(0, HEAD)}\u2026${why.slice(-TAIL)}`;
  return `error: ${short}`;
};

const inModes = (mode: unknown, modes: ReadonlyArray<string>): boolean =>
  typeof mode === "string" && modes.includes(mode);

const isMode = (option: unknown): option is Json =>
  isObject(option) && (option.id === "mode" || option.category === "mode");

/** Whether options are a list that sets no mode but these. */
const optionsKeep = (options: unknown, modes: ReadonlyArray<string>): options is Array<Json> =>
  Array.isArray(options) &&
  options.every(
    (option) => isObject(option) && (!isMode(option) || inModes(option.currentValue, modes)),
  );

/**
 * Whether the answer to `session/new` or `session/set_config_option` tells the session's mode,
 * and none but these: the adapter sends no prompt otherwise.
 */
export const keepsModes = (answer: unknown, modes: ReadonlyArray<string>): boolean => {
  if (!isObject(answer)) return false;
  const { modes: said, configOptions: options } = answer;
  if (said !== undefined && !(isObject(said) && inModes(said.currentModeId, modes))) return false;
  if (options === undefined) return said !== undefined;
  return optionsKeep(options, modes) && (said !== undefined || options.some(isMode));
};

const readUpdate = (state: AcpState, params: unknown, run: AcpRun): AcpRead => {
  const update = isObject(params) && isObject(params.update) ? params.update : {};
  const { sessionUpdate: type, configOptions } = update;
  if (type === "tool_call" || type === "tool_call_update") {
    const { calls, said } = seeCall(state.calls, update, run.policy);
    if (said === undefined) return { state: { ...state, calls }, observations: [] };
    const text = searchGist(said.text, run.policy.detailOf?.(update), run.knownSecrets);
    return {
      state: { ...state, calls },
      observations: [activity(said.kind ?? "other", text, run)],
    };
  }
  if (type === "agent_message_chunk" && isStop(update))
    return { state: { ...state, stopped: true }, observations: [] };
  const why = type === "agent_message_chunk" ? brokeOff(update, run.knownSecrets) : undefined;
  if (why !== undefined) return { state, observations: [activity("other", why, run)] };
  const ok =
    WORDS.has(type) ||
    (type === "current_mode_update" && inModes(update.currentModeId, run.modes)) ||
    (type === "config_option_update" && optionsKeep(configOptions, run.modes));
  return { state: ok ? state : violated(state), observations: [] };
};

/** An agent asks us: permissions are answered, and nothing else is served. */
const answer = (state: AcpState, message: Json, run: AcpRun): AcpRead => {
  const { id, method } = message;
  const reply = (body: object) => JSON.stringify({ jsonrpc: "2.0", id, ...body });
  const isName = typeof method === "string";
  // A vendor's own notification (devin prints many), by ACP's rule for extensions.
  if (id === undefined && isName && method.startsWith("_")) return { state, observations: [] };
  const answerable = typeof id === "number" || (typeof id === "string" && id.length <= MAX_ID);
  if (!answerable || !isName) return { state: violated(state), observations: [] };
  if (method !== "session/request_permission")
    return {
      state,
      observations: [],
      reply: reply({ error: { code: -32601, message: "Method not found" } }),
    };
  const params = isObject(message.params) ? message.params : {};
  const { calls, outcome } = answerPermission(state.calls, params, run.policy);
  return {
    state: { ...state, calls },
    observations: [],
    reply: reply({ result: { outcome } }),
  };
};

/** Turns that ended as they should, or for want of tokens or rounds: no failure of the CLI's. */
const ENDS = new Set<unknown>(["end_turn", "max_tokens", "max_turn_requests"]);

const count = (value: unknown): number =>
  Number.isSafeInteger(value) ? Math.min(Math.max(value as number, 0), MAX_COUNT) : 0;

/**
 * Why a request of ours failed. Only a missing login is known (measured on `session/new` of
 * agy 1.6.2). What an exhausted quota looks like is not: never guessed from the words.
 */
const readError = (error: unknown, what: string, run: AcpRun) => {
  const { code, message } = isObject(error) ? error : {};
  if (code === -32000 && message === "Authentication required")
    return { failed: "auth_required", unconfirmed: false, observations: [] } as const;
  const said = Number.isSafeInteger(code) ? ` ${String(code)}` : "";
  return {
    failed: "crash",
    unconfirmed: true,
    observations: [activity("other", `${what}${said}`, run)],
  } as const;
};

/** A request before the prompt's end failed: why the run ends, unless the turn's end says. */
const failFirst = (
  state: AcpState,
  { failed, unconfirmed }: Pick<AcpState, "failed" | "unconfirmed">,
): AcpState =>
  state.turns > 0 || state.failed !== undefined ? state : { ...state, failed, unconfirmed };

/** The answer to our prompt: the turn's end. */
const readEnd = (state: AcpState, message: Json, run: AcpRun): AcpRead => {
  const ended = { ...endAcp(state), turns: state.turns + 1, unconfirmed: false };
  if ("error" in message) {
    const { observations, ...why } = readError(message.error, "unconfirmed error", run);
    return { state: { ...ended, ...why }, observations };
  }
  const result = isObject(message.result) ? message.result : {};
  const { stopReason } = result;
  const unanswered = run.saysUsage === true && ENDS.has(stopReason) && !isObject(result.usage);
  const failed =
    ENDS.has(stopReason) && !unanswered
      ? undefined
      : stopReason === "refusal"
        ? stopReason
        : "crash";
  const usage = isObject(result.usage) ? result.usage : {};
  const tokens = count(usage.totalTokens) || count(usage.inputTokens) + count(usage.outputTokens);
  return {
    state: { ...ended, failed: failed as AdapterFailure | undefined, unconfirmed: unanswered },
    observations: tokens === 0 || state.turns > 0 ? [] : [{ _tag: "usage", tokens, costUsd: 0 }],
  };
};

/** Whether a message is an error in which the vendor says it stopped the account. */
const isStopError = ({ error }: Json): boolean => {
  if (error === undefined) return false;
  if (STOPPED.test(JSON.stringify(error))) return true;
  // Words that must be the whole of a text are looked for in each text there is.
  const left = [error];
  while (left.length > 0) {
    const value = left.pop();
    if (typeof value === "string" && STOPPED.test(value.trim())) return true;
    if (typeof value === "object" && value !== null)
      for (const inner of Object.values(value)) left.push(inner);
  }
  return false;
};

/** Reads one line. The adapter writes `reply` back, and goes on from `response`. */
export const readAcpLine = (state: AcpState, line: string, run: AcpRun): AcpRead => {
  if (line.length > LINE_CHARS) return { state: violated(state), observations: [] };
  if (line.trim() === "") return { state, observations: [] };
  const message = parse(line);
  if (message === undefined) return { state: violated(state), observations: [] };
  return readMessage(isStopError(message) ? { ...state, stopped: true } : state, message, run);
};

const readMessage = (state: AcpState, message: Json, run: AcpRun): AcpRead => {
  const { id, method } = message;
  if (method === "session/update") return readUpdate(state, message.params, run);
  if (method !== undefined) return answer(state, message, run);
  if (id === run.promptId) return readEnd(state, message, run);
  if (id === undefined) return { state: violated(state), observations: [] };
  if (id === null) {
    if (!("error" in message)) return { state: violated(state), observations: [] };
    // What JSON-RPC answers to a line it could not read: one of ours.
    const { observations } = readError(message.error, "our line was not read", run);
    return { state: failFirst(state, { failed: "crash", unconfirmed: false }), observations };
  }
  if (typeof id !== "number") return { state, observations: [] };
  if (!("error" in message))
    return { state, observations: [], response: { id, ok: true, value: message.result } };
  const { observations, ...why } = readError(message.error, "unconfirmed error", run);
  return {
    state: failFirst(state, why),
    observations,
    response: { id, ok: false, value: message.error },
  };
};

/**
 * Why an ACP run ended that `settleOutcome` leaves to its adapter, the first of: an account
 * the vendor stopped (`auth_required`: a person has to look, and no retry helps), what the
 * agent said (when it said it once), a box another controller reclaimed, a run that ended
 * before its turn did; else the AI answered without submitting.
 */
export const acpFailure = (exit: BoxExit, state: AcpState): AdapterFailure => {
  if (state.stopped) return "auth_required";
  const said = state.turns <= 1 ? state.failed : undefined;
  if (said !== undefined && said !== "crash") return said;
  if (exit.reason === "reclaimed") return "lease_lost";
  return said ?? (state.turns === 0 ? "crash" : "no_submit");
};
