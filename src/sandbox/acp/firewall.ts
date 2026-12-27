import type { ToolKind } from "../../schema/types.ts";
import { isCleanAbsolute, isWithin } from "../spec.ts";

/*
 * AcpPermissionFirewall (docs/design/m4-adapters.md §6): what an agent that speaks ACP over
 * its stdout may do, decided from what it says of its tool calls. It may lie, and it may
 * reach a file through a symlink: the box is the defence, this one keeps an honest agent
 * from what the run was not given, and finds one that did not ask.
 */

export type Json = Readonly<Record<string, unknown>>;

export const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export interface AcpPolicy {
  /** The work tree as the agent names it: canonical, since a path is only compared. */
  readonly work: string;
  readonly reads: boolean;
  readonly writes: boolean;
  /** The broker's tools the run was given, as `nameOf` reads them. */
  readonly ownTools: ReadonlyArray<string>;
  /** Where this CLI puts a tool's own name; never the title, which the model words. */
  readonly nameOf: (call: Json) => unknown;
  /** Those of `ownTools` that submit the work: it no longer changes after one (`submitted`). */
  readonly submits?: ReadonlyArray<string>;
  /** Tools the CLI keeps whatever it is told, that reach nothing: each by its name and kind. */
  readonly harmless?: ReadonlyArray<readonly [name: string, kind: ToolKind]>;
  /** Files outside the work tree it may read all the same: images of its own tools (#58). */
  readonly shows?: (path: string) => boolean;
  /** What a search looked for, for the log. */
  readonly detailOf?: (call: Json) => unknown;
}

/** What a call has said of itself so far; what it said once is never taken back. */
interface Call {
  readonly kind: ToolKind | "unknown" | undefined;
  readonly name: string | undefined;
  /** Its kind or its name became another. */
  readonly changed: boolean;
  /** It named a place that is not plainly in the work tree. */
  readonly outside: boolean;
  /** It named the work tree itself. */
  readonly top: boolean;
  /** The most places one message named. */
  readonly places: number;
  /** A `tool_call` told of it, not an update alone. */
  readonly announced?: boolean;
  /** We refused it. */
  readonly refused?: boolean;
  /** Its last status, since the refusal if there was one. */
  readonly status?: string | undefined;
  /** It never began (`neverBegan`), and nothing new was said of it since. */
  readonly unbegun?: boolean;
  /** A submission let through, until its answer says that it may be made good. */
  readonly submitted?: boolean;
  /** It was found out: said once. */
  readonly forbidden?: boolean;
}

export interface AcpCalls {
  /** One map for the whole run, changed in place: a copy for each line would be too slow. */
  readonly byId: Map<string, Call>;
  /** How many calls, were nothing more to come, would be violations (`isLeftOpen`). */
  readonly leftOpen: number;
  /** A tool the run was not given was used, or could have been. */
  readonly violated: boolean;
  /** How many submissions let through may have been taken (`Call.submitted`). */
  readonly submitted: number;
}

export const startCalls = (): AcpCalls => ({
  byId: new Map(),
  leftOpen: 0,
  violated: false,
  submitted: 0,
});

/** The most calls one run is followed through; one more is a violation. */
export const MAX_CALLS = 10_000;
/** The longest id and name kept: the box must not make us hold more. */
const MAX_NAME = 256;

const KINDS = new Set<unknown>([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
] satisfies ReadonlyArray<ToolKind>);

const idOf = (call: Json): string | undefined => {
  const { toolCallId: id } = call;
  return typeof id === "string" && id !== "" && id.length <= MAX_NAME ? id : undefined;
};

const STATUSES = new Set<unknown>(["pending", "in_progress", "completed", "failed"]);

const statusOf = ({ status }: Json): string | undefined =>
  status === undefined || status === null
    ? undefined
    : STATUSES.has(status)
      ? (status as string)
      : "unknown";

const isEnd = (status: string | undefined): boolean =>
  status === "completed" || status === "failed";

const kindOf = ({ kind }: Json): Call["kind"] =>
  kind === undefined || kind === null
    ? undefined
    : KINDS.has(kind)
      ? (kind as ToolKind)
      : "unknown";

const nameIn = (name: unknown): string | undefined =>
  name === undefined || name === null
    ? undefined
    : typeof name === "string" && name.length <= MAX_NAME
      ? name
      : "(unusable name)";

/**
 * The paths a message names: its `locations`, and those of the diffs it shows. What should
 * be a list or a path and is not counts as one outside the work tree.
 */
