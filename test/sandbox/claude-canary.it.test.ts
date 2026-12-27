/**
 * M0b canary: one real `claude -p` run through the production path (AI Box,
 * per-box CONNECT proxy, broker over its Unix socket and the in-box MCP bridge),
 * up to the broker's `submit_done`. Runs only with FCK_CANARY=claude inside the
 * Lima VM as fck-control (scripts/lima/canary.sh); it spends real subscription quota.
 */
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Effect, Layer, Stream } from "effect";
import { submitBrokerLayer } from "../../src/mcp/submit.ts";
import {
  buildClaudeArgs,
  CLAUDE_ALLOW_HOSTS,
  claudeEnv,
  withLoginFile,
} from "../../src/sandbox/claude/args.ts";
import {
  initialSeal,
  SEAL_DEFAULTS,
  sealStep,
  type SealState,
} from "../../src/sandbox/claude/seal.ts";
import { scanSealed } from "../../src/sandbox/claude/secret-scan.ts";
import { openEphemeralHome, workerHomeFs } from "../../src/sandbox/claude/ephemeral-home.ts";
import { readClaudeToken } from "../../src/sandbox/claude/token.ts";
import { asWorker } from "../../src/sandbox/linux/systemd-args.ts";
import { linuxBwrapDriver } from "../../src/sandbox/linux/driver.ts";
import { systemDialer, type Dialer } from "../../src/sandbox/proxy.ts";
import { serveOnSocket } from "../../src/sandbox/serve-socket.ts";
import { SandboxDriver, type BoxExit } from "../../src/sandbox/types.ts";
import { append, bellsLayer, readRunEvents } from "../../src/store/events.ts";
import { openExecution } from "../../src/store/executions.ts";
import { layer as sqlLayer } from "../../src/store/sql.ts";
import { webHandler } from "../support/harness.ts";
import { created } from "../support/created.ts";

/** Installed at /opt/fck/vendors/claude on the host; /opt/fck is reserved inside boxes. */
const VENDOR_HOST = "/opt/fck/vendors/claude";
const VENDOR_BOX = "/opt/vendors/claude";
const CLAUDE = `${VENDOR_BOX}/bin/claude`;
/** Each run gets a throwaway HOME below this (audit 8c); the login is a token, not a file. */
const BOX_HOMES = "/var/lib/fck/box-homes";
const MCP_CONFIG = join(BOX_HOMES, `canary-${process.pid}`, ".claude/fck-mcp.json");

const MODEL = process.env.FCK_CANARY_MODEL ?? "claude-haiku-5-5";
/**
 * FCK_CANARY_PROBE=scrub lets claude run one Bash command that counts the token in
 * its own environment and in claude's (through /proc), and submit the counts:
 * does CLAUDE_CODE_SUBPROCESS_ENV_SCRUB keep the token out of what claude starts?
 */
const PROBE = process.env.FCK_CANARY_PROBE;
/**
 * FCK_CANARY_LOGIN=fd gives claude its login as a step with commands does: from a file that is
 * gone, by CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR. No list Anthropic publishes has that name, so
 * run the canary with it before taking a new version of claude.
 */
const LOGIN_FILE =
  process.env.FCK_CANARY_LOGIN === "fd" ? join(MCP_CONFIG, "..", "fck-login") : undefined;
const SCRUB_COMMAND =
  'echo "child=$(env | grep -c ^CLAUDE_CODE_OAUTH_TOKEN=) claude=$(tr "\\0" "\\n" < /proc/$PPID/environ 2>/dev/null | grep -c ^CLAUDE_CODE_OAUTH_TOKEN=)"';
const PROMPT =
  PROBE === "scrub"
    ? `Run this exact Bash command once: ${SCRUB_COMMAND}\nThen call the MCP tool mcp__fck__submit_done exactly once with {"answer": <the command's output, verbatim>}. Do nothing else and do not reply with text.`
    : 'Call the MCP tool mcp__fck__submit_done exactly once with {"answer":"ok"}. Do nothing else and do not reply with text.';

/**
 * The claude setup-token token (control plane only), read only when the real
 * canary runs; a fake run never reads it and uses a stand-in (audit 3a-2 N6).
 */
const TOKEN =
  process.env.FCK_CANARY !== "claude"
    ? ""
    : process.env.FCK_CANARY_FAKE === "1"
      ? "sk-ant-oat01-fake-0123456789abcdef0123"
      : Effect.runSync(readClaudeToken());

/** The token is the one secret the box holds; the sealed tree must not carry it. */
const knownSecrets = (): ReadonlyArray<string> => [TOKEN];

