import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { Clock, Data, Effect, Exit, FileSystem, Option, Path, Schema, Stream } from "effect";
import { Digest } from "effect/crypto";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { planOf } from "../engine/plan.ts";
import { foldEvents } from "../engine/trail.ts";
import { treeFor } from "../engine/tree.ts";
import { canonicalJson } from "../ir/dsl.ts";
import type { GraphIR } from "../ir/types.ts";
import type { RunState } from "../reducer/types.ts";
import { redactSecrets, redactStrings, scanSealed } from "../sandbox/claude/secret-scan.ts";
import type { DurableEvent, GateRiskTier } from "../schema/types.ts";
import { readSnapshot } from "../store/events.ts";
import { ReadSql } from "../store/sql.ts";
import { TreeDiff, treeStoreLayer } from "../tree/store.ts";
import { isRefRunId } from "../engine/run-id.ts";
import { EMPTY_TREE, gitCommand, isTreeSha } from "../tree/git-args.ts";
import {
  CaptureCaseSchema,
  type CaptureCase,
  type CaptureCaseBody,
  type CaptureCheckObservation,
  type CaptureClassification,
  type CaptureGateObservation,
  type CaptureOverruled,
  type CapturePinRef,
} from "./schema.ts";
import { aiRolesOf, usageOf } from "./usage.ts";

type CaptureErrorKind =
  | "RunNotFound"
  | "RunNotTerminal"
  | "InvalidRunLog"
  | "InvalidCase"
  | "IntegrityMismatch"
  | "BundleIntegrityMismatch"
  | "GitFailed"
  | "OutputExists"
  | "IoError";

export class CaptureError extends Data.TaggedError("CaptureError")<{
  readonly kind: CaptureErrorKind;
  readonly message: string;
}> {}

const mkErr = (kind: CaptureErrorKind, message: string) => new CaptureError({ kind, message });
export const failCapture = (kind: CaptureErrorKind, message: string) =>
  Effect.fail(mkErr(kind, message));
const mapErr =
  (kind: CaptureErrorKind, prefix?: string) =>
  <A, E, R>(eff: Effect.Effect<A, E, R>) =>
    Effect.mapError(eff, (e) => mkErr(kind, prefix ? `${prefix}: ${String(e)}` : String(e)));

/** The one name a bundle has beside its case.json. */
const BUNDLE_FILE = "trees.bundle";
const MIB = 2 ** 20;
/** The most a case.json, a bundle and a file of trees.git may hold to be read. */
const MAX_CASE = 64 * MIB;
const MAX_BUNDLE = 1024 * MIB;
export const MAX_REFS = 64 * MIB;

/** The bytes of a regular file of `most` bytes at most; no symlink is followed, no pipe waited for. */
export const readRegularSync = (filePath: string, most: number): Buffer => {
  const fd = openSync(
    filePath,
    constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw mkErr("InvalidCase", `${filePath} is not a regular file`);
    if (stat.size > most)
      throw mkErr("InvalidCase", `${filePath} is larger than ${most / MIB} MiB`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
};

const readRegular = (filePath: string, most: number, missingKind: CaptureErrorKind) =>
  Effect.try({
    try: () => readRegularSync(filePath, most),
    catch: (error) => {
      if (error instanceof CaptureError) return error;
      const code = (error as { code?: string }).code;
      return code === "ELOOP" || code === "EMLINK"
        ? mkErr("InvalidCase", `${filePath} is a symlink and will not be followed`)
        : mkErr(missingKind, `cannot read ${filePath}: ${String(error)}`);
    },
  });

const encoder = new TextEncoder();
const sha256Hex = (bytes: Uint8Array): Effect.Effect<string> =>
  Digest.Digest.use((d) => d.digestHex(Digest.sha256, bytes)).pipe(
    Effect.orDie,
    Effect.provide(Digest.layerWebCrypto),
  );

const defineOwn = (obj: Record<string, unknown>, key: string, value: unknown): void => {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
};

/** Drops `undefined` fields, keeps `__proto__` own keys, and redacts without key collisions. */
const normalizeJson = (value: unknown, redact: boolean): unknown => {
  if (typeof value === "string") return redact ? redactSecrets(value) : value;
  if (Array.isArray(value)) return value.map((item) => normalizeJson(item, redact));
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([, v]) => v !== undefined,
    );
    const literal = redact
      ? new Set(entries.map(([k]) => k).filter((k) => redactSecrets(k) === k))
      : undefined;
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      let key = redact ? redactSecrets(k) : k;
      if (redact && key !== k && (Object.hasOwn(out, key) || literal!.has(key))) {
        let n = 1;
        while (Object.hasOwn(out, `${key}#${n}`) || literal!.has(`${key}#${n}`)) n += 1;
        key = `${key}#${n}`;
      }
      defineOwn(out, key, normalizeJson(v, redact));
    }
    return out;
  }
  return value;
};