const pathsOf = ({ locations, content }: Json): ReadonlyArray<unknown> => {
  const list = (value: unknown): ReadonlyArray<unknown> =>
    value === undefined || value === null ? [] : Array.isArray(value) ? value : [undefined];
  const pathOf = (place: unknown) => (isObject(place) ? place.path : undefined);
  const isOther = (shown: unknown) => isObject(shown) && shown.type !== "diff";
  return [...list(locations), ...list(content).filter((shown) => !isOther(shown))].map(pathOf);
};

/** A call with what one more message says of it. */
const merge = (before: Call | undefined, message: Json, policy: AcpPolicy): Call => {
  const kind = kindOf(message) ?? before?.kind;
  const name = nameIn(policy.nameOf(message)) ?? before?.name;
  const paths = pathsOf(message);
  const inWork = (path: unknown) =>
    typeof path === "string" &&
    isCleanAbsolute(path) &&
    (isWithin(path, policy.work) || (kind === "read" && policy.shows?.(path) === true));
  return {
    ...before,
    kind,
    name,
    changed:
      before?.changed === true ||
      (before?.kind !== undefined && before.kind !== kind) ||
      (before?.name !== undefined && before.name !== name),
    outside: before?.outside === true || !paths.every(inWork),
    top: before?.top === true || paths.includes(policy.work),
    places: Math.max(before?.places ?? 0, new Set(paths).size),
  };
};

/** Whether the run may have it: whatever is not plainly so may not. */
const allowed = (call: Call, policy: AcpPolicy): boolean => {
  const { kind, name, places } = call;
  if (call.changed) return false;
  if (name !== undefined && policy.ownTools.includes(name))
    return kind === undefined || kind === "other";
  if (places === 0) return policy.harmless?.some(([is, of]) => is === name && of === kind) === true;
  if (call.outside) return false;
  if (kind === "read" || kind === "search") return policy.reads;
  if (!policy.writes || call.top) return false;
  return kind === "edit" || kind === "delete" || (kind === "move" && places > 1);
};

const CHANGES = new Set<unknown>(["edit", "delete", "move"] satisfies ReadonlyArray<ToolKind>);

/**
 * Whether a call first told of as `failed` never began: agy says so of arguments that do not
 * fit (measured, 1.6.2). It also says so of one it refused itself, and might of one that ran
 * and failed at once. So only a read or a change the run may make, which names no place; one
 * that names the login, or a tool that may have run, stays a violation.
 */
const neverBegan = ({ kind, places }: Call, policy: AcpPolicy): boolean =>
  places === 0 && ((kind === "read" && policy.reads) || (CHANGES.has(kind) && policy.writes));

/**
 * Whether the answer to a submission says that the work goes on: refused, and for no reason
 * that ends the run (the rule of mcp-bridge.ts, `saidOf`). All else may be an acceptance.
 */
const mayBeMadeGood = ({ content }: Json): boolean => {
  const [shown, ...more] = Array.isArray(content) ? (content as ReadonlyArray<unknown>) : [];
  const said = isObject(shown) && isObject(shown.content) ? shown.content.text : undefined;
  if (more.length > 0 || typeof said !== "string") return false;
  try {
    const answer: unknown = JSON.parse(said);
    return isObject(answer) && answer.accepted === false && answer.reason === undefined;
  } catch {
    return false;
  }
};

/** Whether a call that has ended was used against the policy, or against our refusal. */
const isForbidden = (call: Call, policy: AcpPolicy): boolean =>
  call.refused === true ? call.status === "completed" : !allowed(call, policy);

/**
 * Whether a call would be a violation if it never said more: one the run may not have that
 * never asked, or one that said anything of its state after our refusal but that it failed.
 */
const isLeftOpen = (call: Call, policy: AcpPolicy): boolean =>
  !isEnd(call.status) &&
  (call.refused === true ? call.status !== undefined : !allowed(call, policy));

/** The calls with one of them new; one too many is not remembered, but a violation. */
const put = (calls: AcpCalls, id: string, call: Call, policy: AcpPolicy): AcpCalls => {
  const { byId, leftOpen, violated, submitted } = calls;
  const before = byId.get(id);
  if (before === undefined && byId.size >= MAX_CALLS) return { ...calls, violated: true };
  const was = before !== undefined && isLeftOpen(before, policy) ? 1 : 0;
  byId.set(id, call);
  return {
    byId,
    submitted: submitted - (before?.submitted === true ? 1 : 0) + (call.submitted === true ? 1 : 0),
    leftOpen: leftOpen - was + (isLeftOpen(call, policy) ? 1 : 0),
    violated: violated || call.forbidden === true,
  };
};

/** What the log says of a call, in the agent's words: to be redacted. */
interface Said {
  readonly kind: ToolKind | undefined;
  readonly text: string;
}

