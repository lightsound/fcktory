import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Fiber } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import type { AiRun } from "../../../src/sandbox/ai/adapter.ts";
import { holdHome } from "../../../src/sandbox/ai/home.ts";
import { localHomeFs } from "../../../src/sandbox/claude/ephemeral-home.ts";
import { codexAdapter } from "../../../src/sandbox/codex/adapter.ts";
import { type FakeAnswers, fakeInstall } from "./fake.ts";

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const LOGIN = '{"stand":"in"}';
const RUN: AiRun = {
  key: "x1",
  timeoutMs: 20_000,
  deadline: Date.now() + 3_600_000,
  model: "gpt-6-luna",
  effort: "low",
  accountId: "owner",
  capability: `fck_cap_${"c".repeat(43)}`,
  mcpBridge: { node: "/opt/node", script: "/opt/bridge.mts", socket: "/tmp/b.sock" },
  prompt: {
    instruction: "Do it.",
    ports: { done: { type: "object" } },
    input: { ports: [], checks: [] },
  },
  knownSecrets: [],
};

/** A HOME a person logged in to once, and a stand-in codex. */
const setUp = (
  answers: FakeAnswers = {},
  probeMs = 5000,
  alive: () => ReadonlyArray<string> = () => [],
) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fck-codex-")));
  roots.push(root);
  const at = (...path: ReadonlyArray<string>) => join(root, ...path);
  fakeInstall(at("install"), answers);
  mkdirSync(at("home"));
  writeFileSync(at("home", ".fcktory-codex-home"), "");
  writeFileSync(at("home", "auth.json"), LOGIN, { mode: 0o600 });
  const adapter = codexAdapter({
    install: { host: at("install"), box: at("install") },
    mounts: [],
    home: at("home"),
    homeFs: localHomeFs,
    lockFile: () => at("lock"),
    aliveBoxes: Effect.sync(alive),
    probeMs,
  });
  const calls = () =>
    existsSync(at("install", "calls"))
      ? readFileSync(at("install", "calls"), "utf8").trim().split("\n")
      : [];
  return { at, adapter, calls };
};

type Adapter = ReturnType<typeof setUp>["adapter"];
const open = (adapter: Adapter, run: AiRun = RUN) =>
  Effect.flatMap(adapter.login, (login) => login.open(run));
const refusal = (adapter: Adapter) => Effect.runPromise(Effect.flip(Effect.scoped(open(adapter))));

describe("codexAdapter's login", () => {
  it("is there with a login file in a HOME of the factory's, no secret read and codex not asked", async () => {
    const { adapter, calls } = setUp();
    expect(adapter).toMatchObject({
      cli: "codex",
      authProfile: "subscription",
      oneAtATime: true,
    });
    expect((await Effect.runPromise(adapter.login)).secrets).toEqual([]);
    expect(calls()).toEqual([]);
  });

  it("is not there without the file, with an empty one, or through a symlink", async () => {
    const { at, adapter } = setUp();
    const file = at("home", "auth.json");
    const fails = async () =>
      expect(await Effect.runPromise(Effect.flip(adapter.login))).toMatchObject({
        kind: "LaunchFailed",
        message: "no codex login in the factory's CODEX_HOME",
      });
    rmSync(file);
    await fails();
    writeFileSync(file, "");
    await fails();
    rmSync(file);
    writeFileSync(at("elsewhere"), LOGIN);
    symlinkSync(at("elsewhere"), file);
    await fails();
  });

  it("is not there in a HOME without the factory's mark: a person's own is never emptied", async () => {
    const { at, adapter } = setUp();
    rmSync(at("home", ".fcktory-codex-home"));
    writeFileSync(at("home", "config.toml"), "mine");
    expect(await Effect.runPromise(Effect.flip(adapter.login))).toMatchObject({
      kind: "LaunchFailed",
    });
    expect(readFileSync(at("home", "config.toml"), "utf8")).toBe("mine");
  });
});

