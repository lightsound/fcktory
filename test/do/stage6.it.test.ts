/**
 * End-to-end live integration tests for `fcktory do start / answer / resume / status` over real
 * sandbox boxes with a scripted fake CLI (no real model, no real login).
 *
 * Runs with FCK_SANDBOX_IT=mac or FCK_SANDBOX_IT=linux (skipped otherwise).
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { BIN, logOf, realParts, until } from "../support/cli-child.ts";

const PLATFORM = process.env.FCK_SANDBOX_IT;
const TOKEN = `sk-ant-oat01-fake${randomBytes(16).toString("hex")}`;

/** Scripted fake claude reading `<controlFile>` to decide impl/investigate/check/judge/quota behavior. */
const fakeDoClaude = (node: string, controlFile: string) => `#!${node}
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const argv = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8"));
const server = Object.values(config.mcpServers)[0];
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const linger = () => setInterval(() => out({ type: "system", subtype: "busy" }), 1000);
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (prompt += chunk));
process.stdin.on("end", () => {
  const ctrl = JSON.parse(fs.readFileSync(${JSON.stringify(controlFile)}, "utf8"));
  out({ type: "system", subtype: "init" });
  if (typeof ctrl.quotaUntil === "number" && ctrl.quotaUntil * 1000 > Date.now()) {
    out({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: ctrl.quotaUntil },
    });
    out({ type: "result", subtype: "success", is_error: true, api_error_status: 429, usage: {} });
    process.exit(1);
  }
  let toolName = "submit_done";
  let toolArgs = {};
  let look = false;
  if (prompt.includes("あなたはテストを先に作る役です")) {
    if (ctrl.writeCriteriaTest === true) {
      fs.writeFileSync(
        "test/criteria.test.js",
        'const test = require("node:test");\\nconst assert = require("node:assert");\\n' +
          'const { add } = require("../math.js");\\ntest("add 10+20", () => assert.strictEqual(add(10, 20), 30));\\n',
      );
      out({ type: "assistant", message: { id: "m0", content: [{ type: "tool_use", name: "Edit", input: { file_path: "test/criteria.test.js" } }], usage: { input_tokens: 10 } } });
    }
    toolName = "submit_done";
    toolArgs = {
      summary: "合格条件 1 のテストを追加しました",
      tests: [{ criteria: [1], path: "test/criteria.test.js", name: "add が加算結果を返す" }],
      notCovered: [],
    };
  } else if (prompt.includes("あなたは実装役です")) {
    const isWrong = ctrl.wrongAtFirst !== undefined && !ctrl.wrongAtFirst.every((said) => prompt.includes(said));
    fs.writeFileSync("math.js", "exports.add = (a, b) => a " + (isWrong ? "*" : "+") + " b;\\n");
    if (ctrl.look === true) look = true;
    out({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", name: "Edit", input: { file_path: "math.js" } }], usage: { input_tokens: 10 } } });
    toolName = "submit_done";
    toolArgs = { summary: "math.js の add を加算に修正しました" };
  } else if (prompt.includes("あなたは調査役です")) {
    toolName = "submit_done";
    toolArgs = {
      report: "調査報告本文: math.js の 1 行目の add が減算 (a - b) になっているのが原因です。",
      sources: [{ path: "math.js", lines: "1", why: "exports.add = (a, b) => a - b;" }],
      ...(prompt.includes("webSources") ? { webSources: [] } : {}),
    };
  } else if (prompt.includes("あなたは調査の根拠を確かめる役です")) {
    toolName = "submit_approved";
    toolArgs = { note: "math.js の 1 行目を確認しました" };
  } else {
    const ask = ctrl.judge === "ask";
    toolName = ask ? "submit_ask" : "submit_skip";
    toolArgs = { reason: ask ? "重要な変更なので確認してください" : "問題ないため省略します" };
  }
  const bridge = spawn(server.command, server.args, { env: server.env, stdio: ["pipe", "pipe", "inherit"] });
  const send = (m) => bridge.stdin.write(JSON.stringify(m) + "\\n");
  const submit = () => send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: toolName, arguments: toolArgs } });
  let got = "";
  bridge.stdout.on("data", (d) => {
    got += d;
    if (look && got.includes('"id":9') && got.endsWith("\\n")) {
      look = false;
      const said = JSON.parse(got.split("\\n").find((line) => line.includes('"id":9')));
      toolArgs = { summary: said.result.content[0].text };
      return submit();
    }
    if (!got.includes('"id":2')) return;
    bridge.stdin.end();
    out({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.001, usage: { input_tokens: 10, output_tokens: 5 } });
    if (ctrl.submitLinger === true && prompt.includes("あなたは実装役です")) return linger();
    process.exit(0);
  });
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake-do", version: "1" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  if (!look) return submit();
  // As claude 2.1.358 does: the login from the descriptor. Each secret goes in two halves, or the
  // command itself would hold it.
  const login = fs.readFileSync(Number(process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR), "utf8");
  const capabilityFile = server.env.FCK_BROKER_TOKEN_FILE;
  const halves = [login, fs.readFileSync(capabilityFile, "utf8")].map((s) => [s.slice(0, 9), s.slice(9)]);
  const given = Buffer.from(JSON.stringify({ halves, capabilityFile, pids: [process.pid, bridge.pid], lengths: halves.map((h) => h.join("").length) })).toString("base64");
  send({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "run_command", arguments: {
    command: "node look.cjs " + given + " && node --test test/math.test.js > /dev/null && echo tests pass",
  } } });
});
`;

