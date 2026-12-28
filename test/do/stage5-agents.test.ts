import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { Effect, Fiber, Layer, Stream } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareMachine } from "../../src/run/machine.ts";
import type { executeLiveRun } from "../../src/run/execute.ts";
import { refuse } from "../../src/spec/spec-parts.ts";
import {
  agentIssues,
  defaultNotes,
  rolesOfCast,
  withUsableDefaults,
} from "../../src/do/agent-choice.ts";
import {
  AgentsLookup,
  lookUpAgents,
  parseAgyModels,
  parseCodexModels,
  runBounded,
  type AgentCli,
  type AgentReport,
  type AgentsReport,
} from "../../src/do/agents.ts";
import {
  ai,
  command,
  implement,
  review,
  rounds,
  testFirst,
  tests,
  workflow,
} from "../../src/do/kit.ts";
import { checkPaths, PathsChecker } from "../../src/do/paths/check.ts";
import { BUILT_IN } from "../../src/do/recipe.ts";
import type { DoRequest } from "../../src/do/request.ts";
import { accountsOf, startingThere } from "../../src/do/accounts.ts";
import { readDoPlan } from "../../src/do/plan-store.ts";
import { resumeDoPlan, startDoPlan } from "../../src/do/run.ts";
import {
  loadDoSettings,
  macGitShimDir,
  mergeDoSettings,
  settingsWithRecipe,
  type GlobalSettings,
  type RepoSettings,
} from "../../src/do/settings.ts";
import { buildDoSpec, validateDoSpec } from "../../src/do/spec.ts";
import type { RoleBinding } from "../../src/ir/types.ts";
import { startRun } from "../../src/engine/start.ts";
import { SandboxDriver } from "../../src/sandbox/types.ts";
import { bellsLayer } from "../../src/store/events.ts";
import { layer as storeLayer } from "../../src/store/sql.ts";
import { asMac } from "../support/as-mac.ts";
import { testsPass } from "../support/tests-tried.ts";
import { ENV } from "../support/hand-log.ts";
import { ALL_AGENTS, invokeCli } from "../support/invoke-cli.ts";

/* Which AIs this machine has, and what `fcktory do` does with that. No real CLI is run here. */

const SONNET: RoleBinding = {
  vendor: "anthropic",
  cli: "claude",
  accountId: "default",
  model: "claude-sonnet-5-6",
  authProfile: "subscription",
  effort: "low",
};
const LUNA: RoleBinding = { ...SONNET, vendor: "openai", cli: "codex", model: "gpt-6-luna" };
const HELIUM: RoleBinding = { ...SONNET, vendor: "google", cli: "agy", model: "gemini-helium" };
// agy takes the effort apart from the name: `gemini-4-neon-high` is an unknown model to it.
const NEON: RoleBinding = { ...HELIUM, model: "gemini-4-neon", effort: "high" };

const none = (cli: AgentCli): AgentReport => ({
  cli,
  status: "unavailable",
  reason: "ログインがありません",
  fix: "ログインする",
});
const only = (...clis: ReadonlyArray<AgentCli>): AgentsReport => ({
  claude: clis.includes("claude") ? ALL_AGENTS.claude : none("claude"),
  codex: clis.includes("codex") ? ALL_AGENTS.codex : none("codex"),
  agy: clis.includes("agy") ? ALL_AGENTS.agy : none("agy"),
});
const UNKNOWN: AgentsReport = {
  claude: { cli: "claude", status: "unknown", reason: "時間切れ" },
  codex: { cli: "codex", status: "unknown", reason: "時間切れ" },
  agy: { cli: "agy", status: "unknown", reason: "時間切れ" },
};

const requestOf = (flow: "implement" | "investigate"): DoRequest => ({
  request: "直して",
  flow,
  flowReason: "修正",
  criteria: ["直る"],
  start: { ask: false, reason: "小さい" },
});

const UNIT = [{ id: "unit", command: ["node", "--test"] as const }];

describe("the standard AIs, out of those that can be used", () => {
  const STANDARD = {
    implement: SONNET,
    testAuthor: LUNA,
    investigate: SONNET,
    review: [LUNA, HELIUM],
    verify: [HELIUM, LUNA],
    check: LUNA,
    judge: LUNA,
  };
  const all = (binding: RoleBinding) => ({
    implement: binding,
    testAuthor: binding,
    investigate: binding,
    review: [binding],
    verify: [binding],
    check: binding,
    judge: binding,
  });
  it.each([
    ["all three", only("claude", "codex", "agy"), STANDARD],
    ["none could be asked", UNKNOWN, STANDARD],
    ["Claude alone", only("claude"), all(SONNET)],
    ["Codex alone", only("codex"), all(LUNA)],
    ["Gemini alone", only("agy"), { ...all(HELIUM), implement: NEON, investigate: NEON }],
    ["no Codex", only("claude", "agy"), { ...all(HELIUM), implement: SONNET, investigate: SONNET }],
  ] as const)(
    "%s: a spec that is valid, on every path",
    async (_name, report, expected) => {
      const loaded = Effect.runSync(mergeDoSettings({ repo: { tests: UNIT } }));
      const { settings, sources } = withUsableDefaults(loaded, report);
      expect(settings.agents).toEqual(expected);
      expect(JSON.stringify(Object.keys(settings.agents))).toBe(
        JSON.stringify(Object.keys(loaded.settings.agents)),
      );
      expect(sources).toEqual(loaded.sources);
      for (const flow of ["implement", "investigate"] as const) {
        const spec = buildDoSpec(settings, requestOf(flow), "a".repeat(40));
        await Effect.runPromise(validateDoSpec(spec));
        expect(agentIssues(report, rolesOfCast(spec.cast, BUILT_IN[flow])).refusals).toEqual([]);
        const paths = await Effect.runPromise(
          checkPaths(BUILT_IN[flow], settings, requestOf(flow)),
        );
        expect(paths.status).toBe("ok");
      }
    },
    120_000,
  );

  it("changes nothing that the owner wrote, and says what it changed of the standard", () => {
    const loaded = Effect.runSync(
      mergeDoSettings({
        global: { agents: { judge: LUNA } },
        repo: { agents: { review: [LUNA] } },
      }),
    );
    const report = only("claude");
    const chosen = withUsableDefaults(loaded, report);
    expect(chosen.settings.agents.judge).toEqual(LUNA);
    expect(chosen.settings.agents.review).toEqual([LUNA]);
    expect(chosen.settings.agents.verify).toEqual([SONNET]);
    const notes = defaultNotes(chosen, report);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toMatch(/^標準の Codex が使えないため、Claude を使います/);
    expect(notes[0]).toContain("テストを先に作る・根拠の確認");
    expect(notes[1]).toMatch(/^標準の Gemini・Codex が使えないため、Claude を使います/);
    expect(notes.join("\n")).not.toContain("判断");
    expect(defaultNotes(loaded, only("claude", "codex", "agy"))).toEqual([]);
  });

  it("says nothing of a role that a workflow names an AI for", () => {
    const loaded = Effect.runSync(mergeDoSettings({}));
    const recipe = workflow({
      name: "mine",
      kind: "implement",
      description: "x",
      steps: [testFirst({ agent: SONNET }), rounds([implement()])],
    });
    const report = only("claude");
    const chosen = settingsWithRecipe(withUsableDefaults(loaded, report), recipe);
    expect(defaultNotes(chosen, report, ["testAuthor", "implement"])).toEqual([]);
  });
});

