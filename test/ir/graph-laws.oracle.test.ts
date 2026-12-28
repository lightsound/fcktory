import { differs, oracleProperty, pass, violation, type Observation } from "@tanstack/oracles";
import { Effect, Result } from "effect";
import fc from "fast-check";
import type { Flow, JsonSchemaObject, StepDef } from "../../src/ir/types.ts";

/*
 * Generated-manuscript laws for compileGraph and doctor (ledger
 * docs/review/ledgers/2026-12-19-w0b.md; authority: architecture-blueprint §3-1 and
 * technical-decisions W0b-1 to W0b-6). The model never calls production: it reads the
 * generated history, the same data the driver turns into DSL calls or IR edits.
 *
 * - compiled-graph-structure: the compiled container tree is the manuscript's.
 * - doctor-rejects-inconsistent-structure: each listed corruption draws its diagnostic.
 * - doctor-schema-matches-executions: doctor and compilePortSchema agree on port schemas.
 * - schema-keys-survive-compile: prototype-named schema keys survive compilation.
 * - forward-cycle-report-is-order-free, doctor-key-order-free, port-declaration-order-free,
 *   doctor-exit-keys-distinct: no answer depends on the order or spelling of keys and edges.
 * - doctor-one-spec-per-check-id, check-spec-table-agrees-with-doctor: one definition per checkId.
 *
 * Limits: manuscripts of depth 3 over pooled ids; fixed skeletons for the corruption and
 * checkId laws; each law's `limits` says what it does not cover.
 */

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

const SCHEMA: JsonSchemaObject = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
  additionalProperties: false,
};

/** Names an object literal or a `{}` dictionary mishandles. */
const PROTO_NAMES = ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"] as const;
const NODE_POOL = [...PROTO_NAMES, "n0", "n1", "n2", "n3", "n4", "n5"];
const CONTAINER_POOL = [...PROTO_NAMES, "c0", "c1", "c2"];
const BRANCH_POOL = ["__proto__", "b1", "b2"];

type ExitEntry = readonly [string, string];

/** A tool's exit codes besides `1 -> fail`, and where `1` goes in the insertion order. */
interface Exits {
  readonly codes: ReadonlyArray<string>;
  readonly failAt: number;
}

type Shape =
  | { readonly t: "ai"; readonly ports: ReadonlyArray<string> }
  | { readonly t: "gate"; readonly ports: ReadonlyArray<string> }
  | { readonly t: "tool"; readonly exits: Exits }
  | {
      readonly t: "seq";
      readonly items: ReadonlyArray<{ readonly s: Shape; readonly shadow: boolean }>;
    }
  | { readonly t: "on"; readonly exits: Exits; readonly branch: Shape }
  | {
      readonly t: "par";
      readonly branches: ReadonlyArray<{ readonly s: Shape; readonly shadow: boolean }>;
      readonly named: boolean;
    }
  | { readonly t: "map"; readonly body: Shape; readonly named: boolean }
  | {
      readonly t: "loop";
      readonly body: Shape;
      readonly tail: Exits;
      readonly exhausted: Shape | null;
    };

const EXIT_PORT: Readonly<Record<string, string>> = {
  "0": "pass",
  "-1": "error",
  t: "inconclusive",
};

/** The exit-code map entries in insertion order; `1 -> fail` is always present. */
const exitEntries = (e: Exits): ReadonlyArray<ExitEntry> => {
  const rest = e.codes.map((code): ExitEntry => [code, EXIT_PORT[code]!]);
  const at = Math.min(e.failAt, rest.length);
  return [...rest.slice(0, at), ["1", "fail"], ...rest.slice(at)];
};

const exitsArb: fc.Arbitrary<Exits> = fc.record({
  codes: fc.shuffledSubarray(["0", "-1", "t"]),
  failAt: fc.nat({ max: 3 }),
});

const shadowArb = fc.constantFrom(false, false, false, true);

const shapeArb: fc.Arbitrary<Shape> = fc.letrec<{ shape: Shape }>((tie) => ({
  shape: fc.oneof(
    { maxDepth: 3, depthIdentifier: "shape" },
    fc.record({
      t: fc.constant("ai" as const),
      ports: fc.shuffledSubarray(["done", "green", "blue"], { minLength: 1 }),
    }),
    fc.record({
      t: fc.constant("gate" as const),
      ports: fc.shuffledSubarray(["approve", "amend", "pushback", "reject"], { minLength: 1 }),
    }),
    fc.record({ t: fc.constant("tool" as const), exits: exitsArb }),
    fc.record({
      t: fc.constant("seq" as const),
      items: fc.array(fc.record({ s: tie("shape"), shadow: shadowArb }), {
        minLength: 2,
        maxLength: 3,
      }),
    }),
    fc.record({ t: fc.constant("on" as const), exits: exitsArb, branch: tie("shape") }),
    fc.record({
      t: fc.constant("par" as const),
      branches: fc.array(fc.record({ s: tie("shape"), shadow: shadowArb }), {
        minLength: 1,
        maxLength: 3,
      }),
      named: fc.boolean(),
    }),
    fc.record({ t: fc.constant("map" as const), body: tie("shape"), named: fc.boolean() }),
    fc.record({
      t: fc.constant("loop" as const),
      body: tie("shape"),
      tail: exitsArb,
      exhausted: fc.option(tie("shape"), { nil: null }),
    }),
  ) as fc.Arbitrary<Shape>,
})).shape;

interface Manuscript {
  readonly shape: Shape;
  readonly nodeIds: ReadonlyArray<string>;
  readonly containerIds: ReadonlyArray<string>;
}

/** A pool permutation that starts with `first`, for fixed histories the arbitrary can take back. */
const startingWith = (first: ReadonlyArray<string>, pool: ReadonlyArray<string>) => [
  ...first,
  ...pool.filter((id) => !first.includes(id)),
];

const manuscriptArb: fc.Arbitrary<Manuscript> = fc.record({
  shape: shapeArb,
  nodeIds: fc.shuffledSubarray(NODE_POOL, { minLength: NODE_POOL.length }),
  containerIds: fc.shuffledSubarray(CONTAINER_POOL, { minLength: CONTAINER_POOL.length }),
});

// ---------------------------------------------------------------------------
// Id assignment shared by the model and the driver (test data, not production)

type Annotated =
  | { readonly t: "ai"; readonly id: string; readonly ports: ReadonlyArray<string> }
  | { readonly t: "gate"; readonly id: string; readonly ports: ReadonlyArray<string> }
  | { readonly t: "tool"; readonly id: string; readonly exits: ReadonlyArray<ExitEntry> }
  | {
      readonly t: "seq";
      readonly items: ReadonlyArray<{ readonly a: Annotated; readonly shadow: boolean }>;
    }
  | {
      readonly t: "on";
      readonly inner: Extract<Annotated, { readonly t: "tool" }>;
      readonly branch: Annotated;
    }
  | {
      readonly t: "par";
      readonly id: string | undefined;
      readonly branches: ReadonlyArray<{
        readonly name: string;
        readonly a: Annotated;
        readonly shadow: boolean;
      }>;
    }
  | { readonly t: "map"; readonly id: string | undefined; readonly body: Annotated }
  | {
      readonly t: "loop";
      readonly id: string;
      readonly body: Annotated;
      readonly tail: Extract<Annotated, { readonly t: "tool" }>;
      readonly exhausted: Annotated | null;
    };

const annotate = (m: Manuscript): Annotated => {
  let nodeAt = 0;
  let containerAt = 0;
  const nextNode = (): string => {
    const id = nodeAt < m.nodeIds.length ? m.nodeIds[nodeAt]! : `q${nodeAt}`;
    nodeAt += 1;
    return id;
  };
  const nextContainer = (): string => {
    const id =
      containerAt < m.containerIds.length ? m.containerIds[containerAt]! : `k${containerAt}`;
    containerAt += 1;
    return id;
  };
  const go = (s: Shape): Annotated => {
    switch (s.t) {
      case "ai":
        return { t: "ai", id: nextNode(), ports: s.ports };
      case "gate":
        return { t: "gate", id: nextNode(), ports: s.ports };
      case "tool":
        return { t: "tool", id: nextNode(), exits: exitEntries(s.exits) };
      case "seq":
        return { t: "seq", items: s.items.map((item) => ({ a: go(item.s), shadow: item.shadow })) };
      case "on": {
        const inner = { t: "tool" as const, id: nextNode(), exits: exitEntries(s.exits) };
        return { t: "on", inner, branch: go(s.branch) };
      }
      case "par": {
        const id = s.named ? nextContainer() : undefined;
        return {
          t: "par",
          id,
          branches: s.branches.map((b, i) => ({
            name: BRANCH_POOL[i]!,
            a: go(b.s),
            shadow: b.shadow,
          })),
        };
      }
      case "map": {
        const id = s.named ? nextContainer() : undefined;
        return { t: "map", id, body: go(s.body) };
      }
      case "loop": {
        const id = nextContainer();
        const body = go(s.body);
        const tail = { t: "tool" as const, id: nextNode(), exits: exitEntries(s.tail) };
        const exhausted = s.exhausted === null ? null : go(s.exhausted);
        return { t: "loop", id, body, tail, exhausted };
      }
    }
  };
  return go(m.shape);
};

const buildFlow = (dsl: typeof import("../../src/ir/dsl.ts"), a: Annotated): Flow => {
  const ports = (names: ReadonlyArray<string>) => Object.fromEntries(names.map((n) => [n, SCHEMA]));
  const toolDef = (id: string, exits: ReadonlyArray<ExitEntry>): StepDef => ({
    kind: "tool",
    id,
    checkId: `chk-${id}`,
    command: ["check", "s"],
    label: id,
    station: "lab_fast",
    exitCodePortMap: Object.fromEntries(exits),
    covers: ["lint"],
    timeoutMs: 1000,
  });
  const go = (x: Annotated): Flow => {
    switch (x.t) {
      case "ai":
        return dsl.step({
          kind: "ai",
          id: x.id,
          executorId: `e-${x.id}`,
          executorDigest: "d",
          label: x.id,
          station: "forge",
          role: "@dev",
          workspace: "readonly",
          inputJsonSchema: SCHEMA,
          portJsonSchemas: ports(x.ports),
          timeoutMs: 1000,
        });
      case "gate":
        return dsl.step({
          kind: "gate",
          id: x.id,
          label: x.id,
          station: "control_tower",
          portJsonSchemas: ports(x.ports),
        });
      case "tool":
        return dsl.step(toolDef(x.id, x.exits));
      case "seq": {
        const [first, second, ...rest] = x.items.map((item) =>
          item.shadow ? dsl.shadow(go(item.a)) : go(item.a),
        );
        return dsl.seq(first!, second!, ...rest);
      }
      case "on":
        return dsl.on(dsl.step(toolDef(x.inner.id, x.inner.exits)), { fail: go(x.branch) });
      case "par":
        return dsl.par(
          Object.fromEntries(
            x.branches.map((b) => [b.name, b.shadow ? dsl.shadow(go(b.a)) : go(b.a)]),
          ),
          x.id === undefined ? { join: "all" } : { id: x.id, join: "all" },
        );
      case "map":
        return dsl.map(
          { sourceId: "s" },
          go(x.body),
          x.id === undefined
            ? { keySelectorId: "k", maxItems: 2 }
            : { id: x.id, keySelectorId: "k", maxItems: 2 },
        );
      case "loop":
        return dsl.loop(
          {
            id: x.id,
            maxAuto: 1,
            maxHuman: 1,
            maxTotal: 2,
            stallFingerprints: 1,
            ...(x.exhausted === null ? {} : { onExhausted: go(x.exhausted) }),
          },
          dsl.seq(go(x.body), dsl.step(toolDef(x.tail.id, x.tail.exits))),
          { repeatOn: ["fail"] },
        );
    }
  };
  return go(a);
};

// ---------------------------------------------------------------------------
// Reference model: the manuscript's container tree and compile outcome

/** A region: the step ids directly in it, and the containers directly in it. */
interface Region {
  readonly nodes: ReadonlyArray<string>;
  readonly containers: ReadonlyArray<string>;
}

/** Canonical text of a region; containers render as `kind:id{branch=region;...}`. */
const region = (nodes: ReadonlyArray<string>, containers: ReadonlyArray<string>): Region => ({
  nodes: nodes.toSorted(),
  containers: containers.toSorted(),
});

const renderRegion = (r: Region): string =>
  `[${r.nodes.map((n) => JSON.stringify(n)).join(",")}|${r.containers.join(",")}]`;

const renderContainer = (
  kind: string,
  id: string,
  branches: ReadonlyArray<readonly [string, Region]>,
): string =>
  `${kind}:${JSON.stringify(id)}{${branches
    .map(([name, r]) => `${JSON.stringify(name)}=${renderRegion(r)}`)
    .toSorted()
    .join(";")}}`;

const AUTO_ID = /^(par|par_shadow|map)_\d+$/;
const AUTO = "*";

