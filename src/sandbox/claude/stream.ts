import type { QuotaObservation, ToolKind } from "../../schema/types.ts";
import { redactSecrets, withoutHiding } from "./secret-scan.ts";

/**
 * Bounds on what one box can make the control plane do (audit 3a-3 B2): the box's
 * stdout is untrusted, since anything in the box can write to it.
 */
const LIMITS = {
  /** A longer line is ignored whole. */
  lineChars: 1 << 20,
  /** Message ids remembered for usage; an older one seen again counts again (over, never under). */
  messages: 64,
  idChars: 128,
  activitiesPerLine: 32,
  windowsPerEvent: 16,
  /** One usage count; four of them stay a safe integer. */
  count: 1_000_000_000,
} as const;

/** What one line of `claude -p --output-format stream-json` tells the driver (AiObservation). */
type ClaudeObservation =
  | { readonly _tag: "activity"; readonly toolKind: ToolKind; readonly gist80?: string }
  | { readonly _tag: "quota"; readonly observation: QuotaObservation }
  | { readonly _tag: "usage"; readonly tokens: number; readonly costUsd: number };

/** The run's `result` line, as far as the outcome needs it. */
interface ClaudeResult {
  readonly subtype: string;
  readonly isError: boolean;
  /** The HTTP status of the API error that ended the run, if any (401, 429, …). */
  readonly apiErrorStatus: number | null;
}

/** What the reader keeps between lines. */
export interface StreamState {
  /**
   * Tokens counted per assistant message id, the latest few only: claude repeats a
   * message's usage on each of its lines.
   */
  readonly messages: ReadonlyArray<readonly [string, number]>;
  /** Tokens observed so far (input, output, cache creation and cache reads). */
  readonly tokens: number;
  /** Cost observed so far: the largest total a `result` line gave. */
  readonly costUsd: number;
  /** The last `result` line. */
  readonly final?: ClaudeResult;
  /**
   * How many `result` lines came. claude writes one; more means something in the
   * box wrote some, and none of them can be trusted to tell how the run ended.
   */
  readonly results: number;
  /** A rate_limit_event said a window refused the account. */
  readonly quotaRejected: boolean;
}

export const initialStream: StreamState = {
  messages: [],
  tokens: 0,
  costUsd: 0,
  results: 0,
  quotaRejected: false,
};

type Json = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const count = (value: unknown): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? Math.min(value, LIMITS.count)
    : 0;

/** Every token a usage block counts; cache reads are tokens the request processed too. */
const tokensOf = (usage: unknown): number =>
  isObject(usage)
    ? count(usage.input_tokens) +
      count(usage.output_tokens) +
      count(usage.cache_creation_input_tokens) +
      count(usage.cache_read_input_tokens)
    : 0;

/**
 * A cost that is a finite and believable amount of dollars; 0 otherwise. A negative
 * one never lowers the total (the caller only raises it).
 */
const dollars = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value < 1_000_000 ? value : 0;

const KINDS: Readonly<Record<string, ToolKind>> = {
  Read: "read",
  NotebookRead: "read",
  Edit: "edit",
  MultiEdit: "edit",
  Write: "edit",
  NotebookEdit: "edit",
  Bash: "execute",
  BashOutput: "execute",
  KillShell: "execute",
  Grep: "search",
  Glob: "search",
  LS: "search",
  WebFetch: "fetch",
  WebSearch: "fetch",
  TodoWrite: "think",
  ExitPlanMode: "switch_mode",
};

/** The ACP tool kind of a claude tool name. */
export const toolKindOf = (name: string): ToolKind =>
  Object.hasOwn(KINDS, name) ? KINDS[name]! : "other";

/**
 * A gist the event log may keep and the UI may show: its first line, no control
 * characters, nothing that looks like an Anthropic token, at most 80 characters
 * (a path keeps its end).
 */
