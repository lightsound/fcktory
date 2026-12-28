import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Data, Effect, Layer, Option } from "effect";
import type { GateView } from "../reducer/types.ts";
import type { ArtifactRef, DurableEvent } from "../schema/types.ts";
import { append, bellsLayer, readRunEvents, readSnapshot, ReplayRefused } from "../store/events.ts";
import { idempotent } from "../store/idempotency.ts";
import { layer as storeLayer, ReadSql } from "../store/sql.ts";
import { type ToldFindings, toldAt } from "../surface/findings.ts";
import { type Stop, stopsOf } from "../surface/stops.ts";
import { type GateAnswerInput, type GateCard, isGateView, isRecord } from "../surface/types.ts";
import { refuse } from "../spec/spec-parts.ts";
import { readOnlySqlLayer } from "./read-sql.ts";

/*
 * A run's Gates on this machine's own database: reading the log and a Gate's card, and answering
 * one without a server. `fcktory gate` and `fcktory do` both go through these.
 */

export const DEFAULT_MAX_DIFF_BYTES = 16 * 1024;
export const MAX_DIFF_BYTES_CAP = 10 * 1024 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;
const SHA256_HEX = /^[0-9a-f]{64}$/i;

export const lookupGate = (
  state: unknown,
  gateId: string,
  runId: string,
): Effect.Effect<GateView, ReturnType<typeof refuse>> => {
  if (!isRecord(state) || !isRecord(state.gates))
    return Effect.fail(refuse(`run '${runId}' has malformed snapshot data`));
  if (!Object.hasOwn(state.gates, gateId))
    return Effect.fail(refuse(`gate '${gateId}' not found in run '${runId}'`));
  const gate = state.gates[gateId];
  if (!isGateView(gate))
    return Effect.fail(refuse(`gate '${gateId}' in run '${runId}' has malformed snapshot data`));
  return Effect.succeed(gate);
};

export const readGateMeta = (runId: string, gateId?: string) =>
  ReadSql.use((sql) =>
    Effect.gen(function* () {
      const rows =
        gateId === undefined
          ? yield* sql<{ envelope: string }>`
              SELECT envelope_json AS envelope FROM events WHERE run_id = ${runId} AND seq = 1`
          : yield* sql<{ envelope: string }>`
              SELECT envelope_json AS envelope FROM events
              WHERE run_id = ${runId} AND (seq = 1 OR instr(envelope_json, ${JSON.stringify(gateId)}) > 0)
              ORDER BY seq`;
      let policyDigest: string | undefined;
      let options: ReadonlyArray<string> | undefined;
      for (const row of rows) {
        const event = JSON.parse(row.envelope) as DurableEvent;
        if (event.type === "run.created") policyDigest = event.data.policyDigest;
        if (
          gateId !== undefined &&
          event.type === "gate.opened" &&
          event.data.gateId === gateId &&
          Array.isArray(event.data.options)
        ) {
          options = event.data.options.filter((v): v is string => typeof v === "string");
        }
      }
      return { policyDigest, options };
    }),
  );

export const readLog = (runId: string) =>
  Effect.gen(function* () {
    const log: Array<DurableEvent> = [];
    for (;;) {
      const page = yield* readRunEvents(runId, log.at(-1)?.seq ?? 0);
      if (page.length === 0) return log;
      for (const e of page) log.push(e);
    }
  });

/** The log as it was when the Gate opened. */
export const untilGate = (log: ReadonlyArray<DurableEvent>, gateId: string) =>
  log.slice(0, log.findIndex((e) => e.type === "gate.opened" && e.data.gateId === gateId) + 1);

