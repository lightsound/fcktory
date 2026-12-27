import { Effect, Result } from "effect";
import { describe, expect, it } from "vitest";
import { diffRecipes, renderWorkflowMermaid, renderWorkflowSteps } from "../../src/cli/do-flow.ts";
import {
  ai,
  check,
  implement,
  investigate,
  review,
  rounds,
  testFirst,
  tests,
  workflow,
} from "../../src/do/kit.ts";
import { decodeRecipe, recipeDigest } from "../../src/do/recipe.ts";
import type { DoRequest } from "../../src/do/request.ts";
import { mergeDoSettings, settingsWithRecipe } from "../../src/do/settings.ts";
import { buildDoSpec } from "../../src/do/spec.ts";
import type { RoleBinding } from "../../src/ir/types.ts";

/* `why`: the reason an AI was chosen for a step. For the owner alone, never for an AI. */

const agent: RoleBinding = {
  vendor: "anthropic",
  cli: "claude",
  accountId: "default",
  model: "claude-haiku-5-5",
  authProfile: "subscription",
  effort: "low",
};

const impl = (why?: (step: string) => string) => {
  const of = (step: string) => (why === undefined ? {} : { why: why(step) });
  return workflow({
    name: "mine",
    kind: "implement",
    description: "試し",
    steps: [
      testFirst({ agent, ...of("testFirst") }),
      rounds([
        implement({ agent, ...of("implement") }),
        ai({ id: "x", label: "X", instructions: "x", access: "read", agent, ...of("ai") }),
        tests(),
        review({ agents: [agent], ...of("review") }),
      ]),
    ],
    judge: { agent, ...of("judge") },
  });
};
const inv = (why?: string) =>
  workflow({
    name: "look",
    kind: "investigate",
    description: "試し",
    steps: [
      rounds([
        investigate({ agent, ...(why === undefined ? {} : { why }) }),
        check({ agent, ...(why === undefined ? {} : { why }) }),
      ]),
    ],
  });
const STEPS = ["testFirst", "implement", "ai", "review", "judge"];
const { settings, sources } = Effect.runSync(
  mergeDoSettings({ repo: { tests: [{ id: "unit", command: ["node", "--test"] }] } }),
);
const REQUEST: DoRequest = {
  request: "直して",
  flow: "implement",
  flowReason: "修正",
  criteria: ["直る"],
  start: { ask: false, reason: "小さい" },
};

describe("why an AI was chosen", () => {
  it("is part of a workflow and its digest, which stay as they were without one", () => {
    expect(JSON.stringify(implement({ agent }))).toBe(JSON.stringify({ step: "implement", agent }));
    expect(JSON.stringify(impl())).not.toContain("why");
    // Taken before `why` was there.
    expect(recipeDigest(impl())).toBe(
      "8a4d852c70292f236db0a5d09347578c09a4b258d3daa51607c98fa9d664b219",
    );
    expect(recipeDigest(inv())).toBe(
      "f9d75f625afb33d592ce1103c2b61a41ef14cf3b8cd8bc9681c4b6045c0a8106",
    );
    const told = impl((step) => `理由-${step}`);
    expect(recipeDigest(told)).not.toBe(recipeDigest(impl()));
    expect(Effect.runSync(decodeRecipe(told))).toEqual(told);
    expect(Effect.runSync(decodeRecipe(inv("速い")))).toEqual(inv("速い"));
  });

  it.each([
    ["201 letters", "あ".repeat(201)],
    ["two lines", "a\nb"],
    ["a hidden character", "a\u200bb"],
    ["nothing", " "],
  ])("is refused when it is %s", (_name, why) => {
    for (const recipe of [impl(() => why), inv(why)])
      expect(Result.isFailure(Effect.runSync(Effect.result(decodeRecipe(recipe))))).toBe(true);
    expect(
      Result.isSuccess(Effect.runSync(Effect.result(decodeRecipe(impl(() => "あ".repeat(200)))))),
    ).toBe(true);
  });

  it("is shown in the steps and the changes, not in the diagram", () => {
    const told = impl((step) => `理由-${step}`);
    const effective = settingsWithRecipe({ settings, sources }, told);
    const steps = renderWorkflowSteps(told, effective.settings, effective.sources);
    const changes = diffRecipes(undefined, told, settings).summary;
    for (const step of STEPS) {
      expect(steps).toContain(`選んだ理由: 理由-${step}`);
      expect(changes).toContain(`理由-${step}`);
    }
    expect(renderWorkflowMermaid(told, effective.settings)).not.toContain("理由-");
    const again = diffRecipes(
      told,
      impl((step) => `別-${step}`),
      settings,
    );
    for (const step of STEPS) {
      expect(again.summary).toContain(`選んだ理由: 理由-${step} → 別-${step}`);
    }
  });

  it("is shown of a step that does not run now, too", () => {
    const never = Effect.runSync(
      mergeDoSettings({ repo: { testFirst: "never", confirm: { finish: "never" } } }),
    );
    const told = impl((step) => `理由-${step}`);
    const effective = settingsWithRecipe(never, told);
    const steps = renderWorkflowSteps(told, effective.settings, effective.sources);
    for (const step of STEPS) expect(steps).toContain(`理由-${step}`);
  });

  it("is told to no AI", () => {
    const told = impl((step) => `理由-${step}`);
    const specOf = (recipe: typeof told) => {
      const effective = settingsWithRecipe({ settings, sources }, recipe);
      return JSON.stringify(buildDoSpec(effective.settings, REQUEST, "a".repeat(40), recipe));
    };
    expect(specOf(told)).toBe(specOf(impl()));
  });
});
