import { generateKeyPairSync } from "node:crypto";
import * as fs from "node:fs";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { vi } from "vitest";
import {
  createGitHubAppJwt,
  fetchBoundedText,
  getInstallationAccessToken,
  hasControlChar,
  isValidGitHubSegment,
  parsePositiveNumericId,
  redactShipped,
  validateGitHubApiUrl,
  validatePrivateKeyFile,
} from "../../src/ship/github-app.ts";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, fstatSync: vi.fn(fs.fstatSync) };
});

const pem = (kind: "rsa" | "ec") =>
  (kind === "rsa"
    ? generateKeyPairSync("rsa", { modulusLength: 2048 })
    : generateKeyPairSync("ec", { namedCurve: "P-256" })
  ).privateKey;
let dir = "";
let key = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "fck-app-no-"));
  key = file("app.pem", pem("rsa").export({ type: "pkcs8", format: "pem" }));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const file = (name: string, content: string | Buffer, mode = 0o600) => {
  writeFileSync(join(dir, name), content, { mode });
  chmodSync(join(dir, name), mode);
  return join(dir, name);
};

const fetchMock = vi.fn<typeof fetch>();
const real = globalThis.fetch;
beforeEach(() => {
  fetchMock.mockReset().mockRejectedValue(new Error("unexpected request"));
  globalThis.fetch = fetchMock;
});
afterEach(() => {
  globalThis.fetch = real;
  vi.restoreAllMocks();
});
const failureOf = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.result(effect), (r) => (Result.isFailure(r) ? r.failure : undefined));

describe("the shapes a ship lets through", () => {
  it("control characters", () => {
    for (const bad of ["a\u0000", "\u001f", "a\nb", "\u007f"])
      expect(hasControlChar(bad)).toBe(true);
    for (const good of ["", "a b", " ", "~", "é"]) expect(hasControlChar(good)).toBe(false);
    expect(hasControlChar("a b", true)).toBe(true);
    expect(hasControlChar("a!b", true)).toBe(false);
  });

  it("owners and repositories", () => {
    for (const good of ["a", "a-b_c.d", "...", ".github"])
      expect(isValidGitHubSegment(good), good).toBe(true);
    for (const bad of ["", ".", "..", "a/b", "/a", "a?", "%2e", "a b", "a\n", "\ud800"])
      expect(isValidGitHubSegment(bad), bad).toBe(false);
    expect(isValidGitHubSegment(5 as never)).toBe(false);
  });

  it("ids", () => {
    expect([1, "1", "9".repeat(19), 42].map(parsePositiveNumericId)).toEqual([
      "1",
      "1",
      "9".repeat(19),
      "42",
    ]);
    for (const bad of [0, -1, 1.5, 2 ** 53, NaN, "0", "01", "x1", "1x", "1/..", "9".repeat(20)])
      expect(parsePositiveNumericId(bad), String(bad)).toBeUndefined();
    expect(parsePositiveNumericId(["1"])).toBeUndefined();
  });
});

describe("redactShipped", () => {
  const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiIxMjM0NTYifQ.c2lnbmF0dXJlMTIz";
  const hex = "0123456789abcdef".repeat(3).slice(0, 40);
  it("takes out each kind of secret whole, wherever it stands", () => {
    for (const [secret, hidden] of [
      [jwt, "[REDACTED_JWT]"],
      ["eyJabcdefgh.eyJabcdefgh.abcdefgh", "[REDACTED_JWT]"],
      ...["ghp", "gho", "ghu", "ghs", "ghr"].map(
        (p) => [`${p}_abcDEF123456`, "[REDACTED_TOKEN]"] as const,
      ),
      ["ghs_12345678", "[REDACTED_TOKEN]"],
      ["github_pat_11ABCDEFG0_xyz", "[REDACTED_TOKEN]"],
      ["github_pat_12345678", "[REDACTED_TOKEN]"],
      [`v1.${hex}`, "[REDACTED_TOKEN]"],
      ["Bearer abc-DEF_12.3~+/=", "Bearer [REDACTED]"],
      ["basic   abcdefgh", "basic [REDACTED]"],
    ] as const)
      expect(redactShipped(`a ${secret} b ${secret} c`), secret).toBe(`a ${hidden} b ${hidden} c`);
  });

  it("takes out each secret it is told of, unless it is too short to be one", () => {
    expect(redactShipped("1 abcd 2 abcd wxyz", ["abcd", "wxyz"])).toBe(
      "1 [REDACTED] 2 [REDACTED] [REDACTED]",
    );
    expect(redactShipped("an abc", ["abc", ""])).toBe("an abc");
  });

  it("cuts what is long, after it has hidden what is secret", () => {
    expect(redactShipped("x".repeat(512))).toBe("x".repeat(512));
    expect(redactShipped("x".repeat(513))).toBe(`${"x".repeat(512)}…`);
    expect(redactShipped(`${"x".repeat(505)} ${jwt}`)).toBe(`${"x".repeat(505)} [REDAC…`);
  });
});

