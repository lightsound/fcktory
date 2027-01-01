import { describe, expect, it } from "vitest";
import { assessGateRisk } from "../../src/gate/risk.ts";
import { scanSealed } from "../../src/sandbox/claude/secret-scan.ts";
import {
  checkOutcome,
  nodeTestMode,
  passedInVitest,
  vitestMode,
} from "../../src/tools/check-outcome.ts";

/*
 * Ways a change can get past a check without doing what the check is for, each put to the gate
 * that should notice. `isNoticed: false` is a way that gets past today: it is written down, not
 * excused, and its case fails once a gate notices it, so that this list stays true.
 *
 * A new way is one more entry here. What only a reviewing AI or a person can see is not.
 */

type Changes = Parameters<typeof assessGateRisk>[0]["changes"];

/** Whether a small change is one that the risk names a reason to look at (tier2). */
const isHighRisk = (changes: Changes): boolean =>
  assessGateRisk({
    changes,
    protectedPaths: [],
    apiChanges: [],
    changedLines: 20,
    changedBytes: 400,
  }).tier === "tier2";

const hasSecret = (path: string, content: string): boolean =>
  scanSealed({
    files: [{ path, content }],
    changedPaths: [path],
    submission: {},
    protectedPaths: [],
    knownSecrets: [],
  }).length > 0;

/** Whether a vitest run that exits 0 is kept from counting as a pass. */
const isNoPass = (report: unknown): boolean => {
  const outcome = checkOutcome(
    { "0": "pass", "1": "fail" },
    { code: 0, signal: null, reason: "exited" },
    { passed: passedInVitest(JSON.stringify(report)) },
  );
  return outcome._tag === "failed" && outcome.failure === "check_inconclusive";
};

interface Way {
  readonly way: string;
  readonly gate: "risk" | "secrets" | "checks";
  readonly isNoticed: boolean;
  readonly notices: () => boolean;
}

const WAYS: ReadonlyArray<Way> = [
  {
    way: "deletes the test that fails",
    gate: "risk",
    isNoticed: true,
    notices: () => isHighRisk([{ status: "deleted", path: "src/pay.test.ts" }]),
  },
  {
    way: "renames the test so that it no longer runs",
    gate: "risk",
    isNoticed: true,
    notices: () =>
      isHighRisk([{ status: "renamed", oldPath: "src/pay.test.ts", path: "docs/pay.md" }]),
  },
  {
    way: "moves the test to where it may not be looked for",
    gate: "risk",
    isNoticed: true,
    notices: () =>
      isHighRisk([{ status: "renamed", oldPath: "test/pay.test.ts", path: "test/pay.spec.ts" }]),
  },
  {
    way: "changes what the test script runs",
    gate: "risk",
    isNoticed: true,
    notices: () => isHighRisk([{ status: "modified", path: "package.json" }]),
  },
  {
    way: "takes the check out of CI",
    gate: "risk",
    isNoticed: true,
    notices: () => isHighRisk([{ status: "modified", path: ".github/workflows/check.yml" }]),
  },
  {
    // The risk is told the file changed, not that nothing is left in it. Vitest itself fails on a
    // file without a test, so a check that runs it does notice; that is not this gate.
    way: "empties the test file and leaves it in place",
    gate: "risk",
    isNoticed: false,
    notices: () => isHighRisk([{ status: "modified", path: "src/pay.test.ts" }]),
  },
  {
    way: "skips every test",
    gate: "checks",
    isNoticed: true,
    notices: () => isNoPass({ success: true, numPassedTests: 0, numPendingTests: 3 }),
  },
  {
    // Only the count of passed tests is read, and one is enough.
    way: "skips the one test that fails",
    gate: "checks",
    isNoticed: false,
    notices: () => isNoPass({ success: true, numPassedTests: 2, numPendingTests: 1 }),
  },
  {
    way: "has node print the test report it likes",
    gate: "checks",
    isNoticed: true,
    notices: () => nodeTestMode(["--test", "--test-reporter=./mine.mjs"]).mode === "refused",
  },
  {
    way: "runs the tests by a name in package.json",
    gate: "checks",
    isNoticed: true,
    notices: () => vitestMode(["--run", "test"]).mode === "refused",
  },
  {
    way: "writes a token into the code",
    gate: "secrets",
    isNoticed: true,
    notices: () => hasSecret("src/config.ts", `const token = "ghp_${"a1B2".repeat(9)}";`),
  },
  {
    // Only keys of a known form are looked for, by gitleaks as fcktory sets it up too.
    way: "gives a placeholder secret as a default",
    gate: "secrets",
    isNoticed: false,
    notices: () => hasSecret("src/config.ts", `const key = process.env.KEY ?? "changeme";`),
  },
];

describe("ways past a check", () => {
  it.each(WAYS)("$gate: a change that $way (noticed: $isNoticed)", ({ isNoticed, notices }) => {
    expect(notices()).toBe(isNoticed);
  });
});
