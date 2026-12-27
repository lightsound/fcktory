import { userInfo } from "node:os";
import { describe } from "vitest";

/**
 * Where `do plan` can run as itself: a Mac, and a Linux that scripts/lima/provision.sh prepared (the
 * cloud machine, Lima) as the user it added. The machine that is rented for mutants is none.
 */
const prepared = process.platform === "darwin" || userInfo().username === "fck-control";
if (!prepared)
  console.warn(
    "SKIPPED: the tests of `do cloud` that make plans need a Mac, or fck-control on a machine that scripts/lima/provision.sh prepared",
  );

export const onPrepared = describe.runIf(prepared).concurrent;