const computeIntegrityOf = (value: unknown): Effect.Effect<string> =>
  sha256Hex(encoder.encode(canonicalJson(normalizeJson(value, false))));

const isShadow = (ev: DurableEvent) =>
  ev.scope.some((seg) => seg.kind === "par" && seg.shadow === true);
const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const classifyRun = (
  events: ReadonlyArray<DurableEvent>,
  state: RunState,
): CaptureClassification => {
  if (state.status === "cancelled") return "cancelled";
  const ports = events.flatMap((e) =>
    e.type === "gate.resolved" && !isShadow(e) ? [e.data.port] : [],
  );
  if (ports.some((p) => p === "amend" || p === "reject")) return "human_overrule";
  if (ports.some((p) => p === "pushback")) return "pushback";
  return state.status === "failed" ? "failed" : "completed";
};

/** The answers by which a human overrules the AIs. */
export const OVERRULES: ReadonlySet<string> = new Set(["amend", "reject", "pushback"]);

/** The first gate whose answer overruled the AIs, and the tree its human was looking at. */
const firstOverruled = (events: ReadonlyArray<DurableEvent>) => {
  const answer = events.find(
    (e): e is Extract<DurableEvent, { readonly type: "gate.resolved" }> =>
      e.type === "gate.resolved" && !isShadow(e) && OVERRULES.has(e.data.port),
  );
  if (answer === undefined) return undefined;
  const { gateId } = answer.data;
  const gate = events.find(
    (e): e is Extract<DurableEvent, { readonly type: "gate.opened" }> =>
      e.type === "gate.opened" && e.data.gateId === gateId,
  );
  const treeSha = gate?.data.sourceTreeSha;
  return treeSha !== undefined && isTreeSha(treeSha) ? { gateId, treeSha } : undefined;
};

const extractFinalTreeSha = (
  created: Extract<DurableEvent, { readonly type: "run.created" }>,
  runId: string,
  events: ReadonlyArray<DurableEvent>,
): string | undefined => {
  const g = created.data.graph;
  if (
    isPlain(g) &&
    isPlain(g.nodes) &&
    Array.isArray(g.edges) &&
    isPlain(g.loops) &&
    isPlain(g.pars) &&
    isPlain(g.maps) &&
    Object.keys(g.nodes).length > 0
  ) {
    try {
      const ir = g as unknown as GraphIR;
      const plan = planOf(ir, created.data.policyDigest, created.data.env, created.data.mode);
      if (plan !== undefined) {
        const st = foldEvents(runId, events);
        const sealed = Object.fromEntries(
          Object.entries(st.trail.sealed).filter(([, w]) => Object.hasOwn(ir.nodes, w.nodeId)),
        );
        const tree = treeFor(plan, { trail: { ...st.trail, sealed } }, [], "main");
        return tree === created.data.env.baseTreeSha ? undefined : tree;
      }
    } catch {
      // Legacy or incomplete graphs fall back to main-scope sealed events.
    }
  }
  let latest: string | undefined;
  for (const ev of events) {
    if (ev.type === "exec.sealed" && !isShadow(ev) && ev.data.treeSha !== undefined) {
      latest = ev.data.treeSha;
    }
  }
  return latest;
};

const findCreated = (events: ReadonlyArray<DurableEvent>, runId: string) => {
  const ev = events.find(
    (e): e is Extract<DurableEvent, { readonly type: "run.created" }> => e.type === "run.created",
  );
  return ev
    ? Effect.succeed(ev)
    : failCapture("InvalidRunLog", `run '${runId}' has no run.created event`);
};

