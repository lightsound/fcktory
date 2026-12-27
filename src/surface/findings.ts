import { planOf } from "../engine/plan.ts";
import { closedByOthers, companyOf, execOf, unresolvedAt } from "../engine/prior.ts";
import { councilsAround, councilsNow, reviewsOf, wordsOf } from "../engine/reviews.ts";
import type { Review } from "../engine/reconcile.ts";
import { type Doubt, doubtsOf, type Unanswered } from "../engine/verify.ts";
import { foldEngine, initialEngineState } from "../engine/trail.ts";
import { acrossRounds } from "../engine/tree.ts";
import { PREEXISTING } from "../ir/expand-review.ts";
import { SEVERITIES, type ReviewV1 } from "../ir/findings.ts";
import type { Cast, GraphIR, Vendor } from "../ir/types.ts";
import { nodeKey } from "../reducer/reduce-run.ts";
import type { DurableEvent, FailureKind, GateContext, Seg } from "../schema/types.ts";
import { inline, named, PLAIN, sentence, WEIGHT } from "./name.ts";

/*
 * What a person at a Gate is told of the reviews' findings (docs/design/m4-council-replay.md §3).
 * It is said that reviews met or did not, and never how many stand on each side: that would be
 * read as a vote.
 */

type Found = NonNullable<GateContext["findings"]>;
type Finding = ReviewV1["findings"][number];
type Kind = "contested" | "solo" | "agreed";

interface Place {
  readonly nodeId: string;
  readonly scope: ReadonlyArray<Seg>;
}
interface Voice extends Place {
  readonly vendor: Vendor;
}
interface Answered extends Voice {
  readonly port: string;
  /** Whether that answer lets the work pass. */
  readonly advances: boolean;
}
type Cleared = Pick<ReviewV1["cleared"][number], "lines" | "reason">;

interface ToldGroup {
  /** Of its first finding. */
  readonly id: string;
  readonly kind: Kind;
  /** The record had no room for the group: who else found it, and its marks, are unknown. */
  readonly partial?: true;
  readonly marks: ReadonlyArray<string>;
  readonly members: ReadonlyArray<{ readonly by: Answered; readonly finding: Finding }>;
  /** The reviews of the same tree and item that did not find it, and what each cleared in that file under that category. */
  readonly others: ReadonlyArray<{
    readonly by: Answered;
    readonly cleared: ReadonlyArray<Cleared>;
    /** What else it found in that file: nobody compared whether it is the same. */
    readonly found?: ReadonlyArray<Pick<Finding, "lines" | "category">>;
  }>;
  /** What came of looking at it again, where it was to be. */
  readonly checks?: Pick<Doubt, "answers" | "unanswered" | "strongUnanswered">;
}

/** What became of the findings of the rounds before, where that is not plain from this one's. */
interface ToldBefore {
  /** As the engine has it, but for `kept`: not listed again, as grave and in the same words. `unchanged`: said to be mended, in files that had not changed. */
  readonly open: ReadonlyArray<{
    readonly state: "silent" | "kept" | "lost" | "unasked" | "unchanged";
    /** Who found it. */
    readonly by: Voice;
    readonly id: string;
    readonly finding: Finding;
  }>;
  /** Said to be mended by another company (`by`) than the one that found it. */
  readonly closed: ReadonlyArray<{
    readonly found: Voice;
    readonly by: Voice;
    readonly id: string;
    readonly finding: Finding;
  }>;
  /** The answers to what nobody was asked, which count for nothing. */
  readonly strange: ReadonlyArray<{ readonly by: Voice; readonly ids: ReadonlyArray<string> }>;
}

/** The findings of a Gate in the words of the reviews. */
export interface ToldFindings {
  readonly groups: ReadonlyArray<ToldGroup>;
  /** `why`: how its last try failed, and `detail`, how its CLI ended; absent, it never began. */
  readonly unread: ReadonlyArray<Voice & { readonly why?: FailureKind; readonly detail?: string }>;
  readonly unstructured: ReadonlyArray<Answered>;
  /** What the settings make of a flaw from before the change. */
  readonly preexisting: "reject" | "note";
  /** The reviews that sent the work back and named nothing but such flaws. */
  readonly sentBackForOld: ReadonlyArray<Answered>;
  /** Those that no other review of their council could be compared with. */
  readonly alone: ReadonlyArray<Voice>;
  /** Absent, where there is nothing to say of it. */
  readonly before?: ToldBefore;
}

