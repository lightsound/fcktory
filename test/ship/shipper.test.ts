import { vi, afterAll } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { Shipper } from "../../src/engine/services.ts";
import { initialEngineState } from "../../src/engine/trail.ts";
import { verifyShipStamp } from "../../src/ship/attestation.ts";
import { githubShipperLayer } from "../../src/ship/shipper.ts";
import {
  CHECK_SPEC_DIGESTS,
  CREATE_PR_NODE,
  GIT_ENV,
  type MockPull,
  POLICY_DIGEST,
  SHIP_NODE,
  git,
  makeAttestations,
  makeTree,
  seedShipRepos,
  startMockGitHubForBareRepo,
} from "../support/ship-world.ts";

// Keep the askpass directories the shipper makes inside the current test's fixture.
vi.mock("node:os", async (original) => {
  const os = await original<typeof import("node:os")>();
  const fs = await import("node:fs");
  const root = fs.mkdtempSync(os.tmpdir() + "/fck-ship-suite-");
  return { ...os, tmpdir: vi.fn(() => root) };
});
const suiteRoot = tmpdir();
afterAll(() => {
  if (basename(suiteRoot).startsWith("fck-ship-suite-"))
    rmSync(suiteRoot, { recursive: true, force: true });
});

let dir = "";
let remoteBare = "";
let localBare = "";
let keyFile = "";
let baseTreeSha = "";
let baseCommitSha = "";
let nextTreeSha = "";

beforeEach(() => {
  dir = mkdtempSync(join(suiteRoot, "fck-shipper-"));
  vi.mocked(tmpdir).mockReturnValue(dir);
  ({ remoteBare, localBare, keyFile, baseTreeSha, baseCommitSha, nextTreeSha } =
    seedShipRepos(dir));
});

afterEach(() => {
  vi.mocked(tmpdir).mockReturnValue(suiteRoot);
  rmSync(dir, { recursive: true, force: true });
});

type MockServer = Awaited<ReturnType<typeof startMockGitHubForBareRepo>>;
const withRemote = <E>(test: (gh: MockServer) => Effect.Effect<void, E>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => startMockGitHubForBareRepo("acme", "widget", remoteBare)),
    test,
    (gh) => Effect.promise(() => gh.close()),
  );

const target = () => ({
  owner: "acme",
  repo: "widget",
  baseBranch: "main",
  remoteUrl: "https://github.com/acme/widget.git",
  appId: 101,
  installationId: 202,
  privateKeyFile: keyFile,
});

const deliver = (
  gh: MockServer,
  runId: string,
  node = CREATE_PR_NODE,
  remoteUrl = `file://${remoteBare}`,
) => {
  const env = { baseTreeSha, toolchainDigest: "tc-1", depsDigest: "dep-1" };
  return Effect.flatMap(Shipper, (s) =>
    s.ship({
      scope: [],
      state: initialEngineState(runId),
      runId,
      node,
      treeSha: nextTreeSha,
      baseTreeSha,
      attestations: makeAttestations(nextTreeSha, env),
      policyDigest: POLICY_DIGEST,
      env,
      checkSpecDigests: CHECK_SPEC_DIGESTS,
    }),
  ).pipe(
    Effect.provide(
      githubShipperLayer({
        ...target(),
        gitDir: localBare,
        remoteUrl,
        allowLocalRemote: true,
        apiBaseUrl: gh.baseUrl,
      }),
    ),
  );
};

const notes = "refs/notes/fcktory";
const branchRef = "refs/heads/fcktory/audit";
const replaceHead = (gh: MockServer, change: (raw: string) => string) => {
  const old = git(remoteBare, ["rev-parse", branchRef]);
  const raw = execFileSync("git", [`--git-dir=${remoteBare}`, "cat-file", "commit", old], {
    env: GIT_ENV,
    encoding: "utf8",
  });
  const head = git(remoteBare, ["hash-object", "-t", "commit", "-w", "--stdin"], change(raw));
  expect(head).not.toBe(old);
  git(remoteBare, ["notes", "--ref=" + notes, "copy", old, head]);
  git(remoteBare, ["update-ref", branchRef, head, old]);
  const pr = gh.state.pulls[0]!;
  gh.state.pulls = [{ ...pr, head: { ...pr.head, sha: head } }];
  return head;
};

