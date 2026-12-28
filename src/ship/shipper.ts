import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Result } from "effect";
import { PartDefect, Shipper } from "../engine/services.ts";
import { isRefRunId } from "../engine/run-id.ts";
import { gitCommand, isTreeSha } from "../tree/git-args.ts";
import {
  buildShipStamp,
  MAX_NOTE_BYTES,
  verifyShipStamp,
  type ShipStamp,
  type ShipStampEnv,
} from "./attestation.ts";
import { stampCommit } from "./commit.ts";
import { findExistingPullRequest, isValidBaseBranch, upsertPullRequest } from "./github-api.ts";
import {
  getInstallationAccessToken,
  hasControlChar,
  isValidGitHubSegment,
  parsePositiveNumericId,
  redactShipped,
  validateGitHubApiUrl,
} from "./github-app.ts";

const NOTES_REF = "refs/notes/fcktory";
const DEFAULT_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 1_800_000;
const MAX_GIT_OUTPUT = 16 * 1024 * 1024;
const BASE_HISTORY = ["--first-parent", "--max-count=1000"] as const;
const MAX_NOTES_PUSH_ATTEMPTS = 8;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const REMOTE_HELPER_PREFIX = /^[A-Za-z0-9+.-]+::/;
const HEX_BYTE_CI = /^[0-9a-fA-F]{2}$/;
const HEX_EVEN_CI = /^[0-9a-fA-F]{2,}$/;
const DEFAULT_AUTHOR = {
  name: "fcktory-shipper",
  email: "fcktory-shipper@users.noreply.github.com",
  timestampSec: 0,
} as const;

interface GitHubShipperAuthor {
  readonly name: string;
  readonly email: string;
  readonly timestampSec?: number;
}

interface GitHubShipperConfig {
  readonly gitDir: string;
  readonly owner: string;
  readonly repo: string;
  readonly baseBranch: string;
  readonly remoteUrl: string;
  readonly apiBaseUrl?: string;
  readonly graphqlUrl?: string;
  readonly appId: number | string;
  readonly installationId: number | string;
  readonly privateKeyFile: string;
  readonly enqueue?: boolean;
  readonly allowLocalRemote?: boolean;
  readonly author?: GitHubShipperAuthor;
  readonly timeoutMs?: number;
}

type ParsedRemoteUrl =
  | { readonly ok: true; readonly url: string; readonly protocol: "https" | "http" | "file" }
  | { readonly ok: false; readonly reason: string };

const isGitCrudChar = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return code <= 0x20 || ",:;<>\"'\\".includes(ch);
};

const isValidGitIdentField = (value: string): boolean =>
  typeof value === "string" &&
  value.length > 0 &&
  value.isWellFormed() &&
  !hasControlChar(value) &&
  !value.includes("<") &&
  !value.includes(">") &&
  !isGitCrudChar(value[0]!) &&
  !isGitCrudChar(value.at(-1)!);

/** Validates Git author name, email, and optional timestampSec against `commit.ts` ident rules. */
export const isValidGitAuthor = (author: GitHubShipperAuthor): boolean =>
  isValidGitIdentField(author.name) &&
  isValidGitIdentField(author.email) &&
  (author.timestampSec === undefined ||
    (Number.isSafeInteger(author.timestampSec) && author.timestampSec >= 0));

const stripTrailingNewlines = (value: string): string => {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x0a) end -= 1;
  return end === value.length ? value : value.slice(0, end);
};

/**
 * Validates a Git remote URL: HTTPS only by default; `file://` or loopback `http://` only
 * when `allowLocalRemote` is explicitly enabled. Rejects leading `-`, `ext::` helpers,
 * embedded credentials, whitespace, and control characters.
 */
export const parseRemoteUrl = ({
  remoteUrl,
  owner,
  repo,
  apiBaseUrl = "https://api.github.com",
  allowLocalRemote = false,
}: Pick<
  GitHubShipperConfig,
  "remoteUrl" | "owner" | "repo" | "apiBaseUrl" | "allowLocalRemote"
>): ParsedRemoteUrl => {
  if (
    typeof remoteUrl !== "string" ||
    remoteUrl.length === 0 ||
    !remoteUrl.isWellFormed() ||
    hasControlChar(remoteUrl, true)
  ) {
    return {
      ok: false,
      reason: "remoteUrl must be a non-empty URL without whitespace or control chars",
    };
  }
  if (remoteUrl.startsWith("-")) return { ok: false, reason: "remoteUrl must not start with '-'" };
  if (REMOTE_HELPER_PREFIX.test(remoteUrl)) {
    return { ok: false, reason: "remoteUrl forbids Git remote helper protocols" };
  }
  let parsed: URL;
  try {
    parsed = new URL(remoteUrl);
  } catch {
    return { ok: false, reason: "remoteUrl is not a valid URL" };
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return { ok: false, reason: "remoteUrl must not embed credentials, query, or fragment" };
  }
  if (parsed.protocol === "https:") {
    const api = URL.parse(apiBaseUrl);
    if (!api) return { ok: false, reason: "invalid apiBaseUrl" };
    const host = api.host === "api.github.com" ? "github.com" : api.host;
    // Compare the literal destination passed to Git, before URL path normalization.
    const expected = `https://${host}/${owner}/${repo}`;
    return remoteUrl === expected || remoteUrl === `${expected}.git`
      ? { ok: true, url: remoteUrl, protocol: "https" }
      : { ok: false, reason: "remoteUrl must match the API host and owner/repo" };
  }
  if (parsed.protocol === "http:") {
    return allowLocalRemote === true && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
      ? { ok: true, url: remoteUrl, protocol: "http" }
      : {
          ok: false,
          reason: "remoteUrl forbids plaintext http:// outside explicit loopback local testing",
        };
  }
  if (parsed.protocol === "file:") {
    return allowLocalRemote === true && parsed.hostname === "" && parsed.pathname.startsWith("/")
      ? { ok: true, url: remoteUrl, protocol: "file" }
      : {
          ok: false,
          reason:
            "remoteUrl forbids file:// unless allowLocalRemote is enabled with an absolute path",
        };
  }
  return { ok: false, reason: `remoteUrl protocol '${parsed.protocol}' is not allowed` };
};

