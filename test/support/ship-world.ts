import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { NodeIR } from "../../src/ir/types.ts";
import type { Attestation } from "../../src/schema/types.ts";

/* What the tests of a ship stand on: bare Git repositories and a stand-in for GitHub's API. */

type ShipNode = Extract<NodeIR, { readonly kind: "ship" }>;

export const GIT_ENV: Record<string, string> = {
  PATH: "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Test Author",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_AUTHOR_DATE: "@1700000000 +0000",
  GIT_COMMITTER_NAME: "Test Author",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_COMMITTER_DATE: "@1700000000 +0000",
};

export const git = (gitDir: string, args: ReadonlyArray<string>, input?: string): string =>
  execFileSync("git", [`--git-dir=${gitDir}`, ...args], {
    env: GIT_ENV,
    encoding: "utf8",
    ...(input === undefined ? {} : { input }),
  }).trim();

export const makeTree = (gitDir: string, files: Readonly<Record<string, string>>): string => {
  interface DirNode {
    readonly files: Map<string, string>;
    readonly dirs: Map<string, DirNode>;
  }
  const mkNode = (): DirNode => ({ files: new Map(), dirs: new Map() });
  const root = mkNode();
  for (const [path, content] of Object.entries(files)) {
    const parts = path.split("/");
    let cur = root;
    for (const seg of parts.slice(0, -1)) {
      let next = cur.dirs.get(seg);
      if (next === undefined) {
        next = mkNode();
        cur.dirs.set(seg, next);
      }
      cur = next;
    }
    cur.files.set(parts.at(-1)!, git(gitDir, ["hash-object", "-w", "--stdin"], content));
  }
  const write = (node: DirNode): string => {
    const lines: Array<string> = [];
    for (const [name, blob] of node.files) lines.push(`100644 blob ${blob}\t${name}`);
    for (const [name, child] of node.dirs) lines.push(`040000 tree ${write(child)}\t${name}`);
    return git(gitDir, ["mktree"], lines.length === 0 ? "" : `${lines.join("\n")}\n`);
  };
  return write(root);
};

export interface MockPull {
  readonly number: number;
  readonly node_id: string;
  readonly html_url: string;
  readonly state: "open" | "closed";
  readonly merged_at: string | null;
  readonly title: string;
  readonly body: string;
  readonly head: {
    readonly ref: string;
    readonly sha: string;
    readonly repo: { readonly full_name: string } | null;
    readonly user?: { readonly login: string } | null;
  };
  readonly base: { readonly ref: string };
}

interface MockGitHubState {
  pulls: Array<MockPull>;
  enqueuedNodeIds: Set<string>;
  tokenIssued: string;
  failNextCreateWith422AndInsert?: MockPull;
  failNextCreateWith422Only?: boolean;
  beforeGraphql?: (pr: MockPull) => MockPull;
  createdResponse?: (pr: MockPull) => MockPull;
  mergeOnNextGraphql?: boolean;
  flipOpenToMergedAfterFirstGet?: boolean;
  onNextGetPulls?: () => void;
  calls: Array<{ readonly method: string; readonly url: string; readonly body: string }>;
}

/** The installation token the stand-in gives out, unless a test sets another. */
export const MOCK_GH_TOKEN = "ghs_MockShipperInstallationTokenSecret9999";

const readBody = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });

