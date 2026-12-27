import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import { Effect, Option } from "effect";
import { withStore } from "../support/harness.ts";
import { created } from "../support/created.ts";

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

const BASE = {
  checkId: "vp-check",
  checkSpecDigest: "spec",
  toolchainDigest: "tool",
  depsDigest: "deps",
  treeSha: "t1",
  baseTreeSha: "",
  // Contract audit B1: a simulated pass never stands for a live check.
  mode: "live" as "simulate" | "live",
};
type Key = typeof BASE;
const FIELDS = Object.keys(BASE) as ReadonlyArray<keyof Key>;

/** The base key and, for each of its seven parts, a key differing in that part only. */
const VARIANTS: ReadonlyArray<Key> = [
  BASE,
  ...FIELDS.map((field) => ({
    ...BASE,
    [field]: field === "mode" ? "simulate" : `${BASE[field]}-other`,
  })),
];

type Step =
  | { readonly op: "record"; readonly key: number; readonly treeKind: "source" | "combined" }
  | { readonly op: "lookup"; readonly key: number };

const lookups: ReadonlyArray<Step> = VARIANTS.map((_, key) => ({ op: "lookup", key }));

const histories: ReadonlyArray<ReadonlyArray<Step>> = [
  lookups,
  [{ op: "record", key: 0, treeKind: "source" }, ...lookups],
  [
    { op: "record", key: 0, treeKind: "source" },
    { op: "record", key: 0, treeKind: "combined" },
    { op: "record", key: 5, treeKind: "combined" },
    ...lookups,
  ],
  ...VARIANTS.slice(1).map((_, i): ReadonlyArray<Step> => [
    { op: "record", key: i + 1, treeKind: "source" },
    ...lookups,
  ]),
];

const model = (steps: ReadonlyArray<Step>) => {
  const cache = new Map<number, { covers: ReadonlyArray<string>; runId: string; seq: number }>();
  let seq = 1;
  const results = steps.map((step) => {
    if (step.op === "lookup") return cache.get(step.key) ?? null;
    seq += 1;
    const covers = [`covers-${seq}`];
    if (!cache.has(step.key)) cache.set(step.key, { covers, runId: "r", seq });
    const { baseTreeSha: _, mode: _mode, ...key } = VARIANTS[step.key]!;
    return {
      seq,
      type: "proof.issued",
      attestation: {
        kind: "machine_proof",
        ...key,
        treeKind: step.treeKind,
        status: "pass",
        covers,
      },
    };
  });
  return { results };
};

oracleProperty({
  id: "proof-cache",
  law: {
    statement:
      "Recording a passing deterministic check appends proof.issued with a machine_proof attestation and caches it under (checkId, checkSpecDigest, toolchainDigest, depsDigest, treeSha, baseTreeSha, mode); a lookup hits only when all seven parts match (a simulated pass never stands for a live check) (a new tree after a pushback or amend never reuses a result), and the first record of a key is the one kept.",
    authority: "M1 Phase 2 brief §1-2 / §2-④ and docs/architecture-blueprint.md invariants 1 and 5",
    limits: "One Run; each variant differs from the base key in exactly one part.",
  },
  histories: { enumerated: histories, states: ["hit"] },
  label: (steps) =>
    steps
      .map((s) => (s.op === "record" ? `record${s.key}:${s.treeKind}` : `get${s.key}`))
      .join(" "),
  reached: (steps) => (model(steps).results.some((r) => r !== null && "runId" in r) ? ["hit"] : []),
  model,
  driver: async (steps, observe) => {
    try {
      const proofs = await import("../../src/store/proof-cache.ts");
      const { append } = await import("../../src/store/events.ts");
      observe(
        "cache",
        await withStore(
          Effect.gen(function* () {
            yield* append("r", [created()]);
            let seq = 1;
            const results: Array<unknown> = [];
            for (const step of steps) {
              if (step.op === "lookup") {
                results.push(Option.getOrNull(yield* proofs.lookupProof(VARIANTS[step.key]!)));
              } else {
                seq += 1;
                const event = yield* proofs.recordProof("r", VARIANTS[step.key]!, step.treeKind, [
                  `covers-${seq}`,
                ]);
                results.push({
                  seq: event.seq,
                  type: event.type,
                  attestation: (event.data as { attestation: unknown }).attestation,
                });
              }
            }
            return JSON.parse(JSON.stringify({ results }));
          }),
        ),
      );
    } catch (error) {
      observe("cache", { error: String(error) });
    }
  },
  check: (_steps, trace, expected) =>
    differs(
      "cache",
      "proof-cache",
      valueAt(trace, "cache"),
      JSON.parse(JSON.stringify(expected)),
    ) ?? pass,
  owns: ["src/store/proof-cache.ts"],
});
