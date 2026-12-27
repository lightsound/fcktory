import type { DurableEvent } from "../schema/types.ts";

/*
 * What becomes of the AIs about to start (docs/design/m4-quota-switch.md §2, §5): each starts
 * on a candidate of its role, waits, is missed (a council's branch alone), or is suspended.
 * Pure: the caller brings the clock, the ledger's word and what the log says.
 */

type Created = Extract<DurableEvent, { readonly type: "run.created" }>["data"];
type Failed = Extract<DurableEvent, { readonly type: "node.failed" }>["data"];
type Why = NonNullable<Failed["quota"]>["why"];
type Vendor = NonNullable<Failed["quota"]>["vendor"];

export type QuotaSettings = NonNullable<Created["quota"]>;

/** Whether an account can be used now, and when it can again if anybody said. */
export type Standing =
  | "go"
  | {
      readonly why: Why;
      /** Unix ms. */
      readonly resumeAt?: number;
      /** With no reset known: when the ledger lets one more AI try. */
      readonly retryAt?: number;
      /** A minute before one more try: no wait for a quota, so no setting shortens it. */
      readonly brief?: true;
    };

/** One time the run was cut on an account. */
export interface AccountCut {
  /** Unix ms. */
  readonly at: number;
  readonly why: Why;
  readonly resumeAt?: number;
  /** The first 429 of its node on this account. */
  readonly first?: true;
  /** The run was suspended since. */
  readonly suspended?: true;
}

interface Candidate {
  readonly index: number;
  readonly vendor: Vendor;
  readonly model: string;
  readonly standing: Standing;
}

interface Part {
  readonly key: string;
  /** Its role's binding, then the fallbacks in turn. */
  readonly candidates: ReadonlyArray<Candidate>;
  /** How often this very node was cut since the last suspension. */
  readonly cuts: number;
  /** Since when it is held back (Unix ms); from now unless said. */
  readonly since?: number;
  /** The councils it is in, the innermost first. */
  readonly councils?: ReadonlyArray<{
    readonly id: string;
    /** Its branch there. */
    readonly branch: string;
    /** Whether it may go on without that branch. */
    readonly settled: boolean;
  }>;
  /** What the other branches of its councils used or may yet use (takenIn). */
  readonly taken?: ReadonlyArray<Pick<Candidate, "vendor" | "model">>;
}

type Stop = { readonly index: number; readonly why: Why; readonly resumeAt?: number };
type Choice =
  | {
      readonly _tag: "use";
      readonly index: number;
      readonly switched?: {
        readonly from: Pick<Candidate, "index" | "vendor" | "model">;
        readonly why: Why;
        readonly resumeAt?: number;
      };
    }
  | ({ readonly _tag: "wait"; readonly until: number } & Omit<Stop, "resumeAt">)
  /** It goes on without this part. */
  | ({ readonly _tag: "miss" } & Stop)
  /** It cannot start by itself: the run is suspended once nothing else goes on. */
  | ({ readonly _tag: "suspend" } & Stop);

const MINUTE = 60_000;
/** After this an account nobody gave a reset for is tried again; it is never waited for. */
const TRY_AGAIN_MS = 300 * MINUTE;
/** Cut this often, a node is not tried again: its resets are not to be believed. */
const MAX_CUTS = 3;

/** What one cut still says of its account at `now`. */
const afterCut = (cut: AccountCut, now: number): Standing => {
  const { why, at, resumeAt } = cut;
  if (resumeAt !== undefined) return now < resumeAt ? { why, resumeAt } : "go";
  if (cut.suspended === true) return "go";
  if (cut.first === true)
    return now < at + MINUTE ? { why, resumeAt: at + MINUTE, brief: true } : "go";
  return now < at + TRY_AGAIN_MS ? { why } : "go";
};

/** The one that holds longest; one that nobody gave an end holds longer than any other. */
const longest = (standings: ReadonlyArray<Standing>): Standing =>
  standings.reduce((a, b) => {
    if (a === "go" || b === "go") return a === "go" ? b : a;
    return (b.resumeAt ?? Number.POSITIVE_INFINITY) > (a.resumeAt ?? Number.POSITIVE_INFINITY)
      ? b
      : a;
  }, "go");

/**
 * Whether an account can be used, by the ledger and the times this run was cut on it. An
 * account only the ledger holds, without a reset (another run was cut just now), is worth one
 * short wait: until its cooldown ends, and a minute from `since` at the most.
 */
export const cutStanding = (
  ledger: Standing,
  cuts: ReadonlyArray<AccountCut>,
  now: number,
  since = now,
): Standing => {
  const own = longest(cuts.map((cut) => afterCut(cut, now)));
  if (ledger === "go" || ledger.resumeAt !== undefined) return longest([ledger, own]);
  if (own !== "go" && own.brief !== true) return { why: own.why };
  const { why, retryAt } = ledger;
  const resumeAt = Math.min(retryAt ?? now, since + MINUTE);
  return longest([resumeAt > now ? { why, resumeAt, brief: true } : { why }, own]);
};

