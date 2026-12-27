import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { decide, type Decision } from "../../src/engine/decide.ts";
import { planOf } from "../../src/engine/plan.ts";
import { foldEvents } from "../../src/engine/trail.ts";
import {
  accountsOf,
  sinceOf,
  stopOf,
  type Turn,
  turnsOf,
  untold,
  waitingOf,
} from "../../src/engine/turn.ts";
import { compileGraph, on, par, shadow, step } from "../../src/ir/dsl.ts";
import type { Cast, Flow, RoleBinding, StepDef } from "../../src/ir/types.ts";
import { verify } from "../../src/ir/verify.ts";
import type { Standing } from "../../src/quota/choose.ts";
import { nodeKey } from "../../src/reducer/reduce-run.ts";
import type { RunHeld } from "../../src/schema/types.ts";
import { type Draft, ENV } from "../support/hand-log.ts";
import { stamp } from "../reducer/histories.ts";
import { customAi, customTool } from "../support/sim-plans.ts";

/* Whose turn it is, and what the log is told of the rest (docs/design/m4-quota-switch.md §2). */

const MINUTE = 60_000;
const QUOTA = { switchAfterMs: 15 * MINUTE, waitUpToMs: 60 * MINUTE, onMissing: "proceed" };
const bind = (vendor: string, cli: string, accountId: string, fallback?: RoleBinding) =>
  ({ vendor, cli, accountId, model: `m-${accountId}`, fallback }) as RoleBinding;
const G = bind("openai", "codex", "g");
const Y2 = bind("google", "agy", "y2");
const CAST: Cast = {
  "@two": bind("anthropic", "claude", "c", G),
  "@agy": bind("google", "agy", "y"),
  "@agys": bind("google", "agy", "y", Y2),
  "@g": G,
  // The names of c's account and g's, each with the other company.
  "@mixed": bind("anthropic", "claude", "g", bind("openai", "codex", "c")),
  "@late": bind("anthropic", "claude", "c", bind("google", "agy", "y")),
  // Two models of one account.
  "@same": { ...G, fallback: { ...G, model: "m-mini" } },
};
const ai = (id: string, role: string) =>
  step({ ...customAi(id, role as "@two"), workspace: "readonly" } as StepDef);

type Cut = { drafts?: ReadonlyArray<Draft> } & {
  at?: number;
  resumeAt?: number;
  who?: RoleBinding;
  id?: string;
  why?: string;
};
const cutOf = ({ at = 0, resumeAt, who = CAST["@agy"]!, id = "x", why }: Cut, i: number) => {
  const ids = { scope: [], nodeId: id, execId: `${id}${i}`, ts: at };
  const { vendor, accountId, model } = who;
  const quota = { vendor, accountId, model, why: why ?? "quota_exhausted", resumeAt };
  return [
    { type: "node.queued", ...ids, data: {} },
    { type: "node.started", ...ids, data: {} },
    { type: "node.failed", ...ids, data: { failure: why ?? "quota_exhausted", quota } },
  ] as ReadonlyArray<Draft>;
};
const HELD = { type: "run.held", scope: [], data: { mode: "suspended", parts: [] } } as const;

const world = async (
  flow: Flow,
  cuts: ReadonlyArray<Cut | typeof HELD> = [],
  { quota = true }: { quota?: boolean } = {},
) => {
  const ir = await Effect.runPromise(compileGraph(flow));
  const plan = planOf(ir, "p", ENV)!;
  const drafts: ReadonlyArray<Draft> = [
    { type: "run.created", scope: [], data: { graph: {}, ...(quota ? { quota: QUOTA } : {}) } },
    { type: "run.started", scope: [], data: {} },
    ...cuts.flatMap((c, i) => ("type" in c ? [c as Draft] : (c.drafts ?? cutOf(c, i)))),
  ];
  const log = stamp(drafts as never).map((e, i) => ({
    ...e,
    ts: (drafts[i] as { ts?: number }).ts ?? 0,
  }));
  const state = foldEvents("r", log);
  const list = decide(plan, state);
  const turns = (
    stand: Record<string, Standing> = {},
    { now = 0, since = new Map<string, number>() } = {},
  ) => {
    const standings = new Map(
      [...accountsOf(plan, CAST, list)].map(([key, b]) => [key, stand[b.accountId] ?? "go"]),
    );
    return turnsOf(plan, CAST, state, list, { standings, since, now })!;
  };
  return { plan, state, list, turns };
};
const said = (turns: ReadonlyArray<Turn>) =>
  turns.map((t) =>
    t._tag === "go"
      ? `go ${t.binding.accountId}`
      : `${t._tag} ${t.part.vendor} ${t.part.why} ${t.part.resumeAt}`,
  );
