/**
 * Deterministic Gate risk tier assessment (docs/design/m3-contract.md §2,
 * docs/technical-decisions.md §4).
 *
 * Pure safety-core function: classifies the full change set (baseTreeSha -> sourceTreeSha)
 * into tier0 / tier1 / tier2 using protectedPaths (read by protects), auth/DB/migration,
 * manifest/lockfile, CI/infra/security patterns, public API export diffs, source and test
 * deletions, non-UTF-8 paths, binary files, and size limits (files, lines, bytes).
 */

import { matchGlob, protects } from "../sandbox/claude/secret-scan.ts";
import type { GateRiskReport } from "../schema/types.ts";
import type { PublicExportChange } from "./exports.ts";

interface ChangedFileEntry {
  readonly status: "added" | "modified" | "deleted" | "renamed" | "type_changed";
  readonly path: string;
  readonly oldPath?: string | undefined;
  readonly matchPath?: string | undefined;
  readonly oldMatchPath?: string | undefined;
  readonly binary?: boolean | undefined;
  readonly nonUtf8Path?: boolean | undefined;
  readonly replacedWithNonFile?: boolean | undefined;
  readonly symlink?: boolean | undefined;
}

interface GateRiskInput {
  readonly changes: ReadonlyArray<ChangedFileEntry>;
  readonly protectedPaths: ReadonlyArray<string>;
  readonly apiChanges: ReadonlyArray<PublicExportChange>;
  readonly changedLines?: number | undefined;
  readonly changedBytes?: number | undefined;
  readonly uninspectedApiPaths?: ReadonlyArray<string> | undefined;
}

const TIER0_MAX_FILES = 10;
const TIER0_MAX_LINES = 300;
const TIER0_MAX_BYTES = 64 << 10;

/** What outside code comes in, and from where: manifests, lockfiles, registry settings. */
const MANIFEST_OR_LOCKFILE_GLOBS: ReadonlyArray<string> = [
  "**/package.json",
  "**/pnpm-lock.yaml",
  "**/pnpm-workspace.yaml",
  "**/package-lock.json",
  "**/npm-shrinkwrap.json",
  "**/yarn.lock",
  "**/bun.lock",
  "**/bun.lockb",
  "**/bunfig.toml",
  "**/.npmrc",
  "**/.yarnrc",
  "**/.yarnrc.yml",
  "**/.pnpmfile.cjs",
  "**/deno.json",
  "**/deno.jsonc",
  "**/deno.lock",
  "**/Cargo.toml",
  "**/Cargo.lock",
  "**/.cargo/config.toml",
  "**/go.mod",
  "**/go.sum",
  "**/go.work",
  "**/go.work.sum",
  "**/Gemfile",
  "**/Gemfile.lock",
  "**/gems.rb",
  "**/*.gemspec",
  "**/pyproject.toml",
  "**/poetry.lock",
  "**/uv.lock",
  "**/pdm.lock",
  "**/Pipfile",
  "**/Pipfile.lock",
  "**/*requirements*.txt",
  "**/requirements*.in",
  "**/setup.py",
  "**/setup.cfg",
  "**/environment.yml",
  "**/environment.yaml",
  "**/pixi.toml",
  "**/pixi.lock",
  "**/pom.xml",
  "**/maven-wrapper.properties",
  "**/build.gradle",
  "**/build.gradle.kts",
  "**/settings.gradle",
  "**/settings.gradle.kts",
  "**/gradle/*.versions.toml",
  "**/gradle-wrapper.properties",
  "**/gradle.lockfile",
  "**/build.sbt",
  "**/project/plugins.sbt",
  "**/composer.json",
  "**/composer.lock",
  "**/flake.nix",
  "**/flake.lock",
  "**/Package.swift",
  "**/Package.resolved",
  "**/Podfile",
  "**/Podfile.lock",
  "**/pubspec.yaml",
  "**/pubspec.lock",
  "**/mix.exs",
  "**/mix.lock",
  "**/rebar.config",
  "**/*.csproj",
  "**/*.fsproj",
  "**/*.vbproj",
  "**/Directory.Packages.props",
  "**/packages.config",
  "**/packages.lock.json",
  "**/nuget.config",
  "**/MODULE.bazel",
  "**/MODULE.bazel.lock",
  "**/WORKSPACE",
  "**/WORKSPACE.bazel",
  "**/vcpkg.json",
  "**/conanfile.py",
  "**/conanfile.txt",
  "**/.gitmodules",
];

