import { execFile } from "node:child_process";
import { Effect, Result } from "effect";
import { canonicalJson } from "../ir/dsl.ts";
import { isRefRunId } from "../engine/run-id.ts";
import { EMPTY_TREE, gitCommand, isTreeSha } from "../tree/git-args.ts";
import {
  MAX_NOTE_BYTES,
  ShipStampError,
  verifyShipStamp,
  type ShipStamp,
  type ShipStampEnv,
} from "./attestation.ts";

const NOTES_REF = "refs/notes/fcktory";
const BRANCH_PREFIX = "refs/heads/fcktory/";
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_GIT_OUTPUT = 16 * 1024 * 1024;
const TX_CAS_ATTEMPTS = 32;
const BRANCH_LOCK_RETRIES = 16;

interface StampCommitAuthor {
  readonly name: string;
  readonly email: string;
  readonly timestampSec: number;
}

interface StampCommitExpected {
  readonly requiredChecks: ReadonlyArray<string>;
  readonly checkSpecDigests: Readonly<Record<string, string>>;
  readonly policyDigest?: string;
  readonly baseTreeSha?: string;
  readonly env?: ShipStampEnv;
}

interface StampCommitOptions {
  readonly gitDir: string;
  readonly parentCommitSha: string;
  /** Defaults to `refs/heads/fcktory/<stamp.runId>`; other refs are physically rejected. */
  readonly branchRef?: string;
  readonly stamp: ShipStamp;
  /** Independent shipping expectations checked against both the input stamp and any existing commit. */
  readonly expected: StampCommitExpected;
  readonly author?: StampCommitAuthor;
  readonly timeoutMs?: number;
  /** Empty changes (parent tree === stamp.treeSha) are rejected unless explicitly permitted. */
  readonly allowEmpty?: boolean;
  /** Parent commits whose tree differs from stamp.baseTreeSha are rejected unless explicitly permitted. */
  readonly allowDifferentParentTree?: boolean;
}

export type StampedCommitResult =
  | {
      readonly status: "created" | "existing";
      readonly commitSha: string;
      readonly branch: string;
      readonly attestationsDigest: string;
    }
  | {
      readonly status: "conflict";
      readonly reason: string;
      readonly existingCommitSha: string;
    };

const DEFAULT_AUTHOR: StampCommitAuthor = {
  name: "fcktory-shipper",
  email: "fcktory-shipper@users.noreply.github.com",
  timestampSec: 0,
};

const fail = (code: ShipStampError["code"], message: string) =>
  Effect.fail(new ShipStampError({ code, message }));

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

const hasInvalidIdentChar = (value: string): boolean =>
  hasControlChar(value) || value.includes("<") || value.includes(">");

/** Characters Git's ident.c `crud()` strips from leading/trailing positions of author name/email. */
const isGitCrudChar = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return code <= 0x20 || ",:;<>\"'\\".includes(ch);
};

const hasGitCrudEdge = (value: string): boolean =>
  value.length === 0 || isGitCrudChar(value[0]!) || isGitCrudChar(value.at(-1)!);

const stripTrailingNewlines = (value: string): string => {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x0a) end -= 1;
  return end === value.length ? value : value.slice(0, end);
};

interface GitRunOptions {
  readonly input?: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
}

interface GitClient {
  readonly text: (
    args: ReadonlyArray<string>,
    opts?: GitRunOptions,
  ) => Effect.Effect<string, ShipStampError>;
  readonly bytes: (
    args: ReadonlyArray<string>,
    opts?: GitRunOptions,
  ) => Effect.Effect<Buffer, ShipStampError>;
}

