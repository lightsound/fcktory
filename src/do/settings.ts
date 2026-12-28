import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { Effect, Schema } from "effect";
import type { CliError } from "effect/cli";
import { QuotaSpec } from "../run/quota.ts";
import { RulesSpec } from "../run/run-spec.ts";
import { macNodeMounts } from "../run/runner-options.ts";
import {
  AfterInstall,
  Binding,
  BoxPath,
  Dependencies,
  MachineFields,
  mountable,
  ProtectedPaths,
  Text,
  messageOf,
  parseSpec,
  refuse,
} from "../spec/spec-parts.ts";
import type { RoleBinding } from "../ir/types.ts";
import { canonicalizeWithMissingTail } from "../sandbox/paths.ts";
import { isCleanAbsolute, isWithin } from "../sandbox/spec.ts";
import { inline, unhidden } from "../surface/name.ts";
import { resolveDoHome, resolveDoPaths } from "./home.ts";
import type { Recipe } from "./kit.ts";
import {
  beforeRoundsOf,
  CommandCheckSchema,
  inlineText,
  isValidWorkflowName,
  MAX_CUSTOM_TOTAL_STEPS,
  roundsOf,
  StepIdSchema,
} from "./recipe.ts";

/*
 * Layered settings for `fcktory do` (docs/design/do-command.md):
 * default < global (<home>/settings.json) < repo (<home>/repos/<name>-<hash>.json) < override.
 * Unknown or out-of-layer fields are always refused so AI-authored config mistakes surface early.
 */

export type SettingsLayer = "default" | "global" | "repo" | "recipe" | "override";
type InputLayer = "global" | "repo" | "override";

const ConfirmMode = Schema.Literals(["auto", "always", "never"]);
type ConfirmMode = typeof ConfirmMode.Type;

const ConfirmSchema = Schema.Struct({
  start: Schema.optional(ConfirmMode),
  finish: Schema.optional(ConfirmMode),
});

const AgentsSchema = Schema.Struct({
  implement: Schema.optional(Binding),
  testAuthor: Schema.optional(Binding),
  investigate: Schema.optional(Binding),
  review: Schema.optional(Schema.Array(Binding).check(Schema.isMaxLength(8))),
  verify: Schema.optional(Schema.Array(Binding).check(Schema.isMaxLength(8))),
  check: Schema.optional(Binding),
  judge: Schema.optional(Binding),
});

/** `auto`: AI attempts per round (including the initial run); `human`: owner pushbacks allowed. */
const RoundsSchema = Schema.Struct({
  auto: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 10 })),
  ),
  human: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: 10 })),
  ),
});

const NotesSchema = Schema.String.check(Schema.isMaxLength(4000));

const TestId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/));
const CommandArg = Text.check(
  Schema.makeFilter((arg) =>
    arg.includes("\u0000") ? "a command's argument may have no NUL" : undefined,
  ),
);

export const TestSpecSchema = Schema.Struct({
  id: TestId,
  command: Schema.TupleWithRest(Schema.Tuple([CommandArg]), [CommandArg]),
  covers: Schema.optional(Schema.Array(Text)),
  timeoutMs: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1_000, maximum: 1_800_000 })),
  ),
});

const TestsSchema = Schema.Array(TestSpecSchema).check(
  Schema.makeFilter((tests) =>
    new Set(tests.map((t) => t.id)).size === tests.length
      ? undefined
      : "two tests may not have the same id",
  ),
);

/** Commands that put in order what an AI wrote, run after it in this order. */
const FixesSchema = Schema.Array(
  Schema.Struct({
    id: StepIdSchema,
    label: inlineText(40, "label"),
    run: Schema.TupleWithRest(Schema.Tuple([CommandArg]), [CommandArg]),
    /** Five where it says none. */
    minutes: Schema.optional(
      Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 30 })),
    ),
  }),
).check(
  Schema.isMaxLength(8),
  Schema.makeFilter((fixes) =>
    new Set(fixes.map(({ id }) => id)).size === fixes.length
      ? undefined
      : "two fixes may not have the same id",
  ),
);

/** What the repository is held to besides its tests, run where they are; empty: none is wanted. */
const ChecksSchema = Schema.Array(CommandCheckSchema).check(
  Schema.isMaxLength(MAX_CUSTOM_TOTAL_STEPS),
  Schema.makeFilter((checks) => {
    const twice = checks.find(({ id }, i) => checks.findIndex((one) => one.id === id) < i);
    return twice === undefined ? undefined : `two checks may not have the same id: "${twice.id}"`;
  }),
);

/** What a plan or `do checks` may add to the settings of a repository. */
export const RepoFindingsSchema = Schema.Struct({
  tests: Schema.optional(TestsSchema),
  checks: Schema.optional(ChecksSchema),
  fixes: Schema.optional(FixesSchema),
});

const MachinePath = Schema.String.check(
  Schema.makeFilter((p) =>
    isCleanAbsolute(p) && p !== "/" ? undefined : "must be a clean absolute path",
  ),
);

const MachineSettingsSchema = Schema.Struct({
  claude: Schema.optional(MachinePath),
  /** The bun that installs a repository's dependencies; PATH's where it says none. */
  bun: Schema.optional(MachinePath),
  codexDir: Schema.optional(MachinePath),
  codexHome: Schema.optional(MachinePath),
  agyDir: Schema.optional(MachinePath),
  agyHome: Schema.optional(MachinePath),
  tokenFile: Schema.optional(MachinePath),
  reserve: Schema.optional(
    Schema.Number.check(Schema.isFinite(), Schema.isBetween({ minimum: 0, maximum: 1 })),
  ),
});

const DefaultFlowNameSchema = Schema.String.check(
  Schema.makeFilter((name) =>
    isValidWorkflowName(name)
      ? undefined
      : "工程名は implement / investigate / checks または小文字英字始まりの登録名にしてください",
  ),
);

