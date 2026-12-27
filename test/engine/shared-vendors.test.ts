import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { drive } from "../../src/engine/drive.ts";
import { policyDigestOf } from "../../src/engine/plan.ts";
import { GateDesk } from "../../src/engine/services.ts";
import { sharedVendorsOf } from "../../src/engine/shared-vendors.ts";
import { startRun } from "../../src/engine/start.ts";
import { compileGraph, loop, map, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import { verify } from "../../src/ir/verify.ts";
import type { Cast, Flow, RepoPolicy, RoleBinding } from "../../src/ir/types.ts";
import type { EventDraft, Seg } from "../../src/schema/types.ts";
import { initialRunState, reduceRun } from "../../src/reducer/reduce-run.ts";
import { stamp } from "../reducer/histories.ts";
import { ENV } from "../support/hand-log.ts";
import { councilWorld, type End, eventsOf, place, says, two } from "../support/council-world.ts";
import { withStore } from "../support/harness.ts";
import { bind } from "../support/quota-world.ts";
import { scriptedParts } from "../support/scripted.ts";
import { customAi, customTool, STRICT_OBJ } from "../support/sim-plans.ts";
import { logOf } from "../support/stage.ts";

/*
 * The vendors that both made the work a Gate shows and reviewed it, as the log says they ran
 * (docs/design/m4-quota-switch.md §4).
 */

/** The toolchain the scripted runner has. */
const RUNNER = { ...ENV, toolchainDigest: "vp-1.10.0", depsDigest: "deps-v1" };

const CLAUDE: RoleBinding = {
  vendor: "anthropic",
  cli: "claude",
  accountId: "a",
  model: "c",
  authProfile: "subscription",
};
const CODEX: RoleBinding = {
  ...CLAUDE,
  vendor: "openai",
  cli: "codex",
  accountId: "o",
  model: "g",
};
const both = (first: RoleBinding, fallback: RoleBinding) => ({ ...first, fallback });

const make = (id: string, workspace = "write_exclusive") =>
  step({ ...customAi(id, "@dev"), workspace } as Parameters<typeof step>[0]);
const review = (id: string) =>
  step({
    ...customAi(id, "@rev"),
    station: "council_room",
    workspace: "readonly",
    portJsonSchemas: { done: STRICT_OBJ, reject: STRICT_OBJ },
  } as Parameters<typeof step>[0]);
const gate = step({
  kind: "gate",
  id: "gate",
  label: "gate",
  station: "control_tower",
  portJsonSchemas: { approve: STRICT_OBJ },
});

const of = (
  flow: Flow,
  cast: Cast,
  drafts: ReadonlyArray<EventDraft>,
  scope: ReadonlyArray<Seg> = [],
) =>
  Effect.map(compileGraph(flow), (ir) => {
    const log = stamp(drafts);
    return sharedVendorsOf(ir, cast, log.reduce(reduceRun, initialRunState("r")), scope, log);
  });

/** An AI that ran, on the candidate `index`; to its seal, unless said. */
const ran = (
  nodeId: string,
  options: { scope?: ReadonlyArray<Seg>; on?: number; sealed?: boolean; n?: number } = {},
): ReadonlyArray<EventDraft> => {
  const scope = options.scope ?? [];
  const ids = { scope, nodeId, execId: `${nodeId}:${options.n ?? 1}:${JSON.stringify(scope)}` };
  const second =
    options.on === 1 ? { binding: { index: 1, vendor: "openai", model: "g" } as const } : {};
  return [
    { type: "node.started", ...ids, data: second },
    options.sealed === false
      ? { type: "node.failed", ...ids, data: { failure: "crash" } }
      : { type: "exec.sealed", ...ids, data: { treeSha: "t" } },
  ];
};

describe("sharedVendorsOf", () => {
  const line = seq(make("impl"), review("rev"), gate);
  const SAME = { "@dev": CLAUDE, "@rev": CLAUDE };
  const EITHER = { "@dev": both(CLAUDE, CODEX), "@rev": both(CODEX, CLAUDE) };

  it.effect("names a vendor that did both, and none that only could have", () =>
    Effect.gen(function* () {
      expect(yield* of(line, SAME, [...ran("impl"), ...ran("rev")])).toEqual(["anthropic"]);
      expect(yield* of(line, EITHER, [...ran("impl"), ...ran("rev")])).toEqual([]);
      expect(yield* of(line, EITHER, [...ran("impl", { on: 1 }), ...ran("rev")])).toEqual([
        "openai",
      ]);
    }),
  );

  it.effect("counts only what was submitted, and a review only of work before it", () =>
    Effect.gen(function* () {
      expect(yield* of(line, SAME, [...ran("impl"), ...ran("rev", { sealed: false })])).toEqual([]);
      expect(yield* of(line, SAME, [...ran("impl", { sealed: false }), ...ran("rev")])).toEqual([]);
      const back = loop(
        { id: "L", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 },
        seq(review("rev"), make("impl")),
        { repeatOn: ["done"] },
      );
      expect(yield* of(back, SAME, [...ran("rev"), ...ran("impl")])).toEqual([]);
      expect(
        yield* of(back, SAME, [...ran("rev"), ...ran("impl"), ...ran("rev", { n: 2 })]),
      ).toEqual(["anthropic"]);
    }),
  );

  it.effect("pairs a review only with work it could have seen", () =>
    Effect.gen(function* () {
      // Submitted while the review ran.
      const [began, sealed] = ran("rev");
      expect(yield* of(line, SAME, [began!, ...ran("impl"), sealed!])).toEqual([]);
      // No path leads from it to the review.
      const after = seq(make("impl"), review("rev"), make("fix"), review("last"));
      expect(yield* of(after, SAME, [...ran("fix"), ...ran("rev")])).toEqual([]);
    }),
  );

  it.effect("counts a design as work", () =>
    Effect.gen(function* () {
      const design = step({ ...customAi("plan", "@dev"), station: "design_room" } as Parameters<
        typeof step
      >[0]);
      expect(yield* of(seq(design, review("rev")), SAME, [...ran("plan"), ...ran("rev")])).toEqual([
        "anthropic",
      ]);
    }),
  );

  it.effect("counts what was written, and what was reviewed, in lab_deep", () =>
    Effect.gen(function* () {
      const lab = (id: string, role: `@${string}`, workspace: string) =>
        step({ ...customAi(id, role), station: "lab_deep", workspace } as Parameters<
          typeof step
        >[0]);
      const seen = [...ran("impl"), ...ran("rev")];
      const wrote = seq(lab("impl", "@dev", "write_exclusive"), review("rev"));
      expect(yield* of(wrote, SAME, seen)).toEqual(["anthropic"]);
      const read = seq(make("impl"), lab("rev", "@rev", "readonly"));
      expect(yield* of(read, SAME, seen)).toEqual(["anthropic"]);
    }),
  );

  it.effect("pairs a review with the item before it, one at a time", () =>
    Effect.gen(function* () {
      const at = (key: string): ReadonlyArray<Seg> => [{ kind: "map", node: "M", key }];
      const each = map({ sourceId: "files" }, seq(review("rev"), make("impl")), {
        id: "M",
        keySelectorId: "k",
        maxItems: 2,
        maxConcurrent: 1,
      });
      const first = [...ran("rev", { scope: at("x") }), ...ran("impl", { scope: at("x") })];
      expect(yield* of(each, SAME, first)).toEqual([]);
      expect(yield* of(each, SAME, [...first, ...ran("rev", { scope: at("y") })])).toEqual([
        "anthropic",
      ]);
    }),
  );

  it.effect("leaves out a shadow, and AIs no path joins", () =>
    Effect.gen(function* () {
      const at = (branch: string, more: object = {}): ReadonlyArray<Seg> => [
        { kind: "par", node: "P", branch, ...more },
      ];
      const watched = seq(
        make("impl"),
        par({ m: review("rev"), s: shadow(review("eye")) }, { id: "P", join: "all" }),
        gate,
      );
      const cast = { "@dev": both(CLAUDE, CODEX), "@rev": both(CODEX, CLAUDE) };
      expect(
        yield* of(watched, cast, [
          ...ran("impl", { on: 1 }),
          ...ran("eye", { scope: at("s", { shadow: true }) }),
        ]),
      ).toEqual([]);
      const apart = seq(par({ a: make("impl"), b: review("rev") }, { id: "P", join: "all" }), gate);
      expect(
        yield* of(apart, SAME, [
          ...ran("impl", { scope: at("a") }),
          ...ran("rev", { scope: at("b") }),
        ]),
      ).toEqual([]);
    }),
  );

  it.effect("goes by the tree a reader sees, in a par or a map", () =>
    Effect.gen(function* () {
      const both2 = [CLAUDE, CODEX] as const;
      const either = { "@dev": both(...both2), "@rev": both(...both2) };
      const at = (branch: string): ReadonlyArray<Seg> => [{ kind: "par", node: "P", branch }];
      const beside = (workspace: string, maxConcurrent: number) =>
        par(
          { a: seq(make("impl", workspace), review("rev")), b: gate },
          { id: "P", join: "all", maxConcurrent },
        );
      const log = [...ran("impl", { scope: at("a") }), ...ran("rev", { scope: at("a") })];
      // One branch at a time: a later one stands on the files of those before it.
      expect(yield* of(beside("write_exclusive", 1), SAME, log, at("b"))).toEqual(["anthropic"]);
      // Its own copy, or no files at all: nothing a later branch sees.
      expect(yield* of(beside("isolated_write", 1), SAME, log, at("b"))).toEqual([]);
      expect(yield* of(beside("readonly", 1), SAME, log, at("b"))).toEqual([]);
      expect(yield* of(beside("write_exclusive", 2), SAME, log, at("b"))).toEqual([]);
      expect(yield* of(beside("isolated_write", 1), SAME, log)).toEqual(["anthropic"]);

      // A map's items the same: y's review sees what x's implementation wrote, one at a time.
      const item = (key: string): ReadonlyArray<Seg> => [{ kind: "map", node: "P", key }];
      const items = (workspace: string, maxConcurrent: number) =>
        map({ sourceId: "files" }, seq(make("impl", workspace), review("rev")), {
          id: "P",
          keySelectorId: "k",
          maxItems: 2,
          maxConcurrent,
        });
      const mixed = [
        ...ran("impl", { scope: item("x") }),
        ...ran("impl", { scope: item("y"), on: 1 }),
        ...ran("rev", { scope: item("y") }),
      ];
      expect(yield* of(items("write_exclusive", 1), either, mixed)).toEqual(["anthropic"]);
      expect(yield* of(items("isolated_write", 1), either, mixed)).toEqual([]);
      expect(yield* of(items("isolated_write", 2), either, mixed)).toEqual([]);
    }),
  );

  it.effect("finds a copy by the writes that began on it, before whoever reads", () =>
    Effect.gen(function* () {
      const cast = { ...SAME, "@other": CODEX };
      const other = step(customAi("w2", "@other"));
      const copy = make("impl", "isolated_write");
      const at = (branch: string) => ({
        scope: [{ kind: "par", node: "P", branch }] as ReadonlyArray<Seg>,
      });
      const turns = (branches: Record<string, Flow>) =>
        par(branches, { id: "P", join: "all", maxConcurrent: 1 });
      const [impl, w2, rev] = [ran("impl", at("a")), ran("w2", at("a")), ran("rev", at("b"))];
      const after = turns({ a: seq(copy, other), b: review("rev") });
      expect(yield* of(after, cast, [...impl, ...w2, ...rev])).toEqual(["anthropic"]);
      // It wrote before the copy was made, or began before the copy was handed in.
      expect(yield* of(after, cast, [...w2, ...impl, ...rev])).toEqual([]);
      expect(yield* of(after, cast, [w2[0]!, ...impl, w2[1]!, ...rev])).toEqual([]);
      // It wrote once the review had begun.
      expect(yield* of(after, cast, [...impl, rev[0]!, ...w2, rev[1]!])).toEqual([]);
      // For a Gate in a later branch, a write after the review does.
      const gated = turns({ a: seq(seq(copy, review("rev")), other), b: gate });
      const reviewed = [...impl, ...ran("rev", at("a"))];
      expect(yield* of(gated, cast, [...reviewed, ...w2], at("b").scope)).toEqual(["anthropic"]);
      expect(yield* of(gated, cast, reviewed, at("b").scope)).toEqual([]);
    }),
  );

  it.effect("reads the reviews of this round, over the work of every round", () =>
    Effect.gen(function* () {
      const rounds = seq(
        loop(
          { id: "L", maxAuto: 3, maxHuman: 0, maxTotal: 3, stallFingerprints: 1 },
          seq(make("impl"), review("rev")),
          { repeatOn: ["reject"] },
        ),
        gate,
      );
      const round = (iteration: number): ReadonlyArray<Seg> => [
        { kind: "loop", node: "L", iteration, humanRound: 0 },
      ];
      const next: EventDraft = { type: "loop.iteration.started", scope: round(2), data: {} };
      const cast = { "@dev": both(CLAUDE, CODEX), "@rev": both(CLAUDE, CODEX) };
      const first = ran("impl", { scope: round(1) });
      // An old review by the maker's vendor no longer counts; the old work is still in the tree.
      expect(
        yield* of(rounds, cast, [
          ...first,
          ...ran("rev", { scope: round(1) }),
          next,
          ...ran("impl", { scope: round(2) }),
          ...ran("rev", { scope: round(2), on: 1 }),
        ]),
      ).toEqual([]);
      expect(
        yield* of(rounds, cast, [
          ...first,
          next,
          ...ran("impl", { scope: round(2), on: 1 }),
          ...ran("rev", { scope: round(2) }),
        ]),
      ).toEqual(["anthropic"]);
    }),
  );
});

describe("a driven run's Gate", () => {
  const opened = (
    cast: Cast,
    policy: RepoPolicy,
    flow: Flow = seq(make("impl"), review("rev"), gate),
  ) =>
    withStore(
      Effect.gen(function* () {
        const graph = yield* compileGraph(flow);
        yield* startRun({ runId: "r", graph, cast, policy, mode: "simulate", env: RUNNER });
        const shown: Array<unknown> = [];
        const parts = Layer.merge(
          yield* scriptedParts("r", graph, policy),
          Layer.succeed(GateDesk, {
            present: (req) => Effect.sync(() => void shown.push(req.sharedVendors)),
          }),
        );
        // The second drive is a restart: it shows the open Gate again, from the record.
        yield* drive("r", "simulate").pipe(Effect.provide(parts));
        yield* drive("r", "simulate").pipe(Effect.provide(parts));
        const log = yield* logOf();
        return { shown, log, data: log.find((e) => e.type === "gate.opened")!.data };
      }),
    );

  it("says that one company did both, and says nothing by default", async () => {
    const loose: RepoPolicy = { visibility: "private", reviewIndependence: "context" };
    expect(await opened({ "@dev": CLAUDE, "@rev": CLAUDE }, loose)).toMatchObject({
      data: { sharedVendors: ["anthropic"] },
      shown: [["anthropic"], ["anthropic"]],
    });
    const strict = await opened({ "@dev": CLAUDE, "@rev": CODEX }, { visibility: "private" });
    expect(strict.data).not.toHaveProperty("sharedVendors");
    expect(strict.shown).toEqual([undefined, undefined]);
  });

  const LOOSE: RepoPolicy = { visibility: "private", reviewIndependence: "context" };
  const SAME = { "@dev": CLAUDE, "@rev": CLAUDE };

  it("says so in another branch, when it stands on that branch's files", async () => {
    const flow = par(
      { a: seq(make("impl"), review("rev")), b: gate },
      { id: "P", join: "all", maxConcurrent: 1 },
    );
    const { data, log } = await opened(SAME, LOOSE, flow);
    const sealed = log.find((e) => e.type === "exec.sealed" && e.nodeId === "impl")!;
    expect(data).toMatchObject({
      sourceTreeSha: (sealed.data as { treeSha: string }).treeSha,
      sharedVendors: ["anthropic"],
    });
  });

  it("says so of a review in the branch after its maker's, and refuses that by default", async () => {
    const flow = seq(
      par({ a: make("impl"), b: review("rev") }, { id: "P", join: "all", maxConcurrent: 1 }),
      gate,
    );
    expect((await opened(SAME, LOOSE, flow)).data).toMatchObject({ sharedVendors: ["anthropic"] });
    await expect(opened(SAME, { visibility: "private" }, flow)).rejects.toMatchObject({
      reason: "doctor failed: VENDOR_INDEPENDENCE_VIOLATION",
    });
  });

  it("reads the log to its end, past one page of it", async () => {
    const checks = Array.from({ length: 70 }, (_, i) => step(customTool(`t${i}`, `chk-${i}`)));
    const done = checks.reduce((before, check) => seq(before, check), make("impl"));
    const flow = seq(done, review("rev"), gate);
    const { data, log } = await opened(SAME, LOOSE, flow);
    // The store hands out 256 events at a time.
    expect(log.find((e) => e.nodeId === "rev")!.seq).toBeGreaterThan(256);
    expect(data).toMatchObject({ sharedVendors: ["anthropic"] });
  });

  it("refuses the same cast by default, and keeps the digest of a policy without the key", async () => {
    await expect(
      opened({ "@dev": CLAUDE, "@rev": CLAUDE }, { visibility: "private" }),
    ).rejects.toMatchObject({ reason: "doctor failed: VENDOR_INDEPENDENCE_VIOLATION" });
    const digest = (policy: RepoPolicy) => Effect.runPromise(policyDigestOf(policy));
    expect(await digest({ visibility: "private" })).toBe(
      "4dbe6ff7ab01203cc28982dbef9f30d82a177737c1c380841a19256cfc0995f7",
    );
    expect(await digest({ visibility: "private", reviewIndependence: "context" })).not.toBe(
      await digest({ visibility: "private" }),
    );
  });
});

describe("a Gate after a switch made one company both", () => {
  const claude = bind("anthropic", "claude", "c");
  const codex = bind("openai", "codex", "o");
  const agy = bind("google", "agy", "g");
  const none = says([]);
  const bad = says([place(1)]);
  /** Who ran, in their order, and what the Gate says. */
  const seen = async (
    flow: Flow,
    cast: Cast,
    ends: ReadonlyArray<End>,
    options: Parameters<typeof councilWorld>[2] = {},
  ) => {
    const { log } = await councilWorld(flow, ends, { quota: true, cast, ...options });
    const [opened] = eventsOf(log, "gate.opened");
    expect(opened).toBeDefined();
    return {
      ran: eventsOf(log, "node.started").flatMap(({ nodeId, execId, data }) =>
        execId === undefined ? [] : [`${nodeId} ${data.binding?.vendor}`],
      ),
      shared: opened!.data.sharedVendors,
    };
  };
  const once = seq(make("m"), two("c"), gate);
  const spoken: ReadonlyArray<End> = [["m"], ["c_a", "approved", none], ["c_b", "approved", none]];

  it("says so when only the review went on with the maker's", async () => {
    const cast = { "@dev": agy, "@a": claude, "@b": bind("openai", "codex", "o", agy) };
    const apart = ["m google", "c_a anthropic", "c_b openai"];
    expect(await seen(once, cast, spoken)).toEqual({ ran: apart, shared: undefined });
    expect(await seen(once, cast, spoken, { spent: ["o"] })).toEqual({
      ran: ["m google", "c_a anthropic", "c_b google"],
      shared: ["google"],
    });
  });

  it("says so when only the round that put it right was a reviewer's", async () => {
    const spent: Array<string> = [];
    const rounds = loop(
      { id: "L", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 9 },
      seq(make("m"), two("c")),
      { repeatOn: ["rejected"] },
    );
    const cast = { "@dev": bind("google", "agy", "g", codex), "@a": claude, "@b": codex };
    const cleared = {
      ...none,
      prior: [{ id: "r:x3.2:c_b#0", state: "resolved" as const, reason: "r" }],
    };
    const ends: ReadonlyArray<End> = [
      ["m"],
      ["c_a", "approved", none],
      () => void spent.push("g"),
      ["c_b", "rejected", bad],
      ["m"],
      ["c_a", "approved", none],
      ["c_b", "approved", cleared],
    ];
    const trees = (scope: ReadonlyArray<Seg>) =>
      `tree-${scope[0]?.kind === "loop" ? scope[0].iteration : 0}`;
    expect(await seen(seq(rounds, gate), cast, ends, { spent, trees })).toEqual({
      ran: ["m google", "c_a anthropic", "c_b openai", "m openai", "c_a anthropic", "c_b openai"],
      shared: ["openai"],
    });
  });

  it("says so when only the verifier is the maker's, by the cast or by a switch", async () => {
    const flow = seq(
      make("m"),
      loop(
        {
          id: "L",
          maxAuto: 1,
          maxHuman: 0,
          maxTotal: 1,
          stallFingerprints: 9,
          onExhausted: seq(verify({ id: "v", roles: [{ role: "@va" }], timeoutMs: 60_000 }), gate),
        },
        two("c"),
        { repeatOn: ["rejected"] },
      ),
    );
    const ends: ReadonlyArray<End> = [
      ["m"],
      ["c_a", "approved", none],
      ["c_b", "rejected", bad],
      ["v_1", "checked", { verdicts: [] }],
    ];
    const other = bind("cognition", "devin", "d", agy);
    const by = (va: RoleBinding, spent: ReadonlyArray<string>) =>
      seen(flow, { "@dev": agy, "@a": claude, "@b": codex, "@va": va }, ends, { spent });
    const ran = ["m google", "c_a anthropic", "c_b openai"];
    expect(await by(other, [])).toEqual({ ran: [...ran, "v_1 cognition"], shared: undefined });
    const both = { ran: [...ran, "v_1 google"], shared: ["google"] };
    expect(await by(agy, [])).toEqual(both);
    expect(await by(other, ["d"])).toEqual(both);
  });
});
