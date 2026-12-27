import { SEVERITIES, type Placed, type ReviewV1 } from "../ir/findings.ts";
import type { Vendor } from "../ir/types.ts";
import { nodeKey } from "../reducer/reduce-run.ts";
import type { DurableEvent, Seg } from "../schema/types.ts";
import { placesIn, type Span } from "./quote.ts";

type Reconciled = Extract<DurableEvent, { readonly type: "findings.reconciled" }>["data"];
type Group = NonNullable<Reconciled["groups"]>[number];
type Mark = NonNullable<Group["marks"]>[number];

/** One review a council asked for, whatever came of it: all of one round, of one tree. */
export interface Review {
  readonly nodeId: string;
  readonly scope: ReadonlyArray<Seg>;
  /** Of the AI that gave it, or was to. */
  readonly vendor: Vendor;
  /** Absent: it gave none. */
  readonly submission?: {
    readonly execId: string;
    /** Whether the port it chose lets the work pass. */
    readonly advances: boolean;
    /** undefined: its port takes another form (takesFindings). */
    readonly review: ReviewV1 | undefined;
    /** Of each of its findings, the companies that found it before, where it may only say it again (findersOf). */
    readonly finders?: ReadonlyArray<ReadonlySet<Vendor>>;
  };
}

/** Where one is: its lines, the file as a whole, or nowhere that can be told. */
type Spot = Span | "file" | "unplaced";

interface Found {
  readonly id: string;
  readonly execId: string;
  readonly vendor: Vendor;
  /** Whose it may be: the company's own, or that of any it may only repeat. */
  readonly voices: ReadonlySet<Vendor>;
  readonly advances: boolean;
  readonly path: string;
  readonly category: Placed["category"];
  readonly severity: ReviewV1["findings"][number]["severity"];
  /** Its words, which only put it in order. */
  readonly said: string;
  readonly spot: Spot;
}
interface Cleared {
  readonly execId: string;
  readonly path: string;
  readonly category: Placed["category"];
  readonly spot: Spot;
}

/** The most groups one event lists, and the kinds in the order they are listed. */
export const LISTED = 100;
export const KINDS = ["contested", "solo", "agreed"] as const;

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** Whether two are of one place in one file; lines meet only lines, and nothing the unplaced. */
const meets = (a: Cleared, b: Cleared): boolean => {
  if (a.path !== b.path || a.spot === "unplaced" || b.spot === "unplaced") return false;
  if (a.spot === "file" || b.spot === "file") return a.spot === b.spot;
  return a.spot.from <= b.spot.to && b.spot.from <= a.spot.to;
};

const gravity = ({ severity }: Found): number => SEVERITIES.indexOf(severity);
const lineOf = ({ spot }: Found, side: keyof Span): number =>
  typeof spot === "string" ? 0 : spot[side];
/** By what they say. One review's that say the same stay as it numbered them: sorts are stable. */
const byPlace = (a: Found, b: Found): number =>
  byText(a.path, b.path) ||
  lineOf(a, "from") - lineOf(b, "from") ||
  lineOf(a, "to") - lineOf(b, "to") ||
  byText(a.category, b.category) ||
  gravity(a) - gravity(b) ||
  byText(a.execId, b.execId) ||
  byText(a.said, b.said);

/**
 * Each finding in one group, one of a review at most. Of a group any two meet, so that A and C
 * are not one for each meeting B; taken in the order they end, short ones find each other before
 * a long one takes their place. Two about a file as a whole may be two things, and stay two.
 */
const grouped = (found: ReadonlyArray<Found>): ReadonlyArray<ReadonlyArray<Found>> => {
  const groups: Array<Array<Found>> = [];
  const byEnd = (a: Found, b: Found) => lineOf(a, "to") - lineOf(b, "to") || byPlace(a, b);
  for (const one of found.toSorted(byEnd)) {
    const group =
      one.spot === "file"
        ? undefined
        : groups.find((members) =>
            members.every(
              (member) =>
                member.execId !== one.execId &&
                member.category === one.category &&
                meets(member, one),
            ),
          );
    if (group === undefined) groups.push([one]);
    else group.push(one);
  }
  return groups.map((members) =>
    members.toSorted((a, b) => gravity(a) - gravity(b) || byPlace(a, b)),
  );
};