/** Builds a deterministic, integrity-hashed `CaptureCase` from durable events and state. */
export const buildCaptureCase = (input: {
  readonly caseId: string;
  readonly capturedAt: string;
  readonly events: ReadonlyArray<DurableEvent>;
  readonly state: RunState;
  readonly pinRefs: ReadonlyArray<CapturePinRef>;
  readonly overruled?: CaptureOverruled | undefined;
  readonly bundleFile?: string | undefined;
  readonly bundleSha256?: string | undefined;
  readonly allowRaw?: boolean | undefined;
}): Effect.Effect<CaptureCase, CaptureError> =>
  Effect.gen(function* () {
    const created = yield* findCreated(input.events, input.state.runId);
    const redacted = input.allowRaw !== true;
    const opened = new Map<
      string,
      {
        readonly nodeId: string | null;
        readonly sourceTreeSha?: string;
        readonly riskTier?: GateRiskTier;
      }
    >();
    const checks: Array<CaptureCheckObservation> = [];
    const gates: Array<CaptureGateObservation> = [];
    let lastFailed: Extract<DurableEvent, { readonly type: "run.failed" }> | undefined;

    for (const ev of input.events) {
      if (isShadow(ev)) continue;
      if (ev.type === "check.finished") {
        checks.push({
          nodeId: ev.nodeId ?? "",
          checkId: ev.data.checkId,
          status: ev.data.status,
          covers: ev.data.covers,
        });
      } else if (ev.type === "gate.opened") {
        opened.set(ev.data.gateId, {
          nodeId: ev.nodeId ?? null,
          sourceTreeSha: ev.data.sourceTreeSha,
          riskTier: ev.data.risk?.tier,
        });
      } else if (ev.type === "gate.resolved") {
        const meta = opened.get(ev.data.gateId);
        gates.push({
          gateId: ev.data.gateId,
          nodeId: ev.nodeId ?? meta?.nodeId ?? null,
          port: ev.data.port,
          selectedKey: ev.data.selectedKey,
          comment: ev.data.comment,
          sourceTreeSha: meta?.sourceTreeSha,
          riskTier: meta?.riskTier,
        });
      } else if (ev.type === "run.failed") {
        lastFailed = ev;
      }
    }

    const body = normalizeJson(
      {
        v: 1 as const,
        caseId: input.caseId,
        capturedAt: input.capturedAt,
        sourceRunId: input.state.runId,
        classification: classifyRun(input.events, input.state),
        redacted,
        baseTreeSha: created.data.env.baseTreeSha,
        finalTreeSha: extractFinalTreeSha(created, input.state.runId, input.events),
        pinRefs: input.pinRefs,
        bundleFile: input.bundleFile,
        bundleSha256: input.bundleSha256,
        graph: created.data.graph,
        cast: created.data.cast,
        policy: created.data.policy,
        policyDigest: created.data.policyDigest,
        env: created.data.env,
        instructions: created.data.instructions,
        review: created.data.review,
        usage: usageOf(input.events, aiRolesOf(created.data.graph)),
        overruled: input.overruled,
        observations: {
          failure: lastFailed?.data.failure ?? input.state.failure ?? undefined,
          failureCause: lastFailed?.data.cause,
          checks,
          gates,
          finalStatus: input.state.status,
          asOfSeq: input.state.asOfSeq,
        },
      },
      redacted,
    ) as CaptureCaseBody;
    return { ...body, integritySha256: yield* computeIntegrityOf(body) };
  });

/** Decodes `raw` strictly against `CaptureCaseSchema` and verifies `integritySha256`. */
export const verifyCaptureCase = (raw: unknown): Effect.Effect<CaptureCase, CaptureError> =>
  Effect.gen(function* () {
    if (!isPlain(raw))
      return yield* failCapture("InvalidCase", "capture case must be a JSON object");
    const decoded = yield* Schema.decodeUnknownEffect(CaptureCaseSchema)(raw, {
      onExcessProperty: "error",
    }).pipe(Effect.mapError((e) => mkErr("InvalidCase", `invalid capture case: ${e.message}`)));
    if (decoded.bundleFile !== undefined) {
      // Any other name is of a file the case has no business with (M4-4c-2 audit B2).
      if (decoded.bundleFile !== BUNDLE_FILE) {
        return yield* failCapture("InvalidCase", `bundleFile is not '${BUNDLE_FILE}'`);
      }
      if (decoded.bundleSha256 === undefined) {
        return yield* failCapture("InvalidCase", "bundleFile is set without bundleSha256");
      }
    } else if (decoded.bundleSha256 !== undefined) {
      return yield* failCapture("InvalidCase", "bundleSha256 is set without bundleFile");
    }
    const rawBody: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw)) if (k !== "integritySha256") defineOwn(rawBody, k, v);
    const expected = yield* computeIntegrityOf(rawBody);
    if (expected !== decoded.integritySha256) {
      return yield* failCapture(
        "IntegrityMismatch",
        `integritySha256 mismatch (expected ${expected}, got ${decoded.integritySha256})`,
      );
    }
    return decoded;
  });

