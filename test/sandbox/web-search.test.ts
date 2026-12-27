import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Cause, Deferred, Effect, Layer, Queue, Stream } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { drive } from "../../src/engine/drive.ts";
import {
  BrokerHost,
  GateDesk,
  MapSource,
  Secrets,
  Shipper,
  ToolRunner,
} from "../../src/engine/services.ts";
import { startRun } from "../../src/engine/start.ts";
import { doctor } from "../../src/ir/doctor.ts";
import { compileGraph, step } from "../../src/ir/dsl.ts";
import type { Cast, GraphIR, StepDef } from "../../src/ir/types.ts";
import { agyAdapter } from "../../src/sandbox/agy/adapter.ts";
import type { AiRun } from "../../src/sandbox/ai/adapter.ts";
import { boxExecutorLayer } from "../../src/sandbox/ai/box-executor.ts";
import { claudeAdapter } from "../../src/sandbox/claude/adapter.ts";
import { CLAUDE_ALLOW_HOSTS } from "../../src/sandbox/claude/args.ts";
import { localHomeFs } from "../../src/sandbox/claude/ephemeral-home.ts";
import { initialStream, readStreamLine } from "../../src/sandbox/claude/stream.ts";
import { codexAdapter } from "../../src/sandbox/codex/adapter.ts";
import { buildCodex, CODEX_ALLOW_HOSTS } from "../../src/sandbox/codex/policy.ts";
import { initialCodex, readCodexLine } from "../../src/sandbox/codex/stream.ts";
import {
  type BoxExit,
  type BoxSpec,
  SandboxDriver,
  type SandboxError,
} from "../../src/sandbox/types.ts";
import { seal } from "../../src/store/executions.ts";
import { EMPTY_TREE, treeStoreLayer } from "../../src/tree/store.ts";
import { fakeAgy } from "./agy/fake.ts";
import { fakeInstall } from "./codex/fake.ts";
import { ENV } from "../support/hand-log.ts";
import { type Store, withStore } from "../support/harness.ts";
import { bind } from "../support/quota-world.ts";
import { STRICT_OBJ as S } from "../support/sim-plans.ts";

const roots: Array<string> = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const tempRoot = (prefix: string) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(root);
  return root;
};

const CAPABILITY = `fck_cap_${"c".repeat(43)}`;
const SECRET = "sk-ant-oat01-SECRETSECRETSECRETSECRETSECRET1234";

const BASE_RUN: AiRun = {
  key: "x1",
  timeoutMs: 20_000,
  deadline: Date.now() + 3_600_000,
  model: "claude-sonnet-5-6",
  effort: "low",
  accountId: "owner",
  capability: CAPABILITY,
  mcpBridge: { node: "/opt/node", script: "/opt/bridge.mts", socket: "/tmp/b.sock" },
  files: "/work",
  filesWritable: false,
  prompt: {
    instruction: "Investigate.",
    ports: { done: S },
    input: { ports: [], checks: [] },
  },
  knownSecrets: [CAPABILITY, SECRET],
};