const till = (resumeAt: number): Standing => ({ why: "reserve", resumeAt });

describe("turnsOf", () => {
  it("chooses nothing in a run without settings", async () => {
    const w = await world(ai("x", "@two"), [], { quota: false });
    expect(w.turns()).toEqual([]);
  });

  it("asks of every account once, a ring of fallbacks too, and needs an answer for each", async () => {
    const flow = par({ a: ai("a", "@two"), b: ai("b", "@late") }, { id: "P", join: "all" });
    const { plan, state, list } = await world(flow);
    const asked = accountsOf(plan, CAST, list);
    expect([...asked.values()].map((b) => b.accountId)).toEqual(["c", "g", "y"]);
    const ring = { ...bind("anthropic", "claude", "c") } as { fallback?: unknown };
    ring.fallback = ring;
    const cast = { ...CAST, "@two": ring as RoleBinding, "@late": ring as RoleBinding };
    expect(accountsOf(plan, cast, list).size).toBe(1);
    // No more than an event has numbers for.
    const chain = Array.from({ length: 17 }, (_, i) => `n${i}`).reduceRight<
      RoleBinding | undefined
    >((next, id) => bind("openai", "codex", id, next), undefined)!;
    const long = { ...CAST, "@two": chain, "@late": chain };
    expect([...accountsOf(plan, long, list).values()].at(-1)?.accountId).toBe("n15");
    const standings = new Map([...asked.keys()].slice(1).map((key) => [key, "go" as const]));
    const at = { standings, since: new Map(), now: 0 };
    expect(turnsOf(plan, CAST, state, list, at)).toBe(undefined);
  });

  it("goes by the cuts of the account, whichever node they were of", async () => {
    const c = CAST["@two"]!;
    const flow = par({ a: ai("x", "@two"), b: ai("y", "@two") }, { id: "P", join: "all" });
    const branch = (b: string) => [{ kind: "par", node: "P", branch: b }] as const;
    const w = await world(flow, []);
    expect(said(w.turns())).toEqual(["go c", "go c"]);
    // A log of the first one's cut, told by hand: it holds the second one back too.
    const [q, s, f] = cutOf({ who: c, resumeAt: 40 * MINUTE }, 1);
    const log = [q!, s!, f!].map((d) => ({ ...d, scope: branch("a") }));
    const state = log.reduce((all, d) => [...all, d], [
      { type: "run.created", scope: [], data: { graph: {}, quota: QUOTA } },
      { type: "run.started", scope: [], data: {} },
    ] as Array<Draft>);
    const folded = foldEvents("r", stamp(state as never));
    const list = decide(w.plan, folded);
    const standings = new Map([...accountsOf(w.plan, CAST, list).keys()].map((k) => [k, "go"]));
    const at = { standings: standings as never, since: new Map(), now: 0 };
    expect(said(turnsOf(w.plan, CAST, folded, list, at)!)).toEqual(["go g", "go g"]);
  });

  it("hands over to another model of the account when the window was one model's alone", async () => {
    const models = (turns: ReadonlyArray<Turn>) =>
      turns.map((t) => `${t._tag} ${t._tag === "go" ? t.binding.model : t.part.model}`);
    const told = (...windows: ReadonlyArray<readonly [window: string, status?: string]>): Cut => {
      const [queued, started, failed] = cutOf({ who: G, id: "w" }, 1);
      const { vendor, accountId } = G;
      const seen = windows.map(([window, status = "rejected"]) => ({
        ...started!,
        type: "quota.observed",
        data: { vendor, accountId, status, window },
      }));
      return { drafts: [queued!, started!, ...(seen as unknown as Array<Draft>), failed!] };
    };
    const after = async (cut: Cut) => {
      const w = await world(ai("x", "@same"), [cut]);
      return models(w.turns());
    };
    expect(await after(told(["model:m-g"]))).toEqual(["go m-mini"]);
    expect(await after(told(["model:m-g"], ["seven_day", "allowed"]))).toEqual(["go m-mini"]);
    // The account's own window, or a cut that names none, holds them both.
    expect(await after(told(["codex"]))).toEqual(["stop m-g"]);
    expect(await after(told(["model:m-g"], ["codex"]))).toEqual(["stop m-g"]);
    expect(await after(told(["codex"], ["model:m-g"]))).toEqual(["stop m-g"]);
    expect(await after(told())).toEqual(["stop m-g"]);
    // What another AI under way is told in between is no word on this one.
    const { drafts = [] } = told(["model:m-g"]);
    const beside = { ...drafts[2]!, nodeId: "v", execId: "v1" } as Draft;
    const mixed = [...drafts.slice(0, 3), beside, ...drafts.slice(3)];
    expect(await after({ drafts: mixed })).toEqual(["go m-mini"]);
  });

  it("asks the ledger of each model of an account", async () => {
    const { plan, state, list } = await world(ai("x", "@same"));
    const asked = accountsOf(plan, CAST, list);
    expect([...asked.values()].map(({ model }) => model)).toEqual(["m-g", "m-mini"]);
    const standings = new Map(
      [...asked].map(([key, { model }]) => [key, model === "m-g" ? till(1e12) : ("go" as const)]),
    );
    const [turn] = turnsOf(plan, CAST, state, list, { standings, since: new Map(), now: 0 })!;
    expect(turn).toMatchObject({ _tag: "go", binding: { model: "m-mini" } });
  });

  it("waits a minute for a verifier, and goes on without it past that", async () => {
    const flow = verify({ id: "v", roles: [{ role: "@g" }], timeoutMs: 1 });
    const w = await world(flow);
    const now = 5 * MINUTE;
    const at = (until: number) => said(w.turns({ g: till(until) }, { now }));
    expect(at(6 * MINUTE)).toEqual([`wait openai reserve ${6 * MINUTE}`]);
    expect(at(6 * MINUTE + 1)).toEqual([`miss openai reserve ${6 * MINUTE + 1}`]);
    const [turn] = w.turns({ g: { why: "reserve" } }, { now });
    expect(turn).toMatchObject({ _tag: "miss", part: { why: "reserve" } });
    expect((turn as { part: object }).part).not.toHaveProperty("resumeAt");
  });

  it("goes by the company and the account together", async () => {
    const far = 1e12;
    const cuts = [{ who: CAST["@two"]!, resumeAt: far, id: "w" }];
    expect(said((await world(ai("x", "@mixed"), cuts)).turns())).toEqual(["go g"]);
    const g = [{ who: G, resumeAt: far, id: "w" }];
    expect(said((await world(ai("x", "@mixed"), g)).turns())).toEqual(["go g"]);
    const other = [{ who: { ...G, accountId: "h" }, resumeAt: far, id: "w" }];
    expect(said((await world(ai("x", "@g"), other)).turns())).toEqual(["go g"]);
  });

  it("says what it switched from, and why", async () => {
    const [turn] = (await world(ai("x", "@two"))).turns({ c: till(1e12) });
    expect(turn).toMatchObject({
      started: {
        index: 1,
        vendor: "openai",
        model: "m-g",
        switched: {
          from: { index: 0, vendor: "anthropic", model: "m-c" },
          why: "reserve",
          resumeAt: 1e12,
        },
      },
    });
  });

  it("leaves a council's branches their own AI, and one fallback to one of them", async () => {
    const council = (branches: Record<string, Flow>) =>
      par(branches, { id: "P", join: "allSettled" });
    const stand = { c: till(1e12) };
    const beside = await world(council({ a: ai("a", "@two"), b: ai("b", "@g") }));
    expect(said(beside.turns(stand))).toEqual(["stop anthropic reserve 1000000000000", "go g"]);
    // The one in the branch has not begun: a check is before it.
    const check = on(step(customTool("t", "t")), { pass: ai("b", "@g") });
    const flow = council({ a: ai("a", "@two"), b: check });
    const later = await world(flow);
    expect(said(later.turns(stand))).toEqual(["stop anthropic reserve 1000000000000"]);
    // The branch ended without it, so it never will.
    const at = { scope: [{ kind: "par", node: "P", branch: "b" }], nodeId: "t" } as const;
    const drafts = [
      { type: "node.queued", ...at, data: {} },
      { type: "node.started", ...at, data: {} },
      { type: "node.completed", ...at, data: { port: "fail" } },
    ] as ReadonlyArray<Draft>;
    expect(said((await world(flow, [{ drafts }])).turns(stand))).toEqual(["go g"]);
    const two = await world(council({ a: ai("a", "@two"), b: ai("b", "@two") }));
    expect(said(two.turns(stand))).toEqual(["go g", "stop anthropic reserve 1000000000000"]);
  });

  it("measures a wait from when it began", async () => {
    const w = await world(ai("x", "@two"));
    const stand = { c: till(20 * MINUTE) };
    expect(said(w.turns(stand, { now: 5 * MINUTE }))).toEqual([
      `wait anthropic reserve ${20 * MINUTE}`,
    ]);
    const since = new Map([[nodeKey([], "x"), 0]]);
    expect(said(w.turns(stand, { now: 5 * MINUTE, since }))).toEqual(["go g"]);
    // 16 minutes from its first wait on, though 12 from now.
    const first = new Map([[nodeKey([], "x"), MINUTE]]);
    expect(said(w.turns({ c: till(17 * MINUTE) }, { now: 5 * MINUTE, since: first }))).toEqual([
      "go g",
    ]);
  });

  it("takes one cut three times for no candidate's turn, until a resume", async () => {
    const who = CAST["@two"]!;
    const three = [0, 1, 2].map((at) => ({ at, who, resumeAt: at + 1 }));
    expect(said((await world(ai("x", "@two"), three)).turns({}, { now: 9 }))).toEqual([
      "stop anthropic quota_exhausted undefined",
    ]);
    expect(said((await world(ai("x", "@two"), [...three, HELD])).turns({}, { now: 9 }))).toEqual([
      "go c",
    ]);
  });
});