const defect = (reason: string) => Effect.fail(new PartDefect({ reason }));

interface GitRunner {
  readonly text: (
    args: ReadonlyArray<string>,
    opts?: { readonly input?: string; readonly extraEnv?: Readonly<Record<string, string>> },
  ) => Effect.Effect<string, PartDefect>;
  readonly bytes: (
    args: ReadonlyArray<string>,
    opts?: { readonly input?: string; readonly extraEnv?: Readonly<Record<string, string>> },
  ) => Effect.Effect<Buffer, PartDefect>;
}

const makeGitRunner = (
  gitDir: string,
  timeoutMs: number,
  getSecrets: () => ReadonlyArray<string>,
): GitRunner => {
  const bytes: GitRunner["bytes"] = (args, opts) =>
    Effect.callback<Buffer, PartDefect>((resume) => {
      const command = gitCommand({ gitDir }, args);
      const child = execFile(
        "git",
        [...command.args],
        {
          env: { ...command.env, GIT_NO_REPLACE_OBJECTS: "1", ...opts?.extraEnv },
          encoding: "buffer",
          timeout: timeoutMs,
          killSignal: "SIGKILL",
          maxBuffer: MAX_GIT_OUTPUT,
        },
        (error, stdout, stderr) => {
          if (error === null) return resume(Effect.succeed(stdout));
          const why = error.killed
            ? `stopped after ${timeoutMs} ms`
            : stderr.toString("utf8").trim() || error.message;
          resume(defect(`git ${args[0] ?? "cmd"}: ${redactShipped(why, getSecrets())}`));
        },
      );
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(opts?.input ?? "");
      return Effect.sync(() => child.kill("SIGKILL"));
    });
  return {
    bytes,
    text: (args, opts) => Effect.map(bytes(args, opts), (buf) => buf.toString("utf8")),
  };
};

/**
 * Creates a 0700 temp directory with a 0600 token file and 0700 `GIT_ASKPASS` script so
 * tokens never appear in URLs, argv, or `.git/config`, and wipes it unconditionally on release.
 */
const withGitAskpass = (token: string) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const dir = mkdtempSync(join(tmpdir(), "fck-askpass-"));
        chmodSync(dir, 0o700);
        const tokenFile = join(dir, "token");
        const scriptFile = join(dir, "askpass.sh");
        writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
        chmodSync(tokenFile, 0o600);
        writeFileSync(
          scriptFile,
          "#!/bin/sh\ncase \"$1\" in\n  *Username*|*username*) printf '%s\\n' 'x-access-token' ;;\n  *) cat \"$FCK_ASKPASS_TOKEN_FILE\" ;;\nesac\n",
          { mode: 0o700 },
        );
        chmodSync(scriptFile, 0o700);
        return {
          dir,
          tokenFile,
          env: {
            GIT_ASKPASS: scriptFile,
            FCK_ASKPASS_TOKEN_FILE: tokenFile,
            GIT_TERMINAL_PROMPT: "0",
          } as Readonly<Record<string, string>>,
        };
      },
      catch: () => new PartDefect({ reason: "failed to prepare temporary GIT_ASKPASS directory" }),
    }),
    ({ dir, tokenFile }) =>
      Effect.sync(() => {
        try {
          writeFileSync(tokenFile, "", { mode: 0o600 });
        } catch {
          // Best-effort overwrite before removal.
        }
        rmSync(dir, { recursive: true, force: true });
      }),
  );

interface TreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly sha: string;
  readonly path: string;
}

const parseLsTree = (raw: string): ReadonlyArray<TreeEntry> =>
  raw
    .split("\0")
    .filter((r) => r.includes("\t"))
    .flatMap((r) => {
      const tab = r.indexOf("\t");
      const [mode, type, sha] = r.slice(0, tab).split(" ");
      return mode && type && sha ? [{ mode, type, sha, path: r.slice(tab + 1) }] : [];
    });

const isRegularBlob = (e: TreeEntry) =>
  e.type === "blob" && (e.mode === "100644" || e.mode === "100755");

const isAnyGitNotePath = (path: string): boolean => {
  const segs = path.split("/");
  const leaf = segs.at(-1);
  return (
    leaf !== undefined &&
    leaf.length % 2 === 0 &&
    HEX_EVEN_CI.test(leaf) &&
    segs.slice(0, -1).every((d) => HEX_BYTE_CI.test(d)) &&
    isTreeSha(segs.join("").toLowerCase())
  );
};