const KINDS = ["contested", "solo", "agreed"] as const;

/** Out of the log as it was when the Gate opened, whatever came after; undefined, if it has none. */
export const toldAt = (
  whole: ReadonlyArray<DurableEvent>,
  gateId: string,
): ToldFindings | undefined => {
  const end = whole.findIndex((e) => e.type === "gate.opened" && e.data.gateId === gateId);
  const [first, opened] = [whole[0], whole[end]];
  if (first?.type !== "run.created" || opened?.type !== "gate.opened") return undefined;
  const { findings } = opened.data;
  const ir = first.data.graph as GraphIR;
  const plan = planOf(ir, first.data.policyDigest, first.data.env);
  if (findings === undefined || plan === undefined) return undefined;
  const log = whole.slice(0, end);
  const ports = new Map<string, string>();
  const failed = new Map<string, Pick<ToldFindings["unread"][number], "why" | "detail">>();
  let state = initialEngineState(first.runId);
  for (const e of log) {
    if (e.type === "exec.sealing") ports.set(e.execId!, e.data.port);
    if (e.type === "node.failed") {
      const { failure: why, detail } = e.data;
      failed.set(nodeKey(e.scope, e.nodeId!), { why, ...(detail === undefined ? {} : { detail }) });
    }
    state = foldEngine(state, e);
  }

  const heard = new Map<
    string,
    { readonly by: Answered; readonly review: ReviewV1; readonly peers: ReadonlyArray<string> }
  >();
  const unread: Array<ToldFindings["unread"][number]> = [];
  const unstructured: Array<Answered> = [];
  const alone: Array<Voice> = [];
  const open: Array<ToldBefore["open"][number]> = [];
  const strange: Array<ToldBefore["strange"][number]> = [];
  const wordOf = wordsOf(log);
  const voice = ({ nodeId, scope, vendor }: Review): Voice => ({ nodeId, scope, vendor });
  const around = councilsAround(plan, state, opened.scope);
  const councils = councilsNow(ir, state.run, log, around);
  const cast = first.data.cast as Cast;
  for (const council of reviewsOf(plan, cast, state, log, councils))
    for (const { reviews } of council.peers) {
      const peers = reviews.flatMap(({ submission }) =>
        submission?.review === undefined ? [] : [submission.execId],
      );
      for (const one of reviews) {
        const { submission } = one;
        if (submission === undefined) {
          unread.push({ ...voice(one), ...failed.get(nodeKey(one.scope, one.nodeId)) });
          continue;
        }
        const { execId, advances, review } = submission;
        const by = { ...voice(one), port: ports.get(execId)!, advances };
        if (review === undefined) unstructured.push(by);
        else heard.set(execId, { by, review, peers });
        if (review !== undefined && peers.length === 1) alone.push(voice(one));
      }
    }

  const byOf = (nodeId: string, scope: Place["scope"], execId: string): Voice => ({
    nodeId,
    scope,
    vendor: companyOf(plan, cast, state, nodeId, execId),
  });
  for (const { nodeId, scope, execId, open: left, strange: ids, unchanged } of unresolvedAt(
    plan,
    state,
  )) {
    const by = byOf(nodeId, scope, execId);
    const finder = (id: string) => byOf(nodeId, scope, execOf(id));
    for (const { id, state: how, isListed } of left)
      if (how !== "new" && !(how === "kept" && isListed))
        open.push({ state: how, by: finder(id), id, finding: wordOf(id)!.finding });
    for (const id of unchanged)
      open.push({ state: "unchanged", by: finder(id), id, finding: wordOf(id)!.finding });
    if (ids.length > 0) strange.push({ by, ids });
    const isKnown = (one: Place) =>
      acrossRounds(one.scope, one.nodeId) === acrossRounds(scope, nodeId);
    if (findings.unread?.some(isKnown) === true && !unread.some(isKnown)) unread.push(by);
  }

  const closed = closedByOthers(plan, cast, state).map(({ nodeId, scope, id, found, by }) => ({
    found: { nodeId, scope, vendor: found },
    by: { nodeId, scope, vendor: by },
    id,
    finding: wordOf(id)!.finding,
  }));

  const listed = new Map((findings.groups ?? []).map((group) => [group.members[0]!, group]));
  const doubts = new Map(
    doubtsOf(plan, cast, state, log, findings, around).map((doubt) => [doubt.asked.id, doubt]),
  );
  const groups = KINDS.flatMap((kind) =>
    findings[kind].flatMap((id): ReadonlyArray<ToldGroup> => {
      const group = listed.get(id);
      const { members: ids = [id], marks = [] } = group ?? {};
      const members = ids.flatMap((one) => {
        const cut = one.lastIndexOf("#");
        const said = heard.get(one.slice(0, cut));
        const finding = said?.review.findings[Number(one.slice(cut + 1))];
        return said === undefined || finding === undefined
          ? []
          : [{ execId: one.slice(0, cut), by: said.by, finding }];
      });
      const [head] = members;
      if (head === undefined) return [];
      const { path, category, severity } = head.finding;
      const doubt = doubts.get(id);
      const isUnlisted =
        group === undefined &&
        (kind === "contested" || (kind === "solo" && SEVERITIES.indexOf(severity) < 2));
      const checks = isUnlisted ? { answers: [], unanswered: "no_verifier" as const } : doubt;
      const others = (group === undefined ? [] : heard.get(head.execId)!.peers).flatMap(
        (peer): ToldGroup["others"] => {
          const { by, review } = heard.get(peer)!;
          const isMember = members.some(({ execId }) => execId === peer);
          // One that found it speaks here only where it also cleared what is contested.
          if (isMember && kind !== "contested") return [];
          const cleared = review.cleared.flatMap((c) =>
            c.path === path && c.category === category
              ? [{ lines: c.lines, reason: c.reason }]
              : [],
          );
          if (isMember) return cleared.length === 0 ? [] : [{ by, cleared }];
          const found = review.findings.flatMap((f) =>
            f.path === path ? [{ lines: f.lines, category: f.category }] : [],
          );
          return [{ by, cleared, ...(found.length === 0 ? {} : { found }) }];
        },
      );
      return [
        {
          id,
          kind,
          marks,
          ...(group === undefined ? { partial: true as const } : {}),
          members: members.map(({ by, finding }) => ({ by, finding })),
          others,
          ...(checks === undefined ? {} : { checks }),
        },
      ];
    }),
  );
  const { preexisting = PREEXISTING } = first.data.review ?? {};
  return {
    groups: groups.map(marked(preexisting)),
    unread,
    unstructured,
    alone,
    preexisting,
    // By all that each said: the record may have no room for the rest of it.
    sentBackForOld: [...heard.values()].flatMap(({ by, review }) =>
      !by.advances && review.findings.length > 0 && review.findings.every(isPreexisting)
        ? [by]
        : [],
    ),
    ...(open.length + strange.length + closed.length === 0
      ? {}
      : { before: { open, closed, strange } }),
  };
};

