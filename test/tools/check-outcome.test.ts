import { execFileSync } from "node:child_process";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { FailureKind } from "../../src/schema/event.ts";
import {
  checkOutcome,
  JUDGE_VERSION,
  nodeTestMode,
  passedTests,
  bunMode,
  passedInBun,
  passedInVitest,
  VALUELESS,
  vitestMode,
} from "../../src/tools/check-outcome.ts";

/*
 * A check's exit as the engine reads it (REPORT 3b-1, 3b-4): its exit code's port, a
 * failure when the box did not exit by itself, and no pass when the test runner counts
 * no passed test.
 */

const MAP = { "0": "pass", "1": "fail", "2": "inconclusive" };
const exited = (code: number) => ({ code, signal: null, reason: "exited" as const });

describe("checkOutcome", () => {
  it("maps an exit code to its declared port, or to the default", () => {
    expect(checkOutcome(MAP, exited(0))).toEqual({ _tag: "exited", port: "pass" });
    expect(checkOutcome(MAP, exited(1))).toEqual({ _tag: "exited", port: "fail" });
    expect(checkOutcome({ ...MAP, default: "inconclusive" }, exited(7))).toEqual({
      _tag: "exited",
      port: "inconclusive",
    });
  });

  it("fails with a kind of its own on an exit code nothing declares, inherited names included", () => {
    expect(checkOutcome(MAP, exited(7))).toEqual({
      _tag: "failed",
      failure: "check_unmapped_exit",
    });
    expect(checkOutcome({ "0": "pass" }, exited(1))).toEqual({
      _tag: "failed",
      failure: "check_unmapped_exit",
    });
    expect(Schema.is(FailureKind)("check_unmapped_exit")).toBe(true);
  });

  it("fails on a timeout, and as a crash when the box was killed, ran out of memory or a signal ended the command", () => {
    expect(checkOutcome(MAP, { code: null, signal: "SIGKILL", reason: "timeout" })).toEqual({
      _tag: "failed",
      failure: "timeout",
    });
    for (const reason of ["oom", "terminated"] as const) {
      for (const code of [null, 0]) {
        expect(checkOutcome(MAP, { code, signal: "SIGKILL", reason })).toEqual({
          _tag: "failed",
          failure: "crash",
        });
      }
    }
    expect(checkOutcome(MAP, { code: null, signal: "SIGSEGV", reason: "exited" })).toEqual({
      _tag: "failed",
      failure: "crash",
    });
    // bwrap exits 128 + n for a command a signal ended, even through a default; a map that
    // names the code keeps it.
    for (const map of [MAP, { ...MAP, default: "fail" }]) {
      expect(checkOutcome(map, exited(139))).toEqual({ _tag: "failed", failure: "crash" });
    }
    // 128 itself is no signal's code.
    expect(checkOutcome({ ...MAP, default: "fail" }, exited(128))).toEqual({
      _tag: "exited",
      port: "fail",
    });
    expect(checkOutcome({ ...MAP, "139": "fail" }, exited(139))).toEqual({
      _tag: "exited",
      port: "fail",
    });
  });

  it("does not pass a run whose test runner counts no passed test, whatever the map (REPORT 3b-4, audit B3)", () => {
    for (const map of [MAP, { "0": "pass", "1": "fail" }]) {
      for (const passed of [0, undefined]) {
        expect(checkOutcome(map, exited(0), { passed })).toEqual({
          _tag: "failed",
          failure: "check_inconclusive",
        });
      }
    }
    expect(checkOutcome(MAP, exited(0), { passed: 3 })).toEqual({ _tag: "exited", port: "pass" });
    // A failing run is a fail, and a check nobody observed keeps its port.
    expect(checkOutcome(MAP, exited(1), { passed: 0 })).toEqual({ _tag: "exited", port: "fail" });
    expect(checkOutcome(MAP, exited(0))).toEqual({ _tag: "exited", port: "pass" });
  });

  it("reads the passed count from a TAP stream's final summary", () => {
    expect(passedTests("TAP version 13\n1..0\n# tests 0\n# pass 0\n")).toBe(0);
    expect(passedTests("# tests 2\n# pass 0\n# skipped 1\n# todo 1\n")).toBe(0);
    expect(passedTests("# Subtest: a\n# pass 9\nok 1\n# tests 1\n# pass 1\n")).toBe(1);
    expect(passedTests("ℹ pass 4\n")).toBe(undefined);
    expect(passedTests("# pass 12\n")).toBe(12);
    // Only a whole summary line counts, not one inside another line or followed by more.
    expect(passedTests("not ok 1 # pass 7\n# pass 3 of 5\n")).toBe(undefined);
    expect(passedTests("")).toBe(undefined);
  });
});