const findGitNotes = (entries: ReadonlyArray<TreeEntry>, sha: string) =>
  entries.filter(
    (e) =>
      isRegularBlob(e) &&
      isAnyGitNotePath(e.path) &&
      e.path.replaceAll("/", "").toLowerCase() === sha,
  );

const hasNonCanonicalUppercaseNote = (entries: ReadonlyArray<TreeEntry>) =>
  entries.some(
    (e) =>
      e.path
        .split("/")
        .slice(0, -1)
        .some((d) => HEX_BYTE_CI.test(d) && d !== d.toLowerCase()) ||
      (isRegularBlob(e) && isAnyGitNotePath(e.path) && e.path !== e.path.toLowerCase()),
  );

interface TreeNode {
  readonly leaves: Map<string, TreeEntry>;
  readonly children: Map<string, TreeNode>;
}

const buildNotesTree = (
  git: GitRunner,
  entries: ReadonlyArray<TreeEntry>,
): Effect.Effect<string, PartDefect> => {
  const mk = (): TreeNode => ({ leaves: new Map(), children: new Map() });
  const root = mk();
  for (const entry of entries) {
    const segs = entry.path.split("/");
    let cur = root;
    for (const dir of segs.slice(0, -1)) {
      let next = cur.children.get(dir);
      if (next === undefined) {
        next = mk();
        cur.children.set(dir, next);
      }
      cur = next;
    }
    cur.leaves.set(segs.at(-1)!, entry);
  }
  const write = (node: TreeNode): Effect.Effect<string, PartDefect> =>
    Effect.gen(function* () {
      const lines: Array<string> = [];
      for (const [name, entry] of node.leaves) {
        if (node.children.has(name)) {
          return yield* defect(`conflicting entry '${name}' in ${NOTES_REF} tree`);
        }
        lines.push(`${entry.mode} ${entry.type} ${entry.sha}\t${name}`);
      }
      for (const [dir, child] of node.children) {
        lines.push(`040000 tree ${yield* write(child)}\t${dir}`);
      }
      return (yield* git.text(["mktree", "-z"], {
        input: lines.length === 0 ? "" : `${lines.join("\0")}\0`,
      })).trim();
    });
  return write(root);
};

interface ParsedRawCommit {
  readonly treeSha: string;
  readonly parents: ReadonlyArray<string>;
  readonly authorLine: string;
  readonly committerLine: string;
  readonly message: string;
}

const parseRawCommit = (raw: Buffer): ParsedRawCommit | undefined => {
  if (raw.includes(0)) return undefined;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  } catch {
    return undefined;
  }
  const splitAt = text.indexOf("\n\n");
  if (splitAt === -1) return undefined;
  let treeSha: string | undefined;
  let authorLine: string | undefined;
  let committerLine: string | undefined;
  const parents: Array<string> = [];
  for (const line of text.slice(0, splitAt).split("\n")) {
    if (line.startsWith("tree ")) {
      if (treeSha !== undefined) return undefined;
      treeSha = line.slice(5);
    } else if (line.startsWith("parent ")) {
      parents.push(line.slice(7));
    } else if (line.startsWith("author ")) {
      if (authorLine !== undefined) return undefined;
      authorLine = line.slice(7);
    } else if (line.startsWith("committer ")) {
      if (committerLine !== undefined) return undefined;
      committerLine = line.slice(10);
    } else {
      // Reject any extra/unknown commit header (e.g. encoding, gpgsig) that stampCommit cannot emit.
      return undefined;
    }
  }
  if (
    treeSha === undefined ||
    !isTreeSha(treeSha) ||
    authorLine === undefined ||
    committerLine === undefined
  ) {
    return undefined;
  }
  return { treeSha, parents, authorLine, committerLine, message: text.slice(splitAt + 2) };
};

const readNoteFromCommit = (git: GitRunner, notesCommitSha: string, targetCommitSha: string) =>
  Effect.gen(function* () {
    if (notesCommitSha === "") return undefined;
    const entries = parseLsTree(yield* git.text(["ls-tree", "-r", "-z", notesCommitSha]));
    if (hasNonCanonicalUppercaseNote(entries)) return undefined;
    const matches = findGitNotes(entries, targetCommitSha);
    if (matches.length !== 1) return undefined;
    const size = Number((yield* git.text(["cat-file", "-s", matches[0]!.sha])).trim());
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_NOTE_BYTES) return undefined;
    const raw = yield* git.bytes(["cat-file", "blob", matches[0]!.sha]);
    if (raw.byteLength > MAX_NOTE_BYTES || raw.includes(0)) return undefined;
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
    } catch {
      return undefined;
    }
  });

