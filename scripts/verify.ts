import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { parseSync } from "oxc-parser";
import { scanCommentedOutCode } from "./hygiene/comment-hygiene.ts";
import {
  DIFF_GROUP_BYTES,
  changedShare,
  coldArgs,
  coldShards,
  brokenRuns,
  groupSources,
  judgeDiff,
  mergeAgentReports,
  mergeMutationReports,
  runGroups,
  slimMutationReport,
  unstableRuns,
  type DiffRun,
} from "./verify-groups.ts";
import { mutationRefusal } from "./mutation-place.ts";
import {
  USAGE,
  clearStaleMutationReport,
  mutatorCommand,
  coldSources,
  evaluateColdSummary,
  finalizeColdWorktree,
  formatColdReport,
  formatSpawnError,
  inCore,
  parseAgentReportFile,
  parseVerifyArgs,
  runErrorDetail,
  summarizeColdReport,
  tailRun,
  withCommandOutputFiles,
  type CommandOutputFiles,
  type MutationJsonReport,
  type Outcome,
  type Run,
} from "./verify-mutation.ts";
import { failedTests } from "./verify-tests.ts";
import { EXACT_VERSION, uiProblems, type UiLock, type UiPackage } from "./verify-ui.ts";

const ROOT = join(import.meta.dirname, "..");

/** The only production dependencies, pinned exactly. */
const PRODUCTION_DEPENDENCIES: Readonly<Record<string, string>> = {
  "@agentclientprotocol/sdk": "2.15.0",
  "@effect/platform-node": "4.2.1",
  "@effect/sql-sqlite-node": "4.2.1",
  "@typeonce/effect-machine": "0.48.0",
  effect: "4.2.1",
  yuku: "0.30.2",
};

/** Production dependencies pinned but not imported yet (fallow may ignore only these); all are wired since M1 Phase 2. */
const NOT_YET_WIRED = new Set<string>([]);

/** docs/technical-decisions.md「採用しないと決めた技術」 — packages that must never enter the dependency graph. */
const FORBIDDEN: ReadonlyArray<string | RegExp> = [
  "@effect/platform-bun",
  "@effect/sql-sqlite-bun",
  "@effect/workflow",
  "@effect/schema",
  "better-sqlite3",
  "jsonrepair",
  "cligent",
  "@sublang/cligent",
  "portless",
  "@tursodatabase/database",
  "@anthropic-ai/sandbox-runtime",
  "nono-ts",
  "inngest",
  "@langchain/langgraph",
  /^@temporalio\//,
  /^@restatedev\//,
  /^@mastra\//,
  /^@daytonaio\//,
];

/** fallow settings that are allowed at all; anything else (ignoreFiles, ignoreExports, …) weakens Gate 5. */
const FALLOW_KEYS = new Set([
  "$schema",
  "supportEntry",
  "ignoreDependencies",
  "bannedDependencies",
  "boundaries",
  "rules",
]);

/** Every fallow rule, each of which must stay at "error". */
const FALLOW_RULES = [
  "unused-files",
  "unused-exports",
  "unused-types",
  "unused-dependencies",
  "unused-dev-dependencies",
  "dev-dependency-in-production",
  "unlisted-dependencies",
  "unresolved-imports",
  "circular-dependencies",
  "policy-violation",
  "boundary-violation",
];

const MACHINE_PACKAGE = "@typeonce/effect-machine";

const ok = (detail: string): Outcome => ({ ok: true, detail });
const fail = (detail: string): Outcome => ({ ok: false, detail });

