import type { Placed, ReviewV1 } from "../ir/findings.ts";
import type { Cast, NodeIR, Vendor } from "../ir/types.ts";
import { type VerdictsV1, verifierOf } from "../ir/verify.ts";
import { visible } from "../ir/visible.ts";
import { isStaleScope, nodeKey } from "../reducer/reduce-run.ts";
import type { DurableEvent, EventDraft, FailureKind, GateContext, Seg } from "../schema/types.ts";
import { bindingOf } from "./cut.ts";
import type { Plan } from "./plan.ts";
import { findersOf } from "./prior.ts";
import { begunIn, councilsNow, FINDINGS, findingsNow, REVIEWED, reviewsOf } from "./reviews.ts";
import type { AiInput } from "./services.ts";
import type { EngineState } from "./trail.ts";
import { bindingsOf } from "./turn.ts";

/*
 * Which findings another company's AI is to look at before a human does, and what came of it
 * (docs/design/m4-council-replay.md §3). It takes nothing back: a finding stays as it was found,
 * whatever is answered. Pure.
 */

type Found = NonNullable<GateContext["findings"]>;
type AiNode = Extract<NodeIR, { readonly kind: "ai" }>;
type Asked = NonNullable<AiInput["toVerify"]>[number];
type Verdict = VerdictsV1["verdicts"][number];

interface Answer {
  readonly by: {
    readonly nodeId: string;
    readonly scope: ReadonlyArray<Seg>;
    readonly vendor: Vendor;
  };
  readonly strong: boolean;
  readonly answer: Verdict["answer"];
  readonly reason: string;
  /** It gave answers to this one that do not agree: that is not being sure. */
  readonly isMixed?: true;
}

/**
 * Why a finding has no answer: how the last one asked failed, that it said nothing, that there
 * was no room for it, or that there is nobody to ask.
 */
export type Unanswered = FailureKind | "silent" | "no_room" | "no_other_company" | "no_verifier";

export interface Doubt {
  /** What is asked, by the id of its first finding. */
  readonly asked: Asked;
  /** The companies whose AIs found it, in a round before too: none of them is asked. */
  readonly finders: ReadonlySet<Vendor>;
  /** The first word of each kind, the lighter one's first. */
  readonly answers: ReadonlyArray<Answer>;
  /** Absent: it has its answer. */
  readonly unanswered?: Unanswered;
  /** Where the stronger one was to answer too and did not. */
  readonly strongUnanswered?: Unanswered;
}

/** What doubtsOf reads. */
export const DOUBTS: ReadonlyArray<DurableEvent["type"]> = [...new Set([...FINDINGS, ...REVIEWED])];

/** Whether a review cleared the lines a finding is said to be in, by its own word. */
const covers = (cleared: Placed, { lines }: Placed): boolean =>
  cleared.lines === null ||
  (lines !== null && cleared.lines.from <= lines.to && lines.from <= cleared.lines.to);

const isStrong = (node: AiNode): boolean => verifierOf(node) === "strong";

/** Whether one of that kind is still to look: the stronger one at a blocker that the first refuted or was not sure of. */
const isOpen = ({ asked, answers }: Pick<Doubt, "asked" | "answers">, strong: boolean): boolean => {
  if (answers.some((one) => one.strong === strong)) return false;
  if (!strong) return true;
  const light = answers.find((one) => !one.strong);
  return asked.severity === "blocker" && light !== undefined && light.answer !== "confirmed";
};

/** What one verifier is given at once: they are all the work there is, so they get more room. */
const ROOM_BYTES = 64 * 1024;
const sizeOf = (asked: Asked): number => Buffer.byteLength(visible(JSON.stringify(asked))) + 1;
/** Those there is room for, each whole or, where it has none, not at all. */
const fitting = <A extends { readonly asked: Asked }>(all: ReadonlyArray<A>): ReadonlyArray<A> => {
  let room = ROOM_BYTES;
  return all.filter(({ asked }) => {
    const size = sizeOf(asked);
    if (size > room) return false;
    room -= size;
    return true;
  });
};

/**
 * The findings of `found` that are to be looked at again: all that the reviews did not agree on,
 * the grave ones of one company, and those that companies agree on while another review cleared
 * that very place. In the order of `found`, and only those it lists.
 */
