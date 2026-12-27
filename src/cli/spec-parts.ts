import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Effect, Schema, Struct } from "effect";
import { CliError } from "effect/cli";
import { MAX_CANDIDATES } from "../ir/cast.ts";
import type { Cast, GraphIR, RepoPolicy, RoleBinding } from "../ir/types.ts";
import { isToolPort } from "../mcp/tool-name.ts";
import { accountKey } from "../quota/policy.ts";
import { CLAUDE_EFFORTS } from "../sandbox/claude/args.ts";
import { isCleanAbsolute, isWithin } from "../sandbox/spec.ts";
import { inline, named } from "../surface/name.ts";

/*
 * What the specs of `fcktory run` and `fcktory replay` have in common, and what both check: the
 * cast, and the machine. Nothing here ships, nor loads what does (m4-council-replay.md §4).
 */

export const refuse = (userMessage: string, cause?: unknown) =>
  new CliError.UserError({ cause: cause ?? userMessage, userMessage });

export const Text = Schema.String.check(Schema.isMinLength(1));

export const VENDORS = ["anthropic", "openai", "google", "cognition"] as const;

/**
 * A role's binding, decoded field by field (review #7, audit B3), its fallback too: fields
 * not listed are dropped, never passed on unchecked. What fcktory run can drive is checked
 * after (liveBindingProblem).
 */
export const Binding: Schema.Codec<RoleBinding> = Schema.Struct({
  vendor: Schema.Literals(VENDORS),
  cli: Schema.Literals(["claude", "codex", "agy", "devin"]),
  accountId: Text,
  // claude's model name, as buildClaudeArgs takes it (review #35).
  model: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:[\]-]*$/)),
  authProfile: Schema.Literals(["subscription", "api_key"]),
  effort: Schema.optional(Schema.String),
  zdrVerified: Schema.optional(Schema.Boolean),
  reservePercent: Schema.optional(Schema.Number),
  fallback: Schema.optional(Schema.suspend((): Schema.Codec<RoleBinding> => Binding)),
});

/** The CLIs with a live adapter, each with its own vendor's models (codex since M4-2c, agy since M4-2i-4). */
const LIVE: Partial<Record<RoleBinding["cli"], RoleBinding["vendor"]>> = {
  claude: "anthropic",
  codex: "openai",
  agy: "google",
};

/**
 * Each live AI has its subscription's login only: a role bound otherwise would run on that
 * login anyway, or not at all (audit B3).
 */
const candidateProblem = (role: string, binding: RoleBinding): string | undefined =>
  LIVE[binding.cli] !== binding.vendor
    ? `role ${inline(role)} is bound to ${binding.vendor}/${binding.cli}; fcktory run drives claude, codex and agy only`
    : binding.authProfile !== "subscription"
      ? `role ${inline(role)} uses ${binding.authProfile}; fcktory run has the subscription's token only`
      : binding.cli === "claude" &&
          binding.effort !== undefined &&
          !CLAUDE_EFFORTS.includes(binding.effort)
        ? `role ${inline(role)} has effort ${inline(binding.effort)}; claude takes ${CLAUDE_EFFORTS.join(", ")} only`
        : undefined;

/** The same of every fallback: a run may switch to it hours after it started. */
const liveBindingProblem = (role: string, binding: RoleBinding): string | undefined => {
  let length = 0;
  for (let at: RoleBinding | undefined = binding; at !== undefined; at = at.fallback) length += 1;
  return length > MAX_CANDIDATES
    ? `role ${inline(role)} has ${length} candidates (its binding and each fallback in turn); at most ${MAX_CANDIDATES} are ever used`
    : candidatesOf(binding)
        .map((candidate) => candidateProblem(role, candidate))
        .find((problem) => problem !== undefined);
};

/** What a role may run on: its binding, then the fallback of each in turn. */
export const candidatesOf = (binding: RoleBinding): ReadonlyArray<RoleBinding> => {
  const found: Array<RoleBinding> = [];
  for (
    let at: RoleBinding | undefined = binding;
    at !== undefined && found.length < MAX_CANDIDATES;
    at = at.fallback
  )
    found.push(at);
  return found;
};

