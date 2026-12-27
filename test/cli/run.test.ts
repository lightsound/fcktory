import "../support/own-tmpdir.ts";
import { NodeServices } from "@effect/platform-node";
import { execFileSync, spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import { Console, Effect, Result } from "effect";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../../src/cli/cli.ts";
import { map, seq, shadow } from "../../src/ir/dsl.ts";
import type { Flow } from "../../src/ir/types.ts";

/*
 * `fcktory run`'s refusals (docs/design/m2-contract.md §18): a bad flag, spec or token is
 * refused as a UserError before any box, store or server is made, and the owner token is
 * never echoed back. The runs themselves are the integration tests (run.it.test.ts).
 */

const invoke = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const stdout: Array<string> = [];
    const stderr: Array<string> = [];
    const testConsole: Console.Console = Object.assign(Object.create(console), {
      log: (...items: ReadonlyArray<unknown>) => stdout.push(items.map(String).join(" ")),
      error: (...items: ReadonlyArray<unknown>) => stderr.push(items.map(String).join(" ")),
    });
    const res = yield* Effect.result(
      runCli(args).pipe(
        Effect.provide(NodeServices.layer),
        Effect.provideService(Console.Console, testConsole),
      ),
    );
    return {
      ok: Result.isSuccess(res),
      error: Result.isFailure(res) ? res.failure : undefined,
      out: `${stdout.join("\n")}\n${stderr.join("\n")}`,
    };
  });

const AI = {
  kind: "ai",
  id: "impl",
  executorId: "fix",
  executorDigest: "fix",
  label: "fix",
  station: "forge",
  role: "@dev",
  workspace: "isolated_write",
  inputJsonSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
  portJsonSchemas: {
    done: { type: "object", properties: {}, required: [], additionalProperties: false },
  },
  timeoutMs: 60_000,
};

const GOOD = {
  flow: { _tag: "step", def: AI },
  cast: {
    "@dev": {
      vendor: "anthropic",
      cli: "claude",
      accountId: "a",
      model: "claude-haiku-5-5",
      authProfile: "subscription",
    },
  },
  policy: { visibility: "private" },
  repo: "repo",
  instructions: { fix: "fix it" },
};

let dir = "";
let token: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fck-run-cli-"));
  token = process.env.FCK_OWNER_TOKEN;
  delete process.env.FCK_OWNER_TOKEN;
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
  if (token === undefined) delete process.env.FCK_OWNER_TOKEN;
  else process.env.FCK_OWNER_TOKEN = token;
});

