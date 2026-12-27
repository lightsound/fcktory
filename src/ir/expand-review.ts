import { council } from "./council.ts";
import { seq } from "./dsl.ts";
import type { DurableEvent } from "../schema/types.ts";
import type { Flow, StepDef } from "./types.ts";
import { verify } from "./verify.ts";

/*
 * Puts the reviews the settings ask for where the flow has the mark `{"$review": true}`, and
 * those who check them right before each Gate that comes after (docs/design/m4-council-replay.md
 * §7). What comes out is a flow one could have written by hand: neither the graph nor the engine
 * knows of any mark. Pure.
 */

type RunCreated = Extract<DurableEvent, { readonly type: "run.created" }>;
export type ReviewSettings = NonNullable<RunCreated["data"]["review"]>;
type Role = `@${string}`;

const COUNCIL = "review";
const VERIFY = "verify";
const REVIEW_TIMEOUT_MS = 30 * 60_000;
const VERIFY_TIMEOUT_MS = 15 * 60_000;
/** Only `no_submit` is retried so agy never auto-resends a prompt already sent to Google. */
const REVIEW_RETRY = { max: 1, on: ["no_submit"] as const };

/** The mark itself, as a refusal names it. */
export const REVIEW_MARK = '{"$review": true}';

const isMark = (flow: Flow): boolean => {
  const mark = flow as unknown as Readonly<Record<string, unknown>>;
  if (!Object.hasOwn(mark, "$review")) return false;
  if (mark["$review"] !== true || Object.keys(mark).length !== 1)
    throw new Error(`the place of a review is written ${REVIEW_MARK}, with nothing else in it`);
  return true;
};

const partsOf = (flow: Flow): ReadonlyArray<Flow> => {
  switch (flow._tag) {
    case "seq":
      return flow.steps;
    case "on":
      return [flow.flow, ...Object.values(flow.portBranches)];
    case "par":
      return Object.values(flow.branches);
    case "map":
      return [flow.itemFlow];
    case "loop":
      return [
        flow.body,
        ...(flow.config.onExhausted === undefined ? [] : [flow.config.onExhausted]),
      ];
    case "shadow":
      return [flow.flow];
    default:
      return [];
  }
};

const reviewsIn = (flow: Flow): number =>
  isMark(flow) ? 1 : partsOf(flow).reduce((sum, part) => sum + reviewsIn(part), 0);
/** Whether a review is in a par, a map or a shadow: what is around may go on without all of it. */
export const isReviewShut = (flow: Flow, isShut = false): boolean =>
  isMark(flow)
    ? isShut
    : partsOf(flow).some((part) =>
        isReviewShut(part, isShut || ["par", "map", "shadow"].includes(flow._tag)),
      );
/** The steps a flow is written with. */
export const stepsOf = (flow: Flow): ReadonlyArray<StepDef> =>
  flow._tag === "step" ? [flow.def] : partsOf(flow).flatMap(stepsOf);
/** The ids of the steps a flow is written with. */
export const stepIdsOf = (flow: Flow): ReadonlyArray<string> => stepsOf(flow).map(({ id }) => id);
const holds = (flow: Flow): boolean => reviewsIn(flow) > 0;

interface Hands {
  readonly review: (mark: Flow) => Flow;
  /** A Gate a review comes before; `isShut`: in a par, a map or a shadow. */
  readonly gate: (gate: Flow, id: string, isShut: boolean) => Flow;
}

const isVerifyTarget = (def: StepDef): boolean =>
  def.kind === "gate" || (def.kind === "ai" && def.showsChange === true);

