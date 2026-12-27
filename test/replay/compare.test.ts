import { describe, expect, it } from "vitest";
import { compareLines, type ReplayComparison } from "../../src/replay/compare.ts";
import { summaryOf as summaryOfLog } from "../../src/replay/summary.ts";
import type { DurableEvent, EventDraft } from "../../src/schema/types.ts";
import { CREATED_DATA } from "../support/created.ts";

/*
 * What a replay came to, from its log alone (M4-4c-3), and how it is put beside another: as
 * what happened once, never as which is the better.
 */

const ai = (id: string, role: string, station: string) => ({
  kind: "ai",
  id,
  role,
  station,
  portJsonSchemas: {},
});
const GRAPH = {
  ...(CREATED_DATA.graph as object),
  nodes: {
    impl: ai("impl", "@implementer", "forge"),
    look: ai("look", "@reviewer", "council_room"),
  },
};
const round = (iteration: number) => [{ kind: "loop", node: "dev", iteration, humanRound: 0 }];
const MIN = 60_000;

const summaryOf = (log: ReadonlyArray<DurableEvent>) => summaryOfLog(log)!;

type Timed = readonly [minutes: number, draft: object];
const logOf = (runId: string, timed: ReadonlyArray<Timed>, env: object = {}) =>
  [
    [
      0,
      {
        type: "run.created",
        data: { ...CREATED_DATA, graph: GRAPH, env: { ...CREATED_DATA.env, ...env } },
      },
    ] as const,
    [0, { type: "run.started" }] as const,
    ...timed,
  ].map(
    ([minutes, draft], i) =>
      ({
        v: 1,
        runId,
        seq: i + 1,
        gseq: i + 1,
        id: String(i),
        ts: Date.UTC(2026, 11, 23) + minutes * MIN,
        scope: [],
        data: {},
        ...(draft as Partial<EventDraft>),
      }) as unknown as DurableEvent,
  );
const start = (nodeId: string, execId: string, scope: unknown = []) => ({
  type: "node.started",
  nodeId,
  execId,
  scope,
});
const used = (nodeId: string, tokens: number, costUsd = 0, scope: unknown = []) => ({
  type: "usage.reported",
  nodeId,
  scope,
  data: { tokens, costUsd },
});
const check = (status: string, scope: unknown = []) => ({
  type: "check.finished",
  nodeId: "t",
  scope,
  data: { checkId: "unit", status },
});
const risk = {
  tier: "tier1",
  reasons: [],
  changedPaths: ["a.ts", "b.ts"],
  deletedPaths: ["c.ts"],
  protectedHits: [],
};
const opened = { type: "gate.opened", nodeId: "g", data: { gateId: "g1", risk } };
const cancelled = { type: "run.cancelled" };

const TO_THE_GATE = logOf("new", [
  [1, start("impl", "e1", round(1))],
  [2, used("impl", 100, 0.25, round(1))],
  [2, check("fail", round(1))],
  [3, start("impl", "e2", round(2))],
  [4, used("impl", 50, 0, round(2))],
  [4, check("pass", round(2))],
  [
    4,
    {
      type: "run.held",
      data: {
        mode: "waiting",
        parts: [{ nodeId: "look", scope: [], why: "rate_limited", vendor: "google", model: "m" }],
      },
    },
  ],
  [14, start("look", "e3")],
  [15, { type: "node.completed", nodeId: "look", execId: "e3", data: { port: "rejected" } }],
  [15, used("look", 0)],
  [16, opened],
  [16, cancelled],
]);

