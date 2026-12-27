import { NodeServices } from "@effect/platform-node";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import { Console, Effect, Layer, Result } from "effect";
import { createHook } from "node:async_hooks";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { captureRunToDirectory } from "../../src/capture/capture.ts";
import { runCli } from "../../src/cli/cli.ts";
import { GitleaksError, ReadyGitleaks } from "../../src/sandbox/ai/gitleaks.ts";
import { policyDigestOf } from "../../src/engine/plan.ts";
import { canonicalJson, compileGraph, loop, map, seq, step } from "../../src/ir/dsl.ts";
import { verify } from "../../src/ir/verify.ts";
import type { Flow, GraphIR, RepoPolicy, StepDef } from "../../src/ir/types.ts";
import { givenIn, instructedBy } from "../../src/replay/given.ts";
import type { EventDraft } from "../../src/schema/types.ts";
import { append, bellsLayer } from "../../src/store/events.ts";
import { layer as storeLayer } from "../../src/store/sql.ts";
import { EMPTY_TREE, TreeStore, treeStoreLayer } from "../../src/tree/store.ts";
import { instructionsFor } from "../support/created.ts";
import { canStartMacBoxes } from "../support/seatbelt.ts";
import { customAi, customTool, STRICT_OBJ } from "../support/sim-plans.ts";
import { logOf } from "../support/stage.ts";

/*
 * `fcktory replay` before it can start anything (M4-4c-2): it says what it would start, says
 * "不明" for what nobody recorded, and refuses a case or a spec no replay could go by.
 */

let workDir = "";
let stateDir = "";
beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "fck-replay-cli-"));
  stateDir = join(workDir, "state");
  mkdirSync(join(stateDir, "control"), { recursive: true });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(workDir, { recursive: true, force: true });
});

const bind = (vendor: string, cli: string, model: string, more: object = {}) => ({
  vendor,
  cli,
  accountId: `sub-${vendor}`,
  model,
  authProfile: "subscription",
  ...more,
});
const CLAUDE = bind("anthropic", "claude", "claude-opus-5-6");
const CODEX = bind("openai", "codex", "gpt-6.3-astra");
const AGY = bind("google", "agy", "gemini-helium");
const OLD = { "@implementer": { ...CLAUDE, fallback: AGY }, "@reviewer": CODEX };
const NEW = { "@implementer": CODEX, "@reviewer": AGY };
const POLICY: RepoPolicy = { visibility: "private" };

const gate: StepDef = {
  kind: "gate",
  id: "g",
  label: "g",
  station: "control_tower",
  portJsonSchemas: { approve: STRICT_OBJ, amend: STRICT_OBJ },
};
const writer: StepDef = {
  ...customAi("impl", "@implementer"),
  workspace: "write_exclusive",
  station: "forge",
} as StepDef;
const looker = { ...customAi("look", "@reviewer"), station: "council_room" } as StepDef;
const FLOW = loop(
  { id: "human", maxAuto: 2, maxHuman: 2, maxTotal: 4, stallFingerprints: 2 },
  seq(
    loop(
      { id: "dev", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 2 },
      seq(step(writer), step(customTool("test", "check"))),
      { repeatOn: ["fail"] },
    ),
    step(looker),
    step(gate),
  ),
  { repeatOn: ["amend"] },
);

/** No test here starts an AI; one that got as far as this one would be told so. */
const noGitleaks = Effect.fail(new GitleaksError({ message: "cannot install gitleaks" }));

const invoke = async (...args: ReadonlyArray<string>) => {
  const out: Array<string> = [];
  const testConsole: Console.Console = Object.assign(Object.create(console), {
    log: (...items: ReadonlyArray<unknown>) => out.push(items.map(String).join(" ")),
    error: () => {},
  });
  let children = 0;
  const hook = createHook({
    init: (_id, type) => {
      if (type === "PROCESSWRAP") children += 1;
    },
  }).enable();
  const result = await Effect.runPromise(
    Effect.result(
      runCli(["replay", "--state-dir", stateDir, ...args]).pipe(
        Effect.provide(NodeServices.layer),
        Effect.provideService(Console.Console, testConsole),
        Effect.provideService(ReadyGitleaks, noGitleaks),
      ),
    ),
  );
  hook.disable();
  return {
    ok: Result.isSuccess(result),
    error: Result.isFailure(result)
      ? String((result.failure as { userMessage?: string }).userMessage ?? result.failure)
      : "",
    out: out.join("\n"),
    children,
  };
};

const specFile = (spec: object = { cast: NEW }) => {
  const file = join(workDir, "spec.json");
  writeFileSync(file, JSON.stringify(spec));
  return file;
};

const dbLayer = (state = stateDir) =>
  Layer.mergeAll(
    storeLayer(join(state, "control", "factory.db"), "linux"),
    bellsLayer,
    NodeServices.layer,
  );

interface CaseOptions {
  readonly flow?: Flow;
  readonly instruction?: string;
  readonly cast?: object;
  readonly bundle?: boolean;
  readonly tokens?: number;
  readonly review?: object;
  /** The report of a check that passed on its work. */
  readonly report?: string;
  /** What the implementer said of its work. */
  readonly said?: object;
}

/** Records, in `root`, a run a human turned down once, and captures it as `case-1`. */
const recordCase = async (root: string, options: CaseOptions) => {
  const state = join(root, "state");
  const treesDir = join(state, "control", "trees.git");
  const src = join(root, "src");
  mkdirSync(src);
  const graph: GraphIR = await Effect.runPromise(compileGraph(options.flow ?? FLOW));
  const policyDigest = await Effect.runPromise(policyDigestOf(POLICY));
  const [base, first] = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* TreeStore;
        writeFileSync(join(src, "a.txt"), "base\n");
        const one = yield* store.snapshot(src, EMPTY_TREE);
        writeFileSync(join(src, "a.txt"), "first\n");
        return [one, yield* store.snapshot(src, one)] as const;
      }).pipe(Effect.provide(treeStoreLayer({ gitDir: treesDir, scratch: join(root, "s") }))),
    ),
  );
  const instructions = instructionsFor(graph);
  if (options.instruction !== undefined) {
    const { createHash } = await import("node:crypto");
    instructions.impl = {
      template: options.instruction,
      digest: createHash("sha256").update(options.instruction).digest("hex"),
    };
  }
  const scope = [
    { kind: "loop", node: "human", iteration: 1, humanRound: 0 },
    { kind: "loop", node: "dev", iteration: 1, humanRound: 0 },
  ];
  const outer = scope.slice(0, 1);
  const tokens = options.tokens ?? 310_000;
  const events = [
    {
      type: "run.created",
      scope: [],
      data: {
        graph,
        mode: "live",
        cast: options.cast ?? OLD,
        policy: POLICY,
        policyDigest,
        env: { baseTreeSha: base, toolchainDigest: "t", depsDigest: "d" },
        instructions,
        ...(options.review === undefined ? {} : { review: options.review }),
      },
    },
    { type: "run.started", scope: [], data: {} },
    { type: "node.started", scope, nodeId: "impl", execId: "e1", data: {} },
    {
      type: "exec.sealing",
      scope,
      nodeId: "impl",
      execId: "e1",
      data: { port: "ok", output: options.said ?? {} },
    },
    { type: "exec.sealed", scope, nodeId: "impl", execId: "e1", data: { treeSha: first } },
    { type: "node.completed", scope, nodeId: "impl", execId: "e1", data: { port: "ok" } },
    { type: "usage.reported", scope, nodeId: "impl", data: { tokens, costUsd: 0 } },
    ...(options.report === undefined
      ? []
      : [
          {
            type: "artifact.created",
            scope,
            nodeId: "test",
            data: {
              artifact: {
                artifactId: "a1",
                kind: "check_report",
                title: "check",
                mimeType: "text/plain",
                byteSize: options.report.length,
                sha256: createHash("sha256").update(options.report).digest("hex"),
                uri: pathToFileURL(join(root, "report")).href,
              },
            },
          },
          {
            type: "check.finished",
            scope,
            nodeId: "test",
            data: { checkId: "check", status: "pass", reportId: "a1" },
          },
        ]),
    { type: "node.started", scope: outer, nodeId: "look", execId: "e2", data: {} },
    {
      type: "quota.observed",
      scope: outer,
      nodeId: "look",
      execId: "e2",
      data: {
        vendor: "openai",
        accountId: "sub-openai",
        status: "allowed",
        utilization: 0.41,
        window: "seven_day",
      },
    },
    { type: "node.failed", scope: outer, nodeId: "look", execId: "e2", data: { failure: "crash" } },
    { type: "usage.reported", scope: outer, nodeId: "look", data: { tokens: 0, costUsd: 0 } },
    {
      type: "gate.opened",
      scope: outer,
      nodeId: "g",
      data: { gateId: "g1", sourceTreeSha: first },
    },
    { type: "gate.resolved", scope: outer, nodeId: "g", data: { gateId: "g1", port: "amend" } },
    { type: "run.cancelled", scope: [], data: {} },
  ] as unknown as ReadonlyArray<EventDraft>;
  const outDir = join(state, "captures", "case-1");
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* append("source", events);
        yield* captureRunToDirectory({
          runId: "source",
          caseId: "case-1",
          treesDir,
          outDir,
          bundle: options.bundle ?? true,
        });
      }).pipe(Effect.provide(dbLayer(state))),
    ),
  );
  return { base, first };
};