/** What runs by itself (CI, hooks, containers, update bots), infrastructure, and secrets. */
const CI_INFRA_SECURITY_GLOBS: ReadonlyArray<string> = [
  ".github/workflows/**",
  ".github/actions/**",
  ".github/dependabot.yml",
  ".github/dependabot.yaml",
  ".forgejo/workflows/**",
  ".forgejo/actions/**",
  ".gitea/workflows/**",
  ".gitea/actions/**",
  "**/action.yml",
  "**/action.yaml",
  "**/.gitlab-ci.yml",
  "**/.gitlab-ci.yaml",
  ".gitlab/ci/**",
  ".circleci/**",
  "**/.travis.yml",
  "**/azure-pipelines*.yml",
  "**/azure-pipelines*.yaml",
  ".azuredevops/**",
  ".azure-pipelines/**",
  "**/bitbucket-pipelines.yml",
  "**/Jenkinsfile*",
  ".buildkite/**",
  "**/.drone.yml",
  "**/.woodpecker.yml",
  "**/.woodpecker.yaml",
  ".woodpecker/**",
  "**/cloudbuild*.yaml",
  "**/cloudbuild*.yml",
  "**/cloudbuild*.json",
  "**/buildspec*.yml",
  "**/buildspec*.yaml",
  "**/appveyor.yml",
  "**/.appveyor.yml",
  "**/.cirrus.yml",
  ".teamcity/**",
  "**/renovate.json",
  "**/renovate.json5",
  "**/.renovaterc",
  "**/.renovaterc.json",
  "**/.husky/**",
  "**/lefthook.*",
  "**/.lefthook.*",
  "**/.pre-commit-config.yaml",
  "infra/**",
  "terraform/**",
  "**/Dockerfile*",
  "**/*.Dockerfile",
  "**/Containerfile*",
  "**/docker-compose*.yml",
  "**/docker-compose*.yaml",
  "**/compose*.yml",
  "**/compose*.yaml",
  "**/.devcontainer/**",
  "**/.devcontainer.json",
  "**/*.tf",
  "**/*.tfvars",
  "**/*.pem",
  "**/*.key",
  "**/*.p12",
  "**/*.pfx",
  "**/*.crt",
  "**/.env",
  "**/.env.*",
  "**/CODEOWNERS",
];

/** Where in a `.claude` even a text may name commands that Claude runs as it reads it. */
const CLAUDE_RUNS_TEXT = ["agents", "commands", "hooks", "plugins", "skills"];

/**
 * Whether the Claude of whoever opens the repository next may run `path` by itself: all of a
 * `.claude` (settings name hooks, and these any file there) but its plain texts, as rules are,
 * and all of a plugin's `.claude-plugin`.
 */
export const isRunByClaude = (path: string): boolean => {
  const parts = path.toLowerCase().split("/");
  if (parts.at(-1) === ".mcp.json") return true;
  // Any `.claude` on the way, as one may stand in another.
  return parts.some((part, at) => {
    const next = parts[at + 1];
    if (next === undefined) return false;
    if (part === ".claude-plugin") return true;
    return part === ".claude" && (!MARKDOWN_RE.test(path) || CLAUDE_RUNS_TEXT.includes(next));
  });
};

const AUTH_OR_DB_GLOBS: ReadonlyArray<string> = [
  "**/auth/**",
  "**/*auth*",
  "**/security/**",
  "**/permissions/**",
  "**/session*",
  "**/sessions/**",
  "**/oauth*",
  "**/jwt*",
  "**/rbac*",
  "**/db/**",
  "**/database/**",
  "**/migrations/**",
  "**/*.sql",
  "**/prisma/**",
  "**/drizzle/**",
];

/**
 * Strictly documentation (explicit non-executable doc extensions, excluding MDX, agent/skill/
 * command instruction files, and any path under a dot-prefixed directory) or JS/TS test files.
 */
const TEST_FILE_RE = /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/i;
const DOC_EXTENSION_RE = /\.(?:md|txt|rst|adoc|svg|png|jpe?g|gif|webp|pdf)$/i;
const MARKDOWN_RE = /\.md$/i;
const DOT_SEGMENT_RE = /(?:^|\/)\./;
const AGENT_INSTRUCTION_MD_RE =
  /(?:^|\/)(?:(?:agents|claude|gemini|copilot)(?:[._-][^/]+)?\.md|(?:skill|prompt|instructions?)\.md|(?:skills|commands|prompts|rules)\/)/i;

const uniqueSorted = (values: Iterable<string>): ReadonlyArray<string> =>
  [...new Set(values)].sort((a, b) => (a < b ? -1 : 1));
const matchesAnyIgnoreCase = (path: string, globs: ReadonlyArray<string>): boolean =>
  globs.some((glob) => matchGlob(glob, path, { ignoreCase: true }));