const specFile = (spec: unknown, raw?: string) => {
  const file = join(dir, `spec-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, raw ?? JSON.stringify(spec));
  return file;
};

const refused = (args: ReadonlyArray<string>, words: RegExp) =>
  Effect.gen(function* () {
    const res = yield* invoke(["run", "--state-dir", join(dir, "state"), ...args]);
    expect(res.ok).toBe(false);
    expect((res.error as { _tag?: string } | undefined)?._tag).toBe("UserError");
    expect(String((res.error as { userMessage?: string }).userMessage)).toMatch(words);
    return res;
  });

describe("fcktory run refuses bad input before it makes anything", () => {
  it.effect("needs exactly one of --spec and --resume", () =>
    Effect.gen(function* () {
      yield* refused([], /--spec or --resume/);
      yield* refused(["--resume", "r1", "--run-id", "r2"], /not both/);
    }),
  );

  it.effect("refuses a spec it cannot read, parse or use", () =>
    Effect.gen(function* () {
      yield* refused(["--spec", join(dir, "missing.json")], /cannot read the spec/);
      yield* refused(["--spec", specFile(undefined, "{ not json")], /not JSON/);
      yield* refused(["--spec", specFile({ ...GOOD, flow: undefined })], /spec is invalid/);
      yield* refused(["--spec", specFile({ ...GOOD, instructions: { fix: 3 } })], /invalid/);
      yield* refused(
        ["--spec", specFile({ ...GOOD, baseTreeSha: "a".repeat(40) })],
        /one of repo and baseTreeSha/,
      );
      yield* refused(
        ["--spec", specFile({ ...GOOD, repo: undefined })],
        /one of repo and baseTreeSha/,
      );
      yield* refused(
        ["--spec", specFile({ ...GOOD, flow: { _tag: "step", def: { kind: "nope" } } })],
        /flow does not compile/,
      );
      // doctor, before any box: the subscription cast on a public repository.
      yield* refused(["--spec", specFile({ ...GOOD, policy: { visibility: "public" } })], /doctor/);
      yield* refused(
        ["--spec", specFile({ ...GOOD, policy: { visibility: "public" } })],
        /policy\.startedBy "owner"/,
      );
      // A map runs over the changed files alone (D19): the words say where, and what may be used.
      yield* refused(
        [
          "--spec",
          specFile({
            ...GOOD,
            flow: map({ sourceId: "files" }, GOOD.flow as unknown as Flow, {
              id: "each",
              keySelectorId: "path",
              maxItems: 2,
            }),
          }),
        ],
        /map 'each'.*"files".*"path".*sourceId "changed_files".*keySelectorId "path".*LIVE_UNSUPPORTED_MAP_SOURCE/,
      );
    }),
  );

  it.effect("says where a map is that a live run cannot take, and what to do (M4-1b-4)", () =>
    Effect.gen(function* () {
      const check = (id: string): Flow => ({
        _tag: "step",
        def: {
          kind: "tool",
          id,
          checkId: "c",
          command: ["node", "c.js"],
          label: id,
          station: "lab_fast",
          exitCodePortMap: { "0": "pass", "1": "fail" },
          covers: ["c"],
          timeoutMs: 1000,
        },
      });
      const each = map({ sourceId: "changed_files" }, check("t"), {
        id: "each",
        keySelectorId: "path",
        maxItems: 2,
      });
      const port = { type: "object", properties: {}, required: [], additionalProperties: false };
      const ship: Flow = {
        _tag: "step",
        def: {
          kind: "ship",
          id: "out",
          label: "out",
          station: "shipping_dock",
          action: "create_pr",
          capabilities: ["github_ship"],
          requiredChecks: ["c"],
          portJsonSchemas: { shipped: port, conflict: port, blocked: port },
        } as never,
      };
      yield* refused(
        ["--spec", specFile({ ...GOOD, flow: seq(check("a"), shadow(each)) })],
        /map 'each' is in a shadow.*end the whole run.*out of the shadow.*LIVE_MAP_IN_SHADOW/,
      );
      yield* refused(
        ["--spec", specFile({ ...GOOD, flow: seq(each, ship) })],
        /ship 'out'.*one item.*outside any map and shadow.*LIVE_REQUIRED_CHECK_IN_MAP/,
      );
    }),
  );

  it.effect("refuses a cast or policy it does not know field by field (review #7)", () =>
    Effect.gen(function* () {
      const dev = GOOD.cast["@dev"];
      const without = (key: string) =>
        Object.fromEntries(Object.entries(dev).filter(([k]) => k !== key));
      for (const policy of [
        {},
        { visibility: "Public" },
        ...["Context", "none", "", null, true, ["context"]].map((reviewIndependence) => ({
          visibility: "private",
          reviewIndependence,
        })),
        ...["Owner", "ci", "", null, true, ["owner"]].map((startedBy) => ({
          visibility: "public",
          startedBy,
        })),
      ]) {
        yield* refused(["--spec", specFile({ ...GOOD, policy })], /spec is invalid/);
      }
      for (const binding of [
        without("accountId"),
        without("authProfile"),
        { ...dev, authProfile: "sub" },
        { ...dev, accountId: "" },
        { ...dev, fallback: { ...dev, model: 3 } },
      ]) {
        yield* refused(
          ["--spec", specFile({ ...GOOD, cast: { "@dev": binding } })],
          /spec is invalid/,
        );
      }
      yield* refused(["--spec", specFile({ ...GOOD, cast: { dev } })], /must start with @/);
      // Audit B3: what fcktory run cannot drive is refused, not run on the subscription.
      yield* refused(
        ["--spec", specFile({ ...GOOD, cast: { "@dev": { ...dev, authProfile: "api_key" } } })],
        /uses api_key/,
      );
      for (const effort of ["minimal", ""])
        yield* refused(
          ["--spec", specFile({ ...GOOD, cast: { "@dev": { ...dev, effort } } })],
          /effort .*low, medium, high, xhigh, max/,
        );
      // codex is one of them since M4-2c and agy since M4-2i-4; devin, and a vendor's CLI of
      // another, are not.
      for (const other of [
        { vendor: "openai", cli: "agy" },
        { vendor: "cognition", cli: "devin" },
        { vendor: "openai", cli: "claude" },
        { vendor: "anthropic", cli: "codex" },
      ]) {
        yield* refused(
          ["--spec", specFile({ ...GOOD, cast: { "@dev": { ...dev, ...other } } })],
          /claude, codex and agy only/,
        );
      }
      yield* refused(
        [
          "--spec",
          specFile({
            ...GOOD,
            cast: { "@dev": { ...dev, vendor: "openai", cli: "codex", authProfile: "api_key" } },
          }),
        ],
        /uses api_key/,
      );
    }),
  );

  it.effect("runs a public repository's subscriptions for its owner, but never in CI", () =>
    Effect.gen(function* () {
      const codex = { ...GOOD.cast["@dev"], vendor: "openai", cli: "codex" };
      const policy = { visibility: "public", startedBy: "owner" };
      const args = (more: object) => [
        ..."--driver mac --claude /opt/claude --spec".split(" "),
        specFile({ ...GOOD, cast: { "@dev": codex }, policy, ...more }),
      ];
      const inCi = (name: string, value: string) => {
        vi.stubEnv("CI", undefined);
        vi.stubEnv("GITHUB_ACTIONS", undefined);
        vi.stubEnv(name, value);
      };
      for (const name of ["CI", "GITHUB_ACTIONS"]) {
        for (const value of ["true", "1", "woodpecker"]) {
          inCi(name, value);
          yield* refused(args({}), new RegExp(`@dev.*subscription.*public.*${name} is set`));
        }
        // Past doctor and this: what is asked next is codex's install.
        for (const value of ["", "false", "0"]) {
          inCi(name, value);
          yield* refused(args({}), /--codex-dir is needed/);
        }
      }
      inCi("CI", "true");
      yield* refused(args({ policy: { visibility: "private" } }), /--codex-dir is needed/);
      expect(existsSync(join(dir, "state"))).toBe(false);
    }),
  );

  it.effect("refuses a codex install or HOME it must not use, before making anything (M4-2c)", () =>
    Effect.gen(function* () {
      const dev = { ...GOOD.cast["@dev"], vendor: "openai", cli: "codex", model: "gpt-6-luna" };
      const spec = specFile({ ...GOOD, cast: { "@dev": dev } });
      const mac = ["--spec", spec, "--claude", "/opt/claude", "--driver", "mac"];
      const state = join(dir, "state");
      yield* refused(mac, /--codex-dir is needed/);
      const fallback = { ...GOOD, cast: { "@dev": { ...GOOD.cast["@dev"], fallback: dev } } };
      yield* refused(
        ["--spec", specFile(fallback), "--claude", "/opt/claude", "--driver", "mac"],
        /--codex-dir is needed/,
      );
      yield* refused(
        [...mac, "--codex-dir", "codex/"],
        /--codex-dir must be a clean absolute path/,
      );
      const withDir = [...mac, "--codex-dir", "/opt/codex"];
      yield* refused([...withDir, "--codex-home", join(homedir(), ".codex")], /not your own/);
      yield* refused(
        [...withDir, "--codex-home", join(homedir(), ".codex", "sub")],
        /not your own/,
      );
      for (const home of [join(state, "homes", "x"), join(state, "work"), state, "/opt"])
        yield* refused([...withDir, "--codex-home", home], /--codex-home .* must be apart/);
      const repo = join(dir, "repo");
      mkdirSync(repo);
      yield* refused([...withDir, "--codex-home", join(repo, "h")], /inside the spec's repo/);
      expect(existsSync(state)).toBe(false);
    }),
  );

  it.effect(
    "refuses an agy install or HOME it must not use, before making anything (M4-2i-4)",
    () =>
      Effect.gen(function* () {
        const dev = {
          ...GOOD.cast["@dev"],
          vendor: "google",
          cli: "agy",
          model: "gemini-4-hydrogen",
        };
        const spec = specFile({ ...GOOD, cast: { "@dev": dev } });
        const mac = ["--spec", spec, "--claude", "/opt/claude", "--driver", "mac"];
        yield* refused(mac, /--agy-dir is needed/);
        yield* refused([...mac, "--agy-dir", "agy/"], /--agy-dir must be a clean absolute path/);
        const withDir = [...mac, "--agy-dir", "/opt/agy"];
        for (const own of [".gemini", ".gemini/sub"])
          yield* refused([...withDir, "--agy-home", join(homedir(), own)], /not your own/);
        const state = join(dir, "state");
        for (const home of [join(state, "work"), state, "/opt"])
          yield* refused([...withDir, "--agy-home", home], /--agy-home .* must be apart/);
        // Nobody has run agy in a Linux box yet.
        const linux = ["--spec", spec, "--driver", "linux"];
        yield* refused(linux, /agy on a Mac only/);
        yield* refused([...linux, "--agy-dir", "/opt/agy"], /agy on a Mac only/);
        const fallback = specFile({
          ...GOOD,
          cast: { "@dev": { ...GOOD.cast["@dev"], fallback: dev } },
        });
        yield* refused(
          ["--spec", fallback, "--claude", "/opt/claude", "--driver", "mac"],
          /--agy-dir is needed/,
        );
        expect(existsSync(state)).toBe(false);
      }),
  );

  it.effect(
    "refuses to have a prompt sent to agy again after any failure but no_submit (M4-2i-4)",
    () =>
      Effect.gen(function* () {
        const claude = GOOD.cast["@dev"];
        const agy = { ...claude, vendor: "google", cli: "agy", model: "gemini-4-hydrogen" };
        const args = (cast: object, on: ReadonlyArray<string>) => [
          "--spec",
          specFile({
            ...GOOD,
            flow: { _tag: "step", def: { ...AI, retry: { max: 1, on } } },
            cast: { "@dev": cast },
          }),
          "--claude",
          "/opt/claude",
          "--driver",
          "mac",
        ];
        for (const failure of [
          "crash",
          "timeout",
          "idle_stalled",
          "lease_lost",
          "quota_exhausted",
        ]) {
          const why = new RegExp(`step 'impl' .*"${failure}".* agy`);
          yield* refused(args(agy, [failure]), why);
          yield* refused(args({ ...claude, fallback: agy }, ["no_submit", failure]), why);
        }
        // Another failure, or another CLI: it gets past the spec, to what comes after.
        yield* refused(args(agy, ["no_submit"]), /--agy-dir is needed/);
        const codex = { ...claude, vendor: "openai", cli: "codex" };
        yield* refused(args(codex, ["crash"]), /--codex-dir is needed/);
      }),
  );

  it.effect(
    "refuses what startRun would, and a state inside the repo, before making anything (review #1, #13)",
    () =>
      Effect.gen(function* () {
        yield* refused(
          ["--spec", specFile({ ...GOOD, instructions: {} })],
          /no instruction for executor 'fix'/,
        );
        const repo = join(dir, "repo");
        mkdirSync(repo);
        const spec = specFile(GOOD);
        const res = yield* invoke([
          "run",
          "--spec",
          spec,
          "--claude",
          "/opt/claude",
          "--state-dir",
          join(repo, ".fcktory"),
        ]);
        expect(res.ok).toBe(false);
        expect(String((res.error as { userMessage?: string }).userMessage)).toMatch(
          /inside the spec's repo/,
        );
        expect(existsSync(join(repo, ".fcktory"))).toBe(false);
        expect(existsSync(join(dir, "state"))).toBe(false);
      }),
  );

  it.effect(
    "refuses a base, claude option or spec file it could only fail on later (audit N1)",
    () =>
      Effect.gen(function* () {
        const withBase = { ...GOOD, repo: undefined };
        for (const baseTreeSha of ["not-a-valid-sha", "A".repeat(40), "a".repeat(39)]) {
          yield* refused(["--spec", specFile({ ...withBase, baseTreeSha })], /spec is invalid/);
        }
        for (const claude of [
          { maxTurns: -1 },
          { maxTurns: 0 },
          { maxTurns: 1.5 },
          { maxTurns: 101 },
          { tools: ["read"] },
          { tools: ["Read", "Read"] },
          { mounts: [{ host: "x", box: "relative" }] },
          { mounts: [{ host: "x", box: "/a/../b" }] },
        ]) {
          yield* refused(["--spec", specFile({ ...GOOD, claude })], /invalid|twice/);
        }
        const fifo = join(dir, "fifo.json");
        execFileSync("mkfifo", [fifo]);
        yield* refused(["--spec", fifo], /not a regular file/);
        const big = join(dir, "big.json");
        writeFileSync(big, " ".repeat(16 * 2 ** 20 + 1));
        yield* refused(["--spec", big], /more than/);
      }),
  );

  it.effect(
    "refuses a state reached through a symlink or another case inside the repo (review #16, #20)",
    () =>
      Effect.gen(function* () {
        const proj = join(dir, "proj");
        mkdirSync(proj);
        symlinkSync(proj, join(dir, "alias"));
        const spec = join(proj, "spec.json");
        writeFileSync(spec, JSON.stringify({ ...GOOD, repo: "." }));
        const run = (state: string) =>
          invoke([
            "run",
            "--spec",
            spec,
            "--claude",
            "/opt/claude",
            "--driver",
            "mac",
            "--state-dir",
            state,
          ]);
        const viaLink = yield* run(join(dir, "alias", ".fcktory"));
        expect(String((viaLink.error as { userMessage?: string }).userMessage)).toMatch(
          /inside the spec's repo/,
        );
        expect(existsSync(join(proj, ".fcktory"))).toBe(false);
        if (process.platform === "darwin") {
          const otherCase = yield* run(join(dir, "PROJ", ".fcktory"));
          expect(String((otherCase.error as { userMessage?: string }).userMessage)).toMatch(
            /inside the spec's repo/,
          );
        }
      }),
  );

  it.effect(
    "refuses, before making anything, a socket path too long in bytes, a resume with no database, and a database the boxes could read (review #17, #18, #22)",
    () =>
      Effect.gen(function* () {
        const spec = specFile(GOOD);
        const state = join(dir, "state");
        const why = (res: { error?: unknown }) =>
          String((res.error as { userMessage?: string }).userMessage);
        // 26 characters of three bytes each under the test's directory: within 103 in UTF-16,
        // past it in UTF-8.
        const short = realpathSync(mkdtempSync("/tmp/fu-"));
        const longBroker = join(short, "\u4f5c".repeat(26));
        const socket = yield* invoke([
          "run",
          "--spec",
          spec,
          "--claude",
          "/opt/claude",
          "--driver",
          "mac",
          "--state-dir",
          state,
          "--broker-dir",
          longBroker,
        ]);
        expect(why(socket)).toMatch(/too long for a Unix socket/);
        const resume = yield* invoke([
          "run",
          "--resume",
          "r1",
          "--claude",
          "/opt/claude",
          "--driver",
          "mac",
          "--state-dir",
          state,
        ]);
        expect(why(resume)).toMatch(/nothing to resume/);
        for (const db of [join(state, "factory.db"), join(state, "work", "factory.db")]) {
          const res = yield* invoke([
            "run",
            "--spec",
            spec,
            "--claude",
            "/opt/claude",
            "--driver",
            "mac",
            "--state-dir",
            state,
            "--db",
            db,
          ]);
          expect(why(res)).toMatch(/readable by the boxes/);
        }
        expect(existsSync(state)).toBe(false);
        expect(existsSync(longBroker)).toBe(false);
        rmSync(short, { recursive: true, force: true });
      }),
  );

  it.effect(
    "refuses a box path the driver would refuse, and a relative --claude (review #23)",
    () =>
      Effect.gen(function* () {
        for (const box of ["/docs/", "/", "/usr/foo", "/opt/fck/x", "relative"]) {
          yield* refused(
            ["--spec", specFile({ ...GOOD, claude: { mounts: [{ host: "x", box }] } })],
            /spec is invalid/,
          );
        }
        yield* refused(
          [
            "--spec",
            specFile({
              ...GOOD,
              claude: {
                mounts: [
                  { host: "x", box: "/a" },
                  { host: "y", box: "/a" },
                ],
              },
            }),
          ],
          /twice/,
        );
        yield* refused(
          [
            "--spec",
            specFile({ ...GOOD, toolchain: { commands: { node: "node" }, path: ["/bin"] } }),
          ],
          /spec is invalid/,
        );
        yield* refused(
          ["--spec", specFile(GOOD), "--claude", "./claude"],
          /--claude must be a clean absolute path/,
        );
      }),
  );

  it.effect(
    "round 3: refuses a database above the state, a long socket link, mounts the driver refuses, and keeps the driver's own node usable",
    () =>
      Effect.gen(function* () {
        const why = (res: { error?: unknown }) =>
          String((res.error as { userMessage?: string }).userMessage);
        const mac = ["--claude", "/opt/claude", "--driver", "mac"];
        const spec = specFile(GOOD);
        // #24, #30: a database whose directory would hold the state (made 2750 for the boxes).
        const r1 = join(dir, "r1");
        for (const db of [join(r1, "factory.db"), join(r1, "state", "homes", "factory.db")]) {
          const res = yield* invoke([
            "run",
            "--spec",
            spec,
            ...mac,
            "--state-dir",
            join(r1, "state"),
            "--db",
            db,
            "--home-dir",
            join(r1, "state", "homes"),
          ]);
          expect(why(res)).toMatch(/readable by the boxes/);
        }
        expect(existsSync(r1)).toBe(false);
        // #26, #34: a short directory behind a long link: the bound path is the link's.
        const short = realpathSync(mkdtempSync("/tmp/fl-"));
        const link = join(short, "l".repeat(90));
        symlinkSync(short, link);
        const res = yield* invoke([
          "run",
          "--spec",
          spec,
          ...mac,
          "--state-dir",
          join(dir, "s2"),
          "--broker-dir",
          link,
        ]);
        expect(why(res)).toMatch(/too long for a Unix socket/);
        rmSync(short, { recursive: true, force: true });
        // #27, #35: mounts as the driver checks them, the box defaulted to the host.
        for (const claude of [
          { mounts: [{ host: "/usr/share/zoneinfo" }] },
          { mounts: [{ host: "/" }] },
          { mounts: [{ host: "/a/b" }, { host: "/a" }] },
        ]) {
          yield* refused(
            ["--spec", specFile({ ...GOOD, claude })],
            /driver refuses|before the mount/,
          );
        }
        const toolchain = {
          commands: { node: "/opt/fck/node/bin/node" },
          path: ["/opt/fck/node/bin", "/usr/bin", "/bin"],
        };
        yield* refused(
          ["--spec", specFile({ ...GOOD, toolchain: { ...toolchain, mounts: ["/"] } })],
          /driver refuses/,
        );
        yield* refused(
          ["--spec", specFile({ ...GOOD, toolchain: { ...toolchain, path: [] } })],
          /spec is invalid/,
        );
        yield* refused(
          ["--spec", specFile({ ...GOOD, toolchain: { ...toolchain, path: ["/a:/b"] } })],
          /spec is invalid/,
        );
        const badModel = { ...GOOD.cast["@dev"], model: "bad model" };
        yield* refused(
          ["--spec", specFile({ ...GOOD, cast: { "@dev": badModel } })],
          /spec is invalid/,
        );
        const remapped = yield* invoke([
          "run",
          "--spec",
          specFile({ ...GOOD, claude: { mounts: [{ host: "/x", box: "/y" }] } }),
          ...mac,
          "--state-dir",
          join(dir, "s3"),
        ]);
        expect(why(remapped)).toMatch(/must be its host path/);
        // #25, #32: the driver's own node passes the spec (here it stops at the missing db).
        const resume = yield* invoke([
          "run",
          "--resume",
          "r1",
          "--spec",
          specFile({ ...GOOD, toolchain }),
          ...mac,
          "--state-dir",
          join(dir, "s4"),
        ]);
        expect(why(resume)).toMatch(/nothing to resume/);
      }),
  );

  it.effect("refuses to start beside a live run of another store (review #15)", () =>
    Effect.gen(function* () {
      const other = spawn("sleep", ["30"], { stdio: "ignore" });
      const stores = join(realpathSync(tmpdir()), "fck-stores");
      mkdirSync(stores, { recursive: true });
      const claim = join(stores, `${other.pid}.json`);
      writeFileSync(claim, JSON.stringify({ db: "/somewhere/else/factory.db" }));
      try {
        const res = yield* invoke([
          "run",
          "--spec",
          specFile(GOOD),
          "--claude",
          "/opt/claude",
          "--driver",
          "mac",
          "--state-dir",
          join(dir, "s5"),
        ]);
        expect(String((res.error as { userMessage?: string }).userMessage)).toMatch(
          /one store per machine/,
        );
        expect(existsSync(join(dir, "s5"))).toBe(false);
      } finally {
        other.kill("SIGKILL");
        rmSync(claim, { force: true });
      }
    }),
  );

  it.effect("refuses a reserve, lease, run id or listen address out of range", () =>
    Effect.gen(function* () {
      const spec = specFile(GOOD);
      yield* refused(["--spec", spec, "--reserve", "1.5"], /--reserve/);
      yield* refused(["--spec", spec, "--reserve", "-0.1"], /--reserve/);
      yield* refused(["--spec", spec, "--lease-ms", "0"], /--lease-ms/);
      yield* refused(["--spec", spec, "--run-id", "../x"], /--run-id/);
      yield* refused(["--resume", ".."], /run id/);
      for (const listen of [
        "nohost",
        "127.0.0.1:99999",
        ":80",
        "127.0.0.1:x",
        "[::1]",
        // Audit B2: the loopback only.
        "0.0.0.0:8080",
        "192.168.1.10:8080",
        "..:80",
        "example.com:80",
      ]) {
        process.env.FCK_OWNER_TOKEN = "t".repeat(32);
        yield* refused(["--spec", spec, "--listen", listen], /--listen/);
      }
    }),
  );

  it.effect("needs a long enough FCK_OWNER_TOKEN to listen, and never prints it", () =>
    Effect.gen(function* () {
      const spec = specFile(GOOD);
      yield* refused(["--spec", spec, "--listen", "127.0.0.1:0"], /FCK_OWNER_TOKEN/);
      // Audit B2: printable ASCII without spaces.
      for (const bad of [" ".repeat(20), `${"t".repeat(20)}\n`, `a b${"t".repeat(20)}`]) {
        process.env.FCK_OWNER_TOKEN = bad;
        yield* refused(["--spec", spec, "--listen", "127.0.0.1:0"], /FCK_OWNER_TOKEN/);
      }
      process.env.FCK_OWNER_TOKEN = "short-secret";
      const res = yield* refused(["--spec", spec, "--listen", "127.0.0.1:0"], /FCK_OWNER_TOKEN/);
      expect(res.out).not.toContain("short-secret");
      expect(JSON.stringify(res.error)).not.toContain("short-secret");
    }),
  );

  it.effect("refuses an unknown driver", () =>
    Effect.gen(function* () {
      const res = yield* invoke(["run", "--spec", specFile(GOOD), "--driver", "windows"]);
      expect(res.ok).toBe(false);
    }),
  );
});

it.effect("N3: rejects a non-ref run id for live Gate or ship before creating state", () =>
  Effect.gen(function* () {
    for (const def of [
      {
        kind: "gate",
        id: "g",
        label: "g",
        station: "control_tower",
        portJsonSchemas: { approve: AI.inputJsonSchema },
      },
      {
        kind: "ship",
        id: "s",
        label: "s",
        station: "shipping_dock",
        action: "create_pr",
        capabilities: ["github_ship"],
        requiredChecks: [],
        portJsonSchemas: {
          shipped: AI.inputJsonSchema,
          blocked: AI.inputJsonSchema,
          conflict: AI.inputJsonSchema,
        },
      },
    ]) {
      const file = specFile({ ...GOOD, flow: { _tag: "step", def } });
      yield* refused(
        ["--spec", file, "--driver", "mac", "--claude", "/opt/claude", "--run-id", "bad..ref"],
        /invalid run id for Git refs/,
      );
      expect(existsSync(join(dir, "state"))).toBe(false);
    }
  }),
);

it.effect("N4: rejects non-relative or empty protected paths while decoding the spec", () =>
  Effect.gen(function* () {
    for (const path of ["", "/etc", "t\\a", "..", "a/../b", "test/.."]) {
      const spec = specFile({ ...GOOD, policy: { ...GOOD.policy, protectedPaths: [path] } });
      yield* refused(["--spec", spec], /spec is invalid/);
    }
    // These would protect nothing.
    for (const path of ["!docs", " docs", "docs ", "docs\n"]) {
      const spec = specFile({ ...GOOD, policy: { ...GOOD.policy, protectedPaths: [path] } });
      yield* refused(["--spec", spec], /no "!" at its start and no white space at either end/);
    }
  }),
);

it.effect(
  "S1: validates --reserve, --lease-ms, and --run-id before --listen or reading --spec",
  () =>
    Effect.gen(function* () {
      const missing = join(dir, "missing.json");
      yield* refused(["--spec", missing, "--reserve", "1.5"], /--reserve/);
      yield* refused(["--spec", missing, "--lease-ms", "0"], /--lease-ms/);
      yield* refused(["--spec", missing, "--run-id", "../bad"], /--run-id/);
      yield* refused(["--spec", missing, "--listen", "bad", "--run-id", "../bad"], /--run-id/);
    }),
);
