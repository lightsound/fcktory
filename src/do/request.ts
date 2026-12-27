import { Effect, Schema } from "effect";
import type { CliError } from "effect/cli";
import { parseSpec, refuse } from "../spec/spec-parts.ts";
import { inline, unhidden } from "../surface/name.ts";
import {
  decodeSettingsLayer,
  TestSpecSchema,
  type DoTestSpec,
  type OverrideSettings,
} from "./settings.ts";

/*
 * Strict validator for the structured JSON handed to `fcktory do plan` by the chat AI.
 * Keeps the owner's raw request intact while refusing unknown keys and unbounded strings.
 */

export type DoWorkflow = "implement" | "investigate" | "checks";

const nonBlankText = (max: number, label: string) =>
  Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(max),
    Schema.makeFilter((s) => (s.trim().length > 0 ? undefined : `${label} must not be blank`)),
  );

const StartDecisionSchema = Schema.Struct({
  ask: Schema.Boolean,
  reason: nonBlankText(1_000, "start.reason"),
});

const TestFirstDecisionSchema = Schema.Struct({
  write: Schema.Boolean,
  reason: nonBlankText(1_000, "testFirst.reason"),
});

const TestCandidatesSchema = Schema.Array(TestSpecSchema).check(
  Schema.isMaxLength(12),
  Schema.makeFilter((tests) =>
    new Set(tests.map((t) => t.id)).size === tests.length
      ? undefined
      : "testCandidates may not contain duplicate ids",
  ),
);

const RawDoRequestSchema = Schema.Struct({
  request: nonBlankText(20_000, "request"),
  flow: Schema.Literals(["implement", "investigate", "checks"]),
  flowReason: Schema.optional(nonBlankText(1_000, "flowReason")),
  criteria: Schema.optional(
    Schema.Array(nonBlankText(2_000, "criterion")).check(Schema.isMaxLength(30)),
  ),
  start: Schema.optional(StartDecisionSchema),
  testFirst: Schema.optional(TestFirstDecisionSchema),
  overrides: Schema.optional(Schema.Unknown),
  testCandidates: Schema.optional(TestCandidatesSchema),
});

const RawDoPlanRequestSchema = Schema.Struct({
  request: nonBlankText(20_000, "request"),
  flow: nonBlankText(40, "flow"),
  flowReason: Schema.optional(nonBlankText(1_000, "flowReason")),
  criteria: Schema.optional(
    Schema.Array(nonBlankText(2_000, "criterion")).check(Schema.isMaxLength(30)),
  ),
  start: Schema.optional(StartDecisionSchema),
  testFirst: Schema.optional(TestFirstDecisionSchema),
  overrides: Schema.optional(Schema.Unknown),
  testCandidates: Schema.optional(TestCandidatesSchema),
});

export interface DoRequest {
  readonly request: string;
  readonly flow: DoWorkflow;
  readonly flowReason: string;
  readonly criteria: ReadonlyArray<string>;
  readonly start: { readonly ask: boolean; readonly reason: string };
  readonly testFirst?: { readonly write: boolean; readonly reason: string };
  readonly overrides?: OverrideSettings;
  readonly testCandidates?: ReadonlyArray<DoTestSpec>;
}

/** Input request for `fcktory do plan`: `flow` may also name a registered custom workflow. */
interface DoPlanRequest {
  readonly request: string;
  readonly flow: string;
  readonly flowReason?: string;
  readonly criteria?: ReadonlyArray<string>;
  readonly start?: { readonly ask: boolean; readonly reason: string };
  readonly testFirst?: { readonly write: boolean; readonly reason: string };
  readonly overrides?: OverrideSettings;
  readonly testCandidates?: ReadonlyArray<DoTestSpec>;
}

