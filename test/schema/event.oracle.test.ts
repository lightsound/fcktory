import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import { Result, Schema } from "effect";
import { schemaCases, type SchemaCase } from "./cases.ts";
import { CREATED_DATA } from "../support/created.ts";

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

const decode = async (plan: SchemaCase) => {
  const schemas = await import("../../src/schema/event.ts");
  const codec = schemas[plan.codec] as Schema.Codec<unknown>;
  const decoded = Schema.decodeUnknownResult(codec)(plan.value);
  return Result.isSuccess(decoded) ? { valid: true, value: decoded.success } : { valid: false };
};

const ulidModel = (ts: number, gseq: number) => {
  if (!Number.isInteger(ts) || ts < 0 || ts > 0xffff_ffff_ffff) {
    return { error: true, hasMessage: true };
  }
  if (!Number.isSafeInteger(gseq) || gseq < 1) {
    return { error: true, hasMessage: true };
  }
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const encode = (n: number, len: number) => {
    let v = BigInt(n);
    const digits: Array<string> = [];
    for (let i = 0; i < len; i += 1) {
      digits.unshift(alphabet[Number(v % 32n)]!);
      v /= 32n;
    }
    return digits.join("");
  };
  return encode(ts, 10) + encode(gseq, 16);
};

oracleProperty({
  id: "ulid-format",
  law: {
    statement:
      "formatUlid(ts, gseq) produces a 26-character Crockford Base32 ULID whose first 10 characters encode the 48-bit timestamp and last 16 characters encode gseq, rejecting out-of-range or non-integer inputs.",
    authority: "docs/architecture-blueprint.md §3-2 and M1 audit B1",
    limits: "Non-negative 48-bit integer timestamps and positive safe integer gseq.",
  },
  histories: [
    { ts: 0, gseq: 1 },
    { ts: 1234, gseq: 35 },
    { ts: 1_766_000_000_000, gseq: 1025 },
    { ts: 0xffff_ffff_ffff, gseq: Number.MAX_SAFE_INTEGER },
    { ts: -1, gseq: 1 },
    { ts: 0xffff_ffff_ffff + 1, gseq: 1 },
    { ts: 1.5, gseq: 1 },
    { ts: NaN, gseq: 1 },
    { ts: 0, gseq: 0 },
    { ts: 0, gseq: -1 },
    { ts: 0, gseq: 1.5 },
    { ts: 0, gseq: Number.MAX_SAFE_INTEGER + 1 },
  ],
  label: (plan) => `ts=${plan.ts},gseq=${plan.gseq}`,
  model: (plan) => ulidModel(plan.ts, plan.gseq),
  driver: async (plan, observe) => {
    try {
      const { formatUlid } = await import("../../src/schema/event.ts");
      observe("ulid", formatUlid(plan.ts, plan.gseq));
    } catch (error) {
      observe("ulid", {
        error: true,
        hasMessage: error instanceof Error && error.message.length > 0,
      });
    }
  },
  check: (_plan, trace, expected) =>
    differs("ulid", "formatUlid", valueAt(trace, "ulid"), expected) ?? pass,
  owns: ["src/schema/event.ts#formatUlid"],
});

oracleProperty({
  id: "wire-schemas",
  law: {
    statement:
      "Each wire codec accepts exactly its documented vocabulary and shape: the 7 stations, 15 failure kinds, 10 ACP tool kinds, every durable event type, the three Seg kinds (non-negative integer iteration/humanRound), the 9 artifact kinds, the two independent attestation kinds (machine proofs only with status pass), the v1 envelope with positive seq/gseq/attempt/causedBy and non-negative ts, and the four ephemeral types without seq or id; an accepted value decodes to itself.",
    authority: "docs/architecture-blueprint.md §3-1 / §3-2 and the M1 Phase 2 brief §1-1",
    limits:
      "Envelope `data` is not validated per type here; its static type is narrowed by `DurableEvent`.",
  },
  histories: schemaCases,
  label: (plan) => `${plan.codec}:${plan.name}`,
  model: (plan) => (plan.valid ? { valid: true, value: plan.value } : { valid: false }),
  driver: async (plan, observe) => {
    try {
      observe("decoded", await decode(plan));
    } catch (error) {
      observe("decoded", { error: String(error) });
    }
  },
  check: (_plan, trace, expected) =>
    differs("decoded", "schema", valueAt(trace, "decoded"), expected) ?? pass,
  owns: ["src/schema/event.ts"],
});

