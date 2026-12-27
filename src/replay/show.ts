import type { UsageTally } from "../capture/schema.ts";
import type { ReviewSettings } from "../ir/expand-review.ts";
import type { RoleBinding } from "../ir/types.ts";
import { reviewSettings } from "../surface/held.ts";
import { inline, PLAIN, unhidden } from "../surface/name.ts";
import type { GivenNotes, Unlike } from "./given.ts";

/*
 * The estimate of a replay on a screen (docs/design/m4-council-replay.md §4). What nobody
 * recorded is written "不明", never 0: a 0 reads as free.
 */

export interface WindowSeen {
  readonly window: string;
  readonly status: string;
  readonly utilization?: number;
  readonly resetsAt?: number;
  readonly observedAt: number;
}

/** How this machine runs the AIs and the checks; null: not said, and there is no default. */
export interface MachineSettings {
  readonly driver: "mac" | "linux";
  readonly claude: {
    readonly binary: string | null;
    readonly tools: ReadonlyArray<string>;
    readonly maxTurns: number;
    readonly mounts: ReadonlyArray<{ readonly host: string; readonly box: string }>;
    readonly tokenFile: string;
  };
  readonly codex: { readonly dir: string | null; readonly home: string };
  readonly agy: { readonly dir: string | null; readonly home: string };
  /** null: the driver's own. */
  readonly toolchain: {
    readonly commands: Readonly<Record<string, string>>;
    readonly path: ReadonlyArray<string>;
    readonly mounts: ReadonlyArray<string>;
  } | null;
  readonly lockfile: string | null;
  /** The bun that installs what each tree's lockfile names; absent where none does. */
  readonly dependencies?: { readonly bun: string; readonly version: string };
  readonly reserve: number;
}

export interface ReplayEstimate {
  readonly caseId: string;
  readonly sourceRunId: string;
  readonly caseDigest: string;
  readonly baseline: "rerun" | "recorded" | "reuse";
  /** The old cast's earlier results of the case, the latest first. */
  readonly earlier: ReadonlyArray<{ readonly runId: string; readonly startedAt: number }>;
  /** How many runs a scope makes: the new cast's, and with `rerun` the old one's too. */
  readonly runs: 1 | 2;
  readonly source: {
    readonly status: string;
    readonly usage: UsageTally | undefined;
    /** Whether it opened a gate; if not, what counts as "until the gate" is all it did. */
    readonly gateReached: boolean | undefined;
  };
  readonly roles: ReadonlyArray<{
    readonly role: string;
    readonly from: RoleBinding | undefined;
    readonly to: RoleBinding;
    readonly fallbackDropped: boolean;
    readonly untilGate: UsageTally | undefined;
  }>;
  readonly scopes: ReadonlyArray<{
    readonly scope: "full" | "review";
    readonly treeSha: string;
    readonly nodeIds: ReadonlyArray<string>;
    /** Of one run, the verifiers' apart. */
    readonly likeSource: number | undefined;
    readonly most: number;
    readonly verifiers?: { readonly likeSource: number | undefined; readonly most: number };
  }>;
  /** Why a review replay is not on offer, when no scope was asked for. */
  readonly noReview?: string;
  /** The commands the case brings, whole; none for a review, which runs no check. */
  readonly checks: ReadonlyArray<{
    readonly nodeId: string;
    readonly checkId: string;
    readonly command: ReadonlyArray<string>;
  }>;
  /** What --expect takes to start the first of `scopes` as it is shown here. */
  readonly expect: string;
  readonly machine: MachineSettings;
  /** Whether the source run has settings of its councils on record that the case has not. */
  readonly reviewLeftOut: boolean;
  /** What the reviews of the first of `scopes` go by; undefined: they are not compared. */
  readonly review: ReviewSettings | undefined;
  /** Whether that is as the source run recorded it, that without its verifiers, or a default. */
  readonly reviewFrom: "recorded" | "no_verifier" | "default";
  /** Of a review: what its reviewers are told, by its digest, and in what it is not as in the source run. */
  readonly given?: GivenNotes & { readonly digest: string };
  readonly vendors: ReadonlyArray<string>;
  readonly quota: ReadonlyArray<{
    readonly vendor: string;
    readonly accountId: string;
    readonly windows: ReadonlyArray<WindowSeen>;
  }>;
}

