import { createHash } from "node:crypto";

/**
 * A box's generation names the controller that opened it (m2-contract §13): the
 * first 16 hex digits of the SHA-256 of the engine's controller id, which may
 * hold characters a systemd unit name may not.
 */
export const controllerGeneration = (controllerId: string): string =>
  createHash("sha256").update(controllerId).digest("hex").slice(0, 16);

/**
 * Whether a sweep may reclaim a box: one named without a generation, one of a
 * controller holding no live lease (`live`: the generations of liveControllers),
 * or one of this process's own controller that this process did not open (an
 * earlier process under the same id left it). Boxes of live controllers stay.
 */
export const reclaimable = (
  box: { readonly generation: string | undefined; readonly id: string },
  live: ReadonlySet<string>,
  own: { readonly generation: string; readonly opened: ReadonlySet<string> },
): boolean => {
  if (box.generation === undefined) return true;
  if (box.generation === own.generation) return !own.opened.has(box.id);
  return !live.has(box.generation);
};
