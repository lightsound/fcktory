import { Effect, Schema } from "effect";
import { canonicalJson } from "../ir/dsl.ts";
import {
  expandReview,
  PREEXISTING,
  REVIEW_MARK,
  reviewInstructions,
  isReviewShut,
  isReviewWords,
  reviewPlaces,
  stepsOf,
  stepIdsOf,
  type ReviewSettings,
} from "../ir/expand-review.ts";
import { takesFindings } from "../ir/findings.ts";
import type { Cast, Flow, GraphIR } from "../ir/types.ts";
import { answersAsVerifier } from "../ir/verify.ts";
import { HIDDEN, inline, unhidden } from "../surface/name.ts";

/*
 * What `fcktory run` takes and says of reviews (docs/design/m4-council-replay.md §7): the spec's
 * settings, or a file of them, with what is left out filled in from one table.
 */

/** What a spec that does not say goes by; a run keeps what it recorded, whatever this becomes. */
const DEFAULTS = {
  /** The roles of the cast so named, or so and more after a `_`, in its order. */
  reviewers: "@reviewer",
  verifiers: "@verifier",
  /** What the name of the stronger one of a verifier ends in. */
  strong: "_strong",
  /** How many of the reviewers, each of another company, check where the cast has no verifier. */
  checking: 2,
  /** The most who review, and who check before one Gate: each is an AI started at once. */
  atOnce: 8,
  stopWhenUnchanged: 2,
  preexisting: PREEXISTING,
} as const;

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000));

/** Words for an AI that a person reads too: of several lines, with nothing in them unseen. */
const Focus = Text.check(
  Schema.makeFilter((text) =>
    HIDDEN.test(text.replace(/[\n\t]/g, ""))
      ? "a focus may have no characters that are not seen, but line breaks and tabs"
      : undefined,
  ),
);

const ReviewSpec = Schema.Struct({
  reviewers: Schema.optional(
    Schema.Array(Schema.Struct({ role: Text, focus: Schema.optional(Focus) })).check(
      Schema.isMinLength(1),
    ),
  ),
  verify: Schema.optional(
    Schema.Union([
      Schema.Literal(false),
      Schema.Struct({
        roles: Schema.Array(Schema.Struct({ role: Text, escalateTo: Schema.optional(Text) })).check(
          Schema.isMinLength(1),
        ),
      }),
    ]),
  ),
  stopWhenUnchanged: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 100 })),
  ),
  preexisting: Schema.optional(Schema.Literals(["reject", "note"])),
});
type ReviewSpec = typeof ReviewSpec.Type;

/** The settings as they are written, or why they may not be: a key unknown here is refused. */
export const decodeReview = (raw: unknown, where: string): Effect.Effect<ReviewSpec, string> =>
  Schema.decodeUnknownEffect(ReviewSpec, { onExcessProperty: "error" })(raw).pipe(
    Effect.mapError((error) =>
      `${where} is invalid: ${error.message}`.split("\n").map(unhidden).join("\n"),
    ),
  );

const isNamed = (role: string, name: string) => role === name || role.startsWith(`${name}_`);

const defaultChecks = (
  reviewers: ReviewSettings["reviewers"],
  cast: Cast,
): ReviewSettings["verify"] => {
  const named = Object.keys(cast).filter((role) => isNamed(role, DEFAULTS.verifiers));
  const light = named.filter((role) => !role.endsWith(DEFAULTS.strong));
  if (light.length > 0)
    return {
      roles: light.map((role) => {
        const escalateTo = `${role}${DEFAULTS.strong}`;
        return { role, ...(named.includes(escalateTo) ? { escalateTo } : {}) };
      }),
    };
  const byVendor = new Map<string, string>();
  for (const { role } of reviewers) {
    const { vendor } = cast[role as keyof Cast]!;
    if (!byVendor.has(vendor)) byVendor.set(vendor, role);
  }
  return { roles: [...byVendor.values()].slice(0, DEFAULTS.checking).map((role) => ({ role })) };
};