const count = (value: number) => value.toLocaleString("en-US");

/** An amount some starts did not report: what is known, and how many are not. */
const amount = (known: string, unknown: string, starts: number, missing: number) =>
  missing === 0 ? known : missing === starts ? unknown : `${known}以上（${missing} 回分は不明）`;

const tokensOf = (t: UsageTally) =>
  amount(`${count(t.tokens)} トークン`, "トークンは不明", t.starts, t.unknownTokens);
const costOf = (t: UsageTally) =>
  amount(`費用 $${t.costUsd.toFixed(2)}`, "費用は不明", t.starts, t.unknownCost);

/** What was used; of no start, only that there was none. */
export const usedOf = (t: UsageTally, between: string, all: boolean) =>
  t.starts === 0
    ? "起動なし"
    : [`${all ? "AI " : ""}${t.starts} 回`, tokensOf(t), ...(all ? [costOf(t)] : [])].join(between);

export const bindingOf = (binding: RoleBinding | undefined) =>
  binding === undefined
    ? "なし"
    : `${binding.vendor}/${inline(binding.model)}${binding.effort === undefined ? "" : `（${inline(binding.effort)}）`}`;

export const same = (a: RoleBinding | undefined, b: RoleBinding) =>
  a !== undefined &&
  a.accountId === b.accountId &&
  a.cli === b.cli &&
  bindingOf(a) === bindingOf(b);

export const at = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ") + "Z";

const windowOf = ({ window, status, utilization, resetsAt, observedAt }: WindowSeen) =>
  [
    inline(window),
    utilization === undefined ? "使用率は不明" : `${Math.round(utilization * 100)}% 使用`,
    ...(status === "rejected" ? ["枠切れ"] : []),
    `${at(observedAt)} に観測`,
    ...(resetsAt === undefined ? [] : [`${at(resetsAt)} に戻る`]),
  ].join("・");

/** Whole, as a command's argument is: what is left out is what nobody looked at. */
const whole = (value: string) => (PLAIN.test(value) ? value : unhidden(JSON.stringify(value)));
const wholes = (values: ReadonlyArray<string>) =>
  values.length === 0 ? "なし" : values.map(whole).join("、");

const machineLines = (m: MachineSettings): ReadonlyArray<string> => {
  const { claude, toolchain } = m;
  const cli = (name: string, dir: string | null, login: string) =>
    `  ${name}  ${dir === null ? "場所は未指定" : whole(dir)}（ログイン ${whole(login)}）`;
  return [
    `この機械の設定（${m.driver}。使わない CLI の分も含む）`,
    cli("claude", claude.binary, claude.tokenFile),
    `    最大 ${claude.maxTurns} ターン、道具 ${wholes(claude.tools)}`,
    `    マウント ${wholes(claude.mounts.map(({ host, box }) => (host === box ? host : `${host} → ${box}`)))}`,
    cli("codex", m.codex.dir, m.codex.home),
    cli("agy", m.agy.dir, m.agy.home),
    ...(toolchain === null
      ? ["  検査の道具  既定のもの"]
      : [
          `  検査の道具  ${wholes(Object.entries(toolchain.commands).map(([name, path]) => `${name}=${path}`))}`,
          `    PATH ${wholes(toolchain.path)}`,
          `    マウント ${wholes(toolchain.mounts)}`,
        ]),
    `  lockfile  ${m.lockfile === null ? "なし" : whole(m.lockfile)}`,
    ...(m.dependencies === undefined
      ? []
      : [`  依存  Bun ${whole(m.dependencies.version)}（${whole(m.dependencies.bun)}）`]),
    `  枠の取り置き  ${Number((m.reserve * 100).toFixed(4))}%`,
    "",
  ];
};

