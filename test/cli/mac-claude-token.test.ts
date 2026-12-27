/**
 * scripts/mac/claude-token.sh, by a fake claude in a HOME of the test's own: no real claude, no
 * real token, and nothing of this user's. With FCK_SANDBOX_IT=mac, that `fcktory run` hands the
 * token it kept to claude in a real Mac box, which cannot read the file itself.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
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
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { step } from "../../src/ir/dsl.ts";
import { CLAUDE_BINDING } from "../support/created.ts";

const SCRIPT = join(import.meta.dirname, "../../scripts/mac/claude-token.sh");
const TOKEN = `sk-ant-oat01-${"Fake_".repeat(15)}`;
const OLD = `sk-ant-oat01-${"Old-".repeat(15)}`;

let root = "";
const at = (...path: ReadonlyArray<string>) => join(root, ...path);
const KEPT = () => at(".fcktory-claude", "oauth-token");
const mode = (path: string) => statSync(path).mode & 0o777;

/** What it was started with goes to `seen`; it looks for this user's own things on its way. */
const fake = (setup = "exit 0", check = "echo OK") => {
  writeFileSync(
    at("claude"),
    `#!/bin/bash
{ echo "args: $*"; env; } >> "${root}/seen"
for own in "${root}/.claude/own" "${root}/.claude.json" "${root}/Library/Keychains/own"; do
  cat "$own" >> "${root}/read" 2>/dev/null
  echo changed 2>/dev/null >> "$own"
done
/usr/bin/security -h >/dev/null 2>&1 && echo security >> "${root}/read"
echo left > "$HOME/left"
if [ "$1" = setup-token ]; then ${setup}; else ${check}; fi
`,
    { mode: 0o755 },
  );
  return at("claude");
};
const ENV = () => ({
  PATH: process.env.PATH,
  HOME: root,
  TMPDIR: at("tmp"),
  ANTHROPIC_API_KEY: "own-key",
});
/** At a terminal, as it is used: `then` is what is done there, in the words of expect(1). */
const atTerminal = (then: string, args: ReadonlyArray<string> = []) => {
  const { status, stdout, stderr } = spawnSync(
    "/usr/bin/expect",
    [
      "-c",
      `set timeout 20; spawn ${SCRIPT} --claude=${at("claude")} ${args.join(" ")}
${then}
expect -brace { timeout { exit 99 } eof }
exit [lindex [wait] 3]`,
    ],
    { encoding: "utf8", env: ENV() },
  );
  return { status, said: stdout + stderr };
};
/** `send` once it asks for the token, and has had the time to stop the echo. */
const asked = (send: string) =>
  `expect -brace { timeout { exit 98 } "トークン: " { sleep 0.3; send "${send}" } eof { exit [lindex [wait] 3] } }`;
/** Pastes the lines of `input`, one each time it asks; then, that there is no more. */
const run = (input: string, args: ReadonlyArray<string> = []) => {
  const lines = input.split("\n");
  const last = lines.pop()!;
  const sends = [...lines.map((line) => `${line}\\r`), `${last}\\004`];
  return atTerminal(sends.map(asked).join("\n"), args);
};
const SHOWN = `sk-ant-oat01-${"Shown".repeat(15)}`;
/** What is left to be seen, or scrolled back to, once the screen is wiped. */
const left = (said: string) => said.slice(said.lastIndexOf("\u001b[3J") + 1);