describe("the URL of the API", () => {
  it.effect("keeps its path, without the slashes behind it", () =>
    Effect.gen(function* () {
      for (const [raw, url] of [
        ["https://api.github.com", "https://api.github.com"],
        ["https://ghe.example/api/v3//", "https://ghe.example/api/v3"],
        ["https://ghe.example/a//b", "https://ghe.example/a//b"],
        ["http://LOCALHOST:80/x/", "http://localhost/x"],
      ] as const)
        expect(yield* validateGitHubApiUrl(raw)).toBe(url);
    }),
  );

  it.effect("carries nothing but a place, and that one over TLS", () =>
    Effect.gen(function* () {
      const plain = "must be a valid URL without whitespace or control chars";
      const bare = "must not contain credentials, query, or fragment";
      for (const [raw, why] of [
        ["", plain],
        [5, plain],
        ["https://a/\ud800", plain],
        ["https://a/ b", plain],
        ["nowhere", "is not a valid URL"],
        ["https://user@a", bare],
        ["https://:pass@a", bare],
        ["https://a/?q", bare],
        ["https://a/#f", bare],
        ["http://a.example", "forbids plaintext http:// for host 'a.example'"],
        ["ftp://a", "must use https:// (or loopback http:// for tests)"],
      ] as const)
        expect(yield* failureOf(validateGitHubApiUrl(raw as string, "x"))).toMatchObject({
          code: "invalid_config",
          message: `x ${why}`,
        });
    }),
  );
});

describe("the app's private key", () => {
  const refused = (path: unknown) => failureOf(validatePrivateKeyFile(path as string));
  const no = (message: string) => ({ code: "invalid_key", message });
  const owned = "privateKeyFile must be owned by this user with mode 0600 (no group/other access)";
  const size = "privateKeyFile size must be between 1 and 65536 bytes";
  const kind = "privateKeyFile must contain a PKCS#1 or PKCS#8 PEM private key";

  it.effect("is a path to a file", () =>
    Effect.gen(function* () {
      for (const path of ["", 5, `${key}\ud800`, `${key}\n`])
        expect(yield* refused(path)).toMatchObject(no("privateKeyFile must be a valid file path"));
      mkdirSync(join(dir, "d"), { mode: 0o700 });
      expect(yield* refused(join(dir, "d"))).toMatchObject(
        no("privateKeyFile must be a regular file"),
      );
      expect(yield* refused(join(dir, "none"))).toMatchObject(no("privateKeyFile does not exist"));
      expect(yield* refused(file("shut.pem", "x", 0))).toMatchObject(
        no("privateKeyFile is not readable"),
      );
      expect(yield* refused(join(key, "x"))).toMatchObject(no("failed to read privateKeyFile"));
    }),
  );

  it.effect("is this user's, and nobody else can open it", () =>
    Effect.gen(function* () {
      const text = pem("rsa").export({ type: "pkcs1", format: "pem" });
      for (const mode of [0o640, 0o604, 0o620, 0o601])
        expect(yield* refused(file("open.pem", text, mode)), mode.toString(8)).toMatchObject(
          no(owned),
        );
      expect(yield* refused(file("ro.pem", text, 0o400))).toBeUndefined();
      const uid = process.getuid!();
      const getuid = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
      expect(yield* refused(key)).toMatchObject(no(owned));
      getuid.mockReturnValue(uid);
      expect(yield* refused(key)).toBeUndefined();
    }),
  );

  it.effect("is an RSA key of a likely size", () =>
    Effect.gen(function* () {
      expect(yield* refused(file("empty.pem", ""))).toMatchObject(no(size));
      expect(yield* refused(file("big.pem", "x".repeat(65_537)))).toMatchObject(no(size));
      expect(yield* refused(file("full.pem", "x".repeat(65_536)))).toMatchObject(no(kind));
      const sec1 = pem("ec").export({ type: "sec1", format: "pem" });
      expect(yield* refused(file("sec1.pem", sec1))).toMatchObject(no(kind));
      const ec = pem("ec").export({ type: "pkcs8", format: "pem" });
      expect(yield* refused(file("ec.pem", ec))).toMatchObject(
        no("privateKeyFile must be an RSA private key for RS256 JWT signing"),
      );
      expect(yield* refused(file("bad.pem", "-----BEGIN PRIVATE KEY-----\nx"))).toMatchObject(
        no("privateKeyFile could not be parsed as a PEM private key"),
      );
    }),
  );

  it.effect("is not read on when it grows past its size after it was measured", () =>
    Effect.gen(function* () {
      const text = pem("rsa").export({ type: "pkcs8", format: "pem" }) as string;
      const path = file("grows.pem", text);
      const measure = vi.mocked(fs.fstatSync).getMockImplementation()!;
      for (const [length, failure] of [
        [65_536, undefined],
        [65_537, no("privateKeyFile exceeds 65536 bytes")],
      ] as const) {
        writeFileSync(path, text);
        vi.mocked(fs.fstatSync).mockImplementationOnce(((fd: number) => {
          const stat = measure(fd);
          appendFileSync(path, "\n".repeat(length - text.length));
          return stat;
        }) as typeof fs.fstatSync);
        const got = yield* refused(path);
        if (failure === undefined) expect(got).toBeUndefined();
        else expect(got).toMatchObject(failure);
      }
    }),
  );
});