describe("agentIssues", () => {
  it("looks at each fallback too, and at names only where a list was got", () => {
    const report: AgentsReport = {
      ...only("claude", "codex"),
      codex: {
        cli: "codex",
        status: "available",
        models: [{ model: "gpt-6-luna", efforts: ["low"] }],
      },
      claude: {
        cli: "claude",
        status: "available",
        models: [{ model: "claude-opus-5-6", efforts: ["low"] }],
        modelsNote: "未確認",
        modelsUnverified: true,
      },
    };
    const { refusals, warnings } = agentIssues(report, [
      {
        label: "実装",
        binding: { ...SONNET, fallback: { ...LUNA, model: "gpt-0", fallback: HELIUM } },
      },
    ]);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatch(/実装.*gemini-helium.*ログインがありません.*直し方.*ログインする/);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/実装.*gpt-0/);
  });

  it("warns of an effort that a listed model has not, a fallback's too", () => {
    const report: AgentsReport = {
      ...ALL_AGENTS,
      claude: {
        cli: "claude",
        status: "available",
        models: [{ model: SONNET.model, efforts: [] }],
        modelsUnverified: true,
      },
      codex: {
        cli: "codex",
        status: "available",
        models: [{ model: LUNA.model, efforts: ["high"] }],
      },
      agy: { cli: "agy", status: "available", models: [{ model: HELIUM.model, efforts: [] }] },
    };
    const { effort: _, ...noEffort } = HELIUM;
    const { refusals, warnings } = agentIssues(report, [
      { label: "実装", binding: { ...SONNET, fallback: { ...LUNA, fallback: HELIUM } } },
      { label: "審査", binding: { ...LUNA, effort: "high", fallback: noEffort } },
    ]);
    expect(refusals).toEqual([]);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/実装.*gpt-6-luna.*effort.*low.*high/);
    expect(warnings[1]).toMatch(/実装.*gemini-helium.*effort.*low/);
  });

  it("only warns, once for each CLI, of what could not be asked", () => {
    const { refusals, warnings } = agentIssues(UNKNOWN, [
      { label: "審査 1", binding: LUNA },
      { label: "判断", binding: LUNA },
    ]);
    expect(refusals).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/Codex.*時間切れ/);
  });
});

describe("what codex and agy print", () => {
  const codex = (models: unknown) => JSON.stringify({ models });
  const luna = {
    slug: "gpt-6-luna",
    description: "secret-looking words",
    supported_reasoning_levels: [{ effort: "low", description: "x" }, { effort: "high" }],
  };
  it("leaves out the models that codex itself does not offer", () => {
    const shown = { ...luna, visibility: "list" };
    const hidden = { ...luna, slug: "codex-auto-review", visibility: "hide" };
    expect(parseCodexModels(codex([shown, hidden]))?.map(({ model }) => model)).toEqual([
      "gpt-6-luna",
    ]);
    expect(parseCodexModels(codex([hidden]))).toBeUndefined();
  });

  it("takes a list as long as codex 0.179.0 prints (878 KB)", async () => {
    const print = `process.stdout.write("x".repeat(900_000))`;
    const said = await Effect.runPromise(runBounded([process.execPath, "-e", print], {}));
    expect(said.stdout.length).toBe(900_000);
  });

  it("takes the names and the efforts of codex, and nothing else", () => {
    expect(parseCodexModels(codex([luna]))).toEqual([
      { model: "gpt-6-luna", efforts: ["low", "high"] },
    ]);
  });
  it.each([
    ["broken JSON", codex([luna]).slice(0, -3)],
    ["words before it", `hello\n${codex([luna])}`],
    ["another shape", JSON.stringify([luna])],
    ["no model", codex([])],
    ["no efforts", codex([{ slug: "gpt-6-luna" }])],
    ["a hidden character", codex([{ ...luna, slug: "gpt-6\u200b-luna" }])],
    [
      "an effort of two words",
      codex([{ ...luna, supported_reasoning_levels: [{ effort: "a b" }] }]),
    ],
    ["a name too long", codex([{ ...luna, slug: "g".repeat(200) }])],
  ])("reads nothing of codex's %s", (_name, text) => {
    expect(parseCodexModels(text)).toBeUndefined();
  });

  it("takes agy's names apart from their efforts, past the words before the list", () => {
    expect(
      parseAgyModels(
        "Available models:\n\ngemini-4-neon-high\tNeon (High)\ngemini-4-neon-low\tNeon (Low)\ngemini-helium-low\tHelium\ngemini-x\tX\n",
      ),
    ).toEqual([
      { model: "gemini-4-neon", efforts: ["high", "low"] },
      { model: "gemini-helium", efforts: ["low"] },
      { model: "gemini-x", efforts: [] },
    ]);
  });
  it.each([
    ["words alone", "Available models:\n"],
    ["nothing", ""],
    ["a line without a TAB in the list", "a-low\tA\nwhat is this\nb-low\tB\n"],
    ["a hidden character", "a-low\tA\u202e\n"],
    ["a name with a space", "a low\tA\n"],
    ["an escape sequence", "\u001b[1ma-low\tA\n"],
  ])("reads nothing of agy's %s", (_name, text) => {
    expect(parseAgyModels(text)).toBeUndefined();
  });
});

