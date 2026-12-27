import { existsSync } from "node:fs";

const STAND_IN = process.env.FCK_SEATBELT_STAND_IN === "1";
if (STAND_IN && !existsSync("/usr/bin/sandbox-exec")) {
  throw new Error("FCK_SEATBELT_STAND_IN is set, but there is no /usr/bin/sandbox-exec");
}

/**
 * Whether what the Mac driver starts can start here: on a Mac, or on the rented machine whose
 * `/usr/bin/sandbox-exec` is a stand-in that runs the command and isolates nothing
 * (`scripts/rented/mutate.sh`). Only for tests of the wiring, never of the isolation.
 */
export const canStartMacBoxes = process.platform === "darwin" || STAND_IN;
