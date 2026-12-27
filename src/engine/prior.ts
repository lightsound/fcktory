import { PRIOR_LIMIT_BYTES, SEVERITIES } from "../ir/findings.ts";
import type { Cast, NodeIR, Vendor } from "../ir/types.ts";
import { isStaleScope, nodeKey } from "../reducer/reduce-run.ts";
import type { Seg } from "../schema/types.ts";
import { inShadow } from "./attest.ts";
import { bindingOf } from "./cut.ts";
import type { Plan } from "./plan.ts";
import type { EngineState } from "./trail.ts";
import { acrossRounds } from "./tree.ts";

/*
 * What a review found before and is asked of again (docs/design/m4-council-replay.md §2). A
 * finding is over only by the word of the very review that found it, given when it was asked:
 * neither silence nor another review ends it. A review is its place in the graph, whatever
 * company's AI it runs on: where one ends what another found, that is told (closedByOthers). The
 * prompt, what an answer counts for, the stall, the Gate and the run's last line all go by what
 * is open here. Pure.
 */

type Trail = Pick<EngineState["trail"], "said" | "sealed">;
interface At {
  readonly nodeId: string;
  readonly scope: ReadonlyArray<Seg>;
}
type Severity = (typeof SEVERITIES)[number];
type Said = NonNullable<Trail["said"]>[string]["findings"][number];
interface Open {
  readonly id: string;
  /** As it was said under that id. */
  readonly words: Said;
  /** The last word of its review lists it again, at the same weight. */
  readonly isListed: boolean;
  /** `id`, and those of the others that are one with it. */
  readonly ids: ReadonlyArray<string>;
  /** Of `ids`, those said to be mended one by one, as a log from before they were one says it. */
  readonly mended: ReadonlySet<string>;
}

/**
 * What its review is to call it. The count tells a word on all that are one from a word on the
 * first alone, which a log from before they were one may hold (heardOf).
 */
const nameOf = ({ id, ids }: Open): string => (ids.length === 1 ? id : `${id}+${ids.length - 1}`);

/** What one execution was asked of, and what it made of that; `treeSha`, the tree it left. */
interface Heard {
  readonly execId: string;
  readonly treeSha: string;
  readonly scope: ReadonlyArray<Seg>;
  /** The ids it was given: of those that were open, all there was room for. */
  readonly asked: ReadonlyArray<string>;
  /** Of those, the ones it answered; one it gave both answers to persists. */
  readonly answers: ReadonlyMap<string, "resolved" | "persists">;
  /** What it answered of that it was not asked. */
  readonly strange: ReadonlyArray<string>;
  /** The ids that were one, of each it ended. */
  readonly closed: ReadonlyArray<ReadonlyArray<string>>;
}

/** The gravest first and then the oldest, up to the first there is no room for. */
const fitting = (open: ReadonlyArray<Open>): ReadonlyArray<string> => {
  const ids: Array<string> = [];
  let room = PRIOR_LIMIT_BYTES;
  for (const severity of SEVERITIES)
    for (const one of open) {
      if (one.words.severity !== severity) continue;
      room -= one.words.bytes + nameOf(one).length - one.id.length;
      if (room < 0) return ids;
      ids.push(one.id);
    }
  return ids;
};

/** Only by its own words: another at the same lines may be another problem. */
const isSame = (a: Said, b: Said): boolean =>
  a.path === b.path && a.category === b.category && a.claim === b.claim && a.origin === b.origin;

/**
 * `left`, open from before, and `found` now, where what was said to be there still (`kept`) and
 * is listed again is one: the graver of the two, and of two alike the older, whose id its review
 * knows. Where more than one could be meant, on either side, all stay: twice is better than not
 * at all.
 */
const together = (
  left: ReadonlyArray<Open>,
  found: ReadonlyArray<Open>,
  kept: (id: string) => boolean,
): ReadonlyArray<Open> => {
  const over = new Set<Open>();
  const listed = new Set<Open>();
  const ids = new Map<Open, ReadonlyArray<string>>();
  for (const now of found) {
    const [old, ...others] = left.filter(({ words }) => isSame(words, now.words));
    const isOne = found.every((one) => one === now || !isSame(one.words, now.words));
    if (old === undefined || others.length > 0 || !isOne || !kept(old.id)) continue;
    const by = SEVERITIES.indexOf(now.words.severity) - SEVERITIES.indexOf(old.words.severity);
    over.add(by < 0 ? old : now);
    ids.set(by < 0 ? now : old, [...old.ids, now.id]);
    if (by === 0) listed.add(old);
  }
  return [...left, ...found]
    .filter((one) => !over.has(one))
    .map((one) => ({ ...one, isListed: listed.has(one), ids: ids.get(one) ?? one.ids }));
};

/**
 * `one` after `said`, what its review answered by each name, and what that comes to: mended by a
 * word on all of it, or once each of its ids has had one. Else what is said to be there still is.
 */
