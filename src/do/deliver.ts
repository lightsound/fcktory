import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Effect, Result } from "effect";
import type { CliError } from "effect/cli";
import { refuse } from "../spec/spec-parts.ts";
import { inline, oneLine, unhidden } from "../surface/name.ts";
import { isRefRunId } from "../engine/run-id.ts";
import { EMPTY_TREE, gitCommand } from "../tree/git-args.ts";
import { execGit, TARGET_GIT_ENV, targetGitArgs } from "./base.ts";

/*
 * Delivers a sealed tree from fcktory's bare trees.git into the target repository as a new branch
 * `refs/heads/fcktory/<runId>` with parent `baseCommitSha`. Streams only missing objects via
 * pack-objects | unpack-objects --strict and never touches worktree, index, HEAD, config, or hooks.
 */

const SHA1_RE = /^[0-9a-f]{40}$/;
const GIT_TIMEOUT_MS = 120_000;
const SUBJECT_MAX_CHARS = 72;
/** On the disk before it is said to be delivered: git leaves loose objects and refs to the system. */
const DURABLE = ["-c", "core.fsync=all", "-c", "core.fsyncMethod=batch"];
const DEFAULT_AUTHOR_NAME = "fcktory";
const DEFAULT_AUTHOR_EMAIL = "fcktory@localhost";

export interface DoDeliveryResult {
  readonly status: "created" | "existing";
  readonly branch: string;
  readonly branchRef: string;
  readonly commitSha: string;
  readonly treeSha: string;
  readonly parentCommitSha: string;
}

const hasInvalidIdentChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return value.includes("<") || value.includes(">");
};

const isGitCrudChar = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return code <= 0x20 || ",:;<>\"'\\".includes(ch);
};

const isSafeGitIdent = (value: string): boolean =>
  value.length > 0 &&
  value.isWellFormed() &&
  !hasInvalidIdentChar(value) &&
  !isGitCrudChar(value[0]!) &&
  !isGitCrudChar(value.at(-1)!);

/** Builds a public-safe commit message with only a sanitized subject and runId trailer. */
export const buildDeliveryCommitMessage = (summary: string | undefined, runId: string): string => {
  const firstNonEmpty = (summary ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => unhidden(line).trimEnd())
    .find((line) => line.trim().length > 0);
  const rawSubject =
    firstNonEmpty === undefined ? `fcktory: ${runId}` : oneLine(firstNonEmpty).trim();
  const subjectChars = Array.from(rawSubject);
  const subject =
    subjectChars.length > SUBJECT_MAX_CHARS
      ? `${subjectChars.slice(0, SUBJECT_MAX_CHARS).join("")}…`
      : rawSubject;
  return `${subject}\n\nfcktory-run: ${runId}\n`;
};

const globalGitConfigEnv = (): Readonly<Record<string, string>> => ({
  PATH: "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  HOME: process.env.HOME ?? homedir(),
  ...(process.env.XDG_CONFIG_HOME === undefined
    ? {}
    : { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }),
  ...(process.env.GIT_CONFIG_GLOBAL === undefined
    ? {}
    : { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL }),
});

const commonGit = (
  commonDir: string,
  args: ReadonlyArray<string>,
  options?: { readonly input?: string; readonly extraEnv?: Readonly<Record<string, string>> },
) => {
  const cmd = gitCommand({ gitDir: commonDir }, args);
  return execGit(
    [...DURABLE, "-c", "commit.gpgsign=false", "-c", "i18n.commitEncoding=UTF-8", ...cmd.args],
    {
      ...cmd.env,
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_NO_LAZY_FETCH: "1",
      ...options?.extraEnv,
    },
    options?.input,
  );
};

const storeGit = (treesDir: string, args: ReadonlyArray<string>) => {
  const cmd = gitCommand({ gitDir: treesDir }, args);
  return execGit(cmd.args, cmd.env);
};