const COMMIT_ENV: Readonly<Record<string, string>> = {
  GIT_AUTHOR_NAME: "fcktory",
  GIT_AUTHOR_EMAIL: "fcktory@local",
  GIT_AUTHOR_DATE: "1970-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "fcktory",
  GIT_COMMITTER_EMAIL: "fcktory@local",
  GIT_COMMITTER_DATE: "1970-01-01T00:00:00Z",
};

export const runGit = (
  gitDir: string,
  args: ReadonlyArray<string>,
  opts?: { readonly extraEnv?: Readonly<Record<string, string>>; readonly timeoutMs?: number },
): Effect.Effect<string, CaptureError, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spec = gitCommand({ gitDir }, args);
      const handle = yield* mapErr("GitFailed")(
        spawner.spawn(
          ChildProcess.make("git", [...spec.args], {
            env: { ...spec.env, ...opts?.extraEnv },
            extendEnv: false,
            stdin: "ignore",
          }),
        ),
      );
      const [stdout, stderr, exitCode] = yield* mapErr("GitFailed")(
        Effect.all(
          [
            Stream.mkString(Stream.decodeText(handle.stdout)),
            Stream.mkString(Stream.decodeText(handle.stderr)),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        ),
      );
      if (Number(exitCode) !== 0) {
        return yield* failCapture(
          "GitFailed",
          `git ${args[0] ?? ""} failed (${exitCode}): ${stderr.trim() || stdout.trim()}`,
        );
      }
      return stdout;
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: opts?.timeoutMs ?? 30_000,
      orElse: () => failCapture("GitFailed", `git ${args[0] ?? ""} timed out`),
    }),
  );

const requireTree = (gitDir: string, sha: string, label: string) =>
  Effect.gen(function* () {
    if (!isTreeSha(sha))
      return yield* failCapture("GitFailed", `${label} is not a git SHA: ${sha}`);
    if (sha === EMPTY_TREE) yield* runGit(gitDir, ["mktree"]);
    const type = (yield* mapErr(
      "GitFailed",
      `${label} (${sha}) not found in ${gitDir}`,
    )(runGit(gitDir, ["cat-file", "-t", sha]))).trim();
    if (type !== "tree")
      return yield* failCapture("GitFailed", `${label} (${sha}) is ${type}, not tree`);
  });

const pinTree = (gitDir: string, refName: string, treeSha: string) =>
  runGit(gitDir, ["update-ref", "--no-deref", refName, treeSha, ""]).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        const existing = yield* runGit(gitDir, [
          "for-each-ref",
          "--format=%(refname)%00%(symref)%00%(objectname)",
          refName,
        ]).pipe(Effect.mapError(() => error));
        if (existing !== `${refName}\0\0${treeSha}\n`) return yield* error;
      }),
    ),
  );

const sanitizeRefId = (caseId: string): Effect.Effect<string> =>
  isRefRunId(caseId)
    ? Effect.succeed(caseId)
    : Effect.map(sha256Hex(encoder.encode(caseId)), (hash) => {
        const cleaned = caseId
          .replace(/[^A-Za-z0-9._-]+/g, "-")
          .replace(/\.+/g, "-")
          .replace(/^[.-]+|[.-]+$/g, "")
          .slice(0, 100);
        return `${cleaned || "capture"}-${hash.slice(0, 12)}`;
      });

const writeExclusive0600 = (filePath: string, data: string | Uint8Array, ownFiles: Array<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* Effect.try({
      try: () => {
        const fd = openSync(
          filePath,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
          0o600,
        );
        ownFiles.push(filePath);
        try {
          writeFileSync(fd, data);
        } finally {
          closeSync(fd);
        }
      },
      catch: (e) =>
        (e as { code?: string }).code === "EEXIST"
          ? mkErr("OutputExists", `output file already exists: ${filePath}`)
          : mkErr("IoError", String(e)),
    });
    yield* mapErr("IoError")(fs.chmod(filePath, 0o600));
  });

/** The most bytes of an overruled tree's changes that are searched, as a seal has it. */
const SCAN_MAX_BYTES = 64 * MIB;

/** The longest line whose hiding characters are taken out: each of them costs memory. */
const HIDING_LINE = 2 * MIB;

/** The most text with hiding characters, of a whole tree: about a second of work for each MiB. */
const HIDING_TOTAL = 8 * MIB;

/**
 * Whether a secret is in one of `contents` (files' bytes, one a character) once what hides is
 * taken out: the NULs of UTF-16, or a zero-width space within a token. The seal's own search
 * takes the text as it is, and a tree nobody approved may leave for good (M4-4c-2 audit S2).
 */
