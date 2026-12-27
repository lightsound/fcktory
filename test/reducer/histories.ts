import fc from "fast-check";
import { formatUlid } from "../../src/schema/event.ts";
import type { DurableEvent, EventDraft, Seg } from "../../src/schema/types.ts";
import { created } from "../support/created.ts";

const loop = (node: string, iteration: number, humanRound = 0): Seg => ({
  kind: "loop",
  node,
  iteration,
  humanRound,
});
const par = (branch: string): Seg => ({ kind: "par", node: "P", branch });
const map: Seg = { kind: "map", node: "X", key: "k" };

/** A small universe of scopes so that keys collide: same loop, other loop, nested, parallel. */
export const SCOPES = {
  root: [] as ReadonlyArray<Seg>,
  l1: [loop("L", 1)],
  l2: [loop("L", 2)],
  l2h: [loop("L", 2, 1)],
  l3: [loop("L", 3)],
  m1: [loop("M", 1)],
  m2: [loop("M", 2)],
  p1: [par("a"), loop("L", 1)],
  p2: [par("a"), loop("L", 2)],
  q2: [par("b"), loop("L", 2)],
  nested: [loop("L", 1), map],
  map: [map],
} satisfies Record<string, ReadonlyArray<Seg>>;

const nodeScopes = [SCOPES.root, SCOPES.l1, SCOPES.l2, SCOPES.m1, SCOPES.p1, SCOPES.nested];
const loopScopes = [
  SCOPES.root,
  SCOPES.l1,
  SCOPES.l2,
  SCOPES.l2h,
  SCOPES.l3,
  SCOPES.m2,
  SCOPES.p2,
  SCOPES.q2,
  SCOPES.map,
];

const opt = <A>(arb: fc.Arbitrary<A>) => fc.option(arb, { nil: undefined });

/** Drops `undefined` fields, as JSON would. */
const clean = <A extends object>(value: A): A =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as A;

const humanApproval = (gateId: string, port = "approve") => ({
  kind: "human_approval" as const,
  gateId,
  port,
  policyDigest: "policy",
});
const machineProof = {
  kind: "machine_proof" as const,
  checkId: "lint",
  checkSpecDigest: "spec",
  toolchainDigest: "tool",
  depsDigest: "deps",
  treeSha: "tree",
  treeKind: "source" as const,
  status: "pass" as const,
  covers: ["lint"],
};

const nodeDraft = fc
  .record({
    type: fc.constantFrom(
      "node.queued",
      "node.started",
      "exec.sealing",
      "exec.sealed",
      "node.completed",
      "node.failed",
      "check.finished",
    ),
    scope: fc.constantFrom(...nodeScopes),
    nodeId: opt(fc.constantFrom("a", "b")),
    execId: opt(fc.constantFrom("e1", "e2")),
    attempt: opt(fc.constantFrom(1, 2)),
    port: fc.constantFrom("pass", "fail"),
    status: fc.constantFrom("pass", "fail", "inconclusive"),
  })
  .map(({ type, port, status, ...rest }): EventDraft => {
    const base = clean(rest);
    switch (type) {
      case "exec.sealing":
        return { ...base, type, data: { port, output: { ok: true } } };
      case "node.completed":
        return { ...base, type, data: { port } };
      case "node.failed":
        return { ...base, type, data: { failure: "crash" } };
      case "check.finished":
        return { ...base, type, data: { checkId: "lint", status } };
      default:
        return { ...base, type, data: {} };
    }
  });

const gateDraft = fc.oneof(
  fc
    .record({
      gateId: fc.constantFrom("g1", "g2"),
      scope: fc.constantFrom(SCOPES.root, SCOPES.l1, SCOPES.l2, SCOPES.p1),
      nodeId: opt(fc.constant("review")),
    })
    .map(({ gateId, ...rest }): EventDraft => ({
      ...clean(rest),
      type: "gate.opened",
      data: { gateId },
    })),
  fc
    .record({
      gateId: fc.constantFrom("g1", "g2"),
      port: fc.constantFrom("approve", "pushback"),
      selectedKey: opt(fc.constant("b")),
      attestFor: opt(fc.constantFrom("g1", "g2")),
    })
    .map(({ gateId, port, selectedKey, attestFor }): EventDraft => ({
      type: "gate.resolved",
      scope: [],
      data: clean({
        gateId,
        port,
        selectedKey,
        attestation: attestFor === undefined ? undefined : humanApproval(attestFor),
      }),
    })),
  fc
    .constantFrom(machineProof, humanApproval("g1"))
    .map((attestation): EventDraft => ({ type: "proof.issued", scope: [], data: { attestation } })),
);

