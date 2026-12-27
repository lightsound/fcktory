import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { FINDINGS_V1, FINDINGS_V2 } from "../../src/ir/findings.ts";
import { submitBrokerLayer } from "../../src/mcp/submit.ts";
import type { EventDraft } from "../../src/schema/types.ts";
import { append, readRunEvents } from "../../src/store/events.ts";
import { openExecution, rejectSubmission } from "../../src/store/executions.ts";
import { boundTo, CLAUDE_BINDING } from "../support/created.ts";
import { mcpClient, webHandler, withStore } from "../support/harness.ts";

/* A review that names a grave flaw and yet says to go on is sent back to the AI that wrote it. */

type Setting = "reject" | "note";
type Words = readonly [severity: string, origin?: "change" | "preexisting", path?: string];
type Call = readonly [port: string, ...findings: ReadonlyArray<Words>];
const endedBy = (data: object): EventDraft =>
  ({ type: "node.failed", scope: [], nodeId: "impl", execId: "x", data }) as EventDraft;
const REFUSED = "重い指摘（blocker 1 件）を挙げながら approved と答えた提出を断りました。番号は 0";

const COUNCIL = { approved: FINDINGS_V2, rejected: FINDINGS_V2 };
const reviewSettings = (preexisting?: Setting) => ({
  v: 1,
  reviewers: [{ role: "@implementer" }],
  verify: false,
  stopWhenUnchanged: 2,
  ...(preexisting === undefined ? {} : { preexisting }),
});

const submit = (
  calls: ReadonlyArray<Call>,
  {
    review = reviewSettings("reject"),
    ports = COUNCIL,
    max = 2,
    end,
  }: {
    readonly review?: object | null;
    readonly ports?: Readonly<Record<string, Record<string, unknown>>>;
    readonly max?: number;
    /** What the driver writes once the AI has ended. */
    readonly end?: EventDraft;
  } = {},
) =>
  withStore(
    Effect.gen(function* () {
      const first = boundTo(CLAUDE_BINDING);
      const at = { scope: [], nodeId: "impl", execId: "x", attempt: 1, data: {} };
      yield* append("r", [
        { ...first, data: { ...first.data, ...(review === null ? {} : { review }) } } as never,
        { type: "run.started", scope: [], data: {} },
        { type: "node.queued", ...at },
        { type: "node.started", ...at },
      ]);
      yield* openExecution({
        execId: "x",
        runId: "r",
        nodeId: "impl",
        scope: [],
        ports,
        maxSchemaFailures: max,
        expiresAt: 1_000,
      });
      const client = mcpClient(yield* webHandler(submitBrokerLayer("x", "cap")), "cap");
      yield* client.initialize;
      const said = yield* Effect.forEach(calls, ([port, ...findings]) =>
        Effect.map(
          client.send("tools/call", {
            name: `submit_${port}`,
            arguments: {
              findings: findings.map(([severity, origin, path = "a.ts"]) => ({
                path,
                lines: null,
                category: "data_loss",
                severity,
                claim: "CLAIM",
                evidence: "EVIDENCE",
                ...(origin === undefined ? {} : { origin }),
              })),
              cleared: [],
              prior: [],
            },
          }),
          ({ result }) =>
            result.structuredContent as {
              readonly accepted: boolean;
              readonly errors?: ReadonlyArray<string>;
              readonly remaining?: number;
              readonly reason?: string;
            },
        ),
      );
      if (end !== undefined) yield* append("r", [end]);
      const log = yield* readRunEvents("r", 4);
      return { said, log: log.map(({ type, data }) => ({ type, data })) };
    }),
  );
const taken = async (call: Call, options?: Parameters<typeof submit>[1]) =>
  (await submit([call], options)).said[0]!.accepted;

