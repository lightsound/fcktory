import type { Effect } from "effect";
import type { GateView, RunState } from "../reducer/types.ts";
import type { ArtifactRef, GateContext, GateRiskReport, RunHeld, Seg } from "../schema/types.ts";
import { findingsLines, type ToldFindings } from "./findings.ts";
import { missingLines } from "./held.ts";
import { inline } from "./name.ts";
import { replayRefusal } from "../schema/replay.ts";
import { type Stop, STOPPED, stopLines } from "./stops.ts";

/** Display payload for one Human Gate across CLI, Threadbear, or external chat surfaces. */
export interface GateCard {
  readonly runId: string;
  readonly gateId: string;
  readonly nodeId: string | null;
  readonly scope: ReadonlyArray<Seg>;
  readonly status: GateView["status"];
  readonly options?: ReadonlyArray<string>;
  readonly sourceTreeSha?: string;
  readonly previousApprovedTreeSha?: string;
  readonly policyDigest?: string;
  readonly sharedVendors?: GateContext["sharedVendors"];
  /** The reviews a quota cost: none of them approved. */
  readonly missing?: GateContext["missing"];
  /** The loops that ended without passing before it; absent where the log is out of reach. */
  readonly stops?: ReadonlyArray<Stop>;
  /** What the councils of this round found, by ids alone. */
  readonly findings?: GateContext["findings"];
  /** The same in the words of the reviews; absent where the run's log is out of reach. */
  readonly told?: ToldFindings;
  /** A log was at hand, but it could not be shown to be the one this Gate is in. */
  readonly isLogDoubtful?: boolean;
  readonly risk?: GateRiskReport;
  readonly diffArtifact?: ArtifactRef;
  readonly diffPreview?: string;
  readonly diffTruncated?: boolean;
  readonly diffNote?: string;
  readonly artifacts?: ReadonlyArray<ArtifactRef>;
  readonly port: string | null;
  readonly selectedKey: string | null;
  readonly comment?: string;
  /** Its run is a replay, so it takes no answer (m4-council-replay.md §4). */
  readonly replay?: true;
}

/** Snapshot returned by `GET /runs/:id/snapshot` or `readSnapshot`. */
export interface RunSnapshot {
  readonly asOfSeq: number;
  readonly state: RunState;
}

/** Idempotent answer payload for a Human Gate. */
export interface GateAnswerInput {
  readonly runId: string;
  readonly gateId: string;
  readonly port: string;
  readonly selectedKey?: string;
  readonly comment?: string;
  readonly sourceTreeSha?: string;
  readonly artifactDigest?: string;
  readonly policyDigest?: string;
  readonly idempotencyKey?: string;
}

/** Durable acceptance receipt returned by mutating FactoryApi endpoints. */
export interface AcceptedCommand {
  readonly runId: string;
  readonly seq: number;
}

/** Minimal contract every human-facing surface (CLI, Threadbear, chat) implements. */
export interface SurfaceAdapter<E = unknown> {
  readonly presentGate: (card: GateCard) => Effect.Effect<void, E>;
  readonly fetchSnapshot: (runId: string) => Effect.Effect<RunSnapshot, E>;
  readonly submitGateAnswer: (answer: GateAnswerInput) => Effect.Effect<AcceptedCommand, E>;
}

/** Optional target flags propagated from `gate show` into rendered answer hints. */
interface GateCardTarget {
  readonly url?: string;
  readonly db?: string;
  readonly stateDir?: string;
}

/** Runtime guard for plain JSON object records. */
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isStringArray = (v: unknown): v is ReadonlyArray<string> =>
  Array.isArray(v) && v.every((item) => typeof item === "string");

const isSeg = (v: unknown): v is Seg =>
  isRecord(v) &&
  typeof v.node === "string" &&
  ((v.kind === "loop" &&
    typeof v.iteration === "number" &&
    Number.isFinite(v.iteration) &&
    typeof v.humanRound === "number" &&
    Number.isFinite(v.humanRound)) ||
    (v.kind === "map" && typeof v.key === "string") ||
    (v.kind === "par" &&
      typeof v.branch === "string" &&
      (v.shadow === undefined || typeof v.shadow === "boolean")));

const isArtifactRef = (v: unknown): v is ArtifactRef =>
  isRecord(v) &&
  typeof v.artifactId === "string" &&
  typeof v.kind === "string" &&
  typeof v.title === "string" &&
  typeof v.mimeType === "string" &&
  typeof v.byteSize === "number" &&
  Number.isFinite(v.byteSize) &&
  typeof v.sha256 === "string" &&
  typeof v.uri === "string";

const isGateRiskReport = (v: unknown): v is GateRiskReport =>
  isRecord(v) &&
  (v.tier === "tier0" || v.tier === "tier1" || v.tier === "tier2") &&
  isStringArray(v.reasons) &&
  isStringArray(v.changedPaths) &&
  isStringArray(v.deletedPaths) &&
  isStringArray(v.protectedHits);

