import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Context, Effect, Layer, type Scope } from "effect";
import type { CliError } from "effect/cli";
import type { LiveConfig } from "../run/live.ts";
import { validateRunSpec } from "../run/run-spec.ts";
import { runnerOptions } from "../run/runner-options.ts";
import { messageOf, refuse } from "../spec/spec-parts.ts";
import { ToolRunner } from "../engine/services.ts";
import { step } from "../ir/dsl.ts";
import { redactStrings } from "../sandbox/claude/secret-scan.ts";
import { linuxBwrapDriver } from "../sandbox/linux/driver.ts";
import { macSeatbeltDriver } from "../sandbox/mac/driver.ts";
import { SandboxDriver } from "../sandbox/types.ts";
import { inline, oneLine, shownJson, unhidden } from "../surface/name.ts";
import { toolchainDigestOf } from "../tools/fingerprint.ts";
import { openFixer } from "../tools/fixer.ts";
import {
  neverStarted,
  type RunnerOptions,
  snapshotToolRunnerLayer,
} from "../tools/snapshot-runner.ts";
import { gitCommand } from "../tree/git-args.ts";
import { type TreeDiff, type TreeStore, treeStoreLayer } from "../tree/store.ts";
import { checksOf, type DoInstalls, needsBun, needsModules } from "./dependencies.ts";
import type { CommandStep, Recipe } from "./kit.ts";
import type { DoRequest } from "./request.ts";
import {
  decodeSettingsLayer,
  type DoFix,
  type DoTestSpec,
  type LoadedDoSettings,
  type RepoSettings,
  type RepoSettingsSnapshot,
  type ResolvedDoSettings,
} from "./settings.ts";

/*
 * Initial test discovery for `implement` when the repo settings have no `tests` key yet.
 * Reads `package.json` only from the imported tree (never the dirty worktree), verifies each
 * candidate in the standard read-only network-free Tool Box, and atomically saves passing tests.
 */