const isPreexisting = ({ origin }: Finding): boolean => origin === "preexisting";
const isOld = ({ finding }: ToldGroup["members"][number]) => isPreexisting(finding);
const isHeavy = ({ finding }: ToldGroup["members"][number]) =>
  SEVERITIES.indexOf(finding.severity) < 2;

/**
 * A group with the marks that come of what its reviews think was there before the change: the
 * log's own know nothing of the settings. An answer is told of, never taken for another.
 */
const marked =
  (preexisting: ToldFindings["preexisting"]) =>
  (group: ToldGroup): ToldGroup => {
    const { kind, members, marks, partial } = group;
    const passed = members.filter(({ by }) => by.advances);
    const mayPass = (one: ToldGroup["members"][number]) => preexisting === "note" && isOld(one);
    const isSlip = passed.some((one) => one.finding.severity === "blocker" && !mayPass(one));
    const heavy = passed.filter(isHeavy);
    const old = members.filter(isOld);
    const isSaidAgain = kind === "solo" && new Set(members.map(({ by }) => by.vendor)).size > 1;
    return {
      ...group,
      marks: [
        ...marks.filter((mark) => mark !== "verdict_mismatch" || isSlip),
        ...(isSaidAgain ? ["said_again"] : []),
        ...(old.length > 0 && old.length < members.length ? ["origin_split"] : []),
        ...(old.length > 0 && partial === true ? ["origin_unsure"] : []),
        ...(!isSlip && heavy.some(({ finding }) => finding.origin === "change")
          ? ["change_passed"]
          : []),
        ...(!isSlip && heavy.some((one) => isOld(one) && !mayPass(one)) ? ["old_passed"] : []),
      ],
    };
  };

