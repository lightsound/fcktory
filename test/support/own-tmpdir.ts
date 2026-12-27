/*
 * Imported first: gives this test process a TMPDIR of its own. `fcktory run` says there which
 * store it drives (claimStore, src/cli/live.ts), so two test files running at once refused
 * each other's (M4-2g), and the sweep of one took the other's boxes that no run there had a lease
 * for (#55). os.tmpdir() reads the variable each time it is called.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { afterAll } from "vitest";

// Short, and not under TMPDIR: a Mac socket's path must stay under 104 bytes.
const own = realpathSync(mkdtempSync("/tmp/fck-t-"));
process.env.TMPDIR = own;
afterAll(() => rmSync(own, { recursive: true, force: true }));