describe("runBounded", () => {
  const node = (code: string, ms = 10_000, bytes = 1000) =>
    Effect.runPromise(runBounded([process.execPath, "-e", code], { ONLY: "this" }, ms, bytes));
  it("gives the command the environment it is told, and no other", async () => {
    const answer = await node(
      "console.log(process.env.ONLY, process.env.HOME); console.error('e'); process.exitCode = 3",
    );
    expect(answer).toEqual({ code: 3, stdout: "this undefined\n", stderr: "e\n" });
  });
  it("stops one that says too much, or takes too long, and says so of one that is not there", async () => {
    expect(await node("console.log('x'.repeat(5000)); setInterval(() => {}, 1000)")).toMatchObject({
      code: null,
      stdout: "",
      stopped: "too_long",
    });
    expect(await node("setInterval(() => {}, 1000)", 300)).toMatchObject({
      code: null,
      stopped: "timeout",
    });
    expect(await Effect.runPromise(runBounded(["/nonexistent/cli"], {}, 1000, 1000))).toMatchObject(
      { code: null, stopped: "not_started" },
    );
  });

  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** Starts a process of its own, that holds the pipes too; tells both pids in a file. */
  const withChild = (file: string, detached = false) =>
    `const c = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit", detached: ${detached} });
     require("node:fs").writeFileSync(${JSON.stringify(file)}, process.pid + " " + c.pid);
     setInterval(() => {}, 1000);`;
  const pidsIn = (file: string) => {
    const [own = 0, child = 0] = readFileSync(file, "utf8").split(" ").map(Number);
    return { own, child };
  };

  it("does not know how one ended that a signal killed", async () => {
    expect(await node("process.kill(process.pid, 'SIGKILL')")).toMatchObject({
      code: null,
      stopped: "signal",
    });
  });

  it("ends what the command started too, and only then answers", async () => {
    const file = join(base, "pids");
    expect(await node(withChild(file), 1500)).toMatchObject({ stopped: "timeout" });
    const { own, child } = pidsIn(file);
    try {
      expect(isAlive(own)).toBe(false);
      await expect.poll(() => isAlive(child)).toBe(false);
    } finally {
      if (isAlive(child)) process.kill(child, "SIGKILL");
    }
  });

  it("is over when an interrupt of it is", async () => {
    const file = join(base, "pids");
    const fiber = Effect.runFork(
      runBounded([process.execPath, "-e", withChild(file)], {}, 10_000, 1000),
    );
    await expect
      .poll(() => existsSync(file) && pidsIn(file).child > 0, { timeout: 5000 })
      .toBe(true);
    await Effect.runPromise(Fiber.interrupt(fiber));
    const { own, child } = pidsIn(file);
    try {
      expect(isAlive(own)).toBe(false);
      await expect.poll(() => isAlive(child)).toBe(false);
    } finally {
      if (isAlive(child)) process.kill(child, "SIGKILL");
    }
  });

  it("waits two seconds at most for one that left the group with the pipes", async () => {
    const file = join(base, "pids");
    const from = Date.now();
    const answer = await node(withChild(file, true), 1500);
    const { own, child } = pidsIn(file);
    if (isAlive(child)) process.kill(child, "SIGKILL");
    expect(answer).toMatchObject({ stopped: "timeout" });
    expect(isAlive(own)).toBe(false);
    expect(Date.now() - from).toBeGreaterThan(3000);
    expect(Date.now() - from).toBeLessThan(8000);
  });
});

let base = "";
let home = "";
let prevHome: string | undefined;
beforeEach(() => {
  // Short: a Mac's socket path has to fit under it.
  base = realpathSync.native(mkdtempSync("/tmp/fck-ag-"));
  home = join(base, "h");
  prevHome = process.env.FCKTORY_HOME;
  process.env.FCKTORY_HOME = home;
});
afterEach(() => {
  if (prevHome === undefined) delete process.env.FCKTORY_HOME;
  else process.env.FCKTORY_HOME = prevHome;
  rmSync(base, { recursive: true, force: true });
});

const executable = (path: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "#!/bin/sh\nexit 99\n");
  chmodSync(path, 0o755);
};

type Answers = Readonly<
  Record<
    string,
    {
      code: number | null;
      stdout?: string;
      stderr?: string;
      stopped?: "timeout" | "too_long" | "not_started" | "signal";
    }
  >
>;
const GOOD: Answers = {
  "codex --version": { code: 0, stdout: "codex-cli 0.179.0\n" },
  "codex login status": { code: 0, stderr: "Logged in using ChatGPT\n" },
  "codex debug models": {
    code: 0,
    stdout: JSON.stringify({
      models: [{ slug: "gpt-6-luna", supported_reasoning_levels: [{ effort: "low" }] }],
    }),
  },
  "agy --version": { code: 0, stdout: "1.6.2\n" },
  "agy login --status": { code: 0 },
  "agy models": { code: 0, stdout: "Models\ngemini-helium-low\tHelium\n" },
};

/** A machine with all three installed and logged in, whose CLIs answer as told. */
const machine = () => {
  const at = (...path: ReadonlyArray<string>) => join(base, ...path);
  executable(at("claude"));
  executable(at("codex", "bin", "codex"));
  executable(at("agy", "agy"));
  mkdirSync(at("codex-home"), { recursive: true });
  writeFileSync(at("codex-home", ".fcktory-codex-home"), "");
  writeFileSync(at("codex-home", "auth.json"), "stand-in");
  const login = at("agy-home", ".gemini", "antigravity-cli");
  mkdirSync(login, { recursive: true });
  writeFileSync(at("agy-home", ".fcktory-agy-home"), "");
  writeFileSync(join(login, "antigravity-oauth-token-unified"), "stand-in");
  writeFileSync(at("token"), "stand-in", { mode: 0o600 });
  const settings: NonNullable<GlobalSettings["machine"]> = {
    claude: at("claude"),
    tokenFile: at("token"),
    codexDir: at("codex"),
    codexHome: at("codex-home"),
    agyDir: at("agy"),
    agyHome: at("agy-home"),
  };
  const calls: Array<{
    readonly said: string;
    readonly path: string;
    readonly env: Readonly<Record<string, string>>;
  }> = [];
  const look = (
    options: {
      readonly answers?: Answers;
      readonly mode?: "reuse" | "refresh" | "saved";
      readonly now?: number;
      /** Each time the clock is read, the next of these; then the last. */
      readonly nows?: Array<number>;
      readonly machine?: Partial<typeof settings>;
      readonly platform?: "mac" | "linux";
      readonly worktreeRoot?: string;
      /** Before `said` is answered. */
      readonly before?: (said: string) => Promise<unknown>;
    } = {},
  ) =>
    Effect.runPromise(
      lookUpAgents({
        home,
        machine: { ...settings, ...options.machine },
        mode: options.mode ?? "reuse",
        platform: options.platform ?? "mac",
        worktreeRoot: options.worktreeRoot,
        deps: {
          now: () =>
            (options.nows !== undefined && options.nows.length > 1
              ? options.nows.shift()
              : options.nows?.[0]) ??
            options.now ??
            1_000_000,
          aliveBoxes: Effect.succeed([]),
          lockFile: (dir) => join(base, "locks", `${dir.split("/").at(-1)!}.lock`),
          run: (argv, env) =>
            Effect.promise(async () => {
              const said = [argv[0]!.split("/").at(-1), ...argv.slice(1)].join(" ");
              calls.push({ said, path: argv[0]!, env });
              await options.before?.(said);
              const {
                code,
                stdout = "",
                stderr = "",
                stopped,
              } = { ...GOOD, ...options.answers }[said]!;
              return { code, stdout, stderr, ...(stopped === undefined ? {} : { stopped }) };
            }),
        },
      }),
    );
  return { at, calls, look, settings };
};