interface DataCase {
  readonly type: string;
  readonly name: string;
  readonly value: unknown;
  readonly valid: boolean;
}

const okData = (type: string, name: string, value: unknown): DataCase => ({
  type,
  name,
  value,
  valid: true,
});
const badData = (type: string, name: string, value: unknown): DataCase => ({
  type,
  name,
  value,
  valid: false,
});

const dataProof = {
  kind: "machine_proof",
  checkId: "lint",
  checkSpecDigest: "s",
  toolchainDigest: "t",
  depsDigest: "d",
  treeSha: "tree",
  treeKind: "source",
  status: "pass",
  covers: ["lint"],
};

const dataArtifact = {
  artifactId: "a1",
  kind: "log",
  title: "t",
  mimeType: "text/plain",
  byteSize: 1,
  sha256: "h",
  uri: "blob:h",
};

const FIRST = { index: 0, vendor: "anthropic", model: "opus" };
const SPENT = { vendor: "openai", accountId: "a", model: "gpt", why: "quota_exhausted" };
const PART = {
  nodeId: "review",
  scope: [{ kind: "par", node: "p", branch: "b" }],
  why: "quota_exhausted",
  vendor: "openai",
  model: "gpt",
};

// M4-4a-1 (m4-council-replay.md §3, §4, §7).
const REVIEW = {
  v: 1,
  reviewers: [{ role: "@reviewer_a", focus: "安全性" }, { role: "@reviewer_b" }],
  verify: { roles: [{ role: "@verifier", escalateTo: "@verifier_strong" }, { role: "@other" }] },
  stopWhenUnchanged: 2,
};
const REPLAY = { caseId: "case-1", sourceRunId: "r0", caseDigest: "d".repeat(64), scope: "full" };
const REVIEW_REF = { nodeId: "review_a", scope: [{ kind: "par", node: "p", branch: "a" }] };
const RECONCILED = {
  v: 1,
  agreed: ["x1#0"],
  solo: ["x1#1"],
  contested: ["x2#1"],
  groups: [
    { kind: "contested", members: ["x2#1"], marks: ["near", "verdict_mismatch"] },
    { kind: "solo", members: ["x1#1", "x3#0"], marks: ["same_vendor", "unplaced"] },
    { kind: "agreed", members: ["x1#0", "x2#0"] },
  ],
  unread: [REVIEW_REF],
  unstructured: [{ ...REVIEW_REF, nodeId: "review_b" }],
};
const soloGroups = (listed: number, more?: number) => ({
  ...RECONCILED,
  agreed: [],
  contested: [],
  solo: Array.from({ length: listed + (more ?? 0) }, (_, i) => `x#${i}`),
  groups: Array.from({ length: listed }, (_, i) => ({ kind: "solo", members: [`x#${i}`] })),
  ...(more === undefined ? {} : { more }),
});
const badReconciled: ReadonlyArray<readonly [string, object]> = [
  ["an unknown version", { ...RECONCILED, v: 2 }],
  ["the new fields without a version", { ...RECONCILED, v: undefined }],
  ["no groups", { ...RECONCILED, groups: undefined }],
  ["no word on the unread", { ...RECONCILED, unread: undefined }],
  ["no word on the unstructured", { ...RECONCILED, unstructured: undefined }],
  ["101 groups", soloGroups(101)],
  ["zero more groups", { ...soloGroups(100), more: 0 }],
  ["groups dropped without a count", { ...soloGroups(100, 1), more: undefined }],
  ["more groups than there are", { ...soloGroups(100, 1), more: 2 }],
  ["a group of nothing", { ...soloGroups(1), groups: [{ kind: "solo", members: [] }] }],
  ["an unknown kind", { ...soloGroups(1), groups: [{ kind: "majority", members: ["x#0"] }] }],
  [
    "an unknown mark",
    { ...soloGroups(1), groups: [{ kind: "solo", members: ["x#0"], marks: ["ok"] }] },
  ],
  ["more groups than listed, with room left", { ...soloGroups(99, 1) }],
  ["none listed, but more", soloGroups(0, 3)],
  [
    "a group whose first finding is on another kind's list",
    { ...RECONCILED, groups: RECONCILED.groups.map((group) => ({ ...group, kind: "solo" })) },
  ],
  [
    "a group whose first finding is on no list",
    { ...soloGroups(1), groups: [{ kind: "solo", members: ["y#9", "x#0"] }] },
  ],
  ["an unread review without its scope", { ...RECONCILED, unread: [{ nodeId: "a" }] }],
];