const DefaultFlowSchema = Schema.Struct({
  implement: Schema.optional(DefaultFlowNameSchema),
  investigate: Schema.optional(DefaultFlowNameSchema),
  checks: Schema.optional(DefaultFlowNameSchema),
});

const OVERRIDE_FIELDS = {
  confirm: Schema.optional(ConfirmSchema),
  testFirst: Schema.optional(ConfirmMode),
  webSearch: Schema.optional(Schema.Boolean),
  commands: Schema.optional(Schema.Boolean),
  browser: Schema.optional(Schema.Boolean),
  defaultFlow: Schema.optional(DefaultFlowSchema),
  agents: Schema.optional(AgentsSchema),
  rounds: Schema.optional(RoundsSchema),
  notes: Schema.optional(NotesSchema),
  fixes: Schema.optional(FixesSchema),
};

const SHARED_FILE_FIELDS = {
  ...OVERRIDE_FIELDS,
  quota: Schema.optional(QuotaSpec),
  claude: MachineFields.claude,
  toolchain: MachineFields.toolchain,
};

const GLOBAL_ONLY_KEYS = ["machine"] as const;
const REPO_ONLY_KEYS = [
  "visibility",
  "protectedPaths",
  "rules",
  "tests",
  "testsToolchainDigest",
  "checks",
  "bun",
  "afterInstall",
] as const;
const GLOBAL_ONLY_FOR_OVERRIDE = [
  "quota",
  "claude",
  "toolchain",
  "machine",
  ...REPO_ONLY_KEYS,
] as const;

const OverrideSettingsSchema = Schema.Struct(OVERRIDE_FIELDS);
const GlobalSettingsSchema = Schema.Struct({
  ...SHARED_FILE_FIELDS,
  machine: Schema.optional(MachineSettingsSchema),
});
export const RepoSettingsSchema = Schema.Struct({
  ...SHARED_FILE_FIELDS,
  visibility: Schema.optional(Schema.Literals(["private", "public"])),
  protectedPaths: Schema.optional(ProtectedPaths),
  rules: Schema.optional(RulesSpec),
  tests: Schema.optional(TestsSchema),
  testsToolchainDigest: Schema.optional(Text),
  checks: Schema.optional(ChecksSchema),
  /** The version of bun its dependencies are installed with, where its package.json names none. */
  bun: Dependencies.fields.version.pipe(Schema.optional),
  afterInstall: Schema.optional(AfterInstall),
});

const ResolvedQuotaSchema = Schema.Struct({
  switchAfterMinutes: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 0, maximum: 10_080 }),
  ),
  waitUpToMinutes: Schema.Number.check(
    Schema.isInt(),
    Schema.isBetween({ minimum: 0, maximum: 10_080 }),
  ),
  onMissing: Schema.Literals(["proceed", "suspend"]),
});

const ResolvedDoSettingsSchema = Schema.Struct({
  confirm: Schema.Struct({
    start: ConfirmMode,
    finish: ConfirmMode,
  }),
  testFirst: Schema.optional(ConfirmMode),
  webSearch: Schema.optional(Schema.Boolean),
  commands: Schema.optional(Schema.Boolean),
  browser: Schema.optional(Schema.Boolean),
  browserKit: Schema.optional(BoxPath),
  defaultFlow: Schema.optional(DefaultFlowSchema),
  agents: Schema.Struct({
    implement: Binding,
    testAuthor: Schema.optional(Binding),
    investigate: Binding,
    review: Schema.Array(Binding).check(Schema.isMaxLength(8)),
    verify: Schema.Array(Binding).check(Schema.isMaxLength(8)),
    check: Binding,
    judge: Binding,
  }),
  rounds: Schema.Struct({
    auto: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 10 })),
    human: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: 10 })),
  }),
  notes: Schema.String,
  quota: ResolvedQuotaSchema,
  machine: Schema.optional(MachineSettingsSchema),
  claude: MachineFields.claude,
  toolchain: MachineFields.toolchain,
  visibility: Schema.optional(Schema.Literals(["private", "public"])),
  protectedPaths: Schema.optional(ProtectedPaths),
  rules: Schema.optional(RulesSpec),
  tests: Schema.optional(TestsSchema),
  testsToolchainDigest: Schema.optional(Text),
  checks: Schema.optional(ChecksSchema),
  /** The version of bun its dependencies are installed with, where its package.json names none. */
  bun: Dependencies.fields.version.pipe(Schema.optional),
  afterInstall: Schema.optional(AfterInstall),
  fixes: Schema.optional(FixesSchema),
  dependencies: Schema.optional(Dependencies),
});

export type OverrideSettings = typeof OverrideSettingsSchema.Type;
export type GlobalSettings = typeof GlobalSettingsSchema.Type;
export type RepoSettings = typeof RepoSettingsSchema.Type;
export type DoTestSpec = typeof TestSpecSchema.Type;
export type DoFix = (typeof FixesSchema.Type)[number];

export interface ResolvedQuota {
  readonly switchAfterMinutes: number;
  readonly waitUpToMinutes: number;
  readonly onMissing: "proceed" | "suspend";
}