describe("Part B: doctor validation of webSearch on nodes", () => {
  const aiDef = (
    id: string,
    extra: Partial<Extract<StepDef, { kind: "ai" }>> = {},
  ): Extract<StepDef, { kind: "ai" }> => ({
    kind: "ai",
    id,
    executorId: id,
    executorDigest: "d",
    label: id,
    station: "forge",
    role: "@dev",
    workspace: "readonly",
    inputJsonSchema: S,
    portJsonSchemas: { done: S },
    timeoutMs: 60_000,
    ...extra,
  });
  const cast: Cast = { "@dev": bind("anthropic", "claude", "a") };

  it("allows webSearch: true on ai nodes of any workspace and keeps digest identical when absent", async () => {
    const plain = await Effect.runPromise(compileGraph(step(aiDef("a"))));
    const undef = await Effect.runPromise(compileGraph(step(aiDef("a", { webSearch: undefined }))));
    expect(undef.graphDigest).toBe(plain.graphDigest);
    expect("webSearch" in plain.nodes.a!).toBe(false);

    for (const workspace of ["empty", "readonly", "isolated_write", "write_exclusive"] as const) {
      const ir = await Effect.runPromise(
        compileGraph(step(aiDef("a", { workspace, webSearch: true }))),
      );
      expect(doctor(ir, cast, { visibility: "private" })).toEqual([]);
      expect((ir.nodes.a as Extract<GraphIR["nodes"][string], { kind: "ai" }>).webSearch).toBe(
        true,
      );
    }
  });

  it("rejects non-true webSearch values on ai nodes and webSearch on non-ai nodes with INVALID_WEB_SEARCH", async () => {
    for (const bad of [false, "true", 1, null]) {
      const ir = await Effect.runPromise(
        compileGraph(step(aiDef("a", { webSearch: bad as unknown as true }))),
      );
      const diags = doctor(ir, cast, { visibility: "private" });
      expect(diags.map((d) => d.code)).toContain("INVALID_WEB_SEARCH");
    }

    const gateIr = await Effect.runPromise(
      compileGraph(
        step({
          kind: "gate",
          id: "g",
          label: "g",
          station: "control_tower",
          portJsonSchemas: { approve: S },
        }),
      ),
    );
    const tamperedGate: GraphIR = {
      ...gateIr,
      nodes: {
        g: { ...gateIr.nodes.g!, webSearch: true } as unknown as GraphIR["nodes"][string],
      },
    };
    expect(doctor(tamperedGate, cast, { visibility: "private" }).map((d) => d.code)).toContain(
      "INVALID_WEB_SEARCH",
    );

    const toolIr = await Effect.runPromise(
      compileGraph(
        step({
          kind: "tool",
          id: "t",
          checkId: "unit",
          command: ["echo", "ok"],
          label: "t",
          station: "lab_fast",
          exitCodePortMap: { "0": "pass" },
          covers: [],
          timeoutMs: 1_000,
        }),
      ),
    );
    const tamperedTool: GraphIR = {
      ...toolIr,
      nodes: {
        t: { ...toolIr.nodes.t!, webSearch: true } as unknown as GraphIR["nodes"][string],
      },
    };
    expect(doctor(tamperedTool, cast, { visibility: "private" }).map((d) => d.code)).toContain(
      "INVALID_WEB_SEARCH",
    );
  });
});

