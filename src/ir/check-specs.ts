import type { NodeIR } from "./types.ts";

/** What a tool's proof stands for: every tool with the same checkId must share it. */
interface CheckSpec {
  readonly checkSpecDigest: string;
  readonly exitCodePortMap: Readonly<Record<string, string>>;
  /** Distinct, in code-unit order. */
  readonly covers: ReadonlyArray<string>;
}

interface CheckSpecConflict {
  readonly checkId: string;
  /** Every tool node with this checkId, in code-unit order. */
  readonly nodeIds: ReadonlyArray<string>;
}

type CheckSpecTable =
  | { readonly ok: true; readonly table: ReadonlyMap<string, CheckSpec> }
  | { readonly ok: false; readonly conflicts: ReadonlyArray<CheckSpecConflict> };

type ToolNode = Extract<NodeIR, { readonly kind: "tool" }>;

const specOf = (node: ToolNode): CheckSpec => ({
  checkSpecDigest: node.checkSpecDigest,
  exitCodePortMap: Object.fromEntries(
    Object.keys(node.exitCodePortMap)
      .toSorted()
      .map((code) => [code, node.exitCodePortMap[code]!]),
  ),
  covers: [...new Set(node.covers)].toSorted(),
});

/**
 * The checkId -> CheckSpec table of a graph's tool nodes, reachable or not.
 * Fails, naming every node of each checkId whose tools disagree, when two tools
 * share a checkId but differ in checkSpecDigest, exitCodePortMap or the set of
 * covers: a proof of one would otherwise satisfy the other (technical-decisions
 * W0b-6). Conflicts come by checkId, each naming its nodes by id (both in code-unit
 * order), so the answer does not depend on the order of `nodes`.
 */
export const checkSpecTable = (nodes: Readonly<Record<string, NodeIR>>): CheckSpecTable => {
  const byCheck = new Map<string, Array<ToolNode>>();
  for (const id of Object.keys(nodes).toSorted()) {
    const node = nodes[id]!;
    if (node.kind !== "tool") continue;
    byCheck.set(node.checkId, [...(byCheck.get(node.checkId) ?? []), node]);
  }
  const table = new Map<string, CheckSpec>();
  const conflicts: Array<CheckSpecConflict> = [];
  for (const checkId of [...byCheck.keys()].toSorted()) {
    const tools = byCheck.get(checkId)!;
    const specs = tools.map(specOf);
    const first = JSON.stringify(specs[0]);
    if (specs.every((spec) => JSON.stringify(spec) === first)) table.set(checkId, specs[0]!);
    else conflicts.push({ checkId, nodeIds: tools.map((tool) => tool.id) });
  }
  return conflicts.length === 0 ? { ok: true, table } : { ok: false, conflicts };
};