const SHELL_META = /[;&|`$(){}<>*?[\]~!#\\'"]/;
const hasShellMeta = (value: string): boolean => {
  if (SHELL_META.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};
const MAX_PKG_JSON_BYTES = 1 << 20;
const MAX_PKG_CANDIDATES = 12;
const DEFAULT_PROBE_TIMEOUT_MS = 60_000;
const MAX_CMD_HASH_BYTES = 16 << 20;

interface TestCandidateOutcome {
  readonly status: "passed" | "failed" | "unverified" | "unrunnable";
  readonly reason?: string;
}

interface TestCandidateResult extends TestCandidateOutcome {
  readonly candidate: DoTestSpec;
}

export interface TestDiscoveryResult {
  readonly candidates: ReadonlyArray<DoTestSpec>;
  readonly results: ReadonlyArray<TestCandidateResult>;
  readonly passed: ReadonlyArray<DoTestSpec>;
  readonly saved: boolean;
}

type CandidateRunner = (
  candidate: DoTestSpec,
  ctx: {
    readonly baseTreeSha: string;
    readonly toolchain: ResolvedDoSettings["toolchain"];
    readonly dirs: LiveConfig["dirs"];
    readonly platform: LiveConfig["platform"];
  },
) => Effect.Effect<TestCandidateOutcome>;

/** Tests of node_modules by the file each name stands for, where the script is one of them alone. */
const byFile = (tokens: ReadonlyArray<string>): readonly [string, ...Array<string>] | undefined => {
  const [name, ...rest] = tokens;
  if (name === "vitest" && rest[0] === "run") {
    return ["node", "node_modules/vitest/vitest.mjs", ...rest];
  }
  if (name === "vp" && rest[0] === "test" && rest[1] === "run") {
    return ["node", "node_modules/vite-plus/bin/vp", ...rest];
  }
  if (name === "bun" && rest[0] === "test") return [name, ...rest];
  return undefined;
};

/**
 * Extracts `node ...` test commands from `package.json`'s `scripts.test` only when every
 * `&&`-separated segment is a plain `node <args...>` command with zero shell metacharacters; or
 * its one `vitest run` or `vp test run`, by the file in node_modules it stands for, or `bun test`.
 */
export const extractPackageTestCandidates = (
  packageJsonText: string,
): ReadonlyArray<DoTestSpec> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(packageJsonText);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
  const scripts = (parsed as { readonly scripts?: unknown }).scripts;
  if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts)) return [];
  const raw = (scripts as { readonly test?: unknown }).test;
  if (typeof raw !== "string" || raw.trim().length === 0) return [];

  const parts = raw.split("&&");
  if (parts.length === 0 || parts.length > MAX_PKG_CANDIDATES) return [];

  const commands: Array<readonly [string, ...Array<string>]> = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.length === 0 || hasShellMeta(trimmed)) return [];
    const tokens = trimmed.split(/[ \t]+/);
    const own = parts.length === 1 ? byFile(tokens) : undefined;
    if (own !== undefined) return [{ id: "pkg_test", command: own }];
    if (tokens[0] !== "node" || tokens.length < 2) return [];
    commands.push(tokens as unknown as readonly [string, ...Array<string>]);
  }

  return commands.map((command, idx) => ({
    id: commands.length === 1 ? "pkg_test" : `pkg_test_${idx + 1}`,
    command,
  }));
};

const readPackageJsonFromTree = (
  treesDir: string,
  treeSha: string,
): Effect.Effect<string | undefined> =>
  Effect.callback((resume) => {
    const cmd = gitCommand({ gitDir: treesDir }, [
      "ls-tree",
      "-l",
      "-z",
      treeSha,
      "--",
      "package.json",
    ]);
    execFile(
      "git",
      [...cmd.args],
      { env: cmd.env, encoding: "utf8", timeout: 30_000 },
      (err, out) => {
        if (err !== null) return resume(Effect.succeed(undefined));
        const entry = out.split("\0").find((e) => e.length > 0);
        if (entry === undefined) return resume(Effect.succeed(undefined));
        const tab = entry.indexOf("\t");
        if (tab < 0 || entry.slice(tab + 1) !== "package.json")
          return resume(Effect.succeed(undefined));
        const [mode, type, sha, sizeStr] = entry.slice(0, tab).split(/ +/);
        const size = Number(sizeStr);
        if (
          (mode !== "100644" && mode !== "100755") ||
          type !== "blob" ||
          sha === undefined ||
          !Number.isSafeInteger(size) ||
          size < 0 ||
          size > MAX_PKG_JSON_BYTES
        ) {
          return resume(Effect.succeed(undefined));
        }
        const cat = gitCommand({ gitDir: treesDir }, ["cat-file", "blob", sha]);
        execFile(
          "git",
          [...cat.args],
          { env: cat.env, encoding: "utf8", timeout: 30_000, maxBuffer: MAX_PKG_JSON_BYTES + 1024 },
          (catErr, blob) => {
            resume(Effect.succeed(catErr === null ? blob : undefined));
          },
        );
      },
    );
  });

const mergeCandidates = (
  fromRequest: ReadonlyArray<DoTestSpec>,
  fromPackage: ReadonlyArray<DoTestSpec>,
): ReadonlyArray<DoTestSpec> => {
  const out: Array<DoTestSpec> = [...fromRequest];
  const seenIds = new Set(out.map((c) => c.id));
  const seenCmds = new Set(out.map((c) => JSON.stringify(c.command)));
  for (const pkg of fromPackage) {
    const key = JSON.stringify(pkg.command);
    if (seenCmds.has(key)) continue;
    let id = pkg.id;
    let suffix = 2;
    while (seenIds.has(id)) {
      id = `${pkg.id}_${suffix}`;
      suffix += 1;
    }
    seenIds.add(id);
    seenCmds.add(key);
    out.push({ ...pkg, id });
  }
  return out;
};

const formatFailureReason = (failure: string): string => {
  switch (failure) {
    case "timeout":
      return "時間切れになりました";
    case "sandbox_violation":
      return "隔離ルールに違反しました";
    case "tool_error":
      return "実行できませんでした（終了コード異常または依存不足の可能性）";
    default:
      return `実行に失敗しました（${failure}）`;
  }
};

const commandIdentity = (
  cmdPath: string,
  nodePath: string,
  nodeVersion: string,
  arch: string,
): string => {
  if (cmdPath === nodePath) {
    return `node ${nodeVersion} ${process.platform} ${arch}`;
  }
  try {
    const fd = openSync(cmdPath, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) return "not-a-file";
      if (st.size > MAX_CMD_HASH_BYTES) return `stat ${st.size}:${Math.trunc(st.mtimeMs)}`;
      return `sha256 ${createHash("sha256").update(readFileSync(fd)).digest("hex")}`;
    } finally {
      closeSync(fd);
    }
  } catch {
    return "missing";
  }
};

/**
 * Deterministic digest of the current `fcktory do` toolchain (Node version/path, configured
 * commands, PATH, mounts, platform, arch, and JUDGE_VERSION) without spawning a sandbox box.
 */
export const computeDoToolchainDigest = (options: {
  readonly platform: LiveConfig["platform"];
  readonly toolchain?: ResolvedDoSettings["toolchain"];
  readonly nodePath?: string;
  readonly nodeVersion?: string;
  readonly arch?: string;
}): string => {
  const nodePath = options.nodePath ?? realpathSync.native(process.execPath);
  const nodeVersion = options.nodeVersion ?? process.version;
  const arch = options.arch ?? process.arch;
  const effectiveToolchain = options.toolchain ?? {
    commands: { node: nodePath },
    path: [dirname(nodePath), "/usr/bin", "/bin"],
  };
  const commands: Record<string, { readonly path: string; readonly identity: string }> = {};
  for (const [name, cmdPath] of Object.entries(effectiveToolchain.commands)) {
    commands[name] = {
      path: cmdPath,
      identity: commandIdentity(cmdPath, nodePath, nodeVersion, arch),
    };
  }
  return toolchainDigestOf({
    driver: `${options.platform} ${arch}`,
    commands,
    path: effectiveToolchain.path,
    mounts: effectiveToolchain.mounts ?? [],
  });
};

const probeCandidatesWithToolRunner = (
  candidates: ReadonlyArray<DoTestSpec>,
  ctx: {
    readonly baseTreeSha: string;
    readonly toolchain: ResolvedDoSettings["toolchain"];
  },
  runner: ToolRunner["Service"],
): Effect.Effect<ReadonlyArray<TestCandidateResult>> =>
  Effect.gen(function* () {
    const results: Array<TestCandidateResult> = [];
    for (const candidate of candidates) {
      const probeSpec = {
        flow: step({
          kind: "tool",
          id: `probe_${candidate.id}`,
          checkId: candidate.id,
          command: candidate.command,
          label: `テスト候補の確認: ${candidate.id}`,
          station: "lab_fast",
          exitCodePortMap: { "0": "pass", "1": "fail" },
          covers: candidate.covers ?? [],
          timeoutMs: candidate.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
        }),
        cast: {},
        policy: { visibility: "private" as const },
        baseTreeSha: ctx.baseTreeSha,
        ...(ctx.toolchain === undefined ? {} : { toolchain: ctx.toolchain }),
      };
      const validated = yield* Effect.result(
        validateRunSpec(probeSpec, { file: "/do-probe-spec.json" }),
      );
      if (validated._tag === "Failure") {
        results.push({
          candidate,
          status: "unrunnable",
          reason: oneLine(validated.failure.userMessage ?? validated.failure.message),
        });
        continue;
      }
      const toolNode = Object.values(validated.success.graph.nodes).find((n) => n.kind === "tool");
      if (toolNode === undefined || toolNode.kind !== "tool") {
        results.push({
          candidate,
          status: "unrunnable",
          reason: "tool ステップを構成できません",
        });
        continue;
      }

      const runOnce = () =>
        Effect.result(
          runner.check({
            scope: [],
            // snapshotToolRunner only inspects node, treeSha, and scope; no run log exists yet.
            state: undefined as never,
            node: toolNode,
            treeSha: ctx.baseTreeSha,
            baseTreeSha: ctx.baseTreeSha,
          }),
        );

      let checked = yield* runOnce();
      // Retry once when the box stopped externally with no exit code (reported as "crash").
      if (
        checked._tag === "Success" &&
        checked.success._tag === "failed" &&
        checked.success.failure === "crash"
      ) {
        checked = yield* runOnce();
      }

      if (checked._tag === "Failure") {
        results.push({
          candidate,
          status: "unrunnable",
          reason: oneLine(checked.failure.reason),
        });
        continue;
      }
      const outcome = checked.success;
      if (outcome._tag === "exited") {
        if (outcome.port === "pass") {
          results.push({ candidate, status: "passed" });
        } else {
          results.push({
            candidate,
            status: "failed",
            reason: "テストが失敗しました（終了コード 1）",
          });
        }
      } else if (outcome.failure === "crash") {
        results.push({
          candidate,
          status: "unverified",
          reason: "箱が外から止められ終了コードが無かったため確かめられませんでした",
        });
      } else if (outcome.failure === "check_inconclusive") {
        results.push({
          candidate,
          status: "unverified",
          reason: "テストの通過件数を確認できなかったため確かめられませんでした",
        });
      } else {
        results.push({
          candidate,
          status: "unrunnable",
          reason: formatFailureReason(outcome.failure),
        });
      }
    }
    return results;
  });

/** What is tried before the work is tried in this: the boxes and dependencies of a run. */
interface BoxContext {
  readonly baseTreeSha: string;
  readonly toolchain: ResolvedDoSettings["toolchain"];
  readonly dependencies?: ResolvedDoSettings["dependencies"];
  readonly dirs: LiveConfig["dirs"];
  readonly platform: LiveConfig["platform"];
}

/** Has `use` try things out with what `open` makes for a run; `failed`: why there is none. */
const inBoxes = <T, A>(
  ctx: BoxContext,
  open: (
    options: RunnerOptions,
  ) => Effect.Effect<
    T,
    { readonly message: string },
    SandboxDriver | TreeStore | TreeDiff | Scope.Scope
  >,
  use: (tools: T) => Effect.Effect<A>,
  failed: (reason: string) => A,
): Effect.Effect<A> =>
  Effect.scoped(
    Effect.gen(function* () {
      const controllerId = `do-probe-${randomBytes(4).toString("hex")}`;
      const driver =
        ctx.platform === "linux"
          ? linuxBwrapDriver({ controllerId, leaseless: true })
          : macSeatbeltDriver({ controllerId, leaseless: true });
      const trees = treeStoreLayer({
        gitDir: ctx.dirs.trees,
        scratch: ctx.dirs.scratch,
        groupWritable: ctx.platform === "linux",
      });
      const opened = Effect.gen(function* () {
        const boxes = yield* Layer.build(Layer.merge(driver, trees));
        const { node } = Context.get(boxes, SandboxDriver).boxTools;
        return yield* open(runnerOptions({ ...ctx, node, lockfile: null })).pipe(
          Effect.provide(boxes),
        );
      });
      const built = yield* Effect.result(opened);
      if (built._tag === "Failure") return failed(oneLine(messageOf(built.failure)));
      return yield* use(built.success);
    }),
  );

/** The same on the runner a run would have. */
const inToolBox = <A>(
  ctx: BoxContext,
  use: (runner: ToolRunner["Service"]) => Effect.Effect<A>,
  failed: (reason: string) => A,
): Effect.Effect<A> =>
  inBoxes(
    ctx,
    (options) =>
      Effect.map(Layer.build(snapshotToolRunnerLayer(options)), (built) =>
        Context.get(built, ToolRunner),
      ),
    use,
    failed,
  );

const currentFileHash = (file: string): string | undefined => {
  if (!existsSync(file)) return undefined;
  const fd = openSync(
    file,
    constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${file} is not a regular file`);
    return createHash("sha256").update(readFileSync(fd)).digest("hex");
  } finally {
    closeSync(fd);
  }
};

