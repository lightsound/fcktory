import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { standsOn } from "../../src/engine/tree.ts";
import { doctor } from "../../src/ir/doctor.ts";
import { compileGraph, loop, map, on, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import { FINDINGS_V1, FINDINGS_V2, takesFindings } from "../../src/ir/findings.ts";
import { reviewPairs } from "../../src/ir/independence.ts";
import type {
  EdgeIR,
  Flow,
  LoopIR,
  NodeIR,
  ParIR,
  RoleBinding,
  StepDef,
} from "../../src/ir/types.ts";
import type { Seg } from "../../src/schema/types.ts";
import { customAi, customTool, STRICT_OBJ as S } from "../support/sim-plans.ts";

const ai = (id: string, station: string) =>
  ({ kind: "ai", id, station, role: `@${id}`, portJsonSchemas: {} }) as unknown as NodeIR;
const edge = (fromNodeId: string, toNodeId: string) =>
  ({ fromNodeId, toNodeId }) as unknown as EdgeIR;

const pairs = (nodes: ReadonlyArray<NodeIR>, edges: ReadonlyArray<EdgeIR>) =>
  reviewPairs(nodes, edges, { loops: [], pars: [], maps: [] }).map(
    ({ producer, reviewer }) => `${producer.id}>${reviewer.id}`,
  );

describe("reviewPairs", () => {
  const nodes = [
    ai("impl", "forge"),
    ai("other", "forge"),
    ai("mid", "lab_fast"),
    ai("rev", "council_room"),
    ai("rev2", "council_room"),
  ];

  it("follows every way out of a node, not the first alone", () => {
    const edges = [edge("impl", "other"), edge("impl", "mid"), edge("mid", "rev")];
    expect(pairs(nodes, edges)).toEqual(["impl>rev"]);
    expect(pairs(nodes, [...edges, edge("mid", "rev2")])).toEqual(["impl>rev", "impl>rev2"]);
  });

  it("pairs only along a path, and ends on a ring", () => {
    expect(pairs(nodes, [edge("rev", "impl")])).toEqual([]);
    expect(pairs(nodes, [edge("impl", "rev"), edge("rev", "impl")])).toEqual(["impl>rev"]);
  });
});

/*
 * Branches of a par, or items of a map, that run one at a time: no edge joins them, yet a later
 * one stands on the files of those before it (m4-quota-switch.md §4; audit F2 of M4-3a-1b).
 */
describe("reviewPairs, one at a time", () => {
  const work = (id: string, station: string, workspace: string) =>
    step({ ...customAi(id, `@${id}`), station, workspace } as StepDef);
  const impl = (workspace = "write_exclusive", id = "impl") => work(id, "forge", workspace);
  const rev = (id = "rev") => work(id, "council_room", "readonly");
  const compiled = (flow: Flow) => Effect.runPromise(compileGraph(flow));
  const found = async (flow: Flow) => {
    const { nodes, edges, loops, pars, maps } = await compiled(flow);
    return reviewPairs(Object.values(nodes), edges, {
      loops: Object.values(loops),
      pars: Object.values(pars),
      maps: Object.values(maps),
    }).map(({ producer, reviewer, inTurn }) =>
      [`${producer.id}>${reviewer.id}`, ...(inTurn === undefined ? [] : [inTurn.id])].join(" by "),
    );
  };

  it("takes who writes in lab_deep for a maker, and who reads or reviews there for a review", async () => {
    const lab = (workspace: string, more: object = {}) =>
      step({ ...customAi("lab", "@lab"), station: "lab_deep", workspace, ...more } as StepDef);
    const around = (one: Flow) => found(seq(impl(), one, rev()));
    for (const workspace of ["write_exclusive", "isolated_write"])
      expect(await around(lab(workspace))).toEqual(["impl>rev", "lab>rev"]);
    for (const workspace of ["readonly", "empty"])
      expect(await around(lab(workspace))).toEqual(["impl>lab", "impl>rev"]);
    // It mends a copy to see whether a test fails, say, and tells what it found.
    for (const findings of [FINDINGS_V1, FINDINGS_V2]) {
      const both = lab("isolated_write", { portJsonSchemas: { done: findings, rejected: S } });
      expect(await around(both)).toEqual(["impl>lab", "impl>rev", "lab>rev"]);
      // Its own work of the round before is no reason to refuse it.
      const again = loop(
        { id: "L", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 2 },
        both,
        { repeatOn: ["rejected"] },
      );
      expect(await found(again)).toEqual([]);
    }
  });

  it("goes by what an AI may do and how it answers, wherever it stands", async () => {
    const one = (station: string, workspace: string, port: object = S) =>
      step({
        ...customAi("one", "@one"),
        station,
        workspace,
        portJsonSchemas: { done: port },
      } as StepDef);
    const around = (it_: Flow) => found(seq(impl(), it_, rev()));
    const [maker, reviewer] = ["one>rev", "impl>one"];
    for (const station of ["lab_fast", "control_tower", "shipping_dock"]) {
      for (const workspace of ["write_exclusive", "isolated_write"]) {
        expect(await around(one(station, workspace))).toEqual(["impl>rev", maker]);
        expect(await around(one(station, workspace, FINDINGS_V2))).toEqual([
          reviewer,
          "impl>rev",
          maker,
        ]);
      }
      // Who only reads there and answers in another form is neither, as ever.
      for (const workspace of ["readonly", "empty"]) {
        expect(await around(one(station, workspace))).toEqual(["impl>rev"]);
        expect(await around(one(station, workspace, FINDINGS_V1))).toEqual([reviewer, "impl>rev"]);
      }
    }
    // Of the council whatever it answers, and a maker too if it may write.
    expect(await around(one("council_room", "readonly"))).toEqual([reviewer, "impl>rev"]);
    expect(await around(one("council_room", "write_exclusive"))).toEqual([
      reviewer,
      "impl>rev",
      maker,
    ]);
    // A design is work though it writes no file, and a review if it answers as one.
    for (const station of ["design_room", "forge"]) {
      expect(await around(one(station, "readonly"))).toEqual(["impl>rev", maker]);
      expect(await around(one(station, "readonly", FINDINGS_V2))).toEqual([
        reviewer,
        "impl>rev",
        maker,
      ]);
    }
  });

  it("leaves a port in no form at all to the check of its schema", async () => {
    const ir = await compiled(impl());
    const required = ["findings", "cleared", "prior"];
    for (const odd of [
      { type: "object", required: {}, properties: {} },
      { type: "object", required: "findings", properties: {} },
      { type: "object", required, properties: null },
      { type: "object", required, properties: 1 },
      null,
      [],
      "object",
    ]) {
      expect(takesFindings(odd as never)).toBe(false);
      const node = { ...ir.nodes["impl"]!, portJsonSchemas: { done: odd } };
      const found = doctor(
        { ...ir, nodes: { impl: node } } as never,
        {},
        { visibility: "private" },
      );
      expect(found.map(({ code }) => code)).toContain("STRICT_SCHEMA_INCOMPATIBLE");
    }
  });

  it("refuses one company on both sides of lab_deep, unless the policy lets it", async () => {
    const claude = {
      vendor: "anthropic",
      cli: "claude",
      accountId: "a",
      model: "m",
      authProfile: "subscription",
    } as const;
    const said = async (made: string, reviewed: string, more: object = {}) =>
      doctor(
        await compiled(
          seq(work("impl", made, "write_exclusive"), work("rev", reviewed, "readonly")),
        ),
        { "@impl": claude, "@rev": claude },
        { visibility: "private", ...more },
      ).map(({ message }) => message);
    const shared = (kind: string) => [
      `upstream 'impl' (@impl) and ${kind} 'rev' (@rev) share vendor 'anthropic'`,
    ];
    expect(await said("forge", "lab_deep")).toEqual(shared("review"));
    expect(await said("lab_deep", "council_room")).toEqual(shared("council"));
    expect(await said("lab_deep", "council_room", { reviewIndependence: "context" })).toEqual([]);
  });

  const turns = (branches: Record<string, Flow>, more: object = {}) =>
    par(branches, { id: "P", join: "all", maxConcurrent: 1, ...more });
  const items = (flow: Flow, more: object = {}) =>
    map({ sourceId: "files" }, flow, {
      id: "M",
      keySelectorId: "k",
      maxItems: 2,
      maxConcurrent: 1,
      ...more,
    });
  const L = { id: "L", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 };

  it("pairs an earlier branch's writer with a later branch's review, not the other way", async () => {
    expect(await found(turns({ a: impl(), b: rev() }))).toEqual(["impl>rev by P"]);
    expect(await found(turns({ a: impl(), x: impl("write_exclusive", "x"), b: rev() }))).toEqual([
      "impl>rev by P",
      "x>rev by P",
    ]);
    expect(await found(turns({ b: rev(), a: impl() }))).toEqual([]);
    // Deep in the later branch.
    expect(await found(turns({ a: impl(), b: seq(impl("readonly", "x"), rev()) }))).toEqual([
      "impl>rev by P",
      "x>rev",
    ]);
  });

  it("pairs an item's writer with the next item's review", async () => {
    expect(await found(items(seq(rev(), impl())))).toEqual(["impl>rev by M"]);
    // An edge says it already.
    expect(await found(items(seq(impl(), rev())))).toEqual(["impl>rev"]);
    // One item has no next.
    expect(await found(items(seq(rev(), impl()), { maxItems: 1 }))).toEqual([]);
  });

  it("goes by what the reader's tree holds, as the Gate's display does", async () => {
    const at = (branch: string): ReadonlyArray<Seg> => [{ kind: "par", node: "P", branch }];
    const item = (key: string): ReadonlyArray<Seg> => [{ kind: "map", node: "M", key }];
    for (const workspace of ["write_exclusive", "isolated_write", "readonly", "empty"]) {
      for (const maxConcurrent of [undefined, 1, 2]) {
        const more = maxConcurrent === undefined ? { maxConcurrent: undefined } : { maxConcurrent };
        for (const [flow, from, to] of [
          [turns({ a: impl(workspace), b: rev() }, more), at("a"), at("b")],
          [items(seq(rev(), impl(workspace)), more), item("x"), item("y")],
        ] as const) {
          const name = `${workspace} ${maxConcurrent} ${from[0]!.kind}`;
          const seen = standsOn(await compiled(flow), { nodeId: "impl", scope: from }, to);
          expect((await found(flow)).length > 0, name).toBe(seen);
          expect(seen, name).toBe(workspace === "write_exclusive" && maxConcurrent === 1);
        }
      }
    }
  });

  it("leaves out a writer's own branch, and one outside the par or map", async () => {
    // The review before it in its own branch is of an earlier tree.
    expect(await found(turns({ a: seq(rev(), impl()), b: rev("rev2") }))).toEqual([
      "impl>rev2 by P",
    ]);
    expect(await found(seq(turns({ a: rev(), b: rev("rev2") }), impl()))).toEqual([]);
    expect(await found(seq(items(rev()), impl()))).toEqual([]);
  });

  it("follows them nested, and never across branches that run together", async () => {
    const both = (branches: Record<string, Flow>) => par(branches, { id: "Q", join: "all" });
    // Together inside one at a time.
    expect(
      await found(turns({ a: both({ x: impl(), y: impl("readonly", "y") }), b: rev() })),
    ).toEqual(["impl>rev by P"]);
    expect(await found(turns({ a: impl(), b: both({ x: rev(), y: rev("rev2") }) }))).toEqual([
      "impl>rev by P",
      "impl>rev2 by P",
    ]);
    // One at a time inside together: only within its own branch.
    expect(await found(both({ x: turns({ a: impl(), b: rev() }), y: rev("rev2") }))).toEqual([
      "impl>rev by P",
    ]);
    // A map in a branch.
    expect(await found(turns({ a: items(impl()), b: rev() }))).toEqual(["impl>rev by P"]);
  });

  it("follows them in a loop, round after round", async () => {
    const round = (flow: Flow) => loop(L, flow, { repeatOn: ["done"] });
    expect(await found(round(turns({ a: impl(), b: rev() })))).toContain("impl>rev");
    // In a later branch's loop.
    expect(await found(turns({ a: impl(), b: round(rev()) }))).toEqual(["impl>rev by P"]);
    expect(await found(turns({ a: round(impl()), b: rev() }))).toEqual(["impl>rev by P"]);
  });

  it("holds a shadow that watches to the same rule, as an edge does", async () => {
    expect(await found(turns({ a: impl(), s: shadow(rev()) }))).toEqual(["impl>rev by P"]);
    expect(await found(turns({ s: shadow(rev()), a: impl() }))).toEqual([]);
  });

  /** The par or map a pair is by, once another branch or item leaves it. */
  const left = async (flow: Flow) => {
    const { nodes, edges, loops, pars, maps } = await compiled(flow);
    return reviewPairs(Object.values(nodes), edges, {
      loops: Object.values(loops),
      pars: Object.values(pars),
      maps: Object.values(maps),
    }).map(({ leftBy }) => leftBy?.id);
  };
  const check = (id = "t") => step(customTool(id, id));

  it("pairs once another branch or item leaves the par or map, and only then", async () => {
    const both = (branches: Record<string, Flow>, more: object = {}) =>
      par(branches, { id: "Q", join: "all", ...more });
    expect(await left(on(both({ a: impl(), b: check() }), { fail: rev() }))).toEqual(["Q"]);
    // Another item may have written before this one failed.
    expect(await left(on(items(on(check(), { pass: impl() })), { fail: rev() }))).toEqual(["M"]);
    expect(
      await left(on(items(on(check(), { pass: impl() }), { maxItems: 1 }), { fail: rev() })),
    ).toEqual([]);
    // Written after it, though on no path from the par.
    expect(
      await left(seq(on(both({ a: check(), b: check("u") }), { fail: rev() }), impl())),
    ).toEqual([]);
    expect(await left(seq(on(items(check()), { fail: rev() }), impl()))).toEqual([]);
  });

  it("holds an allSettled in turn left by an earlier branch: it ran the later ones too", async () => {
    const flow = (join: string) => on(turns({ b: check(), a: impl() }, { join }), { fail: rev() });
    expect(await left(flow("allSettled"))).toEqual(["P"]);
    expect(await left(flow("all"))).toEqual([]);
  });

  it("holds a quorum in turn that needs fewer than all to its earlier branches too", async () => {
    const flow = (quorum: number, more: Record<string, Flow> = {}) =>
      on(turns({ b: check(), c: check("u"), ...more, a: impl() }, { join: "quorum", quorum }), {
        fail: rev(),
      });
    expect(await left(flow(3))).toEqual([]);
    expect(await left(flow(3, { s: shadow(check("v")) }))).toEqual([]);
    expect(await left(flow(2))).toEqual(["P"]);
  });

  it("hands a copy on by the writers of its innermost branch or item alone", async () => {
    const copy = () => impl("isolated_write");
    const w2 = () => work("w2", "lab_fast", "write_exclusive");
    // What w2 writes itself is another matter.
    const ofCopy = async (flow: Flow) => (await found(flow)).filter((p) => p.startsWith("impl>"));
    const inner = par({ x: copy(), y: check() }, { id: "Q", join: "all" });
    expect(await ofCopy(turns({ a: seq(copy(), w2()), b: rev() }))).toEqual(["impl>rev by P"]);
    expect(await ofCopy(turns({ a: seq(items(copy()), w2()), b: rev() }))).toEqual([]);
    // In whichever order the graph lists them.
    const { nodes, edges, pars } = await compiled(turns({ a: seq(inner, w2()), b: rev() }));
    for (const listed of [Object.values(pars), Object.values(pars).toReversed()])
      expect(
        reviewPairs(Object.values(nodes), edges, { loops: [], pars: listed, maps: [] }).filter(
          ({ producer }) => producer.id === "impl",
        ),
      ).toEqual([]);
  });

  it("finds a copy in the tree by a write that shares its branches and items", async () => {
    const copy = { nodeId: "impl", scope: [] as ReadonlyArray<Seg> };
    const seg = (node: string, branch: string): Seg => ({ kind: "par", node, branch });
    const round = (iteration: number): Seg => ({
      kind: "loop",
      node: "L",
      iteration,
      humanRound: 0,
    });
    const w2 = work("w2", "forge", "write_exclusive");
    const flow = (maxConcurrent: number) =>
      turns(
        {
          a: seq(par({ x: impl("isolated_write"), y: check() }, { id: "Q", join: "all" }), w2),
          b: rev(),
        },
        { maxConcurrent },
      );
    const [one, two] = [await compiled(flow(1)), await compiled(flow(2))];
    const [a, b] = [seg("P", "a"), seg("P", "b")];
    const seen = (
      from: ReadonlyArray<Seg>,
      write: ReadonlyArray<Seg>,
      { ir = one, nodeId = "w2" } = {},
    ) => standsOn(ir, { ...copy, scope: from }, [b], [{ nodeId, scope: write }]);
    expect(seen([a], [a])).toBe(true);
    expect(standsOn(one, { ...copy, scope: [a] }, [b])).toBe(false);
    // Rounds of a loop inside do not part them.
    expect(seen([a, round(1)], [a, round(2)])).toBe(true);
    expect(seen([a, round(1)], [a])).toBe(true);
    // Another branch, or outside the one the copy is in.
    expect(seen([a], [b])).toBe(false);
    expect(seen([a, seg("Q", "x")], [a, seg("Q", "y")])).toBe(false);
    expect(seen([a, seg("Q", "x")], [a])).toBe(false);
    // A reader leaves no file for the writer after it.
    const reads = await compiled(turns({ a: seq(impl("readonly"), w2), b: rev() }));
    expect(seen([a], [a], { ir: reads })).toBe(false);
    // Not a writer, or side by side.
    expect(seen([a], [a], { nodeId: "rev" })).toBe(false);
    expect(seen([a], [a], { nodeId: "t" })).toBe(false);
    expect(seen([a], [a], { ir: two })).toBe(false);
  });

  it("does not take a loop inside a branch for a way out of the par", async () => {
    const inside = (id: string) =>
      par(
        {
          a: on(check("u"), { pass: impl() }),
          b: loop(L, seq(rev(), check()), { repeatOn: ["fail"] }),
        },
        { id, join: "all" },
      );
    expect(await left(inside("P"))).toEqual([]);
    // Nor when a par around it has the loop's name.
    expect(await left(par({ x: inside("P"), y: check("v") }, { id: "L", join: "all" }))).toEqual(
      [],
    );
    // Nor when a loop around it repeats before the writer began.
    expect(await left(loop({ ...L, id: "K" }, inside("P"), { repeatOn: ["fail"] }))).toEqual([]);
  });

  it("ends on a ring of parents", () => {
    const loopOf = (id: string, parent: string) =>
      ({ id, parent: { kind: "loop", id: parent } }) as unknown as LoopIR;
    const branches = [{ nodeIds: ["impl"] }, { nodeIds: ["t"] }];
    const ring = { id: "P", parent: { kind: "loop", id: "A" }, branches } as unknown as ParIR;
    const back = { ...edge("t", "impl"), isBackEdge: true, loopId: "none" };
    expect(
      reviewPairs(
        [
          { ...ai("impl", "forge"), workspace: "write_exclusive" } as NodeIR,
          ai("rev", "council_room"),
        ],
        [back, edge("t", "rev")],
        { loops: [loopOf("A", "B"), loopOf("B", "A")], pars: [ring], maps: [] },
      ),
    ).toMatchObject([{ leftBy: { kind: "par", id: "P" } }]);
  });

  describe("doctor", () => {
    const claude: RoleBinding = {
      vendor: "anthropic",
      cli: "claude",
      accountId: "a",
      model: "m",
      authProfile: "subscription",
    };
    const codex: RoleBinding = { ...claude, vendor: "openai", cli: "codex", accountId: "o" };
    const said = async (flow: Flow, reviewer = claude, policy: object = {}) =>
      doctor(
        await compiled(flow),
        { "@impl": claude, "@rev": reviewer },
        { visibility: "private", ...policy },
      );

    it("says that it is the order of the branches or items that makes it a review", async () => {
      expect(await said(turns({ a: impl(), b: rev() }))).toEqual([
        {
          severity: "error",
          code: "VENDOR_INDEPENDENCE_VIOLATION",
          message:
            "council 'rev' (@rev) runs after 'impl' (@impl) in par 'P' (maxConcurrent 1: a later branch reviews the files earlier ones wrote), and they share vendor 'anthropic'",
          nodeId: "rev",
        },
      ]);
      expect((await said(items(seq(rev(), impl())))).map((d) => d.message)).toEqual([
        "council 'rev' (@rev) runs after 'impl' (@impl) in map 'M' (maxConcurrent 1: a later item reviews the files earlier ones wrote), and they share vendor 'anthropic'",
      ]);
      expect((await said(seq(impl(), rev()))).map((d) => d.message)).toEqual([
        "upstream 'impl' (@impl) and council 'rev' (@rev) share vendor 'anthropic'",
      ]);
    });

    it("lets it be with another vendor, with context, or on the writer's own copy", async () => {
      const flow = turns({ a: impl(), b: rev() });
      expect(await said(flow, codex)).toEqual([]);
      expect(await said(flow, claude, { reviewIndependence: "context" })).toEqual([]);
      expect(await said(turns({ a: impl("isolated_write"), b: rev() }))).toEqual([]);
      // The fallback too.
      expect(await said(flow, { ...codex, fallback: claude })).toHaveLength(1);
    });
  });
});
