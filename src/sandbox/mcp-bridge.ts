/**
 * Runs inside a box as a stdio MCP server (docs/design/m2-sandbox.md §3):
 * each newline-delimited JSON-RPC message from stdin is POSTed to the broker's
 * Streamable HTTP endpoint over the box's broker Unix socket, and every message
 * of the answer (JSON or SSE) is written to stdout as one line. Messages are
 * relayed one at a time, in order. Given the work tree, it also lists the file tools
 * (files/tools.ts) and answers them itself: the broker never opens a file for a box. Those
 * that write are there only when it is told so, and shut once a submission may be accepted.
 * With --no-patterns the broker's tools are listed without the patterns of their schemas.
 * Node built-ins and `./files` only: the drivers show a box nothing else of ours.
 *
 * The capability is in FCK_BROKER_TOKEN, or in the file FCK_BROKER_TOKEN_FILE names.
 *
 * Usage: FCK_BROKER_TOKEN=<capability> node mcp-bridge.ts [--no-patterns] <broker socket> [<work tree> [write]]
 */
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { fileToolsOf, WRITE_TOOLS } from "./files/policy.ts";
import { fileTools } from "./files/tools.ts";

interface Session {
  readonly sessionId?: string;
  readonly protocolVersion?: string;
}

/** The data of each server-sent event, multi-line data joined with `\n`. */
export const parseSse = (text: string): ReadonlyArray<string> =>
  text
    .replace(/\r\n/g, "\n")
    .split("\n\n")
    .map((event) =>
      event
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, "")),
    )
    .filter((data) => data.length > 0)
    .map((data) => data.join("\n"));

export const bridgeHeaders = (token: string, session: Session): Record<string, string> => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  ...(session.sessionId === undefined ? {} : { "mcp-session-id": session.sessionId }),
  ...(session.protocolVersion === undefined
    ? {}
    : { "mcp-protocol-version": session.protocolVersion }),
});

interface Answer {
  readonly status: number;
  readonly type: string;
  readonly sessionId: string | undefined;
  readonly body: string;
}

const errorLine = (id: unknown, code: number, message: string) =>
  `${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`;

type Json = Record<string, unknown>;

interface Message {
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: unknown;
}

/** The name and arguments of a `tools/call`. */
const calledTool = (message: Message) => {
  if (message.method !== "tools/call") return undefined;
  const params = (message.params ?? {}) as {
    readonly name?: unknown;
    readonly arguments?: unknown;
  };
  return typeof params.name === "string"
    ? { name: params.name, args: params.arguments }
    : undefined;
};

/** Where a schema (src/ir/port-schema.ts) holds others: by name, in a list or one, or as one. */
const NAMED = new Set(["properties", "$defs", "definitions"]);
const NESTED = new Set([
  "allOf",
  "anyOf",
  "prefixItems",
  "items",
  "additionalProperties",
  "propertyNames",
]);

/**
 * A port's schema without its regular expressions, for a CLI that cannot read all of ours: agy
 * reads them as Go does, and starts no turn when one is not Go's (`(?!`). All that
 * the schema takes, this takes too; the broker judges a submission by the schema itself.
 */
export const withoutPatterns = (schema: unknown): unknown => {
  if (Array.isArray(schema)) return schema.map(withoutPatterns);
  if (typeof schema !== "object" || schema === null) return schema;
  // `contentSchema` is a note that no port's check looks into, and agy would.
  const {
    pattern: _,
    contentSchema: _note,
    patternProperties: byPattern,
    oneOf,
    ...rest
  } = schema as Json;
  // The names that a pattern allowed are no longer known: any is.
  if (byPattern !== undefined) delete rest.additionalProperties;
  // Without their patterns several of the choices may hold. Beside an `anyOf` they are left out.
  const kept = oneOf === undefined ? rest : { anyOf: oneOf, ...rest };
  return Object.fromEntries(
    Object.entries(kept).map(([key, value]) => {
      if (NESTED.has(key)) return [key, withoutPatterns(value)];
      if (!NAMED.has(key)) return [key, value];
      const named = Object.entries(value as Json);
      return [key, Object.fromEntries(named.map(([name, one]) => [name, withoutPatterns(one)]))];
    }),
  );
};