export const startMockGitHubForBareRepo = (owner: string, repo: string, remoteBareDir: string) =>
  new Promise<{
    readonly baseUrl: string;
    readonly state: MockGitHubState;
    readonly close: () => Promise<void>;
  }>((resolve, reject) => {
    const state: MockGitHubState = {
      pulls: [],
      enqueuedNodeIds: new Set(),
      tokenIssued: MOCK_GH_TOKEN,
      calls: [],
    };
    let nextNumber = 10;

    const send = (res: ServerResponse, status: number, payload: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    const server = createServer((req, res) => {
      void readBody(req).then((body) => {
        const method = req.method ?? "";
        const rawUrl = req.url ?? "";
        state.calls.push({ method, url: rawUrl, body });
        const parsed = new URL(rawUrl, "http://127.0.0.1");

        if (
          method === "POST" &&
          /^\/app\/installations\/\d+\/access_tokens$/.test(parsed.pathname)
        ) {
          return send(res, 201, {
            token: state.tokenIssued,
            expires_at: "2026-12-21T20:00:00Z",
          });
        }

        if (req.headers.authorization !== `Bearer ${state.tokenIssued}`) {
          return send(res, 401, { message: "Unauthorized" });
        }

        if (method === "GET" && parsed.pathname === `/repos/${owner}/${repo}/pulls`) {
          if (state.onNextGetPulls) {
            const hook = state.onNextGetPulls;
            state.onNextGetPulls = undefined;
            hook();
          }
          const headFilter = parsed.searchParams.get("head");
          const matched = state.pulls.filter((p) => {
            if (!headFilter) return true;
            return `${owner}:${p.head.ref}` === headFilter;
          });
          if (state.flipOpenToMergedAfterFirstGet) {
            state.flipOpenToMergedAfterFirstGet = false;
            state.pulls = state.pulls.map((p) =>
              p.state === "open" ? { ...p, state: "closed", merged_at: "2026-12-21T18:10:00Z" } : p,
            );
          }
          return send(res, 200, matched);
        }

        if (method === "POST" && parsed.pathname === `/repos/${owner}/${repo}/pulls`) {
          if (state.failNextCreateWith422AndInsert) {
            state.pulls.push(state.failNextCreateWith422AndInsert);
            state.failNextCreateWith422AndInsert = undefined;
            return send(res, 422, {
              message: "Validation Failed",
              errors: [{ message: "A pull request already exists" }],
            });
          }
          if (state.failNextCreateWith422Only) {
            state.failNextCreateWith422Only = false;
            return send(res, 422, { message: "Validation Failed" });
          }
          const payload = JSON.parse(body) as {
            title: string;
            head: string;
            base: string;
            body: string;
          };
          const headSha = git(remoteBareDir, ["rev-parse", `refs/heads/${payload.head}`]);
          const number = nextNumber++;
          const pr: MockPull = {
            number,
            node_id: `PR_kwDO_${number}`,
            html_url: `https://github.com/${owner}/${repo}/pull/${number}`,
            state: "open",
            merged_at: null,
            title: payload.title,
            body: payload.body,
            head: {
              ref: payload.head,
              sha: headSha,
              repo: { full_name: `${owner}/${repo}` },
            },
            base: { ref: payload.base },
          };
          state.pulls.push(pr);
          return send(res, 201, state.createdResponse?.(pr) ?? pr);
        }

        if (method === "POST" && parsed.pathname === "/graphql") {
          const payload = JSON.parse(body) as {
            query: string;
            variables?: { pullRequestId?: string; expectedHeadOid?: string };
          };
          const prId = payload.variables?.pullRequestId ?? "";
          if (state.beforeGraphql) state.pulls = state.pulls.map(state.beforeGraphql);
          if (state.mergeOnNextGraphql) {
            state.mergeOnNextGraphql = false;
            state.pulls = state.pulls.map((p) =>
              p.node_id === prId ? { ...p, state: "closed", merged_at: "2026-12-21T18:05:00Z" } : p,
            );
            return send(res, 200, {
              data: { enqueuePullRequest: null },
              errors: [{ message: "Pull request is already merged" }],
            });
          }
          if (state.enqueuedNodeIds.has(prId)) {
            return send(res, 200, {
              data: { enqueuePullRequest: null },
              errors: [{ message: "Pull request is already in the merge queue" }],
            });
          }
          const expected = payload.variables?.expectedHeadOid;
          if (
            expected !== undefined &&
            expected !== state.pulls.find((p) => p.node_id === prId)?.head.sha
          ) {
            return send(res, 200, { errors: [{ message: "head changed" }] });
          }
          state.enqueuedNodeIds.add(prId);
          return send(res, 200, {
            data: {
              enqueuePullRequest: {
                mergeQueueEntry: { id: `MQE_${prId}`, position: 1, state: "QUEUED" },
              },
            },
          });
        }

        return send(res, 404, { message: `Unhandled ${method} ${rawUrl}` });
      });
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        state,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });

export const SHIP_NODE: ShipNode = {
  kind: "ship",
  id: "ship",
  label: "Ship PR",
  station: "shipping_dock",
  action: "enqueue_merge",
  capabilities: ["github_ship"],
  requiredChecks: ["unit"],
  portJsonSchemas: {
    shipped: { type: "object", properties: {}, required: [], additionalProperties: false },
    conflict: { type: "object", properties: {}, required: [], additionalProperties: false },
    blocked: { type: "object", properties: {}, required: [], additionalProperties: false },
  },
};

export const CREATE_PR_NODE: ShipNode = {
  ...SHIP_NODE,
  action: "create_pr",
};

export const POLICY_DIGEST = "a".repeat(64);
export const CHECK_SPEC_DIGESTS = { unit: "b".repeat(64) };

export const makeAttestations = (
  treeSha: string,
  env: {
    readonly baseTreeSha: string;
    readonly toolchainDigest: string;
    readonly depsDigest: string;
  },
  policyDigest = POLICY_DIGEST,
): ReadonlyArray<Attestation> => [
  {
    kind: "human_approval",
    gateId: "gate-1",
    port: "approve",
    sourceTreeSha: treeSha,
    policyDigest,
    seq: 10,
  },
  {
    kind: "machine_proof",
    checkId: "unit",
    checkSpecDigest: CHECK_SPEC_DIGESTS.unit,
    toolchainDigest: env.toolchainDigest,
    depsDigest: env.depsDigest,
    treeSha,
    treeKind: "source",
    status: "pass",
    covers: ["src/app.ts"],
    seq: 8,
  },
];

/**
 * In `dir`: GitHub's repository with one commit on main, the factory's own with that tree and
 * the next one, and the App's private key.
 */
export const seedShipRepos = (dir: string) => {
  const remoteBare = join(dir, "remote.git");
  const localBare = join(dir, "local.git");
  git(remoteBare, ["init", "--bare", "--initial-branch=main", remoteBare]);
  git(localBare, ["init", "--bare", "--initial-branch=main", localBare]);

  const baseTreeSha = makeTree(remoteBare, { "README.md": "hello\n" });
  const baseCommitSha = git(remoteBare, ["commit-tree", baseTreeSha], "initial commit\n");
  git(remoteBare, ["update-ref", "refs/heads/main", baseCommitSha]);

  // Seed local bare with baseTreeSha and modified nextTreeSha.
  makeTree(localBare, { "README.md": "hello\n" });
  const nextTreeSha = makeTree(localBare, {
    "README.md": "hello\n",
    "src/app.ts": "export const x = 1;\n",
  });

  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const keyFile = join(dir, "app.pem");
  writeFileSync(keyFile, pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), {
    mode: 0o600,
  });
  return { remoteBare, localBare, keyFile, baseTreeSha, baseCommitSha, nextTreeSha };
};
