import { describe, expect, it } from "vitest";
import {
  brokenRuns,
  changedShare,
  type DiffRun,
  groupSources,
  coldArgs,
  coldShards,
  judgeDiff,
  mergeAgentReports,
  mergeMutationReports,
  runGroups,
  slimMutationReport,
  unstableRuns,
} from "../../scripts/verify-groups.ts";
import {
  evaluateColdSummary,
  summarizeColdReport,
  type AgentReport,
} from "../../scripts/verify-mutation.ts";

/* Mutation testing in groups: how they are cut, and what they come to together. */

const source = (path: string, bytes = 2048, isCore = true) => ({ path, bytes, isCore });
const quiet = () => {};

const ran = (
  counts: AgentReport["counts"],
  { status = 0, gaps = [], warnings = [] }: Partial<AgentReport> & { status?: number | null } = {},
): DiffRun => ({
  run: { status, signal: null, error: undefined, stdout: "", stderr: `tail of ${status}` },
  report: { scope: "diff", counts, gaps, warnings },
  rawJson: "{}",
});
const GAP = { file: "a.ts", line: 3, gap: "notDetected" };
/** One group to each of `results`; a string is why it broke. */
const runsOf = (...results: ReadonlyArray<DiffRun | string>) =>
  runGroups<DiffRun>(
    results.map((_, i) => [`s${i}.ts`]),
    ([name]) => {
      const result = results[Number(name!.slice(1, -3))]!;
      return typeof result === "string" ? { ok: false, detail: result } : result;
    },
    quiet,
  );

describe("groupSources", () => {
  it("leaves what fits in one group, and cuts by path what does not", () => {
    const sources = [source("c"), source("a"), source("b")];
    expect(groupSources(sources, 6144)).toEqual([["a", "b", "c"]]);
    expect(groupSources(sources, 6143)).toEqual([["a", "b"], ["c"]]);
    expect(groupSources(sources.toReversed(), 6143)).toEqual([["a", "b"], ["c"]]);
    expect(groupSources([], 1)).toEqual([]);
  });

  it("has every source once, and one that is too large alone", () => {
    const sources = [source("a"), source("b", 99_999), source("c"), source("d")];
    expect(groupSources(sources, 4096)).toEqual([["a"], ["b"], ["c", "d"]]);
  });

  it("weighs by what the record may hold of each", () => {
    const outside = Array.from({ length: 5 }, (_, i) => source(`${i}`, 2048, false));
    expect(groupSources(outside, 2049)).toHaveLength(1);
    expect(groupSources([source("a"), source("b")], 2048, 0.5)).toEqual([["a", "b"]]);
    // No test is changed: nothing to hold.
    expect(groupSources([source("a"), source("b")], 2048, 0)).toEqual([["a", "b"]]);
    // A small edit leaves the cut where it was.
    expect(groupSources([source("a", 2049), source("b", 4096)], 8192)).toHaveLength(1);
    expect(groupSources([source("a", 2049), source("b", 4096)], 8191)).toHaveLength(2);
  });
});

describe("changedShare", () => {
  const tests = new Map([
    ["test/a.test.ts", `import { x } from "./support/x.ts";`.padEnd(80)],
    ["test/b.test.ts", `import { y } from './support/y.ts';`.padEnd(100)],
    ["test/deep/c.test.ts", `await import("../support/y.ts")`.padEnd(600)],
    ["test/support/x.ts", `import { y } from "./y.ts";`],
    ["test/support/y.ts", ""],
  ]);
  const share = (...changed: ReadonlyArray<string>) => changedShare(tests, new Set(changed));

  it("follows what is changed to the tests that import it, in eighths", () => {
    expect(share()).toBe(0);
    expect(share("docs/a.md")).toBe(0);
    expect(share("test/a.test.ts")).toBe(1 / 8);
    expect(share("test/support/x.ts")).toBe(1 / 8);
    expect(share("test/deep/c.test.ts")).toBe(7 / 8);
    expect(share("test/a.test.ts", "test/b.test.ts")).toBe(2 / 8);
    expect(share("test/support/y.ts")).toBe(1);
    expect(changedShare(new Map(), new Set())).toBe(1);
  });
});