describe.skipIf(process.platform !== "darwin")("scripts/mac/claude-token.sh", () => {
  beforeEach(() => {
    root = realpathSync(mkdtempSync("/tmp/fmt-"));
    for (const dir of [".claude", "Library/Keychains", "tmp"])
      mkdirSync(at(dir), { recursive: true });
    for (const own of [".claude/own", ".claude.json", "Library/Keychains/own"])
      writeFileSync(at(own), "own");
  });
  afterEach(() => {
    // However it ended: nothing of the throwaway HOME is left, and nothing of the user's changed.
    const left = readdirSync(at("tmp"));
    const own = [".claude/own", ".claude.json", "Library/Keychains/own"].map((name) =>
      readFileSync(at(name), "utf8"),
    );
    const read = existsSync(at("read")) ? readFileSync(at("read"), "utf8") : "";
    rmSync(root, { recursive: true, force: true });
    expect({ left, own, read }).toEqual({
      left: [],
      own: ["own", "own", "own"],
      read: "",
    });
  });

  it("keeps the token for its owner alone, asks claude once, and shows the token nowhere", () => {
    fake();
    const { status, said } = run(` ${TOKEN} \n`);
    expect(said).toContain("トークンは使えます");
    expect(status).toBe(0);
    expect(readFileSync(KEPT(), "utf8")).toBe(TOKEN);
    expect([mode(at(".fcktory-claude")), mode(KEPT())]).toEqual([0o700, 0o600]);
    expect(said).not.toContain("sk-ant-oat");
    const seen = readFileSync(at("seen"), "utf8");
    expect(seen.match(/^args: .*/gm)).toEqual([
      "args: setup-token",
      "args: -p Reply with the single word OK. --model haiku --max-turns 1",
    ]);
    expect(seen.match(/^CLAUDE_CODE_OAUTH_TOKEN=.*/gm)).toEqual([
      `CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}`,
    ]);
    expect(seen).not.toContain("own-key");
    for (const home of seen.match(/^HOME=.*/gm)!) expect(home).toContain(at("tmp"));
  });

  it("says what is wrong with what was pasted, and takes the next one", () => {
    fake();
    const wrong = ["", "code#state", "hello", TOKEN + TOKEN, `${TOKEN}${"x".repeat(200)}`];
    const { status, said } = run([...wrong, "sk-ant-short", `${TOKEN}!`, TOKEN, ""].join("\n"), [
      "--no-check",
    ]);
    expect(status).toBe(0);
    expect(said.match(/ {2}→ [^（。]*/g)).toEqual([
      "  → 何も貼り付けられていません",
      "  → これはブラウザの承認コード",
      "  → sk-ant- で始まっていません",
      "  → sk-ant- が 2 回以上入っています",
      "  → 長すぎます",
      "  → 形が想定と違います",
      "  → 形が想定と違います",
      "  → 形は正しそうです",
    ]);
    expect(said).not.toMatch(/Fake_|sk-ant-short/);
    expect(readFileSync(KEPT(), "utf8")).toBe(TOKEN);
    expect(readFileSync(at("seen"), "utf8").match(/^args: .*/gm)).toHaveLength(1);
  });

  it("keeps the one there was when claude gives none, or nothing is pasted", () => {
    mkdirSync(at(".fcktory-claude"));
    writeFileSync(KEPT(), OLD, { mode: 0o600 });
    fake("exit 7");
    const failed = run(`${TOKEN}\n`);
    expect([failed.status, failed.said]).toEqual([1, expect.stringContaining("終了コード 7")]);
    fake();
    const ended = run("");
    expect([ended.status, ended.said]).toEqual([1, expect.stringContaining("保存していません")]);
    expect(readFileSync(KEPT(), "utf8")).toBe(OLD);
    expect(readdirSync(at(".fcktory-claude"))).toEqual(["oauth-token"]);
  });

  it("takes the place of the one there was, and puts its modes right", () => {
    mkdirSync(at(".fcktory-claude"));
    writeFileSync(KEPT(), OLD);
    chmodSync(at(".fcktory-claude"), 0o755);
    chmodSync(KEPT(), 0o644);
    fake();
    expect(run(`${TOKEN}\n`, ["--no-check"]).status).toBe(0);
    expect(readFileSync(KEPT(), "utf8")).toBe(TOKEN);
    expect([mode(at(".fcktory-claude")), mode(KEPT())]).toEqual([0o700, 0o600]);
  });

  it("tells of a token claude does not take, without showing it", () => {
    fake("exit 0", `echo "bad token $CLAUDE_CODE_OAUTH_TOKEN"; exit 1`);
    const { status, said } = run(`${TOKEN}\n`);
    expect(status).toBe(1);
    expect(said).toMatch(/確認に失敗しました（終了コード 1）[^]*bad token sk-ant-…/);
    expect(said).not.toContain("Fake_");
  });

  it("writes through no link, and says how it is used", () => {
    fake();
    mkdirSync(at("else"));
    symlinkSync(at("else"), at(".fcktory-claude"));
    expect(run(`${TOKEN}\n`).status).toBe(1);
    expect([readdirSync(at("else")), existsSync(at("seen"))]).toEqual([[], false]);
    expect(run("", ["--what"])).toMatchObject({ status: 2 });
  });

  it("asks for no token where what claude shows would be kept, or nothing can be typed", () => {
    fake(`echo ${SHOWN}`);
    const say = `${SCRIPT} --claude=${at("claude")} --no-check`;
    const piped = spawnSync("/bin/bash", ["-c", say], { input: `${TOKEN}\n`, env: ENV() });
    expect(piped.status).toBe(1);
    for (const to of ["</dev/null", `>${at("out")}`, `2>${at("err")}`, `| tee ${at("out")}`]) {
      const { stdout } = spawnSync(
        "/usr/bin/expect",
        ["-c", `set timeout 20; spawn /bin/bash -c "${say} ${to}; echo ended"; expect eof`],
        { encoding: "utf8", env: ENV() },
      );
      expect(stdout).toContain("ended");
      const kept = ["out", "err"].map((name) =>
        existsSync(at(name)) ? readFileSync(at(name), "utf8") : "",
      );
      expect([stdout, ...kept].join()).toContain("端末で直接");
      expect([existsSync(at("seen")), existsSync(at(".fcktory-claude"))]).toEqual([false, false]);
    }
  }, 60_000);

  it("wipes what claude showed however it ends, and says that token still works", () => {
    const shows = `echo ${SHOWN}`;
    const STILL = "発行済みのトークンは有効です";
    const wait = `expect "ShownShown"; sleep 0.3;`;
    const ends = {
      "Ctrl-C at the prompt": [shows, asked("\\003")],
      "Ctrl-D at the prompt": [shows, asked("\\004")],
      "Ctrl-\\ at the prompt": [shows, asked("\\034")],
      "Ctrl-C under claude": [`${shows}; sleep 5`, `${wait} send "\\003"`],
      "killed at the prompt": [
        shows,
        `expect "トークン: "; sleep 0.3; exec kill -TERM [exp_pid]; sleep 0.3; send "x\\r"`,
      ],
      "claude fails": [`${shows}; exit 7`, ""],
      "it cannot be kept": [`${shows}; echo x > "${root}/.fcktory-claude"`, asked(`${TOKEN}\\r`)],
    } as const;
    for (const [name, [setup, then]] of Object.entries(ends)) {
      fake(setup);
      const { status, said } = atTerminal(then, ["--no-check"]);
      expect(said, name).toContain(SHOWN);
      expect(left(said), name).not.toContain("sk-ant-oat");
      expect(left(said), name).toContain(STILL);
      expect(left(said), name).toContain("ログインしている場所");
      expect(status, name).not.toBe(0);
      expect(said, name).not.toContain("Fake_");
    }
  }, 60_000);

  it("wipes it when the token is kept too, and says nothing of one left over", () => {
    fake(`echo ${SHOWN}`);
    const { status, said } = run(`${TOKEN}\n`, ["--no-check"]);
    expect(status).toBe(0);
    expect(said).toContain(SHOWN);
    expect(left(said)).toContain("保存できました");
    expect(left(said)).not.toContain("sk-ant-oat");
    expect(said).not.toMatch(/Fake_|発行済みのトークンは有効です/);
  });

  it.runIf(process.env.FCK_SANDBOX_IT === "mac")(
    "keeps what fcktory run hands to claude in its box, where the file cannot be read",
    async () => {
      fake();
      expect(run(`${TOKEN}\n`, ["--no-check"]).status).toBe(0);
      const NONE = { type: "object", properties: {}, required: [], additionalProperties: false };
      const node = realpathSync(process.execPath);
      mkdirSync(at("bin"));
      mkdirSync(at("repo"));
      writeFileSync(at("repo", "README.md"), "x\n");
      // It submits only as the box should be; else it says why and ends.
      writeFileSync(
        at("bin", "claude.cjs"),
        `#!${node}
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const argv = process.argv.slice(2);
if (process.env.CLAUDE_CODE_OAUTH_TOKEN !== ${JSON.stringify(TOKEN)}) process.exit(3);
try { fs.readFileSync(${JSON.stringify(KEPT())}); process.exit(4); } catch {}
const server = Object.values(JSON.parse(fs.readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8")).mcpServers)[0];
process.stdin.resume();
process.stdin.on("end", () => {
  const bridge = spawn(server.command, server.args, { env: server.env, stdio: ["pipe", "pipe", "inherit"] });
  const send = (m) => bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
  bridge.stdout.on("data", (d) => {
    if (!String(d).includes('"id":2')) return;
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } }) + "\\n");
    process.exit(0);
  });
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake", version: "1" } } });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: "submit_done", arguments: {} } });
});
`,
        { mode: 0o755 },
      );
      const flow = step({
        kind: "ai",
        id: "look",
        executorId: "look",
        executorDigest: "look",
        label: "look",
        station: "forge",
        role: "@dev",
        workspace: "readonly",
        inputJsonSchema: NONE,
        portJsonSchemas: { done: NONE },
        timeoutMs: 60_000,
      });
      writeFileSync(
        at("spec.json"),
        JSON.stringify({
          flow,
          cast: { "@dev": { ...CLAUDE_BINDING, model: "claude-haiku-5-5" } },
          policy: { visibility: "private" },
          repo: "repo",
          instructions: { look: "look" },
          claude: { mounts: [{ host: at("bin") }] },
        }),
      );
      const flags = {
        spec: at("spec.json"),
        "state-dir": at("state"),
        "broker-dir": at("b"),
        driver: "mac",
        claude: at("bin", "claude.cjs"),
        "token-file": KEPT(),
      };
      const bin = join(import.meta.dirname, "../../bin/fcktory.ts");
      const args = Object.entries(flags).flatMap(([k, v]) => [`--${k}`, v]);
      const child = spawn(process.execPath, [bin, "run", ...args]);
      let said = "";
      for (const stream of [child.stdout, child.stderr])
        stream.setEncoding("utf8").on("data", (chunk: string) => (said += chunk));
      const code = await new Promise((resolve) => child.on("close", resolve));
      expect(said).toMatch(/completed/);
      expect([code, said.includes("Fake_")]).toEqual([0, false]);
    },
    60_000,
  );
});