const hiddenSecret = (contents: ReadonlyArray<string>): boolean => {
  let total = 0;
  const lines = contents.flatMap((content) =>
    Buffer.from(content, "latin1")
      .toString("utf8")
      .split("\n")
      .filter((line) => {
        if (!/[^\P{Cc}\t\r]|\p{Cf}/u.test(line)) return false;
        if (line.length > HIDING_LINE) throw new Error("a line of it is too long to search");
        total += line.length;
        if (total > HIDING_TOTAL) throw new Error("it has too much hidden text to search");
        return true;
      }),
  );
  return lines.some((line) => redactStrings(line, []) !== line);
};

/**
 * Why the overruled tree stays out of the bundle, if it does. A human turned it down, maybe for
 * what is in it, and a later round may have removed that: until M4-4c-2 only the base and the
 * final tree ever left. So its changes are searched like a seal's, and one doubt keeps it in.
 */
const overruledProblem = (gitDir: string, baseTreeSha: string, treeSha: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const scratch = yield* mapErr("IoError")(fs.makeTempDirectoryScoped());
      const findings = yield* Effect.gen(function* () {
        const files = yield* (yield* TreeDiff).changedFiles(baseTreeSha, treeSha, SCAN_MAX_BYTES);
        const changedPaths = files.map(({ path }) => path);
        const found = scanSealed({
          files,
          changedPaths,
          protectedPaths: [],
          knownSecrets: [],
          submission: undefined,
        }).flatMap((f) => (f.kind === "secret" ? [f.rule] : []));
        const hidden = yield* Effect.try({
          try: () =>
            hiddenSecret(files.map(({ content }) => content)) ||
            changedPaths.some((path) => redactStrings(path, []) !== path),
          catch: (error) => mkErr("InvalidCase", (error as Error).message),
        });
        return [...found, ...(hidden ? ["behind characters that hide"] : [])];
      }).pipe(Effect.provide(treeStoreLayer({ gitDir, scratch })));
      const rules = new Set(findings);
      return rules.size === 0
        ? undefined
        : `it may hold a secret (${[...rules].sort().join(", ")})`;
    }),
  ).pipe(Effect.catch((error) => Effect.succeed(`it cannot be searched: ${error.message}`)));

const pinAndBundleTrees = (opts: {
  readonly treesDir: string;
  readonly caseId: string;
  readonly baseTreeSha: string;
  readonly finalTreeSha?: string | undefined;
  readonly hasDistinctFinal: boolean;
  /** A tree besides the base and the final one; `bundled` says whether it may leave. */
  readonly overruled?: { readonly treeSha: string; readonly bundled: boolean } | undefined;
  readonly bundle: boolean;
  readonly outDir: string;
  readonly ownFiles: Array<string>;
  readonly gitTimeoutMs: number;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const refId = yield* sanitizeRefId(opts.caseId);
    const pinRefs: Array<CapturePinRef> = [
      { ref: `refs/fcktory/pins/${refId}/1`, treeSha: opts.baseTreeSha },
    ];
    yield* pinTree(opts.treesDir, pinRefs[0]!.ref, opts.baseTreeSha);
    if (opts.hasDistinctFinal && opts.finalTreeSha !== undefined) {
      const ref = `refs/fcktory/pins/${refId}/2`;
      yield* pinTree(opts.treesDir, ref, opts.finalTreeSha);
      pinRefs.push({ ref, treeSha: opts.finalTreeSha });
    }
    if (opts.overruled !== undefined) {
      const ref = `refs/fcktory/pins/${refId}/3`;
      yield* pinTree(opts.treesDir, ref, opts.overruled.treeSha);
      pinRefs.push({ ref, treeSha: opts.overruled.treeSha });
    }
    if (!opts.bundle) return { pinRefs };

    const bundleFile = BUNDLE_FILE;
    const bundlePath = path.join(opts.outDir, bundleFile);
    const bundleBytes = yield* Effect.scoped(
      Effect.gen(function* () {
        const stageDir = yield* mapErr("IoError")(fs.makeTempDirectoryScoped());
        const stagedBundle = path.join(stageDir, bundleFile);
        yield* runGit(stageDir, ["init", "--bare", "--quiet", "--object-format=sha1", stageDir]);
        yield* mapErr("IoError")(
          fs.writeFileString(
            path.join(stageDir, "objects", "info", "alternates"),
            `${path.join(opts.treesDir, "objects")}\n`,
          ),
        );
        const commitTree = (tree: string, msg: string, parent?: string) =>
          Effect.map(
            runGit(stageDir, ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", msg], {
              extraEnv: COMMIT_ENV,
            }),
            (out) => out.trim(),
          );
        const baseRef = `refs/fcktory/captures/${refId}/base`;
        const finalRef = `refs/fcktory/captures/${refId}/final`;
        const refs = [baseRef];
        const baseCommit = yield* commitTree(
          opts.baseTreeSha,
          `fcktory capture base ${opts.caseId}`,
        );
        yield* runGit(stageDir, ["update-ref", baseRef, baseCommit]);
        if (opts.hasDistinctFinal && opts.finalTreeSha !== undefined) {
          const finalCommit = yield* commitTree(
            opts.finalTreeSha,
            `fcktory capture final ${opts.caseId}`,
            baseCommit,
          );
          yield* runGit(stageDir, ["update-ref", finalRef, finalCommit]);
          refs.push(finalRef);
        }
        if (opts.overruled?.bundled === true) {
          const ref = `refs/fcktory/captures/${refId}/overruled`;
          const commit = yield* commitTree(
            opts.overruled.treeSha,
            `fcktory capture overruled ${opts.caseId}`,
            baseCommit,
          );
          yield* runGit(stageDir, ["update-ref", ref, commit]);
          refs.push(ref);
        }
        yield* runGit(stageDir, ["bundle", "create", stagedBundle, ...refs], {
          timeoutMs: opts.gitTimeoutMs,
        });
        // One nobody could read again is no use to anybody.
        return yield* readRegular(stagedBundle, MAX_BUNDLE, "IoError");
      }),
    );
    yield* writeExclusive0600(bundlePath, bundleBytes, opts.ownFiles);
    const bundleSha256 = yield* sha256Hex(bundleBytes);
    return { pinRefs, bundleFile, bundleSha256, bundlePath };
  });