describe("agy, once it was sent and cut", () => {
  const near = 5 * MINUTE;

  it("does not come back by itself, before its reset or after", async () => {
    const w = await world(ai("x", "@agy"), [{ resumeAt: near }]);
    expect(said(w.turns())).toEqual([`stop google quota_exhausted ${near}`]);
    expect(said(w.turns({}, { now: near }))).toEqual(["stop google quota_exhausted undefined"]);
    expect(said(w.turns({ y: till(9 * MINUTE) }))).toEqual([`stop google reserve ${9 * MINUTE}`]);
  });

  it("does not for a first 429 either, nor on another account of it", async () => {
    const [once] = [{ why: "rate_limited" }];
    expect(said((await world(ai("x", "@agy"), [once!])).turns())).toEqual([
      `stop google rate_limited ${MINUTE}`,
    ]);
    const other = await world(ai("x", "@agys"), [{ resumeAt: near }]);
    expect(said(other.turns())).toEqual([`stop google quota_exhausted ${near}`]);
  });

  it("is no fallback again, while the head comes back as ever", async () => {
    const w = await world(ai("x", "@late"), [{ resumeAt: 1 }]);
    const later = { now: 2 };
    expect(said(w.turns({ c: till(40 * MINUTE) }, later))).toEqual([
      `wait anthropic reserve ${40 * MINUTE}`,
    ]);
    expect(said(w.turns({ c: { why: "reserve", resumeAt: 1e12 } }, later))).toEqual([
      "stop anthropic reserve 1000000000000",
    ]);
  });

  it("is sent again once resumed, and waited for where another node was cut", async () => {
    const resumed = await world(ai("x", "@agy"), [{ resumeAt: near }, HELD]);
    expect(said(resumed.turns({}, { now: near }))).toEqual(["go y"]);
    expect(said(resumed.turns())).toEqual([`wait google quota_exhausted ${near}`]);
    const other = await world(ai("x", "@agy"), [{ resumeAt: near, id: "w" }]);
    expect(said(other.turns())).toEqual([`wait google quota_exhausted ${near}`]);
  });

  it("is a fallback as any other until it was sent", async () => {
    const w = await world(ai("x", "@late"), [{ who: CAST["@late"]!, resumeAt: 40 * MINUTE }]);
    expect(said(w.turns())).toEqual(["go y"]);
  });

  it("is a rule of agy's alone", async () => {
    const w = await world(ai("x", "@two"), [{ who: CAST["@two"]!, resumeAt: near }]);
    expect(said(w.turns())).toEqual([`wait anthropic quota_exhausted ${near}`]);
  });
});

