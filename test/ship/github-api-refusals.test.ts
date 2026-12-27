import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { vi } from "vitest";
import {
  findExistingPullRequest,
  isValidBaseBranch,
  upsertPullRequest,
} from "../../src/ship/github-api.ts";

const TOKEN = "plain-installation-secret";
const config = { owner: "acme", repo: "widget", token: TOKEN };
const input = {
  runId: "r1",
  branch: "fcktory/r1",
  baseBranch: "main",
  commitSha: "a".repeat(40),
  treeSha: "b".repeat(40),
  policyDigest: "c".repeat(64),
  attestationsDigest: "d".repeat(64),
};
const pr = {
  number: 7,
  node_id: "PR_7",
  html_url: "https://github.com/acme/widget/pull/7",
  state: "open",
  merged_at: null as string | null,
  head: { ref: input.branch, sha: input.commitSha, repo: { full_name: "acme/widget" } as unknown },
  base: { ref: "main" },
};
const merged = { ...pr, state: "closed", merged_at: "2026-12-22T00:00:00Z" };
const seen = { prUrl: pr.html_url, prNumber: 7 };

const fetchMock = vi.fn<typeof fetch>();
const real = globalThis.fetch;
beforeEach(() => {
  fetchMock.mockReset().mockRejectedValue(new Error("unexpected request"));
  globalThis.fetch = fetchMock;
});
afterEach(() => {
  globalThis.fetch = real;
});
const answers = (...bodies: ReadonlyArray<unknown>) => {
  for (const body of bodies)
    fetchMock.mockResolvedValueOnce(body instanceof Response ? body : Response.json(body));
};
const find = (over: object = {}, conf: object = {}) =>
  findExistingPullRequest({ ...config, ...conf }, { ...input, ...over });
const upsert = (over: object = {}, conf: object = {}) =>
  upsertPullRequest({ ...config, ...conf }, { ...input, ...over });
const failureOf = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.result(effect), (r) => (Result.isFailure(r) ? r.failure : undefined));

describe("which base branches the ship takes", () => {
  it("takes plain names", () => {
    for (const name of [
      "main",
      "release/1.0",
      "x-",
      "a@b",
      "@a",
      "a/refs",
      "a.lock.b",
      "xlock",
      "a.b/c.d",
    ])
      expect(isValidBaseBranch(name), name).toBe(true);
  });

  it("refuses whatever git reads as more than a name", () => {
    const bad = ["", "\ud800", "a b", "a\u0001", "a\u007f", "-x", "refs/heads/main", "@", "a@{1}"];
    bad.push(..."~^:?*[\\".split("").map((c) => `a${c}b`));
    bad.push("/a", "a/", "a//b", "a..b", ".a", "a/.b", "a.", "a./b", "a.lock", "a.LOCK/b");
    for (const name of bad) expect(isValidBaseBranch(name), JSON.stringify(name)).toBe(false);
    expect(isValidBaseBranch(5 as never)).toBe(false);
  });
});

describe("what is refused before GitHub hears of it", () => {
  for (const [what, over, conf, message] of [
    ["owner", {}, { owner: ".." }, "owner and repo must be valid GitHub identifiers"],
    ["repo", {}, { repo: "a/b" }, "owner and repo must be valid GitHub identifiers"],
    ["base", { baseBranch: "a..b" }, {}, "invalid baseBranch 'a..b'"],
    ["run id", { runId: "a..b", branch: "fcktory/a..b" }, {}, "branch must equal 'fcktory/a..b'"],
    ["branch", { branch: "fcktory/other" }, {}, "branch must equal 'fcktory/r1'"],
    ["empty token", {}, { token: "" }, "GitHub installation token is required"],
    ["no token", {}, { token: undefined }, "GitHub installation token is required"],
  ] as const) {
    it.effect(`${what}`, () =>
      Effect.gen(function* () {
        for (const failure of [
          yield* failureOf(find(over, conf)),
          yield* failureOf(upsert(over, conf)),
        ])
          expect(failure).toMatchObject({
            code: "invalid_config",
            message,
          });
        expect(fetchMock).not.toHaveBeenCalled();
      }),
    );
  }

  it.effect("a commit or a tree that is no object name", () =>
    Effect.gen(function* () {
      for (const over of [{ commitSha: "HEAD" }, { treeSha: "HEAD" }])
        expect(yield* failureOf(upsert(over))).toMatchObject({
          code: "invalid_config",
          message: "commitSha and treeSha must be valid Git SHAs",
        });
      expect(fetchMock).not.toHaveBeenCalled();
    }),
  );
});