const loadRun = (runId: string) =>
  ReadSql.use((sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const snap = yield* readSnapshot(runId);
        if (Option.isNone(snap)) return undefined;
        const rows = yield* sql<{ envelope: string }>`
          SELECT envelope_json AS envelope FROM events
          WHERE run_id = ${runId} AND seq <= ${snap.value.asOfSeq} ORDER BY seq`;
        return {
          state: snap.value.state,
          events: rows.map((r) => JSON.parse(r.envelope) as DurableEvent),
        };
      }),
    ),
  );

/** What only a later capture writes, or what depends on where the case was made. */
const NOT_COMPARED = new Set(["integritySha256", "usage", "overruled"]);

/**
 * The log of the very run a case was captured from, when this database has it: capturing it
 * again must give the same case. Another factory's run may have its id and even its graph
 * (M4-4c-2 audit B3), and any doubt is a no.
 */
export const logOfCase = (captureCase: CaptureCase) =>
  Effect.gen(function* () {
    const loaded = yield* loadRun(captureCase.sourceRunId);
    if (loaded === undefined) return undefined;
    const again = yield* Effect.option(
      buildCaptureCase({
        ...loaded,
        caseId: captureCase.caseId,
        capturedAt: captureCase.capturedAt,
        pinRefs: captureCase.pinRefs,
        bundleFile: captureCase.bundleFile,
        bundleSha256: captureCase.bundleSha256,
        allowRaw: !captureCase.redacted,
      }),
    );
    const compared = (one: CaptureCase) =>
      canonicalJson(
        Object.fromEntries(
          Object.entries(normalizeJson(one, false) as object).filter(
            // `review` came with M4-4c-2, as `usage` did; a case that has it is held to it.
            ([key]) =>
              !NOT_COMPARED.has(key) && (key !== "review" || captureCase.review !== undefined),
          ),
        ),
      );
    return Option.isSome(again) && compared(again.value) === compared(captureCase)
      ? loaded.events
      : undefined;
  });

