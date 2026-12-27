/**
 * `fcktory run` with branches side by side (docs/design/m4-parallel.md §1, 1b-3), in real
 * Mac boxes with FCK_SANDBOX_IT=mac: a fake claude, codex and agy, the real driver, broker
 * and CLI. Each fake says it began and waits for the test's word before it submits, so two
 * that both began before either was let go did run at once. No model, no real login. A map
 * over the files an AI changed (§12, 1b-4) runs its items the same way.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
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
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { afterAll, describe, expect, it } from "vitest";
import { map, par, seq, step } from "../../src/ir/dsl.ts";
import type { Flow, StepDef } from "../../src/ir/types.ts";
import type { DurableEvent } from "../../src/schema/types.ts";
import { bellsLayer } from "../../src/store/events.ts";
import { layer as sqlLayer } from "../../src/store/sql.ts";
import { fakeAgy } from "../sandbox/agy/fake.ts";
import { fakeInstall } from "../sandbox/codex/fake.ts";
import { logOf } from "../support/stage.ts";

const BIN = join(import.meta.dirname, "../../bin/fcktory.ts");
const EMPTY = { type: "object", properties: {}, required: [], additionalProperties: false };
const ANSWER = {
  type: "object",
  properties: { said: { type: "string" }, read: { type: "string" } },
  required: ["said", "read"],
  additionalProperties: false,
};

/**
 * All three fakes. The prompt's first line of one word names the node (agy's begins with the
 * factory's own). It reports a tool use, waits for the
 * file `go-<node>` (read-only in the box), and submits its name and the names it was told
 * of. It ignores SIGTERM: a loser ends only when it is killed. An item of a map adds its key,
 * out of the prompt, to its name; the node `w` changes three files.
 */
const fake = (dir: string) => `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const argv = process.argv.slice(2);
const codex = argv.includes("exec");
const agy = argv.includes("acp");
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
let server;
if (agy) {
  // Told in session/new.
} else if (codex) {
  const config = fs.readFileSync(process.env.CODEX_HOME + "/config.toml", "utf8");
  const field = (name) => JSON.parse(config.match(new RegExp("^" + name + " = (.*)$", "m"))[1]);
  server = { command: field("command"), args: field("args"), env: { FCK_BROKER_TOKEN: config.match(/FCK_BROKER_TOKEN = "([^"]+)"/)[1] } };
} else {
  server = Object.values(JSON.parse(fs.readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8")).mcpServers)[0];
}
const MARK = "conversation-of-" + "impl";
/** What a box starts with: whether the mark is in any file of its own or its prompt, and who it is. */
const look = (prompt) => {
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const path = dir + "/" + e.name;
      if (e.isDirectory()) walk(path);
      else if (e.isFile()) files.push(fs.readFileSync(path, "latin1"));
    }
  };
  for (const dir of [process.env.HOME, process.env.CODEX_HOME, process.env.TMPDIR, process.cwd()])
    if (dir) walk(dir);
  return {
    marked: files.some((text) => text.includes(MARK)),
    told: prompt.includes(MARK),
    files: files.length,
    work: agy ? prompt.match(/files are in \`([^\`]+)\`/)[1] : process.cwd(),
    session: argv.includes("--session-id") ? argv[argv.indexOf("--session-id") + 1] : "none",
    resumes: argv.some((arg) => /resume|continue/.test(arg)),
    token: server.env.FCK_BROKER_TOKEN,
  };
};
let prompt = "";
process.on("SIGTERM", () => {});
const rpc = (m) => out({ jsonrpc: "2.0", ...m });
const update = (u) => rpc({ method: "session/update", params: { sessionId: "s", update: u } });
let promptId, allowed;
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
  const own = prompt.match(/## Your item[^]*?\`\`\`json\\n(.*)\\n/);
  const key = own === null ? "" : "_" + JSON.parse(own[1])[0].key.replace(/\\W/g, "_");
  const node = prompt.match(/^\\w+$/m)[0] + key;
  // An account whose use is known may run more than one AI at a time (m2-contract §17).
  if (!codex && !agy) out({ type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.1, resetsAt: Math.floor(Date.now() / 1000) + 3600 } });
  if (node === "w") {
    fs.mkdirSync("src");
    fs.writeFileSync("src/a b.ts", "1\\n");
    fs.writeFileSync("src/n\\nl.ts", "2\\n");
    fs.rmSync("README.md");
  }
  const read = [...new Set([...prompt.matchAll(/said-by-(\\w+)/g)].map((m) => m[1]))].sort().join(" ");
  const seen = node === "impl" || node === "review" ? look(prompt) : undefined;
  if (node === "impl") {
    // Its conversation, and notes for whoever comes next: in its HOME, its TMPDIR, its output.
    for (const dir of [process.env.HOME, process.env.CODEX_HOME, process.env.TMPDIR].filter(Boolean))
      for (const name of ["AGENTS.md", "CLAUDE.md", "history.jsonl", "sessions/1.jsonl", ".claude/projects/p/1.jsonl", ".claude/CLAUDE.md", "memories/m.md"]) {
        fs.mkdirSync(require("node:path").dirname(dir + "/" + name), { recursive: true });
        fs.writeFileSync(dir + "/" + name, MARK);
      }
    if (agy) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: MARK } });
    else if (codex) for (const type of ["reasoning", "agent_message"]) out({ type: "item.completed", item: { type, text: MARK } });
    else out({ type: "assistant", message: { id: "m0", content: [{ type: "text", text: MARK }], usage: { input_tokens: 1 } } });
    seen.planted = look(prompt).marked;
  }
  const item = { type: "mcp_tool_call", server: "fck", tool: "submit_done" };
  const call = { toolCallId: "c", name: "mcp_fck_submit_done", kind: "other" };
  if (agy) {
    // In the order the real one tells it (2026-12-23).
    update({ sessionUpdate: "tool_call", status: "in_progress", ...call });
    update({ sessionUpdate: "tool_call_update", status: "pending", ...call });
    const answer = new Promise((resolve) => (allowed = resolve));
    rpc({ id: 100, method: "session/request_permission", params: { sessionId: "s", toolCall: call, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } });
    if (!(await answer)) process.exit(4);
    update({ sessionUpdate: "tool_call_update", status: "in_progress", ...call });
  } else if (codex) { out({ type: "thread.started", thread_id: "t" }); out({ type: "item.started", item }); }
  else out({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", name: "Read", input: { file_path: "x" } }], usage: { input_tokens: 10 } } });
  while (!fs.existsSync(${JSON.stringify(dir)} + "/go-" + node)) await new Promise((done) => setTimeout(done, 50));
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
  send({ id: 2, method: "tools/call", params: { name: "submit_done", arguments: { said: "said-by-" + node, read: seen === undefined ? read : JSON.stringify({ ...seen, token: undefined, key: require("node:crypto").createHash("sha256").update(seen.token).digest("hex") }) } } });
};
`;

