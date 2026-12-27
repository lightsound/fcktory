import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Effect, Schema } from "effect";
import type { CliError } from "effect/cli";
import { messageOf, refuse } from "../spec/spec-parts.ts";
import { canonicalJson } from "../ir/dsl.ts";
import { isCleanAbsolute } from "../sandbox/spec.ts";
import { inline, unhidden } from "../surface/name.ts";
import { isRefRunId } from "../tree/git-args.ts";
import { writeDurably } from "./cloud/durable.ts";
import type { Recipe, RecipeKind } from "./kit.ts";
import { decodeRecipe, isBuiltInRecipe, recipeDigest } from "./recipe.ts";
import { decodeDoRequest, type DoRequest } from "./request.ts";
import { decodeResolvedDoSettings, type ResolvedDoSettings } from "./settings.ts";
import { buildDoSpec, validateDoSpec, type DoSpecFile } from "./spec.ts";

/*
 * Persists validated `fcktory do plan` snapshots to `<home>/plans/<planId>/plan.json` (0700 dirs,
 * 0600 file via atomic rename) and verifies schema + spec SHA-256 integrity on read.
 */

const PLAN_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SHA1_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_PLAN_BYTES = 16 * 2 ** 20;

interface DoPlanWorkflow {
  readonly name: string;
  readonly digest: string;
  readonly recipe: Recipe;
}

export interface DoPlanRecord {
  readonly version: 1;
  readonly planId: string;
  readonly createdAt: string;
  readonly request: DoRequest;
  readonly settings: ResolvedDoSettings;
  readonly spec: DoSpecFile;
  readonly workflow?: DoPlanWorkflow;
  readonly worktreeRoot: string;
  readonly repoRoot: string;
  readonly baseCommitSha: string;
  readonly baseTreeSha: string;
  readonly runId: string;
  readonly summary: string;
  readonly askBeforeStart: boolean;
  readonly specSha256: string;
}

/** Builds the persisted `workflow` metadata for a custom recipe (`undefined` for built-ins). */
export const planWorkflowOf = (recipe: Recipe | undefined): DoPlanWorkflow | undefined =>
  recipe === undefined || isBuiltInRecipe(recipe)
    ? undefined
    : { name: recipe.name, digest: recipeDigest(recipe), recipe };

const isValidPlanId = (planId: string): boolean => PLAN_ID_RE.test(planId) && isRefRunId(planId);

/** Short, time-ordered, git-ref-safe identifier for a saved plan. */
export const createPlanId = (): string =>
  `p-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;

/** Canonical SHA-256 hex digest of a resolved `do` spec. */
export const specSha256Of = (spec: DoSpecFile): string =>
  createHash("sha256").update(canonicalJson(spec)).digest("hex");

const CleanAbsPath = Schema.String.check(
  Schema.makeFilter((p) => (isCleanAbsolute(p) ? undefined : "must be a clean absolute path")),
);

const RawPlanWorkflowSchema = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1)),
  digest: Schema.String.check(Schema.isPattern(SHA256_RE)),
  recipe: Schema.Unknown,
});

const RawPlanSchema = Schema.Struct({
  version: Schema.Literal(1),
  planId: Schema.String.check(
    Schema.makeFilter((id) => (isValidPlanId(id) ? undefined : "invalid planId")),
  ),
  createdAt: Schema.String.check(Schema.isMinLength(1)),
  request: Schema.Unknown,
  settings: Schema.Record(Schema.String, Schema.Unknown),
  spec: Schema.Record(Schema.String, Schema.Unknown),
  workflow: Schema.optional(RawPlanWorkflowSchema),
  worktreeRoot: CleanAbsPath,
  repoRoot: CleanAbsPath,
  baseCommitSha: Schema.String.check(Schema.isPattern(SHA1_RE)),
  baseTreeSha: Schema.String.check(Schema.isPattern(SHA1_RE)),
  runId: Schema.String.check(
    Schema.makeFilter((id) => (isRefRunId(id) ? undefined : "invalid runId")),
  ),
  summary: Schema.String,
  askBeforeStart: Schema.Boolean,
  specSha256: Schema.String.check(Schema.isPattern(SHA256_RE)),
});

const validatePlanWorkflow = (
  rawWorkflow: { readonly name: string; readonly digest: string; readonly recipe: unknown },
  expectedKind: RecipeKind,
  where: string,
): Effect.Effect<DoPlanWorkflow, CliError.UserError> =>
  Effect.gen(function* () {
    const recipe = yield* decodeRecipe(rawWorkflow.recipe, `${where}.workflow.recipe`);
    if (rawWorkflow.name !== recipe.name) {
      return yield* refuse(
        `${inline(where)} の workflow.name (${inline(rawWorkflow.name)}) が recipe.name (${inline(recipe.name)}) と一致しません`,
      );
    }
    if (recipe.kind !== expectedKind) {
      return yield* refuse(
        `${inline(where)} の workflow.recipe.kind (${recipe.kind}) が request.flow (${expectedKind}) と一致しません`,
      );
    }
    const actualDigest = recipeDigest(recipe);
    if (rawWorkflow.digest !== actualDigest) {
      return yield* refuse(`${inline(where)} の workflow.digest が recipe の中身と一致しません`);
    }
    return { name: rawWorkflow.name, digest: rawWorkflow.digest, recipe };
  });

const ensureDir0700NoSymlink = (dir: string): void => {
  const missing: Array<string> = [];
  for (let at = dir; !existsSync(at); at = dirname(at)) missing.unshift(at);
  for (const made of missing) {
    mkdirSync(made);
    chmodSync(made, 0o700);
  }
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`${dir} is not a real directory`);
  }
};

const writeAtomic0600 = (file: string, content: string): void => {
  const dir = dirname(file);
  const tmp = join(dir, `.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
};