export interface ResolvedDoSettings {
  readonly confirm: { readonly start: ConfirmMode; readonly finish: ConfirmMode };
  readonly testFirst?: ConfirmMode;
  readonly webSearch?: boolean;
  /** Whether the AIs may run commands while they work; a plan from before it says nothing: no. */
  readonly commands?: boolean;
  /** Whether those commands may have a browser to look at the repository's app in. */
  readonly browser?: boolean;
  /** That browser's folder (tools/browser-kit.ts), once a plan has it: without one there is none. */
  readonly browserKit?: string;
  readonly defaultFlow?: {
    readonly implement?: string;
    readonly investigate?: string;
    readonly checks?: string;
  };
  readonly agents: {
    readonly implement: RoleBinding;
    readonly testAuthor: RoleBinding;
    readonly investigate: RoleBinding;
    readonly review: ReadonlyArray<RoleBinding>;
    readonly verify: ReadonlyArray<RoleBinding>;
    readonly check: RoleBinding;
    readonly judge: RoleBinding;
  };
  readonly rounds: { readonly auto: number; readonly human: number };
  readonly notes: string;
  readonly quota: ResolvedQuota;
  readonly machine?: GlobalSettings["machine"];
  readonly claude?: GlobalSettings["claude"];
  readonly toolchain?: GlobalSettings["toolchain"];
  readonly visibility?: "private" | "public";
  readonly protectedPaths?: ReadonlyArray<string>;
  /** Which files hold the repository's rules; AGENTS.md and CLAUDE.md when it says nothing. */
  readonly rules?: typeof RulesSpec.Type;
  readonly tests?: ReadonlyArray<DoTestSpec>;
  readonly testsToolchainDigest?: string;
  readonly checks?: typeof ChecksSchema.Type;
  readonly bun?: string;
  /** What runs once its packages are installed, wherever they are; a plan has it in `dependencies`. */
  readonly afterInstall?: typeof AfterInstall.Type;
  readonly fixes?: ReadonlyArray<DoFix>;
  /** What a plan found to install with (dependencies.ts); no settings file has it. */
  readonly dependencies?: typeof Dependencies.Type;
}

export interface DoSettingsSources {
  readonly confirm: { readonly start: SettingsLayer; readonly finish: SettingsLayer };
  readonly testFirst: SettingsLayer;
  readonly webSearch: SettingsLayer;
  readonly commands: SettingsLayer;
  readonly browser: SettingsLayer;
  readonly defaultFlow: {
    readonly implement: SettingsLayer;
    readonly investigate: SettingsLayer;
    readonly checks: SettingsLayer;
  };
  readonly agents: {
    readonly implement: SettingsLayer;
    readonly testAuthor: SettingsLayer;
    readonly investigate: SettingsLayer;
    readonly review: SettingsLayer;
    readonly verify: SettingsLayer;
    readonly check: SettingsLayer;
    readonly judge: SettingsLayer;
  };
  readonly rounds: { readonly auto: SettingsLayer; readonly human: SettingsLayer };
  readonly notes: ReadonlyArray<InputLayer>;
  readonly quota: {
    readonly switchAfterMinutes: SettingsLayer;
    readonly waitUpToMinutes: SettingsLayer;
    readonly onMissing: SettingsLayer;
  };
  readonly machine: SettingsLayer;
  readonly claude: SettingsLayer;
  readonly toolchain: SettingsLayer;
  readonly visibility: SettingsLayer;
  readonly protectedPaths: SettingsLayer;
  readonly rules: SettingsLayer;
  readonly tests: SettingsLayer;
  readonly fixes: SettingsLayer;
  readonly bun: SettingsLayer;
}

export type RepoSettingsSnapshot =
  | { readonly exists: false }
  | {
      readonly exists: true;
      readonly sha256: string;
      readonly raw: Readonly<Record<string, unknown>>;
    };

export interface LoadedDoSettings {
  readonly home: string;
  readonly repoRoot: string;
  readonly worktreeRoot: string;
  readonly files: {
    readonly global: { readonly path: string; readonly exists: boolean };
    readonly repo: { readonly path: string; readonly exists: boolean };
  };
  readonly repoSnapshot: RepoSettingsSnapshot;
  readonly settings: ResolvedDoSettings;
  readonly sources: DoSettingsSources;
}

const CLAUDE_SONNET_LOW: RoleBinding = {
  vendor: "anthropic",
  cli: "claude",
  accountId: "default",
  model: "claude-sonnet-5-6",
  authProfile: "subscription",
  effort: "low",
};

const GPT_LUNA_LOW: RoleBinding = {
  vendor: "openai",
  cli: "codex",
  accountId: "default",
  model: "gpt-6-luna",
  authProfile: "subscription",
  effort: "low",
};

const GEMINI_HELIUM_LOW: RoleBinding = {
  vendor: "google",
  cli: "agy",
  accountId: "default",
  model: "gemini-helium",
  authProfile: "subscription",
  effort: "low",
};

/** agy takes the effort apart from the name: `agy models` calls this one gemini-4-neon-high. */
const GEMINI_NEON_HIGH: RoleBinding = {
  ...GEMINI_HELIUM_LOW,
  model: "gemini-4-neon",
  effort: "high",
};

const MAKERS = [CLAUDE_SONNET_LOW, GEMINI_NEON_HIGH, GPT_LUNA_LOW] as const;
const JUDGES = [GPT_LUNA_LOW, GEMINI_HELIUM_LOW, CLAUDE_SONNET_LOW] as const;

/** The standard AI of each role: the first that can be used; of the reviews, each that can. */
const DEFAULT_CANDIDATES = {
  implement: MAKERS,
  testAuthor: JUDGES,
  investigate: MAKERS,
  review: { each: [GPT_LUNA_LOW, GEMINI_HELIUM_LOW], or: CLAUDE_SONNET_LOW },
  verify: { each: [GEMINI_HELIUM_LOW, GPT_LUNA_LOW], or: CLAUDE_SONNET_LOW },
  check: JUDGES,
  judge: JUDGES,
} as const;

/** The standard AIs where only some CLIs can be used; with none, a role keeps its first. */
export const defaultAgents = (
  usable: (cli: RoleBinding["cli"]) => boolean,
): ResolvedDoSettings["agents"] => {
  const first = (role: "implement" | "testAuthor" | "investigate" | "check" | "judge") =>
    DEFAULT_CANDIDATES[role].find(({ cli }) => usable(cli)) ?? DEFAULT_CANDIDATES[role][0];
  const each = (role: "review" | "verify"): ReadonlyArray<RoleBinding> => {
    const found = DEFAULT_CANDIDATES[role].each.filter(({ cli }) => usable(cli));
    return found.length > 0 ? found : [DEFAULT_CANDIDATES[role].or];
  };
  return {
    implement: first("implement"),
    testAuthor: first("testAuthor"),
    investigate: first("investigate"),
    review: each("review"),
    verify: each("verify"),
    check: first("check"),
    judge: first("judge"),
  };
};

