import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import { compileGraph, loop, map, on, par, seq, step } from "../../src/ir/dsl.ts";
import type { Flow, StepDef } from "../../src/ir/types.ts";
import type { DurableEvent } from "../../src/schema/types.ts";
import { startFor } from "../support/created.ts";
import { ENV, tool } from "../support/hand-log.ts";
import { withStore } from "../support/harness.ts";
import { customAi, NON_ANTHROPIC_CAST, STRICT_OBJ } from "../support/sim-plans.ts";
import { ended, logOf, makeStage, settle } from "../support/stage.ts";

/*
 * What the driver makes of a map's keys (docs/design/m4-parallel.md §12, M4-1b-4): their
 * order and number, whatever the source answers, and proofs that never pass from one item
 * to another or to the whole tree.
 */

const ai = (id: string, more: object = {}) =>
  step({ ...customAi(id, "@codex_dev"), workspace: "readonly", ...more } as StepDef);
const check = (id: string, checkId?: string) =>
  step({
    ...(tool(id, checkId) as Extract<StepDef, { kind: "tool" }>),
    exitCodePortMap: { "0": "pass", "1": "fail" },
  });
const each = (body: Flow, more: object = {}) =>
  map({ sourceId: "changed_files" }, body, {
    id: "M",
    keySelectorId: "path",
    maxItems: 3,
    ...more,
  });

const keyOf = (scope: DurableEvent["scope"]) =>
  scope.flatMap((s) => (s.kind === "map" ? [s.key] : [])).at(-1);

type Stage = Effect.Success<ReturnType<typeof makeStage>>;

const staged = (
  flow: Flow,
  options: NonNullable<Parameters<typeof makeStage>[0]>,
  use: (stage: Stage) => Effect.Effect<void>,
) =>
  withStore(
    Effect.gen(function* () {
      const graph = yield* Effect.orDie(compileGraph(flow));
      yield* startFor(graph, {
        cast: NON_ANTHROPIC_CAST,
        ...(options.mode === undefined ? {} : { mode: options.mode }),
      });
      const stage = yield* makeStage(options);
      const fiber = yield* stage.drive();
      yield* use(stage);
      const exit = yield* ended(fiber);
      expect(stage.faults).toEqual([]);
      return { exit, log: yield* logOf(), stage };
    }),
  );
const keysIn = (log: ReadonlyArray<DurableEvent>) =>
  log.flatMap((e) => (e.type === "map.expanded" ? [e.data.keys] : []));
const failed = (exit: unknown) =>
  JSON.stringify(Exit.isExit(exit) && Exit.isFailure(exit) ? exit.cause : exit);

describe("a map's keys (§12)", () => {
  it("are written once each and in code-unit order, whatever the source answers", async () => {
    const keys = ["b", "a", "é", "B", "a", "\u{1f600}", "\uffee"];
    const { log } = await staged(each(check("t"), { maxItems: 6 }), { keys }, (stage) =>
      Effect.sync(() => {
        for (const name of stage.names()) stage.end(name);
      }),
    );
    expect(keysIn(log)).toEqual([["B", "a", "b", "é", "\u{1f600}", "\uffee"]]);
    expect(log.at(-1)!.type).toBe("run.completed");
  });

  it("are asked for with the map, the run's base tree and the tree the items read", async () => {
    const writer = ai("w", { workspace: "write_exclusive" });
    const { stage } = await staged(seq(writer, each(check("t"))), { tree: () => "written" }, (s) =>
      Effect.gen(function* () {
        s.end("w");
        yield* settle;
        for (const name of s.names()) s.end(name);
      }),
    );
    expect(stage.expanded).toHaveLength(1);
    expect(stage.expanded[0]).toMatchObject({
      map: { id: "M", sourceId: "changed_files", keySelectorId: "path", maxItems: 3 },
      baseTreeSha: ENV.baseTreeSha,
      treeSha: "written",
      scope: [],
    });
  });

  it("fail the run at the map, by name and number, past maxItems, before any item starts", async () => {
    const keys = ["d", "a", "b", "c"];
    const { exit, log, stage } = await staged(each(ai("m")), { keys }, () => Effect.void);
    expect(failed(exit)).toContain("map 'M' has 4 items, more than its maxItems 3");
    expect(stage.called).toEqual([]);
    expect(keysIn(log)).toEqual([]);
    expect(log.at(-1)).toMatchObject({
      type: "run.failed",
      data: { failure: "crash", cause: { nodeId: "M", scope: [], why: "defect" } },
    });
  });

  it("count each once towards maxItems, which is itself allowed", async () => {
    const keys = ["a", "b", "c", "a"];
    const { log } = await staged(each(check("t")), { keys }, (stage) =>
      Effect.sync(() => {
        for (const name of stage.names()) stage.end(name);
      }),
    );
    expect(log.at(-1)!.type).toBe("run.completed");
  });
});

