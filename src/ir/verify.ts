import { seq, step } from "./dsl.ts";
import { sameJson } from "./same-json.ts";
import type { Flow, JsonSchemaObject, NodeIR } from "./types.ts";

/*
 * AIs that look again, right before a human does, at what one company alone found or the reviews
 * did not agree on (docs/design/m4-council-replay.md §3). They change no way the run takes: each
 * has one port, and it leads on.
 */

export interface VerdictsV1 {
  readonly verdicts: ReadonlyArray<{
    /** Of a finding it was asked of. */
    readonly id: string;
    readonly answer: "confirmed" | "refuted" | "unclear";
    readonly reason: string;
  }>;
}

const VERDICTS = {
  type: "array",
  maxItems: 100,
  items: {
    type: "object",
    properties: {
      id: { type: "string", minLength: 1, maxLength: 300 },
      answer: { type: "string", enum: ["confirmed", "refuted", "unclear"] },
      reason: { type: "string", minLength: 1, maxLength: 1000 },
    },
    required: ["id", "answer", "reason"],
    additionalProperties: false,
  },
} as const;

export const VERDICTS_V1: JsonSchemaObject = {
  type: "object",
  properties: { verdicts: VERDICTS },
  required: ["verdicts"],
  additionalProperties: false,
};

/** The port of each kind of verifier: the first to be asked, and the one asked after it. */
const PORTS = { light: "checked", strong: "rechecked" } as const;

/** Whether `node` answers in the form of a verifier by some port, whatever it is. */
export const answersAsVerifier = (node: NodeIR): boolean =>
  node.kind === "ai" &&
  Object.values(node.portJsonSchemas).some((schema) => sameJson(schema, VERDICTS_V1));

/**
 * Whether `node` is a verifier, and which: one that only reads, in the council room, known by
 * its only port and the form that takes. Doctor refuses another that answers in that form.
 */
export const verifierOf = (node: NodeIR | undefined): keyof typeof PORTS | undefined => {
  if (node?.kind !== "ai" || !answersAsVerifier(node)) return undefined;
  if (node.station !== "council_room" || node.workspace !== "readonly") return undefined;
  const [port, ...more] = Object.keys(node.portJsonSchemas);
  if (more.length > 0) return undefined;
  return port === PORTS.light ? "light" : port === PORTS.strong ? "strong" : undefined;
};

interface VerifierRole {
  readonly role: `@${string}`;
  /** Asked again of a blocker the first ones refuted or were not sure of. */
  readonly escalateTo?: `@${string}`;
}

interface VerifyOptions {
  readonly id: string;
  /**
   * Each is asked only of what its own company did not find and no one before it answered. One is
   * enough to run; with two companies each can look at what the other found.
   */
  readonly roles: readonly [VerifierRole, ...ReadonlyArray<VerifierRole>];
  readonly timeoutMs: number;
  /** By whose instructions; its node's own, unless said. */
  readonly executorId?: string;
  readonly retry?: Extract<NodeIR, { readonly kind: "ai" }>["retry"];
}

/** To be put right before a Gate, and where a spent loop leads to one. */
export const verify = ({ id, roles, timeoutMs, executorId, retry }: VerifyOptions): Flow => {
  const ask = (nodeId: string, role: `@${string}`, port: string) =>
    step({
      kind: "ai",
      id: nodeId,
      executorId: executorId ?? nodeId,
      executorDigest: "verify-v1",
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
      portJsonSchemas: { [port]: VERDICTS_V1 },
      timeoutMs,
      ...(retry === undefined ? {} : { retry }),
    });
  const [first, ...rest] = [
    ...roles.map(({ role }, i) => ask(`${id}_${i + 1}`, role, PORTS.light)),
    ...roles.flatMap(({ escalateTo }, i) =>
      escalateTo === undefined ? [] : [ask(`${id}_${i + 1}_strong`, escalateTo, PORTS.strong)],
    ),
  ] as [Flow, ...Array<Flow>];
  const [second, ...more] = rest;
  return second === undefined ? first : seq(first, second, ...more);
};
