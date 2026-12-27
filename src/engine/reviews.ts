import { type ReviewV1, SEVERITIES, takesFindings } from "../ir/findings.ts";
import { PREEXISTING } from "../ir/expand-review.ts";
import { isAdvancingPort } from "../ir/ports.ts";
import { reviewIn } from "../ir/review-in.ts";
import type { Cast, GraphIR, NodeIR } from "../ir/types.ts";
import { isStaleScope, nodeKey } from "../reducer/reduce-run.ts";
import type { RunState } from "../reducer/types.ts";
import type { DurableEvent, EventDraft, Seg } from "../schema/types.ts";
import { bindingOf } from "./cut.ts";
import type { Plan } from "./plan.ts";
import { containerKey, type RegionIndex } from "./region.ts";
import { KINDS, LISTED, reconcile, type Review } from "./reconcile.ts";
import { type closedByOthers, findersOf, type unresolvedAt } from "./prior.ts";
import type { ComparedFindings } from "./services.ts";
import { type EngineState, traversalKey } from "./trail.ts";
import { acrossRounds, beside, inOrder, itemGone, treeFor } from "./tree.ts";

/*
 * The councils of a run, out of its log (docs/design/m4-council-replay.md §3): which reviews one
 * that joins had, and what all of them found, for a Gate and for the next AI. Pure.
 */

type Scope = ReadonlyArray<Seg>;
type Region = NonNullable<ReturnType<RegionIndex["regions"]["get"]>>;
type Reconciled = ReturnType<typeof reconcile>;
type AiNode = Extract<NodeIR, { readonly kind: "ai" }>;
type Joined = { readonly scope: Scope; readonly nodeId: string };

/** What findingsNow and comparedFor read. */
export const FINDINGS: ReadonlySet<DurableEvent["type"]> = new Set([
  "exec.sealing",
  "findings.reconciled",
  "map.expanded",
  "run.created",
]);

/** Whether the run recorded review settings: with none, nothing is made or told of its reviews. */
export const isReviewed = ([first]: ReadonlyArray<EventDraft>): boolean =>
  first?.type === "run.created" && first.data.review !== undefined;

/** The reviews of the main line that `parId` is the nearest par of. */
const seatsOf = ({ ir, index }: Pick<Plan, "ir" | "index">, parId: string): ReadonlyArray<AiNode> =>
  Object.values(ir.nodes).flatMap((node) => {
    if (node.kind !== "ai" || node.station !== "council_room") return [];
    let region = index.regions.get(index.innermost.get(node.id)!);
    while (region !== undefined && region.container?.kind !== "par")
      region = region.holder === null ? undefined : index.regions.get(region.holder);
    return region?.container?.id === parId && !region.shadow ? [node] : [];
  });

const isPreexisting = ({ finding }: { readonly finding: ReviewV1["findings"][number] }): boolean =>
  finding.origin === "preexisting";

/**
 * The scopes a region has below `at`, by the `regions` on the way to it, outermost first: one for
 * each item of a map there, and of a loop the round that is on. One that never opened has no
 * segment, for nobody knows its items.
 */
const openedAt = (
  { run, trail }: EngineState,
  at: Scope,
  regions: ReadonlyArray<Region>,
): ReadonlyArray<Scope> =>
  regions.reduce<ReadonlyArray<Scope>>(
    (scopes, { container, branch }) =>
      scopes.flatMap((scope): ReadonlyArray<Scope> => {
        const { kind, id } = container!;
        if (kind === "par") return [[...scope, { kind, node: id, branch: branch! }]];
        const key = nodeKey(scope, id);
        if (kind === "map")
          return (
            trail.mapKeys[key]?.map((item) => [...scope, { kind, node: id, key: item }]) ?? [scope]
          );
        const loop = run.loops[key];
        if (loop === undefined) return [scope];
        const { iteration, humanRound } = loop;
        return [[...scope, { kind, node: id, iteration, humanRound }]];
      }),
    [at],
  );

/** The regions from the branch of the par `parId` down to `region`, if it is in one, of the main line. */
const wayFrom = (
  { regions }: Plan["index"],
  parId: string,
  region: string,
): ReadonlyArray<Region> | undefined => {
  const way: Array<Region> = [];
  for (let key: string | null = region; key !== null;) {
    const one: Region = regions.get(key)!;
    if (one.container === null || one.shadow) return undefined;
    way.unshift(one);
    if (one.container.kind === "par" && one.container.id === parId) return way;
    key = one.holder;
  }
  return undefined;
};

/**
 * The councils that end with the par at `at`: its own, if it is one, and those in its branches
 * that have not joined, even one that never began. One in a par that joined was told of then.
 */
