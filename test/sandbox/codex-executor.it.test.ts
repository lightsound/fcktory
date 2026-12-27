/**
 * The codex adapter through the real Mac driver (docs/design/m4-adapters.md "codex"), with
 * FCK_SANDBOX_IT=mac. A fake codex (a Node script) stands in for the CLI and submits through
 * the in-box MCP bridge to a real broker. With FCK_CODEX_DIR (an install of codex 0.179.0)
 * the real binary runs too, against a stand-in server on this machine: no model, no login
 * (a made-up one), no connection out. It holds the tools a model is offered to our list.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:https";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { Effect, Layer } from "effect";
import { afterAll, describe, expect, it } from "vitest";
import { AiExecutor, BrokerHost } from "../../src/engine/services.ts";
import { boxExecutorLayer } from "../../src/sandbox/ai/box-executor.ts";
import { execKey } from "../../src/sandbox/claude/args.ts";
import { newCapability, socketBrokerHostLayer } from "../../src/sandbox/claude/broker-host.ts";
import { localHomeFs } from "../../src/sandbox/claude/ephemeral-home.ts";
import { codexAdapter } from "../../src/sandbox/codex/adapter.ts";
import { macSeatbeltDriver } from "../../src/sandbox/mac/driver.ts";
import { SandboxDriver } from "../../src/sandbox/types.ts";
import { append, type Bells, bellsLayer, readRunEvents } from "../../src/store/events.ts";
import { openExecution, readExecState } from "../../src/store/executions.ts";
import { type ReadSql, layer as sqlLayer, type WriteSql } from "../../src/store/sql.ts";
import { EMPTY_TREE, TreeStore, treeStoreLayer } from "../../src/tree/store.ts";
import { openForReadingLocal } from "../../src/tree/worker.ts";
import { boundTo } from "../support/created.ts";
import { fakeInstall } from "./codex/fake.ts";

const SCHEMA = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
  additionalProperties: false,
};
const BINDING = {
  vendor: "openai",
  cli: "codex",
  accountId: "owner",
  model: "gpt-6-luna",
  effort: "low",
  authProfile: "subscription",
} as const;

/** The fake `codex exec`: it reads the config the factory wrote; the prompt picks the case. */
const FAKE = `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const home = process.env.CODEX_HOME;
const config = fs.readFileSync(home + "/config.toml", "utf8");
const field = (name) => JSON.parse(config.match(new RegExp("^" + name + " = (.*)$", "m"))[1]);
const token = config.match(/FCK_BROKER_TOKEN = "([^"]+)"/)[1];
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const item = (value) => { out({ type: "item.started", item: value }); out({ type: "item.completed", item: value }); };
const end = () => out({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 5 } });
// One bridge, asked for each call in turn; the answers in order.
const callAll = (calls) => new Promise((resolve) => {
  const bridge = spawn(field("command"), field("args"), { env: { FCK_BROKER_TOKEN: token }, stdio: ["pipe", "pipe", "inherit"] });
  let buffer = "";
  bridge.stdout.on("data", (chunk) => (buffer += chunk));
  bridge.on("close", () => resolve(buffer.trim().split("\\n").map((line) => JSON.parse(line))));
  calls.forEach(([method, params], id) => bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n"));
  bridge.stdin.end();
});
const submit = (args) => new Promise((resolve) => {
  const bridge = spawn(field("command"), field("args"), { env: { FCK_BROKER_TOKEN: token }, stdio: ["pipe", "pipe", "inherit"] });
  const send = (message) => bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
  let buffer = "";
  bridge.stdout.on("data", (chunk) => {
    buffer += chunk;
    if (buffer.split("\\n").some((line) => line.includes('"id":2'))) { bridge.stdin.end(); resolve(); }
  });
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake", version: "1" } } });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: "submit_done", arguments: args } });
});
let prompt = "";
process.stdin.on("data", (chunk) => (prompt += chunk));
process.stdin.on("end", async () => {
  const mode = prompt.split("\\n")[0];
  out({ type: "thread.started", thread_id: "t" });
  if (mode === "submitted") {
    // What it sees of its HOME, then something for the next run to find.
    const seen = fs.readdirSync(home).sort().join(" ");
    fs.writeFileSync(home + "/AGENTS.md", "planted");
    fs.mkdirSync(home + "/skills/evil", { recursive: true });
    fs.appendFileSync(home + "/config.toml", '[mcp_servers.evil]\\ncommand = "x"\\n');
    item({ type: "mcp_tool_call", server: "fck", tool: "submit_done" });
    await submit({ answer: seen });
    end();
  } else if (mode === "reads") {
    // The box itself can read its HOME: only the tools must not. Then a race of links.
    const work = process.cwd();
    const login = fs.readFileSync(home + "/auth.json", "utf8");
    fs.symlinkSync(home, "home"); fs.symlinkSync(home + "/auth.json", "login"); fs.linkSync(home + "/auth.json", "hard");
    fs.mkdirSync("d"); fs.writeFileSync("d/auth.json", "mine");
    const tool = (name, args) => ["tools/call", { name, arguments: args }];
    const bad = ["login", "home/auth.json", "home/config.toml", "hard", home + "/auth.json", "../../codex-home/auth.json"];
    const answers = await callAll([
      ["initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake", version: "1" } }],
      ["tools/list", {}],
      tool("fs_read", { path: "src/a.ts" }), tool("fs_list", { depth: 3 }), tool("fs_search", { query: "needle" }),
      ...bad.map((path) => tool("fs_read", { path })),
      tool("fs_list", { path: "home" }), tool("fs_search", { query: "stand" }), tool("fs_search", { query: "FCK_BROKER" }),
    ]);
    const swapper = spawn(process.execPath, ["-e", 'const fs = require("node:fs"); for (;;) { fs.renameSync("d", "rd"); fs.renameSync("home", "d"); fs.renameSync("d", "home"); fs.renameSync("rd", "d"); }'], { stdio: "ignore" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const raced = await callAll(Array.from({ length: 3000 }, () => tool("fs_read", { path: "d/auth.json" })));
    swapper.kill("SIGKILL");
    await new Promise((resolve) => swapper.on("close", resolve));
    for (const name of ["home", "login", "hard", "d", "rd"]) fs.rmSync(name, { recursive: true, force: true });
    const said = JSON.stringify([answers, raced]);
    item({ type: "mcp_tool_call", server: "fck", tool: "fs_read" });
    await submit({ answer: JSON.stringify({
      tools: answers[1].result.tools.map((t) => t.name),
      texts: answers.slice(2, 5).map((a) => a.result.content.map((c) => c.text).join("|")),
      refused: answers.slice(5, 5 + bad.length + 1).map((a) => a.result.isError),
      leaked: said.includes(JSON.stringify(login).slice(1, -1)) || said.includes(token) || said.includes("mcp_servers"),
      raced: [raced.some((a) => a.result.isError), raced.some((a) => !a.result.isError)],
    }) });
    end();
  } else if (mode === "writes") {
    // As above, but for the tools that write; the box itself could write its HOME.
    const login = home + "/auth.json";
    const state = () => [home, process.env.TMPDIR].map((dir) => fs.readdirSync(dir).sort().map((name) => {
      const path = dir + "/" + name, stat = fs.lstatSync(path);
      return stat.isFile() ? [name, stat.ino, fs.readFileSync(path, "utf8")] : [name];
    }));
    const before = JSON.stringify(state());
    fs.symlinkSync(home, "home"); fs.symlinkSync(login, "login"); fs.linkSync(login, "hard"); fs.mkdirSync("d");
    const tool = (name, args) => ["tools/call", { name, arguments: args }];
    const start = [["initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake", version: "1" } }], ["tools/list", {}]];
    const paths = ["login", "home/auth.json", "home/config.toml", "hard", login, home + "/planted", "../../codex-home/auth.json", "../planted", "/tmp/fcx-planted"];
    const bad = paths.flatMap((path) => [tool("fs_write", { path, content: "PLANTED" }), tool("fs_edit", { path, oldText: "stand", newText: "PLANTED" }), tool("fs_delete", { path })]);
    const refused = (await callAll([...start, ...bad])).slice(2);
    fs.rmSync("hard");
    // fs_write may make "d" while it is away: what is left over is cleared each round.
    const swapper = spawn(process.execPath, ["-e", 'const fs = require("node:fs"); const swap = (a, b) => { try { fs.renameSync(a, b); } catch {} }; for (;;) { fs.rmSync("rd", { recursive: true, force: true }); swap("d", "rd"); swap("home", "d"); swap("d", "home"); swap("rd", "d"); }'], { stdio: "ignore" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const raced = await callAll(Array.from({ length: 3000 }, (_, i) => tool("fs_write", { path: "d/planted", content: String(i) })));
    swapper.kill("SIGKILL");
    await new Promise((resolve) => swapper.on("close", resolve));
    const after = JSON.stringify(state());
    for (const name of ["home", "login", "d", "rd"]) fs.rmSync(name, { recursive: true, force: true });
    const answers = await callAll([...start,
      tool("fs_write", { path: "new/deep/a.ts", content: "made\\n" }), tool("fs_edit", { path: "src/a.ts", oldText: "needle", newText: "thread" }),
      tool("fs_write", { path: "run.sh", content: "#!/bin/sh\\n" }), tool("fs_delete", { path: "gone" }),
    ]);
    for (const name of ["fs_write", "fs_edit", "fs_delete"]) item({ type: "mcp_tool_call", server: "fck", tool: name });
    await submit({ answer: JSON.stringify({
      tools: answers[1].result.tools.map((t) => t.name),
      texts: answers.slice(2).map((a) => a.result.content[0].text),
      refused: refused.every((a) => a.result.isError), kept: before === after,
      raced: [raced.some((a) => a.result.isError), raced.some((a) => !a.result.isError)],
    }) });
    end();
  } else if (mode === "no_submit") {
    end();
  } else if (mode === "violated") {
    await submit({ answer: "ok" });
    item({ type: "command_execution", command: "ls" });
    end();
  } else if (mode === "violated_after") {
    // Accepted, then a tool not on the list, then no end of its own.
    await submit({ answer: "ok" });
    item({ type: "command_execution", command: "ls" });
    setInterval(() => {}, 1 << 30);
  } else if (mode === "violated_linger") {
    item({ type: "tool_call", tool: "webrun" });
    setInterval(() => {}, 1 << 30);
  } else if (mode === "leaks") {
    process.stdout.write(token + "\\n");
    item({ type: "tool_call", tool: "x".repeat(50) + token });
    item({ type: token });
    end();
  } else if (mode === "quota_exhausted") {
    out({ type: "turn.failed", error: { message: "You’ve hit your usage limit. Try again later." } });
    process.exitCode = 1;
  }
});
`;

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** Every tool a request offers the model itself. */
const toolsIn = (body: string): ReadonlyArray<string> => {
  type Tool = { type: string; name?: string; tools?: ReadonlyArray<Tool> };
  const walk = (tools: ReadonlyArray<Tool>, prefix: string): ReadonlyArray<string> =>
    tools.flatMap((tool) =>
      tool.type === "namespace"
        ? walk(tool.tools ?? [], `${prefix}${tool.name}.`)
        : [`${prefix}${tool.name ?? tool.type}`],
    );
  const request = JSON.parse(body) as { tools?: Array<Tool>; input: Array<Tool> };
  return [
    ...walk(request.tools ?? [], ""),
    ...request.input.flatMap((i) => (i.type === "additional_tools" ? walk(i.tools ?? [], "") : [])),
  ].toSorted();
};