const verifyUnchanged = (file: string, snapshot: RepoSettingsSnapshot): void => {
  const nowHash = currentFileHash(file);
  if (!snapshot.exists) {
    if (nowHash !== undefined) {
      throw new Error("リポ設定ファイルが読み込み後に新しく作成されたため、上書きを中止しました");
    }
    return;
  }
  if (nowHash !== snapshot.sha256) {
    throw new Error("リポ設定ファイルが読み込み後に変更されたため、上書きを中止しました");
  }
};

/**
 * Atomically saves what a plan found into the repo settings JSON (0600, rename), keeping all other
 * keys intact and refusing if the file changed since `snapshot` was read. Gives back what the file
 * is by then, for the next of the same plan.
 */
export const saveRepoFindings = (
  repoSettingsPath: string,
  found: Pick<RepoSettings, "tests" | "testsToolchainDigest" | "checks" | "fixes" | "bun">,
  snapshot: RepoSettingsSnapshot,
): Effect.Effect<RepoSettingsSnapshot, CliError.UserError> =>
  Effect.gen(function* () {
    const merged: Record<string, unknown> = {
      ...(snapshot.exists ? snapshot.raw : {}),
      ...found,
    };
    const text = `${JSON.stringify(merged, null, 2)}\n`;
    yield* decodeSettingsLayer("repo", merged, repoSettingsPath);
    yield* Effect.try({
      try: () => {
        verifyUnchanged(repoSettingsPath, snapshot);
        const dir = dirname(repoSettingsPath);
        const missing: Array<string> = [];
        for (let at = dir; !existsSync(at); at = dirname(at)) missing.unshift(at);
        for (const made of missing) {
          mkdirSync(made);
          chmodSync(made, 0o700);
        }
        const dirStat = lstatSync(dir);
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
          throw new Error(`${dir} is not a real directory`);
        }
        const tmp = join(
          dir,
          `.${basename(repoSettingsPath)}.${randomBytes(6).toString("hex")}.tmp`,
        );
        try {
          writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
          chmodSync(tmp, 0o600);
          verifyUnchanged(repoSettingsPath, snapshot);
          renameSync(tmp, repoSettingsPath);
        } catch (error) {
          rmSync(tmp, { force: true });
          throw error;
        }
      },
      catch: (error) =>
        refuse(
          `リポ設定 ${inline(repoSettingsPath)} への保存を中止しました: ${messageOf(error)}`,
          error,
        ),
    });
    const sha256 = createHash("sha256").update(text).digest("hex");
    return { exists: true, sha256, raw: merged };
  });

