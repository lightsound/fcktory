import { describe, expect, it } from "@effect/vitest";
import fc from "fast-check";
import { map, par, seq } from "../../src/ir/dsl.ts";
import type { Flow } from "../../src/ir/types.ts";
import type { DurableEvent, Seg } from "../../src/schema/types.ts";
import { toldAt } from "../../src/surface/findings.ts";
import {
  aiStep,
  councilWorld,
  type End,
  eventsOf,
  gate,
  inCouncil,
  place,
  says,
  two,
} from "../support/council-world.ts";

/*
 * Whatever became of the parts of a run, each review that a council of its main line asked for
 * is told of at the Gate exactly once: by each of its findings, or as one that gave none.
 */

type Scope = ReadonlyArray<Seg>;
/** A flow, and where its reviews are due once `keysAt` says what each map found, if it did. */
interface Made {
  readonly flow: Flow;
  readonly due: (
    at: Scope,
    keysAt: (scope: Scope, map: string) => ReadonlyArray<string> | undefined,
  ) => ReadonlyArray<{ readonly nodeId: string; readonly scope: Scope }>;
}
type Shape =
  | { readonly t: "work" }
  | { readonly t: "council" }
  | { readonly t: "mapped" }
  | { readonly t: "seq"; readonly of: ReadonlyArray<Shape> }
  | { readonly t: "map"; readonly of: Shape }
  | {
      readonly t: "par";
      readonly of: ReadonlyArray<Shape>;
      readonly join: "all" | "any" | "allSettled" | "unopposed";
    };

const make = (shape: Shape, names: { next: number }): Made => {
  const n = (names.next += 1);
  if (shape.t === "work")
    return { flow: aiStep(`w${n}`, { workspace: "readonly" }), due: () => [] };
  const mapped = (id: string, made: Made): Made => ({
    flow: map({ sourceId: "s" }, made.flow, { id, keySelectorId: "path", maxItems: 4 }),
    due: (at, keysAt) => {
      const keys = keysAt(at, id);
      return keys === undefined
        ? made.due(at, () => undefined)
        : keys.flatMap((key) => made.due([...at, { kind: "map", node: id, key }], keysAt));
    },
  });
  const joined = (
    id: string,
    branches: Readonly<Record<string, Made>>,
    join: Extract<Shape, { t: "par" }>["join"],
  ): Made => ({
    flow: par(
      Object.fromEntries(Object.entries(branches).map(([name, { flow }]) => [name, flow])),
      { id, join },
    ),
    due: (at, keysAt) =>
      Object.entries(branches).flatMap(([branch, { due }]) =>
        due([...at, { kind: "par", node: id, branch }], keysAt),
      ),
  });
  const id = `c${n}`;
  const review = (name: "a" | "b"): Made => ({
    flow: inCouncil(id)[name],
    due: (scope) => [{ nodeId: `${id}_${name}`, scope }],
  });
  if (shape.t === "council")
    return { flow: two(id), due: joined(id, { a: review("a"), b: review("b") }, "all").due };
  if (shape.t === "mapped") {
    const before = make({ t: "work" }, names);
    const b = review("b");
    const late: Made = { flow: seq(before.flow, b.flow), due: b.due };
    return joined(id, { a: review("a"), b: mapped(`k${n}`, late) }, "allSettled");
  }
  if (shape.t === "map") return mapped(`k${n}`, make(shape.of, names));
  const parts = shape.of.map((one) => make(one, names));
  if (shape.t === "seq")
    return {
      flow: seq(parts[0]!.flow, parts[1]!.flow),
      due: (at, keysAt) => parts.flatMap(({ due }) => due(at, keysAt)),
    };
  return joined(`p${n}`, Object.fromEntries(parts.map((one, i) => [`x${i}`, one])), shape.join);
};

const shapeArb = fc.letrec<{ shape: Shape }>((tie) => ({
  shape: fc.oneof(
    { maxDepth: 3, withCrossShrink: true },
    fc.constantFrom<Shape>({ t: "council" }, { t: "mapped" }, { t: "work" }),
    fc.record({
      t: fc.constant("seq" as const),
      of: fc.array(tie("shape"), { minLength: 2, maxLength: 2 }),
    }),
    fc.record({
      t: fc.constant("par" as const),
      of: fc.array(tie("shape"), { minLength: 2, maxLength: 3 }),
      join: fc.constantFrom("all", "any", "allSettled", "unopposed"),
    }),
    fc.record({ t: fc.constant("map" as const), of: tie("shape") }),
  ),
})).shape;

