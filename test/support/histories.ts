import { Effect } from "effect";
import fc from "fast-check";
import { planOf } from "../../src/engine/plan.ts";
import { doctor } from "../../src/ir/doctor.ts";
import { compileGraph, loop, map, on, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import type { Cast, Flow, ParOptions, StepDef } from "../../src/ir/types.ts";
import { ENV } from "./hand-log.ts";
import { inShadow, placeOf, type Script } from "./model-run.ts";
import { customAi, NON_ANTHROPIC_CAST, STRICT_OBJ as S } from "./sim-plans.ts";

/*
 * Generated manuscripts with scripted answers and orders, for the laws of whole runs: on the
 * storeless model (test/engine/lineage.oracle.test.ts) and on the real driver
 * (test/engine/drive.oracle.test.ts).
 */

/** Who works, and who reviews it: another vendor. */
export const HISTORY_CAST: Cast = {
  ...NON_ANTHROPIC_CAST,
  "@rev": {
    vendor: "google",
    cli: "agy",
    accountId: "sub-google",
    model: "gemini-helium",
    authProfile: "subscription",
    zdrVerified: true,
  },
};

type Shape =
  | { readonly t: "tool"; readonly check: "c" | "d" }
  | {
      readonly t: "ai";
      readonly ws: "readonly" | "isolated_write" | "write_exclusive";
      /** Whether it may also end on `alt`, a second advancing port. */
      readonly alt: boolean;
    }
  | { readonly t: "review" }
  /** A Gate, a ship, or both in a row, beside the ones at the root. */
  | { readonly t: "out"; readonly parts: ReadonlyArray<"gate" | "ship"> }
  | { readonly t: "seq"; readonly a: Shape; readonly b: Shape }
  /** `seq(a, shadow(b))`: a shadow last in whatever holds it. */
  | { readonly t: "tail"; readonly a: Shape; readonly b: Shape }
  | {
      readonly t: "on";
      readonly a: Shape;
      readonly port: "fail" | "reject" | "alt";
      readonly b: Shape;
    }
  | { readonly t: "loop"; readonly a: Shape }
  | { readonly t: "map"; readonly a: Shape; readonly serial: boolean }
  | {
      readonly t: "par";
      readonly main: ReadonlyArray<Shape>;
      readonly shadow: Shape | null;
      readonly join: ParOptions["join"];
      readonly serial: boolean;
    };

/** Whether a shape may write to the main line anywhere. */
const writesMain = (s: Shape): boolean =>
  s.t === "ai"
    ? s.ws === "write_exclusive"
    : s.t === "out" || s.t === "review"
      ? false
      : s.t === "par"
        ? s.main.some(writesMain)
        : s.t === "seq" || s.t === "on"
          ? writesMain(s.a) || writesMain(s.b)
          : s.t !== "tool" && writesMain(s.a);

const TOOL: Shape = { t: "tool", check: "d" };

const REVIEW: Shape = { t: "review" };
/** Only `heard` puts reviews in, at the end of each main branch of an unopposed join. */
const hasReview = (s: Shape): boolean => JSON.stringify(s).includes(JSON.stringify(REVIEW));

/**
 * The shape with each main branch of an unopposed join as doctor wants it: a review last, and
 * no map or other join before it. Nothing in it answers a review or asks it again, so a loop or
 * an answer around one is left out (m2-w0c-engine.md §3-5 rule 9).
 */
const heard = (s: Shape, held = false): Shape => {
  switch (s.t) {
    case "tool":
    case "ai":
    case "review":
    case "out":
      return s;
    case "seq":
      return { ...s, a: heard(s.a, held), b: heard(s.b, held) };
    case "on": {
      const [a, b] = [heard(s.a, held), heard(s.b, held)];
      return held && hasReview(a) ? { t: "seq", a, b } : { ...s, a, b };
    }
    case "tail":
      return held ? heard(s.a, true) : { ...s, a: heard(s.a), b: heard(s.b) };
    case "loop": {
      const a = heard(s.a, held);
      return held && hasReview(a) ? a : { ...s, a };
    }
    case "map":
      return held ? heard(s.a, true) : { ...s, a: heard(s.a) };
    case "par": {
      const join = held ? "unopposed" : s.join;
      const branch = (x: Shape): Shape =>
        join === "unopposed" ? { t: "seq", a: heard(x, true), b: REVIEW } : heard(x);
      const shadow = s.shadow === null ? null : heard(s.shadow);
      return { ...s, join, main: s.main.map(branch), shadow };
    }
  }
};

/** The shape without Gates and ships where a shadow or a concurrent container holds them. */
const quiet = (s: Shape, held = false): Shape => {
  switch (s.t) {
    case "out":
      return held ? TOOL : s;
    case "tool":
    case "ai":
    case "review":
      return s;
    case "seq":
    case "on":
      return { ...s, a: quiet(s.a, held), b: quiet(s.b, held) };
    // Its shadow makes a concurrent par with the part that follows or comes before.
    case "tail":
      return { ...s, a: quiet(s.a, true), b: quiet(s.b, true) };
    case "loop":
      return { ...s, a: quiet(s.a, held) };
    case "map":
      return { ...s, a: quiet(s.a, held || !s.serial) };
    case "par":
      return {
        ...s,
        main: s.main.map((x) => quiet(x, held || !s.serial)),
        shadow: s.shadow === null ? null : quiet(s.shadow, true),
      };
  }
};

/** The shape with main-line writes kept only where doctor allows one, so most are accepted. */
const tidy = (s: Shape, write: boolean): Shape => {
  switch (s.t) {
    case "tool":
    case "out":
    case "review":
      return s;
    case "ai":
      return s.ws === "write_exclusive" && !write ? { ...s, ws: "isolated_write" } : s;
    case "seq":
    case "on":
      return { ...s, a: tidy(s.a, write), b: tidy(s.b, write) };
    case "tail":
      return { ...s, a: tidy(s.a, write), b: tidy(s.b, false) };
    case "loop":
      return { ...s, a: tidy(s.a, write) };
    case "map":
      return { ...s, a: tidy(s.a, write && s.serial) };
    case "par": {
      const free = write && s.join !== "any" && s.join !== "quorum";
      const writer = s.main.findIndex(writesMain);
      return {
        ...s,
        main: s.main.map((x, i) => tidy(x, free && (s.serial || i === writer))),
        shadow: s.shadow === null ? null : tidy(s.shadow, false),
      };
    }
  }
};

const { shape: shapeArb } = fc.letrec<{ shape: Shape }>((tie) => ({
  shape: fc.oneof(
    { maxDepth: 3, depthSize: "small" },
    fc.oneof(
      fc.record({ t: fc.constant("tool" as const), check: fc.constantFrom("c", "d") }),
      fc.record({
        t: fc.constant("ai" as const),
        ws: fc.constantFrom("readonly", "isolated_write", "write_exclusive", "write_exclusive"),
        alt: fc.nat({ max: 3 }).map((n) => n === 0),
      }),
    ) as fc.Arbitrary<Shape>,
    fc.record({
      t: fc.constant("out" as const),
      parts: fc.constantFrom(["gate"], ["ship"], ["gate", "ship"], ["gate", "ship"]),
    }) as fc.Arbitrary<Shape>,
    fc.record({ t: fc.constant("seq" as const), a: tie("shape"), b: tie("shape") }),
    fc.record({ t: fc.constant("tail" as const), a: tie("shape"), b: tie("shape") }),
    fc.record({
      t: fc.constant("on" as const),
      a: tie("shape"),
      port: fc.constantFrom("fail" as const, "reject" as const, "alt" as const),
      b: tie("shape"),
    }),
    fc.record({ t: fc.constant("loop" as const), a: tie("shape") }),
    fc.record({ t: fc.constant("map" as const), a: tie("shape"), serial: fc.boolean() }),
    {
      weight: 4,
      arbitrary: fc.record({
        t: fc.constant("par" as const),
        main: fc.array(tie("shape"), { minLength: 2, maxLength: 3 }),
        shadow: fc.option(tie("shape"), { nil: null }),
        join: fc.constantFrom(
          "all" as const,
          "allSettled" as const,
          "unopposed" as const,
          "any",
          "quorum",
        ) as fc.Arbitrary<ParOptions["join"]>,
        serial: fc.nat({ max: 3 }).map((n) => n === 0),
      }),
    },
  ),
}));

/**
 * A ship in front of any shape, in a container that may run it again or fail after it, with its
 * Gate inside or before the container. Free shapes seldom get this far.
 */
const releaseArb: fc.Arbitrary<Shape> = fc
  .record({
    rest: shapeArb,
    gateInside: fc.boolean(),
    hold: fc.constantFrom("none", "loop", "map", "par"),
  })
  .map(({ rest, gateInside, hold }) => {
    const a: Shape = {
      t: "seq",
      a: { t: "out", parts: gateInside ? ["gate", "ship"] : ["ship"] },
      b: rest,
    };
    const held: Shape =
      hold === "loop"
        ? { t: "loop", a }
        : hold === "map"
          ? { t: "map", a, serial: true }
          : hold === "par"
            ? { t: "par", main: [a, TOOL], shadow: null, join: "all", serial: true }
            : a;
    return gateInside ? held : { t: "seq", a: { t: "out", parts: ["gate"] }, b: held };
  });

/**
 * A check cut off or not by a race on a fresh write, then parts that may make a second pass of
 * it worthless, in a container that may write or fail beside it (M4-1a-F1; audit A and B of
 * M4-1b-1). Free shapes seldom put these in a row.
 */
const racedArb: fc.Arbitrary<Shape> = fc
  .record({
    written: fc.boolean(),
    after: fc.oneof(fc.constant<Shape>({ t: "ai", ws: "isolated_write", alt: false }), shapeArb),
    again: fc.boolean(),
    hold: fc.constantFrom("none", "allSettled", "allSettled", "all", "map"),
    beside: fc.oneof(fc.constant<Shape>({ t: "ai", ws: "readonly", alt: false }), shapeArb),
    first: fc.boolean(),
    serial: fc.boolean(),
    /** Whether a rejection out of it goes to a Gate and a ship of its own. */
    out: fc.boolean(),
  })
  .map(({ written, after, again, hold, beside, first, serial, out }) => {
    const check: Shape = { t: "tool", check: "c" };
    const read: Shape = { t: "ai", ws: "readonly", alt: false };
    const write: Shape = { t: "ai", ws: "write_exclusive", alt: false };
    const race: Shape = { t: "par", main: [check, read], shadow: null, join: "any", serial: false };
    const tail: Shape = again ? { t: "seq", a: after, b: check } : after;
    const b: Shape = { t: "seq", a: race, b: tail };
    const a: Shape = written ? { t: "seq", a: write, b } : b;
    const held: Shape =
      hold === "none"
        ? a
        : hold === "map"
          ? { t: "map", a: first ? { t: "seq", a: beside, b: a } : a, serial }
          : { t: "par", main: first ? [a, beside] : [beside, a], shadow: null, join: hold, serial };
    const release: Shape = { t: "out", parts: ["gate", "ship"] };
    return out ? { t: "on", a: held, port: "reject", b: release } : held;
  });

const gateDef = (id: string): StepDef => ({
  kind: "gate",
  id,
  label: id,
  station: "control_tower",
  portJsonSchemas: { approve: S },
});

const shipDef = (id: string): StepDef => ({
  kind: "ship",
  id,
  label: id,
  station: "shipping_dock",
  action: "create_pr",
  capabilities: ["github_ship"],
  requiredChecks: ["c"],
  portJsonSchemas: { shipped: S, conflict: S, blocked: S },
});

const toolDef = (id: string, checkId: string): StepDef => ({
  kind: "tool",
  id,
  checkId,
  command: ["check", checkId],
  label: id,
  station: "lab_fast",
  exitCodePortMap: { "0": "pass", "1": "fail", "2": "inconclusive" },
  covers: ["lint"],
  timeoutMs: 1000,
});

const aiDef = (
  id: string,
  workspace: "readonly" | "isolated_write" | "write_exclusive",
  alt = false,
) =>
  ({
    ...customAi(id, "@codex_dev"),
    workspace,
    portJsonSchemas: { done: S, reject: S, ...(alt ? { alt: S } : {}) },
    retry: { max: 1, on: ["crash"] },
  }) as StepDef;

interface Build {
  /** Reverse the main branches of every concurrent par. */
  readonly reversed?: boolean;
  readonly shadows?: boolean;
  /** maxConcurrent of every par and map that is not serial. */
  readonly limit?: number;
}

const limitOf = (serial: boolean, { limit }: Build) =>
  serial ? { maxConcurrent: 1 } : limit === undefined ? {} : { maxConcurrent: limit };

/** The manuscript of a shape; ids come from its position, so variants keep them. */
const flowOf = (s: Shape, id: string, b: Build): Flow => {
  switch (s.t) {
    case "tool":
      return step(toolDef(`t${id}`, s.check));
    case "ai":
      return step(aiDef(`a${s.alt ? "x" : ""}${id}`, s.ws, s.alt));
    case "review":
      return step({
        ...customAi(`ar${id}`, "@rev"),
        station: "council_room",
        workspace: "readonly",
        portJsonSchemas: { done: S, reject: S },
      } as StepDef);
    case "out": {
      const [first, ...rest] = s.parts.map((p) =>
        step(p === "gate" ? gateDef(`g${id}`) : shipDef(`s${id}`)),
      );
      return rest.length === 0 ? first! : seq(first!, rest[0]!);
    }
    case "seq":
      return seq(flowOf(s.a, `${id}0`, b), flowOf(s.b, `${id}1`, b));
    case "tail": {
      const a = flowOf(s.a, `${id}0`, b);
      return b.shadows === false ? a : seq(a, shadow(flowOf(s.b, `${id}9`, b)));
    }
    case "on":
      return on(flowOf(s.a, `${id}0`, b), { [s.port]: flowOf(s.b, `${id}1`, b) });
    case "loop":
      return loop(
        { id: `l${id}`, maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 },
        flowOf(s.a, `${id}0`, b),
        { repeatOn: ["fail"] },
      );
    case "map":
      return map({ sourceId: "files" }, flowOf(s.a, `${id}0`, b), {
        id: `m${id}`,
        keySelectorId: "path",
        maxItems: 4,
        ...limitOf(s.serial, b),
      });
    case "par": {
      const main = s.main.map((x, i) => [`b${i}`, flowOf(x, `${id}${i}`, b)] as const);
      if (b.reversed === true && !s.serial) main.reverse();
      return par(
        Object.fromEntries([
          ...main,
          ...(s.shadow === null || b.shadows === false
            ? []
            : [["sh", shadow(flowOf(s.shadow, `${id}9`, b))] as const]),
        ]),
        {
          id: `p${id}`,
          join: s.join,
          ...(s.join === "quorum" ? { quorum: 2 } : {}),
          ...limitOf(s.serial, b),
        },
      );
    }
  }
};

export interface History {
  readonly shape: Shape;
  /** Whether the check the ship needs runs again after the generated part. */
  readonly recheck: boolean;
  readonly seed: number;
  readonly shadowSeed: number;
  readonly picks: ReadonlyArray<number>;
  /** How many items every map has. */
  readonly items: number;
}

export const whole = (h: History, b: Build = {}): Flow =>
  seq(
    step(aiDef("w", "write_exclusive")),
    step(toolDef("first", "c")),
    flowOf(h.shape, "", b),
    // A shadow last in the generated part pairs with what follows, and a Gate may not.
    step(aiDef("mid", "readonly")),
    ...(h.recheck ? [step(toolDef("last", "c"))] : []),
    step(gateDef("g")),
    step(shipDef("s")),
  );

/** The Plan of a manuscript, or undefined when it does not compile or doctor refuses it. */
export const planFor = (flow: Flow) =>
  Effect.runPromise(
    compileGraph(flow).pipe(
      Effect.map((ir) =>
        doctor(ir, HISTORY_CAST, { visibility: "private" }).length > 0
          ? undefined
          : planOf(ir, "p", ENV),
      ),
      Effect.orElseSucceed(() => undefined),
    ),
  );

const hash = (text: string): number => {
  let h = 2166136261;
  for (const c of text) h = Math.imul(h ^ c.codePointAt(0)!, 16777619);
  h = Math.imul(h ^ (h >>> 15), 2246822507);
  return (h ^ (h >>> 13)) >>> 0;
};

/** Answers by node, loop round, map item and attempt; shadow parts have a seed of their own. */
export const scriptOf = (h: History, shadowSeed = h.shadowSeed): Script => ({
  keys: ["k1", "k2"].slice(0, h.items),
  answer: (nodeId, scope, attempt) => {
    if (nodeId === "w" || nodeId === "mid") return "done";
    if (nodeId === "first" || nodeId === "last") return "pass";
    const seed = inShadow(scope) ? `s${shadowSeed}` : `m${h.seed}`;
    const n = hash(`${seed}|${nodeId}|${placeOf(scope)}|${attempt}`) % 10;
    if (n === 0) return "crash";
    if (nodeId.startsWith("a")) {
      return n <= 2 ? "reject" : nodeId.startsWith("ax") && n <= 5 ? "alt" : "done";
    }
    return n <= 3 ? "fail" : n === 4 ? "inconclusive" : "pass";
  },
});

export const historyArb: fc.Arbitrary<History> = fc.record({
  shape: fc
    .oneof(
      { weight: 3, arbitrary: shapeArb },
      { weight: 1, arbitrary: releaseArb },
      { weight: 1, arbitrary: racedArb },
    )
    .map((s) => quiet(tidy(heard(s), true))),
  recheck: fc.boolean(),
  seed: fc.nat({ max: 9999 }),
  shadowSeed: fc.nat({ max: 9999 }),
  picks: fc.array(fc.nat({ max: 9999 }), { minLength: 24, maxLength: 24 }),
  items: fc.constantFrom(2, 2, 0, 1),
});

export const picker = (h: History, salt: number) => {
  let i = 0;
  return (n: number) => {
    i += 1;
    return hash(`${h.picks[i % h.picks.length]}|${i}|${salt}`) % n;
  };
};
