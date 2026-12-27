import { randomUUID } from "node:crypto";
import { Data, Effect } from "effect";
import type { RunState } from "../reducer/types.ts";
import type { DurableEvent } from "../schema/types.ts";
import {
  type AcceptedCommand,
  type GateAnswerInput,
  type GateCard,
  isGateView,
  isRecord,
  type RunSnapshot,
  type SurfaceAdapter,
} from "./types.ts";

type SurfaceHttpCode =
  | "invalid_url"
  | "invalid_token"
  | "invalid_header"
  | "unauthorized"
  | "bad_request"
  | "not_found"
  | "conflict"
  | "http_error"
  | "network_error"
  | "invalid_response";

/** Structured error raised by the FactoryApi HTTP surface client. */
export class SurfaceHttpError extends Data.TaggedError("SurfaceHttpError")<{
  readonly code: SurfaceHttpCode;
  readonly status?: number;
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** Thin Effect client over FactoryApi, implementing SurfaceAdapter plus cancelRun. */
export interface FactoryHttpClient extends SurfaceAdapter<SurfaceHttpError> {
  readonly cancelRun: (
    runId: string,
    idempotencyKey?: string,
  ) => Effect.Effect<AcceptedCommand, SurfaceHttpError>;
  /** The first `count` events of a run's log. */
  readonly fetchLog: (
    runId: string,
    count: number,
  ) => Effect.Effect<ReadonlyArray<DurableEvent>, SurfaceHttpError>;
}

interface FactoryHttpClientOptions {
  readonly baseUrl: string;
  readonly token: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly present?: (card: GateCard) => Effect.Effect<void, SurfaceHttpError>;
  readonly onWarning?: (message: string) => void;
}

const PRINTABLE_TOKEN = /^[!-~]+$/;
const PRINTABLE_HEADER = /^[!-~]{1,256}$/;

const fail = (
  code: SurfaceHttpCode,
  message: string,
  extra?: { readonly status?: number; readonly cause?: unknown },
) => Effect.fail(new SurfaceHttpError({ code, message, ...extra }));

const isLoopbackHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" || host === "::1" || host === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(host)
  );
};

/** Whether `baseUrl` sends bearer tokens over plain HTTP to a non-loopback host. */
export const isInsecureRemoteHttp = (baseUrl: string): boolean => {
  try {
    const parsed = new URL(baseUrl);
    return parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
};

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
};

