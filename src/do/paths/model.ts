import type { Action, Obs, TransitionGraph } from "./walk.ts";

/*
 * Renders a finite transition graph into an ASCII-only TLA+ spec + cfg for `tla-ts`, and
 * strictly classifies `tla-ts` stdout/stderr into ok / violated / unchecked.
 */

const MAX_TRACE_STEPS = 12;

const RULE_DESCRIPTION: Readonly<Record<string, string>> = {
  NoUnwiredPort: "手順の失敗や差し戻し（fail / rejected / pushback）に行き先がなく途中で失敗します",
  NoBudgetExceeded: "やり直しの上限に達したとき、人の確認（last）へ進まず失敗します",
  ImplCompleted: "完了したときに、実装（implement）が一度も完了していません",
  TestsFresh: "完了したときに、最後に書き換えた手順の後でテストがすべて合格していません",
  ReviewFresh: "完了したときに、最後に書き換えた手順の後で審査が合格していません",
  CanRejectFresh:
    "完了したときに、最後に書き換えた手順の後で差し戻せる手順がすべて合格していません",
  ApprovalMet: "完了したときに、必要な判断役の skip または人の承認がありません",
  NoWrite: "調査工程でファイルを書き換える手順が動きます",
  CheckApproved: "完了したときに、根拠の確認（check）が approved になっていません",
  AllChecksRanOnce: "検査だけの工程で、全部の検査が 1 回ずつ動く前に途中で終わります",
  NoCheckRanTwice: "検査だけの工程で、同じ検査が 2 回以上動きます",
  Deadlock: "工程の途中で次の手順に進めず止まります（デッドロック）",
  Terminates: "工程が必ず終了するとは限りません（終わらない道があります）",
};

const intSet = (ids: ReadonlyArray<number>): string =>
  ids.length === 0 ? "{}" : `{ ${ids.join(", ")} }`;

const matching = (states: ReadonlyArray<Obs>, pred: (o: Obs) => boolean): string =>
  intSet(states.flatMap((o, i) => (pred(o) ? [i] : [])));

/** Emits `DoPaths.tla` and `DoPaths.cfg` using integer action ids (no user strings in TLA+). */
export const renderTlaModel = (graph: TransitionGraph) => {
  const { states, transitions, meta } = graph;
  const isTerminal = (o: Obs) => o.runStatus !== "running";
  const isCompletedNotLast = (o: Obs) => o.runStatus === "completed" && !o.decidedByLast;
  const approvedOk = (o: Obs) =>
    meta.finish === "always" ? o.humanApproved : o.judgeSkipped || o.humanApproved;

  const defs: Array<string> = [
    `Terminal == ${matching(states, isTerminal)}`,
    `Completed == ${matching(states, (o) => o.runStatus === "completed")}`,
    `CompletedNotLast == ${matching(states, isCompletedNotLast)}`,
    `UnwiredPort == ${matching(states, (o) => o.runStatus === "failed" && o.failWhy === "unwired_port")}`,
    `BudgetExceeded == ${matching(states, (o) => o.runStatus === "failed" && o.failWhy === "budget")}`,
  ];
  const invariants: Array<readonly [string, string]> =
    meta.kind === "checks"
      ? [["NoBudgetExceeded", "~(s \\in BudgetExceeded)"]]
      : [
          ["NoUnwiredPort", "~(s \\in UnwiredPort)"],
          ["NoBudgetExceeded", "~(s \\in BudgetExceeded)"],
        ];

  if (meta.kind === "checks") {
    defs.push(
      `WroteEver == ${matching(states, (o) => o.wroteEver)}`,
      `AllToolsRan == ${matching(states, (o) => ((o.toolsRan ?? 0) & meta.testMask) === meta.testMask)}`,
      `ToolRanTwice == ${matching(states, (o) => o.toolsRanTwice === true)}`,
    );
    invariants.push(
      ["NoWrite", "~(s \\in WroteEver)"],
      ["AllChecksRanOnce", "(s \\in Terminal) => (s \\in AllToolsRan)"],
      ["NoCheckRanTwice", "~(s \\in ToolRanTwice)"],
    );
  } else if (meta.kind === "implement") {
    defs.push(`ImplDone == ${matching(states, (o) => o.implDone)}`);
    invariants.push(["ImplCompleted", "(s \\in Completed) => (s \\in ImplDone)"]);
    if (meta.testMask !== 0) {
      defs.push(
        `AllTestsPassed == ${matching(states, (o) => (o.testsPassed & meta.testMask) === meta.testMask)}`,
      );
      invariants.push(["TestsFresh", "(s \\in CompletedNotLast) => (s \\in AllTestsPassed)"]);
    }
    if (meta.reviewMask !== 0) {
      // Unopposed council passes when at least one reviewer approved and none rejected since last write.
      defs.push(
        `AllReviewsApproved == ${matching(states, (o) => o.reviewApproved !== 0 && !o.reviewRejected)}`,
      );
      invariants.push(["ReviewFresh", "(s \\in CompletedNotLast) => (s \\in AllReviewsApproved)"]);
    }
  } else {
    defs.push(
      `WroteEver == ${matching(states, (o) => o.wroteEver)}`,
      `CheckedOk == ${matching(states, (o) => o.checkApproved)}`,
    );
    invariants.push(
      ["NoWrite", "~(s \\in WroteEver)"],
      ["CheckApproved", "(s \\in CompletedNotLast) => (s \\in CheckedOk)"],
    );
    if (meta.testMask !== 0) {
      defs.push(
        `AllTestsPassed == ${matching(states, (o) => (o.testsPassed & meta.testMask) === meta.testMask)}`,
      );
      invariants.push(["TestsFresh", "(s \\in CompletedNotLast) => (s \\in AllTestsPassed)"]);
    }
  }

  if (meta.kind !== "checks" && meta.canRejectMask !== 0) {
    defs.push(
      `AllCanRejectApproved == ${matching(states, (o) => (o.canRejectApproved & meta.canRejectMask) === meta.canRejectMask)}`,
    );
    invariants.push([
      "CanRejectFresh",
      "(s \\in CompletedNotLast) => (s \\in AllCanRejectApproved)",
    ]);
  }
  if (meta.kind !== "checks" && meta.finish !== "never") {
    defs.push(`Approved == ${matching(states, approvedOk)}`);
    invariants.push(["ApprovalMet", "(s \\in CompletedNotLast) => (s \\in Approved)"]);
  }

  // Flip `tick` on every non-terminal edge so even a bisimulation-collapsed 1-state cycle changes
  // `vars` and is caught as a non-terminating fair behavior under WF_vars(Next).
  const branches: Array<string> = [
    "  \\/ (s \\in Terminal /\\ s' = s /\\ act' = -1 /\\ tick' = tick)",
  ];
  for (let u = 0; u < states.length; u += 1) {
    if (isTerminal(states[u]!) || transitions[u]!.length === 0) continue;
    const targets = transitions[u]!.map(([a, v]) => `(s' = ${v} /\\ act' = ${a})`).join(" \\/ ");
    branches.push(`  \\/ (s = ${u} /\\ tick' = 1 - tick /\\ (${targets}))`);
  }

  const tla = [
    "---- MODULE DoPaths ----",
    "EXTENDS Integers",
    "VARIABLES s, act, tick",
    "vars == <<s, act, tick>>",
    ...defs,
    "Init == s = 0 /\\ act = 0 /\\ tick = 0",
    "Next ==",
    ...branches,
    "Spec == Init /\\ [][Next]_vars /\\ WF_vars(Next)",
    ...invariants.map(([name, formula]) => `${name} == ${formula}`),
    "Terminates == <>(s \\in Terminal)",
    "====",
    "",
  ].join("\n");

  const cfg = [
    "SPECIFICATION Spec",
    ...invariants.map(([name]) => `INVARIANT ${name}`),
    "PROPERTY Terminates",
    "",
  ].join("\n");

  return { tla, cfg };
};