describe("3b-1 audit round two", () => {
  it("reads node's test mode from the arguments node reads, refusing every other spelling (R2-B1)", () => {
    expect(nodeTestMode(["--test"])).toEqual({ mode: "test" });
    expect(nodeTestMode(["--test", "--test-name-pattern=adds", "test/"])).toEqual({ mode: "test" });
    // Not a test run: a script and its arguments, the end of options before them.
    expect(nodeTestMode(["script.js"])).toEqual({ mode: "plain" });
    expect(nodeTestMode(["--", "x.js", "--test"])).toEqual({ mode: "plain" });
    // Only a whole option is read: a name with "--test" inside it, or an option it begins.
    expect(nodeTestMode(["x--test"])).toEqual({ mode: "plain" });
    expect(nodeTestMode(["--testing"])).toEqual({ mode: "plain" });
    expect(nodeTestMode(["--test", "a--test_b.js"])).toEqual({ mode: "test" });
    expect(nodeTestMode(["--test=true"])).toEqual({
      mode: "refused",
      why: "node's test mode must be '--test', given first ('--test=true')",
    });
    // Ambiguous: refused before the box runs.
    for (const args of [
      ["--test=true"],
      ["--test_reporter=dot", "--test"],
      ["--test", "--test_reporter=dot"],
      ["--test", "--test-reporter=dot"],
      ["--test", "--test-reporter-destination=/tmp/x"],
      ["--require", "setup.js", "--test"],
      ["script.js", "--test"],
      ["--test", "a.js", "--test_only"],
    ]) {
      expect(nodeTestMode(args)).toMatchObject({ mode: "refused" });
    }
  });

  it("never reads an inherited value of the map (R2-N2)", () => {
    const inherited = Object.create({ "7": "pass", default: "pass" }) as Record<string, string>;
    inherited["0"] = "pass";
    expect(checkOutcome(inherited, exited(7))).toEqual({
      _tag: "failed",
      failure: "check_unmapped_exit",
    });
  });

  it("names the judging rules' version, part of the toolchain digest (R2-B4)", () => {
    expect(JUDGE_VERSION).toBe("judge-6");
  });
});