const VENDORS: ReadonlySet<unknown> = new Set(["anthropic", "openai", "google", "cognition"]);

const MAX_HELD_PARTS = 100;
const HELD_WHYS: ReadonlySet<unknown> = new Set(["quota_exhausted", "rate_limited", "reserve"]);

const isHeldPart = (v: unknown): boolean =>
  isRecord(v) &&
  typeof v.nodeId === "string" &&
  Array.isArray(v.scope) &&
  v.scope.every(isSeg) &&
  HELD_WHYS.has(v.why) &&
  VENDORS.has(v.vendor) &&
  typeof v.model === "string" &&
  (v.resumeAt === undefined || (Number.isSafeInteger(v.resumeAt) && (v.resumeAt as number) >= 0));

const isHeldParts = (v: unknown): v is Record<string, unknown> & Pick<RunHeld, "parts" | "more"> =>
  isRecord(v) &&
  Array.isArray(v.parts) &&
  v.parts.length <= MAX_HELD_PARTS &&
  v.parts.every(isHeldPart) &&
  (v.more === undefined || (Number.isSafeInteger(v.more) && (v.more as number) > 0));

const isPlace = (v: unknown): boolean =>
  isRecord(v) && typeof v.nodeId === "string" && Array.isArray(v.scope) && v.scope.every(isSeg);

const FOUND_KINDS: ReadonlySet<unknown> = new Set(["agreed", "solo", "contested"]);
const FOUND_MARKS: ReadonlySet<unknown> = new Set([
  "near",
  "same_vendor",
  "verdict_mismatch",
  "unplaced",
]);

const isFoundGroup = (v: unknown): boolean =>
  isRecord(v) &&
  FOUND_KINDS.has(v.kind) &&
  isStringArray(v.members) &&
  v.members.length > 0 &&
  (v.marks === undefined || (Array.isArray(v.marks) && v.marks.every((m) => FOUND_MARKS.has(m))));

/** Only of the version known here: what another one means nobody could be told. */
const isFindings = (v: unknown): boolean =>
  isRecord(v) &&
  v.v === 1 &&
  isStringArray(v.agreed) &&
  isStringArray(v.solo) &&
  isStringArray(v.contested) &&
  Array.isArray(v.groups) &&
  v.groups.length <= MAX_HELD_PARTS &&
  v.groups.every(isFoundGroup) &&
  (v.more === undefined || (Number.isSafeInteger(v.more) && (v.more as number) > 0)) &&
  Array.isArray(v.unread) &&
  v.unread.every(isPlace) &&
  Array.isArray(v.unstructured) &&
  v.unstructured.every(isPlace);

/** Runtime shape guard for what a run waits for, decoded from SQLite JSON. */
export const isRunHeld = (v: unknown): v is RunHeld =>
  isHeldParts(v) && (v.mode === "waiting" || v.mode === "suspended");

/** Runtime shape guard for GateView entries decoded from HTTP snapshots or SQLite JSON. */
export const isGateView = (v: unknown): v is GateView =>
  isRecord(v) &&
  (v.status === "open" ||
    v.status === "resolved" ||
    v.status === "cancelled" ||
    v.status === "superseded") &&
  (v.nodeId === null || typeof v.nodeId === "string") &&
  (v.port === null || typeof v.port === "string") &&
  (v.selectedKey === null || typeof v.selectedKey === "string") &&
  Array.isArray(v.scope) &&
  v.scope.every(isSeg) &&
  (v.comment === undefined || typeof v.comment === "string") &&
  (v.sourceTreeSha === undefined || typeof v.sourceTreeSha === "string") &&
  (v.previousApprovedTreeSha === undefined || typeof v.previousApprovedTreeSha === "string") &&
  (v.diffArtifact === undefined || isArtifactRef(v.diffArtifact)) &&
  (v.risk === undefined || isGateRiskReport(v.risk)) &&
  (v.sharedVendors === undefined ||
    (Array.isArray(v.sharedVendors) &&
      v.sharedVendors.length > 0 &&
      new Set(v.sharedVendors).size === v.sharedVendors.length &&
      v.sharedVendors.every((vendor) => VENDORS.has(vendor)))) &&
  (v.missing === undefined || (isHeldParts(v.missing) && v.missing.parts.length > 0)) &&
  (v.findings === undefined || isFindings(v.findings)) &&
  (v.artifacts === undefined || (Array.isArray(v.artifacts) && v.artifacts.every(isArtifactRef)));

const isHiddenFormat = (code: number): boolean =>
  (code >= 0x200b && code <= 0x200f) ||
  (code >= 0x202a && code <= 0x202e) ||
  (code >= 0x2060 && code <= 0x2069) ||
  code === 0x061c ||
  code === 0xfeff;