/**
 * Why a run may not go on in this environment: its owner's word (`startedBy`) lets a public
 * repository use their subscriptions on their own machine, and this one looks like CI, which
 * a stranger's pull request can set off.
 */
export const ciProblem = (cast: Cast, policy: RepoPolicy): string | undefined => {
  if (policy.visibility !== "public" || policy.startedBy !== "owner") return undefined;
  const role = Object.entries(cast).find(([, binding]) =>
    candidatesOf(binding).some(({ authProfile }) => authProfile === "subscription"),
  )?.[0];
  const ci = ["CI", "GITHUB_ACTIONS"].find(
    (name) => !["", "false", "0"].includes(process.env[name] ?? ""),
  );
  return role === undefined || ci === undefined
    ? undefined
    : `role ${inline(role)} uses a subscription on a public repo, which only its owner may start, on their own machine and never in CI (${ci} is set)`;
};

/**
 * A fallback on the account of a candidate before it: the ledger counts by account, so it is
 * out of quota whenever that one is. One line for each.
 */
export const sameAccounts = (cast: Cast): ReadonlyArray<Record<string, unknown>> =>
  Object.entries(cast).flatMap(([role, binding]) => {
    const seen = new Map<string, number>();
    return candidatesOf(binding).flatMap(({ vendor, accountId, model }, i) => {
      const account = accountKey(vendor, accountId);
      const sameAs = seen.get(account);
      if (sameAs === undefined) {
        seen.set(account, i + 1);
        return [];
      }
      return [{ event: "fallback.same_account", role, candidate: i + 1, sameAs, vendor, model }];
    });
  });

/**
 * A step that would send a prompt to agy again by itself once a run failed after it was sent
 * (docs/design/m4-adapters.md §7), and the failures it does so for: never done to Google's
 * subscription, whose terms are strict on automation. Any failure may come after the prompt;
 * only a turn that ended well without a submission (`no_submit`) may be tried again. Says so.
 */
export const resendingStep = (graph: GraphIR, cast: Cast): string | undefined => {
  for (const node of Object.values(graph.nodes)) {
    if (node.kind !== "ai") continue;
    const failures = node.retry?.on.filter((failure) => failure !== "no_submit") ?? [];
    const binding = cast[node.role];
    if (binding === undefined || failures.length === 0) continue;
    if (candidatesOf(binding).some(({ cli }) => cli === "agy"))
      return `step '${inline(node.id)}' has ${failures.map((failure) => `"${failure}"`).join(", ")} in its retry.on, and its role may run agy: a prompt already sent to Google would be sent again by itself; leave only "no_submit" in retry.on`;
  }
  return undefined;
};

/** A port a CLI would refuse only once it is that step's turn, or take into its prompt. */
export const portProblem = (graph: GraphIR): string | undefined => {
  for (const node of Object.values(graph.nodes)) {
    const bad =
      node.kind === "ai"
        ? Object.keys(node.portJsonSchemas).find((port) => !isToolPort(port))
        : undefined;
    if (bad !== undefined)
      return `the step '${inline(node.id)}' has the port ${named(bad)}, which no tool can be named after: only a-z, 0-9 and _ may be in it`;
  }
  return undefined;
};

