import { PREEXISTING } from "../ir/expand-review.ts";
import type { DurableEvent, HeldPart, RunHeld, Seg } from "../schema/types.ts";
import { inShadow } from "../engine/attest.ts";
import type { DependencyNews } from "../tools/deps/plan.ts";
import { dependencyLines } from "./dependencies.ts";
import { findingsBrief } from "./findings.ts";
import { HIDDEN, inline, named, PLAIN, sentence, unhidden } from "./name.ts";
import {
  BY_OTHER,
  byOtherLine,
  HOW_COUNTED,
  leftLine,
  STOPPED,
  stopLines,
  UNRESOLVED,
} from "./stops.ts";

/*
 * What a person is told of the AIs a quota stopped (docs/design/m4-quota-switch.md §5):
 * the reviews a Gate does without, and the parts a run waits for.
 */

type Parts = Pick<RunHeld, "parts" | "more">;

const placed = (seg: Seg): string =>
  seg.kind === "loop"
    ? `loop:${named(seg.node)}#${seg.iteration}`
    : seg.kind === "map"
      ? `map:${named(seg.node)}/${named(seg.key)}`
      : `par:${named(seg.node)}/${named(seg.branch)}`;

const who = ({ nodeId, scope }: HeldPart): string =>
  `${named(nodeId)}${scope.length === 0 ? "" : `（${scope.map(placed).join(" ")}）`}`;

export const WHY = {
  quota_exhausted: "利用枠切れ",
  rate_limited: "回数制限",
  reserve: "残しておく利用枠への到達",
} as const;

const two = (n: number): string => String(n).padStart(2, "0");

const timeOf = (resumeAt: number | undefined): Date => new Date(resumeAt ?? Number.NaN);
const isKnown = (at: Date): boolean => !Number.isNaN(at.getTime());

/** The local time and its offset, or that nobody knows. */
const back = (resumeAt: number | undefined): string => {
  const at = timeOf(resumeAt);
  if (!isKnown(at)) return "回復時刻は不明";
  const offset = -at.getTimezoneOffset();
  const zone = `${offset < 0 ? "-" : "+"}${two(Math.floor(Math.abs(offset) / 60))}:${two(Math.abs(offset) % 60)}`;
  return `回復予定 ${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())} ${zone}`;
};

const what = ({ vendor, model, why, resumeAt }: HeldPart): string =>
  `${named(vendor)}/${named(model)} の${WHY[why]}（${back(resumeAt)}）`;

/** How many reviews are missing, those that are not listed too. */
export const missingCount = ({ parts, more }: Parts): number => parts.length + (more ?? 0);

/** The reviews a Gate does without, and that none of them approved. */
export const missingLines = (missing: Parts): ReadonlyArray<string> => [
  `次の ${missingCount(missing)} 件は利用枠のため結果がありません。合格には数えていません。`,
  ...missing.parts.map((part) => `- ${who(part)}: ${what(part)}`),
  ...(missing.more === undefined ? [] : [`- ほか ${missing.more} 件`]),
];

/** A path as a shell takes it back; one with hidden characters is only named. */
const shellPath = (path: string): string =>
  PLAIN.test(path)
    ? path
    : HIDDEN.test(path)
      ? "<state-dir>"
      : `'${path.replaceAll("'", "'\\''")}'`;

/**
 * What a run waits for, and how one that stopped goes on; `stateDir`: where its state is,
 * unless that is the default.
 */
export const heldLines = (
  runId: string,
  held: RunHeld,
  stateDir?: string,
): ReadonlyArray<string> => {
  const head = `${held.mode === "waiting" ? "待機" : "中断"}: run=${named(runId)}`;
  return [
    ...held.parts.map((part) => `${head} ${who(part)} は ${what(part)}`),
    ...(held.more === undefined ? [] : [`${head} ほか ${held.more} 件`]),
    ...(held.mode === "waiting"
      ? []
      : [
          `      続けるには: fcktory run --resume=${PLAIN.test(runId) ? runId : "<run-id>"}${stateDir === undefined ? "" : ` --state-dir ${shellPath(stateDir)}`}`,
          "      （--run-id 以外の、始めたときと同じ指定も付けてください。止まった審査は合格に数えていません）",
          ...(held.parts.every(({ resumeAt }) => isKnown(timeOf(resumeAt)))
            ? []
            : [
                "      （戻る時刻は各社の画面で確かめてください。まだなら、もう一度中断するだけです）",
              ]),
        ]),
  ];
};