export interface DoExitAnswer {
  readonly decision: "approve" | "discard";
  readonly subjectSha: string;
  readonly policyDigest: string;
  readonly comment?: string;
  readonly answeredAt: string;
}

interface DoExitRecord {
  readonly version: 1;
  readonly planId: string;
  readonly runId: string;
  readonly subjectSha: string;
  readonly policyDigest: string;
  readonly reasons: ReadonlyArray<string>;
  readonly askedAt: string;
  readonly answer?: DoExitAnswer;
}

const SUBJECT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

const ExitAnswerSchema = Schema.Struct({
  decision: Schema.Literals(["approve", "discard"]),
  subjectSha: Schema.String.check(Schema.isPattern(SUBJECT_SHA_RE)),
  policyDigest: Schema.String.check(Schema.isPattern(SHA256_RE)),
  comment: Schema.optional(Schema.String.check(Schema.isMaxLength(4_000))),
  answeredAt: Schema.String.check(Schema.isMinLength(1)),
});

const ExitRecordSchema = Schema.Struct({
  version: Schema.Literal(1),
  planId: Schema.String.check(
    Schema.makeFilter((id) => (isValidPlanId(id) ? undefined : "invalid planId")),
  ),
  runId: Schema.String.check(
    Schema.makeFilter((id) => (isRefRunId(id) ? undefined : "invalid runId")),
  ),
  subjectSha: Schema.String.check(Schema.isPattern(SUBJECT_SHA_RE)),
  policyDigest: Schema.String.check(Schema.isPattern(SHA256_RE)),
  reasons: Schema.Array(Schema.String),
  askedAt: Schema.String.check(Schema.isMinLength(1)),
  answer: Schema.optional(ExitAnswerSchema),
});

/** Reads `<home>/plans/<planId>/exit.json` if present, validating schema and planId. */
export const readDoExit = (
  home: string,
  planId: string,
): Effect.Effect<DoExitRecord | undefined, CliError.UserError> =>
  Effect.gen(function* () {
    if (!isValidPlanId(planId)) return yield* refuse(`不正な planId です: ${inline(planId)}`);
    const file = join(home, "plans", planId, "exit.json");
    if (!existsSync(file)) return undefined;
    const text = yield* Effect.try({
      try: () => readRegularNoFollow(file),
      catch: (error) =>
        refuse(`出口の記録を読めません (${inline(file)}): ${messageOf(error)}`, error),
    });
    const raw = yield* Effect.try({
      try: () => JSON.parse(text) as unknown,
      catch: (error) => refuse(`出口の記録が JSON ではありません (${inline(file)})`, error),
    });
    const decoded = yield* Schema.decodeUnknownEffect(ExitRecordSchema, {
      onExcessProperty: "error",
    })(raw).pipe(
      Effect.mapError((error) =>
        refuse(
          `出口の記録の形式が不正です: ${error.message}`.split("\n").map(unhidden).join("\n"),
          error,
        ),
      ),
    );
    if (decoded.planId !== planId) {
      return yield* refuse(`出口の記録の planId (${inline(decoded.planId)}) が一致しません`);
    }
    return decoded;
  });