describe("which PR is taken for the run's own", () => {
  const byName = (login: unknown, name: unknown) => ({ owner: { login }, name });
  const withRepo = (repo: unknown) => ({ ...merged, head: { ...pr.head, repo } });
  const elsewhere = [
    { ...merged, head: { ...pr.head, ref: "fcktory/r2" } },
    withRepo({ full_name: "fork/widget" }),
    withRepo(null),
    withRepo({}),
    withRepo(byName("fork", "widget")),
    withRepo(byName("acme", 5)),
    withRepo(byName(5, "widget")),
    withRepo({ owner: null, name: "widget" }),
  ];
  const conflict = (reason: string, more: object = seen) => ({ kind: "conflict", reason, ...more });

  it.effect("never one of another branch or repository", () =>
    Effect.gen(function* () {
      answers(elsewhere);
      expect(yield* find()).toEqual({ kind: "none" });
      answers(elsewhere, pr);
      expect(yield* upsert()).toMatchObject({ status: "ready", prNumber: 7, queued: false });
      expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "GET", "POST"]);
    }),
  );

  it.effect(
    "never one whose owner or name is a number, though ours is written with its digits",
    () =>
      Effect.gen(function* () {
        for (const [conf, repo] of [
          [{ owner: "5" }, byName(5, "widget")],
          [{ repo: "5" }, byName("acme", 5)],
        ] as const) {
          answers([withRepo(repo)]);
          expect(yield* find({}, conf)).toEqual({ kind: "none" });
        }
      }),
  );

  it.effect("one that names its repository by owner and name, in any case", () =>
    Effect.gen(function* () {
      for (const repo of [byName("Acme", "Widget"), { full_name: "ACME/widget" }]) {
        answers([withRepo(repo)]);
        expect(yield* find()).toEqual({ kind: "merged", ...seen, headSha: input.commitSha });
      }
    }),
  );

  const head = { ...seen, headSha: input.commitSha };
  for (const [what, pulls, looked, upserted] of [
    ["open", [pr], { kind: "open", ...head }, { status: "ready", ...seen, queued: false }],
    [
      "open with a merge date",
      [{ ...merged, state: "open" }],
      { kind: "open", ...head },
      { status: "ready", ...seen, queued: false },
    ],
    ["merged", [merged], { kind: "merged", ...head }, { status: "ready", ...seen, queued: false }],
    [
      "merged into another base",
      [{ ...merged, base: { ref: "release" } }],
      conflict("existing PR #7 targets base 'release', expected 'main'", head),
      conflict("existing PR #7 targets base 'release', expected 'main'"),
    ],
    [
      "closed and not merged",
      [{ ...pr, state: "closed" }],
      conflict("existing PR #7 is closed without being merged", head),
      conflict("existing PR #7 is closed without being merged"),
    ],
    [
      "closed with an empty merge date",
      [{ ...pr, state: "closed", merged_at: "" }],
      conflict("existing PR #7 is closed without being merged", head),
      conflict("existing PR #7 is closed without being merged"),
    ],
    [
      "in a state nobody knows",
      [{ ...merged, state: "locked" }],
      conflict("existing PR #7 is locked without being merged", head),
      conflict("existing PR #7 is locked without being merged"),
    ],
    [
      "one of two",
      [merged, { ...pr, number: 8 }],
      conflict("multiple existing PRs (2) for 'fcktory/r1'", {}),
      conflict("multiple existing PRs (2) for 'fcktory/r1'", {}),
    ],
  ] as const) {
    it.effect(`a PR ${what}`, () =>
      Effect.gen(function* () {
        answers(pulls, pulls);
        expect(yield* find()).toEqual(looked);
        const { kind, ...rest } = { kind: "", ...upserted };
        expect(yield* upsert()).toEqual(
          kind === "conflict" ? { status: "conflict", ...rest } : { ...rest, nodeId: "PR_7" },
        );
      }),
    );
  }

  it.effect("no answer that is not whole", () =>
    Effect.gen(function* () {
      for (const over of [
        { number: 0 },
        { number: 1.5 },
        { number: "7" },
        { html_url: "" },
        { html_url: undefined },
        { node_id: "" },
        { node_id: 5 },
        { state: undefined },
        { merged_at: 5 },
        { head: null },
        { head: { ...pr.head, ref: 5 } },
        { head: { ...pr.head, sha: undefined } },
        { base: null },
        { base: { ref: 5 } },
      ]) {
        answers([{ ...merged, ...over }]);
        expect(yield* failureOf(find()), JSON.stringify(over)).toMatchObject({
          code: "invalid_response",
          message: "GET pulls returned a malformed PR object",
        });
      }
    }),
  );

  it.effect("a merged PR of another commit is a conflict", () =>
    Effect.gen(function* () {
      const other = "e".repeat(40);
      answers([{ ...merged, head: { ...pr.head, sha: other } }]);
      expect(yield* upsert()).toEqual({
        status: "conflict",
        reason: `existing PR #7 head SHA ${other} disagrees with ${input.commitSha}`,
        ...seen,
      });
    }),
  );

  it.effect("a PR GitHub made of another commit or base is a conflict", () =>
    Effect.gen(function* () {
      for (const made of [
        { ...pr, base: { ref: "release" } },
        { ...pr, head: { ...pr.head, sha: "e".repeat(40) } },
      ]) {
        answers([], made);
        expect(yield* upsert({ enqueue: true })).toEqual({
          status: "conflict",
          reason: "created PR #7 disagrees with expected head/base",
          ...seen,
        });
      }
    }),
  );
});