const actorDraft = fc
  .record({
    type: fc.constantFrom("actor.spawned", "actor.activity", "actor.handoff", "actor.finished"),
    actorId: opt(fc.constantFrom("x", "y")),
    nodeId: opt(fc.constant("a")),
    parentActorId: opt(fc.constant("x")),
    locations: opt(fc.constant([{ path: "src/a.ts", line: 3 }])),
    toolKind: fc.constantFrom("read", "edit"),
  })
  .map(({ type, locations, toolKind, ...rest }): EventDraft => {
    const base = { ...clean(rest), scope: [] };
    switch (type) {
      case "actor.spawned":
        return { ...base, type, data: { role: "@impl", harness: "claude" } };
      case "actor.activity":
        return { ...base, type, data: clean({ toolKind, locations }) };
      case "actor.handoff":
        return { ...base, type, data: { toActorId: "y" } };
      default:
        return { ...base, type, data: {} };
    }
  });

const miscDraft = fc.oneof(
  fc.constantFrom<EventDraft>(
    created(),
    { type: "run.started", scope: [], data: {} },
    { type: "run.completed", scope: [], data: {} },
    { type: "run.failed", scope: [], data: { failure: "timeout" } },
    { type: "run.cancelled", scope: [], data: {} },
    { type: "map.expanded", scope: [], data: { keys: ["k"] } },
    { type: "join.resolved", scope: [], data: { port: "all" } },
    { type: "join.resolved", scope: [], nodeId: "P", data: { port: "all" } },
    ...(["waiting", "suspended"] as const).map((mode): EventDraft => ({
      type: "run.held",
      scope: [],
      data: {
        mode,
        ...(mode === "waiting" ? { more: 1 } : {}),
        parts: [SCOPES.root, SCOPES.l1, SCOPES.p1].map((scope) => ({
          nodeId: "a",
          scope,
          why: "reserve",
          vendor: "google",
          model: "g",
        })),
      },
    })),
    { type: "seal.drift", scope: [], data: { expected: "a", actual: "b" } },
    { type: "findings.reconciled", scope: [], data: { agreed: [], solo: ["f"], contested: [] } },
    { type: "ship.completed", scope: [], data: { port: "shipped" } },
    { type: "usage.reported", scope: [], data: { tokens: 10, costUsd: 0.5 } },
    { type: "score.recorded", scope: [], data: { scorer: "s", label: "good", score: 1 } },
    {
      type: "artifact.created",
      scope: [],
      data: {
        artifact: {
          artifactId: "a",
          kind: "log",
          title: "t",
          mimeType: "text/plain",
          byteSize: 1,
          sha256: "h",
          uri: "blob:h",
        },
      },
    },
  ),
  fc
    .record({
      edgeId: fc.constantFrom("a->b", "b->a"),
      tokenId: opt(fc.constantFrom("t1", "t2")),
      isBackEdge: opt(fc.boolean()),
    })
    .map((data): EventDraft => ({
      type: "edge.traversed",
      scope: [],
      data: { fromPort: "out", toNodeId: "b", ...clean(data) },
    })),
  fc
    .constantFrom(...loopScopes)
    .map((scope): EventDraft => ({ type: "loop.iteration.started", scope, data: {} })),
);

const draft = fc.oneof(
  { arbitrary: nodeDraft, weight: 4 },
  { arbitrary: gateDraft, weight: 3 },
  { arbitrary: actorDraft, weight: 2 },
  { arbitrary: miscDraft, weight: 4 },
);