describe("vitestMode: vitest is observed, and never reached by a script an AI may rewrite (deps-store.md §10-3, §10-4)", () => {
  const VP = "node_modules/vite-plus/bin/vp";
  const VITEST = "node_modules/vitest/vitest.mjs";

  it("finds a run of vitest, its own command's or Vite+'s, and where the runner's words go", () => {
    expect(vitestMode([VP, "test", "run"])).toEqual({ mode: "test", at: 3 });
    expect(vitestMode([VP, "test", "run", "-t", "a", "src"])).toEqual({ mode: "test", at: 3 });
    for (const script of [
      VITEST,
      `./${VITEST}`,
      `packages/a/${VITEST}`,
      `/w/${VITEST}`,
      "node_modules/x/../vitest/vitest.mjs",
      "node_modules/vitest/dist/cli.js",
      "node_modules/.bin/vitest",
    ]) {
      expect(vitestMode([script, "run"]), script).toEqual({ mode: "test", at: 2 });
    }
    expect(vitestMode(["node_modules/.bin/vp", "test", "run"])).toEqual({ mode: "test", at: 3 });
  });

  it("leaves alone what runs no tests", () => {
    for (const command of ["check", "lint", "fmt", "build", "pack"]) {
      expect(vitestMode([VP, command, "test", "run"]), command).toEqual({ mode: "plain" });
    }
    for (const args of [
      [],
      ["scripts/a.js", "test"],
      ["src/vitest/vitest.mjs", "run"],
      ["node_modules/vitest-x/a.js"],
      ["node_modules/@import-lint/cli/bin/import-lint.js"],
      // Node runs another program, and gives it the path as a word (#52, Sol B2).
      ["-e", "console.log(1)", "--", VITEST],
      ["-e", "console.log(1)", VITEST, "run"],
      ["--eval=1", VITEST],
      ["--no-warnings", "-p", "1", VITEST],
      ["-pe", "1", VP, "run"],
      ["scripts/a.js", VITEST, "run"],
      ["--", "scripts/a.js", VITEST],
      ["--import=./x.mjs", "scripts/a.js", VP, "run"],
      ["inspect", "scripts/a.js", VITEST],
      ["--"],
      // Near the names, and none of them.
      ["my_node_modules/vitest/vitest.mjs"],
      ["node_modules/vitest/vitest.mjs.js"],
      ["node_modules/vitest/vitestxmjs"],
      ["node_modules/vitest/dist/clixjs"],
      ["my_node_modules/.bin/vp", "run"],
      ["node_modules/.bin/vp.js", "run"],
      ["node_modules/xbin/vp", "run"],
    ]) {
      expect(vitestMode(args), args.join(" ")).toEqual({ mode: "plain" });
    }
  });

  it("refuses vitest where it cannot tell what runs", () => {
    for (const args of [
      [VITEST],
      [VITEST, "watch"],
      [VITEST, "list"],
      [VITEST, "--run"],
      [VP, "test"],
      [VP, "test", "watch"],
      [VP, "test", "--run"],
      ["--import", "x", VITEST, "run"],
      ["--import=x", VITEST, "run"],
      ["--import", "x", "--", VITEST, "run"],
      ["-r", "x", "--no-warnings", VITEST, "run"],
      ["--", VITEST, "run"],
      ["--no-warnings", VITEST, "-e"],
      ["inspect", VITEST, "run"],
      ["--no-warnings", VP, "check"],
    ]) {
      expect(vitestMode(args), args.join(" ")).toMatchObject({ mode: "refused" });
    }
  });

  it("takes the word after an option that has no value for the script, and no later one", () => {
    // #52, Sol A1.
    expect(vitestMode(["--enable-source-maps", "echo-path.mjs", VITEST])).toEqual({
      mode: "plain",
    });
    for (const option of VALUELESS) {
      expect(vitestMode([option, "a.mjs", VITEST]), option).toEqual({ mode: "plain" });
      expect(vitestMode([option, VITEST, "run"]), option).toMatchObject({ mode: "refused" });
    }
    expect(vitestMode(["--import", "x", "--no-warnings", "a.mjs", VITEST])).toEqual({
      mode: "plain",
    });
    // Of any other it is not known: its value, or the script.
    for (const option of ["--import", "--title", "--experimental-new"]) {
      expect(vitestMode([option, "a.mjs", VITEST]), option).toMatchObject({ mode: "refused" });
    }
  });

  it("knows no option as without a value that this node gives one", () => {
    // Node refuses an option for the value of another, so all at once is as good as each.
    const said = execFileSync(process.execPath, [...VALUELESS, "-", "x"], {
      input: "console.log(process.argv.slice(2).join())",
      encoding: "utf8",
    });
    expect(said).toBe("x\n");
  });

  it("refuses what goes by package.json's scripts, or fetches a program", () => {
    for (const args of [
      [VP],
      [VP, "run", "test"],
      [VP, "exec", "vitest"],
      [VP, "dlx", "vitest"],
      [VP, "--version"],
      ["node_modules/.bin/vpr", "test"],
      ["node_modules/vite-plus/bin/vpx", "vitest"],
      ["--run", "test"],
      ["--run=test"],
      ["--no-warnings", "--run", "test"],
      ["--import", "x", "--run", "test"],
    ]) {
      expect(vitestMode(args), args.join(" ")).toMatchObject({ mode: "refused" });
    }
  });

  it("refuses reporters, result files and merged reports of the check's own", () => {
    for (const flag of [
      "--reporter=json",
      "--reporter",
      "--reporters=x",
      "--outputFile=x",
      "--outputFile.json=x",
      "--output-file.json",
      "--OUTPUTFILE=x",
      "--no-reporter",
      "--merge-reports",
      "--mergeReports=x",
    ]) {
      expect(vitestMode([VITEST, "run", flag, "x"]), flag).toMatchObject({ mode: "refused" });
    }
    expect(vitestMode([VITEST, "run", "--reported"])).toMatchObject({ mode: "test" });
  });
});

