import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { execKey } from "../../../src/sandbox/claude/args.ts";
import { refusalOf } from "../../../src/sandbox/claude/outcome.ts";
import { scanSealed } from "../../../src/sandbox/claude/secret-scan.ts";
import {
  initialLines,
  initialStream,
  readStreamLine,
  takeLines,
} from "../../../src/sandbox/claude/stream.ts";
import { classifyOutcome } from "./compose.ts";

/** The pure parts the ClaudeExecutor layer (3a-4) leans on. */

const TOKEN = `sk-ant-oat01-${"t".repeat(40)}`;
const CAPABILITY = "c".repeat(43);
const none = { files: [], changedPaths: [], protectedPaths: [], knownSecrets: [TOKEN, CAPABILITY] };

describe("scanSealed on the submitted JSON (audit 3a-3 N5)", () => {
  it("finds a known secret in the submission, wherever it sits", () => {
    // Its JSON text on line 1, then its strings one per line, keys included: "notes",
    // "ok", then the capability's.
    expect(scanSealed({ ...none, submission: { notes: ["ok", `see ${CAPABILITY}`] } })).toEqual([
      { kind: "secret", rule: "known-secret", path: "(submission)", line: 1 },
      { kind: "secret", rule: "known-secret", path: "(submission)", line: 4 },
    ]);
  });

  it("finds a secret by its pattern in the submission too", () => {
    expect(scanSealed({ ...none, knownSecrets: [], submission: { answer: TOKEN } })).toEqual([
      { kind: "secret", rule: "anthropic-key", path: "(submission)", line: 1 },
      { kind: "secret", rule: "anthropic-key", path: "(submission)", line: 3 },
    ]);
  });

  it("finds a key inside a multi-line string, at the line it starts on", () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n";
    expect(scanSealed({ ...none, submission: { key: pem } })).toEqual([
      { kind: "secret", rule: "private-key", path: "(submission)", line: 1 },
      { kind: "secret", rule: "private-key", path: "(submission)", line: 3 },
    ]);
  });

  it("reads the strings as written, not as JSON escapes them (review #8)", () => {
    const after = (text: string) =>
      scanSealed({ ...none, knownSecrets: [], submission: { s: text } }).map((finding) =>
        finding.kind === "secret" ? finding.rule : finding.kind,
      );
    // Behind an escaped line end or tab the JSON text has it too (M4 audit S8-1): once in each.
    expect(after(`line1\nsk-ant-api03-${"a".repeat(40)}`)).toEqual([
      "anthropic-key",
      "anthropic-key",
    ]);
    expect(after(`a\tghp_${"b".repeat(36)}`)).toEqual(["github-token", "github-token"]);
    // The JSON text ends any other escape in a letter of the word: only the string has it.
    expect(after(`a\bghp_${"b".repeat(36)}`)).toEqual(["github-token"]);
    expect(after(JSON.stringify({ type: "service_account" }))).toEqual(["gcp-service-account"]);
    const quoted = 'secret "with" quotes\nand lines';
    expect(
      scanSealed({ ...none, knownSecrets: [quoted], submission: [`x ${quoted} y`] }).map(
        (finding) => (finding.kind === "secret" ? finding.rule : finding.kind),
      ),
    ).toEqual(["known-secret"]);
  });

  it("finds a secret in a key as well as in a value", () => {
    expect(
      scanSealed({ ...none, submission: { [TOKEN]: 1 } }).map((finding) =>
        finding.kind === "secret" ? finding.rule : finding.kind,
      ),
    ).toEqual(["anthropic-key", "known-secret", "anthropic-key", "known-secret"]);
  });

  it("finds nothing in a clean submission, nor without one", () => {
    expect(scanSealed({ ...none, submission: { answer: "ok", n: 1 } })).toEqual([]);
    expect(scanSealed({ ...none, submission: null })).toEqual([]);
    expect(scanSealed(none)).toEqual([]);
  });
});

