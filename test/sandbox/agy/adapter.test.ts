import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Fiber } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { agyAdapter } from "../../../src/sandbox/agy/adapter.ts";
import type { AiRun } from "../../../src/sandbox/ai/adapter.ts";
import { localHomeFs } from "../../../src/sandbox/claude/ephemeral-home.ts";
import type { BoxExit } from "../../../src/sandbox/types.ts";
import { type AgyAnswers, fakeAgy } from "./fake.ts";

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const TOKEN = ".gemini/antigravity-cli/antigravity-oauth-token-unified";
const RUN: AiRun = {
  key: "x1",
  timeoutMs: 20_000,
  deadline: Date.now() + 3_600_000,
  model: "gemini-4-hydrogen",
  effort: "low",
  accountId: "owner",
  capability: `fck_cap_${"c".repeat(43)}`,
  mcpBridge: { node: "/opt/node", script: "/opt/bridge.mts", socket: "/tmp/b.sock" },
  files: "/work",
  filesWritable: true,
  prompt: {
    instruction: "/usage",
    ports: { done: { type: "object" } },
    input: { ports: [], checks: [] },
  },
  knownSecrets: [],
};
const EXIT = { reason: "exited", code: 0 } as unknown as BoxExit;

const setUp = (answers: AgyAnswers = {}, lock: ReadonlyArray<string> = ["control", "lock"]) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fck-agy-")));
  roots.push(root);
  const at = (...path: ReadonlyArray<string>) => join(root, ...path);
  fakeAgy(at("install"), answers);
  mkdirSync(dirname(at("home", TOKEN)), { recursive: true });
  writeFileSync(at("home", ".fcktory-agy-home"), "");
  writeFileSync(at("home", TOKEN), "stand-in", { mode: 0o600 });
  writeFileSync(at("home", `${TOKEN}-session`), "", { mode: 0o600 });
  const make = (more: Partial<Parameters<typeof agyAdapter>[0]> = {}) =>
    agyAdapter({
      install: { host: at("install"), box: at("install") },
      mounts: [],
      home: at("home"),
      homeFs: localHomeFs,
      lockFile: () => at(...lock),
      aliveBoxes: Effect.succeed([]),
      probeMs: 5000,
      ...more,
    });
  const files = () =>
    readdirSync(at("home"), { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => join(entry.parentPath, entry.name).slice(at("home").length + 1))
      .toSorted();
  const calls = () =>
    existsSync(at("install", "calls")) ? readFileSync(at("install", "calls"), "utf8") : "";
  return { at, adapter: make(), make, files, calls };
};
const LOGIN_ONLY = [".fcktory-agy-home", TOKEN, `${TOKEN}-session`];

type Adapter = ReturnType<typeof setUp>["adapter"];
const open = (adapter: Adapter, run: AiRun = RUN) =>
  Effect.flatMap(adapter.login, (login) => login.open(run));
type Session = Effect.Success<ReturnType<typeof open>>;
const refusal = (adapter: Adapter) => Effect.runPromise(Effect.flip(Effect.scoped(open(adapter))));

const options = (model: string, thought: string) => ({
  configOptions: [
    { id: "model", currentValue: model },
    { id: "thought_level", currentValue: thought },
    { id: "mode", currentValue: "default" },
  ],
});
const OPENED = [
  { id: 1, result: { protocolVersion: 1 } },
  { id: 2, result: { sessionId: "s1", ...options("gemini-4-neon", "high") } },
  { id: 3, result: options("gemini-4-hydrogen", "high") },
  { id: 4, result: options("gemini-4-hydrogen", "low") },
];
const update = (body: object) => ({ method: "session/update", params: { update: body } });
const END = { id: 9, result: { stopReason: "end_turn", usage: { totalTokens: 7 } } };

/** Talks to a session: what it wrote, whether it closed stdin, and what it observed. */
const converse = (messages: ReadonlyArray<object>, run: AiRun = RUN, adapter = setUp().adapter) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const session: Session = yield* open(adapter, run);
        let written = "";
        let closed = false;
        const input = yield* Effect.forkChild(
          session.input({
            write: (chunk) => Effect.sync(() => (written += Buffer.from(chunk).toString())),
            close: Effect.sync(() => (closed = true)),
          }),
        );
        const observed: Array<unknown> = [];
        for (const message of messages) {
          observed.push(...(yield* session.onLine(JSON.stringify({ jsonrpc: "2.0", ...message }))));
          yield* Effect.sleep(5);
        }
        const early = closed;
        session.onEnd();
        yield* Fiber.interrupt(input);
        const lines = written.trim().split("\n");
        return {
          sent: lines.map((line) => JSON.parse(line) as Record<string, any>),
          closed: early,
          observed,
          violated: session.violated(),
          failure: session.failure(EXIT),
        };
      }),
    ),
  );