/** Stamps drafts the way the store does: dense `seq`/`gseq` from 1. */
export const stamp = (drafts: ReadonlyArray<EventDraft>): ReadonlyArray<DurableEvent> =>
  drafts.map(
    (d, index) =>
      ({
        v: 1,
        runId: "run",
        seq: index + 1,
        gseq: index + 1,
        id: formatUlid(0, index + 1),
        ts: 0,
        ...d,
      }) as DurableEvent,
  );

const node = (
  type: "node.queued" | "node.started" | "node.completed",
  scope: ReadonlyArray<Seg>,
  extra: object = {},
): EventDraft =>
  type === "node.completed"
    ? { type, scope, nodeId: "a", ...extra, data: { port: "pass" } }
    : { type, scope, nodeId: "a", ...extra, data: {} };

/** Hand-built histories for situations random draws reach rarely. */
const attachment = {
  artifactId: "d",
  kind: "git_diff" as const,
  title: "diff",
  mimeType: "text/plain",
  byteSize: 5,
  sha256: "sha",
  uri: "diff",
};
const PAR_A: ReadonlyArray<Seg> = [{ kind: "par", node: "P", branch: "a" }];
const heldAt = (
  mode: "waiting" | "suspended",
  ...parts: ReadonlyArray<readonly [string, ReadonlyArray<Seg>]>
): EventDraft => ({
  type: "run.held",
  scope: [],
  data: {
    mode,
    parts: parts.map(([nodeId, scope]) => ({
      nodeId,
      scope,
      why: "quota_exhausted",
      vendor: "openai",
      model: "gpt",
      resumeAt: 5,
    })),
  },
});
const withMore = (held: EventDraft): EventDraft =>
  ({ ...held, data: { ...(held.data as object), more: 2 } }) as EventDraft;
const SHADOW: ReadonlyArray<Seg> = [{ kind: "par", node: "P", branch: "s", shadow: true }];
const TWO = [
  ["a", []],
  ["b", PAR_A],
] as const;

