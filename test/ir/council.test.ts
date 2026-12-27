import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import { council } from "../../src/ir/council.ts";
import { doctor } from "../../src/ir/doctor.ts";
import { compileGraph, par, step } from "../../src/ir/dsl.ts";
import { FINDINGS_V1, FINDINGS_V2, takesFindings, type ReviewV1 } from "../../src/ir/findings.ts";
import { compilePortSchema } from "../../src/ir/port-schema.ts";
import type { StepDef } from "../../src/ir/types.ts";
import { bind } from "../support/quota-world.ts";

/* The form reviews give their findings in, and the council that asks for it (m4-council-replay.md §3). */

const finding = (over: object = {}) => ({
  path: "src/a.ts",
  lines: { from: 1, to: 2, quote: "const a = 1;" },
  category: "correctness",
  severity: "major",
  claim: "c",
  evidence: "e",
  ...over,
});
const { severity: _, claim: _c, evidence: _e, ...place } = finding();
const review = (over: object = {}) => ({
  findings: [finding()],
  cleared: [{ ...place, reason: "r" }],
  prior: [{ id: "x1#0", state: "persists", reason: "r" }],
  ...over,
});
/** As a submission is read (src/mcp/submit.ts), which refuses a field it does not know. */
const takes = (value: unknown) =>
  Exit.isSuccess(
    Schema.decodeUnknownExit(compilePortSchema(FINDINGS_V1), { onExcessProperty: "error" })(value),
  );

describe("FINDINGS_V1", () => {
  it("asks for one of these words, and no other", () => {
    const enums = (schema: unknown): ReadonlyArray<unknown> =>
      typeof schema !== "object" || schema === null
        ? []
        : Object.entries(schema).flatMap(([key, value]) =>
            key === "enum" ? [value] : enums(value),
          );
    const categories = [
      "correctness",
      "security",
      "data_loss",
      "performance",
      "compatibility",
      "test",
      "maintainability",
      "other",
    ];
    expect(enums(FINDINGS_V1)).toEqual([
      categories,
      ["blocker", "major", "minor", "note"],
      categories,
      ["resolved", "persists"],
    ]);
  });

  it("takes findings with a place in the file and without", () => {
    const whole: ReviewV1 = review({ findings: [finding({ lines: null })] }) as ReviewV1;
    expect(takes(whole)).toBe(true);
    expect(takes(review())).toBe(true);
    expect(takes({ findings: [], cleared: [], prior: [] })).toBe(true);
  });

  it.each(["a", "a b/c.ts", ".github/x.yml", "..a/b", "a..", "日本/語.ts", "a/.b"])(
    "takes the path %j",
    (path) => expect(takes(review({ findings: [finding({ path })] }))).toBe(true),
  );

  it.each([
    "",
    "/a",
    "..",
    "../a",
    "a/../b",
    "a/..",
    ".",
    "./a",
    "a/./b",
    "a//b",
    "a/",
    "a\nb",
    "a\u001bb",
    "a\u202eb",
    "a\u2028b",
    "a\ud800b",
    "a".repeat(501),
  ])("refuses the path %j, of a finding and of what is cleared", (path) => {
    expect(takes(review({ findings: [finding({ path })] }))).toBe(false);
    expect(takes(review({ cleared: [{ ...place, path, reason: "r" }] }))).toBe(false);
  });

  it.each([
    ["line 0", { from: 0, to: 1, quote: "q" }],
    ["half a line", { from: 1, to: 1.5, quote: "q" }],
    ["no quote", { from: 1, to: 1 }],
    ["an empty quote", { from: 1, to: 1, quote: "" }],
    ["a quote too long", { from: 1, to: 1, quote: "q".repeat(2001) }],
    ["no word on the lines", undefined],
  ])("refuses %s", (_name, lines) => {
    expect(takes(review({ findings: [finding({ lines })] }))).toBe(false);
  });

  it("refuses more than its counts and what it does not know", () => {
    const many = (n: number, value: unknown) => Array.from({ length: n }, () => value);
    expect(takes(review({ findings: many(100, finding()) }))).toBe(true);
    expect(takes(review({ findings: many(101, finding()) }))).toBe(false);
    expect(takes(review({ cleared: many(101, { ...place, reason: "r" }) }))).toBe(false);
    expect(takes(review({ prior: many(201, review().prior[0]) }))).toBe(false);
    expect(takes(review({ findings: [finding({ severity: "high" })] }))).toBe(false);
    expect(takes(review({ findings: [finding({ category: "style" })] }))).toBe(false);
    expect(takes(review({ findings: [finding({ id: "mine" })] }))).toBe(false);
  });

  it("is known in a port whatever the order of its keys, and with more beside it", () => {
    const { properties } = FINDINGS_V1 as { readonly properties: Record<string, object> };
    const reversed = Object.fromEntries(Object.entries(properties).toReversed());
    const required = ["prior", "summary", "cleared", "findings"];
    const more = { ...reversed, summary: { type: "string" } };
    expect([takesFindings(FINDINGS_V1), takesFindings(FINDINGS_V2)]).toEqual([true, true]);
    expect(takesFindings({ ...FINDINGS_V1, properties: more, required })).toBe(true);
    const old = { ...more, findings: { type: "array" } };
    for (const other of [
      undefined,
      {},
      { type: "object" },
      { ...FINDINGS_V1, properties: old, required },
      { ...FINDINGS_V1, required: ["findings", "cleared"] },
      { ...FINDINGS_V1, type: ["object", "null"] },
    ])
      expect(takesFindings(other)).toBe(false);
    // One nested without end is another, and ends nothing.
    let deep: unknown = [];
    for (let i = 0; i < 12_000; i += 1) deep = [deep];
    expect(takesFindings({ ...FINDINGS_V1, properties: { ...more, findings: deep } })).toBe(false);
  });
});

describe("council", () => {
  const node = (id: string, role: `@${string}`, more: object = {}) =>
    step({
      kind: "ai",
      id,
      executorId: id,
      executorDigest: "review-v1",
      label: id,
      station: "council_room",
      role,
      workspace: "readonly",
      inputJsonSchema: {
        type: "object",
        properties: {},
        required: [],
        additionalProperties: false,
      },
      portJsonSchemas: { approved: FINDINGS_V2, rejected: FINDINGS_V2 },
      timeoutMs: 60_000,
      ...more,
    } as StepDef);

  it.effect("is the par one would write by hand, and nothing the doctor minds", () =>
    Effect.gen(function* () {
      const made = council({
        id: "c",
        reviewers: { a: { role: "@a" }, b: { role: "@b", executorId: "careful" } },
        maxConcurrent: 1,
        timeoutMs: 60_000,
      });
      const byHand = par(
        { a: node("c_a", "@a"), b: node("c_b", "@b", { executorId: "careful" }) },
        { id: "c", join: "unopposed", maxConcurrent: 1 },
      );
      const graph = yield* compileGraph(made);
      expect(graph).toEqual(yield* compileGraph(byHand));
      const cast = {
        "@a": bind("anthropic", "claude", "c"),
        "@b": bind("openai", "codex", "g"),
      } as const;
      expect(doctor(graph, cast, { visibility: "private" })).toEqual([]);
    }),
  );

  it.effect("runs all at once unless told", () =>
    Effect.gen(function* () {
      const graph = yield* compileGraph(
        council({ id: "c", reviewers: { a: { role: "@a" } }, timeoutMs: 1 }),
      );
      expect(graph.pars.c).not.toHaveProperty("maxConcurrent");
    }),
  );
});