const rewrite = (
  flow: Flow,
  hands: Hands,
  isAfter = false,
  isShut = false,
): { readonly flow: Flow; readonly after: boolean } => {
  const go = (part: Flow, after: boolean, shut = isShut) => rewrite(part, hands, after, shut);
  if (isMark(flow)) return { flow: hands.review(flow), after: true };
  switch (flow._tag) {
    case "step":
      if (!isAfter || !isVerifyTarget(flow.def)) return { flow, after: isAfter };
      // A showsChange AI (e.g. judge) verifies findings before it runs, so a Gate right after it
      // (its ask branch) does not verify a second time; Gates keep `after` unchanged.
      return {
        flow: hands.gate(flow, flow.def.id, isShut),
        after: flow.def.kind === "gate" || isShut,
      };
    case "seq": {
      let after = isAfter;
      const steps = flow.steps.map((part) => {
        const next = go(part, after);
        after = next.after;
        return next.flow;
      });
      return { flow: { ...flow, steps: steps as unknown as typeof flow.steps }, after };
    }
    case "on": {
      const head = go(flow.flow, isAfter);
      const branches = Object.entries(flow.portBranches).map(
        ([port, part]) => [port, go(part, head.after)] as const,
      );
      return {
        flow: {
          ...flow,
          flow: head.flow,
          portBranches: Object.fromEntries(branches.map(([port, next]) => [port, next.flow])),
        },
        after: head.after || branches.some(([, next]) => next.after),
      };
    }
    case "par": {
      // The review of one branch may be over before the Gate of another opens.
      const entries = Object.entries(flow.branches);
      const branches = entries.map(([name, part]) => {
        const others = entries.filter(([other]) => other !== name);
        return [name, go(part, isAfter || others.some(([, other]) => holds(other)), true).flow];
      });
      return {
        flow: { ...flow, branches: Object.fromEntries(branches) },
        after: isAfter || holds(flow),
      };
    }
    case "map":
      return {
        flow: {
          ...flow,
          itemFlow: go(flow.itemFlow, isAfter || holds(flow.itemFlow), true).flow,
        },
        after: isAfter || holds(flow),
      };
    case "loop": {
      // Its rounds after the first come after all of its body.
      const after = isAfter || holds(flow.body);
      const body = go(flow.body, after);
      const { onExhausted } = flow.config;
      const exhausted = onExhausted === undefined ? undefined : go(onExhausted, after);
      return {
        flow: {
          ...flow,
          body: body.flow,
          config: {
            ...flow.config,
            ...(exhausted === undefined ? {} : { onExhausted: exhausted.flow }),
          },
        },
        after: after || (exhausted?.after ?? false),
      };
    }
    case "shadow":
      return {
        flow: { ...flow, flow: go(flow.flow, isAfter, true).flow },
        after: isAfter || holds(flow),
      };
    default:
      return { flow, after: isAfter };
  }
};

/** How many reviews a flow asks for, and the Gates or showsChange steps after them. */
export const reviewPlaces = (flow: Flow) => {
  const gates: Array<string> = [];
  const shut: Array<string> = [];
  rewrite(flow, {
    review: (mark) => mark,
    gate: (gate, id, isShut) => {
      (isShut ? shut : gates).push(id);
      return gate;
    },
  });
  return { reviews: reviewsIn(flow), gates, shut };
};

/** The flow with its one mark filled in; who is asked, and of what, is reviewInstructions'. */
export const expandReview = (flow: Flow, { reviewers, verify: checks }: ReviewSettings): Flow =>
  rewrite(flow, {
    review: () =>
      council({
        id: COUNCIL,
        reviewers: Object.fromEntries(
          reviewers.map(({ role }, i) => [String(i + 1), { role: role as Role }]),
        ),
        timeoutMs: REVIEW_TIMEOUT_MS,
        retry: REVIEW_RETRY,
      }),
    gate: (gate, id, isShut) =>
      checks === false || isShut
        ? gate
        : seq(
            verify({
              id: `${id}_verify`,
              roles: checks.roles as Parameters<typeof verify>[0]["roles"],
              timeoutMs: VERIFY_TIMEOUT_MS,
              executorId: VERIFY,
              retry: REVIEW_RETRY,
            }),
            gate,
          ),
  }).flow;

