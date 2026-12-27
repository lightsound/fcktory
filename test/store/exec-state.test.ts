import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import type { Seg } from "../../src/schema/types.ts";
import { append } from "../../src/store/events.ts";
import {
  openExecution,
  readExecBinding,
  readExecState,
  rejectSubmission,
  seal,
} from "../../src/store/executions.ts";
import { WriteSql } from "../../src/store/sql.ts";
import { boundTo, CLAUDE_BINDING, created } from "../support/created.ts";
import { withStore } from "../support/harness.ts";

/*
 * readExecState (docs/design/m2-sandbox.md §11): the ClaudeExecutor learns that its AI
 * submitted only from the store's row of its execution, never from the box's stdout.
 */

const SCOPE: ReadonlyArray<Seg> = [];
const PORTS = { done: { type: "object" }, fail: { type: "object" } };

const claimAndOpen = (
  execId: string,
  nodeId: string,
  binding?: { index: number; vendor: "anthropic" | "openai"; model: string },
) =>
  Effect.gen(function* () {
    const claim = { scope: SCOPE, nodeId, execId, attempt: 1, data: {} };
    yield* append("r", [
      { type: "node.queued", ...claim },
      { type: "node.started", ...claim, data: binding === undefined ? {} : { binding } },
    ]);
    yield* openExecution({
      execId,
      runId: "r",
      nodeId,
      scope: SCOPE,
      ports: PORTS,
      maxSchemaFailures: 1,
      expiresAt: 1_000_000,
    });
  });

const start = append("r", [created(), { type: "run.started", scope: [], data: {} }]);

describe("readExecState", () => {
  it("reads a missing execution as missing", async () => {
    expect(await withStore(Effect.andThen(start, readExecState("nope")))).toEqual({
      _tag: "missing",
    });
  });

  it("reads a live execution as running, and a submitted one as sealing with its own output", async () => {
    const states = await withStore(
      Effect.gen(function* () {
        yield* start;
        yield* claimAndOpen("x1", "a");
        yield* claimAndOpen("x2", "b");
        const before = yield* readExecState("x1");
        yield* seal("x1", "done", { answer: "mine" });
        yield* seal("x2", "fail", { answer: "theirs" });
        return [before, yield* readExecState("x1"), yield* readExecState("x2")];
      }),
    );
    expect(states).toEqual([
      { _tag: "running" },
      { _tag: "sealing", port: "done", output: { answer: "mine" } },
      { _tag: "sealing", port: "fail", output: { answer: "theirs" } },
    ]);
  });

  it("reads an execution that failed its schema, or any other status, as ended", async () => {
    const states = await withStore(
      Effect.gen(function* () {
        yield* start;
        yield* claimAndOpen("x1", "a");
        yield* rejectSubmission("x1", ["bad"]);
        yield* claimAndOpen("x2", "b");
        const sql = yield* WriteSql;
        yield* sql`UPDATE executions SET status = 'superseded' WHERE exec_id = 'x2'`;
        return [yield* readExecState("x1"), yield* readExecState("x2")];
      }),
    );
    expect(states).toEqual([
      { _tag: "ended", status: "failed" },
      { _tag: "ended", status: "superseded" },
    ]);
  });

  it("reads a sealing row without its exec.sealing event as ended, never as a submission", async () => {
    const state = await withStore(
      Effect.gen(function* () {
        yield* start;
        yield* claimAndOpen("x1", "a");
        const sql = yield* WriteSql;
        yield* sql`UPDATE executions SET status = 'sealing' WHERE exec_id = 'x1'`;
        return yield* readExecState("x1");
      }),
    );
    expect(state).toEqual({ _tag: "ended", status: "sealing" });
  });

  it("reads a submitted execution later superseded as ended, not as its old submission", async () => {
    const state = await withStore(
      Effect.gen(function* () {
        yield* start;
        yield* claimAndOpen("x1", "a");
        yield* seal("x1", "done", { answer: "old" });
        const sql = yield* WriteSql;
        yield* sql`UPDATE executions SET status = 'superseded' WHERE exec_id = 'x1'`;
        return yield* readExecState("x1");
      }),
    );
    expect(state).toEqual({ _tag: "ended", status: "superseded" });
  });
});