/** The cases most tests begin with, by their options: each is recorded once, and then copied. */
const recorded = new Map<string, Promise<{ root: string; base: string; first: string }>>();
afterAll(async () => {
  for (const one of await Promise.allSettled(recorded.values()))
    if (one.status === "fulfilled") rmSync(one.value.root, { recursive: true, force: true });
});

/** `recordCase` in this test's own directory, where it may change all of it. */
const makeCase = async (options: CaseOptions = {}) => {
  const paths = {
    caseFile: join(stateDir, "captures", "case-1", "case.json"),
    treesDir: join(stateDir, "control", "trees.git"),
  };
  if (Object.keys(options).some((name) => name !== "bundle"))
    return { ...paths, ...(await recordCase(workDir, options)) };
  const key = JSON.stringify(options);
  if (!recorded.has(key)) {
    const root = mkdtempSync(join(tmpdir(), "fck-replay-case-"));
    mkdirSync(join(root, "state", "control"), { recursive: true });
    recorded.set(
      key,
      recordCase(root, options).then((made) => ({ root, ...made })),
    );
  }
  const { root, base, first } = await recorded.get(key)!;
  cpSync(root, workDir, { recursive: true });
  return { ...paths, base, first };
};

/** Rewrites a case and makes its digest right again, as an older or a hostile factory would. */
const rewrite = async (caseFile: string, change: (body: Record<string, any>) => void) => {
  const { createHash } = await import("node:crypto");
  const { canonicalJson } = await import("../../src/ir/dsl.ts");
  const { integritySha256: _old, ...body } = JSON.parse(readFileSync(caseFile, "utf8"));
  change(body);
  const integritySha256 = createHash("sha256").update(canonicalJson(body)).digest("hex");
  rmSync(caseFile);
  writeFileSync(caseFile, JSON.stringify({ ...body, integritySha256 }));
};

/** All but what SQLite keeps beside a database it reads (`-shm`, `-wal`), which may stay behind. */
const listing = (dir: string) =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((path) => !/factory\.db-(?:shm|wal)$/.test(path))
    .toSorted();

describe("fcktory replay without --yes (M4-4c-2)", () => {
  it("says what it would start, and starts nothing", async () => {
    await makeCase();
    const db = join(stateDir, "control", "factory.db");
    const before = { files: listing(stateDir), db: readFileSync(db) };
    const res = await invoke("--case", "case-1", "--spec", specFile(), "--driver", "mac");
    expect(res.error).toBe("");
    expect(res.children).toBe(0);
    expect(listing(stateDir)).toEqual(before.files);
    expect(readFileSync(db).equals(before.db)).toBe(true);
    expect(
      res.out
        .replaceAll(stateDir, "<state>")
        .replaceAll(homedir(), "<home>")
        .replace(/\d{4}-\d\d-\d\d \d\d:\d\dZ/, "<時刻>")
        .replace(/[0-9a-f]{64}/, "<digest>"),
    ).toMatchInlineSnapshot(`
      "case-1  （元の Run source：cancelled、AI 2 回、310,000 トークン以上（1 回分は不明）、費用は不明）

      役（元 → 新。回数とトークンは予測ではなく、元の Run が最初の Gate までに使った実績）
        @implementer  anthropic/claude-opus-5-6 → openai/gpt-6.3-astra  元 1 回・310,000 トークン
        @reviewer  openai/gpt-6.3-astra → google/gemini-helium  元 1 回・トークンは不明
        元の Run の費用は、元のモデルで使った額です。モデルを替えると大きく変わることがありますが、いくらになるかは分かりません。
        元の配役の fallback は外します：@implementer

      AI の起動（元の配役と新しい配役の 2 本分）
        full    最初の Gate まで全部：元と同じなら 4 回、上限 8 回
        review  審査役だけ、記録された変更に対して：元と同じなら 2 回、上限 2 回
        上限は、ループと再試行を使い切った場合。枠切れや再起動の後のやり直しは数えていません。

      審査の設定  記録が無いので、指摘の突き合わせをしません

      送り先  anthropic、google、openai
      今の枠（この工場が最後に見た値）
        openai（sub-openai）  seven_day・41% 使用・<時刻> に観測
        anthropic（sub-anthropic）  不明（この工場では未観測）
        google（sub-google）  不明（この工場では未観測）

      検査のコマンド（case が持ち込むもの。最初の Gate までに、隔離した Box の中で動く。同じ木・同じ道具での合格が残っていれば、動かさずにそれを使う）
        test（check）  check spec-check

      この機械の設定（mac。使わない CLI の分も含む）
        claude  場所は未指定（ログイン <home>/.fcktory-claude/oauth-token）
          最大 12 ターン、道具 Edit、Glob、Grep、Read、Write
          マウント なし
        codex  場所は未指定（ログイン <state>/codex-home）
        agy  場所は未指定（ログイン <state>/agy-home）
        検査の道具  既定のもの
        lockfile  なし
        枠の取り置き  20%

      GitHub への操作はしません。道具と依存の版が元と同じかは、始めるときに確かめます。
      AI は起動していません。この見積もりのとおりに始めるには、同じ --case・--spec と機械のフラグ（--claude など）に --scope full --yes --expect <digest> を付けてください。"
    `);
  });

  it("gives each scope by itself, for one run or two", async () => {
    const { base, first } = await makeCase();
    const estimate = async (...args: ReadonlyArray<string>) => {
      const res = await invoke("--case", "case-1", "--spec", specFile(), "--json", ...args);
      expect(res.error).toBe("");
      return JSON.parse(res.out);
    };
    const full = await estimate("--scope", "full");
    expect(full.scopes).toEqual([
      { scope: "full", treeSha: base, nodeIds: ["impl", "look"], likeSource: 2, most: 4 },
    ]);
    expect(full.runs).toBe(2);
    // The old cast runs again without its fallback, and it says so.
    expect(full.roles[0]).toMatchObject({ role: "@implementer", fallbackDropped: true });
    expect(full.roles[0].from).toEqual(CLAUDE);
    expect(full.vendors).toEqual(["anthropic", "google", "openai"]);
    const review = await estimate("--scope", "review", "--baseline", "recorded");
    expect(review.scopes).toEqual([
      { scope: "review", treeSha: first, nodeIds: ["look"], likeSource: 1, most: 1 },
    ]);
    expect(review.runs).toBe(1);
    // Only who would be sent something.
    expect(review.vendors).toEqual(["google"]);
  });

  it("gives a verifier a line of its own, from 0 up, for it may have nothing to look at", async () => {
    const checking = verify({ id: "v", roles: [{ role: "@verifier" }], timeoutMs: 1000 });
    await makeCase({
      flow: seq(step(writer), step(looker), checking, step(gate)),
      cast: { ...OLD, "@verifier": AGY },
    });
    const spec = specFile({ cast: { ...NEW, "@verifier": CLAUDE } });
    const { out, error } = await invoke("--case", "case-1", "--spec", spec);
    expect(error).toBe("");
    expect(out).toContain("最初の Gate まで全部：元と同じなら 4 回、上限 4 回");
    expect(out).toContain("確かめ役（迷いのある指摘が残ったときだけ）：元と同じなら 0 回、0〜2 回");
    expect(out).toContain("記録された変更に対して：元と同じなら 2 回、上限 2 回");
    // It may be sent the change all the same: it alone is Anthropic's in the new cast.
    const one = await invoke("--case", "case-1", "--spec", spec, "--baseline", "recorded");
    expect(one.out).toMatch(/^送り先 .*anthropic/m);
    const review = await invoke("--case", "case-1", "--spec", spec, "--scope", "review");
    expect(review.out).not.toContain("確かめ役");
    expect(review.out).not.toContain("@verifier");
  });

  it("says unknown for a case with no usage whose run is not here, and never 0", async () => {
    const { caseFile } = await makeCase();
    await rewrite(caseFile, (body) => {
      delete body.usage;
      delete body.overruled;
    });
    // The log is here: it is counted again from it.
    const here = await invoke("--case", caseFile, "--spec", specFile());
    expect(here.error).toBe("");
    expect(here.out).toContain("310,000");
    // Another factory: no log, and no database made.
    const elsewhere = join(workDir, "elsewhere");
    stateDir = elsewhere;
    const res = await invoke("--case", caseFile, "--spec", specFile());
    expect(res.error).toBe("");
    expect(res.out).toContain("AI の回数・トークン・費用は不明");
    expect(res.out).toContain("元と同じなら 不明");
    expect(res.out).toContain("不明（この工場では未観測）");
    expect(res.out).not.toMatch(/(^|[^\d,.])0 (回|トークン)/m);
    expect(res.out).not.toContain("$0");
    expect(existsSync(elsewhere)).toBe(false);
    const json = await invoke("--case", caseFile, "--spec", specFile(), "--json");
    expect(JSON.parse(json.out).source.usage).toBeNull();
  });

  it("tells a start of unknown use from no start at all, and shows a known cost", async () => {
    const { caseFile } = await makeCase();
    const zero = {
      starts: 0,
      tokens: 0,
      unknownTokens: 0,
      costUsd: 0,
      unknownCost: 0,
      switched: 0,
    };
    await rewrite(caseFile, (body) => {
      body.usage.nodes[0].whole.costUsd = 0.5;
      body.usage.nodes[0].whole.unknownCost = 0;
      body.usage.nodes[0].untilGate.switched = 1;
      body.usage.nodes[1].untilGate = zero;
    });
    const { out } = await invoke("--case", caseFile, "--spec", specFile());
    expect(out).toContain("費用 $0.50以上（1 回分は不明）");
    expect(out).toMatch(/@reviewer .*元 起動なし/);
    expect(out).toContain("うち 1 回は予備の AI");
  });

  it("does not take the usage of another run with the same id", async () => {
    const { caseFile } = await makeCase();
    const usageSaid = async (change: (body: Record<string, any>) => void) => {
      await rewrite(caseFile, (body) => {
        delete body.usage;
        delete body.overruled;
        change(body);
      });
      const res = await invoke("--case", caseFile, "--spec", specFile());
      expect(res.error).toBe("");
      return res.out.split("\n")[0];
    };
    expect(await usageSaid(() => {})).toContain("310,000");
    // Each a difference the id and the graph do not show (audit B3).
    for (const [change, back] of [
      [(b) => (b.env.depsDigest = "other"), (b) => (b.env.depsDigest = "d")],
      [(b) => (b.observations.asOfSeq -= 1), (b) => (b.observations.asOfSeq += 1)],
      [
        (b) => (b.cast["@implementer"].model = "claude-x"),
        (b) => (b.cast["@implementer"].model = "claude-opus-5-6"),
      ],
      [
        (b) => (b.observations.gates[0].port = "reject"),
        (b) => (b.observations.gates[0].port = "amend"),
      ],
      [(b) => delete b.finalTreeSha, () => {}],
    ] as ReadonlyArray<
      readonly [(b: Record<string, any>) => void, (b: Record<string, any>) => void]
    >) {
      expect(await usageSaid(change), String(change)).toContain("AI の回数・トークン・費用は不明");
      await usageSaid(back);
    }
  });

  it("says the source run came to no gate, whose usage is then all it did", async () => {
    const { caseFile } = await makeCase();
    const said = async () => (await invoke("--case", caseFile, "--spec", specFile())).out;
    expect(await said()).not.toContain("Gate に着いていません");
    await rewrite(caseFile, (body) => (body.usage.gateReached = false));
    expect(await said()).toContain("元の Run は Gate に着いていません");
  });

  it("says unknown for an AI the recorded usage leaves out, or has twice", async () => {
    const { caseFile } = await makeCase();
    const twice = JSON.parse(readFileSync(caseFile, "utf8")).usage.nodes;
    for (const nodes of [[], [...twice, twice[0]]]) {
      await rewrite(caseFile, (body) => (body.usage.nodes = nodes));
      const { out } = await invoke("--case", caseFile, "--spec", specFile());
      expect(out).toContain("AI の回数・トークン・費用は不明");
      expect(out).toContain("最初の Gate まで全部：元と同じなら 不明");
      expect(out).not.toContain("起動なし");
    }
  });
});