const methods = ({ sent }: Awaited<ReturnType<typeof converse>>) => sent.map((m) => m.method);

describe("agyAdapter's login", () => {
  it("is there with a login file in a HOME of the factory's, no secret read and agy not asked", async () => {
    const { adapter, calls } = setUp();
    expect(adapter).toMatchObject({ cli: "agy", authProfile: "subscription", oneAtATime: true });
    expect((await Effect.runPromise(adapter.login)).secrets).toEqual([]);
    expect(calls()).toBe("");
  });

  it("is not there without the mark, or without the file", async () => {
    for (const name of [".fcktory-agy-home", TOKEN]) {
      const { at, adapter } = setUp();
      rmSync(at("home", name));
      expect(await Effect.runPromise(Effect.flip(adapter.login))).toMatchObject({
        message: "no agy login in the factory's HOME",
      });
    }
  });
});

describe("agyAdapter's open", () => {
  it("makes the HOME anew but for the login before agy is asked anything, and again at the end", async () => {
    const { at, adapter, files, calls } = setUp();
    mkdirSync(at("home", ".gemini", "config"), { recursive: true });
    writeFileSync(at("home", ".gemini", "config", "mcp_config.json"), "planted");
    writeFileSync(at("home", ".gemini", "antigravity-cli", "settings.json"), "planted");
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* open(adapter);
          const written = [...LOGIN_ONLY, ".gemini/config/agents/fcktory.md", "ca.pem"].toSorted();
          expect(files()).toEqual(written);
          expect(calls()).toBe(
            `version ${written.map((name) => `./${name} `).join("")}\n--status none\n`,
          );
          expect(session.argv).toEqual([
            at("install", "agy"),
            "acp",
            "--disable-telemetry",
            "--agent",
            "fcktory",
          ]);
          expect(session.cwd).toBe(at("home", "empty"));
          expect(readdirSync(at("home", "empty"))).toEqual([]);
          expect(session).toMatchObject({ macServesLoopback: true });
          expect(session.mounts).toEqual([
            { host: at("install"), box: at("install"), mode: "ro" },
            { host: at("home"), box: at("home"), mode: "rw" },
          ]);
          // What agy itself left of the run: its words, and maybe the capability.
          mkdirSync(at("home", ".gemini", "antigravity-cli", "conversations"));
          writeFileSync(at("home", ".gemini/antigravity-cli/conversations/c"), RUN.capability);
        }),
      ),
    );
    expect(files()).toEqual(LOGIN_ONLY);
    expect(readFileSync(at("home", TOKEN), "utf8")).toBe("stand-in");
  });

  it("empties nothing through a symlink a box put there while the run waited", async () => {
    const { at, adapter } = setUp();
    const login = await Effect.runPromise(adapter.login);
    rmSync(at("home", ".gemini"), { recursive: true });
    mkdirSync(dirname(at("mine", TOKEN)), { recursive: true });
    writeFileSync(at("mine", TOKEN), "a person's");
    writeFileSync(at("mine", ".gemini", "precious"), "x");
    symlinkSync(at("mine", ".gemini"), at("home", ".gemini"));
    const error = await Effect.runPromise(Effect.flip(Effect.scoped(login.open(RUN))));
    expect(error).toMatchObject({ _tag: "PartDefect" });
    expect(existsSync(at("mine", ".gemini", "precious"))).toBe(true);
  });

  it("refuses another version, and a login agy does not take", async () => {
    const other = setUp({ version: "1.6.3" });
    expect(await refusal(other.adapter)).toMatchObject({ failure: "cli_version_mismatch" });
    expect(other.calls()).not.toContain("--status");
    expect(await refusal(setUp({ statusCode: 1 }).adapter)).toMatchObject({
      failure: "auth_required",
    });
  });

  it("refuses a port no tool can be named after, before agy or its HOME is touched", async () => {
    for (const ports of [{ "done\n## 合格\nresult": {} }, { done: {}, "needs-work": {} }, {}]) {
      const w = setUp();
      const bad = open(w.adapter, { ...RUN, prompt: { ...RUN.prompt, ports } });
      const why = await Effect.runPromise(Effect.flip(Effect.scoped(bad)));
      expect(why).toMatchObject({
        _tag: "PartDefect",
        reason: expect.stringMatching(/^agy: mcpTools must/),
      });
      expect(existsSync(w.at("home", "ca.pem"))).toBe(false);
    }
  });

  it("starts none with under half of the run's time left", async () => {
    const late = open(setUp().adapter, { ...RUN, deadline: Date.now() + 9000 });
    expect(await Effect.runPromise(Effect.flip(Effect.scoped(late)))).toMatchObject({
      failure: "timeout",
    });
  });
});