const DEFAULT_SETTINGS: ResolvedDoSettings = {
  confirm: { start: "auto", finish: "auto" },
  testFirst: "auto",
  webSearch: true,
  commands: true,
  browser: true,
  agents: defaultAgents(() => true),
  rounds: { auto: 2, human: 1 },
  notes: "",
  quota: { switchAfterMinutes: 15, waitUpToMinutes: 300, onMissing: "proceed" },
};

type LayerTypeMap = {
  readonly global: GlobalSettings;
  readonly repo: RepoSettings;
  readonly override: OverrideSettings;
};

const schemaFor = <L extends InputLayer>(layer: L): Schema.Top =>
  layer === "override"
    ? OverrideSettingsSchema
    : layer === "global"
      ? GlobalSettingsSchema
      : RepoSettingsSchema;

/**
 * Decodes one settings layer strictly (`onExcessProperty: "error"`), giving a specific error
 * when a field belongs only to a narrower layer.
 */
export const decodeSettingsLayer = <L extends InputLayer>(
  layer: L,
  raw: unknown,
  where: string,
): Effect.Effect<LayerTypeMap[L], CliError.UserError> =>
  Effect.gen(function* () {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return yield* refuse(`${inline(where)} must be a JSON object`);
    }
    if (layer === "global") {
      const forbidden = REPO_ONLY_KEYS.filter((k) => Object.hasOwn(raw, k));
      if (forbidden.length > 0) {
        return yield* refuse(
          `${inline(where)} has repo-only field(s) ${forbidden.join(", ")}; move them to the repo settings file`,
        );
      }
    }
    if (layer === "repo") {
      const forbidden = GLOBAL_ONLY_KEYS.filter((k) => Object.hasOwn(raw, k));
      if (forbidden.length > 0) {
        return yield* refuse(
          `${inline(where)} has global-only field(s) ${forbidden.join(", ")}; move them to the global settings file`,
        );
      }
    }
    if (layer === "override") {
      const forbidden = GLOBAL_ONLY_FOR_OVERRIDE.filter((k) => Object.hasOwn(raw, k));
      if (forbidden.length > 0) {
        return yield* refuse(
          `${inline(where)} cannot override ${forbidden.join(", ")}; prompt overrides allow only confirm, testFirst, webSearch, commands, browser, defaultFlow, agents, rounds, notes, and fixes`,
        );
      }
    }
    const decoded = yield* Schema.decodeUnknownEffect(
      schemaFor(layer) as Schema.Codec<LayerTypeMap[L]>,
      { onExcessProperty: "error" },
    )(raw).pipe(
      Effect.mapError((error) =>
        refuse(
          `${inline(where)} is invalid: ${error.message}`.split("\n").map(unhidden).join("\n"),
          error,
        ),
      ),
    );
    if (layer !== "override") {
      // Relative mounts would be ambiguous across global/repo settings files.
      const machine = decoded as GlobalSettings;
      const relClaude = machine.claude?.mounts?.find((m) => !isAbsolute(m.host));
      if (relClaude !== undefined) {
        return yield* refuse(
          `${inline(where)}: claude.mounts host ${inline(relClaude.host)} must be an absolute path (relative paths are not allowed in settings files)`,
        );
      }
      const relTool = machine.toolchain?.mounts?.find((p) => !isAbsolute(p));
      if (relTool !== undefined) {
        return yield* refuse(
          `${inline(where)}: toolchain.mounts path ${inline(relTool)} must be an absolute path (relative paths are not allowed in settings files)`,
        );
      }
    }
    return decoded;
  });

/** Strictly validates a persisted `ResolvedDoSettings` object (e.g. inside `plan.json`). */
export const decodeResolvedDoSettings = (
  raw: unknown,
  where: string,
): Effect.Effect<ResolvedDoSettings, CliError.UserError> =>
  Effect.gen(function* () {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return yield* refuse(`${inline(where)} の settings は JSON オブジェクトである必要があります`);
    }
    const decoded = yield* Schema.decodeUnknownEffect(ResolvedDoSettingsSchema, {
      onExcessProperty: "error",
    })(raw).pipe(
      Effect.mapError((error) =>
        refuse(
          `${inline(where)} の settings の形式が不正です: ${error.message}`
            .split("\n")
            .map(unhidden)
            .join("\n"),
          error,
        ),
      ),
    );
    if (decoded.quota.switchAfterMinutes > decoded.quota.waitUpToMinutes) {
      return yield* refuse(
        `${inline(where)} の settings.quota.switchAfterMinutes (${decoded.quota.switchAfterMinutes}) が waitUpToMinutes (${decoded.quota.waitUpToMinutes}) より長くなっています`,
      );
    }
    if (decoded.testFirst !== undefined && decoded.agents.testAuthor === undefined) {
      return yield* refuse(`${inline(where)} の settings.agents.testAuthor がありません`);
    }
    // Stage 1 saved plans lack testFirst / agents.testAuthor; keep testFirst undefined so
    // decideTestFirst reports the legacy-plan reason instead of "never".
    return {
      ...decoded,
      agents: {
        ...decoded.agents,
        testAuthor: decoded.agents.testAuthor ?? DEFAULT_SETTINGS.agents.testAuthor,
      },
    };
  });

const pick = <T>(
  fallback: T,
  entries: ReadonlyArray<readonly [InputLayer, T | undefined]>,
): { readonly value: T; readonly source: SettingsLayer } => {
  let value = fallback;
  let source: SettingsLayer = "default";
  for (const [layer, next] of entries) {
    if (next !== undefined) {
      value = next;
      source = layer;
    }
  }
  return { value, source };
};

/** Pure 4-layer merge: default -> global -> repo -> override, tracking each field's source. */
export const mergeDoSettings = (layers: {
  readonly global?: GlobalSettings;
  readonly repo?: RepoSettings;
  readonly override?: OverrideSettings;
}): Effect.Effect<
  { readonly settings: ResolvedDoSettings; readonly sources: DoSettingsSources },
  CliError.UserError