export const councilsUnder = (
  plan: Plan,
  state: EngineState,
  at: Joined,
): ReadonlyArray<Joined> => {
  const isJoined = (scope: Scope, parId: string) =>
    state.trail.joined[nodeKey(scope, parId)] !== undefined;
  const inside = Object.keys(plan.ir.pars).flatMap((nodeId) => {
    const holder = plan.index.holderOf.get(containerKey("par", nodeId))!;
    const way = seatsOf(plan, nodeId).length > 0 && wayFrom(plan.index, at.nodeId, holder);
    if (!way) return [];
    return openedAt(state, at.scope, way).flatMap((scope) => {
      const isOver =
        isJoined(scope, nodeId) ||
        scope.some((seg, i) => seg.kind === "par" && isJoined(scope.slice(0, i), seg.node));
      return isOver ? [] : [{ scope, nodeId }];
    });
  });
  return seatsOf(plan, at.nodeId).length > 0 ? [at, ...inside] : inside;
};

/** What reviewsOf reads. */
export const REVIEWED: ReadonlyArray<DurableEvent["type"]> = [
  "edge.traversed",
  "exec.sealed",
  "exec.sealing",
  "join.resolved",
  "node.started",
];

/** The execution of each node that began last, by its key. */
export const begunIn = (log: ReadonlyArray<DurableEvent>): ReadonlyMap<string, string> =>
  new Map(
    log.flatMap(({ type, scope, nodeId, execId }) =>
      type === "node.started" && execId !== undefined ? [[nodeKey(scope, nodeId!), execId]] : [],
    ),
  );

/** What each of `execIds` submitted, and the tree it read: the one in force as it began. */
export const givenBy = (
  plan: Plan,
  log: ReadonlyArray<DurableEvent>,
  execIds: ReadonlySet<string | null>,
) => {
  const trees = new Map<string, string>();
  const submitted = new Map<string, { readonly port: string; readonly output: unknown }>();
  const joined: Record<string, string> = {};
  const traversed: Record<string, true> = {};
  const sealed: Record<string, EngineState["trail"]["sealed"][string]> = {};
  for (const e of log) {
    const { scope, nodeId, execId, seq } = e;
    if (e.type === "join.resolved") joined[nodeKey(scope, nodeId!)] = e.data.port;
    if (e.type === "edge.traversed") traversed[traversalKey(scope, e.data.edgeId)] = true;
    if (execId === undefined) continue;
    if (e.type === "exec.sealed" && e.data.treeSha !== undefined)
      sealed[execId] = { scope, nodeId: nodeId!, treeSha: e.data.treeSha, seq };
    if (!execIds.has(execId)) continue;
    if (e.type === "node.started")
      trees.set(execId, treeFor(plan, { trail: { joined, traversed, sealed } }, scope, "work"));
    if (e.type === "exec.sealing") submitted.set(execId, e.data);
  }
  return { trees, submitted };
};

/** What `execId` of `node` said, as the reviews are set against each other by it. */
export const submissionOf = (
  node: AiNode,
  execId: string,
  { port, output }: { readonly port: string; readonly output: unknown },
  foundBy: ReturnType<typeof findersOf>,
): NonNullable<Review["submission"]> => {
  const review = takesFindings(node.portJsonSchemas[port]) ? reviewIn(output) : undefined;
  const finders = review?.findings.map((_, number) => foundBy(`${execId}#${number}`));
  return {
    execId,
    advances: isAdvancingPort(port),
    review,
    ...(finders === undefined ? {} : { finders }),
  };
};

/** Reviews of the same thing: only these are set against each other. */
interface Peers {
  /** The tree they read; undefined, of those that gave none. */
  readonly tree: string | undefined;
  readonly reviews: ReadonlyArray<Review>;
}

/**
 * The reviews of each of `councils` as the run is at `state`: every one that was due, in each
 * item of a map within the council. They are together only if they read the same tree and, there,
 * the same item; those that gave none, one that never began too, are by themselves.
 */