describe("the settings a replay's reviews go by (M4-4b-5)", () => {
  const SETTINGS = {
    v: 1,
    reviewers: [{ role: "@reviewer", focus: "races" }],
    verify: false,
    stopWhenUnchanged: 3,
    preexisting: "note",
  };
  const shown = async (...args: ReadonlyArray<string>) => {
    const res = await invoke("--case", "case-1", "--spec", specFile(), ...args);
    expect(res.error).toBe("");
    return res.out;
  };

  it("are those on record, and are shown with the estimate", async () => {
    await makeCase({ review: SETTINGS });
    for (const scope of ["full", "review"]) {
      const out = await shown("--scope", scope);
      expect(out).toMatch(
        /審査の設定（元の Run の記録のまま）.*stopWhenUnchanged=3 preexisting=note/,
      );
      expect(out).toContain("races");
      expect(JSON.parse(await shown("--scope", scope, "--json")).review).toEqual(SETTINGS);
    }
  });

  it("are not said to be those on record where a review leaves the verifiers out", async () => {
    await makeCase({ review: { ...SETTINGS, verify: { roles: [{ role: "@verifier" }] } } });
    const recorded = "元の Run の記録のまま";
    expect(await shown("--scope", "full")).toContain(recorded);
    const out = await shown("--scope", "review");
    expect(out).not.toContain(recorded);
    expect(out).toMatch(/審査の設定（元の Run の記録から、確かめ役だけを外したもの）.*確かめ=なし/);
    expect(JSON.parse(await shown("--scope", "review", "--json")).reviewFrom).toBe("no_verifier");
  });

  it("are said to be missing where the source run recorded none", async () => {
    await makeCase();
    expect(await shown("--scope", "full")).toContain(
      "審査の設定  記録が無いので、指摘の突き合わせをしません",
    );
    expect(JSON.parse(await shown("--scope", "full", "--json")).review).toBeNull();
    // Who only looks is always compared, by what is the default.
    expect(await shown("--scope", "review")).toMatch(
      /審査の設定（記録が無いので既定）.*stopWhenUnchanged=2 preexisting=reject/,
    );
  });

  it("have a reviewer no finding could be named after refused before anything starts", async () => {
    const long = { ...looker, id: "l".repeat(141) } as StepDef;
    await makeCase({ review: SETTINGS, flow: seq(step(writer), step(long), step(gate)) });
    for (const scope of ["full", "review"]) {
      const res = await invoke("--case", "case-1", "--spec", specFile(), "--scope", scope);
      expect(res.error).toContain("more than 140 characters");
    }
  });
});

describe("what the reviewers of a review are told (M4-4c)", () => {
  const args = (...more: ReadonlyArray<string>) =>
    ["--case", "case-1", "--spec", specFile(), "--scope", "review", ...more] as const;
  const given = async () => JSON.parse((await invoke(...args("--json"))).out);

  it("is what the source run told them, which the estimate says and --expect holds to", async () => {
    await makeCase({ said: { summary: "it counts the quantity" } });
    const res = await invoke(...args());
    expect(res.error).toBe("");
    expect(res.out).toContain("元の審査役が同じ変更を読んだときに受け取った物");
    expect(res.out).not.toContain("元の審査と違う条件");
    const here = await given();
    expect(here.given.unlike).toEqual([]);
    // Without the log there is nothing to tell them.
    const db = join(stateDir, "control", "factory.db");
    rmSync(db);
    const gone = await invoke(...args());
    expect(gone.out).toMatch(/元の審査と違う条件.*記録が無い/);
    expect(gone.out).not.toContain("受け取った物（");
    const none = await given();
    expect(none.given.unlike).toEqual(["unknown"]);
    expect(none.given.digest).not.toBe(here.given.digest);
    expect(none.expect).not.toBe(here.expect);
  });

  it("has a check's report only as the check wrote it", async () => {
    await makeCase({ report: "9 passed" });
    const unlike = async (text: string) => {
      writeFileSync(join(workDir, "report"), text);
      return (await given()).given.unlike;
    };
    expect(await unlike("9 passed")).toEqual([]);
    expect(await unlike("9 failed")).toEqual(["reports"]);
    const { out } = await invoke(...args());
    expect(out).toMatch(/元の審査と違う条件.*検査のレポート/);
  });

  it("is said to have something hidden where a secret was in it", async () => {
    await makeCase({ said: { summary: `ghp_${"a1B2".repeat(9)}` } });
    const { out } = await invoke(...args());
    expect(out).toMatch(/元の審査と違う条件.*伏せ字/);
    expect(out).not.toContain("ghp_");
  });

  it("is not spoken of where all of it runs again", async () => {
    await makeCase();
    const { out } = await invoke("--case", "case-1", "--spec", specFile(), "--scope", "full");
    expect(out).not.toContain("元の審査役");
  });
});

describe("the cost of another model", () => {
  it("is said to be unlike the source's only where a model changes", async () => {
    await makeCase({ cast: NEW });
    const { out } = await invoke("--case", "case-1", "--spec", specFile());
    expect(out).not.toContain("元のモデルで使った額");
  });
});

