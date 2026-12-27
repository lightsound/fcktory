import type { QuotaObservation, ToolKind } from "../../schema/types.ts";
import type { AdapterFailure } from "../claude/outcome.ts";
import { modelWindow } from "../../quota/window.ts";
import { searchGist } from "../ai/search-gist.ts";
import { redactStrings } from "../claude/secret-scan.ts";
import type { BoxExit } from "../types.ts";

/*
 * Reads the JSONL of `codex exec --json` 0.179.0 (docs/design/m4-adapters.md "codex").
 * The box's stdout is untrusted: anything in the box can write a line.
 */

/**
 * A longer line is not read, which fails the run (`unreadLine`). codex says a tool's
 * arguments again on its line, and a line left unread is a violation: more than the largest
 * submission the broker takes (1 MiB, serve-socket.ts), escaped in JSON.
 */
export const LINE_CHARS = 4 << 20;
/** The most one usage count is believed. */
const MAX_COUNT = 1_000_000_000;

type CodexObservation =
  | { readonly _tag: "activity"; readonly toolKind: ToolKind; readonly gist80?: string }
  | { readonly _tag: "quota"; readonly observation: QuotaObservation }
  | { readonly _tag: "usage"; readonly tokens: number; readonly costUsd: number };

/** What the reader keeps between lines. */
export interface CodexState {
  /** A tool that is not on the list ran: the run fails, whatever it submitted. */
  readonly violated: boolean;
  /** Turn ends seen. codex exec prints one; with more, the box wrote some: none is believed. */
  readonly turns: number;
  /** Why the turn failed, in our words. */
  readonly failed: AdapterFailure | undefined;
  /** Tokens observed so far. */
  readonly tokens: number;
}

export const initialCodex: CodexState = {
  violated: false,
  turns: 0,
  failed: undefined,
  tokens: 0,
};

interface CodexRun {
  readonly accountId: string;
  readonly model: string;
  readonly mcpServer: string;
  /** The broker's tools the run was given. */
  readonly mcpTools: ReadonlyArray<string>;
  readonly knownSecrets: ReadonlyArray<string>;
  readonly webSearch?: boolean | undefined;
}

type Json = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const count = (value: unknown): number =>
  Number.isSafeInteger(value) ? Math.min(Math.max(value as number, 0), MAX_COUNT) : 0;