/** In what the reviewers of a review are not told what those of the source run were. */
const UNLIKE: Readonly<Record<Unlike, string>> = {
  unknown:
    "元の審査役が何を受け取ったかの記録が無い審査役がいます。その審査役には、誰が何を変えたかが分からないことだけを伝えます。答えが大きく変わることがあります。",
  hidden: "秘密として伏せ字（…）にした所があり、審査役にもそう伝えます。",
  reports: "検査のレポートに、もう読めないものがあります。合否だけを渡します。",
  prior:
    "前の周の指摘は、参考として渡すだけです。元のように 1 件ずつ「直った・残っている」とは答えさせません。",
  changed:
    "元の審査役には、前に読んだ時から変わったファイルを伝えていました。ここでは、Run の始めから変わったファイルを伝えます。",
};
/** What the reviewers of a review are told; `told` says that they are, where any is. */
export const givenLines = (
  { unlike, isUntold, hasAnswers, priorLeft }: GivenNotes,
  told: string,
): ReadonlyArray<string> => [
  ...(isUntold === true ? [] : [told]),
  ...(hasAnswers === true
    ? [
        "元の審査の答えを読んでから審査する審査役がいます。元の流れでも、先に済んだ審査の答えを読んでいたためです。条件は元と同じですが、その答えに引かれることがあります。",
      ]
    : []),
  ...(priorLeft === undefined
    ? []
    : [
        `前の周の指摘のうち、長さの上限に入りきらなかったものが、審査役ごとに数えて合計 ${priorLeft} 件あります。元の審査役にも中身は渡っていません。審査役には件数だけを伝えます。`,
      ]),
  ...unlike.map((why) => `元の審査と違う条件：${UNLIKE[why]}`),
];

const REVIEW_FROM: Readonly<Record<ReplayEstimate["reviewFrom"], string>> = {
  recorded: "元の Run の記録のまま",
  no_verifier: "元の Run の記録から、確かめ役だけを外したもの",
  default: "記録が無いので既定",
};

const SCOPES = {
  full: "full    最初の Gate まで全部",
  review: "review  審査役だけ、記録された変更に対して",
};