export const COMPANY: Readonly<Record<Vendor, string>> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  cognition: "Cognition",
};
/** The step, and the item of a map it looked at. */
const step = ({ nodeId, scope }: Place): string => {
  const items = scope.flatMap((seg) => (seg.kind === "map" ? [named(seg.key)] : []));
  return `審査 ${named(nodeId)}${items.length === 0 ? "" : `［${items.join(" / ")}］`}`;
};
const who = (one: Voice): string => `${COMPANY[one.vendor]} の${step(one)}`;
const answer = ({ port }: Answered): string => `（答えは ${inline(port)}）`;

const FAILED: Partial<Readonly<Record<FailureKind, string>>> = {
  cancelled: "ほかの答えで先に決まったため、取り消しました",
  timeout: "時間切れ",
  idle_stalled: "途中で反応が止まりました",
  crash: "異常終了",
  lease_lost: "途中で工場が止まりました",
  no_submit: "答えを出さずに終わりました",
  schema_unmet: "決められた形の答えになりませんでした",
  refusal: "AI が作業を断りました",
  auth_required: "ログインが切れていました",
  rate_limited: "利用枠の回数制限",
  quota_exhausted: "利用枠切れ",
  budget_exceeded: "予算の上限に達しました",
};
const lost = ({ why, detail }: ToldFindings["unread"][number]): string =>
  why === undefined
    ? "始まりませんでした（前の段階が終わらなかった、条件に合わなかった、先にほかの答えで決まった、まだ順番が来ていない、のどれかです）"
    : `${FAILED[why] ?? `失敗しました（${why}）`}${detail === undefined ? "" : `（${sentence(detail, WORDS.evidence)}）`}`;

export const ABOUT: Readonly<Record<Finding["category"], string>> = {
  correctness: "正しさ",
  security: "安全性",
  data_loss: "データの消失",
  performance: "速さ",
  compatibility: "互換性",
  test: "テスト",
  maintainability: "保守のしやすさ",
  other: "そのほか",
};
const MARKS: Readonly<Record<string, string>> = {
  verdict_mismatch: "止めるべきと書きながら、先へ進める答えを出した審査があります。",
  same_vendor: "挙げたのは同じ会社の審査だけです。",
  unplaced:
    "引用された文の場所を 1 つに決められませんでした。ほかの審査とは突き合わせていないので、場所は自分で確かめてください。",
  origin_split:
    "前からあった欠陥かどうかで、審査の見立てが割れています。変更が原因の欠陥として扱っています。",
  origin_unsure:
    "挙げた審査の 1 つは前からあった欠陥と見ていますが、ほかの審査の見立てを確かめられません。変更が原因の欠陥として扱っています。",
  change_passed: "変更が原因の重い指摘を挙げながら、先へ進める答えを出した審査があります。",
  old_passed:
    "前からあった欠陥も差し戻しの理由になる設定ですが、これを挙げながら先へ進める答えを出した審査があります。",
  said_again:
    "会社の替わった審査が、前の周の指摘の挙げ直しとみられる指摘をしています。元に挙げた会社の声として数え、別の会社の賛成とは数えていません。",
  near: "同じ場所か同じファイルに、別の指摘もあります。",
};

const span = (lines: Finding["lines"]): string =>
  lines === null
    ? "全体"
    : lines.from === lines.to
      ? `${lines.from} 行`
      : `${lines.from}〜${lines.to} 行`;