const withMutatorOutputFiles = <A>(
  args: ReadonlyArray<string>,
  use: (files: CommandOutputFiles) => A,
): A => {
  const mutator = mutatorCommand(ROOT, { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" });
  return withCommandOutputFiles(
    mutator.command,
    [...mutator.args, ...args],
    { cwd: ROOT, env: mutator.env },
    use,
  );
};

const runGit = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}): Run => {
  const result = spawnSync("git", [...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    status: result.status,
    signal: result.signal,
    error: formatSpawnError(result.error),
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
};

const tail = (run: Run, lines = 15): string => tailRun(run, lines);

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

const withTempDir = <A>(use: (dir: string) => A): A => {
  const dir = mkdtempSync(join(tmpdir(), "fcktory-verify-"));
  try {
    return use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const isForbidden = (name: string): boolean =>
  FORBIDDEN.some((rule) => (typeof rule === "string" ? rule === name : rule.test(name)));

const lockfilePackages = (): ReadonlyArray<string> => {
  const lock = readFileSync(join(ROOT, "pnpm-lock.yaml"), "utf8");
  const names = new Set<string>();
  for (const match of lock.matchAll(/^ {2}'?((?:@[^/\s']+\/)?[^@\s':]+)@/gm)) {
    names.add(match[1]!);
  }
  return [...names];
};

const checkDependencies = (): Outcome => {
  const pkg = readJson(join(ROOT, "package.json")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const problems: Array<string> = [];
  const dependencies = pkg.dependencies ?? {};
  const devDependencies = pkg.devDependencies ?? {};
  const expected = Object.entries(PRODUCTION_DEPENDENCIES);
  if (Object.keys(dependencies).length !== expected.length) {
    problems.push(`dependencies must list exactly ${expected.length} packages`);
  }
  for (const [name, version] of expected) {
    if (dependencies[name] !== version) problems.push(`${name} must be pinned to ${version}`);
  }
  for (const [name, version] of Object.entries({ ...dependencies, ...devDependencies })) {
    if (!EXACT_VERSION.test(version)) problems.push(`${name}@${version} is not an exact pin`);
  }
  const graph = [
    ...Object.keys(dependencies),
    ...Object.keys(devDependencies),
    ...lockfilePackages(),
  ];
  for (const name of new Set(graph)) {
    if (isForbidden(name)) problems.push(`forbidden package ${name} (docs/technical-decisions.md)`);
  }
  const vitePlus = readJson(join(ROOT, "node_modules/vite-plus/package.json")) as {
    dependencies: Record<string, string>;
  };
  const workspace = readFileSync(join(ROOT, "pnpm-workspace.yaml"), "utf8");
  const override = /^\s+vite:\s*"?([^"\n]+)"?\s*$/m.exec(workspace)?.[1];
  if (override !== vitePlus.dependencies.vite) {
    problems.push(`pnpm-workspace.yaml must override vite with ${vitePlus.dependencies.vite}`);
  }
  if (devDependencies.vitest !== vitePlus.dependencies.vitest) {
    problems.push(`vitest must match the vite-plus bundle (${vitePlus.dependencies.vitest})`);
  }
  if (graph.length === 0) problems.push("no dependency was inspected");
  problems.push(
    ...uiProblems({
      pkg: readJson(join(ROOT, "packages/ui/package.json")) as UiPackage,
      lock: readJson(join(ROOT, "packages/ui/package-lock.json")) as UiLock,
      root: {
        vite: override,
        vitest: devDependencies.vitest,
        "vite-plus": devDependencies["vite-plus"],
      },
      isForbidden,
    }),
  );
  return problems.length === 0
    ? ok(
        `${expected.length} production + ${Object.keys(devDependencies).length} dev pins exact, ${new Set(graph).size} packages free of forbidden names, packages/ui the same`,
      )
    : fail(problems.join("\n"));
};

const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git", ".mutator", "dist", "coverage"]);

const typeScriptFiles = (dir: string): ReadonlyArray<string> =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) {
      return SKIPPED_DIRECTORIES.has(entry.name) ? [] : typeScriptFiles(join(dir, entry.name));
    }
    return /\.(?:c|m)?tsx?$/.test(entry.name) ? [join(dir, entry.name)] : [];
  });

/** A loosely typed ESTree node from oxc-parser. */
interface Node {
  readonly type: string;
  readonly [key: string]: unknown;
}

const isNode = (value: unknown): value is Node =>
  typeof (value as { type?: unknown } | null)?.type === "string";

const childNodes = (node: Node): ReadonlyArray<Node> => Object.values(node).flat().filter(isNode);

const walk = (node: Node, visit: (node: Node) => void): void => {
  visit(node);
  for (const child of childNodes(node)) walk(child, visit);
};

const parseFile = (file: string): ReadonlyArray<Node> => {
  const name = relative(ROOT, file);
  const result = parseSync(name, readFileSync(file, "utf8"));
  if (result.errors.length > 0) throw new Error(`${name} does not parse`);
  return result.program.body as unknown as ReadonlyArray<Node>;
};

/** Statements that the type checker erases, leaving no runtime code behind. */
const isTypeOnly = (statement: Node): boolean =>
  statement.type === "TSTypeAliasDeclaration" ||
  statement.type === "TSInterfaceDeclaration" ||
  statement.declare === true ||
  statement.importKind === "type" ||
  statement.exportKind === "type";

const sourceFiles = (): ReadonlyArray<string> => typeScriptFiles(join(ROOT, "src")).toSorted();

/** Every `src/**` TypeScript file with runtime code, which the two cold Gate 6 must cover. */
const runtimeSources = (): ReadonlyArray<string> => {
  const sources = sourceFiles()
    .filter((file) => !parseFile(file).every(isTypeOnly))
    .map((file) => relative(ROOT, file));
  if (sources.length === 0) throw new Error("no runtime source under src/");
  return sources;
};

const checkCommentHygiene = (): Outcome => {
  const files = typeScriptFiles(ROOT);
  let comments = 0;
  const findings: Array<string> = [];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    const name = relative(ROOT, file);
    comments += parseSync(name, source).comments.length;
    for (const found of scanCommentedOutCode(source, name)) {
      findings.push(`${name}:${found.line} ${JSON.stringify(found.text.trim())}`);
    }
  }
  if (files.length === 0 || comments === 0) {
    return fail(`nothing scanned (${files.length} files, ${comments} comments)`);
  }
  return findings.length === 0
    ? ok(`${files.length} files, ${comments} comments, 0 commented-out code blocks`)
    : fail(findings.join("\n"));
};

const checkStatic = (): Outcome => {
  const run = pnpmRun("check");
  const output = `${run.stdout}\n${run.stderr}`;
  const checked = Number(
    /no warnings, lint errors, or type errors in (\d+) files/.exec(output)?.[1],
  );
  if (run.status !== 0) return fail(tail(run));
  return checked > 0
    ? ok(`format + type-aware lint + tsrs type check clean in ${checked} files`)
    : fail(`no file was type-checked\n${tail(run)}`);
};

