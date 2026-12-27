/**
 * `fcktory replay --yes` end to end (docs/design/m4-council-replay.md §4), in real Mac boxes with
 * FCK_SANDBOX_IT=mac: a fake claude, the real driver, broker, tools and CLI. The case's graph has
 * a ship behind its Gate. No model, no real login, no GitHub.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { afterAll, describe, expect, it } from "vitest";
import { captureRunToDirectory } from "../../src/capture/capture.ts";
import { policyDigestOf } from "../../src/engine/plan.ts";
import { council } from "../../src/ir/council.ts";
import { compileGraph, on, seq, step } from "../../src/ir/dsl.ts";
import type { Flow, RepoPolicy, StepDef } from "../../src/ir/types.ts";
import type { DurableEvent, EventDraft } from "../../src/schema/types.ts";
import { append, bellsLayer } from "../../src/store/events.ts";
import { layer as sqlLayer, ReadSql } from "../../src/store/sql.ts";
import { EMPTY_TREE, TreeStore, treeStoreLayer } from "../../src/tree/store.ts";
import { instructionsFor } from "../support/created.ts";
import { logOf } from "../support/stage.ts";

const BIN = join(import.meta.dirname, "../../bin/fcktory.ts");
const EMPTY = { type: "object", properties: {}, required: [], additionalProperties: false };

const FIXED = "exports.add = (a, b) => a + b;";
/** What the fake says of the files it was told of. */
const TOLD = ["told who did what, and what changed", "told nothing"];
/** A review with one finding, of the fixed line. */
const found = (severity: string, evidence = "read it") => ({
  findings: [
    {
      path: "math.js",
      lines: { from: 1, to: 1, quote: FIXED },
      category: "correctness",
      severity,
      claim: "it adds strings",
      evidence,
      origin: "preexisting",
    },
  ],
  cleared: [],
  prior: [],
});

/**
 * The fake claude. The file `mode` beside it, which the test changes between processes: `fix`
 * fixes math.js and submits, `find` finds fault with its first line, `linger` never submits, `break` dies at once, and a number is the Unix second until which
 * its quota is out.
 */
const fake = (dir: string) => `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const argv = process.argv.slice(2);
const server = Object.values(JSON.parse(fs.readFileSync(argv[argv.indexOf("--mcp-config") + 1], "utf8")).mcpServers)[0];
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const mode = fs.readFileSync(${JSON.stringify(dir)} + "/mode", "utf8").trim();
let asked = "";
process.stdin.on("data", (d) => (asked += d));
process.stdin.on("end", () => {
  out({ type: "system", subtype: "init" });
  if (mode === "break") process.exit(1);
  if (mode === "linger") return setInterval(() => out({ type: "system", subtype: "busy" }), 1000);
  const resetsAt = Number(mode);
  if (resetsAt * 1000 > Date.now()) {
    out({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt } });
    out({ type: "result", subtype: "success", is_error: true, api_error_status: 429, usage: {} });
    process.exit(1);
  }
  // The reviewer's work tree is read-only.
  try { fs.writeFileSync("math.js", "exports.add = (a, b) => a + b;\\n"); } catch {}
  const bridge = spawn(server.command, server.args, { env: server.env, stdio: ["pipe", "pipe", "inherit"] });
  const send = (m) => bridge.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
  bridge.stdout.on("data", (d) => {
    if (!String(d).includes('"id":2')) return;
    bridge.stdin.end();
    out({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.001, usage: { input_tokens: 10, output_tokens: 5 } });
    process.exit(0);
  });
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake", version: "1" } } });
  send({ method: "notifications/initialized" });
  const evidence = /### impl: done[^]*These files changed since this run began[^]*math\\.js/.test(asked) ? ${JSON.stringify(TOLD[0])} : ${JSON.stringify(TOLD[1])};
  const review = ${JSON.stringify(found("major"))};
  review.findings[0].evidence = evidence;
  send({ id: 2, method: "tools/call", params: mode === "find" ? { name: "submit_rejected", arguments: review } : { name: "submit_done", arguments: {} } });
});
`;

