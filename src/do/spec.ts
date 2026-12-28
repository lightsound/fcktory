import { join } from "node:path";
import type { Effect } from "effect";
import type { CliError } from "effect/cli";
import { validateRunSpec, type RunSpecInput } from "../run/run-spec.ts";
import { candidatesOf } from "../spec/spec-parts.ts";
import type { Cast, Flow, RepoPolicy, RoleBinding } from "../ir/types.ts";
import { buildDoFlow, decideTestFirst, planMarkOf, usesBrowser, usesCommands } from "./flows.ts";
import type { Recipe } from "./kit.ts";
import {
  customStepsOf,
  fixesOf,
  lastWriterOf,
  recipeHasStep,
  resolveRecipe,
  stepAgentOf,
  withChecks,
} from "./recipe.ts";
import type { DoRequest } from "./request.ts";
import type { ResolvedDoSettings, ResolvedQuota } from "./settings.ts";
import { buildDoInstructions } from "./words.ts";

/*
 * Builds a deterministic `fcktory run --spec` JSON object from resolved `do` settings + request,
 * and validates it by reusing `validateRunSpec` directly (no duplicate validation logic).
 */

interface DoReviewSpec {
  readonly reviewers: ReadonlyArray<{ readonly role: `@${string}` }>;
  readonly verify: false | { readonly roles: ReadonlyArray<{ readonly role: `@${string}` }> };
}

interface DoSpecFile {
  readonly flow: Flow;
  readonly cast: Cast;
  readonly policy: RepoPolicy;
  readonly baseTreeSha: string;
  readonly instructions: Readonly<Record<string, string>>;
  readonly quota: ResolvedQuota;
  readonly claude?: ResolvedDoSettings["claude"];
  readonly toolchain?: ResolvedDoSettings["toolchain"];
  readonly dependencies?: ResolvedDoSettings["dependencies"];
  readonly rules?: ResolvedDoSettings["rules"];
  readonly fixes?: RunSpecInput["fixes"];
  readonly commands?: RunSpecInput["commands"];
  readonly browser?: RunSpecInput["browser"];
  readonly review?: DoReviewSpec;
}

export type { DoSpecFile };

const hasVendorOverlap = (
  producers: ReadonlyArray<RoleBinding>,
  others: ReadonlyArray<RoleBinding>,
): boolean => {
  const madeBy = new Set(producers.flatMap((p) => candidatesOf(p).map((b) => b.vendor)));
  return others.some((binding) => candidatesOf(binding).some((c) => madeBy.has(c.vendor)));
};

/**
 * Pure, deterministic spec builder: identical settings + request + recipe yield identical JSON.
 * Only a checks-only spec has `planId` in it, so that each plan runs its checks anew.
 */