const say = (call: Pick<Call, "kind" | "name">, prefix = ""): Said => {
  const kind = call.kind === "unknown" ? undefined : call.kind;
  return { kind, text: `${prefix}${call.name ?? kind ?? "tool"}` };
};

/**
 * Takes a `tool_call` or a `tool_call_update`. A tool the run may not have is a violation
 * once it ended without our refusal, or completed in spite of it. Until then it may still
 * ask: agy says `in_progress` before it does, and again after a refusal (M0c).
 */
export const seeCall = (
  calls: AcpCalls,
  message: Json,
  policy: AcpPolicy,
): { readonly calls: AcpCalls; readonly said: Said | undefined } => {
  const id = idOf(message);
  if (id === undefined)
    return {
      calls: { ...calls, violated: true },
      said: say({ kind: undefined, name: undefined }, "not allowed: "),
    };
  const before = calls.byId.get(id);
  const ended = isEnd(before?.status);
  const status = statusOf(message) ?? before?.status;
  const merged = { ...merge(before, message, policy), status };
  // An id used again would hide the second call behind what became of the first.
  const reused = ended && (message.sessionUpdate === "tool_call" || status !== before?.status);
  const unbegun =
    status === "failed" &&
    neverBegan(merged, policy) &&
    (before === undefined
      ? message.sessionUpdate === "tool_call"
      : before.unbegun === true &&
        !reused &&
        merged.kind === before.kind &&
        merged.name === before.name);
  const forbidden = reused || (isEnd(status) && !unbegun && isForbidden(merged, policy));
  const call: Call = {
    ...merged,
    unbegun,
    submitted: before?.submitted === true && !(status === "completed" && mayBeMadeGood(message)),
    ...(ended ? { status: before?.status } : {}),
    announced: before?.announced === true || message.sessionUpdate === "tool_call",
    forbidden: before?.forbidden === true || forbidden,
  };
  const found = forbidden && before?.forbidden !== true;
  return {
    calls: put(calls, id, call, policy),
    said: found ? say(call, "not allowed: ") : before === undefined ? say(call) : undefined,
  };
};

/** No more is to come (the turn or the box ended): the calls still open are judged. */
export const endCalls = (calls: AcpCalls): AcpCalls =>
  calls.leftOpen > 0 ? { ...calls, violated: true } : calls;

type Outcome =
  | { readonly outcome: "selected"; readonly optionId: string }
  | { readonly outcome: "cancelled" };

/** The one option of a kind, when its id is no other option's. */
const choose = (options: ReadonlyArray<unknown>, kind: string): string | undefined => {
  const chosen = options.filter((option) => isObject(option) && option.kind === kind);
  const id = (chosen[0] as Json | undefined)?.optionId;
  const same = options.filter((option) => isObject(option) && option.optionId === id);
  return chosen.length === 1 && same.length === 1 && typeof id === "string" ? id : undefined;
};

/**
 * Answers a `session/request_permission`: `allow_once` for a call a `tool_call` told of, is
 * still open, says the same as before, and is one the run may have; else a refusal, as for a
 * change while a submission let through may have been taken: the tree may be read at any
 * moment. Nothing that lasts (`allow_always`, under which devin offers its bypass mode) is ever chosen.
 */
export const answerPermission = (
  calls: AcpCalls,
  request: Json,
  policy: AcpPolicy,
): { readonly calls: AcpCalls; readonly outcome: Outcome } => {
  const options: ReadonlyArray<unknown> = Array.isArray(request.options) ? request.options : [];
  const once = choose(options, "allow_once");
  const no = choose(options, "reject_once");
  const refusal: Outcome =
    no === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId: no };
  const message = isObject(request.toolCall) ? request.toolCall : {};
  const id = idOf(message);
  if (id === undefined) return { calls, outcome: refusal };
  const before = calls.byId.get(id);
  if (isEnd(before?.status)) return { calls, outcome: refusal };
  const call = merge(before, message, policy);
  const tooLate = calls.submitted > 0 && CHANGES.has(call.kind);
  const may = call.announced === true && call.refused !== true && !tooLate && allowed(call, policy);
  const submits = call.name !== undefined && policy.submits?.includes(call.name) === true;
  if (may && once !== undefined)
    return {
      calls: put(calls, id, submits ? { ...call, submitted: true } : call, policy),
      outcome: { outcome: "selected", optionId: once },
    };
  return {
    calls: put(
      calls,
      id,
      { ...call, refused: true, ...(call.refused === true ? {} : { status: undefined }) },
      policy,
    ),
    outcome: refusal,
  };
};