const part = (nodeId: string, more: object = {}) => ({
  nodeId,
  scope: [],
  why: "reserve" as const,
  vendor: "openai" as const,
  model: "m",
  ...more,
});
const key = (id: string) => nodeKey([], id);
const wait = (id: string, until: number, more: object = {}): Turn => ({
  key: key(id),
  shadow: false,
  _tag: "wait",
  until,
  part: part(id, { resumeAt: until, ...more }),
});
const stop = (id: string, shadowed = false): Turn => ({
  key: key(id),
  shadow: shadowed,
  _tag: "stop",
  part: part(id),
});
const go = (id: string): Turn => ({
  key: key(id),
  shadow: false,
  _tag: "go",
  binding: G,
  started: { index: 0, vendor: "openai", model: "m" },
});

describe("sinceOf", () => {
  it("begins with the first wait, and ends when the part leaves the list", () => {
    const first = sinceOf(new Map(), [wait("a", 9), stop("b"), go("c")], 5);
    expect([...first]).toEqual([
      [key("a"), 5],
      [key("b"), 5],
    ]);
    // It could start now, but has not: it goes on counting.
    expect([...sinceOf(first, [go("a"), wait("c", 9)], 7)]).toEqual([
      [key("a"), 5],
      [key("c"), 7],
    ]);
  });
});