describe("Part B: Claude adapter & stream webSearch", () => {
  const openClaude = (tools: ReadonlyArray<string>, run: AiRun) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const root = tempRoot("fck-cl-ws-");
          const tokenFile = join(root, "token");
          writeFileSync(tokenFile, SECRET, { mode: 0o600 });
          const adapter = claudeAdapter({
            claude: "/opt/claude/bin/claude",
            mounts: [],
            tools,
            maxTurns: 8,
            homeRoot: join(root, "homes"),
            homeFs: localHomeFs,
            tokenFile,
          });
          const login = yield* adapter.login;
          const session = yield* login.open(run);
          return { argv: session.argv, allowHosts: session.allowHosts };
        }),
      ),
    );

  it("keeps argv and allowHosts unchanged without webSearch, adds WebSearch once with webSearch: true", async () => {
    const base = await openClaude(["Read", "Grep"], BASE_RUN);
    const withWs = await openClaude(["Read", "Grep"], { ...BASE_RUN, webSearch: true });
    const dedup = await openClaude(["Read", "WebSearch"], { ...BASE_RUN, webSearch: true });

    expect(base.argv[base.argv.indexOf("--tools") + 1]).toBe("Read,Grep");
    expect(base.argv[base.argv.indexOf("--allowedTools") + 1]).toBe(
      "Read,Grep,mcp__fck__submit_done",
    );
    expect(base.allowHosts).toEqual(CLAUDE_ALLOW_HOSTS);

    expect(withWs.argv[withWs.argv.indexOf("--tools") + 1]).toBe("Read,Grep,WebSearch");
    expect(withWs.argv[withWs.argv.indexOf("--allowedTools") + 1]).toBe(
      "Read,Grep,WebSearch,mcp__fck__submit_done",
    );
    expect(withWs.argv.join(" ")).not.toContain("WebFetch");
    expect(withWs.allowHosts).toEqual(CLAUDE_ALLOW_HOSTS);

    expect(dedup.argv[dedup.argv.indexOf("--tools") + 1]).toBe("Read,WebSearch");
  });

  it("observes WebSearch query with redaction and ignores result bodies", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: {
        id: "m1",
        content: [
          {
            type: "tool_use",
            id: "t1",
            name: "WebSearch",
            input: { query: `Node 26 release ${CAPABILITY} notes` },
          },
        ],
      },
    });
    const { observations } = readStreamLine(initialStream, line, "owner", [CAPABILITY]);
    expect(observations).toEqual([
      { _tag: "activity", toolKind: "fetch", gist80: "WebSearch: Node 26 release … notes" },
    ]);
    expect(JSON.stringify(observations)).not.toContain("fck_cap_");
  });

  it("names the tool alone when it says no words, or is another tool", () => {
    const gists = (name: string, input: unknown) =>
      readStreamLine(
        initialStream,
        JSON.stringify({
          type: "assistant",
          message: { id: "m1", content: [{ type: "tool_use", id: "t1", name, input }] },
        }),
        "owner",
        [],
      ).observations;
    expect(gists("WebSearch", {})).toEqual([
      { _tag: "activity", toolKind: "fetch", gist80: "WebSearch" },
    ]);
    expect(gists("WebSearch", { query: "x".repeat(200) })).toEqual([
      { _tag: "activity", toolKind: "fetch", gist80: `WebSearch: ${"x".repeat(69)}` },
    ]);
    expect(gists("Grep", { query: "words" })).toEqual([
      { _tag: "activity", toolKind: "search", gist80: "Grep" },
    ]);
  });
});

describe("Part B: Codex policy & stream webSearch", () => {
  const CODEX_INPUT = {
    codex: "/opt/vendors/codex/bin/codex",
    model: "gpt-6-luna",
    effort: "low",
    mcpServer: "fck",
    mcpBridge: { node: "/opt/node", script: "/opt/bridge.mts", socket: "/run/fck/broker.sock" },
    mcpCapability: CAPABILITY,
    mcpTools: ["submit_done"],
  };

  it("switches web_search from disabled to live only when webSearch: true, leaving rest byte-identical", () => {
    const off = buildCodex(CODEX_INPUT);
    const on = buildCodex({ ...CODEX_INPUT, webSearch: true });
    expect(off.ok && on.ok).toBe(true);
    if (!off.ok || !on.ok) return;
    expect(off.config).toContain('web_search = "disabled"');
    expect(on.config).toContain('web_search = "live"');
    expect(on.config).toBe(off.config.replace('web_search = "disabled"', 'web_search = "live"'));
    expect(on.argv).toEqual(off.argv);
    expect(CODEX_ALLOW_HOSTS).toEqual(["chatgpt.com", "auth.openai.com"]);
  });

  it("allows real codex web_search items only with webSearch: true, observes redacted query, and still rejects unknown items", () => {
    const runOff = {
      accountId: "owner",
      model: "gpt-6-luna",
      mcpServer: "fck",
      mcpTools: ["submit_done"],
      knownSecrets: [CAPABILITY],
    };
    const runOn = { ...runOff, webSearch: true };
    const startedLine = JSON.stringify({
      type: "item.started",
      item: {
        id: "item_2",
        type: "web_search",
        call_id: "exec-1",
        query: "",
        action: { type: "other" },
      },
    });
    const completedLine = JSON.stringify({
      type: "item.completed",
      item: {
        id: "item_2",
        type: "web_search",
        call_id: "exec-1",
        query: `node 26 ${CAPABILITY} docs`,
        action: { type: "search", query: `node 26 ${CAPABILITY} docs` },
        results: [{ title: "Very long body", content: "DO NOT LOG THIS RESULT BODY" }],
      },
    });

    // Without webSearch: violation
    const offStart = readCodexLine(initialCodex, startedLine, runOff, 0);
    expect(offStart.state.violated).toBe(true);
    expect(offStart.observations).toEqual([
      { _tag: "activity", toolKind: "other", gist80: "not allowed: web_search" },
    ]);

    // With webSearch: allowed, query observed on completed with redaction, no results body
    const onStart = readCodexLine(initialCodex, startedLine, runOn, 0);
    expect(onStart.state.violated).toBe(false);
    expect(onStart.observations).toEqual([]);
    const onDone = readCodexLine(onStart.state, completedLine, runOn, 0);
    expect(onDone.state.violated).toBe(false);
    expect(onDone.observations).toEqual([
      { _tag: "activity", toolKind: "search", gist80: "web_search: node 26 … docs" },
    ]);
    expect(JSON.stringify(onDone.observations)).not.toContain("DO NOT LOG");
    expect(JSON.stringify(onDone.observations)).not.toContain("fck_cap_");

    // A page the vendor opened for it is on record too
    const opened = {
      type: "item.completed",
      item: {
        type: "web_search",
        query: "",
        action: { type: "open_page", url: `https://nodejs.org/${CAPABILITY}/a` },
      },
    };
    expect(readCodexLine(initialCodex, JSON.stringify(opened), runOn, 0).observations).toEqual([
      { _tag: "activity", toolKind: "search", gist80: "web_search: https://nodejs.org/…/a" },
    ]);

    const unsaid = { type: "item.completed", item: { type: "web_search", query: "node" } };
    expect(readCodexLine(initialCodex, JSON.stringify(unsaid), runOn, 0).observations).toEqual([
      { _tag: "activity", toolKind: "search", gist80: "web_search: node" },
    ]);

    // Unknown items still violate even with webSearch: true
    for (const bad of [{ type: "command_execution", command: "ls" }, { type: "something_new" }]) {
      const res = readCodexLine(
        initialCodex,
        JSON.stringify({ type: "item.started", item: bad }),
        runOn,
        0,
      );
      expect(res.state.violated).toBe(true);
    }
  });
});

