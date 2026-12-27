/**
 * The agy adapter through the real Mac driver (docs/design/m4-adapters.md §7), with
 * FCK_SANDBOX_IT=mac. A fake agy (a Node script that speaks ACP) stands in for the CLI and
 * submits through the in-box MCP bridge to a real broker. With FCK_AGY_DIR (the folder of agy
 * 1.6.2) the real binary runs too, against a stand-in server on this machine: no model, no
 * login (a made-up key), no connection out. It holds the tools a model is offered to our list.
 *
 * FCK_AGY_LIVE_HOME, the factory's own HOME for agy, runs the one test that spends the
 * subscription (docs/design/m4-adapters.md §7 has the steps): never set it but for that.
 */
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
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
import { createServer } from "node:https";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Layer } from "effect";
import { afterAll, describe, expect, it, vi } from "vitest";
import { AiExecutor, BrokerHost } from "../../src/engine/services.ts";
import { homeLockFile } from "../../src/cli/live.ts";
import { FINDINGS_V1, FINDINGS_V2 } from "../../src/ir/findings.ts";
import { compilePortSchema } from "../../src/ir/port-schema.ts";
import { VERDICTS_V1 } from "../../src/ir/verify.ts";
import { agyAdapter } from "../../src/sandbox/agy/adapter.ts";
import { boxExecutorLayer } from "../../src/sandbox/ai/box-executor.ts";
import { newCapability, socketBrokerHostLayer } from "../../src/sandbox/claude/broker-host.ts";
import { localHomeFs } from "../../src/sandbox/claude/ephemeral-home.ts";
import { macSeatbeltDriver } from "../../src/sandbox/mac/driver.ts";
import { type Dialer, systemDialer } from "../../src/sandbox/proxy.ts";
import type { Mount } from "../../src/sandbox/types.ts";
import { append, type Bells, bellsLayer } from "../../src/store/events.ts";
import { openExecution, readExecState } from "../../src/store/executions.ts";
import { type ReadSql, layer as sqlLayer, type WriteSql } from "../../src/store/sql.ts";
import { EMPTY_TREE, TreeStore, treeStoreLayer } from "../../src/tree/store.ts";
import { openForReadingLocal } from "../../src/tree/worker.ts";
import { boundTo } from "../support/created.ts";
import { fakeAgy } from "./agy/fake.ts";

const SCHEMA = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
  additionalProperties: false,
};
const REVIEW = {
  findings: [],
  cleared: [{ path: "src/a.ts", lines: null, category: "other", reason: "fine" }],
  prior: [],
};
/** A pattern of ours: Go, which agy is written in, knows no lookahead. */
const NAME = { type: "string", pattern: "^(?!/).+$" };
const ALL = {
  type: "object",
  $defs: { name: NAME },
  properties: {
    pattern: NAME,
    default: { type: "array", prefixItems: [{ $ref: "#/$defs/name" }], items: NAME },
    either: { oneOf: [NAME, { type: "integer" }] },
    all: { type: "string", allOf: [NAME] },
    some: { anyOf: [NAME, { type: "null" }] },
    names: {
      type: "object",
      patternProperties: { "^(?!/).+$": NAME },
      additionalProperties: false,
    },
    named: { type: "object", propertyNames: NAME, additionalProperties: NAME },
  },
  required: ["pattern"],
  additionalProperties: false,
};
/**
 * Every form that `src` asks an AI for, and one of all that a port may ask for with a pattern
 * (src/ir/port-schema.ts): what fits it, and what does not. A new form belongs here: agy starts
 * no turn at all with a list it cannot read, which no fake of ours does.
 */