export const reviewsOf = (
  plan: Plan,
  cast: Cast,
  state: EngineState,
  log: ReadonlyArray<DurableEvent>,
  councils: ReadonlyArray<Joined>,
): ReadonlyArray<Joined & { readonly peers: ReadonlyArray<Peers> }> => {
  const { ir, index } = plan;
  const due = councils.map((council) => ({
    council,
    seats: seatsOf(plan, council.nodeId).flatMap((node) =>
      openedAt(
        state,
        council.scope,
        wayFrom(index, council.nodeId, index.innermost.get(node.id)!)!,
      ).map((scope) => ({ node, scope, view: state.run.nodes[nodeKey(scope, node.id)] })),
    ),
  }));
  const { trees, submitted } = givenBy(
    plan,
    log,
    new Set(due.flatMap(({ seats }) => seats.map(({ view }) => view?.execId ?? null))),
  );
  const begun = begunIn(log);
  const foundBy = findersOf(plan, cast, state);
  return due.map(({ council, seats }) => {
    const peers = new Map<string, { tree: string | undefined; reviews: Array<Review> }>();
    for (const { node, scope, view } of seats) {
      const execId = view?.status === "completed" ? view.execId : null;
      const said = execId === null ? undefined : submitted.get(execId);
      const place = { nodeId: node.id, scope };
      const ranOn = bindingOf(state, cast, node, begun.get(nodeKey(scope, node.id)) ?? "");
      const { vendor } = ranOn ?? cast[node.role]!;
      const isGiven = execId !== null && said !== undefined;
      const tree = isGiven ? trees.get(execId) : undefined;
      const review: Review = !isGiven
        ? { ...place, vendor }
        : { ...place, vendor, submission: submissionOf(node, execId, said, foundBy) };
      // Two maps of the same source give the same items.
      const items = scope.flatMap((seg) => {
        if (seg.kind !== "map") return [];
        const { sourceId, keySelectorId } = ir.maps[seg.node]!;
        return [[sourceId, keySelectorId, seg.key]];
      });
      const key = isGiven ? JSON.stringify([tree, items]) : "";
      const group = peers.get(key) ?? { tree, reviews: [] };
      group.reviews.push(review);
      peers.set(key, group);
    }
    return { ...council, peers: [...peers.values()] };
  });
};

/**
 * The councils a Gate at `scope` stands in the midst of, in a par that runs in turn: they have
 * not joined, so the log says nothing of them yet, but some of their reviews have begun.
 */
export const councilsAround = (
  plan: Plan,
  state: EngineState,
  scope: Scope,
): ReadonlyArray<Joined> => {
  const open = scope.findIndex(
    (seg, i) =>
      seg.kind === "par" && state.trail.joined[nodeKey(scope.slice(0, i), seg.node)] === undefined,
  );
  if (open < 0) return [];
  const councils = councilsUnder(plan, state, {
    scope: scope.slice(0, open),
    nodeId: scope[open]!.node,
  });
  return councils.filter((council) =>
    seatsOf(plan, council.nodeId).some((node) =>
      openedAt(
        state,
        council.scope,
        wayFrom(plan.index, council.nodeId, plan.index.innermost.get(node.id)!)!,
      ).some((one) => state.run.nodes[nodeKey(one, node.id)] !== undefined),
    ),
  );
};

/** The files those reviews speak of. */
export const pathsIn = (reviews: ReadonlyArray<Review>): ReadonlyArray<string> => [
  ...new Set(
    reviews.flatMap(({ submission }) => {
      const { findings = [], cleared = [] } = submission?.review ?? {};
      return [...findings, ...cleared].map(({ path }) => path);
    }),
  ),
];

/** Each finding in words, by its id, out of the log. */
export const wordsOf = (log: ReadonlyArray<EventDraft>) => {
  const sealing = new Map(
    log.flatMap((e) => (e.type === "exec.sealing" ? [[e.execId!, e] as const] : [])),
  );
  const words = new Map<string, ReviewV1 | undefined>();
  return (id: string) => {
    const cut = id.lastIndexOf("#");
    const number = Number(id.slice(cut + 1));
    const execId = id.slice(0, cut);
    const said = sealing.get(execId);
    if (!words.has(execId)) words.set(execId, reviewIn(said?.data.output));
    const finding = words.get(execId)?.findings[number];
    return said === undefined || finding === undefined
      ? undefined
      : { nodeId: said.nodeId!, scope: said.scope, number, finding };
  };
};

/**
 * Several reconciliations as one, the gravest findings first: none is dropped, and what the
 * list of groups has no room for is counted and still among the ids.
 */
export const merged = (
  parts: ReadonlyArray<Reconciled>,
  log: ReadonlyArray<EventDraft>,
): Reconciled => {
  const wordOf = wordsOf(log);
  const gravity = (id: string): number => {
    const word = wordOf(id);
    return word === undefined ? 0 : SEVERITIES.indexOf(word.finding.severity);
  };
  const ids = (kind: (typeof KINDS)[number]) =>
    parts.flatMap((part) => part[kind]).toSorted((a, b) => gravity(a) - gravity(b));
  const groups = parts
    .flatMap((part) => part.groups ?? [])
    .toSorted(
      (a, b) =>
        gravity(a.members[0]!) - gravity(b.members[0]!) ||
        KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind),
    );
  const [agreed, solo, contested] = [ids("agreed"), ids("solo"), ids("contested")];
  const listed = groups.slice(0, LISTED);
  const more = agreed.length + solo.length + contested.length - listed.length;
  return {
    v: 1,
    agreed,
    solo,
    contested,
    groups: listed,
    ...(more === 0 ? {} : { more }),
    unread: parts.flatMap((part) => part.unread ?? []),
    unstructured: parts.flatMap((part) => part.unstructured ?? []),
  };
};