const verifyStampedCommitObject = (
  git: GitRunner,
  commitSha: string,
  notesCommitSha: string,
  stamp: ShipStamp,
  expectedIdent: string,
  expected: {
    readonly baseSha: string;
    readonly runId: string;
    readonly treeSha: string;
    readonly baseTreeSha: string;
    readonly policyDigest: string;
    readonly env: ShipStampEnv;
    readonly requiredChecks: ReadonlyArray<string>;
    readonly checkSpecDigests: Readonly<Record<string, string>>;
  },
) =>
  Effect.gen(function* () {
    const objType = yield* Effect.result(git.text(["cat-file", "-t", commitSha]));
    if (Result.isFailure(objType) || objType.success.trim() !== "commit") return false;
    const parsed = parseRawCommit(yield* git.bytes(["cat-file", "commit", commitSha]));
    if (
      parsed === undefined ||
      parsed.treeSha !== expected.treeSha ||
      parsed.parents.length !== 1
    ) {
      return false;
    }
    const parent = parsed.parents[0]!;
    // A PR merged as the second parent must not legitimize its own side history.
    const history = yield* git.text(["rev-list", ...BASE_HISTORY, expected.baseSha]);
    if (!history.split("\n").includes(parent)) return false;
    const parentTree = yield* Effect.result(git.text(["rev-parse", `${parent}^{tree}`]));
    if (Result.isFailure(parentTree)) return false;
    const parentTreeSha = parentTree.success.trim();
    if (parentTreeSha !== expected.baseTreeSha || parentTreeSha === expected.treeSha) return false;
    if (stripTrailingNewlines(parsed.message) !== stripTrailingNewlines(stamp.commitMessage)) {
      return false;
    }
    if (parsed.authorLine !== expectedIdent || parsed.committerLine !== expectedIdent) return false;
    const noteJson = yield* readNoteFromCommit(git, notesCommitSha, commitSha);
    if (noteJson === undefined) return false;
    const verified = yield* Effect.result(
      verifyShipStamp({
        commitMessage: parsed.message,
        noteJson,
        expectedTreeSha: expected.treeSha,
        expectedRunId: expected.runId,
        expectedPolicyDigest: expected.policyDigest,
        expectedBaseTreeSha: expected.baseTreeSha,
        expectedEnv: expected.env,
        expectedRequiredChecks: expected.requiredChecks,
        expectedCheckSpecDigests: expected.checkSpecDigests,
      }),
    );
    return (
      Result.isSuccess(verified) && verified.success.attestationsDigest === stamp.attestationsDigest
    );
  });

const resolvedAuthorOf = (author?: GitHubShipperAuthor) => ({
  name: author?.name ?? DEFAULT_AUTHOR.name,
  email: author?.email ?? DEFAULT_AUTHOR.email,
  timestampSec: author?.timestampSec ?? DEFAULT_AUTHOR.timestampSec,
});

const authorEnvOf = (
  author: ReturnType<typeof resolvedAuthorOf>,
): Readonly<Record<string, string>> => {
  const date = `@${author.timestampSec} +0000`;
  return {
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: author.name,
    GIT_COMMITTER_EMAIL: author.email,
    GIT_COMMITTER_DATE: date,
  };
};

const isMissingRemoteRefError = (reason: string): boolean =>
  reason.includes("couldn't find remote ref") || reason.includes("Remote branch");

/**
 * Live `Shipper` Layer backed by a sterile bare Git store, GitHub App RS256 authentication,
 * non-destructive Git ref/notes pushing, and idempotent GitHub PR + Merge Queue upsert.
 */
