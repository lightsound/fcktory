import { sameJson } from "./same-json.ts";
import { visible } from "./visible.ts";
import type { JsonSchemaObject } from "./types.ts";

/*
 * The form every review of a council gives its findings in, so that they can be set against one
 * another without an AI (docs/design/m4-council-replay.md §3). Every field is required, for the
 * strict schemas of OpenAI know no other; what may be left out is null.
 */

const CATEGORIES = [
  "correctness",
  "security",
  "data_loss",
  "performance",
  "compatibility",
  "test",
  "maintainability",
  "other",
] as const;

/** The gravest first. */
export const SEVERITIES = ["blocker", "major", "minor", "note"] as const;

/** Lines counted from 1, and what is written there, by which a miscount is put right. */
export interface QuotedLines {
  readonly from: number;
  readonly to: number;
  readonly quote: string;
}

export interface Placed {
  /** From the root of the tree. */
  readonly path: string;
  /** null: no one place in the file. */
  readonly lines: QuotedLines | null;
  readonly category: (typeof CATEGORIES)[number];
}

export interface ReviewV1 {
  readonly findings: ReadonlyArray<
    Placed & {
      readonly severity: (typeof SEVERITIES)[number];
      /** What is broken. */
      readonly claim: string;
      /** When it happens, and why. */
      readonly evidence: string;
      /**
       * `preexisting`: it was there before the change and is no worse for it, as the review thinks;
       * absent, of a review in the form that did not ask (FINDINGS_V1).
       */
      readonly origin?: "change" | "preexisting";
    }
  >;
  /** What was looked at and found sound. */
  readonly cleared: ReadonlyArray<Placed & { readonly reason: string }>;
  /** What became of the findings of the round before, by the ids it was given. */
  readonly prior: ReadonlyArray<{
    readonly id: string;
    readonly state: "resolved" | "persists";
    readonly reason: string;
  }>;
}

const obj = (properties: Readonly<Record<string, unknown>>): JsonSchemaObject => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const text = (maxLength: number) => ({ type: "string", minLength: 1, maxLength });
const list = (items: JsonSchemaObject, maxItems: number) => ({ type: "array", items, maxItems });
const line = { type: "integer", minimum: 1 };

/** Relative, one spelling to a file (no `.`, `..` or empty part), and fit for one line of text. */
const PATH = "^(?!/)(?!(.*/)?\\.{1,2}(/|$))(?!.*/(/|$))[^\\p{Cc}\\p{Cf}\\p{Cs}\\u2028\\u2029]+$";

const placed = (more: Readonly<Record<string, unknown>>) =>
  obj({
    path: { ...text(500), pattern: PATH },
    lines: { anyOf: [obj({ from: line, to: line, quote: text(2000) }), { type: "null" }] },
    category: { type: "string", enum: CATEGORIES },
    ...more,
  });

const FINDING = {
  severity: { type: "string", enum: SEVERITIES },
  claim: text(1000),
  evidence: text(2000),
};
const ORIGIN = { type: "string", enum: ["change", "preexisting"] };
const FIELDS = {
  findings: list(placed(FINDING), 100),
  cleared: list(placed({ reason: text(1000) }), 100),
  prior: list(
    obj({
      id: text(300),
      state: { type: "string", enum: ["resolved", "persists"] },
      reason: text(1000),
    }),
    200,
  ),
};

const FIELDS_V2 = { ...FIELDS, findings: list(placed({ ...FINDING, origin: ORIGIN }), 100) };

/** ReviewV1 without `origin`, as a port asked for it before M4-4b-5: still read, asked no more. */
export const FINDINGS_V1: JsonSchemaObject = obj(FIELDS);
/** ReviewV1, as a port asks for it. */
export const FINDINGS_V2: JsonSchemaObject = obj(FIELDS_V2);

/** Whether what a port of this schema takes holds a ReviewV1, whatever it asks for besides. */
export const takesFindings = (schema: JsonSchemaObject | undefined): boolean => {
  const { type, properties, required } = (schema ?? {}) as {
    readonly type?: unknown;
    readonly properties?: Readonly<Record<string, unknown>> | null;
    readonly required?: unknown;
  };
  return (
    type === "object" &&
    Array.isArray(required) &&
    [FIELDS, FIELDS_V2].some((fields) =>
      Object.entries(fields).every(
        ([name, field]) => required.includes(name) && sameJson(properties?.[name], field),
      ),
    )
  );
};

/** The most that the findings a review is asked of again may take in its prompt (UTF-8 bytes). */
export const PRIOR_LIMIT_BYTES = 16 * 1024;
/** One of them as it is put to the review: the engine goes by its length, so there is one form. */
export const priorLine = (id: string, finding: ReviewV1["findings"][number]): string =>
  visible(JSON.stringify({ id, finding }));