describe("a case or a spec somebody made up (M4-4c-2 audit)", () => {
  const EVIL = "a\u001b[31mX\u001b]0;pwn\u0007\u202e\u0085\nFAKE APPROVED";
  const quiet = (text: string) => {
    expect(text).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    expect(text).not.toMatch(/^FAKE APPROVED/m);
  };

  it.each<[string, (body: Record<string, any>) => void]>([
    [
      "finalTreeSha",
      (b) => ((b.finalTreeSha = EVIL), delete b.overruled, (b.observations.gates = [])),
    ],
    ["a gate's tree", (b) => ((b.observations.gates[0].sourceTreeSha = EVIL), delete b.overruled)],
    ["baseTreeSha", (b) => (b.baseTreeSha = b.env.baseTreeSha = EVIL)],
    ["env.baseTreeSha", (b) => (b.env.baseTreeSha = EVIL)],
  ])("refuses a tree that is none, and never shows it: %s", async (_name, change) => {
    const { caseFile } = await makeCase();
    await rewrite(caseFile, change);
    const res = await invoke("--case", caseFile, "--spec", specFile());
    expect(res.ok).toBe(false);
    expect(res.out).toBe("");
    expect(res.error).toContain("is no git tree");
    expect(res.error).not.toContain("FAKE");
  });

  it("refuses a base tree that is not the one its run began from", async () => {
    const { caseFile } = await makeCase();
    await rewrite(caseFile, (b) => (b.env.baseTreeSha = "e".repeat(40)));
    const res = await invoke("--case", caseFile, "--spec", specFile());
    expect(res.error).toContain("base tree");
  });

  it("writes what hides or moves a cursor as an escape, in a refusal and an estimate", async () => {
    const { caseFile } = await makeCase();
    const refused = async (args: ReadonlyArray<string>) => {
      const res = await invoke(...args);
      expect(res.ok).toBe(false);
      quiet(res.error);
      return res.error;
    };
    const evilSpec = (spec: object) => ["--case", "case-1", "--spec", specFile(spec)];
    await refused(evilSpec({ cast: NEW, [EVIL]: 1 }));
    expect(
      await refused(evilSpec({ cast: { "@implementer": { ...CODEX, vendor: EVIL } } })),
    ).toContain("the spec is invalid");
    await refused(evilSpec({ cast: { ...NEW, [EVIL]: { ...AGY, fallback: CODEX } } }));
    for (const change of [
      (b: Record<string, any>) => (b[EVIL] = 1),
      (b: Record<string, any>) => (delete b[EVIL], (b.bundleFile = EVIL)),
    ]) {
      await rewrite(caseFile, change);
      expect(await refused(["--case", caseFile, "--spec", specFile()])).toContain("InvalidCase");
    }
    await rewrite(caseFile, (b) => {
      b.bundleFile = "trees.bundle";
      b.caseId = b.sourceRunId = EVIL;
    });
    const shown = await invoke("--case", caseFile, "--spec", specFile());
    expect(shown.error).toBe("");
    for (const line of shown.out.split("\n")) quiet(line);
    const json = await invoke("--case", caseFile, "--spec", specFile(), "--json");
    for (const line of json.out.split("\n")) quiet(line);
    expect(JSON.parse(json.out).caseId).toBe(EVIL);
  });

  it("refuses a graph that is not the one its digest names", async () => {
    const { caseFile } = await makeCase();
    await rewrite(caseFile, (b) => (b.graph.nodes.look.label = "…"));
    const res = await invoke("--case", caseFile, "--spec", specFile());
    expect(res.error).toContain("graph does not match its digest");
  });

  it("does not follow a pin that is a symlink, nor read a huge one", async () => {
    const { caseFile, treesDir, base, first } = await makeCase({ bundle: false });
    const pin = join(treesDir, "refs/fcktory/pins/case-1/1");
    const aside = join(workDir, "aside");
    writeFileSync(aside, `${base}\n`);
    rmSync(pin);
    symlinkSync(aside, pin);
    const linked = await invoke("--case", caseFile, "--spec", specFile());
    expect(linked.error).toContain("neither in the case's bundle nor pinned");
    rmSync(pin);
    writeFileSync(join(treesDir, "packed-refs"), `${base} refs/fcktory/pins/case-1/1\n`);
    expect((await invoke("--case", caseFile, "--spec", specFile())).error).toBe("");
    truncateSync(join(treesDir, "packed-refs"), 65 * 2 ** 20);
    const huge = await invoke("--case", caseFile, "--spec", specFile());
    expect(huge.error).toContain("neither in the case's bundle nor pinned");
    expect(first).not.toBe(base);
  });
});