describe("waitingOf", () => {
  const since = new Map([
    [key("a"), 10],
    [key("b"), 10],
  ]);
  const held = (...parts: ReadonlyArray<object>): RunHeld => ({
    mode: "waiting",
    parts: parts as RunHeld["parts"],
  });

  it("tells of more than a minute alone, from when it began", () => {
    expect(waitingOf(undefined, [wait("a", MINUTE + 10)], since)).toBe(undefined);
    const turns = [wait("a", MINUTE + 11), wait("b", 20), stop("c"), go("d")];
    expect(waitingOf(undefined, turns, since)).toEqual(held(part("a", { resumeAt: MINUTE + 11 })));
  });

  it("tells again what changed: who, on what, why, or when by more than a minute", () => {
    const old = held(part("a", { resumeAt: 5 * MINUTE }));
    const now = (until: number, more: object = {}) =>
      waitingOf(old, [wait("a", until, more)], since);
    for (const until of [4 * MINUTE, 5 * MINUTE, 6 * MINUTE]) expect(now(until)).toBe(undefined);
    for (const until of [4 * MINUTE - 1, 6 * MINUTE + 1, 1]) expect(now(until)).toBeDefined();
    for (const more of [{ why: "rate_limited" }, { vendor: "google" }, { model: "n" }])
      expect(now(5 * MINUTE, more)).toBeDefined();
    expect(waitingOf(old, [wait("b", 5 * MINUTE)], since)).toBeDefined();
    const both = [wait("a", 5 * MINUTE), wait("b", 5 * MINUTE)];
    expect(waitingOf(old, both, since)?.parts).toHaveLength(2);
    expect(waitingOf(held(part("a")), [wait("a", 5 * MINUTE)], since)).toBeDefined();
    // One of two is enough.
    const two = held(...["a", "b"].map((id) => part(id, { resumeAt: 5 * MINUTE })));
    expect(waitingOf(two, both, since)).toBe(undefined);
    const moved = [wait("a", 5 * MINUTE), wait("b", 9 * MINUTE)];
    expect(waitingOf(two, moved, since)?.parts[1]).toMatchObject({ resumeAt: 9 * MINUTE });
  });

  it("keeps one it told of there to the end, then says that none waits", () => {
    const old = held(part("a", { resumeAt: MINUTE + 20 }));
    expect(waitingOf(old, [wait("a", 30)], since)).toBe(undefined);
    expect(waitingOf(old, [go("a")], since)).toEqual(held());
    expect(waitingOf({ ...old, mode: "suspended" }, [], since)).toEqual(held());
    expect(waitingOf(undefined, [], since)).toBe(undefined);
  });

  it("lists a hundred, and counts the rest", () => {
    const ids = Array.from({ length: 101 }, (_, i) => `n${i}`);
    const from = new Map(ids.map((id) => [key(id), 0]));
    const turns = ids.map((id) => wait(id, 5 * MINUTE));
    const all = waitingOf(undefined, turns, from)!;
    expect([all.parts.length, all.more]).toEqual([100, 1]);
    expect(waitingOf(all, turns, from)).toBe(undefined);
    const less = waitingOf(all, turns.slice(0, 100), from)!;
    expect([less.parts.length, "more" in less]).toEqual([100, false]);
  });
});