> =>
  Effect.gen(function* () {
    const { global, repo, override } = layers;
    const g = global;
    const r = repo;
    const o = override;

    const start = pick(DEFAULT_SETTINGS.confirm.start, [
      ["global", g?.confirm?.start],
      ["repo", r?.confirm?.start],
      ["override", o?.confirm?.start],
    ]);
    const finish = pick(DEFAULT_SETTINGS.confirm.finish, [
      ["global", g?.confirm?.finish],
      ["repo", r?.confirm?.finish],
      ["override", o?.confirm?.finish],
    ]);
    const testFirst = pick<ConfirmMode>(DEFAULT_SETTINGS.testFirst ?? "auto", [
      ["global", g?.testFirst],
      ["repo", r?.testFirst],
      ["override", o?.testFirst],
    ]);
    const webSearch = pick<boolean>(DEFAULT_SETTINGS.webSearch ?? true, [
      ["global", g?.webSearch],
      ["repo", r?.webSearch],
      ["override", o?.webSearch],
    ]);
    const commands = pick<boolean>(DEFAULT_SETTINGS.commands ?? true, [
      ["global", g?.commands],
      ["repo", r?.commands],
      ["override", o?.commands],
    ]);
    const browser = pick<boolean>(DEFAULT_SETTINGS.browser ?? true, [
      ["global", g?.browser],
      ["repo", r?.browser],
      ["override", o?.browser],
    ]);
    const defaultFlowImpl = pick<string | undefined>(undefined, [
      ["global", g?.defaultFlow?.implement],
      ["repo", r?.defaultFlow?.implement],
      ["override", o?.defaultFlow?.implement],
    ]);
    const defaultFlowInv = pick<string | undefined>(undefined, [
      ["global", g?.defaultFlow?.investigate],
      ["repo", r?.defaultFlow?.investigate],
      ["override", o?.defaultFlow?.investigate],
    ]);
    const defaultFlowChk = pick<string | undefined>(undefined, [
      ["global", g?.defaultFlow?.checks],
      ["repo", r?.defaultFlow?.checks],
      ["override", o?.defaultFlow?.checks],
    ]);
    const defaultFlow =
      defaultFlowImpl.value === undefined &&
      defaultFlowInv.value === undefined &&
      defaultFlowChk.value === undefined
        ? undefined
        : {
            ...(defaultFlowImpl.value === undefined ? {} : { implement: defaultFlowImpl.value }),
            ...(defaultFlowInv.value === undefined ? {} : { investigate: defaultFlowInv.value }),
            ...(defaultFlowChk.value === undefined ? {} : { checks: defaultFlowChk.value }),
          };

    const implement = pick(DEFAULT_SETTINGS.agents.implement, [
      ["global", g?.agents?.implement],
      ["repo", r?.agents?.implement],
      ["override", o?.agents?.implement],
    ]);
    const testAuthor = pick(DEFAULT_SETTINGS.agents.testAuthor, [
      ["global", g?.agents?.testAuthor],
      ["repo", r?.agents?.testAuthor],
      ["override", o?.agents?.testAuthor],
    ]);
    const investigate = pick(DEFAULT_SETTINGS.agents.investigate, [
      ["global", g?.agents?.investigate],
      ["repo", r?.agents?.investigate],
      ["override", o?.agents?.investigate],
    ]);
    const review = pick(DEFAULT_SETTINGS.agents.review, [
      ["global", g?.agents?.review],
      ["repo", r?.agents?.review],
      ["override", o?.agents?.review],
    ]);
    const verify = pick(DEFAULT_SETTINGS.agents.verify, [
      ["global", g?.agents?.verify],
      ["repo", r?.agents?.verify],
      ["override", o?.agents?.verify],
    ]);
    const check = pick(DEFAULT_SETTINGS.agents.check, [
      ["global", g?.agents?.check],
      ["repo", r?.agents?.check],
      ["override", o?.agents?.check],
    ]);
    const judge = pick(DEFAULT_SETTINGS.agents.judge, [
      ["global", g?.agents?.judge],
      ["repo", r?.agents?.judge],
      ["override", o?.agents?.judge],
    ]);

    const roundsAuto = pick(DEFAULT_SETTINGS.rounds.auto, [
      ["global", g?.rounds?.auto],
      ["repo", r?.rounds?.auto],
      ["override", o?.rounds?.auto],
    ]);
    const roundsHuman = pick(DEFAULT_SETTINGS.rounds.human, [
      ["global", g?.rounds?.human],
      ["repo", r?.rounds?.human],
      ["override", o?.rounds?.human],
    ]);

    const waitUpTo = pick(DEFAULT_SETTINGS.quota.waitUpToMinutes, [
      ["global", g?.quota?.waitUpToMinutes],
      ["repo", r?.quota?.waitUpToMinutes],
    ]);
    const switchAfter = pick(Math.min(DEFAULT_SETTINGS.quota.switchAfterMinutes, waitUpTo.value), [
      ["global", g?.quota?.switchAfterMinutes],
      ["repo", r?.quota?.switchAfterMinutes],
    ]);
    const onMissing = pick(DEFAULT_SETTINGS.quota.onMissing, [
      ["global", g?.quota?.onMissing],
      ["repo", r?.quota?.onMissing],
    ]);
    if (switchAfter.value > waitUpTo.value) {
      return yield* refuse(
        `quota.switchAfterMinutes (${switchAfter.value}) is longer than quota.waitUpToMinutes (${waitUpTo.value})`,
      );
    }

    const machine = pick<GlobalSettings["machine"]>(undefined, [["global", g?.machine]]);
    const claude = pick<GlobalSettings["claude"]>(undefined, [
      ["global", g?.claude],
      ["repo", r?.claude],
    ]);
    const toolchain = pick<GlobalSettings["toolchain"]>(undefined, [
      ["global", g?.toolchain],
      ["repo", r?.toolchain],
    ]);
    const visibility = pick<"private" | "public" | undefined>(undefined, [["repo", r?.visibility]]);
    const protectedPaths = pick<ReadonlyArray<string> | undefined>(undefined, [
      ["repo", r?.protectedPaths],
    ]);
    const rules = pick<ResolvedDoSettings["rules"]>(undefined, [["repo", r?.rules]]);
    const tests = pick<ReadonlyArray<DoTestSpec> | undefined>(undefined, [["repo", r?.tests]]);
    const testsToolchainDigest = r?.testsToolchainDigest;
    const checks = r?.checks;
    const afterInstall = r?.afterInstall;
    const fixes = pick<ReadonlyArray<DoFix> | undefined>(undefined, [
      ["global", g?.fixes],
      ["repo", r?.fixes],
      ["override", o?.fixes],
    ]);
    const bun = pick<string | undefined>(undefined, [["repo", r?.bun]]);

    const noteParts = (
      [
        ["global", g?.notes],
        ["repo", r?.notes],
        ["override", o?.notes],
      ] as const
    ).filter((entry): entry is readonly [InputLayer, string] => {
      const text = entry[1];
      return text !== undefined && text.trim().length > 0;
    });

    const settings: ResolvedDoSettings = {
      confirm: { start: start.value, finish: finish.value },
      testFirst: testFirst.value,
      webSearch: webSearch.value,
      commands: commands.value,
      browser: browser.value,
      ...(defaultFlow === undefined ? {} : { defaultFlow }),
      agents: {
        implement: implement.value,
        testAuthor: testAuthor.value,
        investigate: investigate.value,
        review: review.value,
        verify: verify.value,
        check: check.value,
        judge: judge.value,
      },
      rounds: { auto: roundsAuto.value, human: roundsHuman.value },
      notes: noteParts.map(([, text]) => text).join("\n\n"),
      quota: {
        switchAfterMinutes: switchAfter.value,
        waitUpToMinutes: waitUpTo.value,
        onMissing: onMissing.value,
      },
      ...(machine.value === undefined ? {} : { machine: machine.value }),
      ...(claude.value === undefined ? {} : { claude: claude.value }),
      ...(toolchain.value === undefined ? {} : { toolchain: toolchain.value }),
      ...(visibility.value === undefined ? {} : { visibility: visibility.value }),
      ...(protectedPaths.value === undefined ? {} : { protectedPaths: protectedPaths.value }),
      ...(rules.value === undefined ? {} : { rules: rules.value }),
      ...(tests.value === undefined ? {} : { tests: tests.value }),
      ...(testsToolchainDigest === undefined ? {} : { testsToolchainDigest }),
      ...(checks === undefined ? {} : { checks }),
      ...(bun.value === undefined ? {} : { bun: bun.value }),
      ...(afterInstall === undefined ? {} : { afterInstall }),
      ...(fixes.value === undefined ? {} : { fixes: fixes.value }),
    };

    const sources: DoSettingsSources = {
      confirm: { start: start.source, finish: finish.source },
      testFirst: testFirst.source,
      webSearch: webSearch.source,
      commands: commands.source,
      browser: browser.source,
      defaultFlow: {
        implement: defaultFlowImpl.source,
        investigate: defaultFlowInv.source,
        checks: defaultFlowChk.source,
      },
      agents: {
        implement: implement.source,
        testAuthor: testAuthor.source,
        investigate: investigate.source,
        review: review.source,
        verify: verify.source,
        check: check.source,
        judge: judge.source,
      },
      rounds: { auto: roundsAuto.source, human: roundsHuman.source },
      notes: noteParts.map(([layer]) => layer),
      quota: {
        switchAfterMinutes: switchAfter.source,
        waitUpToMinutes: waitUpTo.source,
        onMissing: onMissing.source,
      },
      machine: machine.source,
      claude: claude.source,
      toolchain: toolchain.source,
      visibility: visibility.source,
      protectedPaths: protectedPaths.source,
      rules: rules.source,
      tests: tests.source,
      fixes: fixes.source,
      bun: bun.source,
    };

    return { settings, sources };
  });