/** Items that are words, not tools. */
const WORDS = new Set<unknown>(["agent_message", "reasoning", "error", "todo_list"]);
/** Code mode's own two, and the clock (codex prints a namespace and a name joined). */
const BUILT_IN = new Set<unknown>(["exec", "wait", "clockcurr_time"]);
/** codex's own MCP resource tools: they read only the servers of our config. */
const RESOURCES = new Set<unknown>([
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);

/** An item's name, and whether a run may have it: whatever is not known here may not. */
const judge = (
  item: unknown,
  run: CodexRun,
): { readonly name: string; readonly ok: boolean; readonly kind?: ToolKind | undefined } => {
  if (!isObject(item) || typeof item.type !== "string") return { name: "item", ok: false };
  const { type, server, tool } = item;
  if (type === "web_search") return { name: type, ok: run.webSearch === true, kind: "search" };
  if (type === "tool_call")
    return { name: typeof tool === "string" ? tool : type, ok: BUILT_IN.has(tool) };
  if (type !== "mcp_tool_call") return { name: type, ok: WORDS.has(type) };
  if (typeof server !== "string" || typeof tool !== "string") return { name: type, ok: false };
  const ours = server === run.mcpServer;
  return {
    name: `${server}.${tool}`,
    ok:
      (ours && run.mcpTools.includes(tool)) ||
      ((ours || server === "codex") && RESOURCES.has(tool)),
    kind: KINDS.get(tool),
  };
};

/** What our file tools do, for the log; every other tool is `other`. */
const KINDS = new Map<string, ToolKind>([
  ["fs_read", "read"],
  ["fs_list", "read"],
  ["fs_search", "search"],
  ["fs_write", "edit"],
  ["fs_edit", "edit"],
  ["fs_delete", "delete"],
  ["run_command", "execute"],
]);

/** The start of codex's own words, never the server's it quotes after them. */
const FAILURES: ReadonlyArray<readonly [RegExp, AdapterFailure]> = [
  [
    /^(?:You've hit your usage limit|Your workspace is out of credits|You hit your spend cap|Quota exceeded\. Check your plan|To use Codex with your ChatGPT plan, upgrade)/,
    "quota_exhausted",
  ],
  [
    /^(?:rate limit exceeded: |(?:unexpected status|exceeded retry limit, last status:) 429 )/,
    "rate_limited",
  ],
  [
    /^(?:Your access token could not be refreshed|(?:unexpected status|exceeded retry limit, last status:) 40[13] )/,
    "auth_required",
  ],
];

/** What codex said of the turn's failure; "" when it is no text. */
const wordsOf = (error: unknown): string =>
  isObject(error) && typeof error.message === "string" ? error.message.replaceAll("’", "'") : "";

const failureOf = (message: string): AdapterFailure =>
  FAILURES.find(([pattern]) => pattern.test(message))?.[1] ?? "crash";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** The last words of codex 0.179.0 on a window that is used up (protocol/src/error.rs). */
const AGAIN =
  /^You've hit your usage limit.* (?:or try|Try) again at (?:([A-Z][a-z]{2}) ([12]?\d|3[01])(?:st|nd|rd|th), (\d{4}) )?(1[0-2]|[1-9]):([0-5]\d) ([AP])M\.$/;

/** What it says of a window that is one model's alone; the others of the account go on. */
const ONE_MODEL = /^You've hit your usage limit for /;

/**
 * When the window is back, of what codex said at `now`: in UTC, as its environment has it
 * (`codexEnv`), without a day when that is today. It cuts the seconds off, so the end of the
 * minute is taken. None for a time that is gone, or for a day that is none.
 */
const resetOf = (message: string, now: number): number | undefined => {
  const said = AGAIN.exec(message);
  if (said === null) return undefined;
  const [, month, day, year, hour, minute, half] = said;
  const today = new Date(now);
  const at = Date.UTC(
    year === undefined ? today.getUTCFullYear() : Number(year),
    month === undefined ? today.getUTCMonth() : MONTHS.indexOf(month),
    day === undefined ? today.getUTCDate() : Number(day),
    (Number(hour) % 12) + (half === "P" ? 12 : 0),
    Number(minute),
  );
  // The 31st of a short month would run over into the next, and a month there is not back.
  const isDay = day === undefined || MONTHS[new Date(at).getUTCMonth()] === month;
  return isDay && at + 60_000 > now ? at + 60_000 : undefined;
};

/** A line went unread: it could be a tool that is not on the list, so the run fails. */
export const unreadLine = (state: CodexState): CodexState => ({ ...state, violated: true });

/** What was searched for, or the page the vendor opened. */
const searchedOf = ({ query, action }: Json): unknown => {
  const url = isObject(action) ? action.url : undefined;
  return typeof url === "string" ? url : query;
};

const parse = (line: string): Json => {
  try {
    const parsed: unknown = JSON.parse(line);
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

/**
 * Reads one line: tools become activity, the turn's end its usage and why it failed, and an
 * exhausted quota an observation for the ledger, read at `now`. Codex's retries (`error`
 * lines) decide nothing. Anything else is ignored, but an item it does not know marks the
 * run violated.
 */
export const readCodexLine = (
  state: CodexState,
  line: string,
  run: CodexRun,
  now: number,
): { readonly state: CodexState; readonly observations: ReadonlyArray<CodexObservation> } => {
  if (line.length > LINE_CHARS) return { state: unreadLine(state), observations: [] };
  const event = parse(line);
  const { type } = event;
  if (type === "item.started" || type === "item.updated" || type === "item.completed") {
    const { name, ok, kind } = judge(event.item, run);
    if (ok && WORDS.has(name)) {
      const thinks = name === "reasoning" && type === "item.completed";
      return { state, observations: thinks ? [{ _tag: "activity", toolKind: "think" }] : [] };
    }
    if (ok && name === "web_search") {
      // Codex populates query on item.completed (started carries empty query and action.type "other").
      if (type !== "item.completed") return { state, observations: [] };
      const gist80 = searchGist(name, searchedOf(event.item as Json), run.knownSecrets);
      return { state, observations: [{ _tag: "activity", toolKind: "search", gist80 }] };
    }
    if (ok && type !== "item.started") return { state, observations: [] };
    // Redacted before it is cut: no part of a secret is left at the cut.
    const said = redactStrings(ok ? name : `not allowed: ${name}`, run.knownSecrets);
    const toolKind = (ok ? kind : undefined) ?? "other";
    return {
      state: ok ? state : { ...state, violated: true },
      observations: [{ _tag: "activity", toolKind, gist80: said.slice(0, 80) }],
    };
  }
  if (type === "turn.failed") {
    const words = wordsOf(event.error);
    const failed = failureOf(words);
    const resetsAt = resetOf(words, now);
    return {
      state: { ...state, turns: state.turns + 1, failed },
      observations:
        failed === "quota_exhausted" && state.turns === 0
          ? [
              {
                _tag: "quota",
                observation: {
                  vendor: "openai",
                  accountId: run.accountId,
                  status: "rejected",
                  window: ONE_MODEL.test(words) ? modelWindow(run.model) : "codex",
                  ...(resetsAt === undefined ? {} : { resetsAt }),
                },
              },
            ]
          : [],
    };
  }
  if (type !== "turn.completed") return { state, observations: [] };
  // The input counts the cached tokens too, and the output the reasoning.
  const usage = isObject(event.usage) ? event.usage : {};
  const grown = Math.max(0, count(usage.input_tokens) + count(usage.output_tokens) - state.tokens);
  return {
    state: { ...state, turns: state.turns + 1, tokens: state.tokens + grown },
    observations: grown === 0 ? [] : [{ _tag: "usage", tokens: grown, costUsd: 0 }],
  };
};

/**
 * Why a codex run ended that `settleOutcome` leaves to its adapter, the first of: what codex
 * said (when it said it once), a box another controller reclaimed, a run that died before
 * its turn's end; else the AI answered without submitting.
 */
export const codexFailure = (exit: BoxExit, state: CodexState): AdapterFailure => {
  const said = state.turns === 1 ? state.failed : undefined;
  if (said !== undefined && said !== "crash") return said;
  if (exit.reason === "reclaimed") return "lease_lost";
  if (said !== undefined) return said;
  return state.turns === 0 && (exit.code !== 0 || exit.signal !== null) ? "crash" : "no_submit";
};
