import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Effect } from "effect";
import { liveLayer } from "../../src/run/live-ship.ts";
import { BrokerHost } from "../../src/engine/services.ts";
import { append } from "../../src/store/events.ts";
import { openExecution } from "../../src/store/executions.ts";
import { boundTo, CLAUDE_BINDING } from "../support/created.ts";
import { mcpClient } from "../support/harness.ts";
import { overSocket } from "../support/over-socket.ts";
import { canStartMacBoxes } from "../support/seatbelt.ts";

/*
 * What `fcktory run` wires (M4-2b audit Opus N3): its broker must have the adapters its
 * executor has, or it refuses every submission.
 */

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const EXEC = "r:x1:impl";

/**
 * Submits "ok" through liveLayer's broker, claude's token file holding `token`; a run bound
 * to codex has the login file `codexLogin` says in its HOME; one bound to agy has one.
 */
const submitLive = (token: string, codexLogin?: boolean, agy = false) => {
  // Short: a Mac socket's path must stay under 104 bytes.
  const root = realpathSync(mkdtempSync("/tmp/flb-"));
  roots.push(root);
  const tokenFile = join(root, "token");
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  const at = (name: string) => join(root, name);
  // Where the Tool Box probes its node when the layer is built.
  mkdirSync(at("checks"));
  mkdirSync(at("codex"));
  writeFileSync(at("codex/.fcktory-codex-home"), "");
  if (codexLogin === true) writeFileSync(at("codex/auth.json"), "stand-in");
  if (agy) {
    const dir = at("agy/.gemini/antigravity-cli");
    mkdirSync(dir, { recursive: true });
    writeFileSync(at("agy/.fcktory-agy-home"), "");
    writeFileSync(join(dir, "antigravity-oauth-token-unified"), "stand-in");
  }
  const layer = liveLayer({
    platform: "mac",
    dirs: {
      db: at("factory.db"),
      trees: at("trees.git"),
      scratch: at("scratch"),
      work: at("work"),
      homes: at("homes"),
      broker: at("b"),
      checks: at("checks"),
      reports: at("reports"),
      deps: at("deps"),
    },
    controller: { id: "ctl-test", leaseMs: 30_000 },
    workerUid: undefined,
    claude: "/opt/claude",
    gitleaks: "/opt/gitleaks",
    tokenFile,
    reserve: 0.2,
    toolchain: undefined,
    lockfile: null,
    claudeOptions: {},
    ...(codexLogin === undefined
      ? {}
      : { codex: { install: { host: "/opt/codex", box: "/opt/codex" }, home: at("codex") } }),
    ...(agy ? { agy: { install: { host: "/opt/agy", box: "/opt/agy" }, home: at("agy") } } : {}),
    say: () => Effect.void,
  });
  return Effect.runPromise(
    Effect.gen(function* () {
      const claim = { scope: [], nodeId: "impl", execId: EXEC, attempt: 1, data: {} };
      yield* append("r", [
        boundTo(
          agy
            ? { ...CLAUDE_BINDING, vendor: "google", cli: "agy" }
            : codexLogin === undefined
              ? CLAUDE_BINDING
              : { ...CLAUDE_BINDING, vendor: "openai", cli: "codex" },
        ),
        { type: "run.started", scope: [], data: {} },
        { type: "node.queued", ...claim },
        { type: "node.started", ...claim },
      ]);
      yield* openExecution({
        execId: EXEC,
        runId: "r",
        nodeId: "impl",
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
        expiresAt: Date.now() + 600_000,
      });
      const capability = "capability-for-live-0123456789";
      const broker = yield* (yield* BrokerHost).open(EXEC, capability);
      const client = mcpClient(
        overSocket("socketPath" in broker ? broker.socketPath : ""),
        capability,
      );
      yield* client.initialize;
      const reply = yield* client.send("tools/call", {
        name: "submit_done",
        arguments: { answer: "ok" },
      });
      return reply.result.structuredContent as unknown;
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
};

describe("liveLayer's broker", () => {
  it.skipIf(!canStartMacBoxes)(
    "takes a clean submission of a claude run: it was given claude's adapter",
    async () => {
      expect(await submitLive(`sk-ant-oat01-${"T".repeat(40)}`)).toEqual({
        accepted: true,
        port: "done",
      });
    },
  );

  it.skipIf(!canStartMacBoxes)(
    "reads the login from the run's own token file: an unusable one refuses",
    async () => {
      expect(await submitLive("not a token")).toMatchObject({ accepted: false, remaining: 1 });
    },
  );

  it.skipIf(!canStartMacBoxes)(
    "takes a codex run's by codex's own login, claude's not asked (M4-2c)",
    async () => {
      expect(await submitLive("not a token", true)).toEqual({ accepted: true, port: "done" });
      expect(await submitLive(`sk-ant-oat01-${"T".repeat(40)}`, false)).toMatchObject({
        accepted: false,
      });
    },
  );

  it.skipIf(!canStartMacBoxes)("takes an agy run's by agy's own login (M4-2i-4)", async () => {
    expect(await submitLive("not a token", undefined, true)).toEqual({
      accepted: true,
      port: "done",
    });
  });
});
