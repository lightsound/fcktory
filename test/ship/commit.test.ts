import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Effect, Exit } from "effect";
import type { Attestation } from "../../src/schema/types.ts";
import {
  buildShipStamp,
  ShipStampError,
  verifyShipStamp,
  type ShipStamp,
} from "../../src/ship/attestation.ts";
import { stampCommit, type StampedCommitResult } from "../../src/ship/commit.ts";
import { EMPTY_TREE } from "../../src/tree/git-args.ts";

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const freshRepo = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fck-ship-")));
  roots.push(root);
  const gitDir = join(root, "bare.git");
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: "/nonexistent",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "seed",
    GIT_AUTHOR_EMAIL: "seed@example.test",
    GIT_AUTHOR_DATE: "1700000000 +0000",
    GIT_COMMITTER_NAME: "seed",
    GIT_COMMITTER_EMAIL: "seed@example.test",
    GIT_COMMITTER_DATE: "1700000000 +0000",
  };
  const git = (args: ReadonlyArray<string>, input?: string) =>
    execFileSync("git", ["--git-dir", gitDir, ...args], {
      env,
      encoding: "utf8",
      input,
    }).trim();

  execFileSync("git", ["init", "--bare", "--quiet", "--object-format=sha1", gitDir], { env });
  const makeTree = (content: string) => {
    const blob = git(["hash-object", "-w", "--stdin"], content);
    return git(["mktree"], `100644 blob ${blob}\tapp.txt\n`);
  };
  const baseTreeSha = makeTree("v1\n");
  const nextTreeSha = makeTree("v2\n");
  const altTreeSha = makeTree("v3\n");
  const parentCommitSha = git(["commit-tree", baseTreeSha, "-m", "initial commit"]);
  const altParentCommitSha = git(["commit-tree", baseTreeSha, "-m", "other initial commit"]);
  git(["update-ref", "refs/heads/main", parentCommitSha]);

  return { gitDir, git, baseTreeSha, nextTreeSha, altTreeSha, parentCommitSha, altParentCommitSha };
};

const POLICY = "a".repeat(64);
const TOOLCHAIN = "toolchain-" + "b".repeat(64) + "+v1";
const DEPS = "lock-" + "c".repeat(64);
const SPEC_TEST = "d".repeat(64);

const defaultExpected = (baseTreeSha: string) => ({
  requiredChecks: ["test"] as const,
  checkSpecDigests: { test: SPEC_TEST },
  policyDigest: POLICY,
  baseTreeSha,
  env: { baseTreeSha, toolchainDigest: TOOLCHAIN, depsDigest: DEPS },
});

const makeStamp = async (
  runId: string,
  baseTreeSha: string,
  treeSha: string,
  approvalSeq = 10,
): Promise<ShipStamp> => {
  const attestations: ReadonlyArray<Attestation> = [
    {
      kind: "human_approval",
      gateId: "gate-1",
      port: "approve",
      sourceTreeSha: treeSha,
      policyDigest: POLICY,
      seq: approvalSeq,
    },
    {
      kind: "machine_proof",
      checkId: "test",
      checkSpecDigest: SPEC_TEST,
      toolchainDigest: TOOLCHAIN,
      depsDigest: DEPS,
      treeSha,
      treeKind: "source",
      status: "pass",
      covers: ["unit"],
      seq: approvalSeq + 1,
    },
  ];
  return await Effect.runPromise(
    buildShipStamp({
      runId,
      nodeId: "ship-1",
      treeSha,
      baseTreeSha,
      policyDigest: POLICY,
      env: { baseTreeSha, toolchainDigest: TOOLCHAIN, depsDigest: DEPS },
      requiredChecks: ["test"],
      checkSpecDigests: { test: SPEC_TEST },
      attestations,
    }),
  );
};

const runOk = async (
  effect: Effect.Effect<StampedCommitResult, ShipStampError>,
): Promise<StampedCommitResult> => {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isFailure(exit)) {
    throw new Error(`expected success, got failure: ${JSON.stringify(exit.cause)}`);
  }
  return exit.value;
};

const runErr = async (
  effect: Effect.Effect<StampedCommitResult, ShipStampError>,
): Promise<ShipStampError> => {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) {
    throw new Error(`expected ShipStampError, got success: ${JSON.stringify(exit.value)}`);
  }
  const reason = exit.cause.reasons[0];
  if (reason?._tag !== "Fail" || !(reason.error instanceof ShipStampError)) {
    throw new Error(`expected ShipStampError, got: ${JSON.stringify(exit.cause)}`);
  }
  return reason.error;
};