export const estimateLines = (e: ReplayEstimate, isGo: boolean): ReadonlyArray<string> => {
  const { usage } = e.source;
  const dropped = e.roles.filter(({ fallbackDropped }) => fallbackDropped);
  const [earlier] = e.earlier;
  const which = {
    rerun: "元の配役と新しい配役の 2 本分",
    recorded: "新しい配役の 1 本分。元はログの結果だけを使う",
    reuse: "新しい配役の 1 本分。元の配役は前の結果を使う",
  }[e.baseline];
  const scope = e.scopes[0]?.scope ?? "full";
  const times = (ofOne: number | undefined) =>
    ofOne === undefined ? "不明" : `${count(ofOne * e.runs)} 回`;
  return [
    `${inline(e.caseId)}  （元の Run ${inline(e.sourceRunId)}：${e.source.status}、${
      usage === undefined ? "AI の回数・トークン・費用は不明" : usedOf(usage, "、", true)
    }）`,
    ...(e.source.gateReached === false
      ? ["元の Run は Gate に着いていません。下の実績は、止まるまでに使った分です。"]
      : []),
    ...(e.reviewLeftOut
      ? [
          `元の Run には審査の設定の記録がありますが、この case にはありません。このまま流すと、${scope === "review" ? "既定の設定で指摘を突き合わせます" : "指摘の突き合わせをしません"}。\`fcktory capture\` で写し直してください。`,
        ]
      : []),
    "",
    "役（元 → 新。回数とトークンは予測ではなく、元の Run が最初の Gate までに使った実績）",
    ...e.roles.map(({ role, from, to, untilGate }) =>
      [
        `  ${inline(role)}`,
        same(from, to) ? `${bindingOf(to)}（同じ）` : `${bindingOf(from)} → ${bindingOf(to)}`,
        untilGate === undefined ? "元 不明" : `元 ${usedOf(untilGate, "・", false)}`,
        ...(untilGate !== undefined && untilGate.switched > 0
          ? [`うち ${untilGate.switched} 回は予備の AI`]
          : []),
      ].join("  "),
    ),
    ...(e.roles.every(({ from, to }) => from?.vendor === to.vendor && from.model === to.model)
      ? []
      : [
          "  元の Run の費用は、元のモデルで使った額です。モデルを替えると大きく変わることがありますが、いくらになるかは分かりません。",
        ]),
    ...(dropped.length === 0
      ? []
      : [
          `  元の配役の fallback は外します：${dropped.map(({ role }) => inline(role)).join("、")}`,
        ]),
    "",
    `AI の起動（${which}）`,
    ...(earlier === undefined
      ? []
      : [
          `  元の配役には前の結果があります：Run ${inline(earlier.runId)}（${at(earlier.startedAt)}）${e.baseline === "reuse" ? "" : "。流し直さずに使うなら --baseline reuse"}。使えるのは、道具と依存の版と、この機械の設定が同じときだけです。`,
        ]),
    ...e.scopes.flatMap(({ scope, likeSource, most, verifiers }) => [
      `  ${SCOPES[scope]}：元と同じなら ${times(likeSource)}、上限 ${count(most * e.runs)} 回`,
      ...(verifiers === undefined
        ? []
        : [
            `          ほかに確かめ役（迷いのある指摘が残ったときだけ）：元と同じなら ${times(verifiers.likeSource)}、0〜${count(verifiers.most * e.runs)} 回`,
          ]),
    ]),
    ...(e.given === undefined
      ? []
      : givenLines(
          e.given,
          "審査役には、元の審査役が同じ変更を読んだときに受け取った物（実装役の提出・検査の結果など）を、記録からの引用として渡します。",
        ).map((line) => `  ${line}`)),
    ...(e.noReview === undefined ? [] : [`  review はできません：${unhidden(e.noReview)}`]),
    "  上限は、ループと再試行を使い切った場合。枠切れや再起動の後のやり直しは数えていません。",
    "",
    e.review === undefined
      ? "審査の設定  記録が無いので、指摘の突き合わせをしません"
      : `審査の設定（${REVIEW_FROM[e.reviewFrom]}）  ${reviewSettings(e.review)}`,
    "",
    `送り先  ${e.vendors.join("、")}`,
    "今の枠（この工場が最後に見た値）",
    ...e.quota.flatMap(({ vendor, accountId, windows }) =>
      windows.length === 0
        ? [`  ${vendor}（${inline(accountId)}）  不明（この工場では未観測）`]
        : windows.map((window) => `  ${vendor}（${inline(accountId)}）  ${windowOf(window)}`),
    ),
    "",
    ...(e.checks.length === 0
      ? []
      : [
          "検査のコマンド（case が持ち込むもの。最初の Gate までに、隔離した Box の中で動く。同じ木・同じ道具での合格が残っていれば、動かさずにそれを使う）",
          // Never cut: what is left out is what nobody looked at.
          ...e.checks.map(
            ({ nodeId, checkId, command }) =>
              `  ${inline(nodeId)}（${inline(checkId)}）  ${command
                .map((arg) => (PLAIN.test(arg) ? arg : unhidden(JSON.stringify(arg))))
                .join(" ")}`,
          ),
          "",
        ]),
    ...machineLines(e.machine),
    "GitHub への操作はしません。道具と依存の版が元と同じかは、始めるときに確かめます。",
    ...(isGo
      ? []
      : [
          `AI は起動していません。この見積もりのとおりに始めるには、同じ --case・--spec と機械のフラグ（--claude など）に --scope ${scope}${e.baseline === "rerun" ? "" : ` --baseline ${e.baseline}`} --yes --expect ${e.expect} を付けてください。`,
        ]),
  ];
};
