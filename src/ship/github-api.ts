import { Data, Effect, Result } from "effect";
import { isRefRunId } from "../engine/run-id.ts";
import { isTreeSha } from "../tree/git-args.ts";
import {
  fetchBoundedText,
  GitHubAppError,
  hasControlChar,
  isValidGitHubSegment,
  redactShipped,
  validateGitHubApiUrl,
} from "./github-app.ts";

const DEFAULT_API_BASE_URL = "https://api.github.com";
const INVALID_BRANCH_PUNCT = /[~^:?*[\\]/;
const ALREADY_ENQUEUED_PATTERN =
  /already\s+(?:in\s+(?:the\s+)?(?:merge\s+)?queue|enqueued|queued)/i;

type GitHubApiErrorCode =
  | "invalid_config"
  | "redirect_refused"
  | "http_failed"
  | "graphql_failed"
  | "invalid_response";

/** Typed error for GitHub REST / GraphQL PR and Merge Queue operations. */
class GitHubApiError extends Data.TaggedError("GitHubApiError")<{
  readonly code: GitHubApiErrorCode;
  readonly message: string;
}> {}

interface GitHubApiConfig {
  readonly apiBaseUrl?: string;
  readonly graphqlUrl?: string;
  readonly owner: string;
  readonly repo: string;
  readonly token: string;
  readonly timeoutMs?: number;
}

interface UpsertPullRequestInput {
  readonly runId: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly commitSha: string;
  readonly treeSha: string;
  readonly policyDigest: string;
  readonly attestationsDigest: string;
  readonly title?: string;
  readonly enqueue?: boolean;
}

type UpsertPullRequestResult =
  | {
      readonly status: "ready";
      readonly prUrl: string;
      readonly prNumber: number;
      readonly nodeId: string;
      readonly queued: boolean;
    }
  | {
      readonly status: "conflict";
      readonly reason: string;
      readonly prUrl?: string;
      readonly prNumber?: number;
    };

interface GitHubPullRecord {
  readonly number: number;
  readonly html_url: string;
  readonly node_id: string;
  readonly state: string;
  readonly merged_at: string | null;
  readonly headRef: string;
  readonly headSha: string;
  readonly baseRef: string;
  readonly headRepoFullName?: string;
}

type BranchPullLookup =
  | { readonly kind: "none" }
  | {
      readonly kind: "merged" | "open";
      readonly prUrl: string;
      readonly prNumber: number;
      readonly headSha: string;
    }
  | {
      readonly kind: "conflict";
      readonly reason: string;
      readonly prUrl?: string;
      readonly prNumber?: number;
      readonly headSha?: string;
    };

const fail = (code: GitHubApiErrorCode, message: string) =>
  Effect.fail(new GitHubApiError({ code, message }));

const mapAppError = (error: GitHubAppError): GitHubApiError =>
  new GitHubApiError({
    code:
      error.code === "redirect_refused" ||
      error.code === "invalid_config" ||
      error.code === "invalid_response"
        ? error.code
        : "http_failed",
    message: error.message,
  });

/** Validates a short GitHub base branch name (no control chars, traversal, leading dash, or refs/ prefix). */
export const isValidBaseBranch = (value: string): boolean => {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    !value.isWellFormed() ||
    hasControlChar(value, true) ||
    value.startsWith("-") ||
    value.startsWith("refs/") ||
    value === "@" ||
    INVALID_BRANCH_PUNCT.test(value) ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.includes("..") ||
    value.includes("//") ||
    value.includes("@{")
  ) {
    return false;
  }
  return value
    .split("/")
    .every((s) => s.length > 0 && !s.startsWith(".") && !s.endsWith(".") && !/\.lock$/i.test(s));
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const parsePullRecord = (raw: unknown): GitHubPullRecord | undefined => {
  if (!isRecord(raw)) return undefined;
  const {
    number: num,
    html_url: htmlUrl,
    node_id: nodeId,
    state,
    merged_at: mergedAt,
    head,
    base,
  } = raw;
  if (
    typeof num !== "number" ||
    !Number.isSafeInteger(num) ||
    num < 1 ||
    typeof htmlUrl !== "string" ||
    htmlUrl.length === 0 ||
    typeof nodeId !== "string" ||
    nodeId.length === 0 ||
    typeof state !== "string" ||
    (mergedAt !== null && mergedAt !== undefined && typeof mergedAt !== "string") ||
    !isRecord(head) ||
    typeof head.ref !== "string" ||
    typeof head.sha !== "string" ||
    !isRecord(base) ||
    typeof base.ref !== "string"
  ) {
    return undefined;
  }
  const headRepoFullName = isRecord(head.repo)
    ? typeof head.repo.full_name === "string"
      ? head.repo.full_name
      : isRecord(head.repo.owner) &&
          typeof head.repo.owner.login === "string" &&
          typeof head.repo.name === "string"
        ? `${head.repo.owner.login}/${head.repo.name}`
        : undefined
    : undefined;
  return {
    number: num,
    html_url: htmlUrl,
    node_id: nodeId,
    state,
    merged_at: typeof mergedAt === "string" && mergedAt.length > 0 ? mergedAt : null,
    headRef: head.ref,
    headSha: head.sha,
    baseRef: base.ref,
    ...(headRepoFullName === undefined ? {} : { headRepoFullName }),
  };
};

/** Fail-closed same-repository check: deleted forks (`head.repo === null`) never match the target repo. */
const isSameHeadRepo = (pr: GitHubPullRecord, owner: string, repo: string): boolean =>
  pr.headRepoFullName !== undefined &&
  pr.headRepoFullName.toLowerCase() === `${owner}/${repo}`.toLowerCase();

type ExistingPullInspection =
  | { readonly kind: "none" }
  | { readonly kind: "open" | "merged"; readonly pr: GitHubPullRecord }
  | {
      readonly kind: "conflict";
      readonly reason: string;
      readonly prUrl?: string;
      readonly prNumber?: number;
    };

const inspectExistingPulls = (
  pulls: ReadonlyArray<GitHubPullRecord>,
  owner: string,
  repo: string,
  branch: string,
  baseBranch: string,
  commitSha: string,
): ExistingPullInspection => {
  const matches = pulls.filter((pr) => pr.headRef === branch && isSameHeadRepo(pr, owner, repo));
  if (matches.length === 0) return { kind: "none" };
  if (matches.length > 1) {
    return {
      kind: "conflict",
      reason: `multiple existing PRs (${matches.length}) for '${branch}'`,
    };
  }
  const pr = matches[0]!;
  if (pr.baseRef !== baseBranch) {
    return {
      kind: "conflict",
      reason: `existing PR #${pr.number} targets base '${pr.baseRef}', expected '${baseBranch}'`,
      prUrl: pr.html_url,
      prNumber: pr.number,
    };
  }
  if (pr.headSha !== commitSha) {
    return {
      kind: "conflict",
      reason: `existing PR #${pr.number} head SHA ${pr.headSha} disagrees with ${commitSha}`,
      prUrl: pr.html_url,
      prNumber: pr.number,
    };
  }
  if (pr.state === "open") return { kind: "open", pr };
  if (pr.state === "closed" && pr.merged_at !== null) return { kind: "merged", pr };
  return {
    kind: "conflict",
    reason: `existing PR #${pr.number} is ${pr.state} without being merged`,
    prUrl: pr.html_url,
    prNumber: pr.number,
  };
};

const apiHeaders = (token: string, jsonBody = false): Readonly<Record<string, string>> => ({
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "fcktory-shipper",
  ...(jsonBody ? { "Content-Type": "application/json" } : {}),
});

const listPullsForBranch = (apiBaseUrl: string, config: GitHubApiConfig, branch: string) =>
  Effect.gen(function* () {
    const head = encodeURIComponent(`${config.owner}:${branch}`);
    const res = yield* fetchBoundedText({
      url: `${apiBaseUrl}/repos/${config.owner}/${config.repo}/pulls?head=${head}&state=all&per_page=100`,
      method: "GET",
      headers: apiHeaders(config.token),
      ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
      secrets: [config.token],
    }).pipe(Effect.mapError(mapAppError));
    if (res.status < 200 || res.status >= 300) {
      return yield* fail(
        "http_failed",
        `GET pulls failed (${res.status}): ${redactShipped(res.text.trim(), [config.token])}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.text);
    } catch {
      return yield* fail("invalid_response", "GET pulls returned invalid JSON");
    }
    if (!Array.isArray(parsed)) {
      return yield* fail("invalid_response", "GET pulls response is not an array");
    }
    const pulls: Array<GitHubPullRecord> = [];
    for (const item of parsed) {
      const pr = parsePullRecord(item);
      if (pr === undefined) {
        return yield* fail("invalid_response", "GET pulls returned a malformed PR object");
      }
      pulls.push(pr);
    }
    return pulls;
  });

const ENQUEUE_PR_MUTATION = `mutation EnqueuePullRequest($pullRequestId: ID!, $expectedHeadOid: GitObjectID!) {
  enqueuePullRequest(input: { pullRequestId: $pullRequestId, expectedHeadOid: $expectedHeadOid }) {
    mergeQueueEntry { id position state }
  }
}`;

const enqueuePullRequest = (
  graphqlUrl: string,
  config: GitHubApiConfig,
  pullRequestNodeId: string,
  expectedHeadOid: string,
) =>
  Effect.gen(function* () {
    const res = yield* fetchBoundedText({
      url: graphqlUrl,
      method: "POST",
      headers: apiHeaders(config.token, true),
      body: JSON.stringify({
        query: ENQUEUE_PR_MUTATION,
        variables: { pullRequestId: pullRequestNodeId, expectedHeadOid },
      }),
      ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
      secrets: [config.token],
    }).pipe(Effect.mapError(mapAppError));
    if (res.status < 200 || res.status >= 300) {
      return yield* fail(
        "graphql_failed",
        `GraphQL enqueuePullRequest failed (${res.status}): ${redactShipped(res.text.trim(), [config.token])}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.text);
    } catch {
      return yield* fail("invalid_response", "GraphQL enqueuePullRequest returned invalid JSON");
    }
    if (!isRecord(parsed)) {
      return yield* fail("invalid_response", "GraphQL response is not an object");
    }
    if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      const msgs = parsed.errors.map((e) =>
        isRecord(e) && typeof e.message === "string" ? e.message : String(e),
      );
      if (msgs.every((m) => ALREADY_ENQUEUED_PATTERN.test(m))) return "already" as const;
      return yield* fail(
        "graphql_failed",
        `GraphQL error: ${redactShipped(msgs.join("; "), [config.token])}`,
      );
    }
    const data = isRecord(parsed.data) ? parsed.data : undefined;
    const payload = data && isRecord(data.enqueuePullRequest) ? data.enqueuePullRequest : undefined;
    if (!payload || !isRecord(payload.mergeQueueEntry)) {
      return yield* fail(
        "invalid_response",
        "GraphQL enqueuePullRequest response missing mergeQueueEntry",
      );
    }
    return "queued" as const;
  });

