import { Data, Effect } from "effect";
import { Digest } from "effect/crypto";
import { isAdvancingPort, portsOfNode } from "./ports.ts";
import type {
  ContainerRef,
  EdgeIR,
  Flow,
  GraphIR,
  LoopConfig,
  LoopIR,
  LoopWiring,
  MapIR,
  MapOptions,
  MapSourceSpec,
  NodeIR,
  ParBranchIR,
  ParIR,
  ParOptions,
  StepDef,
} from "./types.ts";

class CompileError extends Data.TaggedError("CompileError")<{
  readonly code:
    | "DUPLICATE_NODE_ID"
    | "DUPLICATE_LOOP_ID"
    | "DUPLICATE_PAR_ID"
    | "DUPLICATE_MAP_ID"
    | "EMPTY_PAR"
    | "EMPTY_MAIN_FLOW"
    | "INVALID_PORT_WIRING"
    | "INVALID_OPTIONS"
    | "NON_JSON_VALUE"
    | "FORBIDDEN_NODE_FIELD"
    /** Contract audit B7: a tool's checkId, command, exit code map or covers is not JSON of the right shape. */
    | "MALFORMED_CHECK_SPEC"
    /** Round two R2-B1: an id is not well-formed UTF-16 (SQLite's TEXT would change it). */
    | "MALFORMED_ID";
  readonly message: string;
}> {}

export const step = (def: StepDef): Flow => ({ _tag: "step", def });

export const seq = (first: Flow, second: Flow, ...rest: ReadonlyArray<Flow>): Flow => ({
  _tag: "seq",
  steps: [first, second, ...rest],
});

export const on = (flow: Flow, portBranches: Readonly<Record<string, Flow>>): Flow => ({
  _tag: "on",
  flow,
  portBranches,
});

export const par = (branches: Readonly<Record<string, Flow>>, options: ParOptions): Flow => ({
  _tag: "par",
  branches,
  options,
});

export const map = (sourceSpec: MapSourceSpec, itemFlow: Flow, options: MapOptions): Flow => ({
  _tag: "map",
  sourceSpec,
  itemFlow,
  options,
});

export const loop = (config: LoopConfig, body: Flow, wiring: LoopWiring): Flow => ({
  _tag: "loop",
  config,
  body,
  wiring,
});

export const shadow = (flow: Flow): Flow => ({ _tag: "shadow", flow });

interface ExitRef {
  readonly nodeId: string;
  readonly port: string;
}

interface Subgraph {
  readonly entryNodeIds: ReadonlyArray<string>;
  readonly openExits: ReadonlyArray<ExitRef>;
  readonly unwiredExits: ReadonlyArray<ExitRef>;
  readonly nodeIds: ReadonlyArray<string>;
}

const stripUndefined = <T extends Record<string, unknown>>(obj: T): T =>
  Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined)) as T;

const isPosInt = (value: number): boolean => Number.isInteger(value) && value >= 1;
const isNonNegInt = (value: number): boolean => Number.isInteger(value) && value >= 0;

type PureJsonResult =
  | { readonly error: string; readonly value?: never }
  | { readonly error?: undefined; readonly value: unknown };

const toPureJson = (
  value: unknown,
  path: string,
  seen: Set<object>,
  allowTopUndefined: boolean,
): PureJsonResult => {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return { value };
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return { error: `${path}: non-finite number is not valid JSON` };
    }
    return { value: Object.is(value, -0) ? 0 : value };
  }
  if (typeof value !== "object") {
    return { error: `${path}: ${typeof value} is not valid JSON` };
  }
  if (seen.has(value)) {
    return { error: `${path}: circular reference is not valid JSON` };
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) {
        return { error: `${path}: non-plain array is not valid JSON` };
      }
      const out: Array<unknown> = [];
      for (let i = 0; i < value.length; i += 1) {
        if (!Object.hasOwn(value, i) || value[i] === undefined) {
          return {
            error: `${path}[${i}]: undefined or sparse array element is not valid JSON`,
          };
        }
        const child = toPureJson(value[i], `${path}[${i}]`, seen, false);
        if (child.error !== undefined) return child;
        out.push(child.value);
      }
      return { value: out };
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return { error: `${path}: class instance is not valid JSON` };
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      return { error: `${path}: symbol property key is not valid JSON` };
    }
    const out: Array<readonly [string, unknown]> = [];
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) {
        if (allowTopUndefined) continue;
        return { error: `${path}.${k}: nested undefined is not valid JSON` };
      }
      const child = toPureJson(v, `${path}.${k}`, seen, false);
      if (child.error !== undefined) return child;
      out.push([k, child.value]);
    }
    return { value: Object.fromEntries(out) };
  } finally {
    seen.delete(value);
  }
};

