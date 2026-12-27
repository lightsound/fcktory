/**
 * Why mutants may not run on this machine, if they may not (#32, decided 2026-12-25). A mutant is
 * the factory's own code broken on purpose, run outside any box: one that emptied the name of a
 * directory had the Mac driver's sweep delete the plain files of the user's home. What the next
 * one does cannot be known, so they run where there is nothing to lose. No flag lets a Mac pass.
 */
export const mutationRefusal = (platform: string): string | undefined =>
  platform === "darwin"
    ? "mutants do not run on a Mac: they can delete the user's files. Run them on a throwaway machine: scripts/rented/mutate.sh (AGENTS.md「ミューテーションを回す場所」)."
    : undefined;