/** What the run records: what is given, and the table's word for the rest; or why it may not. */
const settle = (given: ReviewSpec, cast: Cast, hasGate: boolean): ReviewSettings | string => {
  const missing = (what: string, roles: ReadonlyArray<string | undefined>) => {
    const role = roles.find((one) => one !== undefined && !Object.hasOwn(cast, one));
    return role === undefined
      ? undefined
      : `the review's ${what} has the role ${inline(role)}, which is not in the cast`;
  };
  const checks = given.verify === undefined || given.verify === false ? [] : given.verify.roles;
  const problem =
    missing("reviewers", given.reviewers?.map(({ role }) => role) ?? []) ??
    missing(
      "verify",
      checks.map(({ role }) => role),
    ) ??
    missing(
      "verify escalateTo",
      checks.map(({ escalateTo }) => escalateTo),
    );
  if (problem !== undefined) return problem;
  if (checks.length > 0 && !hasGate)
    return "the review's verify checks right before a Gate or showsChange step, but no Gate or showsChange step comes after the review; set verify to false";
  const reviewers =
    given.reviewers ??
    Object.keys(cast)
      .filter((role) => isNamed(role, DEFAULTS.reviewers))
      .map((role) => ({ role }));
  if (reviewers.length === 0)
    return `the review has no reviewers: name them in review.reviewers, or name roles of the cast ${DEFAULTS.reviewers} or ${DEFAULTS.reviewers}_…`;
  const orphan = Object.keys(cast).find(
    (role) =>
      isNamed(role, DEFAULTS.verifiers) &&
      role.endsWith(DEFAULTS.strong) &&
      !Object.hasOwn(cast, role.slice(0, -DEFAULTS.strong.length)),
  );
  if (given.verify === undefined && hasGate && orphan !== undefined)
    return `the cast has ${inline(orphan)}, the stronger one of ${inline(orphan.slice(0, -DEFAULTS.strong.length))}, which is not in it; add that, or say who checks in review.verify`;
  const verify = given.verify ?? (hasGate ? defaultChecks(reviewers, cast) : false);
  const crowds = [
    ["reviewers", reviewers.length],
    ["verify roles", verify === false ? 0 : verify.roles.length],
  ] as const;
  const crowd = crowds.find(([, size]) => size > DEFAULTS.atOnce);
  if (crowd !== undefined)
    return `the review has ${crowd[1]} ${crowd[0]}; ${DEFAULTS.atOnce} are the most there may be, for they all start at once`;
  return {
    v: 1,
    reviewers,
    verify,
    stopWhenUnchanged: given.stopWhenUnchanged ?? DEFAULTS.stopWhenUnchanged,
    preexisting: given.preexisting ?? DEFAULTS.preexisting,
  };
};

interface Reviewed {
  readonly flow: Flow;
  readonly instructions: Readonly<Record<string, string>>;
  /** None in a flow that asks for no review. */
  readonly review?: ReviewSettings;
}

/** The flow with its review put in, and the words for it; or why the settings do not fit it. */
export const withReview = (
  spec: Pick<Reviewed, "flow" | "instructions"> & { readonly cast: Cast },
  given: ReviewSpec | undefined,
): Reviewed | string => {
  const { flow, instructions, cast } = spec;
  const { reviews, gates, shut } = reviewPlaces(flow);
  if (reviews === 0)
    return given === undefined
      ? { flow, instructions }
      : `the spec has review settings, but its flow has no ${REVIEW_MARK} to say where the review is`;
  if (reviews > 1)
    return `the spec's flow has ${REVIEW_MARK} in ${reviews} places; one is all it may have`;
  if (isReviewShut(flow))
    return `the spec's flow has ${REVIEW_MARK} in a par, a map or a shadow, where the run may go on without any review of it and nobody be told; move it out`;
  const own = stepsOf(flow).find((def) => def.kind === "ai" && isReviewWords(def.executorId));
  if (own?.kind === "ai")
    return `the step ${inline(own.id)} has the executorId ${inline(own.executorId)}, which the review's own AIs go by; give it another`;
  const review = settle(given ?? {}, cast, gates.length + shut.length > 0);
  if (typeof review === "string") return review;
  if (review.verify !== false && shut.length > 0)
    return `the Gate ${inline(shut[0]!)} is in a par, a map or a shadow, where nobody can check the findings before it opens; move it out, or set the review's verify to false`;
  const words = reviewInstructions(review, instructions);
  const taken = Object.keys(instructions).find((id) => id.includes("_") && isReviewWords(id));
  if (taken !== undefined)
    return `the spec's instructions have ${inline(taken)}, which the review writes itself; its words for all reviewers are "review", and each one's own is its focus`;
  return {
    flow: expandReview(flow, review),
    instructions: { ...instructions, ...words },
    review,
  };
};

/**
 * A step written by hand in the form of a review's or a verifier's, if there is one: nothing
 * would compare the first, nor ask the second of anything, or a Gate would open with nobody
 * having checked, and none of that would show.
 */
export const reviewByHand = (graph: GraphIR, flow: Flow): string | undefined => {
  const own = new Set(stepIdsOf(flow));
  const found = Object.values(graph.nodes).find(
    (node) =>
      node.kind === "ai" &&
      own.has(node.id) &&
      (answersAsVerifier(node) || Object.values(node.portJsonSchemas).some(takesFindings)),
  );
  return found === undefined
    ? undefined
    : `the step ${inline(found.id)} answers as a review or as one who checks a review; write ${REVIEW_MARK} in its place, and fcktory puts both in and compares what they find`;
};

/** What to say when a resumed run goes on by other settings than those given, if it does. */
export const keptReview = (
  given: ReviewSettings,
  recorded: ReviewSettings | undefined,
): Record<string, unknown> | undefined =>
  recorded !== undefined &&
  canonicalJson({ preexisting: PREEXISTING, ...recorded }) ===
    canonicalJson({ preexisting: PREEXISTING, ...given })
    ? undefined
    : { event: "review.recorded", review: recorded ?? null };