/** The same of the tests that passed; none is no reason to write. */
export const saveRepoTests = (
  repoSettingsPath: string,
  passedTests: ReadonlyArray<DoTestSpec>,
  snapshot: RepoSettingsSnapshot,
  toolchainDigest?: string,
): Effect.Effect<void, CliError.UserError> =>
  passedTests.length === 0
    ? Effect.void
    : Effect.asVoid(
        saveRepoFindings(
          repoSettingsPath,
          {
            tests: passedTests,
            ...(toolchainDigest === undefined ? {} : { testsToolchainDigest: toolchainDigest }),
          },
          snapshot,
        ),
      );

const NODE_MODULES_ERR_RE = /ERR_MODULE_NOT_FOUND|Cannot find module|Cannot find package/i;
const NODE_MODULES_HINT =
  "外から入れる部品（node_modules）が要る検査は、bun.lock をコミットした Bun のリポでだけ動かせます";
const NAME_HINT =
  "node_modules の中のものは名前だけでは動きません。`node node_modules/<パッケージ>/<実体>` の形で書いてください（bun.lock をコミットした Bun のリポでだけ動かせます）";
const BUN_HINT =
  "bun の検査は、bun.lock をコミットした Bun のリポでだけ動かせます（依存が 1 つも無いリポでは使えません。Bun が bun.lock を作らないためです）";