export const doubtsOf = (
  plan: Plan,
  cast: Cast,
  state: EngineState,
  log: ReadonlyArray<DurableEvent>,
  found: Found | undefined,
  around: Parameters<typeof councilsNow>[3] = [],
): ReadonlyArray<Doubt> => {
  if (found?.groups === undefined) return [];
  const councils = councilsNow(plan.ir, state.run, log, around);
  const voices = new Map<
    string,
    { readonly vendor: Vendor; readonly review: ReviewV1; readonly peers: ReadonlyArray<string> }
  >();
  for (const council of reviewsOf(plan, cast, state, log, councils))
    for (const { reviews } of council.peers) {
      const given = reviews.flatMap(({ vendor, submission }) =>
        submission?.review === undefined
          ? []
          : [{ vendor, execId: submission.execId, review: submission.review }],
      );
      const peers = given.map(({ execId }) => execId);
      for (const { execId, ...voice } of given) voices.set(execId, { ...voice, peers });
    }
  const verifiers = Object.values(plan.ir.nodes).filter(
    (node): node is AiNode => verifierOf(node) !== undefined,
  );
  const seqs = new Map(log.flatMap((e) => (e.type === "exec.sealing" ? [[e.execId!, e.seq]] : [])));
  const foundBy = findersOf(plan, cast, state);
  const doubts = found.groups.flatMap(({ kind, members }): ReadonlyArray<Pending> => {
    const of = members.flatMap((id) => {
      const cut = id.lastIndexOf("#");
      const execId = id.slice(0, cut);
      const voice = voices.get(execId);
      const finding = voice?.review.findings[Number(id.slice(cut + 1))];
      return voice === undefined || finding === undefined ? [] : [{ id, execId, voice, finding }];
    });
    const [head] = of;
    if (head === undefined) return [];
    const { severity, path, lines, category } = head.finding;
    const others = head.voice.peers.filter((peer) => of.every(({ execId }) => execId !== peer));
    const clearedBy = (peers: ReadonlyArray<string>) =>
      peers
        .flatMap((peer) => voices.get(peer)!.review.cleared)
        .filter((c) => c.path === path && c.category === category);
    const cleared = clearedBy(others);
    const isDoubted =
      kind === "contested" ||
      (kind === "solo" && (severity === "blocker" || severity === "major")) ||
      (kind === "agreed" && cleared.some((c) => of.some(({ finding }) => covers(c, finding))));
    if (!isDoubted) return [];
    return [
      {
        asked: {
          id: members[0]!,
          severity,
          path,
          lines,
          category,
          said: of.map(({ finding: { claim, evidence } }) => ({ claim, evidence })),
          // One that found it may have cleared it too: that is why it is contested.
          cleared: (kind === "contested" ? clearedBy(head.voice.peers) : cleared).map(
            ({ lines: at, reason }) => ({ lines: at, reason }),
          ),
        },
        since: Math.max(...of.map(({ execId }) => seqs.get(execId)!)),
        finders: new Set(of.flatMap(({ id, voice }) => [voice.vendor, ...foundBy(id)])),
        answers: [],
        given: new Set(),
      },
    ];
  });
  hear(plan, cast, state, log, doubts);

  const begun = begunIn(log);
  /** Each that came to its turn, with what it ran on: all its role may, if it never began. */
  const turns = Object.values(state.run.nodes).flatMap(({ nodeId, scope, failure }) => {
    const node = verifiers.find(({ id }) => id === nodeId);
    if (node === undefined || isStaleScope(state.run, scope)) return [];
    const execId = begun.get(nodeKey(scope, nodeId));
    const ranOn = execId === undefined ? undefined : bindingOf(state, cast, node, execId);
    return [
      { node, failure, execId, on: ranOn === undefined ? bindingsOf(cast[node.role]!) : [ranOn] },
    ];
  });
  /** Why none of the verifiers of a kind answered it. */
  const whyNot = ({ asked, finders, given }: Pending, strong: boolean): Unanswered => {
    const kind = verifiers.filter((node) => isStrong(node) === strong);
    if (kind.length === 0) return "no_verifier";
    const others = turns.filter(
      ({ node, on }) => kind.includes(node) && on.some(({ vendor }) => !finders.has(vendor)),
    );
    const failed = others.findLast(
      ({ execId, failure }) => failure !== null && (execId === undefined || given.has(execId)),
    );
    if (failed !== undefined) return failed.failure!;
    const ran = others.filter(({ execId }) => execId !== undefined);
    if (ran.some(({ execId }) => given.has(execId!))) return "silent";
    return ran.length > 0 || sizeOf(asked) > ROOM_BYTES ? "no_room" : "no_other_company";
  };
  return doubts.map((doubt) => {
    const { asked, finders, answers } = doubt;
    return {
      asked,
      finders,
      answers,
      ...(isOpen(doubt, false) ? { unanswered: whyNot(doubt, false) } : {}),
      ...(isOpen(doubt, true) ? { strongUnanswered: whyNot(doubt, true) } : {}),
    };
  });
};