const answered = (
  one: Open,
  said: ReadonlyMap<string, "resolved" | "persists">,
): { readonly one: Open; readonly state: "resolved" | "persists" | undefined } => {
  const states = [...new Set([nameOf(one), ...one.ids])].map((name) => said.get(name));
  if (states.includes("persists")) return { one, state: "persists" };
  const mended = new Set([...one.mended, ...one.ids.filter((id) => said.has(id))]);
  const isOver = said.has(nameOf(one)) || mended.size === one.ids.length;
  return { one: { ...one, mended }, state: isOver ? "resolved" : undefined };
};

/**
 * Of what its review found `before`, in any round and over or not, the ids that `now` may be said
 * again of, among all it `found` with it: the same claim of the same file, whatever else is said
 * of it now; and of those it was `asked` of and did not say were mended, more. There the new words
 * need not be the old ones, so a file is enough, and none where one still there is listed in no
 * such file: a finding is rather taken for another's than another's for its own. This says whose
 * a finding is, and not which are one (together).
 */
const saidAgain = (
  now: Said,
  found: ReadonlyArray<Said>,
  before: ReadonlyMap<string, Said>,
  asked: ReadonlyArray<Open>,
  answers: Heard["answers"],
): ReadonlyArray<string> => [
  ...[...before].flatMap(([id, { path, claim }]) =>
    path === now.path && claim === now.claim ? [id] : [],
  ),
  ...asked.flatMap(({ id, ids, words }) => {
    const state = answers.get(id);
    if (state === "resolved") return [];
    const isMoved = state === "persists" && found.every(({ path }) => path !== words.path);
    return words.path === now.path || isMoved ? ids : [];
  }),
];

/**
 * The sealed reviews of the review at `at`, whatever the round, in turn; what is open now, and
 * which of that the next one is to be asked of, by which name. `finders`: by the id of a finding,
 * the executions that found it, those it may only repeat among them.
 */
export const heardOf = (
  { said, sealed }: Trail,
  at: At,
): {
  readonly heard: ReadonlyArray<Heard>;
  readonly open: ReadonlyArray<Open>;
  readonly next: ReadonlyArray<string>;
  readonly names: ReadonlyMap<string, string>;
  readonly finders: ReadonlyMap<string, ReadonlySet<string>>;
} => {
  const key = acrossRounds(at.scope, at.nodeId);
  const own = Object.entries(sealed)
    .filter(([, { scope, nodeId }]) => acrossRounds(scope, nodeId) === key)
    .toSorted(([, a], [, b]) => a.seq - b.seq);
  let open: ReadonlyArray<Open> = [];
  const finders = new Map<string, ReadonlySet<string>>();
  const before = new Map<string, Said>();
  const heard = own.map(([execId, { scope, treeSha }]): Heard => {
    const { findings = [], prior = [] } = said?.[execId] ?? {};
    const asked = fitting(open);
    const given = new Set(asked);
    const known = new Set(
      open.flatMap((one) => (given.has(one.id) ? [nameOf(one), ...one.ids] : [])),
    );
    const words = new Map<string, "resolved" | "persists">();
    const strange = new Set<string>();
    for (const { id, state } of prior) {
      if (!known.has(id)) strange.add(id);
      else if (words.get(id) !== "persists") words.set(id, state);
    }
    const answers = new Map<string, "resolved" | "persists">();
    const closed: Array<ReadonlyArray<string>> = [];
    const told = open.filter(({ id }) => given.has(id));
    const left = open.flatMap((was) => {
      const { one, state } = answered(was, words);
      if (state !== undefined) answers.set(one.id, state);
      if (state === "resolved") closed.push(one.ids);
      return state === "resolved" ? [] : [one];
    });
    for (const [number, now] of findings.entries()) {
      const again = saidAgain(now, findings, before, told, answers);
      const all = again.flatMap((id) => [...finders.get(id)!]);
      finders.set(`${execId}#${number}`, new Set([execId, ...all]));
    }
    for (const [number, now] of findings.entries()) before.set(`${execId}#${number}`, now);
    open = together(
      left,
      findings.map((said_, number) => {
        const id = `${execId}#${number}`;
        return { id, words: said_, isListed: false, ids: [id], mended: new Set() };
      }),
      (id) => answers.has(id),
    );
    return { execId, treeSha, scope, asked, answers, strange: [...strange], closed };
  });
  const names = new Map(open.map((one) => [one.id, nameOf(one)]));
  return { heard, open, next: fitting(open), names, finders };
};

/**
 * How things stand with one that is open. `new`: found in the round that is on. `kept`: said to
 * be there still. `silent`: asked of and not answered. `unasked`: there was no room to ask.
 * `lost`: its review gave no word in this round that could be read.
 */
type Standing = "new" | "kept" | "silent" | "unasked" | "lost";

interface Unresolved extends At {
  /** Its last word. */
  readonly execId: string;
  readonly open: ReadonlyArray<{
    readonly id: string;
    readonly severity: Severity;
    readonly state: Standing;
    /** Among what its last word found, too, in the same words and as grave. */
    readonly isListed: boolean;
  }>;
  readonly strange: ReadonlyArray<string>;
  /** Said to be mended, though the tree was the one the review had read before. */
  readonly unchanged: ReadonlyArray<string>;
}