describe("a review that says to go on", () => {
  it.each(["blocker", "major"])("is not taken with a %s in it, and may be put right", async (s) => {
    const { said, log } = await submit([
      ["approved", ["note", "change"], [s, "preexisting"]],
      ["rejected", ["note", "change"], [s, "preexisting"]],
    ]);
    expect(said[0]).toEqual({ accepted: false, errors: [expect.any(String)], remaining: 1 });
    const [error] = said[0]!.errors!;
    expect(error).toContain(`findings[1] is "${s}"`);
    expect(error).not.toContain("findings[0]");
    expect(error).toContain("submit_rejected");
    expect(error).not.toMatch(/CLAIM|EVIDENCE/);
    expect(said[1]).toEqual({ accepted: true, port: "rejected" });
    // What was put right is no matter of what was taken.
    expect(log).toEqual([
      { type: "exec.sealing", data: { port: "rejected", output: expect.any(Object) } },
    ]);
  });

  it("is told of each flaw and of each way to say no", async () => {
    const { said } = await submit([["approved", ["blocker", "change"], ["major", "change"]]], {
      ports: { ...COUNCIL, blocked: FINDINGS_V2 },
    });
    expect(said[0]!.errors).toEqual([
      'findings[0] is "blocker", findings[1] is "major": a review with such a finding does not go on by submit_approved. Submit it by submit_rejected or submit_blocked. Only if you misjudged how grave it is, correct its severity instead.',
    ]);
  });

  it("is taken once the flaw is said to be no graver than minor", async () => {
    const { said } = await submit([
      ["approved", ["major", "change"]],
      ["approved", ["minor", "change"]],
    ]);
    expect(said.map(({ accepted }) => accepted)).toEqual([false, true]);
  });

  it("is no approval when it says so to the end: the review failed, and the log says of what", async () => {
    const wrong: Call = [
      "approved",
      ["major", "change", "src/a.ts"],
      ["minor", "change", "src/b.ts"],
      ["blocker", "preexisting", "src/c.ts"],
    ];
    const { said, log } = await submit([wrong, wrong, ["rejected", ["major", "change"]]]);
    expect(said[1]).toMatchObject({ accepted: false, reason: "schema_unmet" });
    expect(said[2]).toEqual({ accepted: false, reason: "not_running" });
    expect(log).toEqual([
      {
        type: "node.failed",
        data: {
          failure: "schema_unmet",
          detail:
            "重い指摘（blocker 1 件、major 1 件）を挙げながら approved と答えた提出を断りました。番号は 0, 2",
        },
      },
    ]);
  });

  it("says of a long list how many there are, and numbers a few", async () => {
    const many = Array.from({ length: 100 }, (_, i): Words => ["major", "change", `${i}`]);
    const { said, log } = await submit([["approved", ...many]], { max: 1 });
    expect(said[0]!.errors!.join().length).toBeLessThan(1000);
    expect(said[0]!.errors!.join()).toContain(", and 95 more:");
    expect(log[0]!.data).toMatchObject({
      detail:
        "重い指摘（major 100 件）を挙げながら approved と答えた提出を断りました。番号は（ほか 95 件）0, 1, 2, 3, 4",
    });
    const five = await submit([["approved", ...many.slice(0, 5)]], { max: 1 });
    expect(JSON.stringify(five)).not.toMatch(/ほか|more:/);
  });

  it("quotes no word of the AI's to the log or back to it, a path among them", async () => {
    const { said, log } = await submit([["approved", ["blocker", "change", "SECRET"]]], { max: 1 });
    expect(JSON.stringify([said, log])).not.toMatch(/SECRET|CLAIM|EVIDENCE/);
  });

  it("is remembered as refused however the review then fails", async () => {
    const wrong: Call = ["approved", ["blocker", "change"]];
    // In no form at all at the last.
    const loose = await submit([wrong, ["approved", ["huge", "change"]]]);
    expect(loose.log).toEqual([
      { type: "node.failed", data: { failure: "schema_unmet", detail: REFUSED } },
    ]);
    // Never submitted again.
    const silent = await submit([wrong], { end: endedBy({ failure: "no_submit" }) });
    expect(silent.log).toEqual([
      { type: "node.failed", data: { failure: "no_submit", detail: REFUSED } },
    ]);
    // Before how its CLI ended, all as short as the log may have it.
    const end = endedBy({ failure: "timeout", detail: "d".repeat(500) });
    const { detail } = (await submit([wrong], { end })).log[0]!.data as { readonly detail: string };
    expect(detail.startsWith(`${REFUSED} / ddd`)).toBe(true);
    expect(detail).toHaveLength(500);
  });

  it("is told of the execution it was refused to alone", async () => {
    const failed = await withStore(
      Effect.gen(function* () {
        const at = (execId: string) => ({
          scope: [],
          nodeId: "impl",
          execId,
          attempt: 1,
          data: {},
        });
        for (const run of ["a", "b"]) {
          yield* append(run, [
            boundTo(CLAUDE_BINDING),
            { type: "run.started", scope: [], data: {} },
            { type: "node.queued", ...at(run) },
            { type: "node.started", ...at(run) },
          ]);
          yield* openExecution({
            execId: run,
            runId: run,
            nodeId: "impl",
            scope: [],
            ports: COUNCIL,
            maxSchemaFailures: 2,
            expiresAt: 1_000,
          });
          yield* rejectSubmission(run, ["e"], `of ${run}`);
        }
        return yield* append("b", [{ ...endedBy({ failure: "no_submit" }), execId: "b" }]);
      }),
    );
    expect(failed[0]!.data).toEqual({ failure: "no_submit", detail: "of b" });
  });

  it("is told as it was refused last, and only where it was", async () => {
    const calls: ReadonlyArray<Call> = [
      ["approved", ["blocker", "change"]],
      ["approved", ["minor", "change"], ["major", "change"]],
    ];
    const end = endedBy({ failure: "timeout", detail: "d" });
    const { log } = await submit(calls, { max: 3, end });
    expect(log[0]!.data).toEqual({
      failure: "timeout",
      detail: "重い指摘（major 1 件）を挙げながら approved と答えた提出を断りました。番号は 1 / d",
    });
    const other = await submit([["approved", ["huge"]]], { end });
    expect(other.log[0]!.data).toEqual({ failure: "timeout", detail: "d" });
  });

  it("keeps only the ordinary words of an answer in no form at all", async () => {
    const { log } = await submit([["approved", ["huge", "change"], ["major", "change"]]], {
      max: 1,
    });
    expect(log).toEqual([{ type: "node.failed", data: { failure: "schema_unmet" } }]);
  });

  it("goes by the settings on a flaw from before the change", async () => {
    const note = { review: reviewSettings("note") };
    expect(await taken(["approved", ["blocker", "preexisting"], ["minor", "change"]], note)).toBe(
      true,
    );
    const { said } = await submit(
      [["approved", ["blocker", "preexisting"], ["major", "change"]]],
      note,
    );
    expect(said[0]!.accepted).toBe(false);
    expect(said[0]!.errors![0]).toContain('findings[1] is "major"');
    expect(said[0]!.errors![0]).not.toContain("findings[0]");
  });

  it("is taken as ever where nothing grave is in it, or it says not to go on", async () => {
    expect(await taken(["approved"])).toBe(true);
    expect(await taken(["approved", ["minor", "change"], ["note", "preexisting"]])).toBe(true);
    // The other way round is no contradiction: a review may say no for less.
    expect(await taken(["rejected"])).toBe(true);
    expect(await taken(["rejected", ["blocker", "change"]])).toBe(true);
  });

  it("is taken as ever in a run without the setting, or in a step that is no such review", async () => {
    const grave: Call = ["approved", ["blocker", "change"]];
    expect(await taken(grave, { review: null })).toBe(true);
    expect(await taken(grave, { review: reviewSettings() })).toBe(true);
    // Nowhere to say no: all it could do is make less of the flaw.
    expect(await taken(grave, { ports: { approved: FINDINGS_V2 } })).toBe(true);
    const other = { type: "object", properties: {}, required: [] };
    expect(await taken(grave, { ports: { approved: FINDINGS_V2, rejected: other } })).toBe(true);
    const loose = { type: "object", properties: { findings: {} }, required: ["findings"] };
    expect(
      await taken(["done", ["major"]], { ports: { done: loose, rejected: FINDINGS_V2 } }),
    ).toBe(true);
  });

  it("reads the form without an origin as of the change", async () => {
    const ports = { ok: FINDINGS_V1, blocked: FINDINGS_V1 };
    const { said } = await submit([["ok", ["major"]]], { ports, review: reviewSettings("note") });
    expect(said[0]!.accepted).toBe(false);
    expect(said[0]!.errors![0]).toContain("submit_blocked");
  });
});