/** Captures a terminal Run from SQLite (and optional `trees.git`) into a portable directory. */
export const captureRunToDirectory = (options: {
  readonly runId: string;
  readonly outDir: string;
  readonly treesDir?: string | undefined;
  readonly treesDirExplicit?: boolean | undefined;
  readonly caseId?: string | undefined;
  readonly bundle?: boolean | undefined;
  readonly allowRaw?: boolean | undefined;
  readonly capturedAt?: string | undefined;
  readonly gitTimeoutMs?: number | undefined;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const loaded = yield* mapErr("IoError")(loadRun(options.runId));
    if (loaded === undefined)
      return yield* failCapture("RunNotFound", `run '${options.runId}' not found`);
    const { state, events } = loaded;
    if (state.status !== "completed" && state.status !== "failed" && state.status !== "cancelled") {
      return yield* failCapture(
        "RunNotTerminal",
        `run '${options.runId}' is still '${state.status}'; capture requires a terminal run`,
      );
    }
    const created = yield* findCreated(events, options.runId);
    const outDir = path.resolve(options.outDir);
    if (yield* fs.exists(outDir).pipe(Effect.catch(() => Effect.succeed(false)))) {
      if ((yield* mapErr("IoError")(fs.stat(outDir))).type !== "Directory") {
        return yield* failCapture(
          "OutputExists",
          `output path already exists as a file: ${outDir}`,
        );
      }
      if ((yield* mapErr("IoError")(fs.readDirectory(outDir))).length > 0) {
        return yield* failCapture("OutputExists", `output directory is not empty: ${outDir}`);
      }
    }

    const finalTreeSha = extractFinalTreeSha(created, options.runId, events);
    const mustTrees = options.treesDirExplicit === true || created.data.mode === "live";
    const resolvedTrees =
      options.treesDir === undefined ? undefined : path.resolve(options.treesDir);
    let treesEnabled = false;
    let hasDistinctFinal = false;
    const turnedDown = firstOverruled(events);
    let overruled = turnedDown === undefined ? undefined : { ...turnedDown, bundled: false };
    // Pinned and bundled on its own only when neither the base nor the final tree is it.
    let ownOverruled = false;
    let warning: string | undefined;

    if (resolvedTrees === undefined) {
      if (mustTrees)
        return yield* failCapture("GitFailed", "trees.git is required for live run capture");
      if (options.bundle !== false)
        warning = "skipped git pin/bundle: no trees.git path for simulate run";
    } else if (!(yield* fs.exists(resolvedTrees).pipe(Effect.catch(() => Effect.succeed(false))))) {
      if (mustTrees)
        return yield* failCapture("GitFailed", `trees store not found at ${resolvedTrees}`);
      warning = `skipped git pin/bundle: simulate run has no trees.git at ${resolvedTrees}`;
    } else if (!isTreeSha(created.data.env.baseTreeSha) && !mustTrees) {
      warning = `skipped git pin/bundle: simulate run uses synthetic baseTreeSha '${created.data.env.baseTreeSha}'`;
    } else {
      yield* requireTree(resolvedTrees, created.data.env.baseTreeSha, "baseTreeSha");
      hasDistinctFinal =
        finalTreeSha !== undefined && finalTreeSha !== created.data.env.baseTreeSha;
      if (hasDistinctFinal && finalTreeSha !== undefined) {
        yield* requireTree(resolvedTrees, finalTreeSha, "finalTreeSha");
      }
      treesEnabled = true;
      if (overruled !== undefined) {
        const { gateId, treeSha } = overruled;
        const base = created.data.env.baseTreeSha;
        const kept = treeSha === base || (hasDistinctFinal && treeSha === finalTreeSha);
        const missing = kept
          ? undefined
          : yield* requireTree(resolvedTrees, treeSha, "the overruled tree").pipe(
              Effect.as(undefined),
              Effect.catch((error) => Effect.succeed(error.message)),
            );
        ownOverruled = !kept && missing === undefined;
        const problem =
          missing ??
          (ownOverruled && options.bundle !== false
            ? yield* overruledProblem(resolvedTrees, base, treeSha)
            : undefined);
        overruled = {
          ...overruled,
          bundled: options.bundle !== false && problem === undefined,
        };
        if (problem !== undefined) {
          warning = `left the tree overruled at gate '${gateId}' out of the bundle: ${problem}`;
        }
      }
    }

    // Create parent dirs recursively (0700), then atomically claim outDir with non-recursive mkdir.
    yield* mapErr("IoError")(
      fs.makeDirectory(path.dirname(outDir), { recursive: true, mode: 0o700 }),
    );
    const createdOutDir = yield* Effect.try({
      try: () => {
        try {
          mkdirSync(outDir, 0o700);
          return true;
        } catch (e) {
          if ((e as { code?: string }).code === "EEXIST") return false;
          throw e;
        }
      },
      catch: (e) => mkErr("IoError", String(e)),
    });
    if (!createdOutDir) {
      if ((yield* mapErr("IoError")(fs.stat(outDir))).type !== "Directory") {
        return yield* failCapture(
          "OutputExists",
          `output path already exists as a file: ${outDir}`,
        );
      }
      if ((yield* mapErr("IoError")(fs.readDirectory(outDir))).length > 0) {
        return yield* failCapture("OutputExists", `output directory is not empty: ${outDir}`);
      }
    }
    yield* mapErr("IoError")(fs.chmod(outDir, 0o700));

    const ownFiles: Array<string> = [];
    return yield* Effect.gen(function* () {
      const caseId = options.caseId ?? `case-${options.runId}`;
      const treeExport: {
        readonly pinRefs: ReadonlyArray<CapturePinRef>;
        readonly bundleFile?: string;
        readonly bundleSha256?: string;
        readonly bundlePath?: string;
      } = !treesEnabled
        ? { pinRefs: [] }
        : yield* pinAndBundleTrees({
            treesDir: resolvedTrees!,
            caseId,
            baseTreeSha: created.data.env.baseTreeSha,
            finalTreeSha,
            hasDistinctFinal,
            overruled: ownOverruled ? overruled : undefined,
            bundle: options.bundle !== false,
            outDir,
            ownFiles,
            gitTimeoutMs: options.gitTimeoutMs ?? 120_000,
          });
      const captureCase = yield* buildCaptureCase({
        caseId,
        capturedAt: options.capturedAt ?? new Date(yield* Clock.currentTimeMillis).toISOString(),
        events,
        state,
        pinRefs: treeExport.pinRefs,
        overruled,
        bundleFile: treeExport.bundleFile,
        bundleSha256: treeExport.bundleSha256,
        allowRaw: options.allowRaw,
      });
      const caseFile = path.join(outDir, "case.json");
      yield* writeExclusive0600(caseFile, `${JSON.stringify(captureCase, null, 2)}\n`, ownFiles);
      return {
        caseFile,
        ...(treeExport.bundlePath !== undefined ? { bundlePath: treeExport.bundlePath } : {}),
        warnings: warning !== undefined ? [warning] : ([] as ReadonlyArray<string>),
        captureCase,
      };
    }).pipe(
      Effect.onExit((exit) =>
        Exit.isFailure(exit)
          ? Effect.sync(() => {
              for (const f of ownFiles) {
                try {
                  rmSync(f, { force: true });
                } catch {}
              }
              // Non-recursive rmdir removes outDir only when we created it and it is empty,
              // never deleting a concurrent winner's files.
              if (createdOutDir) {
                try {
                  rmdirSync(outDir);
                } catch {}
              }
            })
          : Effect.void,
      ),
    );
  });

