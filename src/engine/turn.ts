import { MAX_CANDIDATES } from "../ir/cast.ts";
import type { Cast, NodeIR, RoleBinding } from "../ir/types.ts";
import { chooseAll, cutStanding, type Standing } from "../quota/choose.ts";
import { verifierOf } from "../ir/verify.ts";
import { accountKey } from "../quota/policy.ts";
import { nodeKey } from "../reducer/reduce-run.ts";
import type { DurableEvent, HeldPart, RunHeld } from "../schema/types.ts";
import { inShadow } from "./attest.ts";
import { takenIn } from "./council.ts";
import type { Decision } from "./decide.ts";
import { listed } from "./missing.ts";
import type { Plan } from "./plan.ts";
import type { EngineState } from "./trail.ts";

/*
 * Whose turn it is to start, and on what (docs/design/m4-quota-switch.md §2, §5): what decide
 * lists, the ledger's word and the log's cuts, put to chooseAll; and what the log is to say of
 * those that cannot start. Pure: the driver brings the clock and the ledger's answers.
 */

type AiStart = Extract<Decision, { readonly _tag: "StartAi" }>;
type Started = NonNullable<
  Extract<DurableEvent, { readonly type: "node.started" }>["data"]["binding"]
>;

export type Turn = {
  /** `nodeKey(scope, nodeId)`. */
  readonly key: string;
  readonly shadow: boolean;
} & (
  | { readonly _tag: "go"; readonly binding: RoleBinding; readonly started: Started }
  | { readonly _tag: "wait"; readonly until: number; readonly part: HeldPart }
  /** The run goes on without it: a council whose rest is enough, or a shadow that would stop. */
  | { readonly _tag: "miss"; readonly part: HeldPart; readonly accountId: string }
  /** It cannot start by itself. */
  | { readonly _tag: "stop"; readonly part: HeldPart }
);

const MINUTE = 60_000;

const keyOf = (d: AiStart) => nodeKey(d.at.scope, d.at.nodeId);

/** A role's binding, then its fallbacks in turn. */
export const bindingsOf = (root: RoleBinding): ReadonlyArray<RoleBinding> => {
  const out: Array<RoleBinding> = [];
  for (let at: RoleBinding | undefined = root; at && out.length < MAX_CANDIDATES; at = at.fallback)
    out.push(at);
  return out;
};

const rolesOf = (plan: Plan, cast: Cast, d: AiStart) =>
  bindingsOf(cast[(plan.ir.nodes[d.at.nodeId] as Extract<NodeIR, { kind: "ai" }>).role]!);

const startsOf = (list: ReadonlyArray<Decision>) =>
  list.flatMap((d) => (d._tag === "StartAi" ? [d] : []));

/** What the ledger's word is on: a model of an account, which may have a window of its own. */
const askedOf = ({ vendor, accountId, model }: RoleBinding): string =>
  JSON.stringify([accountKey(vendor, accountId), model]);

/** The accounts the AIs of `list` may start on, by model, one binding of each: what to ask the ledger. */
export const accountsOf = (
  plan: Plan,
  cast: Cast,
  list: ReadonlyArray<Decision>,
): ReadonlyMap<string, RoleBinding> =>
  new Map(
    startsOf(list).flatMap((d) => rolesOf(plan, cast, d).map((b) => [askedOf(b), b] as const)),
  );

/**
 * What becomes of each AI `list` starts. `list` is all that decide says, even what has no slot
 * yet, for a part that waits keeps its own binding from the others. `standings` is the ledger's
 * word by what accountsOf asks of; none when it was not asked of one of them, so it is to be asked again.
 */