const merge = (parts: ReadonlyArray<Region>): Region =>
  region(
    parts.flatMap((p) => p.nodes),
    parts.flatMap((p) => p.containers),
  );

const referenceTree = (a: Annotated): Region => {
  switch (a.t) {
    case "ai":
    case "gate":
    case "tool":
      return region([a.id], []);
    case "seq": {
      const parts: Array<Region> = [];
      let pending: Array<Region> = [];
      const wrap = (main: Region | undefined) => {
        const shadows = pending.map((r, i) => [i === 0 ? "shadow" : `shadow_${i + 1}`, r] as const);
        const branches = main === undefined ? shadows : [["main", main] as const, ...shadows];
        parts.push(region([], [renderContainer("par", AUTO, branches)]));
        pending = [];
      };
      let hasMain = false;
      for (const item of a.items) {
        const r = referenceTree(item.a);
        if (item.shadow) {
          pending.push(r);
          continue;
        }
        hasMain = true;
        if (pending.length > 0) wrap(r);
        else parts.push(r);
      }
      if (hasMain && pending.length > 0) wrap(undefined);
      return merge(parts);
    }
    case "on":
      return merge([region([a.inner.id], []), referenceTree(a.branch)]);
    case "par":
      return region(
        [],
        [
          renderContainer(
            "par",
            a.id ?? AUTO,
            a.branches.map((b) => [b.name, referenceTree(b.a)] as const),
          ),
        ],
      );
    case "map":
      return region([], [renderContainer("map", a.id ?? AUTO, [["body", referenceTree(a.body)]])]);
    case "loop": {
      const body = merge([referenceTree(a.body), region([a.tail.id], [])]);
      const loopRegion = region([], [renderContainer("loop", a.id, [["body", body]])]);
      return a.exhausted === null ? loopRegion : merge([loopRegion, referenceTree(a.exhausted)]);
    }
  }
};

/** The first CompileError code in compile order, or undefined when compilation succeeds. */
const referenceCompileError = (a: Annotated): string | undefined => {
  switch (a.t) {
    case "ai":
    case "gate":
    case "tool":
      return undefined;
    case "seq": {
      for (const item of a.items) {
        const err = referenceCompileError(item.a);
        if (err !== undefined) return err;
      }
      return a.items.every((item) => item.shadow) ? "EMPTY_MAIN_FLOW" : undefined;
    }
    case "on":
      return referenceCompileError(a.branch);
    case "par": {
      if (a.branches.every((b) => b.shadow)) return "EMPTY_PAR";
      for (const b of a.branches) {
        const err = referenceCompileError(b.a);
        if (err !== undefined) return err;
      }
      return undefined;
    }
    case "map":
      return referenceCompileError(a.body);
    case "loop":
      return (
        referenceCompileError(a.body) ??
        (a.exhausted === null ? undefined : referenceCompileError(a.exhausted))
      );
  }
};

const stepIds = (a: Annotated): ReadonlyArray<string> => {
  switch (a.t) {
    case "ai":
    case "gate":
    case "tool":
      return [a.id];
    case "seq":
      return a.items.flatMap((item) => stepIds(item.a));
    case "on":
      return [a.inner.id, ...stepIds(a.branch)];
    case "par":
      return a.branches.flatMap((b) => stepIds(b.a));
    case "map":
      return stepIds(a.body);
    case "loop":
      return [...stepIds(a.body), a.tail.id, ...(a.exhausted === null ? [] : stepIds(a.exhausted))];
  }
};

// ---------------------------------------------------------------------------
// Observation: the container tree a GraphIR declares through `parent`

type Loose = Record<string, unknown>;

interface ContainerView {
  readonly kind: "loop" | "par" | "map";
  readonly id: string;
  readonly parent: Loose | undefined;
  readonly branches: ReadonlyArray<readonly [string, ReadonlyArray<string>]>;
}

const containersOf = (ir: Loose): ReadonlyArray<ContainerView> => {
  const out: Array<ContainerView> = [];
  for (const kind of ["loop", "par", "map"] as const) {
    const dict = ir[`${kind}s`] as Loose;
    for (const key of Object.keys(dict)) {
      const c = dict[key] as Loose;
      out.push({
        kind,
        id: key,
        parent: c.parent as Loose | undefined,
        branches:
          kind === "par"
            ? (c.branches as ReadonlyArray<Loose>).map(
                (b) => [b.name as string, b.nodeIds as ReadonlyArray<string>] as const,
              )
            : [["body", c.nodeIds as ReadonlyArray<string>] as const],
      });
    }
  }
  return out;
};

/** Rebuilds the region tree from `parent` links alone; ids an author did not give read `*`. */
const observedTree = (ir: Loose): Region => {
  const all = containersOf(ir);
  const childrenOf = (kind: string | undefined, id: string | undefined, branch: string) =>
    all.filter((c) =>
      kind === undefined
        ? c.parent === undefined
        : c.parent?.kind === kind &&
          c.parent.id === id &&
          (kind !== "par" || c.parent.branch === branch),
    );
  const members = (c: ContainerView): ReadonlyArray<string> => c.branches.flatMap(([, n]) => n);
  const build = (
    kind: string | undefined,
    id: string | undefined,
    branch: string,
    nodes: ReadonlyArray<string>,
    depth: number,
  ): Region => {
    const kids = depth > 16 ? [] : childrenOf(kind, id, branch);
    const inKids = new Set(kids.flatMap(members));
    return region(
      nodes.filter((n) => !inKids.has(n)),
      kids.map((c) =>
        renderContainer(
          c.kind,
          AUTO_ID.test(c.id) ? AUTO : c.id,
          c.branches.map(([name, n]) => [name, build(c.kind, c.id, name, n, depth + 1)] as const),
        ),
      ),
    );
  };
  return build(undefined, undefined, "", Object.keys(ir.nodes as Loose), 0);
};

/**
 * One diagnostic as its structured items (blueprint §3-1: doctor's answer is the multiset of
 * these; the message and the array order are not part of it).
 */
const diagKey = (
  code: unknown,
  nodeId: unknown = null,
  edgeId: unknown = null,
  port: unknown = null,
  checkId: unknown = null,
): string => JSON.stringify([code, nodeId, edgeId, port, checkId]);

/** doctor's answer as a sorted multiset of structured diagnostics. */
const diagKeys = (list: ReadonlyArray<Loose>): ReadonlyArray<string> =>
  list
    .map((d) =>
      diagKey(d.code, d.nodeId ?? null, d.edgeId ?? null, d.port ?? null, d.checkId ?? null),
    )
    .toSorted();

const jsonCopy = <A>(value: A): A => JSON.parse(JSON.stringify(value)) as A;

// ---------------------------------------------------------------------------

interface CompileExpected {
  readonly compile: { readonly ok: boolean; readonly code?: string };
  readonly ir?: {
    readonly nodeIds: ReadonlyArray<string>;
    readonly tree: string;
    readonly malformed: ReadonlyArray<string>;
    readonly roundTripSame: true;
    readonly edgeOrderSame: true;
  };
}

oracleProperty({
  id: "compiled-graph-structure",
  law: {
    statement:
      "For every manuscript, compileGraph either fails with the first CompileError in compile order or yields a GraphIR that (1) holds every step id as an own key of nodes, prototype names included; (2) declares, through each container's parent link, exactly the manuscript's container tree (loop, map, par, and the par that seq wraps around shadow flows; onExhausted flows sit beside their loop); (3) draws no MALFORMED_GRAPH_IR from doctor, which (4) answers the same for the IR and its JSON round trip and (5) for any order of the edges array.",
    authority:
      "docs/architecture-blueprint.md §3-1 (GraphIR is pure JSON data; doctor statically validates it); ledger 2026-12-19-w0b (B-B9, B-B10, B-B13)",
    limits:
      "Manuscripts of depth 3 over ai, gate and tool steps and seq, on, par, map, loop and shadow, with ids drawn from pools that include __proto__, constructor, toString, hasOwnProperty and valueOf.",
  },
  histories: {
    arbitrary: manuscriptArb,
    runs: 120,
    fixedSeeds: [20261219],
    fixed: [
      {
        name: "loop-of-map",
        history: {
          shape: {
            t: "loop",
            body: { t: "map", body: { t: "tool", exits: { codes: [], failAt: 0 } }, named: true },
            tail: { codes: [], failAt: 0 },
            exhausted: null,
          },
          nodeIds: startingWith(["n0", "n1"], NODE_POOL),
          containerIds: startingWith(["c0", "c1"], CONTAINER_POOL),
        },
      },
      {
        name: "map-of-loop",
        history: {
          shape: {
            t: "map",
            body: {
              t: "loop",
              body: { t: "tool", exits: { codes: [], failAt: 0 } },
              tail: { codes: [], failAt: 0 },
              exhausted: null,
            },
            named: true,
          },
          nodeIds: startingWith(["n0", "n1"], NODE_POOL),
          containerIds: startingWith(["c1", "c0"], CONTAINER_POOL),
        },
      },
      {
        name: "proto-step-id",
        history: {
          shape: { t: "tool", exits: { codes: [], failAt: 0 } },
          nodeIds: startingWith(["__proto__"], NODE_POOL),
          containerIds: CONTAINER_POOL,
        },
      },
    ],
  },
  model: (m): CompileExpected => {
    const a = annotate(m);
    const code = referenceCompileError(a);
    if (code !== undefined) return { compile: { ok: false, code } };
    return {
      compile: { ok: true },
      ir: {
        nodeIds: stepIds(a).toSorted(),
        tree: renderRegion(referenceTree(a)),
        malformed: [],
        roundTripSame: true,
        edgeOrderSame: true,
      },
    };
  },
  driver: async (m, observe) => {
    try {
      const dsl = await import("../../src/ir/dsl.ts");
      const { doctor } = await import("../../src/ir/doctor.ts");
      const a = annotate(m);
      const result = await Effect.runPromise(Effect.result(dsl.compileGraph(buildFlow(dsl, a))));
      if (Result.isFailure(result)) {
        observe("compile", { ok: false, code: result.failure.code });
        return;
      }
      observe("compile", { ok: true });
      const ir = result.success;
      const run = (g: unknown) =>
        diagKeys(doctor(g as never, {}, { visibility: "private" }) as unknown as Array<Loose>);
      const diags = run(ir);
      observe("ir", {
        nodeIds: Object.keys(ir.nodes).toSorted(),
        tree: renderRegion(observedTree(ir as unknown as Loose)),
        malformed: diags.filter((k) => k.startsWith('["MALFORMED_GRAPH_IR"')),
        roundTripSame:
          JSON.stringify(run(jsonCopy(ir))) === JSON.stringify(diags) || run(jsonCopy(ir)),
        edgeOrderSame:
          JSON.stringify(run({ ...ir, edges: ir.edges.toReversed() })) === JSON.stringify(diags) ||
          run({ ...ir, edges: ir.edges.toReversed() }),
      });
    } catch (error) {
      observe("compile", { threw: String(error) });
    }
  },
  check: (_m, trace, expected) =>
    differs("compile", "compile outcome", valueAt(trace, "compile"), expected.compile) ??
    (expected.ir === undefined
      ? pass
      : (differs("ir", "compiled structure", valueAt(trace, "ir"), expected.ir) ?? pass)),
  owns: ["src/ir/dsl.ts#compileGraph", "src/ir/doctor.ts#doctor"],
});

// ---------------------------------------------------------------------------
// doctor rejects GraphIR whose loops, containers or edges contradict each other

const CORRUPTIONS = [
  "none",
  "duplicate-edge-id",
  "ship-edge-shadowed-by-duplicate",
  "back-edge-ids-drop",
  "back-edge-ids-add-forward",
  "repeat-on-empty",
  "repeat-on-wrong-port",
  "repeat-on-duplicate",
  "loop-id-mismatch",
  "par-id-mismatch",
  "map-id-mismatch",
  "parent-ghost",
  "parent-dropped",
  "parent-wrong-branch",
  "parent-cycle",
  "gate-amend-forward",
  "gate-pushback-forward",
  "exhausted-edge-wrong-target",
  "exhausted-edge-ghost-loop",
  "exhausted-edge-wrong-port",
  "exhausted-edge-from-outside",
  "parent-null",
  "parent-not-enclosing",
  "par-bad-join",
  "map-blank-source",
  "back-edge-to-outside",
  "exhausted-without-back-edge",
  "exhausted-edge-also-back",
  "exhausted-target-inside",
  "parent-id-object",
  "exhausted-loop-id-object",
  "parent-id-missing",
  "parent-id-number",
  "exhausted-loop-id-missing",
  "par-duplicate-branch",
  "loop-entry-empty",
  "loop-entry-partly-outside",
  "loop-ghost-member",
  "parent-id-deep",
  "parent-kind-deep",
  "back-edge-loop-id-deep",
  "exhausted-loop-id-deep",
] as const;
type Corruption = (typeof CORRUPTIONS)[number];

interface CorruptionHistory {
  readonly m: Manuscript;
  readonly corruption: Corruption;
  readonly pick: number;
}

