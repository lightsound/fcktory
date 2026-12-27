import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { Data, Effect } from "effect";
import { WHOLE_KEY } from "../sandbox/claude/secret-scan.ts";

const DEFAULT_API_BASE_URL = "https://api.github.com";
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_PRIVATE_KEY_BYTES = 64 * 1024;
const MAX_API_RESPONSE_BYTES = 2 * 1024 * 1024;
const POSITIVE_ID_PATTERN = /^[1-9][0-9]{0,18}$/;
const GITHUB_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

type GitHubAppErrorCode =
  | "invalid_config"
  | "invalid_key"
  | "redirect_refused"
  | "http_failed"
  | "invalid_response";

/** Typed failure for GitHub App configuration, PEM key loading, JWT signing, or token exchange. */
export class GitHubAppError extends Data.TaggedError("GitHubAppError")<{
  readonly code: GitHubAppErrorCode;
  readonly message: string;
}> {}

interface GitHubAppConfig {
  readonly appId: number | string;
  readonly installationId: number | string;
  readonly privateKeyFile: string;
  readonly apiBaseUrl?: string;
  readonly repository?: string;
  readonly timeoutMs?: number;
  readonly nowSec?: () => number;
}

interface InstallationToken {
  readonly token: string;
  readonly expiresAt?: string;
}

interface BoundedFetchOptions {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly secrets?: ReadonlyArray<string>;
}

interface BoundedFetchResponse {
  readonly status: number;
  readonly text: string;
}

const fail = (code: GitHubAppErrorCode, message: string) =>
  Effect.fail(new GitHubAppError({ code, message }));

/** Returns true if `value` contains any ASCII control character (or space when `disallowSpace`). */
export const hasControlChar = (value: string, disallowSpace = false): boolean => {
  const max = disallowSpace ? 0x20 : 0x1f;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= max || code === 0x7f) return true;
  }
  return false;
};

/** Validates a GitHub owner or repository name segment (rejecting path traversal and special chars). */
export const isValidGitHubSegment = (value: string): boolean =>
  typeof value === "string" &&
  value.isWellFormed() &&
  GITHUB_SEGMENT_PATTERN.test(value) &&
  value !== "." &&
  value !== "..";

/** Validates a positive safe integer or decimal string identifier (`appId` / `installationId`). */
export const parsePositiveNumericId = (value: unknown): string | undefined => {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 1 ? String(value) : undefined;
  }
  return typeof value === "string" && POSITIVE_ID_PATTERN.test(value) ? value : undefined;
};

/**
 * Hides each PEM block, from a BEGIN to the first END behind it. What stands behind the last END
 * is not looked at: each BEGIN there would be read to the end of the text for nothing.
 */
const withoutBlocks = (text: string): string => {
  let end = 0;
  // The dashes behind one END may be those before the next.
  for (const { 0: line, index } of text.matchAll(/-----END [A-Z0-9 ]+(?=-----)/g))
    end = index + line.length + "-----".length;
  const blocks = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g;
  return text.slice(0, end).replace(blocks, "[REDACTED_KEY]") + text.slice(end);
};

/** Scrubs known secrets, PEM blocks, JWTs, Bearer/Basic headers, and GitHub tokens from strings. */
export const redactShipped = (text: string, secrets: ReadonlyArray<string> = []): string => {
  let out = text;
  for (const secret of secrets) {
    if (secret.length >= 4) out = out.replaceAll(secret, "[REDACTED]");
  }
  out = withoutBlocks(out.replace(WHOLE_KEY, "[REDACTED_KEY]"))
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]")
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|v1\.[0-9a-f]{40})\b/g,
      "[REDACTED_TOKEN]",
    )
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]");
  return out.length > 512 ? `${out.slice(0, 512)}…` : out;
};

/**
 * Validates a GitHub API base/GraphQL URL: HTTPS only, except explicit loopback HTTP
 * (`127.0.0.1`, `localhost`, `[::1]`) for local mock testing. Rejects userinfo and control chars.
 */
export const validateGitHubApiUrl = (
  raw: string,
  label = "apiBaseUrl",
): Effect.Effect<string, GitHubAppError> => {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    !raw.isWellFormed() ||
    hasControlChar(raw, true)
  ) {
    return fail(
      "invalid_config",
      `${label} must be a valid URL without whitespace or control chars`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return fail("invalid_config", `${label} is not a valid URL`);
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return fail("invalid_config", `${label} must not contain credentials, query, or fragment`);
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === "https:") {
    if (host.length === 0) return fail("invalid_config", `${label} must include a hostname`);
  } else if (parsed.protocol === "http:") {
    if (!LOOPBACK_HOSTS.has(host)) {
      return fail("invalid_config", `${label} forbids plaintext http:// for host '${host}'`);
    }
  } else {
    return fail("invalid_config", `${label} must use https:// (or loopback http:// for tests)`);
  }
  return Effect.succeed(`${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`);
};

