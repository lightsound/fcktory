import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import { Context, Effect, Option, Schema } from "effect";
import { canonical, defaultHome, homeLockFile } from "../cli/live.ts";
import { messageOf } from "../spec/spec-parts.ts";
import { AGY_HOME, agyEnv, isAgyVersion } from "../sandbox/agy/policy.ts";
import { whyStopped } from "../sandbox/agy/stop-mark.ts";
import { ask, emptyHome, hasLogin, holdHome, renewHome } from "../sandbox/ai/home.ts";
import { CLAUDE_EFFORTS } from "../sandbox/claude/args.ts";
import { type HomeFs, localHomeFs } from "../sandbox/claude/ephemeral-home.ts";
import { defaultTokenFile } from "../sandbox/claude/token.ts";
import {
  CODEX_HOME,
  codexEnv,
  isCodexVersion,
  isSubscriptionLogin,
} from "../sandbox/codex/policy.ts";
import { macSeatbeltDriver } from "../sandbox/mac/driver.ts";
import { isWithin } from "../sandbox/spec.ts";
import { SandboxDriver, SandboxError } from "../sandbox/types.ts";
import { HIDDEN, oneLine } from "../surface/name.ts";
import { prepareDoStateDirs } from "./home.ts";
import { findClaudeOnPath, type GlobalSettings } from "./settings.ts";
import { readRegularNoFollow, writeAtomic0600 } from "./workflow-store.ts";

/*
 * Which AI CLIs this machine can run, and their models (docs/design/do-command.md, stage 5).
 * No model is called, and no login file is opened by this code. What a CLI prints is never
 * shown: only names of the expected form are taken from it.
 */

const CLIS = ["claude", "codex", "agy"] as const;
export type AgentCli = (typeof CLIS)[number];

interface AgentModel {
  readonly model: string;
  readonly efforts: ReadonlyArray<string>;
}

export interface AgentReport {
  readonly cli: AgentCli;
  /** `unknown`: it could not be asked, which does not mean that it cannot be used. */
  readonly status: "available" | "unavailable" | "unknown";
  readonly reason?: string;
  readonly fix?: string;
  /** Absent when there is no list. */
  readonly models?: ReadonlyArray<AgentModel>;
  readonly modelsNote?: string;
  /** The list is this program's own, not this machine's answer. */
  readonly modelsUnverified?: true;
  readonly checkedAt?: string;
}

export type AgentsReport = Readonly<Record<AgentCli, AgentReport>>;

/** claude has no command that lists its models. */
const CLAUDE_MODELS: ReadonlyArray<AgentModel> = [
  "claude-opus-5-6",
  "claude-sonnet-5-6",
  "claude-haiku-5-5",
].map((model) => ({ model, efforts: CLAUDE_EFFORTS }));

const COMMAND_MS = 20_000;
/** codex 0.179.0 prints 878 KB: each model comes with its whole instructions. */
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const REUSE_MS = 24 * 60 * 60 * 1000;

interface Answer {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly stopped?: "timeout" | "too_long" | "not_started" | "signal";
}

const stoppedBy = (stopped: NonNullable<Answer["stopped"]>): Answer => ({
  code: null,
  stdout: "",
  stderr: "",
  stopped,
});

/** How long the pipes of a killed command may stay open: one it started may have left its group. */
const CLOSE_MS = 2000;

/**
 * Runs a command with this environment alone, killed when it takes too long, says too much or is
 * interrupted. It and what it started are a group of their own, and over once this is: the
 * caller then lets go of the HOME they had.
 */