const makeGit = (gitDir: string, timeoutMs: number): GitClient => {
  const bytes: GitClient["bytes"] = (args, opts) =>
    Effect.callback<Buffer, ShipStampError>((resume) => {
      const command = gitCommand({ gitDir }, args);
      const child = execFile(
        "git",
        ["-c", "i18n.commitEncoding=UTF-8", ...command.args],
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
          resume(fail("git_failed", `git ${args[0]}: ${why}`));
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

const validateAuthor = (
  author: StampCommitAuthor,
): Effect.Effect<Readonly<Record<string, string>>, ShipStampError> => {
  if (
    typeof author.name !== "string" ||
    !author.name.isWellFormed() ||
    hasInvalidIdentChar(author.name) ||
    hasGitCrudEdge(author.name) ||
    typeof author.email !== "string" ||
    !author.email.isWellFormed() ||
    hasInvalidIdentChar(author.email) ||
    hasGitCrudEdge(author.email) ||
    !Number.isSafeInteger(author.timestampSec) ||
    author.timestampSec < 0
  ) {
    return fail("invalid_input", "invalid commit author identity or timestamp");
  }
  const date = `@${author.timestampSec} +0000`;
  return Effect.succeed({
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: author.name,
    GIT_COMMITTER_EMAIL: author.email,
    GIT_COMMITTER_DATE: date,
  });
};

type ExistingRefOutcome =
  | { readonly kind: "missing" }
  | { readonly kind: "result"; readonly result: StampedCommitResult };

const conflict = (existingCommitSha: string, reason: string): ExistingRefOutcome => ({
  kind: "result",
  result: { status: "conflict", reason, existingCommitSha },
});

interface TreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly sha: string;
  readonly path: string;
}

const parseLsTree = (raw: string): ReadonlyArray<TreeEntry> => {
  const entries: Array<TreeEntry> = [];
  for (const record of raw.split("\0")) {
    if (record.length === 0) continue;
    const tab = record.indexOf("\t");
    if (tab <= 0) continue;
    const [mode, type, sha] = record.slice(0, tab).split(" ");
    if (mode !== undefined && type !== undefined && sha !== undefined) {
      entries.push({ mode, type, sha, path: record.slice(tab + 1) });
    }
  }
  return entries;
};

/** Rejects live or dangling symbolic refs on `refs/notes/fcktory`, returning its commit OID or "". */
const inspectNotesRef = (git: GitClient): Effect.Effect<string, ShipStampError> =>
  Effect.gen(function* () {
    const sym = yield* Effect.result(git.text(["symbolic-ref", "--quiet", NOTES_REF]));
    if (Result.isSuccess(sym)) {
      return yield* fail(
        "invalid_ref",
        `refusing symbolic ref ${NOTES_REF} pointing to ${sym.success.trim()}`,
      );
    }
    const out = yield* git.text([
      "for-each-ref",
      "--format=%(refname)%00%(symref)%00%(objectname)",
      "--",
      NOTES_REF,
    ]);
    const line = out.split("\n").find((l) => l.startsWith(`${NOTES_REF}\0`));
    if (line === undefined) return "";
    const parts = line.split("\0");
    if (parts.length !== 3) return yield* fail("invalid_ref", `unexpected ref info: ${NOTES_REF}`);
    const [, symref, oid] = parts as [string, string, string];
    if (symref !== "") {
      return yield* fail("invalid_ref", `refusing symbolic ref ${NOTES_REF} -> ${symref}`);
    }
    if (!isTreeSha(oid)) {
      return yield* fail("invalid_ref", `${NOTES_REF} holds invalid SHA '${oid}'`);
    }
    const kind = (yield* git.text(["cat-file", "-t", oid])).trim();
    if (kind !== "commit") {
      return yield* fail("git_failed", `${NOTES_REF} points to ${kind}, expected commit`);
    }
    return oid;
  });

type NoteLookup =
  | { readonly kind: "missing" }
  | { readonly kind: "corrupt"; readonly reason: string }
  | { readonly kind: "found"; readonly content: string };

const HEX_BYTE_CI = /^[0-9a-fA-F]{2}$/;
const HEX_EVEN_CI = /^[0-9a-fA-F]{2,}$/;

/** Git's `notes.c:load_subtree` accepts only regular file blobs (S_ISREG: 100644 / 100755). */
const isRegularBlob = (entry: TreeEntry): boolean =>
  entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755");

/**
 * Returns true if `path` matches any Git `notes.c:load_subtree` note path
 * (flat 40/64-hex or 2-hex fanout, case-insensitive) for any commit SHA.
 */
const isAnyGitNotePath = (path: string): boolean => {
  const segments = path.split("/");
  const leaf = segments.at(-1);
  if (leaf === undefined || leaf.length % 2 !== 0 || !HEX_EVEN_CI.test(leaf)) return false;
  for (const dir of segments.slice(0, -1)) {
    if (!HEX_BYTE_CI.test(dir)) return false;
  }
  return isTreeSha(segments.join("").toLowerCase());
};

/**
 * Matches every path Git's `notes.c:load_subtree` resolves to `targetCommitSha`:
 * flat `<sha>` or 2-hex-digit fanout `<2hex>/<rest>` (case-insensitive hex).
 */
const isGitNotePath = (path: string, targetCommitSha: string): boolean =>
  isAnyGitNotePath(path) && path.replaceAll("/", "").toLowerCase() === targetCommitSha;

const findGitNotes = (
  entries: ReadonlyArray<TreeEntry>,
  targetCommitSha: string,
): ReadonlyArray<TreeEntry> =>
  entries.filter((e) => isRegularBlob(e) && isGitNotePath(e.path, targetCommitSha));

/**
 * Rejects any uppercase hex note path or uppercase 2-hex fanout directory anywhere in
 * `refs/notes/fcktory`. Git's `notes.c` resolves hex case-insensitively and can hide notes
 * or abort in `init_notes` when uppercase hex entries coexist with lowercase fanout subtrees.
 */
const hasNonCanonicalUppercaseNote = (entries: ReadonlyArray<TreeEntry>): boolean =>
  entries.some((e) => {
    const dirs = e.path.split("/").slice(0, -1);
    if (dirs.some((d) => HEX_BYTE_CI.test(d) && d !== d.toLowerCase())) return true;
    return isRegularBlob(e) && isAnyGitNotePath(e.path) && e.path !== e.path.toLowerCase();
  });

const readNoteFromCommit = (
  git: GitClient,
  notesCommitSha: string,
  targetCommitSha: string,
): Effect.Effect<NoteLookup, ShipStampError> =>
  Effect.gen(function* () {
    if (notesCommitSha === "") return { kind: "missing" } as const;
    const rawTree = yield* git.text(["ls-tree", "-r", "-z", notesCommitSha]);
    const entries = parseLsTree(rawTree);
    if (hasNonCanonicalUppercaseNote(entries)) {
      return {
        kind: "corrupt",
        reason: `non-canonical uppercase hex entry in ${NOTES_REF}`,
      } as const;
    }
    const matches = findGitNotes(entries, targetCommitSha);
    if (matches.length === 0) return { kind: "missing" } as const;
    if (matches.length > 1) {
      return {
        kind: "corrupt",
        reason: `ambiguous duplicate notes for commit ${targetCommitSha}`,
      } as const;
    }
    const entry = matches[0]!;
    const sizeText = (yield* git.text(["cat-file", "-s", entry.sha])).trim();
    const size = Number(sizeText);
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_NOTE_BYTES) {
      return yield* fail(
        "git_failed",
        `persisted note blob ${entry.sha} size (${sizeText}) exceeds MAX_NOTE_BYTES`,
      );
    }
    const raw = yield* git.bytes(["cat-file", "blob", entry.sha]);
    if (raw.byteLength > MAX_NOTE_BYTES) {
      return yield* fail("git_failed", `persisted note blob ${entry.sha} exceeds MAX_NOTE_BYTES`);
    }
    if (raw.includes(0)) {
      return { kind: "corrupt", reason: "persisted note contains NUL byte" } as const;
    }
    try {
      const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
      return { kind: "found", content } as const;
    } catch {
      return { kind: "corrupt", reason: "persisted note is not valid UTF-8" } as const;
    }
  });

interface TreeNode {
  readonly leaves: Map<string, TreeEntry>;
  readonly children: Map<string, TreeNode>;
}

const makeTreeNode = (): TreeNode => ({ leaves: new Map(), children: new Map() });

const writeTreeNode = (git: GitClient, node: TreeNode): Effect.Effect<string, ShipStampError> =>
  Effect.gen(function* () {
    const lines: Array<string> = [];
    for (const [name, entry] of node.leaves) {
      if (node.children.has(name)) {
        return yield* fail(
          "git_failed",
          `conflicting file and directory entry '${name}' in ${NOTES_REF} tree`,
        );
      }
      lines.push(`${entry.mode} ${entry.type} ${entry.sha}\t${name}`);
    }
    for (const [dirName, child] of node.children) {
      const childSha = yield* writeTreeNode(git, child);
      lines.push(`040000 tree ${childSha}\t${dirName}`);
    }
    const input = lines.length === 0 ? "" : `${lines.join("\0")}\0`;
    return (yield* git.text(["mktree", "-z"], { input })).trim();
  });

const buildNotesTree = (
  git: GitClient,
  entries: ReadonlyArray<TreeEntry>,
): Effect.Effect<string, ShipStampError> => {
  const root = makeTreeNode();
  for (const entry of entries) {
    const segments = entry.path.split("/");
    let cur = root;
    for (const dir of segments.slice(0, -1)) {
      let next = cur.children.get(dir);
      if (next === undefined) {
        next = makeTreeNode();
        cur.children.set(dir, next);
      }
      cur = next;
    }
    cur.leaves.set(segments.at(-1)!, entry);
  }
  return writeTreeNode(git, root);
};

interface ParsedRawCommit {
  readonly treeSha: string;
  readonly parents: ReadonlyArray<string>;
  readonly authorLine: string;
  readonly committerLine: string;
  readonly message: string;
}

const parseRawCommit = (raw: Buffer): ParsedRawCommit | string => {
  if (raw.includes(0)) return "existing commit contains NUL byte";
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  } catch {
    return "existing commit is not valid UTF-8";
  }
  const splitAt = text.indexOf("\n\n");
  if (splitAt === -1) return "existing commit has no header/body separator";
  const headerLines = text.slice(0, splitAt).split("\n");
  const message = text.slice(splitAt + 2);
  let treeSha: string | undefined;
  const parents: Array<string> = [];
  let authorLine: string | undefined;
  let committerLine: string | undefined;
  let stage: 0 | 1 | 2 | 3 = 0;
  for (const line of headerLines) {
    if (stage === 0 && line.startsWith("tree ")) {
      treeSha = line.slice(5);
      stage = 1;
    } else if (stage === 1 && line.startsWith("parent ")) {
      parents.push(line.slice(7));
    } else if (stage === 1 && line.startsWith("author ")) {
      authorLine = line.slice(7);
      stage = 2;
    } else if (stage === 2 && line.startsWith("committer ")) {
      committerLine = line.slice(10);
      stage = 3;
    } else {
      return "existing commit has unexpected or out-of-order header";
    }
  }
  if (
    stage !== 3 ||
    treeSha === undefined ||
    !isTreeSha(treeSha) ||
    authorLine === undefined ||
    committerLine === undefined
  ) {
    return "existing commit headers are incomplete";
  }
  return { treeSha, parents, authorLine, committerLine, message };
};

interface FrozenStampTarget {
  readonly runId: string;
  readonly treeSha: string;
  readonly baseTreeSha: string;
  readonly policyDigest: string;
  readonly env: ShipStampEnv;
  readonly attestationsDigest: string;
  readonly commitMessage: string;
  readonly noteJson: string;
  readonly expected: StampCommitExpected;
  readonly author: StampCommitAuthor;
  readonly allowEmpty: boolean;
  readonly allowDifferentParentTree: boolean;
}

const inspectExistingRef = (
  git: GitClient,
  branchRef: string,
  branch: string,
  parentCommitSha: string,
  target: FrozenStampTarget,
): Effect.Effect<ExistingRefOutcome, ShipStampError> =>
  Effect.gen(function* () {
    const symrefCheck = yield* Effect.result(git.text(["symbolic-ref", "--quiet", branchRef]));
    if (Result.isSuccess(symrefCheck)) {
      return yield* fail(
        "invalid_ref",
        `refusing symbolic ref ${branchRef} pointing to ${symrefCheck.success.trim()}`,
      );
    }
    const out = yield* git.text([
      "for-each-ref",
      "--format=%(refname)%00%(symref)%00%(objectname)",
      "--",
      branchRef,
    ]);
    const matchLine = out.split("\n").find((line) => line.startsWith(`${branchRef}\0`));
    if (matchLine === undefined) return { kind: "missing" } as const;

    const parts = matchLine.split("\0");
    if (parts.length !== 3) return yield* fail("invalid_ref", `unexpected ref info: ${branchRef}`);
    const [, symref, existingSha] = parts as [string, string, string];
    if (symref !== "") {
      return yield* fail("invalid_ref", `refusing symbolic ref ${branchRef} -> ${symref}`);
    }
    if (!isTreeSha(existingSha)) {
      return yield* fail("invalid_ref", `ref ${branchRef} holds invalid SHA '${existingSha}'`);
    }
    const existingType = (yield* git.text(["cat-file", "-t", existingSha])).trim();
    if (existingType !== "commit") {
      return conflict(existingSha, `existing ref ${branchRef} points to ${existingType}`);
    }

    // Read the raw commit object directly (no replace objects, no NUL truncation).
    const rawCommit = yield* git.bytes(["cat-file", "commit", existingSha]);
    const parsed = parseRawCommit(rawCommit);
    if (typeof parsed === "string") return conflict(existingSha, parsed);

    if (parsed.treeSha !== target.treeSha) {
      return conflict(
        existingSha,
        `existing branch ${branch} has tree ${parsed.treeSha}, expected ${target.treeSha}`,
      );
    }
    if (parsed.parents.length !== 1 || parsed.parents[0] !== parentCommitSha) {
      return conflict(
        existingSha,
        `existing branch ${branch} has parent(s) [${parsed.parents.join(", ")}], expected ${parentCommitSha}`,
      );
    }
    const existingParentTree = (yield* git.text([
      "rev-parse",
      `${parsed.parents[0]!}^{tree}`,
    ])).trim();
    if (!target.allowDifferentParentTree && existingParentTree !== target.baseTreeSha) {
      return yield* fail(
        "subject_mismatch",
        `parent commit tree ${existingParentTree} disagrees with stamp.baseTreeSha ${target.baseTreeSha}`,
      );
    }
    if (existingParentTree === target.treeSha && !target.allowEmpty) {
      return yield* fail(
        "invalid_object",
        `existing branch ${branch} is an empty change; pass allowEmpty to permit`,
      );
    }
    if (stripTrailingNewlines(parsed.message) !== stripTrailingNewlines(target.commitMessage)) {
      return conflict(existingSha, `existing branch ${branch} has a different commit message`);
    }
    const expectedIdent = `${target.author.name} <${target.author.email}> ${target.author.timestampSec} +0000`;
    if (parsed.authorLine !== expectedIdent || parsed.committerLine !== expectedIdent) {
      return conflict(existingSha, `existing branch ${branch} has a different commit author`);
    }

    const notesCommitSha = yield* inspectNotesRef(git);
    const note = yield* readNoteFromCommit(git, notesCommitSha, existingSha);
    if (note.kind === "missing") {
      return conflict(existingSha, `existing branch ${branch} is missing ${NOTES_REF} note`);
    }
    if (note.kind === "corrupt") {
      return conflict(existingSha, `existing branch ${branch}: ${note.reason}`);
    }
    const verified = yield* Effect.result(
      verifyShipStamp({
        commitMessage: parsed.message,
        noteJson: note.content,
        expectedTreeSha: target.treeSha,
        expectedRunId: target.runId,
        expectedPolicyDigest: target.expected.policyDigest ?? target.policyDigest,
        expectedBaseTreeSha: target.expected.baseTreeSha ?? target.baseTreeSha,
        expectedEnv: target.expected.env ?? target.env,
        expectedRequiredChecks: target.expected.requiredChecks,
        expectedCheckSpecDigests: target.expected.checkSpecDigests,
      }),
    );
    if (Result.isFailure(verified)) {
      return conflict(
        existingSha,
        `existing branch ${branch} failed attestation check: ${verified.failure.message}`,
      );
    }
    if (verified.success.attestationsDigest !== target.attestationsDigest) {
      return conflict(
        existingSha,
        `existing branch ${branch} has digest ${verified.success.attestationsDigest}, expected ${target.attestationsDigest}`,
      );
    }
    return {
      kind: "result",
      result: {
        status: "existing",
        commitSha: existingSha,
        branch,
        attestationsDigest: target.attestationsDigest,
      },
    } as const;
  });

const requireObjectType = (git: GitClient, sha: string, expected: "commit" | "tree") =>
  Effect.gen(function* () {
    const res = yield* Effect.result(git.text(["cat-file", "-t", sha]));
    if (Result.isFailure(res)) {
      const msg = res.failure.message;
      const missingObject =
        msg.includes("Not a valid object name") || msg.includes("could not get object info");
      return yield* fail(missingObject ? "invalid_object" : "git_failed", msg);
    }
    const actual = res.success.trim();
    if (actual !== expected) {
      return yield* fail("invalid_object", `object ${sha} is ${actual}, expected ${expected}`);
    }
  });

const snapshotInput = (options: StampCommitOptions) => {
  if (!isRecord(options) || !isRecord(options.stamp) || !isRecord(options.expected)) {
    return fail("invalid_input", "options, stamp, and expected must be objects");
  }
  const { gitDir, parentCommitSha, branchRef, allowEmpty, allowDifferentParentTree } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (
    typeof gitDir !== "string" ||
    gitDir.length === 0 ||
    hasControlChar(gitDir) ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1
  ) {
    return fail("invalid_input", "invalid gitDir or timeoutMs");
  }
  if (typeof parentCommitSha !== "string") {
    return fail("invalid_object", "parentCommitSha must be a string");
  }
  if (!isTreeSha(parentCommitSha)) {
    return fail("invalid_object", `invalid parentCommitSha '${parentCommitSha}'`);
  }
  if (branchRef !== undefined && typeof branchRef !== "string") {
    return fail("invalid_ref", "branchRef must be a string");
  }
  const rawStamp = options.stamp;
  const {
    runId,
    nodeId,
    treeSha,
    baseTreeSha,
    policyDigest,
    env: rawEnv,
    attestations,
    attestationsDigest,
    commitMessage,
    noteJson,
  } = rawStamp;
  if (
    !isRecord(rawEnv) ||
    typeof rawEnv.baseTreeSha !== "string" ||
    typeof rawEnv.toolchainDigest !== "string" ||
    typeof rawEnv.depsDigest !== "string" ||
    !Array.isArray(attestations) ||
    typeof runId !== "string" ||
    typeof nodeId !== "string" ||
    typeof treeSha !== "string" ||
    typeof baseTreeSha !== "string" ||
    typeof policyDigest !== "string" ||
    typeof attestationsDigest !== "string" ||
    typeof commitMessage !== "string" ||
    typeof noteJson !== "string"
  ) {
    return fail("invalid_input", "stamp is missing required fields");
  }
  const stampEnv: ShipStampEnv = {
    baseTreeSha: rawEnv.baseTreeSha,
    toolchainDigest: rawEnv.toolchainDigest,
    depsDigest: rawEnv.depsDigest,
  };
  const rawExpected = options.expected;
  const {
    requiredChecks,
    checkSpecDigests,
    policyDigest: expectedPolicyDigest,
    baseTreeSha: expectedBaseTreeSha,
    env: rawExpectedEnv,
  } = rawExpected;
  if (
    !Array.isArray(requiredChecks) ||
    !(requiredChecks as ReadonlyArray<unknown>).every((c) => typeof c === "string") ||
    !isRecord(checkSpecDigests)
  ) {
    return fail("invalid_input", "expected must specify requiredChecks and checkSpecDigests");
  }
  const expectedEnv =
    rawExpectedEnv === undefined
      ? undefined
      : isRecord(rawExpectedEnv)
        ? {
            baseTreeSha: rawExpectedEnv.baseTreeSha,
            toolchainDigest: rawExpectedEnv.toolchainDigest,
            depsDigest: rawExpectedEnv.depsDigest,
          }
        : null;
  if (expectedEnv === null) {
    return fail("invalid_input", "expected.env must be an object");
  }
  const rawAuthor = options.author ?? DEFAULT_AUTHOR;
  if (!isRecord(rawAuthor)) {
    return fail("invalid_input", "author must be an object");
  }
  const author: StampCommitAuthor = {
    name: rawAuthor.name,
    email: rawAuthor.email,
    timestampSec: rawAuthor.timestampSec,
  };
  let attestationsCanon: string;
  try {
    JSON.stringify(attestations);
    attestationsCanon = canonicalJson(attestations);
  } catch {
    return fail("invalid_input", "stamp.attestations is not serializable");
  }
  return Effect.succeed({
    gitDir,
    parentCommitSha,
    branchRef,
    timeoutMs,
    allowEmpty: allowEmpty === true,
    allowDifferentParentTree: allowDifferentParentTree === true,
    author,
    stamp: {
      runId,
      nodeId,
      treeSha,
      baseTreeSha,
      policyDigest,
      env: stampEnv,
      attestationsDigest,
      attestationsCanon,
      commitMessage,
      noteJson,
    },
    expected: {
      requiredChecks: [...requiredChecks],
      checkSpecDigests: Object.fromEntries(Object.entries(checkSpecDigests)),
      ...(expectedPolicyDigest === undefined ? {} : { policyDigest: expectedPolicyDigest }),
      ...(expectedBaseTreeSha === undefined ? {} : { baseTreeSha: expectedBaseTreeSha }),
      ...(expectedEnv === undefined ? {} : { env: expectedEnv }),
    } satisfies StampCommitExpected,
  });
};

/**
 * Stamps an attested tree into a sterile bare Git commit on `refs/heads/fcktory/<runId>`
 * with Git trailers and `refs/notes/fcktory` JSON via a single atomic `update-ref --stdin`
 * transaction, reusing an identical branch idempotently and returning `conflict` on divergence.
 */
export const stampCommit = (
  options: StampCommitOptions,
): Effect.Effect<StampedCommitResult, ShipStampError> =>
  Effect.gen(function* () {
    // Snapshot every field up front so concurrent caller mutations cannot cause TOCTOU drift.
    const snap = yield* snapshotInput(options);
    const verified = yield* verifyShipStamp({
      commitMessage: snap.stamp.commitMessage,
      noteJson: snap.stamp.noteJson,
      expectedTreeSha: snap.stamp.treeSha,
      expectedRunId: snap.stamp.runId,
      expectedPolicyDigest: snap.expected.policyDigest ?? snap.stamp.policyDigest,
      expectedBaseTreeSha: snap.expected.baseTreeSha ?? snap.stamp.baseTreeSha,
      expectedEnv: snap.expected.env ?? snap.stamp.env,
      expectedRequiredChecks: snap.expected.requiredChecks,
      expectedCheckSpecDigests: snap.expected.checkSpecDigests,
    });
    if (verified.attestationsDigest !== snap.stamp.attestationsDigest) {
      return yield* fail("digest_mismatch", "stamp digest disagrees with verified digest");
    }
    if (
      verified.runId !== snap.stamp.runId ||
      verified.nodeId !== snap.stamp.nodeId ||
      verified.treeSha !== snap.stamp.treeSha ||
      verified.baseTreeSha !== snap.stamp.baseTreeSha ||
      verified.policyDigest !== snap.stamp.policyDigest ||
      verified.env.baseTreeSha !== snap.stamp.env.baseTreeSha ||
      verified.env.toolchainDigest !== snap.stamp.env.toolchainDigest ||
      verified.env.depsDigest !== snap.stamp.env.depsDigest ||
      canonicalJson(verified.attestations) !== snap.stamp.attestationsCanon
    ) {
      return yield* fail(
        "subject_mismatch",
        "stamp wrapper fields disagree with verified attestation payload",
      );
    }

    const expectedRef = `${BRANCH_PREFIX}${verified.runId}`;
    const branchRef = snap.branchRef ?? expectedRef;
    const match = /^refs\/heads\/fcktory\/([^/]+)$/.exec(branchRef);
    if (!match || !isRefRunId(match[1]!) || branchRef !== expectedRef) {
      return yield* fail("invalid_ref", `branchRef must be '${expectedRef}', got '${branchRef}'`);
    }
    const branch = branchRef.slice("refs/heads/".length);
    const authorEnv = yield* validateAuthor(snap.author);
    const git = makeGit(snap.gitDir, snap.timeoutMs);

    const isBare = (yield* git.text(["rev-parse", "--is-bare-repository"])).trim();
    if (isBare !== "true") {
      return yield* fail("invalid_input", "gitDir must be a bare Git repository");
    }

    yield* requireObjectType(git, snap.parentCommitSha, "commit");
    if (verified.treeSha === EMPTY_TREE) yield* git.text(["mktree"]);
    yield* requireObjectType(git, verified.treeSha, "tree");

    const canonicalNote = canonicalJson({
      v: 1,
      runId: verified.runId,
      nodeId: verified.nodeId,
      treeSha: verified.treeSha,
      baseTreeSha: verified.baseTreeSha,
      policyDigest: verified.policyDigest,
      env: verified.env,
      attestations: verified.attestations,
      attestationsDigest: verified.attestationsDigest,
    });
    const target: FrozenStampTarget = {
      runId: verified.runId,
      treeSha: verified.treeSha,
      baseTreeSha: verified.baseTreeSha,
      policyDigest: verified.policyDigest,
      env: verified.env,
      attestationsDigest: verified.attestationsDigest,
      commitMessage: snap.stamp.commitMessage,
      noteJson: canonicalNote,
      expected: snap.expected,
      author: snap.author,
      allowEmpty: snap.allowEmpty,
      allowDifferentParentTree: snap.allowDifferentParentTree,
    };

    const existing = yield* inspectExistingRef(
      git,
      branchRef,
      branch,
      snap.parentCommitSha,
      target,
    );
    if (existing.kind === "result") return existing.result;

    const parentTreeSha = (yield* git.text(["rev-parse", `${snap.parentCommitSha}^{tree}`])).trim();
    if (parentTreeSha !== verified.baseTreeSha && !snap.allowDifferentParentTree) {
      return yield* fail(
        "subject_mismatch",
        `parent commit tree ${parentTreeSha} disagrees with stamp.baseTreeSha ${verified.baseTreeSha}`,
      );
    }
    if (parentTreeSha === verified.treeSha && !snap.allowEmpty) {
      return yield* fail(
        "invalid_object",
        `treeSha ${verified.treeSha} matches parent commit tree (empty change); pass allowEmpty to permit`,
      );
    }

    const commitSha = (yield* git.text(
      ["commit-tree", verified.treeSha, "-p", snap.parentCommitSha],
      {
        input: target.commitMessage,
        extraEnv: authorEnv,
      },
    )).trim();
    if (!isTreeSha(commitSha)) {
      return yield* fail("git_failed", `git commit-tree returned invalid SHA '${commitSha}'`);
    }
    const noteBlobSha = (yield* git.text(["hash-object", "-w", "--stdin"], {
      input: target.noteJson,
    })).trim();

    let lastTxError: ShipStampError | undefined;
    let branchLockRetries = 0;
    for (let attempt = 0; attempt < TX_CAS_ATTEMPTS; attempt += 1) {
      const oldNotesCommit = yield* inspectNotesRef(git);
      const existingEntries =
        oldNotesCommit === ""
          ? []
          : parseLsTree(yield* git.text(["ls-tree", "-r", "-z", oldNotesCommit]));
      if (
        existingEntries.some(
          (e) => (e.path === commitSha && !isRegularBlob(e)) || e.path.startsWith(`${commitSha}/`),
        )
      ) {
        return yield* fail(
          "git_failed",
          `refusing to overwrite non-regular or directory entry at note path ${commitSha}`,
        );
      }
      if (hasNonCanonicalUppercaseNote(existingEntries)) {
        return yield* fail("git_failed", `non-canonical uppercase hex entry in ${NOTES_REF}`);
      }
      const existingMatches = findGitNotes(existingEntries, commitSha);
      if (existingMatches.length > 1) {
        return yield* fail(
          "git_failed",
          `ambiguous duplicate notes in ${NOTES_REF} for commit ${commitSha}`,
        );
      }
      const existingNote = existingMatches[0];
      if (existingNote !== undefined && existingNote.sha !== noteBlobSha) {
        return yield* fail(
          "git_failed",
          `refusing to overwrite existing differing note for commit ${commitSha}`,
        );
      }

      let nextNotesCommit = oldNotesCommit;
      if (existingNote === undefined) {
        const nextEntries: ReadonlyArray<TreeEntry> = [
          ...existingEntries,
          { mode: "100644", type: "blob", sha: noteBlobSha, path: commitSha },
        ];
        const nextTreeSha = yield* buildNotesTree(git, nextEntries);
        const commitArgs =
          oldNotesCommit === ""
            ? ["commit-tree", nextTreeSha]
            : ["commit-tree", nextTreeSha, "-p", oldNotesCommit];
        nextNotesCommit = (yield* git.text(commitArgs, {
          input: "fcktory: record attestation note\n",
          extraEnv: authorEnv,
        })).trim();
      }

      const txLines = ["start", `create ${branchRef} ${commitSha}`];
      if (oldNotesCommit === "") {
        txLines.push(`create ${NOTES_REF} ${nextNotesCommit}`);
      } else if (nextNotesCommit !== oldNotesCommit) {
        txLines.push(`update ${NOTES_REF} ${nextNotesCommit} ${oldNotesCommit}`);
      } else {
        txLines.push(`verify ${NOTES_REF} ${oldNotesCommit}`);
      }
      txLines.push("commit", "");

      const tx = yield* Effect.result(
        git.text(["update-ref", "--no-deref", "--stdin"], { input: txLines.join("\n") }),
      );
      if (Result.isSuccess(tx)) {
        return {
          status: "created",
          commitSha,
          branch,
          attestationsDigest: verified.attestationsDigest,
        };
      }
      lastTxError = tx.failure;

      const after = yield* inspectExistingRef(git, branchRef, branch, snap.parentCommitSha, target);
      if (after.kind === "result") return after.result;

      // Retry on shared notes ref contention or transient branchRef lock contention.
      if (lastTxError.message.includes(NOTES_REF)) {
        yield* Effect.sleep(5 + Math.floor(Math.random() * 25));
        continue;
      }
      if (
        lastTxError.message.includes("cannot lock ref") &&
        branchLockRetries < BRANCH_LOCK_RETRIES
      ) {
        branchLockRetries += 1;
        yield* Effect.sleep(40 + Math.floor(Math.random() * 60));
        continue;
      }
      return yield* Effect.fail(lastTxError);
    }

    return yield* Effect.fail(
      lastTxError ?? new ShipStampError({ code: "git_failed", message: "atomic ref CAS failed" }),
    );
  });