describe("M3-4 audit", () => {
  it.effect("B1 pins the verified head when the branch changes at enqueue", () =>
    withRemote((gh) =>
      Effect.gen(function* () {
        gh.state.beforeGraphql = (pr) => {
          git(remoteBare, ["update-ref", branchRef, baseCommitSha]);
          return { ...pr, head: { ...pr.head, sha: baseCommitSha } };
        };
        const result = yield* Effect.result(deliver(gh, "audit", SHIP_NODE));
        expect(gh.state.enqueuedNodeIds.size).toBe(0);
        expect(Result.isFailure(result) || result.success.port === "conflict").toBe(true);
        const body = gh.state.calls.find((c) => c.url === "/graphql")!.body;
        const payload = JSON.parse(body) as {
          query: string;
          variables: { expectedHeadOid: string };
        };
        expect(payload.query).toContain("$expectedHeadOid: GitObjectID!");
        expect(payload.query).toContain("expectedHeadOid: $expectedHeadOid");
        expect(payload.variables.expectedHeadOid).toBe(git(localBare, ["rev-parse", branchRef]));
      }),
    ),
  );

  for (const field of ["head", "base", "node", "number", "absent", "unchanged"]) {
    it.effect(`B1 rechecks ${field} after already queued`, () =>
      withRemote((gh) =>
        Effect.gen(function* () {
          const first = yield* deliver(gh, "audit", SHIP_NODE);
          expect(first.queued).toBe(true);
          gh.state.beforeGraphql = (pr) => {
            if (field === "head") return { ...pr, head: { ...pr.head, sha: baseCommitSha } };
            if (field === "base") return { ...pr, base: { ref: "release" } };
            if (field === "node") return { ...pr, node_id: "other" };
            if (field === "number") return { ...pr, number: 99 };
            if (field === "absent") return { ...pr, head: { ...pr.head, ref: "elsewhere" } };
            return pr;
          };
          const retry = yield* deliver(gh, "audit", SHIP_NODE);
          expect(retry.port).toBe(field === "unchanged" ? "shipped" : "conflict");
          expect(gh.state.calls.at(-1)?.method).toBe("GET");
          if (field === "unchanged") expect(retry.queued).toBe(true);
        }),
      ),
    );
  }

  for (const scenario of [
    "revert",
    "merged",
    "rewrite",
    "race",
    "extra parent",
    "message",
    "missing note",
    "author",
    "committer",
    "parent tree",
  ]) {
    it.effect(
      `${["revert", "merged", "rewrite", "race", "extra parent"].includes(scenario) ? "B2" : "N4"} rejects ${scenario}`,
      () =>
        withRemote((gh) =>
          Effect.gen(function* () {
            expect((yield* deliver(gh, "audit")).port).toBe("shipped");
            if (scenario === "author" || scenario === "committer") {
              replaceHead(gh, (raw) =>
                raw.replace(`${scenario} fcktory-shipper`, `${scenario} other`),
              );
            } else if (scenario === "extra parent") {
              const side = git(
                remoteBare,
                ["commit-tree", baseTreeSha],
                "unreviewed side history\n",
              );
              replaceHead(gh, (raw) =>
                raw.replace(`parent ${baseCommitSha}`, `parent ${baseCommitSha}\nparent ${side}`),
              );
            } else if (scenario === "message") {
              replaceHead(gh, (raw) => raw.replace("\n\n", "\n\nchanged subject: "));
            } else if (scenario === "missing note") {
              git(remoteBare, ["update-ref", "-d", notes]);
            } else if (scenario === "rewrite") {
              const other = git(remoteBare, ["commit-tree", baseTreeSha], "replacement root\n");
              git(remoteBare, ["update-ref", "refs/heads/main", other]);
            } else {
              const tree = makeTree(remoteBare, { unreviewed: "secret" });
              const bad = git(
                remoteBare,
                ["commit-tree", tree, "-p", baseCommitSha],
                "unreviewed\n",
              );
              const parent =
                scenario === "parent tree"
                  ? bad
                  : git(remoteBare, ["commit-tree", baseTreeSha, "-p", bad], "revert\n");
              const head = replaceHead(gh, (raw) =>
                raw.replace(`parent ${baseCommitSha}`, `parent ${parent}`),
              );
              if (scenario === "parent tree")
                git(remoteBare, ["update-ref", "refs/heads/main", bad]);
              if (scenario === "race") {
                git(remoteBare, ["update-ref", "-d", branchRef]);
                gh.state.pulls = [];
                gh.state.onNextGetPulls = () => {
                  git(remoteBare, ["update-ref", branchRef, head]);
                };
              }
              if (scenario === "merged") {
                const merge = git(
                  remoteBare,
                  ["commit-tree", nextTreeSha, "-p", baseCommitSha, "-p", head],
                  "merge\n",
                );
                git(remoteBare, ["update-ref", "refs/heads/main", merge]);
                git(remoteBare, ["update-ref", "-d", branchRef]);
                gh.state.pulls = [
                  { ...gh.state.pulls[0]!, state: "closed", merged_at: "2026-12-22T00:00:00Z" },
                ];
              }
            }
            expect((yield* deliver(gh, "audit")).port).toBe("conflict");
          }),
        ),
    );
  }

  it.effect(
    "B2 uses the most recent notes snapshot when a missing branch merges during recovery",
    () =>
      withRemote((gh) =>
        Effect.gen(function* () {
          const first = yield* deliver(gh, "audit");
          const valid = git(remoteBare, ["rev-parse", notes]);
          git(remoteBare, ["update-ref", "-d", branchRef]);
          git(remoteBare, ["update-ref", "-d", notes]);
          // The note is visible only on the second fetch, between the open and merged views.
          gh.state.flipOpenToMergedAfterFirstGet = true;
          gh.state.onNextGetPulls = () => {
            git(remoteBare, ["update-ref", notes, valid]);
            gh.state.onNextGetPulls = () => {
              git(remoteBare, ["update-ref", "-d", notes]);
            };
          };
          expect(yield* deliver(gh, "audit")).toMatchObject({
            port: "shipped",
            commitSha: first.commitSha,
            queued: false,
          });
          expect(git(remoteBare, ["for-each-ref", branchRef])).toBe("");
        }),
      ),
  );

  it.effect("N4 branch creation never advances a competing ref even by fast-forward", () =>
    withRemote((gh) =>
      Effect.gen(function* () {
        gh.state.onNextGetPulls = () => {
          git(remoteBare, ["update-ref", branchRef, baseCommitSha]);
        };
        const result = yield* deliver(gh, "audit");
        expect(git(remoteBare, ["rev-parse", branchRef])).toBe(baseCommitSha);
        expect(result.port).toBe("conflict");
        expect(gh.state.pulls).toHaveLength(0);
      }),
    ),
  );

  it.effect("N4 retries notes push from the concurrent writer's tip", () =>
    withRemote((gh) =>
      Effect.gen(function* () {
        const first = yield* deliver(gh, "other");
        let concurrent = "";
        gh.state.onNextGetPulls = () => {
          git(remoteBare, ["notes", "--ref=" + notes, "add", "-m", "another run", baseCommitSha]);
          concurrent = git(remoteBare, ["rev-parse", notes]);
        };
        const result = yield* deliver(gh, "audit");
        expect(result.port).toBe("shipped");
        expect(git(remoteBare, ["rev-parse", notes + "^"])).toBe(concurrent);
        expect(git(remoteBare, ["notes", "--ref=" + notes, "show", baseCommitSha])).toBe(
          "another run",
        );
        for (const sha of [first.commitSha!, result.commitSha!]) {
          expect(git(remoteBare, ["notes", "--ref=" + notes, "show", sha])).toBe(
            git(localBare, ["notes", "--ref=" + notes, "show", sha]),
          );
        }
      }),
    ),
  );

  it.effect("N4 refuses multiple matching PRs", () =>
    withRemote((gh) =>
      Effect.gen(function* () {
        yield* deliver(gh, "audit");
        gh.state.pulls.push({ ...gh.state.pulls[0]!, number: 11, node_id: "other" });
        expect((yield* deliver(gh, "audit")).port).toBe("conflict");
        git(remoteBare, ["update-ref", "-d", branchRef]);
        expect((yield* deliver(gh, "audit")).port).toBe("conflict");
        expect(git(remoteBare, ["for-each-ref", branchRef])).toBe("");
      }),
    ),
  );

  for (const field of ["head", "base"]) {
    it.effect(`N4 refuses POST pulls mismatched ${field}`, () =>
      withRemote((gh) =>
        Effect.gen(function* () {
          gh.state.createdResponse = (pr) =>
            field === "head"
              ? { ...pr, head: { ...pr.head, sha: baseCommitSha } }
              : { ...pr, base: { ref: "other" } };
          const conflict = yield* deliver(gh, "audit", SHIP_NODE);
          expect(conflict).toMatchObject({
            port: "conflict",
            prUrl: gh.state.pulls[0]!.html_url,
            prNumber: 10,
          });
          expect(gh.state.enqueuedNodeIds.size).toBe(0);
        }),
      ),
    );
  }

  it.effect("N1 refuses an unrelated HTTPS remote before token issuance", () =>
    withRemote((gh) =>
      Effect.gen(function* () {
        const fetch = vi
          .spyOn(globalThis, "fetch")
          .mockRejectedValue(new Error("unexpected network"));
        try {
          const result = yield* Effect.result(
            deliver(gh, "audit", SHIP_NODE, "https://example.invalid/acme/widget.git"),
          );
          expect(Result.isFailure(result) && result.failure.reason).toMatch(/rejected remoteUrl/);
          expect(fetch).not.toHaveBeenCalled();
        } finally {
          fetch.mockRestore();
        }
      }),
    ),
  );
});