const checkTests = (): Outcome =>
  withTempDir((dir) => {
    const report = join(dir, "vitest.json");
    const run = pnpmRun("test", "--maxWorkers=4", "--reporter=json", `--outputFile=${report}`);
    if (!existsSync(report)) return fail(`no test report\n${tail(run)}`);
    const result = readJson(report) as Parameters<typeof failedTests>[0] & {
      success: boolean;
      numTotalTests: number;
      numFailedTests: number;
      numTotalTestSuites: number;
    };
    if (run.status !== 0 || !result.success || result.numFailedTests > 0) {
      return fail(
        [
          `${result.numFailedTests} failed of ${result.numTotalTests}`,
          failedTests(result, ROOT),
          tail(run),
        ]
          .filter((part) => part !== "")
          .join("\n"),
      );
    }
    return result.numTotalTests > 0
      ? ok(`${result.numTotalTests} tests passed`)
      : fail("no test ran");
  });

/** The value of a JSON-like expression; anything computed is rejected. */
const literalValue = (node: Node): unknown => {
  switch (node.type) {
    case "ParenthesizedExpression":
      return literalValue(node.expression as Node);
    case "ObjectExpression":
      return Object.fromEntries(
        (node.properties as ReadonlyArray<Node>).map((property) => {
          const key = property.key as Node | undefined;
          if (property.type !== "Property" || property.computed === true || key === undefined) {
            throw new Error(`.fallowrc.jsonc: unsupported ${property.type}`);
          }
          return [String(key.name ?? key.value), literalValue(property.value as Node)];
        }),
      );
    case "ArrayExpression":
      return (node.elements as ReadonlyArray<Node>).map(literalValue);
    case "Literal":
      return node.value;
    default:
      throw new Error(`.fallowrc.jsonc: unsupported ${node.type}`);
  }
};

const readFallowConfig = (): Record<string, unknown> => {
  const source = readFileSync(join(ROOT, ".fallowrc.jsonc"), "utf8");
  const result = parseSync("fallowrc.ts", `(${source}\n)`);
  const [statement, ...rest] = result.program.body as unknown as ReadonlyArray<Node>;
  if (result.errors.length > 0 || statement?.type !== "ExpressionStatement" || rest.length > 0) {
    throw new Error(".fallowrc.jsonc is not a single JSONC object");
  }
  const config = literalValue(statement.expression as Node);
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new Error(".fallowrc.jsonc is not an object");
  }
  return config as Record<string, unknown>;
};

const fallowConfigProblems = (config: Record<string, unknown>): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  const extra = Object.keys(config).filter((key) => !FALLOW_KEYS.has(key));
  if (extra.length > 0) problems.push(`forbidden fallow settings: ${extra.join(", ")}`);
  const ignored = config.ignoreDependencies ?? [];
  if (!Array.isArray(ignored) || ignored.some((name) => !NOT_YET_WIRED.has(name))) {
    problems.push(
      `ignoreDependencies may only list unwired production packages: ${JSON.stringify(ignored)}`,
    );
  }
  if (JSON.stringify(config.supportEntry) !== JSON.stringify(["scripts/verify.ts"])) {
    problems.push(`supportEntry must be exactly ["scripts/verify.ts"]`);
  }
  const rules = (config.rules ?? {}) as Record<string, unknown>;
  const ruleNames = Object.keys(rules).toSorted();
  if (JSON.stringify(ruleNames) !== JSON.stringify(FALLOW_RULES.toSorted())) {
    problems.push(`rules must list exactly ${FALLOW_RULES.join(", ")}`);
  }
  const weakened = ruleNames.filter((name) => rules[name] !== "error");
  if (weakened.length > 0) problems.push(`rules weakened from "error": ${weakened.join(", ")}`);
  // The layers (AGENTS.md「ディレクトリ」): without zones, or with files left out, nothing is checked.
  const boundaries = (config.boundaries ?? {}) as {
    zones?: ReadonlyArray<unknown>;
    rules?: ReadonlyArray<unknown>;
    coverage?: { requireAllFiles?: unknown };
  };
  if (!Array.isArray(boundaries.zones) || boundaries.zones.length === 0) {
    problems.push("boundaries must name the layers as zones");
  } else if (
    !Array.isArray(boundaries.rules) ||
    boundaries.rules.length !== boundaries.zones.length
  ) {
    problems.push("boundaries must have one rule for each zone");
  }
  if (boundaries.coverage?.requireAllFiles !== true) {
    problems.push("boundaries.coverage.requireAllFiles must be true");
  }
  return problems;
};

const checkDeadCode = (): Outcome => {
  const config = readFallowConfig();
  const problems = fallowConfigProblems(config);
  if (problems.length > 0) return fail(problems.join("\n"));
  const ignored = config.ignoreDependencies as ReadonlyArray<string>;
  const run = pnpmRun("deadcode", "--format", "json");
  const report = JSON.parse(run.stdout) as {
    total_issues: number;
    entry_points?: { total?: number } | ReadonlyArray<unknown>;
    summary: Record<string, number>;
  };
  const issues = Object.entries(report.summary).filter(([, count]) => count > 0);
  if (run.status !== 0 || report.total_issues !== 0 || issues.length > 0) {
    return fail(issues.map(([kind, count]) => `${kind}: ${count}`).join("\n") || tail(run));
  }
  return ok(
    `0 issues (unused files/exports/types/dependencies, cycles, layers); ${FALLOW_RULES.length} rules at "error"; ignored unwired: ${ignored.length}`,
  );
};

