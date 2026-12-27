import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MUTATION_STATUSES,
  USAGE,
  clearStaleMutationReport,
  coldSources,
  copyColdReports,
  evaluateColdSummary,
  finalizeColdWorktree,
  formatColdReport,
  mutatorCommand,
  parseAgentReport,
  parseAgentReportFile,
  parseVerifyArgs,
  readFileTail,
  runErrorDetail,
  summarizeColdReport,
  tailRun,
  withCommandOutputFiles,
  type MutationJsonReport,
  type Run,
} from "../../scripts/verify-mutation.ts";

const ROOT = join(import.meta.dirname, "../..");

const withTempDir = <A>(use: (dir: string) => A): A => {
  const dir = mkdtempSync(join(tmpdir(), "fcktory-verify-test-"));
  try {
    return use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const CORE_GLOBS = [
  "src/engine/decide.ts",
  "src/reducer/**",
  "src/sandbox/claude/secret-scan.ts",
] as const;

describe("parseVerifyArgs & USAGE", () => {
  it("documents --strict-core in USAGE", () => {
    expect(USAGE).toContain("cold [--strict-core]]");
  });

  it("parses default, fast, diff, nightly, and cold modes", () => {
    expect(parseVerifyArgs([])).toEqual({ kind: "default" });
    expect(parseVerifyArgs(["fast"])).toEqual({ kind: "fast" });
    expect(parseVerifyArgs(["diff"])).toEqual({ kind: "diff", base: undefined });
    expect(parseVerifyArgs(["diff", "--base", "main"])).toEqual({ kind: "diff", base: "main" });
    expect(parseVerifyArgs(["nightly"])).toEqual({ kind: "nightly", base: undefined });
    expect(parseVerifyArgs(["nightly", "--base", "14cb2cc"])).toEqual({
      kind: "nightly",
      base: "14cb2cc",
    });
    expect(parseVerifyArgs(["cold"])).toEqual({
      kind: "cold",
      inWorktree: false,
      strictCore: false,
    });
    expect(parseVerifyArgs(["cold", "--strict-core"])).toEqual({
      kind: "cold",
      inWorktree: false,
      strictCore: true,
    });
    expect(parseVerifyArgs(["cold", "--in-worktree"])).toEqual({
      kind: "cold",
      inWorktree: true,
      strictCore: false,
    });
    expect(parseVerifyArgs(["cold", "--in-worktree", "--strict-core"])).toEqual({
      kind: "cold",
      inWorktree: true,
      strictCore: true,
    });
    expect(parseVerifyArgs(["cold", "--strict-core", "--in-worktree"])).toEqual({
      kind: "cold",
      inWorktree: true,
      strictCore: true,
    });
  });

  it("rejects invalid arguments and duplicate flags", () => {
    expect(parseVerifyArgs(["unknown"])).toBeUndefined();
    expect(parseVerifyArgs(["fast", "--extra"])).toBeUndefined();
    expect(parseVerifyArgs(["diff", "--base"])).toBeUndefined();
    expect(parseVerifyArgs(["diff", "--base", ""])).toBeUndefined();
    expect(parseVerifyArgs(["nightly", "--strict-core"])).toBeUndefined();
    expect(parseVerifyArgs(["cold", "--base", "main"])).toBeUndefined();
    expect(parseVerifyArgs(["cold", "--strict-core", "--strict-core"])).toBeUndefined();
    expect(parseVerifyArgs(["cold", "--in-worktree", "--in-worktree"])).toBeUndefined();
    // Removed 2026-12-25 (#32): nobody acted on what a run outside the safety core found.
    expect(parseVerifyArgs(["cold", "--rest"])).toBeUndefined();
  });
});

describe("scripts/verify.ts CLI usage", () => {
  it("prints --strict-core in usage when invoked with unknown arguments", () => {
    const result = spawnSync(process.execPath, ["scripts/verify.ts", "--invalid-flag"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cold [--strict-core]]");
  });
});

describe("parseAgentReport", () => {
  const sampleReport = {
    version: 1,
    scope: "diff",
    score: 0.98,
    counts: { Killed: 10, Timeout: 1, Survived: 1, NoCoverage: 0 },
    gaps: [
      {
        key: "abc123",
        file: "src/engine/decide.ts",
        line: 42,
        gap: "notDetected",
      },
    ],
    warnings: [{ kind: "skippedTest", file: "test/a.test.ts", line: 3, message: "skipped" }],
  };

  it("parses clean agent JSON output", () => {
    const raw = JSON.stringify(sampleReport, null, 2);
    const parsed = parseAgentReport(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report.scope).toBe("diff");
    expect(parsed.report.counts).toEqual(sampleReport.counts);
    expect(parsed.report.gaps).toHaveLength(1);
    expect(parsed.report.warnings).toHaveLength(1);
    expect(JSON.parse(parsed.rawJson)).toEqual(sampleReport);
  });

  it("extracts agent JSON when leading noise contains braces or another JSON line", () => {
    const noisy = [
      '{"event":"worker-log","detail":"not an agent report"}',
      "warning: unexpected { brace in stdout log",
      JSON.stringify(sampleReport, null, 2),
      "trailing log line",
    ].join("\n");
    const parsed = parseAgentReport(noisy);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report.scope).toBe("diff");
    expect(parsed.report.counts.Killed).toBe(10);
    expect(JSON.parse(parsed.rawJson)).toEqual(sampleReport);
  });

  it("extracts agent JSON when embedded mid-line with trailing log", () => {
    const embedded = `mutator-prefix ${JSON.stringify(sampleReport)} trailing-note\n`;
    const parsed = parseAgentReport(embedded);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report.scope).toBe("diff");
    expect(parsed.report.counts.Killed).toBe(10);
  });

  it("handles large agent JSON with braces inside string literals", () => {
    const large = {
      ...sampleReport,
      gaps: Array.from({ length: 200 }, (_, i) => ({
        key: `k-${i}`,
        file: "src/cli/run.ts",
        line: i + 1,
        gap: "notDetected",
        scope: { source: `const s = "{ not a close } \\"}";\n`.repeat(20) },
      })),
    };
    const parsed = parseAgentReport(`noise { prefix\n${JSON.stringify(large, null, 2)}\n`);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report.gaps).toHaveLength(200);
  });

  it("returns structured failure instead of throwing on truncated JSON", () => {
    const truncated = JSON.stringify(sampleReport, null, 2).slice(0, 120);
    const parsed = parseAgentReport(truncated);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.reason).toContain("agent JSON");
  });

  it("extracts agent JSON when same-line leading noise has another JSON object or lone brace", () => {
    const withSameLineJson = `{"event":"log"} ${JSON.stringify(sampleReport, null, 2)}`;
    const parsed1 = parseAgentReport(withSameLineJson);
    expect(parsed1.ok).toBe(true);
    if (!parsed1.ok) return;
    expect(parsed1.report.counts.Killed).toBe(10);

    const withSameLineBrace = `warn { ${JSON.stringify(sampleReport, null, 2)}`;
    const parsed2 = parseAgentReport(withSameLineBrace);
    expect(parsed2.ok).toBe(true);
    if (!parsed2.ok) return;
    expect(parsed2.report.counts.Killed).toBe(10);
  });

  it("reports unterminated JSON rather than inner gap shape mismatch when truncated after gaps[0]", () => {
    const twoGaps = {
      ...sampleReport,
      gaps: [
        { key: "g1", file: "src/a.ts", line: 1, gap: "notDetected" },
        { key: "g2", file: "src/b.ts", line: 2, gap: "notReached" },
      ],
    };
    const full = JSON.stringify(twoGaps, null, 2);
    const cutAt = full.indexOf('"g2"');
    const truncated = full.slice(0, cutAt);
    const parsed = parseAgentReport(truncated);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.reason).toContain("unterminated JSON object");
    expect(parsed.reason).not.toContain("AgentReport shape");
  });

  it("streams agent JSON from file while skipping huge selectionReasons across small chunk boundaries", () => {
    withTempDir((dir) => {
      const file = join(dir, "agent-stdout.json");
      const hugeReasons = Object.fromEntries(
        Array.from({ length: 1500 }, (_, i) => [
          `key-${i}`,
          {
            reason: `日本語メッセージ_{brace}_\\"quoted\\"_${"x".repeat(400)}`,
            files: ["src/a.ts", "src/b.ts"],
          },
        ]),
      );
      const doc = {
        version: 1,
        scope: "diff",
        selectionReasons: hugeReasons,
        score: 0.91,
        counts: { Killed: 500, Survived: 2 },
        gaps: [
          { key: "k1", file: "src/engine/decide.ts", line: 10, gap: "notDetected" },
          { key: "k2", file: "src/cli/run.ts", line: 20, gap: "notReached" },
        ],
        warnings: [{ kind: "skippedTest", file: "test/a.test.ts", line: 1, message: "skip" }],
      };
      writeFileSync(file, `{"event":"pre"}\nwarn { ${JSON.stringify(doc, null, 2)}\ntrailing`);

      const parsed = parseAgentReportFile(file, { chunkSize: 1024 });
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.report.scope).toBe("diff");
      expect(parsed.report.counts).toEqual({ Killed: 500, Survived: 2 });
      expect(parsed.report.gaps).toHaveLength(2);
      expect(parsed.report.warnings).toHaveLength(1);
      expect(parsed.rawJson).not.toContain("selectionReasons");
      expect(JSON.parse(parsed.rawJson).counts).toEqual({ Killed: 500, Survived: 2 });
    });
  });

  it("fails on empty stdout or non-AgentReport JSON", () => {
    expect(parseAgentReport("   \n").ok).toBe(false);
    expect(parseAgentReport('{"hello": "world"}').ok).toBe(false);
  });

  it("preserves comparison, findings, testChanges, selection, and acceptance in rawJson while omitting selectionReasons", () => {
    const richReport = {
      version: 1,
      scope: "diff",
      comparison: "baseline",
      findings: [{ kind: "staleAcceptance", message: "k9 no longer exists" }],
      selectionReasons: { k1: { reason: "changed" } },
      testChanges: ["test/a.test.ts"],
      selection: { total: 12, selected: 10 },
      score: 0.98,
      counts: { Killed: 10, Survived: 0 },
      gaps: [],
      warnings: [],
      acceptance: { killed: ["k1"], stale: ["k9"] },
    };
    const parsed = parseAgentReport(JSON.stringify(richReport, null, 2));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const raw = JSON.parse(parsed.rawJson);
    expect(raw.comparison).toBe("baseline");
    expect(raw.findings).toEqual(richReport.findings);
    expect(raw.testChanges).toEqual(richReport.testChanges);
    expect(raw.selection).toEqual(richReport.selection);
    expect(raw.acceptance).toEqual(richReport.acceptance);
    expect(raw).not.toHaveProperty("selectionReasons");
  });

  it("extracts agent JSON even after more than 64 unclosed braces in leading logs", () => {
    const manyUnclosed = `${"log { x\n".repeat(200)}${JSON.stringify(sampleReport, null, 2)}`;
    const parsed = parseAgentReport(manyUnclosed);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report.counts).toEqual(sampleReport.counts);

    const manyPartialObjects = `${'log { "a": 1\n'.repeat(100)}${JSON.stringify(sampleReport, null, 2)}`;
    const parsed2 = parseAgentReport(manyPartialObjects);
    expect(parsed2.ok).toBe(true);
    if (!parsed2.ok) return;
    expect(parsed2.report.counts).toEqual(sampleReport.counts);
  });

  it("extracts >128 MiB agent JSON even after unclosed object/array prefixes in leading logs (#14, #16)", () => {
    withTempDir((dir) => {
      const payloadChunk = Buffer.from(`"${"x".repeat(1024 * 1024 - 16)}"`, "utf8");
      const writeHugeReportFile = (name: string, prefix: string): string => {
        const file = join(dir, name);
        const fd = openSync(file, "w");
        try {
          writeSync(fd, prefix);
          writeSync(fd, '{\n  "version": 1,\n  "scope": "diff",\n  "selectionReasons": {\n');
          for (let i = 0; i < 132; i += 1) {
            writeSync(fd, `    "k${i}": `);
            writeSync(fd, payloadChunk);
            writeSync(fd, i < 131 ? ",\n" : "\n");
          }
          writeSync(
            fd,
            '  },\n  "score": 1,\n  "counts": { "Killed": 10, "Survived": 0 },\n  "gaps": [],\n  "warnings": []\n}\n',
          );
        } finally {
          closeSync(fd);
        }
        return file;
      };

      for (const [name, prefix] of [
        ["arr-prefix.json", 'log {"a": [1\n'],
        ["obj-prefix.json", 'worker log {"ctx": {\n'],
        ["valid-json-prefix.json", 'worker log {"ctx": [\n'],
      ] as const) {
        const file = writeHugeReportFile(name, prefix);
        const parsed = parseAgentReportFile(file);
        expect(parsed.ok, `${name}: ${parsed.ok ? "ok" : parsed.reason}`).toBe(true);
        if (!parsed.ok) continue;
        expect(parsed.report.counts.Killed).toBe(10);
        expect(parsed.rawJson).not.toContain("selectionReasons");
      }
    });
  });

  it("extracts large agent JSON after repeated unclosed container prefixes without exhausting backtrack budget (#15, #16)", () => {
    withTempDir((dir) => {
      const writeMediumReportFile = (name: string, prefix: string, reasonCount: number): string => {
        const file = join(dir, name);
        const entryChunk = Buffer.from(`"${"y".repeat(64 * 1024)}"`, "utf8");
        const fd = openSync(file, "w");
        try {
          writeSync(fd, prefix);
          writeSync(fd, '{\n  "version": 1,\n  "scope": "diff",\n  "selectionReasons": {\n');
          for (let i = 0; i < reasonCount; i += 1) {
            writeSync(fd, `    "r${i}": `);
            writeSync(fd, entryChunk);
            writeSync(fd, i < reasonCount - 1 ? ",\n" : "\n");
          }
          writeSync(
            fd,
            '  },\n  "score": 1,\n  "counts": { "Killed": 7, "Survived": 0 },\n  "gaps": [],\n  "warnings": []\n}\n',
          );
        } finally {
          closeSync(fd);
        }
        return file;
      };

      const file1 = writeMediumReportFile("repeat-3-20mb.json", 'log {"a": [1\n'.repeat(3), 320);
      const parsed1 = parseAgentReportFile(file1);
      expect(parsed1.ok, parsed1.ok ? "ok" : parsed1.reason).toBe(true);
      if (parsed1.ok) expect(parsed1.report.counts.Killed).toBe(7);

      const file2 = writeMediumReportFile("repeat-65-obj.json", 'log {"a":{\n'.repeat(65), 6);
      const parsed2 = parseAgentReportFile(file2);
      expect(parsed2.ok, parsed2.ok ? "ok" : parsed2.reason).toBe(true);
      if (parsed2.ok) expect(parsed2.report.counts.Killed).toBe(7);

      const file3 = writeMediumReportFile("repeat-65-valid-arr.json", '{"a":[\n'.repeat(65), 6);
      const parsed3 = parseAgentReportFile(file3);
      expect(parsed3.ok, parsed3.ok ? "ok" : parsed3.reason).toBe(true);
      if (parsed3.ok) expect(parsed3.report.counts.Killed).toBe(7);
    });
  });

  it("extracts agent JSON after leading log containing an unclosed marker key container (#16)", () => {
    const withWarningsPrefix = `log {"warnings":[\n${JSON.stringify(sampleReport, null, 2)}\n`;
    const parsed = parseAgentReport(withWarningsPrefix);
    expect(parsed.ok, parsed.ok ? "ok" : parsed.reason).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report.counts).toEqual(sampleReport.counts);
  });

  it("reports unterminated JSON rather than inner estimate shape mismatch when truncated before scope (#17)", () => {
    const realShapedReport = {
      version: 1,
      shard: { index: 1, total: 2 },
      estimate: { durationMs: 1200, workers: 4, mutants: 12, historySamples: 0 },
      scope: "diff",
      counts: { Killed: 12 },
      gaps: [],
      warnings: [],
    };
    const full = JSON.stringify(realShapedReport, null, 2);
    const truncatedBeforeScope = full.slice(0, full.indexOf('"scope"'));
    const parsed = parseAgentReport(truncatedBeforeScope);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.reason).toContain("unterminated JSON object");
    expect(parsed.reason).not.toContain("AgentReport shape");
  });
});

