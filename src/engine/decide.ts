import { isCouncil } from "../ir/fresh-checks.ts";
import type { EdgeIR, NodeIR } from "../ir/types.ts";
import { isAdvancingPort, portsOfNode } from "../ir/ports.ts";
import { verifierOf } from "../ir/verify.ts";
import { nodeKey } from "../reducer/reduce-run.ts";
import type { NodeView } from "../reducer/types.ts";
import type { EventDraft, FailureCause, FailureKind, Seg } from "../schema/types.ts";
import { inShadow, shipReady } from "./attest.ts";
import type { Plan } from "./plan.ts";
import { containerKey, type Element, elementOf, portKey, ROOT, shadowedIn } from "./region.ts";
import { enoughWithout } from "./council.ts";
import { type Exit, isMissed, joinDecided, mapExits, parExits } from "./join.ts";
import { stalledAt } from "./stall.ts";
import { type EngineState, traversalKey } from "./trail.ts";
import { treeFor } from "./tree.ts";

/*
 * decide(plan, state): the next moves of a run, from the Plan and the folded log alone
 * (docs/design/m2-w0c-engine.md §2-3, §3). Pure: no I/O, no clock, no randomness. Moves
 * come in structural order (§3-3); the W0c driver runs only the head. How several run at
 * once: docs/design/m4-parallel.md.
 */

interface NodeAt {
  readonly scope: ReadonlyArray<Seg>;
  readonly nodeId: string;
}

export type Decision =
  | { readonly _tag: "Emit"; readonly drafts: ReadonlyArray<EventDraft> }
  | {
      readonly _tag: "StartAi";
      readonly at: NodeAt;
      readonly execId: string;
      readonly attempt: number;
      readonly inputTreeSha: string;
      /**
       * The councils (isCouncil, concurrent) it is in, the innermost first, in a run
       * that says what to do when a quota runs out, and its `branch` there. `settled`: all
       * that is left there is AIs to start, and the branches that ended are enough without
       * this one, so it may go on without it.
       */
      readonly councils?: ReadonlyArray<{
        readonly id: string;
        readonly branch: string;
        readonly settled: boolean;
      }>;
      /** The branches of the councils around it, in turn or not, that ended: for takenIn. */
      readonly over?: ReadonlyArray<string>;
    }
  | {
      readonly _tag: "StartTool";
      readonly at: NodeAt;
      readonly attempt: number;
      readonly treeSha: string;
    }
  | {
      readonly _tag: "OpenGate";
      readonly at: NodeAt;
      readonly options: ReadonlyArray<string>;
      readonly sourceTreeSha: string;
    }
  | {
      readonly _tag: "Ship";
      readonly at: NodeAt;
      readonly treeSha: string;
      readonly verdict: "ready" | "blocked";
    }
  | {
      readonly _tag: "ExpandMap";
      readonly scope: ReadonlyArray<Seg>;
      readonly mapId: string;
      readonly treeSha: string;
    }
  | {
      readonly _tag: "Resume";
      readonly at: NodeAt;
      readonly execId: string | null;
      readonly phase: "aiRunning" | "aiSealing" | "toolRunning" | "gateOpening" | "shipping";
    }
  | { readonly _tag: "Await"; readonly reason: "gate" | "inflight" };

type Outcome =
  | { readonly tag: "act"; readonly ds: ReadonlyArray<Decision> }
  | { readonly tag: "exit"; readonly exits: ReadonlyArray<Exit> };

const act = (...ds: ReadonlyArray<Decision>): Outcome => ({ tag: "act", ds });
const emit = (...drafts: ReadonlyArray<EventDraft>): Outcome => act({ _tag: "Emit", drafts });
const exit = (exits: ReadonlyArray<Exit>): Outcome => ({ tag: "exit", exits });

const sameElement = (a: Element, b: Element): boolean => a.kind === b.kind && a.id === b.id;

