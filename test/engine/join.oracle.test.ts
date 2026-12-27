import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import fc from "fast-check";
import { loop, map, par, seq, step } from "../../src/ir/dsl.ts";
import type { Seg } from "../../src/schema/types.ts";
import { crashed, type Draft, movesOf, ran, tool } from "../support/hand-log.ts";

/*
 * W0c join law (docs/design/m2-w0c-engine.md §3-5, §3-6, D5; Codex audit 2026-12-20 B2
 * and B3): how a par or a map of three members inside a loop that repeats on fail
 * proceeds, for generated member results (not started, running, or ended on a port or a
 * stop), join modes, member orders and concurrency, against a model that only counts.
 *
 * Limits: three members of one tool each; ties between stops go to the smaller node id,
 * and within one node (a map's items) a crash comes before an inconclusive.
 */

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

const RESULTS = [
  "unstarted",
  "running",
  "pass",
  "fail",
  "reject",
  "inconclusive",
  "crash",
] as const;
type Result = (typeof RESULTS)[number];
const NAMES = ["a", "b", "c"] as const;

interface JoinHistory {
  readonly container: "par" | "map";
  readonly join: "all" | "allSettled" | "unopposed" | "any" | "quorum";
  readonly serial: boolean;
  /** Results by member name (par branch a/b/c, or map key a/b/c). */
  readonly results: Readonly<Record<(typeof NAMES)[number], Result>>;
  /** Member order: the par's branch order, or the map's key order. */
  readonly order: ReadonlyArray<(typeof NAMES)[number]>;
  /** Record join.resolved when the par has nothing left to run or start. */
  readonly joined: boolean;
}

const historyArb: fc.Arbitrary<JoinHistory> = fc.record({
  container: fc.constantFrom("par" as const, "map" as const),
  join: fc.constantFrom(
    "all" as const,
    "allSettled" as const,
    "unopposed" as const,
    "any" as const,
    "quorum" as const,
  ),
  serial: fc.boolean(),
  results: fc.record({
    a: fc.constantFrom(...RESULTS),
    b: fc.constantFrom(...RESULTS),
    c: fc.constantFrom(...RESULTS),
  }),
  order: fc.shuffledSubarray([...NAMES], { minLength: 3, maxLength: 3 }),
  joined: fc.boolean(),
});

const nodeOf = (h: JoinHistory, name: string) => (h.container === "par" ? `p${name}` : "t");
const ended = (r: Result) => r !== "unstarted" && r !== "running";

/** The members decide may move now, in member order (§3-5 rule 5; a map has no early end). */
const movable = (h: JoinHistory): ReadonlyArray<(typeof NAMES)[number]> => {
  const rs = h.order.map((n) => h.results[n]);
  const wins = rs.filter((r) => r === "pass").length;
  const losses = rs.filter((r) => ended(r) && r !== "pass").length;
  const need = h.join === "quorum" ? 2 : 1;
  // M4-1a (§18-4 N1): `fail` goes round the loop, but a stop or `reject`, which no edge
  // leaves by, ends the run; so a concurrent join is lost early only once one of those is in.
  const settled = h.serial || rs.some((r) => ended(r) && r !== "pass" && r !== "fail");
  const decided =
    h.container === "par" &&
    (h.join === "all"
      ? losses > 0 && settled
      : h.join === "allSettled" || h.join === "unopposed"
        ? false
        : wins >= need || (losses > rs.length - need && settled));
  // M4-1b (§3-5 rule 5): a decided join cancels what still runs, so nothing in it moves.
  return decided ? [] : h.order.filter((n) => !ended(h.results[n]));
};

/** The model: the moves decide owes, by counting results only. */
const expectedMoves = (h: JoinHistory): ReadonlyArray<string> => {
  const live = movable(h);
  if (live.length > 0) {
    const moves = live.map((n) =>
      h.results[n] === "running" ? `resume ${nodeOf(h, n)}` : `start ${nodeOf(h, n)}`,
    );
    return h.serial ? moves.slice(0, 1) : moves;
  }
  const cancelled = h.order.filter((n) => h.results[n] === "running");
  if (h.container === "par" && !h.joined) {
    return [["join", ...cancelled.map((n) => `cancels ${nodeOf(h, n)}`)].join(" ")];
  }
  const rs = NAMES.map((n) => ({ node: nodeOf(h, n), r: h.results[n] }));
  const wins = rs.filter((x) => x.r === "pass").length;
  const need = h.container === "map" || h.join === "all" ? 3 : h.join === "quorum" ? 2 : 1;
  const failed = rs.some((x) => ended(x.r) && x.r !== "pass");
  // A no counts for more than a yes there, and for more than a stop.
  const opposed =
    h.container === "par" &&
    h.join === "unopposed" &&
    rs.some(({ r }) => r === "fail" || r === "reject");
  if (
    h.container === "map" || h.join === "all" ? !failed && wins === 3 : wins >= need && !opposed
  ) {
    return ["proceed"];
  }
  const stops = (opposed ? [] : rs)
    .filter((x) => x.r === "crash" || x.r === "inconclusive")
    .toSorted((x, y) =>
      x.node !== y.node ? (x.node < y.node ? -1 : 1) : x.r === "crash" ? -1 : 1,
    );
  // D4: a check that cannot judge fails as check_inconclusive.
  if (stops.length > 0) return [`fail:${stops[0]!.r === "crash" ? "crash" : "check_inconclusive"}`];
  if (rs.some((x) => x.r === "reject")) return ["fail:refusal"];
  return ["repeat"];
};