const pnpmRun = (script: string, ...args: ReadonlyArray<string>): Run => {
  const result = spawnSync("pnpm", ["run", "--silent", script, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
  });
  return {
    status: result.status,
    signal: result.signal,
    error: formatSpawnError(result.error),
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
};

/** Every changed path since `base`: committed, staged, unstaged and untracked. */
const changedPaths = (base: string): ReadonlySet<string> => {
  const diff = runGit(["diff", "--name-only", base]);
  const untracked = runGit(["ls-files", "--others", "--exclude-standard"]);
  if (diff.status !== 0 || untracked.status !== 0) {
    throw new Error(`git status lookup failed\n${tail(diff)}\n${tail(untracked)}`);
  }
  return new Set(
    `${diff.stdout}\n${untracked.stdout}`
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
  );
};

const changedRuntimeSources = (base: string): ReadonlyArray<string> => {
  const changed = changedPaths(base);
  return runtimeSources().filter((source) => changed.has(source));
};

/** `sources` in the groups mutator is to run them in (verify-groups.ts). */
const inGroups = (sources: ReadonlyArray<string>, limit: number, share = 1) => {
  const globs = coreGlobs();
  // For trying the groups on a small change.
  const set = Number(process.env.VERIFY_MUTATION_GROUP_BYTES);
  return groupSources(
    sources.map((path) => ({
      path,
      bytes: statSync(join(ROOT, path)).size,
      isCore: inCore(path, globs),
    })),
    set > 0 ? set : limit,
    share,
  );
};

const readMutationJsonReport = (path: string): MutationJsonReport | undefined => {
  if (!existsSync(path)) return undefined;
  let parsed: unknown;
  try {
    parsed = readJson(path);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const files = (parsed as { files?: unknown }).files;
  if (typeof files !== "object" || files === null || Array.isArray(files)) return undefined;
  for (const entry of Object.values(files as Record<string, unknown>)) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      Array.isArray(entry) ||
      !Array.isArray((entry as { mutants?: unknown }).mutants)
    ) {
      return undefined;
    }
  }
  return parsed as MutationJsonReport;
};

/** The full report of one shard of the safety core's mutants. */
const runMutationFull = (shard: string): { run: Run; report: MutationJsonReport } | Outcome => {
  const reportPath = join(ROOT, ".mutator/report/mutation.json");
  clearStaleMutationReport(reportPath);
  const run = withMutatorOutputFiles(coldArgs(coreGlobs(), shard, dirname(reportPath)), (files) =>
    files.readTail(),
  );
  const execError = runErrorDetail(run, "mutator");
  const report = readMutationJsonReport(reportPath);
  if (report === undefined) {
    const why =
      execError ??
      (run.status === 0
        ? `no valid mutation report at ${relative(ROOT, reportPath)}`
        : `mutator exited ${run.status}`);
    return fail(`${why}\n${tail(run)}`);
  }
  return { run, report: slimMutationReport(report) };
};

/**
 * Every mutant of the safety core (`mutation-core.json`), without the shared snapshot cache. Where
 * this tree still has the record of an earlier run (scripts/rented puts it there), mutator runs again
 * only what the changes since then can reach. Writes `.mutator/cold-<YYYY-MM-DD>.txt` (one share
 * says so in its name), and fails on undetected mutants only with `--strict-core`.
 */
const checkMutationFull = (strictCore: boolean): Outcome => {
  const share = process.env.VERIFY_COLD_SHARE;
  const sources = coldSources(runtimeSources(), coreGlobs());
  const shards = coldShards(share).map((shard) => [shard] as const);
  const runs = runGroups(shards, ([shard]) => runMutationFull(shard!), console.log);
  const done = runs.flatMap((one) => ("value" in one ? [one.value] : []));
  const failed = brokenRuns(runs);
  if (done.length === 0) return fail(failed ?? "no shard was run");

  const report = mergeMutationReports(done.map((one) => one.report));
  const summary = summarizeColdReport(report, sources, coreGlobs());
  const coldFile = join(
    ROOT,
    ".mutator",
    `cold-${localDate()}${share === undefined ? "" : `-share-${share.replace("/", "-of-")}`}.txt`,
  );
  mkdirSync(join(ROOT, ".mutator"), { recursive: true });
  writeFileSync(
    coldFile,
    formatColdReport(summary, {
      timestamp: new Date().toISOString(),
      head: resolveCommit("HEAD"),
      strictCore,
    }),
  );
  const reportPath = relative(ROOT, coldFile);
  if (failed !== undefined) return fail(`${failed}\n(report of what finished: ${reportPath})`);
  // A small source may have no mutant in one share. The report names it, and `mutate.sh get` fails on
  // one that no share has.
  const judged = share === undefined ? summary : { ...summary, missing: [] };
  return evaluateColdSummary(judged, { strictCore, reportPath });
};

/** `--include` for each source, or nothing (mutator's own default: every source). */
type Include = ReadonlyArray<string> | "all";

const includeArgs = (include: Include): ReadonlyArray<string> =>
  include === "all" ? [] : include.flatMap((source) => ["--include", source]);

