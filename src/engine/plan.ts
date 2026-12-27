import { Effect } from "effect";
import { Digest } from "effect/crypto";
import { canonicalJson } from "../ir/dsl.ts";
import { checkSpecTable } from "../ir/check-specs.ts";
import { guaranteedChecks } from "../ir/guaranteed-checks.ts";
import type { ContainerRef, GraphIR, RepoPolicy } from "../ir/types.ts";
import { type RegionIndex, regionIndex } from "./region.ts";

/**
 * The SHA-256 of a repo policy without its unset keys, through the same
 * `effect/crypto` path `compileGraph` uses for `graphDigest`.
 */
export const policyDigestOf = (policy: RepoPolicy): Effect.Effect<string> =>
  Effect.gen(function* () {
    const clean = Object.fromEntries(
      Object.entries(policy).filter(([, value]) => value !== undefined),
    );
    const digest = yield* Digest.Digest;
    return yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(canonicalJson(clean)));
  }).pipe(Effect.orDie, Effect.provide(Digest.layerWebCrypto));

/** Everything `decide` reads besides the log; made once per run (design §2-1). */
export interface Plan {
  readonly ir: GraphIR;
  readonly index: RegionIndex;
  readonly policyDigest: string;
  readonly protectedPaths?: ReadonlyArray<string>;
  /** The policy's word on what sets a review apart; another vendor unless it is "context". */
  readonly reviewIndependence?: RepoPolicy["reviewIndependence"];
  /** checkId -> checkSpecDigest, from the one table `doctor` also checks (B-N2b(3)). */
  readonly checkSpecDigests: Readonly<Record<string, string>>;
  readonly env: {
    readonly baseTreeSha: string;
    readonly toolchainDigest: string;
    readonly depsDigest: string;
  };
  /** The simulator's runs and live runs never share proofs (contract audit B1). */
  readonly mode: "simulate" | "live";
  /** executorId -> the instruction template the run recorded (§12-1). */
  readonly instructions: Readonly<Record<string, string>>;
}

/** Builds a Plan; a graph whose tools disagree on a checkId has none. */
export const planOf = (
  ir: GraphIR,
  policyDigest: string,
  env: Plan["env"],
  mode: Plan["mode"] = "simulate",
): Plan | undefined => {
  const specs = checkSpecTable(ir.nodes);
  if (!specs.ok) return undefined;
  return {
    ir,
    index: regionIndex(ir),
    policyDigest,
    checkSpecDigests: Object.fromEntries(
      [...specs.table].map(([checkId, spec]) => [checkId, spec.checkSpecDigest]),
    ),
    env,
    mode,
    instructions: {},
  };
};

/** Why a graph cannot run in a mode, by the rule and the node or container it names. */
interface PlanRejected {
  readonly rule:
    | "LIVE_UNSUPPORTED_MAP_SOURCE"
    | "LIVE_MAP_IN_SHADOW"
    | "LIVE_REQUIRED_CHECK_IN_MAP"
    | "CONFLICTING_CHECK_SPEC";
  readonly nodeId: string;
}

/** The one thing a live map runs over (m4-parallel.md §12): the paths of the changed files. */
export const LIVE_MAP = { sourceId: "changed_files", keySelectorId: "path" } as const;

/** Whether a container with this parent is in a shadow branch, however deep. */
const inShadowBranch = (ir: GraphIR, parent: ContainerRef | undefined): boolean => {
  if (parent === undefined) return false;
  if (parent.kind !== "par") {
    return inShadowBranch(ir, (parent.kind === "map" ? ir.maps : ir.loops)[parent.id]!.parent);
  }
  const par = ir.pars[parent.id]!;
  return (
    par.branches.some((b) => b.name === parent.branch && b.shadow) || inShadowBranch(ir, par.parent)
  );
};

/** What a live run cannot do with its maps, by the first map or ship it names. */
const mapProblem = (ir: GraphIR): PlanRejected | undefined => {
  const maps = Object.values(ir.maps);
  const [map] = maps
    .filter((m) => m.sourceId !== LIVE_MAP.sourceId || m.keySelectorId !== LIVE_MAP.keySelectorId)
    .map((m) => m.id)
    .toSorted();
  if (map !== undefined) return { rule: "LIVE_UNSUPPORTED_MAP_SOURCE", nodeId: map };
  // A shadow only watches, but its map's failure (too many items, say) would end the whole run.
  const [shadowed] = maps
    .filter((m) => inShadowBranch(ir, m.parent))
    .map((m) => m.id)
    .toSorted();
  if (shadowed !== undefined) return { rule: "LIVE_MAP_IN_SHADOW", nodeId: shadowed };
  // An item's pass is no evidence for the whole tree: a ship no other pass of its check surely
  // comes before would end blocked, after the AIs' quota and a person's approval are spent.
  const inMaps = new Set(maps.flatMap((m) => m.nodeIds));
  const sure = guaranteedChecks(
    ir.nodes,
    ir.edges,
    ir.entryNodeIds,
    Object.values(ir.pars),
    (toolId) => !inMaps.has(toolId),
  );
  const [ship] = Object.values(ir.nodes)
    .filter((n) => n.kind === "ship" && n.requiredChecks.some((id) => !sure.get(n.id)?.has(id)))
    .map((n) => n.id)
    .toSorted();
  return ship === undefined ? undefined : { rule: "LIVE_REQUIRED_CHECK_IN_MAP", nodeId: ship };
};

/**
 * A Plan for `mode`, or the first rule the graph breaks. It takes a graph doctor passed
 * (D3 and the retry rule are doctor's, INVALID_TOOL_PORT and INVALID_RETRY): live runs
 * (anything but the simulator) refuse the maps `mapProblem` names (D19, m4-parallel.md §12).
 */
export const preparePlan = (
  ir: GraphIR,
  policyDigest: string,
  env: Plan["env"],
  mode: "simulate" | "live",
): Plan | PlanRejected => {
  const problem = mode === "live" ? mapProblem(ir) : undefined;
  return (
    problem ?? planOf(ir, policyDigest, env, mode) ?? { rule: "CONFLICTING_CHECK_SPEC", nodeId: "" }
  );
};