const gist = (text: string, keepEnd: boolean, known: ReadonlyArray<string>): string | undefined => {
  // Control and format characters first (audit 3a-3 B1): one inside a token would
  // hide it from the patterns, then vanish and leave the token whole; or one before it
  // vanish and join it to a word (M4-2b audit Opus B1).
  const plain = withoutHiding(text.split(/[\r\n]/, 1)[0]!);
  // Review #10: the values the caller knows are secret (the box's capability) go whole,
  // before the cut, so no part of one is kept either.
  const unknown = known
    .filter((secret) => secret.length >= 12)
    .reduce((kept, secret) => kept.split(secret).join("…"), plain);
  const line = redactSecrets(unknown.replace(/sk-ant-[A-Za-z0-9_-]*/g, "sk-ant-…")).trim();
  if (line === "") return undefined;
  return keepEnd ? line.slice(-80) : line.slice(0, 80);
};

/** The gist of one tool call: the file it touches, what a command is for, or the tool's name. */
const gistOf = (name: string, input: unknown, known: ReadonlyArray<string>): string | undefined => {
  const args = isObject(input) ? input : {};
  const path = args.file_path ?? args.notebook_path;
  if (typeof path === "string") return gist(path, true, known);
  if (name === "Bash") {
    if (typeof args.description === "string") return gist(args.description, false, known);
    if (typeof args.command === "string")
      return gist(args.command.trim().split(/\s/, 1)[0]!, false, known);
    return undefined;
  }
  if (name === "WebSearch" && typeof args.query === "string")
    return gist(`${name}: ${args.query}`, false, known);
  return gist(name, false, known);
};

const activityOf =
  (known: ReadonlyArray<string>) =>
  (block: unknown): ReadonlyArray<ClaudeObservation> => {
    if (!isObject(block)) return [];
    if (block.type === "thinking") return [{ _tag: "activity", toolKind: "think" }];
    if (block.type !== "tool_use" || typeof block.name !== "string") return [];
    const gist80 = gistOf(block.name, block.input, known);
    const toolKind = toolKindOf(block.name);
    return [
      gist80 === undefined
        ? { _tag: "activity", toolKind }
        : { _tag: "activity", toolKind, gist80 },
    ];
  };

const STATUSES = new Set(["allowed", "allowed_warning", "rejected"]);
const WINDOW = /^[A-Za-z0-9_.:-]{1,64}$/;

/** One window of a rate_limit_event, checked and rounded; undefined when it cannot be trusted. */
const windowOf = (window: string, info: Json, accountId: string): QuotaObservation | undefined => {
  if (!WINDOW.test(window) || typeof info.status !== "string" || !STATUSES.has(info.status)) {
    return undefined;
  }
  const utilization =
    typeof info.utilization === "number" && Number.isFinite(info.utilization)
      ? Math.min(1, Math.max(0, info.utilization))
      : undefined;
  // Seconds since the epoch, before the year 5138: anything else is not a reset time.
  const resetsAt =
    typeof info.resetsAt === "number" &&
    Number.isSafeInteger(info.resetsAt) &&
    info.resetsAt > 0 &&
    info.resetsAt < 1e11
      ? info.resetsAt * 1000
      : undefined;
  return {
    vendor: "anthropic",
    accountId,
    status: info.status as QuotaObservation["status"],
    ...(utilization === undefined ? {} : { utilization }),
    ...(resetsAt === undefined ? {} : { resetsAt }),
    window,
  };
};

/** The windows of a rate_limit_event: its unifiedWindows, or else its own window. */
const quotaOf = (info: unknown, accountId: string): ReadonlyArray<QuotaObservation> => {
  if (!isObject(info)) return [];
  const windows = isObject(info.unifiedWindows) ? Object.entries(info.unifiedWindows) : [];
  const listed: ReadonlyArray<readonly [string, unknown]> =
    windows.length > 0
      ? windows
      : typeof info.rateLimitType === "string"
        ? [[info.rateLimitType, info]]
        : [];
  return listed.slice(0, LIMITS.windowsPerEvent).flatMap(([window, value]) => {
    const observation = isObject(value) ? windowOf(window, value, accountId) : undefined;
    return observation === undefined ? [] : [observation];
  });
};

const unchanged = (state: StreamState) => ({ state, observations: [] });

/**
 * Reads one stdout line of `claude -p --output-format stream-json`
 * (docs/design/m2-sandbox.md §11): tool calls become activity, a message's
 * tokens become usage as they grow (each message once), each rate-limit window
 * becomes a quota observation, and the `result` line adds its cost and the
 * tokens not yet observed, once. Anything it does not know, it ignores.
 */
