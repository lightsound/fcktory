import "../support/own-tmpdir.ts";
import { NodeServices } from "@effect/platform-node";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Console, Effect, Exit, Layer, Result } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/cli.ts";
import { ReadyGitleaks } from "../../src/sandbox/ai/gitleaks.ts";
import { homeLockFile, prepareDirs } from "../../src/cli/live.ts";
import { liveLayer } from "../../src/cli/live-ship.ts";
import { Shipper } from "../../src/engine/services.ts";
import { append, bellsLayer, readRunEvents } from "../../src/store/events.ts";
import { layer as storeLayer } from "../../src/store/sql.ts";
import { boundTo, CLAUDE_BINDING } from "../support/created.ts";
import { canStartMacBoxes } from "../support/seatbelt.ts";

/* Where codex's and agy's install, HOME and lock may be, and a resume without them (M4-2c audit 1). */

let root = "";
beforeEach(() => {
  // Short: a Mac socket's path must stay under 104 bytes.
  root = realpathSync(mkdtempSync("/tmp/flc-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const at = (...path: ReadonlyArray<string>) => join(root, ...path);
const dirsIn = (state: string) => ({
  db: join(state, "control", "factory.db"),
  trees: join(state, "control", "trees.git"),
  scratch: join(state, "control", "scratch"),
  work: join(state, "work"),
  homes: join(state, "homes"),
  broker: join(state, "b"),
  checks: join(state, "checks"),
  reports: join(state, "control", "reports"),
  deps: join(state, "deps"),
});

const prepare = (change: Partial<Parameters<typeof prepareDirs>[0]> = {}) =>
  Effect.runPromise(
    Effect.result(
      prepareDirs({
        platform: "mac",
        state: at("s"),
        dirs: dirsIn(at("s")),
        codex: { install: { host: at("codex"), box: at("codex") }, home: at("home") },
        repo: undefined,
        resume: false,
        ...change,
      }),
    ),
  );
const refusal = async (change: Parameters<typeof prepare>[0]) => {
  const result = await prepare(change);
  return Result.isFailure(result) ? String(result.failure.userMessage) : "accepted";
};
const codexAt = (install: string, home = at("home")) => ({
  codex: { install: { host: install, box: install }, home },
});

describe("prepareDirs and codex's install and HOME", () => {
  it("takes them when they are apart", async () => {
    expect(Result.isSuccess(await prepare())).toBe(true);
  });

  it("refuses a signing key a codex box could read, in its install or its HOME", async () => {
    for (const key of [at("codex", "key.pem"), at("home", "key.pem")])
      expect(await refusal({ shipPrivateKeyFile: key })).toMatch(
        /ship\.privateKeyFile .* must not/,
      );
  });

  it("knows a directory by the data volume's name for it (Opus R1)", async () => {
    const data = (path: string) => `/System/Volumes/Data${path}`;
    expect(await refusal(codexAt(at("codex"), data(join(homedir(), ".codex"))))).toMatch(
      /not your own/,
    );
    expect(await refusal({ repo: data(at("home", "repo")) })).toMatch(/must be apart/);
  });

  it("refuses claude's token there too", async () => {
    for (const tokenFile of [at("codex", "token"), at("home", "token")])
      expect(await refusal({ tokenFile })).toMatch(/--token-file .* must not/);
  });

  it("refuses an install that shows the box the control plane, or that a box could write", async () => {
    for (const install of [
      at("s"),
      at("s", "control"),
      at("s", "control", "codex"),
      at("s", "work", "codex"),
      at("s", "homes"),
      join(homedir(), ".codex"),
      homedir(),
    ])
      expect(await refusal(codexAt(install)), install).toMatch(/--codex-dir .* must be apart/);
  });

  it("refuses a repo in the HOME, which each run empties, and a HOME in the repo", async () => {
    expect(await refusal({ repo: at("home", "repo") })).toMatch(/--codex-home .* must be apart/);
    expect(await refusal({ repo: at("home") })).not.toBe("accepted");
    expect(await refusal({ repo: root })).toMatch(/inside the spec's repo/);
  });

  it("refuses a HOME or an install over the locks", async () => {
    const locks = join(homeLockFile("mac", at("home")), "..");
    expect(await refusal(codexAt(at("codex"), locks))).toMatch(/--codex-home .* must be apart/);
    expect(await refusal(codexAt(locks))).toMatch(/--codex-dir .* must be apart/);
  });
});

describe("prepareDirs and agy's install and HOME (M4-2i-4)", () => {
  const agyAt = (install: string, home: string) => ({
    agy: { install: { host: install, box: install }, home },
  });
  const both = (install: string, home: string) => refusal(agyAt(install, home));

  it("takes them beside codex's, when all are apart", async () => {
    expect(await both(at("agy"), at("agy-home"))).toBe("accepted");
  });

  it("refuses a HOME that is codex's, its install, or a person's own", async () => {
    for (const home of [at("home"), at("home", "sub"), at("codex")])
      expect(await both(at("agy"), home), home).toMatch(/must be apart/);
    for (const home of [homedir(), join(homedir(), ".gemini"), join(homedir(), ".codex")])
      expect(await both(at("agy"), home), home).toMatch(/--agy-home .* not your own/);
  });

  it("refuses an install a box of codex could write, or in a person's own", async () => {
    for (const install of [at("home", "agy"), join(homedir(), ".gemini", "x"), at("s", "work")])
      expect(await both(install, at("agy-home")), install).toMatch(/must be apart/);
  });

  it("refuses a signing key, claude's token and a repo where agy's box reads or writes", async () => {
    const agy = agyAt(at("agy"), at("agy-home"));
    for (const dir of ["agy", "agy-home"]) {
      expect(await refusal({ ...agy, shipPrivateKeyFile: at(dir, "k") })).toMatch(/must not/);
      expect(await refusal({ ...agy, tokenFile: at(dir, "t") })).toMatch(/must not/);
    }
    expect(await refusal({ ...agy, repo: at("agy-home", "r") })).toMatch(/must be apart/);
  });
});

describe("prepareDirs whichever CLIs a run was given (M4-2i-4 audit 1)", () => {
  // A stand-in HOME: a person's own is not touched.
  const before = process.env.HOME;
  beforeEach(() => {
    process.env.HOME = at("me");
  });
  afterEach(() => {
    if (before === undefined) delete process.env.HOME;
    else process.env.HOME = before;
  });
  const agyAlone = (install: string, home: string) => ({
    codex: undefined,
    agy: { install: { host: install, box: install }, home },
  });
  const OWN = [".codex", ".gemini", ".claude"];

  it("refuses a person's own login of any CLI, as a HOME or an install", async () => {
    for (const own of OWN) {
      const mine = at("me", own);
      expect(await refusal(agyAlone(at("agy"), mine)), own).toMatch(/--agy-home .* not your own/);
      expect(await refusal(agyAlone(mine, at("agy-home"))), own).toMatch(/--agy-dir .* apart/);
      expect(await refusal(codexAt(at("codex"), mine)), own).toMatch(/--codex-home .* your own/);
      expect(await refusal(codexAt(mine)), own).toMatch(/--codex-dir .* apart/);
    }
  });

  it("refuses the HOME the factory keeps for another CLI, and lets each have its own", async () => {
    const [codexs, agys] = [at("s", "codex-home"), at("s", "agy-home")];
    expect(await refusal(agyAlone(at("agy"), codexs))).toMatch(/--agy-home .* must be apart/);
    expect(await refusal(codexAt(at("codex"), agys))).toMatch(/--codex-home .* must be apart/);
    for (const home of [codexs, agys]) {
      expect(await refusal(agyAlone(home, at("agy-home"))), home).toMatch(/--agy-dir .* apart/);
      expect(await refusal(codexAt(home)), home).toMatch(/--codex-dir .* must be apart/);
    }
    expect(await refusal(agyAlone(at("agy"), agys))).toBe("accepted");
    expect(await refusal(codexAt(at("codex"), codexs))).toBe("accepted");
    expect(await refusal({ ...agyAlone(at("agy"), agys), ...codexAt(at("codex"), codexs) })).toBe(
      "accepted",
    );
  });

  it("refuses an install that is the repo, in it or around it, and takes one beside it", async () => {
    const repo = at("work", "repo");
    for (const install of [repo, join(repo, "bin"), at("work")]) {
      const args = [agyAlone(install, at("agy-home")), codexAt(install)] as const;
      expect(await refusal({ ...args[0], repo }), install).toMatch(/--agy-dir .* the spec's repo/);
      expect(await refusal({ ...args[1], repo }), install).toMatch(
        /--codex-dir .* the spec's repo/,
      );
    }
    const beside = at("work", "repo-agy");
    expect(await refusal({ ...agyAlone(beside, at("agy-home")), repo })).toBe("accepted");
    expect(await refusal({ ...codexAt(beside), repo })).toBe("accepted");
  });
});

describe("homeLockFile", () => {
  it("is where the platform's own locks are, on any machine", () => {
    mkdirSync(at("home"));
    const linux = /^\/var\/lib\/fck-control\/codex-locks\//;
    expect(homeLockFile("linux", at("home"))).toMatch(linux);
    expect(homeLockFile("mac", at("home"))).not.toMatch(linux);
  });

  it.skipIf(process.platform !== "darwin")(
    "is one per HOME, whatever its spelling, TMPDIR or the state directory",
    () => {
      mkdirSync(at("home"));
      symlinkSync(at("home"), at("alias"));
      const lock = homeLockFile("mac", at("home"));
      expect(homeLockFile("mac", at("alias"))).toBe(lock);
      expect(homeLockFile("mac", at("HOME"))).toBe(lock);
      expect(homeLockFile("mac", at("other"))).not.toBe(lock);
      // Opus R1: the data volume's own name for the same directory.
      expect(homeLockFile("mac", `/System/Volumes/Data${at("home")}`)).toBe(lock);
      const before = process.env.TMPDIR;
      process.env.TMPDIR = at("tmp");
      try {
        expect(homeLockFile("mac", at("home"))).toBe(lock);
      } finally {
        if (before === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = before;
      }
      expect(homeLockFile("linux", at("home"))).toMatch(/^\/var\/lib\/fck-control\//);
    },
  );
});

describe("liveLayer's shipper", () => {
  it.skipIf(!canStartMacBoxes).each(["codex", "agy"])(
    "looks again, when it ships, that %s's box cannot read the key",
    async (cli) => {
      const dirs = dirsIn(at("s"));
      mkdirSync(dirs.checks, { recursive: true });
      mkdirSync(dirs.scratch, { recursive: true });
      const layer = liveLayer({
        platform: "mac",
        dirs,
        [cli]: codexAt(at(cli)).codex,
        controller: { id: "ctl-test", leaseMs: 30_000 },
        workerUid: undefined,
        claude: "/opt/claude",
        gitleaks: "/opt/gitleaks",
        tokenFile: at("token"),
        reserve: 0.2,
        toolchain: undefined,
        lockfile: null,
        claudeOptions: {},
        ship: {
          owner: "acme",
          repo: "widget",
          baseBranch: "main",
          remoteUrl: "https://github.com/acme/widget.git",
          appId: 1,
          installationId: 2,
          privateKeyFile: at(cli, "key.pem"),
        },
        say: () => Effect.void,
      });
      const exit = await Effect.runPromiseExit(
        Effect.flatMap(Shipper, (shipper) => shipper.ship({} as never)).pipe(
          Effect.scoped,
          Effect.provide(layer),
        ),
      );
      expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("implicit box mount");
    },
  );
});

describe("fcktory run --resume of a run with a codex or agy role", () => {
  /** A spec of a claude run whose lockfile is not there. */
  const specFile = () => {
    mkdirSync(at("repo"));
    const none = { type: "object", properties: {}, required: [], additionalProperties: false };
    const def = {
      kind: "ai",
      id: "impl",
      executorId: "fix",
      executorDigest: "fix",
      label: "fix",
      station: "forge",
      role: "@dev",
      workspace: "isolated_write",
      inputJsonSchema: none,
      portJsonSchemas: { done: none },
      timeoutMs: 60_000,
    };
    writeFileSync(
      at("spec.json"),
      JSON.stringify({
        flow: { _tag: "step", def },
        cast: { "@dev": CLAUDE_BINDING },
        policy: { visibility: "private" },
        repo: at("repo"),
        instructions: { fix: "Fix it." },
        lockfile: at("no-such-lockfile"),
      }),
    );
    return at("spec.json");
  };
  /** Resumes a run recorded as `binding` for its one role, with these `retry.on` failures. */
  const resumed = async (
    binding: object,
    {
      on,
      more = [],
      policy = { visibility: "private" },
      claude = ["--claude", "/opt/claude"],
    }: {
      on?: ReadonlyArray<string>;
      more?: ReadonlyArray<string>;
      policy?: object;
      claude?: ReadonlyArray<string>;
    } = {},
  ) => {
    const dirs = dirsIn(at("s"));
    mkdirSync(at("s", "control"), { recursive: true, mode: 0o700 });
    const store = Layer.merge(storeLayer(dirs.db), bellsLayer);
    const created = boundTo(binding, on === undefined ? {} : { retry: { max: 1, on } });
    await Effect.runPromise(
      append("r", [
        { ...created, data: { ...created.data, policy: { ...policy } } } as typeof created,
        { type: "run.started", scope: [], data: {} },
      ]).pipe(Effect.provide(store)),
    );
    writeFileSync(at("token"), "");
    const quiet: Console.Console = Object.assign(Object.create(console), {
      log: () => undefined,
      error: () => undefined,
    });
    const result = await Effect.runPromise(
      Effect.result(
        runCli([
          ..."run --resume r --driver mac".split(" "),
          ...claude,
          "--state-dir",
          at("s"),
          "--broker-dir",
          at("b"),
          ...more,
        ]).pipe(
          Effect.provide(NodeServices.layer),
          Effect.provideService(Console.Console, quiet),
          Effect.provideService(ReadyGitleaks, Effect.succeed("/opt/gitleaks")),
        ),
      ),
    );
    const events = await Effect.runPromise(readRunEvents("r", 0).pipe(Effect.provide(store)));
    expect(events.map(({ type }) => type)).toEqual(["run.created", "run.started"]);
    return Result.isFailure(result) ? String((result.failure as Error).message) : "resumed";
  };
  const AGY = { ...CLAUDE_BINDING, vendor: "google", cli: "agy" };
  const CODEX = { ...CLAUDE_BINDING, vendor: "openai", cli: "codex" };

  it.each([
    ["refuses without --codex-dir on a Mac, and leaves the run as it was", false, "codex"],
    ["refuses without --agy-dir too", false, "agy"],
    // The runner's parts are measured when they are built: this one cannot be (M4-2g).
    ["says so before a part of the runner that fails", true, "codex"],
  ])(
    "%s",
    async (_, broken, cli) => {
      const more = broken ? ["--spec", specFile()] : [];
      expect(await resumed({ ...CLAUDE_BINDING, cli }, { more })).toMatch(
        new RegExp(`--${cli}-dir`),
      );
    },
    20_000,
  );

  it.each([
    ["codex", CODEX],
    ["agy", AGY],
  ])(
    "needs --%s-dir for a role that may only fall back to it (M4-2i-4 audit 1)",
    async (cli, fallback) => {
      expect(await resumed({ ...CLAUDE_BINDING, fallback })).toMatch(new RegExp(`--${cli}-dir`));
    },
    20_000,
  );

  it.each([
    ["is", CLAUDE_BINDING],
    ["may fall back to", { ...CODEX, fallback: CLAUDE_BINDING }],
  ])(
    "asks for --claude where the recorded role %s claude and the spec beside it has none",
    async (_, binding) => {
      const spec = JSON.parse(readFileSync(specFile(), "utf8")) as object;
      writeFileSync(at("spec.json"), JSON.stringify({ ...spec, cast: { "@dev": CODEX } }));
      const more = ["--spec", at("spec.json"), "--codex-dir", at("codex")];
      const told = await resumed(binding, { claude: [], more });
      expect(told).toMatch(/run 'r' may run @\w+ on claude; pass --claude /);
      expect(told).not.toContain("--claude-dir");
    },
    20_000,
  );

  it.each([
    ["agy", AGY],
    ["a fallback to agy", { ...CLAUDE_BINDING, fallback: AGY }],
  ])(
    "refuses a recorded step that would send %s its prompt again (M4-2i-4 audit 1)",
    async (_, binding) => {
      const more = ["--agy-dir", at("agy"), "--agy-home", at("agy-home")];
      expect(await resumed(binding, { on: ["no_submit", "crash"], more })).toMatch(
        /run 'r' .*step 'impl' .*"crash".* agy.* new run/,
      );
    },
    20_000,
  );

  it("refuses in CI a public repository's run on a subscription, by the policy on record", async () => {
    vi.stubEnv("CI", "true");
    const policy = { visibility: "public", startedBy: "owner" };
    const fallback = { ...CODEX, authProfile: "subscription" };
    const binding = { ...CLAUDE_BINDING, authProfile: "api_key", fallback };
    try {
      // The spec given beside it says private: the record decides.
      expect(await resumed(binding, { policy, more: ["--spec", specFile()] })).toMatch(
        /run 'r' cannot be resumed.*@implementer.*subscription.*public.*CI is set/,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  }, 20_000);

  it.skipIf(!canStartMacBoxes).each([
    ["claude's crash", CLAUDE_BINDING, "crash", []],
    ["codex's crash", CODEX, "crash", ["codex"]],
    ["agy's no_submit", AGY, "no_submit", ["agy"]],
  ])(
    "takes back a run that tries again after %s, as far as the runner's parts",
    async (_, binding, failure, clis) => {
      const given = clis.flatMap((cli) => [
        `--${cli}-dir`,
        at(cli),
        `--${cli}-home`,
        at(`${cli}-home`),
      ]);
      const more = ["--spec", specFile(), ...given];
      expect(await resumed(binding, { on: [failure], more })).toMatch(/no-such-lockfile/);
    },
    20_000,
  );
});