/** Whether a part starts or soon will, whatever becomes of the rest; else why it does not. */
interface First {
  readonly soon?: Choice | undefined;
  readonly late: Choice;
  /** It would, were those sure to be missed on record as such. */
  readonly owed?: boolean;
}

const nameOf = ({ vendor, model }: Pick<Candidate, "vendor" | "model">) =>
  JSON.stringify([vendor, model]);

/**
 * The choice for each of `parts`, in the order of the manuscript: the first to want a fallback
 * gets it before the others of its council. A branch is missed only when no other part of that
 * council starts or waits a short while, so all that are missed are missed together; but one cut
 * too often is missed at once, for another may be waiting for its AI.
 */
export const chooseAll = ({
  now,
  settings,
  parts,
}: {
  readonly now: number;
  readonly settings: QuotaSettings;
  readonly parts: ReadonlyArray<Part>;
}): ReadonlyArray<Choice> => {
  const claimed: Array<{
    readonly id: string;
    readonly branch: string;
    readonly name: string;
    readonly lost: boolean;
  }> = [];
  const claim = ({ councils = [] }: Part, candidate: Candidate, lost = false) => {
    for (const { id, branch } of councils)
      claimed.push({ id, branch, name: nameOf(candidate), lost });
  };
  // Whatever becomes of it now, a part may come back to its head: after a wait, a resume, or a
  // cut on its fallback. One that is sure to be missed gives it up once the log says it is, and
  // no sooner: until then a resume brings it back too (§5; audit 3a-3b B2).
  const isLost = ({ cuts, councils = [] }: Part) =>
    cuts >= MAX_CUTS && settings.onMissing === "proceed" && councils.some(({ settled }) => settled);
  for (const part of parts) claim(part, part.candidates[0]!, isLost(part));

  const first = parts.map((part): First => {
    const { candidates, cuts, since = now, councils = [], taken = [] } = part;
    const head = candidates[0]!;
    const held = head.standing === "go" ? ({ why: "quota_exhausted" } as const) : head.standing;
    const { why, resumeAt } = held;
    const known = resumeAt === undefined ? {} : { resumeAt };
    const late: Choice = { _tag: "suspend", index: 0, why, ...known };
    if (cuts >= MAX_CUTS) return { late };
    if (head.standing === "go") return { soon: { _tag: "use", index: 0 }, late };
    /** The candidate of `some` that is back first, unless that takes longer than `most`. */
    const backIn = (some: ReadonlyArray<Candidate>, most: number): Choice | undefined => {
      const [soonest] = some
        .flatMap(({ index, standing }) =>
          standing !== "go" &&
          standing.resumeAt !== undefined &&
          (standing.brief === true || standing.resumeAt - since <= most)
            ? [{ _tag: "wait" as const, index, why: standing.why, until: standing.resumeAt }]
            : [],
        )
        .toSorted((a, b) => a.until - b.until);
      return soonest;
    };
    const short = backIn([head], settings.switchAfterMs);
    if (short !== undefined) return { soon: short, late };
    // Its own binding is always its own; a fallback another branch uses is no second opinion.
    const beside = claimed.filter((c) =>
      councils.some(({ id, branch }) => id === c.id && branch !== c.branch),
    );
    const openTo = (claims: typeof beside) => {
      const others = new Set([...taken.map(nameOf), ...claims.map(({ name }) => name)]);
      return candidates.slice(1).filter((candidate) => !others.has(nameOf(candidate)));
    };
    const open = openTo(beside);
    const next = open.find(({ standing }) => standing === "go");
    if (next !== undefined) {
      claim(part, next);
      const from = { index: 0, vendor: head.vendor, model: head.model };
      return { soon: { _tag: "use", index: next.index, switched: { from, why, ...known } }, late };
    }
    const soon = backIn(open, settings.switchAfterMs);
    const wait = backIn([head, ...open], settings.waitUpToMs);
    // What it may have once those sure to be missed are: they are to be written first.
    const freed = openTo(beside.filter(({ lost }) => !lost));
    const isFree = freed.some(({ standing }) => standing === "go");
    const owed =
      soon === undefined && (isFree || backIn(freed, settings.switchAfterMs) !== undefined);
    return { soon, late: wait ?? late, owed };
  });

  const busy = new Set(
    parts.flatMap(({ councils = [] }, i) =>
      first[i]!.soon === undefined && first[i]!.owed !== true ? [] : councils.map(({ id }) => id),
    ),
  );
  return parts.map((part, i): Choice => {
    const { councils = [], candidates } = part;
    const { soon, late } = first[i]!;
    if (soon !== undefined) return soon;
    const missed =
      isLost(part) ||
      (settings.onMissing === "proceed" &&
        councils.some(({ id, settled }) => settled && !busy.has(id)));
    if (!missed) return late;
    const { standing } = candidates[0]!;
    if (standing === "go") return { _tag: "miss", index: 0, why: "quota_exhausted" };
    const { why, resumeAt } = standing;
    return { _tag: "miss", index: 0, why, ...(resumeAt === undefined ? {} : { resumeAt }) };
  });
};