const MAX_DIFF_LINE_COLS = 76;
const MAX_DIFF_INDENT = 12;
const DIFF_WS = "[ \\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000\\u2800]";
const LEADING_DIFF_WS = new RegExp(`^([ +-]?)(${DIFF_WS}*)(.*)$`);
const WIDE_SPACE_RUN = new RegExp(`${DIFF_WS}{4,}`, "g");

const displayCols = (ch: string): number => ((ch.codePointAt(0) ?? 0) > 0x7e ? 2 : 1);

const wrapDiffLine = (line: string): ReadonlyArray<string> => {
  const expanded = line.replace(/\t/g, "    ");
  const match = LEADING_DIFF_WS.exec(expanded);
  const normalized =
    match === null
      ? expanded
      : `${match[1]}${" ".repeat(Math.min(match[2]!.length, MAX_DIFF_INDENT))}${match[3]!.replace(WIDE_SPACE_RUN, " ")}`;
  if (normalized === "") return ["| "];
  const out: Array<string> = [];
  let cur = "";
  let cols = 0;
  for (const ch of normalized) {
    const w = displayCols(ch);
    if (cols + w > MAX_DIFF_LINE_COLS && cur.length > 0) {
      out.push(`| ${cur}`);
      cur = ch;
      cols = w;
    } else {
      cur += ch;
      cols += w;
    }
  }
  out.push(`| ${cur}`);
  return out;
};

const escapeChar = (code: number): string =>
  code === 0x0a
    ? "\\n"
    : code === 0x0d
      ? "\\r"
      : code === 0x09
        ? "\\t"
        : code <= 0xff
          ? `\\x${code.toString(16).padStart(2, "0")}`
          : `\\u${code.toString(16).padStart(4, "0")}`;

/** Strips/escapes terminal control, line-break, and bidi override chars for single-line fields. */
const sanitizeInline = (value: string): string => {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      isHiddenFormat(code)
    ) {
      out += escapeChar(code);
    } else {
      out += value[i]!;
    }
  }
  return out;
};

/** Escapes terminal control and bidi chars while keeping LF/TAB intact for fenced diff blocks. */
const sanitizeBlock = (value: string): string => {
  const normalized = value.replace(/\r\n/g, "\n");
  let out = "";
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    if (
      (code < 0x20 && code !== 0x0a && code !== 0x09) ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      isHiddenFormat(code)
    ) {
      out += escapeChar(code);
    } else {
      out += normalized[i]!;
    }
  }
  return out;
};