/** Whether the broker took the attempt's submission and its end is still to be written. */
const isSealing = (v: NodeView): boolean => v.status === "sealing" || v.status === "sealed";

const opensGate = (d: Decision): boolean =>
  d._tag === "OpenGate" || (d._tag === "Resume" && d.phase === "gateOpening");

/** D11: approve first, reject last, every other port in code-unit order. */
export const gateOptions = (node: NodeIR): ReadonlyArray<string> => {
  const ports = portsOfNode(node);
  const middle = ports.filter((p) => p !== "approve" && p !== "reject");
  return [
    ...(ports.includes("approve") ? ["approve"] : []),
    ...middle,
    ...(ports.includes("reject") ? ["reject"] : []),
  ];
};

export const decide = (plan: Plan, state: EngineState): ReadonlyArray<Decision> => {
  const moves = movesOf(plan, state);
  // D7: a Gate opens once nothing else runs or can start, and one at a time.
  const others = moves.filter((d) => !opensGate(d));
  const gate = moves.find((d) => d._tag === "Resume") ?? moves[0];
  const open = others.length > 0 || gate === undefined ? others : [gate];
  // Audit B6: ":" never appears in a run id (D15), so no two runs share an execId. §4-1 rule
  // (i): the AIs of one list are claimed together, so each but the head carries its place too.
  // The count moves on with every claim, so no later list repeats an id, whichever start.
  const next = `${state.run.runId}:x${state.trail.execCount + 1}`;
  return open.map((d, i) =>
    d._tag === "StartAi" ? { ...d, execId: `${next}${i === 0 ? "" : `.${i + 1}`}:${d.execId}` } : d,
  );
};

/** What one reading of the run walks with: the Plan, the folded log, and how shadows are held. */
interface Walk {
  readonly plan: Plan;
  readonly state: EngineState;
  /**
   * Which shadows hold back what they hang on: "none" asks how the main line alone ended,
   * "last" waits for one hung last in a line, "every" for each beside a join too.
   */
  holding: "none" | "last" | "every";
}

const movesOf = (plan: Plan, state: EngineState): ReadonlyArray<Decision> => {
  const { run } = state;
  if (run.status !== "running") return [];
  if (Object.values(run.gates).some((g) => g.status === "open")) {
    return [{ _tag: "Await", reason: "gate" }];
  }
  const w: Walk = { plan, state, holding: "last" };
  let root = evalRegion(w, ROOT, []);
  if (root.tag === "act") {
    w.holding = "every";
    root = evalRegion(w, ROOT, []);
  }
  return root.tag === "act" ? unshipped(w, root.ds) : runEnd(w, root.exits);
};

/** m4-council-replay.md §4: a replay never ships, begun or not. Its run ends where it would. */
const unshipped = (w: Walk, ds: ReadonlyArray<Decision>): ReadonlyArray<Decision> => {
  const ships = (d: Decision) =>
    d._tag === "Ship" || (d._tag === "Resume" && d.phase === "shipping");
  const at = w.state.run.replay === undefined ? undefined : ds.find(ships);
  if (at === undefined || !("at" in at)) return ds;
  const cause = { ...at.at, why: "ship_blocked", port: "blocked" } as const;
  return endParts(w, [[]], { type: "run.failed", scope: [], data: { failure: "refusal", cause } });
};

/** How the run ends once the walk of the root has: by `exits`, with nothing left to do but end. */
const runEnd = (w: Walk, exits: ReadonlyArray<Exit>): ReadonlyArray<Decision> => {
  // A failing region leaves by one exit; a passing one only by advancing ports. D4: the
  // run says which, at the exit's latest scope.
  const end = exits.find((ex) => ex.kind !== "port" || !isAdvancingPort(ex.port));
  // D6: only shadows can still run here.
  if (end === undefined) return endParts(w, [[]], { type: "run.completed", scope: [], data: {} });
  const ship = w.plan.ir.nodes[end.nodeId]!.kind === "ship";
  const cause: FailureCause = {
    nodeId: end.nodeId,
    scope: end.scope,
    ...(end.kind === "stopped"
      ? { why: "node_failed" }
      : end.kind === "exhausted"
        ? { why: "budget" }
        : { why: ship ? "ship_blocked" : "unwired_port", port: end.port }),
  };
  const failure: FailureKind =
    end.kind === "stopped"
      ? end.failure!
      : end.kind === "exhausted"
        ? "budget_exceeded"
        : "refusal";
  return endParts(w, [[]], { type: "run.failed", scope: [], data: { failure, cause } });
};

