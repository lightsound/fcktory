import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { Effect, Result } from "effect";
import type { CliError } from "effect/cli";
import { refuse } from "../spec/spec-parts.ts";
import { inline, oneLine } from "../surface/name.ts";
import { isRefRunId } from "../engine/run-id.ts";
import { EMPTY_TREE, gitCommand } from "../tree/git-args.ts";

/*
 * Captures the target worktree's HEAD commit once into fcktory's bare trees.git and pins the
 * imported tree under `refs/fcktory/plans/<planId>/base`. Never writes to the target repository
 * and disables hooks, fsmonitor, clean/process filters, and inherited GIT_* variables.
 */

const GIT_TIMEOUT_MS = 120_000;
const MAX_GIT_OUTPUT = 64 * 1024 * 1024;
const UNCOMMITTED_SAMPLE_LIMIT = 5;
const SHA1_HEX = /^[0-9a-f]{40}$/;

export const TARGET_GIT_ENV: Readonly<Record<string, string>> = {
  PATH: "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_NO_LAZY_FETCH: "1",
  HOME: "/nonexistent",
};

export const targetGitArgs = (
  worktreeRoot: string,
  args: ReadonlyArray<string>,
  attrEmpty = false,
  extraConfig: ReadonlyArray<string> = [],
): ReadonlyArray<string> => [
  "-c",
  "safe.directory=*",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "core.pager=cat",
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.symlinks=true",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
  "-c",
  "diff.external=",
  "-c",
  "diff.textconv=",
  "-c",
  "core.quotePath=false",
  ...extraConfig,
  "--no-optional-locks",
  ...(attrEmpty ? [`--attr-source=${EMPTY_TREE}`] : []),
  "-C",
  worktreeRoot,
  ...args,
];

export const execGit = (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
  input?: string,
): Effect.Effect<
  { readonly stdout: string },
  { readonly message: string; readonly code?: number | string | null }
> =>
  Effect.callback((resume) => {
    const child = execFile(
      "git",
      [...args],
      {
        env,
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: MAX_GIT_OUTPUT,
      },
      (error, stdout, stderr) => {
        if (error === null) return resume(Effect.succeed({ stdout }));
        const why = error.killed
          ? `stopped after ${GIT_TIMEOUT_MS} ms`
          : stderr.trim() || error.message;
        resume(Effect.fail({ message: why, code: error.code ?? null }));
      },
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input ?? "");
    return Effect.sync(() => child.kill("SIGKILL"));
  });

const targetGit = (
  worktreeRoot: string,
  args: ReadonlyArray<string>,
  attrEmpty = false,
  extraConfig: ReadonlyArray<string> = [],
) => execGit(targetGitArgs(worktreeRoot, args, attrEmpty, extraConfig), TARGET_GIT_ENV);

/**
 * Reads `filter.*` names from the target repo's config (read-only) and returns `-c` overrides
 * clearing `clean`/`process` and setting `required=false` so `.git/info/attributes` cannot run
 * external filter commands even when `--attr-source` ignores worktree `.gitattributes`.
 */
const collectFilterDisableArgs = (
  worktreeRoot: string,
): Effect.Effect<ReadonlyArray<string>, CliError.UserError> =>
  Effect.gen(function* () {
    const res = yield* Effect.result(
      targetGit(worktreeRoot, ["config", "--null", "--get-regexp", "^filter\\."]),
    );
    if (res._tag === "Failure") {
      if (res.failure.code === 1) return [];
      return yield* refuse(
        `対象リポジトリの filter 設定を読めませんでした: ${oneLine(res.failure.message)}`,
        res.failure,
      );
    }
    const names = new Set<string>();
    for (const entry of res.success.stdout.split("\0")) {
      if (entry.length === 0) continue;
      const key = entry.split("\n", 1)[0]!;
      const firstDot = key.indexOf(".");
      const lastDot = key.lastIndexOf(".");
      if (firstDot >= 0 && lastDot > firstDot) {
        const name = key.slice(firstDot + 1, lastDot);
        if (name.length === 0) continue;
        if (name.includes("=") || name.includes("\n") || name.includes("\0")) {
          return yield* refuse(
            `安全に無効化できない filter 名が対象リポジトリに設定されています: ${inline(name)}`,
          );
        }
        names.add(name);
      }
    }
    const overrides: Array<string> = [];
    for (const name of names) {
      overrides.push(
        "-c",
        `filter.${name}.clean=`,
        "-c",
        `filter.${name}.process=`,
        "-c",
        `filter.${name}.required=false`,
      );
    }
    return overrides;
  });