/**
 * Purely overlays per-step agents defined in `recipe` onto `loaded.settings.agents`.
 * Precedence: request override (`sources.agents.* === "override"`) > recipe > repo > global > default.
 */
export const settingsWithRecipe = <
  T extends { readonly settings: ResolvedDoSettings; readonly sources: DoSettingsSources },
>(
  loaded: T,
  recipe: Recipe,
): T => {
  let testAuthor = loaded.settings.agents.testAuthor;
  let implement = loaded.settings.agents.implement;
  let investigate = loaded.settings.agents.investigate;
  let review = loaded.settings.agents.review;
  let verify = loaded.settings.agents.verify;
  let check = loaded.settings.agents.check;
  let judge = loaded.settings.agents.judge;

  let srcTestAuthor = loaded.sources.agents.testAuthor;
  let srcImplement = loaded.sources.agents.implement;
  let srcInvestigate = loaded.sources.agents.investigate;
  let srcReview = loaded.sources.agents.review;
  let srcVerify = loaded.sources.agents.verify;
  let srcCheck = loaded.sources.agents.check;
  let srcJudge = loaded.sources.agents.judge;

  let changed = false;

  for (const s of beforeRoundsOf(recipe)) {
    if (s.step === "testFirst" && s.agent !== undefined && srcTestAuthor !== "override") {
      testAuthor = s.agent;
      srcTestAuthor = "recipe";
      changed = true;
    }
  }
  for (const s of roundsOf(recipe)) {
    if (s.step === "implement" && s.agent !== undefined && srcImplement !== "override") {
      implement = s.agent;
      srcImplement = "recipe";
      changed = true;
    } else if (s.step === "investigate" && s.agent !== undefined && srcInvestigate !== "override") {
      investigate = s.agent;
      srcInvestigate = "recipe";
      changed = true;
    } else if (s.step === "check" && s.agent !== undefined && srcCheck !== "override") {
      check = s.agent;
      srcCheck = "recipe";
      changed = true;
    } else if (s.step === "review") {
      if (s.agents !== undefined && srcReview !== "override") {
        review = s.agents;
        srcReview = "recipe";
        changed = true;
      }
      if (s.verify !== undefined && srcVerify !== "override") {
        verify = s.verify;
        srcVerify = "recipe";
        changed = true;
      }
    }
  }
  if (recipe.judge?.agent !== undefined && srcJudge !== "override") {
    judge = recipe.judge.agent;
    srcJudge = "recipe";
    changed = true;
  }

  if (!changed) return loaded;
  return {
    ...loaded,
    settings: {
      ...loaded.settings,
      agents: {
        implement,
        testAuthor,
        investigate,
        review,
        verify,
        check,
        judge,
      },
    },
    sources: {
      ...loaded.sources,
      agents: {
        implement: srcImplement,
        testAuthor: srcTestAuthor,
        investigate: srcInvestigate,
        review: srcReview,
        verify: srcVerify,
        check: srcCheck,
        judge: srcJudge,
      },
    },
  };
};