const S_TOOL = (id: string, exits: ReadonlyArray<ExitEntry>): StepDef => ({
  kind: "tool",
  id,
  checkId: `chk-${id}`,
  command: ["check", "s"],
  label: id,
  station: "lab_fast",
  exitCodePortMap: Object.fromEntries(exits),
  covers: ["lint"],
  timeoutMs: 1000,
});

/**
 * loop Lk { par Pk { a: map Mk { tk }, b: ak }, gk(approve|pushback|amend), tz } (onExhausted ax)
 * then tc and ship s (requires chk-tc), then the generated manuscript.
 */
const skeleton = (dsl: typeof import("../../src/ir/dsl.ts")): Flow =>
  dsl.seq(
    dsl.loop(
      {
        id: "Lk",
        maxAuto: 1,
        maxHuman: 1,
        maxTotal: 2,
        stallFingerprints: 1,
        onExhausted: dsl.step({
          kind: "ai",
          id: "ax",
          executorId: "e",
          executorDigest: "d",
          label: "ax",
          station: "forge",
          role: "@dev",
          workspace: "readonly",
          inputJsonSchema: SCHEMA,
          portJsonSchemas: { done: SCHEMA },
          timeoutMs: 1000,
        }),
      },
      dsl.seq(
        dsl.par(
          {
            a: dsl.map(
              { sourceId: "s" },
              dsl.step(
                S_TOOL("tk", [
                  ["0", "pass"],
                  ["1", "fail"],
                ]),
              ),
              { id: "Mk", keySelectorId: "k", maxItems: 2 },
            ),
            b: dsl.step({
              kind: "ai",
              id: "ak",
              executorId: "e",
              executorDigest: "d",
              label: "ak",
              station: "forge",
              role: "@dev",
              workspace: "readonly",
              inputJsonSchema: SCHEMA,
              portJsonSchemas: { done: SCHEMA },
              timeoutMs: 1000,
            }),
          },
          { id: "Pk", join: "all" },
        ),
        dsl.step({
          kind: "gate",
          id: "gk",
          label: "gk",
          station: "control_tower",
          portJsonSchemas: { approve: SCHEMA, pushback: SCHEMA, amend: SCHEMA },
        }),
        dsl.step(
          S_TOOL("tz", [
            ["0", "pass"],
            ["1", "fail"],
          ]),
        ),
      ),
      { repeatOn: ["fail", "pushback"] },
    ),
    dsl.on(
      dsl.step({
        kind: "ai",
        id: "aa",
        executorId: "e",
        executorDigest: "d",
        label: "aa",
        station: "forge",
        role: "@dev",
        workspace: "readonly",
        inputJsonSchema: SCHEMA,
        portJsonSchemas: { done: SCHEMA, amend: SCHEMA },
        timeoutMs: 1000,
      }),
      { amend: dsl.step(S_TOOL("ab", [["0", "pass"]])) },
    ),
    dsl.step(
      S_TOOL("tc", [
        ["0", "pass"],
        ["1", "fail"],
      ]),
    ),
    dsl.step({
      kind: "ship",
      id: "s",
      label: "s",
      station: "shipping_dock",
      action: "create_pr",
      capabilities: ["github_ship"],
      requiredChecks: ["chk-tc"],
      portJsonSchemas: { shipped: SCHEMA, conflict: SCHEMA, blocked: SCHEMA },
    }),
  );

/** The same shape with the first item of every seq and par on the main flow, so it compiles. */
const compilable = (s: Shape): Shape => {
  switch (s.t) {
    case "ai":
    case "gate":
    case "tool":
      return s;
    case "seq":
      return {
        t: "seq",
        items: s.items.map((item, i) => ({ s: compilable(item.s), shadow: i > 0 && item.shadow })),
      };
    case "par":
      return {
        ...s,
        branches: s.branches.map((b, i) => ({ s: compilable(b.s), shadow: i > 0 && b.shadow })),
      };
    case "on":
      return { ...s, branch: compilable(s.branch) };
    case "map":
      return { ...s, body: compilable(s.body) };
    case "loop":
      return {
        ...s,
        body: compilable(s.body),
        exhausted: s.exhausted === null ? null : compilable(s.exhausted),
      };
  }
};

/** Prefixes every generated id so that none collides with the skeleton's. */
const prefixed = (m: Manuscript): Manuscript => ({
  shape: m.shape,
  nodeIds: m.nodeIds.map((id) => `g_${id}`),
  containerIds: m.containerIds.map((id) => `g_${id}`),
});

/** The diagnostic a corruption must draw, with the edge it must name when it names one. */
const corruptionExpectation = (
  corruption: Corruption,
):
  | {
      readonly code: string;
      /** The edge the diagnostic must name; `*` is any edge, null is none. */
      readonly edgeId: string | null;
      /** `*` when it must name a node, null when it must name none. */
      readonly nodeId?: "*" | null;
    }
  | undefined => {
  switch (corruption) {
    case "none":
      return undefined;
    case "parent-ghost":
    case "parent-dropped":
    case "parent-wrong-branch":
    case "parent-cycle":
    case "parent-null":
    case "parent-not-enclosing":
    case "parent-id-object":
    case "parent-id-deep":
    case "parent-kind-deep":
    case "parent-id-missing":
    case "parent-id-number":
      return { code: "MALFORMED_GRAPH_IR", edgeId: null, nodeId: "*" };
    case "exhausted-without-back-edge":
    case "exhausted-edge-also-back":
    case "exhausted-target-inside":
    case "exhausted-loop-id-object":
    case "exhausted-loop-id-deep":
    case "exhausted-loop-id-missing":
    case "exhausted-edge-wrong-target":
    case "exhausted-edge-ghost-loop":
    case "exhausted-edge-wrong-port":
    case "exhausted-edge-from-outside":
      return { code: "MALFORMED_GRAPH_IR", edgeId: "*" };
    case "gate-amend-forward":
    case "gate-pushback-forward":
      return { code: "FORWARD_PUSHBACK_EDGE", edgeId: "e_fwd" };
    case "ship-edge-shadowed-by-duplicate":
      return { code: "MALFORMED_GRAPH_IR", edgeId: "DUP" };
    case "duplicate-edge-id":
      return { code: "MALFORMED_GRAPH_IR", edgeId: "DUP" };
    default:
      return { code: "MALFORMED_GRAPH_IR", edgeId: null, nodeId: null };
  }
};

/**
 * The re-audit's R1 value: an object holding arrays nested 12000 deep (about 30 KB of JSON),
 * which JSON.stringify cannot walk. Not a usable id or kind.
 */
const deepJson = (): unknown =>
  JSON.parse(`{"0":0,"x":${"[".repeat(12000)}0${"]".repeat(12000)}}`) as unknown;

/** Renames loop Lk (and every reference to it) to `id`, which JSON keys turn into text. */
const renameLoop = (
  g: Loose & { edges: Array<Loose>; loops: Record<string, Loose> },
  id: string,
) => {
  const loop = g.loops.Lk!;
  delete g.loops.Lk;
  g.loops[id] = { ...loop, id };
  for (const edge of g.edges) if (edge.loopId === "Lk") edge.loopId = id;
  for (const table of [g.loops, g.pars, g.maps] as ReadonlyArray<Record<string, Loose>>) {
    for (const c of Object.values(table)) {
      const parent = c.parent as Loose | undefined;
      if (parent?.kind === "loop" && parent.id === "Lk") c.parent = { ...parent, id };
    }
  }
};

const corrupt = (ir: Loose, corruption: Corruption, pick: number): Loose => {
  const g = jsonCopy(ir) as {
    edges: Array<Loose>;
    loops: Record<string, Loose>;
    pars: Record<string, Loose>;
    maps: Record<string, Loose>;
  } & Loose;
  const Lk = g.loops.Lk!;
  switch (corruption) {
    case "none":
      return g;
    case "duplicate-edge-id": {
      const i = pick % g.edges.length;
      const j = (i + 1 + (pick % (g.edges.length - 1))) % g.edges.length;
      g.edges[i]!.id = "DUP";
      g.edges[j]!.id = "DUP";
      return g;
    }
    case "ship-edge-shadowed-by-duplicate": {
      const at = g.edges.findIndex((e) => e.fromNodeId === "tc" && e.toNodeId === "s");
      g.edges[at]!.id = "DUP";
      g.edges.splice(at, 0, { ...g.edges[at]!, fromPort: "fail" });
      return g;
    }
    case "back-edge-ids-drop":
      Lk.backEdgeIds = (Lk.backEdgeIds as Array<string>).filter(
        (_, i, all) => i !== pick % all.length,
      );
      return g;
    case "back-edge-ids-add-forward": {
      const forward = g.edges.filter((e) => e.isBackEdge === false);
      Lk.backEdgeIds = [...(Lk.backEdgeIds as Array<string>), forward[pick % forward.length]!.id];
      return g;
    }
    case "repeat-on-empty":
      g.edges = g.edges.filter((e) => e.loopId !== "Lk");
      delete Lk.onExhaustedEntryNodeIds;
      Lk.backEdgeIds = [];
      Lk.repeatOn = [];
      return g;
    case "repeat-on-wrong-port":
      Lk.repeatOn = ["zzz"];
      return g;
    case "repeat-on-duplicate":
      Lk.repeatOn = [...(Lk.repeatOn as Array<string>), "fail"];
      return g;
    case "loop-id-mismatch":
      Lk.id = "Lk_other";
      return g;
    case "par-id-mismatch":
      g.pars.Pk!.id = "Pk_other";
      return g;
    case "map-id-mismatch":
      g.maps.Mk!.id = "Mk_other";
      return g;
    case "par-bad-join":
      g.pars.Pk!.join = "sometimes";
      return g;
    case "map-blank-source":
      g.maps.Mk!.sourceId = "  ";
      return g;
    case "parent-null":
      g.maps.Mk!.parent = null;
      return g;
    case "parent-not-enclosing":
      g.maps.Mk!.nodeIds = [...(g.maps.Mk!.nodeIds as Array<string>), "ak"];
      return g;
    case "parent-ghost":
      g.maps.Mk!.parent = { kind: "loop", id: "ghost" };
      return g;
    case "parent-dropped":
      delete g.pars.Pk!.parent;
      return g;
    case "parent-wrong-branch":
      g.maps.Mk!.parent = { kind: "par", id: "Pk", branch: "b" };
      return g;
    case "parent-cycle":
      Lk.parent = { kind: "map", id: "Mk" };
      return g;
    case "exhausted-edge-wrong-target":
    case "exhausted-edge-ghost-loop":
    case "exhausted-edge-wrong-port":
    case "exhausted-edge-from-outside": {
      const exhausted = g.edges.filter((e) => e.onExhausted === true);
      const edge = exhausted[pick % exhausted.length]!;
      if (corruption === "exhausted-edge-wrong-target") edge.toNodeId = "tc";
      if (corruption === "exhausted-edge-ghost-loop") edge.loopId = "ghost";
      if (corruption === "exhausted-edge-wrong-port") {
        edge.fromNodeId = "gk";
        edge.fromPort = "approve";
      }
      if (corruption === "exhausted-edge-from-outside") {
        edge.fromNodeId = "ax";
        edge.fromPort = "done";
      }
      return g;
    }
    case "back-edge-to-outside":
      // B1: the loop's entry and its back edges move to a node outside the loop.
      Lk.entryNodeIds = ["tc"];
      for (const edge of g.edges) if (edge.isBackEdge === true) edge.toNodeId = "tc";
      return g;
    case "exhausted-without-back-edge":
      // B2: the onExhausted edges stay, the back edges they stand beside go.
      g.edges = g.edges.filter((e) => e.isBackEdge !== true);
      Lk.backEdgeIds = [];
      return g;
    case "exhausted-edge-also-back": {
      // Declared as a back edge of Lk too, so only the onExhausted check can refuse it.
      const exhausted = g.edges.filter((e) => e.onExhausted === true);
      const edge = exhausted[pick % exhausted.length]!;
      edge.isBackEdge = true;
      Lk.backEdgeIds = [...(Lk.backEdgeIds as Array<string>), edge.id];
      return g;
    }
    case "exhausted-target-inside": {
      // The Gate's exhausted edge, so no forward cycle gives the corruption away.
      g.edges.find((e) => e.onExhausted === true && e.fromNodeId === "gk")!.toNodeId = "tz";
      Lk.onExhaustedEntryNodeIds = [...(Lk.onExhaustedEntryNodeIds as Array<string>), "tz"];
      return g;
    }
    case "parent-id-object":
      g.maps.Mk!.parent = { kind: "par", id: { toString: 0 }, branch: "a" };
      return g;
    case "exhausted-loop-id-object": {
      const exhausted = g.edges.filter((e) => e.onExhausted === true);
      exhausted[pick % exhausted.length]!.loopId = { toString: 0 };
      return g;
    }
    case "parent-id-missing":
      renameLoop(g, "undefined");
      g.pars.Pk!.parent = { kind: "loop" };
      return g;
    case "parent-id-number":
      renameLoop(g, "0");
      g.pars.Pk!.parent = { kind: "loop", id: 0 };
      return g;
    case "exhausted-loop-id-missing": {
      renameLoop(g, "undefined");
      const exhausted = g.edges.filter((e) => e.onExhausted === true);
      delete exhausted[pick % exhausted.length]!.loopId;
      return g;
    }
    case "parent-id-deep":
      g.pars.Pk!.parent = { kind: "loop", id: deepJson() };
      return g;
    case "parent-kind-deep":
      g.pars.Pk!.parent = { kind: deepJson(), id: "Lk" };
      return g;
    case "back-edge-loop-id-deep":
    case "exhausted-loop-id-deep": {
      const flag = corruption === "back-edge-loop-id-deep" ? "isBackEdge" : "onExhausted";
      const edges = g.edges.filter((e) => e[flag] === true);
      edges[pick % edges.length]!.loopId = deepJson();
      return g;
    }
    case "loop-ghost-member":
      Lk.nodeIds = [...(Lk.nodeIds as Array<string>), "ghost"];
      return g;
    case "loop-entry-empty":
      Lk.entryNodeIds = [];
      return g;
    case "loop-entry-partly-outside":
      Lk.entryNodeIds = [...(Lk.entryNodeIds as Array<string>), "tc"];
      return g;
    case "par-duplicate-branch": {
      // N3: two branches named alike would merge, hiding a map that spans both.
      const branches = g.pars.Pk!.branches as Array<Loose>;
      branches[1]!.name = branches[0]!.name;
      g.maps.Mk!.nodeIds = [...(g.maps.Mk!.nodeIds as Array<string>), "ak"];
      return g;
    }
    case "gate-amend-forward":
    case "gate-pushback-forward":
      g.edges.push({
        id: "e_fwd",
        fromNodeId: "gk",
        fromPort: corruption === "gate-amend-forward" ? "amend" : "pushback",
        toNodeId: "tc",
        isBackEdge: false,
      });
      if (corruption === "gate-pushback-forward") {
        g.edges = g.edges.filter((e) => !(e.fromNodeId === "gk" && e.isBackEdge === true));
        Lk.backEdgeIds = (Lk.backEdgeIds as Array<string>).filter((id) =>
          g.edges.some((e) => e.id === id),
        );
        Lk.repeatOn = ["fail"];
      }
      return g;
  }
};