const runMutationDiff = (
  base: string,
  include: Include,
  more: ReadonlyArray<string>,
): DiffRun | Outcome =>
  withMutatorOutputFiles(
    [
      "--runner",
      "vitest",
      "--since",
      base,
      "--include-test-changes",
      "--scope",
      "scope",
      "--shared-cache",
      "-j",
      "4",
      ...includeArgs(include),
      ...more,
      "--reporter",
      "agent",
    ],
    (files) => {
      const run = files.readTail();
      const execError = runErrorDetail(run, "mutator");
      if (execError !== undefined) return fail(`${execError}\n${tail(run)}`);
      const parsed = parseAgentReportFile(files.stdoutPath);
      if (!parsed.ok) return fail(`${parsed.reason}\n${tail(run)}`);
      if (parsed.report.scope !== "diff") {
        return fail(`mutator ran scope "${parsed.report.scope}", not "diff"`);
      }
      return { run, report: parsed.report, rawJson: parsed.rawJson };
    },
  );

/**
 * A commit that differs from the working tree as `base` does, but for `hidden`, which are as they
 * are now. mutator takes a changed file that is not in its run for a helper of the tests, and so
 * every test that imports it for a changed one: a group would judge more than the one run of all
 * would. It has no parent, or mutator would go by the merge base instead.
 */
