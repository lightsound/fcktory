/**
 * Focused Gate diff artifact generator (docs/design/m3-contract.md §1).
 *
 * Focuses on previousApprovedTreeSha -> sourceTreeSha on round 2+, or
 * baseTreeSha -> sourceTreeSha on round 1. Computes SHA-256 via effect/crypto
 * (Digest.sha256) and writes idempotently to <reportsDir>/<sha256>.diff.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect } from "effect";
import { Digest } from "effect/crypto";
import { PartDefect } from "../engine/services.ts";
import type { ArtifactRef } from "../schema/types.ts";
import type { TreeChange, TreeDiff } from "../tree/store.ts";

const DEFAULT_MAX_DIFF_BYTES = 1 << 20;

interface FocusDiffRequest {
  readonly diff: TreeDiff["Service"];
  readonly reportsDir: string;
  readonly baseTreeSha: string;
  readonly sourceTreeSha: string;
  readonly previousApprovedTreeSha?: string | undefined;
  readonly focusChanges?: ReadonlyArray<TreeChange> | undefined;
  readonly maxBytes?: number | undefined;
}

const sha256Hex = (bytes: Uint8Array): Effect.Effect<string> =>
  Effect.gen(function* () {
    const digest = yield* Digest.Digest;
    return yield* digest.digestHex(Digest.sha256, bytes);
  }).pipe(Effect.orDie, Effect.provide(Digest.layerWebCrypto));

const formatDiffSummary = (
  hasPreviousApproval: boolean,
  changes: ReadonlyArray<TreeChange>,
  truncated: boolean,
): string => {
  const prefix = hasPreviousApproval ? "前回承認からの差分" : "ベースからの差分";
  let text = `${prefix}: 変更なし`;
  if (changes.length > 0) {
    let added = 0;
    let deleted = 0;
    let binaryCount = 0;
    for (const change of changes) {
      if (change.binary) binaryCount += 1;
      added += change.addedLines ?? 0;
      deleted += change.deletedLines ?? 0;
    }
    const binPart = binaryCount > 0 ? `, ${binaryCount} binary` : "";
    text = `${prefix}: ${changes.length} files (+${added}/-${deleted}${binPart})${truncated ? " [truncated]" : ""}`;
  }
  return text.length <= 80 ? text : `${text.slice(0, 79)}…`;
};

const writeDiffIdempotently = (reportsDir: string, sha256: string, bytes: Uint8Array) =>
  Effect.try({
    try: () => {
      mkdirSync(reportsDir, { recursive: true });
      const target = resolve(reportsDir, `${sha256}.diff`);
      const temp = resolve(
        reportsDir,
        `.${sha256}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
      );
      try {
        writeFileSync(temp, bytes, { mode: 0o600, flag: "wx" });
        chmodSync(temp, 0o600);
        renameSync(temp, target);
      } catch (error) {
        rmSync(temp, { force: true });
        throw error;
      }
      return target;
    },
    catch: (error) => new PartDefect({ reason: `write gate diff artifact: ${String(error)}` }),
  });

/** Generates and idempotently persists the focused unified diff file (0600) and ArtifactRef. */
export const createFocusDiffFile = (
  req: FocusDiffRequest,
): Effect.Effect<
  { readonly artifact: ArtifactRef; readonly filePath: string; readonly truncated: boolean },
  PartDefect
> =>
  Effect.gen(function* () {
    const hasPreviousApproval = req.previousApprovedTreeSha !== undefined;
    const fromTree = req.previousApprovedTreeSha ?? req.baseTreeSha;
    const maxBytes = req.maxBytes ?? DEFAULT_MAX_DIFF_BYTES;

    const changes =
      req.focusChanges ??
      (yield* req.diff
        .treeChanges(fromTree, req.sourceTreeSha)
        .pipe(Effect.mapError((e) => new PartDefect({ reason: `focus changes: ${e.message}` }))));

    const raw = yield* req.diff
      .unifiedDiff(fromTree, req.sourceTreeSha, maxBytes)
      .pipe(Effect.mapError((e) => new PartDefect({ reason: `unified diff: ${e.message}` })));

    const payload = raw.truncated
      ? Buffer.concat([
          raw.bytes,
          Buffer.from(`\n\n[fcktory: diff truncated at ${raw.bytes.length} bytes]\n`, "utf8"),
        ])
      : raw.bytes;

    const sha256 = yield* sha256Hex(payload);
    const filePath = yield* writeDiffIdempotently(req.reportsDir, sha256, payload);

    return {
      filePath,
      truncated: raw.truncated,
      artifact: {
        artifactId: `diff-${sha256.slice(0, 16)}`,
        kind: "git_diff",
        title: hasPreviousApproval ? "Diff since previous approval" : "Diff from base",
        mimeType: "text/x-diff",
        byteSize: payload.length,
        sha256,
        uri: pathToFileURL(filePath).href,
        subjectTreeSha: req.sourceTreeSha,
        summary80: formatDiffSummary(hasPreviousApproval, changes, raw.truncated),
      },
    };
  });

/** Generates and idempotently persists the focused unified diff ArtifactRef for a Gate. */
export const createFocusDiffArtifact = (
  req: FocusDiffRequest,
): Effect.Effect<ArtifactRef, PartDefect> =>
  Effect.map(createFocusDiffFile(req), (res) => res.artifact);