/** A copy of `trace` whose observation at `checkpoint` is changed by `edit`. */
const editTrace = (
  trace: ReadonlyArray<Observation>,
  checkpoint: string,
  edit: (value: Loose) => Loose,
): ReadonlyArray<Observation> =>
  trace.map((o) => (o.checkpoint === checkpoint ? { ...o, value: edit(o.value as Loose) } : o));

/** Adds a diagnostic to the observed doctor answer (a wrong answer for calibration). */
const withDiag = (diag: Loose) => (trace: ReadonlyArray<Observation>) =>
  editTrace(trace, "doctor", (v) => ({ ...v, diags: [...(v.diags as Array<Loose>), diag] }));

/**
 * Diagnostics a history must not draw: the uncorrupted graph is consistent and its ship's
 * required check is guaranteed; repeated edge ids skip the dominance judgement.
 */
const forbiddenFor = (corruption: Corruption): ReadonlyArray<string> => {
  switch (corruption) {
    case "none":
      return [
        "MALFORMED_GRAPH_IR",
        "FORWARD_PUSHBACK_EDGE",
        "UNKNOWN_REQUIRED_CHECK",
        "ILLEGAL_CYCLE",
        "CONFLICTING_CHECK_SPEC",
      ];
    case "duplicate-edge-id":
    case "ship-edge-shadowed-by-duplicate":
      return ["UNKNOWN_REQUIRED_CHECK"];
    default:
      return [];
  }
};

oracleProperty({
  id: "doctor-rejects-inconsistent-structure",
  law: {
    statement:
      "doctor never throws, answers the same for any order of the edges array, and reports MALFORMED_GRAPH_IR when edge ids repeat (naming the repeated id); when a loop's backEdgeIds differ from the back edges bound to it, its repeatOn is empty, repeats a port or omits the port of one of its back edges, its entries are empty or not all among its own nodes, a member is not a node, or an onExhausted entry lies inside it; when a loop, par or map id differs from its key, a par's join or a map's sourceId is invalid, or two branches of a par share a name; when a container's parent is not an object with a text kind and id, is missing, cyclic, names a missing container or branch, or does not contain the container's nodes; and when an onExhausted edge is not bound by a text loopId to an existing loop, from one of its nodes on one of its repeatOn ports, beside a back edge on the same (loopId, node, port), to one of its onExhaustedEntryNodeIds, or is also a back edge. It reports FORWARD_PUSHBACK_EDGE when a Gate's pushback or amend port has a forward edge that is not a loop's onExhausted edge. On the uncorrupted graph it reports none of these, nor UNKNOWN_REQUIRED_CHECK, ILLEGAL_CYCLE or CONFLICTING_CHECK_SPEC; with repeated edge ids it does not judge required checks.",
    authority:
      "docs/architecture-blueprint.md invariant 2 and §3-1 #6 (pushback/amend are back edges of an outer loop); docs/technical-decisions.md v4 fix #1; ledger 2026-12-19-w0b (B-B13, A-N7, W0b-N3)",
    limits:
      "A fixed skeleton (loop > par > map, a Gate with pushback and amend, a ship guarded by one tool) followed by a generated manuscript of depth 3; one corruption per history.",
  },
  histories: {
    arbitrary: fc.record({
      m: manuscriptArb,
      corruption: fc.constantFrom(...CORRUPTIONS),
      pick: fc.nat({ max: 1000 }),
    }),
    runs: 120,
    fixedSeeds: [20261219],
    states: [...CORRUPTIONS],
    measured: ["compile-error"],
    constructed: CORRUPTIONS.map((corruption) => ({
      name: `corrupt-${corruption}`,
      enters: [corruption],
      build: (h: CorruptionHistory): CorruptionHistory => ({
        m: { ...h.m, shape: compilable(h.m.shape) },
        corruption,
        pick: h.pick,
      }),
    })),
    bases: 2,
  },
  calibrations: [
    {
      name: "false-required-check-on-clean-graph",
      law: "forbidden diagnostic",
      history: { constructed: "corrupt-none" },
      corrupt: withDiag({ code: "UNKNOWN_REQUIRED_CHECK", edgeId: null, nodeId: "s" }),
    },
    {
      name: "dominance-judged-despite-duplicate-edge-ids",
      law: "forbidden diagnostic",
      history: { constructed: "corrupt-duplicate-edge-id" },
      corrupt: withDiag({ code: "UNKNOWN_REQUIRED_CHECK", edgeId: null, nodeId: "s" }),
    },
  ],
  model: (h: CorruptionHistory) => ({
    threw: false,
    edgeOrderSame: true,
    required: corruptionExpectation(h.corruption) ?? null,
    forbidden: forbiddenFor(h.corruption),
  }),
  driver: async (h: CorruptionHistory, observe) => {
    const dsl = await import("../../src/ir/dsl.ts");
    const { doctor } = await import("../../src/ir/doctor.ts");
    const result = await Effect.runPromise(
      Effect.result(
        dsl.compileGraph(dsl.seq(skeleton(dsl), buildFlow(dsl, annotate(prefixed(h.m))))),
      ),
    );
    if (Result.isFailure(result)) {
      observe("reach", "compile-error");
      return;
    }
    observe("reach", h.corruption);
    const g = corrupt(result.success as unknown as Loose, h.corruption, h.pick);
    try {
      const run = (x: Loose) =>
        doctor(x as never, {}, { visibility: "private" }) as unknown as ReadonlyArray<Loose>;
      const list = run(g);
      const reversed = run({ ...g, edges: (g.edges as Array<Loose>).toReversed() });
      observe("doctor", {
        diags: list.map((d) => ({
          code: d.code,
          edgeId: d.edgeId ?? null,
          nodeId: d.nodeId ?? null,
        })),
        messagesOk: list.every((d) => typeof d.message === "string" && d.message.length > 0),
        edgeOrderSame: JSON.stringify(diagKeys(list)) === JSON.stringify(diagKeys(reversed)),
      });
    } catch (error) {
      observe("doctor", { threw: String(error) });
    }
  },
  check: (_h, trace, expected) => {
    const seen = valueAt(trace, "doctor") as
      | {
          readonly diags?: ReadonlyArray<{
            code: string;
            edgeId: string | null;
            nodeId: string | null;
          }>;
          readonly edgeOrderSame?: boolean;
          readonly messagesOk?: boolean;
          readonly threw?: string;
        }
      | undefined;
    if (valueAt(trace, "reach") === "compile-error") return pass;
    if (seen === undefined) return violation("observed", "doctor was not observed");
    if (seen.threw !== undefined) return violation("no throw", `doctor threw ${seen.threw}`);
    if (seen.messagesOk !== true) return violation("messages", "a diagnostic has an empty message");
    if (seen.edgeOrderSame !== true)
      return violation("edge order", "diagnostics change when the edges array is reversed");
    const diags = seen.diags ?? [];
    const req = expected.required;
    if (
      req !== null &&
      !diags.some(
        (d) =>
          d.code === req.code &&
          (req.edgeId === "*" ? d.edgeId !== null : d.edgeId === req.edgeId) &&
          (req.nodeId === undefined ||
            (req.nodeId === "*" ? d.nodeId !== null : d.nodeId === null)),
      )
    ) {
      return violation(
        "required diagnostic",
        `expected ${JSON.stringify(req)}, got ${JSON.stringify(diags)}`,
      );
    }
    const bad = diags.filter((d) => expected.forbidden.includes(d.code));
    if (bad.length > 0) {
      return violation("forbidden diagnostic", `unexpected ${JSON.stringify(bad)}`);
    }
    return pass;
  },
  owns: ["src/ir/doctor.ts#doctor"],
});

// ---------------------------------------------------------------------------
// A port schema doctor accepts is one the execution store can compile

type SchemaDefect =
  | "none"
  | "definitions-ref"
  | "root-ref"
  | "bad-pattern"
  | "string-min-length"
  | "dynamic-ref"
  | "non-finite-maximum"
  | "zero-multiple-of"
  | "string-unique-items"
  | "ref-with-siblings"
  | "contains"
  | "unevaluated-items";

const SCHEMA_DEFECTS: ReadonlyArray<SchemaDefect> = [
  "none",
  "definitions-ref",
  "root-ref",
  "bad-pattern",
  "string-min-length",
  "dynamic-ref",
  "non-finite-maximum",
  "zero-multiple-of",
  "string-unique-items",
  "ref-with-siblings",
  // Keywords only the Draft 2020-12 converter refuses (third audit R2).
  "contains",
  "unevaluated-items",
];

type Leaf = "string" | "pattern" | "number" | "enum" | "nullable" | "defsRef";

/**
 * Where a port's defects sit: in `properties`, in `$defs` (referenced from a property), both,
 * or in `$defs` that nothing refers to (fourth audit F1: the converter skips those).
 */
type DefectSite = "properties" | "defs" | "both" | "unreferenced";

/** Defects only the converter refuses: harmless where the converter never looks. */
const CONVERTER_ONLY: ReadonlySet<SchemaDefect> = new Set(["contains", "unevaluated-items"]);

interface PortDefects {
  readonly defect: SchemaDefect;
  /** A second defect, beside the first (none for one defect). */
  readonly second: SchemaDefect;
  readonly site: DefectSite;
}

interface SchemaHistory {
  /** Leaf kinds of every port schema's valid properties, in order. */
  readonly leaves: ReadonlyArray<Leaf>;
  /** Give each port schema `x-data` and `examples` annotations nested 12000 arrays deep (F2). */
  readonly deepAnnotations: boolean;
  readonly done: PortDefects;
  readonly alt: PortDefects;
}

const SCHEMA_PORTS = ["alt", "done"] as const;

const CLEAN: PortDefects = { defect: "none", second: "none", site: "properties" };

/** A port is defective when one of its defects is somewhere the preflight or converter looks. */
const isDefective = (p: PortDefects): boolean =>
  [p.defect, p.second].some(
    (d) => d !== "none" && !(p.site === "unreferenced" && CONVERTER_ONLY.has(d)),
  );

const leafSchema = (leaf: Leaf): JsonSchemaObject => {
  switch (leaf) {
    case "string":
      return { type: "string", minLength: 1, maxLength: 8 };
    case "pattern":
      return { type: "string", pattern: "^[a-z]+$" };
    case "number":
      return { type: "number", minimum: 0, maximum: 10, multipleOf: 0.5 };
    case "enum":
      return { type: "string", enum: ["x", "y"] };
    case "nullable":
      return { anyOf: [{ type: "string" }, { type: "null" }] };
    case "defsRef":
      return { $ref: "#/$defs/Tag" };
  }
};

