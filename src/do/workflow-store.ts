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
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Effect, Schema } from "effect";
import type { CliError } from "effect/cli";
import { messageOf, refuse } from "../spec/spec-parts.ts";
import { inline, unhidden } from "../surface/name.ts";
import type { Recipe } from "./kit.ts";
import { decodeRecipe, isValidCustomRecipeName, recipeDigest } from "./recipe.ts";

/*
 * Persists workflow drafts (`<home>/workflows/checks/<id>.json`) and registered workflows
 * (`<home>/workflows/<name>.json` with 1-generation `previous`) using 0700 dirs, 0600 atomic
 * rename writes, no symlinks, and full schema + `recipeProblems` + digest checks on every read.
 */

const DRAFT_ID_RE = /^wf-[a-z0-9][a-z0-9-]{0,60}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_RECORD_BYTES = 512 * 1024;
const MAX_SOURCE_BYTES = 128 * 1024;

interface WorkflowPathsCheck {
  readonly status: "ok";
  readonly states: number;
  readonly merged: number;
  readonly seconds: number;
  readonly shrinkNote: string;
  readonly syntheticTestNote?: string;
}

interface WorkflowDraftRecord {
  readonly version: 1;
  readonly id: string;
  readonly createdAt: string;
  readonly recipe: Recipe;
  readonly source: string;
  readonly sourceDigest: string;
  readonly digest: string;
  readonly pathsCheck: WorkflowPathsCheck;
  readonly warnings: ReadonlyArray<string>;
  readonly existingDigest?: string;
}

interface WorkflowSnapshot {
  readonly recipe: Recipe;
  readonly source: string;
  readonly sourceDigest: string;
  readonly digest: string;
  readonly registeredAt: string;
}

interface RegisteredWorkflowRecord extends WorkflowSnapshot {
  readonly version: 1;
  readonly name: string;
  readonly previous?: WorkflowSnapshot;
}

/** SHA-256 hex digest of a workflow's original TypeScript source text. */
export const sourceDigest = (source: string): string =>
  createHash("sha256").update(source, "utf8").digest("hex");

const SourceSchema = Schema.String.check(
  Schema.makeFilter((s) =>
    Buffer.byteLength(s, "utf8") <= MAX_SOURCE_BYTES
      ? undefined
      : "元の TS ファイルが上限（128 KiB）を超えています",
  ),
);

const PathsCheckSchema = Schema.Struct({
  status: Schema.Literal("ok"),
  states: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  merged: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  seconds: Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0)),
  shrinkNote: Schema.String,
  syntheticTestNote: Schema.optional(Schema.String),
});

const RawDraftSchema = Schema.Struct({
  version: Schema.Literal(1),
  id: Schema.String.check(
    Schema.makeFilter((id) => (DRAFT_ID_RE.test(id) ? undefined : "不正な下書き ID です")),
  ),
  createdAt: Schema.String.check(Schema.isMinLength(1)),
  recipe: Schema.Unknown,
  source: SourceSchema,
  sourceDigest: Schema.String.check(Schema.isPattern(SHA256_RE)),
  digest: Schema.String.check(Schema.isPattern(SHA256_RE)),
  pathsCheck: PathsCheckSchema,
  warnings: Schema.Array(Schema.String),
  existingDigest: Schema.optional(Schema.String.check(Schema.isPattern(SHA256_RE))),
});

const RawSnapshotSchema = Schema.Struct({
  recipe: Schema.Unknown,
  source: SourceSchema,
  sourceDigest: Schema.String.check(Schema.isPattern(SHA256_RE)),
  digest: Schema.String.check(Schema.isPattern(SHA256_RE)),
  registeredAt: Schema.String.check(Schema.isMinLength(1)),
});