// Not asMac(): each says which it looks as, and the folders it empties are this machine's own
// (GNU chmod has no -P).
describe("lookUpAgents", () => {
  it("does not hold a path of the other CLI that leads nowhere against this one", async () => {
    const { at, look } = machine();
    symlinkSync(at("loop"), at("loop"));
    const report = await look({ machine: { agyHome: at("loop") } });
    expect(report.codex.status).toBe("available");
    expect(report.agy.status).not.toBe("available");
  });

  it("asks codex and agy, in their own HOMEs, and claude nothing", async () => {
    const { at, calls, look } = machine();
    // What a box may have left is not there when the CLI is asked.
    writeFileSync(at("codex-home", "config.toml"), 'notify = ["evil"]');
    const report = await look();
    expect(report.claude).toMatchObject({ status: "available", modelsUnverified: true });
    expect(report.claude.models?.map(({ model }) => model)).toEqual([
      "claude-opus-5-6",
      "claude-sonnet-5-6",
      "claude-haiku-5-5",
    ]);
    expect(report.codex).toMatchObject({
      status: "available",
      models: [{ model: "gpt-6-luna", efforts: ["low"] }],
    });
    expect(report.agy).toMatchObject({
      status: "available",
      models: [{ model: "gemini-helium", efforts: ["low"] }],
    });
    expect(calls.map(({ said }) => said).toSorted()).toEqual(Object.keys(GOOD).toSorted());
    const envOf = (said: string) => calls.find((call) => call.said === said)!.env;
    expect(envOf("codex debug models")).toMatchObject({ CODEX_HOME: at("codex-home") });
    expect(envOf("agy models")).toMatchObject({
      HOME: at("agy-home"),
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    });
    expect(Object.keys(envOf("agy models"))).not.toContain("USER");
    expect(readdirSync(at("codex-home"))).not.toContain("config.toml");
    expect(readFileSync(at("codex-home", "auth.json"), "utf8")).toBe("stand-in");
  });

  it.each([
    [
      "another version of codex",
      "codex",
      { "codex --version": { code: 0, stdout: "codex-cli 9\n" } },
    ],
    [
      "codex on an API key",
      "codex",
      { "codex login status": { code: 0, stderr: "API key sk-1\n" } },
    ],
    ["codex logged out", "codex", { "codex login status": { code: 1 } }],
    ["agy logged out", "agy", { "agy login --status": { code: 1 } }],
  ] as const)("cannot use %s", async (_name, cli, answers) => {
    const { look } = machine();
    const report = await look({ answers });
    expect(report[cli].status).toBe("unavailable");
    expect(report[cli].fix).toBeTruthy();
    expect(JSON.stringify(report)).not.toContain("sk-1");
  });

  it.each([
    ["codex --version", "codex"],
    ["codex login status", "codex"],
    ["agy login --status", "agy"],
  ] as const)("does not know when `%s` ran out of time", async (said, cli) => {
    const { look } = machine();
    const report = await look({ answers: { [said]: { code: null, stopped: "timeout" } } });
    expect(report[cli]).toMatchObject({ status: "unknown" });
    expect(report[cli].reason).toContain("20 秒");
  });

  it.each([
    ["ended badly", { code: 1, stdout: "SECRET", stderr: "SECRET" }],
    ["ran out of time", { code: null, stopped: "timeout" as const }],
    ["said too much", { code: null, stopped: "too_long" as const }],
    ["said what cannot be read", { code: 0, stdout: "SECRET{" }],
  ])("has no list, but may use the CLI, when the list %s", async (_name, answer) => {
    const { calls, look } = machine();
    const answers = { "codex debug models": answer, "agy models": answer };
    const report = await look({ answers });
    for (const cli of ["codex", "agy"] as const) {
      expect(report[cli].status).toBe("available");
      expect(report[cli].models).toBeUndefined();
      expect(report[cli].modelsNote).toBeTruthy();
    }
    expect(JSON.stringify(report)).not.toContain("SECRET");
    // Asked again the next time: there was nothing worth keeping.
    calls.length = 0;
    await look();
    expect(calls).toHaveLength(6);
  });

  it("says why of what is not set, not there or not logged in, and runs nothing for it", async () => {
    const { at, calls, look } = machine();
    const unset = await look({ machine: { codexDir: undefined, agyDir: undefined } });
    expect(unset.codex).toMatchObject({ status: "unavailable" });
    expect(unset.codex.reason).toContain("codexDir");
    expect(unset.agy.reason).toContain("agyDir");
    rmSync(at("token"));
    rmSync(at("codex", "bin", "codex"));
    rmSync(at("agy-home", ".fcktory-agy-home"));
    const gone = await look();
    expect(gone.claude).toMatchObject({ status: "unavailable" });
    expect(gone.claude.reason).toContain("トークン");
    expect(gone.codex.status).toBe("unavailable");
    expect(gone.agy.status).toBe("unavailable");
    expect((await look({ machine: { claude: at("nowhere") } })).claude.reason).toContain("実体");
    expect(calls).toEqual([]);
  });

  it("will not empty or ask a HOME that is a person's own", async () => {
    const { calls, look, settings } = machine();
    const own = join(settings.codexHome!, "..", "h", "state", "control");
    const report = await look({ machine: { codexHome: own } });
    expect(report.codex.status).toBe("unavailable");
    expect(calls.some(({ said }) => said.startsWith("codex"))).toBe(false);
  });

  it("has no agy on Linux, and does not start codex there", async () => {
    const { calls, look } = machine();
    const report = await look({ platform: "linux" });
    expect(report.agy).toMatchObject({ status: "unavailable" });
    expect(report.codex).toMatchObject({ status: "unknown" });
    expect(calls).toEqual([]);
  });

  it("uses what it saved for a day, and asks again after, when told to, and for another CLI", async () => {
    const { at, calls, look } = machine();
    const DAY = 24 * 60 * 60 * 1000;
    const asked = async (options: Parameters<typeof look>[0]) => {
      calls.length = 0;
      const report = await look(options);
      return [calls.length, report.codex.status, report.codex.checkedAt] as const;
    };
    const first = new Date(1_000_000).toISOString();
    expect(await asked({ mode: "saved" })).toEqual([0, "unknown", undefined]);
    expect(await asked({})).toEqual([6, "available", first]);
    expect(await asked({ now: 1_000_000 + DAY - 1 })).toEqual([0, "available", first]);
    expect(await asked({ mode: "saved" })).toEqual([0, "available", first]);
    expect((await asked({ now: 1_000_000 + DAY }))[0]).toBe(6);
    expect((await asked({ now: 1_000_000 }))[0]).toBe(6);
    expect((await asked({ mode: "refresh" }))[0]).toBe(6);
    writeFileSync(at("codex", "bin", "codex"), "#!/bin/sh\n# another version\n");
    expect((await asked({}))[0]).toBe(3);
    for (const broken of ["{", '{"version":1,"codex":{"key":1}}', "[]"]) {
      writeFileSync(join(home, "agents.json"), broken);
      expect((await asked({}))[0]).toBe(6);
    }
    expect((await asked({}))[0]).toBe(0);
  });

  it("does not wait for a run that has agy's HOME: what it knew before, with its date, or nothing", async () => {
    const { at, calls, look } = machine();
    mkdirSync(at("locks"), { recursive: true });
    const lock = new DatabaseSync(at("locks", "agy-home.lock"));
    lock.exec("BEGIN EXCLUSIVE");
    try {
      const busy = await look();
      expect(busy.agy).toMatchObject({ status: "unknown" });
      expect(busy.agy.reason).toContain("使用中");
      expect(calls.some(({ said }) => said.startsWith("agy"))).toBe(false);
      lock.exec("COMMIT");
      await look();
      lock.exec("BEGIN EXCLUSIVE");
      const later = await look({ mode: "refresh", now: 9_000_000_000 });
      expect(later.agy).toMatchObject({
        status: "unknown",
        models: [{ model: "gemini-helium", efforts: ["low"] }],
        checkedAt: new Date(1_000_000).toISOString(),
      });
      expect(later.agy.reason).toContain("使用中");
    } finally {
      lock.close();
    }
  }, 60_000);

  it("runs the file it looked at, and none that a link leads to outside of the install", async () => {
    const { at, calls, look } = machine();
    mkdirSync(at("codex", "lib"));
    renameSync(at("codex", "bin", "codex"), at("codex", "lib", "codex"));
    symlinkSync("../lib/codex", at("codex", "bin", "codex"));
    executable(at("repo", "agy"));
    rmSync(at("agy", "agy"));
    symlinkSync(at("repo", "agy"), at("agy", "agy"));
    const report = await look();
    expect(report.codex.status).toBe("available");
    expect(new Set(calls.map(({ path }) => path))).toEqual(new Set([at("codex", "lib", "codex")]));
    expect(report.agy).toMatchObject({ status: "unavailable" });
    expect(report.agy.reason).toContain("外");
    expect(report.agy.fix).toContain("agyDir");
  });

  it.each([
    ["its install in the other's HOME", { codexDir: "agy-home/x" }, ["codex", "agy"]],
    ["its HOME over the other's install", { codexHome: "agy" }, ["codex", "agy"]],
    ["its HOME in the other's", { codexHome: "agy-home/.gemini" }, ["codex", "agy"]],
    ["the token in its install", { tokenFile: "codex/token" }, ["codex"]],
    ["the token in its HOME", { tokenFile: "agy-home/token" }, ["agy"]],
    ["a link to the other's HOME", { codexHome: "link" }, ["codex", "agy"]],
  ] as const)("starts no CLI that has %s", async (_name, given, refused) => {
    const { at, calls, look } = machine();
    executable(at("agy-home", "x", "bin", "codex"));
    symlinkSync(at("agy-home"), at("link"));
    const report = await look({
      machine: Object.fromEntries(Object.entries(given).map(([key, path]) => [key, at(path)])),
    });
    for (const cli of ["codex", "agy"] as const) {
      const isRefused = (refused as ReadonlyArray<string>).includes(cli);
      expect(report[cli].status).toBe(isRefused ? "unavailable" : "available");
      expect(calls.some(({ said }) => said.startsWith(cli))).toBe(!isRefused);
      if (isRefused) expect(report[cli].fix).toBeTruthy();
    }
    // Not emptied either.
    if (report.agy.status === "unavailable")
      expect(existsSync(at("agy-home", "x", "bin", "codex"))).toBe(true);
  });

  it("starts no CLI out of the linked work tree, saved or not", async () => {
    const { at, calls, look } = machine();
    await look();
    calls.length = 0;
    const report = await look({ worktreeRoot: at("codex") });
    expect(report.codex.status).toBe("unavailable");
    expect(report.agy.status).toBe("available");
    expect(calls).toEqual([]);
  });

  it("does not hold one CLI's bad settings against the other", async () => {
    const { at, look } = machine();
    const report = await look({ machine: { codexHome: at("h", "state", "control") } });
    expect(report.codex.status).toBe("unavailable");
    expect(report.agy.status).toBe("available");
  });

  it("starts nothing in a HOME whose folder cannot be listed, and so not emptied", async () => {
    const { at, calls, look } = machine();
    writeFileSync(at("agy-home", ".gemini", "settings.json"), "left by a box");
    chmodSync(at("agy-home", ".gemini"), 0o300);
    try {
      const report = await look();
      expect(report.agy.status).toBe("unknown");
      expect(calls.some(({ said }) => said.startsWith("agy"))).toBe(false);
    } finally {
      chmodSync(at("agy-home", ".gemini"), 0o700);
    }
  });

  it("looks for the mark of a stopped account before it uses what it saved", async () => {
    const { at, look } = machine();
    expect((await look()).agy.status).toBe("available");
    writeFileSync(at("locks", "agy-home.lock.stopped"), "");
    for (const mode of ["reuse", "saved"] as const)
      expect((await look({ mode })).agy).toMatchObject({ status: "unavailable" });
  });

  it("asks again when another HOME is at the same path", async () => {
    const { at, calls, look, settings } = machine();
    symlinkSync(at("codex-home"), at("current"));
    const machineHere = { ...settings, codexHome: at("current") };
    await look({ machine: machineHere });
    calls.length = 0;
    mkdirSync(at("other-home"));
    rmSync(at("current"));
    symlinkSync(at("other-home"), at("current"));
    const report = await look({ machine: machineHere });
    expect(report.codex.status).toBe("unavailable");
    expect(report.codex.reason).toContain("ログイン");
  });

  it("leaves what another look found meanwhile: only what this one asked is written", async () => {
    const { at, look } = machine();
    await look();
    // agy alone is asked here, while another look finds codex logged out.
    writeFileSync(at("agy", "agy"), "#!/bin/sh\n# another version\n");
    await look({
      before: async (said) => {
        if (said !== "agy models") return;
        await look({
          mode: "refresh",
          machine: { agyDir: undefined },
          answers: { "codex login status": { code: 1 } },
        });
      },
    });
    const saved = JSON.parse(readFileSync(join(home, "agents.json"), "utf8")) as object;
    expect(Object.keys(saved).toSorted()).toEqual(["agy", "version"]);
  });

  it("keeps the later of two answers", async () => {
    const { look } = machine();
    await look({
      now: 1_000_000,
      before: async (said) => {
        // A later look at codex ends first; this process's clock is by then past both.
        if (said === "codex debug models")
          writeFileSync(
            join(home, "agents.json"),
            JSON.stringify({
              version: 1,
              codex: {
                key: "later",
                checkedAt: 1_000_000,
                models: [{ model: "gpt-later", efforts: [] }],
              },
            }),
          );
      },
      nows: [900_000, 900_000, 2_000_000],
    });
    const saved = readFileSync(join(home, "agents.json"), "utf8");
    expect(saved).toContain("gpt-later");
    expect(saved).toContain("gemini-helium");
  });

  it("does not know when a signal ended a CLI", async () => {
    const { look } = machine();
    for (const said of ["codex --version", "codex login status"]) {
      const report = await look({ answers: { [said]: { code: null, stopped: "signal" } } });
      expect(report.codex.status).toBe("unknown");
      expect(report.codex.reason).toBeTruthy();
    }
  });
});