type Line = Readonly<Record<string, unknown>>;
type Started = Extract<DurableEvent, { readonly type: "node.started" }>["data"];
type Used = NonNullable<Started["binding"]>;

const minutes = (ms: number): number => ms / 60_000;

const missed = (part: HeldPart): string =>
  inShadow(part.scope)
    ? `見送り: ${who(part)} は ${what(part)}のため見送りました（見るだけの枝なので、結果には影響しません）。`
    : `欠け: ${who(part)} は ${what(part)}のため欠けました。残りの審査で進みます。この審査は合格に数えていません。`;

/** One told of only as the run ends: nothing goes on, with it or without. */
const missedAtEnd = (part: HeldPart): string =>
  `欠け: ${who(part)} は ${what(part)}のため、結果が無いまま Run が終わりました。この審査は合格に数えていません。`;

type Reviewing = NonNullable<
  Extract<DurableEvent, { readonly type: "run.created" }>["data"]["review"]
>;

/** The settings, each by the name the spec has it by. */
export const reviewSettings = (review: Reviewing): string => {
  const { reviewers, verify, stopWhenUnchanged, preexisting = PREEXISTING } = review;
  const who = reviewers.map(
    ({ role, focus }) =>
      `${named(role)}${focus === undefined ? "" : `（観点 ${sentence(focus, 80)}）`}`,
  );
  const checks =
    verify === false
      ? ["なし"]
      : verify.roles.map(
          ({ role, escalateTo }) =>
            `${named(role)}${escalateTo === undefined ? "" : `（強い方 ${named(escalateTo)}）`}`,
        );
  return `審査役=${who.join(", ")} 確かめ=${checks.join(", ")} stopWhenUnchanged=${stopWhenUnchanged} preexisting=${preexisting}`;
};

const reviewText = (review: Reviewing | null): string =>
  review === null
    ? "設定: この Run の記録に review が無いため、渡された審査の設定は使いません。"
    : `設定: 記録された審査の設定で続けます（渡された設定は使いません）: ${reviewSettings(review)}`;

/** The lines that are of quotas and reviews, in words; none for a wait that is over, undefined for others. */
const quotaText = (line: Line, stateDir: string | undefined): string | undefined => {
  if (line.event === "fallback.same_account") {
    const { role, candidate, sameAs, vendor, model } = line as Record<string, string>;
    return `注意: ${named(role!)} の ${candidate} 番目の候補 ${named(vendor!)}/${named(model!)} は、${sameAs} 番目と同じアカウントです。利用枠も同じなので、枠が切れたときの引き継ぎ先にはなりません。`;
  }
  if (line.event === "quota.recorded") {
    const quota = line.quota as {
      readonly switchAfterMs: number;
      readonly waitUpToMs: number;
      readonly onMissing: string;
    } | null;
    return quota === null
      ? "設定: この Run の記録に quota が無いため、渡された quota は使いません。"
      : `設定: 記録された設定で続けます（渡された quota は使いません）: switchAfterMinutes=${minutes(quota.switchAfterMs)} waitUpToMinutes=${minutes(quota.waitUpToMs)} onMissing=${quota.onMissing}`;
  }
  if (line.event === "review.recorded") return reviewText(line.review as Reviewing | null);
  if (line.event === "run.held") {
    if (line.settled === true) return "";
    const held = line as unknown as RunHeld;
    return heldLines(String(line.runId), held, stateDir).join("\n");
  }
  if (line.event === "node.started") {
    const { vendor, model, switched } = line.binding as Used & Required<Pick<Used, "switched">>;
    const { from, why, resumeAt } = switched;
    const at = who(line as unknown as HeldPart);
    return `切り替え: ${at} を ${named(from.vendor)}/${named(from.model)} から ${named(vendor)}/${named(model)} に替えて始めました（理由: ${WHY[why]}、${back(resumeAt)}）`;
  }
  if (line.event === "node.failed")
    return missed({ ...(line as unknown as HeldPart), ...(line.quota as object) });
  if (line.event === "join.resolved" || line.event === "quota.missing")
    return [
      ...(line.missing as Parts).parts.map(line.status === undefined ? missed : missedAtEnd),
      ...(line.count === undefined
        ? []
        : [
            `欠け: 結果の無い審査は全部で ${line.count as number} 件です。Gate に名前が載るのは初めの 100 件までです。どれも合格に数えていません。`,
          ]),
    ].join("\n");
  return undefined;
};