/** An exact version, as bun itself says it. */
export const BUN_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** Tool names as claude knows them (args.ts's rule), each once. */
const ToolName = Schema.String.check(Schema.isPattern(/^[A-Z][A-Za-z]*$/));
/** Box paths the drivers fill themselves (src/sandbox/spec.ts's list, as validateSpec has it). */
const RESERVED_BOX = [
  "/proc",
  "/dev",
  "/usr",
  "/etc",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/opt/fck",
  "/run/fck",
];

/** A box path a mount may take (review #23): clean, absolute, not "/" and not reserved. */
export const mountable = (path: string) =>
  isCleanAbsolute(path) &&
  path !== "/" &&
  !RESERVED_BOX.some((reserved) => isWithin(path, reserved));

export const BoxPath = Schema.String.check(
  Schema.makeFilter(mountable, { expected: "a clean absolute path the driver does not reserve" }),
);
/** A host path: clean once resolved against the spec's directory (no control characters). */
export const HostPath = Schema.String.check(
  Schema.makeFilter(
    (path: string) =>
      path !== "" &&
      !Array.from({ length: path.length }, (_, i) => path.charCodeAt(i)).some(
        (c) => c < 0x20 || c === 0x7f,
      ),
    {
      expected: "a path without control characters",
    },
  ),
);

/**
 * A command or a directory of the box's PATH: clean and absolute, system and driver paths
 * included (the driver's own node is /opt/fck/node/bin/node; review #25, #32). No ":" (it
 * would split PATH).
 */
const BoxPathOrSystem = Schema.String.check(
  Schema.makeFilter((path: string) => isCleanAbsolute(path) && !path.includes(":"), {
    expected: "a clean absolute path without ':'",
  }),
);

const Mount = Schema.Struct({ host: HostPath, box: Schema.optional(BoxPath) });

export const CastField = Schema.Record(Schema.String, Binding);

/**
 * Repo-relative paths or globs that must not escape the repository root. None that would
 * protect nothing: `!` excludes nothing here, and white space at an end is a slip.
 */
export const ProtectedPaths = Schema.Array(
  Text.check(
    Schema.makeFilter(
      (path) =>
        !path.startsWith("/") &&
        !path.includes("\\") &&
        !path.split("/").includes("..") &&
        !path.startsWith("!") &&
        path === path.trim(),
      {
        expected:
          'a repository-relative path or glob without parent steps, with no "!" at its start and no white space at either end',
      },
    ),
  ),
);

const Argument = Text.check(
  Schema.makeFilter((arg) => !arg.includes("\u0000"), { expected: "an argument with no NUL" }),
);

/** Commands of the repository's own, run in this order wherever its packages were just installed. */
export const AfterInstall = Schema.Array(
  Schema.TupleWithRest(Schema.Tuple([Argument]), [Argument]),
).check(Schema.isMaxLength(8));

/** Installs what the lockfile of each checked tree names, with this very bun (deps-store.md §15). */
export const Dependencies = Schema.Struct({
  /** bun itself on this machine, neither a link nor a shim. */
  bun: HostPath,
  version: Schema.String.check(Schema.isPattern(BUN_VERSION)),
  afterInstall: Schema.optional(AfterInstall),
});

/** What a spec says of the machine it runs on. */
export const MachineFields = {
  dependencies: Schema.optional(Dependencies),
  lockfile: Schema.optional(Schema.NullOr(Schema.String)),
  toolchain: Schema.optional(
    Schema.Struct({
      commands: Schema.Record(Schema.String, BoxPathOrSystem),
      path: Schema.Array(BoxPathOrSystem).check(Schema.isMinLength(1)),
      mounts: Schema.optional(Schema.Array(HostPath)),
    }),
  ),
  claude: Schema.optional(
    Schema.Struct({
      mounts: Schema.optional(Schema.Array(Mount)),
      tools: Schema.optional(Schema.Array(ToolName)),
      maxTurns: Schema.optional(
        Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 100 })),
      ),
    }),
  ),
};
const Machine = Schema.Struct(MachineFields);

/** The same, checked, each path the spec file's directory's (audit N1). */
export interface MachineInput {
  readonly lockfile: string | null;
  readonly toolchain: (typeof Machine.Type)["toolchain"];
  readonly claude: NonNullable<(typeof Machine.Type)["claude"]>;
  /** None: a check sees no dependencies but those of the machine's own. */
  readonly dependencies?: typeof Dependencies.Type;
}