const DEFECT_SCHEMA: Record<SchemaDefect, unknown> = {
  none: undefined,
  "definitions-ref": { $ref: "#/definitions/Tag" },
  "root-ref": { anyOf: [{ $ref: "#" }, { type: "null" }] },
  "bad-pattern": { type: "string", pattern: "[" },
  "string-min-length": { type: "string", minLength: "4" },
  "dynamic-ref": { type: "string", $dynamicRef: "#x" },
  "non-finite-maximum": { type: "number", maximum: "10" },
  "zero-multiple-of": { type: "number", multipleOf: 0 },
  "string-unique-items": { type: "array", items: { type: "string" }, uniqueItems: "yes" },
  "ref-with-siblings": { $ref: "#/$defs/Tag", type: "string", minLength: "4" },
  contains: { type: "array", items: { type: "string" }, contains: { type: "string" } },
  "unevaluated-items": { type: "array", items: { type: "string" }, unevaluatedItems: false },
};

/** A strict object schema from the leaves, with the port's defects planted where it says. */
const schemaOf = (leaves: ReadonlyArray<Leaf>, p: PortDefects): JsonSchemaObject => {
  const planted = Object.fromEntries(
    (
      [
        ["z1", p.defect],
        ["z2", p.second],
      ] as const
    )
      .filter(([, defect]) => defect !== "none")
      .map(([name, defect]) => [name, DEFECT_SCHEMA[defect]]),
  );
  const inProperties = p.site === "properties" || p.site === "both";
  const inDefs = p.site !== "properties";
  const properties: Record<string, unknown> = {};
  leaves.forEach((leaf, i) => {
    properties[`p${i}`] = leafSchema(leaf);
  });
  // A valid property and a valid def sort first, so a check that stops after one child
  // misses the defects.
  properties.ok = { type: "string" };
  if (inProperties) Object.assign(properties, planted);
  // Planted defs are referenced, so even keywords only the converter refuses are reached.
  if (inDefs && p.site !== "unreferenced") {
    for (const name of Object.keys(planted)) properties[`r_${name}`] = { $ref: `#/$defs/${name}` };
  }
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
    $defs: { Tag: { type: "string" }, ...(inDefs ? planted : {}) },
    definitions: { Tag: { type: "string" } },
  };
};

const portDefectsArb: fc.Arbitrary<PortDefects> = fc.record({
  defect: fc.constantFrom(...SCHEMA_DEFECTS),
  second: fc.constantFrom(...SCHEMA_DEFECTS),
  site: fc.constantFrom<DefectSite>("properties", "defs", "both", "unreferenced"),
});

/** The ports whose schema carries a defect, in code-unit order. */
const defectivePorts = (h: SchemaHistory): ReadonlyArray<string> =>
  SCHEMA_PORTS.filter((port) => isDefective(h[port]));

oracleProperty({
  id: "doctor-schema-matches-executions",
  law: {
    statement:
      "For every AI port schema, on its own: doctor reports STRICT_SCHEMA_INCOMPATIBLE for that port (naming it) exactly when compilePortSchema refuses it, which is exactly when it carries a planted defect from the fixed list; a strict schema built from supported keywords ($defs refs, patterns, numeric bounds, enums, nullable anyOf) is accepted. The diagnostics, as a multiset of code, node, port and reason, do not depend on the order of ports or properties.",
    authority:
      "docs/architecture-blueprint.md §3-1 #6 (doctor checks strict port schemas before a run); ledger 2026-12-19-w0b (B-B11, A-B10, second audit B5 and N2, third audit R2 and R4)",
    limits:
      "Two ports (done, alt) of one ai node, each with up to two planted defects from a fixed list, in properties, in referenced $defs, both, or $defs nothing refers to (where only the converter's own keywords are harmless), beside up to four valid leaves, optionally with annotations nested 12000 arrays deep. compilePortSchema stands for openExecution here; port-schema-preflight runs openExecution itself on the fourth audit's cases.",
  },
  histories: {
    arbitrary: fc.record({
      leaves: fc.array(
        fc.constantFrom<Leaf>("string", "pattern", "number", "enum", "nullable", "defsRef"),
        { maxLength: 4 },
      ),
      done: portDefectsArb,
      alt: portDefectsArb,
      deepAnnotations: fc.boolean(),
    }),
    runs: 80,
    fixedSeeds: [20261219],
    states: [...SCHEMA_DEFECTS],
    measured: ["mixed", "unreferenced", "deep-annotations"],
    constructed: [
      // Each defect alone, on one port, beside a clean port (each side once).
      ...SCHEMA_DEFECTS.flatMap((defect) =>
        SCHEMA_PORTS.map((port) => ({
          name: `defect-${defect}-alone-on-${port}`,
          enters: [defect],
          build: (h: SchemaHistory): SchemaHistory => ({
            ...h,
            done: CLEAN,
            alt: CLEAN,
            [port]: { defect, second: "none", site: h[port].site },
          }),
        })),
      ),
      {
        name: "both-ports-bad-pattern",
        enters: ["bad-pattern"],
        build: (h: SchemaHistory): SchemaHistory => ({
          ...h,
          done: { defect: "bad-pattern", second: "none", site: "properties" },
          alt: { defect: "bad-pattern", second: "none", site: "properties" },
        }),
      },
      {
        // Fourth audit F1, as reported: a #/definitions ref in a def nothing refers to.
        name: "definitions-ref-in-unreferenced-defs",
        enters: ["definitions-ref"],
        build: (h: SchemaHistory): SchemaHistory => ({
          ...h,
          done: { defect: "definitions-ref", second: "none", site: "unreferenced" },
          alt: CLEAN,
        }),
      },
      {
        // Fourth audit F2: deep annotation data on otherwise valid schemas.
        name: "deep-annotations-on-valid-schemas",
        enters: ["none"],
        build: (h: SchemaHistory): SchemaHistory => ({
          ...h,
          done: CLEAN,
          alt: CLEAN,
          deepAnnotations: true,
        }),
      },
      {
        name: "converter-keywords-together",
        enters: ["contains"],
        build: (h: SchemaHistory): SchemaHistory => ({
          ...h,
          done: { defect: "contains", second: "unevaluated-items", site: "properties" },
          alt: CLEAN,
        }),
      },
    ],
    bases: 2,
  },
  calibrations: [
    {
      name: "doctor-and-compile-both-accept-bad-pattern",
      law: "per-port verdicts",
      history: { constructed: "defect-bad-pattern-alone-on-done" },
      corrupt: (trace) =>
        editTrace(trace, "schema", (v) => ({ ...v, doctorRejects: [], compileRejects: [] })),
    },
    {
      name: "one-port-checked",
      law: "per-port verdicts",
      history: { constructed: "both-ports-bad-pattern" },
      corrupt: (trace) => editTrace(trace, "schema", (v) => ({ ...v, doctorRejects: ["alt"] })),
    },
  ],
  model: (h: SchemaHistory) => ({
    doctorRejects: defectivePorts(h),
    compileRejects: defectivePorts(h),
    messagesOk: true,
    keyOrderSame: true,
  }),
  driver: async (h: SchemaHistory, observe) => {
    for (const port of SCHEMA_PORTS) {
      observe("reach", h[port].defect);
      if (h[port].second !== "none") observe("reach", h[port].second);
    }
    if (isDefective(h.done) !== isDefective(h.alt)) observe("reach", "mixed");
    if (h.done.site === "unreferenced" || h.alt.site === "unreferenced") {
      observe("reach", "unreferenced");
    }
    if (h.deepAnnotations) observe("reach", "deep-annotations");
    const { doctor } = await import("../../src/ir/doctor.ts");
    const { compilePortSchema } = await import("../../src/store/executions.ts");
    const deep = (): unknown => JSON.parse(`${"[".repeat(12000)}0${"]".repeat(12000)}`);
    // Deep annotations are added after any key reversal: the test's own copying cannot walk them.
    const annotate = (schema: unknown): unknown =>
      h.deepAnnotations ? { ...(schema as Loose), "x-data": deep(), examples: [deep()] } : schema;
    const plain = Object.fromEntries(
      SCHEMA_PORTS.map((port) => [port, schemaOf(h.leaves, h[port])]),
    );
    const schemas = Object.fromEntries(SCHEMA_PORTS.map((port) => [port, annotate(plain[port])]));
    const compileRejects = SCHEMA_PORTS.filter((port) => {
      try {
        compilePortSchema(schemas[port]);
        return false;
      } catch {
        return true;
      }
    });
    const irWith = (portJsonSchemas: unknown) => ({
      v: 1,
      entryNodeIds: ["a"],
      nodes: {
        a: {
          kind: "ai",
          id: "a",
          executorId: "e",
          executorDigest: "d",
          label: "a",
          station: "forge",
          role: "@dev",
          workspace: "readonly",
          inputJsonSchema: SCHEMA,
          portJsonSchemas,
          timeoutMs: 1000,
        },
      },
      edges: [],
      loops: {},
      pars: {},
      maps: {},
      graphDigest: "x",
    });
    const ir = irWith(schemas);
    const reversed = jsonCopy(reverseKeys(irWith(plain))) as ReturnType<typeof irWith>;
    const reversedNode = reversed.nodes.a as { portJsonSchemas: Record<string, unknown> };
    reversedNode.portJsonSchemas = Object.fromEntries(
      Object.entries(reversedNode.portJsonSchemas).map(([port, schema]) => [
        port,
        annotate(schema),
      ]),
    );
    const run = (g: unknown) =>
      doctor(g as never, {}, { visibility: "private" }) as unknown as ReadonlyArray<Loose>;
    const diags = run(ir);
    // The doctor answer as a multiset of structured items and reasons (blueprint §3-1).
    const answer = (list: ReadonlyArray<Loose>) =>
      JSON.stringify(
        list
          .map((d) => JSON.stringify([d.code, d.nodeId ?? null, d.port ?? null, d.message]))
          .toSorted(),
      );
    observe("schema", {
      doctorRejects: [
        ...new Set(
          diags.filter((d) => d.code === "STRICT_SCHEMA_INCOMPATIBLE").map((d) => String(d.port)),
        ),
      ].toSorted(),
      compileRejects,
      messagesOk: diags.every((d) => String(d.message).length > 0),
      keyOrderSame: answer(diags) === answer(run(reversed)),
    });
  },
  check: (_h, trace, expected) => {
    const seen = valueAt(trace, "schema") as {
      doctorRejects: ReadonlyArray<string>;
      compileRejects: ReadonlyArray<string>;
      messagesOk: boolean;
      keyOrderSame: boolean;
    };
    if (!seen.messagesOk) return violation("messages", "a diagnostic has an empty message");
    if (!seen.keyOrderSame) {
      return violation(
        "key order",
        "diagnostics or their reasons change when the schema's keys are reversed",
      );
    }
    return (
      differs(
        "schema",
        "per-port verdicts",
        { doctorRejects: seen.doctorRejects, compileRejects: seen.compileRejects },
        { doctorRejects: expected.doctorRejects, compileRejects: expected.compileRejects },
      ) ?? pass
    );
  },
  owns: ["src/ir/doctor.ts#doctor", "src/store/executions.ts#compilePortSchema"],
});

// ---------------------------------------------------------------------------
// Schema keys named like Object.prototype members survive compilation

interface KeyHistory {
  readonly names: ReadonlyArray<string>;
}

/** The JSON text of a strict object schema whose properties are `names`. */
const schemaText = (names: ReadonlyArray<string>): string =>
  `{"type":"object","properties":{${names
    .map((name) => `${JSON.stringify(name)}:{"type":"string"}`)
    .join(",")}},"required":${JSON.stringify(names)},"additionalProperties":false}`;

oracleProperty({
  id: "schema-keys-survive-compile",
  law: {
    statement:
      "A port schema read from JSON keeps its JSON text through compileGraph, whatever its property names (including __proto__, constructor and toString), so isStrictJsonSchema judges the compiled schema as it judges the original.",
    authority:
      "docs/architecture-blueprint.md §3-1 (GraphIR is the manuscript's pure JSON data); ledger 2026-12-19-w0b (W0b-N2, B-B10)",
    limits: "Flat strict object schemas over subsets of seven property names.",
  },
  histories: {
    arbitrary: fc.record({
      names: fc.shuffledSubarray([...PROTO_NAMES, "a", "b"], { minLength: 1 }),
    }),
    runs: 60,
    fixedSeeds: [20261219],
    fixed: [{ name: "proto-property", history: { names: ["__proto__"] } }],
  },
  model: (h: KeyHistory) => ({ text: schemaText(h.names), strict: null }),
  driver: async (h: KeyHistory, observe) => {
    const dsl = await import("../../src/ir/dsl.ts");
    const { isStrictJsonSchema } = await import("../../src/ir/doctor/strict-schema.ts");
    const schema = JSON.parse(schemaText(h.names)) as JsonSchemaObject;
    const ir = await Effect.runPromise(
      dsl.compileGraph(
        dsl.step({
          kind: "ai",
          id: "a",
          executorId: "e",
          executorDigest: "d",
          label: "a",
          station: "forge",
          role: "@dev",
          workspace: "readonly",
          inputJsonSchema: SCHEMA,
          portJsonSchemas: { done: schema },
          timeoutMs: 1000,
        }),
      ),
    );
    const compiled = ir.nodes.a?.kind === "ai" ? ir.nodes.a.portJsonSchemas.done : undefined;
    observe("schema", {
      text: JSON.stringify(compiled),
      strict: isStrictJsonSchema(compiled) ?? isStrictJsonSchema(schema) ?? null,
    });
  },
  check: (_h, trace, expected) =>
    differs("schema", "schema text", valueAt(trace, "schema"), expected) ?? pass,
  owns: ["src/ir/dsl.ts#compileGraph"],
});

