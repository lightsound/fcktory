import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/*
 * The mark that Google stopped the account, or wants its owner verified (docs/design/
 * m4-adapters.md §7): no agy run starts while it is there, and only a person removes it.
 * It lies beside the HOME's lock, where no box reaches.
 */

const WORDS = `Google said that it stopped this account, or that its owner must verify it.
To let agy run again, look at the account first, then remove this file.
`;

/** The marks that could not be written: this process at least starts no run, whoever asks. */
const unwritten = new Set<string>();

const markOf = (lockFile: string): string => `${lockFile}.stopped`;

export const markStopped = (lockFile: string): void => {
  const mark = markOf(lockFile);
  try {
    mkdirSync(dirname(mark), { recursive: true, mode: 0o700 });
    writeFileSync(mark, WORDS, { mode: 0o600 });
  } catch {
    unwritten.add(mark);
  }
};

/** Why no run may start; a mark that cannot be looked for may be there. */
export const whyStopped = (lockFile: string): string | undefined => {
  const mark = markOf(lockFile);
  if (unwritten.has(mark))
    return `agy: Google stopped the account, and the mark could not be written: ${mark}`;
  try {
    lstatSync(mark);
    return `agy: Google stopped the account: see ${mark}`;
  } catch (error) {
    return (error as { code?: unknown }).code === "ENOENT"
      ? undefined
      : `agy: the mark cannot be looked for: ${String(error)}`;
  }
};