describe("stopOf", () => {
  const decided = async (flow: Flow) => (await world(flow)).list;
  const p = (branch: string, s = false) => [
    { kind: "par" as const, node: "P", branch, ...(s ? { shadow: true } : {}) },
  ];
  const at = (turn: Turn, id: string, scope: ReturnType<typeof p>): Turn => ({
    ...turn,
    key: nodeKey(scope, id),
  });

  it("stops for AIs that cannot start when they are all there is", async () => {
    const list = await decided(ai("x", "@two"));
    expect(stopOf(list, [stop("x")])).toEqual({ mode: "suspended", parts: [part("x")] });
    for (const turn of [wait("x", 9), go("x")]) expect(stopOf(list, [turn])).toBe(undefined);
    expect(stopOf([], [])).toBe(undefined);
    expect(stopOf([], [stop("x")])).toBe(undefined);
  });

  it("does not while the main line has more to do, whatever a shadow does", async () => {
    const flow = (more: Flow) =>
      par({ a: ai("a", "@two"), b: more, s: shadow(ai("s", "@two")) }, {
        id: "P",
        join: "all",
      } as const);
    const a = at(stop("a"), "a", p("a"));
    const check = await decided(flow(step(customTool("t", "t"))));
    expect(stopOf(check, [a, at(wait("s", 9), "s", p("s", true))])).toBe(undefined);
    const list: ReadonlyArray<Decision> = await decided(flow(ai("b", "@two")));
    const s = (turn: Turn) => ({ ...at(turn, "s", p("s", true)), shadow: true });
    const b = at(stop("b"), "b", p("b"));
    for (const turn of [wait("s", 9), stop("s"), go("s")])
      expect(stopOf(list, [a, b, s(turn)])?.parts.map(({ nodeId }) => nodeId)).toEqual(["a", "b"]);
    expect(stopOf(list, [a, at(wait("b", 9), "b", p("b")), s(stop("s"))])).toBe(undefined);
    // Shadows alone are left: they are waited for or passed over, and stop nothing.
    const alone = list.filter((d) => "at" in d && d.at.nodeId === "s");
    expect(stopOf(alone, [s(wait("s", 9))])).toBe(undefined);
    expect(stopOf(alone, [s(stop("s"))])).toBe(undefined);
  });

  it("is told once", () => {
    const now: RunHeld = { mode: "suspended", parts: [part("x")] };
    expect(untold(undefined, now)).toEqual(now);
    expect(untold(now, now)).toBe(undefined);
    expect(untold({ ...now, mode: "waiting" }, now)).toEqual(now);
  });
});