describe("what vitestMode tells the owner, and names near an option's", () => {
  const VP = "node_modules/.bin/vp";
  const VITEST = "node_modules/vitest/vitest.mjs";

  it("says what is wrong with a command, by the word that is", () => {
    const notRun = "vitest's mode must be 'run', given first";
    for (const [args, why] of [
      [["--run", "x"], "node may not run a script of package.json in a check"],
      [["--import=x", VITEST, "run"], `'${VITEST}' must be given first`],
      [[VP], "'vp' is not a command a check may run"],
      [[VP, "run", "test"], "'vp run' is not a command a check may run"],
      // Only vp has commands of its own; these take any word for a script's or a package's name.
      [["node_modules/.bin/vpr", "check"], "'vpr check' is not a command a check may run"],
      [["node_modules/.bin/vpr", "test", "run"], "'vpr test' is not a command a check may run"],
      [["node_modules/.bin/vpx", "lint"], "'vpx lint' is not a command a check may run"],
      [[VITEST], notRun],
      [[VP, "test", "watch"], notRun],
      [
        [VITEST, "run", "--reporter=x"],
        "the runner sets vitest's reporters and their files ('--reporter=x')",
      ],
    ] as const) {
      expect(vitestMode(args), args.join(" ")).toEqual({ mode: "refused", why });
    }
  });

  it("reads an option whole: one that only begins or ends as another is not it", () => {
    // Were these taken for node's -e or --run, vitest after them would go unseen, or be refused.
    for (const option of ["--evaluate", "--printer", "-extra", "--x-e", "--x--eval"]) {
      expect(vitestMode([option, VITEST, "run"]), option).toMatchObject({ mode: "refused" });
    }
    for (const option of ["--runner", "--x--run"]) {
      expect(vitestMode([option, "x", "a.mjs"]), option).toEqual({ mode: "plain" });
    }
    for (const own of ["x--reporter=a", "--reporterx", "--reporter-x", "--outputFiles"]) {
      expect(vitestMode([VITEST, "run", own]), own).toEqual({ mode: "test", at: 2 });
    }
    for (const own of ["--no-reporters", "--no-output-file", "--no-merge-reports"]) {
      expect(vitestMode([VITEST, "run", own]), own).toMatchObject({ mode: "refused" });
    }
  });
});