const isEnoent = (error: CliError.UserError): boolean =>
  typeof error.cause === "object" &&
  error.cause !== null &&
  "code" in error.cause &&
  (error.cause as { readonly code?: unknown }).code === "ENOENT";

const MAX_SETTINGS_BYTES = 16 * 2 ** 20;

const readRegularJsonWithHash = (
  file: string,
  what: string,
): Effect.Effect<{ readonly raw: unknown; readonly sha256: string }, CliError.UserError> =>
  Effect.gen(function* () {
    const bytes = yield* Effect.try({
      try: () => {
        const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile()) throw new Error("not a regular file");
          if (stat.size > MAX_SETTINGS_BYTES) {
            throw new Error(`more than ${MAX_SETTINGS_BYTES} bytes`);
          }
          return readFileSync(fd);
        } finally {
          closeSync(fd);
        }
      },
      catch: (error) => refuse(`cannot read ${what} ${file}: ${messageOf(error)}`, error),
    });
    const raw = yield* Effect.try({
      try: () => JSON.parse(bytes.toString("utf8")) as unknown,
      catch: (error) => refuse(`${what} ${file} is not JSON`, error),
    });
    return { raw, sha256: createHash("sha256").update(bytes).digest("hex") };
  });

const readOptionalGlobal = (
  file: string,
): Effect.Effect<
  { readonly exists: boolean; readonly value?: GlobalSettings },
  CliError.UserError
> =>
  parseSpec(file, "global settings").pipe(
    Effect.flatMap((raw) =>
      decodeSettingsLayer("global", raw, file).pipe(
        Effect.map((value) => ({ exists: true, value })),
      ),
    ),
    Effect.catchIf(isEnoent, () => Effect.succeed({ exists: false })),
  );

const readOptionalRepo = (
  file: string,
): Effect.Effect<
  {
    readonly exists: boolean;
    readonly value?: RepoSettings;
    readonly snapshot: RepoSettingsSnapshot;
  },
  CliError.UserError
> =>
  readRegularJsonWithHash(file, "repo settings").pipe(
    Effect.flatMap(({ raw, sha256 }) =>
      decodeSettingsLayer("repo", raw, file).pipe(
        Effect.map((value) => ({
          exists: true,
          value,
          snapshot: {
            exists: true as const,
            sha256,
            raw: raw as Readonly<Record<string, unknown>>,
          },
        })),
      ),
    ),
    Effect.catchIf(isEnoent, () =>
      Effect.succeed({ exists: false, snapshot: { exists: false as const } }),
    ),
  );

/** Reads only global settings (when running outside any git repository). */
export const loadGlobalDoSettings = (
  env?: NodeJS.ProcessEnv,
): Effect.Effect<
  {
    readonly home: string;
    readonly settings: ResolvedDoSettings;
    readonly sources: DoSettingsSources;
  },
  CliError.UserError
> =>
  Effect.gen(function* () {
    const home = yield* resolveDoHome(env);
    const globalRead = yield* readOptionalGlobal(join(home, "settings.json"));
    const merged = yield* mergeDoSettings(
      globalRead.value === undefined ? {} : { global: globalRead.value },
    );
    return { home, settings: merged.settings, sources: merged.sources };
  });

/** Reads global and repo settings files (if present), applies optional override, and merges. */
export const loadDoSettings = (options?: {
  readonly repoDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly override?: unknown;
}): Effect.Effect<LoadedDoSettings, CliError.UserError> =>
  Effect.gen(function* () {
    const paths = yield* resolveDoPaths({ repoDir: options?.repoDir, env: options?.env });
    const globalRead = yield* readOptionalGlobal(paths.globalSettingsPath);
    const repoRead = yield* readOptionalRepo(paths.repoSettingsPath);
    const override =
      options?.override === undefined
        ? undefined
        : yield* decodeSettingsLayer("override", options.override, "prompt override");
    const merged = yield* mergeDoSettings({
      ...(globalRead.value === undefined ? {} : { global: globalRead.value }),
      ...(repoRead.value === undefined ? {} : { repo: repoRead.value }),
      ...(override === undefined ? {} : { override }),
    });
    return {
      home: paths.home,
      repoRoot: paths.repoRoot,
      worktreeRoot: paths.worktreeRoot,
      files: {
        global: { path: paths.globalSettingsPath, exists: globalRead.exists },
        repo: { path: paths.repoSettingsPath, exists: repoRead.exists },
      },
      repoSnapshot: repoRead.snapshot,
      settings: merged.settings,
      sources: merged.sources,
    };
  });

export const CLT_USR = "/Library/Developer/CommandLineTools/usr";
const CLT_GIT = `${CLT_USR}/bin/git`;

/** Whether macOS Command Line Tools git is installed at its standard path. */
export const hasCltGit = (): boolean => {
  const st = statSync(CLT_GIT, { throwIfNoEntry: false });
  return st !== undefined && st.isFile() && (st.mode & 0o111) !== 0;
};