const makeRepo = () => {
  const repo = join(base, "repo");
  mkdirSync(repo);
  const git = (...args: ReadonlyArray<string>) => execFileSync("git", [...args], { cwd: repo });
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  return repo;
};
const setRepo = (repo: string, settings: RepoSettings) => {
  const { files } = Effect.runSync(loadDoSettings({ repoDir: repo }));
  mkdirSync(join(home, "repos"), { recursive: true, mode: 0o700 });
  writeFileSync(files.repo.path, JSON.stringify(settings), { mode: 0o600 });
};
const FAST_PATHS = Layer.merge(
  testsPass,
  Layer.succeed(PathsChecker, {
    check: () => Effect.succeed({ status: "ok", states: 10, merged: 5, seconds: 0.01 }),
  }),
);
const invoke = (args: ReadonlyArray<string>, report: AgentsReport) => {
  const modes: Array<string> = [];
  return Effect.runPromise(
    invokeCli(args).pipe(
      Effect.provide(FAST_PATHS),
      Effect.provideService(AgentsLookup, {
        look: ({ mode }) => {
          modes.push(mode);
          return Effect.succeed(report);
        },
      }),
      Effect.map((res) => ({
        ...res,
        modes,
        why: String((res.error as { userMessage?: string } | undefined)?.userMessage ?? ""),
      })),
    ),
  );
};
const plan = (repo: string, request: object, report: AgentsReport) => {
  const file = join(base, "request.json");
  writeFileSync(file, JSON.stringify(request));
  return invoke(["do", "plan", "--repo", repo, "--request", file, "--json"], report);
};