export const runBounded = (
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string>>,
  ms = COMMAND_MS,
  maxBytes = MAX_OUTPUT_BYTES,
): Effect.Effect<Answer> =>
  Effect.callback<Answer>((resume) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd: "/",
      detached: true,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const said = { stdout: [] as Array<Buffer>, stderr: [] as Array<Buffer> };
    let bytes = 0;
    let stopped: Answer["stopped"];
    const over = Promise.withResolvers<Answer>();
    const stop = (why: NonNullable<Answer["stopped"]>) => {
      if (stopped !== undefined) return;
      stopped = why;
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        // None of the group is left.
      }
      setTimeout(() => {
        for (const pipe of [child.stdout, child.stderr]) pipe.destroy();
        over.resolve(stoppedBy(why));
      }, CLOSE_MS).unref();
    };
    const timer = setTimeout(() => stop("timeout"), ms);
    for (const name of ["stdout", "stderr"] as const)
      child[name].on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes <= maxBytes) said[name].push(chunk);
        else stop("too_long");
      });
    child.on("error", () => over.resolve(stoppedBy("not_started")));
    child.on("close", (code) =>
      over.resolve(
        stopped !== undefined || code === null
          ? stoppedBy(stopped ?? "signal")
          : {
              code,
              stdout: Buffer.concat(said.stdout).toString("utf8"),
              stderr: Buffer.concat(said.stderr).toString("utf8"),
            },
      ),
    );
    void over.promise.then((answer) => {
      clearTimeout(timer);
      resume(Effect.succeed(answer));
    });
    return Effect.promise(() => {
      stop("signal");
      return over.promise;
    });
  });

const ModelName = Schema.String.check(
  Schema.isMaxLength(100),
  // As a binding takes it (spec-parts.ts).
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:[\]-]*$/),
);
const Effort = Schema.String.check(Schema.isPattern(/^[a-z]{1,20}$/));

