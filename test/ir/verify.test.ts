import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { compileGraph } from "../../src/ir/dsl.ts";
import type { NodeIR } from "../../src/ir/types.ts";
import { VERDICTS_V1, verifierOf, verify } from "../../src/ir/verify.ts";

const graphOf = (roles: Parameters<typeof verify>[0]["roles"]) =>
  Effect.runPromise(compileGraph(verify({ id: "v", roles, timeoutMs: 1000 })));

describe("verify", () => {
  it("asks every first one before any stronger one, each by its own role", async () => {
    const { nodes, edges } = await graphOf([
      { role: "@a", escalateTo: "@as" },
      { role: "@b" },
      { role: "@c", escalateTo: "@cs" },
    ]);
    expect(edges.map((e) => [e.fromNodeId, e.fromPort, e.toNodeId])).toEqual([
      ["v_1", "checked", "v_2"],
      ["v_2", "checked", "v_3"],
      ["v_3", "checked", "v_1_strong"],
      ["v_1_strong", "rechecked", "v_3_strong"],
    ]);
    const kinds = Object.values(nodes).map((n) => [(n as { role: string }).role, verifierOf(n)]);
    expect(Object.fromEntries(kinds)).toEqual({
      "@a": "light",
      "@b": "light",
      "@c": "light",
      "@as": "strong",
      "@cs": "strong",
    });
    for (const node of Object.values(nodes)) expect(node).toMatchObject({ workspace: "readonly" });
  });

  it("asks for a word on each finding, in this form alone", async () => {
    const { nodes } = await graphOf([{ role: "@a" }]);
    expect(nodes["v_1"]).toMatchObject({ executorDigest: "verify-v1" });
    const verdict = {
      id: { type: "string", minLength: 1, maxLength: 300 },
      answer: { type: "string", enum: ["confirmed", "refuted", "unclear"] },
      reason: { type: "string", minLength: 1, maxLength: 1000 },
    };
    expect((nodes["v_1"] as { portJsonSchemas: object }).portJsonSchemas).toEqual({
      checked: {
        type: "object",
        properties: {
          verdicts: {
            type: "array",
            maxItems: 100,
            items: {
              type: "object",
              properties: verdict,
              required: ["id", "answer", "reason"],
              additionalProperties: false,
            },
          },
        },
        required: ["verdicts"],
        additionalProperties: false,
      },
    });
  });

  it("is one step for one company, and by the instructions it is given", async () => {
    const { nodes, edges } = await graphOf([{ role: "@a" }]);
    expect([Object.keys(nodes), edges]).toEqual([["v_1"], []]);
    const named = verify({ id: "v", roles: [{ role: "@a" }], timeoutMs: 1, executorId: "x" });
    expect(named).toMatchObject({ def: { executorId: "x" } });
  });

  it("knows a verifier by its one port and what that takes", async () => {
    const node = (await graphOf([{ role: "@a" }])).nodes["v_1"] as Extract<NodeIR, { kind: "ai" }>;
    const like = (portJsonSchemas: object) => verifierOf({ ...node, portJsonSchemas } as NodeIR);
    expect(like({ checked: { ...VERDICTS_V1, required: ["verdicts"] } })).toBe("light");
    expect(like({ checked: { type: "object" } })).toBeUndefined();
    expect(like({ approved: VERDICTS_V1 })).toBeUndefined();
    expect(like({ checked: VERDICTS_V1, rejected: VERDICTS_V1 })).toBeUndefined();
    expect(verifierOf({ ...node, kind: "gate" } as never)).toBeUndefined();
    expect(verifierOf(undefined)).toBeUndefined();
  });

  it("is told from an AI whose schema is nested without end, which ends nothing", async () => {
    const node = (await graphOf([{ role: "@a" }])).nodes["v_1"]!;
    let deep: unknown = [];
    for (let i = 0; i < 12_000; i += 1) deep = [deep];
    const like = (schema: unknown) =>
      verifierOf({ ...node, portJsonSchemas: { checked: schema } } as NodeIR);
    expect(like({ type: "object", "x-data": deep })).toBeUndefined();
    expect(like({ ...VERDICTS_V1, "x-data": deep })).toBeUndefined();
    expect(like({ ...VERDICTS_V1, properties: deep })).toBeUndefined();
    // The order of its keys is no difference; one left out or of another value is.
    expect(like(Object.fromEntries(Object.entries(VERDICTS_V1).toReversed()))).toBe("light");
    const { type: _, ...less } = VERDICTS_V1;
    expect(like(less)).toBeUndefined();
    expect(like({ ...less, other: "object" })).toBeUndefined();
    expect(like({ ...VERDICTS_V1, required: { 0: "verdicts" } })).toBeUndefined();
    expect(like({ ...VERDICTS_V1, required: ["other"] })).toBeUndefined();
    expect(like(null)).toBeUndefined();
  });
});