const at = ({ path, lines }: Finding): string => {
  const file = PLAIN.test(path) ? path : sentence(path, 500);
  return lines === null ? `${file}（ファイル全体）` : `${file} の ${span(lines)}`;
};

const WORDS = { claim: 1000, evidence: 300, cleared: 3, found: 3 } as const;

const spoken = ({ by, cleared, found = [] }: ToldGroup["others"][number]): ReadonlyArray<string> =>
  cleared.length === 0 && found.length === 0
    ? [`${who(by)} は ${inline(by.port)} と答えましたが、この点には触れていません。`]
    : [
        ...cleared
          .slice(0, WORDS.cleared)
          .map(
            ({ lines, reason }) =>
              `${who(by)} は、このファイルの${lines === null ? "" : " "}${span(lines)}を同じ観点で「問題なし」としています: ${sentence(reason, WORDS.evidence)}`,
          ),
        ...(cleared.length > WORDS.cleared
          ? [
              `${who(by)} が「問題なし」とした所は、このファイルにほか ${cleared.length - WORDS.cleared} か所あります。`,
            ]
          : []),
        ...(found.length === 0
          ? []
          : [
              `${who(by)} は、同じファイルに別の指摘を挙げています（同じ問題かは確かめていません）: ${[
                ...found
                  .slice(0, WORDS.found)
                  .map(({ lines, category }) => `${span(lines)}（${ABOUT[category]}）`),
                ...(found.length > WORDS.found ? [`ほか ${found.length - WORDS.found} 件`] : []),
              ].join("、")}`,
            ]),
      ];

const ANSWERS = {
  confirmed: "問題を確認できた",
  refuted: "問題ではない",
  unclear: "分からない",
} as const;
const unanswered = (why: Unanswered, by = ""): string =>
  why === "no_verifier"
    ? "別の AI には確かめさせていません。"
    : why === "no_room"
      ? `${by}一度に渡せる量を超えたので、確かめていません。`
      : why === "no_other_company"
        ? `${by}確かめていません。挙げた会社とは別の AI が、確かめる係にいません。`
        : `${by}確かめられませんでした（${
            why === "silent"
              ? "この指摘への答えがありませんでした"
              : (FAILED[why] ?? `失敗しました（${why}）`)
          }）。`;
const checkLines = (checks: ToldGroup["checks"]): ReadonlyArray<string> => {
  if (checks === undefined) return [];
  const { answers, unanswered: why, strongUnanswered: strongWhy } = checks;
  return [
    ...answers.map(
      ({ by, strong, answer: said, reason, isMixed }) =>
        `${strong ? "強いモデルの " : ""}${COMPANY[by.vendor]} の AI ${named(by.nodeId)} は${isMixed === true ? `、食い違う答えを出したので「${ANSWERS[said]}」として扱います` : `「${ANSWERS[said]}」と答えました`}: ${sentence(reason, WORDS.claim)}`,
    ),
    ...(why === undefined ? [] : [unanswered(why)]),
    // No stronger one to ask is no lack: that is the settings' choice.
    ...(strongWhy === undefined || strongWhy === "no_verifier"
      ? []
      : [unanswered(strongWhy, "強いモデルでは")]),
  ].map((line) => `  - 確かめ: ${line}`);
};

const groupLines = ({
  partial,
  marks,
  members,
  others,
  checks,
}: ToldGroup): ReadonlyArray<string> => {
  const { finding } = members[0]!;
  return [
    `- 【${WEIGHT[finding.severity]}】${ABOUT[finding.category]}: ${at(finding)}`,
    ...members.flatMap(({ by, finding: own }) => [
      `  - ${who(by)}${answer(by)}: ${sentence(own.claim, WORDS.claim)}`,
      `    根拠: ${sentence(own.evidence, WORDS.evidence)}`,
    ]),
    ...others.flatMap(spoken).map((line) => `  - ${line}`),
    ...checkLines(checks),
    ...(partial === true
      ? [
          "  - 注意: 記録の上限（100 件）を超えた分です。ほかの審査が同じ指摘を挙げたかなど、詳しいことは記録にありません。",
        ]
      : []),
    ...marks.map((mark) => `  - 注意: ${MARKS[mark]}`),
  ];
};

