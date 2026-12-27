/**
 * `fcktory run` when a quota runs out (docs/design/m4-quota-switch.md §5, §9), in real Mac
 * boxes with FCK_SANDBOX_IT=mac: a fake claude and codex, the real driver, broker, ledger and
 * CLI. A file tells each fake whether its quota is spent. No model, no real login.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { afterAll, describe, expect, it } from "vitest";
import { par, seq, step } from "../../src/ir/dsl.ts";
import type { Flow, StepDef } from "../../src/ir/types.ts";
import type { DurableEvent } from "../../src/schema/types.ts";
import { bellsLayer } from "../../src/store/events.ts";
import { layer as sqlLayer } from "../../src/store/sql.ts";
import { fakeInstall } from "../sandbox/codex/fake.ts";
import { logOf } from "../support/stage.ts";

const BIN = join(import.meta.dirname, "../../bin/fcktory.ts");
const EMPTY = { type: "object", properties: {}, required: [], additionalProperties: false };

/**
 * Both fakes. While the file `spent` is beside it, it says its quota is out: claude until the
 * Unix second the file holds, codex with no time, as the real one. Else it submits.
 */
const fake = (dir: string) => `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const argv = process.argv.slice(2);
const codex = argv.includes("exec");
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
let server;
if (codex) {
  const config = fs.readFileSync(process.env.CODEX_HOME + "/config.toml", "utf8");
  const field = (name) => JSON.parse(config.match(new RegExp("^" + name + " = (.*)$", "m"))[1]);
  server = { command: field("command"), args: field("args"), env: { FCK_BROKER_TOKEN: config.match(/FCK_BROKER_TOKEN = "([^"]+)"/)[1] } };
} else {
  server = Object.values(JSON.parse(fs.readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8")).mcpServers)[0];
}
process.stdin.resume();
process.stdin.on("end", () => {
  const spent = ${JSON.stringify(dir)} + "/spent";
  const resetsAt = fs.existsSync(spent) ? Number(fs.readFileSync(spent, "utf8")) : 0;
  if (codex) out({ type: "thread.started", thread_id: "t" });
  if (codex && resetsAt > 0) {
    out({ type: "turn.failed", error: { message: "You've hit your usage limit." } });
    process.exit(1);
  }
  if (!codex) {
    const status = resetsAt * 1000 > Date.now() ? "rejected" : "allowed";
    out({ type: "rate_limit_event", rate_limit_info: { status, rateLimitType: "five_hour", resetsAt: resetsAt || Math.floor(Date.now() / 1000) + 3600 } });
    if (status === "rejected") {
      out({ type: "result", subtype: "success", is_error: true, api_error_status: 429, usage: {} });
      process.exit(1);
    }
  }
  const item = { type: "mcp_tool_call", server: "fck", tool: "submit_done" };
  if (codex) out({ type: "item.started", item });
  const bridge = spawn(server.command, server.args, { env: server.env, stdio: ["pipe", "pipe", "inherit"] });
  const send = (m) => bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
  bridge.stdout.on("data", (d) => {
    if (!String(d).includes('"id":2')) return;
    bridge.stdin.end();
    if (codex) { out({ type: "item.completed", item }); out({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } }); }
    else out({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.001, usage: { input_tokens: 10, output_tokens: 5 } });
    process.exit(0);
  });
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake", version: "1" } } });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: "submit_done", arguments: {} } });
});
`;

const ai = (id: string, role: string, station = "forge", workspace = "readonly") =>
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
    portJsonSchemas: { done: EMPTY },
    timeoutMs: 60_000,
  } as StepDef);