describe("Part B: end-to-end plumbing services -> box-executor -> 3 adapters", () => {
  const driveBox = (cli: "claude" | "codex" | "agy", webSearch?: true) =>
    withStore(
      Effect.gen(function* () {
        const root = tempRoot(`fck-plumb-${cli}-`);
        const at = (...parts: ReadonlyArray<string>) => join(root, ...parts);
        const captured: { spec?: BoxSpec; config?: string; agent?: string } = {};

        const makeAdapter = () => {
          if (cli === "claude") {
            const tokenFile = at("token");
            writeFileSync(tokenFile, SECRET, { mode: 0o600 });
            return claudeAdapter({
              claude: "/opt/claude/bin/claude",
              mounts: [],
              tools: ["Read"],
              maxTurns: 4,
              homeRoot: at("claude-homes"),
              homeFs: localHomeFs,
              tokenFile,
            });
          }
          if (cli === "codex") {
            fakeInstall(at("codex-install"), {});
            mkdirSync(at("codex-home"), { recursive: true });
            writeFileSync(at("codex-home", ".fcktory-codex-home"), "");
            writeFileSync(at("codex-home", "auth.json"), '{"stand":"in"}', { mode: 0o600 });
            return codexAdapter({
              install: { host: at("codex-install"), box: at("codex-install") },
              mounts: [],
              home: at("codex-home"),
              homeFs: localHomeFs,
              lockFile: () => at("codex.lock"),
              aliveBoxes: Effect.succeed([]),
            });
          }
          const tokenPath = ".gemini/antigravity-cli/antigravity-oauth-token-unified";
          fakeAgy(at("agy-install"), {});
          mkdirSync(dirname(at("agy-home", tokenPath)), { recursive: true });
          writeFileSync(at("agy-home", ".fcktory-agy-home"), "");
          writeFileSync(at("agy-home", tokenPath), "stand-in", { mode: 0o600 });
          writeFileSync(at("agy-home", `${tokenPath}-session`), "", { mode: 0o600 });
          return agyAdapter({
            install: { host: at("agy-install"), box: at("agy-install") },
            mounts: [],
            home: at("agy-home"),
            homeFs: localHomeFs,
            lockFile: () => at("agy.lock"),
            aliveBoxes: Effect.succeed([]),
          });
        };

        const adapter = makeAdapter();
        const vendor = cli === "claude" ? "anthropic" : cli === "codex" ? "openai" : "google";
        const model =
          cli === "claude" ? "claude-sonnet-5-6" : cli === "codex" ? "gpt-6-luna" : "gemini-helium";
        const graph = yield* compileGraph(
          step({
            kind: "ai",
            id: "work",
            executorId: "work",
            executorDigest: "d",
            label: "work",
            station: "design_room",
            role: "@w",
            workspace: "readonly",
            ...(webSearch === true ? { webSearch: true as const } : {}),
            inputJsonSchema: S,
            portJsonSchemas: { done: S },
            timeoutMs: 30_000,
          }),
        );
        const runId = `plumb-${cli}-${webSearch ? "on" : "off"}`;
        yield* startRun({
          runId,
          graph,
          cast: { "@w": bind(vendor, cli, model) },
          policy: { visibility: "private" },
          instructions: {
            work: {
              template: "do work",
              digest: createHash("sha256").update("do work").digest("hex"),
            },
          },
          mode: "simulate",
          env: { ...ENV, baseTreeSha: EMPTY_TREE },
        });

        const store = yield* Effect.context<Store>();
        const driver = Layer.succeed(SandboxDriver, {
          name: "linux-bwrap",
          capabilities: {
            memoryLimit: true,
            tasksLimit: true,
            reclaimsDetached: true,
            privateLoopback: true,
            syscallFilter: true,
            hidesHostServices: true,
            remapsPaths: true,
            freezesAll: true,
          },
          boxTools: { node: "/opt/fck/node/bin/node", mcpBridge: "/opt/fck/mcp-bridge.mts" },
          sweep: () => Effect.succeed([]),
          open: (spec: BoxSpec) =>
            Effect.gen(function* () {
              captured.spec = spec;
              if (cli === "codex") {
                captured.config = readFileSync(at("codex-home", "config.toml"), "utf8");
              }
              if (cli === "agy") {
                captured.agent = readFileSync(
                  at("agy-home", ".gemini", "config", "agents", "fcktory.md"),
                  "utf8",
                );
              }
              const out = yield* Queue.unbounded<Uint8Array, SandboxError | Cause.Done>();
              const err = yield* Queue.unbounded<Uint8Array, Cause.Done>();
              const exited = yield* Deferred.make<BoxExit>();
              yield* seal(`${runId}:x1:work`, "done", {}).pipe(Effect.orDie, Effect.provide(store));
              if (cli === "codex") {
                yield* Queue.offer(
                  out,
                  Buffer.from(
                    `${JSON.stringify({
                      type: "item.completed",
                      item: {
                        id: "item_2",
                        type: "web_search",
                        query: "node 26",
                        action: { type: "search", query: "node 26" },
                      },
                    })}\n${JSON.stringify({ type: "turn.completed", usage: {} })}\n`,
                  ),
                );
              } else if (cli === "agy") {
                yield* Queue.offer(
                  out,
                  Buffer.from(
                    `${JSON.stringify({
                      jsonrpc: "2.0",
                      method: "session/update",
                      params: {
                        sessionId: "s",
                        update: {
                          sessionUpdate: "tool_call",
                          toolCallId: "ws-1",
                          status: "completed",
                          name: "search_web",
                          args: { domain: "nodejs.org", query: "node 26" },
                          kind: "search",
                        },
                      },
                    })}\n${JSON.stringify({
                      jsonrpc: "2.0",
                      id: 9,
                      result: { stopReason: "end_turn", usage: { totalTokens: 5 } },
                    })}\n`,
                  ),
                );
              } else {
                yield* Queue.offer(
                  out,
                  Buffer.from(
                    `${JSON.stringify({
                      type: "result",
                      subtype: "success",
                      is_error: false,
                      usage: {},
                    })}\n`,
                  ),
                );
              }
              yield* Deferred.succeed(exited, { code: 0, signal: null, reason: "exited" });
              yield* Queue.end(out);
              yield* Queue.end(err);
              return {
                writeStdin: () => Effect.void,
                closeStdin: Effect.void,
                stdout: Stream.fromQueue(out),
                stderr: Stream.fromQueue(err),
                exit: Deferred.await(exited),
                terminate: () => Deferred.await(exited),
                freeze: Effect.void,
                thaw: Effect.void,
                status: Effect.succeed("exited" as const),
              };
            }),
        } as SandboxDriver["Service"]);

        const tree = treeStoreLayer({ gitDir: at("trees.git"), scratch: at("scratch") });
        const ai = boxExecutorLayer({
          adapters: [adapter],
          workRoot: at("work"),
          findsSecrets: () => Effect.succeed(false),
          limits: { memoryMaxBytes: 1 << 28, tasksMax: 32, cpuQuotaPercent: 100 },
        }).pipe(Layer.provide(Layer.merge(driver, tree)));

        const parts = Layer.mergeAll(
          ai,
          Layer.succeed(ToolRunner, {
            fingerprint: Effect.succeed({
              toolchainDigest: ENV.toolchainDigest,
              depsDigest: ENV.depsDigest,
            }),
            check: () => Effect.die("no tools"),
          }),
          Layer.succeed(GateDesk, { present: () => Effect.die("no gate") }),
          Layer.succeed(Shipper, { ship: () => Effect.die("no ship") }),
          Layer.succeed(MapSource, { keys: () => Effect.die("no map") }),
          Layer.succeed(BrokerHost, {
            open: () => Effect.succeed({ socketPath: "/tmp/fck-fake-broker.sock" }),
          }),
          Layer.succeed(Secrets, { capability: () => Effect.succeed(CAPABILITY) }),
        );

        const finalState = yield* drive(runId, "simulate").pipe(Effect.provide(parts));
        return { finalState, captured };
      }),
    );

  it("delivers webSearch from GraphIR through services -> box-executor -> Claude adapter", async () => {
    const off = await driveBox("claude");
    const on = await driveBox("claude", true);
    expect(off.finalState.run.status).toBe("completed");
    expect(on.finalState.run.status).toBe("completed");
    expect(off.captured.spec?.argv[off.captured.spec.argv.indexOf("--tools") + 1]).toBe("Read");
    expect(on.captured.spec?.argv[on.captured.spec.argv.indexOf("--tools") + 1]).toBe(
      "Read,WebSearch",
    );
    expect(on.captured.spec?.network).toEqual(off.captured.spec?.network);
  });

  it("delivers webSearch from GraphIR through services -> box-executor -> Codex adapter", async () => {
    const off = await driveBox("codex");
    const on = await driveBox("codex", true);
    // Box emitted a web_search item: fails without mark, succeeds with mark
    expect(off.finalState.run.status).toBe("failed");
    expect(on.finalState.run.status).toBe("completed");
    expect(off.captured.config).toContain('web_search = "disabled"');
    expect(on.captured.config).toContain('web_search = "live"');
    expect(on.captured.spec?.network).toEqual(off.captured.spec?.network);
  });

  it("delivers webSearch from GraphIR through services -> box-executor -> agy adapter", async () => {
    const off = await driveBox("agy");
    const on = await driveBox("agy", true);
    // Box emitted a search_web tool_call: fails without mark, succeeds with mark
    expect(off.finalState.run.status).toBe("failed");
    expect(on.finalState.run.status).toBe("completed");
    expect(off.captured.agent).toContain("tools: [read_file]");
    expect(on.captured.agent).toContain("tools: [read_file, search_web]");
    expect(on.captured.spec?.network).toEqual(off.captured.spec?.network);
  });
});