/** A check of one item: says which it was given, and whether its file is there. */
const ITEM_CHECK = `
const item = process.env.FCK_ITEM;
if (item === undefined) process.exit(1);
console.log(JSON.stringify([item, require("node:fs").existsSync(item)]));
`;

const ai = (
  id: string,
  role: "@claude" | "@codex" | "@agy",
  workspace = "readonly",
  station = "forge",
) =>
  step({
    kind: "ai",
    id,
    executorId: id,
    executorDigest: id,
    label: id,
    station,
    role,
    workspace,
    inputJsonSchema: EMPTY,
    portJsonSchemas: { done: ANSWER },
    timeoutMs: 60_000,
  } as StepDef);

if (process.env.FCK_SANDBOX_IT === "mac") {
  const roots: Array<string> = [];
  const children: Array<ChildProcess> = [];
  const temp = (prefix: string) => {
    const dir = realpathSync(mkdtempSync(prefix));
    roots.push(dir);
    return dir;
  };
  // Its runs claim their stores here, apart from the other tests'.
  const childTmp = temp("/tmp/fckpt-");
  afterAll(async () => {
    for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 300));
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  const start = (flow: Flow, names: ReadonlyArray<string>, policy: object = {}) => {
    const root = temp(join(tmpdir(), "fck-par-"));
    const node = realpathSync(process.execPath);
    const at = (...path: ReadonlyArray<string>) => join(root, ...path);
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
    // agy's files are told of by their real path: here its runs' state is under another.
    const usesAgy = JSON.stringify(flow).includes('"@agy"');
    symlinkSync(root, at("alias"));
    mkdirSync(at("repo"));
    writeFileSync(at("repo", "README.md"), "x\n");
    writeFileSync(at("repo", "item.cjs"), ITEM_CHECK);
    writeFileSync(at("token"), `sk-ant-oat01-fake${"0".repeat(32)}\n`, { mode: 0o600 });
    const subscription = { accountId: "owner", authProfile: "subscription" };
    writeFileSync(
      at("spec.json"),
      JSON.stringify({
        flow,
        cast: {
          "@claude": {
            ...subscription,
            vendor: "anthropic",
            cli: "claude",
            model: "claude-haiku-5-5",
          },
          "@codex": { ...subscription, vendor: "openai", cli: "codex", model: "gpt-6-luna" },
          ...(usesAgy
            ? {
                "@agy": {
                  ...subscription,
                  vendor: "google",
                  cli: "agy",
                  model: "gemini-4-hydrogen",
                },
              }
            : {}),
        },
        policy: { visibility: "private", ...policy },
        repo: "repo",
        instructions: Object.fromEntries(names.map((name) => [name, name])),
        claude: { mounts: [{ host: at("claude") }], tools: ["Read"], maxTurns: 4 },
      }),
    );
    const args = {
      spec: at("spec.json"),
      "run-id": "p",
      "state-dir": usesAgy ? at("alias", "state") : at("state"),
      "broker-dir": temp("/tmp/fcp-"),
      driver: "mac",
      claude: at("claude", "claude.cjs"),
      "token-file": at("token"),
      "codex-dir": at("codex"),
      "codex-home": at("codex-home"),
      ...(usesAgy ? { "agy-dir": at("agy"), "agy-home": at("agy-home") } : {}),
    };
    const child = spawn(
      process.execPath,
      [BIN, "run", "--json", ...Object.entries(args).flatMap(([k, v]) => [`--${k}`, v])],
      { env: { ...process.env, TMPDIR: childTmp }, stdio: ["ignore", "pipe", "pipe"] },
    );
    children.push(child);
    let said = "";
    for (const stream of [child.stdout, child.stderr])
      stream.setEncoding("utf8").on("data", (chunk: string) => (said += chunk));
    const db = at("state", "control", "factory.db");
    const log = (): Promise<ReadonlyArray<DurableEvent>> =>
      existsSync(db)
        ? Effect.runPromise(logOf("p").pipe(Effect.provide(Layer.merge(sqlLayer(db), bellsLayer))))
        : Promise.resolve([]);
    /** The log, once `done` holds for it. */
    const until = async (what: string, done: (log: ReadonlyArray<DurableEvent>) => boolean) => {
      for (const from = Date.now(); ;) {
        const now = await log();
        if (done(now)) return now;
        if (child.exitCode !== null || Date.now() - from > 60_000)
          throw new Error(`no ${what}: ${now.map((e) => `${e.type}:${e.nodeId}`).join()} ${said}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    /** Once the fake itself said it began: the claim writes one activity, the box the next. */
    const began = (name: string) =>
      until(
        `${name} in its box`,
        (now) => now.filter((e) => e.type === "actor.activity" && e.nodeId === name).length > 1,
      );
    return {
      began,
      until,
      log,
      go: (name: string) => {
        for (const dir of ["claude", "codex", "agy"]) writeFileSync(at(dir, `go-${name}`), "");
      },
      exited: new Promise<void>((resolve) => child.on("close", () => resolve())),
      said: () => said,
      agyHome: () => readdirSync(at("agy-home")).toSorted(),
      /** The processes of the run's boxes that run one of the fakes. */
      boxes: (cli: "claude" | "codex" | "agy") =>
        execFileSync("ps", ["-axo", "command"], { encoding: "utf8" })
          .split("\n")
          .filter((line) => line.includes(at(cli)) && !line.includes("--state-dir")),
    };
  };

  /** Where an event of a node is in the log. */
  const at = (log: ReadonlyArray<DurableEvent>, type: string, nodeId: string) => {
    const found = log.findIndex((e) => e.type === type && e.nodeId === nodeId);
    expect(found, `${type}:${nodeId}`).toBeGreaterThanOrEqual(0);
    return found;
  };
  const answers = (log: ReadonlyArray<DurableEvent>) =>
    Object.fromEntries(
      log.flatMap((e) =>
        e.type === "exec.sealing" ? [[e.nodeId, (e.data.output as { read: string }).read]] : [],
      ),
    );

  describe("fcktory run with branches side by side, in real Mac boxes", () => {
    it("runs claude and codex at once, two codex in turn, and tells what follows all of it", async () => {
      const flow = seq(
        par({ a: ai("a", "@claude"), b: ai("b", "@codex"), c: ai("c", "@codex") }, { join: "all" }),
        ai("z", "@claude"),
      );
      const run = start(flow, ["a", "b", "c", "z"]);
      await run.began("a");
      // Both are in their boxes, and neither was let go: they run at once.
      const both = await run.began("b");
      expect(both.filter((e) => e.type === "exec.sealing")).toEqual([]);
      expect([run.boxes("claude").length > 0, run.boxes("codex").length > 0]).toEqual([true, true]);
      run.go("b");
      const third = await run.began("c");
      // c waited unclaimed for the HOME, and a still runs.
      expect(at(third, "node.completed", "b")).toBeLessThan(at(third, "node.queued", "c"));
      expect(third.some((e) => e.type === "exec.sealing" && e.nodeId === "a")).toBe(false);
      for (const name of ["c", "a", "z"]) run.go(name);
      await run.exited;
      expect(run.said()).toContain('"status":"completed"');
      const log = await run.log();
      // c began after b had answered, and was told nothing of it.
      expect(answers(log)).toEqual({ a: "", b: "", c: "", z: "a b c" });
      expect(log.filter((e) => e.type === "node.failed")).toEqual([]);
      expect([run.boxes("claude"), run.boxes("codex")]).toEqual([[], []]);
    }, 120_000);

    it.each([
      ["claude", "codex"],
      ["codex", "claude"],
    ] as const)(
      "%s wins an any-join: the box of %s is gone before what follows, on the loser's CLI, begins",
      async (winner, loser) => {
        const flow = seq(
          par({ w: ai("w", `@${winner}`), l: ai("l", `@${loser}`) }, { id: "P", join: "any" }),
          ai("z", `@${loser}`),
        );
        const run = start(flow, ["w", "l", "z"]);
        await run.began("w");
        await run.began("l");
        const [theirs] = [run.boxes(loser)];
        expect(theirs.length).toBeGreaterThan(0);
        run.go("w");
        const log = await run.began("z");
        // z's own box is the loser's CLI too; the winner's has ended, one box is left.
        expect(run.boxes(winner)).toEqual([]);
        expect(run.boxes(loser)).toHaveLength(theirs.length);
        const cancelled = log.filter((e) => e.type === "node.failed");
        expect(cancelled.map((e) => [e.nodeId, e.data])).toEqual([["l", { failure: "cancelled" }]]);
        expect(at(log, "node.failed", "l")).toBeLessThan(at(log, "join.resolved", "P"));
        expect(at(log, "join.resolved", "P")).toBeLessThan(at(log, "node.queued", "z"));
        run.go("z");
        await run.exited;
        expect(run.said()).toContain('"status":"completed"');
        expect(answers(await run.log())).toEqual({ w: "", z: "w" });
        expect([run.boxes("claude"), run.boxes("codex")]).toEqual([[], []]);
      },
      120_000,
    );

    it.each(["claude", "codex", "agy"] as const)(
      "%s reviews what %s made, when the policy lets it, in a context of its own",
      async (cli) => {
        const flow = seq(
          ai("impl", `@${cli}`, "write_exclusive"),
          ai("review", `@${cli}`, "readonly", "council_room"),
          step({
            kind: "gate",
            id: "gate",
            label: "gate",
            station: "control_tower",
            portJsonSchemas: { approve: EMPTY },
          }),
        );
        const run = start(flow, ["impl", "review"], { reviewIndependence: "context" });
        for (const name of ["impl", "review"]) run.go(name);
        await run.exited;
        expect(run.said()).toContain('"status":"waiting_gate"');
        const log = await run.log();
        type Seen = Record<string, unknown>;
        const [impl, review] = ["impl", "review"].map(
          (name) => JSON.parse(answers(log)[name]!) as Seen,
        );
        // The look finds what impl left, and the review's finds none of it.
        expect(impl).toMatchObject({ marked: false, told: false, planted: true });
        expect(review).toMatchObject({ marked: false, told: false, resumes: false });
        expect(review!.files).toBeGreaterThan(0);
        // codex and agy are given no id to run under; claude's is told, and new each time.
        const id = cli === "claude" ? /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/ : /^none$/;
        for (const seen of [impl, review]) expect(seen!.session).toMatch(id);
        for (const own of ["work", "key", ...(cli === "claude" ? ["session"] : [])])
          expect(review![own], own).not.toBe(impl![own]);
        const execs = log.flatMap((e) => (e.type === "node.started" && e.execId ? [e.execId] : []));
        expect(new Set(execs).size).toBe(2);
        // Whoever approves is told, in the record and on the terminal.
        const vendor = { claude: "anthropic", codex: "openai", agy: "google" }[cli];
        const opened = log.find((e) => e.type === "gate.opened");
        expect(opened?.data).toMatchObject({ sharedVendors: [vendor] });
        expect(run.said()).toContain(`"sharedVendors":["${vendor}"]`);
        expect(run.boxes(cli)).toEqual([]);
        // Nothing of either run is left in agy's HOME.
        if (cli === "agy") expect(run.agyHome()).toEqual([".fcktory-agy-home", ".gemini"]);
      },
      120_000,
    );

    it("lets claude and agy work at once, then codex review, up to the Gate", async () => {
      const flow = seq(
        par({ a: ai("a", "@claude"), g: ai("g", "@agy") }, { join: "all" }),
        ai("r", "@codex", "readonly", "council_room"),
        step({
          kind: "gate",
          id: "gate",
          label: "gate",
          station: "control_tower",
          portJsonSchemas: { approve: EMPTY },
        }),
      );
      const run = start(flow, ["a", "g", "r"]);
      await run.began("a");
      const both = await run.began("g");
      expect(both.filter((e) => e.type === "exec.sealing")).toEqual([]);
      expect(run.boxes("agy").length).toBeGreaterThan(0);
      for (const name of ["a", "g", "r"]) run.go(name);
      await run.exited;
      expect(run.said()).toContain('"status":"waiting_gate"');
      expect(answers(await run.log())).toEqual({ a: "", g: "", r: "a g" });
      expect(run.boxes("agy")).toEqual([]);
    }, 120_000);

    it("runs a map over the files an AI changed, two at a time, each told of its own alone", async () => {
      const flow = seq(
        ai("w", "@claude", "write_exclusive"),
        map(
          { sourceId: "changed_files" },
          seq(
            ai("m", "@claude"),
            step({
              kind: "tool",
              id: "t",
              checkId: "item",
              command: ["node", "item.cjs"],
              label: "t",
              station: "lab_fast",
              exitCodePortMap: { "0": "pass", "1": "fail" },
              covers: ["item"],
              timeoutMs: 30_000,
            }),
          ),
          { id: "M", keySelectorId: "path", maxItems: 3, maxConcurrent: 2 },
        ),
        ai("z", "@claude"),
      );
      const keys = ["README.md", "src/a b.ts", "src/n\nl.ts"];
      const names = ["m_README_md", "m_src_a_b_ts", "m_src_n_l_ts"];
      const keyOf = (e: DurableEvent) => {
        const seg = e.scope[0];
        return seg?.kind === "map" ? seg.key : undefined;
      };
      const run = start(flow, ["w", "m", "z"]);
      const item = (key: string) =>
        run.until(
          `${key} in its box`,
          (now) => now.filter((e) => e.type === "actor.activity" && keyOf(e) === key).length > 1,
        );
      run.go("w");
      await item(keys[0]!);
      const both = await item(keys[1]!);
      expect(both.flatMap((e) => (e.type === "map.expanded" ? [e.data.keys] : []))).toEqual([keys]);
      // Two are in their boxes, neither let go, and the third waits for a slot.
      expect(both.filter((e) => e.type === "exec.sealing").map((e) => e.nodeId)).toEqual(["w"]);
      expect(both.filter((e) => keyOf(e) === keys[2])).toEqual([]);
      run.go(names[1]!);
      const third = await item(keys[2]!);
      expect(third.some((e) => e.type === "exec.sealing" && keyOf(e) === keys[0])).toBe(false);
      for (const name of [names[2]!, names[0]!, "z"]) run.go(name);
      await run.exited;
      expect(run.said()).toContain('"status":"completed"');
      const log = await run.log();
      const said = log.flatMap((e) =>
        e.type === "exec.sealing" ? [[keyOf(e) ?? e.nodeId, e.data.output]] : [],
      );
      // Each knew its own key, and no item was told another's answer.
      expect(Object.fromEntries(said)).toEqual({
        w: { said: "said-by-w", read: "" },
        ...Object.fromEntries(
          keys.map((key, i) => [key, { said: `said-by-${names[i]}`, read: "w" }]),
        ),
        z: { said: "said-by-z", read: [...names, "w"].join(" ") },
      });
      // Every item's check ran on its own key, over one tree.
      const reports = log.flatMap((e) =>
        e.type === "artifact.created" && e.nodeId === "t"
          ? [[keyOf(e), JSON.parse(readFileSync(new URL(e.data.artifact.uri), "utf8"))]]
          : [],
      );
      expect(Object.fromEntries(reports)).toEqual({
        [keys[0]!]: [keys[0], false],
        [keys[1]!]: [keys[1], true],
        [keys[2]!]: [keys[2], true],
      });
      expect(run.boxes("claude")).toEqual([]);
    }, 120_000);
  });
} else {
  describe.skip("fcktory run with branches side by side (needs FCK_SANDBOX_IT=mac)", () => {
    it("runs with FCK_SANDBOX_IT", () => undefined);
  });
}