describe("the gate over groups", () => {
  it("runs every group in turn, whatever becomes of one", () => {
    const seen: Array<string> = [];
    const lines: Array<string> = [];
    const runs = runGroups(
      [["a"], ["b"], ["c"]],
      ([name]) => {
        seen.push(name!);
        if (name === "b") throw new Error("Invalid string length");
        return ran({ Killed: 1 });
      },
      (line) => lines.push(line),
    );
    expect(seen).toEqual(["a", "b", "c"]);
    expect(runs[1]).toEqual({ sources: ["b"], failure: "Invalid string length" });
    expect(mergeAgentReports(runs).counts).toEqual({ Killed: 2 });
    expect(lines).toHaveLength(3);
    runGroups(
      [["a"]],
      () => ran({}),
      () => expect.fail("one group is no news"),
    );
  });

  it("sums what they count, and names a warning once", () => {
    const warning = { kind: "childProcessTest", test: "t" };
    const { detail, ok } = judgeDiff(
      runsOf(
        ran({ Killed: 2, Timeout: 1 }, { warnings: [warning] }),
        ran({ Killed: 3, Ignored: 1 }, { warnings: [{ ...warning }] }),
      ),
      "2 sources",
    );
    expect(ok).toBe(true);
    expect(detail).toBe(
      `2 sources, 0 gaps in 2 groups ({"Killed":5,"Timeout":1,"Ignored":1}); Timeout 1 (counted as detected); 1 warnings: childProcessTest`,
    );
  });

  it("counts a warning as often as the one run of all would", () => {
    // What a test starts holds the name of a directory made for that run of it.
    const by = (test: string, dir: string) => ({
      kind: "childProcessTest",
      test,
      command: `git ${dir}`,
      message: `it started git ${dir}`,
    });
    const { warnings } = mergeAgentReports(
      runsOf(
        ran({}, { warnings: [by("t", "/x1"), by("t", "/x2"), by("u", "/x3")] }),
        ran(
          {},
          { warnings: [by("t", "/y1"), by("u", "/y2"), by("u", "/y3"), { kind: "noCoverage" }] },
        ),
      ),
    );
    expect(warnings.map((one) => (one as { test?: string }).test)).toEqual([
      "t",
      "t",
      "u",
      "u",
      undefined,
    ]);
  });

  it("passes only where every group gave 0 and nothing went undetected", () => {
    const fine = ran({ Killed: 1 });
    expect(judgeDiff(runsOf(fine), "s").ok).toBe(true);
    for (const bad of [
      ran({ Killed: 1 }, { status: 2 }),
      ran({ Killed: 1 }, { status: null }),
      ran({ Survived: 1 }),
      ran({ NoCoverage: 1 }),
      ran({ RuntimeError: 1 }),
      ran({}, { gaps: [GAP] }),
      "crashed",
    ]) {
      expect(judgeDiff(runsOf(bad), "s").ok).toBe(false);
      expect(judgeDiff(runsOf(fine, bad), "s").ok).toBe(false);
      expect(judgeDiff(runsOf(bad, fine), "s").ok).toBe(false);
    }
  });

  it("tells what the others found when one breaks", () => {
    const runs = runsOf("crashed", ran({ Survived: 1 }, { gaps: [GAP], status: 2 }));
    const { detail } = judgeDiff(runs, "s");
    expect(detail).toContain("Survived 1, NoCoverage 0, RuntimeError 0 in 2 groups");
    expect(detail).toContain("a.ts:3 notDetected");
    expect(detail).toContain("group 1/2 (s0.ts): crashed");
    expect(detail).toContain("group 2/2 (s1.ts): mutator exited 2\ntail of 2");
    expect(judgeDiff(runsOf("crashed"), "s").detail).toBe("crashed");
    expect(brokenRuns(runsOf(ran({}), ran({})))).toBeUndefined();
    const killed = ran({}, { status: null });
    const by = { ...killed, run: { ...killed.run, signal: "SIGKILL" as const } };
    expect(brokenRuns(runsOf(by))).toContain("terminated by signal SIGKILL");
  });

  it("re-runs those with crashed workers, only where nothing else fails", () => {
    const crashed = ran({ Killed: 1, RuntimeError: 1 }, { status: 2 });
    const fine = ran({ Killed: 1 });
    const runs = runsOf(fine, crashed);
    expect([...unstableRuns(runs)]).toEqual([runs[1]]);
    for (const other of [
      ran({ Survived: 1 }),
      ran({ NoCoverage: 1 }),
      ran({}, { gaps: [GAP] }),
      ran({}, { status: 4 }),
      "crashed",
    ])
      expect(unstableRuns(runsOf(crashed, other)).size).toBe(0);
    expect(unstableRuns(runsOf(fine, fine)).size).toBe(0);
    expect(judgeDiff(runsOf(fine, fine), "s", runs).detail).toContain(
      "(re-ran once after Survived 0, NoCoverage 0, RuntimeError 1)",
    );
  });
});

