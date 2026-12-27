/**
 * Why a replay is refused an answer or a ship (docs/design/m4-council-replay.md §4): the one
 * wording of the store and of every surface, each of which looks at the run's mark itself.
 */
export const replayRefusal = (runId: string): string =>
  `run '${runId}' is a replay: it never ships, and its Gates take no answer`;
