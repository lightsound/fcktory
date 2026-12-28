import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import { Effect } from "effect";
import type {
  Cast,
  DoctorDiagnosticCode,
  GraphIR,
  JsonSchemaObject,
  RepoPolicy,
  RoleBinding,
  StepDef,
} from "../../src/ir/types.ts";

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

const STRICT_OBJ: JsonSchemaObject = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
  additionalProperties: false,
};

const ai = (
  id: string,
  extra: Partial<Extract<StepDef, { readonly kind: "ai" }>> = {},
): Extract<StepDef, { readonly kind: "ai" }> => ({
  kind: "ai",
  id,
  executorId: `e-${id}`,
  executorDigest: "d",
  label: id,
  station: "forge",
  role: "@dev",
  workspace: "readonly",
  inputJsonSchema: STRICT_OBJ,
  portJsonSchemas: { done: STRICT_OBJ },
  timeoutMs: 1000,
  ...extra,
});

const tool = (
  id: string,
  extra: Partial<Extract<StepDef, { readonly kind: "tool" }>> = {},
): Extract<StepDef, { readonly kind: "tool" }> => ({
  kind: "tool",
  id,
  checkId: `chk-${id}`,
  command: ["check", "s"],
  label: id,
  station: "lab_fast",
  exitCodePortMap: { "0": "pass", "1": "fail" },
  covers: ["lint"],
  timeoutMs: 1000,
  ...extra,
});

const gate = (id: string): Extract<StepDef, { readonly kind: "gate" }> => ({
  kind: "gate",
  id,
  label: id,
  station: "control_tower",
  portJsonSchemas: { approve: STRICT_OBJ },
});

const ship = (
  id: string,
  req: ReadonlyArray<string>,
): Extract<StepDef, { readonly kind: "ship" }> => ({
  kind: "ship",
  id,
  label: id,
  station: "shipping_dock",
  action: "create_pr",
  capabilities: ["github_ship"],
  requiredChecks: req,
  portJsonSchemas: { shipped: STRICT_OBJ, conflict: STRICT_OBJ, blocked: STRICT_OBJ },
});

const BASE_CAST: Cast = {
  "@dev": {
    vendor: "anthropic",
    cli: "claude",
    accountId: "sub-a",
    model: "claude-opus",
    authProfile: "subscription",
    zdrVerified: true,
  },
  "@rev": {
    vendor: "openai",
    cli: "codex",
    accountId: "sub-o",
    model: "gpt",
    authProfile: "subscription",
    zdrVerified: true,
  },
};

const BASE_POLICY: RepoPolicy = { visibility: "private", requireZdr: true };

/** Only a case with registered expected diagnostics can be named (ledger 2026-12-19-w0b B-N11). */
type DoctorCaseName = keyof typeof EXPECTED_DIAGS;

interface DoctorCase {
  readonly name: DoctorCaseName;
}

const cases: ReadonlyArray<DoctorCase> = [
  { name: "reference-ok" },
  { name: "illegal-forward-cycle" },
  { name: "orphan-back-edge" },
  { name: "invalid-loop-budget" },
  { name: "unreachable-node" },
  { name: "unknown-port" },
  { name: "unknown-required-check" },
  { name: "ship-par-all-ok" },
  { name: "ship-nested-par-all-ok" },
  { name: "ship-shadow-tool-bad" },
  { name: "ship-par-partial-branch-ok" },
  { name: "par-all-settled-and-quorum-exact-ok" },
  { name: "ship-par-any-bad" },
  { name: "ship-on-branch-bad" },
  { name: "ship-before-tool-bad" },
  { name: "parallel-write-conflict" },
  { name: "shadow-write-forbidden" },
  { name: "shadow-exclusive-resource-conflict" },
  { name: "par-serial-max-concurrent-1-ok" },
  { name: "exclusive-resource-conflict" },
  { name: "concurrent-gate-par" },
  { name: "concurrent-map-violations" },
  { name: "sequential-map-ok" },
  { name: "concurrent-map-readonly-ok" },
  { name: "min-loop-and-single-write-par-ok" },
  { name: "public-api-key-ok" },
  { name: "upstream-reviewer-same-vendor-ok" },
  { name: "vendor-independence-loop-back-edge" },
  { name: "cyclic-fallback-ok" },
  { name: "missing-par-member" },
  { name: "unreachable-par-and-node" },
  { name: "vendor-independence-fallback" },
  { name: "vendor-independence-context" },
  { name: "vendor-independence-context-other-rules" },
  { name: "vendor-independence-unknown-values" },
  { name: "unbound-role" },
  { name: "vendor-cli-mismatch" },
  { name: "multi-sub-accounts" },
  { name: "public-repo-sub" },
  { name: "public-repo-sub-started-by-owner" },
  { name: "public-repo-sub-started-by-owner-other-rules" },
  { name: "public-repo-sub-started-by-unknown-values" },
  { name: "zdr-required" },
  { name: "disallowed-vendor" },
  { name: "strict-schema-bad" },
  { name: "strict-port-schema-bad" },
  { name: "forbidden-node-fields" },
  { name: "missing-node-refs" },
  { name: "malformed-null-containers" },
  { name: "malformed-mixed-back-forward" },
  { name: "malformed-non-object-ir" },
  { name: "malformed-nodes-and-edges" },
  { name: "malformed-loop-par-map" },
  { name: "par-sibling-seed-reachability" },
  { name: "ship-reverse-node-order" },
  { name: "ship-merge-in-degree-order" },
  { name: "ship-in-loop-with-backedge" },
  { name: "ship-dead-edge-to-ship" },
  { name: "ship-on-tool-fail-bad" },
  { name: "cycle-with-ship-missing-check" },
  { name: "unreachable-ship-missing-check" },
  { name: "unreachable-ship-satisfied-check" },
  { name: "orphan-back-edge-vendor-skip" },
  { name: "non-object-policy" },
  { name: "unbound-producer-reviewer-path" },
  { name: "loop-on-exhausted-ok" },
  { name: "map-empty-exit-ok" },
  { name: "ship-on-both-branches-ok" },
  { name: "cycle-after-tool-with-ship-ok" },
  { name: "ship-also-entry-bad" },
  { name: "prototype-key-names" },
  { name: "node-required-fields" },
  { name: "loop-key-undefined" },
];

/** An AI of the forge, then one of the council. */
const reviewedIr = async () => {
  const { compileGraph, seq, step } = await import("../../src/ir/dsl.ts");
  return Effect.runPromise(
    compileGraph(
      seq(
        step(ai("p", { station: "forge", role: "@dev" })),
        step(ai("r", { station: "council_room", role: "@rev" })),
      ),
    ),
  );
};