const filesUnder = (dir: string): ReadonlyArray<{ path: string; content: string }> =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const full = join(entry.parentPath, entry.name);
      return { path: full.slice(dir.length + 1), content: readFileSync(full, "utf8") };
    });

if (process.env.FCK_CANARY === "claude") {
  describe("M0b canary: claude -p through the AI Box", () => {
    it("submits through the broker and is sealed and drained", { timeout: 300_000 }, async () => {
      const root = mkdtempSync("/srv/fck/canary-");
      chmodSync(root, 0o755);
      const work = join(root, "work");
      mkdirSync(work);
      chmodSync(work, 0o777);
      writeFileSync(join(work, "README.md"), "canary\n");
      const socket = join(root, "broker.sock");
      const capability = randomBytes(32).toString("base64url");
      const connects: Array<string> = [];
      const dialer: Dialer = {
        lookup: async (host) => {
          connects.push(`lookup ${host}`);
          return systemDialer.lookup(host);
        },
        connect: (ip, port) => {
          connects.push(`connect ${ip}:${port}`);
          return systemDialer.connect(ip, port);
        },
      };
      const built = buildClaudeArgs({
        claude: CLAUDE,
        model: MODEL,
        sessionId: randomUUID(),
        tools: PROBE === "scrub" ? ["Bash"] : [],
        mcpServer: "fck",
        mcpBridge: {
          node: "/opt/fck/node/bin/node",
          script: "/opt/fck/mcp-bridge.mts",
          socket: "/run/fck/broker.sock",
        },
        mcpCapability: capability,
        // The config (with the capability) is a 0600 file in the box's own HOME, not argv (3a-7).
        mcpConfigPath: MCP_CONFIG,
        mcpTools: ["submit_done"],
        // One call took 3 turns (tool discovery first); twice that leaves room.
        maxTurns: 6,
      });
      if (!built.ok) throw new Error(built.problems.join("; "));
      const argv = [...built.argv];
      // FCK_CANARY_FAKE=1 swaps claude for a node script that walks the same path without quota:
      // the MCP bridge to submit_done, one CONNECT to the API host, then it lingers so the drain
      // has to send SIGTERM.
      const fake = `
        const { spawn } = require("node:child_process"); const net = require("node:net");
        const bridge = spawn("/opt/fck/node/bin/node", ["/opt/fck/mcp-bridge.mts", "/run/fck/broker.sock"], { env: { FCK_BROKER_TOKEN: JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).mcpServers.fck.env.FCK_BROKER_TOKEN }, stdio: ["pipe", "pipe", "inherit"] });
        let out = ""; bridge.stdout.on("data", (d) => { out += d; process.stdout.write(d); });
        const send = (m) => bridge.stdin.write(JSON.stringify(m) + "\\n");
        send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake", version: "1" } } });
        send({ jsonrpc: "2.0", method: "notifications/initialized" });
        send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "submit_done", arguments: { answer: "ok" } } });
        const proxy = new URL(process.env.HTTPS_PROXY);
        const s = net.connect(Number(proxy.port), proxy.hostname, () => s.write("CONNECT api.anthropic.com:443 HTTP/1.1\\r\\n\\r\\n"));
        s.on("data", (d) => { console.log(JSON.stringify({ type: "proxy", line: String(d).split("\\r\\n")[0] })); s.destroy(); });
        process.on("SIGTERM", () => { console.log(JSON.stringify({ type: "result", subtype: "sigterm" })); process.exit(143); });
        setTimeout(() => {}, 60000);
      `;
      const command: ReadonlyArray<string> =
        process.env.FCK_CANARY_FAKE === "1"
          ? ["/opt/fck/node/bin/node", "-e", fake, MCP_CONFIG]
          : LOGIN_FILE === undefined
            ? argv
            : withLoginFile(LOGIN_FILE, argv);

      const started = Date.now();
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            // The execution's node is claimed first: since contract-2 the broker accepts a
            // submission only from a started node.
            yield* append("canary", [
              created(),
              { type: "run.started", scope: [], data: {} },
              {
                type: "node.queued",
                scope: [],
                nodeId: "canary",
                execId: "canary-exec",
                attempt: 1,
                data: {},
              },
              {
                type: "node.started",
                scope: [],
                nodeId: "canary",
                execId: "canary-exec",
                attempt: 1,
                data: {},
              },
            ]);
            yield* openExecution({
              execId: "canary-exec",
              runId: "canary",
              nodeId: "canary",
              scope: [],
              ports: {
                done: {
                  type: "object",
                  properties: { answer: { type: "string" } },
                  required: ["answer"],
                  additionalProperties: false,
                },
              },
              maxSchemaFailures: 2,
              expiresAt: Date.now() + 10 * 60_000,
            });
            const handler = yield* webHandler(submitBrokerLayer("canary-exec", capability));
            yield* serveOnSocket(socket, (request) => Effect.runPromise(handler(request)));
            chmodSync(socket, 0o666);
            const workerUid = Number(
              execFileSync("id", ["-u", "fck-worker"], { encoding: "utf8" }),
            );
            const homeFs = workerHomeFs((argv) => asWorker("fck-worker", workerUid, argv));
            const home = yield* openEphemeralHome({
              fs: homeFs,
              root: BOX_HOMES,
              id: `canary-${process.pid}`,
            });
            yield* homeFs.write(MCP_CONFIG, built.mcpConfig);
            if (LOGIN_FILE !== undefined) yield* homeFs.write(LOGIN_FILE, TOKEN);
            const driver = yield* SandboxDriver;
            const box = yield* driver.open({
              id: `canary-${process.pid}`,
              argv: command as unknown as readonly [string, ...Array<string>],
              cwd: work,
              mounts: [
                { host: VENDOR_HOST, box: VENDOR_BOX, mode: "ro" },
                { host: home, box: home, mode: "rw" },
                { host: work, box: work, mode: "rw" },
              ],
              hide: [],
              // FCK_CANARY_SCRUB=1 measures claude with the subprocess scrub on (probe only).
              env: {
                ...claudeEnv(home, LOGIN_FILE === undefined ? { token: TOKEN } : "descriptor"),
                ...(process.env.FCK_CANARY_SCRUB === "1"
                  ? { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" }
                  : {}),
              },
              network: { kind: "proxy", allowHosts: CLAUDE_ALLOW_HOSTS },
              broker: { host: socket, box: "/run/fck/broker.sock" },
              limits: {
                memoryMaxBytes: 2 * 2 ** 30,
                tasksMax: 256,
                cpuQuotaPercent: 200,
                runtimeMaxSec: 240,
              },
            });
            yield* box.writeStdin(Buffer.from(PROMPT));
            yield* box.closeStdin;

            // Seal & Drain, driven by the broker's event log and a 200 ms tick.
            let seal: SealState = initialSeal;
            let sealedAt: number | undefined;
            let exitedAt: number | undefined;
            const timeline: Array<string> = [];
            const signals: Array<string> = [];
            const stdout: Array<string> = [];
            const stderr: Array<Uint8Array> = [];
            yield* Effect.forkScoped(
              Stream.runForEach(box.stderr, (chunk) => Effect.sync(() => stderr.push(chunk))),
            );
            yield* Effect.forkScoped(
              Stream.runForEach(box.stdout, (chunk) =>
                Effect.sync(() => stdout.push(Buffer.from(chunk).toString("utf8"))),
              ),
            );
            let exit: BoxExit | undefined;
            yield* Effect.forkScoped(
              Effect.flatMap(box.exit, (value) =>
                Effect.sync(() => {
                  exit = value;
                }),
              ),
            );
            while (seal.phase !== "finished") {
              yield* Effect.sleep(200);
              const now = Date.now() - started;
              const events = yield* readRunEvents("canary", 0);
              const sealing = events.find((event) => event.type === "exec.sealing");
              if (seal.phase === "running" && sealing !== undefined) {
                const port = (sealing.data as { port: string }).port;
                seal = sealStep(seal, { type: "submit", port, at: now }, SEAL_DEFAULTS).state;
                sealedAt = now;
                timeline.push(`${now}ms sealed on ${port}`);
              }
              if (exit !== undefined) {
                const ended: BoxExit = exit;
                seal = sealStep(
                  seal,
                  { type: "exited", at: now, code: ended.code, signal: ended.signal },
                  SEAL_DEFAULTS,
                ).state;
                exitedAt = now;
                timeline.push(`${now}ms exited ${JSON.stringify(ended)}`);
                break;
              }
              const step = sealStep(seal, { type: "tick", at: now }, SEAL_DEFAULTS);
              seal = step.state;
              for (const action of step.actions) {
                if (action.type === "signal") {
                  signals.push(action.signal);
                  timeline.push(`${now}ms ${action.signal}`);
                  if (action.signal === "SIGTERM")
                    yield* Effect.forkScoped(box.terminate(SEAL_DEFAULTS.killGraceMs));
                }
              }
            }
            const events = yield* readRunEvents("canary", 0);
            return {
              sealedAt,
              exitedAt,
              seal,
              timeline,
              signals,
              exit,
              stdout: stdout.join(""),
              stderr: Buffer.concat(stderr).toString("utf8"),
              events: events.map((event) => ({ type: event.type, data: event.data })),
            };
          }),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              linuxBwrapDriver({ dialer }),
              sqlLayer(join(root, "factory.db"), "linux"),
              bellsLayer,
            ),
          ),
        ),
      );
      const elapsedMs = Date.now() - started;
      const lines = result.stdout
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, unknown>;
          } catch {
            return { unparsed: line.slice(0, 200) };
          }
        });
      const final = lines.findLast((line) => line.type === "result");
      // Write what the run cost before anything below can throw: a lost report costs a rerun.
      writeFileSync(
        join(root, "report.raw.json"),
        JSON.stringify(
          {
            elapsedMs,
            timeline: result.timeline,
            connects,
            exit: result.exit,
            final,
            stderr: result.stderr.slice(-2000),
          },
          null,
          2,
        ),
      );
      const scanErrors: Array<string> = [];
      const attempt = <A>(label: string, run: () => A, fallback: A): A => {
        try {
          return run();
        } catch (error) {
          scanErrors.push(`${label}: ${String(error)}`);
          return fallback;
        }
      };
      const secrets = attempt("knownSecrets", knownSecrets, []);
      const sealedFindings = scanSealed({
        files: attempt("filesUnder", () => filesUnder(work), []),
        changedPaths: [],
        protectedPaths: [],
        knownSecrets: secrets,
      });
      const plantedFindings = scanSealed({
        files: [{ path: "planted.txt", content: `leak ${secrets[0] ?? ""}\n` }],
        changedPaths: [],
        protectedPaths: [],
        knownSecrets: secrets,
      });
      const report = {
        model: MODEL,
        elapsedMs,
        timeline: result.timeline,
        signals: result.signals,
        exit: result.exit,
        sealToExitMs:
          result.sealedAt === undefined || result.exitedAt === undefined
            ? null
            : result.exitedAt - result.sealedAt,
        scanErrors,
        seal: result.seal,
        brokerEvents: result.events,
        connects,
        result:
          final === undefined
            ? null
            : {
                subtype: final.subtype,
                is_error: final.is_error,
                num_turns: final.num_turns,
                duration_ms: final.duration_ms,
                usage: final.usage,
                total_cost_usd: final.total_cost_usd,
              },
        streamTypes: lines.map((line) => JSON.stringify([line.type, line.subtype])),
        stderrTail: result.stderr.slice(-2000),
        // What claude reports of the subscription's limits (rate_limit_event), for quota.observed.
        rateLimits: lines.filter((line) => line.type === "rate_limit_event"),
        boxHomeLeft: attempt(
          "boxHomeLeft",
          () => {
            try {
              execFileSync("sudo", [
                "-n",
                "-u",
                "fck-worker",
                "test",
                "-e",
                join(BOX_HOMES, `canary-${process.pid}`),
              ]);
              return true;
            } catch {
              return false;
            }
          },
          true,
        ),
        knownSecretCount: secrets.length,
        sealedFindings,
        plantedFindings,
      };
      writeFileSync(join(root, "report.json"), JSON.stringify(report, null, 2));
      console.log(`CANARY_REPORT ${join(root, "report.json")}`);
      console.log(JSON.stringify(report, null, 2));
      expect(result.events.some((event) => event.type === "exec.sealing")).toBe(true);
      // Drained by the contract, not by a system limit: no SIGKILL, no runtime cap, no OOM,
      // and exit within the drain period plus the kill grace (with 2 s of polling slack).
      expect(report.boxHomeLeft).toBe(false);
      expect(report.exit?.reason).not.toBe("timeout");
      expect(report.exit?.reason).not.toBe("oom");
      expect(report.signals).not.toContain("SIGKILL");
      expect(report.sealToExitMs).not.toBeNull();
      expect(report.sealToExitMs!).toBeLessThan(
        SEAL_DEFAULTS.drainMs + SEAL_DEFAULTS.killGraceMs + 2000,
      );
      const outcome = report.seal.phase === "finished" ? report.seal.outcome : undefined;
      expect(outcome?.port).toBe("done");
      expect(outcome?.forced).toBe(report.signals.includes("SIGTERM"));
      expect(new Set(connects.filter((c) => c.startsWith("lookup ")))).toEqual(
        new Set(["lookup api.anthropic.com"]),
      );
      if (process.env.FCK_CANARY_FAKE !== "1") expect(report.result?.is_error).toBe(false);
      expect(scanErrors).toEqual([]);
      expect(sealedFindings).toEqual([]);
      expect(plantedFindings.length).toBeGreaterThan(0);
    });
  });
} else {
  describe.skip("M0b canary: claude -p (set FCK_CANARY=claude in the Lima VM)", () => {
    it("runs only on request", () => {});
  });
}