const traversed = ({ state }: Walk, scope: ReadonlyArray<Seg>, edge: EdgeIR): boolean =>
  state.trail.traversed[traversalKey(scope, edge.id)] === true;

const traverse = (scope: ReadonlyArray<Seg>, edges: ReadonlyArray<EdgeIR>): EventDraft[] =>
  edges.map((e) => ({
    type: "edge.traversed",
    scope,
    data: { edgeId: e.id, fromPort: e.fromPort, toNodeId: e.toNodeId, isBackEdge: e.isBackEdge },
  }));

const start = (w: Walk, node: NodeIR, scope: ReadonlyArray<Seg>, attempt = 1): Decision => {
  const { plan, state } = w;
  const at = { scope, nodeId: node.id };
  switch (node.kind) {
    case "ai":
      return {
        _tag: "StartAi",
        at,
        execId: node.id, // `decide` puts a number before it, by its place in the list.
        attempt,
        inputTreeSha: treeFor(plan, state, scope, "work"),
      };
    case "tool":
      return { _tag: "StartTool", at, attempt: 1, treeSha: treeFor(plan, state, scope, "work") };
    case "gate":
      return {
        _tag: "OpenGate",
        at,
        options: gateOptions(node),
        sourceTreeSha: treeFor(plan, state, scope, "main"),
      };
    case "ship": {
      const treeSha = treeFor(plan, state, scope, "main");
      const ready = shipReady(state.run, node.requiredChecks, treeSha, {
        policyDigest: plan.policyDigest,
        toolchainDigest: plan.env.toolchainDigest,
        depsDigest: plan.env.depsDigest,
        checkSpecDigests: plan.checkSpecDigests,
      });
      return { _tag: "Ship", at, treeSha, verdict: ready ? "ready" : "blocked" };
    }
  }
};

const resume = (w: Walk, view: NodeView): Decision => {
  const { kind } = w.plan.ir.nodes[view.nodeId]!;
  const phase =
    kind === "ai"
      ? isSealing(view)
        ? "aiSealing"
        : "aiRunning"
      : kind === "tool"
        ? "toolRunning"
        : kind === "gate"
          ? "gateOpening"
          : "shipping";
  return {
    _tag: "Resume",
    at: { scope: view.scope, nodeId: view.nodeId },
    execId: view.execId,
    phase,
  };
};

/**
 * Writes `end` with every part still running under `scopes` cancelled before it, in one
 * append (§3-5 rule 5, D6). The store keeps a submission it took (rule (ii)), so while one
 * is being sealed there, the end waits for its seal.
 */
const endParts = (
  w: Walk,
  scopes: ReadonlyArray<ReadonlyArray<Seg>>,
  end: EventDraft,
): ReadonlyArray<Decision> => {
  const { run } = w.state;
  const inside = Object.values(run.nodes).filter((v) =>
    scopes.some((s) => nodeKey(v.scope.slice(0, s.length), "") === nodeKey(s, "")),
  );
  const sealing = inside.filter(isSealing);
  if (sealing.length > 0) return sealing.map((v) => resume(w, v));
  const drafts = inside.flatMap((v): ReadonlyArray<EventDraft> => {
    if (v.status !== "running") return [];
    const at = { scope: v.scope, nodeId: v.nodeId };
    const failed = { type: "node.failed", data: { failure: "cancelled" } } as const;
    if (v.execId === null) return [{ ...failed, ...at }];
    const ids = { ...at, execId: v.execId };
    const actorId = `actor-${v.execId}`;
    return [
      { ...failed, ...ids },
      ...(run.actors[actorId]?.active === true
        ? [{ type: "actor.finished" as const, ...ids, actorId, data: {} }]
        : []),
    ];
  });
  return [{ _tag: "Emit", drafts: [...drafts, end] }];
};