const storeGit = (treesDir: string, args: ReadonlyArray<string>, input?: string) => {
  const cmd = gitCommand({ gitDir: treesDir }, args);
  return execGit(cmd.args, cmd.env, input);
};

/** Lets go of the base of a plan that was never begun: under its id one may be captured anew. */
export const releaseDoBase = (treesDir: string, planId: string) =>
  !existsSync(treesDir)
    ? Effect.void
    : storeGit(treesDir, [
        "update-ref",
        "--no-deref",
        "-d",
        `refs/fcktory/plans/${planId}/base`,
      ]).pipe(
        Effect.asVoid,
        Effect.mapError((err) =>
          refuse(`計画の木の固定を外せません: ${oneLine(err.message)}`, err),
        ),
      );

/** Streams only the requested objects from target repo into trees.git with `--strict` fsck. */
const streamObjectsToStore = (
  worktreeRoot: string,
  treesDir: string,
  objectShas: ReadonlyArray<string>,
  extraConfig: ReadonlyArray<string> = [],
): Effect.Effect<void, { readonly message: string }> =>
  Effect.callback((resume) => {
    const packArgs = targetGitArgs(
      worktreeRoot,
      ["pack-objects", "--stdout", "--quiet"],
      false,
      extraConfig,
    );
    const unpackCmd = gitCommand({ gitDir: treesDir }, ["unpack-objects", "-q", "--strict"]);
    const pack = spawn("git", [...packArgs], {
      env: TARGET_GIT_ENV,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const unpack = spawn("git", [...unpackCmd.args], {
      env: unpackCmd.env,
      stdio: ["pipe", "ignore", "pipe"],
    });

    const packErr: Array<Buffer> = [];
    const unpackErr: Array<Buffer> = [];
    let settled = false;
    let packCode: number | null | undefined;
    let unpackCode: number | null | undefined;

    const finish = (effect: Effect.Effect<void, { readonly message: string }>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resume(effect);
    };

    const maybeDone = () => {
      if (packCode === undefined || unpackCode === undefined) return;
      if (packCode === 0 && unpackCode === 0) {
        finish(Effect.void);
        return;
      }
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

    pack.stderr.on("data", (chunk: Buffer) => packErr.push(chunk));
    unpack.stderr.on("data", (chunk: Buffer) => unpackErr.push(chunk));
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

const parsePorcelainZ = (
  raw: string,
): { readonly count: number; readonly sample: ReadonlyArray<string> } => {
  if (raw.length === 0) return { count: 0, sample: [] };
  const parts = raw.split("\0");
  let count = 0;
  const sample: Array<string> = [];
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i]!;
    if (entry.length < 4) continue;
    const x = entry[0]!;
    const path = entry.slice(3);
    count += 1;
    if (sample.length < UNCOMMITTED_SAMPLE_LIMIT) sample.push(path);
    // Renamed/copied entries carry an extra NUL-terminated source path right after.
    if (x === "R" || x === "C") i += 1;
  }
  return { count, sample };
};

export interface DoBaseCapture {
  readonly baseCommitSha: string;
  readonly baseTreeSha: string;
  readonly pinRef: string;
  readonly uncommitted: {
    readonly count: number;
    readonly sample: ReadonlyArray<string>;
  };
}

const isValidPlanPinRef = (ref: string): boolean => {
  const match = /^refs\/fcktory\/plans\/([^/]+)\/base$/.exec(ref);
  return match !== null && isRefRunId(match[1]!);
};

/**
 * Reads `worktreeRoot`'s `HEAD` commit once, validates repo/tree constraints, imports `HEAD^{tree}`
 * into `treesDir`, pins it at `pinRef`, and reports uncommitted changes without modifying the repo.
 */
export const captureDoBase = (options: {
  readonly worktreeRoot: string;
  readonly treesDir: string;
  readonly pinRef: string;
}): Effect.Effect<DoBaseCapture, CliError.UserError> =>
  Effect.gen(function* () {
    const { worktreeRoot, treesDir, pinRef } = options;
    if (!isValidPlanPinRef(pinRef)) {
      return yield* refuse(`不正な固定 ref 名です: ${inline(pinRef)}`);
    }

    const probe = yield* targetGit(worktreeRoot, [
      "rev-parse",
      "--is-inside-work-tree",
      "--show-object-format",
      "--is-shallow-repository",
    ]).pipe(
      Effect.mapError((err) =>
        refuse(
          `対象ディレクトリは git リポジトリの作業木ではありません: ${inline(worktreeRoot)} (${oneLine(err.message)})`,
          err,
        ),
      ),
    );
    const [inside, format, shallowFlag] = probe.stdout.trim().split("\n");
    if (inside !== "true") {
      return yield* refuse(
        `対象ディレクトリは git リポジトリの作業木ではありません: ${inline(worktreeRoot)}`,
      );
    }
    if (format !== "sha1") {
      return yield* refuse(
        `SHA-256 形式など SHA-1 以外の git リポジトリにはまだ対応していません（object-format: ${inline(format ?? "unknown")}）`,
      );
    }
    const isShallow = shallowFlag === "true";
    const filterDisableArgs = yield* collectFilterDisableArgs(worktreeRoot);

    // Read HEAD exactly once so baseCommitSha and baseTreeSha cannot drift if HEAD moves.
    const baseCommitSha = (yield* targetGit(
      worktreeRoot,
      ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
      false,
      filterDisableArgs,
    ).pipe(
      Effect.mapError((err) =>
        refuse(
          "対象リポジトリにコミットが 1 つもありません（HEAD が未作成です）。最初のコミットを作成してからやり直してください",
          err,
        ),
      ),
    )).stdout.trim();
    if (!SHA1_HEX.test(baseCommitSha)) {
      return yield* refuse(`HEAD のコミット SHA が不正です: ${inline(baseCommitSha)}`);
    }

    const baseTreeSha = (yield* targetGit(
      worktreeRoot,
      ["rev-parse", "--verify", "--quiet", `${baseCommitSha}^{tree}`],
      false,
      filterDisableArgs,
    ).pipe(
      Effect.mapError((err) =>
        refuse(
          isShallow
            ? `浅い clone で HEAD の木の中身が欠けています（${oneLine(err.message)}）`
            : `HEAD の木を取得できませんでした: ${oneLine(err.message)}`,
          err,
        ),
      ),
    )).stdout.trim();
    if (!SHA1_HEX.test(baseTreeSha)) {
      return yield* refuse(`HEAD の木 SHA が不正です: ${inline(baseTreeSha)}`);
    }

    // Check submodules and missing tree objects without lazy fetching.
    const lsTree = yield* targetGit(
      worktreeRoot,
      ["ls-tree", "-r", "-z", baseTreeSha],
      false,
      filterDisableArgs,
    ).pipe(
      Effect.mapError((err) =>
        refuse(
          isShallow
            ? `浅い clone で HEAD の木の中身が欠けています（${oneLine(err.message)}）`
            : `HEAD の木の中身を読めませんでした（オブジェクトが欠けている可能性があります）: ${oneLine(err.message)}`,
          err,
        ),
      ),
    );
    const submodules = lsTree.stdout
      .split("\0")
      .filter((entry) => entry.startsWith("160000 "))
      .map((entry) => entry.slice(entry.indexOf("\t") + 1));
    if (submodules.length > 0) {
      const shown = submodules.slice(0, 5).map(inline).join(", ");
      return yield* refuse(
        `submodule を含む木にはまだ対応していません（検出: ${shown}${submodules.length > 5 ? ` ほか ${submodules.length - 5} 件` : ""}）`,
      );
    }

    // Verify all blobs/subtrees exist locally (GIT_NO_LAZY_FETCH=1 prevents network fetches).
    const objectShas: Array<string> = [];
    if (baseTreeSha !== EMPTY_TREE) {
      const revList = yield* targetGit(
        worktreeRoot,
        ["rev-list", "--objects", "--missing=print", baseTreeSha],
        false,
        filterDisableArgs,
      ).pipe(
        Effect.mapError((err) =>
          refuse(
            isShallow
              ? `浅い clone で HEAD の木の中身が欠けています（${oneLine(err.message)}）`
              : `HEAD の木の中身が欠けています（浅い clone や partial clone の可能性があります）: ${oneLine(err.message)}`,
            err,
          ),
        ),
      );
      const missing: Array<string> = [];
      for (const line of revList.stdout.split("\n")) {
        if (line.length === 0) continue;
        if (line.startsWith("?")) {
          missing.push(line.slice(1, 41));
        } else {
          const sha = line.slice(0, 40);
          if (SHA1_HEX.test(sha)) objectShas.push(sha);
        }
      }
      if (missing.length > 0) {
        return yield* refuse(
          isShallow
            ? `浅い clone で HEAD の木の中身が欠けています（欠損オブジェクト ${missing.length} 件）`
            : `HEAD の木の中身が欠けています（浅い clone や partial clone の可能性があります。欠損 ${missing.length} 件）`,
        );
      }
    }

    const ready = yield* Effect.result(
      storeGit(treesDir, ["rev-parse", "--is-bare-repository", "--show-object-format"]),
    );
    if (Result.isFailure(ready) || ready.success.stdout.trim() !== "true\nsha1") {
      yield* storeGit(treesDir, [
        "init",
        "--bare",
        "--quiet",
        "--object-format=sha1",
        treesDir,
      ]).pipe(
        Effect.mapError((err) =>
          refuse(`trees.git の初期化に失敗しました: ${oneLine(err.message)}`, err),
        ),
      );
    }

    if (baseTreeSha === EMPTY_TREE) {
      yield* storeGit(treesDir, ["mktree"], "").pipe(
        Effect.mapError((err) =>
          refuse(`空の木の取り込みに失敗しました: ${oneLine(err.message)}`, err),
        ),
      );
    } else {
      yield* streamObjectsToStore(worktreeRoot, treesDir, objectShas, filterDisableArgs).pipe(
        Effect.mapError((err) =>
          refuse(
            isShallow
              ? `浅い clone で HEAD の木の中身が欠けています（${oneLine(err.message)}）`
              : `HEAD の木の取り込みに失敗しました: ${oneLine(err.message)}`,
            err,
          ),
        ),
      );
    }

    const importedType = (yield* storeGit(treesDir, ["cat-file", "-t", baseTreeSha]).pipe(
      Effect.mapError((err) =>
        refuse(`取り込んだ木の確認に失敗しました: ${oneLine(err.message)}`, err),
      ),
    )).stdout.trim();
    if (importedType !== "tree") {
      return yield* refuse(`取り込んだオブジェクトが木ではありません: ${inline(importedType)}`);
    }

    yield* storeGit(treesDir, ["update-ref", "--no-deref", pinRef, baseTreeSha, ""]).pipe(
      Effect.mapError((err) =>
        refuse(`取り込んだ木の固定に失敗しました: ${oneLine(err.message)}`, err),
      ),
    );

    // Disable both worktree .gitattributes (--attr-source=EMPTY_TREE) and repo filter.* commands
    // (because .git/info/attributes is always read regardless of --attr-source).
    const statusOut = yield* targetGit(
      worktreeRoot,
      ["status", "--porcelain=v1", "-z", "--untracked-files=normal"],
      true,
      filterDisableArgs,
    ).pipe(
      Effect.mapError((err) =>
        refuse(`未コミット変更の確認に失敗しました: ${oneLine(err.message)}`, err),
      ),
    );
    const uncommitted = parsePorcelainZ(statusOut.stdout);

    return {
      baseCommitSha,
      baseTreeSha,
      pinRef,
      uncommitted,
    };
  });