const ai = (id: string, role: string, more: object) =>
  step({
    kind: "ai",
    id,
    executorId: id,
    executorDigest: id,
    label: id,
    role,
    inputJsonSchema: EMPTY,
    portJsonSchemas: { done: EMPTY },
    timeoutMs: 60_000,
    retry: { max: 1, on: ["lease_lost"] },
    ...more,
  } as unknown as StepDef);
const FLOW = seq(
  ai("impl", "@dev", { station: "forge", workspace: "write_exclusive" }),
  step({
    kind: "tool",
    id: "t",
    checkId: "unit",
    command: ["node", "--test"],
    label: "unit tests",
    station: "lab_fast",
    exitCodePortMap: { "0": "pass", "1": "fail" },
    covers: ["unit"],
    timeoutMs: 60_000,
  }),
  ai("look", "@reviewer", { station: "council_room", workspace: "readonly" }),
  on(
    step({
      kind: "gate",
      id: "g",
      label: "g",
      station: "control_tower",
      portJsonSchemas: { approve: EMPTY },
    }),
    {
      approve: step({
        kind: "ship",
        id: "s",
        label: "s",
        station: "shipping_dock",
        action: "create_pr",
        capabilities: ["github_ship"],
        requiredChecks: ["unit"],
        portJsonSchemas: { shipped: EMPTY, conflict: EMPTY, blocked: EMPTY },
      } as unknown as StepDef),
    },
  ),
);
/** One whose reviewer finds, with neither a check nor a ship. */
const REVIEWED = seq(
  ai("impl", "@dev", { station: "forge", workspace: "write_exclusive" }),
  (
    council({
      id: "c",
      reviewers: { a: { role: "@reviewer" }, b: { role: "@reviewer" } },
      timeoutMs: 60_000,
    }) as Extract<Flow, { readonly _tag: "par" }>
  ).branches.a!,
  step({
    kind: "gate",
    id: "g",
    label: "g",
    station: "control_tower",
    portJsonSchemas: { approve: EMPTY, amend: EMPTY },
  }),
);
const POLICY: RepoPolicy = { visibility: "private", reviewIndependence: "context" };
const bind = (model: string) => ({
  vendor: "anthropic",
  cli: "claude",
  accountId: "owner",
  model,
  authProfile: "subscription",
});
const OLD = { "@dev": bind("claude-haiku-5-5"), "@reviewer": bind("claude-haiku-5-5") };
const REVIEW = {
  v: 1,
  reviewers: [{ role: "@reviewer" }],
  verify: false,
  stopWhenUnchanged: 2,
  preexisting: "note",
};
const NEW = { "@dev": bind("claude-sonnet-5-6"), "@reviewer": bind("claude-haiku-5-5") };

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

  /** A factory with one captured run, and the CLI on it; `reviewed`: a human turned its change down. */
  const world = async ({ reviewed = false } = {}) => {
    const root = temp(join(tmpdir(), "fck-rp-"));
    const childTmp = temp("/tmp/fckrp-");
    const broker = temp("/tmp/fcr-");
    const at = (...path: ReadonlyArray<string>) => join(root, ...path);
    const db = at("state", "control", "factory.db");
    const treesDir = at("state", "control", "trees.git");
    mkdirSync(at("state", "control"), { recursive: true });
    mkdirSync(at("claude"));
    writeFileSync(
      at("claude", "claude.cjs"),
      `#!${realpathSync(process.execPath)}\n${fake(at("claude"))}`,
      { mode: 0o755 },
    );
    writeFileSync(at("token"), `sk-ant-oat01-fake${"0".repeat(32)}\n`, { mode: 0o600 });
    mkdirSync(at("repo", "test"), { recursive: true });
    writeFileSync(at("repo", "math.js"), "exports.add = (a, b) => a - b;\n");
    writeFileSync(
      at("repo", "test", "math.test.js"),
      'require("node:test")("adds", () => require("node:assert").strictEqual(require("../math.js").add(2, 3), 5));\n',
    );
    const graph = await Effect.runPromise(compileGraph(reviewed ? REVIEWED : FLOW));
    const [base, change] = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* TreeStore;
          const one = yield* store.snapshot(at("repo"), EMPTY_TREE);
          writeFileSync(at("repo", "math.js"), `${FIXED}\n`);
          return [one, yield* store.snapshot(at("repo"), one)] as const;
        }).pipe(Effect.provide(treeStoreLayer({ gitDir: treesDir, scratch: at("s") }))),
      ),
    );
    /** What a log has of an execution that ended, and of the way on from it. */
    const ended = (nodeId: string, execId: string, port: string, output: object, tree?: string) => [
      { type: "node.started", nodeId, execId, data: {} },
      { type: "exec.sealing", nodeId, execId, data: { port, output } },
      { type: "exec.sealed", nodeId, execId, data: tree === undefined ? {} : { treeSha: tree } },
      { type: "node.completed", nodeId, execId, data: { port } },
      ...graph.edges
        .filter((e) => e.fromNodeId === nodeId && e.fromPort === port)
        .map(({ id, fromNodeId, fromPort, toNodeId }) => ({
          type: "edge.traversed",
          data: { edgeId: id, fromNodeId, fromPort, toNodeId, isBackEdge: false },
        })),
    ];
    const policyDigest = await Effect.runPromise(policyDigestOf(POLICY));
    const events = [
      {
        type: "run.created",
        scope: [],
        data: {
          graph,
          mode: "live",
          cast: OLD,
          policy: POLICY,
          policyDigest,
          env: { baseTreeSha: base, toolchainDigest: "t", depsDigest: "d" },
          instructions: instructionsFor(graph),
          review: REVIEW,
        },
      },
      { type: "run.started", scope: [], data: {} },
      ...(reviewed
        ? [
            ...ended("impl", "e1", "done", {}, change),
            ...ended("c_a", "e2", "approved", found("minor")),
            {
              type: "gate.opened",
              nodeId: "g",
              data: { gateId: "g1", sourceTreeSha: change },
            },
            { type: "gate.resolved", nodeId: "g", data: { gateId: "g1", port: "amend" } },
            { type: "run.cancelled", data: {} },
          ].map((e) => ({ scope: [], ...e }))
        : [{ type: "run.failed", scope: [], data: { failure: "crash" } }]),
    ] as unknown as ReadonlyArray<EventDraft>;
    const inDb = <A, E>(look: Effect.Effect<A, E, any>) =>
      Effect.runPromise(
        Effect.scoped(
          look.pipe(Effect.provide(Layer.mergeAll(sqlLayer(db), bellsLayer, NodeServices.layer))),
        ) as Effect.Effect<A, E>,
      );
    await inDb(
      Effect.gen(function* () {
        yield* append("source", events);
        yield* captureRunToDirectory({
          runId: "source",
          caseId: "case-1",
          treesDir,
          outDir: at("state", "captures", "case-1"),
        });
      }),
    );
    const turns = (maxTurns: number) =>
      writeFileSync(
        at("spec.json"),
        JSON.stringify({
          cast: NEW,
          claude: { mounts: [{ host: at("claude") }], tools: ["Read"], maxTurns },
        }),
      );
    turns(4);
    const cli = (args: ReadonlyArray<string>) => {
      const child = spawn(process.execPath, [BIN, ...args], {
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
    return {
      cli,
      replay: (...args: ReadonlyArray<string>) =>
        cli([
          "replay",
          "--case",
          "case-1",
          "--spec",
          at("spec.json"),
          "--scope",
          reviewed ? "review" : "full",
          "--state-dir",
          at("state"),
          "--broker-dir",
          broker,
          "--driver",
          "mac",
          "--claude",
          at("claude", "claude.cjs"),
          "--token-file",
          at("token"),
          "--lease-ms",
          "2000",
          ...args,
        ]),
      mode: (mode: string) => writeFileSync(at("claude", "mode"), mode),
      turns,
      state: at("state"),
      base,
      change,
      caseFile: at("state", "captures", "case-1", "case.json"),
      log: (runId: string): Promise<ReadonlyArray<DurableEvent>> => inDb(logOf(runId)),
      runs: () =>
        inDb(
          ReadSql.use((sql) =>
            Effect.map(
              sql<{
                runId: string;
              }>`SELECT run_id AS runId FROM events WHERE seq = 1 ORDER BY gseq`,
              (rows) => rows.map(({ runId }) => runId).filter((runId) => runId !== "source"),
            ),
          ),
        ),
    };
  };
  const idIn = (out: string) => /replay-[a-z0-9]+-[0-9a-f]{8}/.exec(out)![0];
  const models = (log: ReadonlyArray<DurableEvent>) =>
    log.flatMap((e) =>
      e.type === "node.started" && e.data.binding !== undefined ? [e.data.binding.model] : [],
    );
  const typesOf = (log: ReadonlyArray<DurableEvent>) => log.map(({ type }) => type as string);
  const RANKING = /勝ち|負け|優れ|劣|良い|悪い|おすすめ|推奨|wins?\b|better|worse/i;
  const until = async (what: string, done: () => boolean | Promise<boolean>) => {
    for (const from = Date.now(); !(await done());) {
      if (Date.now() - from > 60_000) throw new Error(`no ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };

  describe("fcktory replay --yes, in real Mac boxes", () => {
    it("runs both casts to their Gate, ends there, and says what each did; then reuses the old", async () => {
      const w = await world();
      w.mode("fix");
      const before = { case: readFileSync(w.caseFile, "utf8"), log: await w.log("source") };
      const first = w.replay("--yes");
      expect(await first.ended, first.said.err + first.said.out).toBe(0);
      const id = idIn(first.said.out);
      expect(await w.runs()).toEqual([`${id}-old`, `${id}-new`]);
      const logs = [await w.log(`${id}-old`), await w.log(`${id}-new`)];
      expect(logs.map(models)).toEqual([
        ["claude-haiku-5-5", "claude-haiku-5-5"],
        ["claude-sonnet-5-6", "claude-haiku-5-5"],
      ]);
      for (const log of logs) {
        const types = typesOf(log);
        expect(types.slice(-2)).toEqual(["gate.opened", "run.cancelled"]);
        expect(types.filter((type) => /^ship\.|gate\.resolved/.test(type))).toEqual([]);
        expect(log[0]!.data).toMatchObject({
          replay: { caseId: "case-1", sourceRunId: "source", scope: "full" },
          review: REVIEW,
        });
      }
      const shown = first.said.out.slice(first.said.out.lastIndexOf("case-1  比較"));
      expect(shown).toContain("着いた（g");
      expect(shown).toContain("unit 合格");
      expect(shown).toContain("環境が違う");
      expect(shown).toContain("1 回ずつの結果です");
      expect(first.said.out).not.toMatch(RANKING);
      // Nobody is asked, and the case and its run are as they were.
      const gates = w.cli(["gate", "list", "--state-dir", w.state]);
      expect(await gates.ended, gates.said.err).toBe(0);
      expect(gates.said.out).not.toContain(id);
      expect({ case: readFileSync(w.caseFile, "utf8"), log: await w.log("source") }).toEqual(
        before,
      );

      // Shown again without a start, and told as a result that is there.
      const again = w.replay("--resume", id);
      expect(await again.ended, again.said.err).toBe(0);
      expect(again.said.out).toBe(shown);
      // A result on other settings of this machine is none to stand on.
      w.turns(5);
      const other = w.replay("--yes", "--baseline", "reuse");
      expect(await other.ended).toBe(1);
      expect(other.said.err + other.said.out).toContain("settings of this machine");
      expect(await w.runs()).toHaveLength(2);
      w.turns(4);
      const reuse = w.replay("--yes", "--baseline", "reuse", "--json");
      expect(await reuse.ended, reuse.said.err).toBe(0);
      const lines = reuse.said.out
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, any>);
      expect(lines[0]).toMatchObject({ event: "replay.estimate", runs: 1 });
      const compared = lines.at(-1)!;
      expect(compared).toMatchObject({ event: "replay.compared", complete: true, reused: true });
      expect(compared.old.runId).toBe(`${id}-old`);
      expect(compared.earlier.map((one: { id: string }) => one.id)).toEqual([id]);
      expect(await w.runs()).toHaveLength(3);
    }, 240_000);

    it("goes on with one that was killed while its AI ran", async () => {
      const w = await world();
      w.mode("linger");
      const first = w.replay("--yes", "--baseline", "recorded");
      await until("start", async () => {
        const [run] = await w.runs();
        return run !== undefined && typesOf(await w.log(run)).includes("node.started");
      });
      first.kill();
      expect(await first.ended).toBe("SIGKILL");
      const id = idIn(first.said.out);
      expect(existsSync(join(w.state, "replays", "case-1", `${id}-new.begun`))).toBe(true);
      const shown = w.replay("--resume", id);
      expect(await shown.ended, shown.said.err).toBe(0);
      expect(shown.said.out).toContain("途中");
      expect(shown.said.out).not.toContain("最初の Gate\n");
      w.mode("fix");
      const next = w.replay("--resume", id, "--yes");
      expect(await next.ended, next.said.err).toBe(0);
      expect(next.said.out).toContain("着いた（g");
      expect(await w.runs()).toEqual([`${id}-new`]);
      const types = typesOf(await w.log(`${id}-new`));
      expect(types.slice(-2)).toEqual(["gate.opened", "run.cancelled"]);
    }, 240_000);

    it("has the reviewers alone look again at the change a human turned down", async () => {
      const w = await world({ reviewed: true });
      w.mode("find");
      const first = w.replay("--yes");
      expect(await first.ended, first.said.err + first.said.out).toBe(0);
      const id = idIn(first.said.out);
      expect(await w.runs()).toEqual([`${id}-old`, `${id}-new`]);
      for (const log of [await w.log(`${id}-old`), await w.log(`${id}-new`)]) {
        expect(models(log)).toEqual(["claude-haiku-5-5"]);
        const types = typesOf(log);
        expect(types.slice(-2)).toEqual(["gate.opened", "run.cancelled"]);
        expect(types.filter((type) => /^ship\.|^check\.|gate\.resolved/.test(type))).toEqual([]);
        expect(log[0]!.data).toMatchObject({
          env: { baseTreeSha: w.change },
          cast: { "@reviewer": OLD["@reviewer"] },
          replay: {
            caseId: "case-1",
            sourceRunId: "source",
            scope: "review",
            baseTreeSha: w.base,
          },
          review: REVIEW,
        });
        // Its run begins from the change: what changed is told from before it all the same.
        const said = log.flatMap((e) => (e.type === "exec.sealing" ? [e.data.output] : []));
        expect(said).toMatchObject([{ findings: [{ evidence: TOLD[0] }] }]);
      }
      // Both casts are told the same, all of it on record.
      const [told, same] = await Promise.all(
        ["old", "new"].map(async (which) => (await w.log(`${id}-${which}`))[0]!.data),
      );
      expect(JSON.stringify(told)).toContain("recorded in an earlier run");
      expect(same).toMatchObject({
        instructions: (told as { readonly instructions: object }).instructions,
      });
      // One finding, of all three: the quote was looked up in the tree under review.
      expect(first.said.out).toContain("math.js:1（正しさ）  元の記録・元の配役・新しい配役");
      expect(first.said.out).toContain("前からあった欠陥という見立て");
      expect(first.said.out).toContain("受け取った物を、記録からの引用として渡しました。");
      expect(first.said.out).toContain("元の人の答え  amend");
      expect(first.said.out).not.toMatch(RANKING);
      const again = w.replay("--resume", id, "--json");
      expect(await again.ended, again.said.err).toBe(0);
      expect(JSON.parse(again.said.out)).toMatchObject({
        complete: true,
        scope: "review",
        treeSha: w.change,
        side: { groups: [{ by: ["source", "old", "new"] }] },
      });
      // Without the tree nobody can tell whether two findings are of one place.
      renameSync(join(w.state, "control", "trees.git"), join(w.state, "aside.git"));
      const blind = w.replay("--resume", id);
      expect(await blind.ended, blind.said.err).toBe(0);
      expect(blind.said.out).toContain("審査した木を読めない");
      expect(blind.said.out).not.toContain("math.js:1");
      expect(await w.runs()).toHaveLength(2);
      // The case's bundle has them both: what is looked at, and what it is a change of.
      const anew = w.replay("--yes", "--baseline", "recorded");
      expect(await anew.ended, anew.said.err).toBe(0);
      const { integritySha256 } = JSON.parse(readFileSync(w.caseFile, "utf8"));
      const kept = ["base", "reviewed"].map((name) =>
        execFileSync(
          "git",
          ["rev-parse", "--verify", `refs/fcktory/replays/${integritySha256}/${name}^{tree}`],
          { cwd: join(w.state, "control", "trees.git"), encoding: "utf8" },
        ).trim(),
      );
      expect(kept).toEqual([w.base, w.change]);
      const log = await w.log(`${idIn(anew.said.out)}-new`);
      const said = log.flatMap((e) => (e.type === "exec.sealing" ? [e.data.output] : []));
      expect(said).toMatchObject([{ findings: [{ evidence: TOLD[0] }] }]);
    }, 240_000);

    it("runs no new cast where the old one's run broke", async () => {
      const w = await world();
      w.mode("break");
      const first = w.replay("--yes");
      expect(await first.ended).toBe(1);
      const id = idIn(first.said.out);
      expect(first.said.out).toContain("環境の失敗で終わった（crash）");
      expect(first.said.err + first.said.out).toContain("--baseline recorded");
      expect(await w.runs()).toEqual([`${id}-old`]);
    }, 240_000);

    it("stops at a spent quota with 75, compares nothing, and goes on with the same AI", async () => {
      const w = await world();
      w.mode(String(Math.floor(Date.now() / 1000) + 25));
      const first = w.replay("--yes");
      expect(await first.ended, first.said.err).toBe(75);
      const id = idIn(first.said.out);
      expect(first.said.out).toContain("枠切れで中断");
      expect(first.said.out).toContain(`--resume ${id}`);
      expect(first.said.out).not.toContain("着いた");
      expect(await w.runs()).toEqual([`${id}-old`]);
      await until(
        "quota",
        () => Date.now() / 1000 > Number(readFileSync(join(w.state, "../claude/mode"), "utf8")) + 1,
      );
      w.mode("fix");
      const next = w.replay("--resume", id, "--yes");
      expect(await next.ended, next.said.err + next.said.out).toBe(0);
      expect(next.said.out).toContain("着いた（g");
      expect(new Set(models(await w.log(`${id}-old`)))).toEqual(new Set(["claude-haiku-5-5"]));
    }, 240_000);
  });
} else {
  describe.skip("fcktory replay --yes (needs FCK_SANDBOX_IT=mac)", () => {
    it("runs with FCK_SANDBOX_IT", () => undefined);
  });
}