const CodexModels = Schema.fromJsonString(
  Schema.Struct({
    models: Schema.Array(
      Schema.Struct({
        slug: ModelName,
        visibility: Schema.optional(Schema.String),
        supported_reasoning_levels: Schema.Array(Schema.Struct({ effort: Effort })),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  }),
);

/**
 * The models `codex debug models` printed, without those codex keeps out of its own menu;
 * undefined when any of it is not as expected.
 */
export const parseCodexModels = (stdout: string): ReadonlyArray<AgentModel> | undefined =>
  Option.getOrUndefined(
    Schema.decodeUnknownOption(CodexModels)(stdout).pipe(
      Option.map(({ models }) =>
        models
          .filter(({ visibility }) => visibility !== "hide")
          .map(({ slug, supported_reasoning_levels: levels }) => ({
            model: slug,
            efforts: levels.map(({ effort }) => effort),
          })),
      ),
      Option.filter((models) => models.length > 0),
    ),
  );

/** `agy models` puts the effort at the end of the name; a run is given the two apart (talk.ts). */
const AGY_NAME = /^(.+?)(?:-(minimal|low|medium|high|xhigh|max))?$/;

/** The models of `agy models`, one `name TAB words` a line after its opening words. */
export const parseAgyModels = (stdout: string): ReadonlyArray<AgentModel> | undefined => {
  const lines = stdout.split("\n");
  if (lines.some((line) => HIDDEN.test(line.replaceAll("\t", "")))) return undefined;
  const listed = lines
    .slice(
      Math.max(
        0,
        lines.findIndex((line) => line.includes("\t")),
      ),
    )
    .filter((line) => line.trim() !== "");
  const models = new Map<string, Array<string>>();
  for (const line of listed) {
    const [name = "", ...words] = line.split("\t");
    if (words.length === 0 || !Schema.is(ModelName)(name)) return undefined;
    const [, model = name, effort] = AGY_NAME.exec(name) ?? [];
    const efforts = models.get(model) ?? [];
    if (effort !== undefined && !efforts.includes(effort)) efforts.push(effort);
    models.set(model, efforts);
  }
  return models.size === 0 || models.size > 200
    ? undefined
    : [...models].map(([model, efforts]) => ({ model, efforts }));
};

interface Deps {
  readonly run: typeof runBounded;
  readonly now: () => number;
  readonly lockFile: (home: string) => string;
  readonly aliveBoxes: Effect.Effect<ReadonlyArray<string>, SandboxError>;
}

const REAL: Deps = {
  run: runBounded,
  now: Date.now,
  lockFile: (home) => homeLockFile("mac", home),
  aliveBoxes: Effect.flatMap(
    SandboxDriver,
    ({ alive }) =>
      alive ??
      Effect.fail(new SandboxError({ kind: "Unsupported", message: "cannot list the boxes" })),
  ).pipe(
    Effect.provide(
      macSeatbeltDriver({ controllerId: `do-agents-${randomBytes(4).toString("hex")}` }),
    ),
  ),
};

interface LookUp {
  readonly home: string;
  readonly machine: GlobalSettings["machine"];
  readonly repoRoot?: string | undefined;
  /** Of a linked work tree: apart from the repository's own. */
  readonly worktreeRoot?: string | undefined;
  /** `saved` starts no CLI; `refresh` does not use what was saved. */
  readonly mode: "reuse" | "refresh" | "saved";
  readonly platform?: "mac" | "linux" | undefined;
  readonly deps?: Partial<Deps> | undefined;
}

type Found = Omit<AgentReport, "cli">;
const unavailable = (reason: string, fix: string): Found => ({
  status: "unavailable",
  reason,
  fix,
});
const unknown = (reason: string): Found => ({ status: "unknown", reason });

const LOGIN_AGAIN = "工場専用のログインをやり直す（手順は docs/design/m4-adapters.md）";
const BUSY = "今は仕事で使用中のため調べられません";

/** A file that can be run: its real path, and what changes when another version takes its place. */
const executableAt = (
  path: string,
): { readonly real: string; readonly stamp: string } | undefined => {
  try {
    const real = realpathSync.native(path);
    const stat = statSync(real);
    return stat.isFile() && (stat.mode & 0o111) !== 0
      ? { real, stamp: `${real}:${stat.size}:${stat.mtimeMs}` }
      : undefined;
  } catch {
    return undefined;
  }
};

/** Whether this is the machine of docs/design/cloud-vm.md, where only claude can work for now. */
export const onCloud = () => (process.env.FCKTORY_CLOUD_DIR ?? "") !== "";

const lookAtClaude = (platform: "mac" | "linux", machine: GlobalSettings["machine"]): Found => {
  const path =
    machine?.claude ??
    (platform === "mac" ? findClaudeOnPath() : "/opt/fck/vendors/claude/bin/claude");
  // On Linux a given path is the box's, which cannot be looked at from here.
  const seen = platform === "mac" || machine?.claude === undefined;
  if (seen && (path === undefined || executableAt(path) === undefined))
    return unavailable(
      "claude の実体が見つかりません",
      "Claude Code を入れるか、共通設定の machine.claude に実体の場所を書く",
    );
  const tokenFile = machine?.tokenFile ?? defaultTokenFile(platform, homedir());
  try {
    const stat = statSync(tokenFile);
    if (!stat.isFile() || stat.size === 0) throw new Error("not a file");
  } catch {
    return unavailable(
      "工場用のトークンのファイルがありません",
      onCloud()
        ? "Mac で scripts/cloud/login.sh を人が動かす"
        : `scripts/${platform === "mac" ? "mac" : "lima"}/claude-token.sh を人が動かして作る`,
    );
  }
  return {
    status: "available",
    models: CLAUDE_MODELS,
    modelsUnverified: true,
    modelsNote: "一覧はこのパソコンで確かめたものではありません",
  };
};

/** How each CLI with a lasting HOME is asked of itself, as its adapter does before a run. */
const LASTING = {
  codex: {
    name: "codex",
    dirKey: "codexDir",
    binary: ["bin", "codex"],
    layout: CODEX_HOME,
    env: codexEnv,
    config: [
      { path: "config.toml", content: 'cli_auth_credentials_store = "file"\n', thisRun: true },
    ],
    isVersion: isCodexVersion,
    login: ["login", "status"],
    isLogin: ({ code, stderr }: Answer) => code === 0 && isSubscriptionLogin(stderr),
    list: ["debug", "models"],
    parse: parseCodexModels,
  },
  agy: {
    name: "agy",
    dirKey: "agyDir",
    binary: ["agy"],
    layout: AGY_HOME,
    env: agyEnv,
    config: [],
    isVersion: isAgyVersion,
    login: ["login", "--status"],
    isLogin: ({ code }: Answer) => code === 0,
    list: ["models"],
    parse: parseAgyModels,
  },
} as const;

const WHY_STOPPED = {
  timeout: "20 秒で答えが返りませんでした",
  too_long: "出力が長すぎます（4 MiB まで）",
  not_started: "起動できませんでした",
  signal: "途中で外から止められました",
} as const;

const cliHomeOf = (
  cli: "codex" | "agy",
  { home, machine }: Pick<LookUp, "home" | "machine">,
  platform: "mac" | "linux",
): string => machine?.[`${cli}Home`] ?? defaultHome(platform, join(home, "state"), cli);

/**
 * Why this CLI may not be started outside of a box, besides what a run looks at (prepareDirs): a
 * box of the other CLI, or work in the repository, could have written what it runs or reads, or
 * it would see claude's token. What is wrong with the other CLI alone is not held against it.
 */
const placeProblem = (
  cli: "codex" | "agy",
  dir: string,
  real: string,
  options: LookUp,
  platform: "mac" | "linux",
): string | undefined => {
  const { machine, repoRoot, worktreeRoot } = options;
  const at = (path: string) => canonical(platform, path);
  if (!isWithin(at(real), at(dir))) return `実体が置き場所の外（${real}）にあります`;
  const other = cli === "codex" ? "agy" : "codex";
  const others = [
    machine?.[LASTING[other].dirKey],
    cliHomeOf(other, options, platform),
    machine?.tokenFile ?? defaultTokenFile(platform, homedir()),
    repoRoot,
    worktreeRoot,
  ].flatMap((path) => {
    if (path === undefined) return [];
    try {
      return [{ path, real: at(path) }];
    } catch {
      // A path that leads nowhere (a link to itself) is the other's own trouble.
      return [{ path, real: path }];
    }
  });
  for (const mine of [dir, cliHomeOf(cli, options, platform)])
    for (const { path, real: theirs } of others)
      if (isWithin(at(mine), theirs) || isWithin(theirs, at(mine)))
        return `${mine} が ${path} と重なっています`;
  return undefined;
};

/** Fails when a folder is there but cannot be listed: what a box left in it would stay. */
const strictHomeFs: HomeFs = {
  ...localHomeFs,
  list: (root) =>
    Effect.try({
      try: () => {
        try {
          return readdirSync(root);
        } catch (error) {
          if ((error as { code?: unknown }).code === "ENOENT") return [];
          throw error;
        }
      },
      catch: (cause) =>
        new SandboxError({ kind: "LaunchFailed", message: `home: ${messageOf(cause)}` }),
    }),
};

/** Google's stop, as a run looks for it: no answer from before counts after it. */
const stoppedAccount = (cli: "codex" | "agy", lock: string): Found | undefined =>
  cli === "agy" && whyStopped(lock) !== undefined
    ? unavailable(
        "Google がこのアカウントを止めた印があります",
        `アカウントを確かめてから、印のファイル（${lock}.stopped）を人が消す`,
      )
    : undefined;

const askLasting = (
  cli: "codex" | "agy",
  binary: string,
  home: string,
  { run, lockFile, aliveBoxes }: Deps,
): Effect.Effect<Found, SandboxError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const { name, layout, env, config, isVersion, login, isLogin, list, parse } = LASTING[cli];
      const lock = lockFile(home);
      // Only as long as a look at the lock and the last box takes: a run is not waited for.
      const until = Date.now() + 1000;
      if (!(yield* holdHome({ lockFile: lock, key: "do-agents", aliveBoxes, until })))
        return unknown(BUSY);
      const stop = stoppedAccount(cli, lock);
      if (stop !== undefined) return stop;
      const probe = (argv: ReadonlyArray<string>) => ask(argv, 8000);
      const there = yield* probe(hasLogin(home, layout));
      if (there.code === null) return unknown("ログインの有無を確かめられませんでした");
      if (there.code !== 0)
        return unavailable(`${name} の工場専用のログインがありません`, LOGIN_AGAIN);
      // As before a run: a box may have left a config here, and this CLI runs in no box.
      const lasting = { fs: strictHomeFs, home, layout, probe };
      if (cli === "agy") yield* Effect.addFinalizer(() => Effect.ignore(emptyHome(lasting)));
      yield* renewHome(lasting, [
        { path: "ca.pem", content: `${rootCertificates.join("\n")}\n` },
        ...config,
      ]);
      const say = (...args: ReadonlyArray<string>) => run([binary, ...args], env(home));
      const version = yield* say("--version");
      if (version.stopped !== undefined) return unknown(WHY_STOPPED[version.stopped]);
      if (version.code !== 0 || !isVersion(version.stdout))
        return unavailable(
          `${name} の版が、工場が動かせる版と違います`,
          `docs/design/m4-adapters.md にある版の ${name} を machine.${LASTING[cli].dirKey} に置く`,
        );
      const status = yield* say(...login);
      if (status.stopped !== undefined) return unknown(WHY_STOPPED[status.stopped]);
      if (!isLogin(status))
        return unavailable(`${name} に定額プランでログインしていません`, LOGIN_AGAIN);
      const listed = yield* say(...list);
      const models = listed.code === 0 ? parse(listed.stdout) : undefined;
      if (models !== undefined) return { status: "available", models } as const;
      const why =
        listed.stopped !== undefined
          ? WHY_STOPPED[listed.stopped]
          : listed.code === 0
            ? "出力が決まった形ではありません"
            : "コマンドが失敗しました";
      return {
        status: "available",
        modelsNote: `モデルの一覧は取れませんでした（${why}）`,
      } as const;
    }),
  );