// ---------------------------------------------------------------------------
// The forward-cycle report does not depend on the order of the edge list

interface CycleHistory {
  /** Tool ids, compiled as a seq chain in this order and followed by ship `s`. */
  readonly chain: ReadonlyArray<string>;
  /** Extra forward edges `[from, to]` as indices into the chain plus `s` (taken modulo). */
  readonly extra: ReadonlyArray<readonly [number, number]>;
  /** The entry besides ship `u`: an index into the chain plus `s` (taken modulo). */
  readonly entryAt: number;
  /** Whether `s` requires the first tool's check, or a check no tool provides. */
  readonly needs: "present" | "absent";
}

/** The chain's tools, then ship `s`. Ship `u` (an entry, no edges) stands apart. */
const cycleNodes = (h: CycleHistory): ReadonlyArray<string> => [...h.chain, "s"];

const extraPairs = (h: CycleHistory): ReadonlyArray<readonly [string, string]> => {
  const nodes = cycleNodes(h);
  return h.extra.map(([from, to]) => [nodes[from % nodes.length]!, nodes[to % nodes.length]!]);
};

const cycleEdges = (h: CycleHistory): ReadonlyArray<readonly [string, string]> => {
  const nodes = cycleNodes(h);
  return [...nodes.slice(1).map((to, i) => [nodes[i]!, to] as const), ...extraPairs(h)];
};

const cycleEntries = (h: CycleHistory): ReadonlyArray<string> => {
  const nodes = cycleNodes(h);
  return [nodes[h.entryAt % nodes.length]!, "u"];
};

const PROVIDED = (h: CycleHistory) => `chk-${h.chain[0]!}`;
const requiredBy = (h: CycleHistory, ship: string) =>
  ship === "s" && h.needs === "absent" ? "chk-missing" : PROVIDED(h);

/** Nodes reachable from `from` in zero or more steps, without passing through `avoid`. */
const reach = (
  edges: ReadonlyArray<readonly [string, string]>,
  from: ReadonlyArray<string>,
  avoid?: string,
): ReadonlySet<string> => {
  const seen = new Set<string>();
  const stack = from.filter((id) => id !== avoid);
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const [a, b] of edges) if (a === id && b !== avoid) stack.push(b);
  }
  return seen;
};

/**
 * The reference answer (blueprint §3-1): one forward ILLEGAL_CYCLE on the smallest node on any
 * cycle; UNREACHABLE_NODE for nodes no entry reaches; and for each ship, when it is on or after
 * a cycle (anywhere in the graph) or unreachable, UNKNOWN_REQUIRED_CHECK only if no tool
 * provides the check; otherwise UNKNOWN_REQUIRED_CHECK when some path from an entry reaches it
 * without passing the providing tool.
 */
const referenceCycleAnswer = (h: CycleHistory): ReadonlyArray<string> => {
  const edges = cycleEdges(h);
  const nodes = [...cycleNodes(h), "u"];
  const onCycle = nodes.filter((id) =>
    reach(
      edges,
      edges.filter(([a]) => a === id).map(([, b]) => b),
    ).has(id),
  );
  const held = reach(edges, onCycle);
  const reachable = reach(edges, cycleEntries(h));
  const out: Array<string> = [];
  if (onCycle.length > 0) {
    out.push(diagKey("ILLEGAL_CYCLE", onCycle.toSorted()[0]!));
  }
  for (const id of nodes) {
    if (!reachable.has(id)) out.push(diagKey("UNREACHABLE_NODE", id));
  }
  for (const ship of ["s", "u"]) {
    const check = requiredBy(h, ship);
    const provided = check === PROVIDED(h);
    const missing =
      held.has(ship) || !reachable.has(ship)
        ? !provided
        : !provided || reach(edges, cycleEntries(h), h.chain[0]!).has(ship);
    if (missing) out.push(diagKey("UNKNOWN_REQUIRED_CHECK", ship, null, null, check));
  }
  return out.toSorted();
};

const EDGE_ORDERS = ["as-compiled", "reversed", "rotated"] as const;

const cycleHistoryArb: fc.Arbitrary<CycleHistory> = fc.record({
  chain: fc.shuffledSubarray(NODE_POOL, { minLength: 2, maxLength: 6 }),
  extra: fc.array(fc.tuple(fc.nat({ max: 6 }), fc.nat({ max: 6 })), { maxLength: 4 }),
  entryAt: fc.nat({ max: 6 }),
  needs: fc.constantFrom<"present" | "absent">("present", "absent"),
});

/** Which declared situations a history is in, from the reference model alone. */
const cycleStates = (h: CycleHistory): ReadonlyArray<string> => {
  const edges = cycleEdges(h);
  const nodes = cycleNodes(h);
  const onCycle = nodes.filter((id) =>
    reach(
      edges,
      edges.filter(([a]) => a === id).map(([, b]) => b),
    ).has(id),
  );
  const reachable = reach(edges, cycleEntries(h));
  const held = reach(edges, onCycle);
  return [
    onCycle.length === 0 ? "acyclic" : "cyclic",
    ...(onCycle.some((id) => !reachable.has(id)) ? ["unreachable-cycle"] : []),
    ...(held.has("s") && onCycle.length > 0 && !onCycle.includes("s") ? ["ship-after-cycle"] : []),
  ];
};

oracleProperty({
  id: "forward-cycle-report-is-order-free",
  law: {
    statement:
      "doctor's answer equals the reference answer for every order of the edge list: one forward ILLEGAL_CYCLE naming the smallest node id (code-unit order) on any cycle; UNREACHABLE_NODE for every node no entry reaches; and for each ship, when it is on or after a cycle anywhere in the forward graph, or unreachable, UNKNOWN_REQUIRED_CHECK exactly when no tool provides its check, otherwise exactly when some path from an entry reaches it without passing the providing tool. Answers are compared as multisets of code, node and edge.",
    authority:
      "docs/architecture-blueprint.md §3-1 (judging ships on or after a cycle is held; diagnostics are a multiset); docs/technical-decisions.md W0b-5; ledger 2026-12-19-w0b (W0b-N4, second audit B4, third audit R3)",
    limits:
      "seq chains of 2 to 6 tools and a ship s that requires the first tool's check or a missing one, an unrelated entry ship u, any entry among the chain and s, and up to 4 extra forward edges; no loops, so every cycle is illegal.",
  },
  histories: {
    arbitrary: cycleHistoryArb,
    runs: 80,
    fixedSeeds: [20261220],
    states: ["acyclic", "cyclic", "unreachable-cycle", "ship-after-cycle"],
    constructed: [
      {
        name: "acyclic",
        enters: ["acyclic"],
        build: (h: CycleHistory): CycleHistory => ({ ...h, extra: [] }),
      },
      {
        // Third audit R3: the cycle a -> a is unreachable, the entry is s, a feeds s.
        name: "unreachable-cycle-before-the-ship",
        enters: ["cyclic", "unreachable-cycle", "ship-after-cycle"],
        build: (h: CycleHistory): CycleHistory => ({
          ...h,
          extra: [[0, 0]],
          entryAt: h.chain.length,
        }),
      },
    ],
    bases: 2,
    fixed: [
      {
        name: "two-disjoint-cycles",
        history: {
          chain: ["n0", "n1", "n2", "n3"],
          extra: [
            [3, 2],
            [1, 0],
          ],
          entryAt: 0,
          needs: "present",
        },
      },
      {
        name: "proto-ids-on-cycle",
        history: {
          chain: ["n1", "__proto__", "constructor"],
          extra: [
            [2, 1],
            [1, 0],
          ],
          entryAt: 0,
          needs: "present",
        },
      },
      {
        // Second audit B4: the ship's required check read as empty for an unsorted node.
        name: "required-check-on-a-cycle",
        history: {
          chain: ["n0", "n1"],
          extra: [
            [0, 2],
            [2, 0],
          ],
          entryAt: 0,
          needs: "present",
        },
      },
    ],
  },
  calibrations: [
    {
      name: "required-check-judged-behind-an-unreachable-cycle",
      law: "reference answer",
      history: { constructed: "unreachable-cycle-before-the-ship" },
      corrupt: (trace, h) =>
        editTrace(trace, "cycle", (v) =>
          Object.fromEntries(
            Object.entries(v).map(([order, list]) => [
              order,
              [
                ...(list as Array<string>),
                diagKey("UNKNOWN_REQUIRED_CHECK", "s", null, null, requiredBy(h, "s")),
              ].toSorted(),
            ]),
          ),
        ),
    },
  ],
  model: (h: CycleHistory) =>
    Object.fromEntries(EDGE_ORDERS.map((order) => [order, referenceCycleAnswer(h)])),
  driver: async (h: CycleHistory, observe) => {
    for (const state of cycleStates(h)) observe("reach", state);
    const dsl = await import("../../src/ir/dsl.ts");
    const { doctor } = await import("../../src/ir/doctor.ts");
    const tool = (id: string) =>
      dsl.step({
        kind: "tool",
        id,
        checkId: `chk-${id}`,
        command: ["check", "s"],
        label: id,
        station: "lab_fast",
        exitCodePortMap: { "0": "pass", "1": "fail" },
        covers: ["lint"],
        timeoutMs: 1000,
      });
    const shipDef = (id: string): StepDef => ({
      kind: "ship",
      id,
      label: id,
      station: "shipping_dock",
      action: "create_pr",
      capabilities: ["github_ship"],
      requiredChecks: [requiredBy(h, id)],
      portJsonSchemas: { shipped: SCHEMA, conflict: SCHEMA, blocked: SCHEMA },
    });
    const [first, ...rest] = [...h.chain.map(tool), dsl.step(shipDef("s"))];
    const ir = await Effect.runPromise(
      dsl.compileGraph(dsl.seq(first!, rest[0]!, ...rest.slice(1))),
    );
    const edges = [
      ...ir.edges,
      ...extraPairs(h).map(([from, to], i) => ({
        id: `x${i}`,
        fromNodeId: from,
        fromPort: from === "s" ? "shipped" : "pass",
        toNodeId: to,
        isBackEdge: false,
      })),
    ];
    const g = {
      ...ir,
      entryNodeIds: cycleEntries(h),
      nodes: { ...ir.nodes, u: shipDef("u") },
    } as typeof ir;
    const orders: Record<(typeof EDGE_ORDERS)[number], typeof edges> = {
      "as-compiled": edges,
      reversed: [...edges].reverse(),
      rotated: [...edges.slice(1), ...edges.slice(0, 1)],
    };
    observe(
      "cycle",
      Object.fromEntries(
        EDGE_ORDERS.map((order) => [
          order,
          diagKeys(
            doctor(
              { ...g, edges: orders[order] },
              {},
              {
                visibility: "private",
              },
            ) as unknown as Array<Loose>,
          ),
        ]),
      ),
    );
  },
  check: (_h, trace, expected) =>
    differs("cycle", "reference answer", valueAt(trace, "cycle"), expected) ?? pass,
  owns: ["src/ir/doctor.ts#doctor"],
});

// ---------------------------------------------------------------------------
// The order in which a manuscript declares ports does not change the GraphIR

/** The same manuscript with every step's ports and exit-code entries declared in reverse. */
const reversePorts = (a: Annotated): Annotated => {
  switch (a.t) {
    case "ai":
    case "gate":
      return { ...a, ports: a.ports.toReversed() };
    case "tool":
      return { ...a, exits: a.exits.toReversed() };
    case "seq":
      return { t: "seq", items: a.items.map((item) => ({ ...item, a: reversePorts(item.a) })) };
    case "on":
      return {
        t: "on",
        inner: { ...a.inner, exits: a.inner.exits.toReversed() },
        branch: reversePorts(a.branch),
      };
    case "par":
      return { ...a, branches: a.branches.map((b) => ({ ...b, a: reversePorts(b.a) })) };
    case "map":
      return { ...a, body: reversePorts(a.body) };
    case "loop":
      return {
        ...a,
        body: reversePorts(a.body),
        tail: { ...a.tail, exits: a.tail.exits.toReversed() },
        exhausted: a.exhausted === null ? null : reversePorts(a.exhausted),
      };
  }
};