describe("the exchange for a token", () => {
  const ask = (over: object = {}) =>
    getInstallationAccessToken({ appId: 1, installationId: 2, privateKeyFile: key, ...over });

  it.effect("is not made for bad ids, a bad repository or a clock that is off", () =>
    Effect.gen(function* () {
      for (const [over, message] of [
        [{ appId: 0 }, "appId must be a positive numeric id"],
        [{ installationId: "2/../3" }, "installationId must be a positive numeric id"],
        [{ repository: "a/b" }, "repository contains invalid characters"],
        [{ nowSec: () => 59 }, "clock timestamp must be valid Unix epoch seconds"],
        [{ nowSec: () => 100.5 }, "clock timestamp must be valid Unix epoch seconds"],
      ] as const)
        expect(yield* failureOf(ask(over))).toMatchObject({ code: "invalid_config", message });
      expect(fetchMock).not.toHaveBeenCalled();
    }),
  );

  it.effect("signs for ten minutes from a minute ago, by the clock in seconds", () =>
    Effect.gen(function* () {
      const claims = (jwt: string) =>
        JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString()) as unknown;
      const make = (nowSec?: () => number) =>
        createGitHubAppJwt({ appId: 1, privateKeyFile: key, ...(nowSec ? { nowSec } : {}) });
      expect(claims(yield* make(() => 60))).toEqual({ iat: 0, exp: 600, iss: "1" });
      vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_999);
      const now = 1_700_000_000;
      expect(claims(yield* make())).toEqual({ iat: now - 60, exp: now + 540, iss: "1" });
    }),
  );

  it.effect("asks one place, once, and follows no redirect", () =>
    Effect.gen(function* () {
      fetchMock.mockResolvedValueOnce(Response.json({ token: "t", expires_at: "" }));
      expect(yield* ask()).toEqual({ token: "t" });
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe("https://api.github.com/app/installations/2/access_tokens");
      expect(init).toMatchObject({ method: "POST", redirect: "manual", body: "{}" });
      const opaque = Response.json({ token: "t" });
      Object.defineProperty(opaque, "type", { value: "opaqueredirect" });
      const status = (code: number) => new Response(null, { status: code });
      for (const res of [opaque, status(300), status(302), status(399)]) {
        fetchMock.mockResolvedValueOnce(res);
        expect((yield* failureOf(ask()))?.code).toBe("redirect_refused");
      }
      fetchMock.mockResolvedValueOnce(Response.json({ token: "t" }, { status: 400 }));
      expect(yield* failureOf(ask())).toMatchObject({
        code: "http_failed",
        message: "GitHub installation token request failed with status 400",
      });
    }),
  );

  it.effect("takes nothing for a token but one line of text", () =>
    Effect.gen(function* () {
      for (const body of [
        null,
        5,
        [],
        Object.assign([], {}),
        {},
        { token: "" },
        { token: 5 },
        { token: "a\nb" },
        { token: "a\u007f" },
      ]) {
        fetchMock.mockResolvedValueOnce(Response.json(body));
        expect(yield* failureOf(ask()), JSON.stringify(body)).toMatchObject({
          code: "invalid_response",
          message: "GitHub installation token is missing or malformed",
        });
      }
    }),
  );

  it.effect("does not say the signed JWT when it fails", () =>
    Effect.gen(function* () {
      fetchMock.mockImplementationOnce(async (_, init) => {
        throw new Error(`no ${new Headers(init?.headers).get("Authorization")!.slice(7)}`);
      });
      expect((yield* failureOf(ask()))?.message).toBe("HTTP request failed: no [REDACTED]");
    }),
  );
});

describe("an answer", () => {
  const get = (over: object = {}) =>
    fetchBoundedText({ url: "https://a", method: "GET", headers: {}, maxBytes: 4, ...over });
  const tooLong = (what: string) => ({
    code: "invalid_response",
    message: `HTTP response ${what} exceeds 4 bytes`,
  });

  it.effect("is read up to its limit, whether it says its length or not", () =>
    Effect.gen(function* () {
      const said = (text: string) =>
        new Response(text, { headers: { "content-length": String(text.length) } });
      for (const make of [said, (text: string) => new Response(text)]) {
        fetchMock.mockResolvedValueOnce(make("1234"));
        expect(yield* get()).toEqual({ status: 200, text: "1234" });
      }
      fetchMock.mockResolvedValueOnce(said("12345"));
      expect(yield* failureOf(get())).toMatchObject(tooLong("Content-Length"));
      fetchMock.mockResolvedValueOnce(new Response("12345"));
      expect(yield* failureOf(get())).toMatchObject(tooLong("body"));
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
      expect(yield* get()).toEqual({ status: 204, text: "" });
    }),
  );

  it.effect("is not waited for past its time", () =>
    Effect.gen(function* () {
      fetchMock.mockImplementationOnce(
        (_, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      );
      expect(yield* failureOf(get({ timeoutMs: 20 }))).toMatchObject({
        code: "http_failed",
        message: "HTTP request timed out after 20 ms",
      });
    }),
  );
});