const keyErr = (message: string) => new GitHubAppError({ code: "invalid_key", message });

const readBoundedRegularKey = (file: string): Effect.Effect<KeyObject, GitHubAppError> =>
  Effect.try({
    try: () => {
      if (
        typeof file !== "string" ||
        file.length === 0 ||
        !file.isWellFormed() ||
        hasControlChar(file)
      ) {
        throw keyErr("privateKeyFile must be a valid file path");
      }
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let pem: string;
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) throw keyErr("privateKeyFile must be a regular file");
        // Control-plane secret: must be owned by this user with no group/other permissions (0600 or stricter).
        const uid = process.getuid?.();
        if ((stat.mode & 0o077) !== 0 || (uid !== undefined && stat.uid !== uid)) {
          throw keyErr(
            "privateKeyFile must be owned by this user with mode 0600 (no group/other access)",
          );
        }
        if (stat.size <= 0 || stat.size > MAX_PRIVATE_KEY_BYTES) {
          throw keyErr(`privateKeyFile size must be between 1 and ${MAX_PRIVATE_KEY_BYTES} bytes`);
        }
        const chunks: Array<Buffer> = [];
        let total = 0;
        const buf = Buffer.allocUnsafe(8192);
        for (;;) {
          const n = readSync(fd, buf, 0, buf.length, null);
          if (n === 0) break;
          total += n;
          if (total > MAX_PRIVATE_KEY_BYTES) {
            throw keyErr(`privateKeyFile exceeds ${MAX_PRIVATE_KEY_BYTES} bytes`);
          }
          chunks.push(Buffer.from(buf.subarray(0, n)));
        }
        pem = Buffer.concat(chunks, total).toString("utf8");
      } finally {
        closeSync(fd);
      }
      if (
        !pem.includes("-----BEGIN RSA PRIVATE KEY-----") &&
        !pem.includes("-----BEGIN PRIVATE KEY-----")
      ) {
        throw keyErr("privateKeyFile must contain a PKCS#1 or PKCS#8 PEM private key");
      }
      let key: KeyObject;
      try {
        key = createPrivateKey({ key: pem, format: "pem" });
      } catch {
        throw keyErr("privateKeyFile could not be parsed as a PEM private key");
      }
      if (key.asymmetricKeyType !== "rsa") {
        throw keyErr("privateKeyFile must be an RSA private key for RS256 JWT signing");
      }
      return key;
    },
    catch: (error) => {
      if (error instanceof GitHubAppError) return error;
      const code = (error as { readonly code?: string } | null)?.code;
      const hint =
        code === "ELOOP"
          ? "privateKeyFile must not be a symlink"
          : code === "ENOENT"
            ? "privateKeyFile does not exist"
            : code === "EACCES"
              ? "privateKeyFile is not readable"
              : "failed to read privateKeyFile";
      return keyErr(hint);
    },
  });

/** Verifies that `file` is a regular, 0600, non-symlink, <= 64 KiB PKCS#1 or PKCS#8 RSA key. */
export const validatePrivateKeyFile = (file: string): Effect.Effect<void, GitHubAppError> =>
  Effect.asVoid(readBoundedRegularKey(file));

/**
 * Generates an RS256 GitHub App JWT (`iss`, `iat: now - 60`, `exp: now + 540`) from a
 * verified regular 0600 PKCS#1 or PKCS#8 RSA private key file.
 */
