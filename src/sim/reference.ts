import { loop, map, on, par, seq, shadow, step } from "../ir/dsl.ts";
import type { Cast, Flow, JsonSchemaObject, RepoPolicy, RoleBinding } from "../ir/types.ts";
import type { StationKind } from "../schema/types.ts";

const IO_SCHEMA: JsonSchemaObject = {
  type: "object",
  properties: { value: { type: "string" } },
  required: ["value"],
  additionalProperties: false,
};

const aiStep = (
  id: string,
  station: StationKind,
  role: `@${string}`,
  workspace: "readonly" | "write_exclusive" = "readonly",
): Flow =>
  step({
    kind: "ai",
    id,
    executorId: id,
    executorDigest: id,
    label: id,
    station,
    role,
    workspace,
    inputJsonSchema: IO_SCHEMA,
    portJsonSchemas: { done: IO_SCHEMA },
    timeoutMs: 60_000,
  });

const toolStep = (
  id: string,
  checkId: string,
  exitCodePortMap: Readonly<Record<string, string>>,
  covers: ReadonlyArray<string>,
): Flow =>
  step({
    kind: "tool",
    id,
    checkId,
    command: ["check", checkId],
    label: id,
    station: "lab_fast",
    exitCodePortMap,
    covers,
    gitMetadata: "none",
    timeoutMs: 30_000,
  });

/** Reference pipeline composed strictly from the 7 DSL combinators. */
export const referencePipeline = (() => {
  const devLoop = loop(
    { id: "dev_loop", maxAuto: 2, maxHuman: 0, maxTotal: 2, stallFingerprints: 2 },
    seq(
      aiStep("forge_impl", "forge", "@implementer", "write_exclusive"),
      toolStep("lab_check", "vp-check", { "0": "pass", "1": "fail", default: "inconclusive" }, [
        "lint",
        "typecheck",
        "test",
      ]),
    ),
    { repeatOn: ["fail"] },
  );

  const fileAudit = map(
    { sourceId: "changed_files" },
    toolStep("file_audit", "ast-audit", { "0": "pass", "1": "fail" }, ["ast"]),
    { id: "audit_map", keySelectorId: "path", maxItems: 16, maxConcurrent: 2 },
  );

  const gateReview = step({
    kind: "gate",
    id: "gate_review",
    label: "gate_review",
    station: "control_tower",
    portJsonSchemas: {
      approve: IO_SCHEMA,
      amend: IO_SCHEMA,
      pushback: IO_SCHEMA,
      reject: IO_SCHEMA,
    },
    amendMode: "reopen_gate",
  });

  const shipPr = step({
    kind: "ship",
    id: "ship_pr",
    label: "ship_pr",
    station: "shipping_dock",
    action: "create_pr",
    capabilities: ["github_ship"],
    requiredChecks: ["vp-check"],
    portJsonSchemas: { shipped: IO_SCHEMA, conflict: IO_SCHEMA, blocked: IO_SCHEMA },
  });

  const humanLoop = loop(
    { id: "human_loop", maxAuto: 2, maxHuman: 2, maxTotal: 5, stallFingerprints: 2 },
    seq(
      devLoop,
      fileAudit,
      par(
        {
          reviewerA: aiStep("review_a", "council_room", "@reviewer_a"),
          reviewerB: aiStep("review_b", "council_room", "@reviewer_b"),
        },
        { id: "review_par", join: "all" },
      ),
      gateReview,
    ),
    { repeatOn: ["pushback", "amend"] },
  );

  return seq(
    par(
      {
        a: aiStep("design_a", "design_room", "@architect_a"),
        b: aiStep("design_b", "design_room", "@architect_b"),
        obs: shadow(aiStep("design_shadow", "design_room", "@observer")),
      },
      { id: "design_par", join: "all" },
    ),
    on(humanLoop, { approve: shipPr }),
  );
})();

const sub = (
  vendor: RoleBinding["vendor"],
  cli: RoleBinding["cli"],
  model: string,
): RoleBinding => ({
  vendor,
  cli,
  accountId: `sub-${vendor}`,
  model,
  authProfile: "subscription",
  zdrVerified: true,
});

export const referenceCast: Cast = {
  "@architect_a": sub("anthropic", "claude", "claude-opus-5.5"),
  "@architect_b": sub("openai", "codex", "gpt-6.3-astra"),
  "@observer": sub("anthropic", "claude", "claude-mythos-5.2"),
  "@implementer": sub("anthropic", "claude", "claude-opus-5.5"),
  "@reviewer_a": sub("google", "agy", "gemini-4-neon"),
  "@reviewer_b": sub("cognition", "devin", "devin-3"),
};

export const referenceRepoPolicy: RepoPolicy = {
  visibility: "private",
  requireZdr: true,
};
