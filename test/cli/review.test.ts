import "../support/own-tmpdir.ts";
import { NodeServices } from "@effect/platform-node";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Console, Effect, Layer, Result } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/cli.ts";
import { ReadyGitleaks } from "../../src/sandbox/ai/gitleaks.ts";
import { keptReview } from "../../src/run/review.ts";
import { readRunSpec, type RunSpecInput } from "../../src/run/run-spec.ts";
import { reopenRun, startRun } from "../../src/engine/start.ts";
import { council } from "../../src/ir/council.ts";
import { loop, map, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import type { ReviewSettings } from "../../src/ir/expand-review.ts";
import type { Flow } from "../../src/ir/types.ts";
import { verify } from "../../src/ir/verify.ts";
import { append, bellsLayer, readRunEvents } from "../../src/store/events.ts";
import { layer as storeLayer } from "../../src/store/sql.ts";
import { sayText } from "../../src/surface/held.ts";
import { gate } from "../support/council-world.ts";
import { ENV } from "../support/hand-log.ts";
import { boundTo, CLAUDE_BINDING } from "../support/created.ts";
import { canStartMacBoxes } from "../support/seatbelt.ts";

/*
 * What `fcktory run` takes and says of reviews (docs/design/m4-council-replay.md §7): the spec's
 * settings or a file of them, what is filled in, and what is refused before anything is made.
 */

let root = "";
beforeEach(() => {
  root = realpathSync(mkdtempSync("/tmp/frv-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const at = (...path: ReadonlyArray<string>) => join(root, ...path);

const NONE = { type: "object", properties: {}, required: [], additionalProperties: false };
const CODEX = { ...CLAUDE_BINDING, vendor: "openai", cli: "codex", model: "gpt" };
const impl = step({
  kind: "ai",
  id: "impl",
  executorId: "fix",
  executorDigest: "fix",
  label: "fix",
  station: "forge",
  role: "@dev",
  workspace: "write_exclusive",
  inputJsonSchema: NONE,
  portJsonSchemas: { done: NONE },
  timeoutMs: 60_000,
});
const HERE = { $review: true } as unknown as Flow;
const FLOW = seq(impl, HERE, gate);
const CAST = {
  "@dev": CLAUDE_BINDING,
  "@reviewer_a": CLAUDE_BINDING,
  "@reviewer_b": CODEX,
};
const specFile = (more: object = {}) => {
  mkdirSync(at("repo"), { recursive: true });
  const spec = {
    flow: FLOW,
    cast: CAST,
    policy: { visibility: "private", reviewIndependence: "context" },
    repo: at("repo"),
    instructions: { fix: "Fix it." },
    lockfile: at("no-such-lockfile"),
    ...more,
  };
  writeFileSync(at("spec.json"), JSON.stringify(spec));
  return at("spec.json");
};
const file = (name: string, content: unknown) => {
  writeFileSync(at(name), typeof content === "string" ? content : JSON.stringify(content));
  return at(name);
};
const read = async (more?: object, reviewFile?: string): Promise<string | RunSpecInput> => {
  const got = await Effect.runPromise(Effect.result(readRunSpec(specFile(more), reviewFile)));
  return Result.isFailure(got) ? String(got.failure.userMessage) : got.success;
};
/** The settings the run would record, or why the spec is refused. */
const settled = async (more?: object, reviewFile?: string) => {
  const got = await read(more, reviewFile);
  return typeof got === "string" ? got : got.review;
};

const cli = async (args: ReadonlyArray<string>) => {
  const said: Array<string> = [];
  const quiet: Console.Console = Object.assign(Object.create(console), {
    log: (line: string) => said.push(line),
    error: () => undefined,
  });
  const given = {
    driver: "mac",
    claude: at("claude"),
    "state-dir": at("s"),
    "broker-dir": at("b"),
    "token-file": at("token"),
    "codex-dir": at("codex"),
  };
  const flags = Object.entries(given).flatMap(([k, v]) => [`--${k}`, v]);
  const result = await Effect.runPromise(
    Effect.result(
      runCli(["run", ...flags, ...args]).pipe(
        Effect.provide(NodeServices.layer),
        Effect.provideService(Console.Console, quiet),
        Effect.provideService(ReadyGitleaks, Effect.succeed("/opt/gitleaks")),
      ),
    ),
  );
  return {
    said: said.join("\n"),
    why: Result.isFailure(result) ? String((result.failure as Error).message) : "ok",
  };
};

describe("the spec's review", () => {
  const A = { role: "@reviewer_a" };
  const B = { role: "@reviewer_b" };
  it("is filled in where nothing is said: the roles named for it, each checking the other", async () => {
    const whole = {
      v: 1,
      reviewers: [A, B],
      verify: { roles: [A, B] },
      stopWhenUnchanged: 2,
      preexisting: "reject",
    };
    expect(await settled()).toEqual(whole);
    expect(await settled({ review: {} })).toEqual(whole);
    expect(await settled({ review: { stopWhenUnchanged: 3 } })).toEqual({
      ...whole,
      stopWhenUnchanged: 3,
    });
    // Roles of their own, and the stronger one of each, once the cast has them.
    const light = { "@verifier": CLAUDE_BINDING, "@verifier_b": CODEX };
    const strong = { "@verifier_strong": CLAUDE_BINDING };
    expect(await settled({ cast: { ...CAST, ...light, ...strong } })).toMatchObject({
      verify: {
        roles: [{ role: "@verifier", escalateTo: "@verifier_strong" }, { role: "@verifier_b" }],
      },
    });
  });

  it("checks with one company where there is one, and never with two of the same", async () => {
    const alone = { "@dev": CLAUDE_BINDING, "@reviewer": CLAUDE_BINDING };
    const me = { role: "@reviewer" };
    expect(await settled({ cast: alone })).toMatchObject({
      reviewers: [me],
      verify: { roles: [me] },
    });
    const three = { ...CAST, "@reviewer_c": CLAUDE_BINDING };
    expect(await settled({ cast: three })).toMatchObject({ verify: { roles: [A, B] } });
  });

  it("takes no role for one of them by the start of its name alone", async () => {
    const cast = { ...CAST, "@reviewers": CODEX, "@verifiers": CODEX };
    expect(await settled({ cast })).toMatchObject({ reviewers: [A, B], verify: { roles: [A, B] } });
  });

  it("lets a Gate stand where nobody can check before it, once nobody is to", async () => {
    const shut = { ...inPar, options: { id: "P", join: "all", maxConcurrent: 1 } } as Flow;
    const flow = seq(impl, HERE, shut);
    expect(await settled({ flow, review: { verify: false } })).toMatchObject({ verify: false });
  });

  it("keeps what is said", async () => {
    const said = {
      reviewers: [{ ...A, focus: "お金の計算" }, A, B],
      verify: { roles: [{ ...B, escalateTo: "@reviewer_a" }] },
      stopWhenUnchanged: 1,
      preexisting: "note",
    };
    expect(await settled({ review: said })).toEqual({ v: 1, ...said });
    expect(await settled({ review: { verify: false } })).toMatchObject({ verify: false });
    const got = await read({ review: said });
    expect(got).toMatchObject({ saysReview: true });
    const { graph, instructions } = got as Exclude<typeof got, string>;
    expect(Object.keys(graph.nodes)).toEqual([
      "impl",
      "review_1",
      "review_2",
      "review_3",
      "g_verify_1",
      "g_verify_1_strong",
      "g",
    ]);
    expect(instructions["review_1"]!.template).toContain("お金の計算");
    expect(Object.keys(instructions).toSorted()).toEqual([
      "fix",
      "review_1",
      "review_2",
      "review_3",
      "verify",
    ]);
  });

  it("records nothing in a flow without a review", async () => {
    expect(await read({ flow: seq(impl, gate) })).toMatchObject({ saysReview: false });
    expect(await settled({ flow: seq(impl, gate) })).toBeUndefined();
  });

  it("checks nothing where no Gate comes after, unless told to", async () => {
    const flow = seq(impl, HERE);
    expect(await settled({ flow })).toMatchObject({ verify: false });
    expect(await settled({ flow, review: { verify: { roles: [A] } } })).toMatch(/no Gate/);
  });

  const inPar = {
    _tag: "par",
    branches: { x: gate },
    options: { id: "P", join: "all" },
  } as unknown as Flow;
  const byHand = council({ id: "c", reviewers: { a: { role: "@reviewer_a" } }, timeoutMs: 1 });
  const checking = verify({ id: "v", roles: [{ role: "@reviewer_a" }], timeoutMs: 1 });
  const instructions = { fix: "x", c_a: "x", v_1: "x" };
  it.each<readonly [object, RegExp]>([
    [{ review: { reviewer: [] } }, /reviewer"/],
    [{ review: { reviewers: [{ ...A, focuss: "x" }] } }, /focuss/],
    [{ review: { verify: { roles: [{ ...A, escalate: "x" }] } } }, /escalate/],
    [{ review: { reviewers: [] } }, /reviewers/],
    [{ review: { reviewers: [{ ...A, focus: "" }] } }, /focus/],
    [{ review: { verify: { roles: [] } } }, /roles/],
    [{ review: { verify: true } }, /verify/],
    [{ review: { stopWhenUnchanged: 0 } }, /stopWhenUnchanged/],
    [{ review: { stopWhenUnchanged: 1.5 } }, /stopWhenUnchanged/],
    [{ review: { preexisting: "ignore" } }, /preexisting/],
    [{ review: null }, /review/],
    [{ review: { reviewers: [{ role: "@nobody" }] } }, /reviewers.*@nobody.*cast/],
    [{ review: { reviewers: [{ role: "toString" }] } }, /toString.*cast/],
    [{ review: { verify: { roles: [{ role: "@nobody" }] } } }, /verify.*@nobody.*cast/],
    [
      { review: { verify: { roles: [{ ...A, escalateTo: "@nobody" }] } } },
      /escalateTo.*@nobody.*cast/,
    ],
    [{ cast: { "@dev": CLAUDE_BINDING } }, /@reviewer/],
    [{ flow: seq(impl, gate), review: {} }, /\{"\$review": true\}/],
    [{ flow: seq(impl, HERE, HERE, gate) }, /2 places/],
    [{ flow: seq(impl, { $review: 1 } as never, gate) }, /\{"\$review": true\}/],
    [{ flow: seq(impl, HERE, inPar) }, /Gate.*g.*par.*verify/],
    // What is written by hand is compared with nothing, and nobody checks before its Gate.
    [{ flow: seq(impl, byHand, gate), instructions }, /c_a.*\{"\$review": true\}/],
    [{ flow: seq(impl, HERE, checking, gate), instructions }, /v_1.*\{"\$review": true\}/],
    [{ instructions: { fix: "x", review_1: "x" } }, /review_1/],
  ])("refuses %j before anything is made", async (more, why) => {
    expect(await settled(more)).toMatch(why);
    expect((await cli(["--spec", specFile(more)])).why).toMatch(why);
    expect(existsSync(at("s"))).toBe(false);
  });

  const named = (id: string, executorId = id) =>
    step({ ...(impl as Extract<Flow, { readonly _tag: "step" }>).def, id, executorId } as never);
  it.each(["review", "verify", "review_1", "review_2", "review_9"])(
    "is refused where a step of the flow's own goes by the words of %s, given or forgotten",
    async (id) => {
      const spent = { id: "L", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 };
      const deep = loop({ ...spent, onExhausted: named("late", id) }, named("other", "fix"), {
        repeatOn: ["done"],
      });
      for (const flow of [seq(named("own", id), HERE, gate), seq(impl, HERE, gate, deep)])
        for (const instructions of [{ fix: "F" }, { fix: "F", [id]: "Do it." }])
          for (const review of [{}, { verify: false }]) {
            const why = await settled({ flow, instructions, review });
            expect(why).toMatch(/executorId/);
            expect(why).toContain(id);
          }
    },
  );

  it("leaves those names to a flow that asks for no review, and others to any", async () => {
    const flow = seq(named("own", "review"), gate);
    expect(await read({ flow, instructions: { review: "R" } })).toMatchObject({
      instructions: { review: { template: "R" } },
    });
    const near = { reviewer: "a", review_x: "b", verify_1: "c", review_: "d" };
    const steps = Object.keys(near)
      .map((id): Flow => named(id))
      .reduce((before, next) => seq(before, next));
    const instructions = { fix: "F", ...near };
    expect(await settled({ flow: seq(impl, steps, HERE, gate), instructions })).toMatchObject({
      v: 1,
    });
  });

  const beside = { ...(impl as { readonly def: object }).def, id: "o", workspace: "readonly" };
  const other = step(beside as never);
  const items = { keySelectorId: "path", maxItems: 2 };
  it.each<readonly [string, Flow]>([
    ["all", par({ o: other, r: HERE }, { id: "P", join: "all" })],
    ["allSettled", par({ o: other, r: HERE }, { id: "P", join: "allSettled" })],
    ["any", par({ o: other, r: HERE }, { id: "P", join: "any" })],
    ["quorum", par({ o: other, r: HERE }, { id: "P", join: "quorum", quorum: 1 })],
    ["a sequence in a branch", par({ o: other, r: seq(other, HERE) }, { id: "P", join: "all" })],
    ["a shadow", par({ o: other, r: shadow(HERE) }, { id: "P", join: "all" })],
    ["a shadow alone", shadow(HERE)],
    ["a map", map({ sourceId: "changed_files" }, HERE, items)],
    [
      "a loop in a branch",
      par(
        {
          o: other,
          r: loop({ id: "L", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 }, HERE, {
            repeatOn: ["rejected"],
          }),
        },
        { id: "P", join: "all" },
      ),
    ],
  ])("is refused in %s, where all of it may be lost unseen", async (_name, inside) => {
    const flow = seq(impl, inside, gate);
    for (const review of [{}, { verify: false }])
      expect(await settled({ flow, review })).toMatch(/\$review.*par.*map.*shadow/);
  });

  it("asks no more of anyone at once than the most there may be", async () => {
    const many = (n: number) => Array.from({ length: n }, () => A);
    expect(await settled({ review: { reviewers: many(8), verify: false } })).toMatchObject({
      v: 1,
    });
    expect(await settled({ review: { reviewers: many(9) } })).toMatch(/reviewers.*8/s);
    expect(await settled({ review: { verify: { roles: many(8) } } })).toMatchObject({ v: 1 });
    expect(await settled({ review: { verify: { roles: many(9) } } })).toMatch(/roles.*8/s);
    const cast = (name: string) => ({
      ...CAST,
      ...Object.fromEntries(
        Array.from({ length: 9 }, (_, i) => [`@${name}_n${i}`, CLAUDE_BINDING]),
      ),
    });
    expect(await settled({ cast: cast("reviewer") })).toMatch(/11.*reviewers.*8/);
    expect(await settled({ cast: cast("verifier") })).toMatch(/9.*verify.*8/);
  });

  it("takes a focus of several lines, but none with what nobody sees", async () => {
    const of = (focus: string) => settled({ review: { reviewers: [{ ...A, focus }] } });
    expect(await of("一\n\t二 👍")).toMatchObject({ reviewers: [{ focus: "一\n\t二 👍" }] });
    for (const bad of ["\u001b[31m", "\r", "\u202e", "\u200b", "\u0000", "\u2028", "\u3164"]) {
      const why = await of(`x${bad}y`);
      expect(why).toMatch(/focus/);
      expect(why).not.toContain(bad);
    }
  });

  it("is refused in words that hide nothing", async () => {
    const odd = "x\u202e\u001b[31m";
    for (const review of [{ [odd]: 1 }, { reviewers: [{ role: "@a", [odd]: 1 }] }]) {
      const why = await settled({ review });
      expect(why).toMatch(/x\\u202e/);
      // oxlint-disable-next-line no-control-regex
      expect(why).not.toMatch(/[\u202e\u001b]/);
    }
  });

  it("is refused where the cast has a stronger verifier of none", async () => {
    const strong = { "@verifier_strong": CODEX };
    expect(await settled({ cast: { ...CAST, ...strong } })).toMatch(
      /@verifier_strong.*@verifier[^_]/,
    );
    const others = { "@verifier_a": CODEX, "@verifier_b_strong": CODEX };
    expect(await settled({ cast: { ...CAST, ...others } })).toMatch(/@verifier_b_strong/);
    // Whoever says who checks has said what the cast's names mean.
    for (const verify of [false, { roles: [{ role: "@verifier_strong" }] }])
      expect(await settled({ cast: { ...CAST, ...strong }, review: { verify } })).toMatchObject({
        verify,
      });
  });

  it("is no file of the repository, by whatever name", async () => {
    const inside = at("repo", "deep", "mine.json");
    mkdirSync(at("repo", "deep"), { recursive: true });
    writeFileSync(inside, JSON.stringify({ verify: false }));
    symlinkSync(inside, at("link.json"));
    symlinkSync(at("repo"), at("alias"));
    symlinkSync(at("repo", "deep"), at("folder"));
    for (const path of [
      inside,
      at("link.json"),
      at("alias", "deep", "mine.json"),
      at("folder", "mine.json"),
    ])
      expect(await settled({}, path)).toMatch(/--review.*repo/);
    expect(await settled({ repo: at("alias") }, inside)).toMatch(/--review.*repo/);
    // One beside it, whose name begins the same, is another's.
    mkdirSync(at("repo2"));
    expect(await settled({}, file("repo2/mine.json", { verify: false }))).toMatchObject({
      verify: false,
    });
    // A link in the repository to a file outside is the repository's own word too.
    symlinkSync(file("mine.json", { verify: false }), at("repo", "out.json"));
    expect(await settled({}, at("repo", "out.json"))).toMatch(/--review.*repo/);
    // Nor is one read to say so: nothing of what is in it is told.
    writeFileSync(at("repo", "bad.json"), "{");
    writeFileSync(at("repo", "odd.json"), JSON.stringify({ verfy: false }));
    for (const name of ["bad.json", "odd.json"])
      expect(await settled({}, at("repo", name))).toMatch(/comes out of the spec's repo/);
  });

  it("may be a file of its own, given by its name alone", async () => {
    const own = file("mine.json", { reviewers: [B], verify: false });
    expect(await settled({}, own)).toMatchObject({ reviewers: [B], verify: false });
    // One in the repository is nobody's word.
    mkdirSync(at("repo"), { recursive: true });
    for (const name of ["review.json", ".fcktory-review.json"])
      writeFileSync(at("repo", name), JSON.stringify({ reviewers: [B], verify: false }));
    expect(await settled()).toMatchObject({ reviewers: [A, B] });
  });

  it("is refused given twice, unread, or with no spec", async () => {
    const own = file("mine.json", { verify: false });
    expect(await settled({ review: {} }, own)).toMatch(/--review.*review/);
    expect(await settled({}, at("none.json"))).toMatch(/cannot read .*none\.json/);
    expect(await settled({}, file("bad.json", "{"))).toMatch(/bad\.json is not JSON/);
    expect(await settled({}, file("odd.json", { verfy: false }))).toMatch(/odd\.json.*verfy/s);
    expect((await cli(["--spec", specFile({ review: {} }), "--review", own])).why).toMatch(
      /--review/,
    );
    expect((await cli(["--resume", "r", "--review", own])).why).toMatch(/--review.*--spec/);
    expect(existsSync(at("s"))).toBe(false);
  });
});

describe("a run started by them", () => {
  it("records the settings, all of them filled in, and the words each AI is told", async () => {
    const spec = await read({ review: { reviewers: [{ role: "@reviewer_b", focus: "お金" }] } });
    if (typeof spec === "string") throw new Error(spec);
    mkdirSync(at("s"));
    const events = await Effect.runPromise(
      Effect.gen(function* () {
        yield* startRun({ ...spec, runId: "r", mode: "live", env: ENV });
        yield* reopenRun("r", "live");
        return yield* readRunEvents("r", 0);
      }).pipe(Effect.provide(Layer.merge(storeLayer(at("s", "f.db")), bellsLayer))),
    );
    expect(events[0]).toMatchObject({
      type: "run.created",
      data: {
        review: {
          v: 1,
          reviewers: [{ role: "@reviewer_b", focus: "お金" }],
          verify: { roles: [{ role: "@reviewer_b" }] },
          stopWhenUnchanged: 2,
          preexisting: "reject",
        },
        instructions: { review_1: { template: expect.stringContaining("お金") } },
      },
    });
  });
});

describe("a resumed run's review", () => {
  const KEPT: ReviewSettings = {
    v: 1,
    reviewers: [{ role: "@reviewer_a", focus: "お金の計算" }, { role: "@reviewer_b" }],
    verify: { roles: [{ role: "@reviewer_b", escalateTo: "@reviewer_a" }] },
    stopWhenUnchanged: 2,
  };
  const { v: _, ...SAME } = KEPT;
  it.skipIf(!canStartMacBoxes)(
    "goes on by the record, and says so only when told another",
    async () => {
      const store = Layer.merge(storeLayer(at("s", "control", "factory.db")), bellsLayer);
      const resumed = async (kept: ReviewSettings | undefined, review?: object) => {
        rmSync(at("s"), { recursive: true, force: true });
        mkdirSync(at("s", "control"), { recursive: true });
        const first = boundTo(CLAUDE_BINDING);
        const data = { ...first.data, ...(kept === undefined ? {} : { review: kept }) };
        await Effect.runPromise(
          append("r", [
            { ...first, data } as typeof first,
            { type: "run.started", scope: [], data: {} },
          ]).pipe(Effect.provide(store)),
        );
        const spec = specFile(review === undefined ? {} : { review });
        const { said, why } = await cli(["--resume", "r", "--spec", spec]);
        expect(why).toMatch(/no-such-lockfile/);
        const events = await Effect.runPromise(readRunEvents("r", 0).pipe(Effect.provide(store)));
        expect(events[0]).toMatchObject({ data });
        return said;
      };
      const told = await resumed(KEPT, { verify: false });
      expect(told).toMatch(/記録された審査の設定で続けます.*@reviewer_a.*お金の計算.*@reviewer_b/);
      expect(told.split("\n")).toHaveLength(1);
      expect(await resumed(KEPT, SAME)).toBe("");
      expect(await resumed(KEPT)).toBe("");
      expect(await resumed(undefined, {})).toMatch(/記録.*review.*使いません/);
      expect(await resumed(undefined)).toBe("");
    },
    60_000,
  );

  it("takes any one setting that differs for another", () => {
    expect(keptReview(KEPT, structuredClone(KEPT))).toBeUndefined();
    for (const change of [
      { reviewers: [KEPT.reviewers[0]!] },
      { reviewers: [{ role: "@reviewer_a" }, KEPT.reviewers[1]!] },
      { verify: false as const },
      { stopWhenUnchanged: 3 },
    ])
      expect(keptReview({ ...KEPT, ...change }, KEPT)).toEqual({
        event: "review.recorded",
        review: KEPT,
      });
  });

  it("of before the setting for old flaws goes by what is the default since", () => {
    expect(keptReview({ ...KEPT, preexisting: "reject" }, KEPT)).toBeUndefined();
    expect(keptReview({ ...KEPT, preexisting: "note" }, KEPT)).toMatchObject({ review: KEPT });
  });

  it("is said in words, and that nobody checks", () => {
    const say = (review: unknown) => sayText({ event: "review.recorded", review });
    expect(say(KEPT)).toMatch(/確かめ=@reviewer_b（強い方 @reviewer_a）.*stopWhenUnchanged=2/);
    expect(say({ ...KEPT, verify: false })).toMatch(/確かめ=なし/);
    expect(say(KEPT)).toMatch(/preexisting=reject/);
    expect(say({ ...KEPT, preexisting: "note" })).toMatch(/preexisting=note/);
    expect(say({ ...KEPT, reviewers: [{ role: "@a", focus: "x\u001b[2J\ny" }] })).not.toMatch(
      // oxlint-disable-next-line no-control-regex
      /[\u001b\n]/,
    );
  });
});