/**
 * Queries existing PRs for `branch` when the remote head branch is absent (e.g. deleted on merge)
 * so crash recovery can detect already-merged PRs or conflicting closed/mismatched PRs first.
 */
export const findExistingPullRequest = (
  config: GitHubApiConfig,
  input: { readonly runId: string; readonly branch: string; readonly baseBranch: string },
): Effect.Effect<BranchPullLookup, GitHubApiError> =>
  Effect.gen(function* () {
    if (!isValidGitHubSegment(config.owner) || !isValidGitHubSegment(config.repo)) {
      return yield* fail("invalid_config", "owner and repo must be valid GitHub identifiers");
    }
    if (!isValidBaseBranch(input.baseBranch)) {
      return yield* fail("invalid_config", `invalid baseBranch '${input.baseBranch}'`);
    }
    if (!isRefRunId(input.runId) || input.branch !== `fcktory/${input.runId}`) {
      return yield* fail("invalid_config", `branch must equal 'fcktory/${input.runId}'`);
    }
    if (typeof config.token !== "string" || config.token.length === 0) {
      return yield* fail("invalid_config", "GitHub installation token is required");
    }
    const apiBaseUrl = yield* validateGitHubApiUrl(config.apiBaseUrl ?? DEFAULT_API_BASE_URL).pipe(
      Effect.mapError(mapAppError),
    );
    const pulls = yield* listPullsForBranch(apiBaseUrl, config, input.branch);
    const matches = pulls.filter(
      (pr) => pr.headRef === input.branch && isSameHeadRepo(pr, config.owner, config.repo),
    );
    if (matches.length === 0) return { kind: "none" };
    if (matches.length > 1) {
      return {
        kind: "conflict",
        reason: `multiple existing PRs (${matches.length}) for '${input.branch}'`,
      };
    }
    const pr = matches[0]!;
    if (pr.baseRef !== input.baseBranch) {
      return {
        kind: "conflict",
        reason: `existing PR #${pr.number} targets base '${pr.baseRef}', expected '${input.baseBranch}'`,
        prUrl: pr.html_url,
        prNumber: pr.number,
        headSha: pr.headSha,
      };
    }
    if (pr.state === "closed" && pr.merged_at !== null) {
      return {
        kind: "merged",
        prUrl: pr.html_url,
        prNumber: pr.number,
        headSha: pr.headSha,
      };
    }
    if (pr.state === "open") {
      return {
        kind: "open",
        prUrl: pr.html_url,
        prNumber: pr.number,
        headSha: pr.headSha,
      };
    }
    return {
      kind: "conflict",
      reason: `existing PR #${pr.number} is ${pr.state} without being merged`,
      prUrl: pr.html_url,
      prNumber: pr.number,
      headSha: pr.headSha,
    };
  });

