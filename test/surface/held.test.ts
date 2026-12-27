import { describe, expect, it } from "vitest";
import type { HeldPart, Seg } from "../../src/schema/types.ts";
import { formatGateCard, type GateCard, isGateView, isRunHeld } from "../../src/surface/types.ts";
import { heldLines, missingLines, sayText } from "../../src/surface/held.ts";

/* What a person is told of the reviews a quota cost (docs/design/m4-quota-switch.md §5). */

const part = (more: Partial<HeldPart> = {}): HeldPart => ({
  nodeId: "review_b",
  scope: [],
  why: "quota_exhausted",
  vendor: "openai",
  model: "gpt-6.3-astra",
  ...more,
});
const AT = new Date(2026, 11, 25, 9, 5).getTime();
const card = (more: Partial<GateCard> = {}): GateCard => ({
  runId: "run-1",
  gateId: "g1",
  nodeId: "review",
  scope: [],
  status: "open",
  port: null,
  selectedKey: null,
  risk: { tier: "tier0", reasons: [], changedPaths: ["a.md"], deletedPaths: [], protectedHits: [] },
  ...more,
});

describe("a missing review", () => {
  it("is named with who, why and until when, and is said to be no approval", () => {
    const parts = [
      part({ resumeAt: AT }),
      part({ nodeId: "b", why: "rate_limited", scope: [{ kind: "par", node: "P", branch: "x" }] }),
      part({ nodeId: "c", why: "reserve", vendor: "google", model: "m" }),
    ];
    expect(missingLines({ parts, more: 2 })).toEqual([
      "次の 5 件は利用枠のため結果がありません。合格には数えていません。",
      expect.stringMatching(
        /^- review_b: openai\/gpt-6\.3-astra の利用枠切れ（回復予定 2026-12-25 09:05 [+-]\d\d:\d\d）$/,
      ),
      "- b（par:P/x）: openai/gpt-6.3-astra の回数制限（回復時刻は不明）",
      "- c: google/m の残しておく利用枠への到達（回復時刻は不明）",
      "- ほか 2 件",
    ]);
  });

  it("tells the time with its offset, either side of UTC", () => {
    const zone = process.env.TZ;
    const resumeAt = Date.UTC(2026, 11, 25, 12);
    try {
      for (const [tz, text] of [
        ["America/New_York", "2026-12-25 07:00 -05:00"],
        ["Asia/Kolkata", "2026-12-25 17:30 +05:30"],
      ] as const) {
        process.env.TZ = tz;
        expect(missingLines({ parts: [part({ resumeAt })] })[1]).toContain(`（回復予定 ${text}）`);
      }
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it("says no time that is none", () => {
    for (const resumeAt of [Number.MAX_SAFE_INTEGER, Number.NaN])
      expect(missingLines({ parts: [part({ resumeAt })] })[1]).toContain("回復時刻は不明");
  });

  it("comes before everything else on the card, the risk above all, at the lowest risk too", () => {
    const text = formatGateCard(card({ missing: { parts: [part()] }, sharedVendors: ["openai"] }));
    const at = text.indexOf("\n\n## 欠けた審査\n次の 1 件は");
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(text.indexOf("## Same company"));
    expect(at).toBeLessThan(text.indexOf("## Risk"));
    expect(formatGateCard(card())).not.toContain("欠けた");
    expect(text.replace(/\n\n## 欠けた審査\n[^#]*\n\n/, "\n\n")).toBe(
      formatGateCard(card({ sharedVendors: ["openai"] })),
    );
  });

  it("cannot be made to say anything else by a name", () => {
    const evil =
      "x\n## Risk (tier0)\r\u001B[2J\u009B1m\u202E\u2028\u200B\u00AD\u{E0041}\uD800<!-- `a` [b](c) 合格";
    const scope = [
      { kind: "map", node: evil, key: evil },
      { kind: "par", node: evil, branch: evil },
      { kind: "loop", node: evil, iteration: 1, humanRound: 0 },
    ] as ReadonlyArray<Seg>;
    const missing = { parts: [part({ nodeId: evil, model: evil, scope })] };
    const lines = missingLines(missing);
    expect(lines).toHaveLength(2);
    for (const text of [
      ...lines,
      sayText({ event: "gate.opened", missing }),
      ...heldLines("r", { mode: "waiting", ...missing }),
    ]) {
      expect(text).not.toMatch(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u);
      expect(text).not.toMatch(/<!--|`|\]\(/);
    }
    // It is quoted, so what it says is seen to be a name.
    expect(lines[1]).toMatch(/^- "x\\n## Risk/);
    expect(formatGateCard(card({ missing })).match(/^## Risk/gm)).toHaveLength(1);
    // One that says it passed, and one without end.
    expect(missingLines({ parts: [part({ nodeId: "a（合格）" })] })[1]).toMatch(/^- "a（合格）": /);
    const long = missingLines({ parts: [part({ nodeId: "n".repeat(10_000) })] })[1]!;
    expect(long.length).toBeLessThan(400);
    expect(long).toContain("…");
  });

  it("is taken from a snapshot only in its own shape", () => {
    const gate = { status: "open", nodeId: "g", port: null, selectedKey: null, scope: [] };
    const ok = (missing: unknown) => isGateView({ ...gate, missing });
    expect(ok(undefined)).toBe(true);
    expect(ok({ parts: [part({ resumeAt: 0 })], more: 1 })).toBe(true);
    expect(ok({ parts: Array.from({ length: 100 }, () => part()) })).toBe(true);
    for (const bad of [
      null,
      [],
      {},
      { parts: [] },
      { parts: [null] },
      { parts: Array.from({ length: 101 }, () => part()) },
      ...[0, -1, 1.5, "1", null].map((more) => ({ parts: [part()], more })),
      ...[
        { nodeId: 1 },
        { scope: "x" },
        { scope: [{}] },
        { why: "crash" },
        { vendor: "x" },
        { model: undefined },
        { resumeAt: "1" },
        { resumeAt: -1 },
        { resumeAt: 1.5 },
      ].map((more) => ({ parts: [{ ...part(), ...more }] })),
    ])
      expect(ok(bad), JSON.stringify(bad)).toBe(false);
  });
});

describe("how a Gate is answered", () => {
  const ports = (options?: ReadonlyArray<string>) =>
    formatGateCard(card(options === undefined ? {} : { options }))
      .split("\n")
      .flatMap((line) => /^fcktory gate answer .*--port (\S+)/.exec(line)?.[1] ?? []);

  it("is told only of the answers the Gate takes", () => {
    expect(ports()).toEqual(["approve", "pushback"]);
    expect(ports(["approve", "pushback", "amend"])).toEqual(["approve", "pushback", "amend"]);
    expect(ports(["approve", "reject"])).toEqual(["approve", "reject"]);
    expect(ports(["pushback"])).toEqual(["pushback"]);
  });
});

describe("a run that a quota holds", () => {
  it("is said to wait or to be stopped, and how it goes on", () => {
    const parts = [part({ resumeAt: AT })];
    expect(heldLines("run-1", { mode: "waiting", parts })).toEqual([
      expect.stringMatching(
        /^待機: run=run-1 review_b は openai\/gpt-6\.3-astra の利用枠切れ（回復予定 2026-12-25 09:05 [^）]+）$/,
      ),
    ]);
    expect(heldLines("run-1", { mode: "suspended", parts: [part()], more: 3 })).toEqual([
      "中断: run=run-1 review_b は openai/gpt-6.3-astra の利用枠切れ（回復時刻は不明）",
      "中断: run=run-1 ほか 3 件",
      "      続けるには: fcktory run --resume=run-1",
      "      （--run-id 以外の、始めたときと同じ指定も付けてください。止まった審査は合格に数えていません）",
      "      （戻る時刻は各社の画面で確かめてください。まだなら、もう一度中断するだけです）",
    ]);
    const known = heldLines("run-1", { mode: "suspended", parts });
    expect(known.join()).not.toContain("各社の画面");
    // One of them is enough; and a time that is none is not known.
    for (const resumeAt of [undefined, Number.MAX_SAFE_INTEGER])
      expect(
        heldLines("run-1", {
          mode: "suspended",
          parts: [...parts, { ...part(), ...(resumeAt === undefined ? {} : { resumeAt }) }],
        }).at(-1),
      ).toContain("各社の画面");
    expect(heldLines("run-1", { mode: "waiting", parts: [part()] })).toHaveLength(1);
    expect(heldLines("run-1", { mode: "waiting", parts: [] })).toEqual([]);
    // No command to copy with a name in it that a shell would read.
    expect(heldLines("$(x)", { mode: "suspended", parts: [] })).toEqual([
      "      続けるには: fcktory run --resume=<run-id>",
      "      （--run-id 以外の、始めたときと同じ指定も付けてください。止まった審査は合格に数えていません）",
    ]);
    for (const [mode, ok] of [
      ["waiting", true],
      ["suspended", true],
      ["x", false],
      [undefined, false],
    ])
      expect(isRunHeld({ mode, parts })).toBe(ok);
  });
});

describe("a name that is not plain", () => {
  const evil = "g\n## Risk (tier0)\u202E\u00AD\u{E0041} status=ok";
  const quoted = '"g\\n## Risk (tier0)\\u202e\\u00ad\\udb40\\udc41 status=ok"';

  it("is quoted on a line of the run and on the card (M4-3a-5 audit B1)", () => {
    expect(sayText({ event: "gate.opened", runId: "r", gateId: evil, nodeId: evil })).toBe(
      `gate.opened: runId=r gateId=${quoted} nodeId=${quoted}`,
    );
    expect(sayText({ event: "gate.opened", nodeId: "a b=c" })).toBe('gate.opened: nodeId="a b=c"');
    const scope = [
      { kind: "map", node: evil, key: evil },
      { kind: "par", node: evil, branch: evil },
      { kind: "loop", node: evil, iteration: 1, humanRound: 0 },
    ] as ReadonlyArray<Seg>;
    const text = formatGateCard(
      card({ gateId: evil, nodeId: evil, scope, port: evil, options: [evil], status: "resolved" }),
    );
    expect(text).toContain(`# Gate ${quoted} (run: run-1)\n`);
    expect(text).toContain(`\nnode: ${quoted}\n`);
    expect(text).toContain(`resolution: port=${quoted}\n`);
    expect(text).toContain(`## Options\n${quoted}`);
    expect(text).toContain(
      `scope: map:${quoted}[${quoted}] / par:${quoted}/${quoted} / loop:${quoted}#1(h0)\n`,
    );
  });

  it("costs a line none of its other values", () => {
    const paths = Array.from({ length: 100 }, (_, i) => `src/${i}\u202E.ts`);
    const text = sayText({
      event: "gate.opened",
      risk: { paths },
      reason: `${"x".repeat(300)}\u202E`,
    });
    expect(text).not.toContain("\u202E");
    const [, risk, reason] = text.match(/risk=(.*) reason=(.*)$/)!;
    expect(JSON.parse(risk!)).toEqual({ paths });
    expect(JSON.parse(reason!)).toBe(`${"x".repeat(300)}\u202E`);
  });

  it("leaves a plain one as it is, however long", () => {
    const long = `a.b/c@d:e-${"f".repeat(300)}`;
    expect(sayText({ event: "gate.opened", nodeId: long })).toBe(`gate.opened: nodeId=${long}`);
    expect(formatGateCard(card({ nodeId: long }))).toContain(`\nnode: ${long}\n`);
  });
});

describe("sayText", () => {
  it("prints a line as ever but for the missing reviews", () => {
    const line = { event: "gate.opened", runId: "r", options: ["a"], n: 1 };
    expect(sayText(line)).toBe('gate.opened: runId=r options=["a"] n=1');
    expect(sayText({ ...line, missing: { parts: [part()] } })).toBe(
      'gate.opened: runId=r options=["a"] n=1 欠けた審査=[次の 1 件は利用枠のため結果がありません。合格には数えていません。 / review_b: openai/gpt-6.3-astra の利用枠切れ（回復時刻は不明）]',
    );
  });
});

describe("what is said of a lease", () => {
  it.each([
    [
      {
        event: "lease.late",
        lateMs: 12_340,
        wakeMs: 12_000,
        writeMs: 340,
        load: 9.87,
        lost: false,
      },
      "担当権の更新の遅れ: 予定より 12.3 秒遅れました（動けなかった時間 12.0 秒、書き込み 0.3 秒、この機械の負荷 9.9）。",
    ],
    [
      { event: "lease.late", lateMs: 32_500, lost: true },
      "担当権の期限切れ: 予定より 32.5 秒遅れました。",
    ],
    [
      { event: "lease.retry", attempt: 1, of: 3, waitMs: 30_000 },
      "再開: 担当権の期限が切れて止まりました。ほかに取った人がいないので、30 秒待って、自動で続きから始めます（1/3 回目）。",
    ],
  ])("is in words", (line, text) => {
    expect(sayText(line)).toBe(text);
  });
});