const SILENT =
  "別の会社の審査の指摘とは、同じものとしてまとめられませんでした。反対という意味ではなく、同じ問題を別の場所や観点で挙げていることもあります。";
const isGrave = ({ members }: ToldGroup): boolean => isHeavy(members[0]!);
const PARTS: ReadonlyArray<{
  readonly title: string;
  readonly note: string;
  readonly has: (group: ToldGroup) => boolean;
}> = [
  {
    title: "意見が割れた指摘",
    note: "ある審査が問題だとした所を、別の審査は「問題なし」としています。",
    has: ({ kind }) => kind === "contested",
  },
  {
    title: "1 社だけが挙げた重い指摘",
    note: SILENT,
    has: (group) => group.kind === "solo" && isGrave(group),
  },
  {
    title: "2 社以上が同じ所を挙げた指摘",
    note: "違う会社の AI が、同じ場所を同じ観点で挙げました。",
    has: ({ kind }) => kind === "agreed",
  },
  {
    title: "1 社だけが挙げた軽い指摘",
    note: SILENT,
    has: (group) => group.kind === "solo" && !isGrave(group),
  },
];
/** Only where all that found it are known: one of those the record dropped may blame the change. */
const isAllOld = ({ members, partial }: ToldGroup): boolean =>
  partial !== true && members.every(isOld);
const OLD = "前からあった欠陥（審査の AI の見立て）";
const OLD_NOTES = {
  reject:
    "変更の前からあった、と審査の AI が見ている欠陥です。この Run は、これも差し戻しの理由になる設定です。まだ残っています。",
  light:
    "変更の前からあった、と審査の AI が見ている欠陥です。この Run は、前からあった欠陥も直す設定ですが、ここにあるのは軽い指摘と参考だけなので、差し戻しの理由にはしていません。",
  note: "変更の前からあった、と審査の AI が見ている欠陥です。この Run は、これだけでは差し戻しの理由にしない設定です。",
} as const;
/** Of a review that rejected for such flaws alone, though that is no reason to here. */
const sentBack = (by: Answered): string =>
  `- 注意: ${who(by)} は、前からあった欠陥だけを挙げて差し戻しました。答えは変えずに扱っています。`;
/** How many light ones of one company are shown; of all others, every one. */
const LIGHT = 20;

const part = (title: string, note: string, lines: ReadonlyArray<string>): ReadonlyArray<string> =>
  lines.length === 0 ? [] : ["", `### ${title}`, note, ...lines];

const HEAD = "## AI の審査が挙げた指摘";
const NOT_READ = "結果が無い審査";
const NOT_COUNTED = "合格には数えていません。問題が無かったという意味でもありません。";
const NOT_COMPARED = "突き合わせられなかった審査";
const OTHER_FORM =
  "答えの形が違うので、ほかの審査と突き合わせていません。指摘が無かったという意味ではありません。中身は審査の記録を見てください。";
const NOTHING = "読めた審査からは、指摘が出ていません。";

const BEFORE = [
  [
    "silent",
    "前の周の指摘のうち、答えの無いもの",
    "挙げた審査が、直ったかどうかを答えませんでした。直ったとは扱っていません。",
  ],
  [
    "kept",
    "前の周の指摘のうち、まだ残っていると答えたもの",
    "挙げた審査が「まだ残っている」と答えましたが、今回の指摘には、同じ文で同じ重さのものがありません。挙げた時の重さと文です。今回の指摘に、言い直したものがあることもあります。",
  ],
  [
    "unasked",
    "前の周の指摘のうち、渡しきれなかったもの",
    "一度に渡せる量を超えたので、挙げた審査の AI に聞いていません。まだ残っているものとして扱っています。",
  ],
  [
    "lost",
    "前の周の指摘のうち、確認できていないもの",
    "挙げた審査から、今回は読める答えが届いていません。直ったかどうかは分かりません。",
  ],
  [
    "unchanged",
    "ファイルが変わっていないのに、直ったと答えた指摘",
    "前に読んだ時から、ファイルは 1 つも変わっていません。答えは変えずに、残っていない指摘として扱っています。",
  ],
] as const;
/** How many answers to nothing are named of each review. */
const STRANGE = 10;
/** That another company than its own said a finding is mended. */
export const mendedBy = (found: Vendor, by: Vendor): string =>
  `挙げたのは ${COMPANY[found]}、直ったと答えたのは ${COMPANY[by]}`;