const SavedAgent = Schema.Struct({
  key: Schema.String,
  checkedAt: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  models: Schema.Array(Schema.Struct({ model: ModelName, efforts: Schema.Array(Effort) })).check(
    Schema.isMinLength(1),
  ),
});
const SavedAgents = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    codex: Schema.optional(SavedAgent),
    agy: Schema.optional(SavedAgent),
  }),
);

type Saved = Omit<typeof SavedAgents.Type, "version">;

/** What was found before; a file that is not as it should be is as good as none. */
const readSaved = (file: string): Saved => {
  try {
    return Option.getOrElse(
      Schema.decodeUnknownOption(SavedAgents, { onExcessProperty: "error" })(
        readRegularNoFollow(file),
      ),
      () => ({}),
    );
  } catch {
    return {};
  }
};

/**
 * Writes what this look found of the CLIs it asked, no list as none. Another look may have
 * written meanwhile: the rest of the file stays, and so does an answer later than this one's.
 */
const saveAsked = (
  file: string,
  asked: ReadonlyMap<"codex" | "agy", { at: number; found: Saved["codex"] }>,
  now: number,
): void => {
  const saved = { ...readSaved(file) };
  for (const [cli, { at, found }] of asked) {
    const there = saved[cli];
    // One from the future says that the clock was put back, not that it is later.
    if (there !== undefined && there.checkedAt > at && there.checkedAt <= now) continue;
    if (found === undefined) delete saved[cli];
    else saved[cli] = found;
  }
  writeAtomic0600(file, `${JSON.stringify({ version: 1, ...saved })}\n`);
};