/** Atomically saves `<home>/plans/<planId>/exit.json` (0700 dirs, 0600 file). */
export const saveDoExit = (
  home: string,
  record: DoExitRecord,
): Effect.Effect<string, CliError.UserError> =>
  Effect.gen(function* () {
    if (!isValidPlanId(record.planId)) {
      return yield* refuse(`不正な planId です: ${inline(record.planId)}`);
    }
    return yield* Effect.try({
      try: () => {
        ensureDir0700NoSymlink(home);
        ensureDir0700NoSymlink(join(home, "plans"));
        const planDir = join(home, "plans", record.planId);
        ensureDir0700NoSymlink(planDir);
        const target = join(planDir, "exit.json");
        writeAtomic0600(target, `${JSON.stringify(record, null, 2)}\n`);
        return target;
      },
      catch: (error) => refuse(`出口の記録の保存に失敗しました: ${messageOf(error)}`, error),
    });
  });

/** Atomically writes `<home>/plans/<planId>/report.md` (0700 dirs, 0600 file). */
export const writeDoReportFile = (
  home: string,
  planId: string,
  content: string,
): Effect.Effect<string, CliError.UserError> =>
  Effect.gen(function* () {
    if (!isValidPlanId(planId)) return yield* refuse(`不正な planId です: ${inline(planId)}`);
    return yield* Effect.try({
      try: () => {
        ensureDir0700NoSymlink(home);
        ensureDir0700NoSymlink(join(home, "plans"));
        const planDir = join(home, "plans", planId);
        ensureDir0700NoSymlink(planDir);
        const target = join(planDir, "report.md");
        writeAtomic0600(target, content.endsWith("\n") ? content : `${content}\n`);
        return target;
      },
      catch: (error) => refuse(`報告ファイルの保存に失敗しました: ${messageOf(error)}`, error),
    });
  });

/**
 * Adds a line to `<home>/plans/<planId>/lease.jsonl` (0600, no link followed): what became of the
 * lease of its run, with the time. One that cannot be written stops nothing.
 */
export const noteDoLease = (
  home: string,
  planId: string,
  line: Readonly<Record<string, unknown>>,
): Effect.Effect<void> =>
  Effect.try(() => {
    if (!isValidPlanId(planId)) return;
    const { O_APPEND, O_CREAT, O_NOFOLLOW, O_WRONLY } = constants;
    const flag = O_APPEND | O_CREAT | O_NOFOLLOW | O_WRONLY;
    const text = `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`;
    const file = openSync(join(home, "plans", planId, "lease.jsonl"), flag, 0o600);
    try {
      appendFileSync(file, text);
    } finally {
      closeSync(file);
    }
  }).pipe(Effect.ignore);

interface DoDeliveredRecord {
  readonly version: 1;
  readonly planId: string;
  readonly runId: string;
  readonly flow: "implement" | "investigate" | "checks";
  readonly subjectSha: string;
  readonly deliveredAt: string;
  readonly branch?: string;
  readonly commitSha?: string;
  readonly reportPath: string;
}

const DeliveredRecordSchema = Schema.Struct({
  version: Schema.Literal(1),
  planId: Schema.String.check(
    Schema.makeFilter((id) => (isValidPlanId(id) ? undefined : "invalid planId")),
  ),
  runId: Schema.String.check(
    Schema.makeFilter((id) => (isRefRunId(id) ? undefined : "invalid runId")),
  ),
  flow: Schema.Literals(["implement", "investigate", "checks"]),
  subjectSha: Schema.String.check(Schema.isPattern(SUBJECT_SHA_RE)),
  deliveredAt: Schema.String.check(Schema.isMinLength(1)),
  branch: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  commitSha: Schema.optional(Schema.String.check(Schema.isPattern(SHA1_RE))),
  reportPath: CleanAbsPath,
});