describe("refusalOf", () => {
  const secret = { kind: "secret", rule: "known-secret", path: "a", line: 1 } as const;
  const guarded = { kind: "protected", path: ".github/x", glob: ".github/**" } as const;

  it("refuses a seal with a secret as secret_detected, whatever else was found", () => {
    expect(refusalOf([secret])).toBe("secret_detected");
    expect(refusalOf([guarded, secret])).toBe("secret_detected");
  });

  it("refuses a change to a protected path as sandbox_violation", () => {
    expect(refusalOf([guarded])).toBe("sandbox_violation");
  });

  it("takes a seal with nothing found", () => {
    expect(refusalOf([])).toBeUndefined();
  });
});

describe("execKey", () => {
  it("names an execution's box, work tree and HOME by the hash of its id", () => {
    const id = "run-1:x3:impl";
    const hex = createHash("sha256").update(id).digest("hex");
    expect(execKey(id)).toBe(`x${hex.slice(0, 24)}`);
    expect(execKey(id)).toMatch(/^[a-z0-9][a-z0-9-]{0,31}$/);
    expect(execKey("run-1:x4:impl")).not.toBe(execKey(id));
  });
});

describe("takeLines (the box's stdout, bounded)", () => {
  const run = (chunks: ReadonlyArray<string>, max: number) => {
    let state = initialLines;
    const lines: Array<string> = [];
    for (const chunk of chunks) {
      const next = takeLines(state, chunk, max);
      state = next.state;
      lines.push(...next.lines);
    }
    return { lines, state };
  };

  it("splits lines across chunks and keeps the unfinished one", () => {
    const { lines, state } = run(["a\nb", "c\n", "d"], 10);
    expect(lines).toEqual(["a", "bc"]);
    expect(state).toEqual({ pending: "d", skipping: false });
  });

  it("drops a line longer than the bound whole, within a chunk or across chunks", () => {
    expect(run(["12345\n123456\nok\n"], 5).lines).toEqual(["12345", "ok"]);
    expect(run(["123", "456", "789\nok\n"], 5).lines).toEqual(["ok"]);
    // Never holds more than the bound while it skips.
    const skipping = run(["123", "456", "789"], 5).state;
    expect(skipping).toEqual({ pending: "", skipping: true });
  });

  it("says that it dropped a line, once and as soon as it is too long (M4-2c)", () => {
    const first = takeLines(initialLines, "123", 5);
    expect(first.dropped).toBe(false);
    const over = takeLines(first.state, "456", 5);
    expect(over.dropped).toBe(true);
    expect(takeLines(over.state, "789\nok\n", 5).dropped).toBe(false);
    expect(takeLines(initialLines, "a\n123456\nok\n", 5).dropped).toBe(true);
    expect(takeLines(initialLines, "12345\n12345", 5).dropped).toBe(false);
  });

  it("keeps a line of exactly the bound, split anywhere", () => {
    expect(run(["12", "345", "\n"], 5).lines).toEqual(["12345"]);
  });

  it("drops carriage returns' lines no differently: a line is what ends at \\n", () => {
    expect(run(["a\r\nb\n"], 10).lines).toEqual(["a\r", "b"]);
  });
});

describe("classifyOutcome when the broker failed the execution", () => {
  it("ends as schema_unmet, before what the box's exit or stream would say", () => {
    expect(
      classifyOutcome({
        taken: undefined,
        limit: "schema_unmet",
        exit: { code: null, signal: "SIGTERM", reason: "terminated" },
        stream: { ...initialStream, quotaRejected: true },
      }),
    ).toEqual({ _tag: "failed", failure: "schema_unmet" });
  });
});

describe("scanSealed on paths (review #4)", () => {
  it("finds a secret in the name of a changed file", () => {
    expect(
      scanSealed({
        ...none,
        files: [{ path: `d/${CAPABILITY}`, content: "hi\n" }],
        changedPaths: [`d/${CAPABILITY}`],
      }),
    ).toEqual([{ kind: "secret", rule: "known-secret", path: "(paths)", line: 1 }]);
  });
});