/**
 * Idempotently looks up or creates a GitHub PR for `fcktory/<runId>` targeting `baseBranch`,
 * absorbs 422 Already Exists creation races by re-querying (propagating non-duplicate 422 as
 * retryable HTTP errors), returns `conflict` on divergence, and optionally enqueues open PRs
 * into the GitHub Merge Queue via GraphQL (recovering cleanly if the PR merged mid-enqueue).
 */
export const upsertPullRequest = (
  config: GitHubApiConfig,
  input: UpsertPullRequestInput,
): Effect.Effect<UpsertPullRequestResult, GitHubApiError> =>
  Effect.gen(function* () {
    if (!isValidGitHubSegment(config.owner) || !isValidGitHubSegment(config.repo)) {
      return yield* fail("invalid_config", "owner and repo must be valid GitHub identifiers");
    }
    if (!isValidBaseBranch(input.baseBranch)) {
      return yield* fail("invalid_config", `invalid baseBranch '${input.baseBranch}'`);
    }
    if (!isRefRunId(input.runId) || input.branch !== `fcktory/${input.runId}`) {
      return yield* fail("invalid_config", `branch must equal 'fcktory/${input.runId}'`);
    }
    if (!isTreeSha(input.commitSha) || !isTreeSha(input.treeSha)) {
      return yield* fail("invalid_config", "commitSha and treeSha must be valid Git SHAs");
    }
    if (typeof config.token !== "string" || config.token.length === 0) {
      return yield* fail("invalid_config", "GitHub installation token is required");
    }
    const apiBaseUrl = yield* validateGitHubApiUrl(config.apiBaseUrl ?? DEFAULT_API_BASE_URL).pipe(
      Effect.mapError(mapAppError),
    );
    const graphqlUrl =
      config.graphqlUrl !== undefined
        ? yield* validateGitHubApiUrl(config.graphqlUrl, "graphqlUrl").pipe(
            Effect.mapError(mapAppError),
          )
        : apiBaseUrl.endsWith("/api/v3")
          ? `${apiBaseUrl.slice(0, -3)}/graphql`
          : `${apiBaseUrl}/graphql`;

    const finish = (
      found: Exclude<ExistingPullInspection, { readonly kind: "none" }>,
    ): Effect.Effect<UpsertPullRequestResult, GitHubApiError> => {
      if (found.kind === "conflict") {
        return Effect.succeed({
          status: "conflict",
          reason: found.reason,
          ...(found.prUrl === undefined ? {} : { prUrl: found.prUrl }),
          ...(found.prNumber === undefined ? {} : { prNumber: found.prNumber }),
        });
      }
      if (found.kind === "merged") {
        // Exact stamped commit on exact baseBranch is already merged; do not re-enqueue.
        return Effect.succeed({
          status: "ready",
          prUrl: found.pr.html_url,
          prNumber: found.pr.number,
          nodeId: found.pr.node_id,
          queued: false,
        });
      }
      if (input.enqueue !== true) {
        return Effect.succeed({
          status: "ready",
          prUrl: found.pr.html_url,
          prNumber: found.pr.number,
          nodeId: found.pr.node_id,
          queued: false,
        });
      }
      return Effect.gen(function* () {
        const enq = yield* Effect.result(
          enqueuePullRequest(graphqlUrl, config, found.pr.node_id, input.commitSha),
        );
        if (Result.isSuccess(enq) && enq.success === "queued") {
          return {
            status: "ready" as const,
            prUrl: found.pr.html_url,
            prNumber: found.pr.number,
            nodeId: found.pr.node_id,
            queued: true,
          };
        }
        if (Result.isFailure(enq) && enq.failure.code !== "graphql_failed") {
          return yield* Effect.fail(enq.failure);
        }
        // A duplicate response alone doesn't identify the queued revision. A failed
        // mutation can also race a merge. Only recover the same PR, head and base.
        const current = inspectExistingPulls(
          yield* listPullsForBranch(apiBaseUrl, config, input.branch),
          config.owner,
          config.repo,
          input.branch,
          input.baseBranch,
          input.commitSha,
        );
        if (
          current.kind === "none" ||
          current.kind === "conflict" ||
          current.pr.node_id !== found.pr.node_id ||
          current.pr.number !== found.pr.number
        ) {
          return {
            status: "conflict" as const,
            reason: "PR changed during enqueue",
            prUrl: found.pr.html_url,
            prNumber: found.pr.number,
          };
        }
        if (current.kind === "open" && Result.isFailure(enq))
          return yield* Effect.fail(enq.failure);
        return {
          status: "ready" as const,
          prUrl: current.pr.html_url,
          prNumber: current.pr.number,
          nodeId: current.pr.node_id,
          queued: current.kind === "open",
        };
      });
    };

    const existing = inspectExistingPulls(
      yield* listPullsForBranch(apiBaseUrl, config, input.branch),
      config.owner,
      config.repo,
      input.branch,
      input.baseBranch,
      input.commitSha,
    );
    if (existing.kind !== "none") return yield* finish(existing);

    const body = [
      "Automated delivery by fcktory.",
      "",
      `- Run: \`${input.runId}\``,
      `- Tree: \`${input.treeSha}\``,
      `- Policy: \`${input.policyDigest}\``,
      `- Attestations: \`sha256:${input.attestationsDigest}\``,
    ].join("\n");
    const createRes = yield* fetchBoundedText({
      url: `${apiBaseUrl}/repos/${config.owner}/${config.repo}/pulls`,
      method: "POST",
      headers: apiHeaders(config.token, true),
      body: JSON.stringify({
        title: input.title ?? `fcktory: ship ${input.runId}`,
        head: input.branch,
        base: input.baseBranch,
        body,
      }),
      ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
      secrets: [config.token],
    }).pipe(Effect.mapError(mapAppError));

    if (createRes.status === 422) {
      const raced = inspectExistingPulls(
        yield* listPullsForBranch(apiBaseUrl, config, input.branch),
        config.owner,
        config.repo,
        input.branch,
        input.baseBranch,
        input.commitSha,
      );
      if (raced.kind !== "none") return yield* finish(raced);
      // No existing PR found: treat 422 as a retryable validation/propagation error, not terminal conflict.
      return yield* fail(
        "http_failed",
        `POST pulls returned 422 without an existing PR: ${redactShipped(createRes.text.trim(), [config.token])}`,
      );
    }
    if (createRes.status < 200 || createRes.status >= 300) {
      return yield* fail(
        "http_failed",
        `POST pulls failed (${createRes.status}): ${redactShipped(createRes.text.trim(), [config.token])}`,
      );
    }
    let createdRaw: unknown;
    try {
      createdRaw = JSON.parse(createRes.text);
    } catch {
      return yield* fail("invalid_response", "POST pulls returned invalid JSON");
    }
    const created = parsePullRecord(createdRaw);
    if (created === undefined) {
      return yield* fail("invalid_response", "POST pulls returned a malformed PR object");
    }
    if (created.baseRef !== input.baseBranch || created.headSha !== input.commitSha) {
      return {
        status: "conflict",
        reason: `created PR #${created.number} disagrees with expected head/base`,
        prUrl: created.html_url,
        prNumber: created.number,
      };
    }
    return yield* finish({ kind: "open", pr: created });
  });