describe("stampCommit", () => {
  it("creates a sterile commit with trailers and refs/notes/fcktory and verifies round-trip", async () => {
    const repo = freshRepo();
    const stamp = await makeStamp("run-ship-1", repo.baseTreeSha, repo.nextTreeSha);

    const created = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(created).toEqual({
      status: "created",
      commitSha: expect.stringMatching(/^[0-9a-f]{40}$/),
      branch: "fcktory/run-ship-1",
      attestationsDigest: stamp.attestationsDigest,
    });
    if (created.status !== "created") throw new Error("unreachable");

    expect(repo.git(["rev-parse", "refs/heads/fcktory/run-ship-1"])).toBe(created.commitSha);
    expect(repo.git(["rev-parse", `${created.commitSha}^{tree}`])).toBe(repo.nextTreeSha);
    expect(repo.git(["rev-list", "--parents", "-n", "1", created.commitSha])).toBe(
      `${created.commitSha} ${repo.parentCommitSha}`,
    );

    const commitMessage = repo.git(["log", "-1", "--format=%B", created.commitSha]);
    const noteJson = repo.git(["notes", "--ref=refs/notes/fcktory", "show", created.commitSha]);
    const verified = await Effect.runPromise(
      verifyShipStamp({
        commitMessage,
        noteJson,
        expectedTreeSha: repo.nextTreeSha,
        expectedRunId: "run-ship-1",
        expectedPolicyDigest: POLICY,
      }),
    );
    expect(verified.attestationsDigest).toBe(stamp.attestationsDigest);
    expect(() => repo.git(["fsck", "--strict"])).not.toThrow();
  });

  it("reuses an identical existing stamped branch idempotently without recreating", async () => {
    const repo = freshRepo();
    const stamp = await makeStamp("run-idem", repo.baseTreeSha, repo.nextTreeSha);

    const first = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    const second = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(first.status).toBe("created");
    expect(second.status).toBe("existing");
    if (first.status !== "created" || second.status !== "existing") throw new Error("unreachable");
    expect(second.commitSha).toBe(first.commitSha);
    expect(second.branch).toBe("fcktory/run-idem");
    expect(second.attestationsDigest).toBe(stamp.attestationsDigest);
  });

  it("returns conflict without mutating the branch on different tree, parent, or digest", async () => {
    const repo = freshRepo();
    const firstStamp = await makeStamp("run-conflict", repo.baseTreeSha, repo.nextTreeSha);
    const created = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: firstStamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    if (created.status !== "created") throw new Error("unreachable");

    const diffTreeStamp = await makeStamp("run-conflict", repo.baseTreeSha, repo.altTreeSha);
    const treeConflict = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: diffTreeStamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(treeConflict).toMatchObject({
      status: "conflict",
      existingCommitSha: created.commitSha,
    });

    const parentConflict = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.altParentCommitSha,
        stamp: firstStamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(parentConflict).toMatchObject({
      status: "conflict",
      existingCommitSha: created.commitSha,
    });

    const diffDigestStamp = await makeStamp("run-conflict", repo.baseTreeSha, repo.nextTreeSha, 99);
    const digestConflict = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: diffDigestStamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(digestConflict).toMatchObject({
      status: "conflict",
      existingCommitSha: created.commitSha,
    });

    // Existing branch stays untouched after every conflict.
    expect(repo.git(["rev-parse", "refs/heads/fcktory/run-conflict"])).toBe(created.commitSha);
  });

  it("refuses symbolic refs (both live and dangling) without mutating them", async () => {
    const repo = freshRepo();
    const stampA = await makeStamp("run-real", repo.baseTreeSha, repo.nextTreeSha);
    await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: stampA,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    repo.git(["symbolic-ref", "refs/heads/fcktory/run-sym", "refs/heads/fcktory/run-real"]);
    repo.git(["symbolic-ref", "refs/heads/fcktory/run-dangling", "refs/heads/does-not-exist"]);

    const stampSym = await makeStamp("run-sym", repo.baseTreeSha, repo.nextTreeSha);
    const errLive = await runErr(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: stampSym,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(errLive.code).toBe("invalid_ref");
    expect(repo.git(["symbolic-ref", "refs/heads/fcktory/run-sym"])).toBe(
      "refs/heads/fcktory/run-real",
    );

    const stampDangling = await makeStamp("run-dangling", repo.baseTreeSha, repo.nextTreeSha);
    const errDangling = await runErr(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: stampDangling,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(errDangling.code).toBe("invalid_ref");
    expect(repo.git(["symbolic-ref", "refs/heads/fcktory/run-dangling"])).toBe(
      "refs/heads/does-not-exist",
    );
  });

  it("returns conflict when an existing branch has a missing or tampered attestation note", async () => {
    const repo = freshRepo();
    const stamp = await makeStamp("run-corrupt", repo.baseTreeSha, repo.nextTreeSha);
    const created = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    if (created.status !== "created") throw new Error("unreachable");

    repo.git([
      "notes",
      "--ref=refs/notes/fcktory",
      "add",
      "-f",
      "-m",
      stamp.noteJson.replace("ship-1", "ship-X"),
      created.commitSha,
    ]);
    const tamperedConflict = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(tamperedConflict).toMatchObject({
      status: "conflict",
      existingCommitSha: created.commitSha,
    });

    repo.git(["notes", "--ref=refs/notes/fcktory", "remove", created.commitSha]);
    const missingConflict = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(missingConflict).toMatchObject({
      status: "conflict",
      existingCommitSha: created.commitSha,
    });
    expect(repo.git(["rev-parse", "refs/heads/fcktory/run-corrupt"])).toBe(created.commitSha);
  });

  it("produces deterministic commit SHAs and rejects forged stamps or non-tree/missing objects", async () => {
    const repoA = freshRepo();
    const repoB = freshRepo();
    const stampA = await makeStamp("run-det", repoA.baseTreeSha, repoA.nextTreeSha);
    const stampB = await makeStamp("run-det", repoB.baseTreeSha, repoB.nextTreeSha);
    const author = { name: "fcktory-bot", email: "bot@fcktory.test", timestampSec: 1700000123 };

    const resA = await runOk(
      stampCommit({
        gitDir: repoA.gitDir,
        parentCommitSha: repoA.parentCommitSha,
        stamp: stampA,
        expected: defaultExpected(repoA.baseTreeSha),
        author,
      }),
    );
    const resB = await runOk(
      stampCommit({
        gitDir: repoB.gitDir,
        parentCommitSha: repoB.parentCommitSha,
        stamp: stampB,
        expected: defaultExpected(repoB.baseTreeSha),
        author,
      }),
    );
    expect(resA).toEqual(resB);

    const forged = { ...stampA, noteJson: stampA.noteJson.replace("ship-1", "ship-9") };
    expect(
      (
        await runErr(
          stampCommit({
            gitDir: repoA.gitDir,
            parentCommitSha: repoA.parentCommitSha,
            stamp: forged,
            expected: defaultExpected(repoA.baseTreeSha),
          }),
        )
      ).code,
    ).toBe("digest_mismatch");

    expect(
      (
        await runErr(
          stampCommit({
            gitDir: repoA.gitDir,
            parentCommitSha: "0".repeat(40),
            stamp: stampA,
            expected: defaultExpected(repoA.baseTreeSha),
          }),
        )
      ).code,
    ).toBe("invalid_object");
  });

  it("physically refuses branchRef outside refs/heads/fcktory/<runId>", async () => {
    const repo = freshRepo();
    const stamp = await makeStamp("run-guard", repo.baseTreeSha, repo.nextTreeSha);
    for (const badRef of [
      "refs/heads/main",
      "refs/heads/fcktory/other-run",
      "refs/heads/fcktory/run-guard/extra",
      "refs/tags/fcktory/run-guard",
      "refs/heads/fcktory/a..b",
      "refs/heads/fcktory/run-guard.lock",
    ]) {
      const err = await runErr(
        stampCommit({
          gitDir: repo.gitDir,
          parentCommitSha: repo.parentCommitSha,
          branchRef: badRef,
          stamp,
          expected: defaultExpected(repo.baseTreeSha),
        }),
      );
      expect(err.code).toBe("invalid_ref");
    }
    expect(repo.git(["rev-parse", "refs/heads/main"])).toBe(repo.parentCommitSha);
  });

  it("rejects empty changes by default and permits them only with allowEmpty: true", async () => {
    const repo = freshRepo();
    const emptyStamp = await makeStamp("run-empty", repo.baseTreeSha, repo.baseTreeSha);

    const err = await runErr(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: emptyStamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(err.code).toBe("invalid_object");

    const allowed = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: emptyStamp,
        expected: defaultExpected(repo.baseTreeSha),
        allowEmpty: true,
      }),
    );
    expect(allowed.status).toBe("created");
  });

  it("preserves every note under concurrent stampCommit across distinct runs and same-run retries (#1, #6)", async () => {
    const repo = freshRepo();
    const runs = Array.from({ length: 8 }, (_, i) => `run-b${i}`);
    const stamps = await Promise.all(
      runs.map((runId) => makeStamp(runId, repo.baseTreeSha, repo.nextTreeSha)),
    );

    const results = await Promise.all(
      stamps.map((stamp) =>
        runOk(
          stampCommit({
            gitDir: repo.gitDir,
            parentCommitSha: repo.parentCommitSha,
            stamp,
            expected: defaultExpected(repo.baseTreeSha),
          }),
        ),
      ),
    );
    expect(results.every((r) => r.status === "created")).toBe(true);
    for (let i = 0; i < runs.length; i += 1) {
      const res = results[i]!;
      if (res.status !== "created") throw new Error("unreachable");
      const note = repo.git(["notes", "--ref=refs/notes/fcktory", "show", res.commitSha]);
      const msg = repo.git(["log", "-1", "--format=%B", res.commitSha]);
      const verified = await Effect.runPromise(
        verifyShipStamp({
          commitMessage: msg,
          noteJson: note,
          expectedTreeSha: repo.nextTreeSha,
          expectedRunId: runs[i],
        }),
      );
      expect(verified.attestationsDigest).toBe(stamps[i]!.attestationsDigest);
    }

    // Same-run concurrent retries converge cleanly without git_failed.
    const sameStamp = await makeStamp("run-race", repo.baseTreeSha, repo.nextTreeSha);
    const sameResults = await Promise.all(
      Array.from({ length: 6 }, () =>
        runOk(
          stampCommit({
            gitDir: repo.gitDir,
            parentCommitSha: repo.parentCommitSha,
            stamp: sameStamp,
            expected: defaultExpected(repo.baseTreeSha),
          }),
        ),
      ),
    );
    expect(sameResults.filter((r) => r.status === "created")).toHaveLength(1);
    expect(sameResults.filter((r) => r.status === "existing")).toHaveLength(5);

    // Concurrent conflicting stamps for the same run leave no orphan note behind.
    const conflictA = await makeStamp("run-clash", repo.baseTreeSha, repo.nextTreeSha);
    const conflictB = await makeStamp("run-clash", repo.baseTreeSha, repo.altTreeSha);
    const clashResults = await Promise.all([
      runOk(
        stampCommit({
          gitDir: repo.gitDir,
          parentCommitSha: repo.parentCommitSha,
          stamp: conflictA,
          expected: defaultExpected(repo.baseTreeSha),
        }),
      ),
      runOk(
        stampCommit({
          gitDir: repo.gitDir,
          parentCommitSha: repo.parentCommitSha,
          stamp: conflictB,
          expected: defaultExpected(repo.baseTreeSha),
        }),
      ),
    ]);
    const winner = clashResults.find((r) => r.status === "created");
    const loser = clashResults.find((r) => r.status === "conflict");
    expect(winner).toBeDefined();
    expect(loser).toBeDefined();
    const notedCommits = repo
      .git(["notes", "--ref=refs/notes/fcktory", "list"])
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => line.split(" ")[1]);
    // 8 distinct runs + 1 run-race + 1 winner of run-clash = exactly 10 notes (no orphan).
    expect(notedCommits).toHaveLength(10);
    expect(repo.git(["for-each-ref", "refs/notes/fcktory-stage"])).toBe("");
  });

  it("rejects creating a commit whose parent tree disagrees with stamp.baseTreeSha (#2)", async () => {
    const repo = freshRepo();
    const otherParent = repo.git(["commit-tree", repo.altTreeSha, "-m", "v3 parent"]);
    const stamp = await makeStamp("run-base-mismatch", repo.baseTreeSha, repo.nextTreeSha);
    const err = await runErr(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: otherParent,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(err.code).toBe("subject_mismatch");
  });

  it("returns conflict when existing branch differs in title or author (#5)", async () => {
    const repo = freshRepo();
    const stampA = await makeStamp("run-meta", repo.baseTreeSha, repo.nextTreeSha);
    const created = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: stampA,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    if (created.status !== "created") throw new Error("unreachable");

    const stampDifferentTitle = await Effect.runPromise(
      buildShipStamp({
        runId: "run-meta",
        nodeId: "ship-1",
        treeSha: repo.nextTreeSha,
        baseTreeSha: repo.baseTreeSha,
        policyDigest: POLICY,
        env: { baseTreeSha: repo.baseTreeSha, toolchainDigest: TOOLCHAIN, depsDigest: DEPS },
        requiredChecks: ["test"],
        checkSpecDigests: { test: SPEC_TEST },
        attestations: stampA.attestations,
        title: "completely different title",
      }),
    );
    expect(stampDifferentTitle.attestationsDigest).toBe(stampA.attestationsDigest);
    const titleConflict = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: stampDifferentTitle,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(titleConflict).toMatchObject({
      status: "conflict",
      existingCommitSha: created.commitSha,
    });

    const authorConflict = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: stampA,
        expected: defaultExpected(repo.baseTreeSha),
        author: { name: "other-bot", email: "other@example.test", timestampSec: 123 },
      }),
    );
    expect(authorConflict).toMatchObject({
      status: "conflict",
      existingCommitSha: created.commitSha,
    });
  });

  it("rejects forged ShipStamp wrapper fields (#8) and classifies existing parent conflict and missing gitDir cleanly (#11)", async () => {
    const repo = freshRepo();
    const stamp = await makeStamp("run-edge", repo.baseTreeSha, repo.nextTreeSha);

    const forgedFields = { ...stamp, nodeId: "forged", attestations: [] };
    expect(
      (
        await runErr(
          stampCommit({
            gitDir: repo.gitDir,
            parentCommitSha: repo.parentCommitSha,
            stamp: forgedFields,
            expected: defaultExpected(repo.baseTreeSha),
          }),
        )
      ).code,
    ).toBe("subject_mismatch");

    const created = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    if (created.status !== "created") throw new Error("unreachable");

    // Parent advanced to a commit whose tree already equals stamp.treeSha: must report conflict, not invalid_object.
    const advancedParent = repo.git(["commit-tree", repo.nextTreeSha, "-m", "advanced main"]);
    const conflict = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: advancedParent,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(conflict).toMatchObject({
      status: "conflict",
      existingCommitSha: created.commitSha,
    });

    // Missing gitDir must be git_failed, not invalid_object.
    const missingRepoErr = await runErr(
      stampCommit({
        gitDir: join(repo.gitDir, "nonexistent.git"),
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(missingRepoErr.code).toBe("git_failed");
  });

  it("resists TOCTOU mutation of stamp fields during stampCommit (B1)", async () => {
    const repo = freshRepo();
    const realStamp = await makeStamp("run-toctou", repo.baseTreeSha, repo.nextTreeSha);
    let reads = 0;
    const mutatingStamp: ShipStamp = {
      ...realStamp,
      get treeSha(): string {
        reads += 1;
        return reads <= 1 ? realStamp.treeSha : repo.altTreeSha;
      },
    };
    const res = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: mutatingStamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(res.status).toBe("created");
    if (res.status !== "created") throw new Error("unreachable");
    expect(repo.git(["rev-parse", `${res.commitSha}^{tree}`])).toBe(repo.nextTreeSha);
  });

  it("ignores git replace objects (B2) and rejects raw commits containing NUL bytes (N1)", async () => {
    const repo = freshRepo();
    const stamp = await makeStamp("run-replace", repo.baseTreeSha, repo.nextTreeSha);
    const created = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    if (created.status !== "created") throw new Error("unreachable");

    // Plant a branch pointing to an unapproved tree commit (even with a valid note attached),
    // then disguise it with git replace so rejection is guaranteed to come from GIT_NO_REPLACE_OBJECTS (B2, B10).
    const badCommit = repo.git([
      "commit-tree",
      repo.altTreeSha,
      "-p",
      repo.parentCommitSha,
      "-m",
      "evil",
    ]);
    repo.git(["notes", "--ref=refs/notes/fcktory", "add", "-f", "-m", stamp.noteJson, badCommit]);
    repo.git(["update-ref", "refs/heads/fcktory/run-replace", badCommit]);
    repo.git(["update-ref", `refs/replace/${badCommit}`, created.commitSha]);

    const replaceCheck = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(replaceCheck).toMatchObject({ status: "conflict", existingCommitSha: badCommit });

    // Hand-craft a raw commit containing a NUL byte followed by a spoofed trailer.
    const rawHeader =
      `tree ${repo.nextTreeSha}\n` +
      `parent ${repo.parentCommitSha}\n` +
      `author fcktory-shipper <fcktory-shipper@users.noreply.github.com> 0 +0000\n` +
      `committer fcktory-shipper <fcktory-shipper@users.noreply.github.com> 0 +0000\n\n`;
    const nulPayload = Buffer.concat([
      Buffer.from(rawHeader, "utf8"),
      Buffer.from(stamp.commitMessage, "utf8"),
      Buffer.from([0x00]),
      Buffer.from("Fcktory-Run: spoofed\n", "utf8"),
    ]);
    const nulCommit = execFileSync(
      "git",
      ["--git-dir", repo.gitDir, "hash-object", "-t", "commit", "-w", "--stdin", "--literally"],
      { input: nulPayload, encoding: "utf8" },
    ).trim();
    repo.git(["update-ref", "refs/heads/fcktory/run-replace", nulCommit]);
    repo.git(["notes", "--ref=refs/notes/fcktory", "add", "-f", "-m", stamp.noteJson, nulCommit]);

    const nulCheck = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(nulCheck).toMatchObject({ status: "conflict", existingCommitSha: nulCommit });
  });

  it("enforces required expected checks/specs independently on stampCommit (B3)", async () => {
    const repo = freshRepo();
    const stamp = await makeStamp("run-exp", repo.baseTreeSha, repo.nextTreeSha);

    // Missing expected parameter itself must be rejected.
    const missingExpected = await runErr(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
      } as unknown as Parameters<typeof stampCommit>[0]),
    );
    expect(missingExpected.code).toBe("invalid_input");

    // Demanding an additional required check not present in stamp must fail.
    const missingCheck = await runErr(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: {
          requiredChecks: ["test", "audit"],
          checkSpecDigests: { test: SPEC_TEST, audit: "e".repeat(64) },
        },
      }),
    );
    expect(missingCheck.code).toBe("missing_proof");
  });

  it("refuses symbolic and dangling refs/notes/fcktory without moving main (B4)", async () => {
    const repo = freshRepo();
    const stamp = await makeStamp("run-notes-sym", repo.baseTreeSha, repo.nextTreeSha);
    repo.git(["symbolic-ref", "refs/notes/fcktory", "refs/heads/main"]);
    const liveSymErr = await runErr(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(liveSymErr.code).toBe("invalid_ref");
    expect(repo.git(["rev-parse", "refs/heads/main"])).toBe(repo.parentCommitSha);

    repo.git(["symbolic-ref", "refs/notes/fcktory", "refs/heads/nonexistent-branch"]);
    const danglingSymErr = await runErr(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(danglingSymErr.code).toBe("invalid_ref");
    expect(repo.git(["for-each-ref", "refs/heads/nonexistent-branch"])).toBe("");
  });

  it("atomically commits 12 concurrent runs with zero lost notes and leaves zero orphan notes on branch.lock failure (B5, B10)", async () => {
    const repo = freshRepo();
    const runs = Array.from({ length: 12 }, (_, i) => `run-par-${i}`);
    const stamps = await Promise.all(
      runs.map((runId) => makeStamp(runId, repo.baseTreeSha, repo.nextTreeSha)),
    );
    const results = await Effect.runPromise(
      Effect.all(
        stamps.map((stamp) =>
          stampCommit({
            gitDir: repo.gitDir,
            parentCommitSha: repo.parentCommitSha,
            stamp,
            expected: defaultExpected(repo.baseTreeSha),
          }),
        ),
        { concurrency: "unbounded" },
      ),
    );
    expect(results.every((r) => r.status === "created")).toBe(true);
    for (let i = 0; i < runs.length; i += 1) {
      const r = results[i]!;
      if (r.status !== "created") throw new Error("unreachable");
      expect(repo.git(["rev-parse", `refs/heads/fcktory/${runs[i]}`])).toBe(r.commitSha);
      const note = repo.git(["notes", "--ref=refs/notes/fcktory", "show", r.commitSha]);
      expect(note).toBe(stamps[i]!.noteJson);
    }

    // Lock the target branch ref so the atomic transaction fails; notes count must stay exactly 12.
    const lockedStamp = await makeStamp("run-locked", repo.baseTreeSha, repo.nextTreeSha);
    mkdirSync(join(repo.gitDir, "refs/heads/fcktory"), { recursive: true });
    writeFileSync(join(repo.gitDir, "refs/heads/fcktory/run-locked.lock"), "");
    const lockErr = await runErr(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: lockedStamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(lockErr.code).toBe("git_failed");
    const noted = repo
      .git(["notes", "--ref=refs/notes/fcktory", "list"])
      .split("\n")
      .filter((l) => l.length > 0);
    expect(noted).toHaveLength(12);
  }, 60_000);

  it("supports allowDifferentParentTree (B6), rejects non-bare gitDir (N3), and rejects non-tree blob/commit targets (B10)", async () => {
    const repo = freshRepo();
    const otherParent = repo.git(["commit-tree", repo.altTreeSha, "-m", "v3 parent"]);
    const stamp = await makeStamp("run-diff-parent", repo.baseTreeSha, repo.nextTreeSha);
    const allowed = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: otherParent,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
        allowDifferentParentTree: true,
      }),
    );
    expect(allowed.status).toBe("created");

    // Non-bare repository must be rejected.
    const workRepo = realpathSync(mkdtempSync(join(tmpdir(), "fck-nonbare-")));
    roots.push(workRepo);
    execFileSync("git", ["init", "--quiet", workRepo]);
    const nonBareErr = await runErr(
      stampCommit({
        gitDir: join(workRepo, ".git"),
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(nonBareErr.code).toBe("invalid_input");

    // Passing a blob SHA or commit SHA as stamp.treeSha must be rejected as invalid_object.
    const blobSha = repo.git(["rev-parse", `${repo.nextTreeSha}:app.txt`]);
    const blobStamp = await makeStamp("run-blob", repo.baseTreeSha, blobSha);
    expect(
      (
        await runErr(
          stampCommit({
            gitDir: repo.gitDir,
            parentCommitSha: repo.parentCommitSha,
            stamp: blobStamp,
            expected: defaultExpected(repo.baseTreeSha),
          }),
        )
      ).code,
    ).toBe("invalid_object");

    const commitAsTreeStamp = await makeStamp(
      "run-commit-tree",
      repo.baseTreeSha,
      repo.parentCommitSha,
    );
    expect(
      (
        await runErr(
          stampCommit({
            gitDir: repo.gitDir,
            parentCommitSha: repo.parentCommitSha,
            stamp: commitAsTreeStamp,
            expected: defaultExpected(repo.baseTreeSha),
          }),
        )
      ).code,
    ).toBe("invalid_object");
  });

  it("propagates git_failed instead of conflict when persisted note exceeds MAX_NOTE_BYTES (B8)", async () => {
    const repo = freshRepo();
    const stamp = await makeStamp("run-oversize", repo.baseTreeSha, repo.nextTreeSha);
    const created = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    if (created.status !== "created") throw new Error("unreachable");

    // Plant an oversized (> 8 MiB) note blob directly in refs/notes/fcktory for this commit.
    const hugeBlob = execFileSync(
      "git",
      ["--git-dir", repo.gitDir, "hash-object", "-w", "--stdin"],
      { input: "x".repeat(9 * 1024 * 1024), encoding: "utf8" },
    ).trim();
    const notesTree = repo.git(["mktree"], `100644 blob ${hugeBlob}\t${created.commitSha}\n`);
    const notesCommit = repo.git(["commit-tree", notesTree, "-m", "oversize note"]);
    repo.git(["update-ref", "refs/notes/fcktory", notesCommit]);

    const err = await runErr(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(err.code).toBe("git_failed");
  });

  it("rejects author names/emails with leading/trailing Git crud characters as invalid_input (#13, #16)", async () => {
    const repo = freshRepo();
    const stamp = await makeStamp("run-author-crud", repo.baseTreeSha, repo.nextTreeSha);
    for (const badAuthor of [
      { name: " bot ", email: "b@e.t", timestampSec: 1 },
      { name: 'Bot "Shipper"', email: "bot@example.test", timestampSec: 123 },
      { name: ",", email: "bot@example.test", timestampSec: 123 },
      { name: '""', email: "bot@example.test", timestampSec: 123 },
      { name: ",leading", email: "bot@example.test", timestampSec: 123 },
      { name: "bot", email: " bot@example.test ", timestampSec: 123 },
      { name: "bot", email: "bot@example.test,", timestampSec: 123 },
    ]) {
      const err = await runErr(
        stampCommit({
          gitDir: repo.gitDir,
          parentCommitSha: repo.parentCommitSha,
          stamp,
          expected: defaultExpected(repo.baseTreeSha),
          author: badAuthor,
        }),
      );
      expect(err.code).toBe("invalid_input");
    }

    // Valid trailing dot and interior punctuation/quotes round-trip idempotently (#20).
    for (const [idx, validAuthor] of [
      { name: 'Bot "Shipper" Jr', email: "a.b@example.test", timestampSec: 42 },
      { name: "Foo Jr.", email: "b@e.t", timestampSec: 1 },
    ].entries()) {
      const s = await makeStamp(`run-author-ok-${idx}`, repo.baseTreeSha, repo.nextTreeSha);
      const first = await runOk(
        stampCommit({
          gitDir: repo.gitDir,
          parentCommitSha: repo.parentCommitSha,
          stamp: s,
          expected: defaultExpected(repo.baseTreeSha),
          author: validAuthor,
        }),
      );
      const second = await runOk(
        stampCommit({
          gitDir: repo.gitDir,
          parentCommitSha: repo.parentCommitSha,
          stamp: s,
          expected: defaultExpected(repo.baseTreeSha),
          author: validAuthor,
        }),
      );
      expect(first.status).toBe("created");
      expect(second.status).toBe("existing");
    }
  });

  it("rejects existing empty commit when allowEmpty is omitted/false (#18) and rejects Symbol/cyclic inputs without dying (#19)", async () => {
    const repo = freshRepo();
    const emptyStamp = await makeStamp("run-empty-recheck", repo.baseTreeSha, repo.baseTreeSha);
    const created = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: emptyStamp,
        expected: defaultExpected(repo.baseTreeSha),
        allowEmpty: true,
      }),
    );
    expect(created.status).toBe("created");

    const refused = await runErr(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: emptyStamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(refused.code).toBe("invalid_object");

    const allowedAgain = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: emptyStamp,
        expected: defaultExpected(repo.baseTreeSha),
        allowEmpty: true,
      }),
    );
    expect(allowedAgain.status).toBe("existing");

    // Symbol branchRef, Symbol parentCommitSha, and cyclic attestations must fail cleanly, never Die.
    const stamp = await makeStamp("run-sym-input", repo.baseTreeSha, repo.nextTreeSha);
    expect(
      (
        await runErr(
          stampCommit({
            gitDir: repo.gitDir,
            parentCommitSha: repo.parentCommitSha,
            branchRef: Symbol("bad") as unknown as string,
            stamp,
            expected: defaultExpected(repo.baseTreeSha),
          }),
        )
      ).code,
    ).toBe("invalid_ref");

    expect(
      (
        await runErr(
          stampCommit({
            gitDir: repo.gitDir,
            parentCommitSha: Symbol("bad") as unknown as string,
            stamp,
            expected: defaultExpected(repo.baseTreeSha),
          }),
        )
      ).code,
    ).toBe("invalid_object");

    const cyclic: Record<string, unknown> = { kind: "human_approval" };
    cyclic.self = cyclic;
    expect(
      (
        await runErr(
          stampCommit({
            gitDir: repo.gitDir,
            parentCommitSha: repo.parentCommitSha,
            stamp: { ...stamp, attestations: [cyclic] as unknown as ShipStamp["attestations"] },
            expected: defaultExpected(repo.baseTreeSha),
          }),
        )
      ).code,
    ).toBe("invalid_input");
  });

  it("converges same-run parallel retries while refs/notes/fcktory.lock or branchRef.lock is temporarily held (#21)", async () => {
    const repo = freshRepo();
    const stamp = await makeStamp("run-contend", repo.baseTreeSha, repo.nextTreeSha);
    mkdirSync(join(repo.gitDir, "refs/notes"), { recursive: true });
    const notesLock = join(repo.gitDir, "refs/notes/fcktory.lock");
    writeFileSync(notesLock, "");
    const release = setTimeout(() => rmSync(notesLock, { force: true }), 1200);
    try {
      const results = await Promise.all(
        Array.from({ length: 6 }, () =>
          runOk(
            stampCommit({
              gitDir: repo.gitDir,
              parentCommitSha: repo.parentCommitSha,
              stamp,
              expected: defaultExpected(repo.baseTreeSha),
            }),
          ),
        ),
      );
      expect(results.filter((r) => r.status === "created")).toHaveLength(1);
      expect(results.filter((r) => r.status === "existing")).toHaveLength(5);
    } finally {
      clearTimeout(release);
      rmSync(notesLock, { force: true });
    }

    // Transient branchRef.lock held briefly by another fiber also converges cleanly.
    const branchStamp = await makeStamp("run-branch-lock", repo.baseTreeSha, repo.nextTreeSha);
    mkdirSync(join(repo.gitDir, "refs/heads/fcktory"), { recursive: true });
    const branchLock = join(repo.gitDir, "refs/heads/fcktory/run-branch-lock.lock");
    writeFileSync(branchLock, "");
    const releaseBranch = setTimeout(() => rmSync(branchLock, { force: true }), 250);
    try {
      const res = await runOk(
        stampCommit({
          gitDir: repo.gitDir,
          parentCommitSha: repo.parentCommitSha,
          stamp: branchStamp,
          expected: defaultExpected(repo.baseTreeSha),
        }),
      );
      expect(res.status).toBe("created");
    } finally {
      clearTimeout(releaseBranch);
      rmSync(branchLock, { force: true });
    }
  });

  it("rejects forged stamp wrapper policyDigest/baseTreeSha/env even when expected is set (#23) and returns subject_mismatch on existing branch with allowDifferentParentTree=false (#24)", async () => {
    const repo = freshRepo();
    const stamp = await makeStamp("run-wrap-check", repo.baseTreeSha, repo.nextTreeSha);

    const forgedWrapper: ShipStamp = {
      ...stamp,
      policyDigest: "forged-policy",
      baseTreeSha: "0".repeat(40),
      env: {
        baseTreeSha: "0".repeat(40),
        toolchainDigest: "forged-tc",
        depsDigest: "forged-deps",
      },
    };
    const forgedErr = await runErr(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: forgedWrapper,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(forgedErr.code).toBe("subject_mismatch");

    const otherParent = repo.git(["commit-tree", repo.altTreeSha, "-m", "v3 parent"]);
    const diffStamp = await makeStamp("run-parent-sym", repo.baseTreeSha, repo.nextTreeSha);
    const created = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: otherParent,
        stamp: diffStamp,
        expected: defaultExpected(repo.baseTreeSha),
        allowDifferentParentTree: true,
      }),
    );
    expect(created.status).toBe("created");

    const mismatchErr = await runErr(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: otherParent,
        stamp: diffStamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(mismatchErr.code).toBe("subject_mismatch");
  });

  it("ignores non-Git note paths (1-hex split), rejects ambiguous multi-fanout notes (B5), rejects UTF-8 BOM notes (B7), and permits full checkSpecDigests map (B3)", async () => {
    const repo = freshRepo();
    const stamp = await makeStamp("run-notes-path", repo.baseTreeSha, repo.nextTreeSha);
    const created = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: {
          requiredChecks: ["test"],
          checkSpecDigests: { test: SPEC_TEST, optional: "7".repeat(64) },
          policyDigest: POLICY,
          baseTreeSha: repo.baseTreeSha,
          env: { baseTreeSha: repo.baseTreeSha, toolchainDigest: TOOLCHAIN, depsDigest: DEPS },
        },
      }),
    );
    if (created.status !== "created") throw new Error("unreachable");

    // 1) Altered note at canonical path + valid note at non-Git 1-hex split path (<1hex>/<39hex>):
    //    git notes show sees the altered note; stampCommit must return conflict, never existing.
    const validBlob = repo.git(["hash-object", "-w", "--stdin"], stamp.noteJson);
    const alteredBlob = repo.git(["hash-object", "-w", "--stdin"], "altered");
    const sub1 = repo.git(["mktree"], `100644 blob ${validBlob}\t${created.commitSha.slice(1)}\n`);
    const rootTree1 = repo.git(
      ["mktree"],
      `040000 tree ${sub1}\t${created.commitSha.slice(0, 1)}\n100644 blob ${alteredBlob}\t${created.commitSha}\n`,
    );
    const notesCommit1 = repo.git(["commit-tree", rootTree1, "-m", "non-git 1-hex path"]);
    repo.git(["update-ref", "refs/notes/fcktory", notesCommit1]);
    expect(repo.git(["notes", "--ref=refs/notes/fcktory", "show", created.commitSha])).toBe(
      "altered",
    );
    const nonGitRes = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(nonGitRes).toMatchObject({ status: "conflict", existingCommitSha: created.commitSha });

    // 2) Ambiguous duplicate canonical notes at two fanout depths (flat + 2-hex fanout): must conflict.
    const sub2 = repo.git(["mktree"], `100644 blob ${validBlob}\t${created.commitSha.slice(2)}\n`);
    const rootTree2 = repo.git(
      ["mktree"],
      `040000 tree ${sub2}\t${created.commitSha.slice(0, 2)}\n100644 blob ${validBlob}\t${created.commitSha}\n`,
    );
    const notesCommit2 = repo.git(["commit-tree", rootTree2, "-m", "duplicate fanout notes"]);
    repo.git(["update-ref", "refs/notes/fcktory", notesCommit2]);
    const dupRes = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(dupRes).toMatchObject({ status: "conflict", existingCommitSha: created.commitSha });

    // 3) Persisted note with leading UTF-8 BOM (EF BB BF): must conflict just like direct verifyShipStamp.
    const bomBlob = execFileSync(
      "git",
      ["--git-dir", repo.gitDir, "hash-object", "-w", "--stdin"],
      {
        input: Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf]),
          Buffer.from(stamp.noteJson, "utf8"),
        ]),
        encoding: "utf8",
      },
    ).trim();
    const bomTree = repo.git(["mktree"], `100644 blob ${bomBlob}\t${created.commitSha}\n`);
    const bomCommit = repo.git(["commit-tree", bomTree, "-m", "bom note"]);
    repo.git(["update-ref", "refs/notes/fcktory", bomCommit]);
    const bomRes = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(bomRes).toMatchObject({ status: "conflict", existingCommitSha: created.commitSha });
  });

  it("rejects symlink mode (120000) and uppercase/mixed-case hex note paths on both read and write paths (#1-#5)", async () => {
    const repo = freshRepo();
    const stamp = await makeStamp("run-git-notes-rules", repo.baseTreeSha, repo.nextTreeSha);
    const created = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    if (created.status !== "created") throw new Error("unreachable");

    const validBlob = repo.git(["hash-object", "-w", "--stdin"], stamp.noteJson);
    const alteredBlob = repo.git(["hash-object", "-w", "--stdin"], "ALTERED");

    // 1) Read path: symlink mode (120000) at canonical path is ignored by git notes show -> must conflict.
    const symlinkTree = repo.git(["mktree"], `120000 blob ${validBlob}\t${created.commitSha}\n`);
    const symlinkNotes = repo.git(["commit-tree", symlinkTree, "-m", "symlink note"]);
    repo.git(["update-ref", "refs/notes/fcktory", symlinkNotes]);
    const symlinkRes = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(symlinkRes).toMatchObject({ status: "conflict", existingCommitSha: created.commitSha });

    // 2) Read path: valid lowercase fanout + altered uppercase flat path -> git notes show concatenates -> must conflict.
    const upperSha = created.commitSha.toUpperCase();
    expect(upperSha).not.toBe(created.commitSha);
    const lowerSub = repo.git(
      ["mktree"],
      `100644 blob ${validBlob}\t${created.commitSha.slice(2)}\n`,
    );
    const mixedTree = repo.git(
      ["mktree"],
      `040000 tree ${lowerSub}\t${created.commitSha.slice(0, 2)}\n100644 blob ${alteredBlob}\t${upperSha}\n`,
    );
    const mixedNotes = repo.git(["commit-tree", mixedTree, "-m", "uppercase+lowercase notes"]);
    repo.git(["update-ref", "refs/notes/fcktory", mixedNotes]);
    const mixedRes = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(mixedRes).toMatchObject({ status: "conflict", existingCommitSha: created.commitSha });

    // 3) Write path: pre-planted duplicate fanout, uppercase note, or symlink entry for target commitSha -> must fail git_failed.
    const preStamp = await makeStamp("run-write-guard", repo.baseTreeSha, repo.nextTreeSha);
    const preCommitSha = execFileSync(
      "git",
      ["--git-dir", repo.gitDir, "commit-tree", repo.nextTreeSha, "-p", repo.parentCommitSha],
      {
        input: preStamp.commitMessage,
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          HOME: "/nonexistent",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "fcktory-shipper",
          GIT_AUTHOR_EMAIL: "fcktory-shipper@users.noreply.github.com",
          GIT_AUTHOR_DATE: "@0 +0000",
          GIT_COMMITTER_NAME: "fcktory-shipper",
          GIT_COMMITTER_EMAIL: "fcktory-shipper@users.noreply.github.com",
          GIT_COMMITTER_DATE: "@0 +0000",
        },
      },
    ).trim();
    const preValidBlob = repo.git(["hash-object", "-w", "--stdin"], preStamp.noteJson);

    // 3a) Duplicate canonical notes at two fanout depths on write path -> git_failed (#3).
    const preSub2 = repo.git(["mktree"], `100644 blob ${preValidBlob}\t${preCommitSha.slice(2)}\n`);
    const preDupTree = repo.git(
      ["mktree"],
      `040000 tree ${preSub2}\t${preCommitSha.slice(0, 2)}\n100644 blob ${preValidBlob}\t${preCommitSha}\n`,
    );
    repo.git([
      "update-ref",
      "refs/notes/fcktory",
      repo.git(["commit-tree", preDupTree, "-m", "dup"]),
    ]);
    expect(
      (
        await runErr(
          stampCommit({
            gitDir: repo.gitDir,
            parentCommitSha: repo.parentCommitSha,
            stamp: preStamp,
            expected: defaultExpected(repo.baseTreeSha),
          }),
        )
      ).code,
    ).toBe("git_failed");

    // 3b) Uppercase pre-planted altered note on write path -> git_failed (#2, #4).
    const preUpperTree = repo.git(
      ["mktree"],
      `100644 blob ${alteredBlob}\t${preCommitSha.toUpperCase()}\n`,
    );
    repo.git([
      "update-ref",
      "refs/notes/fcktory",
      repo.git(["commit-tree", preUpperTree, "-m", "upper"]),
    ]);
    expect(
      (
        await runErr(
          stampCommit({
            gitDir: repo.gitDir,
            parentCommitSha: repo.parentCommitSha,
            stamp: preStamp,
            expected: defaultExpected(repo.baseTreeSha),
          }),
        )
      ).code,
    ).toBe("git_failed");

    // 3c) Symlink mode (120000) with matching valid blob on write path -> git_failed (#5).
    const preSymTree = repo.git(["mktree"], `120000 blob ${preValidBlob}\t${preCommitSha}\n`);
    repo.git([
      "update-ref",
      "refs/notes/fcktory",
      repo.git(["commit-tree", preSymTree, "-m", "sym"]),
    ]);
    expect(
      (
        await runErr(
          stampCommit({
            gitDir: repo.gitDir,
            parentCommitSha: repo.parentCommitSha,
            stamp: preStamp,
            expected: defaultExpected(repo.baseTreeSha),
          }),
        )
      ).code,
    ).toBe("git_failed");

    // 4) Single uppercase path with VALID blob on BOTH read and write paths (#7, #10).
    const singleUpperReadTree = repo.git(
      ["mktree"],
      `100644 blob ${validBlob}\t${created.commitSha.toUpperCase()}\n`,
    );
    repo.git([
      "update-ref",
      "refs/notes/fcktory",
      repo.git(["commit-tree", singleUpperReadTree, "-m", "single upper read"]),
    ]);
    const singleUpperReadRes = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(singleUpperReadRes).toMatchObject({
      status: "conflict",
      existingCommitSha: created.commitSha,
    });

    const singleUpperWriteTree = repo.git(
      ["mktree"],
      `100644 blob ${preValidBlob}\t${preCommitSha.toUpperCase()}\n`,
    );
    repo.git([
      "update-ref",
      "refs/notes/fcktory",
      repo.git(["commit-tree", singleUpperWriteTree, "-m", "single upper write"]),
    ]);
    expect(
      (
        await runErr(
          stampCommit({
            gitDir: repo.gitDir,
            parentCommitSha: repo.parentCommitSha,
            stamp: preStamp,
            expected: defaultExpected(repo.baseTreeSha),
          }),
        )
      ).code,
    ).toBe("git_failed");

    // 5) Write path: non-empty directory (040000 tree) with the same name as target commitSha must fail git_failed (#6, #9).
    const dirChildTree = repo.git(["mktree"], `100644 blob ${alteredBlob}\tchild\n`);
    const dirCollisionTree = repo.git(["mktree"], `040000 tree ${dirChildTree}\t${preCommitSha}\n`);
    repo.git([
      "update-ref",
      "refs/notes/fcktory",
      repo.git(["commit-tree", dirCollisionTree, "-m", "dir collision"]),
    ]);
    expect(
      (
        await runErr(
          stampCommit({
            gitDir: repo.gitDir,
            parentCommitSha: repo.parentCommitSha,
            stamp: preStamp,
            expected: defaultExpected(repo.baseTreeSha),
          }),
        )
      ).code,
    ).toBe("git_failed");
    expect(() => repo.git(["fsck", "--strict"])).not.toThrow();

    // 6) Uppercase 2-hex fanout directory for sibling commits colliding with target prefix (#8).
    let upperDirStamp = stamp;
    let upperDirSha = created.commitSha;
    for (let seq = 100; !/[a-f]/.test(upperDirSha.slice(0, 2)); seq += 1) {
      upperDirStamp = await makeStamp(`run-fanout-${seq}`, repo.baseTreeSha, repo.nextTreeSha, seq);
      upperDirSha = execFileSync(
        "git",
        ["--git-dir", repo.gitDir, "commit-tree", repo.nextTreeSha, "-p", repo.parentCommitSha],
        {
          input: upperDirStamp.commitMessage,
          encoding: "utf8",
          env: {
            PATH: "/usr/bin:/bin",
            HOME: "/nonexistent",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_AUTHOR_NAME: "fcktory-shipper",
            GIT_AUTHOR_EMAIL: "fcktory-shipper@users.noreply.github.com",
            GIT_AUTHOR_DATE: "@0 +0000",
            GIT_COMMITTER_NAME: "fcktory-shipper",
            GIT_COMMITTER_EMAIL: "fcktory-shipper@users.noreply.github.com",
            GIT_COMMITTER_DATE: "@0 +0000",
          },
        },
      ).trim();
    }
    const upperPrefix = upperDirSha.slice(0, 2).toUpperCase();
    const lowerPrefix = upperDirSha.slice(0, 2);
    const upperSub = repo.git(
      ["mktree"],
      `100644 blob ${alteredBlob}\t${"01".padEnd(38, "1")}\n100644 blob ${alteredBlob}\t${"02".padEnd(38, "2")}\n`,
    );
    const upperDirValidBlob = repo.git(["hash-object", "-w", "--stdin"], upperDirStamp.noteJson);
    const lowerSub2 = repo.git(
      ["mktree"],
      `100644 blob ${upperDirValidBlob}\t${upperDirSha.slice(2)}\n`,
    );
    const fanoutClashTree = repo.git(
      ["mktree"],
      `040000 tree ${upperSub}\t${upperPrefix}\n040000 tree ${lowerSub2}\t${lowerPrefix}\n`,
    );
    repo.git([
      "update-ref",
      "refs/notes/fcktory",
      repo.git(["commit-tree", fanoutClashTree, "-m", "uppercase fanout clash"]),
    ]);
    // Write path (branch not yet created): must reject git_failed.
    expect(
      (
        await runErr(
          stampCommit({
            gitDir: repo.gitDir,
            parentCommitSha: repo.parentCommitSha,
            stamp: upperDirStamp,
            expected: defaultExpected(repo.baseTreeSha),
          }),
        )
      ).code,
    ).toBe("git_failed");
    // Read path (branch points to upperDirSha): must return conflict, not existing.
    repo.git(["update-ref", `refs/heads/fcktory/${upperDirStamp.runId}`, upperDirSha]);
    const fanoutReadRes = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: upperDirStamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(fanoutReadRes).toMatchObject({ status: "conflict", existingCommitSha: upperDirSha });
  });

  it("uses mktree -z so quoted/newline paths cannot bypass collision guards (#13), rejects flat/cross-prefix uppercase notes (#11, #14, #15), and catches pre-existing sibling file/dir duplicates in writeTreeNode (#12)", async () => {
    const repo = freshRepo();
    const alteredBlob = repo.git(["hash-object", "-w", "--stdin"], "ALTERED");
    const stampEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/nonexistent",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "fcktory-shipper",
      GIT_AUTHOR_EMAIL: "fcktory-shipper@users.noreply.github.com",
      GIT_AUTHOR_DATE: "@0 +0000",
      GIT_COMMITTER_NAME: "fcktory-shipper",
      GIT_COMMITTER_EMAIL: "fcktory-shipper@users.noreply.github.com",
      GIT_COMMITTER_DATE: "@0 +0000",
    };
    const predictSha = (s: ShipStamp) =>
      execFileSync(
        "git",
        ["--git-dir", repo.gitDir, "commit-tree", repo.nextTreeSha, "-p", repo.parentCommitSha],
        { input: s.commitMessage, encoding: "utf8", env: stampEnv },
      ).trim();

    // 1) #13: Quoted path `"<commitSha>"` planted via `mktree -z` must NOT be unescaped into `<commitSha>`.
    const qStamp = await makeStamp("run-quoted-path", repo.baseTreeSha, repo.nextTreeSha);
    const qSha = predictSha(qStamp);
    const quotedTree = execFileSync("git", ["--git-dir", repo.gitDir, "mktree", "-z"], {
      input: `100644 blob ${alteredBlob}\t"${qSha}"\0`,
      encoding: "utf8",
      env: stampEnv,
    }).trim();
    repo.git([
      "update-ref",
      "refs/notes/fcktory",
      repo.git(["commit-tree", quotedTree, "-m", "quoted non-note"]),
    ]);
    const qCreated = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: qStamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(qCreated.status).toBe("created");
    expect(() => repo.git(["fsck", "--strict"])).not.toThrow();
    expect(repo.git(["notes", "--ref=refs/notes/fcktory", "show", qSha])).toBe(qStamp.noteJson);

    // 2) #11, #14: Flat uppercase sibling notes + lowercase fanout note for target commitSha -> reject on both read & write.
    let flatStamp = await makeStamp("run-flat-upper-0", repo.baseTreeSha, repo.nextTreeSha, 200);
    let flatSha = predictSha(flatStamp);
    for (let seq = 201; !/[a-f]/.test(flatSha.slice(0, 2)); seq += 1) {
      flatStamp = await makeStamp(`run-flat-upper-${seq}`, repo.baseTreeSha, repo.nextTreeSha, seq);
      flatSha = predictSha(flatStamp);
    }
    const flatPrefixUpper = flatSha.slice(0, 2).toUpperCase();
    const flatPrefixLower = flatSha.slice(0, 2);
    const flatValidBlob = repo.git(["hash-object", "-w", "--stdin"], flatStamp.noteJson);
    const flatLowerSub = repo.git(
      ["mktree"],
      `100644 blob ${flatValidBlob}\t${flatSha.slice(2)}\n`,
    );
    const flatUpperTree = repo.git(
      ["mktree"],
      [
        `100644 blob ${alteredBlob}\t${flatPrefixUpper}${"01".padEnd(38, "1")}`,
        `100644 blob ${alteredBlob}\t${flatPrefixUpper}${"02".padEnd(38, "2")}`,
        `040000 tree ${flatLowerSub}\t${flatPrefixLower}`,
        "",
      ].join("\n"),
    );
    repo.git([
      "update-ref",
      "refs/notes/fcktory",
      repo.git(["commit-tree", flatUpperTree, "-m", "flat uppercase siblings"]),
    ]);
    expect(
      (
        await runErr(
          stampCommit({
            gitDir: repo.gitDir,
            parentCommitSha: repo.parentCommitSha,
            stamp: flatStamp,
            expected: defaultExpected(repo.baseTreeSha),
          }),
        )
      ).code,
    ).toBe("git_failed");
    repo.git(["update-ref", `refs/heads/fcktory/${flatStamp.runId}`, flatSha]);
    const flatReadRes = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: flatStamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(flatReadRes).toMatchObject({ status: "conflict", existingCommitSha: flatSha });

    // 3) #15: Unrelated prefix `FF/` + `ff/` + `ff00...` breaks `init_notes` globally -> must reject even unrelated SHA.
    const unrelatedStamp = await makeStamp("run-unrelated-ff", repo.baseTreeSha, repo.nextTreeSha);
    const unrelatedSha = predictSha(unrelatedStamp);
    expect(unrelatedSha.startsWith("ff")).toBe(false);
    const ffUpperSub = repo.git(
      ["mktree"],
      `100644 blob ${alteredBlob}\t${"01".padEnd(38, "1")}\n100644 blob ${alteredBlob}\t${"02".padEnd(38, "2")}\n`,
    );
    const ffLowerSub = repo.git(
      ["mktree"],
      `100644 blob ${alteredBlob}\t${"ee".padEnd(38, "e")}\n`,
    );
    const globalCrashTree = repo.git(
      ["mktree"],
      [
        `040000 tree ${ffUpperSub}\tFF`,
        `040000 tree ${ffLowerSub}\tff`,
        `100644 blob ${alteredBlob}\tff${"0033".padEnd(38, "3")}`,
        "",
      ].join("\n"),
    );
    repo.git([
      "update-ref",
      "refs/notes/fcktory",
      repo.git(["commit-tree", globalCrashTree, "-m", "global init_notes crash tree"]),
    ]);
    expect(
      (
        await runErr(
          stampCommit({
            gitDir: repo.gitDir,
            parentCommitSha: repo.parentCommitSha,
            stamp: unrelatedStamp,
            expected: defaultExpected(repo.baseTreeSha),
          }),
        )
      ).code,
    ).toBe("git_failed");

    // 4) #12: Pre-existing sibling file/dir duplicate ("dup" blob + "dup/x" tree) exercises writeTreeNode guard directly.
    const dupSub = repo.git(["mktree"], `100644 blob ${alteredBlob}\tx\n`);
    const preBrokenTree = repo.git(
      ["mktree"],
      `100644 blob ${alteredBlob}\tdup\n040000 tree ${dupSub}\tdup\n`,
    );
    repo.git([
      "update-ref",
      "refs/notes/fcktory",
      repo.git(["commit-tree", preBrokenTree, "-m", "pre-existing sibling dup"]),
    ]);
    const siblingDupStamp = await makeStamp("run-sibling-dup", repo.baseTreeSha, repo.nextTreeSha);
    expect(
      (
        await runErr(
          stampCommit({
            gitDir: repo.gitDir,
            parentCommitSha: repo.parentCommitSha,
            stamp: siblingDupStamp,
            expected: defaultExpected(repo.baseTreeSha),
          }),
        )
      ).code,
    ).toBe("git_failed");
  });

  it("kills core mutation gaps in snapshotInput, wrapper checks, committer mismatch, 100755 note, EMPTY_TREE, and pre-existing differing/identical notes", async () => {
    const repo = freshRepo();
    const stamp = await makeStamp("run-mut-gaps", repo.baseTreeSha, repo.nextTreeSha);

    // 1) Each stamp wrapper field forged INDIVIDUALLY (with expected set) must fail.
    for (const [patch, expectedCode] of [
      [{ runId: "other-run" }, "subject_mismatch"],
      [{ nodeId: "other-node" }, "subject_mismatch"],
      [{ treeSha: repo.altTreeSha }, "subject_mismatch"],
      [{ baseTreeSha: repo.altTreeSha }, "subject_mismatch"],
      [{ policyDigest: "f".repeat(64) }, "subject_mismatch"],
      [{ env: { ...stamp.env, baseTreeSha: repo.altTreeSha } }, "subject_mismatch"],
      [{ env: { ...stamp.env, toolchainDigest: "other-tc" } }, "subject_mismatch"],
      [{ env: { ...stamp.env, depsDigest: "other-deps" } }, "subject_mismatch"],
      [{ attestations: [] }, "subject_mismatch"],
      [{ attestationsDigest: "0".repeat(64) }, "digest_mismatch"],
    ] as const) {
      expect(
        (
          await runErr(
            stampCommit({
              gitDir: repo.gitDir,
              parentCommitSha: repo.parentCommitSha,
              stamp: { ...stamp, ...patch },
              expected: defaultExpected(repo.baseTreeSha),
            }),
          )
        ).code,
      ).toBe(expectedCode);
    }

    // 2) snapshotInput invalid scalar / env / timeout / author boundaries
    for (const badOpts of [
      null,
      {
        gitDir: "",
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      },
      {
        gitDir: "/tmp/bad\x7fdir",
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      },
      {
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
        timeoutMs: 0,
      },
      {
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
        timeoutMs: 1.5,
      },
      {
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: { ...stamp, env: null },
        expected: defaultExpected(repo.baseTreeSha),
      },
      {
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: { ...stamp, env: { ...stamp.env, toolchainDigest: 123 } },
        expected: defaultExpected(repo.baseTreeSha),
      },
      {
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: { ...stamp, env: { ...stamp.env, depsDigest: 123 } },
        expected: defaultExpected(repo.baseTreeSha),
      },
      {
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: { ...stamp, runId: 123 },
        expected: defaultExpected(repo.baseTreeSha),
      },
      {
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: { requiredChecks: "test", checkSpecDigests: {} },
      },
      {
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: { requiredChecks: [123], checkSpecDigests: {} },
      },
      {
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: { ...defaultExpected(repo.baseTreeSha), env: null },
      },
      {
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
        author: 123,
      },
      {
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
        author: { name: "a<b", email: "a@b.c", timestampSec: 0 },
      },
      {
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
        author: { name: "a>b", email: "a@b.c", timestampSec: 0 },
      },
      {
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
        author: { name: "a", email: "a@b.c", timestampSec: -1 },
      },
    ]) {
      expect(
        (await runErr(stampCommit(badOpts as unknown as Parameters<typeof stampCommit>[0]))).code,
      ).toBe("invalid_input");
    }

    // 3) 100755 regular executable blob is accepted by Git notes & stampCommit; committer-only mismatch conflicts
    const created = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    if (created.status !== "created") throw new Error("unreachable");
    const validBlob = repo.git(["hash-object", "-w", "--stdin"], stamp.noteJson);
    const execTree = repo.git(["mktree"], `100755 blob ${validBlob}\t${created.commitSha}\n`);
    repo.git([
      "update-ref",
      "refs/notes/fcktory",
      repo.git(["commit-tree", execTree, "-m", "755"]),
    ]);
    const execExisting = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(execExisting).toMatchObject({ status: "existing", commitSha: created.commitSha });

    // Committer-only mismatch on existing branch -> conflict
    const diffCommitterSha = execFileSync(
      "git",
      ["--git-dir", repo.gitDir, "commit-tree", repo.nextTreeSha, "-p", repo.parentCommitSha],
      {
        input: stamp.commitMessage,
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          HOME: "/nonexistent",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "fcktory-shipper",
          GIT_AUTHOR_EMAIL: "fcktory-shipper@users.noreply.github.com",
          GIT_AUTHOR_DATE: "@0 +0000",
          GIT_COMMITTER_NAME: "other-committer",
          GIT_COMMITTER_EMAIL: "other@example.test",
          GIT_COMMITTER_DATE: "@0 +0000",
        },
      },
    ).trim();
    repo.git(["update-ref", "refs/heads/fcktory/run-mut-gaps", diffCommitterSha]);
    repo.git([
      "notes",
      "--ref=refs/notes/fcktory",
      "add",
      "-f",
      "-m",
      stamp.noteJson,
      diffCommitterSha,
    ]);
    const committerConflict = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(committerConflict).toMatchObject({
      status: "conflict",
      existingCommitSha: diffCommitterSha,
    });

    // 4) Pre-existing differing note at lowercase path -> git_failed; pre-existing identical note -> created
    const diffNoteStamp = await makeStamp("run-prenote", repo.baseTreeSha, repo.nextTreeSha);
    const predSha = execFileSync(
      "git",
      ["--git-dir", repo.gitDir, "commit-tree", repo.nextTreeSha, "-p", repo.parentCommitSha],
      {
        input: diffNoteStamp.commitMessage,
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          HOME: "/nonexistent",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "fcktory-shipper",
          GIT_AUTHOR_EMAIL: "fcktory-shipper@users.noreply.github.com",
          GIT_AUTHOR_DATE: "@0 +0000",
          GIT_COMMITTER_NAME: "fcktory-shipper",
          GIT_COMMITTER_EMAIL: "fcktory-shipper@users.noreply.github.com",
          GIT_COMMITTER_DATE: "@0 +0000",
        },
      },
    ).trim();
    const otherBlob = repo.git(["hash-object", "-w", "--stdin"], "DIFFERENT");
    const preDiffTree = repo.git(["mktree"], `100644 blob ${otherBlob}\t${predSha}\n`);
    repo.git([
      "update-ref",
      "refs/notes/fcktory",
      repo.git(["commit-tree", preDiffTree, "-m", "diff"]),
    ]);
    expect(
      (
        await runErr(
          stampCommit({
            gitDir: repo.gitDir,
            parentCommitSha: repo.parentCommitSha,
            stamp: diffNoteStamp,
            expected: defaultExpected(repo.baseTreeSha),
          }),
        )
      ).code,
    ).toBe("git_failed");

    const sameBlob = repo.git(["hash-object", "-w", "--stdin"], diffNoteStamp.noteJson);
    const preSameTree = repo.git(["mktree"], `100644 blob ${sameBlob}\t${predSha}\n`);
    repo.git([
      "update-ref",
      "refs/notes/fcktory",
      repo.git(["commit-tree", preSameTree, "-m", "same"]),
    ]);
    const reusedNoteCreated = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp: diffNoteStamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(reusedNoteCreated).toMatchObject({ status: "created", commitSha: predSha });

    // 5) EMPTY_TREE stamped into a fresh bare repo materializes cleanly and passes git fsck --strict
    const emptyRepo = freshRepo();
    const emptyTreeStamp = await makeStamp("run-empty-tree", emptyRepo.baseTreeSha, EMPTY_TREE);
    const emptyCreated = await runOk(
      stampCommit({
        gitDir: emptyRepo.gitDir,
        parentCommitSha: emptyRepo.parentCommitSha,
        stamp: emptyTreeStamp,
        expected: defaultExpected(emptyRepo.baseTreeSha),
      }),
    );
    expect(emptyCreated.status).toBe("created");
    expect(() => emptyRepo.git(["fsck", "--strict"])).not.toThrow();

    // 6) inspectExistingRef isolated guards: wrong commit tree (L494), 2-parent merge commit (L500),
    // and unexpected commit header like `encoding UTF-16BE` (#8 / #5) must all return conflict.
    const rawValidCommit = `${repo.git(["cat-file", "commit", created.commitSha])}\n`;
    const evilBlob = repo.git(["hash-object", "-w", "--stdin"], "evil-unapproved-content\n");
    const evilTree = repo.git(["mktree"], `100644 blob ${evilBlob}\tevil.txt\n`);
    const wrongTreeCommit = repo.git(
      ["hash-object", "-t", "commit", "-w", "--stdin"],
      rawValidCommit.replace(`tree ${repo.nextTreeSha}\n`, `tree ${evilTree}\n`),
    );
    repo.git([
      "notes",
      "--ref=refs/notes/fcktory",
      "add",
      "-f",
      "-m",
      stamp.noteJson,
      wrongTreeCommit,
    ]);
    repo.git(["update-ref", "refs/heads/fcktory/run-mut-gaps", wrongTreeCommit]);
    expect(
      await runOk(
        stampCommit({
          gitDir: repo.gitDir,
          parentCommitSha: repo.parentCommitSha,
          stamp,
          expected: defaultExpected(repo.baseTreeSha),
        }),
      ),
    ).toMatchObject({ status: "conflict", existingCommitSha: wrongTreeCommit });

    const extraParent = repo.git(["commit-tree", evilTree, "-m", "extra-parent"]);
    const mergeCommit = repo.git(
      ["hash-object", "-t", "commit", "-w", "--stdin"],
      rawValidCommit.replace(
        `parent ${repo.parentCommitSha}\n`,
        `parent ${repo.parentCommitSha}\nparent ${extraParent}\n`,
      ),
    );
    repo.git(["notes", "--ref=refs/notes/fcktory", "add", "-f", "-m", stamp.noteJson, mergeCommit]);
    repo.git(["update-ref", "refs/heads/fcktory/run-mut-gaps", mergeCommit]);
    expect(
      await runOk(
        stampCommit({
          gitDir: repo.gitDir,
          parentCommitSha: repo.parentCommitSha,
          stamp,
          expected: defaultExpected(repo.baseTreeSha),
        }),
      ),
    ).toMatchObject({ status: "conflict", existingCommitSha: mergeCommit });

    const splitIdx = rawValidCommit.indexOf("\n\n");
    const encodedRaw = `${rawValidCommit.slice(0, splitIdx)}\nencoding UTF-16BE${rawValidCommit.slice(splitIdx)}`;
    const encodedCommit = repo.git(["hash-object", "-t", "commit", "-w", "--stdin"], encodedRaw);
    expect(() => repo.git(["fsck", "--strict"])).not.toThrow();
    expect(repo.git(["log", "-1", "--format=%(trailers)", encodedCommit]).trim()).toBe("");
    repo.git([
      "notes",
      "--ref=refs/notes/fcktory",
      "add",
      "-f",
      "-m",
      stamp.noteJson,
      encodedCommit,
    ]);
    repo.git(["update-ref", "refs/heads/fcktory/run-mut-gaps", encodedCommit]);
    expect(
      await runOk(
        stampCommit({
          gitDir: repo.gitDir,
          parentCommitSha: repo.parentCommitSha,
          stamp,
          expected: defaultExpected(repo.baseTreeSha),
        }),
      ),
    ).toMatchObject({
      status: "conflict",
      existingCommitSha: encodedCommit,
      reason: expect.stringContaining("unexpected"),
    });

    // 7) Out-of-order / duplicate commit headers (#14): strict Git order tree -> parent* -> author -> committer.
    const ident = "fcktory-shipper <fcktory-shipper@users.noreply.github.com> 0 +0000";
    for (const badOrderRaw of [
      `tree ${repo.nextTreeSha}\nauthor ${ident}\ncommitter ${ident}\nparent ${repo.parentCommitSha}\n\n${stamp.commitMessage}`,
      `parent ${repo.parentCommitSha}\ntree ${repo.nextTreeSha}\nauthor ${ident}\ncommitter ${ident}\n\n${stamp.commitMessage}`,
      `tree ${repo.nextTreeSha}\nparent ${repo.parentCommitSha}\ncommitter ${ident}\nauthor ${ident}\n\n${stamp.commitMessage}`,
      `tree ${repo.nextTreeSha}\nparent ${repo.parentCommitSha}\nauthor ${ident}\ncommitter ${ident}\ntree ${repo.nextTreeSha}\n\n${stamp.commitMessage}`,
    ]) {
      const badOrderSha = repo.git(
        ["hash-object", "-t", "commit", "-w", "--stdin", "--literally"],
        badOrderRaw,
      );
      repo.git([
        "notes",
        "--ref=refs/notes/fcktory",
        "add",
        "-f",
        "-m",
        stamp.noteJson,
        badOrderSha,
      ]);
      writeFileSync(
        join(repo.gitDir, "refs/heads/fcktory/run-mut-gaps"),
        `${badOrderSha}\n`,
        "utf8",
      );
      expect(
        await runOk(
          stampCommit({
            gitDir: repo.gitDir,
            parentCommitSha: repo.parentCommitSha,
            stamp,
            expected: defaultExpected(repo.baseTreeSha),
          }),
        ),
      ).toMatchObject({
        status: "conflict",
        existingCommitSha: badOrderSha,
        reason: expect.stringContaining("unexpected"),
      });
    }

    // 8) Repo-local i18n.commitEncoding (#13): stampCommit must suppress encoding headers so
    // created commits always preserve Git trailers and repeat calls stay idempotent (`existing`).
    for (const enc of ["UTF-16BE", "ISO-8859-1"] as const) {
      const encRepo = freshRepo();
      encRepo.git(["config", "i18n.commitEncoding", enc]);
      const encStamp = await makeStamp(
        `run-enc-${enc.toLowerCase()}`,
        encRepo.baseTreeSha,
        encRepo.nextTreeSha,
      );
      const first = await runOk(
        stampCommit({
          gitDir: encRepo.gitDir,
          parentCommitSha: encRepo.parentCommitSha,
          stamp: encStamp,
          expected: defaultExpected(encRepo.baseTreeSha),
        }),
      );
      expect(first.status).toBe("created");
      if (first.status !== "created") throw new Error("unreachable");
      expect(encRepo.git(["cat-file", "commit", first.commitSha])).not.toContain("\nencoding ");
      expect(
        encRepo.git([
          "-c",
          "i18n.logOutputEncoding=UTF-8",
          "log",
          "-1",
          "--format=%(trailers)",
          first.commitSha,
        ]),
      ).toContain(`Fcktory-Run: run-enc-${enc.toLowerCase()}`);
      const second = await runOk(
        stampCommit({
          gitDir: encRepo.gitDir,
          parentCommitSha: encRepo.parentCommitSha,
          stamp: encStamp,
          expected: defaultExpected(encRepo.baseTreeSha),
        }),
      );
      expect(second).toMatchObject({ status: "existing", commitSha: first.commitSha });
    }
  });

  it("holds the stamp to the caller's policy, base tree and environment, not to its own", async () => {
    const repo = freshRepo();
    const stamp = await makeStamp("run-expected", repo.baseTreeSha, repo.nextTreeSha);
    const expected = defaultExpected(repo.baseTreeSha);
    for (const other of [
      { policyDigest: "e".repeat(64) },
      { baseTreeSha: repo.altTreeSha },
      { env: { ...expected.env, toolchainDigest: "another-toolchain" } },
    ]) {
      const refused = await runErr(
        stampCommit({
          gitDir: repo.gitDir,
          parentCommitSha: repo.parentCommitSha,
          stamp,
          expected: { ...expected, ...other },
        }),
      );
      expect(refused.code).toBe("subject_mismatch");
    }
    expect(repo.git(["for-each-ref", "refs/heads/fcktory"])).toBe("");
  });

  it("returns conflict when only the author of an existing commit is another", async () => {
    const repo = freshRepo();
    const stamp = await makeStamp("run-author-only", repo.baseTreeSha, repo.nextTreeSha);
    const stampIt = () =>
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: repo.parentCommitSha,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      });
    const created = await runOk(stampIt());
    if (created.status !== "created") throw new Error(`unexpected ${created.status}`);
    const raw = `${repo.git(["cat-file", "commit", created.commitSha])}\n`;
    const other = raw.replace("\nauthor fcktory-shipper ", "\nauthor someone-else ");
    expect(other).not.toBe(raw);
    const forged = repo.git(["hash-object", "-t", "commit", "-w", "--stdin"], other);
    repo.git(["update-ref", "refs/heads/fcktory/run-author-only", forged]);
    repo.git(["notes", "--ref=refs/notes/fcktory", "add", "-f", "-m", stamp.noteJson, forged]);
    expect(await runOk(stampIt())).toMatchObject({ status: "conflict", existingCommitSha: forged });
  });

  it("adds to notes git has fanned out, and keeps them and their history", async () => {
    const repo = freshRepo();
    const stamp = await makeStamp("run-fanout", repo.baseTreeSha, repo.nextTreeSha);
    const old = repo.git(["hash-object", "-w", "--stdin"], "an older note\n");
    const at = repo.parentCommitSha;
    const sub = repo.git(["mktree"], `100644 blob ${old}\t${at.slice(2)}\n`);
    const tree = repo.git(["mktree"], `040000 tree ${sub}\t${at.slice(0, 2)}\n`);
    const before = repo.git(["commit-tree", tree, "-m", "fanned out"]);
    repo.git(["update-ref", "refs/notes/fcktory", before]);
    const created = await runOk(
      stampCommit({
        gitDir: repo.gitDir,
        parentCommitSha: at,
        stamp,
        expected: defaultExpected(repo.baseTreeSha),
      }),
    );
    expect(created.status).toBe("created");
    expect(repo.git(["notes", "--ref=refs/notes/fcktory", "show", at])).toBe("an older note");
    expect(repo.git(["rev-parse", "refs/notes/fcktory^"])).toBe(before);
  });
});