/** How the broker's list of tools is changed on its way. */
interface Listing {
  /** Whether the broker's schemas keep their patterns. */
  readonly patterns: boolean;
  /** The file tools added to it. */
  readonly added: ReadonlyArray<object>;
}

/** The broker's answer to `tools/list` as this CLI is to see it; any other as it is. */
const listedFor = (message: Message, line: string, { patterns, added }: Listing): string => {
  if (message.method !== "tools/list" || (patterns && added.length === 0)) return line;
  const reply = JSON.parse(line) as { readonly result?: { readonly tools?: unknown } };
  const tools = reply.result?.tools;
  if (!Array.isArray(tools)) return line;
  const own = patterns
    ? tools
    : tools.map((tool: Json) =>
        tool.inputSchema === undefined
          ? tool
          : { ...tool, inputSchema: withoutPatterns(tool.inputSchema) },
      );
  return `${JSON.stringify({ ...reply, result: { ...reply.result, tools: [...own, ...added] } })}\n`;
};

const TOO_LATE = {
  isError: true,
  content: [
    {
      type: "text",
      text: "a submission was sent and is not known to be refused: the files of the work no longer change",
    },
  ],
};

/** JSON-RPC errors that say a request was not run: not valid, no such method, wrong params. */
const NOT_RUN: ReadonlyArray<unknown> = [-32600, -32601, -32602];

/**
 * What the broker's answer to a submission (src/mcp/submit.ts) says of the work: it still
 * `runs` (the refusal may be made good), the call was `not run`, or it may be `over`. A
 * refusal with a reason is no way back: `not_running` may follow an acceptance whose answer
 * was lost, and `schema_unmet` ends the execution.
 */
const saidOf = (id: unknown, lines: ReadonlyArray<string>): "runs" | "not run" | "over" => {
  const replies = lines
    .map(
      (line) =>
        JSON.parse(line) as {
          readonly id?: unknown;
          readonly error?: { readonly code?: unknown };
          readonly result?: {
            readonly structuredContent?: { readonly accepted?: unknown; readonly reason?: unknown };
          } | null;
        } | null,
    )
    .filter((reply) => id !== undefined && reply?.id === id);
  const [reply] = replies;
  if (replies.length !== 1) return "over";
  // Both an error and a result is no answer of JSON-RPC: neither is believed.
  if (reply?.error !== undefined && reply.result !== undefined) return "over";
  if (NOT_RUN.includes(reply?.error?.code)) return "not run";
  const outcome = reply?.result?.structuredContent;
  return outcome?.accepted === false && outcome.reason === undefined ? "runs" : "over";
};

/**
 * Shuts the tools that write once a submission was sent, until it is known that the work was
 * not taken: the tree may be read, or a box stopped, at any moment after that, and a file half
 * written must not be in it. Messages are relayed one at a time, so no call comes between a
 * submission and its answer.
 */
export const workGate = (writable: boolean) => {
  let shut = false;
  return {
    /** The answer to a call that writes too late; undefined for any other. */
    refusal: (tool: string) =>
      writable && shut && WRITE_TOOLS.some(({ name }) => name === tool) ? TOO_LATE : undefined,
    /** Hears each message that went to the broker, with the lines it was answered with. */
    relayed: (message: Message, lines: ReadonlyArray<string>): void => {
      if (calledTool(message)?.name.startsWith("submit_") !== true) return;
      const said = saidOf(message.id, lines);
      // A call that was not run says nothing of one before it.
      if (said !== "not run") shut = said === "over";
    },
  };
};

/**
 * What the bridge writes for one relayed message, and the session after it:
 * every message of a JSON or SSE answer as a line; for a request whose POST
 * failed, a JSON-RPC error with its id; nothing for a failed notification.
 */