/** Commands that come out of node_modules, as they are named without its path. */
const NODE_MODULES_TOOLS: ReadonlySet<string> = new Set([
  "biome",
  "eslint",
  "jest",
  "knip",
  "mocha",
  "oxfmt",
  "oxlint",
  "playwright",
  "prettier",
  "stylelint",
  "ts-node",
  "tsc",
  "tsx",
  "vite",
  "vitest",
]);
const MAX_TAIL_READ_CHARS = 32 * 1024;
const MAX_TAIL_LINES = 20;
const MAX_TAIL_LINE_CHARS = 400;

/** The last lines of an output, redacted, or `undefined` where it says nothing. */
const tailOf = (output: Buffer): string | undefined => {
  // Whole, before it is cut: a private key is known by its first line alone. Where that line was
  // cut off before, all down to the key's last one goes.
  const lines = redactStrings(output.toString("utf8").replace(/\r\n?/g, "\n"), [])
    .replace(/^[\s\S]*-----END (?:[A-Z]+ )*PRIVATE KEY-----/, "…")
    .slice(-MAX_TAIL_READ_CHARS)
    .split("\n")
    .map((line) => {
      const safe = unhidden(line);
      return safe.length > MAX_TAIL_LINE_CHARS ? `${safe.slice(0, MAX_TAIL_LINE_CHARS)}…` : safe;
    })
    .filter((line) => line.trim().length > 0);
  return lines.length === 0 ? undefined : lines.slice(-MAX_TAIL_LINES).join("\n");
};