const fenceFor = (body: string): string => {
  let maxRun = 2;
  for (const match of body.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  return "`".repeat(maxRun + 1);
};

const USUAL_PORTS = ["approve", "pushback"];

const shellArg = (value: string): string => {
  const clean = sanitizeInline(value);
  return /^[A-Za-z0-9._/:@+-]+$/.test(clean) ? clean : `'${clean.replace(/'/g, "'\\''")}'`;
};

const formatSeg = (s: Seg): string =>
  s.kind === "loop"
    ? `loop:${inline(s.node)}#${s.iteration}(h${s.humanRound})`
    : s.kind === "map"
      ? `map:${inline(s.node)}[${inline(s.key)}]`
      : `par:${inline(s.node)}/${inline(s.branch)}${s.shadow ? "(shadow)" : ""}`;

/** Formats a GateCard into human-readable Markdown text for terminal or chat surfaces. */
export const formatGateCard = (c: GateCard, target?: GateCardTarget): string => {
  const lines: Array<string> = [
    `# Gate ${inline(c.gateId)} (run: ${sanitizeInline(c.runId)})`,
    `status: ${sanitizeInline(c.status)}`,
    `node: ${c.nodeId === null ? "(none)" : inline(c.nodeId)}`,
    ...(c.scope.length > 0 ? [`scope: ${c.scope.map(formatSeg).join(" / ")}`] : []),
    ...(c.sourceTreeSha !== undefined ? [`sourceTreeSha: ${sanitizeInline(c.sourceTreeSha)}`] : []),
    c.previousApprovedTreeSha !== undefined
      ? `diffBasis: incremental since previous approved tree (${sanitizeInline(c.previousApprovedTreeSha)})`
      : "diffBasis: from run base tree (no previous approval)",
    ...(c.policyDigest !== undefined ? [`policyDigest: ${sanitizeInline(c.policyDigest)}`] : []),
    ...(c.port !== null
      ? [
          `resolution: port=${inline(c.port)}${c.selectedKey === null ? "" : ` selectedKey=${sanitizeInline(c.selectedKey)}`}`,
        ]
      : []),
    ...(c.comment !== undefined ? [`comment: ${sanitizeInline(c.comment)}`] : []),
  ];
  if (c.stops !== undefined && c.stops.length > 0)
    lines.push("", `## ${STOPPED}`, ...stopLines(c.stops));
  if (c.missing !== undefined) lines.push("", "## 欠けた審査", ...missingLines(c.missing));
  if (c.sharedVendors !== undefined)
    lines.push(
      "",
      "## Same company made and reviewed this",
      `${c.sharedVendors.join(", ")} (in separate contexts)`,
    );
  const targetArgs: ReadonlyArray<string> = [
    ...(target?.url !== undefined ? [`--url ${shellArg(target.url)}`] : []),
    ...(target?.db !== undefined ? [`--db ${shellArg(target.db)}`] : []),
    ...(target?.db === undefined && target?.stateDir !== undefined
      ? [`--state-dir ${shellArg(target.stateDir)}`]
      : []),
  ];
  if (c.findings !== undefined) {
    const all = [
      `fcktory gate show ${shellArg(c.gateId)} --run-id ${shellArg(c.runId)} --json`,
      ...targetArgs,
    ].join(" ");
    lines.push("", ...findingsLines(c.findings, c.told, all, c.isLogDoubtful));
  }
  if (c.risk !== undefined) {
    lines.push("", `## Risk (${sanitizeInline(c.risk.tier)})`);
    if (c.risk.reasons.length > 0)
      lines.push("reasons:", ...c.risk.reasons.map((r) => `- ${sanitizeInline(r)}`));
    if (c.risk.protectedHits.length > 0)
      lines.push("protectedHits:", ...c.risk.protectedHits.map((h) => `- ${sanitizeInline(h)}`));
    if (c.risk.changedPaths.length > 0)
      lines.push(
        `changedPaths (${c.risk.changedPaths.length}): ${c.risk.changedPaths.map(sanitizeInline).join(", ")}`,
      );
    if (c.risk.deletedPaths.length > 0)
      lines.push(
        `deletedPaths (${c.risk.deletedPaths.length}): ${c.risk.deletedPaths.map(sanitizeInline).join(", ")}`,
      );
  }
  if (c.options !== undefined && c.options.length > 0)
    lines.push("", "## Options", c.options.map(inline).join(", "));
  if (c.diffArtifact !== undefined) {
    lines.push(
      "",
      `## Diff (${sanitizeInline(c.diffArtifact.title)}, ${c.diffArtifact.byteSize} bytes)`,
      `uri: ${sanitizeInline(c.diffArtifact.uri)}`,
    );
    if (c.diffPreview !== undefined) {
      const safeDiff = sanitizeBlock(c.diffPreview).replace(/\n$/, "");
      const prefixed = safeDiff === "" ? "" : safeDiff.split("\n").flatMap(wrapDiffLine).join("\n");
      const fence = fenceFor(prefixed);
      lines.push(`${fence}diff`, ...(prefixed === "" ? [] : [prefixed]), fence);
      if (c.diffTruncated) lines.push("(diff preview truncated; pass --max-diff-bytes for more)");
    }
    if (c.diffNote !== undefined) lines.push(`note: ${sanitizeInline(c.diffNote)}`);
  }
  if (c.artifacts !== undefined && c.artifacts.length > 0) {
    lines.push(
      "",
      "## Artifacts",
      ...c.artifacts.map(
        (a) =>
          `- [${sanitizeInline(a.kind)}] ${sanitizeInline(a.title)} (${a.byteSize} bytes, ${sanitizeInline(a.uri)})`,
      ),
    );
  }
  if (c.status === "open" && c.replay === true)
    lines.push("", "## Answer", sanitizeInline(replayRefusal(c.runId)));
  else if (c.status === "open") {
    const policyArg =
      c.policyDigest !== undefined
        ? [`--policy-digest ${shellArg(c.policyDigest)}`]
        : target?.url !== undefined && target.db === undefined && target.stateDir === undefined
          ? ["--policy-digest <policy-digest>"]
          : [];
    const approve = [
      `fcktory gate answer ${shellArg(c.gateId)} --run-id ${shellArg(c.runId)} --port approve`,
      ...(c.sourceTreeSha !== undefined ? [`--source-tree-sha ${shellArg(c.sourceTreeSha)}`] : []),
      ...policyArg,
      ...targetArgs,
    ].join(" ");
    const other = (port: string) =>
      [
        `fcktory gate answer ${shellArg(c.gateId)} --run-id ${shellArg(c.runId)} --port ${shellArg(port)} --comment "..."`,
        ...targetArgs,
      ].join(" ");
    // Only what the Gate takes; the usual two where its options are not known.
    const ports = c.options === undefined || c.options.length === 0 ? USUAL_PORTS : c.options;
    lines.push(
      "",
      "## Answer",
      ...ports.map((port) => (port === "approve" ? approve : other(port))),
    );
  }
  return lines.join("\n");
};