/** Whether `path` is a JS/TS test file, by the name that test runners look for. */
const isTestPath = (path: string): boolean => !DOT_SEGMENT_RE.test(path) && TEST_FILE_RE.test(path);

/** A test's path without what comes before its ending: "src/pay.test.ts" is "src/.test.ts". */
const withoutStem = (path: string): string =>
  path.replace(/[^/]*(?=\.(?:test|spec)\.[^./]+$)/i, "");

/**
 * Whether a test renamed from `from` to `to` keeps what runners go by: its directory, and its
 * ending to the letter. Any other move may end it: what a repository's runner takes is not known.
 */
const isRunLike = (from: string, to: string): boolean =>
  isTestPath(to) && withoutStem(from) === withoutStem(to);

/** Whether `path` belongs strictly to safe non-executable documentation or JS/TS test files. */
export const isDocOrTestPath = (path: string): boolean => {
  if (DOT_SEGMENT_RE.test(path)) return false;
  if (TEST_FILE_RE.test(path)) return true;
  if (AGENT_INSTRUCTION_MD_RE.test(path)) return false;
  if (MARKDOWN_RE.test(path)) return true;
  return matchGlob("docs/**", path, { ignoreCase: true }) && DOC_EXTENSION_RE.test(path);
};

/** Deterministically classifies a Gate's full diff into tier0 / tier1 / tier2. */
export const assessGateRisk = (input: GateRiskInput): GateRiskReport => {
  const deletedPaths = uniqueSorted(
    input.changes.flatMap((entry) =>
      entry.status === "deleted" || entry.replacedWithNonFile === true
        ? [entry.path]
        : entry.status === "renamed" && entry.oldPath !== undefined
          ? [entry.oldPath]
          : [],
    ),
  );
  const changedPaths = uniqueSorted(
    input.changes.filter((entry) => entry.status !== "deleted").map((entry) => entry.path),
  );
  const touchedPairs = input.changes.flatMap((entry) => {
    const cur = { path: entry.path, match: entry.matchPath ?? entry.path };
    return entry.oldPath === undefined
      ? [cur]
      : [{ path: entry.oldPath, match: entry.oldMatchPath ?? entry.oldPath }, cur];
  });
  const allTouchedPaths = uniqueSorted(touchedPairs.map((pair) => pair.path));

  const protectedHits = uniqueSorted(
    touchedPairs
      .filter((pair) =>
        input.protectedPaths.some(
          (entry) =>
            protects(entry, pair.match, { ignoreCase: true }) ||
            protects(entry, pair.path, { ignoreCase: true }),
        ),
      )
      .map((pair) => pair.path),
  );
  const manifestHits = uniqueSorted(
    touchedPairs
      .filter((pair) => matchesAnyIgnoreCase(pair.match, MANIFEST_OR_LOCKFILE_GLOBS))
      .map((pair) => pair.path),
  );
  const infraHits = uniqueSorted(
    touchedPairs
      .filter((pair) => matchesAnyIgnoreCase(pair.match, CI_INFRA_SECURITY_GLOBS))
      .map((pair) => pair.path),
  );
  const claudeHits = uniqueSorted(
    touchedPairs.filter((pair) => isRunByClaude(pair.match)).map((pair) => pair.path),
  );
  const authOrDbHits = uniqueSorted(
    touchedPairs
      .filter((pair) => matchesAnyIgnoreCase(pair.match, AUTH_OR_DB_GLOBS))
      .map((pair) => pair.path),
  );
  const nonUtf8Paths = uniqueSorted(
    input.changes.filter((entry) => entry.nonUtf8Path === true).map((entry) => entry.path),
  );
  const symlinkPaths = uniqueSorted(
    input.changes
      .filter((entry) => entry.symlink === true || entry.replacedWithNonFile === true)
      .map((entry) => entry.path),
  );
  const deletedSourcePaths = deletedPaths.filter((path) => !isDocOrTestPath(path));
  const removedTestPaths = uniqueSorted(
    input.changes.flatMap((entry) => {
      if (entry.status === "deleted" || entry.replacedWithNonFile === true) return [entry.path];
      const { oldPath } = entry;
      return entry.status !== "renamed" || oldPath === undefined || isRunLike(oldPath, entry.path)
        ? []
        : [oldPath];
    }),
  ).filter(isTestPath);
  const publicApiChanges = uniqueSorted(
    input.apiChanges
      .filter((change) => !isDocOrTestPath(change.path))
      .map((change) => `${change.path}#${change.name}(${change.change})`),
  );
  const uninspectedApiPaths = uniqueSorted(
    (input.uninspectedApiPaths ?? []).filter((path) => !isDocOrTestPath(path)),
  );

  const tier2Reasons: Array<string> = [];
  if (protectedHits.length > 0) {
    tier2Reasons.push(`protected paths touched: ${protectedHits.join(", ")}`);
  }
  if (manifestHits.length > 0) {
    tier2Reasons.push(`dependency/manifest changed: ${manifestHits.join(", ")}`);
  }
  if (infraHits.length > 0) {
    tier2Reasons.push(`ci/infra/security config changed: ${infraHits.join(", ")}`);
  }
  if (claudeHits.length > 0) {
    tier2Reasons.push(`Claude runs this by itself: ${claudeHits.join(", ")}`);
  }
  if (authOrDbHits.length > 0) {
    tier2Reasons.push(`auth/db/migration path changed: ${authOrDbHits.join(", ")}`);
  }
  if (nonUtf8Paths.length > 0) {
    tier2Reasons.push(`non-UTF-8 paths detected: ${nonUtf8Paths.join(", ")}`);
  }
  if (symlinkPaths.length > 0) {
    tier2Reasons.push(`symlink changed: ${symlinkPaths.join(", ")}`);
  }
  if (publicApiChanges.length > 0) {
    tier2Reasons.push(`public API changed: ${publicApiChanges.join(", ")}`);
  }
  if (uninspectedApiPaths.length > 0) {
    tier2Reasons.push(`public API check skipped (uninspected): ${uninspectedApiPaths.join(", ")}`);
  }
  if (deletedSourcePaths.length > 0) {
    tier2Reasons.push(`source files deleted: ${deletedSourcePaths.join(", ")}`);
  }
  if (removedTestPaths.length > 0) {
    tier2Reasons.push(`test files removed or moved: ${removedTestPaths.join(", ")}`);
  }

  if (tier2Reasons.length > 0) {
    return {
      tier: "tier2",
      reasons: uniqueSorted(tier2Reasons),
      changedPaths,
      deletedPaths,
      protectedHits,
    };
  }
  if (input.changes.length === 0) {
    return {
      tier: "tier0",
      reasons: ["no file changes"],
      changedPaths,
      deletedPaths,
      protectedHits,
    };
  }

  const binaryPaths = uniqueSorted(
    input.changes.filter((entry) => entry.binary === true).map((entry) => entry.path),
  );
  const allDocsOrTests = allTouchedPaths.every(isDocOrTestPath);
  const withinFileLimit = input.changes.length <= TIER0_MAX_FILES;
  const knownLines =
    input.changedLines !== undefined &&
    Number.isFinite(input.changedLines) &&
    input.changedLines >= 0;
  const withinLineLimit = knownLines && input.changedLines! <= TIER0_MAX_LINES;
  const knownBytes =
    input.changedBytes !== undefined &&
    Number.isFinite(input.changedBytes) &&
    input.changedBytes >= 0;
  const withinByteLimit = knownBytes && input.changedBytes! <= TIER0_MAX_BYTES;

  if (
    allDocsOrTests &&
    binaryPaths.length === 0 &&
    withinFileLimit &&
    withinLineLimit &&
    withinByteLimit
  ) {
    return {
      tier: "tier0",
      reasons: ["small docs/tests-only change"],
      changedPaths,
      deletedPaths,
      protectedHits,
    };
  }

  const tier1Reasons: Array<string> = [];
  if (!allDocsOrTests) tier1Reasons.push("code changes outside docs/tests");
  if (binaryPaths.length > 0) tier1Reasons.push(`binary files changed: ${binaryPaths.join(", ")}`);
  if (allDocsOrTests && !withinFileLimit) {
    tier1Reasons.push(`docs/tests change exceeds ${TIER0_MAX_FILES} files`);
  }
  if (allDocsOrTests && binaryPaths.length === 0 && !knownLines) {
    tier1Reasons.push("docs/tests change has unknown line count");
  } else if (allDocsOrTests && knownLines && !withinLineLimit) {
    tier1Reasons.push(`docs/tests change exceeds ${TIER0_MAX_LINES} lines`);
  }
  if (allDocsOrTests && !knownBytes) {
    tier1Reasons.push("docs/tests change has unknown byte size");
  } else if (allDocsOrTests && knownBytes && !withinByteLimit) {
    tier1Reasons.push(`docs/tests change exceeds ${TIER0_MAX_BYTES} bytes`);
  }

  return {
    tier: "tier1",
    reasons: uniqueSorted(tier1Reasons),
    changedPaths,
    deletedPaths,
    protectedHits,
  };
};