describe("the cold report over groups", () => {
  it("is judged as a whole, and comes to what one run of all would", () => {
    const mutant = (status: string) => ({
      id: "k",
      status,
      location: { start: { line: 1, column: 1 } },
      coveredBy: ["t#long"],
      killedBy: ["t#long"],
    });
    // A group of its own may have nothing killed, and nothing of the core.
    const core = { files: { "src/core.ts": { mutants: [mutant("Killed"), mutant("Survived")] } } };
    const other = { files: { "src/other.ts": { mutants: [mutant("NoCoverage")] } } };
    const whole = { files: { ...core.files, ...other.files } };
    const slim = {
      files: { ...slimMutationReport(core).files, ...slimMutationReport(other).files },
    };
    expect(JSON.stringify(slim)).not.toContain("t#long");
    const summaryOf = (report: typeof slim) =>
      summarizeColdReport(report, ["src/core.ts", "src/other.ts"], ["src/core.ts"]);
    expect(summaryOf(slim)).toEqual(summaryOf(whole));
    expect(evaluateColdSummary(summaryOf(slim), { strictCore: false, reportPath: "r" }).ok).toBe(
      true,
    );
    const alone = evaluateColdSummary(summaryOf(slimMutationReport(other)), {
      strictCore: false,
      reportPath: "r",
    });
    expect(alone.detail).toContain("missing runtime sources (1): src/core.ts");
  });

  it("keeps a mutant that is none as it is, for the summary to tell", () => {
    const odd = { files: { a: { mutants: [null, "x"] } } } as never;
    expect(slimMutationReport(odd)).toEqual(odd);
  });
});

describe("coldShards", () => {
  it("is all of them, or the one a copy of the tree was given", () => {
    expect(coldShards(undefined)).toEqual(["1/4", "2/4", "3/4", "4/4"]);
    expect(coldShards("3/4")).toEqual(["3/4"]);
  });
  it("refuses any other, so that no mutant is left out unseen", () => {
    for (const bad of ["", "0/4", "5/4", "1", "1/2", "1/5", " 1/4", "1/4x", "01/4"]) {
      expect(() => coldShards(bad)).toThrow(/is no share/);
    }
  });
});

describe("coldArgs", () => {
  const args = coldArgs(["src/b/**", "src/a.ts"], "2/4", ".mutator/report");
  it("names the core as mutation-core.json does, so that a new file keeps the last run's records", () => {
    expect(args.join(" ")).toContain("--include src/b/** --include src/a.ts");
    expect(args.join(" ")).toContain("--shard 2/4");
  });
  it("says where the report goes, which a shard's own place would hide", () => {
    expect(args.join(" ")).toContain("--reporter json --report-dir .mutator/report");
  });
});

describe("mergeMutationReports", () => {
  it("keeps every mutant of a file that several shards have a part of", () => {
    const reports = [
      { files: { a: { mutants: [1, 2] }, b: { mutants: [3] } } },
      { files: { a: { mutants: [4] }, c: { mutants: [] } } },
    ] as never;
    expect(mergeMutationReports(reports)).toEqual({
      files: { a: { mutants: [1, 2, 4] }, b: { mutants: [3] }, c: { mutants: [] } },
    });
  });
});
