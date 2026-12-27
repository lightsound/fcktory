/**
 * Live GateDesk implementation (docs/design/m3-contract.md §1–§2).
 *
 * `prepare` pins the sealed tree idempotently, evaluates deterministic GateRiskReport
 * over baseTreeSha -> sourceTreeSha (including public API export changes), and generates
 * a focused diff ArtifactRef from previousApprovedTreeSha ?? baseTreeSha -> sourceTreeSha.
 * `present` announces the recorded Gate card to `say`.
 */

import { Effect, Layer } from "effect";
import { GateDesk, PartDefect } from "../engine/services.ts";
import { TreeDiff, TreeStore } from "../tree/store.ts";
import { createFocusDiffArtifact } from "./diff.ts";
import {
  diffPublicExportsDetailed,
  isExportInspectablePath,
  type PublicExportChange,
} from "./exports.ts";
import { assessGateRisk, isDocOrTestPath } from "./risk.ts";

const MAX_EXPORT_BLOB_BYTES = 1 << 20;
const LOOK_DIFF_LIMIT_BYTES = 32 * 1024;

interface LiveGateDeskOptions {
  readonly reportsDir: string;
  readonly say: (line: Record<string, unknown>) => Effect.Effect<void>;
  readonly maxDiffBytes?: number | undefined;
}

const saysNothing = () => Effect.void;

const isPublicSourcePath = (path: string) =>
  !isDocOrTestPath(path) && isExportInspectablePath(path);

const appendAll = <A>(target: Array<A>, items: ReadonlyArray<A>) => {
  for (const item of items) target.push(item);
};

export const assessTreeRisk = (
  diff: TreeDiff["Service"],
  baseTreeSha: string,
  sourceTreeSha: string,
  protectedPaths: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const fullChanges = yield* diff
      .treeChanges(baseTreeSha, sourceTreeSha)
      .pipe(Effect.mapError((e) => new PartDefect({ reason: `tree changes: ${e.message}` })));

    const blobShas: Array<string> = [];
    for (const change of fullChanges) {
      const oldMatch = change.oldMatchPath ?? change.oldPath;
      const curMatch = change.matchPath ?? change.path;
      const checkOld =
        oldMatch !== undefined ? isPublicSourcePath(oldMatch) : isPublicSourcePath(curMatch);
      const checkNew = isPublicSourcePath(curMatch);
      if (checkOld && change.oldBlob !== undefined) blobShas.push(change.oldBlob);
      if (checkNew && change.newBlob !== undefined) blobShas.push(change.newBlob);
    }

    const blobs = yield* diff
      .readBlobs(blobShas, MAX_EXPORT_BLOB_BYTES)
      .pipe(Effect.mapError((e) => new PartDefect({ reason: `read blobs: ${e.message}` })));

    const apiChanges: Array<PublicExportChange> = [];
    const uninspectedApiPaths: Array<string> = [];
    const inspectPair = (
      path: string,
      matchPath: string,
      oldText: string | null | undefined,
      newText: string | null | undefined,
    ) => {
      if (oldText === null || newText === null) {
        uninspectedApiPaths.push(path);
        return;
      }
      const res = diffPublicExportsDetailed(matchPath, oldText, newText);
      if (res.uninspected) uninspectedApiPaths.push(path);
      else {
        appendAll(
          apiChanges,
          matchPath === path ? res.changes : res.changes.map((c) => ({ ...c, path })),
        );
      }
    };

    for (const change of fullChanges) {
      const oldText = change.oldBlob === undefined ? undefined : blobs.get(change.oldBlob);
      const newText = change.newBlob === undefined ? undefined : blobs.get(change.newBlob);
      const curMatch = change.matchPath ?? change.path;
      if (change.status === "renamed" && change.oldPath !== undefined) {
        const oldMatch = change.oldMatchPath ?? change.oldPath;
        if (isPublicSourcePath(oldMatch)) {
          inspectPair(change.oldPath, oldMatch, oldText, undefined);
        }
        if (isPublicSourcePath(curMatch)) {
          inspectPair(change.path, curMatch, undefined, newText);
        }
      } else if (isPublicSourcePath(curMatch)) {
        inspectPair(change.path, curMatch, oldText, newText);
      }
    }

    let changedLines: number | undefined = 0;
    let changedBytes: number | undefined = 0;
    for (const change of fullChanges) {
      if (change.binary || change.addedLines === undefined || change.deletedLines === undefined) {
        changedLines = undefined;
      } else if (changedLines !== undefined) {
        changedLines += change.addedLines + change.deletedLines;
      }
      if (change.byteSize === undefined) {
        changedBytes = undefined;
      } else if (changedBytes !== undefined) {
        changedBytes += change.byteSize;
      }
    }

    const risk = assessGateRisk({
      changes: fullChanges,
      protectedPaths,
      apiChanges,
      changedLines,
      changedBytes,
      uninspectedApiPaths,
    });

    return { risk, changes: fullChanges };
  });