describe("fcktory replay --yes, before anything starts (M4-4c-3)", () => {
  const started = async (...args: ReadonlyArray<string>) => {
    const before = listing(stateDir);
    const res = await invoke("--case", "case-1", "--spec", specFile(), "--yes", ...args);
    expect(res.ok).toBe(false);
    expect(res.children).toBe(0);
    expect(listing(stateDir)).toEqual(before);
    return res.error;
  };

  it("wants the scope named", async () => {
    await makeCase();
    const error = await started();
    expect(error).toContain("--scope full");
    expect(error).toContain("--scope review");
  });

  it("wants for a review only what its reviewers need, and starts only what was shown", async () => {
    const { caseFile } = await makeCase();
    const mac = ["--scope", "review", "--driver", "mac", "--claude", "/c/claude"];
    const args = ["--case", "case-1", "--spec", specFile(), ...mac];
    const shown = await invoke(...args);
    const digest = /--scope review --yes --expect ([0-9a-f]{64})/.exec(shown.out)![1]!;
    const json = await invoke(...args, "--json");
    expect(JSON.parse(json.out).expect).toBe(digest);
    const full = await invoke(...args.slice(0, 4), ...mac.slice(2), "--json");
    expect(JSON.parse(full.out).expect).not.toBe(digest);
    // The new implementer's CLI, codex, is not asked for.
    expect(await started(...mac, "--baseline", "recorded")).toContain("--agy-dir is needed");
    const go = [...mac, "--expect", digest];
    expect(await started(...go)).toContain("--codex-dir is needed");
    expect(await started(...go, "--baseline", "recorded")).toContain("is not the one --expect");
    expect(await started(...mac.slice(2), "--scope", "full", "--expect", digest)).toContain(
      "is not the one --expect",
    );
    expect(await started(...go, "--reserve", "0.5")).toContain("is not the one --expect");
    // Another tree to review is another replay.
    await rewrite(caseFile, (body) => {
      delete body.overruled;
      body.observations.gates = [];
    });
    expect(await started(...go)).toContain("is not the one --expect");
  });

  it("wants what fcktory run wants of this machine, for the old cast too", async () => {
    await makeCase();
    const full = ["--scope", "full", "--driver", "mac"];
    expect(await started(...full)).toContain("--claude is needed");
    const claude = [...full, "--claude", "/opt/claude"];
    expect(await started(...claude)).toContain("--codex-dir is needed");
    const codex = [...claude, "--codex-dir", "/opt/codex"];
    expect(await started(...codex)).toContain("--agy-dir is needed");
  });

  it("refuses in CI a public repository's case on a subscription, by the policy captured", async () => {
    const { caseFile } = await makeCase();
    const args = ["--case", "case-1", "--spec", specFile(), "--driver", "mac"];
    vi.stubEnv("GITHUB_ACTIONS", undefined);
    vi.stubEnv("CI", "true");
    const start = (...more: ReadonlyArray<string>) => invoke(...args, "--yes", ...more);
    // Past this, what is asked next is a CLI's install.
    expect((await start("--scope", "full")).error).toMatch(/--claude/);
    const policy: RepoPolicy = { visibility: "public", startedBy: "owner" };
    const policyDigest = await Effect.runPromise(policyDigestOf(policy));
    await rewrite(caseFile, (body) => Object.assign(body, { policy, policyDigest }));
    const before = listing(workDir);
    for (const scope of ["full", "review"])
      for (const baseline of ["rerun", "recorded"]) {
        const res = await start("--scope", scope, "--baseline", baseline);
        expect(res.error).toMatch(/subscription on a public repo.*never in CI \(CI is set\)/);
        expect(res.children).toBe(0);
      }
    expect(listing(workDir)).toEqual(before);
    // One that starts nothing still says what it would start.
    expect(await invoke(...args)).toMatchObject({ ok: true, children: 0 });
    vi.stubEnv("CI", undefined);
    expect((await start("--scope", "full")).error).toMatch(/--claude/);
  });

  it("wants the CLI only the old cast names, unless that one is not run again", async () => {
    await makeCase({ cast: { "@implementer": CODEX, "@reviewer": AGY } });
    const spec = specFile({ cast: { "@implementer": CODEX, "@reviewer": CLAUDE } });
    const args = ["--case", "case-1", "--spec", spec, "--scope", "full", "--yes"];
    const flags = ["--driver", "mac", "--claude", "/opt/claude", "--codex-dir", "/opt/codex"];
    const both = await invoke(...args, ...flags);
    expect(both.error).toContain("--agy-dir is needed");
    const one = await invoke(...args, ...flags, "--baseline", "recorded");
    expect(one.ok).toBe(false);
    expect(one.error).not.toContain("--agy-dir");
    expect([both.children, one.children]).toEqual([0, 0]);
  });

  it("starts nothing without gitleaks, which is the last it asks for (#34)", async () => {
    await makeCase({ cast: { "@implementer": CODEX, "@reviewer": AGY } });
    const spec = specFile({ cast: { "@implementer": CODEX, "@reviewer": CLAUDE } });
    const put = (content: string, ...path: ReadonlyArray<string>) => {
      const file = join(workDir, ...path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content, { mode: 0o600 });
      return file;
    };
    const broker = mkdtempSync("/tmp/fck-b-");
    const args = [
      "--case",
      "case-1",
      "--spec",
      spec,
      "--scope",
      "full",
      "--yes",
      "--baseline",
      "recorded",
      "--driver",
      "mac",
      "--broker-dir",
      broker,
      "--claude",
      put("x", "claude"),
      "--codex-dir",
      join(workDir, "codex"),
      "--codex-home",
      join(workDir, "codex-home"),
      "--token-file",
      join(workDir, "token"),
    ];
    put("x", "codex", "bin", "codex");
    put("{}", "codex-home", "auth.json");
    put("", "codex-home", ".fcktory-codex-home");
    try {
      expect((await invoke(...args)).error).toMatch(/claude.*login/);
      put(`sk-ant-oat01-fake${"0".repeat(32)}\n`, "token");
      expect((await invoke(...args)).error).toBe("cannot install gitleaks");
      expect(existsSync(join(stateDir, "replays"))).toBe(false);
    } finally {
      rmSync(broker, { recursive: true, force: true });
    }
  });

  it.skipIf(!canStartMacBoxes)(
    "starts only what was shown, once that is what it is told to expect",
    async () => {
      const { caseFile } = await makeCase();
      // On a Mac the driver is found; elsewhere it is named, to be the one `full` names.
      const mac = process.platform === "darwin" ? [] : ["--driver", "mac"];
      const show = (...args: ReadonlyArray<string>) =>
        invoke("--case", "case-1", "--spec", specFile(), ...mac, ...args);
      const shown = async (...args: ReadonlyArray<string>) => {
        const res = await show("--json", ...args);
        expect(res.error).toBe("");
        return JSON.parse(res.out).expect as string;
      };
      const digest = await shown();
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
      expect(await shown("--scope", "full")).toBe(digest);
      const text = await show();
      expect(text.out).toContain(`--scope full --yes --expect ${digest}`);
      const recorded = await show("--baseline", "recorded");
      expect(recorded.out).toMatch(/--scope full --baseline recorded --yes --expect [0-9a-f]{64}/);

      const full = ["--scope", "full", "--driver", "mac", "--expect", digest];
      // It goes on to what this machine lacks.
      expect(await started(...full)).toContain("--claude is needed");
      const changed = "is not the one --expect names";
      expect(await started(...full, "--baseline", "recorded")).toContain(changed);
      const other = specFile({ cast: { ...NEW, "@reviewer": bind("google", "agy", "gemini-x") } });
      const recast = await invoke("--case", "case-1", "--spec", other, "--yes", ...full);
      expect(recast.error).toContain(changed);
      expect(recast.out).not.toBe("");
      await rewrite(caseFile, (body) => (body.capturedAt = "2026-01-01T00:00:00.000Z"));
      expect(await started(...full)).toContain(changed);
      expect(await started("--scope", "full", "--expect", "abc")).toContain("--expect");
    },
  );

  it("holds what --expect starts to this machine's settings, and shows them", async () => {
    await makeCase();
    const claude = {
      tools: ["Read", "Grep"],
      maxTurns: 7,
      mounts: [{ host: "/opt/b" }, { host: "/opt/a" }],
    };
    const toolchain = {
      commands: { node: "/opt/n/bin/node" },
      path: ["/opt/n/bin"],
      mounts: ["/opt/n"],
    };
    const spec = { cast: NEW, claude, toolchain, lockfile: "/w/pnpm-lock.yaml" };
    const flags = { "--driver": "mac", "--claude": "/opt/b/claude", "--reserve": "0.3" };
    const estimate = async (more: object = {}, over: Record<string, string> = {}) =>
      JSON.parse(
        (
          await invoke(
            "--case",
            "case-1",
            "--spec",
            specFile({ ...spec, ...more }),
            "--json",
            ...Object.entries({ ...flags, ...over }).flat(),
          )
        ).out,
      );
    const first = await estimate();
    expect(first.machine).toMatchObject({
      driver: "mac",
      claude: { binary: "/opt/b/claude", tools: ["Grep", "Read"], maxTurns: 7 },
      lockfile: "/w/pnpm-lock.yaml",
      reserve: 0.3,
    });
    // The order of what has none is no difference.
    const turned = { ...claude, tools: ["Grep", "Read"], mounts: claude.mounts.toReversed() };
    expect((await estimate({ claude: turned })).expect).toBe(first.expect);
    const others = [
      await estimate({ claude: { ...claude, maxTurns: 8 } }),
      await estimate({ claude: { ...claude, tools: ["Read"] } }),
      await estimate({ claude: { ...claude, mounts: [{ host: "/opt/b" }] } }),
      await estimate({ toolchain: { ...toolchain, mounts: [] } }),
      await estimate({ toolchain: { ...toolchain, path: ["/opt/m/bin"] } }),
      await estimate({ toolchain: { ...toolchain, commands: {} } }),
      await estimate({ lockfile: "/w/other.yaml" }),
      await estimate({}, { "--driver": "linux" }),
      await estimate({}, { "--claude": "/opt/a/claude" }),
      await estimate({}, { "--reserve": "0.2" }),
      await estimate({}, { "--codex-dir": "/opt/codex" }),
      await estimate({}, { "--codex-home": "/h/codex" }),
      await estimate({}, { "--agy-dir": "/opt/agy" }),
      await estimate({}, { "--agy-home": "/h/agy" }),
      await estimate({}, { "--token-file": "/h/token" }),
    ].map((one) => one.expect as string);
    expect(new Set([first.expect, ...others]).size).toBe(others.length + 1);

    const args = ["--case", "case-1", "--spec", specFile(spec)];
    const shown = await invoke(...args, ...Object.entries(flags).flat());
    expect(shown.out).toContain("最大 7 ターン");
    expect(shown.out).toContain("Grep、Read");
    for (const path of ["/opt/a", "/opt/b/claude", "/opt/n/bin/node", "/w/pnpm-lock.yaml"])
      expect(shown.out).toContain(path);
    expect(shown.out).toContain("30%");
    const go = [...args, "--scope", "full", "--yes", "--expect", first.expect];
    const other = await invoke(...go, ...Object.entries({ ...flags, "--reserve": "0.2" }).flat());
    expect(other.error).toContain("is not the one --expect names");
    expect(other.children).toBe(0);
    const same = await invoke(...go, ...Object.entries(flags).flat());
    expect(same.error).toContain("--codex-dir is needed");
  });

  it("says so when the source run read its councils by settings the case has not", async () => {
    const review = {
      v: 1,
      reviewers: [{ role: "@reviewer" }],
      verify: false,
      stopWhenUnchanged: 2,
    };
    const { caseFile } = await makeCase({ review });
    const note = "審査の設定の記録がありますが";
    expect((await invoke("--case", "case-1", "--spec", specFile())).out).not.toContain(note);
    await rewrite(caseFile, (body) => delete body.review);
    expect((await invoke("--case", "case-1", "--spec", specFile())).out).toContain(note);
  });

  it("shows whole the commands a case brings up to its Gate, with nothing hidden in them", async () => {
    const long = "x".repeat(500);
    const tool = { ...customTool("test", "check"), command: ["sh", "-c", `a\u001b[2J\n${long}`] };
    await makeCase({
      flow: seq(
        step(writer),
        step(tool as StepDef),
        step(looker),
        step(gate),
        step(customTool("late", "late")),
      ),
    });
    const res = await invoke("--case", "case-1", "--spec", specFile());
    expect(res.out).toContain(`sh -c "a\\u001b[2J\\n${long}"`);
    expect(res.out).not.toContain("\u001b");
    const json = await invoke("--case", "case-1", "--spec", specFile(), "--json");
    expect(JSON.parse(json.out).checks).toEqual([
      { nodeId: "test", checkId: "check", command: tool.command },
    ]);
    const review = await invoke("--case", "case-1", "--spec", specFile(), "--scope", "review");
    expect(review.out).not.toContain("検査のコマンド");
  });

  it("takes no result of the old cast from before when there is none", async () => {
    await makeCase();
    const res = await invoke("--case", "case-1", "--spec", specFile(), "--baseline", "reuse");
    expect(res.error).toContain("no earlier result");
  });

  it("goes on with no comparison it does not have", async () => {
    await makeCase();
    const res = await invoke("--case", "case-1", "--spec", specFile(), "--resume", "replay-x");
    expect(res.error).toContain("no comparison 'replay-x'");
    const bad = await invoke("--case", "case-1", "--spec", specFile(), "--resume", "../x");
    expect(bad.error).toContain("--resume");
  });
});