describe("readExecBinding", () => {
  it("reads the binding of the execution's own node, none for a node the graph lacks", async () => {
    const bindings = await withStore(
      Effect.gen(function* () {
        yield* append("r", [boundTo(CLAUDE_BINDING), { type: "run.started", scope: [], data: {} }]);
        yield* claimAndOpen("x1", "impl");
        yield* claimAndOpen("x2", "ghost");
        return [
          yield* readExecBinding("x1"),
          yield* readExecBinding("x2"),
          yield* readExecBinding("nope"),
        ];
      }),
    );
    expect(bindings).toEqual([CLAUDE_BINDING, undefined, undefined]);
  });

  const CODEX = { ...CLAUDE_BINDING, vendor: "openai", cli: "codex", accountId: "o", model: "g" };
  const SECOND = { index: 1, vendor: "openai", model: "g" } as const;
  const run = [
    boundTo({ ...CLAUDE_BINDING, fallback: CODEX }),
    { type: "run.started" as const, scope: [], data: {} },
  ];

  it("reads the fallback an execution was switched to, and the first for the others", async () => {
    const bindings = await withStore(
      Effect.gen(function* () {
        yield* append("r", run);
        yield* claimAndOpen("x1", "impl");
        yield* claimAndOpen("x2", "impl", SECOND);
        return [yield* readExecBinding("x1"), yield* readExecBinding("x2")];
      }),
    );
    expect(bindings).toEqual([{ ...CLAUDE_BINDING, fallback: CODEX }, CODEX]);
  });

  it.each([
    ["another node's", { nodeId: "other", scope: SCOPE }],
    ["another scope's", { nodeId: "impl", scope: [{ kind: "map", node: "m", key: "k" }] }],
    ["the same node's again", { nodeId: "impl", scope: SCOPE }],
  ] as ReadonlyArray<[string, { nodeId: string; scope: ReadonlyArray<Seg> }]>)(
    "reads none when a second node.started has its execId: %s",
    async (_, at) => {
      const found = await withStore(
        Effect.gen(function* () {
          yield* append("r", run);
          yield* claimAndOpen("x1", "impl", SECOND);
          const before = yield* readExecBinding("x1");
          yield* append("r", [
            { type: "node.started", ...at, execId: "x1", attempt: 2, data: { binding: SECOND } },
          ]);
          return [before, yield* readExecBinding("x1")];
        }),
      );
      expect(found).toEqual([CODEX, undefined]);
    },
  );

  it.each([
    ["node", "nodeId", "other"],
    ["scope", "scope", [{ kind: "map", node: "m", key: "k" }]],
  ])("reads none when its only node.started is of another %s", async (_, field, value) => {
    const found = await withStore(
      Effect.gen(function* () {
        yield* append("r", run);
        yield* claimAndOpen("x1", "impl", SECOND);
        const sql = yield* WriteSql;
        yield* sql`UPDATE events
          SET envelope_json = json_set(envelope_json, ${`$.${field}`}, json(${JSON.stringify(value)}))
          WHERE json_extract(envelope_json, '$.type') = 'node.started'`;
        return yield* readExecBinding("x1");
      }),
    );
    expect(found).toBeUndefined();
  });

  it.each([
    ["past the last", { ...SECOND, index: 2 }],
    ["another vendor", { ...SECOND, vendor: "anthropic" }],
    ["another model", { ...SECOND, model: "x" }],
    ["negative", { ...SECOND, index: -1 }],
    ["fractional", { ...SECOND, index: 1.5 }],
    ["huge", { ...SECOND, index: 1e308 }],
    ["null, as NaN is stored", { ...SECOND, index: null }],
    ["a null binding", null],
  ])("reads none when the record does not fit the cast: %s", async (_, binding) => {
    const found = await withStore(
      Effect.gen(function* () {
        yield* append("r", run);
        yield* claimAndOpen("x1", "impl", SECOND);
        const sql = yield* WriteSql;
        // Past the schema, as a damaged log would have it.
        yield* sql`UPDATE events
          SET envelope_json = json_set(envelope_json, '$.data.binding', json(${JSON.stringify(binding)}))
          WHERE json_extract(envelope_json, '$.type') = 'node.started'`;
        return yield* readExecBinding("x1");
      }),
    );
    expect(found).toBeUndefined();
  });
});