const aboutBefore = (finding: Finding): string =>
  `- 【${WEIGHT[finding.severity]}】${ABOUT[finding.category]}: ${at(finding)}（場所は挙げた時のもの）`;
const beforeLines = ({ open, closed, strange }: ToldBefore): ReadonlyArray<string> => [
  ...BEFORE.flatMap(([state, title, note]) =>
    part(
      title,
      note,
      open
        .filter((one) => one.state === state)
        .flatMap(({ by, finding }) => [
          aboutBefore(finding),
          `  - ${who(by)}: ${sentence(finding.claim, WORDS.claim)}`,
        ]),
    ),
  ),
  ...part(
    "挙げた会社とは別の会社が、直ったと答えた指摘",
    "途中で審査の AI の会社が替わりました。残っていない指摘として扱っています。",
    closed.flatMap(({ found, by, finding }) => [
      aboutBefore(finding),
      `  - ${mendedBy(found.vendor, by.vendor)}（${step(found)}）: ${sentence(finding.claim, WORDS.claim)}`,
    ]),
  ),
  ...part(
    "答えを頼んでいない指摘への答え",
    "審査の AI が、この審査役に答えを頼んでいない ID に答えました。数えていません。",
    strange.map(({ by, ids }) => {
      const more = ids.length - STRANGE;
      const names = ids.slice(0, STRANGE).map(named).join("、");
      return `- ${who(by)}: ${names}${more > 0 ? `、ほか ${more} 件` : ""}`;
    }),
  ),
];

/** Without the log: which they are, not what they say. */
const unworded = (found: Found, isDoubtful: boolean): ReadonlyArray<string> => [
  HEAD,
  ...(isDoubtful
    ? [
        "手元の記録がサーバーの記録と同じ記録だと確かめられなかったので、手元の記録は使っていません。",
      ]
    : []),
  "ここでは指摘の中身を読めません。工場が動いているコンピューターで、--state-dir か --db を付けて gate show を実行すると読めます。",
  ...part(
    NOT_READ,
    NOT_COUNTED,
    (found.unread ?? []).map((one) => `- ${step(one)}`),
  ),
  ...part(
    NOT_COMPARED,
    OTHER_FORM,
    (found.unstructured ?? []).map((one) => `- ${step(one)}`),
  ),
  ...part(
    PARTS[0]!.title,
    PARTS[0]!.note,
    found.contested.map((id) => `- ${named(id)}`),
  ),
  ...part(
    "1 社だけが挙げた指摘",
    SILENT,
    found.solo.map((id) => `- ${named(id)}`),
  ),
  ...part(
    PARTS[2]!.title,
    PARTS[2]!.note,
    found.agreed.map((id) => `- ${named(id)}`),
  ),
  ...(found.contested.length + found.solo.length + found.agreed.length === 0 ? ["", NOTHING] : []),
];

/**
 * The section of a Gate's card; `all`: the command that prints every one of them whole;
 * `isDoubtful`: there was a log to read, but not surely that of this Gate.
 */