/**
 * Sets the reviews of a council against one another (docs/design/m4-council-replay.md §3), by
 * place and category alone; in doubt, two findings stay two. `files` is what the tree they read
 * holds at each path they name; one that is missing there places nothing. It decides nothing,
 * and gives nothing a vote could be made of: silence is neither consent nor dissent.
 */
export const reconcile = (
  reviews: ReadonlyArray<Review>,
  files: ReadonlyMap<string, string>,
): Reconciled => {
  const placers = new Map([...files].map(([path, text]) => [path, placesIn(text)]));
  const placeOf = ({ path, category, lines }: Placed) => {
    const place = placers.get(path);
    const spot: Spot =
      place === undefined ? "unplaced" : lines === null ? "file" : (place(lines) ?? "unplaced");
    return { path, category, spot };
  };
  const found: Array<Found> = [];
  const cleared: Array<Cleared> = [];
  const unread: Array<Review> = [];
  const unstructured: Array<Review> = [];
  for (const one of reviews) {
    const { vendor, submission } = one;
    if (submission === undefined) unread.push(one);
    else if (submission.review === undefined) unstructured.push(one);
    else {
      const { execId, advances, review, finders = [] } = submission;
      for (const [number, finding] of review.findings.entries()) {
        const { severity, claim, evidence } = finding;
        const said = JSON.stringify([claim, evidence]);
        const id = `${execId}#${number}`;
        const voices = new Set([vendor, ...(finders[number] ?? [])]);
        found.push({ id, execId, vendor, voices, advances, severity, said, ...placeOf(finding) });
      }
      for (const place of review.cleared) cleared.push({ execId, ...placeOf(place) });
    }
  }

  /** Whether one company may have found it all: what is said again for it is no second one's word. */
  const isOfOne = ([first, ...others]: ReadonlyArray<Found>): boolean =>
    [...first!.voices].some((vendor) => others.every(({ voices }) => voices.has(vendor)));
  const kindOf = (members: ReadonlyArray<Found>): Group["kind"] =>
    members.some((one) =>
      cleared.some(
        (by) => by.execId !== one.execId && by.category === one.category && meets(by, one),
      ),
    )
      ? "contested"
      : isOfOne(members)
        ? "solo"
        : "agreed";
  const marksOf = (members: ReadonlyArray<Found>): ReadonlyArray<Mark> => {
    const is: Readonly<Record<Mark, boolean>> = {
      near: members.some((one) =>
        found.some(
          (other) =>
            other !== one &&
            (other.category !== one.category || one.spot === "file") &&
            meets(other, one),
        ),
      ),
      same_vendor: members.length > 1 && new Set(members.map(({ vendor }) => vendor)).size === 1,
      verdict_mismatch: members.some((one) => one.severity === "blocker" && one.advances),
      unplaced: members.some(({ spot }) => spot === "unplaced"),
    };
    return (Object.keys(is) as ReadonlyArray<Mark>).filter((mark) => is[mark]);
  };

  // The gravest first, so that those the list has no room for weigh least, then by place.
  const groups = grouped(found)
    .map((members) => ({ kind: kindOf(members), members }))
    .toSorted(
      (a, b) =>
        gravity(a.members[0]!) - gravity(b.members[0]!) ||
        KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) ||
        byPlace(a.members[0]!, b.members[0]!),
    );
  const headsOf = (kind: Group["kind"]) =>
    groups.flatMap((group) => (group.kind === kind ? [group.members[0]!.id] : []));
  const refs = (those: ReadonlyArray<Review>) =>
    those
      .toSorted((a, b) => byText(nodeKey(a.scope, a.nodeId), nodeKey(b.scope, b.nodeId)))
      .map(({ nodeId, scope }) => ({ nodeId, scope }));
  return {
    v: 1,
    agreed: headsOf("agreed"),
    solo: headsOf("solo"),
    contested: headsOf("contested"),
    groups: groups.slice(0, LISTED).map(({ kind, members }) => {
      const marks = marksOf(members);
      return {
        kind,
        members: members.map(({ id }) => id),
        ...(marks.length === 0 ? {} : { marks }),
      };
    }),
    ...(groups.length > LISTED ? { more: groups.length - LISTED } : {}),
    unread: refs(unread),
    unstructured: refs(unstructured),
  };
};