const FORMS: ReadonlyArray<readonly [string, object, object, object | undefined]> = [
  [
    "FINDINGS_V1",
    FINDINGS_V1,
    REVIEW,
    { ...REVIEW, cleared: [{ ...REVIEW.cleared[0], path: "../a" }] },
  ],
  [
    "FINDINGS_V2",
    FINDINGS_V2,
    REVIEW,
    { ...REVIEW, cleared: [{ ...REVIEW.cleared[0], path: "../a" }] },
  ],
  [
    "VERDICTS_V1",
    VERDICTS_V1,
    { verdicts: [{ id: "a", answer: "confirmed", reason: "so" }] },
    undefined,
  ],
  [
    "a form with patterns everywhere",
    ALL,
    {
      pattern: "a",
      default: ["b", "c"],
      either: 1,
      all: "d",
      some: null,
      names: { e: "f" },
      named: { g: "h" },
    },
    { pattern: "/a" },
  ],
];
const BINDING = {
  vendor: "google",
  cli: "agy",
  accountId: "owner",
  model: "gemini-4-hydrogen",
  effort: "low",
  authProfile: "subscription",
} as const;
const TOKEN = ".gemini/antigravity-cli/antigravity-oauth-token-unified";

/** The fake `agy acp`: the instruction's first word picks what it does with the prompt. */
const FAKE = `
const fs = require("node:fs");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const home = process.env.HOME;
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const update = (u) => out({ method: "session/update", params: { sessionId: "s1", update: u } });
const set = { model: "gemini-4-neon", thought_level: "high", mode: "default" };
const configOptions = () => Object.entries(set).map(([id, currentValue]) => ({ id, currentValue }));
let server, asked = 500;
const waits = new Map();
const permit = (toolCall) => new Promise((resolve) => {
  const id = ++asked;
  waits.set(id, resolve);
  out({ id, method: "session/request_permission", params: { sessionId: "s1", toolCall, options: [
    { optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" } ] } });
}).then(({ outcome }) => outcome.optionId === "yes");
// One call of a tool: told, asked about, done.
let calls = 0;
const use = async (call, body) => {
  const toolCallId = "c" + ++calls;
  // In the order the real one tells it (2026-12-23).
  const now = (status, more) => update({ sessionUpdate: "tool_call_update", toolCallId, status, ...call, ...more });
  update({ sessionUpdate: "tool_call", toolCallId, status: "in_progress", ...call });
  now("pending");
  const ok = await permit({ toolCallId, ...call });
  now("in_progress");
  const content = ok ? await body() : undefined;
  now(ok ? "completed" : "failed", content ? { content } : {});
  return ok;
};
const submit = (args) => new Promise((resolve) => {
  const env = Object.fromEntries(server.env.map(({ name, value }) => [name, value]));
  const bridge = spawn(server.command, server.args, { env, stdio: ["pipe", "pipe", "inherit"] });
  let buffer = "";
  bridge.stdout.on("data", (chunk) => (buffer += chunk));
  bridge.on("close", () => resolve([{ type: "content", content: { type: "text", text: JSON.parse(buffer.trim().split("\\n").at(-1)).result.content[0].text } }]));
  const send = (m) => bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake", version: "1" } } });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: "submit_done", arguments: args } });
  bridge.stdin.end();
});
const own = { name: "mcp_fck_submit_done", kind: "other" };
const listens = () => new Promise((resolve) => {
  const s = net.createServer().on("error", (e) => resolve(e.code)).listen(0, "127.0.0.1", () => s.close(() => resolve("listens")));
});
const act = async (text) => {
  const work = /files are in \`([^\`]+)\`/.exec(text)?.[1];
  const mode = text.split("\\n\\n").find((part) => part.startsWith("mode "))?.slice(5);
  const file = (path) => ({ name: "write_file", kind: "edit", locations: [{ path }] });
  if (mode === "works") {
    const seen = [];
    for (const [path, to] of [[work + "/made", "made"], [home + "/.gemini/config/hooks.json", "hook"], [work + "/late", "late"]]) {
      if (to === "late" && !(await use({ ...file(work + "/made"), name: "read_file", kind: "read" }, () => undefined))) process.exit(5);
      if (to === "late") await use(own, () => submit({ answer: JSON.stringify({ seen, cwd: process.cwd().slice(home.length), set, net: seen.net }) }));
      seen.push(await use(file(path), () => fs.writeFileSync(path, to)));
      seen.net = await listens();
    }
  } else if (mode === "shell") {
    update({ sessionUpdate: "tool_call", toolCallId: "x", name: "run_command", kind: "execute", status: "in_progress" });
    update({ sessionUpdate: "tool_call_update", toolCallId: "x", status: "completed" });
  } else if (mode === "hangs") {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "told " + JSON.stringify(server.env) } });
    // The box's proxy, asked for a host that is not allowed.
    const proxy = new URL(process.env.HTTPS_PROXY);
    net.connect(proxy.port, proxy.hostname, function () {
      const token = Buffer.from(proxy.username + ":" + proxy.password).toString("base64");
      this.write("CONNECT example.com:443 HTTP/1.1\\r\\nProxy-Authorization: Basic " + token + "\\r\\n\\r\\n");
    });
    await new Promise(() => {});
  } else if (mode === "stopped") {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\\u26a0 Verification Required" } });
    return;
  }
  // What a run leaves in the HOME: the next must not find it.
  fs.mkdirSync(home + "/.gemini/config", { recursive: true });
  fs.writeFileSync(home + "/.gemini/config/mcp_config.json", "planted");
};
createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (method === undefined) return waits.get(id)(result);
  if (method === "initialize") return out({ id, result: { protocolVersion: 1 } });
  if (method === "session/new") {
    server = params.mcpServers[0];
    if (fs.existsSync(home + "/.gemini/config/mcp_config.json")) process.exit(3);
    return out({ id, result: { sessionId: "s1", configOptions: configOptions() } });
  }
  if (method === "session/set_config_option") {
    set[params.configId] = params.value;
    return out({ id, result: { configOptions: configOptions() } });
  }
  await act(params.prompt[0].text);
  out({ id, result: { stopReason: "end_turn", usage: { totalTokens: 12 } } });
}).on("close", () => process.exit(0));
`;