/**
 * Serializes a JSON value deterministically with sorted object keys.
 */
export const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .toSorted()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
};

const uniqueStrings = (items: ReadonlyArray<string>): ReadonlyArray<string> => [...new Set(items)];

/**
 * A container that is compiling: the parent of the containers inside it. A
 * par or map gets its automatic id only after its children, so `id` is set
 * late.
 */
type Frame = { kind: "loop" | "map"; id?: string } | { kind: "par"; id?: string; branch: string };

interface Part {
  readonly sub: Subgraph;
  /** The slice of `created` that compiling this part added. */
  readonly from: number;
  readonly to: number;
}

/**
 * Compiles a 7-combinator `Flow` AST into a closure-free pure JSON `GraphIR`
 * with a deterministic SHA-256 `graphDigest` computed via `effect/crypto`.
 */
const isStrings = (value: unknown): value is ReadonlyArray<string> =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** What checkSpecDigestOf reads, in the shape it reads it (contract audit B7). */
const isCheckSpecShaped = (node: Extract<NodeIR, { readonly kind: "tool" }>): boolean =>
  typeof node.checkId === "string" &&
  isStrings(node.command) &&
  node.command.length > 0 &&
  typeof node.exitCodePortMap === "object" &&
  node.exitCodePortMap !== null &&
  !Array.isArray(node.exitCodePortMap) &&
  Object.keys(node.exitCodePortMap).length > 0 &&
  Object.values(node.exitCodePortMap).every((port) => typeof port === "string") &&
  isStrings(node.covers);

/**
 * W0b-N5: the digest of what a check means, from its content: checkId, command, the exit
 * code to port map and covers (both in code-unit order) and gitMetadata. Its label,
 * station, timeout and exclusive resources do not change what a pass proves.
 */
export const checkSpecDigestOf = (
  node: Extract<NodeIR, { readonly kind: "tool" }>,
): Effect.Effect<string> =>
  Effect.gen(function* () {
    const digest = yield* Digest.Digest;
    const spec = {
      checkId: node.checkId,
      command: node.command,
      exitCodePortMap: Object.fromEntries(
        Object.keys(node.exitCodePortMap)
          .toSorted()
          .map((code) => [code, node.exitCodePortMap[code]]),
      ),
      covers: [...new Set(node.covers)].toSorted(),
      gitMetadata: node.gitMetadata ?? "none",
    };
    return yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(canonicalJson(spec)));
  }).pipe(Effect.orDie, Effect.provide(Digest.layerWebCrypto));