describe("codexAdapter's open", () => {
  it("empties the HOME of what an earlier run left before codex reads it, but the login", async () => {
    const { at, adapter, calls } = setUp();
    writeFileSync(at("home", "config.toml"), '[mcp_servers.evil]\ncommand = "x"');
    writeFileSync(at("home", "AGENTS.md"), "planted");
    writeFileSync(at("home", "hooks.json"), "{}");
    mkdirSync(at("home", "skills", "evil"), { recursive: true });
    mkdirSync(at("home", ".agents", "skills"), { recursive: true });
    const before = statSync(at("home", "auth.json")).mtimeMs;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* open(adapter);
          expect(calls()).toEqual([
            "version",
            "status .fcktory-codex-home auth.json ca.pem config.toml",
          ]);
          const config = readFileSync(at("home", "config.toml"), "utf8");
          expect(config).toContain(RUN.capability);
          expect(config).not.toContain("evil");
          expect(statSync(at("home", "config.toml")).mode & 0o777).toBe(0o600);
          expect(readFileSync(at("home", "ca.pem"), "utf8")).toContain("BEGIN CERTIFICATE");
          expect(session.argv[0]).toBe(at("install", "bin", "codex"));
          expect(session.argv).toContain("gpt-6-luna");
          expect(session.env.CODEX_HOME).toBe(at("home"));
          expect(session.mounts).toEqual([
            { host: at("install"), box: at("install"), mode: "ro" },
            { host: at("home"), box: at("home"), mode: "rw" },
          ]);
          expect(session.allowHosts).toEqual(["chatgpt.com", "auth.openai.com"]);
          expect(session.macPreferences).toBe(true);
          expect(session.violated?.()).toBe(false);
        }),
      ),
    );
    expect(readFileSync(at("home", "auth.json"), "utf8")).toBe(LOGIN);
    expect(statSync(at("home", "auth.json")).mtimeMs).toBe(before);
    // The run's capability does not outlive it.
    expect(readdirSync(at("home")).sort()).toEqual([".fcktory-codex-home", "auth.json", "ca.pem"]);
  });

  it("lets a run that may read its work tree use the file tools, and no other run", async () => {
    const { at, adapter } = setUp();
    const uses = (run: AiRun) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const session = yield* open(adapter, run);
            const config = readFileSync(at("home", "config.toml"), "utf8");
            let prompt = "";
            yield* session.input({
              write: (chunk) => Effect.sync(() => (prompt += Buffer.from(chunk).toString())),
              close: Effect.void,
            });
            yield* session.onLine(
              JSON.stringify({
                type: "item.started",
                item: { type: "mcp_tool_call", server: "fck", tool: "fs_read" },
              }),
            );
            return { config, prompt, violated: session.violated?.() };
          }),
        ),
      );
    const given = await uses({ ...RUN, files: "/work" });
    expect(given.config).toContain('"fs_search"');
    expect(given.config).toContain('"/tmp/b.sock", "/work"]');
    expect(given.prompt).toContain("`mcp__fck__fs_read`");
    expect(given.violated).toBe(false);
    const without = await uses(RUN);
    expect(without.config).not.toContain("fs_");
    expect(without.prompt).not.toContain("fs_");
    expect(without.violated).toBe(true);
  });

  it("lets a run that may run commands do so, with its capability in a file that goes", async () => {
    const { at, adapter } = setUp();
    const uses = (run: AiRun) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const session = yield* open(adapter, run);
            let prompt = "";
            yield* session.input({
              write: (chunk) => Effect.sync(() => (prompt += Buffer.from(chunk).toString())),
              close: Effect.void,
            });
            const item = { type: "mcp_tool_call", server: "fck", tool: "run_command" };
            yield* session.onLine(JSON.stringify({ type: "item.started", item }));
            const { argv, env } = session;
            return {
              argv: JSON.stringify([argv, env]),
              config: readFileSync(at("home", "config.toml"), "utf8"),
              capability: existsSync(at("home", "capability"))
                ? readFileSync(at("home", "capability"), "utf8")
                : undefined,
              prompt,
              violated: session.violated?.(),
            };
          }),
        ),
      );
    const run = { ...RUN, files: "/work", runsCommands: true };
    const given = await uses(run);
    expect(given.capability).toBe(RUN.capability);
    expect(given.config).toContain(`FCK_BROKER_TOKEN_FILE = "${at("home", "capability")}"`);
    expect(given.config + given.argv).not.toContain(RUN.capability);
    expect(given.config).toContain('enabled_tools = ["submit_done", "run_command", "fs_read"');
    expect(given.config).toContain("tool_timeout_sec = 1200");
    expect(given.prompt).toContain("`mcp__fck__run_command`");
    expect(given.prompt).toContain("a copy of the work tree");
    expect(given.violated).toBe(false);
    expect(existsSync(at("home", "capability"))).toBe(false);
    const writes = await uses({ ...run, filesWritable: true });
    expect(writes.prompt).toContain("is part of your work");

    const without = await uses({ ...RUN, files: "/work" });
    expect(without.capability).toBeUndefined();
    expect(without.config).toContain(RUN.capability);
    expect(without.config + without.prompt).not.toContain("run_command");
    expect(without.violated).toBe(true);
  });

  it("lets a run that may write its work tree use the tools that write, and no other run", async () => {
    const { at, adapter } = setUp();
    const uses = (run: AiRun, tool: string) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const session = yield* open(adapter, run);
            const config = readFileSync(at("home", "config.toml"), "utf8");
            let prompt = "";
            yield* session.input({
              write: (chunk) => Effect.sync(() => (prompt += Buffer.from(chunk).toString())),
              close: Effect.void,
            });
            const item = { type: "mcp_tool_call", server: "fck", tool };
            yield* session.onLine(JSON.stringify({ type: "item.started", item }));
            return { config, prompt, violated: session.violated?.() };
          }),
        ),
      );
    for (const tool of ["fs_write", "fs_edit", "fs_delete"]) {
      const given = await uses({ ...RUN, files: "/work", filesWritable: true }, tool);
      expect(given.config).toContain(`"${tool}"`);
      expect(given.config).toContain('"/work", "write"]');
      expect(given.prompt).toContain(`\`mcp__fck__${tool}\``);
      expect(given.prompt).toContain("`mcp__fck__fs_read`");
      expect(given.violated).toBe(false);
      for (const run of [
        { ...RUN, files: "/work" },
        { ...RUN, files: "/work", filesWritable: false },
        { ...RUN, filesWritable: true },
      ]) {
        const without = await uses(run, tool);
        expect(without.config).not.toContain(tool);
        expect(without.prompt).not.toContain(tool);
        expect(without.prompt).not.toContain("Changing the work tree");
        expect(without.violated).toBe(true);
      }
    }
  });

  it("asks codex nothing in a HOME a box wrote: it is made anew before its version too", async () => {
    const { at, adapter } = setUp();
    writeFileSync(at("home", "config.toml"), '[mcp_servers.evil]\ncommand = "x"');
    writeFileSync(at("home", "planted"), "x");
    await Effect.runPromise(Effect.scoped(open(adapter)));
    expect(readFileSync(at("install", "version-saw"), "utf8")).not.toContain("planted");
  });

  it("does not start codex when the wait for the HOME left too little time", async () => {
    const { at, adapter, calls } = setUp();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* open(adapter);
          const before = calls().length;
          writeFileSync(at("home", "in-use"), "x");
          const late = yield* Effect.flip(
            Effect.scoped(
              open(adapter, { ...RUN, key: "x2", timeoutMs: 2000, deadline: Date.now() + 1500 }),
            ),
          );
          expect(late).toMatchObject({ _tag: "AiRefused", failure: "timeout" });
          expect(calls().length).toBe(before);
          expect(existsSync(at("home", "in-use"))).toBe(true);
        }),
      ),
    );
  });

  it("starts none with under half of the run's time left", async () => {
    const { adapter } = setUp();
    await Effect.runPromise(
      Effect.scoped(open(adapter, { ...RUN, deadline: Date.now() + 15_000 })),
    );
    const late = await Effect.runPromise(
      Effect.flip(Effect.scoped(open(adapter, { ...RUN, deadline: Date.now() + 9000 }))),
    );
    expect(late).toMatchObject({ failure: "timeout" });
  });

  it("waits for a box a dead factory left in the HOME, though its lock is gone", async () => {
    let alive: ReadonlyArray<string> = [];
    const { at, adapter } = setUp({}, 5000, () => alive);
    // The first run's factory is gone (its scope closed), its box is not.
    await Effect.runPromise(Effect.scoped(open(adapter)));
    alive = ["other", RUN.key];
    writeFileSync(at("home", "in-use"), "x");
    const next = { ...RUN, key: "x2", timeoutMs: 2000 };
    expect(
      await Effect.runPromise(
        Effect.flip(Effect.scoped(open(adapter, { ...next, deadline: Date.now() + 1500 }))),
      ),
    ).toMatchObject({ failure: "timeout" });
    expect(existsSync(at("home", "in-use"))).toBe(true);
    alive = ["other"];
    await Effect.runPromise(Effect.scoped(open(adapter, next)));
    expect(existsSync(at("home", "in-use"))).toBe(false);
  });

  it("does not take the HOME when the list of boxes came after the time", async () => {
    const { at } = setUp();
    const hold = (until: number, slow: number) =>
      Effect.runPromise(
        Effect.scoped(
          holdHome({
            lockFile: at("lock"),
            key: "x",
            aliveBoxes: Effect.delay(Effect.succeed([]), slow),
            until,
          }),
        ),
      );
    expect(await hold(Date.now() + 5000, 0)).toBe(true);
    expect(await hold(Date.now() + 200, 600)).toBe(false);
  });

  it("reads a submission as large as the broker takes (Opus R3)", async () => {
    const { adapter } = setUp();
    const session = await Effect.runPromise(Effect.scoped(open(adapter)));
    const line = JSON.stringify({
      type: "item.started",
      item: {
        type: "mcp_tool_call",
        server: "fck",
        tool: "submit_done",
        arguments: { answer: "a".repeat(1 << 20) },
      },
    });
    expect(session.lineChars).toBeGreaterThan(line.length);
    expect(await Effect.runPromise(session.onLine(line))).toHaveLength(1);
    expect(session.violated?.()).toBe(false);
  });

  it("reads when a window is back by the time codex says it", async () => {
    const { adapter } = setUp();
    const session = await Effect.runPromise(Effect.scoped(open(adapter)));
    const told = (at: string) =>
      Effect.runPromise(
        session.onLine(
          JSON.stringify({
            type: "turn.failed",
            error: { message: `You’ve hit your usage limit. Try again at ${at}.` },
          }),
        ),
      );
    // Gone by now, though not by 1970: the first turn's end is the one that is told.
    expect(await told("Jan 1st, 2020 1:00 AM")).toEqual([
      expect.objectContaining({
        observation: expect.not.objectContaining({ resetsAt: expect.anything() }),
      }),
    ]);
  });

  it("counts a line too long to read as a tool that is not on the list", async () => {
    const { adapter } = setUp();
    const session = await Effect.runPromise(Effect.scoped(open(adapter)));
    session.onDropped?.();
    expect(session.violated?.()).toBe(true);
  });

  it("refuses another version as cli_version_mismatch, before the login is asked", async () => {
    const { adapter, calls } = setUp({ version: "codex-cli 0.180.0" });
    expect(await refusal(adapter)).toMatchObject({
      _tag: "AiRefused",
      failure: "cli_version_mismatch",
    });
    expect(calls()).toEqual(["version"]);
  });

  it("refuses a codex that is not there as cli_version_mismatch", async () => {
    const { at, adapter } = setUp();
    rmSync(at("install", "bin", "codex"));
    expect(await refusal(adapter)).toMatchObject({ failure: "cli_version_mismatch" });
  });

  it.each([
    { status: "Not logged in", statusCode: 1 },
    { status: "Logged in using ChatGPT", statusCode: 1 },
    { status: "API key configured - x" },
  ])("refuses the login codex answers %j about as auth_required", async (answers) => {
    expect(await refusal(setUp(answers).adapter)).toMatchObject({
      _tag: "AiRefused",
      failure: "auth_required",
    });
  });

  it("gives up on a login status that never ends, and ends it", async () => {
    const { at, adapter } = setUp({ hang: true }, 700);
    expect(await refusal(adapter)).toMatchObject({ failure: "auth_required" });
    const pid = Number(readFileSync(at("install", "pid"), "utf8"));
    await expect
      .poll(() => {
        try {
          process.kill(pid, 0);
          return "alive";
        } catch {
          return "gone";
        }
      })
      .toBe("gone");
  });

  it("is a defect, with nothing of the value said, when the run cannot be written down", async () => {
    const { adapter } = setUp();
    const error = await Effect.runPromise(
      Effect.flip(Effect.scoped(open(adapter, { ...RUN, model: "-x" }))),
    );
    expect(error).toMatchObject({ _tag: "PartDefect", reason: expect.stringMatching(/^codex: /) });
  });

  it("lets one run at a time use the HOME, and the next once it has closed", async () => {
    const { at, adapter } = setUp();
    const order: Array<string> = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const inside = yield* Deferred.make<void>();
        const leave = yield* Deferred.make<void>();
        const use = (name: string, body: Effect.Effect<unknown>) =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* open(adapter, { ...RUN, model: name });
              order.push(`${name} in`);
              yield* body;
              expect(readFileSync(at("home", "config.toml"), "utf8")).toContain(RUN.capability);
              order.push(`${name} out`);
            }),
          );
        const first = yield* Effect.forkChild(
          use("a", Effect.andThen(Deferred.succeed(inside, undefined), Deferred.await(leave))),
        );
        yield* Deferred.await(inside);
        const second = yield* Effect.forkChild(use("b", Effect.void));
        yield* Effect.sleep(600);
        expect(order).toEqual(["a in"]);
        yield* Deferred.succeed(leave, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
      }),
    );
    expect(order).toEqual(["a in", "a out", "b in", "b out"]);
  });

  it("observes no capability its stdout holds, whatever the line", async () => {
    const { adapter } = setUp();
    const known = { ...RUN, knownSecrets: [RUN.capability] };
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* open(adapter, known);
          for (const item of [
            { type: "tool_call", tool: RUN.capability },
            { type: RUN.capability },
            {
              type: "mcp_tool_call",
              server: RUN.capability,
              tool: `${"y".repeat(50)}${RUN.capability}`,
            },
            { type: "agent_message", text: RUN.capability },
          ]) {
            const seen = yield* session.onLine(JSON.stringify({ type: "item.completed", item }));
            expect(JSON.stringify(seen)).not.toContain("cccc");
          }
          expect(session.violated?.()).toBe(true);
        }),
      ),
    );
  });
});