const constructed: ReadonlyArray<ReadonlyArray<EventDraft>> = [
  // run.held (m4-quota-switch.md §3): a wait loses the part that starts, a suspension all.
  [heldAt("waiting", ...TWO), node("node.queued", []), node("node.queued", SCOPES.l1)],
  [heldAt("suspended", ...TWO), node("node.queued", SCOPES.l1)],
  [heldAt("waiting", ["a", []]), node("node.queued", [])],
  // The parts it only counts still wait once those it lists have started.
  ...(["waiting", "suspended"] as const).map((mode): EventDraft[] => [
    withMore(heldAt(mode, ["a", []])),
    node("node.queued", []),
    heldAt("waiting"),
  ]),
  // A join leaves the shadows of its par, and those inside its branches, to run.
  [
    heldAt(
      "waiting",
      ["a", PAR_A],
      ["b", SHADOW],
      ["c", [...PAR_A, { kind: "par", node: "Q", branch: "s", shadow: true }]],
      ["d", [...SHADOW, { kind: "par", node: "Q", branch: "m" }]],
    ),
    { type: "join.resolved", scope: [], nodeId: "P", data: { port: "any" } },
    { type: "join.resolved", scope: SHADOW, nodeId: "Q", data: { port: "any" } },
  ],
  [
    {
      type: "gate.opened",
      scope: [],
      data: {
        gateId: "g",
        sharedVendors: ["anthropic"],
        missing: {
          parts: [{ nodeId: "r", scope: PAR_A, why: "reserve", vendor: "google", model: "m" }],
          more: 1,
        },
      },
    },
    { type: "gate.resolved", scope: [], data: { gateId: "g", port: "approve" } },
  ],
  // What a council found stays with its Gate, and a replay says so for good (M4-4a-1).
  [
    {
      type: "run.created",
      scope: [],
      data: {
        ...created().data,
        review: { v: 1, reviewers: [{ role: "@r" }], verify: false, stopWhenUnchanged: 2 },
        parentRunId: "r0",
        replay: { caseId: "c", sourceRunId: "r0", caseDigest: "d".repeat(64), scope: "review" },
      },
    } as EventDraft,
    {
      type: "gate.opened",
      scope: [],
      data: {
        gateId: "g",
        findings: {
          v: 1,
          agreed: [],
          solo: ["x#0"],
          contested: [],
          groups: [{ kind: "solo", members: ["x#0"] }],
          unread: [{ nodeId: "r", scope: PAR_A }],
          unstructured: [],
        },
      },
    },
    { type: "gate.resolved", scope: [], data: { gateId: "g", port: "approve" } },
    { type: "run.completed", scope: [], data: {} },
  ],
  [heldAt("waiting", ["a", []]), heldAt("suspended", ["b", PAR_A])],
  ...["P", "Q"].map((nodeId): EventDraft[] => [
    heldAt("waiting", ...TWO, ["c", [...PAR_A, { kind: "map", node: "M", key: "k" }]]),
    { type: "join.resolved", scope: [], nodeId, data: { port: "any" } },
  ]),
  [
    { type: "loop.iteration.started", scope: SCOPES.l1, data: {} },
    heldAt("waiting", ["a", SCOPES.l1], ["a", []]),
    { type: "loop.iteration.started", scope: SCOPES.l2, data: {} },
    heldAt("waiting", ["a", SCOPES.l1], ["a", SCOPES.l2]),
    heldAt("waiting", ["a", SCOPES.l1]),
  ],
  ...(["run.completed", "run.cancelled"] as const).map((type): EventDraft[] => [
    heldAt("suspended", ...TWO),
    { type, scope: [], data: {} },
  ]),
  // A join of a par named as a loop is releases nothing of the loop.
  [
    heldAt("waiting", ["a", SCOPES.l1]),
    {
      type: "join.resolved",
      scope: SCOPES.l1.slice(0, -1),
      nodeId: SCOPES.l1.at(-1)!.node,
      data: { port: "all" },
    },
  ],
  [heldAt("suspended", ...TWO), { type: "run.failed", scope: [], data: { failure: "crash" } }],
  ...["current", "old", undefined].map((sourceTreeSha): EventDraft[] => [
    {
      type: "gate.opened",
      scope: [],
      data: {
        gateId: "g",
        options: ["approve"],
        sourceTreeSha: "current",
        previousApprovedTreeSha: "old",
        diffArtifact: attachment,
        artifacts: [attachment],
        risk: {
          tier: "tier1",
          changedPaths: ["a"],
          deletedPaths: [],
          protectedHits: [],
          reasons: ["change"],
        },
      },
    },
    {
      type: "gate.resolved",
      scope: [],
      data: {
        gateId: "g",
        port: "approve",
        comment: "確認",
        attestation: {
          ...humanApproval("g"),
          artifactDigest: "art",
          ...(sourceTreeSha === undefined ? {} : { sourceTreeSha }),
        },
      },
    },
  ]),
  [
    { type: "gate.opened", scope: [], data: { gateId: "g", sourceTreeSha: "tree" } },
    {
      type: "gate.resolved",
      scope: [],
      data: {
        gateId: "g",
        port: "amend",
        comment: "",
        attestation: { ...humanApproval("g", "amend"), sourceTreeSha: "tree" },
      },
    },
  ],
  [],
  [
    created(),
    { type: "gate.opened", scope: SCOPES.l1, data: { gateId: "g1" } },
    { type: "gate.opened", scope: [], data: { gateId: "g2" } },
    { type: "gate.resolved", scope: [], data: { gateId: "g2", port: "approve" } },
    { type: "run.cancelled", scope: [], data: {} },
    { type: "gate.resolved", scope: [], data: { gateId: "g1", port: "approve" } },
  ],
  [
    created(),
    { type: "run.started", scope: [], data: {} },
    node("node.queued", SCOPES.l1, { execId: "e1", attempt: 1 }),
    node("node.started", SCOPES.l1),
    { type: "gate.opened", scope: SCOPES.l1, nodeId: "review", data: { gateId: "g1" } },
    {
      type: "gate.resolved",
      scope: SCOPES.l1,
      data: { gateId: "g1", port: "pushback", attestation: humanApproval("g1", "pushback") },
    },
    { type: "proof.issued", scope: [], data: { attestation: machineProof } },
    { type: "gate.opened", scope: SCOPES.p1, data: { gateId: "g2" } },
    {
      type: "gate.resolved",
      scope: SCOPES.p1,
      data: { gateId: "g2", port: "approve", attestation: humanApproval("g2") },
    },
    { type: "gate.opened", scope: SCOPES.p1, data: { gateId: "g3" } },
    { type: "loop.iteration.started", scope: SCOPES.l2h, data: {} },
    node("node.queued", SCOPES.l2),
    { type: "loop.iteration.started", scope: SCOPES.p2, data: {} },
    { type: "run.cancelled", scope: [], data: {} },
  ],
  [
    node("node.queued", SCOPES.nested, { execId: "e1" }),
    node("node.queued", SCOPES.m1),
    node("node.queued", SCOPES.l2),
    { type: "gate.opened", scope: SCOPES.l1, data: { gateId: "g1" } },
    { type: "loop.iteration.started", scope: SCOPES.m2, data: {} },
    { type: "loop.iteration.started", scope: SCOPES.l2, data: {} },
    { type: "loop.iteration.started", scope: SCOPES.map, data: {} },
    {
      type: "check.finished",
      scope: SCOPES.nested,
      nodeId: "a",
      data: { checkId: "c", status: "fail" },
    },
    node("node.completed", SCOPES.nested, { attempt: 2 }),
    {
      type: "gate.resolved",
      scope: SCOPES.l1,
      data: { gateId: "g1", port: "approve", selectedKey: "b" },
    },
  ],
  [
    { type: "check.finished", scope: [], nodeId: "a", data: { checkId: "c", status: "pass" } },
    { type: "actor.activity", scope: [], actorId: "x", data: { toolKind: "read" } },
    { type: "actor.handoff", scope: [], actorId: "x", data: { toActorId: "y" } },
    { type: "actor.finished", scope: [], actorId: "x", data: {} },
    { type: "gate.resolved", scope: [], data: { gateId: "g1", port: "approve" } },
    {
      type: "actor.spawned",
      scope: [],
      actorId: "x",
      nodeId: "a",
      parentActorId: "p",
      data: { role: "@impl", harness: "codex" },
    },
    {
      type: "actor.activity",
      scope: [],
      actorId: "x",
      data: { toolKind: "edit", locations: [{ path: "src/a.ts", line: 1 }] },
    },
    { type: "actor.activity", scope: [], actorId: "x", data: { toolKind: "read" } },
    { type: "actor.handoff", scope: [], actorId: "x", data: { toActorId: "y" } },
    { type: "actor.finished", scope: [], actorId: "x", data: {} },
    {
      type: "edge.traversed",
      scope: [],
      data: { edgeId: "a->b", fromPort: "o", toNodeId: "b", tokenId: "t", isBackEdge: true },
    },
    { type: "edge.traversed", scope: [], data: { edgeId: "a->b", fromPort: "o", toNodeId: "b" } },
    { type: "usage.reported", scope: [], data: { tokens: 3, costUsd: 0.25 } },
    { type: "usage.reported", scope: [], data: { tokens: 4, costUsd: 0.5 } },
    { type: "run.failed", scope: [], data: { failure: "quota_exhausted" } },
  ],
  [
    created(),
    { type: "run.started", scope: [], data: {} },
    node("node.queued", SCOPES.l1, { execId: "e1", attempt: 1 }),
    { type: "exec.sealing", scope: SCOPES.l1, nodeId: "a", data: { port: "pass", output: {} } },
    {
      type: "check.finished",
      scope: SCOPES.l1,
      nodeId: "a",
      data: { checkId: "c", status: "fail" },
    },
    { type: "node.failed", scope: SCOPES.l1, nodeId: "a", data: { failure: "crash" } },
    node("node.started", SCOPES.l1, { execId: "e1", attempt: 1 }),
    node("node.started", SCOPES.l1, { execId: "e1", attempt: 2 }),
    { type: "node.completed", scope: SCOPES.l1, nodeId: "a", data: { port: "pass" } },
    { type: "node.started", scope: SCOPES.l1, nodeId: "a", execId: "e2", data: {} },
    { type: "node.failed", scope: SCOPES.l1, nodeId: "a", data: { failure: "timeout" } },
    { type: "node.started", scope: SCOPES.l1, nodeId: "a", execId: "e2", data: {} },
    node("node.queued", SCOPES.l1, { execId: "e2", attempt: 2 }),
    { type: "loop.iteration.started", scope: SCOPES.l2, data: {} },
    { type: "loop.iteration.started", scope: SCOPES.l1, data: {} },
    { type: "gate.opened", scope: SCOPES.l1, data: { gateId: "stale-g" } },
    { type: "gate.opened", scope: SCOPES.l2, data: { gateId: "g-ok" } },
    {
      type: "gate.resolved",
      scope: SCOPES.l2,
      data: {
        gateId: "g-ok",
        port: "approve",
        attestation: {
          kind: "human_approval",
          gateId: "g-ok",
          port: "pushback",
          policyDigest: "p",
        },
      },
    },
    {
      type: "gate.opened",
      scope: SCOPES.l2,
      data: { gateId: "g-other" },
    },
    {
      type: "gate.resolved",
      scope: SCOPES.l2,
      data: {
        gateId: "g-other",
        port: "approve",
        attestation: {
          kind: "human_approval",
          gateId: "g-ok",
          port: "approve",
          policyDigest: "p",
        },
      },
    },
    {
      type: "gate.opened",
      scope: SCOPES.l2,
      data: { gateId: "g-mp" },
    },
    {
      type: "gate.resolved",
      scope: SCOPES.l2,
      data: {
        gateId: "g-mp",
        port: "approve",
        attestation: machineProof,
      },
    },
  ],
  [
    {
      type: "node.queued",
      scope: [
        { key: "k", node: "X", kind: "map" },
        { shadow: undefined, branch: "a", node: "P", kind: "par" } as unknown as Seg,
        { humanRound: 0, iteration: 1, node: "L", kind: "loop" },
      ],
      nodeId: "a",
      data: {},
    },
    {
      type: "gate.opened",
      scope: [
        { key: "k", node: "X", kind: "map" },
        { branch: "a", node: "P", kind: "par" },
        { humanRound: 0, iteration: 1, node: "L", kind: "loop" },
      ],
      data: { gateId: "g-canon" },
    },
    {
      type: "loop.iteration.started",
      scope: [
        { key: "k", node: "X", kind: "map" },
        { branch: "a", node: "P", kind: "par" },
        { humanRound: 1, iteration: 2, node: "L", kind: "loop" },
      ] as unknown as ReadonlyArray<Seg>,
      data: {},
    },
    {
      type: "node.queued",
      scope: [
        { key: "k", node: "X", kind: "map" },
        { shadow: true, branch: "b", node: "P", kind: "par" },
      ],
      nodeId: "b",
      data: {},
    },
    { type: "gate.opened", scope: [], data: { gateId: "g-sel-ok" } },
    {
      type: "gate.resolved",
      scope: [],
      data: {
        gateId: "g-sel-ok",
        port: "approve",
        selectedKey: "A",
        attestation: {
          kind: "human_approval",
          gateId: "g-sel-ok",
          port: "approve",
          selectedKey: "A",
          policyDigest: "p",
          sourceTreeSha: "s",
          artifactDigest: "a",
        },
      },
    },
    { type: "gate.opened", scope: [], data: { gateId: "g-sel-bad" } },
    {
      type: "gate.resolved",
      scope: [],
      data: {
        gateId: "g-sel-bad",
        port: "approve",
        selectedKey: "A",
        attestation: {
          kind: "human_approval",
          gateId: "g-sel-bad",
          port: "approve",
          selectedKey: "B",
          policyDigest: "p",
        },
      },
    },
    { type: "gate.opened", scope: [], data: { gateId: "g-bad-policy" } },
    {
      type: "gate.resolved",
      scope: [],
      data: {
        gateId: "g-bad-policy",
        port: "approve",
        attestation: { kind: "human_approval", gateId: "g-bad-policy", port: "approve" } as never,
      },
    },
    { type: "gate.opened", scope: [], data: { gateId: "g-bad-src" } },
    {
      type: "gate.resolved",
      scope: [],
      data: {
        gateId: "g-bad-src",
        port: "approve",
        attestation: {
          kind: "human_approval",
          gateId: "g-bad-src",
          port: "approve",
          policyDigest: "p",
          sourceTreeSha: 1,
        } as never,
      },
    },
    { type: "gate.opened", scope: [], data: { gateId: "g-bad-art" } },
    {
      type: "gate.resolved",
      scope: [],
      data: {
        gateId: "g-bad-art",
        port: "approve",
        attestation: {
          kind: "human_approval",
          gateId: "g-bad-art",
          port: "approve",
          policyDigest: "p",
          artifactDigest: 1,
        } as never,
      },
    },
    { type: "gate.opened", scope: [], data: { gateId: "g-null-att" } },
    {
      type: "gate.resolved",
      scope: [],
      data: { gateId: "g-null-att", port: "approve", attestation: null as never },
    },
    { type: "gate.opened", scope: [], data: { gateId: "g-str-att" } },
    {
      type: "gate.resolved",
      scope: [],
      data: { gateId: "g-str-att", port: "approve", attestation: "bad" as never },
    },
    { type: "gate.opened", scope: [], data: { gateId: "g-bad-kind" } },
    {
      type: "gate.resolved",
      scope: [],
      data: {
        gateId: "g-bad-kind",
        port: "approve",
        attestation: {
          kind: "other",
          gateId: "g-bad-kind",
          port: "approve",
          policyDigest: "p",
        } as never,
      },
    },
    {
      type: "proof.issued",
      scope: [],
      data: { attestation: { ...machineProof, treeKind: "combined" } },
    },
    { type: "proof.issued", scope: [], data: { attestation: null as never } },
    { type: "proof.issued", scope: [], data: { attestation: "bad" as never } },
    { type: "proof.issued", scope: [], data: undefined as never },
    { type: "proof.issued", scope: [], data: { attestation: { kind: "machine_proof" } as never } },
    {
      type: "proof.issued",
      scope: [],
      data: { attestation: { ...machineProof, kind: "human_approval" } as never },
    },
    {
      type: "proof.issued",
      scope: [],
      data: { attestation: { ...machineProof, checkId: undefined } as never },
    },
    {
      type: "proof.issued",
      scope: [],
      data: { attestation: { ...machineProof, covers: ["lint", 1] } as never },
    },
    {
      type: "proof.issued",
      scope: [],
      data: { attestation: { ...machineProof, checkSpecDigest: undefined } as never },
    },
    {
      type: "proof.issued",
      scope: [],
      data: { attestation: { ...machineProof, toolchainDigest: undefined } as never },
    },
    {
      type: "proof.issued",
      scope: [],
      data: { attestation: { ...machineProof, depsDigest: undefined } as never },
    },
    {
      type: "proof.issued",
      scope: [],
      data: { attestation: { ...machineProof, treeSha: undefined } as never },
    },
    {
      type: "proof.issued",
      scope: [],
      data: { attestation: { ...machineProof, treeKind: "base" } as never },
    },
    {
      type: "proof.issued",
      scope: [],
      data: { attestation: { ...machineProof, status: "fail" } as never },
    },
    {
      type: "proof.issued",
      scope: [],
      data: { attestation: { ...machineProof, covers: "lint" } as never },
    },
    {
      type: "proof.issued",
      scope: [],
      data: { attestation: { ...machineProof, covers: [1] } as never },
    },
  ],
];

/** Constructed histories first, then a fixed-seed sample of random ones. */
export const histories: ReadonlyArray<ReadonlyArray<DurableEvent>> = [
  ...constructed,
  ...fc.sample(fc.array(draft, { maxLength: 24 }), { seed: 20261218, numRuns: 120 }),
].map(stamp);