const evalNode = (w: Walk, nodeId: string, scope: ReadonlyArray<Seg>): Outcome => {
  const { ir } = w.plan;
  const { run, trail } = w.state;
  const node = ir.nodes[nodeId]!;
  const key = nodeKey(scope, nodeId);
  const view = run.nodes[key];
  if (view === undefined) return act(start(w, node, scope));
  if (view.status === "completed") {
    // §3-6: a check that could not judge is an environment failure, never a port to wire on.
    const port = view.port!;
    return exit([
      node.kind === "tool" && port === "inconclusive"
        ? { nodeId, port, kind: "stopped", failure: "check_inconclusive", scope }
        : { nodeId, port, kind: "port", scope },
    ]);
  }
  if (view.status === "failed") {
    // D16: an AI retries a listed failure up to retry.max more times, as a new attempt.
    const failure = view.failure!;
    // m4-council-replay.md §3: a verifier only adds a word, so the run goes on without it; but
    // not in a join, where it would pass for a voice, nor past what a box must never do.
    const isUnsafe = failure === "secret_detected" || failure === "sandbox_violation";
    const attempt = view.attempt!;
    const cuts = trail.cuts.filter((cut) => cut.key === key);
    const retry = node.kind === "ai" ? node.retry : undefined;
    const tries = attempt - cuts.length;
    const isRetried = retry?.on.includes(failure) === true && tries <= retry.max;
    if (verifierOf(node) !== undefined && !isUnsafe && scope.every((s) => s.kind === "loop"))
      return isRetried
        ? act(start(w, node, scope, attempt + 1))
        : exit([{ nodeId, port: portsOfNode(node)[0]!, kind: "port", scope }]);
    const stop: Exit = { nodeId, port: failure, kind: "stopped", failure, scope };
    // A quota is no failure of the work: it is tried again until the run goes on without it.
    // A shadow is not worth the wait. Only one on record is, for the records are what ends it.
    if (trail.missed[key] === true) return exit([{ ...stop, missed: true }]);
    if (cuts.some(({ execId }) => execId === view.execId))
      return inShadow(scope) ? exit([stop]) : act(start(w, node, scope, attempt + 1));
    return isRetried ? act(start(w, node, scope, attempt + 1)) : exit([stop]);
  }
  // An open Gate never gets here (decide awaits it first), so a Gate of this node is resolved.
  const gate = Object.values(run.gates).find((g) => nodeKey(g.scope, g.nodeId!) === key);
  if (gate !== undefined) {
    const port = gate.port!;
    // E16 (3): a port the Gate does not declare fails the node instead of wiring on.
    return portsOfNode(node).includes(port)
      ? emit({ type: "node.completed", scope, nodeId, data: { port } })
      : emit({ type: "node.failed", scope, nodeId, data: { failure: "refusal" } });
  }
  return act(resume(w, view));
};