oracleProperty({
  id: "port-declaration-order-free",
  law: {
    statement:
      "Declaring a manuscript's ports (portJsonSchemas keys and exitCodePortMap entries) in another order yields the same compile outcome and, when it compiles, the same graphDigest, even when later steps follow the reordered ones. The order of on and par branches is not covered: par branch order is carried by ParIR.branches, an array, so it rightly reaches the digest.",
    authority:
      "docs/technical-decisions.md W0b-5 (port tables carry no order; order that matters travels in arrays); ledger 2026-12-19-w0b (B-N2)",
    limits:
      "Manuscripts of depth 3 as in compiled-graph-structure; the reordering reverses every port list and exit-code list at once.",
  },
  histories: {
    arbitrary: manuscriptArb,
    runs: 120,
    fixedSeeds: [20261220],
    fixed: [
      {
        name: "ports-before-a-later-step",
        history: {
          shape: {
            t: "seq",
            items: [
              { s: { t: "ai", ports: ["green", "blue"] }, shadow: false },
              { s: { t: "ai", ports: ["done"] }, shadow: false },
            ],
          },
          nodeIds: startingWith(["n0", "n1"], NODE_POOL),
          containerIds: CONTAINER_POOL,
        },
      },
    ],
  },
  model: () => ({ sameOutcome: true }),
  driver: async (m: Manuscript, observe) => {
    const dsl = await import("../../src/ir/dsl.ts");
    const compile = async (a: Annotated) => {
      const result = await Effect.runPromise(Effect.result(dsl.compileGraph(buildFlow(dsl, a))));
      return Result.isFailure(result)
        ? { error: result.failure.code }
        : { digest: result.success.graphDigest, edges: result.success.edges.length };
    };
    const a = annotate(m);
    const declared = await compile(a);
    const reversed = await compile(reversePorts(a));
    const sameOutcome = JSON.stringify(declared) === JSON.stringify(reversed);
    observe("outcome", sameOutcome ? { sameOutcome } : { sameOutcome, declared, reversed });
  },
  check: (_m, trace, expected) =>
    differs("outcome", "compile outcome and graphDigest", valueAt(trace, "outcome"), expected) ??
    pass,
  owns: ["src/ir/dsl.ts#compileGraph"],
});

// ---------------------------------------------------------------------------
// doctor does not read the key order of the GraphIR's objects

/** A copy of `value` with the keys of every object, at every depth, in reverse order. */
const reverseKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .toReversed()
        .map(([k, v]) => [k, reverseKeys(v)]),
    );
  }
  return value;
};

oracleProperty({
  id: "doctor-key-order-free",
  law: {
    statement:
      "doctor gives the same diagnostics for a compiled GraphIR and for its JSON copy with the keys of every object (nodes, loops, pars, maps, port tables, Schema properties) in reverse order.",
    authority:
      "docs/technical-decisions.md W0b-4 and W0b-5 (GraphIR dictionaries are read by own key, port tables carry no order); ledger 2026-12-19-w0b (B-N2)",
    limits: "Manuscripts of depth 3 as in compiled-graph-structure that compile.",
  },
  histories: {
    arbitrary: manuscriptArb,
    runs: 120,
    fixedSeeds: [20261220],
  },
  model: (m: Manuscript) =>
    referenceCompileError(annotate(m)) === undefined ? { same: true } : { compiled: false },
  driver: async (m: Manuscript, observe) => {
    const dsl = await import("../../src/ir/dsl.ts");
    const { doctor } = await import("../../src/ir/doctor.ts");
    const result = await Effect.runPromise(
      Effect.result(dsl.compileGraph(buildFlow(dsl, annotate(m)))),
    );
    if (Result.isFailure(result)) {
      observe("doctor", { compiled: false });
      return;
    }
    const run = (g: unknown) =>
      diagKeys(doctor(g as never, {}, { visibility: "private" }) as unknown as Array<Loose>);
    const asCompiled = run(result.success);
    const reordered = run(jsonCopy(reverseKeys(result.success)));
    const same = JSON.stringify(asCompiled) === JSON.stringify(reordered);
    observe("doctor", same ? { same } : { same, asCompiled, reordered });
  },
  check: (_m, trace, expected) =>
    differs("doctor", "doctor diagnostics", valueAt(trace, "doctor"), expected) ?? pass,
  owns: ["src/ir/doctor.ts#doctor"],
});

// ---------------------------------------------------------------------------
// One definition per checkId: copies are fine, conflicting definitions are rejected

const CHECK_SOURCES = ["tk", "tz", "ab", "tc"] as const;
const CHECK_PLACEMENTS = ["loop", "on-branch", "shadow", "unreachable"] as const;
const CHECK_VARIANTS = [
  "same",
  "covers-as-set",
  "exit-map-reordered",
  "digest",
  "exit-map",
  "covers",
] as const;
const CONFLICTING_VARIANTS: ReadonlySet<string> = new Set(["digest", "exit-map", "covers"]);

type CheckSource = (typeof CHECK_SOURCES)[number];
type CheckVariant = (typeof CHECK_VARIANTS)[number];

interface CheckHistory {
  readonly source: CheckSource;
  readonly placement: (typeof CHECK_PLACEMENTS)[number];
  readonly variant: CheckVariant;
  readonly dupId: string;
  /** Declare the on branches of `aa` in reverse order. */
  readonly flipBranches: boolean;
  /** Also add an unreachable conflicting copy `a0` of another tool (a second conflict group). */
  readonly second: boolean;
}

/** Every map holds two non-integer codes, so reversing its entries really reorders its keys. */
const CHECK_TOOL_EXITS: Readonly<Record<CheckSource, ReadonlyArray<ExitEntry>>> = {
  tk: [
    ["0", "pass"],
    ["-1", "inconclusive"],
    ["t", "inconclusive"],
    ["1", "fail"],
  ],
  tz: [
    ["0", "pass"],
    ["-1", "inconclusive"],
    ["t", "inconclusive"],
    ["1", "fail"],
  ],
  ab: [
    ["0", "pass"],
    ["-1", "inconclusive"],
    ["t", "inconclusive"],
  ],
  tc: [
    ["0", "pass"],
    ["-1", "inconclusive"],
    ["t", "inconclusive"],
    ["1", "fail"],
  ],
};

/** A cast that binds the graph's only role, so the uncopied graph draws no diagnostic. */
const CHECK_CAST = {
  "@dev": {
    vendor: "anthropic",
    cli: "claude",
    accountId: "sub-a",
    model: "claude-opus",
    authProfile: "subscription",
    zdrVerified: true,
  },
};

const checkTool = (id: string, source: CheckSource): Extract<StepDef, { kind: "tool" }> => ({
  kind: "tool",
  id,
  checkId: `chk-${source}`,
  command: ["check", source],
  label: id,
  station: "lab_fast",
  exitCodePortMap: Object.fromEntries(CHECK_TOOL_EXITS[source]),
  covers: ["lint", "unit"],
  timeoutMs: 1000,
});

/** The copy of `source` named `id`, changed as `variant` says. */
const checkCopy = (
  id: string,
  source: CheckSource,
  variant: CheckVariant,
): Extract<StepDef, { kind: "tool" }> => {
  const base = checkTool(id, source);
  switch (variant) {
    case "same":
      return base;
    case "covers-as-set":
      return { ...base, covers: ["unit", "lint", "unit"] };
    case "exit-map-reordered":
      return {
        ...base,
        exitCodePortMap: Object.fromEntries(Object.entries(base.exitCodePortMap).toReversed()),
      };
    case "digest":
      // W0b-N5: the digest comes from the check's content, so another command changes it.
      return { ...base, command: ["check", `${source}-other`] };
    case "exit-map":
      return {
        ...base,
        exitCodePortMap: {
          ...base.exitCodePortMap,
          "1": base.exitCodePortMap["1"] === "fail" ? "pass" : "fail",
        },
      };
    case "covers":
      return { ...base, covers: [...base.covers, "e2e"] };
  }
};

/** The tool the second conflict group copies. */
const secondSource = (h: CheckHistory): CheckSource => (h.source === "tz" ? "tk" : "tz");

const AI_DEF = (id: string, ports: ReadonlyArray<string>): StepDef => ({
  kind: "ai",
  id,
  executorId: "e",
  executorDigest: "d",
  label: id,
  station: "forge",
  role: "@dev",
  workspace: "readonly",
  inputJsonSchema: SCHEMA,
  portJsonSchemas: Object.fromEntries(ports.map((p) => [p, SCHEMA])),
  timeoutMs: 1000,
});

/**
 * loop L { map M { tk }, tz, [copy] }, on(aa, { amend: ab, green: [copy] }), [shadow(copy)],
 * tc, ship s (requires chk-tc). The copy goes where `placement` says; "unreachable" adds it
 * to the compiled nodes instead.
 */
const checkFlow = (dsl: typeof import("../../src/ir/dsl.ts"), h: CheckHistory): Flow => {
  const copy = dsl.step(checkCopy(h.dupId, h.source, h.variant));
  const tool = (source: CheckSource) => dsl.step(checkTool(source, source));
  const loopBody = [
    dsl.map({ sourceId: "s" }, tool("tk"), { id: "M", keySelectorId: "k", maxItems: 2 }),
    tool("tz"),
    ...(h.placement === "loop" ? [copy] : []),
  ] as const;
  const branches: ReadonlyArray<readonly [string, Flow]> = [
    ["amend", tool("ab")],
    ...(h.placement === "on-branch" ? [["green", copy] as const] : []),
  ];
  return dsl.seq(
    dsl.loop(
      { id: "L", maxAuto: 1, maxHuman: 1, maxTotal: 2, stallFingerprints: 1 },
      dsl.seq(loopBody[0], loopBody[1], ...loopBody.slice(2)),
      { repeatOn: ["fail"] },
    ),
    dsl.on(
      dsl.step(AI_DEF("aa", ["done", "amend", "green"])),
      Object.fromEntries(h.flipBranches ? branches.toReversed() : branches),
    ),
    ...(h.placement === "shadow" ? [dsl.shadow(copy)] : []),
    tool("tc"),
    dsl.step({
      kind: "ship",
      id: "s",
      label: "s",
      station: "shipping_dock",
      action: "create_pr",
      capabilities: ["github_ship"],
      requiredChecks: ["chk-tc"],
      portJsonSchemas: { shipped: SCHEMA, conflict: SCHEMA, blocked: SCHEMA },
    }),
  );
};

const checkHistoryArb: fc.Arbitrary<CheckHistory> = fc.record({
  source: fc.constantFrom(...CHECK_SOURCES),
  placement: fc.constantFrom(...CHECK_PLACEMENTS),
  variant: fc.constantFrom(...CHECK_VARIANTS),
  dupId: fc.constantFrom("dup", "__proto__", "constructor"),
  flipBranches: fc.boolean(),
  second: fc.boolean(),
});

/** The conflict groups doctor must report: by checkId, then node id (code-unit order). */
const expectedGroups = (
  h: CheckHistory,
): ReadonlyArray<{ readonly checkId: string; readonly nodeIds: ReadonlyArray<string> }> =>
  [
    ...(CONFLICTING_VARIANTS.has(h.variant)
      ? [{ checkId: `chk-${h.source}`, nodeIds: [h.source, h.dupId].toSorted() }]
      : []),
    ...(h.second
      ? [{ checkId: `chk-${secondSource(h)}`, nodeIds: [secondSource(h), "a0"].toSorted() }]
      : []),
  ].toSorted((x, y) => (x.checkId < y.checkId ? -1 : 1));

/** The node ids the conflicts name, in doctor's order. */
const expectedConflict = (h: CheckHistory): ReadonlyArray<string> =>
  expectedGroups(h).flatMap((g) => g.nodeIds);

/** doctor's whole answer: the conflicts, and the copies nothing reaches. */
const expectedCheckDiags = (h: CheckHistory): ReadonlyArray<string> =>
  [
    ...expectedGroups(h).flatMap((g) =>
      g.nodeIds.map((id) => diagKey("CONFLICTING_CHECK_SPEC", id, null, null, g.checkId)),
    ),
    ...(h.placement === "unreachable" ? [diagKey("UNREACHABLE_NODE", h.dupId)] : []),
    ...(h.second ? [diagKey("UNREACHABLE_NODE", "a0")] : []),
  ].toSorted();

const compileCheckGraph = async (h: CheckHistory): Promise<Loose> => {
  const dsl = await import("../../src/ir/dsl.ts");
  const ir = (await Effect.runPromise(dsl.compileGraph(checkFlow(dsl, h)))) as unknown as Loose;
  // A node added by hand gets the digest compileGraph would give it (W0b-N5).
  const compiled = async (node: Extract<StepDef, { kind: "tool" }>) => ({
    ...node,
    checkSpecDigest: await Effect.runPromise(dsl.checkSpecDigestOf(node as never)),
  });
  const extra: Record<string, unknown> = {
    ...(h.placement === "unreachable"
      ? { [h.dupId]: await compiled(checkCopy(h.dupId, h.source, h.variant)) }
      : {}),
    ...(h.second ? { a0: await compiled(checkCopy("a0", secondSource(h), "digest")) } : {}),
  };
  return { ...ir, nodes: { ...(ir.nodes as Loose), ...extra } };
};