const baseWithout = (base: string, hidden: ReadonlyArray<string>): string => {
  const dir = mkdtempSync(join(tmpdir(), "fcktory-base-"));
  const git = (...args: ReadonlyArray<string>): string => {
    const run = runGit(args, { GIT_INDEX_FILE: join(dir, "index") });
    if (run.status !== 0) throw new Error(`git ${args[0]} failed\n${tail(run)}`);
    return run.stdout.trim();
  };
  try {
    git("read-tree", git("merge-base", base, "HEAD"));
    if (hidden.length > 0) git("update-index", "--add", "--", ...hidden);
    const who = ["-c", "user.name=verify", "-c", "user.email=verify@localhost"];
    return git(...who, "commit-tree", "-m", "verify: base of a group", git("write-tree"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/**
 * Mutates what changed since `base` in `sources`, in one run when it is small enough. `all`:
 * they are every source there is, and unchanged ones count where a changed test reaches them.
 */
const runDiffGroups = (
  base: string,
  sources: ReadonlyArray<string>,
  scope: "core" | "all",
  verdict: ReadonlyArray<string>,
) => {
  const changed = changedPaths(base);
  const groups = inGroups(
    sources,
    DIFF_GROUP_BYTES,
    scope === "core"
      ? 1
      : changedShare(
          new Map(
            typeScriptFiles(join(ROOT, "test")).map((file) => [
              relative(ROOT, file),
              readFileSync(file, "utf8"),
            ]),
          ),
          new Set([...changed].filter((path) => !path.startsWith("src/"))),
        ),
  );
  const one = (group: ReadonlyArray<string>): DiffRun | Outcome => {
    if (groups.length === 1) return runMutationDiff(base, scope === "all" ? "all" : group, verdict);
    // What the one run would have taken for a source, and this one would not.
    const mine = new Set(group);
    const candidates =
      scope === "all" ? sourceFiles().map((file) => relative(ROOT, file)) : sources;
    const hidden = candidates.filter((path) => changed.has(path) && !mine.has(path));
    // Given sources by name, mutator runs only the tests that import them; given none, all.
    const dryRun = scope === "all" ? ["--full-dry-run"] : [];
    return runMutationDiff(baseWithout(base, hidden), group, [...verdict, ...dryRun]);
  };
  return { one, first: runGroups(groups, one, console.log) };
};

/** AGENTS.md「安全の中核」: the globs in `mutation-core.json`, the only sources `diff` must mutate. */
const coreGlobs = (): ReadonlyArray<string> => {
  const { core } = readJson(join(ROOT, "mutation-core.json")) as { core?: unknown };
  if (
    !Array.isArray(core) ||
    core.length === 0 ||
    core.some((glob) => typeof glob !== "string" || glob.length === 0)
  ) {
    throw new Error(`mutation-core.json: "core" must be a non-empty array of glob strings`);
  }
  return core as ReadonlyArray<string>;
};

/**
 * Diff-only mutation testing against `base`, reusing snapshots through Git's
 * common directory. Where the only failures are RuntimeError, the runs that had one are
 * repeated once (a mutant that exhausts memory can crash the worker before a
 * test fails); the second run decides.
 */
const checkMutationDiff = (base: string, scope: "core" | "all"): Outcome => {
  const changed = changedRuntimeSources(base);
  let sources = runtimeSources();
  let subject = `${changed.length} changed runtime sources`;
  if (scope === "core") {
    const globs = coreGlobs();
    sources = changed.filter((source) => inCore(source, globs));
    if (sources.length === 0) {
      return ok(
        `skipped: none of ${changed.length} changed runtime sources is in the safety core (mutation-core.json); \`verify nightly\` records them`,
      );
    }
    subject = `${sources.length} changed core sources (${sources.join(", ")}; ${changed.length - sources.length} outside the core left to nightly)`;
  }
  const { first, one } = runDiffGroups(base, sources, scope, ["--fail-on-survived"]);
  const again = unstableRuns(first);
  const runs = first.map((run) =>
    again.has(run) ? runGroups([run.sources], one, console.log)[0]! : run,
  );
  return judgeDiff(runs, subject, again.size > 0 ? first : undefined);
};

/** Where the last `verify nightly` stopped; a local ref, shared by every worktree and never pushed. */
const NIGHTLY_REF = "refs/fcktory/nightly";

/** Counts in the order the nightly summary prints them; Timeout apart from Killed, as load inflates it. */
const NIGHTLY_COUNTS = ["Killed", "Timeout", "Survived", "NoCoverage", "RuntimeError"] as const;

const localDate = (): string => new Date().toLocaleDateString("sv-SE");

/**
 * Every runtime source changed since `base`, core or not, mutated for the record:
 * survivors are written to `.mutator/nightly-<date>.txt` and do not fail the run.
 * On success the nightly ref moves to HEAD, so the next run starts where this one ended.
 */
const checkMutationNightly = (base: string, summary: Array<string>): Outcome => {
  const head = resolveCommit("HEAD");
  const changed = changedRuntimeSources(base);
  const runs = changed.length === 0 ? [] : runDiffGroups(base, runtimeSources(), "all", []).first;
  const report = mergeAgentReports(runs);
  const failed = brokenRuns(runs);
  // A record of nothing would only stand where that of an earlier run of the day does.
  if (failed !== undefined && !runs.some((run) => "value" in run)) return fail(failed);
  const counts = NIGHTLY_COUNTS.map((status) => `${status} ${report.counts[status] ?? 0}`).join(
    ", ",
  );
  const file = join(ROOT, ".mutator", `nightly-${localDate()}.txt`);
  mkdirSync(join(ROOT, ".mutator"), { recursive: true });
  writeFileSync(
    file,
    [
      `verify nightly ${new Date().toISOString()}`,
      `base ${base}`,
      `head ${head}`,
      `changed runtime sources (${changed.length}): ${changed.join(", ") || "none"}`,
      counts,
      "",
      ...(runs.length === 0 ? ["no runtime source changed; mutator not run"] : []),
      ...runs.flatMap((run, i) => [
        ...(runs.length === 1
          ? []
          : [`## group ${i + 1}/${runs.length}: ${run.sources.join(", ")}`]),
        "value" in run ? run.value.rawJson : `FAILED: ${run.failure}`,
      ]),
    ].join("\n"),
  );
  if (failed !== undefined) {
    return fail(
      `${failed}\nof the groups that finished: ${counts}; recorded in ${relative(ROOT, file)}; ${NIGHTLY_REF} not moved`,
    );
  }
  const moved = runGit(["update-ref", NIGHTLY_REF, head]);
  if (moved.status !== 0) return fail(`could not move ${NIGHTLY_REF}\n${tail(moved)}`);
  const gaps = report.gaps.length;
  summary.push(
    `verify(nightly): ${changed.length} changed runtime sources since ${base.slice(0, 12)}; ${counts}; ${gaps} gaps recorded in ${relative(ROOT, file)}`,
  );
  return ok(
    `${counts}; ${gaps} gaps recorded in ${relative(ROOT, file)}; ${NIGHTLY_REF} -> ${head.slice(0, 12)}`,
  );
};

/** `--base`, else where the last nightly run stopped; the first run must name its base. */
const nightlyBase = (ref: string | undefined): string => {
  if (ref !== undefined) return resolveCommit(ref);
  const last = runGit(["rev-parse", "--verify", "--quiet", `${NIGHTLY_REF}^{commit}`]);
  if (last.status !== 0) {
    throw new Error(
      `verify(nightly): no earlier nightly run (${NIGHTLY_REF} is missing); name the first base with --base <ref>`,
    );
  }
  return last.stdout.trim();
};

interface MachineCount {
  readonly total: number;
  readonly exported: number;
}

type MachineRef = "namespace" | "machine" | "make";

/** The member each step of `ns.Machine.make` leads to. */
const MACHINE_MEMBERS: Readonly<Record<MachineRef, Readonly<Record<string, MachineRef>>>> = {
  namespace: { Machine: "machine" },
  machine: { make: "make" },
  make: {},
};

/** Expressions that evaluate to their inner `expression` unchanged. */
const TRANSPARENT_WRAPPERS: ReadonlySet<string> = new Set([
  "ChainExpression",
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
]);

/** A property name written as `.name`, `["name"]` or a string-keyed pattern entry. */
const staticName = (key: Node, computed: unknown): string | undefined => {
  if (!computed && key.type === "Identifier") return key.name as string;
  return typeof key.value === "string" ? key.value : undefined;
};

/**
 * Counts `Machine.make(...)` calls and those inside a top-level `export const`,
 * following import aliases, `["..."]` members, and local aliases or
 * destructurings (`const M = Machine`, `const { make } = Machine`).
 */
const countMachines = (statements: ReadonlyArray<Node>): MachineCount => {
  const bindings = new Map<string, MachineRef>();
  for (const statement of statements) {
    if (statement.type !== "ImportDeclaration") continue;
    if ((statement.source as Node).value !== MACHINE_PACKAGE) continue;
    for (const specifier of statement.specifiers as ReadonlyArray<Node>) {
      const local = (specifier.local as Node).name as string;
      if (specifier.type === "ImportNamespaceSpecifier") bindings.set(local, "namespace");
      if ((specifier.imported as Node | undefined)?.name === "Machine")
        bindings.set(local, "machine");
    }
  }
  const refOf = (node: Node): MachineRef | undefined => {
    if (TRANSPARENT_WRAPPERS.has(node.type)) return refOf(node.expression as Node);
    if (node.type === "Identifier") return bindings.get(node.name as string);
    if (node.type !== "MemberExpression") return undefined;
    const owner = refOf(node.object as Node);
    const name = staticName(node.property as Node, node.computed);
    return owner === undefined || name === undefined
      ? undefined
      : Object.hasOwn(MACHINE_MEMBERS[owner], name)
        ? MACHINE_MEMBERS[owner][name]
        : undefined;
  };
  const bind = (pattern: Node, ref: MachineRef): boolean => {
    if (pattern.type === "Identifier") {
      const name = pattern.name as string;
      if (bindings.has(name)) return false;
      bindings.set(name, ref);
      return true;
    }
    if (pattern.type === "AssignmentPattern") return bind(pattern.left as Node, ref);
    if (pattern.type !== "ObjectPattern") return false;
    let grew = false;
    for (const property of pattern.properties as ReadonlyArray<Node>) {
      if (property.type !== "Property") continue;
      const name = staticName(property.key as Node, property.computed);
      const member =
        name !== undefined && Object.hasOwn(MACHINE_MEMBERS[ref], name)
          ? MACHINE_MEMBERS[ref][name]
          : undefined;
      if (member !== undefined) grew = bind(property.value as Node, member) || grew;
    }
    return grew;
  };
  let grew = true;
  while (grew) {
    grew = false;
    for (const statement of statements) {
      walk(statement, (node) => {
        const init = node.init as Node | null | undefined;
        if (node.type !== "VariableDeclarator" || !init) return;
        const ref = refOf(init);
        if (ref !== undefined) grew = bind(node.id as Node, ref) || grew;
      });
    }
  }
  const count = (root: Node): number => {
    let found = 0;
    walk(root, (node) => {
      if (node.type === "CallExpression" && refOf(node.callee as Node) === "make") found += 1;
    });
    return found;
  };
  return statements.reduce(
    (sum, statement) => {
      const total = count(statement);
      const declaration = statement.declaration as Node | null | undefined;
      const exported =
        statement.type === "ExportNamedDeclaration" && declaration?.type === "VariableDeclaration";
      return { total: sum.total + total, exported: sum.exported + (exported ? total : 0) };
    },
    { total: 0, exported: 0 },
  );
};

const checkMachines = (): Outcome => {
  const run = pnpmRun("machines");
  const start = run.stdout.indexOf("{");
  if (start === -1) return fail(`no JSON output\n${tail(run)}`);
  const report = JSON.parse(run.stdout.slice(start)) as {
    ok: boolean;
    machines: ReadonlyArray<{
      key: string;
      ok: boolean;
      findings: ReadonlyArray<{ law?: string; severity?: string }>;
      stats: { states: number; transitions: { total: number; hit: number } };
    }>;
  };
  const broken = report.machines.filter((machine) => !machine.ok || machine.findings.length > 0);
  if (run.status !== 0 || !report.ok || broken.length > 0) {
    return fail(JSON.stringify(broken, null, 2) || tail(run));
  }
  if (report.machines.length === 0) return fail("no machine was checked");
  const counts = sourceFiles().map(
    (file) => [relative(ROOT, file), countMachines(parseFile(file))] as const,
  );
  const hidden = counts.filter(([, count]) => count.exported < count.total);
  if (hidden.length > 0) {
    return fail(
      `Machine.make outside a top-level export const (unchecked by effect-machine): ${hidden.map(([file]) => file).join(", ")}`,
    );
  }
  const made = counts.reduce((sum, [, count]) => sum + count.total, 0);
  if (made !== report.machines.length) {
    return fail(
      `${made} Machine.make calls in src/ but effect-machine checked ${report.machines.length}`,
    );
  }
  const unhit = report.machines.filter(
    (machine) => machine.stats.transitions.hit < machine.stats.transitions.total,
  );
  if (unhit.length > 0)
    return fail(`unexplored transitions in ${unhit.map((machine) => machine.key).join(", ")}`);
  return ok(
    report.machines
      .map(
        (machine) =>
          `${machine.key}: ${machine.stats.states} states, ${machine.stats.transitions.hit}/${machine.stats.transitions.total} transitions, 0 findings`,
      )
      .join("; "),
  );
};

/** Stops before any gate when this Node is not the one `.node-version` pins. */
const checkNodeVersion = (): void => {
  const pinned = readFileSync(join(ROOT, ".node-version"), "utf8").trim();
  if (process.version === `v${pinned}`) return;
  console.error(
    [
      `verify: Node ${process.version} is running, but .node-version pins ${pinned}.`,
      `Put the pinned Node first on PATH and run again:`,
      `  export PATH="$HOME/.vite-plus/js_runtime/node/${pinned}/bin:$PATH"`,
    ].join("\n"),
  );
  process.exit(1);
};

type Gate = readonly [string, () => Outcome];

/** Gates 1–5; with Gate 7 they make `fast`, which runs no mutation testing. */
const STATIC_GATES: ReadonlyArray<Gate> = [
  ["1. dependency pins & forbidden packages", checkDependencies],
  ["2. comment hygiene self-check", checkCommentHygiene],
  ["3. effect-tsgo vp check", checkStatic],
  ["4. vp test", checkTests],
  ["5. fallow dead-code", checkDeadCode],
];

const MACHINE_GATE: Gate = ["7. effect-machine check --json", checkMachines];

const withMutation = (mutation: Gate): ReadonlyArray<Gate> => [
  ...STATIC_GATES,
  mutation,
  MACHINE_GATE,
];

const diffGate = (base: string, label: string, scope: "core" | "all"): Gate => [
  `6. mutator --since ${label} --shared-cache (diff${scope === "core" ? ", safety core only" : ""})`,
  () => checkMutationDiff(base, scope),
];

/** Runs the gates in order and stops at the first failure; returns the exit code. */
const runGates = (mode: string, gates: ReadonlyArray<Gate>): number => {
  let ran = 0;
  for (const [name, gate] of gates) {
    ran += 1;
    const started = performance.now();
    let outcome: Outcome;
    try {
      outcome = gate();
    } catch (error) {
      outcome = fail(error instanceof Error ? (error.stack ?? error.message) : String(error));
    }
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    console.log(`${outcome.ok ? "PASS" : "FAIL"} ${name} (${seconds}s) — ${outcome.detail}`);
    if (!outcome.ok) {
      console.log(`verify(${mode}): failed fast at gate ${ran} of ${gates.length}`);
      return 1;
    }
  }
  console.log(`verify(${mode}): all ${gates.length} gates passed`);
  return 0;
};

const resolveCommit = (ref: string): string => {
  const run = runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (run.status !== 0) throw new Error(`verify: "${ref}" is not a commit\n${tail(run)}`);
  return run.stdout.trim();
};

/** The last commit shared with origin/main: the base of everything not pushed yet. */
const unpushedBase = (): string => {
  const run = runGit(["merge-base", "HEAD", "origin/main"]);
  if (run.status !== 0) throw new Error(`verify: no merge base with origin/main\n${tail(run)}`);
  return run.stdout.trim();
};

/**
 * Milestone baseline: HEAD is checked out into a throwaway detached worktree
 * with its own `node_modules` and `.mutator`, so nothing in this working tree
 * or its shared mutation cache is read or written; the worktree is removed
 * afterwards.
 */
const runCold = (strictCore: boolean): number => {
  const dir = mkdtempSync(join(tmpdir(), "fcktory-cold-"));
  const worktree = join(dir, "repo");
  const step = (command: string, args: ReadonlyArray<string>, cwd: string): void => {
    const result = spawnSync(command, [...args], { cwd, stdio: "inherit" });
    if (result.error !== undefined) {
      throw new Error(
        `verify(cold): ${command} ${args.join(" ")} failed: ${formatSpawnError(result.error)}`,
      );
    }
    if (result.status !== 0) {
      throw new Error(
        `verify(cold): ${command} ${args.join(" ")} failed (status=${result.status}, signal=${result.signal})`,
      );
    }
  };
  let worktreeCreated = false;
  let childStatus = 1;
  try {
    step("git", ["worktree", "add", "--detach", worktree, "HEAD"], ROOT);
    worktreeCreated = true;
    step("pnpm", ["install", "--frozen-lockfile", "--offline"], worktree);
    const child = spawnSync(
      process.execPath,
      ["scripts/verify.ts", "cold", "--in-worktree", ...(strictCore ? ["--strict-core"] : [])],
      {
        cwd: worktree,
        stdio: "inherit",
      },
    );
    if (child.error !== undefined) {
      console.error(`verify(cold): child process failed: ${formatSpawnError(child.error)}`);
      childStatus = 1;
    } else {
      childStatus = child.status ?? 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    childStatus = 1;
  }
  return finalizeColdWorktree({
    childStatus,
    worktreeMutatorDir: join(worktree, ".mutator"),
    rootMutatorDir: join(ROOT, ".mutator"),
    worktreePath: worktree,
    cleanup: () => {
      if (worktreeCreated) {
        runGit(["worktree", "remove", "--force", worktree]);
        runGit(["worktree", "prune"]);
      }
      rmSync(dir, { recursive: true, force: true });
    },
    log: (message) => console.log(message),
    errorLog: (message) => console.error(message),
  }).exitCode;
};

const main = (args: ReadonlyArray<string>): number => {
  checkNodeVersion();
  const command = parseVerifyArgs(args);
  if (command === undefined) {
    console.error(`verify: unknown arguments "${args.join(" ")}"\n${USAGE}`);
    return 1;
  }
  const refusal = command.kind === "fast" ? undefined : mutationRefusal(process.platform);
  if (refusal !== undefined) {
    console.error(`verify: ${refusal}`);
    return 1;
  }
  switch (command.kind) {
    case "default": {
      const base = unpushedBase();
      return runGates(
        "default",
        withMutation(diffGate(base, `merge-base ${base.slice(0, 12)}`, "all")),
      );
    }
    case "fast":
      return runGates("fast", [...STATIC_GATES, MACHINE_GATE]);
    case "diff": {
      const ref = command.base ?? "HEAD";
      return runGates("diff", withMutation(diffGate(resolveCommit(ref), ref, "core")));
    }
    case "nightly": {
      const base = nightlyBase(command.base);
      const summary: Array<string> = [];
      const code = runGates("nightly", [
        ...STATIC_GATES,
        MACHINE_GATE,
        [
          `6. mutator --since ${base.slice(0, 12)} --shared-cache (nightly, every changed source, recorded)`,
          () => checkMutationNightly(base, summary),
        ],
      ]);
      for (const line of summary) console.log(line);
      return code;
    }
    case "cold": {
      if (!command.inWorktree) return runCold(command.strictCore);
      const share = process.env.VERIFY_COLD_SHARE;
      const mutation: Gate = [
        `6. mutator --full-dry-run (safety core${share === undefined ? "" : `, share ${share}`}${command.strictCore ? ", strict-core" : ""})`,
        () => checkMutationFull(command.strictCore),
      ];
      // The other gates say the same in every copy: scripts/rented/share.sh runs them once, before.
      return runGates("cold", share === undefined ? withMutation(mutation) : [mutation]);
    }
  }
};

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