/** Whether `scope` is of an item that the map, as the round that is on opened it, has not. */
const isGone = ({ run, trail }: EngineState, scope: ReadonlyArray<Seg>): boolean => {
  const now: Array<Seg> = [];
  for (const seg of scope) {
    const key = nodeKey(now, seg.node);
    if (seg.kind === "map" && trail.mapKeys[key]?.includes(seg.key) === false) return true;
    const loop = seg.kind === "loop" ? run.loops[key] : undefined;
    const { iteration, humanRound } = loop ?? {};
    now.push(
      seg.kind === "loop" && iteration !== undefined && humanRound !== undefined
        ? { ...seg, iteration, humanRound }
        : seg,
    );
  }
  return false;
};

/** Where the reviews of the main line stand (a verifier finds nothing itself), each in its last round. */
const seatsAt = ({ ir }: Plan, state: EngineState): ReadonlyArray<At> => {
  const seats = new Map<string, At>();
  for (const { scope, nodeId } of Object.values(state.trail.sealed)) {
    const node = ir.nodes[nodeId];
    if (node?.kind !== "ai" || node.station !== "council_room") continue;
    if (inShadow(scope) || isGone(state, scope)) continue;
    seats.set(acrossRounds(scope, nodeId), { scope, nodeId });
  }
  return [...seats.values()];
};

/** What every review of the main line left open, as the run is at `state`. */
export const unresolvedAt = (plan: Plan, state: EngineState): ReadonlyArray<Unresolved> => {
  const { run, trail } = state;
  return seatsAt(plan, state).map((seat) => {
    const { heard, open } = heardOf(trail, seat);
    const last = heard.at(-1)!;
    const { execId, scope, asked, answers } = last;
    const isLost = isStaleScope(run, scope) || trail.said?.[execId] === undefined;
    const given = new Set(asked);
    const standing = (id: string): Standing =>
      isLost
        ? "lost"
        : id.startsWith(`${execId}#`)
          ? "new"
          : !given.has(id)
            ? "unasked"
            : answers.get(id) === "persists"
              ? "kept"
              : "silent";
    return {
      nodeId: seat.nodeId,
      scope,
      execId,
      open: open.map(({ id, words: { severity }, isListed }) => ({
        id,
        severity,
        state: standing(id),
        isListed,
      })),
      strange: isLost ? [] : last.strange,
      unchanged: heard.flatMap(({ treeSha, answers: said }, i) =>
        treeSha === heard[i - 1]?.treeSha
          ? [...said].flatMap(([id, state_]) => (state_ === "resolved" ? [id] : []))
          : [],
      ),
    };
  });
};

/** The execution that a finding is of, by its id. */
export const execOf = (id: string): string => id.slice(0, id.lastIndexOf("#"));

/** The company an execution of the AI `nodeId` ran on. */
export const companyOf = (
  { ir }: Plan,
  cast: Cast,
  state: EngineState,
  nodeId: string,
  execId: string,
): Vendor => {
  const node = ir.nodes[nodeId] as Extract<NodeIR, { readonly kind: "ai" }>;
  return (bindingOf(state, cast, node, execId) ?? cast[node.role]!).vendor;
};

/**
 * Whose AIs found what: by the id of a finding, the companies of all that found it, in any round.
 * None of one whose seal names no tree, as the log allows, or of a run without review settings.
 */
export const findersOf = (plan: Plan, cast: Cast, state: EngineState) => {
  const seats = new Map<string, ReturnType<typeof heardOf>["finders"]>();
  return (id: string): ReadonlySet<Vendor> => {
    const seat = state.trail.sealed[execOf(id)];
    if (seat === undefined) return new Set();
    const { scope, nodeId } = seat;
    const key = acrossRounds(scope, nodeId);
    const finders = seats.get(key) ?? heardOf(state.trail, { scope, nodeId }).finders;
    seats.set(key, finders);
    return new Set(
      [...(finders.get(id) ?? [])].map((execId) => companyOf(plan, cast, state, nodeId, execId)),
    );
  };
};

interface Closed extends At {
  readonly id: string;
  /** The company that found it, and the one whose word ended it. */
  readonly found: Vendor;
  readonly by: Vendor;
}

/** The findings that ended by the word of another company than the one that found them, of any round. */
export const closedByOthers = (plan: Plan, cast: Cast, state: EngineState): ReadonlyArray<Closed> =>
  seatsAt(plan, state).flatMap((seat) =>
    heardOf(state.trail, seat).heard.flatMap(({ execId, closed }) => {
      const by = companyOf(plan, cast, state, seat.nodeId, execId);
      return closed.flatMap((ids) => {
        const all = ids.map((id) => ({
          ...seat,
          id,
          found: companyOf(plan, cast, state, seat.nodeId, execOf(id)),
          by,
        }));
        return all.filter(({ found }) => found !== by).slice(0, 1);
      });
    }),
  );