const key = (nodeId: string, scope: Scope): string => JSON.stringify([nodeId, scope]);

describe("what a Gate says of the reviews (law)", () => {
  it("names each finding and each review that gave none, exactly once", async () => {
    let gates = 0;
    let cut = 0;
    await fc.assert(
      fc.asyncProperty(
        shapeArb,
        fc.infiniteStream(fc.nat({ max: 999 })),
        fc.boolean(),
        async (shape, dice, quota) => {
          // Beside it a council that always joins, so that most runs come to their Gate.
          const made = make({ t: "par", of: [shape, { t: "council" }], join: "any" }, { next: 0 });
          const roll = (n: number) => (dice.next().value as number) % n;
          let steps = 0;
          const more = (under: ReadonlyArray<string>): End | undefined => {
            const name = under[roll(Math.max(under.length, 1))];
            if (name === undefined || (steps += 1) > 80) return undefined;
            if (name === "m" || name.startsWith("w"))
              return name !== "m" && roll(4) === 0 ? { fail: name } : [name];
            const luck = roll(12);
            if (luck === 0) return "restart";
            if (luck === 1) return { fail: name };
            if (luck === 2 && quota) return { cut: name };
            const lines = Array.from({ length: roll(3) }, () => place(1 + roll(9)));
            return [name, roll(5) === 0 ? "rejected" : "approved", says(lines)];
          };
          const { log } = await councilWorld(seq(aiStep("m"), made.flow, gate), [], {
            quota,
            more,
          });
          const at = log.findIndex((e) => e.type === "gate.opened");
          if (at < 0) return;
          gates += 1;
          const opened = eventsOf(log, "gate.opened")[0]!;
          const before = log.slice(0, at);
          const found = opened.data.findings!;
          const maps = new Map(
            eventsOf(before, "map.expanded").map((e) => [key(e.nodeId!, e.scope), e.data.keys]),
          );
          const due = made
            .due([], (scope, id) => maps.get(key(id, scope)))
            .map(({ nodeId, scope }) => key(nodeId, scope));
          const done = new Set(
            eventsOf(before, "node.completed").map((e) => key(e.nodeId!, e.scope)),
          );
          const submitted = eventsOf(before, "exec.sealing").filter(
            (e) => e.nodeId!.startsWith("c") && done.has(key(e.nodeId!, e.scope)),
          );
          if (submitted.length < due.length) cut += 1;
          const ids = submitted.flatMap((e) =>
            (e.data.output as { findings: ReadonlyArray<unknown> }).findings.map(
              (_, i) => `${e.execId}#${i}`,
            ),
          );
          expect(found.groups!.flatMap((g) => g.members).toSorted()).toEqual(ids.toSorted());
          const came = new Set(submitted.map((e) => key(e.nodeId!, e.scope)));
          expect(found.unread!.map((e) => key(e.nodeId, e.scope)).toSorted()).toEqual(
            due.filter((one) => !came.has(one)).toSorted(),
          );
          const records = eventsOf(before, "findings.reconciled").map((e: DurableEvent) =>
            key(e.nodeId!, e.scope),
          );
          expect(new Set(records).size).toBe(records.length);
          // What a person is shown is the same, in words.
          const told = toldAt(log, opened.data.gateId)!;
          expect(told.unread.map((e) => key(e.nodeId, e.scope)).toSorted()).toEqual(
            found.unread!.map((e) => key(e.nodeId, e.scope)).toSorted(),
          );
          expect(told.groups.flatMap((g) => g.members)).toHaveLength(ids.length);
        },
      ),
      { numRuns: 80, seed: 20261223 },
    );
    // The law says something: most came to a Gate, and many had a review that did not come.
    expect(gates).toBeGreaterThan(40);
    expect(cut).toBeGreaterThan(20);
  }, 60_000);
});