export const liveGateDeskLayer = (
  options: LiveGateDeskOptions,
): Layer.Layer<GateDesk, never, TreeStore | TreeDiff> =>
  Layer.effect(
    GateDesk,
    Effect.gen(function* () {
      const trees = yield* TreeStore;
      const diff = yield* TreeDiff;

      return {
        prepare: (req) =>
          Effect.gen(function* () {
            yield* trees
              .pin(
                `refs/fcktory/pins/${req.state.run.runId}/${req.state.run.asOfSeq + 1}`,
                req.sourceTreeSha,
              )
              .pipe(Effect.mapError((e) => new PartDefect({ reason: `pin: ${e.message}` })));

            const { risk, changes: fullChanges } = yield* assessTreeRisk(
              diff,
              req.baseTreeSha,
              req.sourceTreeSha,
              req.protectedPaths,
            );

            const diffArtifact = yield* createFocusDiffArtifact({
              diff,
              reportsDir: options.reportsDir,
              baseTreeSha: req.baseTreeSha,
              sourceTreeSha: req.sourceTreeSha,
              previousApprovedTreeSha: req.previousApprovedTreeSha,
              ...(req.previousApprovedTreeSha === undefined ? { focusChanges: fullChanges } : {}),
              maxBytes: options.maxDiffBytes,
            });

            return { risk, diffArtifact };
          }),

        look: (req) =>
          Effect.gen(function* () {
            const { risk } = yield* assessTreeRisk(
              diff,
              req.baseTreeSha,
              req.sourceTreeSha,
              req.protectedPaths,
            );
            const raw = yield* diff
              .unifiedDiff(req.baseTreeSha, req.sourceTreeSha, LOOK_DIFF_LIMIT_BYTES)
              .pipe(
                Effect.mapError((e) => new PartDefect({ reason: `unified diff: ${e.message}` })),
              );
            return { risk, diff: { text: raw.bytes.toString("utf8"), isCut: raw.truncated } };
          }),

        // A replay's Gate takes no answer, so none is asked for (m4-council-replay.md §4).
        present: (req) =>
          (req.state.run.replay === undefined ? options.say : saysNothing)({
            event: "gate.opened",
            runId: req.state.run.runId,
            gateId: req.gateId,
            nodeId: req.node.id,
            options: req.options,
            sourceTreeSha: req.sourceTreeSha,
            ...(req.previousApprovedTreeSha === undefined
              ? {}
              : { previousApprovedTreeSha: req.previousApprovedTreeSha }),
            policyDigest: req.policyDigest,
            ...(req.sharedVendors === undefined ? {} : { sharedVendors: req.sharedVendors }),
            ...(req.missing === undefined ? {} : { missing: req.missing }),
            ...(req.findings === undefined ? {} : { findings: req.findings }),
            ...(req.risk === undefined ? {} : { risk: req.risk }),
            ...(req.diffArtifact === undefined ? {} : { diffArtifact: req.diffArtifact }),
            ...(req.artifacts === undefined ? {} : { artifacts: req.artifacts }),
          }),
      } satisfies GateDesk["Service"];
    }),
  );