describe("withCommandOutputFiles, readFileTail, tailRun & runErrorDetail", () => {
  it("captures multi-megabyte stdout via file fd even when child exits without pipe flush (where pipe spawnSync truncates)", () => {
    const script = [
      'const gaps = Array.from({ length: 1200 }, (_, i) => ({ key: "k" + i, file: "src/a.ts", line: i + 1, gap: "notDetected", body: "x".repeat(4000) }));',
      'console.log(JSON.stringify({ version: 1, scope: "diff", counts: { Killed: 100, Survived: 1200 }, gaps, warnings: [] }, null, 2));',
      "process.exit(0);",
    ].join("\n");

    const pipeRun = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
    expect(pipeRun.stdout.length).toBeLessThan(4 * 1024 * 1024);
    expect(parseAgentReport(pipeRun.stdout).ok).toBe(false);

    const outcome = withCommandOutputFiles(
      process.execPath,
      ["--input-type=module", "-e", script],
      { cwd: ROOT },
      (run) => {
        expect(run.error).toBeUndefined();
        expect(run.signal).toBeNull();
        expect(run.status).toBe(0);
        return parseAgentReportFile(run.stdoutPath);
      },
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.report.gaps).toHaveLength(1200);
  });

  it("reads only the tail of a large file cleanly across UTF-8 multibyte boundaries", () => {
    withTempDir((dir) => {
      const file = join(dir, "big.log");
      const content = `${"あ".repeat(500)}\nline-last-1\nline-last-2\n`;
      writeFileSync(file, content, "utf8");
      const tail = readFileTail(file, 40);
      expect(tail).toContain("line-last-1\nline-last-2");
      expect(tail).not.toContain("\uFFFD");
    });
  });

  it("surfaces spawn errors instead of swallowing them", () => {
    withCommandOutputFiles("/nonexistent/fcktory-missing-binary", [], { cwd: ROOT }, (run) => {
      expect(run.status).toBeNull();
      expect(run.error).toBeDefined();
      expect(runErrorDetail(run, "mutator")).toContain("ENOENT");
    });
  });

  it("preserves run.error and signal in tailRun even when stdout exceeds 15 lines", () => {
    const stdout = Array.from({ length: 30 }, (_, i) => `log-line-${i + 1}`).join("\n");
    const run: Run = {
      status: null,
      signal: "SIGKILL",
      error: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER: stdout maxBuffer length exceeded",
      stdout,
      stderr: "",
    };
    const formatted = tailRun(run, 15);
    expect(formatted).toContain("signal=SIGKILL");
    expect(formatted).toContain("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
    expect(formatted).toContain("log-line-30");
    expect(formatted).not.toContain("log-line-1\n");
  });

  it("reports signal termination in runErrorDetail", () => {
    const run: Run = { status: null, signal: "SIGKILL", error: undefined, stdout: "", stderr: "" };
    expect(runErrorDetail(run, "mutator")).toContain("SIGKILL");
  });
});

describe("cold summary, evaluation, formatting, and report copying", () => {
  const makeReport = (files: MutationJsonReport["files"]): MutationJsonReport => ({ files });

  it("separates core and non-core counts across all 8 statuses and finds missing sources", () => {
    const report = makeReport({
      "src/engine/decide.ts": {
        mutants: [
          { id: "m1", status: "Killed", mutatorName: "BooleanLiteral", replacement: "false" },
          {
            id: "m2",
            status: "Timeout",
            mutatorName: "ConditionalExpression",
            replacement: "true",
          },
          {
            id: "m3",
            status: "Survived",
            mutatorName: "EqualityOperator",
            replacement: ">",
            location: { start: { line: 12, column: 5 } },
            statusReason: "not infected",
          },
          { id: "m4", status: "CompileError" },
          { id: "m5", status: "Ignored" },
        ],
      },
      "src/reducer/run.ts": {
        mutants: [
          {
            id: "m6",
            status: "NoCoverage",
            mutatorName: "BlockStatement",
            replacement: "{}",
            location: { start: { line: 88, column: 3 } },
          },
        ],
      },
      "src/cli/run.ts": {
        mutants: [
          { id: "m7", status: "Killed" },
          {
            id: "m8",
            status: "Survived",
            mutatorName: "StringLiteral",
            replacement: '""',
            location: { start: { line: 20, column: 10 } },
          },
          {
            id: "m9",
            status: "NoCoverage",
            mutatorName: "BlockStatement",
            replacement: "{}",
            location: { start: { line: 45, column: 1 } },
          },
          { id: "m10", status: "Pending" },
          { id: "m11", status: "RuntimeError" },
        ],
      },
    });

    const summary = summarizeColdReport(
      report,
      ["src/engine/decide.ts", "src/reducer/run.ts", "src/cli/run.ts", "src/missing.ts"],
      CORE_GLOBS,
    );

    for (const status of MUTATION_STATUSES) {
      expect(typeof summary.core.counts[status]).toBe("number");
      expect(typeof summary.nonCore.counts[status]).toBe("number");
      expect(typeof summary.total.counts[status]).toBe("number");
    }

    expect(summary.core.counts).toEqual({
      Killed: 1,
      Timeout: 1,
      Survived: 1,
      NoCoverage: 1,
      Pending: 0,
      RuntimeError: 0,
      CompileError: 1,
      Ignored: 1,
    });
    expect(summary.nonCore.counts).toEqual({
      Killed: 1,
      Timeout: 0,
      Survived: 1,
      NoCoverage: 1,
      Pending: 1,
      RuntimeError: 1,
      CompileError: 0,
      Ignored: 0,
    });
    expect(summary.total.counts.Killed).toBe(2);
    expect(summary.total.counts.Timeout).toBe(1);
    expect(summary.missing).toEqual(["src/missing.ts"]);
    expect(summary.core.undetected).toHaveLength(2);
    expect(summary.nonCore.undetected).toHaveLength(2);
  });

  it("passes by default with ledger review note when core has survivors, and fails with --strict-core", () => {
    const report = makeReport({
      "src/engine/decide.ts": {
        mutants: [
          { id: "k1", status: "Killed" },
          {
            id: "s1",
            status: "Survived",
            mutatorName: "EqualityOperator",
            replacement: ">",
            location: { start: { line: 10, column: 2 } },
          },
        ],
      },
      "src/cli/run.ts": {
        mutants: [
          { id: "k2", status: "Killed" },
          { id: "n1", status: "NoCoverage", location: { start: { line: 5, column: 1 } } },
        ],
      },
    });
    const summary = summarizeColdReport(
      report,
      ["src/engine/decide.ts", "src/cli/run.ts"],
      CORE_GLOBS,
    );

    const defaultOutcome = evaluateColdSummary(summary, {
      strictCore: false,
      reportPath: ".mutator/cold-2026-12-21.txt",
    });
    expect(defaultOutcome.ok).toBe(true);
    expect(defaultOutcome.detail).toContain("台帳照合が必要");
    expect(defaultOutcome.detail).toContain(".mutator/cold-2026-12-21.txt");
    expect(defaultOutcome.detail).toContain("core");
    expect(defaultOutcome.detail).toContain("non-core");

    const strictOutcome = evaluateColdSummary(summary, {
      strictCore: true,
      reportPath: ".mutator/cold-2026-12-21.txt",
    });
    expect(strictOutcome.ok).toBe(false);
    expect(strictOutcome.detail).toContain("Survived 1");
    expect(strictOutcome.detail).toContain(".mutator/cold-2026-12-21.txt");
  });

  it("passes --strict-core when core has 0 undetected even if non-core has survivors", () => {
    const report = makeReport({
      "src/engine/decide.ts": {
        mutants: [
          { id: "k1", status: "Killed" },
          { id: "t1", status: "Timeout" },
        ],
      },
      "src/cli/run.ts": {
        mutants: [
          { id: "s1", status: "Survived" },
          { id: "n1", status: "NoCoverage" },
        ],
      },
    });
    const summary = summarizeColdReport(
      report,
      ["src/engine/decide.ts", "src/cli/run.ts"],
      CORE_GLOBS,
    );

    const strictOutcome = evaluateColdSummary(summary, {
      strictCore: true,
      reportPath: ".mutator/cold-2026-12-21.txt",
    });
    expect(strictOutcome.ok).toBe(true);
    expect(strictOutcome.detail).not.toContain("台帳照合が必要");
  });

  it("covers the safety core, and only that (#32)", () => {
    const sources = ["src/cli/run.ts", "src/engine/decide.ts", "src/reducer/run.ts", "src/x.ts"];
    expect(coldSources(sources, CORE_GLOBS)).toEqual([
      "src/engine/decide.ts",
      "src/reducer/run.ts",
    ]);
  });

  it("fails when the core had no file (#32)", () => {
    const of = (file: string) =>
      summarizeColdReport(
        makeReport({ [file]: { mutants: [{ status: "Killed" }] } }),
        [file],
        CORE_GLOBS,
      );
    const judged = (file: string) =>
      evaluateColdSummary(of(file), { strictCore: false, reportPath: "r.txt" });
    expect(judged("src/engine/decide.ts")).toMatchObject({ ok: true });
    expect(judged("src/engine/decide.ts").detail).toContain("safety core only");
    expect(judged("src/cli/run.ts")).toMatchObject({ ok: false });
  });

  it("always fails on RuntimeError, Pending, missing runtime sources, or zero killed", () => {
    const baseSources = ["src/engine/decide.ts", "src/cli/run.ts"];

    const withRuntimeError = summarizeColdReport(
      makeReport({
        "src/engine/decide.ts": { mutants: [{ status: "Killed" }] },
        "src/cli/run.ts": { mutants: [{ status: "RuntimeError" }] },
      }),
      baseSources,
      CORE_GLOBS,
    );
    expect(
      evaluateColdSummary(withRuntimeError, {
        strictCore: false,
        reportPath: "r.txt",
      }).ok,
    ).toBe(false);

    const withPending = summarizeColdReport(
      makeReport({
        "src/engine/decide.ts": { mutants: [{ status: "Killed" }] },
        "src/cli/run.ts": { mutants: [{ status: "Pending" }] },
      }),
      baseSources,
      CORE_GLOBS,
    );
    expect(evaluateColdSummary(withPending, { strictCore: false, reportPath: "r.txt" }).ok).toBe(
      false,
    );

    const withMissing = summarizeColdReport(
      makeReport({
        "src/engine/decide.ts": { mutants: [{ status: "Killed" }] },
      }),
      baseSources,
      CORE_GLOBS,
    );
    expect(evaluateColdSummary(withMissing, { strictCore: false, reportPath: "r.txt" }).ok).toBe(
      false,
    );

    const withZeroKilled = summarizeColdReport(
      makeReport({
        "src/engine/decide.ts": { mutants: [{ status: "CompileError" }] },
        "src/cli/run.ts": { mutants: [{ status: "Ignored" }] },
      }),
      baseSources,
      CORE_GLOBS,
    );
    expect(evaluateColdSummary(withZeroKilled, { strictCore: false, reportPath: "r.txt" }).ok).toBe(
      false,
    );

    const withZeroCoreFiles = summarizeColdReport(
      makeReport({
        "src/cli/run.ts": { mutants: [{ status: "Killed" }, { status: "Survived" }] },
      }),
      ["src/cli/run.ts"],
      ["src/engine/decide.ts"],
    );
    expect(
      evaluateColdSummary(withZeroCoreFiles, {
        strictCore: true,
        reportPath: "r.txt",
      }).ok,
    ).toBe(false);
    expect(
      evaluateColdSummary(withZeroCoreFiles, {
        strictCore: false,
        reportPath: "r.txt",
      }).ok,
    ).toBe(false);

    const withUnknownStatus = summarizeColdReport(
      makeReport({
        "src/engine/decide.ts": {
          mutants: [
            { id: "k1", status: "Killed" },
            { id: "u1", status: "Error" },
            { id: "u2", status: "FutureStatus" },
          ],
        },
      }),
      ["src/engine/decide.ts"],
      CORE_GLOBS,
    );
    expect(withUnknownStatus.core.abnormal).toHaveLength(2);
    const unknownStrict = evaluateColdSummary(withUnknownStatus, {
      strictCore: true,
      reportPath: "r.txt",
    });
    expect(unknownStrict.ok).toBe(false);
    expect(unknownStrict.detail).toContain("Error");
    expect(unknownStrict.detail).toContain("FutureStatus");
  });

  it("formats cold report with core/non-core per-file tables and undetected listings", () => {
    const summary = summarizeColdReport(
      makeReport({
        "src/engine/decide.ts": {
          mutants: [
            { id: "k1", status: "Killed" },
            {
              id: "core-s1",
              status: "Survived",
              mutatorName: "EqualityOperator",
              replacement: ">",
              location: { start: { line: 17, column: 9 } },
              statusReason: "not infected",
            },
          ],
        },
        "src/cli/run.ts": {
          mutants: [
            {
              id: "noncore-n1",
              status: "NoCoverage",
              mutatorName: "BlockStatement",
              replacement: "{}",
              location: { start: { line: 42, column: 3 } },
            },
          ],
        },
      }),
      ["src/engine/decide.ts", "src/cli/run.ts"],
      CORE_GLOBS,
    );

    const text = formatColdReport(summary, {
      timestamp: "2026-12-21T00:00:00.000Z",
      head: "1933c19abcdef",
      strictCore: false,
    });
    expect(text).toContain("verify cold 2026-12-21T00:00:00.000Z");
    expect(text).toContain("head 1933c19abcdef");
    expect(text).toContain("mode core\n");
    expect(text).toContain("core (安全の中核)");
    expect(text).toContain("non-core (中核の外)");
    expect(text).toContain("src/engine/decide.ts:17:9");
    expect(text).toContain("core-s1");
    expect(text).toContain("src/cli/run.ts:42:3");
    expect(text).toContain("noncore-n1");
  });

  it("copies cold-*.txt reports out of a worktree before cleanup", () => {
    withTempDir((dir) => {
      const worktreeMutator = join(dir, "worktree", ".mutator");
      const rootMutator = join(dir, "root", ".mutator");
      mkdirSync(worktreeMutator, { recursive: true });
      writeFileSync(join(worktreeMutator, "cold-2026-12-21.txt"), "cold report body");
      writeFileSync(join(worktreeMutator, "other.txt"), "ignore me");

      const copied = copyColdReports(worktreeMutator, rootMutator);
      expect(copied).toEqual(["cold-2026-12-21.txt"]);
      expect(readFileSync(join(rootMutator, "cold-2026-12-21.txt"), "utf8")).toBe(
        "cold report body",
      );
      expect(existsSync(join(rootMutator, "other.txt"))).toBe(false);
    });
  });

  it("returns empty array when worktree .mutator directory does not exist", () => {
    withTempDir((dir) => {
      expect(copyColdReports(join(dir, "missing"), join(dir, "root"))).toEqual([]);
    });
  });

  it("clears stale mutation.json before a cold run starts", () => {
    withTempDir((dir) => {
      const reportPath = join(dir, ".mutator/report/mutation.json");
      mkdirSync(join(dir, ".mutator/report"), { recursive: true });
      writeFileSync(reportPath, '{"files":{}}');
      clearStaleMutationReport(reportPath);
      expect(existsSync(reportPath)).toBe(false);
      // Idempotent when file does not exist
      clearStaleMutationReport(reportPath);
      expect(existsSync(reportPath)).toBe(false);
    });
  });

  it("keeps worktree and returns exit code 1 if copying cold reports fails", () => {
    withTempDir((dir) => {
      const worktreeMutator = join(dir, "worktree", ".mutator");
      const rootMutator = join(dir, "root", ".mutator");
      mkdirSync(worktreeMutator, { recursive: true });
      mkdirSync(rootMutator, { recursive: true });
      writeFileSync(join(worktreeMutator, "cold-2026-12-21.txt"), "new cold report");
      const readonlyTarget = join(rootMutator, "cold-2026-12-21.txt");
      writeFileSync(readonlyTarget, "old cold report");
      chmodSync(readonlyTarget, 0o444);

      let cleaned = false;
      const errors: Array<string> = [];
      try {
        const result = finalizeColdWorktree({
          childStatus: 0,
          worktreeMutatorDir: worktreeMutator,
          rootMutatorDir: rootMutator,
          worktreePath: join(dir, "worktree"),
          cleanup: () => {
            cleaned = true;
          },
          log: () => {},
          errorLog: (msg) => errors.push(msg),
        });
        expect(result.exitCode).toBe(1);
        expect(result.preservedWorktree).toBe(true);
        expect(cleaned).toBe(false);
        expect(existsSync(join(worktreeMutator, "cold-2026-12-21.txt"))).toBe(true);
        expect(errors.some((e) => e.includes("failed to copy cold report"))).toBe(true);
      } finally {
        chmodSync(readonlyTarget, 0o644);
      }
    });
  });

  it("returns exit code 1 when child exits 0 but no cold report was generated", () => {
    withTempDir((dir) => {
      let cleaned = false;
      const errors: Array<string> = [];
      const result = finalizeColdWorktree({
        childStatus: 0,
        worktreeMutatorDir: join(dir, "worktree", ".mutator"),
        rootMutatorDir: join(dir, "root", ".mutator"),
        worktreePath: join(dir, "worktree"),
        cleanup: () => {
          cleaned = true;
        },
        log: () => {},
        errorLog: (msg) => errors.push(msg),
      });
      expect(result.exitCode).toBe(1);
      expect(result.preservedWorktree).toBe(false);
      expect(cleaned).toBe(true);
      expect(errors.some((e) => e.includes("no cold report"))).toBe(true);
    });
  });

  it("cleans up worktree and returns exit code 0 when cold report copy succeeds", () => {
    withTempDir((dir) => {
      const worktreeMutator = join(dir, "worktree", ".mutator");
      const rootMutator = join(dir, "root", ".mutator");
      mkdirSync(worktreeMutator, { recursive: true });
      writeFileSync(join(worktreeMutator, "cold-2026-12-21.txt"), "new cold report");
      let cleaned = false;
      const logs: Array<string> = [];
      const result = finalizeColdWorktree({
        childStatus: 0,
        worktreeMutatorDir: worktreeMutator,
        rootMutatorDir: rootMutator,
        worktreePath: join(dir, "worktree"),
        cleanup: () => {
          cleaned = true;
        },
        log: (msg) => logs.push(msg),
        errorLog: () => {},
      });
      expect(result.exitCode).toBe(0);
      expect(result.preservedWorktree).toBe(false);
      expect(cleaned).toBe(true);
      expect(readFileSync(join(rootMutator, "cold-2026-12-21.txt"), "utf8")).toBe(
        "new cold report",
      );
      expect(logs.some((l) => l.includes("cold-2026-12-21.txt"))).toBe(true);
    });
  });

  it("includes missing sources and abnormal mutants in formatted cold report", () => {
    const summary = summarizeColdReport(
      makeReport({
        "src/engine/decide.ts": {
          mutants: [
            { id: "k1", status: "Killed" },
            {
              id: "err1",
              status: "RuntimeError",
              mutatorName: "BlockStatement",
              location: { start: { line: 9, column: 1 } },
            },
          ],
        },
      }),
      ["src/engine/decide.ts", "src/unmeasured.ts"],
      CORE_GLOBS,
    );
    const text = formatColdReport(summary, {
      timestamp: "2026-12-21T01:00:00.000Z",
      head: "deadbeef",
      strictCore: true,
    });
    expect(text).toContain("mode strict-core");
    expect(text).toContain("src/unmeasured.ts");
    expect(text).toContain("RuntimeError");
    expect(text).toContain("err1");
  });

  it("formats and fails cleanly when mutant status or optional fields are non-string values", () => {
    const malformedReport = {
      files: {
        "src/engine/decide.ts": {
          mutants: [
            { id: "k1", status: "Killed" },
            {
              id: 42,
              status: 7,
              mutatorName: 99,
              replacement: false,
              statusReason: { detail: "numeric status" },
              location: {},
            },
            { status: null },
            null,
          ],
        },
      },
    } as unknown as MutationJsonReport;

    const summary = summarizeColdReport(malformedReport, ["src/engine/decide.ts"], CORE_GLOBS);
    expect(summary.core.abnormal).toHaveLength(3);

    const text = formatColdReport(summary, {
      timestamp: "2026-12-21T02:00:00.000Z",
      head: "deadbeef",
      strictCore: false,
    });
    expect(text).toContain("7");
    expect(text).toContain("<null>");
    expect(text).toContain("<invalid-mutant>");

    const outcome = evaluateColdSummary(summary, {
      strictCore: false,
      reportPath: "r.txt",
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.detail).toContain("unknown mutant statuses (3)");
    expect(outcome.detail).toContain("7 1");
  });
});

describe("mutatorCommand", () => {
  // pnpm's launcher in node_modules/.bin sets NODE_PATH to every package it hoists out of sight. There
  // the mutator finds TypeScript 6, in JavaScript and 14 times slower than the project's own tsrs.
  it("starts the mutator where it finds no TypeScript but the one the project checks with", () => {
    const hoisted = join(ROOT, "node_modules/.pnpm/node_modules");
    const { command, args, env } = mutatorCommand(ROOT, { ...process.env, NODE_PATH: hoisted });
    const found = spawnSync(
      command,
      [
        "-p",
        `try { require("node:module").createRequire(${JSON.stringify(join(ROOT, "package.json"))}).resolve("typescript/package.json") } catch (error) { error.code }`,
      ],
      { env, encoding: "utf8" },
    );
    expect(found.stdout.trim()).toBe("MODULE_NOT_FOUND");
    expect(args.map((arg) => existsSync(arg))).toEqual([true]);
    expect(env.PATH).toBe(process.env.PATH);
  });
});