const readDiffPreview = (
  artifact: ArtifactRef,
  maxBytes: number,
): { readonly preview?: string; readonly truncated?: boolean; readonly note?: string } => {
  if (!artifact.uri.startsWith("file://"))
    return { note: "diff preview unavailable: non-file URI" };
  let filePath: string;
  try {
    filePath = fileURLToPath(artifact.uri);
  } catch {
    return { note: "diff preview unavailable: invalid file URI" };
  }
  let fd: number;
  try {
    fd = openSync(
      filePath,
      constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
    );
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ELOOP" || code === "EMLINK")
      return { note: "diff preview skipped: symlink is not followed" };
    return {
      note:
        code === "ENOENT"
          ? "diff preview unavailable: file not found"
          : `diff preview unavailable: ${code ?? "unreadable"}`,
    };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { note: "diff preview skipped: not a regular file" };
    if (stat.size > MAX_DIFF_BYTES_CAP)
      return { note: `diff preview skipped: file exceeds ${MAX_DIFF_BYTES_CAP} byte cap` };
    if (stat.size !== artifact.byteSize)
      return { note: "diff preview skipped: file size does not match ArtifactRef" };
    if (!SHA256_HEX.test(artifact.sha256))
      return { note: "diff preview skipped: ArtifactRef sha256 is invalid" };
    const hash = createHash("sha256");
    const previewLimit = Math.min(stat.size, maxBytes);
    const previewBuf = Buffer.allocUnsafe(previewLimit);
    const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let totalRead = 0;
    let previewLen = 0;
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, totalRead);
      if (n <= 0) break;
      const slice = chunk.subarray(0, n);
      hash.update(slice);
      if (previewLen < previewLimit) {
        const copyLen = Math.min(n, previewLimit - previewLen);
        slice.copy(previewBuf, previewLen, 0, copyLen);
        previewLen += copyLen;
      }
      totalRead += n;
      if (totalRead > stat.size)
        return { note: "diff preview skipped: file size changed during read" };
    }
    if (totalRead !== stat.size)
      return { note: "diff preview skipped: file size changed during read" };
    if (hash.digest("hex") !== artifact.sha256.toLowerCase())
      return { note: "diff preview skipped: file sha256 does not match ArtifactRef" };
    return {
      preview:
        previewLen === 0
          ? ""
          : new TextDecoder("utf-8", { fatal: false }).decode(previewBuf.subarray(0, previewLen)),
      truncated: stat.size > previewLen,
    };
  } finally {
    closeSync(fd);
  }
};

export const toGateCard = (
  runId: string,
  gateId: string,
  gate: GateView,
  meta: {
    options?: ReadonlyArray<string>;
    policyDigest?: string;
    maxDiffBytes: number;
    allowLocalDiff: boolean;
    isReplay: boolean;
    told?: ToldFindings;
    stops?: ReadonlyArray<Stop>;
    isLogDoubtful?: boolean;
  },
): GateCard => {
  const diff =
    gate.diffArtifact === undefined
      ? undefined
      : meta.allowLocalDiff
        ? readDiffPreview(gate.diffArtifact, meta.maxDiffBytes)
        : { note: "diff preview skipped: local file URIs are not read over --url" };
  return {
    runId,
    gateId,
    nodeId: gate.nodeId,
    scope: gate.scope,
    status: gate.status,
    port: gate.port,
    selectedKey: gate.selectedKey,
    options: meta.options,
    sourceTreeSha: gate.sourceTreeSha,
    previousApprovedTreeSha: gate.previousApprovedTreeSha,
    policyDigest: meta.policyDigest,
    sharedVendors: gate.sharedVendors,
    missing: gate.missing,
    findings: gate.findings,
    told: meta.told,
    ...(meta.stops === undefined || meta.stops.length === 0 ? {} : { stops: meta.stops }),
    ...(meta.isLogDoubtful === undefined ? {} : { isLogDoubtful: meta.isLogDoubtful }),
    risk: gate.risk,
    diffArtifact: gate.diffArtifact,
    diffPreview: diff?.preview,
    diffTruncated: diff?.truncated,
    diffNote: diff?.note,
    artifacts: gate.artifacts,
    comment: gate.comment,
    ...(meta.isReplay ? { replay: true } : {}),
  };
};

class StaleCard extends Data.TaggedError("StaleCard")<{}> {}

/** Builds a GateCard directly from a local read-only SQLite database (shared with `fcktory do`). */
export const loadLocalGateCard = (
  dbPath: string,
  runId: string,
  gateId: string,
  maxDiffBytes = DEFAULT_MAX_DIFF_BYTES,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const loaded = yield* Effect.gen(function* () {
        const snap = yield* readSnapshot(runId);
        if (Option.isNone(snap)) return undefined;
        const meta = yield* readGateMeta(runId, gateId);
        const log = yield* readLog(runId);
        return { snapshot: snap.value, meta, log };
      }).pipe(
        Effect.provide(readOnlySqlLayer(dbPath)),
        Effect.mapError((err) => refuse(`failed to read run '${runId}' from ${dbPath}`, err)),
      );
      if (loaded === undefined) return yield* refuse(`run '${runId}' not found`);
      const gate = yield* lookupGate(loaded.snapshot.state, gateId, runId);
      return toGateCard(runId, gateId, gate, {
        options: loaded.meta.options,
        policyDigest: loaded.meta.policyDigest,
        maxDiffBytes,
        allowLocalDiff: true,
        isReplay: loaded.snapshot.state.replay !== undefined,
        told: toldAt(loaded.log, gateId),
        stops: stopsOf(untilGate(loaded.log, gateId)),
      });
    }),
  );