/**
 * Of no settings but the repository's: Seatbelt says "not permitted" of a file outside the box that
 * is not there either, and git warns of each (/etc/gitattributes, ~/.config/git/ignore), which some
 * tools take for a failure.
 */
const MAC_GIT_SHIM = [
  "#!/bin/sh",
  "export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 XDG_CONFIG_HOME=/dev/null",
  `exec ${CLT_GIT} "$@"`,
  "",
].join("\n");

/**
 * Where it is: a folder named by what it says. The proof of a check names the folder and not the
 * file in it, and an older one stays as it was for the plans and the boxes that have it.
 */
export const macGitShimDir = (home: string): string =>
  join(
    home,
    "tools",
    `git-${createHash("sha256").update(MAC_GIT_SHIM).digest("hex").slice(0, 12)}`,
  );

/** Finds an executable `claude` binary on PATH and resolves symlinks to its real path. */
export const findClaudeOnPath = (env: NodeJS.ProcessEnv = process.env): string | undefined => {
  const pathEnv = env.PATH ?? "";
  for (const dir of pathEnv.split(":")) {
    if (dir === "") continue;
    const candidate = join(dir, "claude");
    try {
      const st = statSync(candidate, { throwIfNoEntry: false });
      if (st?.isFile() && (st.mode & 0o111) !== 0) {
        return realpathSync.native(candidate);
      }
    } catch {
      // Ignore unreadable PATH entries.
    }
  }
  return undefined;
};

const orderMounts = (mounts: ReadonlyArray<string>): ReadonlyArray<string> => {
  const unique = [...new Set(mounts.filter(mountable))];
  // Parent mounts must precede nested mounts for sandbox driver validation.
  return unique.toSorted((a, b) => (isWithin(b, a) ? -1 : isWithin(a, b) ? 1 : 0));
};

/**
 * Applies macOS runtime defaults for `claude.mounts` (the resolved claude binary when unset) and
 * `toolchain` (current node + CLT git shim when available). Linux keeps defaults in `live.ts`.
 */
export const applyMachineDefaults = (
  settings: ResolvedDoSettings,
  options: {
    readonly home: string;
    readonly platform: "mac" | "linux";
    readonly nodePath: string;
    readonly claudePath: string | undefined;
    readonly hasCltGit: boolean;
  },
): ResolvedDoSettings => {
  if (options.platform !== "mac") return settings;
  const claudeReal = settings.machine?.claude ?? options.claudePath;
  const claude =
    settings.claude?.mounts === undefined && claudeReal !== undefined && mountable(claudeReal)
      ? { ...settings.claude, mounts: [{ host: claudeReal }] }
      : settings.claude;

  let toolchain = settings.toolchain;
  if (toolchain === undefined) {
    const nodeBin = dirname(options.nodePath);
    const nodeMounts = macNodeMounts(options.nodePath);
    if (options.hasCltGit) {
      const homeCanon = canonicalizeWithMissingTail(options.home, (p) => realpathSync.native(p));
      const shimDir = macGitShimDir(homeCanon);
      const mounts = orderMounts([...nodeMounts, CLT_USR, shimDir]);
      toolchain = {
        commands: { node: options.nodePath },
        path: [shimDir, nodeBin, `${CLT_USR}/bin`, "/usr/bin", "/bin"],
        ...(mounts.length === 0 ? {} : { mounts }),
      };
    } else {
      const mounts = orderMounts(nodeMounts);
      toolchain = {
        commands: { node: options.nodePath },
        path: [nodeBin, "/usr/bin", "/bin"],
        ...(mounts.length === 0 ? {} : { mounts }),
      };
    }
  }

  return {
    ...settings,
    ...(claude === undefined ? {} : { claude }),
    ...(toolchain === undefined ? {} : { toolchain }),
  };
};

/** Whether `path` is the git that its folder is named by: a file, no link, that runs. */
const isMacGitShim = (path: string): boolean => {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o100) === 0) return false;
    // By size first: what is in its place may be of any length.
    return stat.size === MAC_GIT_SHIM.length && readFileSync(fd, "utf8") === MAC_GIT_SHIM;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};

/**
 * Creates the git of `macGitShimDir` (0700) so macOS boxes can invoke CLT git without xcrun, and
 * anew where what is there is not it.
 */
export const ensureMacGitShim = (home: string): Effect.Effect<string, CliError.UserError> =>
  Effect.try({
    try: () => {
      const shimDir = macGitShimDir(home);
      const missing: Array<string> = [];
      for (let at = shimDir; !existsSync(at); at = dirname(at)) missing.unshift(at);
      for (const made of missing) {
        // Another command may have made it by now.
        mkdirSync(made, { recursive: true });
        chmodSync(made, 0o700);
      }
      const shimPath = join(shimDir, "git");
      if (!isMacGitShim(shimPath)) {
        const tmp = join(shimDir, `.git.${randomBytes(6).toString("hex")}.tmp`);
        try {
          writeFileSync(tmp, MAC_GIT_SHIM, { mode: 0o700, flag: "wx" });
          chmodSync(tmp, 0o700);
          renameSync(tmp, shimPath);
        } catch (error) {
          rmSync(tmp, { force: true });
          throw error;
        }
      }
      return shimPath;
    },
    catch: (error) =>
      refuse(`cannot prepare macOS git shim under ${inline(home)}: ${messageOf(error)}`, error),
  });

/** The same for a saved plan, before each time it runs: its git may be lost or spoilt by then. */
export const ensurePlannedGit = (
  home: string,
  toolchain: { readonly path: ReadonlyArray<string> } | undefined,
): Effect.Effect<unknown, CliError.UserError> =>
  Effect.suspend(() => {
    const own = canonicalizeWithMissingTail(home, (path) => realpathSync.native(path));
    return toolchain?.path.includes(macGitShimDir(own)) === true
      ? ensureMacGitShim(own)
      : Effect.void;
  });