export const createGitHubAppJwt = (
  config: Pick<GitHubAppConfig, "appId" | "privateKeyFile" | "nowSec">,
): Effect.Effect<string, GitHubAppError> =>
  Effect.gen(function* () {
    const appId = parsePositiveNumericId(config.appId);
    if (appId === undefined) {
      return yield* fail("invalid_config", "appId must be a positive numeric id");
    }
    const key = yield* readBoundedRegularKey(config.privateKeyFile);
    const now = config.nowSec !== undefined ? config.nowSec() : Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(now) || now < 60) {
      return yield* fail("invalid_config", "clock timestamp must be valid Unix epoch seconds");
    }
    return yield* Effect.try({
      try: () => {
        const b64 = (obj: unknown) =>
          Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
        const signingInput = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iat: now - 60, exp: now + 540, iss: appId })}`;
        const signer = createSign("RSA-SHA256");
        signer.update(signingInput);
        signer.end();
        return `${signingInput}.${signer.sign(key).toString("base64url")}`;
      },
      catch: () => keyErr("failed to sign GitHub App RS256 JWT"),
    });
  });

/**
 * Bounded HTTP fetch that disables redirects (`redirect: "manual"`), enforces a timeout and
 * response size cap, and scrubs secrets from all failure messages.
 */
export const fetchBoundedText = (
  options: BoundedFetchOptions,
): Effect.Effect<BoundedFetchResponse, GitHubAppError> =>
  Effect.callback<BoundedFetchResponse, GitHubAppError>((resume) => {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxBytes = options.maxBytes ?? MAX_API_RESPONSE_BYTES;
    const secrets = options.secrets ?? [];
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const run = async () => {
      try {
        const res = await fetch(options.url, {
          method: options.method,
          headers: options.headers,
          ...(options.body === undefined ? {} : { body: options.body }),
          redirect: "manual",
          signal: controller.signal,
        });
        if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
          await res.body?.cancel().catch(() => undefined);
          return resume(fail("redirect_refused", `refused HTTP redirect (status ${res.status})`));
        }
        const declared = Number(res.headers.get("content-length"));
        if (Number.isFinite(declared) && declared > maxBytes) {
          await res.body?.cancel().catch(() => undefined);
          return resume(
            fail("invalid_response", `HTTP response Content-Length exceeds ${maxBytes} bytes`),
          );
        }
        if (res.body === null) return resume(Effect.succeed({ status: res.status, text: "" }));
        const reader = res.body.getReader();
        const chunks: Array<Uint8Array> = [];
        let total = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
              await reader.cancel().catch(() => undefined);
              return resume(
                fail("invalid_response", `HTTP response body exceeds ${maxBytes} bytes`),
              );
            }
            chunks.push(value);
          }
        } finally {
          reader.releaseLock();
        }
        resume(
          Effect.succeed({
            status: res.status,
            text: Buffer.concat(chunks, total).toString("utf8"),
          }),
        );
      } catch (error) {
        if (timedOut) {
          return resume(fail("http_failed", `HTTP request timed out after ${timeoutMs} ms`));
        }
        const raw = error instanceof Error ? error.message : String(error);
        resume(fail("http_failed", `HTTP request failed: ${redactShipped(raw, secrets)}`));
      } finally {
        clearTimeout(timer);
      }
    };

    void run();
    return Effect.sync(() => {
      clearTimeout(timer);
      controller.abort();
    });
  });

/** Exchanges a freshly signed GitHub App RS256 JWT for a short-lived Installation Access Token. */
export const getInstallationAccessToken = (
  config: GitHubAppConfig,
): Effect.Effect<InstallationToken, GitHubAppError> =>
  Effect.gen(function* () {
    const installationId = parsePositiveNumericId(config.installationId);
    if (installationId === undefined) {
      return yield* fail("invalid_config", "installationId must be a positive numeric id");
    }
    if (config.repository !== undefined && !isValidGitHubSegment(config.repository)) {
      return yield* fail("invalid_config", "repository contains invalid characters");
    }
    const apiBaseUrl = yield* validateGitHubApiUrl(config.apiBaseUrl ?? DEFAULT_API_BASE_URL);
    const jwt = yield* createGitHubAppJwt(config);
    const response = yield* fetchBoundedText({
      url: `${apiBaseUrl}/app/installations/${installationId}/access_tokens`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "fcktory-shipper",
        "Content-Type": "application/json",
      },
      body:
        config.repository === undefined
          ? "{}"
          : JSON.stringify({ repositories: [config.repository] }),
      ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
      secrets: [jwt],
    });
    if (response.status < 200 || response.status >= 300) {
      return yield* fail(
        "http_failed",
        `GitHub installation token request failed with status ${response.status}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(response.text);
    } catch {
      return yield* fail(
        "invalid_response",
        "GitHub installation token response is not valid JSON",
      );
    }
    const token =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as { token?: unknown }).token
        : undefined;
    if (typeof token !== "string" || token.length === 0 || hasControlChar(token)) {
      return yield* fail("invalid_response", "GitHub installation token is missing or malformed");
    }
    const expiresAt = (parsed as { expires_at?: unknown }).expires_at;
    return {
      token,
      ...(typeof expiresAt === "string" && expiresAt.length > 0 ? { expiresAt } : {}),
    };
  });