describe("the summary of a run", () => {
  it("has its rounds, checks, reviews, usage and time, up to its Gate", () => {
    expect(summaryOf(TO_THE_GATE)).toMatchObject({
      runId: "new",
      startedAt: Date.UTC(2026, 11, 23),
      end: { _tag: "gate", nodeId: "g", tier: "tier1", changed: ["a.ts", "b.ts", "c.ts"] },
      checks: [{ checkId: "unit", results: ["fail", "pass"] }],
      rounds: [{ loop: "dev", rounds: 2 }],
      reviews: [{ nodeId: "look", role: "@reviewer", outcome: "rejected" }],
      usage: { starts: 3, tokens: 150, unknownTokens: 1, costUsd: 0.25, unknownCost: 2 },
      elapsedMs: 16 * MIN,
      waitedMs: 10 * MIN,
    });
  });

  it("tells a pass that was there before from a check that ran", () => {
    const proof = (more: object) => ({
      type: "proof.issued",
      nodeId: "t",
      data: { attestation: { kind: "machine_proof" }, ...more },
    });
    const run = summaryOf(
      logOf("new", [
        [1, check("pass")],
        [1, proof({})],
        [2, check("pass")],
        [2, proof({ reusedFrom: { runId: "source", seq: 9 } })],
        [3, opened],
        [3, cancelled],
      ]),
    );
    expect(run.checks).toEqual([{ checkId: "unit", results: ["pass", "pass"], reused: [1] }]);
    const shown = text(comparison({ new: run }));
    expect(shown).toContain(
      "新しい配役  unit 合格 → 合格（検査は動かさず、同じ木への前の合格を使った）",
    );
  });

  it("stops at the first Gate of a run that went on, but keeps its human's answer", () => {
    const log = logOf("source", [
      [1, start("impl", "e1")],
      [2, used("impl", 100)],
      [3, opened],
      [
        60,
        {
          type: "gate.resolved",
          nodeId: "g",
          data: { gateId: "g1", port: "amend", comment: "no tests" },
        },
      ],
      [61, start("impl", "e2")],
      [62, used("impl", 900)],
      [62, check("fail")],
      [63, { type: "run.completed" }],
    ]);
    expect(summaryOf(log)).toMatchObject({
      end: { _tag: "gate" },
      checks: [],
      usage: { starts: 1, tokens: 100 },
      elapsedMs: 3 * MIN,
      answer: { port: "amend", comment: "no tests" },
    });
  });

  it("says where and why it stopped short of a Gate", () => {
    const cause = { nodeId: "impl", scope: [], why: "node_failed" };
    const log = logOf("new", [
      [1, start("impl", "e1")],
      [2, { type: "run.failed", data: { failure: "timeout", cause } }],
    ]);
    expect(summaryOf(log).end).toEqual({
      _tag: "stopped",
      status: "failed",
      failure: "timeout",
      nodeId: "impl",
      why: "node_failed",
    });
    expect(summaryOf(logOf("new", [[1, cancelled]])).end).toMatchObject({
      _tag: "stopped",
      status: "cancelled",
    });
    expect(summaryOf(logOf("new", [[1, start("impl", "e1")]])).end).toEqual({
      _tag: "unfinished",
    });
  });

  it("leaves a shadow's checks and reviews out, and its use of a quota in", () => {
    const shadow = [{ kind: "par", node: "p", branch: "s", shadow: true }];
    const log = logOf("new", [
      [1, start("look", "e1", shadow)],
      [2, used("look", 7, 0, shadow)],
      [2, check("fail", shadow)],
      [
        3,
        {
          type: "node.completed",
          nodeId: "look",
          scope: shadow,
          execId: "e1",
          data: { port: "x" },
        },
      ],
      [4, opened],
    ]);
    expect(summaryOf(log)).toMatchObject({ checks: [], reviews: [], usage: { tokens: 7 } });
  });
});

const BINDING = {
  vendor: "anthropic",
  cli: "claude",
  accountId: "owner",
  model: "m1",
  authProfile: "subscription",
} as const;
const comparison = (more: Partial<ReplayComparison> = {}): ReplayComparison => ({
  id: "replay-1",
  caseId: "case-1",
  startedAt: Date.UTC(2026, 11, 23),
  source: { ...summaryOf(TO_THE_GATE), answer: { port: "amend", comment: "no tests" } },
  old: { ...summaryOf(TO_THE_GATE), runId: "old" },
  new: summaryOf(TO_THE_GATE),
  casts: {
    old: { "@implementer": BINDING },
    new: { "@implementer": { ...BINDING, model: "m2" } },
  },
  earlier: [],
  ...more,
});
const text = (c: ReplayComparison) => compareLines(c).join("\n");