/** Resolves a `DoPlanRequest` against its workflow kind, enforcing AI fields for implement/investigate. */
export const finalizeDoRequest = (
  raw: DoPlanRequest,
  kind: DoWorkflow,
  fallbackReason: string,
  where = "request",
): Effect.Effect<DoRequest, CliError.UserError> =>
  Effect.gen(function* () {
    if (kind === "checks") {
      return {
        request: raw.request,
        flow: "checks",
        flowReason: raw.flowReason ?? fallbackReason,
        criteria: raw.criteria ?? [],
        start: raw.start ?? { ask: false, reason: "検査だけの工程のため確認不要" },
        ...(raw.overrides === undefined ? {} : { overrides: raw.overrides }),
        ...(raw.testCandidates === undefined ? {} : { testCandidates: raw.testCandidates }),
      };
    }
    if (raw.flowReason === undefined) {
      return yield* refuse(`${inline(where)} is invalid: flowReason is required for ${kind}`);
    }
    if (raw.criteria === undefined || raw.criteria.length === 0) {
      return yield* refuse(
        `${inline(where)} is invalid: criteria must contain at least 1 item for ${kind}`,
      );
    }
    if (raw.start === undefined) {
      return yield* refuse(`${inline(where)} is invalid: start is required for ${kind}`);
    }
    return {
      request: raw.request,
      flow: kind,
      flowReason: raw.flowReason,
      criteria: raw.criteria,
      start: raw.start,
      ...(raw.testFirst === undefined ? {} : { testFirst: raw.testFirst }),
      ...(raw.overrides === undefined ? {} : { overrides: raw.overrides }),
      ...(raw.testCandidates === undefined ? {} : { testCandidates: raw.testCandidates }),
    };
  });

/** Decodes a request object strictly (`onExcessProperty: "error"`) including prompt overrides. */
export const decodeDoRequest = (
  raw: unknown,
  where = "request",
): Effect.Effect<DoRequest, CliError.UserError> =>
  Effect.gen(function* () {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return yield* refuse(`${inline(where)} must be a JSON object`);
    }
    const decoded = yield* Schema.decodeUnknownEffect(RawDoRequestSchema, {
      onExcessProperty: "error",
    })(raw).pipe(
      Effect.mapError((error) =>
        refuse(
          `${inline(where)} is invalid: ${error.message}`.split("\n").map(unhidden).join("\n"),
          error,
        ),
      ),
    );
    const overrides =
      decoded.overrides === undefined
        ? undefined
        : yield* decodeSettingsLayer("override", decoded.overrides, `${where}.overrides`);
    return yield* finalizeDoRequest(
      {
        request: decoded.request,
        flow: decoded.flow,
        ...(decoded.flowReason === undefined ? {} : { flowReason: decoded.flowReason }),
        ...(decoded.criteria === undefined ? {} : { criteria: decoded.criteria }),
        ...(decoded.start === undefined ? {} : { start: decoded.start }),
        ...(decoded.testFirst === undefined ? {} : { testFirst: decoded.testFirst }),
        ...(overrides === undefined ? {} : { overrides }),
        ...(decoded.testCandidates === undefined ? {} : { testCandidates: decoded.testCandidates }),
      },
      decoded.flow,
      "検査だけの工程",
      where,
    );
  });

/** Decodes a `do plan` input request (allows built-in or registered custom workflow names). */
export const decodeDoPlanRequest = (
  raw: unknown,
  where = "request",
): Effect.Effect<DoPlanRequest, CliError.UserError> =>
  Effect.gen(function* () {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return yield* refuse(`${inline(where)} must be a JSON object`);
    }
    const decoded = yield* Schema.decodeUnknownEffect(RawDoPlanRequestSchema, {
      onExcessProperty: "error",
    })(raw).pipe(
      Effect.mapError((error) =>
        refuse(
          `${inline(where)} is invalid: ${error.message}`.split("\n").map(unhidden).join("\n"),
          error,
        ),
      ),
    );
    const overrides =
      decoded.overrides === undefined
        ? undefined
        : yield* decodeSettingsLayer("override", decoded.overrides, `${where}.overrides`);
    const result: DoPlanRequest = {
      request: decoded.request,
      flow: decoded.flow,
      ...(decoded.flowReason === undefined ? {} : { flowReason: decoded.flowReason }),
      ...(decoded.criteria === undefined ? {} : { criteria: decoded.criteria }),
      ...(decoded.start === undefined ? {} : { start: decoded.start }),
      ...(decoded.testFirst === undefined ? {} : { testFirst: decoded.testFirst }),
      ...(overrides === undefined ? {} : { overrides }),
      ...(decoded.testCandidates === undefined ? {} : { testCandidates: decoded.testCandidates }),
    };
    if (decoded.flow === "implement" || decoded.flow === "investigate") {
      yield* finalizeDoRequest(result, decoded.flow, "", where);
    }
    return result;
  });

/** Reads and validates a `do plan` request JSON file safely (regular file, bounded size). */
export const readDoPlanRequest = (file: string): Effect.Effect<DoPlanRequest, CliError.UserError> =>
  parseSpec(file, "the request").pipe(Effect.flatMap((raw) => decodeDoPlanRequest(raw, file)));