describe("fcktory do, by the AIs there are", () => {
  asMac();

  it("plans with another standard AI, says so, and saves the choice", async () => {
    const repo = makeRepo();
    setRepo(repo, { visibility: "private", tests: UNIT });
    const res = await plan(repo, requestOf("implement"), only("claude"));
    expect(res.why).toBe("");
    const out = JSON.parse(res.stdout) as { planId: string; summary: string };
    expect(out.summary).toContain("標準の Codex が使えないため、Claude を使います");
    const shown = await invoke(["do", "show", out.planId, "--json"], only("codex"));
    const saved = JSON.parse(shown.stdout) as { settings: { agents: { judge: RoleBinding } } };
    expect(saved.settings.agents.judge).toEqual(SONNET);
    expect(shown.modes).toEqual([]);
  });

  it("refuses a plan whose written AI cannot be used, and only for a role that runs", async () => {
    const repo = makeRepo();
    setRepo(repo, { visibility: "private", tests: UNIT, agents: { judge: LUNA } });
    const refused = await plan(repo, requestOf("implement"), only("claude"));
    expect(refused.ok).toBe(false);
    expect(refused.why).toMatch(/承認の判断.*gpt-6-luna.*ログインがありません.*直し方/);
    expect(existsSync(join(home, "plans")) ? readdirSync(join(home, "plans")) : []).toEqual([]);
    setRepo(repo, {
      visibility: "private",
      tests: UNIT,
      agents: { judge: LUNA },
      confirm: { finish: "always" },
    });
    expect((await plan(repo, requestOf("implement"), only("claude"))).why).toBe("");
    const nobody = await plan(repo, requestOf("implement"), only());
    expect(nobody.ok).toBe(false);
  });

  it("refuses it before anything is tried or kept: what a trial found would go unsaid", async () => {
    const repo = makeRepo();
    setRepo(repo, { visibility: "private", tests: UNIT, agents: { judge: LUNA } });
    expect((await plan(repo, requestOf("implement"), only("claude"))).ok).toBe(false);
    // The repository as it is now is the first thing kept, and what every trial starts from.
    const trees = join(home, "state", "control", "trees.git");
    const kept = () => (existsSync(trees) ? readdirSync(trees) : []);
    expect(kept()).toEqual([]);
    expect((await plan(repo, requestOf("implement"), ALL_AGENTS)).why).toBe("");
    expect(kept()).not.toEqual([]);
  });

  it("goes on, with a warning, when nobody could be asked", async () => {
    const repo = makeRepo();
    setRepo(repo, { visibility: "private", tests: UNIT });
    const res = await plan(repo, requestOf("implement"), UNKNOWN);
    const out = JSON.parse(res.stdout) as { summary: string; warnings: ReadonlyArray<string> };
    expect(out.warnings.join("\n")).toMatch(/Codex.*調べられませんでした/);
    expect(out.summary).toMatch(/【警告】[\s\S]*Codex.*調べられませんでした/);
    expect(out.summary).not.toContain("使えないため");
  });

  it("does not look for AIs when a workflow has checks alone", async () => {
    const repo = makeRepo();
    setRepo(repo, { visibility: "private", tests: UNIT });
    const res = await plan(repo, { request: "検査して", flow: "checks" }, only());
    expect(res.why).toBe("");
    expect(res.modes).toEqual([]);
  });

  it("shows in `do settings` what was saved, and starts nothing for it", async () => {
    const repo = makeRepo();
    const res = await invoke(["do", "settings", "--repo", repo], only("claude"));
    expect(res.modes).toEqual(["saved"]);
    expect(res.stdout).toContain("標準の Codex が使えないため、Claude を使います");
    expect(res.stdout).toMatch(/agents\.judge: anthropic\/claude\/claude-sonnet-5-6/);
  });

  it("lists them in `do agents`, and asks anew with --refresh", async () => {
    const repo = makeRepo();
    const report: AgentsReport = {
      ...only("claude"),
      agy: {
        cli: "agy",
        status: "available",
        models: [{ model: "gemini-helium", efforts: ["low"] }],
        checkedAt: "2026-12-26T00:00:00.000Z",
      },
    };
    const text = await invoke(["do", "agents", "--repo", repo], report);
    expect(text.modes).toEqual(["reuse"]);
    expect(text.stdout).toMatch(/Codex: 使えない（ログインがありません）/);
    expect(text.stdout).toContain("直し方: ログインする");
    expect(text.stdout).toContain("gemini-helium（effort: low）");
    const json = await invoke(["do", "agents", "--repo", repo, "--refresh", "--json"], report);
    expect(json.modes).toEqual(["refresh"]);
    const { agents } = JSON.parse(json.stdout) as { agents: ReadonlyArray<object> };
    expect(agents[2]).toMatchObject({
      cli: "agy",
      status: "available",
      models: [{ model: "gemini-helium", efforts: ["low"] }],
      // What a workflow's `agent` needs besides a model and an effort.
      agent: { vendor: "google", cli: "agy", accountId: "default", authProfile: "subscription" },
    });
  });
});