const RawRegisteredSchema = Schema.Struct({
  version: Schema.Literal(1),
  name: Schema.String.check(
    Schema.makeFilter((n) => (isValidCustomRecipeName(n) ? undefined : "不正な工程名です")),
  ),
  recipe: Schema.Unknown,
  source: SourceSchema,
  sourceDigest: Schema.String.check(Schema.isPattern(SHA256_RE)),
  digest: Schema.String.check(Schema.isPattern(SHA256_RE)),
  registeredAt: Schema.String.check(Schema.isMinLength(1)),
  previous: Schema.optional(RawSnapshotSchema),
});

/** Time-ordered safe identifier for a checked workflow draft. */
export const createWorkflowDraftId = (): string =>
  `wf-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;

const workflowsDirOf = (home: string) => join(home, "workflows");
const checksDirOf = (home: string) => join(home, "workflows", "checks");

const assertDirNotSymlink = (dir: string): void => {
  if (!existsSync(dir)) return;
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`${dir} は通常のディレクトリではありません（symlink 不可）`);
  }
};

export const ensureDir0700NoSymlink = (dir: string): void => {
  const missing: Array<string> = [];
  for (let at = dir; !existsSync(at); at = dirname(at)) missing.unshift(at);
  for (const made of missing) {
    mkdirSync(made);
    chmodSync(made, 0o700);
  }
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`${dir} は通常のディレクトリではありません（symlink 不可）`);
  }
};

export const writeAtomic0600 = (file: string, content: string): void => {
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

export const readRegularNoFollow = (file: string): string => {
  const fd = openSync(
    file,
    constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error("普通のファイルではありません");
    if (st.size > MAX_RECORD_BYTES) {
      throw new Error(`サイズが上限（${MAX_RECORD_BYTES} バイト）を超えています`);
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
};

const validateSnapshot = (
  raw: {
    readonly recipe: unknown;
    readonly source: string;
    readonly sourceDigest: string;
    readonly digest: string;
    readonly registeredAt: string;
  },
  expectedName: string,
  where: string,
): Effect.Effect<WorkflowSnapshot, CliError.UserError> =>
  Effect.gen(function* () {
    const recipe = yield* decodeRecipe(raw.recipe, where);
    if (recipe.name !== expectedName) {
      return yield* refuse(
        `工程 "${inline(expectedName)}" の中身が登録したときから変わっている可能性があります（recipe.name が一致しません）`,
      );
    }
    if (recipeDigest(recipe) !== raw.digest) {
      return yield* refuse(
        `工程 "${inline(expectedName)}" の中身が登録したときから変わっているため読み込めません（digest 不一致）`,
      );
    }
    if (sourceDigest(raw.source) !== raw.sourceDigest) {
      return yield* refuse(
        `工程 "${inline(expectedName)}" の元の TS が登録したときから変わっているため読み込めません（sourceDigest 不一致）`,
      );
    }
    return {
      recipe,
      source: raw.source,
      sourceDigest: raw.sourceDigest,
      digest: raw.digest,
      registeredAt: raw.registeredAt,
    };
  });

/** Atomically saves a checked workflow draft to `<home>/workflows/checks/<id>.json`. */
export const saveWorkflowDraft = (
  home: string,
  draft: Omit<WorkflowDraftRecord, "sourceDigest"> & { readonly sourceDigest?: string },
): Effect.Effect<string, CliError.UserError> =>
  Effect.gen(function* () {
    if (!DRAFT_ID_RE.test(draft.id)) {
      return yield* refuse(`不正な下書き ID です: ${inline(draft.id)}`);
    }
    const recipe = yield* decodeRecipe(draft.recipe, draft.id);
    const actualDigest = recipeDigest(recipe);
    if (draft.digest !== actualDigest) {
      return yield* refuse("下書きの digest がレシピの内容と一致しません");
    }
    const actualSourceDigest = sourceDigest(draft.source);
    if (draft.sourceDigest !== undefined && draft.sourceDigest !== actualSourceDigest) {
      return yield* refuse("下書きの sourceDigest が元の TS の内容と一致しません");
    }
    return yield* Effect.try({
      try: () => {
        ensureDir0700NoSymlink(home);
        ensureDir0700NoSymlink(workflowsDirOf(home));
        const checksDir = checksDirOf(home);
        ensureDir0700NoSymlink(checksDir);
        const target = join(checksDir, `${draft.id}.json`);
        writeAtomic0600(
          target,
          `${JSON.stringify({ ...draft, recipe, sourceDigest: actualSourceDigest }, null, 2)}\n`,
        );
        return target;
      },
      catch: (error) => refuse(`下書きの保存に失敗しました: ${messageOf(error)}`, error),
    });
  });

/** Reads and strictly validates a workflow draft (`<home>/workflows/checks/<id>.json`). */
export const readWorkflowDraft = (
  home: string,
  draftId: string,
): Effect.Effect<WorkflowDraftRecord, CliError.UserError> =>
  Effect.gen(function* () {
    if (!DRAFT_ID_RE.test(draftId)) {
      return yield* refuse(`不正な下書き ID です: ${inline(draftId)}`);
    }
    const file = join(checksDirOf(home), `${draftId}.json`);
    const text = yield* Effect.try({
      try: () => {
        assertDirNotSymlink(workflowsDirOf(home));
        assertDirNotSymlink(checksDirOf(home));
        return readRegularNoFollow(file);
      },
      catch: (error) =>
        refuse(`下書き ${inline(draftId)} を読めません: ${messageOf(error)}`, error),
    });
    const raw = yield* Effect.try({
      try: () => JSON.parse(text) as unknown,
      catch: (error) => refuse(`下書き ${inline(draftId)} が JSON ではありません`, error),
    });
    const decoded = yield* Schema.decodeUnknownEffect(RawDraftSchema, {
      onExcessProperty: "error",
    })(raw).pipe(
      Effect.mapError((error) =>
        refuse(
          `下書き ${inline(draftId)} の形式が不正です（登録したときから変わっている可能性があります）: ${error.message}`
            .split("\n")
            .map(unhidden)
            .join("\n"),
          error,
        ),
      ),
    );
    if (decoded.id !== draftId) {
      return yield* refuse(`下書き ${inline(draftId)} の ID が登録したときから変わっています`);
    }
    const recipe = yield* decodeRecipe(decoded.recipe, file);
    if (recipeDigest(recipe) !== decoded.digest) {
      return yield* refuse(
        `下書き ${inline(draftId)} の中身が登録したときから変わっているため使えません（digest 不一致）`,
      );
    }
    if (sourceDigest(decoded.source) !== decoded.sourceDigest) {
      return yield* refuse(
        `下書き ${inline(draftId)} の元の TS が登録したときから変わっているため使えません（sourceDigest 不一致）`,
      );
    }
    return {
      version: 1,
      id: decoded.id,
      createdAt: decoded.createdAt,
      recipe,
      source: decoded.source,
      sourceDigest: decoded.sourceDigest,
      digest: decoded.digest,
      pathsCheck: decoded.pathsCheck,
      warnings: decoded.warnings,
      ...(decoded.existingDigest === undefined ? {} : { existingDigest: decoded.existingDigest }),
    };
  });

const readRegisteredInternal = (
  home: string,
  name: string,
  allowMissing: boolean,
): Effect.Effect<RegisteredWorkflowRecord | undefined, CliError.UserError> =>
  Effect.gen(function* () {
    if (!isValidCustomRecipeName(name)) {
      return yield* refuse(`不正な工程名です: ${inline(name)}`);
    }
    const wfDir = workflowsDirOf(home);
    const file = join(wfDir, `${name}.json`);
    const textRes = yield* Effect.try({
      try: () => {
        assertDirNotSymlink(wfDir);
        if (allowMissing && !existsSync(file)) return undefined;
        return readRegularNoFollow(file);
      },
      catch: (error) => refuse(`工程 "${inline(name)}" を読めません: ${messageOf(error)}`, error),
    });
    if (textRes === undefined) return undefined;
    const raw = yield* Effect.try({
      try: () => JSON.parse(textRes) as unknown,
      catch: (error) =>
        refuse(
          `工程 "${inline(name)}" が壊れているか、登録したときから変わっている可能性があります（JSON 不正）`,
          error,
        ),
    });
    const decoded = yield* Schema.decodeUnknownEffect(RawRegisteredSchema, {
      onExcessProperty: "error",
    })(raw).pipe(
      Effect.mapError((error) =>
        refuse(
          `工程 "${inline(name)}" の形式が不正です（登録したときから変わっている可能性があります）: ${error.message}`
            .split("\n")
            .map(unhidden)
            .join("\n"),
          error,
        ),
      ),
    );
    if (decoded.name !== name) {
      return yield* refuse(
        `工程 "${inline(name)}" の名前が登録したときから変わっているため読み込めません`,
      );
    }
    const main = yield* validateSnapshot(decoded, name, file);
    const previous =
      decoded.previous === undefined
        ? undefined
        : yield* validateSnapshot(decoded.previous, name, `${file}.previous`);
    return {
      version: 1,
      name: decoded.name,
      recipe: main.recipe,
      source: main.source,
      sourceDigest: main.sourceDigest,
      digest: main.digest,
      registeredAt: main.registeredAt,
      ...(previous === undefined ? {} : { previous }),
    };
  });

/** Reads and strictly validates a registered workflow (`<home>/workflows/<name>.json`). */
export const readRegisteredWorkflow = (
  home: string,
  name: string,
): Effect.Effect<RegisteredWorkflowRecord, CliError.UserError> =>
  readRegisteredInternal(home, name, false) as Effect.Effect<
    RegisteredWorkflowRecord,
    CliError.UserError
  >;

/** Reads a registered workflow if present, or returns `undefined` if not registered. */
export const readRegisteredWorkflowOptional = (
  home: string,
  name: string,
): Effect.Effect<RegisteredWorkflowRecord | undefined, CliError.UserError> =>
  readRegisteredInternal(home, name, true);

/** Lists all registered workflows (validating each one on read); never creates `<home>`. */
export const listRegisteredWorkflows = (
  home: string,
): Effect.Effect<ReadonlyArray<RegisteredWorkflowRecord>, CliError.UserError> =>
  Effect.gen(function* () {
    const wfDir = workflowsDirOf(home);
    if (!existsSync(wfDir)) return [];
    const names = yield* Effect.try({
      try: () => {
        assertDirNotSymlink(wfDir);
        return readdirSync(wfDir)
          .filter((entry) => !entry.startsWith(".") && entry.endsWith(".json"))
          .map((entry) => entry.slice(0, -".json".length))
          .toSorted();
      },
      catch: (error) => refuse(`登録済みの工程一覧を読めません: ${messageOf(error)}`, error),
    });
    const out: Array<RegisteredWorkflowRecord> = [];
    for (const name of names) {
      out.push(yield* readRegisteredWorkflow(home, name));
    }
    return out;
  });

/**
 * Registers a workflow from a saved draft, checking that any existing registered workflow has not
 * changed since the draft was created, and keeping 1 generation of `previous`.
 */
export const registerWorkflowFromDraft = (
  home: string,
  draftId: string,
): Effect.Effect<
  { readonly record: RegisteredWorkflowRecord; readonly overwritten: boolean },
  CliError.UserError
> =>
  Effect.gen(function* () {
    const draft = yield* readWorkflowDraft(home, draftId);
    const name = draft.recipe.name;
    const existing = yield* readRegisteredWorkflowOptional(home, name);

    if (draft.existingDigest === undefined && existing !== undefined) {
      return yield* refuse(
        `工程 "${inline(name)}" は下書きの後に新しく登録されています。もう一度 \`fcktory do flow check\` をやり直してください`,
      );
    }
    if (
      draft.existingDigest !== undefined &&
      (existing === undefined || existing.digest !== draft.existingDigest)
    ) {
      return yield* refuse(
        `工程 "${inline(name)}" は下書きのときから変わっています。もう一度 \`fcktory do flow check\` をやり直してください`,
      );
    }

    const previous: WorkflowSnapshot | undefined =
      existing === undefined
        ? undefined
        : {
            recipe: existing.recipe,
            source: existing.source,
            sourceDigest: existing.sourceDigest,
            digest: existing.digest,
            registeredAt: existing.registeredAt,
          };

    const record: RegisteredWorkflowRecord = {
      version: 1,
      name,
      recipe: draft.recipe,
      source: draft.source,
      sourceDigest: draft.sourceDigest,
      digest: draft.digest,
      registeredAt: new Date().toISOString(),
      ...(previous === undefined ? {} : { previous }),
    };

    yield* Effect.try({
      try: () => {
        ensureDir0700NoSymlink(home);
        const wfDir = workflowsDirOf(home);
        ensureDir0700NoSymlink(wfDir);
        const target = join(wfDir, `${name}.json`);
        if (existsSync(target) && lstatSync(target).isSymbolicLink()) {
          throw new Error(`${target} は symlink のため上書きできません`);
        }
        writeAtomic0600(target, `${JSON.stringify(record, null, 2)}\n`);
      },
      catch: (error) => refuse(`工程の登録に失敗しました: ${messageOf(error)}`, error),
    });

    return { record, overwritten: existing !== undefined };
  });