const evalLoop = (w: Walk, loopId: string, scope: ReadonlyArray<Seg>): Outcome => {
  const { plan, state } = w;
  const { ir, index } = plan;
  const { run, trail } = state;
  const l = ir.loops[loopId]!;
  const key = nodeKey(scope, loopId);
  const view = run.loops[key];
  const segAt = (iteration: number, humanRound: number): Seg => ({
    kind: "loop",
    node: loopId,
    iteration,
    humanRound,
  });
  if (view === undefined) {
    return emit({ type: "loop.iteration.started", scope: [...scope, segAt(1, 0)], data: {} });
  }
  const bodyScope = [...scope, segAt(view.iteration, view.humanRound)];
  const body = evalRegion(w, containerKey("loop", loopId), bodyScope);
  if (body.tag === "act") return body;
  const backOf = (ex: Exit) =>
    (index.back.get(portKey(ex.nodeId, ex.port)) ?? []).filter((e) => e.loopId === loopId);
  // Only a port takes an edge: a stop's port is its failure's name, which an AI may also
  // declare as a port (audit B1).
  const repeat = body.exits.find((ex) => ex.kind === "port" && backOf(ex).length > 0);
  if (repeat === undefined) return body;
  const human = ir.nodes[repeat.nodeId]!.kind === "gate";
  const roundStart = trail.rounds[key]?.start ?? 1;
  const within =
    view.iteration < l.maxTotal &&
    (human ? view.humanRound + 1 <= l.maxHuman : view.iteration - roundStart + 1 < l.maxAuto);
  const way = backOf(repeat);
  const isStalled = () =>
    !human &&
    stalledAt(
      plan,
      state,
      loopId,
      scope,
      way.map(({ id }) => id),
    ) !== undefined;
  if (!within || isStalled()) return exit([{ ...repeat, kind: "exhausted", loopId }]);
  const back = way.filter((e) => !traversed(w, bodyScope, e));
  return emit(...traverse(bodyScope, back), {
    type: "loop.iteration.started",
    scope: [...scope, segAt(view.iteration + 1, view.humanRound + (human ? 1 : 0))],
    data: {},
  });
};

/** Runs the members of a par or map in order; a serial container shows only the first move. */
const gather = (
  outcomes: ReadonlyArray<Outcome>,
  serial: boolean,
): Outcome | ReadonlyArray<ReadonlyArray<Exit>> => {
  const acts = outcomes.flatMap((o) => (o.tag === "act" ? [o.ds] : []));
  if (acts.length > 0) return act(...(serial ? acts[0]! : acts.flat()));
  return outcomes.map((o) => (o.tag === "exit" ? o.exits : []));
};

const evalMap = (w: Walk, mapId: string, scope: ReadonlyArray<Seg>): Outcome => {
  const { plan, state } = w;
  const { ir, index } = plan;
  const { trail } = state;
  const m = ir.maps[mapId]!;
  const keys = trail.mapKeys[nodeKey(scope, mapId)];
  if (keys === undefined) {
    return act({ _tag: "ExpandMap", scope, mapId, treeSha: treeFor(plan, state, scope, "work") });
  }
  if (keys.length === 0) {
    // D5: no items, so the map's advancing exits that leave it are taken without running anything.
    // An edge inside to a shadow alone is no way on: that shadow is last in the item.
    const region = containerKey("map", mapId);
    const inside = new Set(m.nodeIds.filter((id) => !shadowedIn(index, region, id)));
    return exit(
      m.exitNodeIds.flatMap((n) =>
        portsOfNode(ir.nodes[n]!)
          .filter(
            (port) =>
              isAdvancingPort(port) &&
              !(index.forward.get(portKey(n, port)) ?? []).some((e) => inside.has(e.toNodeId)),
          )
          .map((port): Exit => ({ nodeId: n, port, kind: "port", scope })),
      ),
    );
  }
  const serial = m.maxConcurrent === 1;
  const outcomes = keys.map((k) =>
    evalRegion(w, containerKey("map", mapId), [...scope, { kind: "map", node: mapId, key: k }]),
  );
  // One item at a time: none overtakes a missed one, so the map is missed whole (§5 there).
  const ended = outcomes.flatMap((o) => (o.tag === "exit" ? [o.exits] : []));
  if (serial && ended.some(isMissed)) return exit(mapExits(index, mapId, ended));
  const items = gather(outcomes, serial);
  return "tag" in items ? items : exit(mapExits(index, mapId, items));
};