export const githubShipperLayer = (config: GitHubShipperConfig): Layer.Layer<Shipper> =>
  Layer.succeed(Shipper, {
    ship: (req) =>
      Effect.scoped(
        Effect.gen(function* () {
          // 1. Validate config, author, timeout, action/enqueue alignment, and attestation stamp
          //    FIRST so every violation fails with 0 Git commands and 0 GitHub API calls.
          if (!isValidGitHubSegment(config.owner) || !isValidGitHubSegment(config.repo)) {
            return yield* defect("shipper config has invalid owner or repo");
          }
          if (!isValidBaseBranch(config.baseBranch)) {
            return yield* defect(`shipper config has invalid baseBranch '${config.baseBranch}'`);
          }
          if (
            parsePositiveNumericId(config.appId) === undefined ||
            parsePositiveNumericId(config.installationId) === undefined
          ) {
            return yield* defect(
              "shipper config requires positive safe numeric appId and installationId",
            );
          }
          if (config.author !== undefined && !isValidGitAuthor(config.author)) {
            return yield* defect("shipper config has invalid Git author name, email, or timestamp");
          }
          const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
          if (
            !Number.isSafeInteger(timeoutMs) ||
            timeoutMs < MIN_TIMEOUT_MS ||
            timeoutMs > MAX_TIMEOUT_MS
          ) {
            return yield* defect(
              `shipper config timeoutMs must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`,
            );
          }
          const actionWantsEnqueue = req.node.action === "enqueue_merge";
          if (config.enqueue !== undefined && config.enqueue !== actionWantsEnqueue) {
            return yield* defect(
              `shipper config enqueue=${String(config.enqueue)} conflicts with graph node action '${req.node.action}'`,
            );
          }
          const remote = parseRemoteUrl(config);
          if (!remote.ok)
            return yield* defect(`shipper config rejected remoteUrl: ${remote.reason}`);
          if (config.apiBaseUrl !== undefined) {
            yield* validateGitHubApiUrl(config.apiBaseUrl).pipe(
              Effect.mapError((e) => new PartDefect({ reason: e.message })),
            );
          }
          if (config.graphqlUrl !== undefined) {
            yield* validateGitHubApiUrl(config.graphqlUrl, "graphqlUrl").pipe(
              Effect.mapError((e) => new PartDefect({ reason: e.message })),
            );
          }
          if (!isRefRunId(req.runId)) {
            return yield* defect(`invalid runId '${req.runId}' for delivery branch`);
          }

          const stamp = yield* buildShipStamp({
            runId: req.runId,
            nodeId: req.node.id,
            treeSha: req.treeSha,
            baseTreeSha: req.baseTreeSha,
            policyDigest: req.policyDigest,
            env: req.env,
            requiredChecks: req.node.requiredChecks,
            checkSpecDigests: req.checkSpecDigests,
            attestations: req.attestations,
          }).pipe(
            Effect.mapError(
              (e) =>
                new PartDefect({ reason: `ship attestation rejected (${e.code}): ${e.message}` }),
            ),
          );

          const author = resolvedAuthorOf(config.author);
          const expectedIdent = `${author.name} <${author.email}> ${author.timestampSec} +0000`;
          const branch = `fcktory/${req.runId}`;
          const branchRef = `refs/heads/${branch}`;
          const baseRef = `refs/heads/${config.baseBranch}`;
          const trackPrefix = `refs/fcktory/remote/${randomBytes(8).toString("hex")}`;
          const secrets: Array<string> = [];
          const git = makeGitRunner(config.gitDir, timeoutMs, () => secrets);
          const remotePrefix = [
            "-c",
            "protocol.allow=never",
            "-c",
            `protocol.${remote.protocol}.allow=always`,
            ...(remote.protocol === "file" ? [] : ["-c", "http.followRedirects=false"]),
          ];

          let cachedToken: string | undefined;
          const obtainToken = () =>
            Effect.gen(function* () {
              if (cachedToken !== undefined) return cachedToken;
              const tok = yield* getInstallationAccessToken({
                appId: config.appId,
                installationId: config.installationId,
                privateKeyFile: config.privateKeyFile,
                ...(config.apiBaseUrl === undefined ? {} : { apiBaseUrl: config.apiBaseUrl }),
                repository: config.repo,
                timeoutMs,
              }).pipe(
                Effect.mapError(
                  (e) => new PartDefect({ reason: `github app auth (${e.code}): ${e.message}` }),
                ),
              );
              cachedToken = tok.token;
              secrets.push(tok.token);
              return tok.token;
            });

          const askpassEnv =
            remote.protocol === "file"
              ? undefined
              : (yield* withGitAskpass(yield* obtainToken())).env;
          const runRemoteGit = (args: ReadonlyArray<string>) =>
            git.text(
              [...remotePrefix, ...args],
              askpassEnv === undefined ? undefined : { extraEnv: askpassEnv },
            );

          const cleanupTrackingRefs = Effect.gen(function* () {
            const listed = yield* Effect.result(
              git.text(["for-each-ref", "--format=delete %(refname)", `${trackPrefix}/`]),
            );
            if (Result.isSuccess(listed) && listed.success.trim().length > 0) {
              yield* Effect.result(
                git.text(["update-ref", "--no-deref", "--stdin"], {
                  input: `${listed.success.trim()}\n`,
                }),
              );
            }
          });

          // Single-connection direct fetch per ref (no ls-remote TOCTOU); reads exact fetched OID.
          const fetchSingleRef = (remoteRef: string, localTrackRef: string, optional: boolean) =>
            Effect.gen(function* () {
              const res = yield* Effect.result(
                runRemoteGit([
                  "fetch",
                  "--no-tags",
                  "--no-recurse-submodules",
                  "--",
                  remote.url,
                  `+${remoteRef}:${localTrackRef}`,
                ]),
              );
              if (Result.isFailure(res)) {
                if (optional && isMissingRemoteRefError(res.failure.reason)) {
                  yield* Effect.result(git.text(["update-ref", "--no-deref", "-d", localTrackRef]));
                  return undefined;
                }
                return yield* Effect.fail(res.failure);
              }
              const oid = (yield* git.text(["rev-parse", "--verify", localTrackRef])).trim();
              return isTreeSha(oid) ? oid : undefined;
            });

          const fetchRemoteState = (base: boolean, br: boolean, notes: boolean) =>
            Effect.gen(function* () {
              const baseSha = base
                ? yield* fetchSingleRef(baseRef, `${trackPrefix}/base`, false)
                : undefined;
              const branchSha = br
                ? yield* fetchSingleRef(branchRef, `${trackPrefix}/branch`, true)
                : undefined;
              const notesSha = notes
                ? ((yield* fetchSingleRef(NOTES_REF, `${trackPrefix}/notes`, true)) ?? "")
                : "";
              return { baseSha, branchSha, notesSha };
            });

          const casDeleteLocalBranch = (expectedCommitSha: string) =>
            Effect.result(
              git.text(["update-ref", "--no-deref", "-d", branchRef, expectedCommitSha]),
            );

          const pushRemoteNotes = (
            commitSha: string,
            initialNotesSha: string,
          ): Effect.Effect<"ok" | "conflict", PartDefect> =>
            Effect.gen(function* () {
              const noteBlobSha = (yield* git.text(["hash-object", "-w", "--stdin"], {
                input: stamp.noteJson,
              })).trim();
              const notesAuthorEnv = authorEnvOf(author);
              let remoteNotesSha = initialNotesSha;
              for (let attempt = 0; attempt < MAX_NOTES_PUSH_ATTEMPTS; attempt += 1) {
                const entries =
                  remoteNotesSha === ""
                    ? []
                    : parseLsTree(yield* git.text(["ls-tree", "-r", "-z", remoteNotesSha]));
                if (hasNonCanonicalUppercaseNote(entries)) {
                  return yield* defect(
                    `remote ${NOTES_REF} contains non-canonical uppercase hex entries`,
                  );
                }
                if (
                  entries.some(
                    (e) =>
                      (e.path === commitSha && !isRegularBlob(e)) ||
                      e.path.startsWith(`${commitSha}/`),
                  )
                ) {
                  return yield* defect(
                    `refusing to overwrite non-regular entry at note path ${commitSha}`,
                  );
                }
                const matches = findGitNotes(entries, commitSha);
                if (matches.length > 1) return "conflict";
                if (matches.length === 1) {
                  return matches[0]!.sha === noteBlobSha ? "ok" : "conflict";
                }

                const mergedTree = yield* buildNotesTree(git, [
                  ...entries,
                  { mode: "100644", type: "blob", sha: noteBlobSha, path: commitSha },
                ]);
                const nextNotes = (yield* git.text(
                  remoteNotesSha === ""
                    ? ["commit-tree", mergedTree]
                    : ["commit-tree", mergedTree, "-p", remoteNotesSha],
                  { input: "fcktory: record attestation note\n", extraEnv: notesAuthorEnv },
                )).trim();
                const pushArgs =
                  remoteNotesSha === ""
                    ? [
                        "push",
                        "--no-verify",
                        `--force-with-lease=${NOTES_REF}:`,
                        remote.url,
                        `${nextNotes}:${NOTES_REF}`,
                      ]
                    : ["push", "--no-verify", remote.url, `${nextNotes}:${NOTES_REF}`];
                const pushed = yield* Effect.result(runRemoteGit(pushArgs));
                if (Result.isSuccess(pushed)) return "ok";

                const refreshed = yield* fetchRemoteState(false, false, true);
                if (refreshed.notesSha !== remoteNotesSha) {
                  remoteNotesSha = refreshed.notesSha;
                  continue;
                }
                return yield* Effect.fail(pushed.failure);
              }
              return yield* defect(
                `exceeded ${MAX_NOTES_PUSH_ATTEMPTS} attempts merging concurrent pushes to ${NOTES_REF}`,
              );
            });

          const expectedSubject = (baseSha: string) => ({
            baseSha,
            runId: req.runId,
            treeSha: req.treeSha,
            baseTreeSha: req.baseTreeSha,
            policyDigest: req.policyDigest,
            env: req.env,
            requiredChecks: req.node.requiredChecks,
            checkSpecDigests: req.checkSpecDigests,
          });

          const apiConfigOf = (token: string) => ({
            ...(config.apiBaseUrl === undefined ? {} : { apiBaseUrl: config.apiBaseUrl }),
            ...(config.graphqlUrl === undefined ? {} : { graphqlUrl: config.graphqlUrl }),
            owner: config.owner,
            repo: config.repo,
            token,
            timeoutMs,
          });

          const runStampCommit = (parentCommitSha: string) =>
            stampCommit({
              gitDir: config.gitDir,
              parentCommitSha,
              stamp,
              expected: {
                requiredChecks: req.node.requiredChecks,
                checkSpecDigests: req.checkSpecDigests,
                policyDigest: req.policyDigest,
                baseTreeSha: req.baseTreeSha,
                env: req.env,
              },
              author,
              timeoutMs,
            }).pipe(
              Effect.mapError(
                (e) => new PartDefect({ reason: `stamp commit (${e.code}): ${e.message}` }),
              ),
            );

          const verifyMergedPr = (
            pr: {
              readonly prUrl: string;
              readonly prNumber: number;
              readonly headSha: string;
            },
            notesSha: string,
            baseSha: string,
          ) =>
            Effect.gen(function* () {
              if (!isTreeSha(pr.headSha)) {
                return {
                  port: "conflict" as const,
                  branch,
                  prUrl: pr.prUrl,
                  prNumber: pr.prNumber,
                  attestationsDigest: stamp.attestationsDigest,
                };
              }
              let hasCommit = Result.isSuccess(
                yield* Effect.result(git.text(["cat-file", "-e", `${pr.headSha}^{commit}`])),
              );
              if (!hasCommit) {
                // Fetch the PR head commit via GitHub's immutable refs/pull/<number>/head ref;
                // never fall back to note-only verification without verifying the commit object.
                const prHeadSha = yield* fetchSingleRef(
                  `refs/pull/${pr.prNumber}/head`,
                  `${trackPrefix}/pr`,
                  true,
                );
                if (prHeadSha === pr.headSha) {
                  hasCommit = Result.isSuccess(
                    yield* Effect.result(git.text(["cat-file", "-e", `${pr.headSha}^{commit}`])),
                  );
                }
              }
              let mergedOk =
                hasCommit &&
                (yield* verifyStampedCommitObject(
                  git,
                  pr.headSha,
                  notesSha,
                  stamp,
                  expectedIdent,
                  expectedSubject(baseSha),
                ));
              if (hasCommit && !mergedOk) {
                // NOTES_REF may have advanced (e.g. N1 -> N2) after initial fetch; refresh once.
                const latestNotesSha =
                  (yield* fetchSingleRef(NOTES_REF, `${trackPrefix}/notes`, true)) ?? "";
                if (latestNotesSha !== notesSha) {
                  mergedOk = yield* verifyStampedCommitObject(
                    git,
                    pr.headSha,
                    latestNotesSha,
                    stamp,
                    expectedIdent,
                    expectedSubject(baseSha),
                  );
                }
              }
              if (!mergedOk) {
                return {
                  port: "conflict" as const,
                  branch,
                  commitSha: pr.headSha,
                  prUrl: pr.prUrl,
                  prNumber: pr.prNumber,
                  attestationsDigest: stamp.attestationsDigest,
                };
              }
              return {
                port: "shipped" as const,
                branch,
                commitSha: pr.headSha,
                prUrl: pr.prUrl,
                prNumber: pr.prNumber,
                attestationsDigest: stamp.attestationsDigest,
                queued: false,
              };
            });

          /**
           * Resolves the parent commit on `baseBranch` whose tree matches `req.baseTreeSha`:
           * prefers `baseSha` tip (O(1)), else searches first-parent history so in-flight Runs
           * can still ship into Merge Queue when another PR landed on `baseBranch` meanwhile.
           */
          const findBaseCommitForTree = (baseSha: string) =>
            Effect.gen(function* () {
              if ((yield* git.text(["cat-file", "-t", baseSha])).trim() !== "commit") {
                return yield* defect(
                  `remote base branch '${config.baseBranch}' does not point to a commit`,
                );
              }
              if (
                (yield* git.text(["rev-parse", `${baseSha}^{tree}`])).trim() === req.baseTreeSha
              ) {
                return baseSha;
              }
              const revList = yield* git.text([
                "rev-list",
                ...BASE_HISTORY,
                "--format=%H %T",
                baseSha,
              ]);
              for (const line of revList.split("\n")) {
                if (line.startsWith("commit ") || line.length === 0) continue;
                const [commit, tree] = line.split(" ");
                if (commit !== undefined && isTreeSha(commit) && tree === req.baseTreeSha) {
                  return commit;
                }
              }
              return undefined;
            });

          return yield* Effect.gen(function* () {
            const initial = yield* fetchRemoteState(true, true, true);
            if (initial.baseSha === undefined) {
              return yield* defect(`remote base branch '${config.baseBranch}' does not exist`);
            }

            let commitSha: string | undefined;
            if (initial.branchSha !== undefined) {
              const ok = yield* verifyStampedCommitObject(
                git,
                initial.branchSha,
                initial.notesSha,
                stamp,
                expectedIdent,
                expectedSubject(initial.baseSha),
              );
              if (!ok) {
                return {
                  port: "conflict" as const,
                  branch,
                  commitSha: initial.branchSha,
                  attestationsDigest: stamp.attestationsDigest,
                };
              }
              commitSha = initial.branchSha;
            } else {
              // Remote head branch is absent: check GitHub PRs first so an already-merged PR
              // whose head branch was auto-deleted recovers cleanly even if baseBranch moved.
              const tokenBeforePush = yield* obtainToken();
              const existingPr = yield* findExistingPullRequest(apiConfigOf(tokenBeforePush), {
                runId: req.runId,
                branch,
                baseBranch: config.baseBranch,
              }).pipe(
                Effect.mapError(
                  (e) => new PartDefect({ reason: `github api (${e.code}): ${e.message}` }),
                ),
              );
              if (existingPr.kind === "conflict") {
                return {
                  port: "conflict" as const,
                  branch,
                  ...(existingPr.headSha === undefined ? {} : { commitSha: existingPr.headSha }),
                  ...(existingPr.prUrl === undefined ? {} : { prUrl: existingPr.prUrl }),
                  ...(existingPr.prNumber === undefined ? {} : { prNumber: existingPr.prNumber }),
                  attestationsDigest: stamp.attestationsDigest,
                };
              }
              if (existingPr.kind === "merged") {
                return yield* verifyMergedPr(existingPr, initial.notesSha, initial.baseSha);
              }
              if (existingPr.kind === "open") {
                // Race window: branch may have been pushed concurrently after our first fetch,
                // or deleted on merge just before REST reflected state="closed". Re-check both.
                const reFetched = yield* fetchRemoteState(false, true, true);
                if (reFetched.branchSha !== undefined) {
                  const ok =
                    reFetched.branchSha === existingPr.headSha &&
                    (yield* verifyStampedCommitObject(
                      git,
                      reFetched.branchSha,
                      reFetched.notesSha,
                      stamp,
                      expectedIdent,
                      expectedSubject(initial.baseSha),
                    ));
                  if (!ok) {
                    return {
                      port: "conflict" as const,
                      branch,
                      commitSha: reFetched.branchSha,
                      prUrl: existingPr.prUrl,
                      prNumber: existingPr.prNumber,
                      attestationsDigest: stamp.attestationsDigest,
                    };
                  }
                  commitSha = reFetched.branchSha;
                } else {
                  const rePr = yield* findExistingPullRequest(apiConfigOf(tokenBeforePush), {
                    runId: req.runId,
                    branch,
                    baseBranch: config.baseBranch,
                  }).pipe(
                    Effect.mapError(
                      (e) => new PartDefect({ reason: `github api (${e.code}): ${e.message}` }),
                    ),
                  );
                  if (rePr.kind === "merged") {
                    return yield* verifyMergedPr(
                      rePr,
                      reFetched.notesSha || initial.notesSha,
                      initial.baseSha,
                    );
                  }
                  if (rePr.kind === "conflict") {
                    return {
                      port: "conflict" as const,
                      branch,
                      ...(rePr.headSha === undefined ? {} : { commitSha: rePr.headSha }),
                      ...(rePr.prUrl === undefined ? {} : { prUrl: rePr.prUrl }),
                      ...(rePr.prNumber === undefined ? {} : { prNumber: rePr.prNumber }),
                      attestationsDigest: stamp.attestationsDigest,
                    };
                  }
                  return yield* defect(
                    `transient remote state: PR #${existingPr.prNumber} is open while remote branch '${branch}' is absent`,
                  );
                }
              }

              if (commitSha === undefined) {
                const parentBaseSha = yield* findBaseCommitForTree(initial.baseSha);
                if (parentBaseSha === undefined) {
                  return {
                    port: "conflict" as const,
                    branch,
                    attestationsDigest: stamp.attestationsDigest,
                  };
                }

                let stamped = yield* runStampCommit(parentBaseSha);
                // Recover from an unpushed local ref left by a prior failed/crashed push if remote
                // baseBranch moved to another commit with the exact same baseTreeSha.
                if (stamped.status === "conflict") {
                  const localNotesRes = yield* Effect.result(
                    git.text(["rev-parse", "--verify", NOTES_REF]),
                  );
                  const localNotesSha = Result.isSuccess(localNotesRes)
                    ? localNotesRes.success.trim()
                    : "";
                  const staleOwnLocal = yield* verifyStampedCommitObject(
                    git,
                    stamped.existingCommitSha,
                    localNotesSha,
                    stamp,
                    expectedIdent,
                    expectedSubject(initial.baseSha),
                  );
                  if (staleOwnLocal) {
                    yield* casDeleteLocalBranch(stamped.existingCommitSha);
                    stamped = yield* runStampCommit(parentBaseSha);
                  }
                }
                if (stamped.status === "conflict") {
                  return {
                    port: "conflict" as const,
                    branch,
                    commitSha: stamped.existingCommitSha,
                    attestationsDigest: stamp.attestationsDigest,
                  };
                }
                commitSha = stamped.commitSha;

                // Push notes before branch so published branch commits always carry their note.
                const notesRes = yield* Effect.result(pushRemoteNotes(commitSha, initial.notesSha));
                if (Result.isFailure(notesRes)) {
                  if (stamped.status === "created") yield* casDeleteLocalBranch(commitSha);
                  return yield* Effect.fail(notesRes.failure);
                }
                if (notesRes.success === "conflict") {
                  if (stamped.status === "created") yield* casDeleteLocalBranch(commitSha);
                  return {
                    port: "conflict" as const,
                    branch,
                    commitSha,
                    attestationsDigest: stamp.attestationsDigest,
                  };
                }

                const branchPush = yield* Effect.result(
                  runRemoteGit([
                    "push",
                    "--no-verify",
                    `--force-with-lease=${branchRef}:`,
                    remote.url,
                    `${commitSha}:${branchRef}`,
                  ]),
                );
                if (Result.isFailure(branchPush)) {
                  const raced = yield* fetchRemoteState(false, true, true);
                  if (raced.branchSha === undefined) {
                    if (stamped.status === "created") yield* casDeleteLocalBranch(commitSha);
                    return yield* Effect.fail(branchPush.failure);
                  }
                  const matches = yield* verifyStampedCommitObject(
                    git,
                    raced.branchSha,
                    raced.notesSha,
                    stamp,
                    expectedIdent,
                    expectedSubject(initial.baseSha),
                  );
                  if (!matches) {
                    return {
                      port: "conflict" as const,
                      branch,
                      commitSha: raced.branchSha,
                      attestationsDigest: stamp.attestationsDigest,
                    };
                  }
                  commitSha = raced.branchSha;
                }
              }
            }

            const token = yield* obtainToken();
            const prRes = yield* upsertPullRequest(apiConfigOf(token), {
              runId: req.runId,
              branch,
              baseBranch: config.baseBranch,
              commitSha,
              treeSha: req.treeSha,
              policyDigest: req.policyDigest,
              attestationsDigest: stamp.attestationsDigest,
              enqueue: actionWantsEnqueue,
            }).pipe(
              Effect.mapError(
                (e) => new PartDefect({ reason: `github api (${e.code}): ${e.message}` }),
              ),
            );

            if (prRes.status === "conflict") {
              return {
                port: "conflict" as const,
                branch,
                commitSha,
                ...(prRes.prUrl === undefined ? {} : { prUrl: prRes.prUrl }),
                ...(prRes.prNumber === undefined ? {} : { prNumber: prRes.prNumber }),
                attestationsDigest: stamp.attestationsDigest,
              };
            }
            return {
              port: "shipped" as const,
              branch,
              commitSha,
              prUrl: prRes.prUrl,
              prNumber: prRes.prNumber,
              attestationsDigest: stamp.attestationsDigest,
              queued: prRes.queued,
            };
          }).pipe(Effect.ensuring(cleanupTrackingRefs));
        }),
      ),
  });
