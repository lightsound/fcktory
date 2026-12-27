import type { Cast } from "../ir/types.ts";
import { ABOUT, beforeBrief, COMPANY, findingsBrief, oldBrief } from "../surface/findings.ts";
import { WHY } from "../surface/held.ts";
import { inline, named, sentence } from "../surface/name.ts";
import { STOPPED, stopLines } from "../surface/stops.ts";
import { at, bindingOf, givenLines, same, usedOf } from "./show.ts";
import type { GivenNotes } from "./given.ts";
import { type Side, type SideBySide, SIDES } from "./side-by-side.ts";
import { isOwnEnd, type RunSummary, type StandIn } from "./summary.ts";

/*
 * The runs of a comparison side by side (docs/design/m4-council-replay.md §4). It says what each
 * did, once; which to use is for a human, so no word here ranks them.
 */

export interface ReplayComparison extends Omit<GivenNotes, "unlike"> {
  readonly id: string;
  readonly caseId: string;
  /** "full", unless said. */
  readonly scope?: "full" | "review";
  /** The tree a review looked at. */
  readonly treeSha?: string;
  /** In what its reviewers were not told what the source run's were; undefined: they were told nothing. */
  readonly unlike?: GivenNotes["unlike"];
  /** What the sides of a review found in it; "unread": it could not be read, so nobody can tell. */
  readonly side?: SideBySide | "unread";
  /** Unix ms. */
  readonly startedAt: number;
  /** The run the case is of; undefined when its log is not in this factory. */
  readonly source: RunSummary | undefined;
  /** What the case says it ran on, for a source without a log. */
  readonly sourceEnv?: RunSummary["env"];
  /** The old cast's replay; undefined when none is asked for, or it has not started. */
  readonly old: RunSummary | undefined;
  /** Whether an old cast's replay is asked for. */
  readonly owed?: boolean;
  /** Whether it is one of an earlier comparison. */
  readonly reused?: boolean;
  readonly new: RunSummary | undefined;
  /** Which of the two began: one that did and has no summary has lost its record. */
  readonly begun?: { readonly old: boolean; readonly new: boolean };
  readonly casts: { readonly old: Cast; readonly new: Cast };
  readonly earlier: ReadonlyArray<{
    readonly id: string;
    readonly startedAt: number;
    readonly new: RunSummary;
    readonly cast: Cast;
    /** Its reviewers were told other things of the change, or it does not say what. */
    readonly isToldOther?: true;
  }>;
}

const isOver = (run: RunSummary | undefined): run is RunSummary =>
  run !== undefined && run.end._tag !== "unfinished";

/** Whether every run asked for ended: before that nothing is compared. */
export const isComplete = (c: ReplayComparison): boolean =>
  isOver(c.new) && (isOver(c.old) || (c.old === undefined && c.owed !== true));

/** Whether a run that began has no record here: what it did, and was charged, nobody can tell. */
export const isLost = (c: ReplayComparison, which: "old" | "new"): boolean =>
  c[which] === undefined && c.begun?.[which] === true;

/** Whether this machine, and not the old cast, ended its run: there is nothing to compare with. */
export const isBroken = (c: ReplayComparison): boolean => isOver(c.old) && !isOwnEnd(c.old.end);

const NO_ANSWER = "枠切れなどで答えなし";
const RESULTS = { pass: "合格", fail: "不合格", inconclusive: "判定できず" };
const STATUSES = { completed: "Gate の無いまま完了", failed: "失敗", cancelled: "取り消し" };

const endLine = ({ end }: RunSummary): string => {
  if (end._tag === "gate") {
    const { nodeId, tier, changed, missing } = end;
    return `着いた（${[
      inline(nodeId),
      ...(tier === undefined ? [] : [`リスク ${tier}`]),
      changed === undefined ? "変更ファイルは不明" : `変更 ${changed.length} ファイル`,
      ...(missing === undefined ? [] : [`${NO_ANSWER} ${missing} 件`]),
    ].join("、")}）`;
  }
  if (end._tag === "unfinished") return "途中";
  const why = [end.failure, end.why].filter((word) => word !== undefined).join("・");
  return `着かなかった：${end.nodeId === undefined ? "" : `${inline(end.nodeId)} で`}${STATUSES[end.status]}${why === "" ? "" : `（${why}）`}`;
};

