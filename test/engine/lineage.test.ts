import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { drive } from "../../src/engine/drive.ts";
import { planOf } from "../../src/engine/plan.ts";
import {
  AiExecutor,
  BrokerHost,
  GateDesk,
  MapSource,
  Secrets,
  Shipper,
  ToolRunner,
} from "../../src/engine/services.ts";
import { doctor } from "../../src/ir/doctor.ts";
import { compileGraph, loop, map, on, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import type { Flow, StepDef } from "../../src/ir/types.ts";
import type { DurableEvent, Seg } from "../../src/schema/types.ts";
import { readRunEvents } from "../../src/store/events.ts";
import { startFor } from "../support/created.ts";
import { crashed, ENV, movesOf, ran, tool } from "../support/hand-log.ts";
import { withStore } from "../support/harness.ts";
import { modelRun, type ModelRun } from "../support/model-run.ts";
import { customAi, NON_ANTHROPIC_CAST, STRICT_OBJ as S } from "../support/sim-plans.ts";

/*
 * M4-1a fixed regressions for the lineage, join and shadow findings deferred as stage 7
 * (ledger 2026-12-22-m4-1a): B-B7, B-B8, B-H1, B-H1b, W0c-A-B5, W0c-A-N2, §18-4 N1 and
 * §20 N1.
 */

const check = (id: string, checkId = "c") =>
  step({
    ...(tool(id, checkId) as Extract<StepDef, { kind: "tool" }>),
    exitCodePortMap: { "0": "pass", "1": "fail" },
  });
const ai = (
  id: string,
  workspace: "readonly" | "isolated_write" | "write_exclusive",
  ports: ReadonlyArray<string> = ["done"],
) =>
  step({
    ...customAi(id, "@codex_dev"),
    workspace,
    portJsonSchemas: Object.fromEntries(ports.map((p) => [p, S])),
  } as StepDef);
const gate = step({
  kind: "gate",
  id: "g",
  label: "g",
  station: "control_tower",
  portJsonSchemas: { approve: S },
});
const ship = step({
  kind: "ship",
  id: "s",
  label: "s",
  station: "shipping_dock",
  action: "create_pr",
  capabilities: ["github_ship"],
  requiredChecks: ["c"],
  portJsonSchemas: { shipped: S, conflict: S, blocked: S },
});

/** Runs a flow on the model; every part passes but the ones `ends` names. */
const runOf = async (
  flow: Flow,
  ends: Readonly<Record<string, string>> = {},
): Promise<ModelRun> => {
  const ir = await Effect.runPromise(compileGraph(flow));
  const run = modelRun(planOf(ir, "p", ENV)!, {
    keys: ["k1", "k2"],
    answer: (id) => ends[id] ?? (ir.nodes[id]!.kind === "ai" ? "done" : "pass"),
  });
  expect(run.faults).toEqual([]);
  return run;
};

const P = (branch: string): Seg => ({ kind: "par", node: "P", branch });

describe("lineage: which trees a ship may go out on", () => {
  it("B-H1: no proof on an isolated branch's tree ships, in either branch order", async () => {
    const a = ["a", seq(ai("wa", "isolated_write"), check("ca"))] as const;
    const b = ["b", ai("wb", "isolated_write")] as const;
    for (const order of [
      [a, b],
      [b, a],
    ]) {
      const flow = seq(par(Object.fromEntries(order), { join: "all" }), gate, ship);
      expect((await runOf(flow)).shipped).toEqual(["blocked"]);
    }
  });

  it("B-H1b: a check beside the writing branch does not vouch for the write, in either order", async () => {
    const w = ["w", ai("we", "write_exclusive")] as const;
    const c = ["c", check("ck")] as const;
    for (const order of [
      [w, c],
      [c, w],
    ]) {
      const flow = seq(par(Object.fromEntries(order), { join: "all" }), gate, ship);
      expect((await runOf(flow)).shipped).toEqual(["blocked"]);
    }
  });

  it("W0c-A-N2: an isolated write at the root is checked but never shipped", async () => {
    const flow = seq(check("c0"), ai("iw", "isolated_write"), check("c1", "d"), gate, ship);
    const run = await runOf(flow);
    expect(run.shipped).toEqual(["shipped"]);
    expect(run.head).toBe("base");
    const trees = run.events.flatMap((e) =>
      e.type === "proof.issued" && e.data.attestation.kind === "machine_proof"
        ? [e.data.attestation.treeSha]
        : [],
    );
    expect(trees).toEqual(["base", "iw[]#1<base"]);
  });

  it("B-B7: a shadow's isolated write or spent loop leaves the ship as it was", async () => {
    const spent = loop(
      { id: "L", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 },
      check("sl", "d"),
      { repeatOn: ["fail"] },
    );
    for (const sh of [ai("iw", "isolated_write"), spent]) {
      const flow = seq(
        ai("w", "write_exclusive"),
        check("c0"),
        par({ m: ai("m", "readonly"), sh: shadow(sh) }, { join: "all" }),
        gate,
        ship,
      );
      const run = await runOf(flow, { sl: "fail" });
      expect([run.status, run.shipped]).toEqual(["completed", ["shipped"]]);
    }
  });
});

describe("joins", () => {
  it("B-B8: one passing branch is not a quorum of two", async () => {
    const flow = seq(
      check("c0"),
      par({ good: ai("ok", "readonly"), bad: check("bad", "d") }, { join: "quorum", quorum: 2 }),
      gate,
      ship,
    );
    const run = await runOf(flow, { bad: "fail" });
    expect([run.status, run.shipped]).toEqual(["failed", []]);
  });

  // §18-4 N1: a wired failure ended a concurrent all-join before a sibling could stop, so
  // the branch order chose between the failure's edge and a failed run.
  it("§18-4 N1: a concurrent join waits for the rest after a failure another could outrank", async () => {
    const branches = { a: step(tool("pa")), b: step(tool("pb")), c: step(tool("pc")) };
    for (const join of ["all", "quorum"] as const) {
      for (const maxConcurrent of [undefined, 1]) {
        const serial = maxConcurrent === undefined ? {} : { maxConcurrent };
        const flow = on(
          par(
            branches,
            join === "all" ? { id: "P", join, ...serial } : { id: "P", join, quorum: 3, ...serial },
          ),
          { fail: step(tool("h")) },
        );
        const first = async (drafts: Parameters<typeof movesOf>[1]) =>
          (await movesOf(flow, drafts)).moves.map((d) =>
            d._tag === "StartTool" ? d.at.nodeId : d._tag,
          );
        expect(await first(ran("pa", [P("a")], "fail"))).toEqual(
          maxConcurrent === undefined ? ["pb", "pc"] : ["Emit"],
        );
        // A stop, and a failure no edge leaves, already say how the join ends.
        expect(await first(crashed("pa", [P("a")]))).toEqual(["Emit"]);
        expect(await first(ran("pa", [P("a")], "reject"))).toEqual(["Emit"]);
      }
    }
  });

  it("a stopped branch does not end a concurrent join whose sibling writes the main line", async () => {
    const flow = par(
      { a: step(tool("pa")), w: ai("we", "write_exclusive") },
      { id: "P", join: "all" },
    );
    const { moves } = await movesOf(flow, crashed("pa", [P("a")]));
    expect(moves.map((d) => d._tag)).toEqual(["StartAi"]);
  });

  // The inner join may end at once on `reject`, which nothing wires, so that failure must win
  // over the sibling's `fail`, which only the outer container wires.
  it("a failure nothing wires outranks one an outer container wires", async () => {
    const inner = par({ a: step(tool("pa")), b: step(tool("pb")) }, { id: "P", join: "all" });
    const flow = on(par({ i: inner, r: ai("r", "readonly") }, { id: "O", join: "all" }), {
      fail: step(tool("h")),
    });
    const run = await runOf(flow, { pa: "fail", pb: "reject" });
    expect(run.events.at(-1)).toMatchObject({
      type: "run.failed",
      data: { cause: { nodeId: "pb", why: "unwired_port", port: "reject" } },
    });
  });

  // §20 N1: an item that ended on a port named like the failure is not the one that failed.
  it("names the map item that stopped, not one whose port has the failure's name", async () => {
    const M = (key: string): Seg => ({ kind: "map", node: "m", key });
    const flow = map({ sourceId: "files" }, ai("x", "readonly", ["crash"]), {
      id: "m",
      keySelectorId: "path",
      maxItems: 4,
    });
    const { moves } = await movesOf(flow, [
      { type: "map.expanded", scope: [], nodeId: "m", data: { keys: ["a", "b"] } },
      ...ran("x", [M("a")], "crash"),
      ...crashed("x", [M("b")]),
    ]);
    expect(moves).toMatchObject([
      { drafts: [{ data: { failure: "crash", cause: { nodeId: "x", scope: [M("b")] } } }] },
    ]);
  });
});

describe("audit round 1 (Opus, 2026-12-22)", () => {
  const LOOP = { id: "L", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 };
  const tail = (id: string) => seq(ai(id, "readonly"), shadow(ai(`sh_${id}`, "readonly")));

  it("B1: a shadow last in a par, map or loop runs once, and the run goes on past it", async () => {
    const M = { id: "m", keySelectorId: "path", maxItems: 4 };
    const held: ReadonlyArray<readonly [string, Flow, number]> = [
      ...(["all", "allSettled"] as const).map(
        (join) => [join, par({ a: tail("a"), b: ai("b", "readonly") }, { join }), 1] as const,
      ),
      [
        "serial",
        par({ a: tail("a"), b: ai("b", "readonly") }, { join: "all", maxConcurrent: 1 }),
        1,
      ],
      ["map", map({ sourceId: "files" }, tail("a"), M), 2],
      ["loop", loop(LOOP, seq(check("a1", "d"), tail("a")), { repeatOn: ["fail"] }), 1],
      [
        "deep",
        loop(
          LOOP,
          par({ a: seq(check("a1", "d"), tail("a")), b: ai("b", "readonly") }, { join: "all" }),
          { repeatOn: ["fail"] },
        ),
        1,
      ],
    ];
    for (const [name, flow, times] of held) {
      const run = await runOf(seq(check("c0"), flow, gate, ship));
      const ranShadow = run.events.filter((e) => e.type === "node.started" && e.nodeId === "sh_a");
      expect([name, run.status, run.shipped, ranShadow.length]).toEqual([
        name,
        "completed",
        ["shipped"],
        times,
      ]);
      expect([name, (await runOf(flow)).status]).toEqual([name, "completed"]);
    }
  });

  it("B1: an empty map whose items end in a shadow still leads on to the Gate and the ship", async () => {
    const m = map({ sourceId: "files" }, tail("a"), {
      id: "m",
      keySelectorId: "path",
      maxItems: 4,
    });
    const ir = await Effect.runPromise(compileGraph(seq(check("c0"), m, gate, ship)));
    const run = modelRun(planOf(ir, "p", ENV)!, { keys: [], answer: () => "pass" });
    expect([run.status, run.shipped, run.faults]).toEqual(["completed", ["shipped"], []]);
  });

  it("a branch that ended without running a node counts for the join (an empty map)", async () => {
    const flow = par(
      {
        e: map({ sourceId: "files" }, step(tool("t")), {
          id: "m",
          keySelectorId: "path",
          maxItems: 4,
        }),
        b: step(tool("pb")),
      },
      { id: "P", join: "any" },
    );
    const { moves } = await movesOf(flow, [
      { type: "map.expanded", scope: [P("e")], nodeId: "m", data: { keys: [] } },
    ]);
    expect(moves.map((d) => (d._tag === "Emit" ? d.drafts[0]!.type : d._tag))).toEqual([
      "join.resolved",
    ]);
  });

  it("B3: a stop starts no idle branch once the writing branch has ended", async () => {
    const flow = par(
      { w: ai("we", "write_exclusive"), a: step(tool("pa")), b: ai("pb", "readonly") },
      { id: "P", join: "all" },
    );
    const { moves } = await movesOf(flow, [
      ...ran("we", [P("w")], "done"),
      ...crashed("pa", [P("a")]),
    ]);
    expect(moves.map((d) => (d._tag === "Emit" ? d.drafts[0]!.type : d._tag))).toEqual([
      "join.resolved",
    ]);
  });
});

/*
 * Codex audit of 837f5dc: one approval lets one ship out. The engine alone does not hold that
 * (it ships twice in each of these), so doctor refuses the manuscripts.
 */
describe("one ship an approval", () => {
  const again = (body: Flow) =>
    loop({ id: "L", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 }, body, {
      repeatOn: ["fail"],
    });
  const M = { id: "m", keySelectorId: "path", maxItems: 4, maxConcurrent: 1 };
  const SHIPS_TWICE = "shipped twice on one approval";
  const judged = async (flow: Flow) => {
    const ir = await Effect.runPromise(compileGraph(flow));
    const run = modelRun(planOf(ir, "p", ENV)!, {
      keys: ["k1", "k2"],
      answer: (id) => (id === "bad" ? "fail" : "pass"),
    });
    const refused = doctor(ir, NON_ANTHROPIC_CAST, { visibility: "private" }).map((d) => d.code);
    return { refused, status: run.status, shipped: run.shipped, faults: run.faults };
  };

  it("doctor refuses a serial map whose items would each ship", async () => {
    expect(await judged(seq(check("c0"), gate, map({ sourceId: "files" }, ship, M)))).toMatchObject(
      { refused: ["SHIP_BEFORE_JOIN_FORBIDDEN"], faults: [SHIPS_TWICE] },
    );
  });

  it("doctor refuses a serial all-join that would fail after its ship went out", async () => {
    const held = par({ a: ship, b: check("bad", "d") }, { join: "all", maxConcurrent: 1 });
    expect(await judged(seq(check("c0"), gate, held))).toMatchObject({
      refused: ["SHIP_BEFORE_JOIN_FORBIDDEN"],
      status: "failed",
      shipped: ["shipped"],
    });
  });

  it("doctor refuses a loop that would ship each round on the approval before it", async () => {
    expect(await judged(seq(check("c0"), gate, again(seq(ship, check("bad", "d")))))).toMatchObject(
      { refused: ["REPEATED_SHIP_FORBIDDEN"], faults: [SHIPS_TWICE] },
    );
  });

  it("a loop with its own Gate ships each round on an approval of its own", async () => {
    expect(await judged(seq(check("c0"), again(seq(gate, ship, check("bad", "d")))))).toMatchObject(
      { refused: [], shipped: ["shipped", "shipped"], faults: [] },
    );
  });
});

/** Drives `flow` on a store; AIs submit nothing here, so only checks, Gates and ships run. */
const driveChecks = (flow: Flow) =>
  withStore(
    Effect.gen(function* () {
      const ir = yield* Effect.orDie(compileGraph(flow));
      yield* startFor(ir, { cast: NON_ANTHROPIC_CAST });
      const ranChecks: string[] = [];
      const layer = Layer.mergeAll(
        Layer.succeed(AiExecutor, {
          run: () => Effect.die("not called"),
          seal: () => Effect.die("not called"),
        }),
        Layer.succeed(ToolRunner, {
          check: ({ node }) =>
            Effect.sync(() => {
              ranChecks.push(node.id);
              return { _tag: "exited" as const, port: "pass" };
            }),
          fingerprint: Effect.succeed({ toolchainDigest: ENV.toolchainDigest, depsDigest: "d" }),
        }),
        Layer.succeed(GateDesk, { present: () => Effect.die("not called") }),
        Layer.succeed(Shipper, { ship: () => Effect.die("not called") }),
        Layer.succeed(MapSource, { keys: () => Effect.die("not called") }),
        Layer.succeed(BrokerHost, {
          open: () => Effect.succeed({ handler: () => Promise.resolve(new Response()) }),
        }),
        Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
      );
      yield* Effect.exit(drive("r", "simulate").pipe(Effect.provide(layer)));
      const events: ReadonlyArray<DurableEvent> = yield* Effect.orDie(readRunEvents("r", 0));
      return { ranChecks, events };
    }),
  );

describe("W0c-A-B5: a shadow's check proves nothing", () => {
  it("records its result, but neither a proof nor a cached pass for the main line", async () => {
    const { ranChecks, events } = await driveChecks(
      seq(par({ m: check("m", "d"), sh: shadow(check("sc")) }, { join: "all" }), check("after")),
    );
    expect(ranChecks).toEqual(["m", "sc", "after"]);
    expect(events.filter((e) => e.type === "check.finished").map((e) => e.nodeId)).toEqual([
      "m",
      "sc",
      "after",
    ]);
    const proofs = events.flatMap((e) => (e.type === "proof.issued" ? [e.data] : []));
    expect(
      proofs.map((d) => [(d.attestation as { checkId?: string }).checkId, d.reusedFrom]),
    ).toEqual([
      ["d", undefined],
      ["c", undefined],
    ]);
    expect(events.at(-1)!.type).toBe("run.completed");
  });

  it("may still read a pass the main line cached", async () => {
    const { ranChecks, events } = await driveChecks(
      seq(check("c0"), par({ m: check("m", "d"), sh: shadow(check("sc")) }, { join: "all" })),
    );
    expect(ranChecks).toEqual(["c0", "m"]);
    expect(events.filter((e) => e.type === "check.finished" && e.nodeId === "sc")).toHaveLength(1);
    expect(events.filter((e) => e.type === "proof.issued")).toHaveLength(2);
  });
});