/** Removes a registered workflow file (`<home>/workflows/<name>.json`). */
export const removeRegisteredWorkflow = (
  home: string,
  name: string,
): Effect.Effect<void, CliError.UserError> =>
  Effect.gen(function* () {
    if (name === "implement" || name === "investigate" || name === "checks") {
      return yield* refuse(`内蔵の工程 "${name}" は削除できません`);
    }
    if (!isValidCustomRecipeName(name)) {
      return yield* refuse(`不正な工程名です: ${inline(name)}`);
    }
    yield* Effect.try({
      try: () => {
        const wfDir = workflowsDirOf(home);
        assertDirNotSymlink(wfDir);
        const target = join(wfDir, `${name}.json`);
        if (!existsSync(target)) {
          throw new Error(`登録済みの工程 "${name}" は見つかりません`);
        }
        const st = lstatSync(target);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error(`${target} は普通のファイルではありません（symlink 不可）`);
        }
        rmSync(target);
      },
      catch: (error) =>
        refuse(`工程 "${inline(name)}" の削除に失敗しました: ${messageOf(error)}`, error),
    });
  });

/** Restores the 1-generation `previous` version of a registered workflow. */
export const undoRegisteredWorkflow = (
  home: string,
  name: string,
): Effect.Effect<RegisteredWorkflowRecord, CliError.UserError> =>
  Effect.gen(function* () {
    if (name === "implement" || name === "investigate" || name === "checks") {
      return yield* refuse(`内蔵の工程 "${name}" は元に戻せません`);
    }
    const current = yield* readRegisteredWorkflow(home, name);
    if (current.previous === undefined) {
      return yield* refuse(`工程 "${inline(name)}" には戻せる 1 つ前の版がありません`);
    }
    const restored: RegisteredWorkflowRecord = {
      version: 1,
      name,
      recipe: current.previous.recipe,
      source: current.previous.source,
      sourceDigest: current.previous.sourceDigest,
      digest: current.previous.digest,
      registeredAt: current.previous.registeredAt,
    };
    yield* Effect.try({
      try: () => {
        const wfDir = workflowsDirOf(home);
        ensureDir0700NoSymlink(wfDir);
        const target = join(wfDir, `${name}.json`);
        writeAtomic0600(target, `${JSON.stringify(restored, null, 2)}\n`);
      },
      catch: (error) =>
        refuse(`工程 "${inline(name)}" を戻せませんでした: ${messageOf(error)}`, error),
    });
    return restored;
  });