/** Why what a run came to says nothing of its cast; undefined when it does. */
const notOfCast = ({ end }: RunSummary): string | undefined =>
  end._tag !== "stopped" || isOwnEnd(end)
    ? undefined
    : end.status === "cancelled"
      ? "取り消されたので、配役の結果ではありません"
      : "環境の失敗なので、配役の結果ではありません";

const listOr = (items: ReadonlyArray<string>, none: string) =>
  items.length === 0 ? none : items.join("、");

const minutes = (ms: number) => `${(ms / 60_000).toFixed(1)} 分`;

const standInLine = ({ vendor, model }: StandIn): string =>
  `予備の ${COMPANY[vendor]}（${inline(model)}）が担当`;

const wordsOf = (words: RunSummary["reviews"], none: string): string =>
  listOr(
    words.map(
      ({ nodeId, role, item, outcome, missing, standIn }) =>
        `${inline(nodeId)}（${inline(role)}${item === undefined ? "" : `、${named(item)}`}） ${missing === undefined ? (outcome === undefined ? "この変更への答えなし" : inline(outcome)) : `${NO_ANSWER}（${WHY[missing]}）`}${standIn === undefined ? "" : `（${standInLine(standIn)}）`}`,
    ),
    none,
  );

const MET = "審査の指摘の突き合わせ";
const VERIFIERS = "確かめ役（最後の答え）";
const ROWS: ReadonlyArray<readonly [title: string, of: (run: RunSummary) => string]> = [
  ["最初の Gate", endLine],
  [
    "検査",
    ({ checks }) =>
      listOr(
        checks.map(
          ({ checkId, results, reused = [] }) =>
            `${inline(checkId)} ${results.map((r, i) => `${RESULTS[r]}${reused.includes(i) ? "（検査は動かさず、同じ木への前の合格を使った）" : ""}`).join(" → ")}`,
        ),
        "なし",
      ),
  ],
  [
    "ループの周",
    ({ rounds }) =>
      listOr(
        rounds.map(({ loop, rounds: count }) => `${inline(loop)} ${count} 周`),
        "なし",
      ),
  ],
  [
    STOPPED,
    ({ stops }) =>
      listOr(
        stopLines(stops).map((line) => line.replace(/^- /, "")),
        "なし",
      ),
  ],
  [
    "審査（最後の答え）",
    ({ reviews, moreMissing }) =>
      `${wordsOf(reviews, "なし")}${moreMissing === undefined ? "" : `、ほか ${moreMissing} 件も${NO_ANSWER}`}`,
  ],
  [
    MET,
    ({ findings, told }) =>
      findings === undefined
        ? "突き合わせの記録が無い"
        : [
            findingsBrief(findings),
            ...(told === undefined ? [] : [oldBrief(told), beforeBrief(told)]),
          ]
            .filter((part) => part !== undefined)
            .join("。"),
  ],
  [VERIFIERS, ({ verifiers }) => wordsOf(verifiers, "起動なし")],
  ["AI の使用", ({ usage }) => usedOf(usage, "、", true)],
  [
    "時間",
    ({ elapsedMs, waitedMs }) =>
      `${minutes(elapsedMs)}${waitedMs > 0 ? `（うち枠の回復待ち ${minutes(waitedMs)}）` : ""}`,
  ],
];