const evalPar = (
  w: Walk,
  parId: string,
  scope: ReadonlyArray<Seg>,
  incoming: ReadonlyArray<Exit>,
): Outcome => {
  const { ir, index } = w.plan;
  const { run, trail } = w.state;
  const p = ir.pars[parId]!;
  const branchScopes = p.branches.map((b) => [
    ...scope,
    { kind: "par", node: parId, branch: b.name, ...(b.shadow ? { shadow: true } : {}) } as Seg,
  ]);
  const evalBranch = (i: number) =>
    evalRegion(w, JSON.stringify(["par", parId, p.branches[i]!.name]), branchScopes[i]!);
  const all = p.branches.map((_, i) => evalBranch(i));
  const serial = p.maxConcurrent === 1;
  // How each branch's main line ended: no shadow, even one inside a branch, holds a join (D6).
  const was = w.holding;
  w.holding = "none";
  const ended = p.branches.map((b, i) => {
    const out = b.shadow ? undefined : was === "none" ? all[i]! : evalBranch(i);
    return out?.tag === "exit" ? out.exits : undefined;
  });
  w.holding = was;
  const main = ended.filter((_, i) => !p.branches[i]!.shadow);
  /** Whether the branches that ended, and by no stop, are enough without this one. */
  const spared = (name: string): boolean =>
    enoughWithout(
      ir,
      run,
      p.branches.find((b) => b.name === name)!.nodeIds,
      branchScopes.filter((_, i) => ended[i]?.every((ex) => ex.kind !== "stopped") === true),
    );
  /**
   * Whether this join cut the branch off: it cancelled a part that runs right in the branch.
   * A map cut so reads as ended, but starts no shadow it had not yet. A part of a par inside
   * says nothing: that par's own join cancelled it, or, not joined, keeps the branch open.
   */
  const cutOff = (i: number): boolean => {
    const at = branchScopes[i]!;
    return Object.values(run.nodes).some(
      ({ failure, scope: s }) =>
        failure === "cancelled" &&
        nodeKey(s.slice(0, at.length), "") === nodeKey(at, "") &&
        s.slice(at.length).every((seg) => seg.kind !== "par"),
    );
  };
  /** The moves of shadows: whole branches, and those left in branches whose main line ended. */
  const watching = (whole: boolean): ReadonlyArray<Decision> => {
    const moves = all.flatMap((o, i) =>
      o.tag === "act" && (p.branches[i]!.shadow ? whole : ended[i] !== undefined && !cutOff(i))
        ? [o.ds]
        : [],
    );
    return serial ? (moves[0] ?? []) : moves.flat();
  };
  if (main.length === 0) {
    const shadows = w.holding === "none" ? [] : watching(true);
    return shadows.length > 0 ? act(...shadows) : exit(incoming);
  }
  if (trail.joined[nodeKey(scope, parId)] === undefined) {
    // §3-5 rule 5: the results so far decide the join before any branch is started.
    if (main.includes(undefined) && !joinDecided(ir, index, p, main)) {
      const next = gather(all, serial) as Extract<Outcome, { tag: "act" }>;
      if (trail.quota === undefined || !isCouncil(p)) return next;
      const left = next.ds.filter((d) => !("at" in d && inShadow(d.at.scope)));
      const idle = left.every((d) => d._tag === "StartAi");
      const over = branchScopes.flatMap((at, i) =>
        ended[i] === undefined ? [] : [nodeKey(at, "")],
      );
      return act(
        ...next.ds.map((d) => {
          const seg = "at" in d ? d.at.scope[scope.length] : undefined;
          if (d._tag !== "StartAi" || inShadow(d.at.scope) || seg?.kind !== "par") return d;
          const { branch } = seg;
          const council = { id: nodeKey(scope, parId), branch, settled: idle && spared(branch) };
          return {
            ...d,
            over: [...(d.over ?? []), ...over],
            // In turn nothing goes on without it, so it is no council to be missed from.
            ...(serial ? {} : { councils: [...(d.councils ?? []), council] }),
          };
        }),
      );
    }
    return act(
      ...watching(true),
      ...endParts(
        w,
        branchScopes.filter((_, i) => !p.branches[i]!.shadow && ended[i] === undefined),
        { type: "join.resolved", scope, nodeId: parId, data: { port: p.join } },
      ),
    );
  }
  // What follows waits for the shadows, but the end of the main line does not (D6).
  const left = watching(w.holding === "every");
  if (left.length > 0) return act(...left);
  return exit(
    parExits(
      index,
      p,
      main.map((e) => e ?? []),
      (i) => spared(p.branches.filter((b) => !b.shadow)[i]!.name),
    ),
  );
};