const GATE = step({
  kind: "gate",
  id: "gate",
  label: "gate",
  station: "control_tower",
  portJsonSchemas: { approve: EMPTY },
});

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

  /** One case's fakes, repo and state, and the CLI run on them, once and again. */
  const world = (flow: Flow, names: ReadonlyArray<string>, cast: object) => {
    const root = temp(join(tmpdir(), "fck-quota-"));
    // Its runs claim their store here, apart from the other cases'.
    const childTmp = temp("/tmp/fckqt-");
    const node = realpathSync(process.execPath);
    const at = (...path: ReadonlyArray<string>) => join(root, ...path);
    mkdirSync(at("claude"));
    writeFileSync(at("claude", "claude.cjs"), `#!${node}\n${fake(at("claude"))}`, { mode: 0o755 });
    fakeInstall(at("codex"), {}, { node, script: fake(at("codex")), box: at("codex") });
    mkdirSync(at("codex-home"));
    writeFileSync(at("codex-home", ".fcktory-codex-home"), "");
    writeFileSync(at("codex-home", "auth.json"), '{"stand":"in"}', { mode: 0o600 });
    mkdirSync(at("repo"));
    writeFileSync(at("repo", "README.md"), "x\n");
    writeFileSync(at("token"), `sk-ant-oat01-fake${"0".repeat(32)}\n`, { mode: 0o600 });
    const spec = (quota?: object) => {
      writeFileSync(
        at("spec.json"),
        JSON.stringify({
          flow,
          cast,
          policy: { visibility: "private", reviewIndependence: "context" },
          repo: "repo",
          instructions: Object.fromEntries(names.map((name) => [name, name])),
          claude: { mounts: [{ host: at("claude") }], tools: ["Read"], maxTurns: 4 },
          ...(quota === undefined ? {} : { quota }),
        }),
      );
      return at("spec.json");
    };
    const broker = temp("/tmp/fcq-");
    const run = (args: ReadonlyArray<string>) => {
      const given = {
        "state-dir": at("state"),
        "broker-dir": broker,
        driver: "mac",
        claude: at("claude", "claude.cjs"),
        "token-file": at("token"),
        "codex-dir": at("codex"),
        "codex-home": at("codex-home"),
        "lease-ms": "2000",
      };
      const flags = Object.entries(given).flatMap(([k, v]) => [`--${k}`, v]);
      const child = spawn(process.execPath, [BIN, "run", ...flags, ...args], {
        env: { ...process.env, TMPDIR: childTmp },
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.push(child);
      const said = { out: "", err: "" };
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (said.out += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (said.err += chunk));
      const ended = new Promise<number | string>((resolve) =>
        child.on("close", (code, signal) => resolve(code ?? signal!)),
      );
      return { said, ended, kill: () => child.kill("SIGKILL") };
    };
    const db = at("state", "control", "factory.db");
    const log = (): Promise<ReadonlyArray<DurableEvent>> =>
      existsSync(db)
        ? Effect.runPromise(logOf("q").pipe(Effect.provide(Layer.merge(sqlLayer(db), bellsLayer))))
        : Promise.resolve([]);
    return {
      spec,
      run,
      log,
      state: at("state"),
      /** The quota of `cli` is out for `seconds`, or there again. */
      spend: (cli: "claude" | "codex", seconds: number | undefined) =>
        seconds === undefined
          ? rmSync(at(cli, "spent"), { force: true })
          : writeFileSync(at(cli, "spent"), String(Math.floor(Date.now() / 1000) + seconds)),
    };
  };
  const starts = (log: ReadonlyArray<DurableEvent>) =>
    log.flatMap((e) =>
      e.type === "node.started" && e.execId !== undefined
        ? [[e.nodeId, e.data.binding?.vendor]]
        : [],
    );
  const until = async (what: string, done: () => boolean | Promise<boolean>) => {
    for (const from = Date.now(); !(await done());) {
      if (Date.now() - from > 60_000) throw new Error(`no ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const HOURS = 3600;

  describe("fcktory run when a quota runs out, in real Mac boxes", () => {
    it("switches to the fallback, says so, and goes on to the Gate", async () => {
      const w = world(seq(ai("impl", "@dev", "forge", "write_exclusive"), GATE), ["impl"], {
        "@dev": { ...CLAUDE, fallback: CODEX },
      });
      w.spend("claude", 10 * HOURS);
      const run = w.run(["--spec", w.spec(), "--run-id", "q"]);
      expect(await run.ended, run.said.err).toBe(0);
      expect(run.said.out).toMatch(
        /^切り替え: impl を anthropic\/claude-haiku-5-5 から openai\/gpt-6-luna に替えて始めました（理由: 利用枠切れ、回復予定 /m,
      );
      expect(run.said.out).toMatch(/^run\.result: runId=q status=waiting_gate /m);
      const log = await w.log();
      expect(starts(log)).toEqual([
        ["impl", "anthropic"],
        ["impl", "openai"],
      ]);
      expect(log[0]!.data).toMatchObject({
        quota: { switchAfterMs: 900_000, waitUpToMs: 18_000_000, onMissing: "proceed" },
      });
    }, 120_000);

    it("stops with 75, says how to go on, and does so by the settings on record", async () => {
      const w = world(ai("impl", "@dev"), ["impl"], { "@dev": CLAUDE });
      w.spend("claude", 12);
      const first = w.run(["--spec", w.spec({ waitUpToMinutes: 0 }), "--run-id", "q"]);
      expect(await first.ended, first.said.err).toBe(75);
      const [stop, how, note] = first.said.out.slice(first.said.out.indexOf("中断")).split("\n");
      expect(stop).toMatch(
        /^中断: run=q impl は anthropic\/claude-haiku-5-5 の利用枠切れ（回復予定 /,
      );
      expect(how).toBe(`      続けるには: fcktory run --resume=q --state-dir ${w.state}`);
      expect(note).toContain("合格に数えていません");
      expect(first.said.out).toMatch(/^run\.result: runId=q status=suspended /m);
      expect(first.said.err).toBe("");
      // Still out: the same again, though the log has it already, and nothing was started.
      const before = (await w.log()).length;
      w.spend("claude", undefined);
      const other = w.spec({ waitUpToMinutes: 300 });
      const again = w.run(["--spec", other, "--resume", "q"]);
      const code = await again.ended;
      expect(again.said.out).toMatch(/^設定: 記録された設定で続けます.*waitUpToMinutes=0 /m);
      if (code === 75) {
        expect(again.said.out).toMatch(/^中断: /m);
        expect(await w.log()).toHaveLength(before);
        await new Promise((resolve) => setTimeout(resolve, 13_000));
        const last = w.run(["--spec", w.spec({ waitUpToMinutes: 0 }), "--resume", "q", "--json"]);
        expect(await last.ended, last.said.err).toBe(0);
        expect(last.said.out).toContain('"status":"completed"');
        expect(last.said.out).not.toContain("quota.recorded");
      } else expect(code, again.said.err).toBe(0);
      expect(starts(await w.log())).toHaveLength(2);
    }, 120_000);

    it("goes on to the Gate without a review nobody can take over, and says so", async () => {
      const reviews = par(
        {
          a: ai("review_a", "@claude", "council_room"),
          b: ai("review_b", "@codex", "council_room"),
        },
        { join: "allSettled" },
      );
      const w = world(
        seq(ai("impl", "@claude", "forge", "write_exclusive"), reviews, GATE),
        ["impl", "review_a", "review_b"],
        { "@claude": CLAUDE, "@codex": CODEX },
      );
      w.spend("codex", 1);
      const run = w.run(["--spec", w.spec(), "--run-id", "q"]);
      expect(await run.ended, run.said.err).toBe(0);
      expect(run.said.out.match(/^欠け: .*$/gm)).toEqual([
        expect.stringMatching(
          /^欠け: review_b（.*） は openai\/gpt-6-luna の利用枠切れ（回復時刻は不明）のため欠けました。残りの審査で進みます。この審査は合格に数えていません。$/,
        ),
      ]);
      expect(run.said.out).toMatch(/^gate\.opened: .*欠けた審査=\[次の 1 件は.*review_b/m);
      const opened = (await w.log()).find((e) => e.type === "gate.opened");
      expect(opened?.data).toMatchObject({ missing: { parts: [{ nodeId: "review_b" }] } });
    }, 120_000);

    it("takes a run back that was killed right after it stopped", async () => {
      const w = world(ai("impl", "@dev"), ["impl"], { "@dev": CLAUDE });
      w.spend("claude", 8);
      const first = w.run(["--spec", w.spec({ waitUpToMinutes: 0 }), "--run-id", "q"]);
      await until("suspension", async () => (await w.log()).some((e) => e.type === "run.held"));
      first.kill();
      expect(["SIGKILL", 75]).toContain(await first.ended);
      await new Promise((resolve) => setTimeout(resolve, 9000));
      w.spend("claude", undefined);
      const next = w.run(["--spec", w.spec(), "--resume", "q"]);
      expect(await next.ended, next.said.err).toBe(0);
      expect(next.said.out).toMatch(/status=completed/);
      expect(starts(await w.log())).toHaveLength(2);
    }, 120_000);

    it("takes a run back that was killed while it waited, and says again what for", async () => {
      const w = world(ai("impl", "@dev"), ["impl"], { "@dev": CLAUDE });
      w.spend("claude", 80);
      const first = w.run(["--spec", w.spec(), "--run-id", "q"]);
      await until("wait", () => first.said.out.includes("待機: run=q impl は "));
      first.kill();
      expect(await first.ended).toBe("SIGKILL");
      w.spend("claude", undefined);
      const next = w.run(["--spec", w.spec(), "--resume", "q"]);
      expect(await next.ended, next.said.err).toBe(0);
      expect(next.said.out.match(/^待機: run=q impl は .*（回復予定 .*）$/gm)).toHaveLength(1);
      expect(next.said.out).toMatch(/status=completed/);
      // Never started before its quota was back.
      const log = await w.log();
      const cut = log.find((e) => e.type === "node.failed")!;
      const [, second] = log.filter((e) => e.type === "node.started");
      expect(second!.ts).toBeGreaterThanOrEqual(
        (cut.data as { quota: { resumeAt: number } }).quota.resumeAt,
      );
    }, 180_000);
  });
} else {
  describe.skip("fcktory run when a quota runs out (needs FCK_SANDBOX_IT=mac)", () => {
    it("runs with FCK_SANDBOX_IT", () => undefined);
  });
}