/** Reads `<home>/plans/<planId>/delivered.json` if present, validating schema and planId. */
export const readDoDelivered = (
  home: string,
  planId: string,
): Effect.Effect<DoDeliveredRecord | undefined, CliError.UserError> =>
  Effect.gen(function* () {
    if (!isValidPlanId(planId)) return yield* refuse(`不正な planId です: ${inline(planId)}`);
    const file = join(home, "plans", planId, "delivered.json");
    if (!existsSync(file)) return undefined;
    const text = yield* Effect.try({
      try: () => readRegularNoFollow(file),
      catch: (error) =>
        refuse(`届け済み記録を読めません (${inline(file)}): ${messageOf(error)}`, error),
    });
    const raw = yield* Effect.try({
      try: () => JSON.parse(text) as unknown,
      catch: (error) => refuse(`届け済み記録が JSON ではありません (${inline(file)})`, error),
    });
    const decoded = yield* Schema.decodeUnknownEffect(DeliveredRecordSchema, {
      onExcessProperty: "error",
    })(raw).pipe(
      Effect.mapError((error) =>
        refuse(
          `届け済み記録の形式が不正です: ${error.message}`.split("\n").map(unhidden).join("\n"),
          error,
        ),
      ),
    );
    if (decoded.planId !== planId) {
      return yield* refuse(`届け済み記録の planId (${inline(decoded.planId)}) が一致しません`);
    }
    return decoded;
  });

/** Atomically saves `<home>/plans/<planId>/delivered.json` (0700 dirs, 0600 file). */
export const saveDoDelivered = (
  home: string,
  record: DoDeliveredRecord,
): Effect.Effect<string, CliError.UserError> =>
  Effect.gen(function* () {
    if (!isValidPlanId(record.planId)) {
      return yield* refuse(`不正な planId です: ${inline(record.planId)}`);
    }
    return yield* Effect.try({
      try: () => {
        ensureDir0700NoSymlink(home);
        ensureDir0700NoSymlink(join(home, "plans"));
        const planDir = join(home, "plans", record.planId);
        ensureDir0700NoSymlink(planDir);
        const target = join(planDir, "delivered.json");
        writeAtomic0600(target, `${JSON.stringify(record, null, 2)}\n`);
        return target;
      },
      catch: (error) => refuse(`届け済み記録の保存に失敗しました: ${messageOf(error)}`, error),
    });
  });

const cancelledFile = (home: string, planId: string) =>
  join(home, "plans", planId, "cancelled.json");

/** A plan that was cancelled when it had no run: none may be made of it from then on. */
export const saveDoCancelled = (home: string, planId: string) =>
  Effect.try({
    try: () =>
      // It has to outlast a loss of power: a start later on goes by it alone.
      writeDurably(
        cancelledFile(home, planId),
        `${JSON.stringify({ version: 1, planId, cancelledAt: new Date().toISOString() })}\n`,
      ),
    catch: (error) => refuse(`取り消しの記録の保存に失敗しました: ${messageOf(error)}`, error),
  });

export const isDoCancelled = (home: string, planId: string) =>
  Effect.try({
    try: () => lstatSync(cancelledFile(home, planId), { throwIfNoEntry: false }) !== undefined,
    catch: (error) => refuse(`取り消しの記録を読めません: ${messageOf(error)}`, error),
  });

/** Held by who drives the plan (driving.ts). One without the file was saved by an older fcktory. */
export const drivingLock = (home: string, planId: string) =>
  join(home, "plans", planId, ".driving.lock");