/** What a command finds of the AI's box beside it: its processes' arguments and environment. */
const LOOK = `
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { halves, capabilityFile, pids, lengths } = JSON.parse(Buffer.from(process.argv[2], "base64"));
const perl = 'my $m=pack("i3",1,49,$ARGV[0]); my $b="\\\\0"x(1<<20); my $n=pack("Q",1<<20); my $r=syscall(202,$m,3,$b,$n,0,0); exit 7 if $r!=0; print $b;';
const seen = process.platform === "darwin"
  ? pids.map((pid) => execFileSync("/usr/bin/perl", ["-e", perl, String(pid)], { encoding: "latin1", maxBuffer: 1 << 22 })).join("")
  : fs.readdirSync("/proc").filter((name) => /^[0-9]+$/.test(name)).map((pid) => {
      try { return fs.readFileSync("/proc/" + pid + "/environ", "latin1") + fs.readFileSync("/proc/" + pid + "/cmdline", "latin1"); } catch { return ""; }
    }).join("");
const refused = (path) => { try { fs.readFileSync(path); return false; } catch { return true; } };
console.log(JSON.stringify({
  lengths,
  sawClaude: seen.includes("OAUTH_TOKEN_FILE_DESCRIPTOR=3"),
  sawBridge: seen.includes("FCK_BROKER_TOKEN_FILE="),
  secrets: halves.map((h) => seen.includes(h.join(""))),
  refused: [refused(capabilityFile), refused(capabilityFile.replace("fck-capability", "fck-login"))],
  git: fs.existsSync(".git"),
}));
`;

const git = (cwd: string, args: ReadonlyArray<string>): string =>
  execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      HOME: "/nonexistent",
    },
  });

const repoSettingsFile = (home: string, repoRoot: string): string => {
  const real = realpathSync.native(repoRoot);
  const hash8 = createHash("sha256").update(real).digest("hex").slice(0, 8);
  const clean = basename(real)
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 64);
  return join(home, "repos", `${clean || "repo"}-${hash8}.json`);
};