const CHECK_HISTORY_SPACE = {
  arbitrary: checkHistoryArb,
  runs: 60,
  fixedSeeds: [20261220],
  states: [...CHECK_VARIANTS],
  constructed: [
    ...CHECK_VARIANTS.flatMap((variant) =>
      CHECK_PLACEMENTS.map((placement) => ({
        name: `${variant}-in-${placement}`,
        enters: [variant],
        build: (h: CheckHistory): CheckHistory => ({ ...h, variant, placement }),
      })),
    ),
    {
      // The copy is of tk, so chk-tc is a checkId other than the copied one (third audit R5).
      name: "same-copy-of-tk",
      enters: ["same"],
      build: (h: CheckHistory): CheckHistory => ({
        ...h,
        source: "tk",
        variant: "same",
        placement: "loop",
        second: false,
      }),
    },
  ],
  bases: 1,
};

const runCheckDoctor = async (g: Loose): Promise<ReadonlyArray<Loose>> => {
  const { doctor } = await import("../../src/ir/doctor.ts");
  return doctor(g as never, CHECK_CAST as never, {
    visibility: "private",
  }) as unknown as ReadonlyArray<Loose>;
};

oracleProperty({
  id: "doctor-one-spec-per-check-id",
  law: {
    statement:
      "Copying a tool node of a graph doctor accepts under a new id with the same checkId and the same definition (checkSpecDigest, exitCodePortMap as a map, covers as a set) draws no diagnostic, wherever the copy sits (inside a loop, on an on branch, in a shadow; unreachable draws UNREACHABLE_NODE only). Changing exactly one of checkSpecDigest, exitCodePortMap or covers draws CONFLICTING_CHECK_SPEC on exactly the two nodes and nothing else. Conflicts come grouped by checkId, then by node id (code-unit order), each message non-empty and naming its checkId, and the answer is the same whatever the order of the nodes keys and of the on branches.",
    authority:
      "docs/technical-decisions.md W0b-6; ledger 2026-12-19-w0b (W0b-N1: shipping must not flip with the order of on branches; proof_cache keys lack exitCodePortMap and covers; second audit N4, N5)",
    limits:
      "A fixed graph with four tools (in a map in a loop, in a loop, on an on branch, on the main flow before ship), a cast that binds its role, one copy per history and optionally a second, unreachable conflict group.",
  },
  histories: CHECK_HISTORY_SPACE,
  calibrations: [
    {
      name: "extra-diagnostic-on-a-faithful-copy",
      law: "doctor answer",
      history: { constructed: "same-in-loop" },
      corrupt: (trace) =>
        editTrace(trace, "doctor", (v) => ({
          ...v,
          diags: [...(v.diags as Array<string>), diagKey("UNBOUND_ROLE", "aa")].toSorted(),
        })),
    },
  ],
  model: (h: CheckHistory) => ({
    diags: expectedCheckDiags(h),
    conflict: expectedConflict(h),
    messagesNameCheck: true,
    keysReordered: h.variant === "exit-map-reordered" ? true : null,
    nodeOrderSame: true,
    branchOrderSame: true,
  }),
  driver: async (h: CheckHistory, observe) => {
    observe("reach", h.variant);
    const ir = await compileCheckGraph(h);
    const list = await runCheckDoctor(ir);
    const flipped = await runCheckDoctor(
      await compileCheckGraph({ ...h, flipBranches: !h.flipBranches }),
    );
    const nodesReversed = await runCheckDoctor(
      jsonCopy({
        ...ir,
        nodes: Object.fromEntries(Object.entries(ir.nodes as Loose).toReversed()),
      }),
    );
    const nodes = ir.nodes as Record<string, Loose>;
    const conflicts = (l: ReadonlyArray<Loose>) =>
      l.filter((d) => d.code === "CONFLICTING_CHECK_SPEC").map((d) => d.nodeId ?? null);
    const answer = (l: ReadonlyArray<Loose>) => JSON.stringify([conflicts(l), diagKeys(l)]);
    const sourceKeys = Object.keys(checkTool(h.source, h.source).exitCodePortMap);
    const copyKeys = Object.keys(checkCopy(h.dupId, h.source, h.variant).exitCodePortMap);
    observe("doctor", {
      diags: diagKeys(list),
      conflict: conflicts(list),
      messagesNameCheck: list
        .filter((d) => d.code === "CONFLICTING_CHECK_SPEC")
        .every(
          (d) =>
            String(d.message).length > 0 &&
            String(d.message).includes(String(nodes[String(d.nodeId)]!.checkId)),
        ),
      keysReordered:
        h.variant === "exit-map-reordered"
          ? JSON.stringify(sourceKeys) !== JSON.stringify(copyKeys)
          : null,
      nodeOrderSame: answer(list) === answer(nodesReversed),
      branchOrderSame: answer(list) === answer(flipped),
    });
  },
  check: (_h, trace, expected) =>
    differs("doctor", "doctor answer", valueAt(trace, "doctor"), expected) ?? pass,
  owns: ["src/ir/doctor.ts#doctor"],
});

/** Stands for the digest compileGraph computes from the source's content (W0b-N5). */
const COMPUTED = "<the digest of the check's content>";

/** The table entry every copy of `source` shares. */
const specFor = (source: CheckSource) => ({
  checkSpecDigest: COMPUTED,
  exitCodePortMap: Object.fromEntries(CHECK_TOOL_EXITS[source]),
  covers: ["lint", "unit"],
});

oracleProperty({
  id: "check-spec-table-agrees-with-doctor",
  law: {
    statement:
      "doctor reports CONFLICTING_CHECK_SPEC exactly when checkSpecTable cannot build the checkId table, and both name the same nodes in the same order; when the table builds, it maps every checkId of the graph to the definition all its tools share.",
    authority:
      "docs/technical-decisions.md W0b-6 (one shared table for doctor, simulate and the engine); ledger 2026-12-19-w0b (W0b-N1, second audit N5)",
    limits: "The histories of doctor-one-spec-per-check-id.",
  },
  histories: CHECK_HISTORY_SPACE,
  calibrations: [
    {
      name: "table-entry-wrong-for-another-check",
      law: "doctor and checkSpecTable",
      history: { constructed: "same-copy-of-tk" },
      corrupt: (trace) =>
        editTrace(trace, "agreement", (v) => ({
          ...v,
          table: { ...(v.table as Loose), "chk-tc": { ...specFor("tc"), covers: ["lint"] } },
        })),
    },
  ],
  model: (h: CheckHistory) => ({
    doctor: expectedConflict(h),
    conflicts: expectedConflict(h),
    table:
      expectedGroups(h).length > 0
        ? null
        : Object.fromEntries(CHECK_SOURCES.map((source) => [`chk-${source}`, specFor(source)])),
  }),
  driver: async (h: CheckHistory, observe) => {
    const { checkSpecTable } = await import("../../src/ir/check-specs.ts");
    const { checkSpecDigestOf } = await import("../../src/ir/dsl.ts");
    observe("reach", h.variant);
    const ir = await compileCheckGraph(h);
    const table = checkSpecTable(ir.nodes as never);
    observe("agreement", {
      doctor: (await runCheckDoctor(ir))
        .filter((d) => d.code === "CONFLICTING_CHECK_SPEC")
        .map((d) => d.nodeId ?? null),
      conflicts: table.ok ? [] : table.conflicts.flatMap((c) => c.nodeIds),
      table: table.ok
        ? Object.fromEntries(
            await Promise.all(
              [...table.table].map(async ([checkId, spec]) => {
                const source = checkId.slice("chk-".length) as CheckSource;
                const own = await Effect.runPromise(
                  checkSpecDigestOf(checkTool("x", source) as never),
                );
                return [
                  checkId,
                  {
                    ...spec,
                    checkSpecDigest: spec.checkSpecDigest === own ? COMPUTED : spec.checkSpecDigest,
                  },
                ];
              }),
            ),
          )
        : null,
    });
  },
  check: (_h, trace, expected) =>
    differs("agreement", "doctor and checkSpecTable", valueAt(trace, "agreement"), expected) ??
    pass,
  owns: ["src/ir/check-specs.ts#checkSpecTable"],
});

// ---------------------------------------------------------------------------
// doctor tells exits apart whatever characters their node ids and ports hold

interface ExitNameHistory {
  /** The node inside the loop and its repeated port. */
  readonly looped: string;
  readonly loopPort: string;
  /** The node after the loop and its forward port. */
  readonly after: string;
  readonly afterPort: string;
  /** Also wire the looped exit forward (not onExhausted): the same exit mixes both kinds. */
  readonly mix: boolean;
}

const EXIT_NAMES = ["a", "b", "c", "a\u0000b", "b\u0000c"] as const;

oracleProperty({
  id: "doctor-exit-keys-distinct",
  law: {
    statement:
      "doctor reports MALFORMED_GRAPH_IR for an exit exactly when that (node id, port) pair carries both a back edge and a forward edge that is not onExhausted: a compiled loop followed by a step draws none, whatever characters (NUL included) the ids and ports hold, and adding one plain forward edge from the looped exit draws it on that edge.",
    authority:
      "docs/architecture-blueprint.md §3-1 (ids are arbitrary strings; back edges only); ledger 2026-12-19-w0b (second audit N1, third audit R6)",
    limits: "Ids and ports from a five-name pool, two of which hold NUL; at most one mixing edge.",
  },
  histories: {
    arbitrary: fc
      .record({
        looped: fc.constantFrom(...EXIT_NAMES),
        loopPort: fc.constantFrom(...EXIT_NAMES),
        after: fc.constantFrom(...EXIT_NAMES),
        afterPort: fc.constantFrom(...EXIT_NAMES),
        mix: fc.boolean(),
      })
      .filter((h) => h.looped !== h.after),
    runs: 60,
    fixedSeeds: [20261220],
    states: ["mixed", "distinct"],
    constructed: [
      {
        name: "mixed-exit",
        enters: ["mixed"],
        build: (h: ExitNameHistory): ExitNameHistory => ({ ...h, mix: true }),
      },
      {
        name: "distinct-exits",
        enters: ["distinct"],
        build: (h: ExitNameHistory): ExitNameHistory => ({ ...h, mix: false }),
      },
    ],
    bases: 2,
    fixed: [
      {
        name: "nul-joined-keys-collide",
        history: {
          looped: "a",
          loopPort: "b\u0000c",
          after: "a\u0000b",
          afterPort: "c",
          mix: false,
        },
      },
      {
        name: "nul-joined-keys-mixed",
        history: {
          looped: "a",
          loopPort: "b\u0000c",
          after: "a\u0000b",
          afterPort: "c",
          mix: true,
        },
      },
    ],
  },
  calibrations: [
    {
      name: "mixing-check-skipped",
      law: "MALFORMED_GRAPH_IR exactly on a mixed exit",
      history: { constructed: "mixed-exit" },
      corrupt: (trace) => editTrace(trace, "doctor", () => ({ malformed: [] })),
    },
  ],
  model: (h: ExitNameHistory) => ({
    malformed: h.mix ? [JSON.stringify(["MALFORMED_GRAPH_IR", h.looped, "x_mix"])] : [],
  }),
  driver: async (h: ExitNameHistory, observe) => {
    const dsl = await import("../../src/ir/dsl.ts");
    const { doctor } = await import("../../src/ir/doctor.ts");
    observe("reach", h.mix ? "mixed" : "distinct");
    const ai = (id: string, ports: ReadonlyArray<string>) => dsl.step(AI_DEF(id, ports));
    const ir = await Effect.runPromise(
      dsl.compileGraph(
        dsl.seq(
          dsl.loop(
            { id: "L", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
            ai(h.looped, ["done", h.loopPort]),
            { repeatOn: [h.loopPort] },
          ),
          ai(h.after, [h.afterPort]),
          ai("z", ["done"]),
        ),
      ),
    );
    const mixing = {
      id: "x_mix",
      fromNodeId: h.looped,
      fromPort: h.loopPort,
      toNodeId: "z",
      isBackEdge: false,
    };
    const g = h.mix ? { ...ir, edges: [...ir.edges, mixing] } : ir;
    observe("doctor", {
      malformed: (doctor(g, {}, { visibility: "private" }) as unknown as Array<Loose>)
        .filter((d) => d.code === "MALFORMED_GRAPH_IR")
        .map((d) => JSON.stringify([d.code, d.nodeId ?? null, d.edgeId ?? null]))
        .toSorted(),
    });
  },
  check: (_h, trace, expected) =>
    differs(
      "doctor",
      "MALFORMED_GRAPH_IR exactly on a mixed exit",
      valueAt(trace, "doctor"),
      expected,
    ) ?? pass,
  owns: ["src/ir/doctor.ts#doctor"],
});