describe("scanSealed on a file of empty lines (review #5)", () => {
  it("passes a large clean file quickly", () => {
    const started = Date.now();
    expect(
      scanSealed({ ...none, files: [{ path: "nl", content: "\n".repeat(32 * 2 ** 20) }] }),
    ).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("gives a hit after many empty lines its line (audit 3a-4 B4)", () => {
    // Counting is one pass over the file; how fast is the empty file's test above, since
    // an instrumented run (the mutator) slows a counting loop many times over.
    const content = `${"\n".repeat(2 ** 20)}${CAPABILITY}\n`;
    expect(scanSealed({ ...none, files: [{ path: "nl", content }] })).toEqual([
      { kind: "secret", rule: "known-secret", path: "nl", line: 2 ** 20 + 1 },
    ]);
  });
});

describe("readStreamLine hides the values it is told are secret (review #10)", () => {
  it("never puts the capability in an activity's gist, nor any part of it at the cut", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", name: "Bash", input: { description: `run ${CAPABILITY}` } },
          {
            type: "tool_use",
            name: "Read",
            input: { file_path: `/work/${"p".repeat(60)}${CAPABILITY}` },
          },
        ],
      },
    });
    const { observations } = readStreamLine(initialStream, line, "owner", [CAPABILITY]);
    const gists = observations.map((o) => (o as { gist80?: string }).gist80 ?? "");
    expect(gists).toEqual(["run …", expect.stringMatching(/…$/)]);
    for (const gist of gists) expect(gist).not.toContain("c".repeat(12));
  });
});

describe("scanSealed edges (core mutation gaps, 3a-4)", () => {
  const lines = (findings: ReturnType<typeof scanSealed>) =>
    findings.map(
      (finding) =>
        `${finding.kind === "secret" ? finding.rule : finding.kind}@${"line" in finding ? finding.line : 0}`,
    );

  it("puts the submission's strings in document order, keys before their values", () => {
    // JSON on 1, then "a", "x", "b", the capability on 5.
    expect(lines(scanSealed({ ...none, submission: { a: "x", b: CAPABILITY } }))).toEqual([
      "known-secret@1",
      "known-secret@5",
    ]);
  });

  it("keeps the changed paths one per line, so two names never join into a secret", () => {
    const half = CAPABILITY.length / 2;
    expect(
      scanSealed({
        ...none,
        changedPaths: [CAPABILITY.slice(0, half), CAPABILITY.slice(half)],
      }),
    ).toEqual([]);
    expect(lines(scanSealed({ ...none, changedPaths: ["a", CAPABILITY] }))).toEqual([
      "known-secret@2",
    ]);
  });

  it("reports at most 64 hits of one rule in one file", () => {
    const content = `${TOKEN}\n`.repeat(100);
    const found = scanSealed({ ...none, files: [{ path: "f", content }] });
    expect(found.filter((f) => f.kind === "secret" && f.rule === "anthropic-key")).toHaveLength(64);
    expect(found.filter((f) => f.kind === "secret" && f.rule === "known-secret")).toHaveLength(64);
  });
});

describe("readStreamLine's known secrets (core mutation gaps, 3a-4)", () => {
  const gistOf = (text: string, known: ReadonlyArray<string>) => {
    const line = JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", name: "Bash", input: { description: text } }] },
    });
    return (
      readStreamLine(initialStream, line, "owner", known).observations[0] as { gist80?: string }
    ).gist80;
  };

  it("hides a known value of 12 characters, and ignores shorter ones (an empty one included)", () => {
    expect(gistOf("run abcdefghijkl now", ["abcdefghijkl"])).toBe("run … now");
    expect(gistOf("run abcdefghijk now", ["abcdefghijk", ""])).toBe("run abcdefghijk now");
  });
});