const L1: Seg = { kind: "loop", node: "L", iteration: 1, humanRound: 0 };

const drafts = (h: JoinHistory): ReadonlyArray<Draft> => {
  const scopeOf = (n: string): ReadonlyArray<Seg> =>
    h.container === "par"
      ? [L1, { kind: "par", node: "P", branch: n }]
      : [L1, { kind: "map", node: "M", key: n }];
  const events: Array<Draft> = [{ type: "loop.iteration.started", scope: [L1] }];
  if (h.container === "map") {
    events.push({ type: "map.expanded", scope: [L1], nodeId: "M", data: { keys: h.order } });
  }
  for (const n of h.order) {
    const r = h.results[n];
    const node = nodeOf(h, n);
    if (r === "running") {
      events.push({ type: "node.queued", scope: scopeOf(n), nodeId: node });
      events.push({ type: "node.started", scope: scopeOf(n), nodeId: node });
    } else if (r === "crash") events.push(...crashed(node, scopeOf(n)));
    else if (r !== "unstarted") events.push(...ran(node, scopeOf(n), r));
  }
  if (h.container === "par" && h.joined && movable(h).length === 0) {
    for (const n of h.order.filter((x) => h.results[x] === "running")) {
      const at = { scope: scopeOf(n), nodeId: nodeOf(h, n) };
      events.push({ type: "node.failed", ...at, data: { failure: "cancelled" } });
    }
    events.push({ type: "join.resolved", scope: [L1], nodeId: "P", data: { port: h.join } });
  }
  return events;
};

oracleProperty({
  id: "join-decides-by-results-not-order",
  law: {
    statement:
      "For a par or a map of three members inside a loop that repeats on fail, decide moves the members it still may, in member order (all of them when concurrent, the first when serial): every member running or not yet started, unless the join is already decided (an all-join by any loss; an any or quorum:2 join by enough wins or too many losses; a concurrent one by losses only once one of them is a stop or a port no edge leaves by; never an allSettled or unopposed join or a map). Once decided, or with nothing left to run, a par records its join after cancelling every running member in the same append, and then the run moves on only when enough members passed (all, map: every one; quorum: 2; any, allSettled: 1; unopposed: 1, and none ended on a failing port); otherwise it fails on a stop (crash, check_inconclusive; not where a failing port opposed an unopposed join) before an unwired failure (reject, refusal), and only with nothing but wired failures does the loop repeat, whatever the member order; a cancelled member decides nothing.",
    authority:
      "docs/design/m4-parallel.md; docs/design/m2-w0c-engine.md §3-5 (join table, rules 1, 2 and 5), §3-6, D5; Codex audit 2026-12-20 B2 and B3; ledger 2026-12-19-w0b §18-4 N1",
    limits:
      "Three members of one tool each; a map's members are its items, one key each; join.resolved is recorded only once the join is decided or nothing is left to run.",
  },
  histories: { arbitrary: historyArb, runs: 500, fixedSeeds: [20261220] },
  model: expectedMoves,
  driver: async (h, observe) => {
    const members = Object.fromEntries(h.order.map((n) => [n, step(tool(`p${n}`))]));
    const inner =
      h.container === "par"
        ? par(
            members,
            h.join === "quorum"
              ? { id: "P", join: "quorum", quorum: 2, ...(h.serial ? { maxConcurrent: 1 } : {}) }
              : { id: "P", join: h.join, ...(h.serial ? { maxConcurrent: 1 } : {}) },
          )
        : map({ sourceId: "files" }, step(tool("t")), {
            id: "M",
            keySelectorId: "path",
            maxItems: 4,
            ...(h.serial ? { maxConcurrent: 1 } : {}),
          });
    const flow = loop(
      { id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 1 },
      seq(inner, step(tool("after"))),
      { repeatOn: ["fail"] },
    );
    const { moves } = await movesOf(flow, drafts(h));
    observe(
      "moves",
      moves.map((d) => {
        if (d._tag === "StartTool") return `start ${d.at.nodeId}`;
        if (d._tag === "Resume") return `resume ${d.at.nodeId}`;
        if (d._tag !== "Emit") return d._tag;
        const last = d.drafts.at(-1)!;
        if (last.type === "join.resolved") {
          const before = d.drafts.slice(0, -1);
          return [
            "join",
            ...before.map((x) =>
              x.type === "node.failed" && x.data.failure === "cancelled"
                ? `cancels ${x.nodeId}`
                : x.type,
            ),
          ].join(" ");
        }
        if (last.type === "run.failed") return `fail:${last.data.failure}`;
        if (last.type === "loop.iteration.started") return "repeat";
        return d.drafts.some((x) => x.type === "edge.traversed" && x.data.toNodeId === "after")
          ? "proceed"
          : JSON.stringify(d);
      }),
    );
  },
  check: (_h, trace, expected) =>
    differs("moves", "join-moves", valueAt(trace, "moves"), expected) ?? pass,
  owns: [
    "src/engine/join.ts#joinDecided",
    "src/engine/join.ts#parExits",
    "src/engine/join.ts#mapExits",
  ],
});