const progressOf = (c: ReplayComparison, which: "old" | "new"): string => {
  const run = c[which];
  if (run === undefined)
    return isLost(c, which) ? "始めたのに、記録が見つからない" : "まだ始めていない";
  if (run.end._tag !== "unfinished")
    return isOwnEnd(run.end)
      ? "終わった"
      : `環境の失敗で終わった（${run.end._tag === "stopped" ? (run.end.failure ?? STATUSES[run.end.status]) : ""}）`;
  const parts = run.end.held?.parts ?? [];
  return run.end.held === undefined
    ? "途中"
    : `枠切れで中断（${listOr(
        parts.map(
          ({ nodeId, vendor, model, resumeAt }) =>
            `${inline(nodeId)}：${vendor}/${inline(model)}、回復予定 ${resumeAt === undefined ? "不明" : at(resumeAt)}`,
        ),
        "対象は不明",
      )}）`;
};

const castLines = ({ old, new: now }: ReplayComparison["casts"]): ReadonlyArray<string> =>
  Object.entries(now).map(([role, binding]) => {
    const before = old[role as `@${string}`];
    return `  ${inline(role)}  ${same(before, binding) ? `${bindingOf(binding)}（同じ）` : `${bindingOf(before)} → ${bindingOf(binding)}`}`;
  });

const envLines = (c: ReplayComparison): ReadonlyArray<string> => {
  const was = c.sourceEnv ?? c.source?.env;
  const is = c.new?.env;
  if (was === undefined || is === undefined) return [];
  const other = [
    ...(was.toolchainDigest === is.toolchainDigest ? [] : ["道具"]),
    ...(was.depsDigest === is.depsDigest ? [] : ["依存"]),
  ];
  return other.length === 0
    ? []
    : [
        `環境が違う：${other.join("と")}の版が元の Run と違います。元の記録との差は、配役だけの差ではありません。`,
      ];
};

const NAMES: Readonly<Record<Side, string>> = {
  source: "元の記録",
  old: "元の配役",
  new: "新しい配役",
};

const AGES = {
  preexisting: "（前からあった欠陥という見立て）",
  split: "（前からあった欠陥かは、見立てが割れている）",
} as const;

/** Whose a finding is, where that is not the AI of the cast alone. */
const whoseOf = ({
  standIn,
  foundBefore,
}: SideBySide["groups"][number]["findings"][number]): string => {
  const said = [
    ...(standIn === undefined ? [] : [standInLine(standIn)]),
    ...(foundBefore === undefined
      ? []
      : [
          `前に ${foundBefore.map((one) => COMPANY[one]).join("・")} が挙げた指摘の挙げ直しとみています`,
        ]),
  ];
  return said.length === 0 ? "" : `（${said.join("、")}）`;
};

const sideLines = (side: ReplayComparison["side"]): ReadonlyArray<string> => {
  if (side === undefined) return [];
  if (side === "unread")
    return ["", "指摘ごと", "  審査した木を読めないので、指摘を突き合わせていません。"];
  const { groups, more, unstructured, unanswered } = side;
  const none = "指摘が無かったという意味ではありません。";
  return [
    "",
    "指摘ごと（同じ場所・同じ観点のものを 1 つにまとめたもの。正しいかは確かめていません）",
    ...groups.flatMap(({ by, isContested, origin, path, lines, category, findings }) => {
      const place =
        lines === null ? "" : `:${lines.from}${lines.to === lines.from ? "" : `-${lines.to}`}`;
      const head = `  ${named(path)}${place}（${ABOUT[category]}）  ${by.map((one) => NAMES[one]).join("・")}${origin === undefined ? "" : AGES[origin]}${isContested === true ? "（別の審査は、ここを問題なしとした）" : ""}`;
      return [
        head,
        // Each in its own words: one that made little of it did not see what another did.
        ...findings.map(
          (one) =>
            `    ${NAMES[one.side]}  ${inline(one.nodeId)}${whoseOf(one)}：${one.severity} ${sentence(one.claim, 200)}`,
        ),
      ];
    }),
    ...(groups.length === 0 ? ["  読めた審査からは出ていません。"] : []),
    ...(more === undefined ? [] : [`  ほか ${more} 件`]),
    ...SIDES.flatMap((one) =>
      unstructured[one] === undefined
        ? []
        : [
            `  ${NAMES[one]}の審査 ${unstructured[one]} 件は、答えの形が違うので突き合わせていません。${none}`,
          ],
    ),
    ...SIDES.flatMap((one) =>
      unanswered[one] === undefined
        ? []
        : [`  ${NAMES[one]}の審査 ${unanswered[one]} 件は、この変更への答えがありません。${none}`],
    ),
  ];
};