/** Whether two scopes of one council may be of the same place: a map that never opened has no item in one. */
const mayMeet = (a: Scope, b: Scope): boolean =>
  a.every((seg) =>
    b.every(
      (other) =>
        seg.kind !== "map" ||
        other.kind !== "map" ||
        seg.node !== other.node ||
        seg.key === other.key,
    ),
  );

/** The last word of each council (only those of the main line have any) that `isHeard`, all as one; undefined, of none. */
const lastWords = (
  ir: GraphIR,
  log: ReadonlyArray<EventDraft>,
  isHeard: (scope: Scope) => boolean,
): ReadonlyArray<Joined & { readonly data: Reconciled }> => {
  const last = new Map<string, Joined & { readonly data: Reconciled }>();
  if (!isReviewed(log)) return [];
  for (const { scope, nodeId, type, data } of log) {
    if (nodeId === undefined || !isHeard(scope)) continue;
    if (type === "map.expanded")
      for (const [key, { scope: from }] of last)
        if (itemGone(from, nodeId, scope, data.keys)) last.delete(key);
    if (type === "findings.reconciled") {
      for (const [key, old] of last)
        if (old.nodeId === nodeId && mayMeet(old.scope, scope)) last.delete(key);
      last.set(acrossRounds(scope, nodeId), { scope, nodeId, data });
    }
  }
  return inOrder(ir, [...last.values()]);
};

const latest = (...[ir, log, isHeard]: Parameters<typeof lastWords>): Reconciled | undefined => {
  const parts = lastWords(ir, log, isHeard).map(({ data }) => data);
  return parts.length === 0 ? undefined : merged(parts, log);
};

/** The councils findingsNow speaks of, with those `around` the Gate. */
export const councilsNow = (
  ir: GraphIR,
  run: RunState,
  log: ReadonlyArray<EventDraft>,
  around: ReadonlyArray<Joined>,
): ReadonlyArray<Joined> => {
  const data = { agreed: [], solo: [], contested: [] };
  const open = around.map((at) => ({ type: "findings.reconciled", ...at, data }) as const);
  return lastWords(ir, [...log, ...open], (scope) => !isStaleScope(run, scope));
};

/** What the councils of the round that is on found, for a Gate. */
export const findingsNow = (
  ir: GraphIR,
  run: RunState,
  log: ReadonlyArray<EventDraft>,
): Reconciled | undefined => latest(ir, log, (scope) => !isStaleScope(run, scope));

/**
 * `found`, with those of `reviews` that have open findings and no word in the round that is on;
 * something to tell, too, where another company ended a finding and no council was there.
 */
export const withUnheard = (
  found: Reconciled | undefined,
  reviews: ReturnType<typeof unresolvedAt>,
  closed: ReturnType<typeof closedByOthers>,
): Reconciled | undefined => {
  const keyOf = ({ scope, nodeId }: Joined) => acrossRounds(scope, nodeId);
  const { unread = [], unstructured = [] } = found ?? {};
  const known = new Set([...unread, ...unstructured].map(keyOf));
  const more = reviews.flatMap(({ nodeId, scope, open }) =>
    open.some(({ state }) => state === "lost") && !known.has(keyOf({ scope, nodeId }))
      ? [{ nodeId, scope }]
      : [],
  );
  return more.length === 0 && (found !== undefined || closed.length === 0)
    ? found
    : {
        ...(found ?? { v: 1, agreed: [], solo: [], contested: [], groups: [], unstructured }),
        unread: [...unread, ...more],
      };
};

/** What the councils before an AI at `reader` found, in words; undefined, if nothing. */
export const comparedFor = (
  ir: GraphIR,
  log: ReadonlyArray<EventDraft>,
  reader: Scope,
): ComparedFindings | undefined => {
  const found = latest(ir, log, (scope) => !beside(scope, reader));
  if (found === undefined) return undefined;
  const wordOf = wordsOf(log);
  const { groups = [], more, unread = [], unstructured = [] } = found;
  if (groups.length + unread.length + unstructured.length === 0) return undefined;
  const [first] = log;
  const { preexisting = PREEXISTING } =
    first?.type === "run.created" ? (first.data.review ?? {}) : {};
  const told = groups.map(({ members, ...group }) => ({
    ...group,
    members: members.flatMap((id) => wordOf(id) ?? []),
  }));
  const isOld = told.some(({ members }) => members.some(isPreexisting));
  return {
    groups: told,
    ...(isOld ? { preexisting } : {}),
    ...(more === undefined ? {} : { more }),
    unread,
    unstructured,
  };
};