if (PLATFORM === "mac" || PLATFORM === "linux") {
  const linux = PLATFORM === "linux";
  const parts = realParts(linux, "f6it");
  const { roots, children, tmp } = parts;

  const world = (
    name: string,
    options?: {
      readonly waitUpToMinutes?: number;
      readonly fixes?: ReadonlyArray<unknown>;
      readonly tests?: ReadonlyArray<unknown>;
    },
  ) => {
    const root = linux
      ? mkdtempSync(`/srv/fck/work/do-${name}-`)
      : realpathSync(mkdtempSync(`/tmp/f6-${name}-`));
    roots.push(root);
    if (linux) chmodSync(root, 0o2770);

    const home = join(root, "h");
    const fake = join(root, "fake");
    mkdirSync(fake, { recursive: true });
    chmodSync(fake, 0o2750);
    const node = linux ? "/opt/fck/node/bin/node" : realpathSync(process.execPath);
    const fakeBox = linux ? "/opt/vendors/fake" : fake;
    const controlFile = join(fake, "control.json");
    const setControl = (ctrl: Record<string, unknown>) => {
      writeFileSync(controlFile, JSON.stringify(ctrl));
      chmodSync(controlFile, 0o644);
    };
    setControl({ judge: "skip" });
    writeFileSync(join(fake, "claude.cjs"), fakeDoClaude(node, `${fakeBox}/control.json`), {
      mode: 0o755,
    });

    const repo = join(root, "repo");
    mkdirSync(join(repo, "test"), { recursive: true });
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.name", "Owner"]);
    git(repo, ["config", "user.email", "owner@example.com"]);
    writeFileSync(join(repo, "math.js"), "exports.add = (a, b) => a - b;\n");
    writeFileSync(
      join(repo, "test/math.test.js"),
      'const test = require("node:test");\nconst assert = require("node:assert");\n' +
        'const { add } = require("../math.js");\ntest("adds", () => assert.strictEqual(add(2, 3), 5));\n',
    );
    writeFileSync(join(repo, "look.cjs"), LOOK);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "init"]);

    const tokenFile = join(root, "token");
    writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });

    const binding = {
      vendor: "anthropic",
      cli: "claude",
      accountId: "owner",
      model: "claude-haiku-5-5",
      authProfile: "subscription",
    };
    mkdirSync(join(home, "repos"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(home, "settings.json"),
      JSON.stringify({
        agents: {
          implement: binding,
          testAuthor: binding,
          investigate: binding,
          review: [],
          verify: [],
          check: binding,
          judge: binding,
        },
        machine: { claude: `${fakeBox}/claude.cjs`, tokenFile },
        claude: { mounts: [{ host: fake, box: fakeBox }], tools: ["Read", "Edit"], maxTurns: 4 },
        ...(options?.waitUpToMinutes === undefined
          ? {}
          : { quota: { waitUpToMinutes: options.waitUpToMinutes, switchAfterMinutes: 0 } }),
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      repoSettingsFile(home, repo),
      JSON.stringify({
        visibility: "private",
        tests: options?.tests ?? [{ id: "unit", command: ["node", "--test"] }],
        ...(options?.fixes === undefined ? {} : { fixes: options.fixes }),
      }),
      { mode: 0o600 },
    );

    const runDo = (args: ReadonlyArray<string>) => {
      const child = spawn(process.execPath, [BIN, "do", ...args], {
        env: { ...process.env, FCKTORY_HOME: home, TMPDIR: tmp },
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.push(child);
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
      child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
      const done = new Promise<{
        readonly code: number | null;
        readonly signal: string | null;
        readonly stdout: string;
        readonly stderr: string;
      }>((resolve) =>
        child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr })),
      );
      return { child, done };
    };

    const makePlan = async (req: Record<string, unknown>) => {
      const reqFile = join(root, `req-${randomBytes(3).toString("hex")}.json`);
      writeFileSync(reqFile, JSON.stringify(req));
      const res = await runDo(["plan", "--repo", repo, "--request", reqFile, "--json"]).done;
      expect(res.code, res.stderr).toBe(0);
      return JSON.parse(res.stdout) as {
        readonly planId: string;
        readonly runId: string;
        readonly baseCommitSha: string;
        readonly baseTreeSha: string;
        readonly askBeforeStart: boolean;
      };
    };

    const dbPath = join(home, "state", "control", "factory.db");
    return { root, home, repo, dbPath, setControl, runDo, makePlan };
  };

  describe(`fcktory do live end-to-end (${PLATFORM}, scripted fake CLI)`, () => {
    // The kernel of a Mac shows a user's processes to one another, whatever a profile says: this
    // is what keeps the login and the capability from the commands there (stage 6 ②).
    it(
      "gives the AI commands that see no secret in its processes, and none with commands: false",
      { timeout: 180_000 },
      async () => {
        const w = world("commands");
        w.setControl({ judge: "skip", look: true });
        const request = {
          request: "math.js の add を加算に直して",
          flow: "implement",
          flowReason: "バグ修正",
          criteria: ["add(2, 3) が 5 を返す"],
          start: { ask: false, reason: "小規模" },
          testFirst: { write: false, reason: "小規模" },
        };
        const confirm = { finish: "never" };
        const plan = await w.makePlan({ ...request, overrides: { confirm } });
        const started = await w.runDo(["start", plan.planId, "--json"]).done;
        expect(started.code, started.stderr).toBe(0);
        const submitted = (await logOf(w.dbPath, plan.runId))
          .map((event) => JSON.stringify(event))
          .find((text) => text.includes("tests pass"));
        const summary = /exit code 0 .*?tests pass/.exec(submitted ?? "")?.[0].replaceAll("\\", "");
        const found = JSON.parse(/\{.*\}/.exec(summary ?? "")?.[0] ?? "null");
        expect(found).toEqual({
          lengths: [TOKEN.length, expect.any(Number)],
          sawClaude: !linux,
          sawBridge: !linux,
          secrets: [false, false],
          refused: [true, true],
          git: false,
        });
        expect(found.lengths[1]).toBeGreaterThan(20);

        w.setControl({ judge: "skip" });
        const without = await w.makePlan({ ...request, overrides: { confirm, commands: false } });
        const ended = await w.runDo(["start", without.planId, "--json"]).done;
        expect(ended.code, ended.stderr).toBe(0);
      },
    );

    it(
      "runs start -> judge ask (10) -> wrong --tree & dup start refused -> answer approve -> branch (0)",
      { timeout: 180_000 },
      async () => {
        const w = world("ask");
        w.setControl({ judge: "ask" });
        writeFileSync(join(w.repo, "AGENTS.md"), "Committed rules.\n");
        git(w.repo, ["add", "AGENTS.md"]);
        git(w.repo, ["commit", "-q", "-m", "rules"]);
        writeFileSync(join(w.repo, "AGENTS.md"), "Not committed.\n");
        const plan = await w.makePlan({
          request: "math.js の add を加算に直して",
          flow: "implement",
          flowReason: "バグ修正",
          criteria: ["add(2, 3) が 5 を返す"],
          start: { ask: false, reason: "小規模" },
        });

        const started = await w.runDo(["start", plan.planId, "--json"]).done;
        expect(started.code, started.stderr).toBe(10);
        // Progress lines go to stderr; stdout is clean JSON only.
        expect(started.stderr).toContain("run.started");
        expect(started.stderr).toMatch(/^決まり: AGENTS\.md（17 バイト）/m);
        // Every AI of the run is told of the rules, as the plan's commit has them.
        const [created] = await logOf(w.dbPath, plan.runId);
        const told = Object.values(
          (created!.data as { readonly instructions: Record<string, { template: string }> })
            .instructions,
        );
        expect(told.length).toBeGreaterThanOrEqual(2);
        for (const { template } of told) {
          expect(template.split("Committed rules.")).toHaveLength(2);
          expect(template).not.toContain("Not committed.");
        }
        const ask = JSON.parse(started.stdout) as {
          readonly exitCode: number;
          readonly treePrefix: string;
          readonly diffPath: string;
          readonly why: ReadonlyArray<string>;
        };
        expect(ask.exitCode).toBe(10);
        expect(ask.why.join(" ")).toContain("重要な変更なので確認してください");
        expect(existsSync(ask.diffPath)).toBe(true);

        // Second start on same plan is refused and guides to `do resume`.
        const dup = await w.runDo(["start", plan.planId]).done;
        expect(dup.code).toBe(1);
        expect(dup.stderr).toContain(`do resume ${plan.planId}`);

        // Wrong --tree is refused.
        const bad = await w.runDo([
          "answer",
          plan.planId,
          "--port",
          "approve",
          "--tree",
          "0".repeat(12),
        ]).done;
        expect(bad.code).toBe(1);

        // Approving with matching --tree delivers branch and exits 0.
        const answered = await w.runDo([
          "answer",
          plan.planId,
          "--port",
          "approve",
          "--tree",
          ask.treePrefix,
          "--json",
        ]).done;
        expect(answered.code, answered.stderr).toBe(0);
        const done = JSON.parse(answered.stdout) as {
          readonly status: string;
          readonly outcome: { readonly kind: string };
          readonly delivery: { readonly branch: string };
        };
        expect(done.status).toBe("completed");
        expect(done.outcome.kind).toBe("deliver");
        expect(done.delivery.branch).toBe(`fcktory/${plan.runId}`);
        expect(git(w.repo, ["branch", "--list", `fcktory/${plan.runId}`]).trim()).not.toBe("");
      },
    );

    it(
      "suspends on quota (75) and completes on `do resume` (0)",
      { timeout: 180_000 },
      async () => {
        const w = world("quota", { waitUpToMinutes: 0 });
        w.setControl({ judge: "skip", quotaUntil: Math.floor(Date.now() / 1000) + 10 });
        const plan = await w.makePlan({
          request: "math.js の add を直して",
          flow: "implement",
          flowReason: "バグ修正",
          criteria: ["add(2, 3) が 5 を返す"],
          start: { ask: false, reason: "小規模" },
        });

        const first = await w.runDo(["start", plan.planId, "--json"]).done;
        expect(first.code, first.stderr).toBe(75);
        const susp = JSON.parse(first.stdout) as {
          readonly status: string;
          readonly resumeAt: string | null;
          readonly resumeCommand: string;
        };
        expect(susp.status).toBe("suspended");
        expect(susp.resumeAt).not.toBeNull();
        expect(susp.resumeCommand).toContain(`do resume ${plan.planId}`);

        await new Promise((r) => setTimeout(r, 11_000));
        w.setControl({ judge: "skip" });
        const resumed = await w.runDo(["resume", plan.planId, "--json"]).done;
        expect(resumed.code, resumed.stderr).toBe(0);
        const resumedJson = JSON.parse(resumed.stdout) as {
          readonly status: string;
          readonly outcome: { readonly kind: string };
        };
        expect(resumedJson.status).toBe("completed");
        expect(resumedJson.outcome.kind).toBe("deliver");
        expect(git(w.repo, ["branch", "--list", `fcktory/${plan.runId}`]).trim()).not.toBe("");
      },
    );

    it(
      "recovers after SIGKILL right after AI submission via `do resume` (0)",
      { timeout: 180_000 },
      async () => {
        const w = world("crash");
        w.setControl({ judge: "skip", submitLinger: true });
        const plan = await w.makePlan({
          request: "math.js の add を直して",
          flow: "implement",
          flowReason: "バグ修正",
          criteria: ["add(2, 3) が 5 を返す"],
          start: { ask: false, reason: "小規模" },
        });

        const first = w.runDo(["start", plan.planId]);
        await until(
          "exec.sealing",
          async () => (await logOf(w.dbPath, plan.runId)).find((e) => e.type === "exec.sealing"),
          60_000,
        );
        first.child.kill("SIGKILL");
        expect((await first.done).signal).toBe("SIGKILL");

        w.setControl({ judge: "skip", submitLinger: false });
        const resumed = await w.runDo(["resume", plan.planId, "--json"]).done;
        expect(resumed.code, resumed.stderr).toBe(0);
        const resumedJson = JSON.parse(resumed.stdout) as {
          readonly status: string;
          readonly outcome: { readonly kind: string };
        };
        expect(resumedJson.status).toBe("completed");
        expect(resumedJson.outcome.kind).toBe("deliver");
        expect(git(w.repo, ["branch", "--list", `fcktory/${plan.runId}`]).trim()).not.toBe("");
      },
    );

    it(
      "tries the tests before the work, and has the AI mend all that fail in one round",
      { timeout: 180_000 },
      async () => {
        const w = world("together", {
          tests: ["one", "two", "three"].map((id) => ({
            id,
            command: ["node", "--test", `test/${id}.test.js`],
          })),
        });
        for (const id of ["one", "two", "three"])
          writeFileSync(
            join(w.repo, `test/${id}.test.js`),
            `console.log("said by", "${id}");\nrequire("./math.test.js");\n`,
          );
        git(w.repo, ["add", "."]);
        git(w.repo, ["commit", "-q", "-m", "three"]);
        // Right only once it is told of all three.
        w.setControl({
          judge: "skip",
          wrongAtFirst: ["said by one", "said by two", "said by three"],
        });
        const plan = await w.makePlan({
          request: "math.js の add を直して",
          flow: "implement",
          flowReason: "バグ修正",
          criteria: ["add(2, 3) が 5 を返す"],
          start: { ask: false, reason: "小規模" },
          testFirst: { write: false, reason: "小規模" },
        });
        const { stdout: shown } = await w.runDo(["show", plan.planId]).done;
        expect(shown).toMatch(/始める前の試し: テスト 3 件（\d+ 秒）/);
        for (const id of ["one", "two", "three"])
          expect(shown).toContain(`テスト ${id} は、始める前から落ちています`);
        const { code, stderr } = await w.runDo(["start", plan.planId]).done;
        expect(code, stderr).toBe(0);
        const log = await logOf(w.dbPath, plan.runId);
        const ended = log.flatMap((e) =>
          e.type === "check.finished" ? [`${e.data.status} ${e.data.checkId}`] : [],
        );
        expect(ended.slice(0, 3).toSorted()).toEqual(["fail one", "fail three", "fail two"]);
        expect(ended.slice(3).toSorted()).toEqual(["pass one", "pass three", "pass two"]);
      },
    );

    it(
      "delivers what the settings' fixes made of the AI's work, of a seal that is resumed too",
      { timeout: 180_000 },
      async () => {
        const w = world("fixes", {
          fixes: [{ id: "tidy", label: "整形", run: ["node", "tidy.cjs"] }],
        });
        writeFileSync(
          join(w.repo, "tidy.cjs"),
          'const fs = require("node:fs");\nfor (const file of ["math.js", "test/math.test.js"])\n' +
            '  fs.appendFileSync(file, "// tidy\\n");\nconsole.log("1 left");\nprocess.exitCode = 1;\n',
        );
        git(w.repo, ["add", "."]);
        git(w.repo, ["commit", "-q", "-m", "tidy"]);
        const request = {
          request: "math.js の add を直して",
          flow: "implement",
          flowReason: "バグ修正",
          criteria: ["add(2, 3) が 5 を返す"],
          start: { ask: false, reason: "小規模" },
        };
        for (const isCut of [false, true]) {
          w.setControl({ judge: "skip", submitLinger: isCut });
          const plan = await w.makePlan(request);
          const shown = await w.runDo(["show", plan.planId]).done;
          expect(shown.stdout).toContain("試しで終了コード 1 で終わりました: 1 left");
          const first = w.runDo(["start", plan.planId]);
          if (isCut) {
            await until(
              "exec.sealing",
              async () =>
                (await logOf(w.dbPath, plan.runId)).find((e) => e.type === "exec.sealing"),
              60_000,
            );
            first.child.kill("SIGKILL");
            await first.done;
            w.setControl({ judge: "skip" });
            const resumed = await w.runDo(["resume", plan.planId]).done;
            expect(resumed.code, resumed.stderr).toBe(0);
          } else {
            const { code, stderr } = await first.done;
            expect(code, stderr).toBe(0);
            const log = JSON.stringify(await logOf(w.dbPath, plan.runId));
            expect(log).toContain("自動修正「整形」: 1 ファイルを直しました");
          }
          const at = (path: string) => git(w.repo, ["show", `fcktory/${plan.runId}:${path}`]);
          expect(at("math.js")).toMatch(/a \+ b[^]*\/\/ tidy\n$/);
          expect(at("test/math.test.js")).not.toContain("tidy");
        }
      },
    );

    it(
      "refuses askBeforeStart without --confirmed, notifies on moved HEAD, and delivers from plan base",
      { timeout: 180_000 },
      async () => {
        const w = world("confirm");
        w.setControl({ judge: "skip" });
        const plan = await w.makePlan({
          request: "math.js の add を直して",
          flow: "implement",
          flowReason: "バグ修正",
          criteria: ["add(2, 3) が 5 を返す"],
          start: { ask: true, reason: "確認が必要" },
        });
        expect(plan.askBeforeStart).toBe(true);

        const refused = await w.runDo(["start", plan.planId]).done;
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("--confirmed");

        // Advance target repo HEAD after plan creation.
        writeFileSync(join(w.repo, "extra.txt"), "moved\n");
        git(w.repo, ["add", "extra.txt"]);
        git(w.repo, ["commit", "-q", "-m", "move head"]);

        const started = await w.runDo(["start", plan.planId, "--confirmed", "--json"]).done;
        expect(started.code, started.stderr).toBe(0);
        expect(started.stderr).toContain("HEAD");
        const out = JSON.parse(started.stdout) as {
          readonly delivery: { readonly parentCommitSha: string };
        };
        expect(out.delivery.parentCommitSha).toBe(plan.baseCommitSha);
      },
    );

    it(
      "delivers full investigate report at ask (10) and after approve (0) with no git branch",
      { timeout: 180_000 },
      async () => {
        const w = world("inv");
        w.setControl({ judge: "ask" });
        const plan = await w.makePlan({
          request: "math.js の add がなぜ失敗するか調べて",
          flow: "investigate",
          flowReason: "調査のみ",
          criteria: ["原因のファイルと行が分かる"],
          start: { ask: false, reason: "読み取り専用" },
        });

        const started = await w.runDo(["start", plan.planId, "--json"]).done;
        expect(started.code, started.stderr).toBe(10);
        const ask = JSON.parse(started.stdout) as {
          readonly treePrefix: string;
          readonly text: string;
        };
        expect(ask.text).toContain("調査報告本文: math.js の 1 行目");

        const answered = await w.runDo([
          "answer",
          plan.planId,
          "--port",
          "approve",
          "--tree",
          ask.treePrefix,
        ]).done;
        expect(answered.code, answered.stderr).toBe(0);
        expect(answered.stdout).toContain("調査報告本文: math.js の 1 行目");
        expect(git(w.repo, ["branch", "--list", `fcktory/${plan.runId}`]).trim()).toBe("");
      },
    );

    it(
      "runs test_author -> impl -> unit test -> judge skip -> branch with new test and fix (0)",
      { timeout: 180_000 },
      async () => {
        const w = world("test-first");
        w.setControl({ judge: "skip", writeCriteriaTest: true });
        const plan = await w.makePlan({
          request: "math.js の add を加算に直して",
          flow: "implement",
          flowReason: "バグ修正",
          criteria: ["add(10, 20) が 30 を返す"],
          start: { ask: false, reason: "小規模" },
        });

        const started = await w.runDo(["start", plan.planId, "--json"]).done;
        expect(started.code, started.stderr).toBe(0);
        const done = JSON.parse(started.stdout) as {
          readonly status: string;
          readonly outcome: {
            readonly kind: string;
            readonly facts: {
              readonly testAuthor?: {
                readonly tests: ReadonlyArray<{ readonly path: string }>;
              };
            };
          };
          readonly delivery: { readonly branch: string };
          readonly report: string;
        };
        expect(done.status).toBe("completed");
        expect(done.outcome.kind).toBe("deliver");
        expect(done.outcome.facts.testAuthor?.tests[0]?.path).toBe("test/criteria.test.js");
        expect(done.report).toContain("test/criteria.test.js");
        expect(done.report).toContain("テストを先に作る=");
        expect(done.delivery.branch).toBe(`fcktory/${plan.runId}`);
        const files = git(w.repo, ["ls-tree", "-r", "--name-only", done.delivery.branch]);
        expect(files).toContain("test/criteria.test.js");
        expect(files).toContain("math.js");
      },
    );
  });
} else {
  describe.skip("fcktory do live end-to-end (set FCK_SANDBOX_IT=mac or linux)", () => {
    it("runs with FCK_SANDBOX_IT", () => undefined);
  });
}