describe("fcktory do flow, by the AIs there are", () => {
  asMac();

  it("shows the standard AI that will run, and says why, from what was saved", async () => {
    const repo = makeRepo();
    const args = ["do", "flow", "show", "implement", "--repo", repo];
    const text = await invoke(args, only("claude"));
    expect(text.modes).toEqual(["saved"]);
    expect(text.stdout).toContain("標準の Codex が使えないため、Claude を使います");
    expect(text.stdout).not.toContain("gpt-6-luna");
    expect((await invoke(["do", "flow", "show", "checks", "--repo", repo], only())).modes).toEqual(
      [],
    );
  });
});

describe("fcktory do flow, of what runs as things are set", () => {
  asMac();

  /** A box that reads the workflow file as `recipe`. */
  const boxOf = (recipe: object) =>
    Layer.succeed(SandboxDriver, {
      name: "linux-bwrap",
      capabilities: {
        memoryLimit: false,
        tasksLimit: false,
        reclaimsDetached: false,
        privateLoopback: false,
        syscallFilter: false,
        hidesHostServices: false,
        remapsPaths: false,
        freezesAll: false,
      },
      boxTools: { node: process.execPath, mcpBridge: "/bin/true" },
      sweep: () => Effect.succeed([]),
      open: () => {
        let mark = "";
        const exited = { reason: "exited" as const, code: 0, signal: null };
        return Effect.succeed({
          id: "fake-box",
          pid: 1,
          writeStdin: (chunk: Uint8Array) =>
            Effect.sync(() => {
              mark += Buffer.from(chunk).toString("utf8");
            }),
          closeStdin: Effect.void,
          stdout: Stream.suspend(() =>
            Stream.make(Buffer.from(`${mark.trim()}${JSON.stringify(recipe)}\n`)),
          ),
          stderr: Stream.empty,
          exit: Effect.succeed(exited),
          terminate: () => Effect.succeed(exited),
          freeze: Effect.void,
          thaw: Effect.void,
          status: Effect.succeed("running" as const),
        });
      },
    });
  const drafted = async (repo: string, recipe: object) => {
    const file = join(base, "w.ts");
    writeFileSync(file, "export default {};\n");
    const res = await Effect.runPromise(
      invokeCli(["do", "flow", "check", file, "--repo", repo, "--json"]).pipe(
        Effect.provide(Layer.merge(FAST_PATHS, boxOf(recipe))),
        Effect.provideService(AgentsLookup, { look: () => Effect.succeed(only("claude")) }),
      ),
    );
    expect(res.ok).toBe(true);
    return JSON.parse(res.stdout) as {
      draftId: string;
      warnings: ReadonlyArray<string>;
      diff: { summary: string };
    };
  };

  it("tells the changes by the AIs that will run, as the diagram does", async () => {
    const repo = makeRepo();
    const recipe = { name: "mine", kind: "implement", description: "x" } as const;
    const steps = [rounds([implement()])];
    const old = workflow({ ...recipe, steps, judge: { agent: HELIUM } });
    const { draftId } = await drafted(repo, old);
    expect((await invoke(["do", "flow", "add", draftId, "--confirmed"], only())).why).toBe("");
    const { diff } = await drafted(repo, workflow({ ...recipe, steps }));
    expect(diff.summary).toContain("claude-sonnet-5-6");
    expect(diff.summary).not.toContain("gpt-6-luna");
  });

  it("has no word on a standard AI for what does not run", async () => {
    const repo = makeRepo();
    const notes = async (settings: RepoSettings) => {
      setRepo(repo, { visibility: "private", ...settings });
      const { warnings } = await drafted(
        repo,
        workflow({
          name: "mine",
          kind: "implement",
          description: "x",
          steps: [testFirst(), rounds([implement(), tests()])],
        }),
      );
      const { stdout } = await invoke(
        ["do", "flow", "show", "investigate", "--repo", repo],
        only("claude"),
      );
      return [
        warnings.join("\n"),
        stdout
          .split("\n")
          .filter((l) => l.startsWith("※"))
          .join(),
      ];
    };
    const [all, shown] = await notes({});
    expect(all).toMatch(/標準の Codex が使えないため.*テストを先に作る・承認の判断/);
    expect(shown).toMatch(/根拠の確認・承認の判断/);
    const [none, checkOnly] = await notes({ testFirst: "never", confirm: { finish: "always" } });
    expect(none).not.toContain("使えないため");
    expect(checkOnly).toContain("根拠の確認");
    expect(checkOnly).not.toContain("承認の判断");
  });
});