export const interpretAnswer = (
  message: Message,
  answer: Answer | { readonly failed: string },
  session: Session,
): { readonly lines: ReadonlyArray<string>; readonly session: Session } => {
  const isRequest = message.id !== undefined && message.method !== undefined;
  if ("failed" in answer || answer.status >= 400) {
    const reason =
      "failed" in answer
        ? `broker unreachable: ${answer.failed}`
        : `broker answered HTTP ${answer.status}`;
    return { lines: isRequest ? [errorLine(message.id, -32603, reason)] : [], session };
  }
  const body = answer.body.trim();
  const payloads = answer.type.startsWith("text/event-stream")
    ? parseSse(answer.body)
    : body === ""
      ? []
      : [body];
  let next = answer.sessionId === undefined ? session : { ...session, sessionId: answer.sessionId };
  const lines = payloads.map((payload) => {
    const reply = JSON.parse(payload) as { result?: { protocolVersion?: unknown } };
    if (message.method === "initialize" && typeof reply.result?.protocolVersion === "string") {
      next = { ...next, protocolVersion: reply.result.protocolVersion };
    }
    return `${JSON.stringify(reply)}\n`;
  });
  return { lines, session: next };
};

// mutator-disable: stdio and socket plumbing — decisions live in interpretAnswer; covered by mcp-bridge.test.ts and broker-path.test.ts (real sockets)
const post = (socket: string, headers: Record<string, string>, body: string) =>
  new Promise<Answer>((resolve, reject) => {
    const req = request({ socketPath: socket, path: "/mcp", method: "POST", headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => {
        const id = res.headers["mcp-session-id"];
        resolve({
          status: res.statusCode ?? 0,
          type: res.headers["content-type"] ?? "",
          sessionId: typeof id === "string" ? id : undefined,
          body: text,
        });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });

export const runBridge = async (options: {
  readonly socket: string;
  readonly token: string;
  readonly input: Readable;
  readonly output: Writable;
  /** The work tree, for a CLI that is to read it through the bridge. */
  readonly files?: string | undefined;
  /** Whether it may change the work tree too. */
  readonly filesWritable?: boolean | undefined;
  /** false: the broker's tools are listed without the patterns of their schemas. */
  readonly patterns?: boolean | undefined;
}): Promise<void> => {
  const writable = options.filesWritable === true;
  const files = options.files === undefined ? undefined : fileTools(options.files, { writable });
  const listing = {
    patterns: options.patterns !== false,
    added: files === undefined ? [] : fileToolsOf(writable),
  };
  const gate = workGate(writable);
  let session: Session = {};
  for await (const line of createInterface({ input: options.input, crlfDelay: Infinity })) {
    if (line.trim() === "") continue;
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      options.output.write(errorLine(null, -32700, "parse error"));
      continue;
    }
    const called = files === undefined ? undefined : calledTool(message);
    const result =
      called === undefined
        ? undefined
        : (gate.refusal(called.name) ?? files?.(called.name, called.args));
    if (result !== undefined) {
      if (message.id !== undefined)
        options.output.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
      continue;
    }
    const answer = await post(options.socket, bridgeHeaders(options.token, session), line).catch(
      (cause: unknown) => ({ failed: String(cause) }),
    );
    const relayed = interpretAnswer(message, answer, session);
    session = relayed.session;
    gate.relayed(message, relayed.lines);
    for (const out of relayed.lines) options.output.write(listedFor(message, out, listing));
  }
};

if (import.meta.main) {
  const patterns = process.argv[2] !== "--no-patterns";
  const [socket, files, write] = process.argv.slice(patterns ? 2 : 3);
  const { FCK_BROKER_TOKEN, FCK_BROKER_TOKEN_FILE: path } = process.env;
  // Its own environment may be read by other boxes; a file of the box's HOME may not.
  const token = path === undefined ? FCK_BROKER_TOKEN : readFileSync(path, "utf8");
  if (socket === undefined || token === undefined || token === "") {
    process.stderr.write(
      "usage: FCK_BROKER_TOKEN=<capability> mcp-bridge.ts [--no-patterns] <broker socket> [<work tree> [write]]\n",
    );
    process.exit(64);
  }
  await runBridge({
    socket,
    token,
    files,
    filesWritable: write === "write",
    patterns,
    input: process.stdin,
    output: process.stdout,
  });
}
// mutator-enable