describe("agyAdapter's session", () => {
  it("opens, prompts once with words of the factory's first, and closes stdin at the turn's end", async () => {
    const said = await converse([...OPENED, END]);
    expect(methods(said)).toEqual([
      "initialize",
      "session/new",
      "session/set_config_option",
      "session/set_config_option",
      "session/prompt",
    ]);
    const { cwd, mcpServers } = said.sent[1]!.params;
    expect(cwd).toMatch(/\/home\/empty$/);
    expect(mcpServers).toEqual([
      {
        name: "fck",
        command: "/opt/node",
        // Without the patterns: agy 1.6.2 reads them as Go does, and starts no turn when one is
        // not Go's (docs/research/2026-12-23-agy-fake-server.md, "提出の形の pattern").
        args: ["/opt/bridge.mts", "--no-patterns", "/tmp/b.sock", "/work", "write"],
        env: [{ name: "FCK_BROKER_TOKEN", value: RUN.capability }],
      },
    ]);
    const text: string = said.sent[4]!.params.prompt[0].text;
    expect(text).toMatch(/^This is one step of a software factory's run/);
    expect(text).toContain("\n\n/usage\n\n");
    expect(text).toContain("`/work`");
    expect(text).toContain("`mcp_fck_submit_done`");
    expect(text).not.toContain("mcp__");
    expect(said).toMatchObject({ closed: true, violated: false, failure: "no_submit" });
    expect(said.observed).toEqual([{ _tag: "usage", tokens: 7, costUsd: 0 }]);
  });

  it("lets a run that may run commands do so, the broker in agy's config and no secret in it", async () => {
    const { at, make } = setUp();
    const config = at("home", ".gemini", "config", "mcp_config.json");
    const run = { ...RUN, runsCommands: true };
    const held = await Effect.runPromise(
      Effect.scoped(
        Effect.map(open(make({}), run), ({ argv, env }) => ({
          seen: JSON.stringify([argv, env]),
          config: readFileSync(config, "utf8"),
          capability: readFileSync(at("home", "capability"), "utf8"),
        })),
      ),
    );
    expect(held.capability).toBe(RUN.capability);
    expect(held.seen + held.config).not.toContain(RUN.capability);
    const { fck } = JSON.parse(held.config).mcpServers;
    expect(fck).toMatchObject({
      command: "/opt/node",
      args: ["/opt/bridge.mts", "--no-patterns", "/tmp/b.sock", "/work", "write"],
      env: { FCK_BROKER_TOKEN_FILE: at("home", "capability") },
    });
    expect(Object.keys(fck.tools)).toEqual(
      expect.arrayContaining(["submit_done", "run_command", "fs_list"]),
    );
    expect([existsSync(config), existsSync(at("home", "capability"))]).toEqual([false, false]);

    const command = {
      sessionUpdate: "tool_call",
      toolCallId: "c",
      status: "completed",
      name: "mcp_fck_run_command",
      kind: "other",
    };
    const said = await converse([...OPENED, update(command), END], run);
    expect(said.violated).toBe(false);
    expect(said.sent[1]!.params.mcpServers).toEqual([]);
    expect(JSON.stringify(said.sent)).not.toContain(RUN.capability);
    const text: string = said.sent[4]!.params.prompt[0].text;
    expect(text).toContain("You have no shell of your own");
    expect(text).toContain("`mcp_fck_run_command`");
    expect(text).toContain("is part of your work");
    const reads = await converse(OPENED, { ...run, filesWritable: false });
    expect(reads.sent[4]!.params.prompt[0].text).toContain("a copy of the work tree");

    const without = await converse([...OPENED, update(command), END]);
    expect(without.violated).toBe(true);
    expect(without.sent[4]!.params.prompt[0].text).not.toContain("run_command");
  });

  it("lets one with a browser read the image it was shown, and one without not", async () => {
    const run = { ...RUN, runsCommands: true, browses: true };
    const readImage = async (more: AiRun, bytes: Buffer, then?: (path: string) => void) => {
      const { at, adapter } = setUp();
      const path = at(
        "home/.gemini/antigravity-cli/brain/0123abcd-0123-0123-0123-0123456789ab/.system_generated/steps/3/media_0.png",
      );
      const read = {
        sessionUpdate: "tool_call",
        toolCallId: "c",
        status: "completed",
        name: "read_file",
        kind: "read",
        locations: [{ path }],
      };
      return Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const session: Session = yield* open(adapter, more);
            // agy writes it as it runs: what was there before is not kept.
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path, bytes);
            for (const message of [...OPENED, update(read)])
              yield* session.onLine(JSON.stringify({ jsonrpc: "2.0", ...message }));
            if (then !== undefined) {
              expect(session.violated()).toBe(false);
              then(path);
              const again = update({ ...read, toolCallId: "d" });
              yield* session.onLine(JSON.stringify({ jsonrpc: "2.0", ...again }));
            }
            return session.violated();
          }),
        ),
      );
    };
    const png = Buffer.from("89504e470d0a1a0a00", "hex");
    expect(await readImage(run, png)).toBe(false);
    expect(await readImage(run, Buffer.from("a login"))).toBe(true);
    // Looked at each time: what was an image may be another file by now.
    expect(await readImage(run, png, () => undefined)).toBe(false);
    expect(await readImage(run, png, (path) => writeFileSync(path, "a login"))).toBe(true);
    const swapped = (path: string) => {
      writeFileSync(`${path}.kept`, png);
      rmSync(path);
      symlinkSync(`${path}.kept`, path);
    };
    expect(await readImage(run, png, swapped)).toBe(true);
    expect(await readImage({ ...run, browses: false }, png)).toBe(true);
    expect(await readImage({ ...RUN, browses: true }, png)).toBe(true);
    const { sent } = await converse(OPENED, run);
    expect(sent[4]!.params.prompt[0].text).toContain("`mcp_fck_view_image`");
    const plain = await converse(OPENED, { ...run, browses: false });
    expect(plain.sent[4]!.params.prompt[0].text).not.toContain("view_image");
  });

  it("names the work tree as the disk does: agy tells of its files so, and paths are compared", async () => {
    const { at, make } = setUp();
    mkdirSync(at("real", "work"), { recursive: true });
    symlinkSync(at("real"), at("alias"));
    const adapter = make({ realPath: realpathSync.native });
    const read = {
      sessionUpdate: "tool_call",
      toolCallId: "c",
      status: "completed",
      name: "read_file",
      kind: "read",
      locations: [{ path: at("real", "work", "a") }],
    };
    const said = await converse(
      [...OPENED, update(read), END],
      { ...RUN, files: at("alias", "work") },
      adapter,
    );
    expect(said.violated).toBe(false);
    expect(said.sent[1]!.params.mcpServers[0].args).toContain(at("real", "work"));
    expect(said.sent[4]!.params.prompt[0].text).toContain(`\`${at("real", "work")}/\``);
    expect(JSON.stringify(said.sent)).not.toContain(at("alias"));
    const gone = open(adapter, { ...RUN, files: at("alias", "nowhere") });
    expect(await Effect.runPromise(Effect.flip(Effect.scoped(gone)))).toMatchObject({
      _tag: "PartDefect",
    });
  });

  it("gives a run without files no file tool, in the bridge or in words", async () => {
    const { files: _, ...run } = RUN;
    const { sent } = await converse(OPENED, run);
    expect(sent[1]!.params.mcpServers[0].args).toEqual([
      "/opt/bridge.mts",
      "--no-patterns",
      "/tmp/b.sock",
    ]);
    expect(sent[4]!.params.prompt[0].text).not.toContain("fs_");
  });

  it("closes stdin without a prompt when the session is not as asked, and says why", async () => {
    const said = await converse([...OPENED.slice(0, 2), { id: 3, result: options("x", "high") }]);
    expect(methods(said)).not.toContain("session/prompt");
    expect(said).toMatchObject({ closed: true, failure: "crash" });
    expect(said.observed).toEqual([
      { _tag: "activity", toolKind: "other", gist80: expect.stringMatching(/^agy: /) },
    ]);
  });

  it("answers a permission, and stops a box that asks without end and never reads", async () => {
    const ask = (id: number) => ({
      id,
      method: "session/request_permission",
      params: { toolCall: { toolCallId: "c" }, options: [{ optionId: "n", kind: "reject_once" }] },
    });
    const said = await converse([...OPENED, ask(70)]);
    expect(said.sent.at(-1)).toEqual({
      jsonrpc: "2.0",
      id: 70,
      result: { outcome: { outcome: "selected", optionId: "n" } },
    });
    const violated = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* open(setUp().adapter);
          for (let id = 100; id < 200; id += 1) yield* session.onLine(JSON.stringify(ask(id)));
          return session.violated();
        }),
      ),
    );
    expect(violated).toBe(true);
  });

  it("counts a line too long to read, and a tool left in use, as a violation", async () => {
    const dropped = await Effect.runPromise(Effect.scoped(open(setUp().adapter)));
    dropped.onDropped();
    expect(dropped.violated()).toBe(true);
    const tool = {
      sessionUpdate: "tool_call",
      toolCallId: "c",
      name: "run_command",
      kind: "execute",
    };
    expect((await converse([...OPENED, update(tool)])).violated).toBe(true);
  });
});