export const compileGraph = (flow: Flow): Effect.Effect<GraphIR, CompileError> =>
  Effect.gen(function* () {
    const nodes = new Map<string, NodeIR>();
    const edges: Array<EdgeIR> = [];
    const loops = new Map<string, LoopIR>();
    const pars = new Map<string, ParIR>();
    const maps = new Map<string, MapIR>();
    /** Every container in creation order, with the frame around it. */
    const created: Array<{ readonly kind: Frame["kind"]; readonly id: string; frame?: Frame }> = [];
    let frame: Frame | undefined;

    const within = <A>(inner: Frame, make: () => Effect.Effect<A, CompileError>) =>
      Effect.suspend(() => {
        const outer = frame;
        frame = inner;
        return Effect.ensuring(
          make(),
          Effect.sync(() => {
            frame = outer;
          }),
        );
      });
    const reservedParIds = new Set<string>();
    const reservedMapIds = new Set<string>();
    const reservedLoopIds = new Set<string>();
    let edgeSeq = 0;

    const nextAutoId = (prefix: "par" | "par_shadow" | "map", reserved: Set<string>): string => {
      let n = 1;
      while (reserved.has(`${prefix}_${n}`)) {
        n += 1;
      }
      const id = `${prefix}_${n}`;
      reserved.add(id);
      return id;
    };

    const addEdge = (
      fromNodeId: string,
      fromPort: string,
      toNodeId: string,
      isBackEdge: boolean,
      loopId?: string,
      onExhausted?: boolean,
    ): EdgeIR => {
      edgeSeq += 1;
      const edge: EdgeIR = stripUndefined({
        id: `e${edgeSeq}`,
        fromNodeId,
        fromPort,
        toNodeId,
        isBackEdge,
        loopId,
        onExhausted,
      });
      edges.push(edge);
      return edge;
    };

    const connect = (exits: ReadonlyArray<ExitRef>, targets: ReadonlyArray<string>): void => {
      for (const exit of exits) {
        for (const target of targets) {
          addEdge(exit.nodeId, exit.port, target, false);
        }
      }
    };

    const recordSeqShadowPar = (shadowParts: ReadonlyArray<Part>, mainPart?: Part): void => {
      const id = nextAutoId("par_shadow", reservedParIds);
      const adopt = (part: Part, branch: string): void => {
        for (const entry of created.slice(part.from, part.to)) {
          if (entry.frame === frame) entry.frame = { kind: "par", id, branch };
        }
      };
      const shadows = shadowParts.map((part) => part.sub);
      const mainSub = mainPart?.sub;
      if (mainPart !== undefined) adopt(mainPart, "main");
      const shadowBranches: Array<ParBranchIR> = shadowParts.map((part, idx) => {
        const name = idx === 0 ? "shadow" : `shadow_${idx + 1}`;
        adopt(part, name);
        return {
          name,
          entryNodeIds: part.sub.entryNodeIds,
          exitNodeIds: [],
          nodeIds: part.sub.nodeIds,
          shadow: true,
        };
      });
      const branches: Array<ParBranchIR> =
        mainSub === undefined
          ? shadowBranches
          : [
              {
                name: "main",
                entryNodeIds: mainSub.entryNodeIds,
                exitNodeIds: uniqueStrings(mainSub.openExits.map((e) => e.nodeId)),
                nodeIds: mainSub.nodeIds,
                shadow: false,
              },
              ...shadowBranches,
            ];
      const entryNodeIds = uniqueStrings([
        ...(mainSub === undefined ? [] : mainSub.entryNodeIds),
        ...shadows.flatMap((s) => s.entryNodeIds),
      ]);
      pars.set(id, { id, join: "all", entryNodeIds, branches });
      created.push({ kind: "par", id, frame });
    };

    const compileStep = (def: StepDef): Effect.Effect<Subgraph, CompileError> => {
      if (def === null || def === undefined || Array.isArray(def) || typeof def.id !== "string") {
        return Effect.fail(
          new CompileError({
            code: "NON_JSON_VALUE",
            message: "step definition must be a plain JSON object with a string id",
          }),
        );
      }
      if (nodes.has(def.id)) {
        return Effect.fail(
          new CompileError({
            code: "DUPLICATE_NODE_ID",
            message: `duplicate node id: ${def.id}`,
          }),
        );
      }
      const raw = def as unknown as Record<string, unknown>;
      if (raw.secrets !== undefined) {
        return Effect.fail(
          new CompileError({
            code: "FORBIDDEN_NODE_FIELD",
            message: `node ${def.id} must not declare secrets`,
          }),
        );
      }
      if (def.kind !== "ship" && raw.capabilities !== undefined) {
        return Effect.fail(
          new CompileError({
            code: "FORBIDDEN_NODE_FIELD",
            message: `non-ship node ${def.id} must not declare capabilities`,
          }),
        );
      }
      const pure = toPureJson(raw, `step(${def.id})`, new Set(), true);
      if (pure.error !== undefined) {
        return Effect.fail(new CompileError({ code: "NON_JSON_VALUE", message: pure.error }));
      }
      const clean = pure.value as NodeIR;
      if (!def.id.isWellFormed()) {
        return Effect.fail(
          new CompileError({
            code: "MALFORMED_ID",
            message: `node id ${JSON.stringify(def.id)} has a lone surrogate`,
          }),
        );
      }
      if (clean.kind === "tool" && !isCheckSpecShaped(clean)) {
        return Effect.fail(
          new CompileError({
            code: "MALFORMED_CHECK_SPEC",
            message: `tool ${def.id} needs a string checkId, a non-empty string command, string ports and string covers`,
          }),
        );
      }
      nodes.set(def.id, clean);
      const openExits: Array<ExitRef> = [];
      const unwiredExits: Array<ExitRef> = [];
      for (const port of portsOfNode(clean)) {
        const ref = { nodeId: def.id, port };
        if (!isAdvancingPort(port)) unwiredExits.push(ref);
        else openExits.push(ref);
      }
      return Effect.succeed({
        entryNodeIds: [def.id],
        openExits,
        unwiredExits,
        nodeIds: [def.id],
      });
    };

    const compileSeq = (
      steps: readonly [Flow, Flow, ...ReadonlyArray<Flow>],
    ): Effect.Effect<Subgraph, CompileError> =>
      Effect.gen(function* () {
        const firstEntryIds: Array<string> = [];
        const allNodeIds: Array<string> = [];
        const allUnwired: Array<ExitRef> = [];
        const pendingShadows: Array<Part> = [];
        let pendingOpen: ReadonlyArray<ExitRef> = [];
        let hasMain = false;

        for (const item of steps) {
          const from = created.length;
          if (item._tag === "shadow") {
            const sub = yield* compileFlow(item.flow);
            allNodeIds.push(...sub.nodeIds);
            connect(pendingOpen, sub.entryNodeIds);
            pendingShadows.push({ sub, from, to: created.length });
            continue;
          }
          const sub = yield* compileFlow(item);
          allNodeIds.push(...sub.nodeIds);
          allUnwired.push(...sub.unwiredExits);
          if (!hasMain) {
            firstEntryIds.push(
              ...sub.entryNodeIds,
              ...pendingShadows.flatMap((s) => s.sub.entryNodeIds),
            );
            hasMain = true;
          } else {
            connect(pendingOpen, sub.entryNodeIds);
          }
          if (pendingShadows.length > 0) {
            recordSeqShadowPar(pendingShadows, { sub, from, to: created.length });
            pendingShadows.length = 0;
          }
          pendingOpen = sub.openExits;
        }

        if (hasMain && pendingShadows.length > 0) {
          recordSeqShadowPar(pendingShadows);
        }

        return hasMain
          ? {
              entryNodeIds: uniqueStrings(firstEntryIds),
              openExits: pendingOpen,
              unwiredExits: allUnwired,
              nodeIds: allNodeIds,
            }
          : undefined;
      }).pipe(
        Effect.flatMap((subgraph) =>
          subgraph !== undefined
            ? Effect.succeed(subgraph)
            : Effect.fail(
                new CompileError({
                  code: "EMPTY_MAIN_FLOW",
                  message: "seq must contain at least one non-shadow flow",
                }),
              ),
        ),
      );

    const compileOn = (
      innerFlow: Flow,
      portBranches: Readonly<Record<string, Flow>>,
    ): Effect.Effect<Subgraph, CompileError> => {
      const branchEntries = Object.entries(portBranches);
      if (branchEntries.length === 0) {
        return Effect.fail(
          new CompileError({
            code: "INVALID_PORT_WIRING",
            message: "on() requires at least one port branch",
          }),
        );
      }
      return Effect.flatMap(compileFlow(innerFlow), (inner) => {
        const candidates = [...inner.openExits, ...inner.unwiredExits];
        const wiredPorts = new Set(Object.keys(portBranches));
        const planned: Array<{
          readonly matching: ReadonlyArray<ExitRef>;
          readonly branchFlow: Flow;
        }> = [];
        for (const [port, branchFlow] of branchEntries) {
          const matching = candidates.filter((e) => e.port === port);
          if (matching.length === 0) {
            return Effect.fail(
              new CompileError({
                code: "INVALID_PORT_WIRING",
                message: `on() port '${port}' has no unwired exit on inner flow`,
              }),
            );
          }
          planned.push({ matching, branchFlow });
        }
        return Effect.gen(function* () {
          const openExits: Array<ExitRef> = inner.openExits.filter((e) => !wiredPorts.has(e.port));
          const unwiredExits: Array<ExitRef> = inner.unwiredExits.filter(
            (e) => !wiredPorts.has(e.port),
          );
          const nodeIds: Array<string> = [...inner.nodeIds];
          for (const entry of planned) {
            const branch = yield* compileFlow(entry.branchFlow);
            nodeIds.push(...branch.nodeIds);
            openExits.push(...branch.openExits);
            unwiredExits.push(...branch.unwiredExits);
            connect(entry.matching, branch.entryNodeIds);
          }
          return {
            entryNodeIds: inner.entryNodeIds,
            openExits,
            unwiredExits,
            nodeIds,
          };
        });
      });
    };

    const compilePar = (
      branches: Readonly<Record<string, Flow>>,
      options: ParOptions,
    ): Effect.Effect<Subgraph, CompileError> => {
      const branchEntries = Object.entries(branches);
      if (branchEntries.every(([, branchFlow]) => branchFlow._tag === "shadow")) {
        return Effect.fail(
          new CompileError({
            code: "EMPTY_PAR",
            message: `par ${options.id ?? ""} must contain at least one non-shadow branch`,
          }),
        );
      }
      const nonShadowCount = branchEntries.filter(
        ([, branchFlow]) => branchFlow._tag !== "shadow",
      ).length;
      if (options.maxConcurrent !== undefined && !isPosInt(options.maxConcurrent)) {
        return Effect.fail(
          new CompileError({
            code: "INVALID_OPTIONS",
            message: "par maxConcurrent must be an integer >= 1",
          }),
        );
      }
      if (options.join === "quorum") {
        if (
          options.quorum === undefined ||
          !isPosInt(options.quorum) ||
          options.quorum > nonShadowCount
        ) {
          return Effect.fail(
            new CompileError({
              code: "INVALID_OPTIONS",
              message: `par quorum must be an integer between 1 and ${nonShadowCount}`,
            }),
          );
        }
      } else if (options.quorum !== undefined) {
        return Effect.fail(
          new CompileError({
            code: "INVALID_OPTIONS",
            message: `par quorum is only valid when join === "quorum"`,
          }),
        );
      }
      if (options.id !== undefined) {
        if (reservedParIds.has(options.id)) {
          return Effect.fail(
            new CompileError({
              code: "DUPLICATE_PAR_ID",
              message: `duplicate par id: ${options.id}`,
            }),
          );
        }
        reservedParIds.add(options.id);
      }
      return Effect.gen(function* () {
        const entryNodeIds: Array<string> = [];
        const openExits: Array<ExitRef> = [];
        const unwiredExits: Array<ExitRef> = [];
        const nodeIds: Array<string> = [];
        const compiledBranches: Array<ParBranchIR> = [];

        const branchFrames: Array<Frame> = [];
        for (const [name, branchFlow] of branchEntries) {
          const isShadow = branchFlow._tag === "shadow";
          const branchFrame: Frame = { kind: "par", branch: name };
          branchFrames.push(branchFrame);
          const sub = yield* within(branchFrame, () =>
            compileFlow(isShadow ? branchFlow.flow : branchFlow),
          );
          if (!isShadow) {
            openExits.push(...sub.openExits);
            unwiredExits.push(...sub.unwiredExits);
          }
          entryNodeIds.push(...sub.entryNodeIds);
          nodeIds.push(...sub.nodeIds);
          compiledBranches.push({
            name,
            entryNodeIds: sub.entryNodeIds,
            exitNodeIds: isShadow ? [] : uniqueStrings(sub.openExits.map((e) => e.nodeId)),
            nodeIds: sub.nodeIds,
            shadow: isShadow,
          });
        }

        const id = options.id ?? nextAutoId("par", reservedParIds);
        for (const branchFrame of branchFrames) branchFrame.id = id;
        const uniqueEntryNodeIds = uniqueStrings(entryNodeIds);
        created.push({ kind: "par", id, frame });
        pars.set(
          id,
          stripUndefined({
            id,
            join: options.join,
            quorum: options.quorum,
            maxConcurrent: options.maxConcurrent,
            entryNodeIds: uniqueEntryNodeIds,
            branches: compiledBranches,
          }),
        );

        return {
          entryNodeIds: uniqueEntryNodeIds,
          openExits,
          unwiredExits,
          nodeIds,
        };
      });
    };

    const compileMap = (
      sourceSpec: MapSourceSpec,
      itemFlow: Flow,
      options: MapOptions,
    ): Effect.Effect<Subgraph, CompileError> => {
      if (
        sourceSpec.sourceId.trim().length === 0 ||
        options.keySelectorId.trim().length === 0 ||
        !isPosInt(options.maxItems) ||
        (options.maxConcurrent !== undefined && !isPosInt(options.maxConcurrent))
      ) {
        return Effect.fail(
          new CompileError({
            code: "INVALID_OPTIONS",
            message:
              "map options require non-empty sourceId/keySelectorId, maxItems >= 1, and maxConcurrent >= 1",
          }),
        );
      }
      if (options.id !== undefined) {
        if (reservedMapIds.has(options.id)) {
          return Effect.fail(
            new CompileError({
              code: "DUPLICATE_MAP_ID",
              message: `duplicate map id: ${options.id}`,
            }),
          );
        }
        reservedMapIds.add(options.id);
      }
      const mapFrame: Frame = { kind: "map" };
      return Effect.map(
        within(mapFrame, () => compileFlow(itemFlow)),
        (sub) => {
          const id = options.id ?? nextAutoId("map", reservedMapIds);
          mapFrame.id = id;
          created.push({ kind: "map", id, frame });
          maps.set(
            id,
            stripUndefined({
              id,
              sourceId: sourceSpec.sourceId,
              keySelectorId: options.keySelectorId,
              maxItems: options.maxItems,
              maxConcurrent: options.maxConcurrent,
              entryNodeIds: sub.entryNodeIds,
              exitNodeIds: uniqueStrings(sub.openExits.map((e) => e.nodeId)),
              nodeIds: sub.nodeIds,
            }),
          );
          return sub;
        },
      );
    };

    const compileLoop = (
      config: LoopConfig,
      body: Flow,
      wiring: LoopWiring,
    ): Effect.Effect<Subgraph, CompileError> => {
      if (
        !isPosInt(config.maxAuto) ||
        !isNonNegInt(config.maxHuman) ||
        !Number.isInteger(config.maxTotal) ||
        config.maxTotal < config.maxAuto ||
        !isPosInt(config.stallFingerprints)
      ) {
        return Effect.fail(
          new CompileError({
            code: "INVALID_OPTIONS",
            message: `loop '${config.id}' has invalid finite bounds`,
          }),
        );
      }
      if (
        wiring.repeatOn.length === 0 ||
        new Set(wiring.repeatOn).size !== wiring.repeatOn.length
      ) {
        return Effect.fail(
          new CompileError({
            code: "INVALID_PORT_WIRING",
            message: `loop '${config.id}' repeatOn must be a non-empty array of unique ports`,
          }),
        );
      }
      if (reservedLoopIds.has(config.id)) {
        return Effect.fail(
          new CompileError({
            code: "DUPLICATE_LOOP_ID",
            message: `duplicate loop id: ${config.id}`,
          }),
        );
      }
      if (config.onExhausted?._tag === "shadow") {
        return Effect.fail(
          new CompileError({
            code: "EMPTY_MAIN_FLOW",
            message: `loop '${config.id}' onExhausted must not be a standalone shadow flow`,
          }),
        );
      }
      reservedLoopIds.add(config.id);
      const loopFrame: Frame = { kind: "loop", id: config.id };
      return Effect.flatMap(
        within(loopFrame, () => compileFlow(body)),
        (sub) => {
          const allExits = [...sub.openExits, ...sub.unwiredExits];
          for (const port of wiring.repeatOn) {
            if (!allExits.some((e) => e.port === port)) {
              return Effect.fail(
                new CompileError({
                  code: "INVALID_PORT_WIRING",
                  message: `loop '${config.id}' repeatOn port '${port}' has no exit in body`,
                }),
              );
            }
          }
          const repeatSet = new Set(wiring.repeatOn);
          const backExits = allExits.filter((e) => repeatSet.has(e.port));
          const backEdgeIds: Array<string> = [];
          for (const back of backExits) {
            for (const target of sub.entryNodeIds) {
              const edge = addEdge(back.nodeId, back.port, target, true, config.id);
              backEdgeIds.push(edge.id);
            }
          }
          const finalize = (exhaustedSub?: Subgraph): Subgraph => {
            if (exhaustedSub !== undefined) {
              for (const back of backExits) {
                for (const target of exhaustedSub.entryNodeIds) {
                  addEdge(back.nodeId, back.port, target, false, config.id, true);
                }
              }
            }
            created.push({ kind: "loop", id: config.id, frame });
            loops.set(
              config.id,
              stripUndefined({
                id: config.id,
                entryNodeIds: sub.entryNodeIds,
                nodeIds: sub.nodeIds,
                backEdgeIds,
                maxAuto: config.maxAuto,
                maxHuman: config.maxHuman,
                maxTotal: config.maxTotal,
                stallFingerprints: config.stallFingerprints,
                repeatOn: [...wiring.repeatOn],
                onExhaustedEntryNodeIds: exhaustedSub?.entryNodeIds,
              }),
            );
            return {
              entryNodeIds: sub.entryNodeIds,
              openExits: [
                ...sub.openExits.filter((e) => !repeatSet.has(e.port)),
                ...(exhaustedSub?.openExits ?? []),
              ],
              unwiredExits: [
                ...sub.unwiredExits.filter((e) => !repeatSet.has(e.port)),
                ...(exhaustedSub?.unwiredExits ?? []),
              ],
              nodeIds:
                exhaustedSub === undefined
                  ? sub.nodeIds
                  : [...sub.nodeIds, ...exhaustedSub.nodeIds],
            };
          };
          return config.onExhausted === undefined
            ? Effect.succeed(finalize())
            : Effect.map(compileFlow(config.onExhausted), finalize);
        },
      );
    };

    const compileFlow = (current: Flow): Effect.Effect<Subgraph, CompileError> => {
      switch (current._tag) {
        case "step":
          return compileStep(current.def);
        case "seq":
          return compileSeq(current.steps);
        case "on":
          return compileOn(current.flow, current.portBranches);
        case "par":
          return compilePar(current.branches, current.options);
        case "map":
          return compileMap(current.sourceSpec, current.itemFlow, current.options);
        case "loop":
          return compileLoop(current.config, current.body, current.wiring);
        case "shadow":
          return Effect.fail(
            new CompileError({
              code: "EMPTY_MAIN_FLOW",
              message: "shadow flow must accompany a non-shadow main flow",
            }),
          );
      }
    };

    const compiled = yield* compileFlow(flow);
    for (const { kind, id, frame: outer } of created) {
      if (outer === undefined) continue;
      const parent = { ...outer } as ContainerRef;
      if (kind === "loop") loops.set(id, { ...loops.get(id)!, parent });
      else if (kind === "par") pars.set(id, { ...pars.get(id)!, parent });
      else maps.set(id, { ...maps.get(id)!, parent });
    }
    for (const [id, node] of nodes) {
      if (node.kind === "tool") {
        nodes.set(id, { ...node, checkSpecDigest: yield* checkSpecDigestOf(node) });
      }
    }
    const body = {
      v: 1 as const,
      entryNodeIds: compiled.entryNodeIds,
      nodes: Object.fromEntries(nodes),
      edges,
      loops: Object.fromEntries(loops),
      pars: Object.fromEntries(pars),
      maps: Object.fromEntries(maps),
    };
    const digest = yield* Digest.Digest;
    const graphDigest = yield* digest.digestHex(
      Digest.sha256,
      new TextEncoder().encode(canonicalJson(body)),
    );
    return { ...body, graphDigest };
  }).pipe(Effect.withSpan("fcktory.ir.compileGraph"), Effect.provide(Digest.layerWebCrypto));