/**
 * That another AI than the cast's worked in a run up to its Gate; of a review of one tree, that
 * one spoke of it, or found first what is said there.
 */
const standInLines = (
  { side, scope }: ReplayComparison,
  runs: ReadonlyArray<readonly [name: string, run: RunSummary]>,
): ReadonlyArray<string> => {
  const isOther = (name: string) => `${name}との差は、配役だけの差ではありません。`;
  if (scope !== "review")
    return runs.flatMap(([name, { standIns = [] }]) => {
      const who = standIns.map(
        ({ role, vendor, model }) => `${inline(role)} は ${COMPANY[vendor]}（${inline(model)}）`,
      );
      return who.length === 0
        ? []
        : [`${name}では、予備の AI が動きました：${who.join("、")}。${isOther(name)}`];
    });
  const found =
    side === undefined || side === "unread" ? [] : side.groups.flatMap(({ findings }) => findings);
  return runs.flatMap(([name, { reviews, verifiers }]) =>
    [...reviews, ...verifiers].some(({ standIn }) => standIn !== undefined) ||
    found.some((one) => NAMES[one.side] === name && one.foundBefore !== undefined)
      ? [`${name}には、予備の AI が担当した審査があります。${isOther(name)}`]
      : [],
  );
};

/** The rows a review has: of what it ran, and of the source only what it said of that tree. */
const OF_REVIEW: Readonly<Record<string, "all" | "runs">> = {
  "審査（最後の答え）": "all",
  [MET]: "all",
  "AI の使用": "runs",
  時間: "runs",
};

/** What the reviewers of both casts were told; `undefined`: of a comparison from before they were told anything. */
const toldLines = ({ unlike, ...notes }: ReplayComparison): ReadonlyArray<string> => {
  const notCast = "そのため、元の記録との差は、配役だけの差ではありません。";
  if (unlike === undefined)
    return [
      `審査役には、元の Run で渡していた、実装役の提出・前の周の指摘・検査の結果・人のコメントを渡していません。${notCast}`,
    ];
  return [
    ...givenLines(
      { ...notes, unlike },
      "審査役には、元の審査役が同じ変更を読んだときに受け取った物を、記録からの引用として渡しました。",
    ),
    ...(unlike.length === 0 ? [] : [notCast]),
  ];
};