/** What every reviewer is told, unless the spec's instructions have a `review` of their own. */
export const REVIEW_TEXT = `あなたはコードの審査役です。作業木のファイルを読み、下に渡された変更の説明と確認の結果を手がかりに、この変更に問題がないかを審査してください。ファイルは変えないでください。

見ること：動きの誤り、権限の確認漏れや秘密の漏れ、データの消失、性能、互換性、試験の不足、読みやすさ。

提出の書き方：
- findings：見つけた問題。場所は実際に読んだ行をそのまま写し、claim に何が壊れるか、evidence に起きる条件と理由を書く。推測だけのものは書かない。
- cleared：見たうえで問題がないと判断した所と、その理由。見ていない所は書かない。
- prior：「What you found before」の節で渡された指摘にだけ、直っていれば resolved、残っていれば persists。ほかの所にある ID には答えない。その節が無ければ空にする。
- origin：下の「前からあった欠陥の扱い」のとおり。
- severity：blocker は出荷を止めるべきもの、major は直してから出すべきもの、minor は直したほうがよいもの、note は参考。
文章は日本語で書いてください。`;

/** What a flaw from before the change is to do: said to every reviewer, whoever wrote the rest. */
const PREEXISTING_TEXT = `## 前からあった欠陥の扱い

指摘ごとに origin を書いてください。
- この変更が原因の欠陥と、この変更で悪くなった欠陥は change。
- 変更の前から同じように起きていて、この変更で悪くなっていない欠陥だけが preexisting。迷ったら change。

`;
const WHEN_REJECTED = {
  reject:
    "変更が触れていない所でも、読んだファイルにある欠陥は findings に挙げてください。「この変更は触れていない」は、問題がない理由になりません。cleared にも、その理由で書かないでください。前からあった欠陥も差し戻しの理由になります。origin がどちらでも、blocker か major が 1 つでもあれば rejected、無ければ approved で提出してください。",
  note: "origin が change の blocker か major が 1 つでもあれば rejected で提出してください。前からあった欠陥だけなら approved で提出し、指摘は findings に必ず残してください。",
} as const;

/** What every verifier is told, unless the spec's instructions have a `verify` of their own. */
export const VERIFY_TEXT = `あなたは、ほかの AI の審査の指摘を確かめる係です。下に渡された指摘を 1 件ずつ、作業木のコードを自分で読んで確かめてください。ファイルは変えないでください。文章は日本語で書いてください。`;

/** What a run goes by whose settings are from before there was a word for it. */
export const PREEXISTING = "reject";

/**
 * Whether `executorId` names words written here, or that would be with more reviewers: a step of
 * the flow's own under such a name would be told them, or have them told its own.
 */
export const isReviewWords = (executorId: string): boolean =>
  executorId === COUNCIL || executorId === VERIFY || /^review_\d+$/.test(executorId);

const focused = (base: string, focus: string | undefined): string =>
  focus === undefined
    ? base
    : `${base}\n\n## あなたが特に見ること\n\n上のことに加えて、次の観点を特に詳しく見てください。\n\n${focus
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n")}\n\nこの観点は、見る所を足すだけです。上の決まりと、提出の条件は変えません。`;

/** By executor, the words of each AI expandReview puts in. */
export const reviewInstructions = (
  { reviewers, verify: checks, preexisting = PREEXISTING }: ReviewSettings,
  given: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> => {
  const own = (id: string, text: string) => (Object.hasOwn(given, id) ? given[id]! : text);
  const base = `${own(COUNCIL, REVIEW_TEXT)}\n\n${PREEXISTING_TEXT}${WHEN_REJECTED[preexisting]}`;
  return {
    ...Object.fromEntries(
      reviewers.map(({ focus }, i) => [`${COUNCIL}_${i + 1}`, focused(base, focus)]),
    ),
    ...(checks === false ? {} : { [VERIFY]: own(VERIFY, VERIFY_TEXT) }),
  };
};