const dataCases: ReadonlyArray<DataCase> = [
  okData("run.created", "with its review settings", { ...CREATED_DATA, review: REVIEW }),
  okData("run.created", "with one reviewer and no verifier", {
    ...CREATED_DATA,
    review: { ...REVIEW, reviewers: [{ role: "@r" }], verify: false, stopWhenUnchanged: 1 },
  }),
  okData("run.created", "with a verifier that never escalates", {
    ...CREATED_DATA,
    review: { ...REVIEW, verify: { roles: [{ role: "@verifier" }] } },
  }),
  ...(
    [
      ["no version", { v: undefined }],
      ["an unknown version", { v: 2 }],
      ["no reviewers", { reviewers: [] }],
      ["a reviewer without a role", { reviewers: [{ focus: "x" }] }],
      ["a numeric focus", { reviewers: [{ role: "@r", focus: 1 }] }],
      ["no word on the verifier", { verify: undefined }],
      ["verify: true", { verify: true }],
      ["a verifier without a role", { verify: { roles: [{ escalateTo: "@x" }] } }],
      ["verifiers, but none", { verify: { roles: [] } }],
      ["a verifier not in a list", { verify: { role: "@x" } }],
      ["a stop after 0 rounds", { stopWhenUnchanged: 0 }],
      ["a stop after 1.5 rounds", { stopWhenUnchanged: 1.5 }],
      ["no stop", { stopWhenUnchanged: undefined }],
    ] as const
  ).map(([name, over]) =>
    badData("run.created", `review settings with ${name}`, {
      ...CREATED_DATA,
      review: { ...REVIEW, ...over },
    }),
  ),
  ...["full", "review"].map((scope) =>
    okData("run.created", `a replay of scope ${scope}`, {
      ...CREATED_DATA,
      parentRunId: "r0",
      replay: { ...REPLAY, scope },
    }),
  ),
  okData("run.created", "a replay of a review, with the tree its change is of", {
    ...CREATED_DATA,
    parentRunId: "r0",
    replay: { ...REPLAY, scope: "review", baseTreeSha: "b1" },
  }),
  badData("run.created", "a replay whose change is of no tree", {
    ...CREATED_DATA,
    parentRunId: "r0",
    replay: { ...REPLAY, scope: "review", baseTreeSha: 1 },
  }),
  ...(["caseId", "sourceRunId", "caseDigest", "scope"] as const).map((field) =>
    badData("run.created", `a replay without ${field}`, {
      ...CREATED_DATA,
      parentRunId: "r0",
      replay: { ...REPLAY, [field]: undefined },
    }),
  ),
  ...[undefined, "other"].map((parentRunId) =>
    badData("run.created", `a replay of r0 whose parent is ${parentRunId}`, {
      ...CREATED_DATA,
      parentRunId,
      replay: REPLAY,
    }),
  ),
  ...["", "d", "D".repeat(64)].map((caseDigest) =>
    badData("run.created", `a replay of a case of digest '${caseDigest}'`, {
      ...CREATED_DATA,
      parentRunId: "r0",
      replay: { ...REPLAY, caseDigest },
    }),
  ),
  badData("run.created", "a replay of an unknown scope", {
    ...CREATED_DATA,
    parentRunId: "r0",
    replay: { ...REPLAY, scope: "ship" },
  }),
  okData("node.started", "with what a review was shown", { sourceFingerprint: "0a".repeat(32) }),
  ...["", "0a", "0A".repeat(32), `${"0a".repeat(32)}\n`, "0a".repeat(33), 1].map((print) =>
    badData("node.started", `a fingerprint ${JSON.stringify(print)}`, { sourceFingerprint: print }),
  ),
  ...(
    [
      ["reconciled by rule 1", RECONCILED],
      ["100 groups", soloGroups(100)],
      ["100 groups and more", soloGroups(100, 1)],
      ["nothing found", { ...soloGroups(0), unread: [], unstructured: [] }],
    ] as const
  ).flatMap(([name, value]) => [
    okData("findings.reconciled", name, value),
    okData("gate.opened", `findings: ${name}`, { gateId: "g", findings: value }),
  ]),
  ...badReconciled.flatMap(([name, value]) => [
    badData("findings.reconciled", name, value),
    badData("gate.opened", `findings: ${name}`, { gateId: "g", findings: value }),
  ]),
  badData("gate.opened", "findings of no rule", {
    gateId: "g",
    findings: { agreed: [], solo: [], contested: [] },
  }),
  // D17 (m2-contract §1): run.created carries the Plan's material, so it is never empty.
  badData("run.created", "empty", {}),
  okData("run.created", "the Plan's material", CREATED_DATA),
  okData("run.created", "with optionals", { ...CREATED_DATA, parentRunId: "p1" }),
  badData("run.created", "numeric parentRunId", { ...CREATED_DATA, parentRunId: 1 }),
  badData("run.created", "an unknown mode", { ...CREATED_DATA, mode: "dry" }),
  badData("run.created", "no env", { ...CREATED_DATA, env: undefined }),
  okData("run.failed", "with its cause", {
    failure: "refusal",
    cause: { nodeId: "s", scope: [], why: "ship_blocked", port: "blocked" },
  }),
  badData("run.failed", "an unknown cause", {
    failure: "refusal",
    cause: { nodeId: "s", scope: [], why: "bad" },
  }),
  // M4-3a (m4-quota-switch.md §3): every field is optional, so older logs read as they were.
  okData("run.created", "with its quota policy", {
    ...CREATED_DATA,
    quota: { switchAfterMs: 0, waitUpToMs: 18_000_000, onMissing: "proceed" },
  }),
  badData("run.created", "a negative quota wait", {
    ...CREATED_DATA,
    quota: { switchAfterMs: 0, waitUpToMs: -1, onMissing: "proceed" },
  }),
  badData("run.created", "an endless quota wait", {
    ...CREATED_DATA,
    quota: { switchAfterMs: 0, waitUpToMs: Number.POSITIVE_INFINITY, onMissing: "proceed" },
  }),
  okData("run.created", "a quota policy that suspends, and never waits", {
    ...CREATED_DATA,
    quota: { switchAfterMs: 0, waitUpToMs: 0, onMissing: "suspend" },
  }),
  ...[undefined, "skip"].map((onMissing) =>
    badData("run.created", `onMissing ${String(onMissing)}`, {
      ...CREATED_DATA,
      quota: { switchAfterMs: 0, waitUpToMs: 0, onMissing },
    }),
  ),
  badData("run.created", "half a quota policy", {
    ...CREATED_DATA,
    quota: { switchAfterMs: 0, onMissing: "proceed" },
  }),
  okData("node.started", "without a binding", {}),
  okData("node.started", "on its first binding", { binding: FIRST }),
  okData("node.started", "switched", {
    binding: {
      index: 1,
      vendor: "openai",
      model: "gpt",
      switched: { from: FIRST, why: "quota_exhausted", resumeAt: 5 },
    },
  }),
  okData("node.started", "switched, with no reset known", {
    binding: { ...FIRST, index: 15, switched: { from: FIRST, why: "reserve" } },
  }),
  ...[-1, 0.5, 16, Number.NaN, "1", undefined].map((index) =>
    badData("node.started", `binding index ${String(index)}`, { binding: { ...FIRST, index } }),
  ),
  badData("node.started", "an unknown vendor", { binding: { ...FIRST, vendor: "x" } }),
  badData("node.started", "an unknown reason", {
    binding: { ...FIRST, switched: { from: FIRST, why: "crash" } },
  }),
  okData("node.failed", "a quota stop", {
    failure: "quota_exhausted",
    quota: { ...SPENT, resumeAt: 5 },
  }),
  okData("node.failed", "a rate limit, with no reset known", {
    failure: "rate_limited",
    quota: { ...SPENT, why: "rate_limited" },
  }),
  okData("node.failed", "how its CLI ended", { failure: "crash", detail: "exit code 1" }),
  badData("node.failed", "a detail of two lines", { failure: "crash", detail: "a\nb" }),
  badData("node.failed", "quota on another failure", {
    failure: "crash",
    quota: SPENT,
  }),
  okData("node.failed", "a part given up as missing", {
    failure: "quota_exhausted",
    quota: { ...SPENT, why: "reserve", missed: true },
  }),
  ...(
    [
      ["no model", { model: undefined }],
      ["no reason", { why: undefined }],
      ["an unknown reason", { why: "crash" }],
      ["missed: false", { missed: false }],
    ] as const
  ).map(([name, over]) =>
    badData("node.failed", `a quota stop with ${name}`, {
      failure: "quota_exhausted",
      quota: { ...SPENT, ...over },
    }),
  ),
  badData("node.failed", "a fractional reset", {
    failure: "quota_exhausted",
    quota: { ...SPENT, resumeAt: 1.5 },
  }),
  okData("run.held", "waiting", { mode: "waiting", parts: [{ ...PART, resumeAt: 0 }] }),
  okData("run.held", "suspended, with no reset known", { mode: "suspended", parts: [PART] }),
  okData("run.held", "as many parts as it lists, and more", {
    mode: "suspended",
    parts: Array.from({ length: 100 }, () => PART),
    more: 1,
  }),
  badData("run.held", "no parts", { mode: "suspended", parts: [] }),
  badData("run.held", "too many parts", {
    mode: "suspended",
    parts: Array.from({ length: 101 }, () => PART),
  }),
  badData("run.held", "zero more", { mode: "suspended", parts: [PART], more: 0 }),
  badData("run.held", "an unknown mode", { mode: "paused", parts: [PART] }),
  ...[Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5].map((resumeAt) =>
    badData("run.held", `resumeAt ${resumeAt}`, {
      mode: "waiting",
      parts: [{ ...PART, resumeAt }],
    }),
  ),
  // Other events carry the same names without a bound (audit 1: Codex 2, Opus N5).
  okData("run.held", "names of any length, and empty ones", {
    mode: "waiting",
    parts: [
      { ...PART, nodeId: "", model: "" },
      {
        ...PART,
        nodeId: "n".repeat(1025),
        model: "m".repeat(257),
        scope: Array.from({ length: 65 }, () => ({ kind: "map", node: "", key: "k".repeat(4097) })),
      },
    ],
  }),
  okData("run.held", "no wait left", { mode: "waiting", parts: [] }),
  badData("run.held", "none listed, but more", { mode: "waiting", parts: [], more: 1 }),
  okData("gate.opened", "with a vendor that made and reviewed", {
    gateId: "g",
    sharedVendors: ["anthropic", "openai", "google", "cognition"],
  }),
  ...[[], ["anthropic", "anthropic"], ["Anthropic"], ["anthropic\u001b[2J"], "anthropic"].map(
    (sharedVendors) =>
      badData("gate.opened", `sharedVendors ${JSON.stringify(sharedVendors)}`, {
        gateId: "g",
        sharedVendors,
      }),
  ),
  okData("gate.opened", "with reviews that are missing", {
    gateId: "g",
    missing: { parts: Array.from({ length: 100 }, () => PART), more: 1 },
  }),
  ...(
    [
      ["no missing part", { parts: [] }],
      ["too many missing parts", { parts: Array.from({ length: 101 }, () => PART) }],
      ["zero more missing", { parts: [PART], more: 0 }],
      ["a missing part without its AI", { parts: [{ ...PART, model: undefined }] }],
    ] as const
  ).map(([name, missing]) => badData("gate.opened", name, { gateId: "g", missing })),
  okData("run.failed", "with a detail of 500 characters", {
    failure: "crash",
    cause: { nodeId: "s", scope: [], why: "defect", detail: "理".repeat(500) },
  }),
  ...[
    "",
    "x".repeat(501),
    "a\nb",
    "a\u001b[2J",
    "a\u0085b",
    "a\u2028b",
    "a\u202eb",
    "a\u200eb",
    "a\u200fb",
    "a\u061cb",
    "a\ufeffb",
    "a\ud800b",
  ].map((detail) =>
    badData("run.failed", `a detail ${JSON.stringify(detail.slice(0, 8))} of ${detail.length}`, {
      failure: "crash",
      cause: { nodeId: "s", scope: [], why: "defect", detail },
    }),
  ),
  okData("quota.observed", "a claude rate_limit_event", {
    vendor: "anthropic",
    accountId: "sub-a",
    status: "allowed_warning",
    utilization: 0.91,
    resetsAt: 1_800_000_000_000,
    window: "seven_day",
  }),
  badData("quota.observed", "utilization above 1", {
    vendor: "anthropic",
    accountId: "sub-a",
    status: "allowed",
    utilization: 1.5,
  }),
  badData("quota.observed", "an unknown vendor", {
    vendor: "x",
    accountId: "sub-a",
    status: "allowed",
  }),
  ...[
    "run.started",
    "run.completed",
    "run.cancelled",
    "loop.iteration.started",
    "actor.finished",
  ].flatMap((type) => [
    okData(type, "empty object", {}),
    badData(type, "null", null),
    badData(type, "array", []),
    badData(type, "string", "x"),
    badData(type, "number", 1),
  ]),
  okData("run.failed", "valid", { failure: "crash" }),
  badData("run.failed", "bad failure", { failure: "boom" }),
  okData("map.expanded", "valid", { keys: ["a"] }),
  badData("map.expanded", "numeric key", { keys: [1] }),
  okData("join.resolved", "valid", { port: "all" }),
  badData("join.resolved", "missing port", {}),
  okData("node.queued", "empty", {}),
  okData("node.queued", "with optionals", { station: "forge", viaEdgeId: "e1" }),
  badData("node.queued", "bad station", { station: "mars" }),
  badData("node.queued", "numeric viaEdgeId", { viaEdgeId: 1 }),
  okData("node.started", "empty", {}),
  okData("node.started", "with station", { station: "lab_fast" }),
  badData("node.started", "bad station", { station: "mars" }),
  okData("exec.sealing", "valid", { port: "pass", output: { ok: true } }),
  badData("exec.sealing", "missing port", { output: {} }),
  badData("exec.sealing", "missing output", { port: "pass" }),
  okData("exec.sealed", "empty", {}),
  okData("exec.sealed", "with treeSha", { treeSha: "abc" }),
  badData("exec.sealed", "numeric treeSha", { treeSha: 1 }),
  okData("seal.drift", "valid", { expected: "a", actual: "b" }),
  badData("seal.drift", "missing expected", { actual: "b" }),
  badData("seal.drift", "missing actual", { expected: "a" }),
  okData("node.completed", "valid", { port: "pass" }),
  badData("node.completed", "numeric port", { port: 1 }),
  okData("node.failed", "valid", { failure: "timeout" }),
  badData("node.failed", "missing failure", {}),
  okData("proof.issued", "valid", { attestation: dataProof }),
  badData("proof.issued", "incomplete machine proof", { attestation: { kind: "machine_proof" } }),
  okData("edge.traversed", "minimal", { edgeId: "e", fromPort: "p", toNodeId: "n" }),
  okData("edge.traversed", "with optionals", {
    edgeId: "e",
    fromPort: "p",
    toNodeId: "n",
    tokenId: "t",
    isBackEdge: true,
  }),
  badData("edge.traversed", "missing edgeId", { fromPort: "p", toNodeId: "n" }),
  badData("edge.traversed", "missing fromPort", { edgeId: "e", toNodeId: "n" }),
  badData("edge.traversed", "missing toNodeId", { edgeId: "e", fromPort: "p" }),
  badData("edge.traversed", "string isBackEdge", {
    edgeId: "e",
    fromPort: "p",
    toNodeId: "n",
    isBackEdge: "yes",
  }),
  okData("actor.spawned", "valid", { role: "@impl", harness: "claude" }),
  badData("actor.spawned", "missing role", { harness: "claude" }),
  badData("actor.spawned", "missing harness", { role: "@impl" }),
  okData("actor.activity", "minimal", { toolKind: "read" }),
  okData("actor.activity", "with optionals", {
    toolKind: "edit",
    locations: [{ path: "a.ts", line: 10 }],
    gist80: "edited",
  }),
  badData("actor.activity", "location missing path", {
    toolKind: "edit",
    locations: [{ line: 10 }],
  }),
  badData("actor.activity", "bad toolKind", { toolKind: "write" }),
  badData("actor.activity", "non-finite line", {
    toolKind: "edit",
    locations: [{ path: "a.ts", line: Infinity }],
  }),
  okData("actor.handoff", "minimal", { toActorId: "a2" }),
  okData("actor.handoff", "with gist80", { toActorId: "a2", gist80: "done" }),
  badData("actor.handoff", "missing toActorId", {}),
  okData("check.finished", "minimal", { checkId: "c", status: "pass" }),
  okData("check.finished", "with covers", {
    checkId: "c",
    status: "inconclusive",
    covers: ["a"],
  }),
  badData("check.finished", "missing checkId", { status: "pass" }),
  badData("check.finished", "bad status", { checkId: "c", status: "skip" }),
  badData("check.finished", "numeric covers", { checkId: "c", status: "pass", covers: [1] }),
  okData("findings.reconciled", "valid", { agreed: ["a"], solo: [], contested: [] }),
  badData("findings.reconciled", "missing agreed", { solo: [], contested: [] }),
  badData("findings.reconciled", "missing solo", { agreed: [], contested: [] }),
  badData("findings.reconciled", "missing contested", { agreed: [], solo: [] }),
  okData("gate.opened", "minimal", { gateId: "g1" }),
  okData("gate.opened", "with options", { gateId: "g1", options: [{ id: "A" }] }),
  badData("gate.opened", "non-array options", { gateId: "g1", options: "A" }),
  okData("gate.resolved", "minimal", { gateId: "g1", port: "approve" }),
  okData("gate.resolved", "with selectedKey and attestation", {
    gateId: "g1",
    port: "approve",
    selectedKey: "A",
    attestation: {
      kind: "human_approval",
      gateId: "g1",
      port: "approve",
      selectedKey: "A",
      policyDigest: "p",
    },
  }),
  badData("gate.resolved", "missing port", { gateId: "g1" }),
  badData("gate.resolved", "bad attestation", {
    gateId: "g1",
    port: "approve",
    attestation: { kind: "human_approval", gateId: "g1" },
  }),
  okData("ship.completed", "shipped", { port: "shipped" }),
  badData("ship.completed", "unknown port", { port: "merged" }),
  okData("artifact.created", "valid", { artifact: dataArtifact }),
  badData("artifact.created", "bad artifact", { artifact: { artifactId: "a" } }),
  okData("usage.reported", "minimal", { tokens: 10, costUsd: 0.5 }),
  okData("usage.reported", "with station", { tokens: 10, costUsd: 0.5, station: "forge" }),
  badData("usage.reported", "missing costUsd", { tokens: 10 }),
  badData("usage.reported", "non-finite tokens", { tokens: Infinity, costUsd: 0.5 }),
  badData("usage.reported", "bad station", { tokens: 10, costUsd: 0.5, station: "mars" }),
  okData("score.recorded", "valid", { scorer: "s", label: "good", score: 1 }),
  badData("score.recorded", "missing scorer", { label: "good", score: 1 }),
  badData("score.recorded", "missing label", { scorer: "s", score: 1 }),
  badData("score.recorded", "string score", { scorer: "s", label: "good", score: "high" }),
];

oracleProperty({
  id: "durable-event-data",
  law: {
    statement:
      "Each durable event type's data codec validates its documented fields and preserves decoded values while rejecting malformed payloads.",
    authority: "src/schema/types.ts DurableEventData and M1 Phase 2 final edge-case #3",
    limits: "Representative valid and invalid payloads for all 29 durable event types.",
  },
  histories: dataCases,
  label: (plan) => `${plan.type}:${plan.name}`,
  model: (plan) => (plan.valid ? { valid: true, value: plan.value } : { valid: false }),
  driver: async (plan, observe) => {
    try {
      const { DurableEventData } = await import("../../src/schema/event.ts");
      const codec = DurableEventData[
        plan.type as keyof typeof DurableEventData
      ] as Schema.Codec<unknown>;
      const decoded = Schema.decodeUnknownResult(codec)(plan.value);
      observe(
        "valid",
        Result.isSuccess(decoded) ? { valid: true, value: decoded.success } : { valid: false },
      );
    } catch (error) {
      observe("valid", { error: String(error) });
    }
  },
  check: (_plan, trace, expected) =>
    differs("valid", "data", valueAt(trace, "valid"), expected) ?? pass,
  owns: ["src/schema/event.ts#DurableEventData"],
});
