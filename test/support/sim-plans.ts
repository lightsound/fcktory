import { loop, map, on, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import type { Cast, Flow, JsonSchemaObject, RepoPolicy, StepDef } from "../../src/ir/types.ts";

/*
 * The pipelines of the simulate oracle (test/engine/simulate.oracle.test.ts), shared with the
 * W0c engine laws so both read the same manuscripts.
 */
export const STRICT_OBJ: JsonSchemaObject = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
  additionalProperties: false,
};

export const customAi = (id: string, role: `@${string}`): StepDef => ({
  kind: "ai",
  id,
  executorId: `exec-${id}`,
  executorDigest: `dig-${id}`,
  label: id,
  station: "forge",
  role,
  workspace: "write_exclusive",
  inputJsonSchema: STRICT_OBJ,
  portJsonSchemas: { done: STRICT_OBJ },
  timeoutMs: 10_000,
});

export const customTool = (id: string, checkId: string): StepDef => ({
  kind: "tool",
  id,
  checkId,
  command: ["check", `spec-${checkId}`],
  label: id,
  station: "lab_fast",
  exitCodePortMap: { "0": "pass", "1": "fail" },
  covers: ["lint"],
  timeoutMs: 10_000,
});

const customShip = (id: string, requiredChecks: ReadonlyArray<string>): StepDef => ({
  kind: "ship",
  id,
  label: id,
  station: "shipping_dock",
  action: "create_pr",
  capabilities: ["github_ship"],
  requiredChecks,
  portJsonSchemas: { shipped: STRICT_OBJ, conflict: STRICT_OBJ, blocked: STRICT_OBJ },
});

export const NON_ANTHROPIC_CAST: Cast = {
  "@codex_dev": {
    vendor: "openai",
    cli: "codex",
    accountId: "sub-openai",
    model: "gpt-6.3-astra",
    authProfile: "subscription",
    zdrVerified: true,
  },
};

export interface SimPlan {
  readonly name:
    | "happy-path"
    | "consecutive-default-runs"
    | "non-anthropic-cast"
    | "standalone-tool"
    | "loop-on-exhausted"
    | "loop-exhausted-no-handler"
    | "ship-blocked-fails"
    | "public-repo-blocked"
    | "invalid-pipeline"
    | "rich-schema-and-custom-port"
    | "shadow-and-par-variants"
    | "gate-variants"
    | "loop-around-par-tiebreak"
    | "unwired-failure-tool"
    | "empty-ports-error"
    | "map-tool-only"
    | "round2-same-check-recorded"
    | "unreached-ship-on-fail-branch"
    | "par-all-unhandled-fail-halts";
}

export interface SimPlanInput {
  readonly runId?: string;
  readonly pipeline?: Flow;
  readonly cast?: Cast;
  readonly policy?: RepoPolicy;
}