const parseBaseUrl = (baseUrl: string): Effect.Effect<URL, SurfaceHttpError> => {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return fail("invalid_url", "invalid FactoryApi URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    return fail("invalid_url", `FactoryApi URL must use http: or https:, not '${parsed.protocol}'`);
  if (parsed.username !== "" || parsed.password !== "")
    return fail("invalid_url", "FactoryApi URL must not embed credentials");
  return Effect.succeed(parsed);
};

const checkSegment = (name: string, value: string): Effect.Effect<string, SurfaceHttpError> =>
  value.length > 0 && value !== "." && value !== ".." && !hasControlChar(value)
    ? Effect.succeed(encodeURIComponent(value))
    : fail(
        "invalid_url",
        `${name} must be a non-empty identifier without '.'/'..' or control characters`,
      );

const STATUS_CODES: Readonly<Record<number, SurfaceHttpCode>> = {
  400: "bad_request",
  401: "unauthorized",
  404: "not_found",
  409: "conflict",
};

/** Builds a validated Effect HTTP client for `FactoryApi`. */
export const createFactoryHttpClient = (
  options: FactoryHttpClientOptions,
): Effect.Effect<FactoryHttpClient, SurfaceHttpError> =>
  Effect.gen(function* () {
    const base = yield* parseBaseUrl(options.baseUrl);
    if (!PRINTABLE_TOKEN.test(options.token))
      return yield* fail("invalid_token", "owner token must be non-empty printable ASCII");
    if (base.protocol === "http:" && !isLoopbackHost(base.hostname)) {
      options.onWarning?.(
        `warning: sending owner bearer token over plain HTTP to non-loopback host '${base.hostname}'`,
      );
    }
    const fetchImpl = options.fetch ?? globalThis.fetch;
    const prefix = `${base.origin}${base.pathname.replace(/\/$/, "")}`;

    const requestJson = (
      method: "GET" | "POST",
      path: string,
      opts?: { readonly idempotencyKey?: string; readonly body?: unknown },
    ): Effect.Effect<unknown, SurfaceHttpError> =>
      Effect.gen(function* () {
        const headers: Record<string, string> = {
          authorization: `Bearer ${options.token}`,
          accept: "application/json",
        };
        if (opts?.idempotencyKey !== undefined) {
          if (!PRINTABLE_HEADER.test(opts.idempotencyKey))
            return yield* fail("invalid_header", "Idempotency-Key must be 1-256 printable ASCII");
          headers["idempotency-key"] = opts.idempotencyKey;
        }
        const hasBody = opts?.body !== undefined;
        if (hasBody) headers["content-type"] = "application/json";
        const response = yield* Effect.tryPromise({
          try: () =>
            fetchImpl(`${prefix}${path}`, {
              method,
              headers,
              ...(hasBody ? { body: JSON.stringify(opts.body) } : {}),
            }),
          catch: (cause) =>
            new SurfaceHttpError({
              code: "network_error",
              message: `${method} ${path} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
              cause,
            }),
        });
        const text = yield* Effect.tryPromise({
          try: () => response.text(),
          catch: (cause) =>
            new SurfaceHttpError({
              code: "network_error",
              status: response.status,
              message: `failed to read response body for ${method} ${path}`,
              cause,
            }),
        });
        if (!response.ok) {
          const detail = text.trim();
          return yield* fail(
            STATUS_CODES[response.status] ?? "http_error",
            `${method} ${path} returned HTTP ${response.status}${detail === "" ? "" : `: ${detail.slice(0, 200)}`}`,
            { status: response.status },
          );
        }
        return yield* Effect.try({
          try: () => JSON.parse(text) as unknown,
          catch: (cause) =>
            new SurfaceHttpError({
              code: "invalid_response",
              status: response.status,
              message: `${method} ${path} returned non-JSON body`,
              cause,
            }),
        });
      });

    const decodeAccepted = (
      raw: unknown,
      path: string,
    ): Effect.Effect<AcceptedCommand, SurfaceHttpError> =>
      isRecord(raw) && typeof raw.runId === "string" && typeof raw.seq === "number"
        ? Effect.succeed({ runId: raw.runId, seq: raw.seq })
        : fail("invalid_response", `${path} returned an unexpected acceptance payload`);

    return {
      presentGate: options.present ?? (() => Effect.void),
      fetchSnapshot: (runId): Effect.Effect<RunSnapshot, SurfaceHttpError> =>
        Effect.gen(function* () {
          const path = `/runs/${yield* checkSegment("runId", runId)}/snapshot`;
          const raw = yield* requestJson("GET", path);
          if (
            !isRecord(raw) ||
            typeof raw.asOfSeq !== "number" ||
            !isRecord(raw.state) ||
            typeof raw.state.runId !== "string" ||
            !isRecord(raw.state.gates) ||
            !Object.values(raw.state.gates).every(isGateView)
          ) {
            return yield* fail("invalid_response", `${path} returned an unexpected snapshot`);
          }
          return { asOfSeq: raw.asOfSeq, state: raw.state as unknown as RunState };
        }),
      submitGateAnswer: (answer: GateAnswerInput) =>
        Effect.gen(function* () {
          const path = `/gates/${yield* checkSegment("gateId", answer.gateId)}/answer`;
          const { gateId: _g, idempotencyKey, ...rest } = answer;
          const body = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
          const raw = yield* requestJson("POST", path, {
            idempotencyKey: idempotencyKey ?? randomUUID(),
            body,
          });
          return yield* decodeAccepted(raw, path);
        }),
      fetchLog: (runId, count) =>
        Effect.gen(function* () {
          const path = `/runs/${yield* checkSegment("runId", runId)}/events`;
          return yield* Effect.tryPromise({
            try: async (signal) => {
              const response = await fetchImpl(`${prefix}${path}?after=0`, {
                headers: { authorization: `Bearer ${options.token}`, accept: "text/event-stream" },
                signal,
              });
              if (!response.ok || response.body === null)
                throw new Error(`HTTP ${response.status}`);
              // The stream stays open after the last event, so it is left once there are enough.
              const log: Array<DurableEvent> = [];
              let rest = "";
              for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
                const frames = `${rest}${chunk}`.split("\n\n");
                rest = frames.pop()!;
                for (const frame of frames)
                  for (const line of frame.split("\n"))
                    if (line.startsWith("data:") && log.length < count)
                      log.push(JSON.parse(line.slice(5)) as DurableEvent);
                if (log.length >= count) break;
              }
              return log;
            },
            catch: (cause) =>
              new SurfaceHttpError({
                code: "network_error",
                message: `GET ${path} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
                cause,
              }),
          });
        }),
      cancelRun: (runId, idempotencyKey = randomUUID()) =>
        Effect.gen(function* () {
          const path = `/runs/${yield* checkSegment("runId", runId)}/cancel`;
          return yield* decodeAccepted(yield* requestJson("POST", path, { idempotencyKey }), path);
        }),
    };
  });