const streamObjectsToRepo = (
  treesDir: string,
  commonDir: string,
  objectShas: ReadonlyArray<string>,
): Effect.Effect<void, { readonly message: string }> =>
  Effect.callback((resume) => {
    const packCmd = gitCommand({ gitDir: treesDir }, ["pack-objects", "--stdout", "--quiet"]);
    const unpackCmd = gitCommand({ gitDir: commonDir }, ["unpack-objects", "-q", "--strict"]);
    const pack = spawn("git", [...packCmd.args], {
      env: packCmd.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const unpack = spawn("git", [...DURABLE, ...unpackCmd.args], {
      env: { ...unpackCmd.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
      stdio: ["pipe", "ignore", "pipe"],
    });
    const packErr: Array<Buffer> = [];
    const unpackErr: Array<Buffer> = [];
    let settled = false;
    let packCode: number | null | undefined;
    let unpackCode: number | null | undefined;

    const finish = (eff: Effect.Effect<void, { readonly message: string }>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resume(eff);
    };
    const maybeDone = () => {
      if (packCode === undefined || unpackCode === undefined) return;
      if (packCode === 0 && unpackCode === 0) return finish(Effect.void);
      const msg = [
        packCode !== 0
          ? `pack-objects: ${Buffer.concat(packErr).toString("utf8").trim() || `exit ${String(packCode)}`}`
          : "",
        unpackCode !== 0
          ? `unpack-objects: ${Buffer.concat(unpackErr).toString("utf8").trim() || `exit ${String(unpackCode)}`}`
          : "",
      ]
        .filter((s) => s !== "")
        .join("; ");
      finish(Effect.fail({ message: msg }));
    };
    const timer = setTimeout(() => {
      pack.kill("SIGKILL");
      unpack.kill("SIGKILL");
      finish(Effect.fail({ message: `object transfer timed out after ${GIT_TIMEOUT_MS} ms` }));
    }, GIT_TIMEOUT_MS);

    pack.stderr.on("data", (c: Buffer) => packErr.push(c));
    unpack.stderr.on("data", (c: Buffer) => unpackErr.push(c));
    pack.stdin.on("error", () => undefined);
    unpack.stdin.on("error", () => undefined);
    pack.stdout.pipe(unpack.stdin);
    pack.on("error", (err) => finish(Effect.fail({ message: err.message })));
    unpack.on("error", (err) => finish(Effect.fail({ message: err.message })));
    pack.on("close", (code) => {
      packCode = code;
      maybeDone();
    });
    unpack.on("close", (code) => {
      unpackCode = code;
      maybeDone();
    });
    pack.stdin.end(`${objectShas.join("\n")}\n`);

    return Effect.sync(() => {
      clearTimeout(timer);
      pack.kill("SIGKILL");
      unpack.kill("SIGKILL");
    });
  });

const inspectExistingBranch = (
  commonDir: string,
  branchRef: string,
  branch: string,
  baseCommitSha: string,
  treeSha: string,
): Effect.Effect<DoDeliveryResult | undefined, CliError.UserError> =>
  Effect.gen(function* () {
    const sym = yield* Effect.result(commonGit(commonDir, ["symbolic-ref", "--quiet", branchRef]));
    if (Result.isSuccess(sym)) {
      return yield* refuse(`ブランチ ${inline(branch)} がシンボリック ref のため書き出せません`);
    }
    const refOut = (yield* commonGit(commonDir, [
      "for-each-ref",
      "--format=%(refname)%00%(symref)%00%(objectname)",
      "--",
      branchRef,
    ]).pipe(
      Effect.mapError((err) =>
        refuse(`既存ブランチの確認に失敗しました: ${oneLine(err.message)}`, err),
      ),
    )).stdout;
    const line = refOut.split("\n").find((l) => l.startsWith(`${branchRef}\0`));
    if (line === undefined) return undefined;
    const [, symref, oid] = line.split("\0");
    if (symref !== "" || oid === undefined || !SHA1_RE.test(oid)) {
      return yield* refuse(`既存ブランチ ${inline(branch)} の指す先が不正です`);
    }
    const kind = (yield* commonGit(commonDir, ["cat-file", "-t", oid]).pipe(
      Effect.mapError((err) =>
        refuse(`既存ブランチのオブジェクト確認に失敗しました: ${oneLine(err.message)}`, err),
      ),
    )).stdout.trim();
    if (kind !== "commit") {
      return yield* refuse(
        `既存ブランチ ${inline(branch)} はコミットではありません（${inline(kind)}）`,
      );
    }
    const rawCommit = (yield* commonGit(commonDir, ["cat-file", "-p", oid]).pipe(
      Effect.mapError((err) =>
        refuse(`既存コミットの読み取りに失敗しました: ${oneLine(err.message)}`, err),
      ),
    )).stdout;
    const header = rawCommit.split("\n\n", 1)[0] ?? "";
    let existingTree = "";
    const parents: Array<string> = [];
    for (const h of header.split("\n")) {
      if (h.startsWith("tree ")) existingTree = h.slice(5).trim();
      else if (h.startsWith("parent ")) parents.push(h.slice(7).trim());
    }
    if (existingTree === treeSha && parents.length === 1 && parents[0] === baseCommitSha) {
      return {
        status: "existing",
        branch,
        branchRef,
        commitSha: oid,
        treeSha,
        parentCommitSha: baseCommitSha,
      };
    }
    return yield* refuse(
      `ブランチ ${inline(branch)} はすでに別のコミット (${oid.slice(0, 12)}) を指しているため書き出せません`,
    );
  });

/** Creates `refs/heads/fcktory/<runId>` in the target repo from `treesDir`, idempotently. */
export const deliverDoBranch = (options: {
  readonly worktreeRoot: string;
  readonly treesDir: string;
  readonly runId: string;
  readonly baseCommitSha: string;
  readonly baseTreeSha: string;
  readonly treeSha: string;
  readonly endedAtMs: number;
  readonly summary?: string;
}): Effect.Effect<DoDeliveryResult, CliError.UserError> =>
  Effect.gen(function* () {
    const {
      worktreeRoot,
      treesDir,
      runId,
      baseCommitSha,
      baseTreeSha,
      treeSha,
      endedAtMs,
      summary,
    } = options;
    if (!isRefRunId(runId)) return yield* refuse(`不正な runId です: ${inline(runId)}`);
    if (!SHA1_RE.test(baseCommitSha) || !SHA1_RE.test(baseTreeSha) || !SHA1_RE.test(treeSha)) {
      return yield* refuse("コミットまたは木の SHA が不正です");
    }
    if (treeSha === baseTreeSha) {
      return yield* refuse("変更が 1 つも無いためブランチは作成しません");
    }

    const branch = `fcktory/${runId}`;
    const branchRef = `refs/heads/${branch}`;

    const probe = yield* execGit(
      targetGitArgs(worktreeRoot, [
        "rev-parse",
        "--is-inside-work-tree",
        "--show-object-format",
        "--git-common-dir",
      ]),
      TARGET_GIT_ENV,
    ).pipe(
      Effect.mapError((err) =>
        refuse(
          `対象リポジトリを開けません (${inline(worktreeRoot)}): ${oneLine(err.message)}`,
          err,
        ),
      ),
    );
    const [inside, format, commonRaw] = probe.stdout.trim().split("\n");
    if (inside !== "true" || !commonRaw) {
      return yield* refuse(`対象ディレクトリは git 作業木ではありません: ${inline(worktreeRoot)}`);
    }
    if (format !== "sha1") {
      return yield* refuse(
        `SHA-1 以外の git リポジトリには対応していません: ${inline(format ?? "")}`,
      );
    }
    const commonDir = resolve(worktreeRoot, commonRaw);

    const baseType = (yield* commonGit(commonDir, ["cat-file", "-t", baseCommitSha]).pipe(
      Effect.mapError((err) =>
        refuse(
          `基準コミット ${baseCommitSha.slice(0, 12)} が対象リポに見つかりません: ${oneLine(err.message)}`,
          err,
        ),
      ),
    )).stdout.trim();
    if (baseType !== "commit") {
      return yield* refuse(`基準コミット ${baseCommitSha.slice(0, 12)} がコミットではありません`);
    }
    const actualBaseTree = (yield* commonGit(commonDir, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${baseCommitSha}^{tree}`,
    ]).pipe(
      Effect.mapError((err) =>
        refuse(`基準コミットの木を確認できません: ${oneLine(err.message)}`, err),
      ),
    )).stdout.trim();
    if (actualBaseTree !== baseTreeSha) {
      return yield* refuse(
        `基準コミットの木 (${actualBaseTree.slice(0, 12)}) が plan の baseTreeSha (${baseTreeSha.slice(0, 12)}) と一致しません`,
      );
    }

    const existing = yield* inspectExistingBranch(
      commonDir,
      branchRef,
      branch,
      baseCommitSha,
      treeSha,
    );
    if (existing !== undefined) return existing;

    // Verify source tree in trees.git and stream only objects missing from the target repo.
    const srcType = (yield* storeGit(treesDir, ["cat-file", "-t", treeSha]).pipe(
      Effect.mapError((err) =>
        refuse(`trees.git に最後の木が見つかりません: ${oneLine(err.message)}`, err),
      ),
    )).stdout.trim();
    if (srcType !== "tree") {
      return yield* refuse(`trees.git の対象オブジェクトが木ではありません (${inline(srcType)})`);
    }

    if (treeSha === EMPTY_TREE) {
      yield* commonGit(commonDir, ["mktree"], { input: "" }).pipe(
        Effect.mapError((err) =>
          refuse(`空の木の準備に失敗しました: ${oneLine(err.message)}`, err),
        ),
      );
    } else {
      const revList = (yield* storeGit(treesDir, ["rev-list", "--objects", treeSha]).pipe(
        Effect.mapError((err) =>
          refuse(`木のオブジェクト一覧の取得に失敗しました: ${oneLine(err.message)}`, err),
        ),
      )).stdout;
      const shas = [
        ...new Set(
          revList
            .split("\n")
            .map((line) => line.slice(0, 40))
            .filter((sha) => SHA1_RE.test(sha)),
        ),
      ];
      if (shas.length > 0) {
        const checked = (yield* commonGit(commonDir, ["cat-file", "--batch-check"], {
          input: `${shas.join("\n")}\n`,
        }).pipe(
          Effect.mapError((err) =>
            refuse(`対象リポのオブジェクト確認に失敗しました: ${oneLine(err.message)}`, err),
          ),
        )).stdout
          .trimEnd()
          .split("\n");
        const missingShas: Array<string> = [];
        for (let i = 0; i < shas.length; i += 1) {
          const [sha, status] = (checked[i] ?? "").split(" ");
          const expectedSha = shas[i]!;
          if (sha !== expectedSha) {
            return yield* refuse("対象リポのオブジェクト確認結果が不正です");
          }
          if (status === "missing") missingShas.push(expectedSha);
        }
        if (missingShas.length > 0) {
          yield* streamObjectsToRepo(treesDir, commonDir, missingShas).pipe(
            Effect.mapError((err) =>
              refuse(`オブジェクトの転送に失敗しました: ${oneLine(err.message)}`, err),
            ),
          );
        }
      }
    }

    const dstType = (yield* commonGit(commonDir, ["cat-file", "-t", treeSha]).pipe(
      Effect.mapError((err) =>
        refuse(`転送後の木の確認に失敗しました: ${oneLine(err.message)}`, err),
      ),
    )).stdout.trim();
    if (dstType !== "tree") {
      return yield* refuse("転送後の木オブジェクトを確認できませんでした");
    }

    // Read author identity read-only: target repo config -> owner global git config -> fcktory.
    const readIdent = (key: string, fallback: string) =>
      Effect.gen(function* () {
        const local = yield* Effect.result(
          execGit(targetGitArgs(worktreeRoot, ["config", "--get", key]), TARGET_GIT_ENV),
        );
        if (Result.isSuccess(local)) {
          const val = local.success.stdout.trim();
          if (isSafeGitIdent(val)) return val;
        }
        const global = yield* Effect.result(
          execGit(["config", "--global", "--get", key], globalGitConfigEnv()),
        );
        if (Result.isSuccess(global)) {
          const val = global.success.stdout.trim();
          if (isSafeGitIdent(val)) return val;
        }
        return fallback;
      });
    const authorName = yield* readIdent("user.name", DEFAULT_AUTHOR_NAME);
    const authorEmail = yield* readIdent("user.email", DEFAULT_AUTHOR_EMAIL);
    const timestampSec = Math.max(0, Math.floor(endedAtMs / 1000));
    const gitDate = `@${timestampSec} +0000`;

    const commitSha = (yield* commonGit(commonDir, ["commit-tree", treeSha, "-p", baseCommitSha], {
      input: buildDeliveryCommitMessage(summary, runId),
      extraEnv: {
        GIT_AUTHOR_NAME: authorName,
        GIT_AUTHOR_EMAIL: authorEmail,
        GIT_AUTHOR_DATE: gitDate,
        GIT_COMMITTER_NAME: authorName,
        GIT_COMMITTER_EMAIL: authorEmail,
        GIT_COMMITTER_DATE: gitDate,
      },
    }).pipe(
      Effect.mapError((err) =>
        refuse(`コミットの作成に失敗しました: ${oneLine(err.message)}`, err),
      ),
    )).stdout.trim();
    if (!SHA1_RE.test(commitSha)) {
      return yield* refuse(`commit-tree が不正な SHA を返しました: ${inline(commitSha)}`);
    }

    // Create ref only if it does not exist yet ("" oldvalue = zero OID).
    const updated = yield* Effect.result(
      commonGit(commonDir, ["update-ref", "--no-deref", branchRef, commitSha, ""]),
    );
    if (Result.isSuccess(updated)) {
      return {
        status: "created",
        branch,
        branchRef,
        commitSha,
        treeSha,
        parentCommitSha: baseCommitSha,
      };
    }

    // Handle concurrent creation idempotently if identical, else refuse conflict.
    const afterRace = yield* inspectExistingBranch(
      commonDir,
      branchRef,
      branch,
      baseCommitSha,
      treeSha,
    );
    if (afterRace !== undefined) return afterRace;
    return yield* refuse(
      `ブランチ ${inline(branch)} の作成に失敗しました: ${oneLine(updated.failure.message)}`,
    );
  });