/** One as the verifiers go by it: `since` when it was in the log, and which executions were given it. */
interface Pending {
  readonly asked: Asked;
  readonly since: number;
  readonly finders: ReadonlySet<Vendor>;
  readonly answers: Array<Answer>;
  readonly given: Set<string>;
}

/** Those a verifier of a kind is given on an AI of `vendor`. */
const givenTo = <A extends Pick<Doubt, "asked" | "answers" | "finders">>(
  doubts: ReadonlyArray<A>,
  strong: boolean,
  vendor: Vendor,
): ReadonlyArray<A> =>
  fitting(doubts.filter((doubt) => !doubt.finders.has(vendor) && isOpen(doubt, strong)));

/**
 * Goes through the verifiers as they began, and gives each finding the answers to it. The log
 * does not say what an execution was given, but the same rule finds it: it is heard on nothing
 * else, whatever ids it wrote.
 */
const hear = (
  { ir }: Plan,
  cast: Cast,
  state: EngineState,
  log: ReadonlyArray<DurableEvent>,
  doubts: ReadonlyArray<Pending>,
): void => {
  const sealed = new Set(log.flatMap((e) => (e.type === "exec.sealed" ? [e.execId] : [])));
  const outputs = new Map(
    log.flatMap((e) =>
      e.type === "exec.sealing" && sealed.has(e.execId) ? [[e.execId!, e.data.output]] : [],
    ),
  );
  for (const { type, scope, seq, nodeId, execId } of log) {
    const node = ir.nodes[nodeId ?? ""];
    const kind = verifierOf(node);
    if (type !== "node.started" || execId === undefined || kind === undefined) continue;
    const { vendor } = bindingOf(state, cast, node as AiNode, execId) ?? {};
    if (vendor === undefined) continue;
    const strong = kind === "strong";
    const by = { nodeId: nodeId!, scope, vendor };
    const output = outputs.get(execId) as VerdictsV1 | undefined;
    const mine = givenTo(
      doubts.filter(({ since }) => since < seq),
      strong,
      vendor,
    );
    for (const { asked, answers, given } of mine) {
      given.add(execId);
      const own = output?.verdicts.filter(({ id }) => id === asked.id) ?? [];
      const [first] = own;
      if (first === undefined) continue;
      const { answer, reason } = first;
      answers.push(
        own.every((one) => one.answer === answer)
          ? { by, strong, answer, reason }
          : {
              by,
              strong,
              answer: "unclear",
              reason: own.map((one) => one.reason).join(" / "),
              isMixed: true,
            },
      );
    }
  }
};

/** What the verifier `node` is to be asked on an AI of `vendor`; nothing, when it need not begin. */
export const askedOf = (
  plan: Plan,
  cast: Cast,
  state: EngineState,
  log: ReadonlyArray<DurableEvent>,
  node: AiNode,
  vendor: Vendor,
): ReadonlyArray<Asked> =>
  givenTo(
    doubtsOf(plan, cast, state, log, findingsNow(plan.ir, state.run, log)),
    isStrong(node),
    vendor,
  ).map(({ asked }) => asked);

/**
 * A verifier with nothing to be asked, done at once: it ran on nothing, so it has no execId, and
 * nobody was paid.
 */
export const passedOver = (
  node: AiNode,
  scope: ReadonlyArray<Seg>,
  attempt: number,
): ReadonlyArray<EventDraft> => {
  const at = { scope, nodeId: node.id };
  const data = { station: node.station };
  return [
    { type: "node.queued", ...at, attempt, data },
    { type: "node.started", ...at, attempt, data },
    { type: "node.completed", ...at, data: { port: Object.keys(node.portJsonSchemas)[0]! } },
  ];
};