export const machineOf = (
  spec: typeof Machine.Type,
  file: string,
): Effect.Effect<MachineInput, CliError.UserError> =>
  Effect.gen(function* () {
    const here = dirname(resolve(file));
    const at = (path: string) => resolve(here, path);
    const tools = spec.claude?.tools ?? [];
    if (new Set(tools).size !== tools.length) {
      return yield* refuse("the spec's claude.tools names a tool twice");
    }
    // Review #27, #35: each mount as the driver will check it, its box defaulted to its
    // host: mountable, once, and after any mount that contains it.
    const mountsProblem = (what: string, boxes: ReadonlyArray<string>) => {
      const bad = boxes.find((box) => !mountable(box));
      if (bad !== undefined) return `the spec's ${what} mounts ${bad}, which the driver refuses`;
      if (new Set(boxes).size !== boxes.length)
        return `the spec's ${what} mounts one box path twice`;
      const early = boxes.find((box, i) =>
        boxes.some((other, j) => j > i && other !== box && isWithin(box, other)),
      );
      return early === undefined
        ? undefined
        : `the spec's ${what} mounts ${early} before the mount that contains it`;
    };
    const problem =
      mountsProblem(
        "claude.mounts",
        (spec.claude?.mounts ?? []).map((m) => m.box ?? resolve(here, m.host)),
      ) ??
      mountsProblem(
        "toolchain.mounts",
        (spec.toolchain?.mounts ?? []).map((m) => resolve(here, m)),
      );
    if (problem !== undefined) return yield* refuse(problem);
    const { dependencies } = spec;
    if (dependencies !== undefined && typeof spec.lockfile === "string") {
      return yield* refuse(
        "the spec has both dependencies and lockfile: what is installed goes by each tree's own lockfile, so leave lockfile out",
      );
    }
    const bun = dependencies === undefined ? undefined : at(dependencies.bun);
    if (bun !== undefined && !mountable(dirname(bun))) {
      return yield* refuse(
        `the spec's dependencies.bun ${bun} is in a folder the driver refuses to mount; put bun elsewhere`,
      );
    }
    const names = ["bun", ...Object.keys(spec.toolchain?.commands ?? { node: "node" })];
    const unknown = dependencies?.afterInstall?.find(([name]) => !names.includes(name));
    if (unknown !== undefined) {
      return yield* refuse(
        `the spec's dependencies.afterInstall runs '${inline(unknown[0])}', which the toolchain does not have`,
      );
    }
    return {
      ...(dependencies === undefined ? {} : { dependencies: { ...dependencies, bun: bun! } }),
      lockfile: spec.lockfile === undefined || spec.lockfile === null ? null : at(spec.lockfile),
      // Relative to the spec file, as every other path in it (audit N1).
      toolchain:
        spec.toolchain === undefined
          ? undefined
          : {
              ...spec.toolchain,
              ...(spec.toolchain.mounts === undefined
                ? {}
                : { mounts: spec.toolchain.mounts.map(at) }),
            },
      claude: {
        ...spec.claude,
        mounts: (spec.claude?.mounts ?? []).map((m) => ({
          host: at(m.host),
          box: m.box ?? at(m.host),
        })),
      },
    };
  });

/** Why roles so bound cannot run live, by the first that cannot. */
export const castProblem = (cast: typeof CastField.Type): string | undefined => {
  const roles = Object.keys(cast);
  const badRole = roles.find((role) => !role.startsWith("@"));
  return badRole !== undefined
    ? `the spec's cast role '${inline(badRole)}' must start with @`
    : roles
        .map((role) => liveBindingProblem(role, cast[role]!))
        .find((problem) => problem !== undefined);
};

/** What a replay takes of its case, and never of its spec (m4-council-replay.md §4). */
const OF_THE_CASE = [
  "flow",
  "policy",
  "repo",
  "baseTreeSha",
  "instructions",
  "rules",
  "ship",
  "quota",
];

/** The spec of a replay: who does the work, and what this machine is like. Nothing else. */
const ReplaySpecFile = Schema.Struct({
  cast: CastField,
  ...MachineFields,
});

export const parseSpec = (file: string, what = "the spec") =>
  Effect.gen(function* () {
    const text = yield* Effect.try({
      try: () => readSpecText(file),
      catch: (error) => refuse(`cannot read ${what} ${file}: ${messageOf(error)}`, error),
    });
    return yield* Effect.try({
      try: () => JSON.parse(text) as unknown,
      catch: (error) => refuse(`${what} ${file} is not JSON`, error),
    });
  });

