import { describe, expect, it } from "@effect/vitest";
import { beside, checkSpecOf, inOrder, itemKeyOf, itemGone } from "../../src/engine/tree.ts";
import type { GraphIR } from "../../src/ir/types.ts";
import type { Seg } from "../../src/schema/types.ts";

/*
 * M4-1b-3: whose results an AI is not told (docs/design/m4-parallel.md §9): those of the
 * other branches and items of the pars and maps it runs in.
 */

const P = (branch: string, node = "P"): Seg => ({ kind: "par", node, branch });
const S = (branch: string, node = "P"): Seg => ({ kind: "par", node, branch, shadow: true });
const M = (key: string, node = "M"): Seg => ({ kind: "map", node, key });
const L = (iteration: number, humanRound = 0): Seg => ({
  kind: "loop",
  node: "L",
  iteration,
  humanRound,
});

describe("beside", () => {
  it.each<[string, ReadonlyArray<Seg>, ReadonlyArray<Seg>]>([
    ["another branch", [P("a")], [P("b")]],
    ["another item", [M("k1")], [M("k2")]],
    ["another branch, its par nested", [P("a"), P("x", "Q")], [P("b")]],
    ["a branch of the outer par, the reader's par nested", [P("a")], [P("b"), P("x", "Q")]],
    ["another branch of a nested par", [P("a"), P("x", "Q")], [P("a"), P("y", "Q")]],
    ["another item in the reader's branch", [P("a"), M("k1")], [P("a"), M("k2")]],
    ["the same item of a map in another branch", [P("a"), M("k1")], [P("b"), M("k1")]],
    ["the same branch in another item", [M("k1"), P("a")], [M("k2"), P("a")]],
    ["another branch in the same round", [L(2), P("a")], [L(2), P("b")]],
    ["another branch, whatever round its own loop is in", [P("a"), L(1)], [P("b"), L(2)]],
    ["the main line beside a shadow", [P("a")], [S("s")]],
  ])("holds back %s", (_, from, reader) => {
    expect(beside(from, reader)).toBe(true);
    expect(beside(reader, from)).toBe(true);
  });

  it.each<[string, ReadonlyArray<Seg>, ReadonlyArray<Seg>]>([
    ["what ran before any container", [], [P("a"), M("k1")]],
    ["a par that joined, to what follows it", [P("a"), M("k1")], []],
    ["a par that joined, to a later par", [P("a")], [P("b", "Q")]],
    ["a par before a map of the same name", [P("a", "M")], [M("a")]],
    ["a nested par that joined, to its branch", [P("a"), P("x", "Q")], [P("a")]],
    ["the reader's own branch and item", [P("a"), M("k1")], [P("a"), M("k1")]],
    ["another branch in an earlier round", [L(1), P("a")], [L(2), P("b")]],
    ["another branch in an earlier human round", [L(1, 0), P("a")], [L(1, 1), P("b")]],
    ["an earlier round of the reader's branch", [P("a"), L(1), M("k1")], [P("a"), L(2), M("k2")]],
  ])("hands on %s", (_, from, reader) => {
    expect(beside(from, reader)).toBe(false);
  });
});

describe("itemGone (M4-1b-4 audit N4)", () => {
  it.each<[string, ReadonlyArray<Seg>, ReadonlyArray<Seg>]>([
    ["an item of the round before", [L(1), M("a")], [L(2)]],
    ["one of a round a person asked for", [L(1, 0), M("a")], [L(1, 1)]],
    ["what is deeper in the item", [L(1), M("a"), P("x")], [L(2)]],
    ["a map nested in the item", [L(1), M("a"), M("k", "N")], [L(2)]],
    ["the same map in the same branch", [L(1), P("a"), M("k")], [L(2), P("a")]],
    ["the same branch, its own loop round again", [P("a"), L(1), M("k")], [P("a"), L(2)]],
    ["the map itself nested, in the same item", [M("x", "N"), L(1), M("a")], [M("x", "N"), L(2)]],
  ])("takes out %s", (_, from, at) => {
    expect(itemGone(from, "M", at, [])).toBe(true);
    expect(itemGone(from, "M", at, ["b", "x"])).toBe(true);
    // Its item is there again, so its results stay until new ones replace them.
    expect(itemGone(from, "M", at, ["b", "a", "k"])).toBe(false);
  });

  it.each<[string, ReadonlyArray<Seg>, ReadonlyArray<Seg>]>([
    ["what ran outside any map", [L(1)], [L(2)]],
    ["another map", [L(1), M("a", "N")], [L(2)]],
    ["a par of the same name", [L(1), P("a", "M")], [L(2)]],
    ["the same map in another branch", [L(1), P("a"), M("k")], [L(2), P("b")]],
    ["the same map in another item", [M("k1", "N"), M("a")], [M("k2", "N")]],
    ["the same map inside a branch, when one outside opens", [P("a"), M("k")], []],
    ["the same map outside, when one in a branch opens", [M("k")], [P("a")]],
  ])("leaves %s", (_, from, at) => {
    expect(itemGone(from, "M", at, [])).toBe(false);
  });
});

