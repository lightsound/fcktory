import { describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import { drive } from "../../src/engine/drive.ts";
import { AiExecutor, MapSource, ToolRunner } from "../../src/engine/services.ts";
import { startRun } from "../../src/engine/start.ts";
import { doctor } from "../../src/ir/doctor.ts";
import { compileGraph, loop, map, on, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import type { Cast, Flow, RepoPolicy, RoleBinding, StepDef } from "../../src/ir/types.ts";
import { ENV } from "../support/hand-log.ts";
import { withStore } from "../support/harness.ts";
import { scriptedParts } from "../support/scripted.ts";
import { customAi, customTool, STRICT_OBJ } from "../support/sim-plans.ts";
import { logOf } from "../support/stage.ts";

/*
 * What doctor pairs, held against what a driven run shows a review: the tree it starts on
 * and the answers it is told (docs/design/m4-quota-switch.md §4; audit A1 of M4-3a-1c). A par or
 * map is left by whichever port decides it, and then the files of every branch are in the tree,
 * and all that they submitted is told.
 */

const CLAUDE: RoleBinding = {
  vendor: "anthropic",
  cli: "claude",
  accountId: "a",
  model: "c",
  authProfile: "subscription",
};
/** Whoever else works there is of another company, so that a pair is of `impl` alone. */
const OTHER: RoleBinding = { ...CLAUDE, vendor: "openai", cli: "codex", accountId: "o" };
const CAST: Cast = { "@dev": CLAUDE, "@rev": CLAUDE, "@other": OTHER };
const LOOSE: RepoPolicy = { visibility: "private", reviewIndependence: "context" };

type Make = () => Flow;
const by =
  (workspace: string): Make =>
  () =>
    step({ ...customAi("impl", "@dev"), workspace } as StepDef);
const make = by("write_exclusive");
const other = step({ ...customAi("other", "@other"), workspace: "readonly" } as StepDef);
const rev = step({
  ...customAi("rev", "@rev"),
  station: "council_room",
  workspace: "readonly",
} as StepDef);
/** Another company's writer: what it is given stays in what it leaves. */
const w2 = step(customAi("w2", "@other"));
/** A check that fails, and one that passes. */
const bad = step(customTool("bad", "bad"));
const bad2 = step(customTool("bad2", "bad2"));
const good = (id = "good") => step(customTool(id, "good"));
const fix = step({
  ...customAi("fix", "@other"),
  workspace: "readonly",
  portJsonSchemas: { done: STRICT_OBJ, more: STRICT_OBJ },
} as StepDef);
const gate = step({
  kind: "gate",
  id: "gate",
  label: "gate",
  station: "control_tower",
  portJsonSchemas: { approve: STRICT_OBJ },
});

const P = (branches: Record<string, Flow>, more: object = {}, id = "P") =>
  par(branches, { id, join: "all", ...more });
const TURNS = { maxConcurrent: 1 };
const L = { id: "L", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 2 };
const again = (flow: Flow, more: object = {}) =>
  loop({ ...L, ...more }, flow, { repeatOn: ["fail"] });
const each = (flow: Flow, maxItems = 2, more: object = {}) =>
  map({ sourceId: "files" }, flow, { id: "M", keySelectorId: "k", maxItems, ...more });

/** Runs `flow` with "bad" failing: what doctor says by default, and what the reviews saw. */
const run = (flow: Flow) =>
  withStore(
    Effect.gen(function* () {
      const graph = yield* compileGraph(flow);
      const said = doctor(graph, CAST, { visibility: "private" });
      const env = { ...ENV, toolchainDigest: "vp-1.10.0", depsDigest: "deps-v1" };
      yield* startRun({ runId: "r", graph, cast: CAST, policy: LOOSE, mode: "simulate", env });
      const parts = yield* scriptedParts("r", graph, LOOSE);
      /** Whose work each tree holds. A tree is an execution's own: the script's names meet. */
      const holds = new Map<string, ReadonlySet<string>>();
      const starts: Array<{ readonly tree: string; readonly told: ReadonlyArray<string> }> = [];
      const failing = Layer.effect(
        ToolRunner,
        Effect.map(ToolRunner, (runner) => ({
          ...runner,
          check: (request: Parameters<typeof runner.check>[0]) =>
            request.node.id.startsWith("bad")
              ? Effect.succeed({ _tag: "exited" as const, port: "fail" })
              : runner.check(request),
        })),
      ).pipe(Layer.provide(parts));
      const watched = Layer.effect(
        AiExecutor,
        Effect.map(AiExecutor, (ai) => ({
          ...ai,
          run: (request: Parameters<typeof ai.run>[0]) => {
            if (request.node.id === "rev")
              starts.push({
                tree: request.inputTreeSha,
                told: request.input.ports.map(({ nodeId }) => nodeId),
              });
            const { workspace, id } = request.node;
            const writes = workspace === "write_exclusive" || workspace === "isolated_write";
            return ai.run(request).pipe(
              Effect.map((out) => {
                if (out._tag !== "submitted" || !writes) return out;
                const treeSha = `tree-${request.execId}`;
                holds.set(treeSha, new Set([...(holds.get(request.inputTreeSha) ?? []), id]));
                return { ...out, treeSha };
              }),
            );
          },
        })),
      ).pipe(Layer.provide(parts));
      const items = Layer.succeed(MapSource, {
        keys: ({ map }) => Effect.succeed(["k1", "k2"].slice(0, map.maxItems)),
      });
      const all = Layer.mergeAll(parts, failing, watched, items);
      yield* Effect.exit(drive("r", "simulate").pipe(Effect.provide(all)));
      const log = yield* logOf();
      return {
        messages: said.map(({ message }) => message),
        codes: [...new Set(said.map(({ code }) => code))],
        reviewed: starts.length > 0,
        saw: starts.some(({ tree }) => holds.get(tree)?.has("impl") === true),
        told: starts.some(({ told }) => told.includes("impl")),
        shared: log.find((e) => e.type === "gate.opened")?.data.sharedVendors,
      };
    }),
  );

const seen = (make: Make): ReadonlyArray<readonly [string, Flow]> => [
  ["in turn, left by a later check", on(P({ a: make(), b: bad }, TURNS), { fail: rev })],
  ["side by side, left by a check", on(P({ a: make(), b: bad }), { fail: rev })],
  ["side by side, the check first", on(P({ b: bad, a: make() }), { fail: rev })],
  ["the next round, in the branch before", again(P({ a: rev, b: make(), c: bad }, TURNS))],
  ["the next round, side by side", again(P({ a: rev, b: make(), c: bad }))],
  ["the next round, before it in its own branch", again(P({ a: seq(rev, make()), b: bad }))],
  ["a shadow beside it", on(P({ a: make(), s: shadow(other), b: bad }), { fail: rev })],
  ["a loop spent", again(P({ a: make(), b: bad }), { maxAuto: 1, maxTotal: 1, onExhausted: rev })],
  [
    "a par in a branch, left by the outer one's check",
    on(P({ in: P({ a: make(), x: good() }, {}, "Q"), b: bad }), { fail: rev }),
  ],
  [
    "a par in a branch, left with the outer one by its own check",
    on(P({ in: P({ a: make(), x: bad }, {}, "Q"), b: good() }), { fail: rev }),
  ],
  ["a map whose items hold it", on(each(P({ a: make(), b: bad }), 2, TURNS), { fail: rev })],
  ["a map in a loop", again(each(P({ a: rev, b: make(), c: bad }, TURNS), 1, TURNS))],
  ["a step after it, then a review", on(P({ a: make(), b: bad }), { fail: seq(other, rev) })],
  [
    "allSettled, left by a pass beside",
    on(P({ a: make(), b: good() }, { join: "allSettled" }), { pass: rev }),
  ],
  ["in turn, left by an earlier pass", on(P({ b: good(), a: make() }, TURNS), { pass: rev })],
  [
    "the round after, from a loop and a par inside",
    again(
      loop(
        { ...L, id: "K" },
        P({
          x: P({ a: rev, b: on(fix, { done: make() }), c: bad }, {}, "Q"),
          y: other,
        }),
        {
          repeatOn: ["more"],
        },
      ),
    ),
  ],
];

const unseen = (make: Make): ReadonlyArray<readonly [string, Flow]> => [
  ["in turn, a check before it fails", on(P({ b: bad, a: make() }, TURNS), { fail: rev })],
  [
    "its own branch fails before it",
    on(P({ a: on(bad, { pass: make() }), b: other }), { fail: rev }),
  ],
  ["a review beside it", P({ a: make(), b: rev })],
  [
    "a review before the par",
    seq(good("first"), seq(rev, on(P({ a: make(), b: bad }), { fail: good() }))),
  ],
  [
    "a map of one item that fails before it",
    on(each(on(bad, { pass: make() }), 1, TURNS), { fail: rev }),
  ],
];

const ALL = { join: "quorum", quorum: 2, maxConcurrent: 1 };
/** A quorum in turn that needs every branch ends at its first failure, as an `all` does. */
const quorums = (make: Make): ReadonlyArray<readonly [name: string, flow: Flow, seen: boolean]> => [
  ["two of two", on(P({ b: bad, a: make() }, ALL), { fail: rev }), false],
  [
    "two of two and a shadow",
    on(P({ b: bad, s: shadow(other), a: make() }, ALL), { fail: rev }),
    false,
  ],
  ["two of three", on(P({ b: bad, a: make(), c: bad2 }, ALL), { fail: rev }), true],
  [
    "two of two side by side",
    on(P({ b: bad, a: make() }, { ...ALL, maxConcurrent: 2 }), { fail: rev }),
    true,
  ],
];

/**
 * An earlier branch or item where the work and then another's write are, before a review: with a
 * copy of its own first, the writer's tree is made from the copy, and is handed on.
 */
const onward = (make: Make): ReadonlyArray<readonly [string, Flow]> => [
  ["a writer after it", P({ a: seq(make(), w2), b: rev }, TURNS)],
  ["a check between", P({ a: seq(make(), good(), w2), b: rev }, TURNS)],
  ["the next item", each(seq(rev, make(), w2), 2, TURNS)],
  [
    "a par inside, all in its one branch",
    P({ a: P({ x: seq(make(), w2), y: good() }, TURNS, "Q"), b: rev }, TURNS),
  ],
  [
    "a writer in a par after it",
    P({ a: seq(make(), P({ x: w2, y: good() }, {}, "Q")), b: rev }, TURNS),
  ],
  [
    "a writer the loop inside comes back to",
    P({ a: again(seq(w2, make(), bad)), b: rev }, { ...TURNS, join: "allSettled" }),
  ],
];

const REFUSED = ["VENDOR_INDEPENDENCE_VIOLATION"];

describe("a review after a par or map is left by another branch", () => {
  for (const [name, flow] of seen(make))
    it(`sees the work, and is refused it by default: ${name}`, async () => {
      const { saw, told, codes } = await run(flow);
      expect({ saw, told, codes }).toEqual({ saw: true, told: true, codes: REFUSED });
    });

  for (const [name, flow] of unseen(make))
    it(`does not see it, and is let be: ${name}`, async () => {
      const { saw, told, codes, reviewed } = await run(flow);
      expect({ saw, told, codes, reviewed }).toEqual({
        saw: false,
        told: false,
        codes: [],
        reviewed: true,
      });
    });

  // doctor lets no main line write in one (m4-parallel.md §9).
  for (const workspace of ["isolated_write", "readonly"])
    for (const [name, flow, seen] of quorums(by(workspace)))
      it(`${seen ? "is" : "is not"} after the work in a quorum: ${workspace}, ${name}`, async () => {
        const { saw, told, codes, reviewed } = await run(flow);
        expect({ any: saw || told, codes, reviewed }).toEqual({
          any: seen,
          codes: seen ? REFUSED : [],
          reviewed: true,
        });
      });

  describe("in a later branch or item, one at a time", () => {
    for (const workspace of ["write_exclusive", "isolated_write"])
      for (const [name, flow] of onward(by(workspace)))
        it(`sees the work in the tree, and the Gate says so: ${workspace}, ${name}`, async () => {
          const { saw, told, codes, shared } = await run(seq(flow, gate));
          expect({ saw, told, codes }).toEqual({ saw: true, told: false, codes: REFUSED });
          expect(shared).toEqual(["anthropic"]);
        });

    // What a design said may be in what the writer wrote, but none of its files: no pair (§4).
    for (const [name, flow] of onward(by("readonly")))
      it(`sees nothing of a design another wrote by: ${name}`, async () => {
        const { saw, told, codes, shared } = await run(seq(flow, gate));
        expect({ saw, told, codes, shared }).toEqual({
          saw: false,
          told: false,
          codes: [],
          shared: undefined,
        });
      });

    const make = by("isolated_write");
    for (const [name, flow] of [
      ["a writer before it", P({ a: seq(w2, make()), b: rev }, TURNS)],
      [
        "a writer after the par inside that the copy stays in",
        P({ a: seq(P({ x: make(), y: good() }, {}, "Q"), w2), b: rev }, TURNS),
      ],
      ["a reader after it", P({ a: seq(make(), other), b: rev }, TURNS)],
      ["side by side", P({ a: seq(make(), w2), b: rev })],
    ] as const)
      it(`sees nothing of a copy: ${name}`, async () => {
        const { saw, told, codes, shared, reviewed } = await run(seq(flow, gate));
        expect({ saw, told, codes, shared, reviewed }).toEqual({
          saw: false,
          told: false,
          codes: [],
          shared: undefined,
          reviewed: true,
        });
      });
  });

  // A copy of its own, or a design: no file of it is in the tree, but what it submitted is told
  // once the par is joined (m4-parallel.md §9), and a review of that is one all the same.
  for (const workspace of ["isolated_write", "readonly"]) {
    for (const [name, flow] of seen(by(workspace)))
      it(`is told the answer, and is refused it by default: ${workspace}, ${name}`, async () => {
        const { saw, told, codes } = await run(flow);
        expect({ saw, told, codes }).toEqual({ saw: false, told: true, codes: REFUSED });
      });

    const make = by(workspace);
    const more = [
      ["a review in the next branch", P({ a: make(), b: rev }, TURNS)],
      ["a shadow's work", on(P({ a: good(), s: shadow(make()), b: bad }), { fail: rev })],
      [
        "a shadow's work, in a par inside",
        on(P({ a: P({ x: good(), s: shadow(make()) }, {}, "Q"), b: bad }), { fail: rev }),
      ],
      [
        "work in a par inside a shadow",
        on(P({ a: good(), s: shadow(P({ x: good("x"), y: make() }, {}, "Q")), b: bad }), {
          fail: rev,
        }),
      ],
      [
        "work and its review in one shadow",
        seq(
          P({ a: other, s: shadow(on(P({ x: make(), y: bad }, {}, "Q"), { fail: rev })) }),
          good("after"),
        ),
      ],
    ] as const;
    for (const [name, flow] of [...unseen(make), ...more])
      it(`is told nothing, and is let be: ${workspace}, ${name}`, async () => {
        const { saw, told, codes, reviewed } = await run(flow);
        expect({ saw, told, codes, reviewed }).toEqual({
          saw: false,
          told: false,
          codes: [],
          reviewed: true,
        });
      });

    it(`says so, and so does the Gate: ${workspace}`, async () => {
      const flow = on(P({ a: by(workspace)(), b: bad }), { fail: seq(rev, gate) });
      const { messages, shared } = await run(flow);
      expect(messages).toEqual([
        "council 'rev' (@rev) runs once par 'P' is left by a branch beside 'impl' (@dev) and reads the answer it submitted, and they share vendor 'anthropic'",
      ]);
      expect(shared).toEqual(["anthropic"]);
    });
  }

  it("says why, and the Gate says that one company did both", async () => {
    const { messages, shared } = await run(on(P({ a: make(), b: bad }), { fail: seq(rev, gate) }));
    expect(messages).toEqual([
      "council 'rev' (@rev) runs once par 'P' is left by a branch beside 'impl' (@dev) and reviews the files it wrote, and they share vendor 'anthropic'",
    ]);
    expect(shared).toEqual(["anthropic"]);
    // Past a loop inside the one that repeats.
    const spent = await run(
      again(
        loop({ ...L, id: "K" }, P({ a: rev, b: on(fix, { done: make() }), c: bad }), {
          repeatOn: ["more"],
        }),
        {
          onExhausted: gate,
        },
      ),
    );
    expect(spent.shared).toEqual(["anthropic"]);
    const items = await run(on(each(P({ a: make(), b: bad }), 2, TURNS), { fail: rev }));
    expect(items.messages).toHaveLength(1);
  });
});