export const buildDoSpec = (
  settings: ResolvedDoSettings,
  request: DoRequest,
  baseTreeSha: string,
  recipe?: Recipe,
  planId?: string,
): DoSpecFile => {
  const active = withChecks(resolveRecipe(request.flow, recipe), settings);
  if (active.kind === "checks") {
    return {
      flow: buildDoFlow(settings, request, active, planId),
      cast: {},
      policy: {
        visibility: settings.visibility ?? "public",
        startedBy: "owner",
      },
      baseTreeSha,
      instructions: {},
      quota: settings.quota,
      ...(settings.toolchain === undefined ? {} : { toolchain: settings.toolchain }),
      ...(settings.dependencies === undefined ? {} : { dependencies: settings.dependencies }),
    };
  }
  const isImpl = active.kind === "implement";
  const hasTestFirst = decideTestFirst(settings, request, active).enabled;
  const hasReview = isImpl && recipeHasStep(active, "review") && settings.agents.review.length > 0;
  const hasVerify = hasReview && settings.agents.verify.length > 0;
  const hasJudge = settings.confirm.finish === "auto";
  const customSteps = customStepsOf(active);

  const castEntries: Array<readonly [`@${string}`, RoleBinding]> = [];
  if (isImpl) {
    if (hasTestFirst) {
      castEntries.push(["@test_author", settings.agents.testAuthor]);
    }
    castEntries.push(["@dev", settings.agents.implement]);
    if (hasReview) {
      settings.agents.review.forEach((binding, i) => {
        castEntries.push([`@reviewer_${i + 1}`, binding]);
      });
      if (hasVerify) {
        settings.agents.verify.forEach((binding, i) => {
          castEntries.push([`@verifier_${i + 1}`, binding]);
        });
      }
    }
  } else {
    castEntries.push(["@investigate", settings.agents.investigate]);
    castEntries.push(["@check", settings.agents.check]);
  }
  for (const s of customSteps) {
    castEntries.push([`@step_${s.id}`, stepAgentOf(settings, s)]);
  }
  if (hasJudge) {
    castEntries.push(["@judge", settings.agents.judge]);
  }
  const cast = Object.fromEntries(castEntries) as Cast;

  // Match doctor's reviewPairs rule: any active reviewer/verifier/check/canReject/judge sharing a
  // vendor with any producer (including test_author, write steps, and design_room read steps)
  // requires reviewIndependence: "context".
  const customProducers = customSteps
    .filter((s) => s.canReject !== true)
    .map((s) => stepAgentOf(settings, s));
  const customReviewers = customSteps
    .filter((s) => s.canReject === true)
    .map((s) => stepAgentOf(settings, s));
  const producers: ReadonlyArray<RoleBinding> = isImpl
    ? [
        ...(hasTestFirst ? [settings.agents.testAuthor] : []),
        settings.agents.implement,
        ...customProducers,
      ]
    : [settings.agents.investigate, ...customProducers];
  const reviewersAndJudges: Array<RoleBinding> = isImpl
    ? [
        ...(hasReview ? settings.agents.review : []),
        ...(hasVerify ? settings.agents.verify : []),
        ...customReviewers,
        ...(hasJudge ? [settings.agents.judge] : []),
      ]
    : [settings.agents.check, ...customReviewers, ...(hasJudge ? [settings.agents.judge] : [])];
  const needsContext = hasVendorOverlap(producers, reviewersAndJudges);

  const policy: RepoPolicy = {
    visibility: settings.visibility ?? "public",
    ...(settings.protectedPaths === undefined ? {} : { protectedPaths: settings.protectedPaths }),
    ...(needsContext ? { reviewIndependence: "context" as const } : {}),
    startedBy: "owner",
  };

  const review: DoReviewSpec | undefined = hasReview
    ? {
        reviewers: settings.agents.review.map((_, i) => ({
          role: `@reviewer_${i + 1}` as `@${string}`,
        })),
        verify: hasVerify
          ? {
              roles: settings.agents.verify.map((_, i) => ({
                role: `@verifier_${i + 1}` as `@${string}`,
              })),
            }
          : false,
      }
    : undefined;

  const writer = lastWriterOf(active);
  const nodeId = writer?.step === "ai" ? `step_${writer.id}` : "impl";
  const fixes = fixesOf(active, settings).map(({ id, label, run, minutes = 5 }) => ({
    nodeId,
    id,
    label,
    command: run,
    timeoutMs: minutes * 60_000,
  }));

  const instructions = buildDoInstructions(settings, request, {
    hasReview,
    hasVerify,
    hasTestFirst,
    recipe: active,
  });
  // The words for `review` are those of each reviewer, who are executors of their own.
  const commands = (Object.keys(instructions) as Array<Parameters<typeof usesCommands>[1]>)
    .filter((id) => usesCommands(settings, id))
    .flatMap((id) =>
      id === "review" ? settings.agents.review.map((_, i) => `review_${i + 1}`) : [id],
    );

  return {
    flow: buildDoFlow(settings, request, active),
    cast,
    policy,
    baseTreeSha,
    instructions,
    quota: settings.quota,
    ...(settings.claude === undefined ? {} : { claude: settings.claude }),
    ...(settings.toolchain === undefined ? {} : { toolchain: settings.toolchain }),
    ...(settings.dependencies === undefined ? {} : { dependencies: settings.dependencies }),
    ...(settings.rules === undefined ? {} : { rules: settings.rules }),
    ...(fixes.length === 0 ? {} : { fixes }),
    ...(commands.length === 0 ? {} : { commands }),
    ...(commands.length === 0 || !usesBrowser(settings) ? {} : { browser: settings.browserKit! }),
    ...(review === undefined ? {} : { review }),
  };
};

/** `spec` as it is shown: without the mark of its plan, which means nothing to a reader. */
export const shownDoSpec = (spec: DoSpecFile, planId: string): DoSpecFile =>
  JSON.parse(
    JSON.stringify(spec, (key, value: unknown) =>
      key === "covers" && Array.isArray(value)
        ? value.filter((item) => item !== planMarkOf(planId))
        : value,
    ),
  ) as DoSpecFile;

/** Validates a built spec using the exact `fcktory run --spec` validator (`validateRunSpec`). */
export const validateDoSpec = (
  spec: DoSpecFile,
  baseDir = "/",
): Effect.Effect<RunSpecInput, CliError.UserError> =>
  validateRunSpec(spec, { file: join(baseDir, "do-spec.json") });