describe("a check's item and the spec its proof is under (M4-1b-4 audit N2)", () => {
  const plan = (mode: "live" | "simulate") => ({ mode, checkSpecDigests: { c: "d" } });

  it("is the nearest map's key, whatever is between", () => {
    expect(itemKeyOf([])).toBeUndefined();
    expect(itemKeyOf([P("a"), L(1)])).toBeUndefined();
    expect(itemKeyOf([M("out"), L(1), M("in", "N"), P("x")])).toBe("in");
  });

  it("adds a live item's key, so no two items nor the whole tree share a proof", () => {
    const live = (...scope: ReadonlyArray<Seg>) => checkSpecOf(plan("live"), "c", scope);
    expect(live(P("a"), L(1))).toBe("d");
    expect(live(M("k"))).toBe('d item "k"');
    expect(live(M("k"), M('a "b"\n', "N"))).toBe('d item "a \\"b\\"\\n"');
    // The check is told of the nearest key alone, so another outer item changes nothing.
    expect(live(M("other"), M("k", "N"))).toBe(live(M("k")));
  });

  it("is the plain one in a simulation", () => {
    expect(checkSpecOf(plan("simulate"), "c", [M("k")])).toBe("d");
  });
});

describe("inOrder (M4-1b-3 audit N1)", () => {
  const par = (id: string, ...names: ReadonlyArray<string>) => ({
    id,
    branches: names.map((name) => ({ name })),
  });
  const ir = { pars: { P: par("P", "b", "a"), Q: par("Q", "y", "x") } } as unknown as GraphIR;
  const order = (...results: ReadonlyArray<readonly [string, ReadonlyArray<Seg>]>) =>
    inOrder(
      ir,
      results.map(([id, scope]) => ({ id, scope })),
    )
      .map((r) => r.id)
      .join(" ");

  it.each<[string, string, ReadonlyArray<readonly [string, ReadonlyArray<Seg>]>]>([
    [
      "no container: as they ended",
      "2 1 3",
      [
        ["2", []],
        ["1", []],
        ["3", []],
      ],
    ],
    [
      "the rounds of a loop: as they ended",
      "2 1",
      [
        ["2", [L(1)]],
        ["1", [L(2)]],
      ],
    ],
    [
      "branches as the spec lists them",
      "b a",
      [
        ["a", [P("a")]],
        ["b", [P("b")]],
      ],
    ],
    [
      "one branch's own as they ended",
      "b2 b1 a",
      [
        ["b2", [P("b")]],
        ["a", [P("a")]],
        ["b1", [P("b")]],
      ],
    ],
    [
      "items by their key",
      "k10 k2",
      [
        ["k2", [M("k2")]],
        ["k10", [M("k10")]],
      ],
    ],
    [
      "what ran before and after a par around it",
      "before b a after",
      [
        ["before", []],
        ["a", [P("a")]],
        ["b", [P("b")]],
        ["after", []],
      ],
    ],
    [
      "a nested par inside its branch",
      "b y x a",
      [
        ["b", [P("b")]],
        ["x", [P("b"), P("x", "Q")]],
        ["a", [P("a")]],
        ["y", [P("b"), P("y", "Q")]],
      ],
    ],
    [
      "a par of an earlier round before the later one",
      "b1 a1 b2 a2",
      [
        ["a1", [L(1), P("a")]],
        ["b1", [L(1), P("b")]],
        ["a2", [L(2), P("a")]],
        ["b2", [L(2), P("b")]],
      ],
    ],
  ])("%s", (_, expected, results) => {
    expect(order(...results)).toBe(expected);
  });
});