export type ParsedTlaOutput =
  | { readonly status: "ok" }
  | { readonly status: "violated"; readonly rule: string; readonly path: ReadonlyArray<string> }
  | { readonly status: "unchecked"; readonly reason: string };

const extractTracePath = (
  output: string,
  actions: ReadonlyArray<Action>,
): ReadonlyArray<string> => {
  const steps: Array<string> = [];
  for (const block of output.split(/(?=^State \d+:)/m).slice(1)) {
    const id = Number(/\bact\s*=\s*(-?\d+)/.exec(block)?.[1] ?? "0");
    if (id > 0 && id <= actions.length) {
      const a = actions[id - 1]!;
      steps.push(`${a.label}: ${a.outcome}`);
    }
  }
  return steps.length > MAX_TRACE_STEPS ? steps.slice(-MAX_TRACE_STEPS) : steps;
};

/** Strictly classifies `tla-ts` output; returns `ok` ONLY when checking completed with zero errors. */
export const parseTlaOutput = (
  run: {
    readonly status: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly timedOut: boolean;
    readonly stdout: string;
    readonly stderr: string;
  },
  actions: ReadonlyArray<Action>,
): ParsedTlaOutput => {
  if (run.timedOut) {
    return {
      status: "unchecked",
      reason: "tla-ts の検査が制限時間（60 秒）を超えたため中断しました",
    };
  }
  if (run.signal !== null) {
    return { status: "unchecked", reason: `tla-ts がシグナル ${run.signal} で途中終了しました` };
  }
  const output = `${run.stdout}\n${run.stderr}`;
  const inv = /Invariant (\w+) is violated(?:\.| by the initial state:)/.exec(output);
  if (inv !== null) {
    const name = inv[1]!;
    return {
      status: "violated",
      rule: RULE_DESCRIPTION[name] ?? `決まり（${name}）に違反しました`,
      path: extractTracePath(output, actions),
    };
  }
  if (/Deadlock reached\./.test(output)) {
    return {
      status: "violated",
      rule: RULE_DESCRIPTION.Deadlock!,
      path: extractTracePath(output, actions),
    };
  }
  if (
    /Temporal property \w+ was violated\.|Temporal properties .*were violated\.|Temporal properties were violated\.|(?:Action property|Property) (\w+) is violated/.test(
      output,
    )
  ) {
    return {
      status: "violated",
      rule: RULE_DESCRIPTION.Terminates!,
      path: extractTracePath(output, actions),
    };
  }
  if (
    run.status === 0 &&
    output.includes("Model checking completed. No error has been found.") &&
    !/\bError:/.test(output)
  ) {
    return { status: "ok" };
  }
  if (run.status !== 0) {
    const detail =
      (run.stderr || run.stdout)
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.length > 0 && !l.startsWith("TLC2 Version")) ?? "詳細不明";
    return {
      status: "unchecked",
      reason: `tla-ts でエラーが起きました（終了コード ${run.status ?? "不明"}）: ${detail}`,
    };
  }
  return { status: "unchecked", reason: "tla-ts の出力から検査の完了を読み取れませんでした" };
};