/** Safely reads and redacts the tail of a check report `file://` URI, or returns `undefined`. */
export const readReportTail = (uri: string | undefined): string | undefined => {
  if (uri === undefined || !uri.startsWith("file://")) return undefined;
  let filePath: string;
  try {
    filePath = fileURLToPath(uri);
  } catch {
    return undefined;
  }
  try {
    const fd = openSync(
      filePath,
      constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size === 0) return undefined;
      return tailOf(readFileSync(fd));
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
};

const looksLikeMissingNodeModules = (
  run: ReadonlyArray<string>,
  outputTail: string | undefined,
): boolean =>
  needsModules(run) || (outputTail !== undefined && NODE_MODULES_ERR_RE.test(outputTail));

/** What to write in place of a command that is only a name, or a link of `.bin`. */
const writtenByPath = (
  [name, ...args]: ReadonlyArray<string>,
  pathOf: (program: string) => string | undefined,
): string | undefined => {
  const program = /(?:^|\/)node_modules\/\.bin\/([^/]+)$/.exec(name!)?.[1] ?? name!;
  const path = pathOf(program);
  if (path !== undefined) {
    return `node_modules の中のものは名前だけでは動きません。こう書けば動かせます: ${shownJson(["node", path, ...args])}`;
  }
  return NODE_MODULES_TOOLS.has(program) || needsModules([name!]) ? NAME_HINT : undefined;
};

/**
 * Why a check of the workflow could not even be started: the toolchain has no command of its name.
 * The ToolRunner's answer to one is a defect, which ends the whole run and the checks after it.
 * `installsByBun`: a check, though no fix, may name the bun that installs the packages.
 * `pathOf`: where a program of that name is in what the repository installs, where that is known.
 */
export const commandNameProblem = (
  recipe: Recipe,
  settings: Pick<ResolvedDoSettings, "tests" | "toolchain" | "fixes" | "afterInstall">,
  installsByBun: boolean,
  pathOf: (program: string) => string | undefined = () => undefined,
): string | undefined => {
  const commands = Object.keys(settings.toolchain?.commands ?? { node: "node" });
  const hasBun = installsByBun && !commands.includes("bun");
  const after = (settings.afterInstall ?? []).map((run) => ({ label: "部品を入れた後", run }));
  const lines = [...after, ...checksOf(recipe, settings)].flatMap(({ label, run, ...more }) => {
    const isFix = "isFix" in more;
    if (commands.includes(run[0]) || (hasBun && !isFix && run[0] === "bun")) return [];
    const hint = run[0] !== "bun" ? writtenByPath(run, pathOf) : isFix ? undefined : BUN_HINT;
    return [
      `- ${oneLine(label)}: ${inline(run[0])} というコマンドは使えません${hint === undefined ? "" : `。${hint}`}`,
    ];
  });
  if (lines.length === 0) return undefined;
  return [
    "箱で使えないコマンド名の検査があるため、計画を作れません:",
    ...lines,
    `使える名前: ${commands.map(inline).join(", ")}${hasBun ? "（検査では bun も）" : ""}`,
  ].join("\n");
};

interface CommandProbeResult {
  readonly command: CommandStep;
  readonly status: "passed" | "failed" | "unrunnable";
  readonly reason?: string;
  /** Of one that ran and could not be judged. */
  readonly failure?: string;
  readonly outputTail?: string;
}

const probeCommandsWithToolRunner = (
  commands: ReadonlyArray<CommandStep>,
  ctx: Pick<BoxContext, "baseTreeSha" | "toolchain" | "dependencies">,
  runner: ToolRunner["Service"],
): Effect.Effect<ReadonlyArray<CommandProbeResult>> =>
  Effect.gen(function* () {
    const lacksModules = (run: ReadonlyArray<string>, said: string | undefined) =>
      ctx.dependencies === undefined && looksLikeMissingNodeModules(run, said);
    const results: Array<CommandProbeResult> = [];
    for (const cmd of commands) {
      const exitCodePortMap: Record<string, string> = { "0": "pass" };
      for (const code of cmd.failCodes ?? [1]) exitCodePortMap[String(code)] = "fail";
      const probeSpec = {
        flow: step({
          kind: "tool",
          id: `probe_cmd_${cmd.id}`,
          checkId: `cmd_${cmd.id}`,
          command: cmd.run,
          label: cmd.label,
          station: "lab_fast",
          exitCodePortMap,
          covers: [],
          timeoutMs: Math.round((cmd.minutes ?? 5) * 60_000),
        }),
        cast: {},
        policy: { visibility: "private" as const },
        baseTreeSha: ctx.baseTreeSha,
        ...(ctx.toolchain === undefined ? {} : { toolchain: ctx.toolchain }),
      };
      const validated = yield* Effect.result(
        validateRunSpec(probeSpec, { file: "/do-cmd-probe-spec.json" }),
      );
      if (validated._tag === "Failure") {
        const baseReason = oneLine(validated.failure.userMessage ?? validated.failure.message);
        const hint = lacksModules(cmd.run, baseReason) ? `。${NODE_MODULES_HINT}` : "";
        results.push({ command: cmd, status: "unrunnable", reason: `${baseReason}${hint}` });
        continue;
      }
      const toolNode = Object.values(validated.success.graph.nodes).find((n) => n.kind === "tool");
      if (toolNode === undefined || toolNode.kind !== "tool") {
        results.push({
          command: cmd,
          status: "unrunnable",
          reason: "コマンド手順を構成できません",
        });
        continue;
      }

      // Never tried again: a command that crashes now and then would stop the work later.
      const checked = yield* Effect.result(
        runner.check({
          scope: [],
          state: undefined as never,
          node: toolNode,
          treeSha: ctx.baseTreeSha,
          baseTreeSha: ctx.baseTreeSha,
        }),
      );

      if (checked._tag === "Failure") {
        const rawReason = oneLine(checked.failure.reason);
        const isNotAllowed = /the toolchain has no command/.test(rawReason);
        let reason = isNotAllowed
          ? `箱で許されているコマンド名ではありません（${inline(cmd.run[0])}）`
          : `コマンドを起動できませんでした（${rawReason}）`;
        if (lacksModules(cmd.run, rawReason)) {
          reason = `${reason}。${NODE_MODULES_HINT}`;
        }
        results.push({ command: cmd, status: "unrunnable", reason });
        continue;
      }

      const outcome = checked.success;
      const outputTail = readReportTail(outcome.report?.uri);
      if (outcome._tag === "exited") {
        if (outcome.port === "pass") {
          results.push({ command: cmd, status: "passed" });
        } else if (neverStarted(outcome)) {
          results.push({
            command: cmd,
            status: "unrunnable",
            reason: "依存を入れられないため、動かせませんでした",
            ...(outputTail === undefined ? {} : { outputTail }),
          });
        } else {
          results.push({
            command: cmd,
            status: "failed",
            ...(outputTail === undefined ? {} : { outputTail }),
          });
        }
        continue;
      }

      let reason: string;
      switch (outcome.failure) {
        case "timeout":
          reason = `時間切れになりました（上限 ${cmd.minutes ?? 5} 分）`;
          break;
        case "check_unmapped_exit":
          reason = `終了コードが 0 にも failCodes（${(cmd.failCodes ?? [1]).join(", ")}）にも含まれていません`;
          break;
        case "sandbox_violation":
          reason = "隔離ルールに違反しました";
          break;
        case "check_inconclusive":
          reason = "検査の結果を確認できませんでした（結果なし）";
          break;
        case "crash":
          reason = "コマンドが異常終了しました";
          break;
        default:
          reason = formatFailureReason(outcome.failure);
      }
      if (lacksModules(cmd.run, outputTail)) {
        reason = `${reason}。${NODE_MODULES_HINT}`;
      }
      results.push({
        command: cmd,
        status: "unrunnable",
        reason,
        failure: outcome.failure,
        ...(outputTail === undefined ? {} : { outputTail }),
      });
    }
    return results;
  });

/** Runs each workflow `command` step once on `baseTreeSha` in the standard Tool Box. */
export const probeWorkflowCommands = (
  options: BoxContext & {
    readonly commands: ReadonlyArray<CommandStep>;
    readonly toolRunner?: ToolRunner["Service"];
  },
): Effect.Effect<ReadonlyArray<CommandProbeResult>> => {
  const { commands, toolRunner } = options;
  if (commands.length === 0) return Effect.succeed([]);
  const probe = (runner: ToolRunner["Service"]) =>
    probeCommandsWithToolRunner(commands, options, runner);
  if (toolRunner !== undefined) return probe(toolRunner);
  return inToolBox(options, probe, (reason) =>
    commands.map((command) => ({ command, status: "unrunnable" as const, reason })),
  );
};

/** Optional service override for `do plan` command probing tests; defaults to real Tool Box. */
export class CommandProber extends Context.Service<
  CommandProber,
  { readonly probe: typeof probeWorkflowCommands }
>()("fcktory/do/CommandProber") {}

/** How long a plan waits for all its tests together, the packages they need aside. */
export const TESTS_BUDGET_MS = 5 * 60_000;
const DEFAULT_TEST_TIMEOUT_MS = 5 * 60_000;

interface TestProbeResult {
  readonly test: DoTestSpec;
  /**
   * `untried`: there was no time left to see it end. `uncounted`: it ended well, and no test
   * passed in it, as before the first is written.
   */
  readonly status: "passed" | "failed" | "unrunnable" | "untried" | "uncounted";
  readonly reason?: string;
  readonly outputTail?: string;
}

/** Runs the settings' `tests` on `baseTreeSha`, as a run would, for `budgetMs` at most. */
export const probeTests = (
  options: BoxContext & {
    readonly tests: ReadonlyArray<DoTestSpec>;
    readonly toolRunner?: ToolRunner["Service"];
    readonly budgetMs?: number;
  },
): Effect.Effect<ReadonlyArray<TestProbeResult>> => {
  const { tests, toolRunner, budgetMs = TESTS_BUDGET_MS } = options;
  const probe = (runner: ToolRunner["Service"]) =>
    Effect.gen(function* () {
      const end = performance.now() + budgetMs;
      const results: Array<TestProbeResult> = [];
      for (const test of tests) {
        const left = end - performance.now();
        // A box ends after a whole second at the soonest.
        if (left < 1_000) {
          results.push({ test, status: "untried" });
          continue;
        }
        const own = test.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
        // In whole seconds, as a box counts: a test is cut short only by a second or more.
        const ownSec = Math.ceil(own / 1000);
        const givenSec = Math.min(ownSec, Math.ceil(left / 1000));
        const { id, command: run } = test;
        const minutes = givenSec / 60;
        const asCommand: CommandStep = { step: "command", id, label: id, run, minutes };
        const [tried] = yield* probeCommandsWithToolRunner([asCommand], options, runner);
        const { command: _, status, failure, ...said } = tried!;
        if (failure === "timeout" && givenSec < ownSec) results.push({ test, status: "untried" });
        else if (failure === "timeout")
          results.push({
            ...said,
            test,
            status,
            reason: `時間切れになりました（上限 ${own / 1000} 秒）`,
          });
        else if (failure === "check_unmapped_exit")
          results.push({ ...said, test, status, reason: "終了コードが 0 でも 1 でもありません" });
        else
          results.push({
            ...said,
            test,
            status: failure === "check_inconclusive" ? "uncounted" : status,
          });
      }
      return results;
    });
  if (toolRunner !== undefined) return probe(toolRunner);
  return inToolBox(options, probe, (reason) =>
    tests.map((test) => ({ test, status: "unrunnable" as const, reason })),
  );
};

/** The same for the settings' `tests`. */
export class TestProber extends Context.Service<
  TestProber,
  { readonly probe: typeof probeTests }
>()("fcktory/do/TestProber") {}

export interface FixProbeResult {
  readonly fix: DoFix;
  readonly status: "passed" | "failed" | "unrunnable";
  readonly reason?: string;
  /** Of one that failed. */
  readonly exitCode?: number;
  readonly outputTail?: string;
}

/** Runs each of the settings' `fixes` once on `baseTreeSha`, as a run would, and keeps nothing. */
export const probeFixes = (
  options: BoxContext & { readonly fixes: ReadonlyArray<DoFix> },
): Effect.Effect<ReadonlyArray<FixProbeResult>> => {
  const { fixes, baseTreeSha } = options;
  const commands = fixes.map(({ id, label, run, minutes = 5 }) => ({
    id,
    label,
    command: run,
    timeoutMs: Math.round(minutes * 60_000),
  }));
  return inBoxes(
    options,
    openFixer,
    (fixer) =>
      Effect.map(fixer.tryOut(baseTreeSha, commands), (results) =>
        results.map(({ why, exitCode, output }, at): FixProbeResult => {
          const fix = fixes[at]!;
          if (exitCode === 0) return { fix, status: "passed" };
          const outputTail = tailOf(output);
          return {
            fix,
            ...(why === undefined
              ? { status: "failed", exitCode: exitCode! }
              : { status: "unrunnable", reason: why }),
            ...(outputTail === undefined ? {} : { outputTail }),
          };
        }),
      ),
    (reason) => fixes.map((fix) => ({ fix, status: "unrunnable" as const, reason })),
  );
};

/** The same for the settings' `fixes`. */
export class FixProber extends Context.Service<FixProber, { readonly probe: typeof probeFixes }>()(
  "fcktory/do/FixProber",
) {}

/**
 * Runs initial test discovery when `request.flow === "implement"` and repo settings have no
 * `tests` field. Saves passing tests to repo settings when at least one passes.
 */
export const discoverInitialTests = (options: {
  readonly loaded: LoadedDoSettings;
  readonly request: DoRequest;
  readonly baseTreeSha: string;
  readonly dirs: LiveConfig["dirs"];
  readonly platform: LiveConfig["platform"];
  readonly toolchainDigest?: string;
  /** What the repository's packages are installed with; nothing where it is not said. */
  readonly installs?: DoInstalls;
  readonly runCandidate?: CandidateRunner;
  readonly toolRunner?: ToolRunner["Service"];
}): Effect.Effect<TestDiscoveryResult, CliError.UserError> =>
  Effect.gen(function* () {
    const pkgText = yield* readPackageJsonFromTree(options.dirs.trees, options.baseTreeSha);
    const installs = options.installs ?? { kind: "none" };
    const { toolchain } = options.loaded.settings;
    const pkgCandidates = (
      pkgText === undefined ? [] : extractPackageTestCandidates(pkgText)
    ).filter(({ command }) => installs.kind !== "none" || !needsBun(command, toolchain));
    const candidates = mergeCandidates(options.request.testCandidates ?? [], pkgCandidates);

    if (candidates.length === 0) {
      return { candidates: [], results: [], passed: [], saved: false };
    }

    const ctx = {
      baseTreeSha: options.baseTreeSha,
      toolchain,
      dirs: options.dirs,
      platform: options.platform,
      ...(installs.kind === "bun" ? { dependencies: installs.dependencies } : {}),
    };
    // Told of with the reason, not tried: it could only fail.
    const lacking = (candidate: DoTestSpec) =>
      installs.kind === "unusable" && needsBun(candidate.command, toolchain);
    const runnable = candidates.filter((candidate) => !lacking(candidate));

    let ran: ReadonlyArray<TestCandidateResult>;
    if (options.runCandidate !== undefined) {
      const list: Array<TestCandidateResult> = [];
      for (const candidate of runnable) {
        const outcome = yield* options.runCandidate(candidate, ctx);
        list.push({ candidate, ...outcome });
      }
      ran = list;
    } else if (options.toolRunner !== undefined) {
      ran = yield* probeCandidatesWithToolRunner(runnable, ctx, options.toolRunner);
    } else if (runnable.length === 0) {
      ran = [];
    } else {
      ran = yield* inToolBox(
        ctx,
        (runner) => probeCandidatesWithToolRunner(runnable, ctx, runner),
        (reason) =>
          runnable.map((candidate) => ({ candidate, status: "unrunnable" as const, reason })),
      );
    }
    const results = [
      ...ran,
      ...(installs.kind === "unusable"
        ? candidates.filter(lacking).map((candidate) => ({
            candidate,
            status: "unrunnable" as const,
            reason: installs.why,
          }))
        : []),
    ];

    const passed = results.filter((r) => r.status === "passed").map((r) => r.candidate);
    if (passed.length > 0) {
      const toolchainDigest =
        options.toolchainDigest ??
        computeDoToolchainDigest({
          platform: options.platform,
          toolchain: options.loaded.settings.toolchain,
        });
      yield* saveRepoTests(
        options.loaded.files.repo.path,
        passed,
        options.loaded.repoSnapshot,
        toolchainDigest,
      );
    }
    return {
      candidates,
      results,
      passed,
      saved: passed.length > 0,
    };
  });