const evalElement = (
  w: Walk,
  el: Element,
  scope: ReadonlyArray<Seg>,
  incoming: ReadonlyArray<Exit>,
): Outcome => {
  switch (el.kind) {
    case "node":
      return evalNode(w, el.id, scope);
    case "loop":
      return evalLoop(w, el.id, scope);
    case "map":
      return evalMap(w, el.id, scope);
    case "par":
      return evalPar(w, el.id, scope, incoming);
  }
};

const elementsOf = (
  { plan: { index } }: Walk,
  region: string,
  nodeIds: ReadonlyArray<string>,
): ReadonlyArray<Element> => {
  const seen = new Map<string, Element>();
  for (const el of nodeIds.map((n) => elementOf(index, region, n)!))
    seen.set(JSON.stringify(el), el);
  return [...seen.values()];
};

const shadowOnly = (w: Walk, el: Element): boolean =>
  el.kind === "par" && w.plan.ir.pars[el.id]!.branches.every((b) => b.shadow);

/** Walks a region from its entry along its taken edges (§3-2). */
function evalRegion(w: Walk, regionKey: string, scope: ReadonlyArray<Seg>): Outcome {
  const { ir, index } = w.plan;
  const region = index.regions.get(regionKey)!;
  // One exit leads to one main element plus any shadow-only par hung on it (as in
  // `on(seq(a, shadow(x)), {done: b})`). Shadows run first; with no main element the walk
  // ends with the exits that led here.
  let pending = elementsOf(w, regionKey, region.entryNodeIds);
  let incoming: ReadonlyArray<Exit> = [];
  for (let guard = 0; guard <= ir.edges.length + 1; guard += 1) {
    for (const sh of pending.filter((el) => shadowOnly(w, el))) {
      const out = evalElement(w, sh, scope, incoming);
      if (out.tag === "act") return out;
    }
    const main = pending.find((el) => !shadowOnly(w, el));
    if (main === undefined) return exit(incoming);
    const out = evalElement(w, main, scope, incoming);
    if (out.tag === "act") return out;
    const edges = out.exits
      .flatMap(
        (ex) =>
          // A stop has no loopId, so it finds no onExhausted edge either (audit B1).
          (ex.kind === "port"
            ? index.forward.get(portKey(ex.nodeId, ex.port))
            : index.exhausted.get(JSON.stringify([ex.loopId, ex.nodeId, ex.port]))
          )?.filter(
            // Audit B1: an edge back into `main` led to a shadow last inside it, which has run.
            (e) =>
              region.nodeIds.has(e.toNodeId) &&
              !sameElement(elementOf(index, regionKey, e.toNodeId)!, main),
          ) ?? [],
      )
      .filter((e, i, all) => all.findIndex((x) => x.id === e.id) === i);
    const untaken = edges.filter((e) => !traversed(w, scope, e));
    if (untaken.length > 0) return emit(...traverse(scope, untaken));
    pending = elementsOf(
      w,
      regionKey,
      edges.map((e) => e.toNodeId),
    );
    incoming = out.exits;
  }
  throw new Error(`decide: the walk of region ${regionKey} did not end`);
}