export const readStreamLine = (
  state: StreamState,
  line: string,
  accountId: string,
  /** Values no gist may keep, whole or cut (the box's capability, the token). */
  knownSecrets: ReadonlyArray<string> = [],
): { readonly state: StreamState; readonly observations: ReadonlyArray<ClaudeObservation> } => {
  if (line.length > LIMITS.lineChars) return unchanged(state);
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return unchanged(state);
  }
  if (!isObject(parsed)) return unchanged(state);
  if (parsed.type === "assistant" && isObject(parsed.message)) {
    const message = parsed.message;
    const activity = Array.isArray(message.content)
      ? message.content.slice(0, LIMITS.activitiesPerLine).flatMap(activityOf(knownSecrets))
      : [];
    // A message without a usable id is counted whole (never merged with another).
    const id =
      typeof message.id === "string" && message.id !== "" && message.id.length <= LIMITS.idChars
        ? message.id
        : undefined;
    // An undefined id matches no remembered one.
    const before = state.messages.find(([m]) => m === id)?.[1] ?? 0;
    const grown = Math.max(0, tokensOf(message.usage) - before);
    if (grown === 0) return { state, observations: activity };
    const messages =
      id === undefined
        ? state.messages
        : [...state.messages.filter(([m]) => m !== id), [id, before + grown] as const].slice(
            -LIMITS.messages,
          );
    return {
      state: { ...state, messages, tokens: state.tokens + grown },
      observations: [...activity, { _tag: "usage", tokens: grown, costUsd: 0 }],
    };
  }
  if (parsed.type === "rate_limit_event") {
    const windows = quotaOf(parsed.rate_limit_info, accountId);
    return {
      state: {
        ...state,
        quotaRejected: state.quotaRejected || windows.some((w) => w.status === "rejected"),
      },
      observations: windows.map((observation) => ({ _tag: "quota", observation })),
    };
  }
  if (parsed.type === "result") {
    const final: ClaudeResult = {
      subtype: typeof parsed.subtype === "string" ? parsed.subtype : "",
      isError: parsed.is_error === true,
      apiErrorStatus: typeof parsed.api_error_status === "number" ? parsed.api_error_status : null,
    };
    // Audit 3a-3 B3: every result line may raise the totals, none lowers them, so a line
    // the box wrote first hides no cost; the same line twice counts once.
    const tokens = Math.max(0, tokensOf(parsed.usage) - state.tokens);
    const costUsd = Math.max(0, dollars(parsed.total_cost_usd) - state.costUsd);
    const next = {
      ...state,
      final,
      results: state.results + 1,
      tokens: state.tokens + tokens,
      costUsd: state.costUsd + costUsd,
    };
    return {
      state: next,
      observations: tokens === 0 && costUsd === 0 ? [] : [{ _tag: "usage", tokens, costUsd }],
    };
  }
  return unchanged(state);
};

/** What the line splitter keeps between chunks: the unfinished line, or that it skips one. */
interface Lines {
  readonly pending: string;
  /** The current line grew past the bound; drop it up to its newline. */
  readonly skipping: boolean;
}

export const initialLines: Lines = { pending: "", skipping: false };

/**
 * The finished lines of the box's stdout so far (audit 3a-3 B2: the box may write anything,
 * so nothing it writes makes the control plane hold more than `max` characters). A line
 * longer than `max` is dropped whole; the next one starts after its newline.
 */
export const takeLines = (
  state: Lines,
  chunk: string,
  max: number,
): {
  readonly state: Lines;
  readonly lines: ReadonlyArray<string>;
  /** Whether a line of this chunk grew past `max`: said once for each. */
  readonly dropped: boolean;
} => {
  const parts = chunk.split("\n");
  const last = parts.pop()!;
  const lines: Array<string> = [];
  let { pending, skipping } = state;
  let dropped = false;
  for (const part of parts) {
    const line = pending + part;
    if (!skipping) {
      if (line.length <= max) lines.push(line);
      else dropped = true;
    }
    pending = "";
    skipping = false;
  }
  const rest = pending + last;
  const tooLong = rest.length > max;
  return {
    state:
      skipping || tooLong ? { pending: "", skipping: true } : { pending: rest, skipping: false },
    lines,
    dropped: dropped || (!skipping && tooLong),
  };
};