/** What `fcktory run` tells of the repository's rules (docs/design/repo-rules.md §6), in words. */
const rulesLines = (line: Line): string | undefined => {
  if (line.event === "rules.recorded")
    return "決まり: 始めたときに記録した決まりで続けます（渡された rules は使いません）。";
  if (line.event !== "rules.read") return undefined;
  const { files, executors, notes } = line as unknown as {
    readonly files: ReadonlyArray<{ readonly path: string; readonly bytes: number }>;
    readonly executors: number;
    readonly notes: ReadonlyArray<{
      readonly note: "secret" | "import";
      readonly path: string;
      readonly names?: ReadonlyArray<string>;
    }>;
  };
  return [
    files.length === 0
      ? "決まり: AI に渡すリポジトリの決まりはありません。"
      : `決まり: ${files.map(({ path, bytes }) => `${inline(path)}（${bytes} バイト）`).join("、")} を、AI の指示 ${executors} 種類すべてに足しました。`,
    ...notes.map(({ note, path, names = [] }) =>
      note === "secret"
        ? `注意: ${inline(path)} に、秘密の鍵のような文字列があります。AI の会社に送られ、記録にも残ります。`
        : `注意: ${inline(path)} が取り込む ${names.map(inline).join("、")} の中身は渡していません。要るなら rules.files に書いてください。`,
    ),
  ].join("\n");
};

const seconds = (ms: unknown): string => (Number(ms) / 1000).toFixed(1);

/** What became of the lease by which one process drives a run. */
const leaseText = (line: Line): string | undefined => {
  if (line.event === "lease.late") {
    const { lateMs, wakeMs, writeMs, load, lost } = line;
    const parts = [
      ...(wakeMs === undefined ? [] : [`動けなかった時間 ${seconds(wakeMs)} 秒`]),
      ...(writeMs === undefined ? [] : [`書き込み ${seconds(writeMs)} 秒`]),
      ...(load === undefined ? [] : [`この機械の負荷 ${Number(load).toFixed(1)}`]),
    ];
    return `${lost === true ? "担当権の期限切れ" : "担当権の更新の遅れ"}: 予定より ${seconds(lateMs)} 秒遅れました${parts.length === 0 ? "" : `（${parts.join("、")}）`}。`;
  }
  if (line.event === "lease.retry")
    return `再開: 担当権の期限が切れて止まりました。ほかに取った人がいないので、${Math.round(Number(line.waitMs) / 1000)} 秒待って、自動で続きから始めます（${String(line.attempt)}/${String(line.of)} 回目）。`;
  return undefined;
};

/** The fields of a line that hold a name. */
const NAMES = new Set(["runId", "gateId", "nodeId"]);

/** A value as ever, but with nothing in it that moves a cursor or hides. */
const shown = (key: string, value: unknown): string => {
  if (typeof value !== "string") return unhidden(JSON.stringify(value) ?? "undefined");
  if (NAMES.has(key)) return inline(value);
  return HIDDEN.test(value) ? unhidden(JSON.stringify(value)) : value;
};

/**
 * A line of `fcktory run` as text: what a quota did is put in words, the rest is printed as it
 * is. "" for a line with nothing to say.
 */
export const sayText = (line: Line, stateDir?: string): string =>
  quotaText(line, stateDir) ??
  rulesLines(line) ??
  leaseText(line) ??
  (line.event === "run.dependencies"
    ? dependencyLines(line.news as DependencyNews).join("\n")
    : undefined) ??
  `${String(line.event)}: ${Object.entries(line)
    .filter(([key]) => key !== "event")
    .map(([key, value]) =>
      key === "missing"
        ? `欠けた審査=[${missingLines(value as Parts)
            .map((text) => text.replace(/^- /, ""))
            .join(" / ")}]`
        : key === "findings"
          ? `審査の指摘=[${findingsBrief(value as Parameters<typeof findingsBrief>[0])}]`
          : key === "stops"
            ? `${STOPPED}=[${stopLines(value as Parameters<typeof stopLines>[0])
                .map((text) => text.replace(/^- /, ""))
                .join(" / ")}]`
            : key === "unresolved"
              ? `${UNRESOLVED}=[${leftLine(value as Parameters<typeof leftLine>[0])}]${HOW_COUNTED}`
              : key === "resolvedByOther"
                ? `${BY_OTHER}=[${byOtherLine(value as Parameters<typeof byOtherLine>[0])}]`
                : `${key}=${shown(key, value)}`,
    )
    .join(" ")}`;
