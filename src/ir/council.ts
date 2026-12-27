import { par, step } from "./dsl.ts";
import { FINDINGS_V2 } from "./findings.ts";
import type { Flow, NodeIR } from "./types.ts";

interface CouncilOptions {
  readonly id: string;
  /** By the name of its branch: who reviews, and by whose instructions (its node's own, unless said). */
  readonly reviewers: Readonly<
    Record<string, { readonly role: `@${string}`; readonly executorId?: string }>
  >;
  readonly timeoutMs: number;
  readonly maxConcurrent?: number;
  readonly retry?: Extract<NodeIR, { readonly kind: "ai" }>["retry"];
}

/**
 * Reviews side by side, each on its own, in the form that can be compared (FINDINGS_V2). It is
 * the `par` one would write by hand and no more. One that is lost does not stop the others,
 * and one `rejected` is enough not to go on, whatever the others approved.
 */
export const council = ({ id, reviewers, timeoutMs, maxConcurrent, retry }: CouncilOptions): Flow =>
  par(
    Object.fromEntries(
      Object.entries(reviewers).map(([name, { role, executorId }]) => {
        const nodeId = `${id}_${name}`;
        return [
          name,
          step({
            kind: "ai",
            id: nodeId,
            executorId: executorId ?? nodeId,
            executorDigest: "review-v1",
            label: nodeId,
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
            timeoutMs,
            ...(retry === undefined ? {} : { retry }),
          }),
        ];
      }),
    ),
    { id, join: "unopposed", ...(maxConcurrent === undefined ? {} : { maxConcurrent }) },
  );