describe("a live check in a map (§12)", () => {
  /** The check of every item, then the same check on the whole tree; the round runs twice. */
  const twice = loop(
    { id: "L", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 2 },
    seq(each(check("t", "c")), check("whole", "c"), check("again", "other")),
    { repeatOn: ["fail"] },
  );
  const rounds = (stage: Stage) =>
    Effect.gen(function* () {
      while (stage.names().length > 0) {
        // `again` sends the first round back, and lets the second one go.
        const first = stage.called.filter((name) => name === "again").length === 1;
        for (const name of stage.names())
          stage.end(name, name === "again" && first ? "fail" : "pass");
        yield* settle;
      }
    });

  it("proves its own item alone: not the next item, nor the tree; the same item again it does", async () => {
    const { log, stage } = await staged(twice, { mode: "live", keys: ["a", "b"] }, rounds);
    expect(log.at(-1)!.type).toBe("run.completed");
    // Every item ran, and the whole tree's check too; the second round ran none of them.
    expect(stage.called.toSorted()).toEqual(["again", "again", "t@a", "t@b", "whole"]);
    const proofs = log.flatMap((e) =>
      e.type === "proof.issued" && e.data.attestation.kind === "machine_proof"
        ? [[e.data.attestation.checkId, e.data.attestation.checkSpecDigest, e.data.reusedFrom]]
        : [],
    );
    const own = proofs.filter(([id]) => id === "c");
    expect(own).toHaveLength(6);
    expect(own.slice(3).every(([, , from]) => from !== undefined)).toBe(true);
    expect(new Set(own.map(([, digest]) => digest)).size).toBe(3);
  });

  it("reads the plain digest outside a map: the one a ship's evidence is matched on", async () => {
    const graph = await Effect.runPromise(compileGraph(twice));
    const whole = graph.nodes["whole"] as { readonly checkSpecDigest: string };
    const { log } = await staged(twice, { mode: "live", keys: ["a", "b"] }, rounds);
    const plain = log.filter(
      (e) =>
        e.type === "proof.issued" &&
        e.data.attestation.kind === "machine_proof" &&
        e.data.attestation.checkSpecDigest === whole.checkSpecDigest,
    );
    expect(plain).toHaveLength(2);
  });
});