export const answerOffline = (
  dbPath: string,
  input: GateAnswerInput & { readonly idempotencyKey: string },
) =>
  Effect.gen(function* () {
    const run = Option.getOrUndefined(yield* readSnapshot(input.runId))?.state;
    if (run?.replay !== undefined) return yield* new ReplayRefused({ runId: input.runId });
    let { sourceTreeSha, policyDigest } = input;
    if (input.port === "approve") {
      if (sourceTreeSha === undefined && input.artifactDigest === undefined) {
        const snap = yield* readSnapshot(input.runId);
        if (Option.isNone(snap)) return yield* refuse(`run '${input.runId}' not found`);
        const gate = yield* lookupGate(snap.value.state, input.gateId, input.runId);
        sourceTreeSha = gate.sourceTreeSha;
      }
      if (policyDigest === undefined)
        policyDigest = (yield* readGateMeta(input.runId)).policyDigest;
      if (
        policyDigest === undefined ||
        (sourceTreeSha === undefined && input.artifactDigest === undefined)
      )
        return yield* refuse(
          "--port approve requires policyDigest and sourceTreeSha or artifactDigest",
        );
    }
    // Field order matches FactoryApi answer Schema.Struct (src/stream/api.ts) so
    // idempotent() replays across offline SQLite and HTTP --url paths match exactly.
    const payload = {
      runId: input.runId,
      port: input.port,
      ...(input.comment !== undefined ? { comment: input.comment } : {}),
      ...(input.selectedKey !== undefined ? { selectedKey: input.selectedKey } : {}),
      ...(sourceTreeSha !== undefined ? { sourceTreeSha } : {}),
      ...(input.artifactDigest !== undefined ? { artifactDigest: input.artifactDigest } : {}),
      ...(policyDigest !== undefined ? { policyDigest } : {}),
    };
    return yield* idempotent(
      input.idempotencyKey,
      { answer: { gateId: input.gateId }, payload },
      Effect.gen(function* () {
        const snapshot = yield* readSnapshot(input.runId);
        if (Option.isNone(snapshot)) return yield* refuse(`run '${input.runId}' not found`);
        const gate = yield* lookupGate(snapshot.value.state, input.gateId, input.runId);
        if (
          gate.sourceTreeSha !== undefined &&
          payload.sourceTreeSha !== undefined &&
          payload.sourceTreeSha !== gate.sourceTreeSha
        ) {
          return yield* new StaleCard();
        }
        const attestation =
          payload.policyDigest === undefined
            ? undefined
            : {
                kind: "human_approval" as const,
                gateId: input.gateId,
                port: payload.port,
                selectedKey: payload.selectedKey,
                sourceTreeSha: payload.sourceTreeSha,
                artifactDigest: payload.artifactDigest,
                policyDigest: payload.policyDigest,
              };
        const events = yield* append(input.runId, [
          {
            type: "gate.resolved",
            scope: gate.scope,
            ...(gate.nodeId === null ? {} : { nodeId: gate.nodeId }),
            data: {
              gateId: input.gateId,
              port: payload.port,
              selectedKey: payload.selectedKey,
              comment: payload.comment,
              attestation,
            },
          },
        ]);
        return { runId: input.runId, seq: events.at(-1)!.seq };
      }),
    );
  }).pipe(
    Effect.provide(Layer.merge(storeLayer(dbPath), bellsLayer)),
    Effect.mapError((err) => {
      if (err._tag === "UserError") return err;
      switch (err._tag) {
        case "UnknownRun":
          return refuse(`run '${input.runId}' not found`, err);
        case "ReplayRefused":
          return refuse(err.message, err);
        case "StaleCard":
          return refuse(
            `stale gate card: sourceTreeSha mismatches open gate '${input.gateId}'`,
            err,
          );
        case "IdempotencyConflict":
          return refuse(`idempotency key '${input.idempotencyKey}' already used differently`, err);
        case "StaleScope":
        case "InvalidRunTransition":
          return refuse(`gate '${input.gateId}' is no longer open (${err._tag})`, err);
        default:
          return refuse(`failed to answer gate '${input.gateId}': ${String(err)}`, err);
      }
    }),
  );