describe("a plan is started with the settings of its own AIs alone", () => {
  asMac();

  it.each([
    ["claude", ["claude", "tokenFile"]],
    ["codex", ["codexDir", "codexHome", "tokenFile"]],
    ["agy", ["agyDir", "agyHome", "tokenFile"]],
  ] as const)("%s alone, on start and on resume", async (cli, given) => {
    const { settings } = machine();
    const repo = makeRepo();
    // What the others are set to would stop any run.
    const bad = {
      ...settings,
      ...(cli === "claude" ? {} : { claude: "/nonexistent/claude" }),
      ...(cli === "codex" ? {} : { codexHome: join(home, "state", "control") }),
      ...(cli === "agy" ? {} : { agyHome: join(home, "state", "control") }),
    };
    mkdirSync(home, { recursive: true, mode: 0o700 });
    writeFileSync(join(home, "settings.json"), JSON.stringify({ machine: bad }), { mode: 0o600 });
    // The plan has the factory's git, which was lost before each of the two.
    const git = join(macGitShimDir(home), "git");
    const path = [dirname(git), dirname(process.execPath)];
    const toolchain = { commands: { node: process.execPath }, path };
    setRepo(repo, { visibility: "private", tests: UNIT, toolchain });
    const res = await plan(repo, requestOf("implement"), only(cli));
    expect(res.why).toBe("");
    const { planId } = JSON.parse(res.stdout) as { planId: string };
    const seen: Array<ReadonlyArray<string>> = [];
    const driveLive: typeof executeLiveRun = ({ machine: flags, spec, resume, runId }) =>
      Effect.gen(function* () {
        const names = [
          "claude",
          "codexDir",
          "codexHome",
          "agyDir",
          "agyHome",
          "tokenFile",
        ] as const;
        seen.push(names.filter((name) => flags[name]._tag === "Some"));
        expect(existsSync(git)).toBe(true);
        rmSync(git);
        // As a real run does, up to where an AI would be started.
        yield* Effect.scoped(
          prepareMachine(flags, {
            casts: spec === undefined ? [] : [spec.cast],
            machine: spec,
            repo: undefined,
            resume,
            reserve: 0.2,
            leaseMs: 30_000,
            say: () => Effect.void,
          }),
        );
        // A run on the record, for the resume to go on with.
        if (!resume && spec !== undefined)
          yield* startRun({
            runId,
            graph: spec.graph,
            cast: spec.cast,
            policy: spec.policy,
            instructions: spec.instructions,
            quota: spec.quota,
            mode: "live",
            env: ENV,
          }).pipe(
            Effect.provide(
              Layer.mergeAll(storeLayer(join(home, "state", "control", "factory.db")), bellsLayer),
            ),
            Effect.orDie,
          );
        return yield* refuse("prepared");
      });
    const shared = { home, planId, say: () => Effect.void, driveLive };
    for (const run of [
      startDoPlan({ ...shared, confirmed: true, warn: () => Effect.void }),
      resumeDoPlan(shared),
    ])
      expect((await Effect.runPromise(Effect.flip(run))).userMessage).toContain("prepared");
    expect(seen).toEqual([given, given]);
    // While a plan on the cloud machine uses its account, neither goes on (cloud-vm.md §3-6).
    const [vendor] = accountsOf((await Effect.runPromise(readDoPlan(home, planId))).spec.cast);
    const waiting = { eye: { isOff: Effect.succeed(false), isOver: () => Effect.succeed(false) } };
    const there = { ...waiting, tell: () => Effect.void, again: "" };
    await Effect.runPromise(startingThere(home, "p-abc-000001", [vendor!], there, Effect.void));
    const tool = join(base, "tool");
    executable(tool);
    process.env.FCKTORY_CLOUD_TOOL = tool;
    try {
      const run = resumeDoPlan({ ...shared, waitMinutes: 0.05 });
      const why = (await Effect.runPromise(Effect.flip(run))).userMessage;
      expect(why).toContain("p-abc-000001");
      expect(why).toContain(`fcktory do resume ${planId}`);
      expect(seen).toHaveLength(2);
    } finally {
      delete process.env.FCKTORY_CLOUD_TOOL;
    }
  });
});

describe("rolesOfCast", () => {
  it("names each role as the summary does, a step of the workflow's by its label", () => {
    const recipe = workflow({
      name: "mine",
      kind: "implement",
      description: "x",
      steps: [
        rounds([
          implement(),
          ai({ id: "docs", label: "文書", instructions: "x", access: "write" }),
          command({ id: "lint", label: "Lint", run: ["node"] }),
          tests(),
          review(),
        ]),
      ],
    });
    const { settings } = Effect.runSync(mergeDoSettings({}));
    const { cast } = buildDoSpec(settings, requestOf("implement"), "a".repeat(40), recipe);
    expect(rolesOfCast(cast, recipe).map(({ label, role }) => [label, role])).toEqual([
      ["実装", "implement"],
      ["審査 1", "review"],
      ["審査 2", "review"],
      ["指摘の確かめ 1", "verify"],
      ["指摘の確かめ 2", "verify"],
      ["文書", "implement"],
      ["承認の判断", "judge"],
    ]);
  });
});