export const compareLines = (c: ReplayComparison): ReadonlyArray<string> => {
  const head = `${inline(c.caseId)}  比較 ${inline(c.id)}（${at(c.startedAt)} に開始）`;
  if (!isComplete(c)) {
    return [
      `${head}：途中`,
      ...(c.owed === true || c.old !== undefined ? [`  元の配役  ${progressOf(c, "old")}`] : []),
      `  新しい配役  ${progressOf(c, "new")}`,
      "揃うまで、結果は比べません。",
      isLost(c, "old") || isLost(c, "new")
        ? "記録の無い Run をもう一度流すと、AI が二重に動きます。この比較は続けられないので、新しく始めてください。"
        : isBroken(c)
          ? "元の配役の結果が無いので、新しい配役は流しません。原因を直してから新しい比較を始めるか、--baseline recorded で元の記録とだけ比べてください。"
          : `続けるには、同じ --case と --spec に --scope ${c.scope ?? "full"} --yes --resume ${inline(c.id)} を付けてください。`,
    ];
  }
  const runs = [
    ...(c.source === undefined ? [] : [[NAMES.source, c.source] as const]),
    ...(c.old === undefined ? [] : [[NAMES.old, c.old] as const]),
    [NAMES.new, c.new!] as const,
  ];
  const answer = c.source?.answer;
  const isReview = c.scope === "review";
  const rows = isReview
    ? ROWS.filter(([title]) => OF_REVIEW[title] !== undefined)
    : ROWS.filter(
        ([title]) =>
          (title !== VERIFIERS || runs.some(([, run]) => run.verifiers.length > 0)) &&
          (title !== STOPPED || runs.some(([, run]) => run.stops.length > 0)),
      );
  const endOf = (run: RunSummary) => (run.end._tag === "gate" ? "最後まで流れた" : endLine(run));
  return [
    head,
    ...runs.map(
      ([name, run]) =>
        `  ${name}  Run ${inline(run.runId)}（${at(run.startedAt)}${run === c.old && c.reused === true ? "、前の比較の結果の使い回し" : ""}）`,
    ),
    ...(c.source === undefined ? ["  元の Run の記録はこの工場に無いので、並べていません。"] : []),
    ...(c.old === undefined ? ["  元の配役は流し直していません。"] : []),
    "",
    "配役（元 → 新）",
    ...castLines(c.casts),
    ...(isReview
      ? [
          "",
          "終わり方",
          ...runs
            .filter(([, run]) => run !== c.source)
            .map(([name, run]) => `  ${name}  ${endOf(run)}`),
        ]
      : []),
    ...rows.flatMap(([title, of]) => [
      "",
      title,
      ...runs
        .filter(
          ([, run]) =>
            !isReview ||
            run !== c.source ||
            // Of what nobody there read there is nothing to say.
            (OF_REVIEW[title] === "all" && run.reviews.length > 0),
        )
        .map(
          ([name, run]) =>
            `  ${name}  ${isReview && run === c.source && title === MET && run.findings === undefined ? "この変更だけの突き合わせの記録は無い（「指摘ごと」に並べてあります）" : of(run)}`,
        ),
    ]),
    ...sideLines(c.side),
    "",
    ...(answer === undefined
      ? []
      : [
          `元の人の答え  ${inline(answer.port)}${answer.comment === undefined ? "" : `：${named(answer.comment)}`}`,
        ]),
    ...(isReview
      ? [
          `審査役だけを、同じ変更（木 ${(c.treeSha ?? "不明").slice(0, 12)}）に対して流した結果です。実装・検査・確かめ役は流していません。`,
          ...toldLines(c),
        ]
      : ["最初の Gate までの比較です。比較はここで終わりで、Gate より後は流していません。"]),
    ...(runs.some(([, run]) => run.told !== undefined)
      ? [
          "指摘の中身は --json で読めます。突き合わせは場所と観点だけで、正しいかは確かめていません。",
        ]
      : []),
    ...(notOfCast(c.new!) === undefined ? [] : [`新しい配役の終わり方は、${notOfCast(c.new!)}。`]),
    ...(runs.some(([, run]) => run.moreMissing !== undefined)
      ? [
          "答えなしの審査が多く、記録に名前の無いものがあります。上の答えに前の周のものが混ざりうるので、注意してください。",
        ]
      : []),
    ...standInLines(c, runs),
    ...envLines(c),
    "1 回ずつの結果です。AI の答えは毎回揺れるので、差は偶然かもしれません。",
    ...(c.earlier.length === 0
      ? []
      : [
          "",
          "この case の前の比較（新しい配役）",
          ...c.earlier.map(
            ({ id, startedAt, new: run, cast, isToldOther }) =>
              `  ${at(startedAt)}  ${inline(id)}  ${listOr(
                Object.entries(cast).map(([role, b]) => `${inline(role)} ${bindingOf(b)}`),
                "配役は不明",
              )}  ${isReview ? endOf(run) : endLine(run)}、${usedOf(run.usage, "・", false)}${notOfCast(run) === undefined ? "" : `（${notOfCast(run)}）`}${isToldOther === true ? "（審査役に渡した物が違う）" : ""}`,
          ),
        ]),
  ];
};