describe("bunMode", () => {
  const whyOf = (args: ReadonlyArray<string>) => {
    const mode = bunMode(args);
    return mode.mode === "refused" ? mode.why : mode.mode;
  };

  it("names what bun was to run", () => {
    const why = "bun may only run test, or a file named from ./ or /, in a check, not";
    expect(whyOf(["lint"])).toBe(`${why} 'lint'`);
    expect(whyOf([])).toBe(`${why} ''`);
  });

  it("lets bun run a file, and nothing by a name package.json may give another meaning", () => {
    for (const file of ["./scripts/ratchet.mjs", "./ratchet.mjs", "/w/ratchet.mjs"]) {
      expect(whyOf([file, "--x"]), file).toBe("plain");
    }
    for (const args of [
      // Bun takes these for a script's name where there is no such file (#52, Neon B1; §10-4).
      ["scripts/ratchet.mjs", "--x"],
      ["ratchet.mjs"],
      [".ratchet/a.mjs"],
      ["../a.mjs"],
      [],
      ["--bun", "test"],
      ["tests"],
      ["run", "test"],
      ["run", "a.js"],
      ["x", "a"],
      ["lint"],
      ["--bun", "a.js"],
      ["install"],
    ]) {
      expect(whyOf(args), args.join(" ")).toMatch(/^bun may only run test, or a file/);
    }
  });

  it("lets bun run its own tests, which no script of package.json can stand for", () => {
    for (const args of [
      ["test"],
      ["test", "src", "-t", "x"],
      ["test", "--dots", "./a--reporter"],
    ]) {
      expect(whyOf(args), args.join(" ")).toBe("test");
    }
  });

  it("refuses tests that say themselves where they report", () => {
    for (const own of [
      "--reporter",
      "--reporter=dots",
      "--reporter-outfile=x",
      "--reporter-outfile",
      "--reporter-junit-suites=flat",
    ]) {
      expect(whyOf(["test", "src", own]), own).toBe(
        `the runner sets bun test's reporters and their file ('${own}')`,
      );
    }
  });
});

describe("passedInBun", () => {
  const report = (counts: string, rest = "") =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test" ${counts} time="0.01">\n${rest}</testsuites>\n`;

  it("is what neither failed nor was skipped, of the whole run", () => {
    const inner = '  <testsuite name="a" tests="9" failures="0" skipped="0">\n  </testsuite>\n';
    expect(passedInBun(report('tests="14" assertions="3" failures="0" skipped="2"', inner))).toBe(
      12,
    );
    expect(passedInBun(report('tests="3" assertions="0" failures="0" skipped="3"'))).toBe(0);
    expect(passedInBun(report('tests="0" assertions="0" failures="0" skipped="0"'))).toBe(0);
  });

  it("reads the report with any space around its top, or none", () => {
    const good = report('tests="2" assertions="0" failures="0" skipped="0"');
    for (const text of [
      good.replace("?>\n", "?>"),
      good.replace("?>\n", "?>\n\n"),
      good.trimEnd(),
      `${good}\n`,
    ]) {
      expect(passedInBun(text), text).toBe(2);
    }
  });

  it("is unknown where a test failed, a count is missing or the report is not whole", () => {
    const good = report('tests="2" assertions="0" failures="0" skipped="0"');
    for (const text of [
      "",
      "2 pass",
      report('tests="2" assertions="0" failures="1" skipped="0"'),
      report('tests="2" assertions="0" skipped="0"'),
      report('failures="0" skipped="0"'),
      report('tests="2" failures="0"'),
      report('tests="x" failures="0" skipped="0"'),
      good.replace("</testsuites>", ""),
      `x${good}`,
      `${good}x`,
      good.replace("<testsuites ", "<testsuite "),
    ]) {
      expect(passedInBun(text), text).toBeUndefined();
    }
  });
});

describe("passedInVitest", () => {
  const report = (more: object) => JSON.stringify({ numPassedTests: 3, success: true, ...more });

  it("is the count of passed tests of a run that says it went well", () => {
    expect(passedInVitest(report({}))).toBe(3);
    expect(passedInVitest(report({ numPassedTests: 0, numPendingTests: 641 }))).toBe(0);
  });

  it("is none for anything else", () => {
    for (const text of [
      "",
      "{",
      "[]",
      "null",
      "3",
      report({ success: false }),
      report({ success: undefined }),
      report({ numPassedTests: "3" }),
      report({ numPassedTests: 1.5 }),
      report({ numPassedTests: undefined }),
    ]) {
      expect(passedInVitest(text), text).toBeUndefined();
    }
  });
});
