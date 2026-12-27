import { describe, expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { vi } from "vitest";
import { upsertPullRequest } from "../../src/ship/github-api.ts";
import { parseRemoteUrl } from "../../src/ship/shipper.ts";

const repo = { owner: "acme", repo: "widget" };
const input = {
  runId: "audit",
  branch: "fcktory/audit",
  baseBranch: "main",
  commitSha: "a".repeat(40),
  treeSha: "b".repeat(40),
  policyDigest: "c".repeat(64),
  attestationsDigest: "d".repeat(64),
  enqueue: true,
};
const pr = {
  number: 1,
  node_id: "pr1",
  html_url: "https://github.com/acme/widget/pull/1",
  state: "open",
  head: { ref: input.branch, sha: input.commitSha, repo: { full_name: "acme/widget" } },
  base: { ref: "main" },
};

describe("Merge Queue failure recovery", () => {
  it.effect("accepts a new queue entry without another REST request", () =>
    Effect.gen(function* () {
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("unexpected request"))
        .mockResolvedValueOnce(Response.json([pr]))
        .mockResolvedValueOnce(
          Response.json({
            errors: [],
            data: { enqueuePullRequest: { mergeQueueEntry: { id: "queued" } } },
          }),
        );
      try {
        const result = yield* upsertPullRequest({ ...repo, token: "mock" }, input);
        expect(result).toEqual({
          status: "ready",
          prNumber: 1,
          prUrl: pr.html_url,
          nodeId: pr.node_id,
          queued: true,
        });
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(fetch.mock.calls[1]![1]?.headers).toMatchObject({
          "Content-Type": "application/json",
        });
      } finally {
        fetch.mockRestore();
      }
    }),
  );

  it.effect("keeps the conflict reason and PR identity after a base change", () =>
    Effect.gen(function* () {
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("unexpected request"))
        .mockResolvedValueOnce(Response.json([pr]))
        .mockResolvedValueOnce(Response.json({ errors: [{ message: "already queued" }] }))
        .mockResolvedValueOnce(Response.json([{ ...pr, base: { ref: "release" } }]));
      try {
        const result = yield* upsertPullRequest({ ...repo, token: "mock" }, input);
        expect(result).toEqual({
          status: "conflict",
          prNumber: 1,
          prUrl: pr.html_url,
          reason: expect.stringMatching(/enqueue/),
        });
      } finally {
        fetch.mockRestore();
      }
    }),
  );

  it.effect("redacts the installation token on HTTP and transport failures", () =>
    Effect.gen(function* () {
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("unexpected request"))
        .mockResolvedValueOnce(Response.json([pr]))
        .mockResolvedValueOnce(new Response("  denied mock  ", { status: 403 }))
        .mockResolvedValueOnce(Response.json([pr]))
        .mockResolvedValueOnce(Response.json([pr]))
        .mockRejectedValueOnce(new Error("network mock"));
      try {
        for (const message of [
          "GraphQL enqueuePullRequest failed (403): denied [REDACTED]",
          "HTTP request failed: network [REDACTED]",
        ]) {
          const result = yield* Effect.result(upsertPullRequest({ ...repo, token: "mock" }, input));
          expect(Result.isFailure(result) && result.failure.message).toBe(message);
        }
      } finally {
        fetch.mockRestore();
      }
    }),
  );

  it.effect("tells the answer to a refused PR request whole, without the token", () =>
    Effect.gen(function* () {
      const refused = (status: number) => new Response("  denied mock  ", { status });
      for (const [answers, message] of [
        [[refused(403)], "GET pulls failed (403): denied [REDACTED]"],
        [
          [Response.json([]), refused(422), Response.json([])],
          "POST pulls returned 422 without an existing PR: denied [REDACTED]",
        ],
        [[Response.json([]), refused(403)], "POST pulls failed (403): denied [REDACTED]"],
      ] as const) {
        const fetch = vi
          .spyOn(globalThis, "fetch")
          .mockRejectedValue(new Error("unexpected request"));
        for (const answer of answers) fetch.mockResolvedValueOnce(answer);
        try {
          const result = yield* Effect.result(upsertPullRequest({ ...repo, token: "mock" }, input));
          expect(Result.isFailure(result) && result.failure).toMatchObject({
            code: "http_failed",
            message,
          });
          expect(fetch).toHaveBeenCalledTimes(answers.length);
        } finally {
          fetch.mockRestore();
        }
      }
    }),
  );

  for (const [body, code, calls, detail] of [
    [{ errors: ["server failure"] }, "graphql_failed", 3, "server failure"],
    ["bad json", "invalid_response", 2, "invalid JSON"],
    [null, "invalid_response", 2, "not an object"],
    [{ data: { enqueuePullRequest: null } }, "invalid_response", 2, "missing mergeQueueEntry"],
    [
      { errors: [{ message: "already queued" }, { message: "permission denied: mock" }] },
      "graphql_failed",
      3,
      "already queued; permission denied: [REDACTED]",
    ],
    [{ errors: [{ message: "head changed" }] }, "graphql_failed", 3, "head changed"],
  ] as const) {
    it.effect(`never marks an open PR queued on ${JSON.stringify(body)}`, () =>
      Effect.gen(function* () {
        const fetch = vi
          .spyOn(globalThis, "fetch")
          .mockImplementation(async () => Response.json([pr]))
          .mockResolvedValueOnce(Response.json([pr]))
          .mockResolvedValueOnce(
            typeof body === "string" ? new Response(body) : Response.json(body),
          );
        try {
          const result = yield* Effect.result(upsertPullRequest({ ...repo, token: "mock" }, input));
          expect(Result.isFailure(result) && result.failure.code).toBe(code);
          if (Result.isFailure(result)) {
            expect(result.failure.message).toContain(detail);
            expect(result.failure.message).not.toContain("mock");
          }
          expect(fetch).toHaveBeenCalledTimes(calls);
        } finally {
          fetch.mockRestore();
        }
      }),
    );
  }
});