/** Reads a replay's spec: a field that is the case's, or unknown, is refused and never dropped. */
export const readReplaySpec = (
  file: string,
): Effect.Effect<MachineInput & { readonly cast: Cast }, CliError.UserError> =>
  Effect.gen(function* () {
    const raw = yield* parseSpec(file);
    const given = OF_THE_CASE.filter(
      (field) => typeof raw === "object" && raw !== null && Object.hasOwn(raw, field),
    );
    if (given.length > 0) {
      return yield* refuse(
        `the spec has ${given.join(", ")}: a replay takes the flow, policy, base and instructions of its case, ships nothing, and stops when a quota runs out; leave only cast, toolchain, lockfile, dependencies and claude`,
      );
    }
    const spec = yield* Schema.decodeUnknownEffect(ReplaySpecFile)(raw, {
      onExcessProperty: "error",
    }).pipe(Effect.mapError((error) => refuse(`the spec is invalid: ${error.message}`, error)));
    const problem = castProblem(spec.cast);
    if (problem !== undefined) return yield* refuse(problem);
    const switching = Object.keys(spec.cast).find((role) => spec.cast[role]!.fallback);
    if (switching !== undefined) {
      return yield* refuse(
        `role ${inline(switching)} has a fallback: were the AI to change halfway, nobody could say what was compared`,
      );
    }
    return { cast: spec.cast as Cast, ...(yield* machineOf(spec, file)) };
  });

/** The cast a case recorded, its fallbacks left out, and the roles that had one. */
export const recordedCast = (
  recorded: Readonly<Record<string, unknown>>,
): Effect.Effect<
  { readonly cast: Cast; readonly dropped: ReadonlyArray<string>; readonly problem?: string },
  CliError.UserError
> =>
  Schema.decodeUnknownEffect(CastField)(recorded).pipe(
    Effect.mapError((error) => refuse(`the case's cast is invalid: ${error.message}`, error)),
    Effect.map((cast) => {
      const own = Object.fromEntries(
        Object.entries(cast).map(([role, binding]) => [role, Struct.omit(binding, ["fallback"])]),
      );
      const problem = castProblem(own);
      return {
        cast: own as Cast,
        dropped: Object.keys(cast).filter((role) => cast[role]!.fallback !== undefined),
        ...(problem === undefined ? {} : { problem }),
      };
    }),
  );

/** The most of a spec file read (audit N1). */
const SPEC_MAX_BYTES = 16 * 2 ** 20;

/** A regular file only (never waiting on a FIFO), and no bigger than SPEC_MAX_BYTES. */
const readSpecText = (file: string): string => {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("not a regular file");
    if (stat.size > SPEC_MAX_BYTES) throw new Error(`more than ${SPEC_MAX_BYTES} bytes`);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
};

export const messageOf = (error: unknown) =>
  error instanceof Error
    ? // Effect's own tagged errors may say it in `reason` alone (engine/services.ts, PartDefect).
      error.message === "" && "reason" in error
      ? String(error.reason)
      : error.message
    : typeof error === "object" && error !== null && "message" in error
      ? String(error.message)
      : String(error);

/** D15, as startRun checks it: the id is in URLs, branch names and paths. */
const RUN_ID = /^[A-Za-z0-9._-]{1,128}$/;

export const checkRunId = (id: string, flag: string) =>
  RUN_ID.test(id) && id !== "." && id !== ".."
    ? Effect.succeed(id)
    : Effect.fail(refuse(`${flag}: invalid run id '${id}' (letters, digits, . _ -; 128 at most)`));

export const checkReserve = (reserve: number) =>
  Number.isFinite(reserve) && reserve >= 0 && reserve <= 1
    ? Effect.succeed(reserve)
    : Effect.fail(refuse(`--reserve must be between 0 and 1, not ${reserve}`));

export const checkLease = (leaseMs: number) =>
  Number.isSafeInteger(leaseMs) && leaseMs >= 1000
    ? Effect.succeed(leaseMs)
    : Effect.fail(refuse(`--lease-ms must be a whole number of ms, 1000 or more, not ${leaseMs}`));