describe("maps in maps and in rounds (§12, audit N2 and N4)", () => {
  /** Ends whatever is under way, on the port `end` says or the one that goes on. */
  const drain = (stage: Stage, end: (name: string) => string | undefined = () => undefined) =>
    Effect.gen(function* () {
      while (stage.names().length > 0) {
        for (const name of stage.names()) stage.end(name, end(name));
        yield* settle;
      }
    });

  it("checks each key of a serial inner map, and reuses a pass for the same key alone", async () => {
    const inner = each(check("t", "c"), { id: "N", maxConcurrent: 1 });
    const { log, stage } = await staged(
      each(inner, { maxConcurrent: 1 }),
      { mode: "live", keys: ["a", "b"] },
      drain,
    );
    expect(log.at(-1)!.type).toBe("run.completed");
    expect(stage.called).toEqual(["t@a@a", "t@a@b"]);
  });

  /** Two rounds of a map, each followed by z; the second finds what `second` says. */
  const again = async (second: ReadonlyArray<string>, around: (items: Flow) => Flow = (m) => m) => {
    const keys = ["a", "gone"];
    const items = each(seq(ai("m"), check("t")), { maxConcurrent: 1 });
    const flow = loop(
      { id: "L", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 2 },
      seq(ai("w"), around(items), ai("z"), check("again", "o")),
      { repeatOn: ["fail"] },
    );
    const { stage, log } = await staged(flow, { mode: "live", keys }, (s) =>
      drain(s, (name) => {
        if (name !== "again" || s.called.filter((n) => n === "again").length > 1) return undefined;
        keys.splice(0, keys.length, ...second);
        return "fail";
      }),
    );
    expect(log.at(-1)!.type).toBe("run.completed");
    const told = (name: string) => {
      const { ports, checks } = stage.asked.get(name)!.input;
      return [...ports, ...checks].map((r) => {
        const places = r.scope.flatMap((s) =>
          s.kind === "loop" ? [`#${s.iteration}`] : s.kind === "map" ? [`@${s.key}`] : [],
        );
        return [r.nodeId, ...places].join("");
      });
    };
    return { told, stage };
  };

  it("tells what follows of this round's items alone, once one is no longer there", async () => {
    const { told } = await again(["a", "new"]);
    expect(told("z")).toEqual(["z#1", "w#2", "m#2@a", "m#2@new", "again#1", "t#2@a", "t#2@new"]);
    // An item is told of the round before it (§9), but not of one that is gone.
    const before = ["m#1@a", "z#1", "w#2", "t#1@a", "again#1"];
    expect(told("m@a")).toEqual(before);
    expect(told("m@new")).toEqual(before);
  });

  it("tells an item's AI how its own check failed the round before, with the report", async () => {
    const report = {
      artifactId: "report-a",
      kind: "check_report",
      title: "t",
      mimeType: "text/plain",
      byteSize: 12,
      sha256: "a".repeat(64),
      uri: "artifacts/report-a.txt",
    } as const;
    const keys = ["a", "bad"];
    const item = seq(ai("m"), on(check("t"), { pass: ai("good"), fail: ai("poor") }));
    const flow = loop(
      { id: "L", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 2 },
      seq(each(item, { maxConcurrent: 1 }), ai("z"), check("again", "o")),
      { repeatOn: ["fail"] },
    );
    const { log, stage } = await staged(flow, { mode: "live", keys }, (s) =>
      Effect.gen(function* () {
        let round = 1;
        while (s.names().length > 0) {
          for (const name of s.names()) {
            const fails = round === 1 && /^(t@|again)/.test(name);
            if (fails && name === "t@a") s.tell(name, { t: "end", port: "fail", report });
            else s.end(name, fails ? "fail" : undefined);
            if (name !== "again") continue;
            keys.splice(0, keys.length, "a");
            round += 1;
          }
          yield* settle;
        }
      }),
    );
    expect(log.at(-1)!.type).toBe("run.completed");
    const { input } = stage.asked.get("m@a")!;
    const failure = input.checks.filter((c) => c.nodeId === "t");
    expect(failure).toEqual([
      {
        nodeId: "t",
        scope: [
          { kind: "loop", node: "L", iteration: 1, humanRound: 0 },
          { kind: "map", node: "M", key: "a" },
        ],
        checkId: expect.any(String),
        status: "fail",
        report,
      },
    ]);
    const after = stage.asked.get("z")!.input;
    expect(after.checks.flatMap((c) => (c.nodeId === "t" ? [c.status] : []))).toEqual(["pass"]);
    expect([...after.ports, ...after.checks].filter((r) => keyOf(r.scope) === "bad")).toEqual([]);
  });

  it("tells it of none when the map opens on nothing", async () => {
    const { told } = await again([]);
    expect(told("z")).toEqual(["z#1", "w#2", "again#1"]);
  });

  it("still tells one branch the round before of a map in another, whenever that opens again", async () => {
    const { told } = await again(["a"], (items) =>
      par({ m: items, b: seq(ai("b1"), ai("b2")) }, { id: "P", join: "all" }),
    );
    expect(told("b2")).toEqual(expect.arrayContaining(["m#1@a", "m#1@gone", "t#1@gone", "b1#2"]));
    expect(told("z").filter((r) => /^[mt]/.test(r))).toEqual(["m#2@a", "t#2@a"]);
  });

  it("drops a Gate's answer for an item with the rest", async () => {
    const gate = (id: string) =>
      step({
        kind: "gate",
        id,
        label: id,
        station: "control_tower",
        portJsonSchemas: { approve: STRICT_OBJ },
      });
    const { stage } = await again(["a"], () =>
      seq(each(gate("g"), { maxConcurrent: 1 }), gate("h")),
    );
    const { gates } = stage.asked.get("z")!.input;
    expect(gates.map((g) => [g.nodeId, g.scope.at(-1)])).toEqual([
      ["g", { kind: "map", node: "M", key: "a" }],
      ["h", { kind: "loop", node: "L", iteration: 2, humanRound: 0 }],
    ]);
  });
});