describe("Git remote destination", () => {
  it("identifies unsafe Git destinations before trying to authenticate", () => {
    for (const [remoteUrl, reason] of [
      ["-oProxyCommand=evil", "start with"],
      ["ext::git", "helper"],
      ["not-a-url", "valid URL"],
      ["http://127.0.0.1/repo name", "whitespace"],
      ["http://user:pass@127.0.0.1/widget", "credentials"],
      ["file:///tmp/widget?token=x", "query"],
      ["file:///tmp/widget#main", "fragment"],
      ["http://user@localhost/widget", "credentials"],
      ["http://:pass@localhost/widget", "credentials"],
      ["ssh://localhost/widget", "protocol"],
      ["http://example.invalid/acme/widget", "loopback"],
      ["file://elsewhere/widget", "file://"],
      ["https://github.com/acme/other", "owner/repo"],
    ] as const) {
      const parsed = parseRemoteUrl({ ...repo, remoteUrl, allowLocalRemote: true });
      expect(!parsed.ok && parsed.reason, remoteUrl).toContain(reason);
    }
  });

  it("binds HTTPS even in local mode and rejects malformed API URLs", () => {
    const remoteUrl = "https://github.com/acme/widget.git";
    expect(parseRemoteUrl({ ...repo, remoteUrl })).toEqual({
      ok: true,
      protocol: "https",
      url: remoteUrl,
    });
    const invalid = parseRemoteUrl({ ...repo, remoteUrl, apiBaseUrl: "invalid" });
    expect(!invalid.ok && invalid.reason).toContain("apiBaseUrl");
    for (const url of [
      "https://github.com/acme/other",
      "https://other.example/acme/widget",
      "https://github.com/Acme/widget",
      "https://github.com/acme/widget.git/",
      "http://other.example/acme/widget",
      "file://other.example/widget",
    ]) {
      expect(parseRemoteUrl({ ...repo, remoteUrl: url, allowLocalRemote: true }).ok, url).toBe(
        false,
      );
    }
    for (const url of ["http://localhost:3000/widget", "file:///tmp/widget"]) {
      expect(parseRemoteUrl({ ...repo, remoteUrl: url }).ok).toBe(false);
      expect(parseRemoteUrl({ ...repo, remoteUrl: url, allowLocalRemote: true }).ok).toBe(true);
    }
  });
});