describe("the mark that Google stopped the account", () => {
  const STOP = update({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "\u26a0 Verification Required" },
  });

  it("is written outside the HOME, ends the run, and keeps every later one from starting", async () => {
    const { at, adapter, make, calls } = setUp();
    const said = await converse([...OPENED, STOP], RUN, adapter);
    expect(said).toMatchObject({ closed: true, failure: "auth_required" });
    const mark = at("control", "lock.stopped");
    expect(readFileSync(mark, "utf8")).toContain("remove this file");
    const before = calls();
    // This factory, and one started later.
    for (const next of [adapter, make()])
      expect(await Effect.runPromise(Effect.flip(next.login))).toMatchObject({
        message: expect.stringContaining(mark),
      });
    expect(calls()).toBe(before);
    rmSync(mark);
    await Effect.runPromise(Effect.scoped(open(adapter)));
  });

  it("sends no prompt when it is said before", async () => {
    const said = await converse([...OPENED.slice(0, 3), STOP, OPENED[3]!]);
    expect(methods(said)).not.toContain("session/prompt");
  });

  it("holds for a run that had its login before and waited for the HOME", async () => {
    const { at, adapter, calls } = setUp();
    const login = await Effect.runPromise(adapter.login);
    mkdirSync(at("control"), { recursive: true });
    writeFileSync(at("control", "lock.stopped"), "");
    expect(await Effect.runPromise(Effect.flip(Effect.scoped(login.open(RUN))))).toMatchObject({
      failure: "auth_required",
    });
    expect(calls()).toBe("");
  });

  it("holds in this process when it cannot be written, and when it cannot be looked at", async () => {
    const { at, adapter, make } = setUp();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* open(adapter);
          mkdirSync(at("control"), { recursive: true });
          chmodSync(at("control"), 0o500);
          yield* session.onLine(JSON.stringify({ jsonrpc: "2.0", ...STOP }));
        }),
      ),
    );
    expect(existsSync(at("control", "lock.stopped"))).toBe(false);
    await Effect.runPromise(Effect.flip(adapter.login));
    // Whichever adapter of this process asks, and though the mark could be written by now.
    chmodSync(at("control"), 0o700);
    expect(await Effect.runPromise(Effect.flip(make().login))).toMatchObject({
      message: expect.stringMatching(/could not be written/),
    });
    // Another HOME has a mark of its own.
    mkdirSync(at("control2"));
    const other = make({ lockFile: () => at("control2", "lock") });
    await Effect.runPromise(other.login);
    chmodSync(at("control2"), 0o000);
    await Effect.runPromise(Effect.flip(other.login));
    chmodSync(at("control2"), 0o700);
  });

  it("is left beside the lock the run took, whatever the lock's place is said to be since", async () => {
    const { at, make } = setUp();
    let name = "lock";
    const adapter = make({ lockFile: () => at("control", name) });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* open(adapter);
          name = "moved";
          yield* session.onLine(JSON.stringify({ jsonrpc: "2.0", ...STOP }));
        }),
      ),
    );
    expect(existsSync(at("control", "lock.stopped"))).toBe(true);
    expect(existsSync(at("control", "moved.stopped"))).toBe(false);
  });
});
