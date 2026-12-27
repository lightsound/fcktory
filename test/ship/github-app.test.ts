import { createVerify, generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import {
  createGitHubAppJwt,
  getInstallationAccessToken,
  redactShipped,
  validateGitHubApiUrl,
} from "../../src/ship/github-app.ts";

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage["headers"];
  readonly body: string;
}

const readBody = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });

const startServer = (
  handler: (req: RecordedRequest, res: ServerResponse) => void,
): Promise<{
  readonly baseUrl: string;
  readonly requests: Array<RecordedRequest>;
  readonly close: () => Promise<void>;
}> =>
  new Promise((resolve, reject) => {
    const requests: Array<RecordedRequest> = [];
    const server = createServer((req, res) => {
      void readBody(req).then((body) => {
        const rec: RecordedRequest = {
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          body,
        };
        requests.push(rec);
        handler(rec, res);
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });

const verifyRs256Jwt = (jwt: string, publicKeyPem: string) => {
  const parts = jwt.split(".");
  expect(parts).toHaveLength(3);
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
  const header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
  const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  const valid = verifier.verify(publicKeyPem, Buffer.from(sigB64, "base64url"));
  expect(valid).toBe(true);
  return { header, payload };
};

let dir = "";
let pkcs1Path = "";
let pkcs8Path = "";
let publicKeyPem = "";
let pkcs1Pem = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fck-gh-app-"));
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  pkcs1Pem = pair.privateKey.export({ type: "pkcs1", format: "pem" }).toString();
  const pkcs8Pem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  publicKeyPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
  pkcs1Path = join(dir, "app-pkcs1.pem");
  pkcs8Path = join(dir, "app-pkcs8.pem");
  writeFileSync(pkcs1Path, pkcs1Pem, { mode: 0o600 });
  writeFileSync(pkcs8Path, pkcs8Pem, { mode: 0o600 });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("GitHub App JWT signing and Installation Access Token", () => {
  it.effect("signs valid RS256 JWTs for both PKCS#1 and PKCS#8 keys with iss/iat/exp claims", () =>
    Effect.gen(function* () {
      const now = 1_700_000_000;
      const jwt1 = yield* createGitHubAppJwt({
        appId: 123456,
        privateKeyFile: pkcs1Path,
        nowSec: () => now,
      });
      const verified1 = verifyRs256Jwt(jwt1, publicKeyPem);
      expect(verified1.header).toEqual({ alg: "RS256", typ: "JWT" });
      expect(verified1.payload).toEqual({
        iss: "123456",
        iat: now - 60,
        exp: now + 540,
      });

      const jwt8 = yield* createGitHubAppJwt({
        appId: "987654",
        privateKeyFile: pkcs8Path,
        nowSec: () => now,
      });
      const verified8 = verifyRs256Jwt(jwt8, publicKeyPem);
      expect(verified8.header).toEqual({ alg: "RS256", typ: "JWT" });
      expect(verified8.payload).toEqual({
        iss: "987654",
        iat: now - 60,
        exp: now + 540,
      });
    }),
  );

  it.effect("fetches a scoped installation access token from a loopback HTTP mock server", () =>
    Effect.gen(function* () {
      const srv = yield* Effect.promise(() =>
        startServer((_req, res) => {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              token: "ghs_testInstallationTokenSecret999",
              expires_at: "2026-12-21T19:00:00Z",
            }),
          );
        }),
      );
      try {
        const result = yield* getInstallationAccessToken({
          appId: 42,
          installationId: 777,
          privateKeyFile: pkcs8Path,
          apiBaseUrl: srv.baseUrl,
          repository: "my-repo",
        });
        expect(result.token).toBe("ghs_testInstallationTokenSecret999");
        expect(result.expiresAt).toBe("2026-12-21T19:00:00Z");
        expect(srv.requests).toHaveLength(1);
        const sent = srv.requests[0]!;
        expect(sent.method).toBe("POST");
        expect(sent.url).toBe("/app/installations/777/access_tokens");
        expect(sent.headers.accept).toBe("application/vnd.github+json");
        const auth = String(sent.headers.authorization ?? "");
        expect(auth.startsWith("Bearer ")).toBe(true);
        verifyRs256Jwt(auth.slice("Bearer ".length), publicKeyPem);
        expect(JSON.parse(sent.body)).toEqual({ repositories: ["my-repo"] });
      } finally {
        yield* Effect.promise(() => srv.close());
      }
    }),
  );

  it.effect("refuses 302 redirects without forwarding the Authorization header", () =>
    Effect.gen(function* () {
      const trap = yield* Effect.promise(() =>
        startServer((_req, res) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ token: "ghs_shouldNeverReachHere" }));
        }),
      );
      const api = yield* Effect.promise(() =>
        startServer((_req, res) => {
          res.writeHead(302, { location: `${trap.baseUrl}/steal` });
          res.end();
        }),
      );
      try {
        const outcome = yield* Effect.result(
          getInstallationAccessToken({
            appId: 42,
            installationId: 777,
            privateKeyFile: pkcs1Path,
            apiBaseUrl: api.baseUrl,
          }),
        );
        expect(Result.isFailure(outcome)).toBe(true);
        if (Result.isFailure(outcome)) {
          expect(outcome.failure.code).toBe("redirect_refused");
        }
        expect(trap.requests).toHaveLength(0);
      } finally {
        yield* Effect.promise(() => api.close());
        yield* Effect.promise(() => trap.close());
      }
    }),
  );

  it.effect("rejects non-loopback http URLs, userinfo URLs, control chars, and symlink keys", () =>
    Effect.gen(function* () {
      for (const badUrl of [
        "http://api.github.com",
        "http://10.0.0.1:8080",
        "http://0.0.0.0:8080",
        "https://user:pass@api.github.com",
        "https://api.github.com\nEvil: header",
        "file:///etc/passwd",
        "javascript:alert(1)",
      ]) {
        const r = yield* Effect.result(validateGitHubApiUrl(badUrl));
        expect(Result.isFailure(r), `expected rejection for ${badUrl}`).toBe(true);
      }

      for (const goodUrl of [
        "https://api.github.com",
        "http://127.0.0.1:8443",
        "http://localhost:8443",
        "http://[::1]:8443",
      ]) {
        const r = yield* Effect.result(validateGitHubApiUrl(goodUrl));
        expect(Result.isSuccess(r), `expected acceptance for ${goodUrl}`).toBe(true);
      }

      const linkPath = join(dir, "key-link.pem");
      symlinkSync(pkcs1Path, linkPath);
      const symRes = yield* Effect.result(
        createGitHubAppJwt({ appId: 1, privateKeyFile: linkPath }),
      );
      expect(Result.isFailure(symRes)).toBe(true);
      if (Result.isFailure(symRes)) {
        expect(symRes.failure.code).toBe("invalid_key");
      }

      const hugePath = join(dir, "huge.pem");
      writeFileSync(hugePath, "A".repeat(64 * 1024 + 1), { mode: 0o600 });
      const hugeRes = yield* Effect.result(
        createGitHubAppJwt({ appId: 1, privateKeyFile: hugePath }),
      );
      expect(Result.isFailure(hugeRes)).toBe(true);

      // Group/world-readable key (0644) must be rejected like control-plane tokens.
      const loosePath = join(dir, "loose.pem");
      writeFileSync(loosePath, pkcs1Pem, { mode: 0o644 });
      chmodSync(loosePath, 0o644);
      const looseRes = yield* Effect.result(
        createGitHubAppJwt({ appId: 1, privateKeyFile: loosePath }),
      );
      expect(Result.isFailure(looseRes)).toBe(true);
      if (Result.isFailure(looseRes)) {
        expect(looseRes.failure.code).toBe("invalid_key");
        expect(looseRes.failure.message).toContain("0600");
      }
    }),
  );

  it.effect("redactShipped scrubs explicit tokens, Basic/Bearer auth, JWTs, and PEM blocks", () =>
    Effect.sync(() => {
      const sample = [
        "fatal: failed with ghs_SecretToken1234567890",
        "Authorization: Basic eC1hY2Nlc3MtdG9rZW46c2VjcmV0",
        "Authorization: Bearer eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiIxIn0.c2lnbmF0dXJlMTIz",
        pkcs1Pem,
        "custom=MySecretMarker999",
      ].join(" ");
      const scrubbed = redactShipped(sample, ["MySecretMarker999"]);
      expect(scrubbed).not.toContain("ghs_SecretToken1234567890");
      expect(scrubbed).not.toContain("eC1hY2Nlc3MtdG9rZW46c2VjcmV0");
      expect(scrubbed).not.toContain("eyJhbGciOiJSUzI1NiJ9");
      expect(scrubbed).not.toContain("BEGIN RSA PRIVATE KEY");
      expect(scrubbed).not.toContain("MySecretMarker999");
    }),
  );

  it.effect("redactShipped takes out a private key whose end is missing, and all after it", () =>
    Effect.sync(() => {
      const lines = pkcs1Pem.trim().split("\n");
      for (const cut of [lines.slice(0, 1), lines.slice(0, 3), lines.slice(0, -1)])
        expect(redactShipped(["a", ...cut, "after"].join("\n"))).toBe("a\n[REDACTED_KEY]");
      const other = [...lines.slice(0, -1), "-----END CERTIFICATE-----", "after"].join("\n");
      expect(redactShipped(other)).toBe("[REDACTED_KEY]");
      expect(redactShipped(["a", ...lines, "b"].join("\n"))).toBe("a\n[REDACTED_KEY]\nb");
      // Another block goes to its end, as ever.
      const block = "-----BEGIN X509 CRL-----\nabc\n-----END X509 CRL-----";
      expect(redactShipped(`a ${block} b`)).toBe("a [REDACTED_KEY] b");
    }),
  );

  it("redactShipped takes out every private key, one whose end is missing after a whole one too", () => {
    const lines = pkcs1Pem.trim().split("\n");
    expect(redactShipped(["a", ...lines, "b", ...lines.slice(0, 3)].join("\n"))).toBe(
      "a\n[REDACTED_KEY]\nb\n[REDACTED_KEY]",
    );
  });

  it("redactShipped takes out no words of its own where it is given no secrets", () => {
    const text = "Stryker was here! nothing to hide";
    expect(redactShipped(text)).toBe(text);
  });

  it("redactShipped looks for the end of a block once, however many begin", () => {
    const text = "-----BEGIN CERTIFICATE-----\n".repeat((1 << 20) / 28);
    const before = process.cpuUsage();
    expect(redactShipped(text)).toBe(`${text.slice(0, 512)}…`);
    expect(process.cpuUsage(before).user / 1000).toBeLessThan(1000);
    const [a, b] = ["A", "B 2"].map((x) => `-----BEGIN ${x}-----\nx\n-----END ${x}-----`);
    expect(redactShipped(`1 ${a} 2 -----END C----- ${b} 3 -----BEGIN D----- 4`)).toBe(
      "1 [REDACTED_KEY] 2 -----END C----- [REDACTED_KEY] 3 -----BEGIN D----- 4",
    );
    // Lines that share their dashes.
    expect(redactShipped("-----BEGIN X-----END A-----END B----- 1")).toBe("[REDACTED_KEY] 1");
  });

  it.effect("never leaks private key fragments, JWTs, or tokens on 401/500 or key errors", () =>
    Effect.gen(function* () {
      const secretFragment = pkcs1Pem.split("\n")[2]!;
      const leakedToken = "ghs_EchoedByBrokenUpstreamServerXYZ123456";
      let capturedJwt = "";
      const srv = yield* Effect.promise(() =>
        startServer((req, res) => {
          capturedJwt = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
          res.writeHead(401, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              message: `Bad credentials for ${capturedJwt} and ${leakedToken} and ${secretFragment}`,
            }),
          );
        }),
      );
      try {
        const res401 = yield* Effect.result(
          getInstallationAccessToken({
            appId: 42,
            installationId: 777,
            privateKeyFile: pkcs1Path,
            apiBaseUrl: srv.baseUrl,
          }),
        );
        expect(Result.isFailure(res401)).toBe(true);
        if (Result.isFailure(res401)) {
          expect(res401.failure.message).not.toContain(capturedJwt);
          expect(res401.failure.message).not.toContain(leakedToken);
          expect(res401.failure.message).not.toContain(secretFragment);
        }
      } finally {
        yield* Effect.promise(() => srv.close());
      }

      const badKeyPath = join(dir, "bad.pem");
      const badMarker = "SUPER_SECRET_KEY_BODY_MARKER_987654321";
      writeFileSync(
        badKeyPath,
        `-----BEGIN PRIVATE KEY-----\n${badMarker}\n-----END PRIVATE KEY-----\n`,
        { mode: 0o600 },
      );
      const badKeyRes = yield* Effect.result(
        createGitHubAppJwt({ appId: 42, privateKeyFile: badKeyPath }),
      );
      expect(Result.isFailure(badKeyRes)).toBe(true);
      if (Result.isFailure(badKeyRes)) {
        expect(badKeyRes.failure.message).not.toContain(badMarker);
      }
    }),
  );
});
