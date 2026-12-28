/**
 * The repository's rules end to end (docs/design/repo-rules.md §8), in real Mac boxes with
 * FCK_SANDBOX_IT=mac: a fake claude, codex and agy, the real driver, broker, tools and CLI. Each
 * fake submits how often its prompt has the rules and which. No model, no real login.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { afterAll, describe, expect, it } from "vitest";
import { rulesText } from "../../src/run/repo-rules.ts";
import { map, on, par, seq, step } from "../../src/ir/dsl.ts";
import type { StepDef } from "../../src/ir/types.ts";
import type { DurableEvent } from "../../src/schema/types.ts";
import { bellsLayer } from "../../src/store/events.ts";
import { layer as sqlLayer } from "../../src/store/sql.ts";
import { fakeAgy } from "../sandbox/agy/fake.ts";
import { fakeInstall } from "../sandbox/codex/fake.ts";
import { logOf } from "../support/stage.ts";

const BIN = join(import.meta.dirname, "../../bin/fcktory.ts");
const EMPTY = { type: "object", properties: {}, required: [], additionalProperties: false };
const HEARD = {
  type: "object",
  properties: { times: { type: "integer" }, rules: { type: "string" }, tree: { type: "string" } },
  required: ["times", "rules", "tree"],
  additionalProperties: false,
};

/**
 * All three fakes. It submits what its prompt has of the rules and what AGENTS.md in its work tree
 * says; told to "impl", it writes that file first. While the file `spent` is beside it, claude's
 * quota is out. A reviewer of a council approves.
 */
const fake = (dir: string) => `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const argv = process.argv.slice(2);
const codex = argv.includes("exec");
const agy = argv.includes("acp");
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const rpc = (m) => out({ jsonrpc: "2.0", ...m });
const update = (u) => rpc({ method: "session/update", params: { sessionId: "s", update: u } });
let server, prompt = "", promptId, allowed;
if (codex) {
  const config = fs.readFileSync(process.env.CODEX_HOME + "/config.toml", "utf8");
  const field = (name) => JSON.parse(config.match(new RegExp("^" + name + " = (.*)$", "m"))[1]);
  server = { command: field("command"), args: field("args"), env: { FCK_BROKER_TOKEN: config.match(/FCK_BROKER_TOKEN = "([^"]+)"/)[1] } };
} else if (!agy) {
  server = Object.values(JSON.parse(fs.readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8")).mcpServers)[0];
}
if (agy) {
  const set = { model: "x", mode: "default" };
  const options = () => ({ configOptions: Object.entries(set).map(([id, currentValue]) => ({ id, currentValue })) });
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params, result } = JSON.parse(line);
    if (method === undefined) return allowed(result.outcome.optionId === "yes");
    if (method === "initialize") return rpc({ id, result: { protocolVersion: 1 } });
    if (method === "session/new") {
      const { command, args, env } = params.mcpServers[0];
      server = { command, args, env: Object.fromEntries(env.map(({ name, value }) => [name, value])) };
      return rpc({ id, result: { sessionId: "s", ...options() } });
    }
    if (method === "session/set_config_option") {
      set[params.configId] = params.value;
      return rpc({ id, result: options() });
    }
    promptId = id;
    prompt = params.prompt[0].text;
    begin();
  }).on("close", () => process.exit(0));
} else {
  process.stdin.on("data", (chunk) => (prompt += chunk));
  process.stdin.on("end", () => begin());
}
const begin = async () => {
  if (!codex && !agy) {
    const spent = fs.existsSync(${JSON.stringify(dir)} + "/spent");
    out({ type: "rate_limit_event", rate_limit_info: { status: spent ? "rejected" : "allowed", rateLimitType: "five_hour", utilization: 0.1, resetsAt: Math.floor(Date.now() / 1000) + 36000 } });
    if (spent) {
      out({ type: "result", subtype: "success", is_error: true, api_error_status: 429, usage: {} });
      process.exit(1);
    }
  }
  const file = (agy ? prompt.match(/files are in \`([^\`]+)\`/)[1] : process.cwd()) + "/AGENTS.md";
  if (/^impl$/m.test(prompt)) fs.writeFileSync(file, "Changed.\\n");
  const from = prompt.indexOf("## The repository's rules");
  const length = Number(fs.readFileSync(${JSON.stringify(dir)} + "/length", "utf8"));
  const heard = {
    times: prompt.split("## The repository's rules").length - 1,
    // Not the text itself: what one AI submits, the next is told.
    rules: from < 0 ? "" : require("node:crypto").createHash("sha256").update(prompt.slice(from, from + length)).digest("hex"),
    tree: fs.readFileSync(file, "utf8"),
  };
  const reviews = prompt.includes("submit_approved");
  // It has no field to say it in: one told anything else than the rules, once, does not answer.
  const expected = fs.readFileSync(${JSON.stringify(dir)} + "/digest", "utf8");
  if (reviews && (heard.times !== 1 || heard.rules !== expected)) process.exit(5);
  const [port, answer] = reviews ? ["submit_approved", { findings: [], cleared: [], prior: [] }] : ["submit_done", heard];
  const item = { type: "mcp_tool_call", server: "fck", tool: port };
  const call = { toolCallId: "c", name: "mcp_fck_" + port, kind: "other" };
  if (agy) {
    update({ sessionUpdate: "tool_call", status: "in_progress", ...call });
    update({ sessionUpdate: "tool_call_update", status: "pending", ...call });
    const said = new Promise((resolve) => (allowed = resolve));
    rpc({ id: 100, method: "session/request_permission", params: { sessionId: "s", toolCall: call, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } });
    if (!(await said)) process.exit(4);
    update({ sessionUpdate: "tool_call_update", status: "in_progress", ...call });
  } else if (codex) { out({ type: "thread.started", thread_id: "t" }); out({ type: "item.started", item }); }
  const bridge = spawn(server.command, server.args, { env: server.env, stdio: ["pipe", "pipe", "inherit"] });
  const send = (m) => bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
  bridge.stdout.on("data", (d) => {
    if (!String(d).includes('"id":2')) return;
    bridge.stdin.end();
    if (agy) { update({ sessionUpdate: "tool_call_update", status: "completed", ...call }); rpc({ id: promptId, result: { stopReason: "end_turn", usage: { totalTokens: 15 } } }); }
    else if (codex) { out({ type: "item.completed", item }); out({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } }); }
    else out({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.001, usage: { input_tokens: 10, output_tokens: 5 } });
    process.exit(0);
  });
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake", version: "1" } } });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: port, arguments: answer } });
};
`;