const runCase = async (name: DoctorCaseName) => {
  const { doctor } = await import("../../src/ir/doctor.ts");
  const { compileGraph, loop, map, on, par, seq, shadow, step } =
    await import("../../src/ir/dsl.ts");
  const { referenceCast, referencePipeline, referenceRepoPolicy } =
    await import("../../src/sim/reference.ts");
  switch (name) {
    case "prototype-key-names": {
      const ir = await Effect.runPromise(
        compileGraph(seq(step(ai("a", { role: "@constructor" })), step(ai("b")))),
      );
      return doctor(
        {
          ...ir,
          entryNodeIds: ["a", "toString"],
          edges: [
            ...ir.edges,
            {
              id: "e_ctor",
              fromNodeId: "b",
              fromPort: "done",
              toNodeId: "a",
              isBackEdge: true,
              loopId: "constructor",
            },
          ],
        },
        BASE_CAST,
        BASE_POLICY,
      );
    }
    case "loop-key-undefined": {
      const ir = await Effect.runPromise(compileGraph(seq(step(ai("a")), step(ai("b")))));
      return doctor(
        {
          ...ir,
          loops: {
            undefined: {
              id: "undefined",
              entryNodeIds: ["a"],
              nodeIds: ["a", "b"],
              backEdgeIds: [],
              maxAuto: 1,
              maxHuman: 0,
              maxTotal: 1,
              stallFingerprints: 1,
              repeatOn: ["done"],
            },
          },
          edges: [
            ...ir.edges,
            { id: "e_noloop", fromNodeId: "b", fromPort: "done", toNodeId: "a", isBackEdge: true },
          ],
        },
        BASE_CAST,
        BASE_POLICY,
      );
    }
    case "node-required-fields": {
      const ir = await Effect.runPromise(
        compileGraph(seq(step(tool("t")), step(ship("s", ["chk-t"])))),
      );
      const raw = JSON.parse(JSON.stringify(ir.nodes)) as Record<string, Record<string, unknown>>;
      const broken = (id: string, base: string, patch: Record<string, unknown>) => {
        const node: Record<string, unknown> = { ...raw[base]!, ...patch, id };
        for (const [k, v] of Object.entries(patch)) if (v === undefined) delete node[k];
        return [id, node] as const;
      };
      return doctor(
        {
          ...ir,
          nodes: {
            ...ir.nodes,
            ...Object.fromEntries([
              broken("no_digest", "t", { checkSpecDigest: undefined }),
              broken("zero_timeout", "t", { timeoutMs: 0 }),
              broken("bad_station", "t", { station: "garage" }),
              broken("ship_caps", "s", { capabilities: ["github_ship", "x"] }),
            ]),
          } as never,
        },
        BASE_CAST,
        BASE_POLICY,
      );
    }
    case "reference-ok": {
      const ir = await Effect.runPromise(compileGraph(referencePipeline));
      return doctor(ir, referenceCast, referenceRepoPolicy);
    }
    case "illegal-forward-cycle": {
      const ir = await Effect.runPromise(compileGraph(seq(step(ai("a")), step(ai("b")))));
      return doctor(
        {
          ...ir,
          edges: [
            ...ir.edges,
            { id: "e_bad", fromNodeId: "b", fromPort: "done", toNodeId: "a", isBackEdge: false },
          ],
        },
        BASE_CAST,
        BASE_POLICY,
      );
    }
    case "orphan-back-edge": {
      const ir = await Effect.runPromise(compileGraph(seq(step(ai("a")), step(ai("b")))));
      return doctor(
        {
          ...ir,
          edges: [
            ...ir.edges,
            {
              id: "e_back",
              fromNodeId: "b",
              fromPort: "done",
              toNodeId: "a",
              isBackEdge: true,
              loopId: "missing",
            },
          ],
        },
        BASE_CAST,
        BASE_POLICY,
      );
    }
    case "invalid-loop-budget": {
      const ir = await Effect.runPromise(compileGraph(step(ai("a"))));
      return doctor(
        {
          ...ir,
          loops: {
            l: {
              id: "l",
              entryNodeIds: ["a"],
              nodeIds: ["a"],
              backEdgeIds: [],
              maxAuto: 0,
              maxHuman: 0,
              maxTotal: 1,
              stallFingerprints: 1,
              repeatOn: ["done"],
            },
          },
        },
        BASE_CAST,
        BASE_POLICY,
      );
    }
    case "unreachable-node": {
      const ir = await Effect.runPromise(compileGraph(step(ai("a"))));
      return doctor(
        { ...ir, nodes: { ...ir.nodes, dead: { ...ir.nodes.a!, id: "dead" } } },
        BASE_CAST,
        BASE_POLICY,
      );
    }
    case "unknown-port": {
      const ir = await Effect.runPromise(compileGraph(seq(step(ai("a")), step(ai("b")))));
      return doctor(
        {
          ...ir,
          edges: [
            {
              id: "e1",
              fromNodeId: "a",
              fromPort: "missing_port",
              toNodeId: "b",
              isBackEdge: false,
            },
          ],
        },
        BASE_CAST,
        BASE_POLICY,
      );
    }
    case "unknown-required-check": {
      const ir = await Effect.runPromise(
        compileGraph(seq(step(tool("t")), step(ship("s", ["unknown"])))),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "ship-par-all-ok": {
      const ir = await Effect.runPromise(
        compileGraph(
          seq(
            par({ a: step(tool("t_ok")), b: step(ai("b_ok")) }, { join: "all" }),
            step(ship("s", ["chk-t_ok"])),
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "ship-nested-par-all-ok": {
      const ir = await Effect.runPromise(
        compileGraph(
          seq(
            par(
              {
                a: par({ x: step(tool("t1")), y: step(ai("y")) }, { join: "all" }),
                b: step(tool("t2")),
              },
              { join: "all" },
            ),
            step(ship("s", ["chk-t1", "chk-t2"])),
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "ship-shadow-tool-bad": {
      const ir = await Effect.runPromise(
        compileGraph(
          seq(
            par(
              {
                a: step(ai("a")),
                obs: shadow(step(tool("t_sh"))),
              },
              { join: "all" },
            ),
            step(ship("s", ["chk-t_sh"])),
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "ship-par-partial-branch-ok": {
      const ir = await Effect.runPromise(
        compileGraph(
          seq(
            par(
              {
                a: step(tool("t1")),
                b: step(
                  tool("t_fail_only", {
                    exitCodePortMap: { "1": "fail" },
                  }),
                ),
              },
              { join: "all" },
            ),
            step(ship("s", ["chk-t1"])),
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "par-all-settled-and-quorum-exact-ok": {
      const ir = await Effect.runPromise(
        compileGraph(
          seq(
            par({ a: step(ai("a1")), b: step(ai("a2")) }, { join: "allSettled" }),
            par({ c: step(ai("c1")), d: step(ai("c2")) }, { join: "quorum", quorum: 2 }),
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "ship-par-any-bad": {
      const ir = await Effect.runPromise(
        compileGraph(
          seq(
            par({ a: step(tool("t_any")), b: step(ai("b_any")) }, { join: "any" }),
            step(ship("s", ["chk-t_any"])),
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "ship-on-branch-bad": {
      const ir = await Effect.runPromise(
        compileGraph(
          seq(
            on(step(tool("t_gate")), {
              pass: step(tool("t_branch")),
              fail: step(ai("skip")),
            }),
            step(ship("s", ["chk-t_branch"])),
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "ship-before-tool-bad": {
      const ir = await Effect.runPromise(
        compileGraph(seq(step(ship("s", ["chk-t_after"])), step(tool("t_after")))),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "parallel-write-conflict": {
      const ir = await Effect.runPromise(
        compileGraph(
          par(
            {
              x: step(ai("x", { workspace: "write_exclusive" })),
              y: step(ai("y", { workspace: "write_exclusive" })),
            },
            { join: "all" },
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "shadow-write-forbidden": {
      const ir = await Effect.runPromise(
        compileGraph(
          par(
            {
              x: step(ai("x")),
              obs: shadow(step(ai("obs", { workspace: "write_exclusive" }))),
            },
            { join: "all" },
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "shadow-exclusive-resource-conflict": {
      const ir = await Effect.runPromise(
        compileGraph(
          par(
            {
              x: step(tool("t1", { exclusiveResources: ["db"] })),
              obs: shadow(step(tool("t2", { exclusiveResources: ["db"] }))),
            },
            { join: "all" },
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "par-serial-max-concurrent-1-ok": {
      const ir = await Effect.runPromise(
        compileGraph(
          par(
            {
              x: step(ai("x", { workspace: "write_exclusive" })),
              y: step(ai("y", { workspace: "write_exclusive" })),
              t1: step(tool("t1", { exclusiveResources: ["db"] })),
              t2: step(tool("t2", { exclusiveResources: ["db"] })),
              g: step(gate("g")),
            },
            { join: "all", maxConcurrent: 1 },
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "exclusive-resource-conflict": {
      const ir = await Effect.runPromise(
        compileGraph(
          par(
            {
              x: step(tool("t1", { exclusiveResources: ["db"] })),
              y: step(tool("t2", { exclusiveResources: ["db"] })),
            },
            { join: "all" },
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "concurrent-gate-par": {
      const ir = await Effect.runPromise(
        compileGraph(par({ x: step(ai("x")), g: step(gate("g")) }, { join: "all" })),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "concurrent-map-violations": {
      const ir = await Effect.runPromise(
        compileGraph(
          map(
            { sourceId: "items" },
            seq(
              step(ai("w", { workspace: "write_exclusive" })),
              step(tool("t", { exclusiveResources: ["port"] })),
              step(gate("g")),
            ),
            { keySelectorId: "id", maxItems: 2, maxConcurrent: 2 },
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "sequential-map-ok": {
      const ir = await Effect.runPromise(
        compileGraph(
          map(
            { sourceId: "items" },
            seq(
              step(ai("w", { workspace: "write_exclusive" })),
              step(tool("t", { exclusiveResources: ["port"] })),
              step(gate("g")),
            ),
            { keySelectorId: "id", maxItems: 2, maxConcurrent: 1 },
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "concurrent-map-readonly-ok": {
      const ir = await Effect.runPromise(
        compileGraph(
          map(
            { sourceId: "items" },
            seq(step(ai("ro", { workspace: "readonly" })), step(tool("t"))),
            { keySelectorId: "id", maxItems: 2, maxConcurrent: 2 },
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "min-loop-and-single-write-par-ok": {
      const ir = await Effect.runPromise(
        compileGraph(
          par(
            {
              main: loop(
                { id: "l_min", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
                seq(
                  step(ai("w", { workspace: "write_exclusive" })),
                  step(tool("t1", { exclusiveResources: ["db"] })),
                  step(tool("t2", { exclusiveResources: ["db"] })),
                ),
                { repeatOn: ["fail"] },
              ),
              ro: step(ai("r_only", { workspace: "readonly" })),
              obs: shadow(
                seq(
                  step(ai("s_ro", { workspace: "readonly" })),
                  step(tool("s_t", { exclusiveResources: ["obs-db"] })),
                ),
              ),
            },
            { join: "all" },
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "public-api-key-ok": {
      const ir = await Effect.runPromise(compileGraph(step(ai("a"))));
      return doctor(
        ir,
        {
          "@dev": {
            vendor: "anthropic",
            cli: "claude",
            accountId: "api-a",
            model: "claude-opus",
            authProfile: "api_key",
            zdrVerified: false,
          },
        },
        { visibility: "public", requireZdr: false },
      );
    }
    case "upstream-reviewer-same-vendor-ok": {
      const ir = await Effect.runPromise(
        compileGraph(
          seq(
            step(ai("r", { station: "council_room", role: "@dev" })),
            step(ai("p", { station: "forge", role: "@dev" })),
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "vendor-independence-loop-back-edge": {
      const ir = await Effect.runPromise(
        compileGraph(
          loop(
            { id: "l_vi", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 },
            seq(
              step(ai("r", { station: "council_room", role: "@same" })),
              step(ai("p", { station: "forge", role: "@dev" })),
            ),
            { repeatOn: ["done"] },
          ),
        ),
      );
      return doctor(ir, { "@dev": BASE_CAST["@dev"]!, "@same": BASE_CAST["@dev"]! }, BASE_POLICY);
    }
    case "cyclic-fallback-ok": {
      const ir = await Effect.runPromise(compileGraph(step(ai("a"))));
      const cyc: RoleBinding & { fallback?: RoleBinding } = { ...BASE_CAST["@dev"]! };
      cyc.fallback = cyc;
      return doctor(ir, { "@dev": cyc }, BASE_POLICY);
    }
    case "missing-par-member": {
      const ir = await Effect.runPromise(compileGraph(step(ai("a"))));
      return doctor(
        {
          ...ir,
          pars: {
            p: {
              id: "p",
              join: "all",
              entryNodeIds: ["a", "ghost_par"],
              branches: [],
            },
          },
        },
        BASE_CAST,
        BASE_POLICY,
      );
    }
    case "unreachable-par-and-node": {
      const ir = await Effect.runPromise(
        compileGraph(par({ x: step(ai("x")), y: step(ai("y")) }, { join: "all" })),
      );
      return doctor(
        {
          ...ir,
          entryNodeIds: ["live"],
          nodes: { ...ir.nodes, live: ai("live") },
        },
        BASE_CAST,
        BASE_POLICY,
      );
    }
    case "vendor-independence-fallback": {
      const ir = await Effect.runPromise(
        compileGraph(
          seq(
            step(ai("p", { station: "forge", role: "@dev" })),
            step(ai("r", { station: "council_room", role: "@rev" })),
          ),
        ),
      );
      const revBinding: RoleBinding = {
        ...BASE_CAST["@rev"]!,
        fallback: { ...BASE_CAST["@dev"]!, authProfile: "api_key" },
      };
      return doctor(ir, { "@dev": BASE_CAST["@dev"]!, "@rev": revBinding }, BASE_POLICY);
    }
    case "vendor-independence-context": {
      const ir = await reviewedIr();
      const cast = { "@dev": BASE_CAST["@dev"]!, "@rev": BASE_CAST["@dev"]! };
      return doctor(ir, cast, { ...BASE_POLICY, reviewIndependence: "context" });
    }
    case "vendor-independence-context-other-rules": {
      const ir = await reviewedIr();
      const cast = { "@dev": BASE_CAST["@dev"]!, "@rev": BASE_CAST["@dev"]! };
      return doctor(ir, cast, {
        ...BASE_POLICY,
        reviewIndependence: "context",
        disallowVendors: [BASE_CAST["@dev"]!.vendor],
      });
    }
    case "vendor-independence-unknown-values": {
      const ir = await reviewedIr();
      const cast = { "@dev": BASE_CAST["@dev"]!, "@rev": BASE_CAST["@dev"]! };
      return [undefined, "vendor", "Context", "", null, true, ["context"], {}].flatMap((value) =>
        doctor(ir, cast, { ...BASE_POLICY, reviewIndependence: value as never }),
      );
    }
    case "unbound-role": {
      const ir = await Effect.runPromise(compileGraph(step(ai("a", { role: "@ghost" }))));
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "vendor-cli-mismatch": {
      const ir = await Effect.runPromise(compileGraph(step(ai("a"))));
      return doctor(ir, { "@dev": { ...BASE_CAST["@dev"]!, cli: "codex" } }, BASE_POLICY);
    }
    case "multi-sub-accounts": {
      const ir = await Effect.runPromise(compileGraph(step(ai("a"))));
      return doctor(
        ir,
        {
          "@dev": BASE_CAST["@dev"]!,
          "@dev2": { ...BASE_CAST["@dev"]!, accountId: "sub-other" },
        },
        BASE_POLICY,
      );
    }
    case "public-repo-sub": {
      const ir = await Effect.runPromise(compileGraph(step(ai("a"))));
      return doctor(ir, BASE_CAST, { visibility: "public", requireZdr: true });
    }
    case "public-repo-sub-started-by-owner": {
      const ir = await Effect.runPromise(compileGraph(step(ai("a"))));
      return doctor(ir, BASE_CAST, { visibility: "public", startedBy: "owner" });
    }
    case "public-repo-sub-started-by-owner-other-rules": {
      const ir = await Effect.runPromise(compileGraph(step(ai("a"))));
      const cast = {
        "@dev": { ...BASE_CAST["@dev"]!, zdrVerified: false },
        "@dev2": { ...BASE_CAST["@dev"]!, accountId: "sub-other" },
      };
      return doctor(ir, cast, {
        visibility: "public",
        startedBy: "owner",
        requireZdr: true,
        disallowVendors: [BASE_CAST["@dev"]!.vendor],
      });
    }
    case "public-repo-sub-started-by-unknown-values": {
      const ir = await Effect.runPromise(compileGraph(step(ai("a"))));
      const cast = { "@dev": BASE_CAST["@dev"]! };
      return [undefined, "Owner", "ci", "", null, true, ["owner"], {}].flatMap((value) =>
        doctor(ir, cast, { visibility: "public", startedBy: value as never }),
      );
    }
    case "zdr-required": {
      const ir = await Effect.runPromise(compileGraph(step(ai("a"))));
      return doctor(ir, { "@dev": { ...BASE_CAST["@dev"]!, zdrVerified: false } }, BASE_POLICY);
    }
    case "disallowed-vendor": {
      const ir = await Effect.runPromise(compileGraph(step(ai("a"))));
      return doctor(ir, BASE_CAST, { ...BASE_POLICY, disallowVendors: ["anthropic"] });
    }
    case "strict-schema-bad": {
      const ir = await Effect.runPromise(
        compileGraph(
          step(
            ai("a", {
              inputJsonSchema: { type: "object", properties: { x: { type: "string" } } },
            }),
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "strict-port-schema-bad": {
      const ir = await Effect.runPromise(
        compileGraph(
          step({
            kind: "gate",
            id: "g",
            label: "g",
            station: "control_tower",
            portJsonSchemas: { approve: { type: "object" } },
          }),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "forbidden-node-fields": {
      const ir = await Effect.runPromise(compileGraph(seq(step(ai("a")), step(gate("g")))));
      const mutated: GraphIR = {
        ...ir,
        nodes: {
          a: { ...ir.nodes.a!, secrets: ["SECRET"] } as never,
          g: { ...ir.nodes.g!, capabilities: ["github_ship"] } as never,
        },
      };
      return doctor(mutated, BASE_CAST, BASE_POLICY);
    }
    case "missing-node-refs": {
      const ir = await Effect.runPromise(compileGraph(step(ai("a"))));
      const raw: GraphIR = {
        ...ir,
        entryNodeIds: ["missing_entry"],
        edges: [
          {
            id: "e_ghost",
            fromNodeId: "ghost_from",
            fromPort: "done",
            toNodeId: "a",
            isBackEdge: false,
          },
        ],
        pars: {
          p: {
            id: "p",
            join: "all",
            entryNodeIds: ["ghost_par"],
            branches: [
              {
                name: "b",
                entryNodeIds: ["ghost_par"],
                exitNodeIds: [],
                nodeIds: ["ghost_par"],
                shadow: false,
              },
            ],
          },
        },
        maps: {
          m: {
            id: "m",
            sourceId: "s",
            keySelectorId: "k",
            maxItems: 1,
            entryNodeIds: ["ghost_map"],
            exitNodeIds: [],
            nodeIds: ["ghost_map"],
          },
        },
      };
      return doctor(raw, {}, BASE_POLICY);
    }
    case "malformed-null-containers": {
      const raw = {
        v: 1,
        entryNodeIds: null,
        nodes: null,
        edges: null,
        loops: null,
        pars: null,
        maps: null,
        graphDigest: "0",
      } as unknown as GraphIR;
      return doctor(raw, BASE_CAST, BASE_POLICY);
    }
    case "malformed-mixed-back-forward": {
      const ir = await Effect.runPromise(
        compileGraph(
          loop(
            { id: "l_mix", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 },
            step(ai("a")),
            { repeatOn: ["done"] },
          ),
        ),
      );
      return doctor(
        {
          ...ir,
          edges: [
            ...ir.edges,
            { id: "e_fwd", fromNodeId: "a", fromPort: "done", toNodeId: "a", isBackEdge: false },
          ],
        },
        BASE_CAST,
        BASE_POLICY,
      );
    }
    case "malformed-non-object-ir":
      return doctor(null as unknown as GraphIR, BASE_CAST, BASE_POLICY);
    case "malformed-nodes-and-edges": {
      const base = await Effect.runPromise(compileGraph(step(ai("ok"))));
      const ir = {
        ...base,
        nodes: {
          ok: base.nodes.ok!,
          bad_null: null,
          mismatch: { ...ai("other"), id: "mismatch_wrong" },
          no_kind: { id: "no_kind" },
          unk_kind: { id: "unk_kind", kind: "unknown_kind" },
          bad_ai: { id: "bad_ai", kind: "ai", role: 123, portJsonSchemas: {} },
          bad_tool: {
            id: "bad_tool",
            kind: "tool",
            checkId: "c",
            exitCodePortMap: { "0": 99 },
            covers: ["lint"],
          },
          bad_tool_ex: {
            id: "bad_tool_ex",
            kind: "tool",
            checkId: "c2",
            exitCodePortMap: { "0": "pass" },
            covers: ["lint"],
            exclusiveResources: 123,
          },
          bad_tool_covers: {
            id: "bad_tool_covers",
            kind: "tool",
            checkId: "c3",
            exitCodePortMap: { "0": "pass" },
            covers: "bad",
          },
          bad_tool_check_id: {
            id: "bad_tool_check_id",
            kind: "tool",
            checkId: 123,
            exitCodePortMap: { "0": "pass" },
            covers: ["lint"],
          },
          bad_gate: { id: "bad_gate", kind: "gate", portJsonSchemas: "nope" },
          bad_ship: { id: "bad_ship", kind: "ship", portJsonSchemas: {}, requiredChecks: "bad" },
        },
        edges: [
          null,
          { id: 1, fromNodeId: "ok", fromPort: "done", toNodeId: "ok", isBackEdge: false },
          { id: "e_a", fromNodeId: 1, fromPort: "done", toNodeId: "ok", isBackEdge: false },
          { id: "e_b", fromNodeId: "ok", fromPort: 1, toNodeId: "ok", isBackEdge: false },
          { id: "e_c", fromNodeId: "ok", fromPort: "done", toNodeId: 1, isBackEdge: false },
          { id: "e_d", fromNodeId: "ok", fromPort: "done", toNodeId: "ok", isBackEdge: "no" },
          {
            id: "e_to",
            fromNodeId: "ok",
            fromPort: "done",
            toNodeId: "ghost_to",
            isBackEdge: false,
          },
        ],
      } as unknown as GraphIR;
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "malformed-loop-par-map": {
      const base = await Effect.runPromise(compileGraph(step(ai("ok"))));
      const ir = {
        ...base,
        loops: {
          l0: null,
          l1: { id: "l1", entryNodeIds: [], nodeIds: ["ok"], backEdgeIds: [], repeatOn: ["done"] },
          l2: {
            id: "l2",
            entryNodeIds: ["ok"],
            nodeIds: ["ok"],
            backEdgeIds: [],
            repeatOn: ["done"],
            onExhaustedEntryNodeIds: [],
          },
          l_empty_nodes: {
            id: "l_empty_nodes",
            entryNodeIds: ["ok"],
            nodeIds: [],
            backEdgeIds: [],
            repeatOn: ["done"],
          },
        },
        pars: {
          p0: null,
          p1: { id: "p1", join: "bad", entryNodeIds: ["ok"], branches: [] },
          p2: {
            id: "p2",
            join: "quorum",
            quorum: 0,
            entryNodeIds: ["ok"],
            branches: [
              {
                name: "b",
                shadow: false,
                entryNodeIds: ["ok"],
                exitNodeIds: ["ok"],
                nodeIds: ["ok"],
              },
            ],
          },
          p_empty_entry: {
            id: "p_empty_entry",
            join: "all",
            entryNodeIds: [],
            branches: [
              {
                name: "b",
                shadow: false,
                entryNodeIds: ["ok"],
                exitNodeIds: ["ok"],
                nodeIds: ["ok"],
              },
            ],
          },
          p_max_conc: {
            id: "p_max_conc",
            join: "all",
            maxConcurrent: 0,
            entryNodeIds: ["ok"],
            branches: [
              {
                name: "b",
                shadow: false,
                entryNodeIds: ["ok"],
                exitNodeIds: ["ok"],
                nodeIds: ["ok"],
              },
            ],
          },
          p_br_null: { id: "p_br_null", join: "all", entryNodeIds: ["ok"], branches: [null] },
          p_br_name: {
            id: "p_br_name",
            join: "all",
            entryNodeIds: ["ok"],
            branches: [
              {
                name: 123,
                shadow: false,
                entryNodeIds: ["ok"],
                exitNodeIds: ["ok"],
                nodeIds: ["ok"],
              },
            ],
          },
          p_br_shadow: {
            id: "p_br_shadow",
            join: "all",
            entryNodeIds: ["ok"],
            branches: [
              {
                name: "b",
                shadow: "no",
                entryNodeIds: ["ok"],
                exitNodeIds: ["ok"],
                nodeIds: ["ok"],
              },
            ],
          },
          p_br_entry: {
            id: "p_br_entry",
            join: "all",
            entryNodeIds: ["ok"],
            branches: [
              {
                name: "b",
                shadow: false,
                entryNodeIds: [],
                exitNodeIds: ["ok"],
                nodeIds: ["ok"],
              },
            ],
          },
          p_br_exit: {
            id: "p_br_exit",
            join: "all",
            entryNodeIds: ["ok"],
            branches: [
              {
                name: "b",
                shadow: false,
                entryNodeIds: ["ok"],
                exitNodeIds: ["ghost"],
                nodeIds: ["ok"],
              },
            ],
          },
          p_br_nodes: {
            id: "p_br_nodes",
            join: "all",
            entryNodeIds: ["ok"],
            branches: [
              {
                name: "b",
                shadow: false,
                entryNodeIds: ["ok"],
                exitNodeIds: ["ok"],
                nodeIds: [],
              },
            ],
          },
          p3: {
            id: "p3",
            join: "all",
            quorum: 1,
            entryNodeIds: ["ok"],
            branches: [
              {
                name: "b",
                shadow: false,
                entryNodeIds: ["ok"],
                exitNodeIds: ["ok"],
                nodeIds: ["ok"],
              },
            ],
          },
          p4: {
            id: "p4",
            join: "quorum",
            quorum: 2,
            entryNodeIds: ["ok"],
            branches: [
              {
                name: "b",
                shadow: false,
                entryNodeIds: ["ok"],
                exitNodeIds: ["ok"],
                nodeIds: ["ok"],
              },
              { name: "s", shadow: true, entryNodeIds: ["ok"], exitNodeIds: [], nodeIds: ["ok"] },
            ],
          },
          p5: {
            id: "p5",
            join: "quorum",
            quorum: "bad",
            entryNodeIds: ["ok"],
            branches: [
              {
                name: "b",
                shadow: false,
                entryNodeIds: ["ok"],
                exitNodeIds: ["ok"],
                nodeIds: ["ok"],
              },
            ],
          },
        },
        maps: {
          m0: null,
          m1: {
            id: "m1",
            sourceId: "",
            keySelectorId: "k",
            maxItems: 1,
            entryNodeIds: ["ok"],
            exitNodeIds: ["ok"],
            nodeIds: ["ok"],
          },
          m2: {
            id: "m2",
            sourceId: "s",
            keySelectorId: "k",
            maxItems: 0,
            entryNodeIds: ["ok"],
            exitNodeIds: [],
            nodeIds: ["ok"],
          },
          m_key: {
            id: "m_key",
            sourceId: "s",
            keySelectorId: "",
            maxItems: 1,
            entryNodeIds: ["ok"],
            exitNodeIds: ["ok"],
            nodeIds: ["ok"],
          },
          m_conc: {
            id: "m_conc",
            sourceId: "s",
            keySelectorId: "k",
            maxItems: 1,
            maxConcurrent: 0,
            entryNodeIds: ["ok"],
            exitNodeIds: ["ok"],
            nodeIds: ["ok"],
          },
          m_entry: {
            id: "m_entry",
            sourceId: "s",
            keySelectorId: "k",
            maxItems: 1,
            entryNodeIds: [],
            exitNodeIds: ["ok"],
            nodeIds: ["ok"],
          },
          m_exit: {
            id: "m_exit",
            sourceId: "s",
            keySelectorId: "k",
            maxItems: 1,
            entryNodeIds: ["ok"],
            exitNodeIds: ["ghost"],
            nodeIds: ["ok"],
          },
          m_nodes: {
            id: "m_nodes",
            sourceId: "s",
            keySelectorId: "k",
            maxItems: 1,
            entryNodeIds: ["ok"],
            exitNodeIds: ["ok"],
            nodeIds: [],
          },
        },
      } as unknown as GraphIR;
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "par-sibling-seed-reachability": {
      const ir = await Effect.runPromise(compileGraph(seq(step(ai("a")), step(ai("b")))));
      return doctor(
        {
          ...ir,
          nodes: { ...ir.nodes, c: ai("c") },
          pars: {
            p_sib: {
              id: "p_sib",
              join: "all",
              entryNodeIds: ["b", "c"],
              branches: [
                {
                  name: "b",
                  entryNodeIds: ["b"],
                  exitNodeIds: ["b"],
                  nodeIds: ["b"],
                  shadow: false,
                },
                {
                  name: "c",
                  entryNodeIds: ["c"],
                  exitNodeIds: ["c"],
                  nodeIds: ["c"],
                  shadow: false,
                },
              ],
            },
          },
        },
        BASE_CAST,
        BASE_POLICY,
      );
    }
    case "ship-reverse-node-order": {
      const ir = await Effect.runPromise(
        compileGraph(
          seq(
            par(
              {
                b1: step(tool("b1a")),
                b2: seq(step(tool("b2a")), step(tool("b2b"))),
              },
              { join: "all" },
            ),
            step(ship("s", ["chk-b1a", "chk-b2a", "chk-b2b"])),
          ),
        ),
      );
      return doctor(
        {
          ...ir,
          nodes: {
            b1a: ir.nodes.b1a!,
            s: ir.nodes.s!,
            b2b: ir.nodes.b2b!,
            b2a: ir.nodes.b2a!,
          },
        },
        BASE_CAST,
        BASE_POLICY,
      );
    }
    case "ship-merge-in-degree-order": {
      const ir = await Effect.runPromise(
        compileGraph(
          seq(
            par(
              {
                p1: seq(
                  par({ x1: step(ai("x1")), x2: step(ai("x2")) }, { join: "all" }),
                  step(tool("tx")),
                ),
                p2: seq(
                  par({ y1: step(ai("y1")), y2: step(ai("y2")) }, { join: "all" }),
                  step(tool("ty")),
                ),
              },
              { join: "all" },
            ),
            step(ship("sm", ["chk-tx", "chk-ty"])),
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "ship-in-loop-with-backedge": {
      const ir = await Effect.runPromise(
        compileGraph(
          loop(
            { id: "l_ship", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 1 },
            seq(step(tool("t")), step(ship("s", ["chk-t"]))),
            { repeatOn: ["blocked"] },
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "ship-dead-edge-to-ship": {
      const ir = await Effect.runPromise(
        compileGraph(seq(step(tool("t")), step(ship("s", ["chk-t", "chk-dead"])))),
      );
      return doctor(
        {
          ...ir,
          nodes: {
            ...ir.nodes,
            dead_tool: { ...tool("dead_tool", { checkId: "chk-dead" }), checkSpecDigest: "s" },
          },
          edges: [
            ...ir.edges,
            {
              id: "e_dead",
              fromNodeId: "dead_tool",
              fromPort: "pass",
              toNodeId: "s",
              isBackEdge: false,
            },
          ],
        },
        BASE_CAST,
        BASE_POLICY,
      );
    }
    case "ship-on-tool-fail-bad": {
      const ir = await Effect.runPromise(
        compileGraph(on(step(tool("t")), { fail: step(ship("s", ["chk-t"])) })),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "cycle-with-ship-missing-check": {
      const ir = await Effect.runPromise(compileGraph(seq(step(ai("a")), step(ship("s", ["c"])))));
      return doctor(
        {
          ...ir,
          edges: [
            ...ir.edges,
            { id: "e_cyc", fromNodeId: "s", fromPort: "shipped", toNodeId: "a", isBackEdge: false },
          ],
        },
        BASE_CAST,
        BASE_POLICY,
      );
    }
    case "unreachable-ship-missing-check": {
      const ir = await Effect.runPromise(compileGraph(step(ai("a"))));
      return doctor(
        { ...ir, nodes: { ...ir.nodes, dead_ship: ship("dead_ship", ["missing"]) } },
        BASE_CAST,
        BASE_POLICY,
      );
    }
    case "unreachable-ship-satisfied-check": {
      const ir = await Effect.runPromise(compileGraph(step(tool("t"))));
      return doctor(
        { ...ir, nodes: { ...ir.nodes, dead_ship: ship("dead_ship", ["chk-t"]) } },
        BASE_CAST,
        BASE_POLICY,
      );
    }
    case "orphan-back-edge-vendor-skip": {
      const ir = await Effect.runPromise(
        compileGraph(
          seq(
            step(ai("r", { station: "council_room", role: "@dev" })),
            step(ai("p", { station: "forge", role: "@dev" })),
          ),
        ),
      );
      return doctor(
        {
          ...ir,
          edges: [
            ...ir.edges,
            {
              id: "e_orphan_vi",
              fromNodeId: "p",
              fromPort: "done",
              toNodeId: "r",
              isBackEdge: true,
              loopId: "missing",
            },
          ],
        },
        BASE_CAST,
        BASE_POLICY,
      );
    }
    case "non-object-policy": {
      const ir = await Effect.runPromise(compileGraph(step(ai("a"))));
      return doctor(ir, BASE_CAST, null as unknown as RepoPolicy);
    }
    case "unbound-producer-reviewer-path": {
      const ir = await Effect.runPromise(
        compileGraph(
          seq(
            step(ai("p1", { station: "design_room", role: "@unbound_p" })),
            step(ai("p2", { station: "forge", role: "@dev" })),
            step(ai("r1", { station: "council_room", role: "@unbound_r" })),
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "loop-on-exhausted-ok": {
      const ir = await Effect.runPromise(
        compileGraph(
          loop(
            {
              id: "l_ex_ok",
              maxAuto: 2,
              maxHuman: 0,
              maxTotal: 2,
              stallFingerprints: 1,
              onExhausted: step(ai("fallback")),
            },
            step(tool("t")),
            { repeatOn: ["fail"] },
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "map-empty-exit-ok": {
      const ir = await Effect.runPromise(
        compileGraph(
          map({ sourceId: "s" }, step(tool("mt", { exitCodePortMap: { "1": "fail" } })), {
            id: "m_ex",
            keySelectorId: "k",
            maxItems: 1,
            maxConcurrent: 1,
          }),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "ship-on-both-branches-ok": {
      const ir = await Effect.runPromise(
        compileGraph(
          seq(
            on(step(tool("tg")), {
              pass: step(tool("tp", { checkId: "chk-shared" })),
              fail: step(tool("tf", { checkId: "chk-shared" })),
            }),
            step(ship("s", ["chk-shared"])),
          ),
        ),
      );
      return doctor(ir, BASE_CAST, BASE_POLICY);
    }
    case "cycle-after-tool-with-ship-ok": {
      const ir = await Effect.runPromise(
        compileGraph(seq(step(tool("t_cyc")), step(ai("a")), step(ship("s", ["chk-t_cyc"])))),
      );
      return doctor(
        {
          ...ir,
          edges: [
            ...ir.edges,
            {
              id: "e_cyc_at",
              fromNodeId: "a",
              fromPort: "done",
              toNodeId: "t_cyc",
              isBackEdge: false,
            },
          ],
        },
        BASE_CAST,
        BASE_POLICY,
      );
    }
    case "ship-also-entry-bad": {
      const ir = await Effect.runPromise(
        compileGraph(seq(step(tool("t")), step(ship("s", ["chk-t"])))),
      );
      return doctor({ ...ir, entryNodeIds: ["t", "s"] }, BASE_CAST, BASE_POLICY);
    }
    default:
      throw new Error(`doctor case '${String(name)}' has no driver`);
  }
};

interface ExpectedDiag {
  readonly code: DoctorDiagnosticCode;
  readonly nodeId: string | null;
  readonly edgeId: string | null;
}

const d = (
  code: DoctorDiagnosticCode,
  nodeId: string | null = null,
  edgeId: string | null = null,
): ExpectedDiag => ({ code, nodeId, edgeId });

const sortDiags = (list: ReadonlyArray<ExpectedDiag>): ReadonlyArray<ExpectedDiag> =>
  [...list].toSorted((a, b) =>
    `${a.code}:${a.nodeId ?? ""}:${a.edgeId ?? ""}`.localeCompare(
      `${b.code}:${b.nodeId ?? ""}:${b.edgeId ?? ""}`,
    ),
  );

const EXPECTED_DIAGS = {
  "reference-ok": [],
  "illegal-forward-cycle": [d("ILLEGAL_CYCLE", "a")],
  "orphan-back-edge": [d("ILLEGAL_CYCLE", "b", "e_back")],
  "invalid-loop-budget": [d("INVALID_LOOP_BUDGET", "a")],
  "unreachable-node": [d("UNREACHABLE_NODE", "dead")],
  "unknown-port": [d("UNKNOWN_PORT", "a", "e1")],
  "unknown-required-check": [d("UNKNOWN_REQUIRED_CHECK", "s")],
  "ship-par-all-ok": [],
  "ship-nested-par-all-ok": [],
  "ship-shadow-tool-bad": [d("UNKNOWN_REQUIRED_CHECK", "s")],
  "ship-par-partial-branch-ok": [],
  "par-all-settled-and-quorum-exact-ok": [],
  "ship-par-any-bad": [d("UNKNOWN_REQUIRED_CHECK", "s")],
  "ship-on-branch-bad": [d("UNKNOWN_REQUIRED_CHECK", "s")],
  "ship-before-tool-bad": [d("UNKNOWN_REQUIRED_CHECK", "s")],
  "parallel-write-conflict": [d("PARALLEL_WRITE_CONFLICT", "x"), d("PARALLEL_WRITE_CONFLICT", "y")],
  "shadow-write-forbidden": [d("SHADOW_WRITE_FORBIDDEN", "obs")],
  "shadow-exclusive-resource-conflict": [
    d("EXCLUSIVE_RESOURCE_CONFLICT", "t1"),
    d("EXCLUSIVE_RESOURCE_CONFLICT", "t2"),
  ],
  "par-serial-max-concurrent-1-ok": [],
  "exclusive-resource-conflict": [
    d("EXCLUSIVE_RESOURCE_CONFLICT", "t1"),
    d("EXCLUSIVE_RESOURCE_CONFLICT", "t2"),
  ],
  "concurrent-gate-par": [d("CONCURRENT_GATE_FORBIDDEN", "g")],
  "concurrent-map-violations": [
    d("CONCURRENT_GATE_FORBIDDEN", "g"),
    d("EXCLUSIVE_RESOURCE_CONFLICT", "t"),
    d("PARALLEL_WRITE_CONFLICT", "w"),
  ],
  "sequential-map-ok": [],
  "concurrent-map-readonly-ok": [],
  "min-loop-and-single-write-par-ok": [],
  "public-api-key-ok": [],
  "upstream-reviewer-same-vendor-ok": [],
  "vendor-independence-loop-back-edge": [d("VENDOR_INDEPENDENCE_VIOLATION", "r")],
  "cyclic-fallback-ok": [],
  "missing-par-member": [d("MALFORMED_GRAPH_IR")],
  "unreachable-par-and-node": [d("UNREACHABLE_NODE", "x"), d("UNREACHABLE_NODE", "y")],
  "vendor-independence-fallback": [d("VENDOR_INDEPENDENCE_VIOLATION", "r")],
  "vendor-independence-context": [],
  "vendor-independence-context-other-rules": [d("DISALLOWED_VENDOR"), d("DISALLOWED_VENDOR")],
  "vendor-independence-unknown-values": Array.from({ length: 8 }, () =>
    d("VENDOR_INDEPENDENCE_VIOLATION", "r"),
  ),
  "unbound-role": [d("UNBOUND_ROLE", "a")],
  "vendor-cli-mismatch": [d("VENDOR_CLI_MISMATCH")],
  "multi-sub-accounts": [d("MULTIPLE_SUBSCRIPTION_ACCOUNTS")],
  "public-repo-sub": [
    d("PUBLIC_REPO_SUBSCRIPTION_FORBIDDEN"),
    d("PUBLIC_REPO_SUBSCRIPTION_FORBIDDEN"),
  ],
  "public-repo-sub-started-by-owner": [],
  "public-repo-sub-started-by-owner-other-rules": [
    d("ZDR_REQUIRED"),
    d("DISALLOWED_VENDOR"),
    d("DISALLOWED_VENDOR"),
    d("MULTIPLE_SUBSCRIPTION_ACCOUNTS"),
  ],
  "public-repo-sub-started-by-unknown-values": Array.from({ length: 8 }, () =>
    d("PUBLIC_REPO_SUBSCRIPTION_FORBIDDEN"),
  ),
  "zdr-required": [d("ZDR_REQUIRED")],
  "disallowed-vendor": [d("DISALLOWED_VENDOR")],
  "strict-schema-bad": [d("STRICT_SCHEMA_INCOMPATIBLE", "a")],
  "strict-port-schema-bad": [d("STRICT_SCHEMA_INCOMPATIBLE", "g")],
  "forbidden-node-fields": [d("FORBIDDEN_NODE_FIELD", "a"), d("FORBIDDEN_NODE_FIELD", "g")],
  "missing-node-refs": [
    d("MALFORMED_GRAPH_IR", "missing_entry"),
    d("MALFORMED_GRAPH_IR", "ghost_from", "e_ghost"),
    d("MALFORMED_GRAPH_IR"),
    d("MALFORMED_GRAPH_IR"),
    d("UNREACHABLE_NODE", "a"),
    d("UNBOUND_ROLE", "a"),
  ],
  "malformed-null-containers": [
    d("MALFORMED_GRAPH_IR"),
    d("MALFORMED_GRAPH_IR"),
    d("MALFORMED_GRAPH_IR"),
    d("MALFORMED_GRAPH_IR"),
    d("MALFORMED_GRAPH_IR"),
    d("MALFORMED_GRAPH_IR"),
  ],
  "malformed-mixed-back-forward": [d("MALFORMED_GRAPH_IR", "a", "e_fwd"), d("ILLEGAL_CYCLE", "a")],
  "malformed-non-object-ir": [d("MALFORMED_GRAPH_IR")],
  "malformed-nodes-and-edges": [
    d("MALFORMED_GRAPH_IR", "bad_null"),
    d("MALFORMED_GRAPH_IR", "mismatch"),
    d("MALFORMED_GRAPH_IR", "no_kind"),
    d("MALFORMED_GRAPH_IR", "unk_kind"),
    d("MALFORMED_GRAPH_IR", "bad_ai"),
    d("MALFORMED_GRAPH_IR", "bad_tool"),
    d("MALFORMED_GRAPH_IR", "bad_tool_ex"),
    d("MALFORMED_GRAPH_IR", "bad_tool_covers"),
    d("MALFORMED_GRAPH_IR", "bad_tool_check_id"),
    d("MALFORMED_GRAPH_IR", "bad_gate"),
    d("MALFORMED_GRAPH_IR", "bad_ship"),
    d("MALFORMED_GRAPH_IR"),
    d("MALFORMED_GRAPH_IR"),
    d("MALFORMED_GRAPH_IR"),
    d("MALFORMED_GRAPH_IR"),
    d("MALFORMED_GRAPH_IR"),
    d("MALFORMED_GRAPH_IR"),
    d("MALFORMED_GRAPH_IR", "ghost_to", "e_to"),
  ],
  "malformed-loop-par-map": Array.from({ length: 26 }, () => d("MALFORMED_GRAPH_IR")),
  "par-sibling-seed-reachability": [],
  "ship-reverse-node-order": [],
  "ship-merge-in-degree-order": [],
  "ship-in-loop-with-backedge": [],
  "ship-dead-edge-to-ship": [d("UNREACHABLE_NODE", "dead_tool"), d("UNKNOWN_REQUIRED_CHECK", "s")],
  "ship-on-tool-fail-bad": [d("UNKNOWN_REQUIRED_CHECK", "s")],
  "cycle-with-ship-missing-check": [d("ILLEGAL_CYCLE", "a"), d("UNKNOWN_REQUIRED_CHECK", "s")],
  "unreachable-ship-missing-check": [
    d("UNREACHABLE_NODE", "dead_ship"),
    d("UNKNOWN_REQUIRED_CHECK", "dead_ship"),
  ],
  "unreachable-ship-satisfied-check": [d("UNREACHABLE_NODE", "dead_ship")],
  "orphan-back-edge-vendor-skip": [d("ILLEGAL_CYCLE", "p", "e_orphan_vi")],
  "non-object-policy": [],
  "unbound-producer-reviewer-path": [d("UNBOUND_ROLE", "p1"), d("UNBOUND_ROLE", "r1")],
  "loop-on-exhausted-ok": [],
  "map-empty-exit-ok": [],
  "ship-on-both-branches-ok": [],
  // Smallest id on the cycle {t_cyc, a} (law forward-cycle-report-is-order-free, ledger W0b-N4).
  "cycle-after-tool-with-ship-ok": [d("ILLEGAL_CYCLE", "a")],
  "ship-also-entry-bad": [d("UNKNOWN_REQUIRED_CHECK", "s")],
  "prototype-key-names": [
    d("MALFORMED_GRAPH_IR", "toString"),
    d("ILLEGAL_CYCLE", "b", "e_ctor"),
    d("UNBOUND_ROLE", "a"),
  ],
  "loop-key-undefined": [d("ILLEGAL_CYCLE", "b", "e_noloop")],
  "node-required-fields": [
    d("MALFORMED_GRAPH_IR", "no_digest"),
    d("MALFORMED_GRAPH_IR", "zero_timeout"),
    d("MALFORMED_GRAPH_IR", "bad_station"),
    d("MALFORMED_GRAPH_IR", "ship_caps"),
  ],
} satisfies Readonly<Record<string, ReadonlyArray<ExpectedDiag>>>;

oracleProperty({
  id: "doctor-static-analysis",
  law: {
    statement:
      "doctor detects malformed GraphIR without throwing, illegal cycles, invalid loop budgets, unreachable nodes, unknown ports, non-guaranteed requiredChecks, parallel write conflicts, shadow write_exclusive and exclusive resource conflicts (skipping concurrency checks when par/map maxConcurrent === 1), concurrent gates, upstream-to-downstream vendor independence violations (including fallbacks and loop back-edges, guarded against cyclic fallbacks), unbound roles, vendor/cli mismatches, multiple subscription accounts per vendor, subscription on public repos (unless policy.startedBy is exactly 'owner'), missing ZDR, disallowed vendors, strict JSON schema incompatibility, and forbidden node fields.",
    authority: "M1 Phase 3 §1-2",
    limits:
      "Representative GraphIR, Cast, and RepoPolicy fixtures covering all 19 diagnostic codes.",
  },
  histories: cases,
  label: (c) => c.name,
  model: (c) => ({
    diags: sortDiags(EXPECTED_DIAGS[c.name]),
    validShape: true,
  }),
  driver: async (c, observe) => {
    try {
      const list = await runCase(c.name);
      const diags = sortDiags(
        list.map((item) => ({
          code: item.code,
          nodeId: item.nodeId ?? null,
          edgeId: item.edgeId ?? null,
        })),
      );
      const validShape = list.every((item) => item.severity === "error" && item.message.length > 0);
      observe("doctor", { diags, validShape });
    } catch (error) {
      observe("doctor", { error: String(error) });
    }
  },
  check: (_c, trace, expected) =>
    differs("doctor", "diags", valueAt(trace, "doctor"), expected) ?? pass,
  owns: ["src/ir/doctor.ts#doctor"],
});

oracleProperty({
  id: "strict-json-schema",
  law: {
    statement:
      "isStrictJsonSchema accepts schemas whose root is type:object, every subschema has a valid specifier (type/anyOf/$ref/enum/const), every object defines properties, additionalProperties:false, and required matching exact Object.keys(properties), every array defines items or non-empty prefixItems, patternProperties/oneOf/allOf/not are rejected, and $ref allows only # or existing #/$defs/<Name> / #/definitions/<Name> without sibling validation keywords or unconditional $ref cycles.",
    authority: "M1 Phase 3 §1-2 #6",
    limits: "Representative strict and non-strict JSON Schema trees.",
  },
  histories: [
    { name: "valid", schema: STRICT_OBJ, valid: true },
    {
      name: "nested-anyof-not-array",
      schema: {
        type: "object",
        properties: { x: { anyOf: "bad" } },
        required: ["x"],
        additionalProperties: false,
      },
      valid: false,
      expectedReason: "anyOf must be an array",
    },
    {
      name: "nested-anyof-empty",
      schema: {
        type: "object",
        properties: { x: { anyOf: [] } },
        required: ["x"],
        additionalProperties: false,
      },
      valid: false,
      expectedReason: "anyOf must not be empty",
    },
    {
      name: "nested-anyof-bad-child",
      schema: {
        type: "object",
        properties: { x: { anyOf: [{ type: "bogus" }] } },
        required: ["x"],
        additionalProperties: false,
      },
      valid: false,
      expectedReason: "invalid schema type 'bogus'",
    },
    {
      name: "nested-anyof-ok-then-bad-sibling",
      schema: {
        type: "object",
        properties: { x: { anyOf: [{ type: "string" }], additionalProperties: false } },
        required: ["x"],
        additionalProperties: false,
      },
      valid: false,
      expectedReason: "additionalProperties is only allowed on object schemas",
    },
    {
      name: "nested-anyof-ok",
      schema: {
        type: "object",
        properties: { x: { anyOf: [{ type: "string" }, { type: "null" }] } },
        required: ["x"],
        additionalProperties: false,
      },
      valid: true,
    },
    {
      name: "type-with-anyof",
      schema: {
        type: "object",
        properties: { x: { type: "string", anyOf: [{ type: "string" }] } },
        required: ["x"],
        additionalProperties: false,
      },
      valid: false,
      expectedReason: "type and anyOf cannot be combined",
    },
    {
      name: "empty-object-with-props-req",
      schema: { type: "object", properties: {}, required: [], additionalProperties: false },
      valid: true,
    },
    {
      name: "empty-object-no-props",
      schema: { type: "object", additionalProperties: false },
      valid: false,
      expectedReason: "properties must be an object",
    },
    {
      name: "valid-defs",
      schema: {
        type: "object",
        additionalProperties: false,
        $defs: { Sub: STRICT_OBJ },
        definitions: { Tag: { type: "string" } },
        properties: {
          sub: { $ref: "#/$defs/Sub" },
          tag: { $ref: "#/definitions/Tag" },
          xs: { type: "array", items: { type: "string" } },
          opt: { anyOf: [{ type: "string" }, { type: "null" }] },
          kind: { const: null },
        },
        required: ["sub", "tag", "xs", "opt", "kind"],
      },
      valid: true,
    },
    {
      name: "conditional-recursive-ref-valid",
      schema: {
        type: "object",
        additionalProperties: false,
        $defs: {
          Node: {
            type: "object",
            additionalProperties: false,
            properties: {
              v: { type: "string" },
              next: { anyOf: [{ $ref: "#/$defs/Node" }, { type: "null" }] },
            },
            required: ["v", "next"],
          },
        },
        properties: {
          root: { $ref: "#/$defs/Node" },
          self: { anyOf: [{ $ref: "#" }, { type: "null" }] },
        },
        required: ["root", "self"],
      },
      valid: true,
    },
    {
      name: "prefix-items-valid",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          pair: { type: "array", prefixItems: [{ type: "string" }, { type: "integer" }] },
        },
        required: ["pair"],
      },
      valid: true,
    },
    {
      name: "union-object-valid",
      schema: {
        type: "object",
        properties: {
          nested: {
            type: ["object", "null"],
            properties: { a: { type: "string" } },
            required: ["a"],
            additionalProperties: false,
          },
        },
        required: ["nested"],
        additionalProperties: false,
      },
      valid: true,
    },
    { name: "non-object-value", schema: null, valid: false },
    { name: "non-object-root", schema: { type: "string" }, valid: false },
    {
      name: "missing-additionalProperties",
      schema: { type: "object", properties: {}, required: [] },
      valid: false,
    },
    {
      name: "bad-required-type",
      schema: { type: "object", additionalProperties: false, properties: {}, required: "bad" },
      valid: false,
    },
    {
      name: "bad-properties-type",
      schema: { type: "object", additionalProperties: false, properties: "bad" },
      valid: false,
    },
    {
      name: "missing-required-key",
      schema: {
        type: "object",
        properties: { a: { type: "string" } },
        required: [],
        additionalProperties: false,
      },
      valid: false,
    },
    {
      name: "extra-required-key",
      schema: {
        type: "object",
        properties: { a: { type: "string" } },
        required: ["a", "b"],
        additionalProperties: false,
      },
      valid: false,
    },
    {
      name: "duplicate-required-key",
      schema: {
        type: "object",
        properties: { a: { type: "string" } },
        required: ["a", "a"],
        additionalProperties: false,
      },
      valid: false,
    },
    {
      name: "patternProperties",
      schema: {
        type: "object",
        properties: {},
        required: [],
        patternProperties: { "^a": { type: "string" } },
        additionalProperties: false,
      },
      valid: false,
    },
    {
      name: "disallowed-oneof",
      schema: {
        type: "object",
        properties: {},
        required: [],
        additionalProperties: false,
        oneOf: [{ type: "object", properties: {}, required: [], additionalProperties: false }],
      },
      valid: false,
    },
    {
      name: "disallowed-allof",
      schema: {
        type: "object",
        properties: {},
        required: [],
        additionalProperties: false,
        allOf: [{ type: "object", properties: {}, required: [], additionalProperties: false }],
      },
      valid: false,
    },
    {
      name: "disallowed-not",
      schema: {
        type: "object",
        properties: {},
        required: [],
        additionalProperties: false,
        not: { type: "null" },
      },
      valid: false,
    },
    {
      name: "invalid-type-name",
      schema: {
        type: "object",
        properties: { x: { type: "strng" } },
        required: ["x"],
        additionalProperties: false,
      },
      valid: false,
    },
    {
      name: "duplicate-type-array",
      schema: {
        type: "object",
        properties: { x: { type: ["string", "string"] } },
        required: ["x"],
        additionalProperties: false,
      },
      valid: false,
    },
    {
      name: "empty-type-array",
      schema: {
        type: "object",
        properties: { x: { type: [] } },
        required: ["x"],
        additionalProperties: false,
      },
      valid: false,
    },
    {
      name: "missing-specifier",
      schema: {
        type: "object",
        properties: { x: { description: "no type" } },
        required: ["x"],
        additionalProperties: false,
      },
      valid: false,
    },
    {
      name: "empty-enum",
      schema: {
        type: "object",
        properties: { x: { enum: [] } },
        required: ["x"],
        additionalProperties: false,
      },
      valid: false,
    },
    {
      name: "array-missing-items",
      schema: {
        type: "object",
        properties: { x: { type: "array" } },
        required: ["x"],
        additionalProperties: false,
      },
      valid: false,
    },
    {
      name: "array-items-false",
      schema: {
        type: "object",
        properties: { x: { type: "array", items: false } },
        required: ["x"],
        additionalProperties: false,
      },
      valid: false,
    },
    {
      name: "empty-prefix-items",
      schema: {
        type: "object",
        properties: { x: { type: "array", prefixItems: [] } },
        required: ["x"],
        additionalProperties: false,
      },
      valid: false,
    },
    {
      name: "ref-sibling-validation",
      schema: {
        type: "object",
        $defs: { S: { type: "string" } },
        properties: { x: { $ref: "#/$defs/S", type: "string" } },
        required: ["x"],
        additionalProperties: false,
      },
      valid: false,
    },
    {
      name: "ref-direct-cycle",
      schema: {
        type: "object",
        $defs: { A: { $ref: "#/$defs/A" } },
        properties: { x: { $ref: "#/$defs/A" } },
        required: ["x"],
        additionalProperties: false,
      },
      valid: false,
    },
    {
      name: "ref-mutual-cycle",
      schema: {
        type: "object",
        $defs: { A: { $ref: "#/$defs/B" }, B: { $ref: "#/$defs/A" } },
        properties: { x: { $ref: "#/$defs/A" } },
        required: ["x"],
        additionalProperties: false,
      },
      valid: false,
    },
    {
      name: "unresolved-ref",
      schema: {
        type: "object",
        properties: { x: { $ref: "#/$defs/Nope" } },
        required: ["x"],
        additionalProperties: false,
      },
      valid: false,
    },
    {
      name: "bad-defs-type",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {},
        required: [],
        $defs: "bad",
      },
      valid: false,
    },
    {
      name: "bad-anyof-type",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {},
        required: [],
        anyOf: "bad",
      },
      valid: false,
    },
    {
      name: "bad-nested-items",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { xs: { type: "array", items: { type: "object" } } },
        required: ["xs"],
      },
      valid: false,
    },
    {
      name: "bad-required-non-string",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { a: { type: "string" } },
        required: [123],
      },
      valid: false,
    },
    {
      name: "bad-empty-ref",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { x: { $ref: "#/$defs/" } },
        required: ["x"],
      },
      valid: false,
    },
    {
      name: "bad-defs-entry",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {},
        required: [],
        $defs: { Bad: { type: "object" } },
      },
      valid: false,
    },
    {
      name: "bad-anyof-entry",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {},
        required: [],
        anyOf: [{ type: "object" }],
      },
      valid: false,
    },
    {
      name: "bad-additional-obj",
      schema: {
        type: "object",
        properties: {},
        required: [],
        additionalProperties: { type: "object" },
      },
      valid: false,
    },
    {
      name: "empty-ref-with-empty-key",
      schema: {
        type: "object",
        additionalProperties: false,
        $defs: { "": { type: "string" } },
        properties: { x: { $ref: "#/$defs/" } },
        required: ["x"],
      },
      valid: false,
    },
    {
      name: "external-ref",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { x: { $ref: "https://example.com/a.json" } },
        required: ["x"],
      },
      valid: false,
    },
    {
      name: "nested-null-child",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { x: null },
        required: ["x"],
      },
      valid: false,
    },
    {
      name: "union-object-no-props",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { x: { type: ["object", "null"] } },
        required: ["x"],
      },
      valid: false,
    },
    {
      name: "bad-defs-array",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {},
        required: [],
        $defs: [],
      },
      valid: false,
    },
    {
      name: "bad-anyof-number",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {},
        required: [],
        anyOf: 42,
      },
      valid: false,
    },
    {
      name: "defs-second-entry-bad",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {},
        required: [],
        $defs: { Good: { type: "string" }, Bad: { type: "object" } },
      },
      valid: false,
    },
    {
      name: "anyof-second-entry-bad",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {},
        required: [],
        anyOf: [{ type: "string" }, { type: "object" }],
      },
      valid: false,
    },
    {
      name: "non-string-ref",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { x: { $ref: 123 } },
        required: ["x"],
      },
      valid: false,
    },
    {
      name: "bad-properties-number",
      schema: { type: "object", additionalProperties: false, properties: 123 },
      valid: false,
    },
    {
      name: "props-second-bad",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { a: { type: "string" }, b: { type: "object" } },
        required: ["a", "b"],
      },
      valid: false,
    },
    {
      name: "null-proto-schema",
      schema: Object.assign(Object.create(null), STRICT_OBJ),
      valid: true,
    },
    {
      name: "bad-type-number",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { x: { type: 42 } },
        required: ["x"],
      },
      valid: false,
    },
    {
      name: "bad-type-array-nonstring",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { x: { type: [123] } },
        required: ["x"],
      },
      valid: false,
    },
    {
      name: "non-array-enum",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { x: { enum: 42 } },
        required: ["x"],
      },
      valid: false,
    },
    {
      name: "non-object-additional-props",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { x: { type: "string", additionalProperties: false } },
        required: ["x"],
      },
      valid: false,
    },
    {
      name: "union-array-valid",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { x: { type: ["array", "null"], items: { type: "string" } } },
        required: ["x"],
      },
      valid: true,
    },
    {
      name: "valid-enum",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { x: { enum: ["a", "b"] } },
        required: ["x"],
      },
      valid: true,
    },
    {
      name: "empty-object-missing-required",
      schema: { type: "object", properties: {}, additionalProperties: false },
      valid: false,
    },
    {
      name: "defs-ref-to-null",
      schema: {
        type: "object",
        additionalProperties: false,
        $defs: { A: { $ref: "#/$defs/B" }, B: null },
        properties: { x: { $ref: "#/$defs/A" } },
        required: ["x"],
      },
      valid: false,
    },
    {
      name: "union-array-no-items",
      schema: {
        type: "object",
        additionalProperties: false,
        properties: { x: { type: ["array", "null"] } },
        required: ["x"],
      },
      valid: false,
    },
  ],
  work: { ratio: 1.05 },
  label: (c) => c.name,
  model: (c) => c.valid,
  driver: async (c, observe) => {
    try {
      const { isStrictJsonSchema } = await import("../../src/ir/doctor/strict-schema.ts");
      const err = isStrictJsonSchema(c.schema);
      const expectedReason = (c as { readonly expectedReason?: string }).expectedReason;
      if (expectedReason !== undefined) {
        observe(
          "strict",
          err !== undefined && err.includes(expectedReason) ? false : (err ?? true),
        );
      } else {
        observe("strict", err === undefined);
      }
    } catch (error) {
      observe("strict", { error: String(error) });
    }
  },
  check: (_c, trace, expected) =>
    differs("strict", "valid", valueAt(trace, "strict"), expected) ?? pass,
  owns: ["src/ir/doctor/strict-schema.ts#isStrictJsonSchema"],
});

oracleProperty({
  id: "node-shape",
  law: {
    statement:
      "doctor accepts a NodeIR only when id matches its key, label is a string, station is a known StationKind, and every kind-specific required field has its declared type (ai: executorId/executorDigest strings, @-prefixed role, known workspace, plain-object schemas, finite positive timeoutMs; tool: checkId/checkSpecDigest strings, non-empty string exitCodePortMap, string covers and exclusiveResources, finite positive timeoutMs; gate: control_tower with non-empty portJsonSchemas; ship: shipping_dock, create_pr/enqueue_merge, capabilities exactly [github_ship], string requiredChecks, plain-object portJsonSchemas), and reports MALFORMED_GRAPH_IR for that node otherwise.",
    authority: "M1 Phase 3 B7-b",
    limits: "One field set or removed per history on a known-good node of each kind.",
  },
  histories: [
    { name: "ai-ok", base: "a", set: {}, del: [], malformed: false },
    {
      name: "ai-design-room",
      base: "a",
      set: { station: "design_room" },
      del: [],
      malformed: false,
    },
    { name: "ai-lab-deep", base: "a", set: { station: "lab_deep" }, del: [], malformed: false },
    { name: "ai-council", base: "a", set: { station: "council_room" }, del: [], malformed: false },
    { name: "ai-ws-empty", base: "a", set: { workspace: "empty" }, del: [], malformed: false },
    {
      name: "ai-ws-isolated",
      base: "a",
      set: { workspace: "isolated_write" },
      del: [],
      malformed: false,
    },
    {
      name: "ai-ws-exclusive",
      base: "a",
      set: { workspace: "write_exclusive" },
      del: [],
      malformed: false,
    },
    { name: "ai-label-num", base: "a", set: { label: 1 }, del: [], malformed: true },
    { name: "ai-station-bogus", base: "a", set: { station: "garage" }, del: [], malformed: true },
    { name: "ai-no-station", base: "a", set: {}, del: ["station"], malformed: true },
    { name: "ai-executor-id-num", base: "a", set: { executorId: 1 }, del: [], malformed: true },
    { name: "ai-no-executor-digest", base: "a", set: {}, del: ["executorDigest"], malformed: true },
    { name: "ai-role-num", base: "a", set: { role: 1 }, del: [], malformed: true },
    { name: "ai-role-no-at", base: "a", set: { role: "constructor" }, del: [], malformed: true },
    { name: "ai-workspace-bad", base: "a", set: { workspace: "rw" }, del: [], malformed: true },
    { name: "ai-input-array", base: "a", set: { inputJsonSchema: [] }, del: [], malformed: true },
    { name: "ai-ports-null", base: "a", set: { portJsonSchemas: null }, del: [], malformed: true },
    { name: "ai-timeout-zero", base: "a", set: { timeoutMs: 0 }, del: [], malformed: true },
    {
      name: "ai-timeout-inf",
      base: "a",
      set: { timeoutMs: Number.POSITIVE_INFINITY },
      del: [],
      malformed: true,
    },
    { name: "ai-timeout-str", base: "a", set: { timeoutMs: "1000" }, del: [], malformed: true },
    { name: "unknown-kind", base: "a", set: { kind: "bogus" }, del: [], malformed: true },
    {
      name: "tool-ok",
      base: "t",
      set: { station: "lab_deep", exclusiveResources: ["r"], timeoutMs: 0.5 },
      del: [],
      malformed: false,
    },
    { name: "tool-check-id-num", base: "t", set: { checkId: 1 }, del: [], malformed: true },
    { name: "tool-no-digest", base: "t", set: {}, del: ["checkSpecDigest"], malformed: true },
    {
      name: "tool-exit-map-empty",
      base: "t",
      set: { exitCodePortMap: {} },
      del: [],
      malformed: true,
    },
    {
      name: "tool-exit-map-array",
      base: "t",
      set: { exitCodePortMap: ["pass"] },
      del: [],
      malformed: true,
    },
    {
      name: "tool-exit-map-num",
      base: "t",
      set: { exitCodePortMap: { "0": 1 } },
      del: [],
      malformed: true,
    },
    { name: "tool-covers-num", base: "t", set: { covers: [1] }, del: [], malformed: true },
    {
      name: "tool-exclusive-num",
      base: "t",
      set: { exclusiveResources: [1] },
      del: [],
      malformed: true,
    },
    { name: "tool-timeout-neg", base: "t", set: { timeoutMs: -1 }, del: [], malformed: true },
    { name: "tool-no-timeout", base: "t", set: {}, del: ["timeoutMs"], malformed: true },
    { name: "gate-ok", base: "g", set: {}, del: [], malformed: false },
    { name: "gate-station-forge", base: "g", set: { station: "forge" }, del: [], malformed: true },
    { name: "gate-ports-empty", base: "g", set: { portJsonSchemas: {} }, del: [], malformed: true },
    { name: "gate-no-ports", base: "g", set: {}, del: ["portJsonSchemas"], malformed: true },
    { name: "ship-ok", base: "s", set: { action: "enqueue_merge" }, del: [], malformed: false },
    { name: "ship-station-forge", base: "s", set: { station: "forge" }, del: [], malformed: true },
    { name: "ship-action-bad", base: "s", set: { action: "merge" }, del: [], malformed: true },
    {
      name: "ship-caps-string",
      base: "s",
      set: { capabilities: "github_ship" },
      del: [],
      malformed: true,
    },
    { name: "ship-caps-empty", base: "s", set: { capabilities: [] }, del: [], malformed: true },
    {
      name: "ship-caps-dup",
      base: "s",
      set: { capabilities: ["github_ship", "github_ship"] },
      del: [],
      malformed: true,
    },
    {
      name: "ship-caps-other",
      base: "s",
      set: { capabilities: ["other"] },
      del: [],
      malformed: true,
    },
    {
      name: "ship-required-num",
      base: "s",
      set: { requiredChecks: [1] },
      del: [],
      malformed: true,
    },
    { name: "ship-ports-array", base: "s", set: { portJsonSchemas: [] }, del: [], malformed: true },
  ],
  label: (c) => c.name,
  model: (c) => c.malformed,
  driver: async (c, observe) => {
    try {
      const { doctor } = await import("../../src/ir/doctor.ts");
      const { compileGraph, seq, step } = await import("../../src/ir/dsl.ts");
      const ir = await Effect.runPromise(
        compileGraph(seq(step(ai("a")), step(tool("t")), step(gate("g")), step(ship("s", [])))),
      );
      const node: Record<string, unknown> = { ...ir.nodes[c.base]!, ...c.set, id: "x" };
      for (const key of c.del) delete node[key];
      const diags = doctor(
        { ...ir, nodes: { ...ir.nodes, x: node } } as unknown as GraphIR,
        BASE_CAST,
        BASE_POLICY,
      );
      observe(
        "shape",
        diags.some((item) => item.code === "MALFORMED_GRAPH_IR" && item.nodeId === "x"),
      );
    } catch (error) {
      observe("shape", { error: String(error) });
    }
  },
  check: (_c, trace, expected) =>
    differs("shape", "malformed", valueAt(trace, "shape"), expected) ?? pass,
  owns: ["src/ir/doctor.ts#doctor"],
});