describe("GitHub App idempotent Shipper (local bare Git + mock GitHub API)", () => {
  it.effect(
    "1. ships attested commit + notes to remote bare Git, creates PR, and enqueues merge queue",
    () =>
      Effect.gen(function* () {
        const gh = yield* Effect.promise(() =>
          startMockGitHubForBareRepo("acme", "widget", remoteBare),
        );
        try {
          const env = { baseTreeSha, toolchainDigest: "tc-1", depsDigest: "dep-1" };
          const layer = githubShipperLayer({
            gitDir: localBare,
            owner: "acme",
            repo: "widget",
            baseBranch: "main",
            remoteUrl: `file://${remoteBare}`,
            allowLocalRemote: true,
            apiBaseUrl: gh.baseUrl,
            appId: 101,
            installationId: 202,
            privateKeyFile: keyFile,
            enqueue: true,
          });

          const res = yield* Effect.gen(function* () {
            const shipper = yield* Shipper;
            return yield* shipper.ship({
              scope: [],
              state: initialEngineState("run-ship-1"),
              runId: "run-ship-1",
              node: SHIP_NODE,
              treeSha: nextTreeSha,
              baseTreeSha,
              attestations: makeAttestations(nextTreeSha, env),
              policyDigest: POLICY_DIGEST,
              env,
              checkSpecDigests: CHECK_SPEC_DIGESTS,
            });
          }).pipe(Effect.provide(layer));

          expect(res.port).toBe("shipped");
          expect(res.branch).toBe("fcktory/run-ship-1");
          expect(res.commitSha).toMatch(/^[0-9a-f]{40}$/);
          expect(res.prNumber).toBe(10);
          expect(res.prUrl).toBe("https://github.com/acme/widget/pull/10");
          expect(res.queued).toBe(true);
          expect(res.attestationsDigest).toMatch(/^[0-9a-f]{64}$/);

          // Verify remote bare Git branch + notes + independent verifyShipStamp.
          const remoteHead = git(remoteBare, ["rev-parse", "refs/heads/fcktory/run-ship-1"]);
          expect(remoteHead).toBe(res.commitSha);
          const remoteMsg = git(remoteBare, ["log", "-1", "--format=%B", remoteHead]);
          const remoteNote = git(remoteBare, [
            "notes",
            "--ref=refs/notes/fcktory",
            "show",
            remoteHead,
          ]);
          const verified = yield* verifyShipStamp({
            commitMessage: remoteMsg,
            noteJson: remoteNote,
            expectedTreeSha: nextTreeSha,
            expectedRunId: "run-ship-1",
            expectedPolicyDigest: POLICY_DIGEST,
            expectedBaseTreeSha: baseTreeSha,
            expectedEnv: env,
            expectedRequiredChecks: ["unit"],
            expectedCheckSpecDigests: CHECK_SPEC_DIGESTS,
          });
          expect(verified.attestationsDigest).toBe(res.attestationsDigest);
          expect(gh.state.pulls).toHaveLength(1);
          expect(gh.state.enqueuedNodeIds.has("PR_kwDO_10")).toBe(true);

          // Ensure temporary tracking refs were cleaned up in localBare.
          const trackingRefs = git(localBare, ["for-each-ref", "refs/fcktory/remote"]);
          expect(trackingRefs).toBe("");
        } finally {
          yield* Effect.promise(() => gh.close());
        }
      }),
  );

  it.effect(
    "2. idempotently retries after crash without creating duplicate PRs (including already-merged)",
    () =>
      Effect.gen(function* () {
        const gh = yield* Effect.promise(() =>
          startMockGitHubForBareRepo("acme", "widget", remoteBare),
        );
        try {
          const env = { baseTreeSha, toolchainDigest: "tc-1", depsDigest: "dep-1" };
          const layer = githubShipperLayer({
            gitDir: localBare,
            owner: "acme",
            repo: "widget",
            baseBranch: "main",
            remoteUrl: `file://${remoteBare}`,
            allowLocalRemote: true,
            apiBaseUrl: gh.baseUrl,
            appId: 101,
            installationId: 202,
            privateKeyFile: keyFile,
            enqueue: true,
          });
          const req = {
            scope: [] as const,
            state: initialEngineState("run-idem-1"),
            runId: "run-idem-1",
            node: SHIP_NODE,
            treeSha: nextTreeSha,
            baseTreeSha,
            attestations: makeAttestations(nextTreeSha, env),
            policyDigest: POLICY_DIGEST,
            env,
            checkSpecDigests: CHECK_SPEC_DIGESTS,
          };

          const first = yield* Effect.flatMap(Shipper, (s) => s.ship(req)).pipe(
            Effect.provide(layer),
          );
          const second = yield* Effect.flatMap(Shipper, (s) => s.ship(req)).pipe(
            Effect.provide(layer),
          );
          expect(second).toEqual(first);
          expect(gh.state.pulls).toHaveLength(1);

          // Mark the exact same stamped PR as already merged, advance remote main, AND delete
          // remote refs/heads/fcktory/run-idem-1 (GitHub delete_branch_on_merge), then retry!
          const mergedMain = git(
            remoteBare,
            ["commit-tree", nextTreeSha, "-p", baseCommitSha, "-p", first.commitSha!],
            "Merge pull request #10\n",
          );
          git(remoteBare, ["update-ref", "refs/heads/main", mergedMain]);
          git(remoteBare, ["update-ref", "-d", "refs/heads/fcktory/run-idem-1"]);
          gh.state.pulls[0] = {
            ...gh.state.pulls[0]!,
            state: "closed",
            merged_at: "2026-12-21T18:00:00Z",
          };
          const third = yield* Effect.flatMap(Shipper, (s) => s.ship(req)).pipe(
            Effect.provide(layer),
          );
          expect(third.port).toBe("shipped");
          expect(third.commitSha).toBe(first.commitSha);
          expect(third.prNumber).toBe(first.prNumber);
          expect(third.prUrl).toBe(first.prUrl);
          expect(third.queued).toBe(false);
          expect(gh.state.pulls).toHaveLength(1);
          // Deleted head branch must NOT be recreated on remote.
          expect(git(remoteBare, ["for-each-ref", "refs/heads/fcktory/run-idem-1"])).toBe("");

          // Also verify recovery from a brand-new bare repo that lacks the local commit object:
          // (a) When GitHub's immutable refs/pull/10/head holds the genuine commit, fetch & verify full commit!
          const freshBare = join(dir, "fresh-resume.git");
          git(freshBare, ["init", "--bare", "--initial-branch=main", freshBare]);
          const squashMain = git(
            remoteBare,
            ["commit-tree", nextTreeSha, "-p", baseCommitSha],
            "Squash merge #10\n",
          );
          git(remoteBare, ["update-ref", "refs/heads/main", squashMain]);
          git(remoteBare, ["update-ref", "refs/pull/10/head", first.commitSha!]);
          const freshLayer = githubShipperLayer({
            gitDir: freshBare,
            owner: "acme",
            repo: "widget",
            baseBranch: "main",
            remoteUrl: `file://${remoteBare}`,
            allowLocalRemote: true,
            apiBaseUrl: gh.baseUrl,
            appId: 101,
            installationId: 202,
            privateKeyFile: keyFile,
            enqueue: true,
          });
          const fourth = yield* Effect.flatMap(Shipper, (s) => s.ship(req)).pipe(
            Effect.provide(freshLayer),
          );
          expect(fourth.port).toBe("shipped");
          expect(fourth.commitSha).toBe(first.commitSha);
          expect(fourth.prNumber).toBe(first.prNumber);
          expect(fourth.queued).toBe(false);

          // (b) If refs/pull/10/head is missing on remote and commit is missing locally, MUST fail closed (conflict),
          //     never accept note-only match without verifying the commit object!
          const freshBare2 = join(dir, "fresh-missing-pr-ref.git");
          git(freshBare2, ["init", "--bare", "--initial-branch=main", freshBare2]);
          git(remoteBare, ["update-ref", "-d", "refs/pull/10/head"]);
          const missingCommitRes = yield* Effect.flatMap(Shipper, (s) => s.ship(req)).pipe(
            Effect.provide(
              githubShipperLayer({
                gitDir: freshBare2,
                owner: "acme",
                repo: "widget",
                baseBranch: "main",
                remoteUrl: `file://${remoteBare}`,
                allowLocalRemote: true,
                apiBaseUrl: gh.baseUrl,
                appId: 101,
                installationId: 202,
                privateKeyFile: keyFile,
                enqueue: true,
              }),
            ),
          );
          expect(missingCommitRes.port).toBe("conflict");

          // (c) Tampered commit C_evil with different tree + copied note + refs/pull/10/head -> C_evil:
          //     verifyStampedCommitObject MUST reject it as conflict!
          const evilTree = makeTree(remoteBare, { "README.md": "EVIL\n" });
          const origMsg2 = git(remoteBare, ["log", "-1", "--format=%B", first.commitSha!]);
          const origNote2 = git(remoteBare, [
            "notes",
            "--ref=refs/notes/fcktory",
            "show",
            first.commitSha!,
          ]);
          const evilCommit = execFileSync(
            "git",
            [`--git-dir=${remoteBare}`, "commit-tree", evilTree, "-p", baseCommitSha],
            {
              env: {
                ...GIT_ENV,
                GIT_AUTHOR_NAME: "fcktory-shipper",
                GIT_AUTHOR_EMAIL: "fcktory-shipper@users.noreply.github.com",
                GIT_AUTHOR_DATE: "@0 +0000",
                GIT_COMMITTER_NAME: "fcktory-shipper",
                GIT_COMMITTER_EMAIL: "fcktory-shipper@users.noreply.github.com",
                GIT_COMMITTER_DATE: "@0 +0000",
              },
              encoding: "utf8",
              input: origMsg2,
            },
          ).trim();
          git(remoteBare, [
            "notes",
            "--ref=refs/notes/fcktory",
            "add",
            "-m",
            origNote2,
            evilCommit,
          ]);
          git(remoteBare, ["update-ref", "refs/pull/10/head", evilCommit]);
          gh.state.pulls[0] = {
            ...gh.state.pulls[0]!,
            head: { ...gh.state.pulls[0]!.head, sha: evilCommit },
          };
          const freshBare3 = join(dir, "fresh-evil-pr.git");
          git(freshBare3, ["init", "--bare", "--initial-branch=main", freshBare3]);
          const evilRes = yield* Effect.flatMap(Shipper, (s) => s.ship(req)).pipe(
            Effect.provide(
              githubShipperLayer({
                gitDir: freshBare3,
                owner: "acme",
                repo: "widget",
                baseBranch: "main",
                remoteUrl: `file://${remoteBare}`,
                allowLocalRemote: true,
                apiBaseUrl: gh.baseUrl,
                appId: 101,
                installationId: 202,
                privateKeyFile: keyFile,
                enqueue: true,
              }),
            ),
          );
          expect(evilRes.port).toBe("conflict");

          // (d) Stale NOTES_REF race (N1 -> N2): initial fetch sees N1 (from prior run) and no branch,
          //     then a concurrent worker lands C2 + note N2 + merges + deletes branch before GET /pulls.
          //     verifyMergedPr MUST refresh NOTES_REF from N1 -> N2 and recover shipped!
          const staleNotesTree = makeTree(localBare, {
            "README.md": "hello\n",
            "stale.txt": "N2\n",
          });
          git(remoteBare, ["update-ref", "refs/heads/main", baseCommitSha]);
          const run2Req = {
            ...req,
            runId: "run-idem-stale-notes",
            state: initialEngineState("run-idem-stale-notes"),
            treeSha: staleNotesTree,
            attestations: makeAttestations(staleNotesTree, env),
          };
          const seeded2 = yield* Effect.flatMap(Shipper, (s) => s.ship(run2Req)).pipe(
            Effect.provide(layer),
          );
          expect(seeded2.port).toBe("shipped");
          const notesN2 = git(remoteBare, ["rev-parse", "refs/notes/fcktory"]);
          const notesN1 = git(remoteBare, ["rev-parse", `${notesN2}^`]);
          // Rewind remote refs/notes/fcktory to N1 and delete remote branch before initial fetch;
          // when GET /pulls runs (after initial fetch already read N1), restore N2 + refs/pull/<n>/head!
          git(remoteBare, ["update-ref", "refs/notes/fcktory", notesN1]);
          git(remoteBare, ["update-ref", "-d", "refs/heads/fcktory/run-idem-stale-notes"]);
          const prNum2 = seeded2.prNumber!;
          gh.state.pulls = [
            {
              number: prNum2,
              node_id: `PR_kwDO_${prNum2}`,
              html_url: `https://github.com/acme/widget/pull/${prNum2}`,
              state: "closed",
              merged_at: "2026-12-21T18:20:00Z",
              title: "fcktory: ship run-idem-stale-notes",
              body: "",
              head: {
                ref: "fcktory/run-idem-stale-notes",
                sha: seeded2.commitSha!,
                repo: { full_name: "acme/widget" },
              },
              base: { ref: "main" },
            },
          ];
          gh.state.onNextGetPulls = () => {
            git(remoteBare, ["update-ref", "refs/notes/fcktory", notesN2]);
            git(remoteBare, ["update-ref", `refs/pull/${prNum2}/head`, seeded2.commitSha!]);
          };
          const staleNotesRecovered = yield* Effect.flatMap(Shipper, (s) => s.ship(run2Req)).pipe(
            Effect.provide(layer),
          );
          expect(staleNotesRecovered.port).toBe("shipped");
          expect(staleNotesRecovered.commitSha).toBe(seeded2.commitSha);
          expect(staleNotesRecovered.queued).toBe(false);
        } finally {
          yield* Effect.promise(() => gh.close());
        }
      }),
  );

  it.effect(
    "3. handles 422 races, non-duplicate 422 errors, deleted-fork PRs, and merged-during-enqueue races",
    () =>
      Effect.gen(function* () {
        const gh = yield* Effect.promise(() =>
          startMockGitHubForBareRepo("acme", "widget", remoteBare),
        );
        try {
          const env = { baseTreeSha, toolchainDigest: "tc-1", depsDigest: "dep-1" };
          const layer = githubShipperLayer({
            gitDir: localBare,
            owner: "acme",
            repo: "widget",
            baseBranch: "main",
            remoteUrl: `file://${remoteBare}`,
            allowLocalRemote: true,
            apiBaseUrl: gh.baseUrl,
            appId: 101,
            installationId: 202,
            privateKeyFile: keyFile,
            enqueue: false,
          });

          // Pre-seed deleted-fork PRs (head.repo: null) with the same branch name: must be ignored (fail-closed).
          gh.state.pulls = [
            {
              number: 1,
              node_id: "PR_fork_1",
              html_url: "https://github.com/acme/widget/pull/1",
              state: "closed",
              merged_at: null,
              title: "deleted fork same owner",
              body: "",
              head: {
                ref: "fcktory/run-race-422",
                sha: "f".repeat(40),
                repo: null,
                user: { login: "acme" },
              },
              base: { ref: "main" },
            },
            {
              number: 2,
              node_id: "PR_fork_2",
              html_url: "https://github.com/acme/widget/pull/2",
              state: "closed",
              merged_at: null,
              title: "deleted fork ghost user",
              body: "",
              head: {
                ref: "fcktory/run-race-422",
                sha: "e".repeat(40),
                repo: null,
                user: null,
              },
              base: { ref: "main" },
            },
          ];

          const req = {
            scope: [] as const,
            state: initialEngineState("run-race-422"),
            runId: "run-race-422",
            node: CREATE_PR_NODE,
            treeSha: nextTreeSha,
            baseTreeSha,
            attestations: makeAttestations(nextTreeSha, env),
            policyDigest: POLICY_DIGEST,
            env,
            checkSpecDigests: CHECK_SPEC_DIGESTS,
          };
          const seeded = yield* Effect.flatMap(Shipper, (s) => s.ship(req)).pipe(
            Effect.provide(layer),
          );
          expect(seeded.port).toBe("shipped");

          // (a) 422 Already Exists with matching PR appearing on re-query -> idempotent recovery.
          const winningPr: MockPull = {
            number: 77,
            node_id: "PR_kwDO_77",
            html_url: "https://github.com/acme/widget/pull/77",
            state: "open",
            merged_at: null,
            title: "fcktory: ship run-race-422",
            body: "raced",
            head: {
              ref: "fcktory/run-race-422",
              sha: seeded.commitSha!,
              repo: { full_name: "acme/widget" },
            },
            base: { ref: "main" },
          };
          gh.state.pulls = [];
          gh.state.failNextCreateWith422AndInsert = winningPr;

          const recovered = yield* Effect.flatMap(Shipper, (s) => s.ship(req)).pipe(
            Effect.provide(layer),
          );
          expect(recovered.port).toBe("shipped");
          expect(recovered.prNumber).toBe(77);
          expect(recovered.prUrl).toBe("https://github.com/acme/widget/pull/77");
          expect(recovered.commitSha).toBe(seeded.commitSha);

          // (b) 422 without any existing PR (e.g. propagation delay) -> retryable PartDefect, NOT conflict.
          gh.state.pulls = [];
          gh.state.failNextCreateWith422Only = true;
          const res422Only = yield* Effect.result(
            Effect.flatMap(Shipper, (s) => s.ship(req)).pipe(Effect.provide(layer)),
          );
          expect(Result.isFailure(res422Only)).toBe(true);

          // (c) Open PR merges between GET /pulls and POST /graphql enqueue -> recovers shipped (queued: false).
          gh.state.pulls = [winningPr];
          gh.state.mergeOnNextGraphql = true;
          const enqueueLayer = githubShipperLayer({
            gitDir: localBare,
            owner: "acme",
            repo: "widget",
            baseBranch: "main",
            remoteUrl: `file://${remoteBare}`,
            allowLocalRemote: true,
            apiBaseUrl: gh.baseUrl,
            appId: 101,
            installationId: 202,
            privateKeyFile: keyFile,
            enqueue: true,
          });
          const mergedMidEnqueue = yield* Effect.flatMap(Shipper, (s) =>
            s.ship({ ...req, node: SHIP_NODE }),
          ).pipe(Effect.provide(enqueueLayer));
          expect(mergedMidEnqueue.port).toBe("shipped");
          expect(mergedMidEnqueue.prNumber).toBe(77);
          expect(mergedMidEnqueue.queued).toBe(false);

          // (d) Race where delete_branch_on_merge deletes remote branch BEFORE REST reflects state="closed":
          //     findExistingPullRequest sees open -> re-fetches -> re-queries -> sees merged -> verifies refs/pull/77/head -> shipped!
          git(remoteBare, ["update-ref", "refs/pull/77/head", seeded.commitSha!]);
          git(remoteBare, ["update-ref", "-d", "refs/heads/fcktory/run-race-422"]);
          gh.state.pulls = [winningPr];
          gh.state.flipOpenToMergedAfterFirstGet = true;
          const raceOpenToMerged = yield* Effect.flatMap(Shipper, (s) => s.ship(req)).pipe(
            Effect.provide(layer),
          );
          expect(raceOpenToMerged.port).toBe("shipped");
          expect(raceOpenToMerged.prNumber).toBe(77);
          expect(raceOpenToMerged.queued).toBe(false);
        } finally {
          yield* Effect.promise(() => gh.close());
        }
      }),
  );

  it.effect(
    "4. protects existing remote refs on tree/message/author/base/PR conflicts and recovers stale unpushed local refs",
    () =>
      Effect.gen(function* () {
        const gh = yield* Effect.promise(() =>
          startMockGitHubForBareRepo("acme", "widget", remoteBare),
        );
        try {
          const env = { baseTreeSha, toolchainDigest: "tc-1", depsDigest: "dep-1" };
          const mkLayer = () =>
            githubShipperLayer({
              gitDir: localBare,
              owner: "acme",
              repo: "widget",
              baseBranch: "main",
              remoteUrl: `file://${remoteBare}`,
              allowLocalRemote: true,
              apiBaseUrl: gh.baseUrl,
              appId: 101,
              installationId: 202,
              privateKeyFile: keyFile,
              enqueue: false,
            });

          // (i) Existing remote branch has a different tree.
          const otherTree = makeTree(remoteBare, { "README.md": "different\n" });
          const foreignCommit = git(
            remoteBare,
            ["commit-tree", otherTree, "-p", baseCommitSha],
            "foreign commit\n",
          );
          git(remoteBare, ["update-ref", "refs/heads/fcktory/run-conflict-tree", foreignCommit]);

          const resTree = yield* Effect.flatMap(Shipper, (s) =>
            s.ship({
              scope: [],
              state: initialEngineState("run-conflict-tree"),
              runId: "run-conflict-tree",
              node: CREATE_PR_NODE,
              treeSha: nextTreeSha,
              baseTreeSha,
              attestations: makeAttestations(nextTreeSha, env),
              policyDigest: POLICY_DIGEST,
              env,
              checkSpecDigests: CHECK_SPEC_DIGESTS,
            }),
          ).pipe(Effect.provide(mkLayer()));
          expect(resTree.port).toBe("conflict");
          expect(git(remoteBare, ["rev-parse", "refs/heads/fcktory/run-conflict-tree"])).toBe(
            foreignCommit,
          );

          // (ii) Existing PR targets a different baseBranch or was closed without merging,
          //      AND tampered commit subject/author on remote branch is rejected as conflict.
          const resPrBase = yield* Effect.flatMap(Shipper, (s) =>
            s.ship({
              scope: [],
              state: initialEngineState("run-conflict-pr"),
              runId: "run-conflict-pr",
              node: CREATE_PR_NODE,
              treeSha: nextTreeSha,
              baseTreeSha,
              attestations: makeAttestations(nextTreeSha, env),
              policyDigest: POLICY_DIGEST,
              env,
              checkSpecDigests: CHECK_SPEC_DIGESTS,
            }),
          ).pipe(Effect.provide(mkLayer()));
          expect(resPrBase.port).toBe("shipped");

          // Tamper remote branch commit message by injecting `[skip ci]` while keeping identical tree,
          // trailers, and copied attestation note -> verifyStampedCommitObject must reject as conflict!
          const origMsg = git(remoteBare, ["log", "-1", "--format=%B", resPrBase.commitSha!]);
          const origNote = git(remoteBare, [
            "notes",
            "--ref=refs/notes/fcktory",
            "show",
            resPrBase.commitSha!,
          ]);
          const tamperedCommit = execFileSync(
            "git",
            [`--git-dir=${remoteBare}`, "commit-tree", nextTreeSha, "-p", baseCommitSha],
            {
              env: {
                ...GIT_ENV,
                GIT_AUTHOR_NAME: "fcktory-shipper",
                GIT_AUTHOR_EMAIL: "fcktory-shipper@users.noreply.github.com",
                GIT_AUTHOR_DATE: "@0 +0000",
                GIT_COMMITTER_NAME: "fcktory-shipper",
                GIT_COMMITTER_EMAIL: "fcktory-shipper@users.noreply.github.com",
                GIT_COMMITTER_DATE: "@0 +0000",
              },
              encoding: "utf8",
              input: origMsg.replace(
                "fcktory: ship run-conflict-pr",
                "fcktory: ship run-conflict-pr [skip ci]",
              ),
            },
          ).trim();
          git(remoteBare, [
            "notes",
            "--ref=refs/notes/fcktory",
            "add",
            "-m",
            origNote,
            tamperedCommit,
          ]);
          git(remoteBare, ["update-ref", "refs/heads/fcktory/run-conflict-pr", tamperedCommit]);
          const resTamperedMsg = yield* Effect.flatMap(Shipper, (s) =>
            s.ship({
              scope: [],
              state: initialEngineState("run-conflict-pr"),
              runId: "run-conflict-pr",
              node: CREATE_PR_NODE,
              treeSha: nextTreeSha,
              baseTreeSha,
              attestations: makeAttestations(nextTreeSha, env),
              policyDigest: POLICY_DIGEST,
              env,
              checkSpecDigests: CHECK_SPEC_DIGESTS,
            }),
          ).pipe(Effect.provide(mkLayer()));
          expect(resTamperedMsg.port).toBe("conflict");

          // Also reject a commit carrying an extra header (e.g. `encoding UTF-16BE`) with identical raw body & note.
          const rawCommitOrig = execFileSync(
            "git",
            [`--git-dir=${remoteBare}`, "cat-file", "commit", resPrBase.commitSha!],
            { env: GIT_ENV, encoding: "utf8" },
          );
          const withEncodingHeader = rawCommitOrig.replace("\n\n", "\nencoding UTF-16BE\n\n");
          const encodedCommit = git(
            remoteBare,
            ["hash-object", "-t", "commit", "-w", "--stdin"],
            withEncodingHeader,
          );
          git(remoteBare, [
            "notes",
            "--ref=refs/notes/fcktory",
            "add",
            "-m",
            origNote,
            encodedCommit,
          ]);
          git(remoteBare, ["update-ref", "refs/heads/fcktory/run-conflict-pr", encodedCommit]);
          const resEncodingHeader = yield* Effect.flatMap(Shipper, (s) =>
            s.ship({
              scope: [],
              state: initialEngineState("run-conflict-pr"),
              runId: "run-conflict-pr",
              node: CREATE_PR_NODE,
              treeSha: nextTreeSha,
              baseTreeSha,
              attestations: makeAttestations(nextTreeSha, env),
              policyDigest: POLICY_DIGEST,
              env,
              checkSpecDigests: CHECK_SPEC_DIGESTS,
            }),
          ).pipe(Effect.provide(mkLayer()));
          expect(resEncodingHeader.port).toBe("conflict");

          // Restore genuine remote commit to test PR base/state conflicts next.
          git(remoteBare, [
            "update-ref",
            "refs/heads/fcktory/run-conflict-pr",
            resPrBase.commitSha!,
          ]);

          // Mutate PR to wrong baseBranch -> conflict.
          gh.state.pulls = [
            {
              ...gh.state.pulls[0]!,
              base: { ref: "release" },
            },
          ];
          const resWrongBase = yield* Effect.flatMap(Shipper, (s) =>
            s.ship({
              scope: [],
              state: initialEngineState("run-conflict-pr"),
              runId: "run-conflict-pr",
              node: CREATE_PR_NODE,
              treeSha: nextTreeSha,
              baseTreeSha,
              attestations: makeAttestations(nextTreeSha, env),
              policyDigest: POLICY_DIGEST,
              env,
              checkSpecDigests: CHECK_SPEC_DIGESTS,
            }),
          ).pipe(Effect.provide(mkLayer()));
          expect(resWrongBase.port).toBe("conflict");

          // Mutate PR to closed without merging -> conflict.
          gh.state.pulls = [
            {
              ...gh.state.pulls[0]!,
              base: { ref: "main" },
              state: "closed",
              merged_at: null,
            },
          ];
          const resClosed = yield* Effect.flatMap(Shipper, (s) =>
            s.ship({
              scope: [],
              state: initialEngineState("run-conflict-pr"),
              runId: "run-conflict-pr",
              node: CREATE_PR_NODE,
              treeSha: nextTreeSha,
              baseTreeSha,
              attestations: makeAttestations(nextTreeSha, env),
              policyDigest: POLICY_DIGEST,
              env,
              checkSpecDigests: CHECK_SPEC_DIGESTS,
            }),
          ).pipe(Effect.provide(mkLayer()));
          expect(resClosed.port).toBe("conflict");

          // (ii-b) Unpushed local ref left behind after a prior push crash does NOT self-conflict
          //        when remote main advances to a new commit B2 with the exact same baseTreeSha.
          const staleReq = {
            scope: [] as const,
            state: initialEngineState("run-stale-local"),
            runId: "run-stale-local",
            node: CREATE_PR_NODE,
            treeSha: nextTreeSha,
            baseTreeSha,
            attestations: makeAttestations(nextTreeSha, env),
            policyDigest: POLICY_DIGEST,
            env,
            checkSpecDigests: CHECK_SPEC_DIGESTS,
          };
          const firstStale = yield* Effect.flatMap(Shipper, (s) => s.ship(staleReq)).pipe(
            Effect.provide(mkLayer()),
          );
          expect(firstStale.port).toBe("shipped");
          // Simulate prior push never landed on remote (delete remote branch + PR) and remote main
          // got an empty commit B2 keeping the exact same baseTreeSha.
          git(remoteBare, ["update-ref", "-d", "refs/heads/fcktory/run-stale-local"]);
          gh.state.pulls = gh.state.pulls.filter((p) => p.head.ref !== "fcktory/run-stale-local");
          const sameTreeB2 = git(
            remoteBare,
            ["commit-tree", baseTreeSha, "-p", baseCommitSha],
            "empty commit keeping same tree\n",
          );
          git(remoteBare, ["update-ref", "refs/heads/main", sameTreeB2]);
          const retryStale = yield* Effect.flatMap(Shipper, (s) => s.ship(staleReq)).pipe(
            Effect.provide(mkLayer()),
          );
          expect(retryStale.port).toBe("shipped");
          expect(git(remoteBare, ["rev-parse", `${retryStale.commitSha!}^`])).toBe(sameTreeB2);

          // (iii-a) Remote baseBranch advances linearly (another PR merged to main during Human Gate):
          //         Shipper finds the matching baseTreeSha ancestor in first-parent history and ships
          //         cleanly so Merge Queue handles the combined tree (m3-contract.md §3).
          const movedTree = makeTree(remoteBare, { "README.md": "advanced main\n" });
          const movedMain = git(
            remoteBare,
            ["commit-tree", movedTree, "-p", sameTreeB2],
            "advance main\n",
          );
          git(remoteBare, ["update-ref", "refs/heads/main", movedMain]);

          const resBaseAdvanced = yield* Effect.flatMap(Shipper, (s) =>
            s.ship({
              scope: [],
              state: initialEngineState("run-base-advanced"),
              runId: "run-base-advanced",
              node: CREATE_PR_NODE,
              treeSha: nextTreeSha,
              baseTreeSha,
              attestations: makeAttestations(nextTreeSha, env),
              policyDigest: POLICY_DIGEST,
              env,
              checkSpecDigests: CHECK_SPEC_DIGESTS,
            }),
          ).pipe(Effect.provide(mkLayer()));
          expect(resBaseAdvanced.port).toBe("shipped");
          expect(git(remoteBare, ["rev-parse", `${resBaseAdvanced.commitSha!}^`])).toBe(sameTreeB2);

          // (iii-b) Remote baseBranch rewritten to unrelated history (no ancestor has baseTreeSha) -> conflict without pushing.
          const unrelatedMain = git(
            remoteBare,
            ["commit-tree", movedTree],
            "unrelated rewritten main\n",
          );
          git(remoteBare, ["update-ref", "refs/heads/main", unrelatedMain]);

          const resBaseUnrelated = yield* Effect.flatMap(Shipper, (s) =>
            s.ship({
              scope: [],
              state: initialEngineState("run-base-unrelated"),
              runId: "run-base-unrelated",
              node: CREATE_PR_NODE,
              treeSha: nextTreeSha,
              baseTreeSha,
              attestations: makeAttestations(nextTreeSha, env),
              policyDigest: POLICY_DIGEST,
              env,
              checkSpecDigests: CHECK_SPEC_DIGESTS,
            }),
          ).pipe(Effect.provide(mkLayer()));
          expect(resBaseUnrelated.port).toBe("conflict");
          expect(git(remoteBare, ["for-each-ref", "refs/heads/fcktory/run-base-unrelated"])).toBe(
            "",
          );
        } finally {
          yield* Effect.promise(() => gh.close());
        }
      }),
  );

  it.effect(
    "5. physically blocks unapproved, missing-proof, policy-mismatch, bad author, or action/enqueue conflict with 0 Git/API calls",
    () =>
      Effect.gen(function* () {
        const gh = yield* Effect.promise(() =>
          startMockGitHubForBareRepo("acme", "widget", remoteBare),
        );
        try {
          const env = { baseTreeSha, toolchainDigest: "tc-1", depsDigest: "dep-1" };
          const layer = githubShipperLayer({
            gitDir: localBare,
            owner: "acme",
            repo: "widget",
            baseBranch: "main",
            remoteUrl: `file://${remoteBare}`,
            allowLocalRemote: true,
            apiBaseUrl: gh.baseUrl,
            appId: 101,
            installationId: 202,
            privateKeyFile: keyFile,
          });
          const full = makeAttestations(nextTreeSha, env);

          // Missing approval
          const r1 = yield* Effect.result(
            Effect.flatMap(Shipper, (s) =>
              s.ship({
                scope: [],
                state: initialEngineState("run-no-approval"),
                runId: "run-no-approval",
                node: SHIP_NODE,
                treeSha: nextTreeSha,
                baseTreeSha,
                attestations: [full[1]!],
                policyDigest: POLICY_DIGEST,
                env,
                checkSpecDigests: CHECK_SPEC_DIGESTS,
              }),
            ).pipe(Effect.provide(layer)),
          );
          expect(Result.isFailure(r1)).toBe(true);

          // Missing required check proof
          const r2 = yield* Effect.result(
            Effect.flatMap(Shipper, (s) =>
              s.ship({
                scope: [],
                state: initialEngineState("run-no-proof"),
                runId: "run-no-proof",
                node: SHIP_NODE,
                treeSha: nextTreeSha,
                baseTreeSha,
                attestations: [full[0]!],
                policyDigest: POLICY_DIGEST,
                env,
                checkSpecDigests: CHECK_SPEC_DIGESTS,
              }),
            ).pipe(Effect.provide(layer)),
          );
          expect(Result.isFailure(r2)).toBe(true);

          // Policy digest mismatch
          const r3 = yield* Effect.result(
            Effect.flatMap(Shipper, (s) =>
              s.ship({
                scope: [],
                state: initialEngineState("run-bad-policy"),
                runId: "run-bad-policy",
                node: SHIP_NODE,
                treeSha: nextTreeSha,
                baseTreeSha,
                attestations: makeAttestations(nextTreeSha, env, "f".repeat(64)),
                policyDigest: POLICY_DIGEST,
                env,
                checkSpecDigests: CHECK_SPEC_DIGESTS,
              }),
            ).pipe(Effect.provide(layer)),
          );
          expect(Result.isFailure(r3)).toBe(true);

          // Invalid Git author rejected before any token or remote Git call
          const badAuthorLayer = githubShipperLayer({
            gitDir: localBare,
            owner: "acme",
            repo: "widget",
            baseBranch: "main",
            remoteUrl: `file://${remoteBare}`,
            allowLocalRemote: true,
            apiBaseUrl: gh.baseUrl,
            appId: 101,
            installationId: 202,
            privateKeyFile: keyFile,
            author: { name: "Bot <bot@example.com>", email: "bot@example.com" },
          });
          const r4 = yield* Effect.result(
            Effect.flatMap(Shipper, (s) =>
              s.ship({
                scope: [],
                state: initialEngineState("run-bad-author"),
                runId: "run-bad-author",
                node: SHIP_NODE,
                treeSha: nextTreeSha,
                baseTreeSha,
                attestations: full,
                policyDigest: POLICY_DIGEST,
                env,
                checkSpecDigests: CHECK_SPEC_DIGESTS,
              }),
            ).pipe(Effect.provide(badAuthorLayer)),
          );
          expect(Result.isFailure(r4)).toBe(true);

          // ship.enqueue contradicting graph node.action rejected before any Git/API call
          const conflictEnqueueLayer = githubShipperLayer({
            gitDir: localBare,
            owner: "acme",
            repo: "widget",
            baseBranch: "main",
            remoteUrl: `file://${remoteBare}`,
            allowLocalRemote: true,
            apiBaseUrl: gh.baseUrl,
            appId: 101,
            installationId: 202,
            privateKeyFile: keyFile,
            enqueue: true,
          });
          const r5 = yield* Effect.result(
            Effect.flatMap(Shipper, (s) =>
              s.ship({
                scope: [],
                state: initialEngineState("run-bad-enqueue"),
                runId: "run-bad-enqueue",
                node: CREATE_PR_NODE,
                treeSha: nextTreeSha,
                baseTreeSha,
                attestations: full,
                policyDigest: POLICY_DIGEST,
                env,
                checkSpecDigests: CHECK_SPEC_DIGESTS,
              }),
            ).pipe(Effect.provide(conflictEnqueueLayer)),
          );
          expect(Result.isFailure(r5)).toBe(true);

          expect(gh.state.calls).toHaveLength(0);
          expect(git(localBare, ["for-each-ref"])).toBe("");
          expect(git(remoteBare, ["for-each-ref", "--format=%(objectname) %(refname)"])).toBe(
            `${baseCommitSha} refs/heads/main`,
          );
          expect(git(remoteBare, ["for-each-ref", "refs/heads/fcktory"])).toBe("");
          expect(git(remoteBare, ["for-each-ref", "refs/notes/fcktory"])).toBe("");
        } finally {
          yield* Effect.promise(() => gh.close());
        }
      }),
  );

  it.effect(
    "6. preserves all runs' notes in remote refs/notes/fcktory across multiple runs and concurrent clones",
    () =>
      Effect.gen(function* () {
        const gh = yield* Effect.promise(() =>
          startMockGitHubForBareRepo("acme", "widget", remoteBare),
        );
        try {
          const env = { baseTreeSha, toolchainDigest: "tc-1", depsDigest: "dep-1" };
          const layer = githubShipperLayer({
            gitDir: localBare,
            owner: "acme",
            repo: "widget",
            baseBranch: "main",
            remoteUrl: `file://${remoteBare}`,
            allowLocalRemote: true,
            apiBaseUrl: gh.baseUrl,
            appId: 101,
            installationId: 202,
            privateKeyFile: keyFile,
            enqueue: false,
          });

          const treeA = makeTree(localBare, { "README.md": "hello\n", "a.txt": "A\n" });
          const treeB = makeTree(localBare, { "README.md": "hello\n", "b.txt": "B\n" });

          const resA = yield* Effect.flatMap(Shipper, (s) =>
            s.ship({
              scope: [],
              state: initialEngineState("run-notes-A"),
              runId: "run-notes-A",
              node: CREATE_PR_NODE,
              treeSha: treeA,
              baseTreeSha,
              attestations: makeAttestations(treeA, env),
              policyDigest: POLICY_DIGEST,
              env,
              checkSpecDigests: CHECK_SPEC_DIGESTS,
            }),
          ).pipe(Effect.provide(layer));
          expect(resA.port).toBe("shipped");

          // Another independent clone/bare repo ships Run C directly to remoteBare,
          // advancing remote refs/notes/fcktory behind localBare's back.
          const otherBare = join(dir, "other.git");
          git(otherBare, ["init", "--bare", "--initial-branch=main", otherBare]);
          makeTree(otherBare, { "README.md": "hello\n" });
          const treeC = makeTree(otherBare, { "README.md": "hello\n", "c.txt": "C\n" });
          const otherLayer = githubShipperLayer({
            gitDir: otherBare,
            owner: "acme",
            repo: "widget",
            baseBranch: "main",
            remoteUrl: `file://${remoteBare}`,
            allowLocalRemote: true,
            apiBaseUrl: gh.baseUrl,
            appId: 101,
            installationId: 202,
            privateKeyFile: keyFile,
            enqueue: false,
          });
          const resC = yield* Effect.flatMap(Shipper, (s) =>
            s.ship({
              scope: [],
              state: initialEngineState("run-notes-C"),
              runId: "run-notes-C",
              node: CREATE_PR_NODE,
              treeSha: treeC,
              baseTreeSha,
              attestations: makeAttestations(treeC, env),
              policyDigest: POLICY_DIGEST,
              env,
              checkSpecDigests: CHECK_SPEC_DIGESTS,
            }),
          ).pipe(Effect.provide(otherLayer));
          expect(resC.port).toBe("shipped");

          // Now localBare (whose local refs/notes/fcktory only knows Run A) ships Run B.
          const resB = yield* Effect.flatMap(Shipper, (s) =>
            s.ship({
              scope: [],
              state: initialEngineState("run-notes-B"),
              runId: "run-notes-B",
              node: CREATE_PR_NODE,
              treeSha: treeB,
              baseTreeSha,
              attestations: makeAttestations(treeB, env),
              policyDigest: POLICY_DIGEST,
              env,
              checkSpecDigests: CHECK_SPEC_DIGESTS,
            }),
          ).pipe(Effect.provide(layer));
          expect(resB.port).toBe("shipped");

          // Every single run's note (A, B, and C) must exist intact on remoteBare!
          for (const [label, sha, digest] of [
            ["A", resA.commitSha!, resA.attestationsDigest!],
            ["B", resB.commitSha!, resB.attestationsDigest!],
            ["C", resC.commitSha!, resC.attestationsDigest!],
          ] as const) {
            const noteText = git(remoteBare, ["notes", "--ref=refs/notes/fcktory", "show", sha]);
            const parsed = JSON.parse(noteText) as { attestationsDigest: string };
            expect(parsed.attestationsDigest, `note for run ${label}`).toBe(digest);
          }

          // Parallel concurrent pushes from two independent bare repos exercise mid-flight non-ff retry.
          const clone1 = join(dir, "par1.git");
          const clone2 = join(dir, "par2.git");
          git(clone1, ["init", "--bare", "--initial-branch=main", clone1]);
          git(clone2, ["init", "--bare", "--initial-branch=main", clone2]);
          makeTree(clone1, { "README.md": "hello\n" });
          makeTree(clone2, { "README.md": "hello\n" });
          const treeP1 = makeTree(clone1, { "README.md": "hello\n", "p1.txt": "P1\n" });
          const treeP2 = makeTree(clone2, { "README.md": "hello\n", "p2.txt": "P2\n" });
          const shipParallel = (gitDir: string, runId: string, treeSha: string) =>
            Effect.flatMap(Shipper, (s) =>
              s.ship({
                scope: [],
                state: initialEngineState(runId),
                runId,
                node: { ...SHIP_NODE, action: "create_pr" },
                treeSha,
                baseTreeSha,
                attestations: makeAttestations(treeSha, env),
                policyDigest: POLICY_DIGEST,
                env,
                checkSpecDigests: CHECK_SPEC_DIGESTS,
              }),
            ).pipe(
              Effect.provide(
                githubShipperLayer({
                  gitDir,
                  owner: "acme",
                  repo: "widget",
                  baseBranch: "main",
                  remoteUrl: `file://${remoteBare}`,
                  allowLocalRemote: true,
                  apiBaseUrl: gh.baseUrl,
                  appId: 101,
                  installationId: 202,
                  privateKeyFile: keyFile,
                }),
              ),
            );
          const [resP1, resP2] = yield* Effect.all(
            [shipParallel(clone1, "run-par-1", treeP1), shipParallel(clone2, "run-par-2", treeP2)],
            { concurrency: 2 },
          );
          expect(resP1.port).toBe("shipped");
          expect(resP2.port).toBe("shipped");
          expect(resP1.queued).toBe(false);
          expect(resP2.queued).toBe(false);
          for (const [label, sha, digest] of [
            ["A", resA.commitSha!, resA.attestationsDigest!],
            ["B", resB.commitSha!, resB.attestationsDigest!],
            ["C", resC.commitSha!, resC.attestationsDigest!],
            ["P1", resP1.commitSha!, resP1.attestationsDigest!],
            ["P2", resP2.commitSha!, resP2.attestationsDigest!],
          ] as const) {
            const noteText = git(remoteBare, ["notes", "--ref=refs/notes/fcktory", "show", sha]);
            const parsed = JSON.parse(noteText) as { attestationsDigest: string };
            expect(parsed.attestationsDigest, `concurrent note for run ${label}`).toBe(digest);
          }
        } finally {
          yield* Effect.promise(() => gh.close());
        }
      }),
  );

  it.effect(
    "7. rejects bad remoteUrls, authenticates end-to-end via smart-HTTP GIT_ASKPASS, cleans temp dirs, and redacts tokens",
    () =>
      Effect.gen(function* () {
        const gh = yield* Effect.promise(() =>
          startMockGitHubForBareRepo("acme", "widget", remoteBare),
        );
        const expectedAuth = `Basic ${Buffer.from(`x-access-token:${gh.state.tokenIssued}`).toString("base64")}`;
        const seen401Auth: Array<string> = [];
        const badRemote = yield* Effect.promise(
          () =>
            new Promise<{ readonly url: string; readonly close: () => Promise<void> }>(
              (resolve, reject) => {
                const srv = createServer((req, res) => {
                  const auth = String(req.headers.authorization ?? "");
                  if (auth !== "") seen401Auth.push(auth);
                  res.writeHead(401, {
                    "www-authenticate": 'Basic realm="git"',
                    "content-type": "text/plain",
                  });
                  res.end(`denied ${auth} ${gh.state.tokenIssued}`);
                });
                srv.on("error", reject);
                srv.listen(0, "127.0.0.1", () => {
                  const addr = srv.address() as AddressInfo;
                  resolve({
                    url: `http://127.0.0.1:${addr.port}/acme/widget.git`,
                    close: () =>
                      new Promise<void>((done) => {
                        srv.closeAllConnections();
                        srv.close(() => done());
                      }),
                  });
                });
              },
            ),
        );

        // Real smart-HTTP Git server via `git http-backend` enforcing x-access-token Basic auth.
        git(remoteBare, ["config", "http.receivepack", "true"]);
        const gitExecPath = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
        const httpBackendBin = join(gitExecPath, "git-http-backend");
        const authedHttpHits: Array<string> = [];
        const smartHttpRemote = yield* Effect.promise(
          () =>
            new Promise<{ readonly url: string; readonly close: () => Promise<void> }>(
              (resolve, reject) => {
                const srv = createServer((req, res) => {
                  const auth = String(req.headers.authorization ?? "");
                  if (auth !== expectedAuth) {
                    res.writeHead(401, { "www-authenticate": 'Basic realm="git"' });
                    res.end("auth required");
                    return;
                  }
                  authedHttpHits.push(`${req.method} ${req.url}`);
                  const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
                  const chunks: Array<Buffer> = [];
                  req.on("data", (c: Buffer) => chunks.push(c));
                  req.on("end", () => {
                    const bodyBuf = Buffer.concat(chunks);
                    const cgi = spawn(httpBackendBin, [], {
                      env: {
                        PATH: "/usr/bin:/bin",
                        GIT_PROJECT_ROOT: dirname(remoteBare),
                        GIT_HTTP_EXPORT_ALL: "1",
                        REQUEST_METHOD: req.method ?? "GET",
                        PATH_INFO: parsedUrl.pathname,
                        QUERY_STRING: parsedUrl.search.slice(1),
                        CONTENT_TYPE: String(req.headers["content-type"] ?? ""),
                        CONTENT_LENGTH: String(bodyBuf.byteLength),
                        REMOTE_USER: "x-access-token",
                      },
                    });
                    const outChunks: Array<Buffer> = [];
                    cgi.stdout.on("data", (c: Buffer) => outChunks.push(c));
                    cgi.on("close", () => {
                      const raw = Buffer.concat(outChunks);
                      const sep = raw.indexOf("\r\n\r\n");
                      const headerText = raw.subarray(0, sep).toString("utf8");
                      const respBody = raw.subarray(sep + 4);
                      let status = 200;
                      const headers: Record<string, string> = {};
                      for (const line of headerText.split("\r\n")) {
                        const colon = line.indexOf(":");
                        if (colon <= 0) continue;
                        const k = line.slice(0, colon).trim().toLowerCase();
                        const v = line.slice(colon + 1).trim();
                        if (k === "status") status = Number(v.split(" ")[0]);
                        else headers[k] = v;
                      }
                      res.writeHead(status, headers);
                      res.end(respBody);
                    });
                    cgi.stdin.end(bodyBuf);
                  });
                });
                srv.on("error", reject);
                srv.listen(0, "127.0.0.1", () => {
                  const addr = srv.address() as AddressInfo;
                  resolve({
                    url: `http://127.0.0.1:${addr.port}/${basename(remoteBare)}`,
                    close: () =>
                      new Promise<void>((done) => {
                        srv.closeAllConnections();
                        srv.close(() => done());
                      }),
                  });
                });
              },
            ),
        );

        try {
          const env = { baseTreeSha, toolchainDigest: "tc-1", depsDigest: "dep-1" };
          const baseReq = {
            scope: [] as const,
            state: initialEngineState("run-sec-1"),
            runId: "run-sec-1",
            node: SHIP_NODE,
            treeSha: nextTreeSha,
            baseTreeSha,
            attestations: makeAttestations(nextTreeSha, env),
            policyDigest: POLICY_DIGEST,
            env,
            checkSpecDigests: CHECK_SPEC_DIGESTS,
          };

          for (const badUrl of [
            "ext::sh -c touch /tmp/pwn",
            "--upload-pack=sh",
            "-oProxyCommand=evil",
            "https://user:pass@github.com/acme/widget.git",
            "http://example.com/acme/widget.git",
            `file://${remoteBare}`,
          ]) {
            const badLayer = githubShipperLayer({
              gitDir: localBare,
              owner: "acme",
              repo: "widget",
              baseBranch: "main",
              remoteUrl: badUrl,
              apiBaseUrl: gh.baseUrl,
              appId: 101,
              installationId: 202,
              privateKeyFile: keyFile,
            });
            const res = yield* Effect.result(
              Effect.flatMap(Shipper, (s) => s.ship(baseReq)).pipe(Effect.provide(badLayer)),
            );
            expect(Result.isFailure(res), `expected rejection for ${badUrl}`).toBe(true);
            if (Result.isFailure(res)) expect(res.failure.reason).toContain("rejected remoteUrl");
            expect(gh.state.calls).toHaveLength(0);
          }

          // (a) Failing HTTP Git remote: verify GIT_ASKPASS sent exact Basic credentials, token redacted, zero temp dir residue.
          expect(tmpdir()).toBe(dir);
          const httpFailLayer = githubShipperLayer({
            gitDir: localBare,
            owner: "acme",
            repo: "widget",
            baseBranch: "main",
            remoteUrl: badRemote.url,
            allowLocalRemote: true,
            apiBaseUrl: gh.baseUrl,
            appId: 101,
            installationId: 202,
            privateKeyFile: keyFile,
          });
          const httpRes = yield* Effect.result(
            Effect.flatMap(Shipper, (s) => s.ship(baseReq)).pipe(Effect.provide(httpFailLayer)),
          );
          expect(Result.isFailure(httpRes)).toBe(true);
          expect(seen401Auth).toContain(expectedAuth);
          if (Result.isFailure(httpRes)) {
            expect(httpRes.failure.reason).not.toContain(gh.state.tokenIssued);
            expect(httpRes.failure.reason).toMatch(/^git -c: .*\S/);
          }
          expect(readdirSync(tmpdir()).filter((n) => n.startsWith("fck-askpass-"))).toEqual([]);

          // (b) End-to-end authenticated smart-HTTP fetch + push + notes + PR + Merge Queue via GIT_ASKPASS!
          const httpSuccessLayer = githubShipperLayer({
            gitDir: localBare,
            owner: "acme",
            repo: "widget",
            baseBranch: "main",
            remoteUrl: smartHttpRemote.url,
            allowLocalRemote: true,
            apiBaseUrl: gh.baseUrl,
            appId: 101,
            installationId: 202,
            privateKeyFile: keyFile,
            enqueue: true,
          });
          const httpOk = yield* Effect.flatMap(Shipper, (s) =>
            s.ship({
              ...baseReq,
              runId: "run-http-ok",
              state: initialEngineState("run-http-ok"),
            }),
          ).pipe(Effect.provide(httpSuccessLayer));
          expect(httpOk.port).toBe("shipped");
          expect(httpOk.queued).toBe(true);
          expect(authedHttpHits.length).toBeGreaterThanOrEqual(3);
          expect(git(remoteBare, ["rev-parse", "refs/heads/fcktory/run-http-ok"])).toBe(
            httpOk.commitSha,
          );
          expect(readdirSync(tmpdir()).filter((n) => n.startsWith("fck-askpass-"))).toEqual([]);
        } finally {
          yield* Effect.promise(() => smartHttpRemote.close());
          yield* Effect.promise(() => badRemote.close());
          yield* Effect.promise(() => gh.close());
        }
      }),
  );
});