describe("the comparison on a screen", () => {
  it("puts the runs side by side", () => {
    expect(text(comparison())).toMatchInlineSnapshot(`
      "case-1  比較 replay-1（2026-12-23 00:00Z に開始）
        元の記録  Run new（2026-12-23 00:00Z）
        元の配役  Run old（2026-12-23 00:00Z）
        新しい配役  Run new（2026-12-23 00:00Z）

      配役（元 → 新）
        @implementer  anthropic/m1 → anthropic/m2

      最初の Gate
        元の記録  着いた（g、リスク tier1、変更 3 ファイル）
        元の配役  着いた（g、リスク tier1、変更 3 ファイル）
        新しい配役  着いた（g、リスク tier1、変更 3 ファイル）

      検査
        元の記録  unit 不合格 → 合格
        元の配役  unit 不合格 → 合格
        新しい配役  unit 不合格 → 合格

      ループの周
        元の記録  dev 2 周
        元の配役  dev 2 周
        新しい配役  dev 2 周

      審査（最後の答え）
        元の記録  look（@reviewer） rejected
        元の配役  look（@reviewer） rejected
        新しい配役  look（@reviewer） rejected

      審査の指摘の突き合わせ
        元の記録  突き合わせの記録が無い
        元の配役  突き合わせの記録が無い
        新しい配役  突き合わせの記録が無い

      AI の使用
        元の記録  AI 3 回、150 トークン以上（1 回分は不明）、費用 $0.25以上（2 回分は不明）
        元の配役  AI 3 回、150 トークン以上（1 回分は不明）、費用 $0.25以上（2 回分は不明）
        新しい配役  AI 3 回、150 トークン以上（1 回分は不明）、費用 $0.25以上（2 回分は不明）

      時間
        元の記録  16.0 分（うち枠の回復待ち 10.0 分）
        元の配役  16.0 分（うち枠の回復待ち 10.0 分）
        新しい配役  16.0 分（うち枠の回復待ち 10.0 分）

      元の人の答え  amend："no tests"
      最初の Gate までの比較です。比較はここで終わりで、Gate より後は流していません。
      1 回ずつの結果です。AI の答えは毎回揺れるので、差は偶然かもしれません。"
    `);
  });

  it("says that it is of one try each, and never which is the better", () => {
    const said = text(comparison());
    expect(said).toContain("1 回ずつの結果");
    expect(said).toContain("偶然");
    expect(said).not.toMatch(/勝|負|優れ|劣|良く|悪く|改善|better|worse|win/i);
  });

  it("says when the environment is not the source's", () => {
    expect(text(comparison())).not.toContain("環境が違う");
    const other = summaryOf(logOf("new", [[1, opened]], { toolchainDigest: "other" }));
    const said = text(comparison({ new: other, old: other }));
    expect(said).toContain("環境が違う");
    expect(said).toContain("道具");
    expect(said).not.toContain("依存");
    const deps = summaryOf(logOf("new", [[1, opened]], { depsDigest: "other" }));
    expect(text(comparison({ new: deps, old: deps }))).toContain("環境が違う：依存の版");
  });

  it("compares nothing while a run of the two is not over", () => {
    const unfinished = summaryOf(logOf("new", [[1, start("impl", "e1")]]));
    for (const c of [comparison({ new: unfinished }), comparison({ old: undefined, owed: true })]) {
      const said = text(c);
      expect(said).toContain("途中");
      expect(said).not.toContain("トークン");
      expect(said).not.toContain("unit");
      expect(said).toContain("--resume replay-1");
    }
  });

  it("says what is not known of a source whose log is not here", () => {
    const said = text(comparison({ source: undefined, old: undefined }));
    expect(said).toContain("元の Run の記録はこの工場に無い");
    expect(said).toContain("元の配役は流し直していません");
  });

  it("says when the old cast's result is an earlier one", () => {
    expect(text(comparison({ reused: true }))).toMatch(/元の配役.*2026-12-23.*使い回し/);
  });

  it("lists the earlier comparisons of the case", () => {
    const earlier = [
      { id: "replay-0", startedAt: Date.UTC(2026, 11, 22), new: summaryOf(TO_THE_GATE), cast: {} },
    ];
    expect(text(comparison({ earlier }))).toContain("replay-0");
  });

  it("writes a name or a comment of the case so that it is no line of its own", () => {
    const answer = { port: "amend", comment: "a\n  勝者：x\u001b[2J" };
    const said = text(comparison({ source: { ...summaryOf(TO_THE_GATE), answer } }));
    expect(said).not.toContain("\u001b");
    expect(said).not.toContain("\n  勝者");
  });
});