export const findingsLines = (
  found: Found,
  told: ToldFindings | undefined,
  all: string,
  isDoubtful = false,
): ReadonlyArray<string> => {
  if (told === undefined) return unworded(found, isDoubtful);
  const { groups, unread, unstructured, alone } = told;
  const ofOld = groups.filter(isAllOld);
  const isAnyHeavy = ({ members }: ToldGroup) => members.some(isHeavy);
  const old = [...ofOld.filter(isAnyHeavy), ...ofOld.filter((group) => !isAnyHeavy(group))];
  const hasHeavyOld = old.some(isAnyHeavy);
  const oldPart = part(
    OLD,
    OLD_NOTES[told.preexisting === "reject" && !hasHeavyOld ? "light" : told.preexisting],
    [
      ...old.flatMap(groupLines),
      ...(told.preexisting === "note" ? told.sentBackForOld.map(sentBack) : []),
    ],
  );
  return [
    HEAD,
    "AI の審査の答えを、場所と観点だけで機械的に並べたものです。指摘が正しいかは確かめていません。",
    '"…" の中は AI が書いた文です。行番号も AI の申告なので、ずれていることがあります。',
    ...(groups.some(({ checks }) => (checks?.answers.length ?? 0) > 0)
      ? [
          "「確かめ」は、挙げた会社とは別の AI の意見で、間違うこともあります。その答えで指摘を消したり、並べ替えたりはしていません。",
        ]
      : []),
    ...part(
      NOT_READ,
      NOT_COUNTED,
      unread.map((one) => `- ${who(one)}: ${lost(one)}`),
    ),
    ...part(
      "突き合わせる相手がいない審査",
      "同じ合議で同じ版の同じ項目を読めた審査が、ほかにありません。",
      alone.map((one) => `- ${who(one)}`),
    ),
    ...part(
      NOT_COMPARED,
      OTHER_FORM,
      unstructured.map((one) => `- ${who(one)}${answer(one)}`),
    ),
    ...PARTS.flatMap(({ title, note, has }, i) => {
      const those = groups.filter((group) => !isAllOld(group) && has(group));
      const fit = i === PARTS.length - 1 ? those.slice(0, LIGHT) : those;
      const left = those.length - fit.length;
      return [
        // A grave one is not to be looked for below the light ones.
        ...(i === PARTS.length - 1 && hasHeavyOld ? oldPart : []),
        ...part(title, note, [
          ...fit.flatMap(groupLines),
          ...(left === 0 ? [] : [`- ほか ${left} 件。全部を見るには: ${all}`]),
        ]),
      ];
    }),
    ...(told.before === undefined ? [] : beforeLines(told.before)),
    ...(hasHeavyOld ? [] : oldPart),
    ...(groups.length === 0 && told.before === undefined ? ["", NOTHING] : []),
  ];
};

/** Of flaws from before the change, in a few words; undefined where no review speaks of one. */
export const oldBrief = (told: ToldFindings): string | undefined => {
  const { groups, preexisting, sentBackForOld } = told;
  const old = groups.filter(isAllOld).length;
  const split = groups.filter((group) => !isAllOld(group) && group.members.some(isOld)).length;
  const said = [
    ...(old === 0
      ? []
      : [
          `前からあった欠陥という見立て ${old} 件（差し戻しの理由に${preexisting === "reject" ? "なる" : "しない"}設定）`,
        ]),
    ...(split === 0 ? [] : [`見立てが割れた指摘 ${split} 件`]),
    ...(preexisting === "reject" || sentBackForOld.length === 0
      ? []
      : [`それだけで差し戻した審査 ${sentBackForOld.length} 件`]),
  ];
  return said.length === 0 ? undefined : said.join("、");
};

/** What is open of the rounds before, in a few words; undefined where nothing is. */
export const beforeBrief = ({ before }: ToldFindings): string | undefined => {
  const open = (before?.open ?? []).filter(({ state }) => state !== "unchanged").length;
  return open === 0 ? undefined : `前の周の指摘のうち、直ったと確かめていないもの ${open} 件`;
};

/** In a few words, for a line of the run's own. */
export const findingsBrief = (found: Found): string => {
  const { contested, solo, agreed, unread = [], unstructured = [] } = found;
  const parts = [
    ["意見が割れた指摘", contested, ""],
    ["1 社だけの指摘", solo, ""],
    ["2 社以上が挙げた指摘", agreed, ""],
    [NOT_READ, unread, "（合格に数えていません）"],
    [NOT_COMPARED, unstructured, ""],
  ] as const;
  const said = parts.flatMap(([name, those, note]) =>
    those.length === 0 ? [] : [`${name} ${those.length} 件${note}`],
  );
  return said.length === 0 ? "読めた審査からは出ていません" : said.join(" / ");
};