/** The refs a bundle's header names; git reads the rest once it is taken in. */
const bundleRefsOf = (bytes: Buffer): ReadonlyArray<string> => {
  const end = bytes.indexOf("\n\n");
  const [first, ...lines] = bytes.subarray(0, Math.max(0, end)).toString("latin1").split("\n");
  return first !== undefined && /^# v[23] git bundle$/.test(first)
    ? lines.flatMap((line) => /^[0-9a-f]{40,64} (\S+)$/.exec(line)?.[1] ?? [])
    : [];
};

/**
 * Reads and verifies a saved `case.json` and, when present, its sibling `trees.bundle`: `bundle`
 * is what was checked, for the file may be another by the time it is used.
 */
export const readCaptureFile = (caseJsonPath: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const resolved = path.resolve(caseJsonPath);
    const bytes = yield* readRegular(resolved, MAX_CASE, "IoError");
    const raw = yield* Effect.try({
      try: () => JSON.parse(bytes.toString("utf8")) as unknown,
      catch: () => mkErr("InvalidCase", `${resolved} is not valid JSON`),
    });
    const captureCase = yield* verifyCaptureCase(raw);
    if (captureCase.bundleFile === undefined) return { captureCase };
    const bundle = yield* readRegular(
      path.join(path.dirname(resolved), captureCase.bundleFile),
      MAX_BUNDLE,
      "BundleIntegrityMismatch",
    );
    const actualSha = yield* sha256Hex(bundle);
    if (actualSha !== captureCase.bundleSha256) {
      return yield* failCapture(
        "BundleIntegrityMismatch",
        `bundle SHA-256 mismatch: ${BUNDLE_FILE} is not the one the case was captured with`,
      );
    }
    return { captureCase, bundle, bundleRefs: bundleRefsOf(bundle) };
  });

/** Verifies a saved `case.json` and, when present, its sibling `trees.bundle` SHA-256. */
export const verifyCaptureFile = (caseJsonPath: string) =>
  Effect.map(readCaptureFile(caseJsonPath), ({ captureCase, bundleRefs }) => ({
    ok: true as const,
    caseId: captureCase.caseId,
    sourceRunId: captureCase.sourceRunId,
    classification: captureCase.classification,
    integritySha256: captureCase.integritySha256,
    bundleVerified: bundleRefs !== undefined,
  }));
