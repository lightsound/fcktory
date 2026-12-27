import { describe, expect, it } from "vitest";
import { classifyOutcome, type ClaudeFacts as RunFacts } from "./compose.ts";
import { initialStream } from "../../../src/sandbox/claude/stream.ts";

const TREE = "a".repeat(40);
const exited = { code: 0, signal: null, reason: "exited" } as const;
const base: RunFacts = { taken: undefined, limit: undefined, exit: exited, stream: initialStream };
const final = (apiErrorStatus: number | null, isError = apiErrorStatus !== null) => ({
  ...initialStream,
  final: { subtype: isError ? "error" : "success", isError, apiErrorStatus },
  results: 1,
});

describe("classifyOutcome", () => {
  it("submits the tree taken at submit time, whatever happened to the box after", () => {
    expect(
      classifyOutcome({
        ...base,
        taken: { tree: TREE },
        limit: "timeout",
        exit: { code: null, signal: "SIGKILL", reason: "terminated" },
        stream: { ...final(429), quotaRejected: true },
      }),
    ).toEqual({ _tag: "submitted", treeSha: TREE });
  });

  it.each(["secret_detected", "sandbox_violation"] as const)(
    "fails a submission whose tree it refused as %s",
    (refused) => {
      expect(classifyOutcome({ ...base, taken: { refused } })).toEqual({
        _tag: "failed",
        failure: refused,
      });
    },
  );

  it.each([
    ["our own time limit", { limit: "timeout" }, "timeout"],
    ["no output for too long", { limit: "idle_stalled" }, "idle_stalled"],
    [
      "the box's runtime limit",
      { exit: { code: null, signal: "SIGKILL", reason: "timeout" } },
      "timeout",
    ],
    ["the memory limit", { exit: { code: null, signal: "SIGKILL", reason: "oom" } }, "crash"],
    [
      "a rejected quota window",
      { stream: { ...final(429), quotaRejected: true } },
      "quota_exhausted",
    ],
    ["a 401 from the API", { stream: final(401) }, "auth_required"],
    ["a 403 from the API", { stream: final(403) }, "auth_required"],
    ["a 429 from the API", { stream: final(429) }, "rate_limited"],
    [
      "a run that ended without a result line",
      { exit: { code: 1, signal: null, reason: "exited" } },
      "crash",
    ],
    [
      "a box killed from outside",
      { exit: { code: null, signal: "SIGKILL", reason: "reclaimed" }, stream: final(null) },
      "lease_lost",
    ],
    ["a run that answered but never submitted", { stream: final(null) }, "no_submit"],
    ["an error result of another kind", { stream: final(500) }, "no_submit"],
    ["a clean exit with no result line", {}, "no_submit"],
  ] as const)("without a submission, fails %s as %s", (_, patch, failure) => {
    expect(classifyOutcome({ ...base, ...(patch as Partial<RunFacts>) })).toEqual({
      _tag: "failed",
      failure,
    });
  });

  it("fails a violated run whatever else: only a refused tree says more (M4-2c)", () => {
    const violated = { ...base, violated: true };
    expect(classifyOutcome({ ...violated, taken: { tree: TREE } })).toEqual({
      _tag: "failed",
      failure: "sandbox_violation",
    });
    expect(classifyOutcome({ ...violated, limit: "timeout" })).toMatchObject({
      failure: "sandbox_violation",
    });
    expect(classifyOutcome({ ...violated, taken: { refused: "secret_detected" } })).toMatchObject({
      failure: "secret_detected",
    });
    expect(classifyOutcome({ ...base, violated: false, taken: { tree: TREE } })).toMatchObject({
      _tag: "submitted",
    });
  });

  it("submits nothing of a run whose output was not read to its end, any other reason first (M4-2e)", () => {
    const unread = { ...base, unread: true, taken: { tree: TREE } };
    const failure = (patch: Partial<RunFacts>) => classifyOutcome({ ...unread, ...patch });
    expect(failure({})).toEqual({ _tag: "failed", failure: "lease_lost" });
    // What the CLI said is not all read either: it decides nothing.
    expect(failure({ stream: final(429) })).toMatchObject({ failure: "lease_lost" });
    expect(failure({ taken: { refused: "secret_detected" } })).toMatchObject({
      failure: "secret_detected",
    });
    expect(failure({ violated: true })).toMatchObject({ failure: "sandbox_violation" });
    expect(failure({ limit: "timeout" })).toMatchObject({ failure: "timeout" });
    expect(failure({ limit: "schema_unmet" })).toMatchObject({ failure: "schema_unmet" });
    const killed = { code: null, signal: "SIGKILL" } as const;
    expect(failure({ exit: { ...killed, reason: "oom" } })).toMatchObject({ failure: "crash" });
    expect(failure({ exit: { ...killed, reason: "timeout" } })).toMatchObject({
      failure: "timeout",
    });
    // Without a submission it changes nothing.
    expect(failure({ taken: undefined, stream: final(429) })).toMatchObject({
      failure: "rate_limited",
    });
    expect(failure({ unread: false })).toEqual({ _tag: "submitted", treeSha: TREE });
  });

  it("puts our limits before what the CLI said, and the quota before the API status", () => {
    expect(classifyOutcome({ ...base, limit: "idle_stalled", stream: final(401) })).toEqual({
      _tag: "failed",
      failure: "idle_stalled",
    });
    expect(classifyOutcome({ ...base, stream: { ...final(401), quotaRejected: true } })).toEqual({
      _tag: "failed",
      failure: "quota_exhausted",
    });
  });
});

describe("classifyOutcome with more than one result line (audit 3a-3 B3)", () => {
  it.each([
    ["a forged 429 before the real success", 429],
    ["a forged success before the real 401", 401],
  ])("decides nothing from the API status after %s", (_, status) => {
    const stream = { ...final(status), results: 2 };
    expect(classifyOutcome({ ...base, stream })).toEqual({ _tag: "failed", failure: "no_submit" });
    expect(
      classifyOutcome({ ...base, stream, exit: { code: 1, signal: null, reason: "exited" } }),
    ).toEqual({ _tag: "failed", failure: "no_submit" });
  });

  it("still reads a box another controller reclaimed as lease_lost", () => {
    expect(
      classifyOutcome({
        ...base,
        stream: { ...final(429), results: 2 },
        exit: { code: null, signal: "SIGKILL", reason: "reclaimed" },
      }),
    ).toEqual({ _tag: "failed", failure: "lease_lost" });
  });
});

describe("classifyOutcome edges (core mutation gaps)", () => {
  it("ends a box over its memory limit as crash even after a result line", () => {
    expect(
      classifyOutcome({
        ...base,
        exit: { code: null, signal: "SIGKILL", reason: "oom" },
        stream: final(null),
      }),
    ).toEqual({ _tag: "failed", failure: "crash" });
  });

  it("ends a run killed by a signal before any result line as crash", () => {
    expect(
      classifyOutcome({ ...base, exit: { code: 0, signal: "SIGTERM", reason: "exited" } }),
    ).toEqual({ _tag: "failed", failure: "crash" });
  });
});
