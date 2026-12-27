import { Schema } from "effect";
import { FINDINGS_V1, type ReviewV1 } from "./findings.ts";
import { compilePortSchema } from "./port-schema.ts";

const isReview = Schema.is(compilePortSchema(FINDINGS_V1));
/** What was submitted as a ReviewV1, if it is one. */
export const reviewIn = (output: unknown): ReviewV1 | undefined =>
  isReview(output) ? (output as ReviewV1) : undefined;