export const turnsOf = (
  plan: Plan,
  cast: Cast,
  state: EngineState,
  list: ReadonlyArray<Decision>,
  {
    standings,
    since,
    now,
  }: {
    readonly standings: ReadonlyMap<string, Standing>;
    /** Since when each part is held back, by its key. */
    readonly since: ReadonlyMap<string, number>;
    readonly now: number;
  },
): ReadonlyArray<Turn> | undefined => {
  const { quota: settings, cuts } = state.trail;
  if (settings === undefined) return [];
  for (const account of accountsOf(plan, cast, list).keys())
    if (!standings.has(account)) return undefined;
  const parts = startsOf(list).map((d) => {
    const key = keyOf(d);
    const from = since.get(key) ?? now;
    const own = cuts.filter((cut) => cut.key === key && cut.suspended !== true);
    const candidates = rolesOf(plan, cast, d).map((binding, index) => {
      const { vendor, model, accountId } = binding;
      const says = cutStanding(
        standings.get(askedOf(binding))!,
        cuts.filter(
          (cut) =>
            cut.vendor === vendor &&
            cut.accountId === accountId &&
            (cut.model === undefined || cut.model === model),
        ),
        now,
        from,
      );
      // agy is not sent again unasked what it was sent and cut off from: Google's terms, as for
      // a step of one conversation (resendingStep). No time brings it back; a resume does.
      const sent = binding.cli === "agy" ? own.findLast((cut) => cut.vendor === vendor) : undefined;
      const standing: Standing =
        sent === undefined ? says : { why: says === "go" ? sent.why : says.why };
      return { index, vendor, model, standing, says, binding };
    });
    return {
      key,
      at: d.at,
      candidates,
      cuts: own.length,
      since: from,
      taken: takenIn(plan.ir, cast, state, {
        scope: d.at.scope,
        ...(d.over === undefined ? {} : { over: d.over }),
      }),
      ...(d.councils === undefined ? {} : { councils: d.councils }),
    };
  });
  return chooseAll({ now, settings, parts }).map((choice, i): Turn => {
    const { key, at, candidates } = parts[i]!;
    const { binding, vendor, model, says } = candidates[choice.index]!;
    const base = { key, shadow: inShadow(at.scope) };
    if (choice._tag === "use") {
      const { index, switched } = choice;
      const started = { index, vendor, model, ...(switched === undefined ? {} : { switched }) };
      return { ...base, _tag: "go", binding, started };
    }
    const part = { ...at, why: choice.why, vendor, model };
    // A verifier's word is worth a short wait, but the run is never held for it.
    const isSpared = verifierOf(plan.ir.nodes[at.nodeId]) !== undefined;
    if (choice._tag === "wait" && !(isSpared && choice.until - now > MINUTE))
      return {
        ...base,
        _tag: "wait",
        until: choice.until,
        part: { ...part, resumeAt: choice.until },
      };
    // As the account has it, even where that brings nothing back by itself.
    const resumeAt = says === "go" ? undefined : says.resumeAt;
    const known = { ...part, ...(resumeAt === undefined ? {} : { resumeAt }) };
    // A shadow only watches: it is worth a wait, but no stop.
    return choice._tag === "miss" || base.shadow || isSpared
      ? { ...base, _tag: "miss", part: known, accountId: binding.accountId }
      : { ...base, _tag: "stop", part: known };
  });
};

/**
 * Since when each part is held back by a quota, now that `turns` are so: from its first wait
 * until it starts or leaves the list. A part that could start, but for a slot or the AIs beside
 * it, does not begin to count.
 */
export const sinceOf = (
  since: ReadonlyMap<string, number>,
  turns: ReadonlyArray<Turn>,
  now: number,
): ReadonlyMap<string, number> =>
  new Map(
    turns.flatMap(({ key, _tag }) => {
      const from = since.get(key) ?? (_tag === "go" ? undefined : now);
      return from === undefined ? [] : [[key, from] as const];
    }),
  );

/** Whether the log says so already: the same parts, each back within a minute of what it says. */
const isTold = (held: RunHeld | undefined, next: RunHeld): boolean => {
  if (held === undefined) return next.parts.length === 0;
  return (
    held.mode === next.mode &&
    held.more === next.more &&
    held.parts.length === next.parts.length &&
    next.parts.every((part, i) => {
      const old = held.parts[i]!;
      const [a, b] = [old.resumeAt, part.resumeAt];
      return (
        nodeKey(old.scope, old.nodeId) === nodeKey(part.scope, part.nodeId) &&
        old.why === part.why &&
        old.vendor === part.vendor &&
        old.model === part.model &&
        (a === undefined || b === undefined ? a === b : Math.abs(a - b) <= MINUTE)
      );
    })
  );
};

/**
 * What the log is still to be told of the parts that wait more than a minute, if anything. One
 * it names already stays there until it starts, however short what is left.
 */
export const waitingOf = (
  held: RunHeld | undefined,
  turns: ReadonlyArray<Turn>,
  since: ReadonlyMap<string, number>,
): RunHeld | undefined => {
  const told = new Set(held?.parts.map(({ scope, nodeId }) => nodeKey(scope, nodeId)));
  const isLong = ({ key }: Turn, until: number) =>
    told.has(key) || until - since.get(key)! > MINUTE;
  const next: RunHeld = {
    mode: "waiting",
    ...listed(turns.flatMap((t) => (t._tag === "wait" && isLong(t, t.until) ? [t.part] : []))),
  };
  return isTold(held, next) ? undefined : next;
};

/**
 * The parts for want of which a run under which nothing runs stops, when all that `offered`
 * starts on the main line are such, whatever a shadow waits for. None when anything else there
 * can start or waits, or shadows are all that is left.
 */
export const stopOf = (
  offered: ReadonlyArray<Decision>,
  turns: ReadonlyArray<Turn>,
): RunHeld | undefined => {
  const byKey = new Map(turns.map((turn) => [turn.key, turn]));
  const line = offered
    .map((d) => (d._tag === "StartAi" ? byKey.get(keyOf(d)) : undefined))
    .filter((turn) => turn?.shadow !== true);
  const parts = line.flatMap((turn) => (turn?._tag === "stop" ? [turn.part] : []));
  return parts.length === 0 || parts.length < line.length
    ? undefined
    : { mode: "suspended", ...listed(parts) };
};

/** `stop`, unless the log says it already. */
export const untold = (held: RunHeld | undefined, stop: RunHeld): RunHeld | undefined =>
  isTold(held, stop) ? undefined : stop;