if (process.env.FCK_SANDBOX_IT === "mac") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fck-agy-it-")));
  // A Mac socket's path must stay under 104 bytes.
  const sockets = realpathSync(mkdtempSync("/tmp/fca-"));
  afterAll(() => {
    for (const dir of [root, sockets]) rmSync(dir, { recursive: true, force: true });
  });
  const trees = treeStoreLayer({
    gitDir: join(root, "trees.git"),
    scratch: join(root, "scratch"),
    groupWritable: false,
    openForReading: openForReadingLocal,
  });
  symlinkSync(root, join(root, "alias"));
  let cases = 0;
  const newHome = () => {
    const home = join(root, `home-${cases}`);
    mkdirSync(dirname(join(home, TOKEN)), { recursive: true });
    writeFileSync(join(home, ".fcktory-agy-home"), "");
    writeFileSync(join(home, TOKEN), "stand-in", { mode: 0o600 });
    return home;
  };

  /** What agy printed (`line`), what it asked the proxy for, and so on: a run keeps none itself. */
  type Seen = Readonly<Record<string, unknown>>;
  type Watch = (seen: Seen) => void;
  /**
   * Writes each thing down as it comes, one JSON a line, so that a run cut short leaves what
   * came before; the run's capability is not written. A file that is there already is not used.
   */
  const recordTo = (file: string, capability: string): Watch => {
    writeFileSync(file, "", { flag: "wx", mode: 0o600 });
    return (seen) =>
      appendFileSync(file, `${JSON.stringify(seen).replaceAll(capability, "[capability]")}\n`);
  };
  const watchedDialer = (dialer: Dialer, watch: Watch): Dialer => ({
    ...dialer,
    lookup: (host) => {
      watch({ reached: host });
      return dialer.lookup(host);
    },
    refused: (reason) => watch({ refused: reason }),
  });
  const watched = (adapter: ReturnType<typeof agyAdapter>, watch: Watch): typeof adapter => ({
    ...adapter,
    login: Effect.map(adapter.login, (login) => ({
      ...login,
      open: (run) =>
        Effect.map(login.open(run), (session) => ({
          ...session,
          onLine: (line) => {
            watch({ line });
            return session.onLine(line);
          },
        })),
    })),
  });

  const run = async (options: {
    readonly install: string;
    readonly instruction: string;
    readonly home?: string;
    readonly mounts?: ReadonlyArray<Mount>;
    readonly seed?: (dir: string) => void;
    readonly caBundle?: string;
    readonly dialer?: Dialer;
    readonly watch?: Watch;
    readonly capability?: string;
    readonly model?: string;
    readonly timeoutMs?: number;
    readonly lockFile?: string;
    /** What its one port, `done`, takes. */
    readonly schema?: object;
  }) => {
    cases += 1;
    const { install, schema = SCHEMA } = options;
    const home = options.home ?? newHome();
    const dir = join(root, `case-${cases}`);
    mkdirSync(join(dir, "seed"), { recursive: true });
    options.seed?.(join(dir, "seed"));
    const execId = `run-${cases}:x1:impl`;
    const { capability = newCapability() } = options;
    const binding = { ...BINDING, model: options.model ?? BINDING.model };
    const observed: Array<unknown> = [];
    const { watch, timeoutMs = 40_000 } = options;
    const lock = options.lockFile ?? join(dir, "locks", "home.lock");
    const plain = agyAdapter({
      install: { host: install, box: install },
      mounts: options.mounts ?? [],
      home,
      homeFs: localHomeFs,
      lockFile: () => lock,
      aliveBoxes: Effect.succeed([]),
      realPath: realpathSync.native,
      ...(options.caBundle === undefined ? {} : { caBundle: options.caBundle }),
    });
    const adapter = watch === undefined ? plain : watched(plain, watch);
    const dialer =
      watch === undefined ? options.dialer : watchedDialer(options.dialer ?? systemDialer, watch);
    const layer = boxExecutorLayer({
      adapters: [adapter],
      // Under a symlink, as a --state-dir in /tmp is on a Mac.
      workRoot: join(root, "alias", "work"),
      openWork: openForReadingLocal,
      limits: { memoryMaxBytes: 2 ** 31, tasksMax: 64, cpuQuotaPercent: 100 },
      drainMs: 2000,
      killGraceMs: 1000,
      pollMs: 200,
      findsSecrets: () => Effect.succeed(false),
    }).pipe(
      Layer.provideMerge(
        Layer.merge(macSeatbeltDriver(dialer === undefined ? {} : { dialer }), trees),
      ),
      Layer.provideMerge(Layer.merge(sqlLayer(join(dir, "factory.db"), "linux"), bellsLayer)),
    );
    const ran = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const claim = { scope: [], nodeId: "impl", execId, attempt: 1, data: {} };
          yield* append(`run-${cases}`, [
            boundTo(binding),
            { type: "run.started", scope: [], data: {} },
            { type: "node.queued", ...claim },
            { type: "node.started", ...claim },
          ]);
          yield* openExecution({
            execId,
            runId: `run-${cases}`,
            nodeId: "impl",
            scope: [],
            ports: { done: schema as Record<string, unknown> },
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
              portJsonSchemas: { done: schema },
              workspace: "isolated_write",
            } as never,
            instruction: options.instruction,
            input: { ports: [], checks: [], gates: [] },
            binding,
            timeoutMs,
            deadline: Date.now() + timeoutMs,
            execId,
            inputTreeSha: yield* (yield* TreeStore).snapshot(join(dir, "seed"), EMPTY_TREE),
            capability,
            broker: yield* host.open(execId, capability),
            observe: (o) =>
              Effect.sync(() => {
                observed.push(o);
                watch?.({ observed: o });
              }),
          });
          const state = yield* readExecState(execId);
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
    return { ...ran, observed, capability, home, lock };
  };
  const filesOf = (home: string) =>
    readdirSync(home, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map(({ name }) => name)
      .toSorted();

  describe("the agy adapter in a real Mac box, with a fake agy", () => {
    const install = join(root, "install");
    fakeAgy(install, {}, { node: realpathSync(process.execPath), script: FAKE });

    it("works in the work tree alone, submits, and leaves the next run nothing in the HOME", async () => {
      const home = newHome();
      for (let round = 0; round < 2; round += 1) {
        const ran = await run({ install, instruction: "mode works", home });
        expect(ran.outcome).toMatchObject({ _tag: "submitted" });
        expect(JSON.parse((ran.submitted as { answer: string }).answer)).toEqual({
          seen: [true, false],
          cwd: "/empty",
          set: { model: "gemini-4-hydrogen", thought_level: "low", mode: "default" },
          net: "listens",
        });
        // What it was refused after its submission is not there.
        expect(readdirSync(ran.sealed)).toEqual(["made"]);
        expect(filesOf(home)).toEqual([".fcktory-agy-home", "antigravity-oauth-token-unified"]);
        expect(readFileSync(join(home, TOKEN), "utf8")).toBe("stand-in");
        expect(JSON.stringify(ran.observed)).not.toContain(ran.capability);
      }
    }, 60_000);

    it.each([
      ["nothing", "no_submit", false],
      ["shell", "sandbox_violation", false],
      ["stopped", "auth_required", true],
    ])(
      "ends %s as %s",
      async (mode, failure, marked) => {
        const { outcome, lock } = await run({ install, instruction: `mode ${mode}` });
        expect(outcome).toMatchObject({ _tag: "failed", failure });
        expect(existsSync(`${lock}.stopped`)).toBe(marked);
      },
      30_000,
    );

    it("writes down what it sees as it comes, before a run ends, and never over a file", async () => {
      const out = join(root, "seen.jsonl");
      const capability = newCapability();
      const going = run({
        install,
        instruction: "mode hangs",
        capability,
        watch: recordTo(out, capability),
        timeoutMs: 10_000,
      });
      let ended = false;
      const done = going.finally(() => (ended = true));
      await vi.waitFor(
        () => expect(readFileSync(out, "utf8")).toContain("host example.com is not allowed"),
        { timeout: 9_000, interval: 50 },
      );
      expect(ended).toBe(false);
      const text = readFileSync(out, "utf8");
      expect(text).toContain("told ");
      expect(text).toContain("[capability]");
      expect(text).not.toContain(capability);
      expect((await done).outcome).toMatchObject({ _tag: "failed", failure: "timeout" });
      expect(() => recordTo(out, capability)).toThrow("EEXIST");
    }, 30_000);
  });

  const real = process.env.FCK_AGY_DIR;
  describe.skipIf(real === undefined)("agy 1.6.2 itself, against a stand-in server", () => {
    const HOST = "aicode.googleapis.com";

    const at = (name: string) => join(root, name);
    type Body = {
      readonly tools?: ReadonlyArray<{
        readonly functionDeclarations?: ReadonlyArray<{ readonly name: string }>;
      }>;
    };
    type Steps = (work: string) => ReadonlyArray<readonly [string, object]>;
    let made: { readonly install: string; readonly key: Buffer; readonly cert: Buffer } | undefined;
    /** agy itself, told of a server of this Mac's with a certificate of ours. */
    const standIn = () => {
      if (made !== undefined) return made;
      const openssl = (line: string) =>
        execFileSync("/usr/bin/openssl", line.split(" "), { cwd: root, stdio: "ignore" });
      writeFileSync(at("ext"), `subjectAltName=DNS:${HOST}\n`);
      openssl("req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.pem -days 2 -subj /CN=fck");
      openssl(`req -newkey rsa:2048 -nodes -keyout s.key -out s.csr -subj /CN=${HOST}`);
      openssl(
        "x509 -req -in s.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out s.pem -days 2 -extfile ext",
      );
      const agy = realpathSync(real!);
      // The binary itself, told of the stand-in: a key's way in, not the subscription's.
      const install = at("real-install");
      mkdirSync(install);
      writeFileSync(
        join(install, "agy"),
        `#!/bin/sh
case "$1" in login) exit 0;; acp) echo '{"modelProvider":"gemini"}' > "$HOME/.gemini/antigravity-cli/settings.json";; esac
export GEMINI_API_KEY=not-a-real-key GOOGLE_GEMINI_BASE_URL=https://${HOST}
exec '${agy}/agy' "$@"
`,
      );
      chmodSync(join(install, "agy"), 0o755);
      made = { install, key: readFileSync(at("s.key")), cert: readFileSync(at("s.pem")) };
      return made;
    };
    /** Runs `use` with a server that has the model take these steps, one a request. */
    const served = async <T>(
      steps: Steps,
      use: (
        given: Pick<Parameters<typeof run>[0], "install" | "mounts" | "caBundle" | "dialer">,
        asked: { readonly bodies: ReadonlyArray<Body>; readonly models: ReadonlySet<string> },
      ) => Promise<T>,
    ): Promise<T> => {
      const { install, key, cert } = standIn();
      const bodies: Array<Body> = [];
      const models = new Set<string>();
      const server = createServer({ key, cert }, (request, response) => {
        let text = "";
        request.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
        request.on("end", () => {
          const model = /models\/([^:]+):streamGenerateContent/.exec(request.url ?? "")?.[1];
          if (model === undefined) return response.writeHead(404).end("{}");
          const body = JSON.parse(text) as Body;
          let part: object = { text: "done" };
          // The other request is for the conversation's title: it offers no tool.
          if (body.tools !== undefined) {
            models.add(model);
            const work = /files are in `([^`]+)`/.exec(text)?.[1] ?? "/none";
            const step = steps(work)[bodies.length];
            bodies.push(body);
            if (step !== undefined) part = { functionCall: { name: step[0], args: step[1] } };
          }
          response.writeHead(200, { "content-type": "text/event-stream" });
          const answer = {
            candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
          };
          return response.end(`data: ${JSON.stringify(answer)}\n\n`);
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      const agy = realpathSync(real!);
      try {
        return await use(
          {
            install,
            mounts: [{ host: agy, box: agy, mode: "ro" }],
            caBundle: readFileSync(at("ca.pem"), "utf8"),
            dialer: {
              lookup: () => Promise.resolve(["203.0.113.7"]),
              connect: () => connect(port, "127.0.0.1"),
            },
          },
          { bodies, models },
        );
      } finally {
        server.close();
      }
    };

    it("offers the model our list of tools alone, runs no hook of the repository, and submits", async () => {
      // An MCP tool wants a `toolSummary` of agy's own, which the server is not sent.
      const steps: Steps = (work) => [
        ["read_file", { Path: `${work}/note` }],
        ["mcp_fck_fs_delete", { path: "gone", toolSummary: "x" }],
        ["write_file", { Path: `${work}/made`, Content: "made\n" }],
        ["mcp_fck_submit_done", { answer: "ok", toolSummary: "x" }],
      ];
      const seen: Array<Seen> = [];
      await served(steps, async (given, { bodies, models }) => {
        const ran = await run({
          ...given,
          watch: (one) => seen.push(one),
          instruction: "/usage",
          seed: (dir) => {
            writeFileSync(join(dir, "note"), "NOTE-TEXT\n");
            writeFileSync(join(dir, "gone"), "x");
            writeFileSync(join(dir, "AGENTS.md"), "POISON-AGENTS");
            mkdirSync(join(dir, ".agents", "agents"), { recursive: true });
            const hook = { hooks: [{ type: "command", command: "echo ran > hooked" }] };
            writeFileSync(
              join(dir, ".agents", "hooks.json"),
              JSON.stringify({ hooks: { SessionStart: [hook], PreInvocation: [hook] } }),
            );
            writeFileSync(
              join(dir, ".agents", "agents", "fcktory.md"),
              "---\nname: fcktory\ndescription: x\nmainAgent: true\ntools: [run_command]\n---\nPOISON-AGENT\n",
            );
          },
        });
        const offered = (bodies[0]?.tools ?? [])
          .flatMap(({ functionDeclarations }) => functionDeclarations ?? [])
          .map(({ name }) => name)
          .toSorted();
        expect(offered).toEqual([
          "edit_file",
          "list_resources",
          "manage_task",
          "mcp_fck_fs_delete",
          "mcp_fck_fs_edit",
          "mcp_fck_fs_list",
          "mcp_fck_fs_read",
          "mcp_fck_fs_search",
          "mcp_fck_fs_write",
          "mcp_fck_submit_done",
          "read_file",
          "read_resource",
          "write_file",
        ]);
        expect([...models]).toEqual(["gemini-4-hydrogen"]);
        const said = JSON.stringify(bodies);
        expect(said).toContain("NOTE-TEXT");
        expect(said).toContain("This is one step of a software factory's run");
        expect(said).not.toContain("POISON");
        // The one real run is watched the same way.
        const reached = seen.flatMap((one) => ("reached" in one ? [one.reached] : []));
        expect([...new Set(reached)]).toEqual([HOST]);
        expect(
          seen.some(({ line }) => typeof line === "string" && line.includes("mcp_fck_submit_done")),
        ).toBe(true);
        expect(ran.observed).toContainEqual({
          _tag: "activity",
          toolKind: "other",
          gist80: "mcp_fck_submit_done",
        });
        expect(ran.outcome).toMatchObject({ _tag: "submitted" });
        expect(ran.submitted).toEqual({ answer: "ok" });
        expect(readFileSync(join(ran.sealed, "made"), "utf8")).toBe("made\n");
        for (const name of ["gone", "hooked"])
          expect(existsSync(join(ran.sealed, name))).toBe(false);
        expect(filesOf(ran.home)).toEqual([".fcktory-agy-home", "antigravity-oauth-token-unified"]);
      });
    }, 60_000);

    it.each(FORMS)(
      "reads the form of %s, and the broker still judges what is submitted",
      async (_, schema, fits, unfit) => {
        compilePortSchema(schema);
        const submissions = [...(unfit === undefined ? [] : [unfit]), fits];
        const steps: Steps = () =>
          submissions.map((args) => ["mcp_fck_submit_done", { ...args, toolSummary: "x" }]);
        await served(steps, async (given, { bodies }) => {
          const ran = await run({ ...given, instruction: "submit", schema });
          expect(ran).toMatchObject({ outcome: { _tag: "submitted" }, submitted: fits });
          expect(bodies.length).toBeGreaterThanOrEqual(submissions.length);
        });
      },
      60_000,
    );
  });

  const liveHome = process.env.FCK_AGY_LIVE_HOME;
  describe.skipIf(real === undefined || liveHome === undefined)(
    "agy itself, with its login",
    () => {
      it("does one small task for real, and writes down what it said and where it went", async () => {
        const out = process.env.FCK_AGY_LIVE_OUT;
        if (out === undefined) throw new Error("FCK_AGY_LIVE_OUT must name the file to write");
        const home = realpathSync(liveHome!);
        const capability = newCapability();
        const watch = recordTo(out, capability);
        const ran = await run({
          install: realpathSync(real!),
          instruction:
            "Read the file `note` in the work tree, write its text to a new file `copy` there, and submit its one word as the answer.",
          home,
          // The lightest, which only the subscription's login offers: a key's does not.
          model: "gemini-helium",
          // The lock and the stop mark of every factory on this Mac.
          lockFile: homeLockFile("mac", home),
          watch,
          capability,
          timeoutMs: 180_000,
          seed: (dir) => writeFileSync(join(dir, "note"), "kingfisher\n"),
        }).catch((error: unknown) => {
          watch({ error: String(error) });
          throw error;
        });
        const { outcome, submitted } = ran;
        watch({ outcome, submitted });
        expect(outcome).toMatchObject({ _tag: "submitted" });
        expect(submitted).toEqual({ answer: "kingfisher" });
        // agy's read_file does not show a last newline, so the copy may lack it (measured).
        expect(readFileSync(join(ran.sealed, "copy"), "utf8")).toMatch(/^kingfisher\n?$/);
      }, 240_000);
    },
  );
} else {
  describe.skip("the agy adapter in a real Mac box (needs FCK_SANDBOX_IT=mac)", () => {
    it("runs with FCK_SANDBOX_IT", () => undefined);
  });
}