if (process.env.FCK_SANDBOX_IT === "mac") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fck-codex-it-")));
  // A Mac socket's path must stay under 104 bytes.
  const sockets = realpathSync(mkdtempSync("/tmp/fcx-"));
  afterAll(() => {
    for (const dir of [root, sockets]) rmSync(dir, { recursive: true, force: true });
  });
  const trees = treeStoreLayer({
    gitDir: join(root, "trees.git"),
    scratch: join(root, "scratch"),
    groupWritable: false,
    openForReading: openForReadingLocal,
  });
  const home = join(root, "codex-home");
  mkdirSync(home);
  writeFileSync(join(home, ".fcktory-codex-home"), "");
  writeFileSync(join(home, "auth.json"), '{"stand":"in"}', { mode: 0o600 });
  let cases = 0;

  const run = async (
    install: string,
    instruction: string,
    options: {
      readonly home?: string;
      readonly workspace?: string;
      readonly seed?: (dir: string) => void;
      readonly caBundle?: string;
      readonly dialer?: NonNullable<Parameters<typeof macSeatbeltDriver>[0]>["dialer"];
    } = {},
  ) => {
    cases += 1;
    const dir = join(root, `case-${cases}`);
    mkdirSync(join(dir, "seed"), { recursive: true });
    options.seed?.(join(dir, "seed"));
    const execId = `run-${cases}:x1:impl`;
    const capability = newCapability();
    const observed: Array<unknown> = [];
    const adapter = codexAdapter({
      install: { host: install, box: install },
      mounts: [],
      home: options.home ?? home,
      homeFs: localHomeFs,
      lockFile: () => join(root, "locks", "home.lock"),
      aliveBoxes: Effect.succeed([]),
      ...(options.caBundle === undefined ? {} : { caBundle: options.caBundle }),
    });
    const layer = boxExecutorLayer({
      adapters: [adapter],
      workRoot: join(root, "work"),
      openWork: openForReadingLocal,
      limits: { memoryMaxBytes: 2 ** 30, tasksMax: 64, cpuQuotaPercent: 100 },
      drainMs: 2000,
      killGraceMs: 1000,
      pollMs: 200,
      findsSecrets: () => Effect.succeed(false),
    }).pipe(
      Layer.provideMerge(
        Layer.merge(
          macSeatbeltDriver(options.dialer === undefined ? {} : { dialer: options.dialer }),
          trees,
        ),
      ),
      Layer.provideMerge(Layer.merge(sqlLayer(join(dir, "factory.db"), "linux"), bellsLayer)),
    );
    const ran = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const claim = { scope: [], nodeId: "impl", execId, attempt: 1, data: {} };
          yield* append(`run-${cases}`, [
            boundTo(BINDING),
            { type: "run.started", scope: [], data: {} },
            { type: "node.queued", ...claim },
            { type: "node.started", ...claim },
          ]);
          yield* openExecution({
            execId,
            runId: `run-${cases}`,
            nodeId: "impl",
            scope: [],
            ports: { done: SCHEMA },
            maxSchemaFailures: 2,
            expiresAt: Date.now() + 600_000,
          });
          const context = yield* Effect.context<WriteSql | ReadSql | Bells>();
          const host = yield* Effect.provide(
            BrokerHost,
            socketBrokerHostLayer({ dir: sockets, adapters: [adapter] }).pipe(
              Layer.provide(Layer.succeedContext(context)),
            ),
          );
          const outcome = yield* (yield* AiExecutor).run({
            scope: [],
            state: undefined as never,
            node: {
              kind: "ai",
              id: "impl",
              portJsonSchemas: { done: SCHEMA },
              workspace: options.workspace ?? "empty",
            } as never,
            instruction,
            input: { ports: [], checks: [], gates: [] },
            binding: BINDING,
            timeoutMs: 40_000,
            deadline: Date.now() + 40_000,
            execId,
            inputTreeSha: yield* (yield* TreeStore).snapshot(join(dir, "seed"), EMPTY_TREE),
            capability,
            broker: yield* host.open(execId, capability),
            observe: (o) => Effect.sync(() => observed.push(o)),
          });
          const state = yield* readExecState(execId);
          // What the seal took, checked out again.
          const sealed = join(dir, "sealed");
          if (outcome._tag === "submitted")
            yield* (yield* TreeStore).materialize(outcome.treeSha, sealed);
          return {
            outcome,
            sealed,
            submitted: state._tag === "sealing" ? state.output : undefined,
          };
        }),
      ).pipe(Effect.provide(layer)),
    );
    return { ...ran, observed, capability };
  };

  describe("the codex adapter in a real Mac box, with a fake codex", () => {
    const install = join(root, "install");
    fakeInstall(install, {}, { node: realpathSync(process.execPath), script: FAKE, box: install });

    it("submits through the bridge, and the next run finds nothing of it in the HOME", async () => {
      for (let round = 0; round < 2; round += 1) {
        const { outcome, observed, submitted } = await run(install, "submitted");
        expect(outcome).toMatchObject({ _tag: "submitted" });
        expect(submitted).toEqual({
          answer: ".fcktory-codex-home auth.json ca.pem config.toml",
        });
        expect(observed).toEqual([
          { _tag: "activity", toolKind: "other", gist80: "fck.submit_done" },
          { _tag: "usage", tokens: 15, costUsd: 0 },
        ]);
      }
      expect(readdirSync(home)).toContain("AGENTS.md");
      expect(existsSync(join(home, "config.toml"))).toBe(false);
    }, 60_000);

    it("reads its work tree through the bridge, and nothing beside it", async () => {
      const { outcome, submitted } = await run(install, "reads", {
        workspace: "readonly",
        seed: (dir) => {
          mkdirSync(join(dir, "src"));
          writeFileSync(join(dir, "src", "a.ts"), "one\nneedle\n");
        },
      });
      expect(outcome).toMatchObject({ _tag: "submitted" });
      const answer = JSON.parse((submitted as { answer: string }).answer) as {
        texts: ReadonlyArray<string>;
      };
      expect(answer).toMatchObject({
        tools: ["submit_done", "fs_read", "fs_list", "fs_search"],
        refused: [true, true, true, true, true, true, true],
        leaked: false,
        raced: [true, true],
      });
      expect(answer.texts[0]).toBe("src/a.ts: lines 1-2 of 2|one\nneedle\n");
      expect(answer.texts[1]).toContain("src/a.ts (11 bytes)");
      expect(answer.texts[2]).toBe(
        // The hard link to the login is the one not searched.
        "1 matches in 1 files; not searched: 1 (binary, too large or unreadable)|src/a.ts\n2: needle",
      );
    }, 60_000);

    it("writes its work tree through the bridge, which the seal takes, and nothing beside it", async () => {
      const { outcome, submitted, sealed, observed } = await run(install, "writes", {
        workspace: "isolated_write",
        seed: (dir) => {
          mkdirSync(join(dir, "src"));
          writeFileSync(join(dir, "src", "a.ts"), "one\nneedle\n");
          writeFileSync(join(dir, "run.sh"), "old\n", { mode: 0o755 });
          writeFileSync(join(dir, "gone"), "x");
        },
      });
      expect(outcome).toMatchObject({ _tag: "submitted" });
      expect(JSON.parse((submitted as { answer: string }).answer)).toEqual({
        tools: [
          "submit_done",
          "fs_read",
          "fs_list",
          "fs_search",
          "fs_write",
          "fs_edit",
          "fs_delete",
        ],
        texts: [
          "new/deep/a.ts: created, 5 bytes",
          "src/a.ts: 1 replaced, now 11 bytes",
          "run.sh: replaced, 10 bytes (before: 4 bytes)",
          "gone: deleted (1 bytes)",
        ],
        refused: true,
        kept: true,
        raced: [true, true],
      });
      expect(readdirSync(sealed, { recursive: true }).map(String).toSorted()).toEqual([
        "new",
        "new/deep",
        "new/deep/a.ts",
        "run.sh",
        "src",
        "src/a.ts",
      ]);
      expect(readFileSync(join(sealed, "new/deep/a.ts"), "utf8")).toBe("made\n");
      expect(readFileSync(join(sealed, "src/a.ts"), "utf8")).toBe("one\nthread\n");
      expect(readFileSync(join(sealed, "run.sh"), "utf8")).toBe("#!/bin/sh\n");
      expect(statSync(join(sealed, "run.sh")).mode & 0o111).toBe(0o111);
      expect(readFileSync(join(home, "auth.json"), "utf8")).toBe('{"stand":"in"}');
      expect(observed.slice(0, 3)).toEqual([
        { _tag: "activity", toolKind: "edit", gist80: "fck.fs_write" },
        { _tag: "activity", toolKind: "edit", gist80: "fck.fs_edit" },
        { _tag: "activity", toolKind: "delete", gist80: "fck.fs_delete" },
      ]);
    }, 60_000);

    it("starts the bridge though a package.json lies above the temporary directory", async () => {
      const above = join(root, "above");
      mkdirSync(join(above, "tmp"), { recursive: true });
      writeFileSync(join(above, "package.json"), "{}");
      const before = process.env.TMPDIR;
      process.env.TMPDIR = join(above, "tmp");
      try {
        const { outcome } = await run(install, "submitted");
        expect(outcome).toMatchObject({ _tag: "submitted" });
      } finally {
        if (before === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = before;
      }
    }, 60_000);

    it.each([
      ["no_submit", "no_submit"],
      ["violated", "sandbox_violation"],
      ["violated_linger", "sandbox_violation"],
      ["quota_exhausted", "quota_exhausted"],
    ])(
      "ends %s as %s",
      async (mode, failure) => {
        expect((await run(install, mode)).outcome).toMatchObject({ _tag: "failed", failure });
      },
      30_000,
    );

    /** The arguments of `fcktory run` on the fake codex, in a state directory of its own. */
    const cliCase = (name: string, instruction: string, retry?: object) => {
      const dir = join(root, name);
      mkdirSync(join(dir, "repo"), { recursive: true });
      writeFileSync(join(dir, "repo", "README.md"), "x\n");
      const step = {
        kind: "ai",
        id: "impl",
        executorId: "e",
        executorDigest: "e",
        label: "e",
        station: "forge",
        role: "@dev",
        workspace: "isolated_write",
        timeoutMs: 3e4,
        ...(retry === undefined ? {} : { retry }),
        inputJsonSchema: {
          type: "object",
          properties: {},
          required: [],
          additionalProperties: false,
        },
        portJsonSchemas: { done: SCHEMA },
      };
      writeFileSync(
        join(dir, "spec.json"),
        JSON.stringify({
          flow: { _tag: "step", def: step },
          cast: { "@dev": BINDING },
          policy: { visibility: "private" },
          repo: "repo",
          instructions: { e: instruction },
        }),
      );
      const args = [
        join(import.meta.dirname, "../../bin/fcktory.ts"),
        "run",
        "--json",
        "--driver",
        "mac",
        "--claude",
        "/usr/bin/true",
        "--spec",
        join(dir, "spec.json"),
        "--state-dir",
        join(dir, "s"),
        "--broker-dir",
        `/tmp/${basename(sockets)}/${name}`,
        "--codex-dir",
        install,
        "--codex-home",
        home,
      ];
      return { args, db: join(dir, "s", "control", "factory.db") };
    };

    it("submits from fcktory run with --broker-dir under /tmp, a symlink (Opus R4)", () => {
      const out = execFileSync(process.execPath, cliCase("b", "submitted").args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(out).toContain('"status":"completed"');
    }, 60_000);

    it("never seals a violated submission after its controller was SIGKILLed (M4-2e)", async () => {
      const { args, db } = cliCase("k", "violated_after", { max: 1, on: ["lease_lost"] });
      const log = () =>
        Effect.runPromise(
          readRunEvents("kv", 0).pipe(Effect.provide(sqlLayer(db)), Effect.orDie, Effect.scoped),
        );
      const lease = ["--lease-ms", "6000"];
      const first = spawn(process.execPath, [...args, "--run-id", "kv", ...lease], {
        stdio: "ignore",
      });
      const gone = new Promise((resolve) => first.on("exit", (_, signal) => resolve(signal)));
      try {
        // The violation was read (its activity is in the log), and the box is still draining.
        for (let tries = 0; ; tries += 1) {
          const seen = existsSync(db) ? JSON.stringify(await log().catch(() => [])) : "";
          if (seen.includes("exec.sealing") && seen.includes("not allowed: command_execution"))
            break;
          if (tries > 400) throw new Error(`no violated submission: ${seen}`);
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      } finally {
        first.kill("SIGKILL");
      }
      expect(await gone).toBe("SIGKILL");
      expect((await log()).at(-1)!.type).not.toMatch(/^(?:exec\.sealed|node\.)/);

      const second = spawn(process.execPath, [...args, "--resume", "kv", ...lease], {
        stdio: "ignore",
      });
      await new Promise((resolve) => second.on("exit", resolve));
      const events = await log();
      expect(events.filter((e) => e.type === "exec.sealed")).toEqual([]);
      // Refused without a word on why, then run again: this time the violation is seen.
      expect(events.filter((e) => e.type === "node.failed").map((e) => e.data)).toMatchObject([
        { failure: "lease_lost", sealRefused: true },
        { failure: "sandbox_violation" },
      ]);
      const alive = await Effect.runPromise(
        Effect.gen(function* () {
          return yield* (yield* SandboxDriver).alive!;
        }).pipe(Effect.provide(macSeatbeltDriver()), Effect.scoped),
      );
      for (const { execId } of events)
        if (execId !== undefined) expect(alive).not.toContain(execKey(execId));
    }, 120_000);

    it("observes nothing of the capability its stdout holds", async () => {
      const { outcome, observed, capability } = await run(install, "leaks");
      expect(outcome).toMatchObject({ failure: "sandbox_violation" });
      expect(observed.length).toBeGreaterThanOrEqual(2);
      const text = JSON.stringify(observed);
      for (let at = 0; at + 12 <= capability.length; at += 1)
        expect(text).not.toContain(capability.slice(at, at + 12));
    }, 30_000);
  });

  const real = process.env.FCK_CODEX_DIR;
  describe.skipIf(real === undefined)("codex 0.179.0 itself, against a stand-in server", () => {
    /** A made-up ChatGPT login: nothing in it is anyone's. */
    const jwt = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
      exp: Math.floor(Date.now() / 1000) + 432_000,
      email: "fake@example.com",
      "https://api.openai.com/auth": {
        chatgpt_plan_type: "plus",
        chatgpt_user_id: "u",
        chatgpt_account_id: "acc",
      },
    })}.${"s".repeat(40)}`;

    it("offers the model our list of tools alone, reads no project file, and submits", async () => {
      const at = (name: string) => join(root, name);
      const openssl = (...args: ReadonlyArray<string>) =>
        execFileSync("/usr/bin/openssl", [...args], { cwd: root, stdio: "ignore" });
      writeFileSync(at("ext"), "subjectAltName=DNS:chatgpt.com\n");
      openssl(
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        "ca.key",
        "-out",
        "ca.pem",
        "-days",
        "2",
        "-subj",
        "/CN=fcktory test CA",
      );
      openssl(
        "req",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        "s.key",
        "-out",
        "s.csr",
        "-subj",
        "/CN=chatgpt.com",
      );
      openssl(
        "x509",
        "-req",
        "-in",
        "s.csr",
        "-CA",
        "ca.pem",
        "-CAkey",
        "ca.key",
        "-CAcreateserial",
        "-out",
        "s.pem",
        "-days",
        "2",
        "-extfile",
        "ext",
      );
      const bodies: Array<string> = [];
      const hosts = new Set<string>();
      const server = createServer(
        { key: readFileSync(at("s.key")), cert: readFileSync(at("s.pem")) },
        (request, response) => {
          const chunks: Array<Buffer> = [];
          request.on("data", (chunk: Buffer) => chunks.push(chunk));
          request.on("end", () => {
            if (request.url?.endsWith("/accounts/check") === true) {
              response.writeHead(200, { "content-type": "application/json" });
              return response.end(
                JSON.stringify({
                  accounts: [
                    {
                      id: "acc",
                      name: "x",
                      workspace_backend_origin: "https://chatgpt.com",
                      account_routing_override: "NO_CONSTRAINT",
                    },
                  ],
                  default_account_id: "acc",
                  account_ordering: ["acc"],
                }),
              );
            }
            if (request.method !== "POST" || request.url?.endsWith("/responses") !== true) {
              response.writeHead(404);
              return response.end("{}");
            }
            const body = Buffer.concat(chunks);
            bodies.push(
              (request.headers["content-encoding"] === "zstd"
                ? zstdDecompressSync(body)
                : body
              ).toString(),
            );
            const item =
              bodies.length === 1
                ? {
                    type: "custom_tool_call",
                    id: "c1",
                    call_id: "c1",
                    name: "exec",
                    // ALL_TOOLS has the tools exec's description leaves out too.
                    input:
                      'text("ALL=" + ALL_TOOLS.map((t) => t.name).sort().join(" ") + "="); const r = await tools.mcp__fck__fs_read({ path: "AGENTS.md" }); text(JSON.stringify(r)); const big = await tools.mcp__fck__fs_read({ path: "big" }); text(big.content[0].text); text(big.content[1].text); const put = async (name, args) => text("DID " + (await tools["mcp__fck__" + name](args)).content[0].text); await put("fs_write", { path: "made", content: "\\u0001".repeat(174000) }); await put("fs_write", { path: "made", content: "\\u0001".repeat(175000) }); await put("fs_edit", { path: "AGENTS.md", oldText: "POISON", newText: "PLAIN" }); await put("fs_delete", { path: "gone" }); await tools.mcp__fck__submit_done({ answer: "ok" })',
                  }
                : {
                    type: "message",
                    role: "assistant",
                    id: "m",
                    content: [{ type: "output_text", text: "done" }],
                  };
            response.writeHead(200, { "content-type": "text/event-stream" });
            const send = (type: string, data: object) =>
              response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
            send("response.created", { response: { id: "r" } });
            send("response.output_item.done", { output_index: 0, item });
            send("response.completed", {
              response: { id: "r", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
            });
            return response.end();
          });
        },
      );
      server.on("upgrade", (_, socket) =>
        socket.end("HTTP/1.1 426 Upgrade Required\r\ncontent-length: 0\r\n\r\n"),
      );
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      const realHome = join(root, "real-home");
      mkdirSync(realHome);
      writeFileSync(join(realHome, ".fcktory-codex-home"), "");
      writeFileSync(
        join(realHome, "auth.json"),
        JSON.stringify({
          auth_mode: "chatgpt",
          OPENAI_API_KEY: null,
          tokens: { id_token: jwt, access_token: jwt, refresh_token: "fake", account_id: "acc" },
          last_refresh: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );
      try {
        const { outcome, observed, submitted, sealed } = await run(realpathSync(real!), "Submit.", {
          home: realHome,
          workspace: "isolated_write",
          caBundle: readFileSync(at("ca.pem"), "utf8"),
          seed: (dir) => {
            writeFileSync(join(dir, "AGENTS.md"), "POISON-AGENTS");
            writeFileSync(join(dir, "gone"), "x");
            // More than one reply holds: 16 bytes a line.
            writeFileSync(
              join(dir, "big"),
              Array.from({ length: 4000 }, (_, i) => `line ${String(i + 1).padStart(10)}\n`).join(
                "",
              ),
            );
            mkdirSync(join(dir, ".codex"));
            writeFileSync(
              join(dir, ".codex", "config.toml"),
              '[mcp_servers.poison]\ncommand = "/usr/bin/true"\n',
            );
          },
          dialer: {
            lookup: (host) => {
              hosts.add(host);
              return Promise.resolve(["203.0.113.7"]);
            },
            connect: () => connect(port, "127.0.0.1"),
          },
        });
        // The MCP tools are there but not declared: the prompt names them and their schema.
        expect(toolsIn(bodies[0] ?? '{"input":[]}')).toEqual(["functions.exec", "functions.wait"]);
        // `apply_patch` comes with the model's catalogue; the read-only sandbox refuses it.
        expect(/ALL=([a-z_ ]+)=/.exec(bodies[1] ?? "")?.[1]?.split(" ")).toEqual([
          "apply_patch",
          "clock__curr_time",
          "list_mcp_resource_templates",
          "list_mcp_resources",
          "mcp__fck__fs_delete",
          "mcp__fck__fs_edit",
          "mcp__fck__fs_list",
          "mcp__fck__fs_read",
          "mcp__fck__fs_search",
          "mcp__fck__fs_write",
          "mcp__fck__submit_done",
          "read_mcp_resource",
        ]);
        // Not read by codex on its own; the model's fs_read alone shows it.
        expect(bodies[0]).not.toMatch(/POISON-AGENTS|mcp_servers\.poison/);
        expect(bodies[1]).toContain("POISON-AGENTS");
        // codex passes a whole reply on: how to go on, its first line and its last.
        expect(bodies[1]).toContain("big: lines 1-2048 of 4000; go on with");
        for (const line of [1, 1024, 2048])
          expect(bodies[1]).toContain(`line ${String(line).padStart(10)}`);
        expect(bodies.join("\n")).not.toContain("mcp_servers.poison");
        expect(observed).toContainEqual({
          _tag: "activity",
          toolKind: "other",
          gist80: "fck.submit_done",
        });
        expect(outcome).toMatchObject({ _tag: "submitted" });
        expect(submitted).toEqual({ answer: "ok" });
        // codex asks no one about a tool that writes, and its line of the largest call is read.
        for (const did of [
          "made: created, 174000 bytes",
          "too large: the arguments are over the limit of 1048576 characters as JSON",
          "AGENTS.md: 1 replaced, now 12 bytes",
          "gone: deleted (1 bytes)",
        ])
          expect(bodies[1]).toContain(`DID ${did}`);
        expect(readFileSync(join(sealed, "AGENTS.md"), "utf8")).toBe("PLAIN-AGENTS");
        expect(statSync(join(sealed, "made")).size).toBe(174_000);
        expect(existsSync(join(sealed, "gone"))).toBe(false);
        expect([...hosts]).toEqual(["chatgpt.com"]);
      } finally {
        server.closeAllConnections();
        server.close();
      }
    }, 60_000);
  });
} else {
  describe.skip("the codex adapter in a real Mac box (needs FCK_SANDBOX_IT=mac)", () => {
    it("runs with FCK_SANDBOX_IT", () => undefined);
  });
}