const isoOf = (ms: number): string => new Date(ms).toISOString();

/**
 * Looks at the three CLIs side by side. Only a CLI that can be used and gave its list is kept
 * for a day: what is missing is looked for each time, so that a repair counts at once.
 */
export const lookUpAgents = (options: LookUp): Effect.Effect<AgentsReport> =>
  Effect.gen(function* () {
    const { home, machine, mode } = options;
    const platform = options.platform ?? (process.platform === "linux" ? "linux" : "mac");
    const deps = { ...REAL, ...options.deps };
    const file = join(home, "agents.json");
    const saved = readSaved(file);
    const news = new Map<"codex" | "agy", { at: number; found: Saved["codex"] }>();
    const lookAt = (cli: "codex" | "agy"): Effect.Effect<Found> =>
      Effect.gen(function* () {
        if (onCloud())
          return unavailable(
            "クラウドの機械では、まだ Claude だけ使えます",
            "その担当を Claude にするか、Mac で動かす",
          );
        if (platform === "linux")
          return cli === "agy"
            ? unavailable("agy は Linux では動かせません", "Mac で使う")
            : unknown("codex は Linux ではまだ調べられません");
        const { binary: at, dirKey, name } = LASTING[cli];
        const dir = machine?.[dirKey];
        if (dir === undefined)
          return unavailable(
            `${name} の置き場所（machine.${dirKey}）が設定されていません`,
            `使うなら、共通設定の machine.${dirKey} と machine.${cli}Home に書く`,
          );
        const found = executableAt(join(dir, ...at));
        if (found === undefined)
          return unavailable(
            `${name} の実体が machine.${dirKey} にありません`,
            `${name} を置き直すか、machine.${dirKey} を直す`,
          );
        const cliHome = cliHomeOf(cli, options, platform);
        const misplaced = (why: string) =>
          unavailable(
            `${name} の置き場所を使えません: ${oneLine(why)}`,
            `共通設定の machine.${dirKey} と machine.${cli}Home を直す（ほかの AI の場所・トークンのファイル・対象リポと分ける）`,
          );
        const looked = yield* Effect.result(
          Effect.try({
            try: () => ({
              problem: placeProblem(cli, dir, found.real, options, platform),
              stop: stoppedAccount(cli, deps.lockFile(cliHome)),
              // By the directory itself too: another may be put at the same path.
              homeId: existsSync(cliHome)
                ? `${realpathSync.native(cliHome)}:${statSync(cliHome).ino}`
                : cliHome,
            }),
            catch: messageOf,
          }),
        );
        if (looked._tag === "Failure") return misplaced(looked.failure);
        const { problem, stop, homeId } = looked.success;
        if (problem !== undefined) return misplaced(problem);
        if (stop !== undefined) return stop;
        const key = `${found.stamp}|${homeId}`;
        const last = saved[cli]?.key === key ? saved[cli] : undefined;
        const lastFound = last && {
          status: "available" as const,
          models: last.models,
          checkedAt: isoOf(last.checkedAt),
        };
        const age = last === undefined ? Number.NaN : deps.now() - last.checkedAt;
        const isFresh = age >= 0 && age < REUSE_MS;
        if (mode !== "refresh" && lastFound !== undefined && isFresh) return lastFound;
        if (mode === "saved")
          return unknown("まだ調べていません（`fcktory do agents` で調べられます）");
        // The same looks at the two paths as before a run: the HOME is emptied, and the CLI
        // runs in no box.
        const checked = yield* Effect.result(
          prepareDoStateDirs({
            home,
            platform,
            [cli]: { install: { host: dir, box: dir }, home: cliHome },
          }),
        );
        if (checked._tag === "Failure") return misplaced(checked.failure.userMessage ?? "");
        const asked = yield* askLasting(cli, found.real, cliHome, deps).pipe(
          Effect.catch((error) =>
            Effect.succeed(unknown(`準備できませんでした: ${oneLine(messageOf(error))}`)),
          ),
        );
        if (asked.reason === BUSY) {
          if (lastFound === undefined) return asked;
          return {
            ...lastFound,
            status: isFresh ? "available" : "unknown",
            reason: `${BUSY}（一覧は前に調べた結果です）`,
          };
        }
        const now = deps.now();
        const { models } = asked;
        news.set(cli, {
          at: now,
          found: models === undefined ? undefined : { key, checkedAt: now, models },
        });
        return { ...asked, checkedAt: isoOf(now) };
      });
    const [codex, agy] = yield* Effect.all([lookAt("codex"), lookAt("agy")], { concurrency: 2 });
    if (news.size > 0)
      // Without it, they are asked again the next time.
      yield* Effect.ignore(Effect.try(() => saveAsked(file, news, deps.now())));
    return {
      claude: { cli: "claude", ...lookAtClaude(platform, machine) },
      codex: { cli: "codex", ...codex },
      agy: { cli: "agy", ...agy },
    } satisfies AgentsReport;
  });

/** Optional service override for tests, which start no real CLI. */
export class AgentsLookup extends Context.Service<
  AgentsLookup,
  { readonly look: typeof lookUpAgents }
>()("fcktory/do/AgentsLookup") {}

/** `lookUpAgents`, or what a test put in its place. */
export const findAgents = (options: LookUp): Effect.Effect<AgentsReport> =>
  Effect.flatMap(Effect.serviceOption(AgentsLookup), (given) =>
    Option.getOrElse(given, () => ({ look: lookUpAgents })).look(options),
  );