/** Writes `<home>/plans/<planId>/plan.json` atomically (0700 dirs, 0600 file). */
export const saveDoPlan = (
  home: string,
  plan: DoPlanRecord,
): Effect.Effect<string, CliError.UserError> =>
  Effect.gen(function* () {
    if (!isValidPlanId(plan.planId)) {
      return yield* refuse(`不正な planId です: ${inline(plan.planId)}`);
    }
    const expectedSha = specSha256Of(plan.spec);
    if (plan.specSha256 !== expectedSha) {
      return yield* refuse("plan の specSha256 が spec の中身と一致しません");
    }
    if (plan.workflow !== undefined) {
      const wf = yield* validatePlanWorkflow(plan.workflow, plan.request.flow, plan.planId);
      const builtSpec = yield* Effect.try({
        try: () =>
          buildDoSpec(plan.settings, plan.request, plan.baseTreeSha, wf.recipe, plan.planId),
        catch: (error) =>
          refuse(
            `plan の workflow.recipe から spec を組み立てられません: ${messageOf(error)}`,
            error,
          ),
      });
      if (specSha256Of(builtSpec) !== plan.specSha256) {
        return yield* refuse("plan の spec が workflow.recipe から組み立てた結果と一致しません");
      }
    }
    return yield* Effect.try({
      try: () => {
        ensureDir0700NoSymlink(home);
        const plansDir = join(home, "plans");
        ensureDir0700NoSymlink(plansDir);
        const planDir = join(plansDir, plan.planId);
        ensureDir0700NoSymlink(planDir);
        writeFileSync(drivingLock(home, plan.planId), "", { mode: 0o600, flag: "a" });
        const target = join(planDir, "plan.json");
        const tmp = join(planDir, `.plan.${randomBytes(6).toString("hex")}.tmp`);
        try {
          writeFileSync(tmp, `${JSON.stringify(plan, null, 2)}\n`, { mode: 0o600, flag: "wx" });
          chmodSync(tmp, 0o600);
          renameSync(tmp, target);
        } catch (error) {
          rmSync(tmp, { force: true });
          throw error;
        }
        return target;
      },
      catch: (error) => refuse(`plan の保存に失敗しました: ${messageOf(error)}`, error),
    });
  });

const readRegularNoFollow = (file: string): string => {
  const fd = openSync(
    file,
    constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("not a regular file");
    if (stat.size > MAX_PLAN_BYTES) throw new Error(`more than ${MAX_PLAN_BYTES} bytes`);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
};

/** Reads `<home>/plans/<planId>/plan.json`, checking schema, spec validity, and SHA-256 match. */
export const readDoPlan = (
  home: string,
  planId: string,
): Effect.Effect<DoPlanRecord, CliError.UserError> =>
  Effect.gen(function* () {
    if (!isValidPlanId(planId)) {
      return yield* refuse(`不正な planId です: ${inline(planId)}`);
    }
    const file = join(home, "plans", planId, "plan.json");
    const text = yield* Effect.try({
      try: () => readRegularNoFollow(file),
      catch: (error) =>
        refuse(`plan ${inline(planId)} を読めません (${inline(file)}): ${messageOf(error)}`, error),
    });
    const raw = yield* Effect.try({
      try: () => JSON.parse(text) as unknown,
      catch: (error) => refuse(`plan ${inline(planId)} が JSON ではありません`, error),
    });
    const decoded = yield* Schema.decodeUnknownEffect(RawPlanSchema, {
      onExcessProperty: "error",
    })(raw).pipe(
      Effect.mapError((error) =>
        refuse(
          `plan ${inline(planId)} の形式が不正です: ${error.message}`
            .split("\n")
            .map(unhidden)
            .join("\n"),
          error,
        ),
      ),
    );
    if (decoded.planId !== planId) {
      return yield* refuse(
        `plan ファイルの planId (${inline(decoded.planId)}) が指定 (${inline(planId)}) と一致しません`,
      );
    }
    const request = yield* decodeDoRequest(decoded.request, `${file}.request`);
    const settings = yield* decodeResolvedDoSettings(decoded.settings, file);
    const workflow =
      decoded.workflow === undefined
        ? undefined
        : yield* validatePlanWorkflow(decoded.workflow, request.flow, file);
    const spec = decoded.spec as unknown as DoSpecFile;
    if (spec.baseTreeSha !== decoded.baseTreeSha) {
      return yield* refuse("plan の spec.baseTreeSha が baseTreeSha と一致しません");
    }
    const actualSha = specSha256Of(spec);
    if (actualSha !== decoded.specSha256) {
      return yield* refuse(
        `plan ${inline(planId)} の specSha256 が一致しません（ファイルが書き換えられた可能性があります）`,
      );
    }
    yield* validateDoSpec(spec);
    return {
      version: 1,
      planId: decoded.planId,
      createdAt: decoded.createdAt,
      request,
      settings,
      spec,
      ...(workflow === undefined ? {} : { workflow }),
      worktreeRoot: decoded.worktreeRoot,
      repoRoot: decoded.repoRoot,
      baseCommitSha: decoded.baseCommitSha,
      baseTreeSha: decoded.baseTreeSha,
      runId: decoded.runId,
      summary: decoded.summary,
      askBeforeStart: decoded.askBeforeStart,
      specSha256: decoded.specSha256,
    };
  });