describe("the token stays out of what a failed request says", () => {
  const said = (status: number) => new Response(` no ${TOKEN} `, { status });
  const thrown = () => fetchMock.mockRejectedValueOnce(new Error(`no ${TOKEN}`));
  const net = "HTTP request failed: no [REDACTED]";
  for (const [what, prepare, message] of [
    ["GET", () => answers(said(500)), "GET pulls failed (500): no [REDACTED]"],
    ["GET, cut off", thrown, net],
    ["POST", () => answers([], said(403)), "POST pulls failed (403): no [REDACTED]"],
    [
      "POST, cut off",
      () => {
        answers([]);
        thrown();
      },
      net,
    ],
    [
      "POST 422",
      () => answers([], said(422), []),
      "POST pulls returned 422 without an existing PR: no [REDACTED]",
    ],
    [
      "enqueue",
      () => answers([pr], said(500), [pr]),
      "GraphQL enqueuePullRequest failed (500): no [REDACTED]",
    ],
    [
      "enqueue, refused",
      () => answers([pr], { errors: [{ message: `no ${TOKEN}` }, "x"] }, [pr]),
      "GraphQL error: no [REDACTED]; x",
    ],
  ] as const) {
    it.effect(what, () =>
      Effect.gen(function* () {
        prepare();
        expect((yield* failureOf(upsert({ enqueue: true })))?.message).toBe(message);
      }),
    );
  }
});

it.effect("a PR says which run, tree, policy and attestations it delivers", () =>
  Effect.gen(function* () {
    answers([], pr);
    yield* upsert();
    const [url, init] = fetchMock.mock.calls[1]!;
    expect(url).toBe("https://api.github.com/repos/acme/widget/pulls");
    expect(init).toMatchObject({
      method: "POST",
      redirect: "manual",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    });
    expect(JSON.parse(init?.body as string)).toEqual({
      title: "fcktory: ship r1",
      head: input.branch,
      base: "main",
      body: [
        "Automated delivery by fcktory.",
        "",
        "- Run: `r1`",
        `- Tree: \`${input.treeSha}\``,
        `- Policy: \`${input.policyDigest}\``,
        `- Attestations: \`sha256:${input.attestationsDigest}\``,
      ].join("\n"),
    });
  }),
);