/** The simulatePipeline options of a plan. */
export const simPlanInput = (name: SimPlan["name"]): SimPlanInput => {
  switch (name) {
    case "consecutive-default-runs":
      return {};
    case "ship-blocked-fails":
      return {
        runId: "sim-blocked-1",
        pipeline: seq(step(customTool("t_blk", "chk-blk")), step(customShip("s_blk", ["chk-blk"]))),
        cast: {},
        policy: { visibility: "private" },
      };
    case "happy-path":
      return { runId: "sim-run-1" };
    case "non-anthropic-cast":
      return {
        runId: "sim-custom-cast",
        pipeline: seq(step(customAi("ai_oai", "@codex_dev")), step(customTool("t_oai", "chk-oai"))),
        cast: NON_ANTHROPIC_CAST,
        policy: { visibility: "private" as const, requireZdr: true },
      };
    case "standalone-tool":
      return {
        runId: "sim-solo-tool",
        pipeline: step(customTool("solo_t", "chk-solo")),
        cast: {},
        policy: { visibility: "private" as const },
      };
    case "loop-on-exhausted": {
      const failTool: StepDef = {
        kind: "tool",
        id: "t_lex",
        checkId: "chk-lex",
        command: ["check", "s-lex"],
        label: "t_lex",
        station: "lab_fast",
        exitCodePortMap: { "1": "fail" },
        covers: ["lint"],
        timeoutMs: 10_000,
      };
      const failTool2: StepDef = {
        ...failTool,
        id: "t_lex2",
        checkId: "chk-lex2",
      };
      return {
        runId: "sim-loop-ex",
        pipeline: seq(
          loop(
            {
              id: "l_ex",
              maxAuto: 2,
              maxHuman: 0,
              maxTotal: 5,
              stallFingerprints: 1,
              onExhausted: step(customAi("ex_node", "@codex_dev")),
            },
            step(failTool),
            { repeatOn: ["fail"] },
          ),
          loop(
            {
              id: "l_tot",
              maxAuto: 2,
              maxHuman: 1,
              maxTotal: 2,
              stallFingerprints: 1,
              onExhausted: step(customTool("t_after_ex", "chk-after")),
            },
            seq(
              step({
                kind: "gate",
                id: "g_tot",
                label: "g_tot",
                station: "control_tower",
                portJsonSchemas: { approve: STRICT_OBJ, pushback: STRICT_OBJ },
              }),
              step(customTool("t_maybe", "chk-may")),
              step(failTool2),
            ),
            { repeatOn: ["fail", "pushback"] },
          ),
        ),
        cast: NON_ANTHROPIC_CAST,
        policy: { visibility: "private" as const, requireZdr: true },
      };
    }
    case "loop-exhausted-no-handler":
      return {
        runId: "sim-loop-fail",
        pipeline: loop(
          { id: "l_fail", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
          step(customAi("body_fail", "@codex_dev")),
          { repeatOn: ["done"] },
        ),
        cast: NON_ANTHROPIC_CAST,
        policy: { visibility: "private" as const, requireZdr: true },
      };
    case "public-repo-blocked":
      return { runId: "sim-oracle-bad", policy: { visibility: "public" as const } };
    case "invalid-pipeline":
      return {
        pipeline: step({
          kind: "ai",
          id: "bad",
          executorId: "e",
          executorDigest: "d",
          label: "bad",
          station: "forge",
          role: "@implementer",
          workspace: "readonly",
          inputJsonSchema: { type: "object" },
          portJsonSchemas: { done: { type: "object" } },
          timeoutMs: 1000,
          secrets: ["LEAK"],
        } as never),
      };
    case "rich-schema-and-custom-port": {
      let deepSchema: Record<string, unknown> = { type: "string" };
      for (let i = 0; i < 3; i += 1) {
        deepSchema = {
          type: "object",
          properties: { next: deepSchema },
          required: ["next"],
          additionalProperties: false,
        };
      }
      const richPort: JsonSchemaObject = {
        type: "object",
        $defs: {
          Sub: {
            type: "object",
            properties: { v: { type: "integer" } },
            required: ["v"],
            additionalProperties: false,
          },
        },
        properties: {
          value: { type: "string" },
          sub: { $ref: "#/$defs/Sub" },
          selfOpt: { anyOf: [{ type: "null" }, { $ref: "#/$defs/Sub" }] },
          onlyNullAny: { anyOf: [{ type: "null" }] },
          mode: { const: "auto" },
          kind: { enum: ["fast", "deep"] },
          pair: {
            type: "array",
            prefixItems: [{ type: "number" }, { type: "boolean" }],
          },
          list: { type: "array", items: { type: "string" } },
          emptyVal: { type: "null" },
          onlyNullArr: { type: ["null"] },
          optStr: { type: ["null", "string"] },
          deep: deepSchema as unknown as JsonSchemaObject,
        },
        required: [
          "value",
          "sub",
          "selfOpt",
          "onlyNullAny",
          "mode",
          "kind",
          "pair",
          "list",
          "emptyVal",
          "onlyNullArr",
          "optStr",
          "deep",
        ],
        additionalProperties: false,
      };
      return {
        runId: "sim-rich-1",
        pipeline: seq(
          step({
            kind: "ai",
            id: "ai_rich",
            executorId: "exec-rich",
            executorDigest: "d",
            label: "ai_rich",
            station: "forge",
            role: "@codex_dev",
            workspace: "readonly",
            inputJsonSchema: STRICT_OBJ,
            portJsonSchemas: { fail: STRICT_OBJ, proceed: richPort },
            timeoutMs: 10_000,
          }),
          loop(
            {
              id: "l_inc",
              maxAuto: 2,
              maxHuman: 0,
              maxTotal: 2,
              stallFingerprints: 1,
            },
            step({
              kind: "tool",
              id: "t_inc",
              checkId: "chk-inc",
              command: ["check", "s-inc"],
              label: "t_inc",
              station: "lab_fast",
              // W0c stage 4 (B-B12, D3): a loop no longer repeats on inconclusive, which now
              // stops the run; the check first fails and the loop repeats on that.
              exitCodePortMap: { "0": "pass", "1": "fail" },
              covers: ["lint"],
              timeoutMs: 10_000,
            }),
            { repeatOn: ["fail"] },
          ),
          step({
            kind: "tool",
            id: "t_custom_port",
            checkId: "chk-cp",
            command: ["check", "s-cp"],
            label: "t_custom_port",
            station: "lab_fast",
            // W0c stage 8 (D3): a tool's ports are pass, fail and inconclusive only.
            exitCodePortMap: { "1": "fail", "2": "pass" },
            covers: ["lint"],
            timeoutMs: 10_000,
          }),
          on(
            step({
              kind: "ai",
              id: "ai_pref",
              executorId: "exec-pref",
              executorDigest: "d",
              label: "ai_pref",
              station: "forge",
              role: "@codex_dev",
              workspace: "readonly",
              inputJsonSchema: STRICT_OBJ,
              portJsonSchemas: { custom_first: STRICT_OBJ, pass: STRICT_OBJ },
              timeoutMs: 10_000,
            }),
            {
              pass: step({
                kind: "tool",
                id: "t_pref_ok",
                checkId: "chk-pref",
                command: ["check", "s-pref"],
                label: "t_pref_ok",
                station: "lab_fast",
                exitCodePortMap: { "0": "pass" },
                covers: ["lint"],
                timeoutMs: 10_000,
              }),
            },
          ),
        ),
        cast: NON_ANTHROPIC_CAST,
        policy: {
          visibility: "private" as const,
          requireZdr: undefined,
          disallowVendors: ["anthropic" as const],
        },
      };
    }
    case "shadow-and-par-variants": {
      const failOnlyTool: StepDef = {
        kind: "tool",
        id: "t_fail_only",
        checkId: "chk-fo",
        command: ["check", "s-fo"],
        label: "t_fail_only",
        station: "lab_fast",
        exitCodePortMap: { "1": "fail" },
        covers: ["lint"],
        timeoutMs: 10_000,
      };
      const roAi = (id: string): StepDef => ({
        ...(customAi(id, "@codex_dev") as Extract<StepDef, { readonly kind: "ai" }>),
        workspace: "readonly",
      });
      return {
        runId: "sim-shadow-par",
        pipeline: seq(
          step(customAi("lead_a", "@codex_dev")),
          shadow(step(roAi("mid_obs"))),
          on(
            par(
              {
                a: step(failOnlyTool),
                b: step(customAi("par_b", "@codex_dev")),
              },
              { id: "p_halt", join: "all" },
            ),
            {
              fail: step(customAi("recover", "@codex_dev")),
              done: step(customAi("wrong_done", "@codex_dev")),
            },
          ),
          on(
            par(
              {
                qf: step({ ...failOnlyTool, id: "t_q_fail", checkId: "chk-qf" }),
                ok: step(roAi("q_ok")),
                obs: shadow(step({ ...failOnlyTool, id: "q_obs", checkId: "chk-qobs" })),
              },
              { id: "p_quorum", join: "quorum", quorum: 1 },
            ),
            { done: step(roAi("after_quorum")) },
          ),
          par(
            {
              main: step(roAi("sh_main")),
              obs: shadow(step({ ...failOnlyTool, id: "sh_fail_obs", checkId: "chk-shfail" })),
            },
            { id: "p_sh_fail", join: "all" },
          ),
          map(
            { sourceId: "s" },
            seq(
              loop(
                {
                  id: "l_in_m",
                  maxAuto: 1,
                  maxHuman: 0,
                  maxTotal: 1,
                  stallFingerprints: 1,
                },
                step(customTool("lim_t", "chk-lim")),
                { repeatOn: ["fail"] },
              ),
              par(
                { mp1: step(roAi("mp1")), mp2: step(roAi("mp2")) },
                { id: "par_mp", join: "all" },
              ),
              step(roAi("mp_tail")),
            ),
            { id: "m_big", keySelectorId: "k", maxItems: 1 },
          ),
          par(
            {
              b: seq(
                map({ sourceId: "s" }, step(roAi("pm_item")), {
                  id: "m_in_par",
                  keySelectorId: "k",
                  maxItems: 1,
                }),
                step(roAi("pm_tail")),
              ),
            },
            { id: "p_big", join: "all" },
          ),
          on(seq(step(roAi("on_a")), shadow(step(roAi("on_obs")))), {
            done: step(roAi("on_next")),
          }),
          shadow(step(roAi("tail_obs"))),
        ),
        cast: NON_ANTHROPIC_CAST,
        policy: { visibility: "private" as const, requireZdr: true },
      };
    }
    case "gate-variants":
      return {
        runId: "sim-gates",
        pipeline: seq(
          on(
            step({
              kind: "gate",
              id: "g_solo",
              label: "g_solo",
              station: "control_tower",
              portJsonSchemas: { reject: STRICT_OBJ, confirm: STRICT_OBJ },
            }),
            {
              confirm: step({
                kind: "gate",
                id: "g_pb_cap",
                label: "g_pb_cap",
                station: "control_tower",
                portJsonSchemas: { approve: STRICT_OBJ, pushback: STRICT_OBJ },
              }),
            },
          ),
          loop(
            {
              id: "lg_cap_h",
              maxAuto: 1,
              maxHuman: 1,
              maxTotal: 4,
              stallFingerprints: 1,
            },
            step({
              kind: "gate",
              id: "g_cap_h",
              label: "g_cap_h",
              station: "control_tower",
              portJsonSchemas: {
                approve: STRICT_OBJ,
                pushback: STRICT_OBJ,
                amend: STRICT_OBJ,
              },
            }),
            { repeatOn: ["pushback", "amend"] },
          ),
          loop(
            {
              id: "lg_cap_t",
              maxAuto: 1,
              maxHuman: 2,
              maxTotal: 2,
              stallFingerprints: 1,
            },
            step({
              kind: "gate",
              id: "g_cap_t",
              label: "g_cap_t",
              station: "control_tower",
              portJsonSchemas: {
                approve: STRICT_OBJ,
                pushback: STRICT_OBJ,
                amend: STRICT_OBJ,
              },
            }),
            { repeatOn: ["pushback", "amend"] },
          ),
          loop(
            {
              id: "lg_pb_am3",
              maxAuto: 1,
              maxHuman: 3,
              maxTotal: 4,
              stallFingerprints: 1,
            },
            par(
              {
                g: step({
                  kind: "gate",
                  id: "g_pb_am3",
                  label: "g_pb_am3",
                  station: "control_tower",
                  portJsonSchemas: {
                    approve: STRICT_OBJ,
                    pushback: STRICT_OBJ,
                    amend: STRICT_OBJ,
                  },
                }),
              },
              { id: "p_in_loop", join: "all", maxConcurrent: 1 },
            ),
            { repeatOn: ["pushback", "amend"] },
          ),
          loop(
            {
              id: "lg_am2",
              maxAuto: 1,
              maxHuman: 2,
              maxTotal: 3,
              stallFingerprints: 1,
            },
            step({
              kind: "gate",
              id: "g_am2",
              label: "g_am2",
              station: "control_tower",
              portJsonSchemas: {
                approve: STRICT_OBJ,
                amend: STRICT_OBJ,
                pushback: STRICT_OBJ,
              },
            }),
            { repeatOn: ["amend"] },
          ),
          loop(
            {
              id: "lg_out",
              maxAuto: 1,
              maxHuman: 2,
              maxTotal: 3,
              stallFingerprints: 1,
            },
            seq(
              loop(
                {
                  id: "lg_in",
                  maxAuto: 1,
                  maxHuman: 2,
                  maxTotal: 3,
                  stallFingerprints: 1,
                },
                step({
                  kind: "gate",
                  id: "g_in",
                  label: "g_in",
                  station: "control_tower",
                  portJsonSchemas: {
                    approve: STRICT_OBJ,
                    pushback: STRICT_OBJ,
                    amend: STRICT_OBJ,
                  },
                }),
                { repeatOn: ["pushback"] },
              ),
              step({
                kind: "gate",
                id: "g_after_in",
                label: "g_after_in",
                station: "control_tower",
                portJsonSchemas: { approve: STRICT_OBJ },
              }),
            ),
            { repeatOn: ["amend"] },
          ),
          seq(
            step({
              kind: "gate",
              id: "g_app",
              label: "g_app",
              station: "control_tower",
              portJsonSchemas: { approve: STRICT_OBJ },
            }),
            on(
              step({
                kind: "gate",
                id: "g_conf",
                label: "g_conf",
                station: "control_tower",
                portJsonSchemas: { reject: STRICT_OBJ, confirm: STRICT_OBJ },
              }),
              {
                confirm: seq(
                  step({
                    kind: "gate",
                    id: "g_final",
                    label: "g_final",
                    station: "control_tower",
                    portJsonSchemas: { approve: STRICT_OBJ },
                  }),
                  step(customShip("s_gate_blk", [])),
                ),
              },
            ),
          ),
          loop(
            {
              id: "l_two",
              maxAuto: 1,
              maxHuman: 2,
              maxTotal: 3,
              stallFingerprints: 1,
            },
            seq(
              on(
                step({
                  kind: "gate",
                  id: "g_no_pb",
                  label: "g_no_pb",
                  station: "control_tower",
                  portJsonSchemas: { approve: STRICT_OBJ, revise: STRICT_OBJ },
                }),
                {
                  revise: step({
                    kind: "gate",
                    id: "g_pb_alt",
                    label: "g_pb_alt",
                    station: "control_tower",
                    portJsonSchemas: { approve: STRICT_OBJ },
                  }),
                },
              ),
              step({
                kind: "gate",
                id: "g_with_pb",
                label: "g_with_pb",
                station: "control_tower",
                portJsonSchemas: { approve: STRICT_OBJ, pushback: STRICT_OBJ },
              }),
            ),
            { repeatOn: ["pushback"] },
          ),
        ),
        cast: {},
        policy: { visibility: "private" as const },
      };
    case "loop-around-par-tiebreak":
      return {
        runId: "sim-tiebreak",
        pipeline: loop(
          {
            id: "l_tie",
            maxAuto: 1,
            maxHuman: 0,
            maxTotal: 1,
            stallFingerprints: 1,
            onExhausted: map(
              { sourceId: "items" },
              step({
                ...(customAi("ex_node", "@codex_dev") as Extract<StepDef, { readonly kind: "ai" }>),
                workspace: "readonly",
              }),
              { keySelectorId: "id", maxItems: 1 },
            ),
          },
          par(
            {
              a: loop(
                {
                  id: "l_sub",
                  maxAuto: 1,
                  maxHuman: 0,
                  maxTotal: 1,
                  stallFingerprints: 1,
                },
                step({
                  ...(customAi("lp_a", "@codex_dev") as Extract<StepDef, { readonly kind: "ai" }>),
                  portJsonSchemas: { done: STRICT_OBJ, fail: STRICT_OBJ },
                }),
                { repeatOn: ["fail"] },
              ),
              b: step({
                ...(customAi("lp_b", "@codex_dev") as Extract<StepDef, { readonly kind: "ai" }>),
                workspace: "readonly",
              }),
            },
            { join: "all" },
          ),
          { repeatOn: ["done"] },
        ),
        cast: NON_ANTHROPIC_CAST,
        policy: { visibility: "private" as const, requireZdr: true },
      };
    case "unwired-failure-tool":
      return {
        runId: "sim-unwired-fail",
        pipeline: step({
          kind: "tool",
          id: "t_unwired",
          checkId: "chk-uw",
          command: ["check", "s-uw"],
          label: "t_unwired",
          station: "lab_fast",
          exitCodePortMap: { "1": "fail" },
          covers: ["lint"],
          timeoutMs: 10_000,
        }),
        cast: {},
        policy: { visibility: "private" as const },
      };
    case "empty-ports-error":
      return {
        runId: "sim-empty-ports",
        pipeline: step({
          kind: "ai",
          id: "ai_empty",
          executorId: "exec-empty",
          executorDigest: "d",
          label: "ai_empty",
          station: "forge",
          role: "@codex_dev",
          workspace: "readonly",
          inputJsonSchema: STRICT_OBJ,
          portJsonSchemas: {},
          timeoutMs: 10_000,
        }),
        cast: NON_ANTHROPIC_CAST,
        policy: { visibility: "private" as const, requireZdr: true },
      };
    case "map-tool-only":
      return {
        runId: "sim-map-only",
        pipeline: map({ sourceId: "s" }, step(customTool("mt_only", "chk-mt")), {
          keySelectorId: "k",
          maxItems: 1,
        }),
        cast: {},
        policy: { visibility: "private" as const },
      };
    case "round2-same-check-recorded":
      return {
        runId: "sim-r2-same",
        pipeline: loop(
          { id: "l_r2", maxAuto: 1, maxHuman: 2, maxTotal: 4, stallFingerprints: 1 },
          seq(
            step(customAi("ai_r2", "@codex_dev")),
            step(customTool("t_r2a", "chk-r2")),
            step(customTool("t_r2b", "chk-r2")),
            step({
              kind: "gate",
              id: "g_r2",
              label: "g_r2",
              station: "control_tower",
              portJsonSchemas: { approve: STRICT_OBJ, pushback: STRICT_OBJ },
            }),
          ),
          { repeatOn: ["pushback"] },
        ),
        cast: NON_ANTHROPIC_CAST,
        policy: { visibility: "private" as const, requireZdr: true },
      };
    case "unreached-ship-on-fail-branch":
      return {
        runId: "sim-unreached-ship",
        pipeline: on(
          step({
            ...(customAi("a_only", "@codex_dev") as Extract<StepDef, { readonly kind: "ai" }>),
            portJsonSchemas: { done: STRICT_OBJ, fail: STRICT_OBJ },
          }),
          {
            fail: step(customShip("s_dead", [])),
          },
        ),
        cast: NON_ANTHROPIC_CAST,
        policy: { visibility: "private" as const, requireZdr: true },
      };
    case "par-all-unhandled-fail-halts":
      return {
        runId: "sim-par-halt-uw",
        pipeline: seq(
          par(
            {
              a: step({
                kind: "tool",
                id: "t_uw_halt",
                checkId: "chk-uwh",
                command: ["check", "s-uwh"],
                label: "t_uw_halt",
                station: "lab_fast",
                exitCodePortMap: { "1": "fail" },
                covers: ["lint"],
                timeoutMs: 10_000,
              }),
              b: step(customAi("b_uw_halt", "@codex_dev")),
            },
            { id: "p_uw_halt", join: "all" },
          ),
          step(customAi("after_uw_halt", "@codex_dev")),
        ),
        cast: NON_ANTHROPIC_CAST,
        policy: { visibility: "private" as const, requireZdr: true },
      };
  }
};