const ai = (id: string, executorId: string, role: string, workspace = "readonly") =>
  step({
    kind: "ai",
    id,
    executorId,
    executorDigest: executorId,
    label: id,
    station: workspace === "readonly" ? "council_room" : "forge",
    role,
    workspace,
    inputJsonSchema: EMPTY,
    portJsonSchemas: { done: HEARD },
    timeoutMs: 60_000,
  } as StepDef);
const GATE = step({
  kind: "gate",
  id: "gate",
  label: "gate",
  station: "control_tower",
  portJsonSchemas: { approve: EMPTY, amend: EMPTY },
});

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const AGENTS = "No comments.\n";
const FILES = { "AGENTS.md": AGENTS, "CLAUDE.md": "@AGENTS.md\nUse tabs.\n" };
const TEXT = rulesText([
  { path: "AGENTS.md", text: AGENTS },
  { path: "CLAUDE.md", text: "Use tabs.\n" },
]);

if (process.env.FCK_SANDBOX_IT === "mac") {
  const roots: Array<string> = [];
  const children: Array<ChildProcess> = [];
  const temp = (prefix: string) => {
    const dir = realpathSync(mkdtempSync(prefix));
    roots.push(dir);
    return dir;
  };
  afterAll(async () => {
    for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 300));
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  const account = { accountId: "owner", authProfile: "subscription" };
  const CLAUDE = { ...account, vendor: "anthropic", cli: "claude", model: "claude-haiku-5-5" };
  const CODEX = { ...account, vendor: "openai", cli: "codex", model: "gpt-6-luna" };
  const AGY = { ...account, vendor: "google", cli: "agy", model: "gemini-4-hydrogen" };
  const CAST = { "@claude": CLAUDE, "@codex": CODEX, "@agy": AGY };

  /** One case's fakes, repo and state, and the CLI on them. */
  const world = (
    flow: unknown,
    cast: object,
    { files = FILES, review }: { files?: Readonly<Record<string, string>>; review?: object } = {},
  ) => {
    const root = temp(join(tmpdir(), "fck-rit-"));
    const childTmp = temp("/tmp/fckri-");
    const broker = temp("/tmp/fci-");
    const node = realpathSync(process.execPath);
    const at = (...path: ReadonlyArray<string>) => join(root, ...path);
    const usesAgy = "@agy" in cast;
    mkdirSync(at("claude"));
    writeFileSync(at("claude", "claude.cjs"), `#!${node}\n${fake(at("claude"))}`, { mode: 0o755 });
    fakeInstall(at("codex"), {}, { node, script: fake(at("codex")), box: at("codex") });
    mkdirSync(at("codex-home"));
    writeFileSync(at("codex-home", ".fcktory-codex-home"), "");
    writeFileSync(at("codex-home", "auth.json"), '{"stand":"in"}', { mode: 0o600 });
    fakeAgy(at("agy"), {}, { node, script: fake(at("agy")) });
    const agyLogin = at("agy-home", ".gemini", "antigravity-cli");
    mkdirSync(agyLogin, { recursive: true });
    writeFileSync(at("agy-home", ".fcktory-agy-home"), "");
    writeFileSync(join(agyLogin, "antigravity-oauth-token-unified"), "stand-in", { mode: 0o600 });
    for (const dir of ["claude", "codex", "agy"]) {
      writeFileSync(at(dir, "length"), String(TEXT.length));
      writeFileSync(at(dir, "digest"), sha256(TEXT));
    }
    symlinkSync(root, at("alias"));
    const state = usesAgy ? at("alias", "state") : at("state");
    mkdirSync(at("repo"));
    const change = (now: Readonly<Record<string, string>>) => {
      for (const [path, text] of Object.entries(now)) writeFileSync(at("repo", path), text);
    };
    change(files);
    writeFileSync(at("token"), `sk-ant-oat01-fake${"0".repeat(32)}\n`, { mode: 0o600 });
    const claude = { mounts: [{ host: at("claude") }], tools: ["Read"], maxTurns: 4 };
    const instructions = Object.fromEntries(
      ["impl", "review", "verify", "item", "last"]
        .filter((name) => JSON.stringify(flow).includes(`"executorId":"${name}"`))
        .map((name) => [name, name]),
    );
    writeFileSync(
      at("spec.json"),
      JSON.stringify({
        flow,
        cast,
        policy: { visibility: "private", reviewIndependence: "context" },
        repo: "repo",
        instructions,
        claude,
        review,
      }),
    );
    writeFileSync(at("replay.json"), JSON.stringify({ cast, claude }));
    const cli = async (args: ReadonlyArray<string>) => {
      const child = spawn(process.execPath, [BIN, ...args, "--state-dir", state], {
        env: { ...process.env, TMPDIR: childTmp },
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.push(child);
      const said = { out: "", err: "" };
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (said.out += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (said.err += chunk));
      const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
      return { ...said, code };
    };
    const machine = Object.entries({
      "broker-dir": broker,
      driver: "mac",
      claude: at("claude", "claude.cjs"),
      "token-file": at("token"),
      "codex-dir": at("codex"),
      "codex-home": at("codex-home"),
      ...(usesAgy ? { "agy-dir": at("agy"), "agy-home": at("agy-home") } : {}),
    }).flatMap(([k, v]) => [`--${k}`, v]);
    const log = (runId: string): Promise<ReadonlyArray<DurableEvent>> =>
      Effect.runPromise(
        logOf(runId).pipe(
          Effect.provide(Layer.merge(sqlLayer(at("state", "control", "factory.db")), bellsLayer)),
        ),
      );
    /** `fcktory run --json`: every line of it is JSON. */
    const run = async (...args: ReadonlyArray<string>) => {
      const { out, err, code } = await cli([
        "run",
        "--json",
        "--spec",
        at("spec.json"),
        ...machine,
        ...args,
      ]);
      expect(code, err + out).toBe(0);
      return out
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    };
    const answer = async (runId: string, port: string) => {
      const now = await log(runId);
      const opened = now.find((e) => e.type === "gate.opened")!.data as {
        readonly gateId: string;
        readonly sourceTreeSha: string;
      };
      const { policyDigest } = now[0]!.data as unknown as { readonly policyDigest: string };
      const said = await cli([
        "gate",
        "answer",
        opened.gateId,
        "--run-id",
        runId,
        "--port",
        port,
        "--comment",
        "ok",
        "--source-tree-sha",
        opened.sourceTreeSha,
        "--policy-digest",
        policyDigest,
      ]);
      expect(said.code, said.err).toBe(0);
    };
    return {
      cli,
      log,
      change,
      spend: () => writeFileSync(at("claude", "spent"), ""),
      run,
      answer,
      /** Answers its Gate, lets it end, and captures it. */
      capture: async (runId: string, port = "approve") => {
        await answer(runId, port);
        // An answer with nothing behind it ends the run as failed: capture takes any end.
        await cli(["run", "--resume", runId, "--spec", at("spec.json"), ...machine]);
        const said = await cli(["capture", runId]);
        expect(said.code, said.err).toBe(0);
      },
      replay: (runId: string, scope: string, ...args: ReadonlyArray<string>) =>
        cli([
          "replay",
          "--case",
          `case-${runId}`,
          "--spec",
          at("replay.json"),
          "--scope",
          scope,
          ...machine,
          ...args,
        ]),
    };
  };
  type Heard = { readonly times: number; readonly rules: string; readonly tree: string };
  const heardIn = (log: ReadonlyArray<DurableEvent>) =>
    log.flatMap((e) =>
      e.type === "exec.sealing"
        ? [{ nodeId: e.nodeId!, ...(e.data.output as unknown as Heard) }]
        : [],
    );
  /** The nodes that were told of `text` once, in the log's order; anything else fails. */
  const told = (log: ReadonlyArray<DurableEvent>, text = TEXT) =>
    heardIn(log).map(({ nodeId, times, rules }) => {
      expect({ times, rules }, nodeId).toEqual({
        times: 1,
        rules: sha256(text),
      });
      return nodeId;
    });
  const replayId = (out: string) => /replay-[a-z0-9]+-[0-9a-f]{8}/.exec(out)![0];
  const templates = (log: ReadonlyArray<DurableEvent>) =>
    Object.values(
      (log[0]!.data as { readonly instructions?: object }).instructions as Record<
        string,
        { readonly template: string }
      >,
    ).map(({ template }) => template);

  describe("the repository's rules, in real Mac boxes", () => {
    it("reach every role of every vendor once, as they were when the run began", async () => {
      const three = (executorId: string) =>
        par(
          Object.fromEntries(
            ["claude", "codex", "agy"].map((by) => [
              by,
              ai(`${executorId}_${by}`, executorId, `@${by}`),
            ]),
          ),
          { join: "all" },
        );
      const flow = seq(
        ai("impl_claude", "impl", "@claude", "write_exclusive"),
        ai("impl_codex", "impl", "@codex", "write_exclusive"),
        ai("impl_agy", "impl", "@agy", "write_exclusive"),
        three("review"),
        three("verify"),
        map({ sourceId: "changed_files" }, ai("item", "item", "@codex"), {
          id: "M",
          keySelectorId: "path",
          maxItems: 3,
          maxConcurrent: 1,
        }),
        on(GATE, { approve: ai("last", "last", "@claude") }),
      );
      const w = world(flow, CAST);
      const lines = await w.run("--run-id", "r");
      expect(lines.filter(({ event }) => event === "rules.read")).toMatchObject([
        { runId: "r", files: [{ path: "AGENTS.md" }, { path: "CLAUDE.md" }], executors: 5 },
      ]);
      // The owner changes them too, while the run waits for an answer.
      w.change({ "AGENTS.md": "Other rules.\n", "CLAUDE.md": "Others.\n" });
      await w.answer("r", "approve");
      const more = await w.run("--resume", "r");
      expect(more.filter(({ event }) => event === "rules.read")).toEqual([]);
      const log = await w.log("r");
      expect(told(log).toSorted()).toEqual(
        [
          ...["impl", "review", "verify"].flatMap((role) =>
            ["claude", "codex", "agy"].map((by) => `${role}_${by}`),
          ),
          "item",
          "last",
        ].toSorted(),
      );
      // Whoever read the work tree's own found the implementer's there.
      expect(new Set(heardIn(log).map(({ tree }) => tree))).toEqual(new Set(["Changed.\n"]));
    }, 240_000);

    it("reach the AI that takes over when a quota is out", async () => {
      const w = world(seq(ai("impl", "impl", "@dev", "write_exclusive"), GATE), {
        "@dev": { ...CLAUDE, fallback: CODEX },
      });
      w.spend();
      await w.run("--run-id", "r");
      const log = await w.log("r");
      const by = log.flatMap((e) =>
        e.type === "node.started" && e.data.binding !== undefined ? [e.data.binding.vendor] : [],
      );
      expect(by).toEqual(["anthropic", "openai"]);
      expect(told(log)).toEqual(["impl"]);
    }, 120_000);

    it("are the same in a replay, whose result stands for no case of other rules", async () => {
      const flow = seq(ai("impl", "impl", "@claude", "write_exclusive"), GATE);
      const w = world(flow, { "@claude": CLAUDE });
      await w.run("--run-id", "r");
      await w.capture("r");
      w.change({ "AGENTS.md": "Other rules.\n" });
      const first = await w.replay("r", "full", "--yes");
      expect(first.code, first.err + first.out).toBe(0);
      const id = replayId(first.out);
      for (const which of ["old", "new"])
        expect(told(await w.log(`${id}-${which}`))).toEqual(["impl"]);
      const again = await w.replay("r", "full", "--yes", "--baseline", "reuse");
      expect(again.code, again.err).toBe(0);
      await w.run("--run-id", "other");
      await w.capture("other");
      const none = await w.replay("other", "full", "--yes", "--baseline", "reuse");
      expect(none.code).toBe(1);
      expect(none.err).toContain("no earlier result of this case");
    }, 240_000);

    it("are the same when the reviewers alone look again", async () => {
      const impl = ai("impl", "impl", "@claude", "write_exclusive");
      const w = world(
        { _tag: "seq", steps: [impl, { $review: true }, GATE] },
        { "@claude": CLAUDE, "@codex": CODEX },
        { review: { reviewers: [{ role: "@codex" }, { role: "@claude" }], verify: false } },
      );
      await w.run("--run-id", "r");
      await w.capture("r", "amend");
      const again = await w.replay("r", "review", "--yes");
      expect(again.code, again.err + again.out).toBe(0);
      const id = replayId(again.out);
      for (const which of ["old", "new"]) {
        const log = await w.log(`${id}-${which}`);
        expect(heardIn(log)).toHaveLength(2);
        // One of each reviewer, and the implementer's where the case keeps it.
        const all = templates(log);
        expect(all.length).toBeGreaterThanOrEqual(2);
        for (const template of all) expect(template.split(TEXT)).toHaveLength(2);
      }
    }, 240_000);

    it("with a key for an example in them are captured, and replayed by nobody", async () => {
      const flow = seq(ai("impl", "impl", "@claude", "write_exclusive"), GATE);
      const key = `ghp_${"a1B2".repeat(9)}`;
      const w = world(
        flow,
        { "@claude": CLAUDE },
        { files: { "AGENTS.md": `Never commit ${key}\n` } },
      );
      const lines = await w.run("--run-id", "r");
      expect(lines.find(({ event }) => event === "rules.read")).toMatchObject({
        notes: [{ note: "secret", path: "AGENTS.md" }],
      });
      expect(JSON.stringify(lines)).not.toContain(key);
      await w.capture("r");
      const refused = await w.replay("r", "full", "--yes");
      expect(refused.code).toBe(1);
      expect(refused.err + refused.out).toContain("--allow-raw");
    }, 120_000);
  });
} else {
  describe.skip("the repository's rules (needs FCK_SANDBOX_IT=mac)", () => {
    it("runs with FCK_SANDBOX_IT", () => undefined);
  });
}