describe("a comparison on record (M4-4c-3)", () => {
  /** Puts a replay of the case in the log: to its gate, or to another end. */
  const replayed = async (
    caseFile: string,
    runId: string,
    cast: object,
    more: {
      readonly env?: object;
      readonly replay?: object;
      readonly end?: ReadonlyArray<object>;
      readonly instructions?: object;
    } = {},
  ) => {
    const body = JSON.parse(readFileSync(caseFile, "utf8"));
    const { graph, policy, policyDigest, env, instructions } = body;
    const replay = {
      caseId: "case-1",
      sourceRunId: "source",
      caseDigest: body.integritySha256,
      scope: "full",
      ...more.replay,
    };
    const events = [
      {
        type: "run.created",
        scope: [],
        data: {
          graph,
          policy,
          policyDigest,
          instructions: more.instructions ?? instructions,
          cast,
          replay,
          mode: "live",
          parentRunId: "source",
          env: { ...env, ...more.env },
        },
      },
      { type: "run.started", scope: [], data: {} },
      ...(more.end ?? [
        { type: "gate.opened", scope: [], nodeId: "g", data: { gateId: `${runId}-g` } },
        { type: "run.cancelled", scope: [], data: {} },
      ]),
    ] as unknown as ReadonlyArray<EventDraft>;
    await Effect.runPromise(Effect.scoped(append(runId, events).pipe(Effect.provide(dbLayer()))));
  };
  const MAC = ["--driver", "mac", "--claude", "/c/claude"];
  const OLD_ALONE = { "@implementer": CLAUDE, "@reviewer": CODEX };
  const plan = async (caseFile: string, id: string, more: object = {}) => {
    const { integritySha256 } = JSON.parse(readFileSync(caseFile, "utf8"));
    const dir = join(stateDir, "replays", "case-1");
    mkdirSync(dir, { recursive: true });
    const comparison = {
      v: 1,
      id,
      caseId: "case-1",
      caseDigest: integritySha256,
      scope: "full",
      startedAt: Date.UTC(2026, 11, 23),
      cast: NEW,
      db: realpathSync(join(stateDir, "control", "factory.db")),
      old: `${id}-old`,
      reused: false,
      new: `${id}-new`,
      ...more,
    };
    writeFileSync(join(dir, `${id}.json`), JSON.stringify(comparison));
  };
  const go = (...args: ReadonlyArray<string>) =>
    invoke("--case", "case-1", "--spec", specFile(), ...args);
  /** What a review replay of the case instructs its reviewer in. */
  const reviewInstructions = async (caseFile: string) => {
    const { graph, instructions } = JSON.parse(readFileSync(caseFile, "utf8"));
    const { executorId } = graph.nodes.look;
    const log = await Effect.runPromise(
      Effect.scoped(logOf("source").pipe(Effect.provide(dbLayer()))),
    );
    const [, , , , sealed] = log;
    const { treeSha } = sealed!.data as { readonly treeSha: string };
    const { texts } = givenIn(log, {
      nodeIds: ["look"],
      tree: treeSha,
      readReport: () => undefined,
      isRedacted: true,
    });
    return instructedBy([{ id: "look", from: executorId, executorId }], instructions, texts);
  };
  /** What a plan has of the settings an estimate shows. */
  const settingsOf = async (...flags: ReadonlyArray<string>) => {
    const { reserve: _, ...machine } = JSON.parse((await go(...flags, "--json")).out).machine;
    return createHash("sha256").update(canonicalJson(machine)).digest("hex");
  };

  it("offers only a result the old cast itself came to in this case", async () => {
    const { caseFile } = await makeCase();
    const offered = async () => {
      const res = await go("--json");
      expect(res.error).toBe("");
      return JSON.parse(res.out).earlier.map(({ runId }: { runId: string }) => runId);
    };
    await replayed(caseFile, "newcast", NEW);
    await replayed(caseFile, "othercase", OLD_ALONE, { replay: { caseDigest: "f".repeat(64) } });
    await replayed(caseFile, "review", OLD_ALONE, { replay: { scope: "review" } });
    await replayed(caseFile, "stopped", OLD_ALONE, {
      end: [{ type: "run.cancelled", scope: [], data: {} }],
    });
    await replayed(caseFile, "broke", OLD_ALONE, {
      end: [{ type: "run.failed", scope: [], data: { failure: "crash" } }],
    });
    // What this machine or the factory broke says nothing of the cast either.
    for (const failure of [
      "auth_required",
      "lease_lost",
      "cli_version_mismatch",
      "sandbox_violation",
      "rate_limited",
      "quota_exhausted",
      "check_inconclusive",
      "check_unmapped_exit",
    ])
      await replayed(caseFile, failure, OLD_ALONE, {
        end: [{ type: "run.failed", scope: [], data: { failure } }],
      });
    const cause = { nodeId: "impl", scope: [], why: "defect" };
    await replayed(caseFile, "defect", OLD_ALONE, {
      end: [{ type: "run.failed", scope: [], data: { failure: "timeout", cause } }],
    });
    await replayed(caseFile, "halfway", OLD_ALONE, { end: [] });
    expect(await offered()).toEqual([]);
    expect((await go("--baseline", "reuse")).error).toContain("no earlier result");
    await replayed(caseFile, "gated", OLD_ALONE);
    await replayed(caseFile, "failed", OLD_ALONE, {
      end: [{ type: "run.failed", scope: [], data: { failure: "timeout" } }],
    });
    // The latest first.
    expect(await offered()).toEqual(["failed", "gated"]);
    const reuse = await go("--baseline", "reuse");
    expect(reuse.out).toContain("元の配役には前の結果があります：Run failed");
    expect(reuse.out).toContain("新しい配役の 1 本分");
    expect((await go()).out).toContain("--baseline reuse");
  });

  it("shows what a comparison came to, and starts nothing when it is over", async () => {
    const { caseFile } = await makeCase();
    await plan(caseFile, "replay-a", { settings: await settingsOf("--driver", "mac") });
    await replayed(caseFile, "replay-a-old", OLD_ALONE);
    const half = await go("--resume", "replay-a");
    expect(half.error).toBe("");
    expect(half.out).toContain("途中");
    expect(half.out).toContain("元の配役  終わった");
    expect(half.out).toContain("新しい配役  まだ始めていない");
    expect(half.out).not.toContain("着いた");
    // Going on wants the machine, as starting did.
    expect((await go("--resume", "replay-a", "--yes", "--driver", "mac")).error).toContain(
      "--claude is needed",
    );
    await replayed(caseFile, "replay-a-new", NEW);
    const over = await go("--resume", "replay-a", "--yes");
    expect(over.error).toBe("");
    expect(over.children).toBe(0);
    expect(over.out).toContain("着いた");
    expect(over.out).toContain("元の人の答え  amend");
    const json = await go("--resume", "replay-a", "--json");
    expect(JSON.parse(json.out)).toMatchObject({ event: "replay.compared", complete: true });
  });

  it("goes on with a comparison only in the database it began in", async () => {
    const { caseFile } = await makeCase();
    await plan(caseFile, "replay-a");
    const elsewhere = join(workDir, "other.db");
    copyFileSync(join(stateDir, "control", "factory.db"), elsewhere);
    for (const more of [[], ["--yes", "--driver", "mac"]]) {
      const res = await go("--resume", "replay-a", "--db", elsewhere, ...more);
      expect(res.error).toContain("began in another database");
      expect(res.children).toBe(0);
    }
  });

  it("tells a run whose record is gone from one that has not begun", async () => {
    const { caseFile } = await makeCase();
    await plan(caseFile, "replay-a");
    writeFileSync(join(stateDir, "replays", "case-1", "replay-a-old.begun"), "");
    const shown = await go("--resume", "replay-a");
    expect(shown.error).toBe("");
    expect(shown.out).toContain("元の配役  始めたのに、記録が見つからない");
    expect(shown.out).toContain("新しい配役  まだ始めていない");
    expect(shown.out).not.toContain("--resume");
    const res = await go("--resume", "replay-a", "--yes", "--driver", "mac");
    expect(res.error).toContain("'replay-a-old' began, and its record is not in");
    // One on record is merely halfway.
    await plan(caseFile, "replay-c", { old: null });
    writeFileSync(join(stateDir, "replays", "case-1", "replay-c-new.begun"), "");
    await replayed(caseFile, "replay-c-new", NEW, { end: [] });
    const halfway = await go("--resume", "replay-c");
    expect(halfway.out).toContain("新しい配役  途中");
    expect(halfway.out).toContain("--yes --resume replay-c");
    // One whose record is gone, the new cast's as the old one's.
    await plan(caseFile, "replay-d", { old: null });
    writeFileSync(join(stateDir, "replays", "case-1", "replay-d-new.begun"), "");
    const gone = await go("--resume", "replay-d", "--yes", "--driver", "mac");
    expect(gone.error).toContain("'replay-d-new' began, and its record is not in");
    // One taken over from before was over when it was: it has not "not begun" either.
    await plan(caseFile, "replay-b", { old: "gone", reused: true });
    const reused = await go("--resume", "replay-b", "--yes", "--driver", "mac");
    expect(reused.error).toContain("'gone' began, and its record is not in");
  });

  it("goes on only by the settings of this machine it began with", async () => {
    const { caseFile } = await makeCase();
    await plan(caseFile, "replay-a", { settings: await settingsOf(...MAC) });
    const yes = ["--resume", "replay-a", "--yes"];
    // So far as that it asks for what is missing here.
    const same = await go(...yes, ...MAC, "--reserve", "0.5");
    expect(same.error).toContain("--codex-dir is needed");
    const other = await go(...yes, ...MAC.slice(0, 3), "/other/claude");
    expect(other.error).toContain("other settings of this machine");
    const turns = specFile({ cast: NEW, claude: { maxTurns: 99 } });
    const more = await invoke("--case", "case-1", "--spec", turns, ...yes, ...MAC);
    expect(more.error).toContain("other settings of this machine");
    // To look at it takes none of them.
    specFile();
    expect((await go("--resume", "replay-a")).error).toBe("");
    // One that does not say is not taken for one that agrees.
    await plan(caseFile, "replay-b");
    expect((await go("--resume", "replay-b", "--yes", ...MAC)).error).toContain(
      "other settings of this machine",
    );
  });

  it("goes on in CI with none of a public repository's on a subscription, but shows it", async () => {
    const { caseFile } = await makeCase();
    const policy: RepoPolicy = { visibility: "public", startedBy: "owner" };
    const policyDigest = await Effect.runPromise(policyDigestOf(policy));
    await rewrite(caseFile, (body) => Object.assign(body, { policy, policyDigest }));
    await plan(caseFile, "replay-a", { settings: await settingsOf(...MAC) });
    vi.stubEnv("CI", "true");
    const resumed = ["--resume", "replay-a", ...MAC];
    expect((await go(...resumed, "--yes")).error).toContain("never in CI (CI is set)");
    expect((await go(...resumed)).error).toBe("");
  });

  it("goes on with a review only by what its reviewers were told when it began", async () => {
    const { caseFile } = await makeCase();
    const settings = await settingsOf(...MAC);
    const yes = ["--yes", ...MAC];
    // Another text, or none on record: the two casts would not have been told the same.
    for (const [id, given] of [
      ["replay-a", { digest: "f".repeat(64), unlike: [] }],
      ["replay-b", undefined],
    ] as const) {
      await plan(caseFile, id, { scope: "review", settings, given });
      expect((await go("--resume", id)).error).toBe("");
      expect((await go("--resume", id, ...yes)).error).toContain("told");
    }
  });

  it("says what the reviewers were told as those of the source run were, and to whom nothing was", async () => {
    const { caseFile, first } = await makeCase();
    const review = { env: { baseTreeSha: first }, replay: { scope: "review" } };
    const shown = async (id: string, more: object) => {
      const given = { digest: "a".repeat(64), unlike: [], ...more };
      await plan(caseFile, id, { scope: "review", old: null, given });
      await replayed(caseFile, `${id}-new`, NEW, review);
      return (await go("--resume", id)).out;
    };
    const as = await shown("replay-a", { hasAnswers: true, priorLeft: 45 });
    expect(as).toMatch(/元の審査の答えを読んで.*条件は元と同じ/);
    expect(as).toMatch(/入りきらなかった.*45 件/);
    // Neither is a difference from the source run.
    expect(as).not.toMatch(/元の審査と違う条件|配役だけの差ではありません/);
    const none = await shown("replay-b", { unlike: ["unknown"], isUntold: true });
    expect(none).toMatch(/元の審査と違う条件.*記録が無い/);
    expect(none).not.toContain("渡しました");
  });

  it("says in what the reviewers were told other than those of the source run", async () => {
    const { caseFile, first } = await makeCase();
    const given = { digest: "a".repeat(64), unlike: ["hidden", "prior"] };
    const review = { env: { baseTreeSha: first }, replay: { scope: "review" } };
    await plan(caseFile, "replay-a", { scope: "review", old: null, given });
    await replayed(caseFile, "replay-a-new", NEW, review);
    const { out } = await go("--resume", "replay-a");
    expect(out).toMatch(/元の審査と違う条件.*伏せ字/);
    expect(out).toMatch(/元の審査と違う条件.*前の周の指摘/);
    expect(out).toContain("配役だけの差ではありません");
    expect(out).toContain("記録からの引用として渡しました");
    expect(out).not.toMatch(/元の審査の答えを読んで|入りきらなかった/);
    // One from before it was told anything says that, and is no like for like of a later one.
    const before = { scope: "review", old: null, startedAt: Date.UTC(2026, 11, 22) };
    await plan(caseFile, "replay-0", before);
    await replayed(caseFile, "replay-0-new", NEW, review);
    expect((await go("--resume", "replay-0")).out).toContain("渡していません");
    const line = (await go("--resume", "replay-a")).out
      .split("\n")
      .find((one) => one.includes("replay-0"));
    expect(line).toContain("審査役に渡した物が違う");
  });

  it("goes on with a review as a review", async () => {
    const { caseFile, first } = await makeCase();
    const { given } = JSON.parse((await go("--scope", "review", "--json")).out);
    await plan(caseFile, "replay-r", {
      scope: "review",
      settings: await settingsOf(...MAC),
      given,
    });
    const wrong = await go("--resume", "replay-r", "--scope", "full");
    expect(wrong.error).toContain("is a review");
    const none = await go("--resume", "replay-r");
    expect(none.out).toContain("--scope review --yes --resume replay-r");
    expect((await go("--resume", "replay-r", "--yes", ...MAC)).error).toContain(
      "--codex-dir is needed",
    );
    // A full run by that name is none of its own.
    await replayed(caseFile, "replay-r-old", OLD_ALONE);
    expect((await go("--resume", "replay-r")).out).toContain("元の配役  まだ始めていない");
    await plan(caseFile, "replay-q", { scope: "review", old: null });
    await replayed(caseFile, "replay-q-new", NEW, {
      env: { baseTreeSha: first },
      replay: { scope: "review" },
    });
    const over = await go("--resume", "replay-q");
    expect(over.error).toBe("");
    expect(over.out).toContain("審査役だけ");
    expect(over.out).toContain("元の人の答え  amend");
    expect(JSON.parse((await go("--resume", "replay-q", "--json")).out)).toMatchObject({
      complete: true,
      scope: "review",
      treeSha: first,
      // Its one reviewer broke before it said anything of that tree.
      source: { reviews: [] },
    });
  });

  it("offers a review only the old cast's reviews, and a full one only the full", async () => {
    const { caseFile } = await makeCase();
    await replayed(caseFile, "full", OLD_ALONE);
    const review = { env: { baseTreeSha: "f" }, replay: { scope: "review" } };
    await replayed(caseFile, "untold", { "@reviewer": CODEX }, review);
    const told = await reviewInstructions(caseFile);
    await replayed(caseFile, "review", { "@reviewer": CODEX }, { ...review, instructions: told });
    const offered = async (scope: string) =>
      JSON.parse((await go("--scope", scope, "--json")).out).earlier.map(
        ({ runId }: { runId: string }) => runId,
      );
    // The same case, cast and instruction but for the rules behind it.
    const otherRules = Object.fromEntries(
      Object.entries(told).map(([id, one]) => [
        id,
        { ...one, template: `${one.template}\n\n## The repository's rules\n\nOthers.` },
      ]),
    );
    await replayed(
      caseFile,
      "otherrules",
      { "@reviewer": CODEX },
      { ...review, instructions: otherRules },
    );
    expect(await offered("full")).toEqual(["full"]);
    expect(await offered("review")).toEqual(["review"]);
  });

  it("starts no new cast once this machine broke the old cast's run", async () => {
    const { caseFile } = await makeCase();
    await plan(caseFile, "replay-a");
    await replayed(caseFile, "replay-a-old", OLD_ALONE, {
      end: [{ type: "run.failed", scope: [], data: { failure: "auth_required" } }],
    });
    const res = await go("--resume", "replay-a", "--yes", "--driver", "mac");
    expect(res.error).toContain("auth_required");
    expect(res.error).toContain("--baseline recorded");
    expect(res.out).toContain("元の配役  環境の失敗で終わった（auth_required）");
    expect(res.out).not.toContain("--resume");
  });

  it("tells an end this machine made from what the new cast came to, later too", async () => {
    const { caseFile } = await makeCase();
    await plan(caseFile, "replay-a", { old: null });
    await replayed(caseFile, "replay-a-new", NEW, {
      end: [{ type: "run.failed", scope: [], data: { failure: "auth_required" } }],
    });
    const note = "環境の失敗なので、配役の結果ではありません";
    expect((await go("--resume", "replay-a")).out).toContain(note);
    await plan(caseFile, "replay-b", { old: null, startedAt: Date.UTC(2026, 11, 24) });
    await replayed(caseFile, "replay-b-new", NEW);
    const later = (await go("--resume", "replay-b")).out;
    expect(later.split("\n").filter((line) => line.includes(note))).toEqual([
      expect.stringContaining("replay-a"),
    ]);
    // What the cast itself came to is a result.
    await plan(caseFile, "replay-c", { old: null, startedAt: Date.UTC(2026, 11, 22) });
    await replayed(caseFile, "replay-c-new", NEW, {
      end: [{ type: "run.failed", scope: [], data: { failure: "timeout" } }],
    });
    expect((await go("--resume", "replay-c")).out).not.toContain(note);
  });

  it("takes no run of its name that is none of the case's", async () => {
    const { caseFile } = await makeCase();
    await plan(caseFile, "replay-a", { old: null });
    await replayed(caseFile, "replay-a-new", NEW, { replay: { caseDigest: "f".repeat(64) } });
    expect((await go("--resume", "replay-a")).out).toContain("新しい配役  まだ始めていない");
  });

  it("goes on with neither another cast, another case nor a file that is no comparison", async () => {
    const { caseFile } = await makeCase();
    await plan(caseFile, "replay-a", { cast: { ...NEW, "@reviewer": bind("google", "agy", "x") } });
    expect((await go("--resume", "replay-a")).error).toContain("is not the one comparison");
    await plan(caseFile, "replay-b", { caseDigest: "f".repeat(64) });
    expect((await go("--resume", "replay-b")).error).toContain("no comparison 'replay-b'");
    await plan(caseFile, "replay-c", { new: "../../x" });
    expect((await go("--resume", "replay-c")).error).toContain("no comparison 'replay-c'");
  });
});

describe("what a replay refuses before it starts", () => {
  it.each([
    ["ship", { ship: {} }],
    ["flow", { flow: {} }],
    ["policy", { policy: POLICY }],
    ["instructions", { instructions: {} }],
    ["quota", { quota: {} }],
  ])("a spec with %s", async (field, more) => {
    await makeCase();
    const res = await invoke("--case", "case-1", "--spec", specFile({ cast: NEW, ...more }));
    expect(res.ok).toBe(false);
    expect(res.error).toContain(`the spec has ${field}`);
  });

  it("a spec with a field it does not know", async () => {
    await makeCase();
    const res = await invoke("--case", "case-1", "--spec", specFile({ cast: NEW, shipp: {} }));
    expect(res.error).toContain("the spec is invalid");
  });

  it("a cast with a fallback, one that breaks independence, one that cannot run live", async () => {
    await makeCase();
    const tried = async (cast: object) =>
      (await invoke("--case", "case-1", "--spec", specFile({ cast }))).error;
    expect(await tried({ ...NEW, "@reviewer": { ...AGY, fallback: CLAUDE } })).toContain(
      "@reviewer has a fallback",
    );
    expect(await tried({ ...NEW, "@reviewer": CODEX })).toContain("VENDOR_INDEPENDENCE_VIOLATION");
    expect(await tried({ "@implementer": CODEX })).toContain("UNBOUND_ROLE");
    expect(await tried({ ...NEW, "@reviewer": bind("cognition", "devin", "devin-3") })).toContain(
      "drives claude, codex and agy only",
    );
  });

  it("an old cast that cannot run again, unless only its log is used", async () => {
    await makeCase({
      cast: { ...OLD, "@reviewer": bind("cognition", "devin", "devin-3") },
    });
    const res = await invoke("--case", "case-1", "--spec", specFile());
    expect(res.error).toContain("--baseline recorded");
    const recorded = await invoke(
      "--case",
      "case-1",
      "--spec",
      specFile(),
      "--baseline",
      "recorded",
    );
    expect(recorded.error).toBe("");
  });

  it("instructions a secret was hidden in", async () => {
    await makeCase({ instruction: `use ghp_${"a1".repeat(18)}` });
    const res = await invoke("--case", "case-1", "--spec", specFile());
    expect(res.ok).toBe(false);
    expect(res.error).toContain("does not match its digest");
    expect(res.error).toContain("--allow-raw");
  });

  it("a case whose reviewers' focus had a secret hidden in it, until it is captured raw", async () => {
    const review = (focus: string) => ({
      v: 1,
      reviewers: [{ role: "@reviewer", focus }],
      verify: false,
      stopWhenUnchanged: 2,
    });
    const { caseFile } = await makeCase({ review: review(`use ghp_${"a1".repeat(18)}`) });
    for (const scope of ["full", "review"]) {
      const res = await invoke("--case", "case-1", "--spec", specFile(), "--scope", scope);
      expect(res.error).toContain("focus");
      expect(res.error).toContain("--allow-raw");
    }
    await rewrite(caseFile, (body) => (body.review = review("races")));
    expect((await invoke("--case", caseFile, "--spec", specFile())).error).toBe("");
    await rewrite(caseFile, (body) => {
      body.review = review("races…");
      body.redacted = false;
    });
    expect((await invoke("--case", caseFile, "--spec", specFile())).error).toBe("");
  });

  it("a review of the items of a map, for there are none to give", async () => {
    const items = map(
      { sourceId: "changed_files" },
      step({ ...looker, workspace: "readonly" } as StepDef),
      {
        id: "each",
        keySelectorId: "path",
        maxItems: 3,
      },
    );
    await makeCase({ flow: seq(step(writer), items, step(gate)) });
    const res = await invoke("--case", "case-1", "--spec", specFile(), "--scope", "review");
    expect(res.error).toContain("one item of a map");
    const both = await invoke("--case", "case-1", "--spec", specFile());
    expect(both.error).toBe("");
    expect(both.out).toContain("review はできません");
  });

  it("a review by two who may write, for side by side they would write over each other", async () => {
    // Each of another vendor than the work it looks at, that of the one before it too.
    const pen = (id: string, role: string) =>
      step({ ...looker, id, role, workspace: "write_exclusive" } as StepDef);
    const spec = () => specFile({ cast: { ...NEW, "@second": CLAUDE } });
    await makeCase({
      flow: seq(step(writer), pen("x", "@reviewer"), pen("y", "@second"), step(gate)),
      cast: { "@implementer": CLAUDE, "@reviewer": CODEX, "@second": AGY },
    });
    const res = await invoke("--case", "case-1", "--spec", spec(), "--scope", "review");
    expect(res.error).toContain("may write");
    const both = await invoke("--case", "case-1", "--spec", spec());
    expect(both.error).toBe("");
    expect(both.out).toContain("review はできません");
    expect(
      JSON.parse((await invoke("--case", "case-1", "--spec", spec(), "--json")).out).scopes,
    ).toHaveLength(1);
  });

  it("a policy that is not the one recorded", async () => {
    const { caseFile } = await makeCase();
    await rewrite(caseFile, (body) => {
      body.policy = { ...POLICY, reviewIndependence: "context" };
    });
    const res = await invoke("--case", caseFile, "--spec", specFile());
    expect(res.error).toContain("policy does not match");
  });

  it("a step with a port no tool can be named after, as fcktory run does", async () => {
    const odd = { ...looker, portJsonSchemas: { "not-ok": STRICT_OBJ } } as StepDef;
    await makeCase({ flow: seq(step(writer), step(odd), step(gate)) });
    const res = await invoke("--case", "case-1", "--spec", specFile());
    expect(res.error).toContain("which no tool can be named after");
  });

  it("a broken bundle", async () => {
    const { caseFile } = await makeCase();
    const bundle = join(caseFile, "..", "trees.bundle");
    const bytes = readFileSync(bundle);
    bytes[bytes.length - 1]! ^= 0xff;
    rmSync(bundle);
    writeFileSync(bundle, bytes);
    const res = await invoke("--case", caseFile, "--spec", specFile());
    expect(res.error).toContain("BundleIntegrityMismatch");
  });

  it("a tree neither in the bundle nor pinned here; the pins alone will do", async () => {
    const { caseFile } = await makeCase({ bundle: false });
    expect((await invoke("--case", caseFile, "--spec", specFile())).error).toBe("");
    const alone = join(workDir, "case.json");
    copyFileSync(caseFile, alone);
    stateDir = join(workDir, "elsewhere");
    const res = await invoke("--case", alone, "--spec", specFile());
    expect(res.error).toContain("neither in the case's bundle nor pinned");
  });

  it("a review of a tree that never left, though all of it can run again", async () => {
    const { caseFile } = await makeCase();
    await rewrite(caseFile, (body) => {
      body.overruled = { gateId: "g1", treeSha: "e".repeat(40), bundled: false };
    });
    stateDir = join(workDir, "elsewhere");
    const review = await invoke("--case", caseFile, "--spec", specFile(), "--scope", "review");
    expect(review.error).toContain("the tree to review");
    const both = await invoke("--case", caseFile, "--spec", specFile());
    expect(both.error).toBe("");
    expect(both.out).toContain("review はできません");
  });

  it("a review whose change cannot be told, for want of the tree it is of", async () => {
    const { base } = await makeCase({ bundle: false });
    // Each tree has a pin of its own: that of the base is gone.
    const pins = join(stateDir, "control", "trees.git", "refs", "fcktory", "pins");
    for (const file of readdirSync(pins, { recursive: true, encoding: "utf8" })) {
      const pin = join(pins, file);
      if (statSync(pin).isFile() && readFileSync(pin, "utf8").trim() === base) rmSync(pin);
    }
    const res = await invoke("--case", "case-1", "--spec", specFile(), "--scope", "review");
    expect(res.error).toContain("the base tree");
  });

  it("a review of a flow without a reviewer", async () => {
    await makeCase({ flow: seq(step(writer), step(gate)), cast: { "@implementer": CLAUDE } });
    const spec = specFile({ cast: { "@implementer": CODEX } });
    const res = await invoke("--case", "case-1", "--spec", spec, "--scope", "review");
    expect(res.error).toContain("no reviewer");
  });

  it("a case id that is a path in disguise, and one that is not there", async () => {
    expect((await invoke("--case", "..", "--spec", specFile())).error).toContain("--case");
    expect((await invoke("--case", "nope", "--spec", specFile())).ok).toBe(false);
  });
});
