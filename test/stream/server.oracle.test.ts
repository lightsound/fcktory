import { differs, oracleProperty, pass, type Observation } from "@tanstack/oracles";
import { Context, Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { formatUlid } from "../../src/schema/event.ts";
import type { DurableEvent, EventDraft } from "../../src/schema/types.ts";
import {
  frameReader,
  instrument,
  webHandler,
  withStore,
  type SseFrame,
  type Store,
} from "../support/harness.ts";
import { created as createdDraft } from "../support/created.ts";

const OWNER_TOKEN = "owner-token";
const AUTH = { authorization: `Bearer ${OWNER_TOKEN}` };

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string): unknown =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value;

const created: EventDraft = createdDraft();
const started: EventDraft = { type: "run.started", scope: [], data: {} };
const queued: EventDraft = { type: "node.queued", scope: [], nodeId: "n", data: {} };
const gate: EventDraft = {
  type: "gate.opened",
  scope: [{ kind: "loop", node: "L", iteration: 1, humanRound: 0 }],
  nodeId: "review",
  data: { gateId: "g1", sourceTreeSha: "tree-abc" },
};

/**
 * One SSE subscription per history, opened after `before` is committed, then
 * `during` batches committed while it waits. `race` commits one more event
 * from inside the first empty read, between the read and the wait. `fallback`
 * writes directly to SQLite without ringing the bell and advances TestClock 5s.
 */
interface StreamPlan {
  readonly kind: "stream";
  readonly path: "run" | "feed";
  readonly query: string;
  readonly lastEventId?: string;
  readonly ephemeral: boolean;
  readonly before: ReadonlyArray<readonly ["r1" | "r2", ReadonlyArray<EventDraft>]>;
  readonly during: ReadonlyArray<readonly ["r1" | "r2", ReadonlyArray<EventDraft>]>;
  readonly race: boolean;
  readonly fallback: boolean;
}

type Post =
  /** The run starts through startRun (an append), never over HTTP (m2-contract §1, B10). */
  | { readonly op: "start"; readonly runId: string }
  | { readonly op: "cancel"; readonly key: string; readonly runId: string }
  | {
      readonly op: "answer";
      readonly key: string;
      readonly runId: string;
      readonly gateId: string;
      readonly port: string;
      readonly selectedKey?: string;
      readonly comment?: string;
      readonly sourceTreeSha?: string;
      readonly artifactDigest?: string;
      readonly policyDigest?: string;
    }
  | { readonly op: "snapshot"; readonly runId: string }
  | { readonly op: "open"; readonly runId: string }
  | { readonly op: "reopen"; readonly runId: string };

interface PostPlan {
  readonly kind: "post";
  readonly posts: ReadonlyArray<Post>;
}

/** Requests the contract must refuse with 400 before any handler runs. */
interface BadPlan {
  readonly kind: "bad";
  readonly requests: ReadonlyArray<{
    readonly path: string;
    readonly lastEventId?: string;
    readonly body?: unknown;
  }>;
}

/** The static contract: keep-alive interval and the API's identity. */
interface ContractPlan {
  readonly kind: "contract";
}

/** Requests that must be refused with 401 when the owner bearer token is missing or wrong. */
interface AuthPlan {
  readonly kind: "auth";
}

type Plan = StreamPlan | PostPlan | BadPlan | AuthPlan | ContractPlan;

const stream = (plan: Partial<StreamPlan>): StreamPlan => ({
  kind: "stream",
  path: "run",
  query: "",
  ephemeral: false,
  before: [["r1", [created, started]]],
  during: [],
  race: false,
  fallback: false,
  ...plan,
});

const histories: ReadonlyArray<Plan> = [
  stream({}),
  stream({ query: "?after=1" }),
  stream({ query: "?after=1", lastEventId: "0" }),
  stream({ lastEventId: "1" }),
  stream({
    during: [
      ["r1", [queued]],
      ["r2", [created]],
      ["r1", [queued, queued]],
    ],
  }),
  stream({ query: "?ephemeral=1", during: [["r1", [queued]]], ephemeral: true }),
  stream({ query: "?ephemeral=0", during: [["r1", [queued]]] }),
  stream({ before: [["r1", [created, started]]], during: [["r1", [queued]]], race: true }),
  stream({ before: [["r1", [created]]], during: [["r1", [started]]], fallback: true }),
  stream({
    path: "feed",
    before: [
      ["r1", [created]],
      ["r2", [created]],
    ],
    during: [["r1", [started]]],
  }),
  stream({
    path: "feed",
    query: "?afterGseq=1",
    before: [
      ["r1", [created]],
      ["r2", [created]],
    ],
  }),
  stream({
    path: "feed",
    lastEventId: "2",
    query: "?afterGseq=0",
    before: [
      ["r1", [created, started]],
      ["r2", [created]],
    ],
  }),
  {
    kind: "post",
    posts: [
      { op: "snapshot", runId: "r" },
      { op: "start", runId: "r" },
      { op: "start", runId: "s" },
      { op: "cancel", key: "k1", runId: "r" },
      { op: "snapshot", runId: "r" },
      { op: "cancel", key: "k3", runId: "nope" },
      { op: "cancel", key: "k4", runId: "r" },
      { op: "cancel", key: "k4", runId: "r" },
      { op: "cancel", key: "k4", runId: "s" },
      { op: "cancel", key: "k5", runId: "r" },
    ],
  },
  {
    kind: "post",
    posts: [
      { op: "open", runId: "r" },
      {
        op: "answer",
        key: "stale",
        runId: "r",
        gateId: "g1",
        port: "approve",
        sourceTreeSha: "old",
        policyDigest: "p",
      },
      { op: "answer", key: "a0", runId: "r", gateId: "nope", port: "pushback" },
      {
        op: "answer",
        key: "a1",
        runId: "r",
        gateId: "g1",
        port: "pushback",
        selectedKey: "b",
        comment: "revise",
      },
      {
        op: "answer",
        key: "a1",
        runId: "r",
        gateId: "g1",
        port: "pushback",
        selectedKey: "b",
        comment: "revise",
      },
      {
        op: "answer",
        key: "a1",
        runId: "r",
        gateId: "g1",
        port: "pushback",
        selectedKey: "b",
        comment: "different",
      },
      { op: "answer", key: "a1", runId: "r", gateId: "nope", port: "pushback" },
      { op: "answer", key: "a1", runId: "r", gateId: "g1", port: "pushback" },
      { op: "answer", key: "a0", runId: "r", gateId: "g1", port: "pushback" },
      { op: "answer", key: "a3", runId: "nope", gateId: "g1", port: "pushback" },
      { op: "snapshot", runId: "r" },
    ],
  },
  {
    kind: "post",
    posts: [
      { op: "open", runId: "r" },
      { op: "answer", key: "a1", runId: "r", gateId: "g1", port: "pushback" },
      { op: "cancel", key: "a1", runId: "r" },
      { op: "snapshot", runId: "r" },
    ],
  },
  {
    kind: "post",
    posts: [
      { op: "open", runId: "r" },
      { op: "answer", key: "a1", runId: "r", gateId: "g1", port: "pushback" },
      { op: "reopen", runId: "r" },
      {
        op: "answer",
        key: "late",
        runId: "r",
        gateId: "g1",
        port: "approve",
        sourceTreeSha: "tree-abc",
        policyDigest: "p",
      },
      { op: "answer", key: "a1", runId: "r", gateId: "g2", port: "pushback" },
      { op: "answer", key: "a2", runId: "r", gateId: "g2", port: "pushback" },
    ],
  },
  {
    kind: "post",
    posts: [
      { op: "open", runId: "r" },
      {
        op: "answer",
        key: "a_att",
        runId: "r",
        gateId: "g1",
        port: "approve",
        selectedKey: "ship",
        sourceTreeSha: "tree-abc",
        artifactDigest: "art-xyz",
        policyDigest: "pol-123",
      },
      { op: "snapshot", runId: "r" },
    ],
  },
  {
    kind: "bad",
    requests: [
      { path: "/runs/r1/events?after=abc" },
      { path: "/runs/r1/events?after=1.5" },
      { path: "/runs/r1/events?after=-1" },
      { path: "/runs/r1/events", lastEventId: "abc" },
      { path: "/runs/r1/events?ephemeral=2" },
      { path: "/events?afterGseq=abc" },
      { path: "/events", lastEventId: "abc" },
      { path: "/gates/g1/answer", body: { runId: 5, port: "pushback" } },
      { path: "/gates/g1/answer", body: { runId: "r", port: 5 } },
      { path: "/gates/g1/answer", body: { runId: "r", port: "pushback", selectedKey: 5 } },
      { path: "/gates/g1/answer", body: { runId: "r", port: "pushback", policyDigest: 5 } },
    ],
  },
  { kind: "auth" },
  { kind: "contract" },
];

/** The reference log: dense seq per Run, dense gseq overall. */
const stampAll = (batches: StreamPlan["before"]): ReadonlyArray<DurableEvent> => {
  const seqs = new Map<string, number>();
  let gseq = 0;
  return batches.flatMap(([runId, drafts]) =>
    drafts.map((draft) => {
      const seq = (seqs.get(runId) ?? 0) + 1;
      seqs.set(runId, seq);
      gseq += 1;
      return { v: 1, runId, seq, gseq, id: formatUlid(0, gseq), ts: 0, ...draft } as DurableEvent;
    }),
  );
};

const streamModel = (plan: StreamPlan) => {
  const race: StreamPlan["during"] = plan.race ? [["r1", [queued]]] : [];
  const log = stampAll([...plan.before, ...race, ...plan.during]);
  const query = new URLSearchParams(plan.query);
  const cursor = Number(
    plan.lastEventId ?? query.get(plan.path === "run" ? "after" : "afterGseq") ?? 0,
  );
  const durable = log
    .filter((e) => plan.path === "feed" || e.runId === "r1")
    .filter((e) => (plan.path === "run" ? e.seq : e.gseq) > cursor)
    .map((e) => ({
      id: String(plan.path === "run" ? e.seq : e.gseq),
      event: "message",
      data: e,
    }));
  const ephemeral = plan.ephemeral
    ? plan.during.map((_, i) => ({ event: "ephemeral", data: { runId: "r1", n: i } }))
    : [];
  return { durable, ephemeral, stalled: false };
};

type Response = { readonly status: number; readonly body: unknown };

const roundTwo = [{ kind: "loop", node: "L", iteration: 2, humanRound: 1 }] as const;
const postModel = (posts: ReadonlyArray<Post>) => {
  const runs = new Map<string, { seq: number; status: string; gates: Map<string, string> }>();
  const keys = new Map<string, { request: string; response: Response }>();
  const responses: Array<Response> = [];
  const resolved: Array<unknown> = [];
  const conflict = { status: 409, body: { _tag: "Conflict" } };
  const notFound = { status: 404, body: { _tag: "NotFound" } };
  for (const post of posts) {
    if (post.op === "snapshot") {
      const run = runs.get(post.runId);
      responses.push(
        run === undefined
          ? notFound
          : { status: 200, body: { asOfSeq: run.seq, status: run.status } },
      );
      continue;
    }
    if (post.op === "open") {
      runs.set(post.runId, { seq: 3, status: "running", gates: new Map([["g1", "open"]]) });
      responses.push({ status: 200, body: null });
      continue;
    }
    if (post.op === "reopen") {
      const run = runs.get(post.runId)!;
      run.seq += 2;
      run.gates.set("g2", "open");
      responses.push({ status: 200, body: null });
      continue;
    }
    if (post.op === "start") {
      runs.set(post.runId, { seq: 1, status: "created", gates: new Map() });
      responses.push({ status: 200, body: null });
      continue;
    }
    const run = runs.get(post.runId);
    const { op, key, ...request } = post as Exclude<
      Post,
      { op: "snapshot" | "open" | "reopen" | "start" }
    > & {
      key: string;
    };
    const requestJson = JSON.stringify({ op, ...request });
    const stored = keys.get(key);
    if (stored !== undefined) {
      responses.push(stored.request === requestJson ? stored.response : conflict);
      continue;
    }
    let response: Response;
    if (run === undefined) response = notFound;
    else if (op === "cancel") {
      if (run.status === "cancelled") response = conflict;
      else {
        run.seq += 1;
        run.status = "cancelled";
        response = { status: 200, body: { runId: post.runId, seq: run.seq } };
      }
    } else if (run.gates.get((post as { gateId: string }).gateId) === undefined) {
      response = notFound;
    } else if (
      (post.op === "answer" &&
        post.gateId === "g1" &&
        post.sourceTreeSha !== undefined &&
        post.sourceTreeSha !== "tree-abc") ||
      run.status !== "running" ||
      run.gates.get((post as { gateId: string }).gateId) !== "open"
    ) {
      response = conflict;
    } else {
      const answer = post as Extract<Post, { op: "answer" }>;
      run.seq += 1;
      run.gates.set(answer.gateId, "resolved");
      resolved.push({
        type: "gate.resolved",
        scope: answer.gateId === "g2" ? roundTwo : gate.scope,
        nodeId: "review",
        data: {
          gateId: answer.gateId,
          port: answer.port,
          comment: answer.comment,
          ...(answer.selectedKey === undefined ? {} : { selectedKey: answer.selectedKey }),
          ...(answer.policyDigest === undefined
            ? {}
            : {
                attestation: {
                  kind: "human_approval",
                  gateId: answer.gateId,
                  port: answer.port,
                  ...(answer.selectedKey === undefined ? {} : { selectedKey: answer.selectedKey }),
                  ...(answer.sourceTreeSha === undefined
                    ? {}
                    : { sourceTreeSha: answer.sourceTreeSha }),
                  ...(answer.artifactDigest === undefined
                    ? {}
                    : { artifactDigest: answer.artifactDigest }),
                  policyDigest: answer.policyDigest,
                },
              }),
        },
      });
      response = { status: 200, body: { runId: post.runId, seq: run.seq } };
    }
    if (response.status === 200) keys.set(key, { request: requestJson, response });
    responses.push(response);
  }
  return { responses, resolved };
};

const model = (plan: Plan) => {
  switch (plan.kind) {
    case "stream":
      return streamModel(plan);
    case "post":
      return postModel(plan.posts);
    case "bad":
      return { statuses: plan.requests.map(() => 400) };
    case "auth":
      return { statuses: [401, 401, 401, 401, 401, 401] };
    case "contract":
      return { keepAliveMs: 15_000, api: "fcktory", groups: ["runs"] };
  }
};

const parse = (frames: ReadonlyArray<SseFrame>) => ({
  durable: frames
    .filter((f) => f.id !== undefined)
    .map((f) => ({ id: f.id, event: f.event ?? "message", data: JSON.parse(f.data) })),
  ephemeral: frames
    .filter((f) => f.id === undefined)
    .map((f) => {
      const event = JSON.parse(f.data);
      return { event: f.event, data: { runId: event.runId, n: event.data } };
    }),
});

const driveStream = async (plan: StreamPlan) => {
  const { factoryApiLayer } = await import("../../src/stream/server.ts");
  const events = await import("../../src/store/events.ts");
  const { ReadSql, WriteSql } = await import("../../src/store/sql.ts");
  const expected = streamModel(plan);
  return withStore(
    Effect.gen(function* () {
      for (const [runId, drafts] of plan.before) yield* events.append(runId, drafts);
      const store = yield* Effect.context<Store>();
      let armed = plan.race;
      const read = instrument(ReadSql, Context.get(store, ReadSql), (sql, rows) =>
        armed && sql.includes("run_id = ") && (rows as ReadonlyArray<unknown>).length === 0
          ? Effect.suspend(() => {
              armed = false;
              return Effect.orDie(events.append("r1", [queued]));
            }).pipe(Effect.provideContext(store))
          : Effect.void,
      );
      const call = yield* webHandler(factoryApiLayer(OWNER_TOKEN)).pipe(
        Effect.provideContext(Context.merge(store, read.context)),
      );
      const path = plan.path === "run" ? `/runs/r1/events${plan.query}` : `/events${plan.query}`;
      const headers: Record<string, string> = {
        ...AUTH,
        ...(plan.lastEventId === undefined ? {} : { "last-event-id": plan.lastEventId }),
      };
      const reader = frameReader(yield* call(new Request(`http://fcktory${path}`, { headers })));
      const total = expected.durable.length + expected.ephemeral.length;
      const firstCount =
        expected.durable.length - plan.during.reduce((n, [, d]) => n + d.length, 0);
      yield* reader.until((frames) => frames.length >= firstCount);
      if (plan.fallback) {
        const write = yield* WriteSql;
        const envelope = expected.durable.at(-1)!.data as DurableEvent;
        yield* write`INSERT INTO events (gseq, run_id, seq, id, envelope_json)
          VALUES (${envelope.gseq}, ${envelope.runId}, ${envelope.seq}, ${envelope.id}, ${JSON.stringify(envelope)})`;
        const waiting = yield* Effect.forkChild(
          reader.until((received) => received.length >= total),
        );
        yield* Effect.promise(() => new Promise((r) => setTimeout(r, 20)));
        yield* TestClock.adjust("5 seconds");
        const { frames, stalled } = yield* Fiber.join(waiting);
        yield* reader.cancel;
        return { ...parse(frames), stalled };
      }
      for (const [i, [runId, drafts]] of plan.during.entries()) {
        yield* events.publishEphemeral({
          runId: "r2",
          type: "heartbeat",
          ts: 0,
          scope: [],
          data: -1,
        });
        yield* events.publishEphemeral({
          runId: "r1",
          type: "heartbeat",
          ts: 0,
          scope: [],
          data: i,
        });
        yield* events.append(runId, drafts);
      }
      const { frames, stalled } = yield* reader.until((received) => received.length >= total);
      yield* reader.cancel;
      return { ...parse(frames), stalled };
    }),
  );
};

const driveBad = async (plan: BadPlan) => {
  const { factoryApiLayer } = await import("../../src/stream/server.ts");
  return withStore(
    Effect.gen(function* () {
      const call = yield* webHandler(factoryApiLayer(OWNER_TOKEN));
      const statuses: Array<number> = [];
      for (const request of plan.requests) {
        const response = yield* call(
          new Request(`http://fcktory${request.path}`, {
            method: request.body === undefined ? "GET" : "POST",
            headers: {
              ...AUTH,
              "content-type": "application/json",
              "idempotency-key": "k",
              ...(request.lastEventId === undefined
                ? {}
                : { "last-event-id": request.lastEventId }),
            },
            ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
          }),
        );
        statuses.push(response.status);
        yield* Effect.promise(() => response.body?.cancel() ?? Promise.resolve());
      }
      return { statuses };
    }),
  );
};

const driveAuth = async () => {
  const { factoryApiLayer } = await import("../../src/stream/server.ts");
  return withStore(
    Effect.gen(function* () {
      const call = yield* webHandler(factoryApiLayer(OWNER_TOKEN));
      const emptyOwnerCall = yield* webHandler(factoryApiLayer(""));
      const requests = [
        call(new Request("http://fcktory/runs/r/snapshot")),
        call(
          new Request("http://fcktory/runs/r/events", {
            headers: { authorization: "Bearer wrong" },
          }),
        ),
        call(new Request("http://fcktory/events")),
        call(
          new Request("http://fcktory/runs/r/cancel", {
            method: "POST",
            headers: { "content-type": "application/json", "idempotency-key": "k" },
          }),
        ),
        call(
          new Request("http://fcktory/gates/g1/answer", {
            method: "POST",
            headers: { "content-type": "application/json", "idempotency-key": "k" },
            body: JSON.stringify({ runId: "r", port: "pushback" }),
          }),
        ),
        emptyOwnerCall(
          new Request("http://fcktory/runs/r/snapshot", {
            headers: { authorization: "Bearer " },
          }),
        ),
      ];
      const statuses: Array<number> = [];
      for (const req of requests) {
        const res = yield* req;
        statuses.push(res.status);
        yield* Effect.promise(() => res.body?.cancel() ?? Promise.resolve());
      }
      return { statuses };
    }),
  );
};

const driveContract = async () => {
  const { EventStream, FactoryApi } = await import("../../src/stream/api.ts");
  return {
    keepAliveMs: Duration.toMillis(EventStream.keepAlive!),
    api: FactoryApi.identifier,
    groups: Object.keys(FactoryApi.groups),
  };
};

const drivePosts = async (posts: ReadonlyArray<Post>) => {
  const { factoryApiLayer } = await import("../../src/stream/server.ts");
  const events = await import("../../src/store/events.ts");
  return withStore(
    Effect.gen(function* () {
      const call = yield* webHandler(factoryApiLayer(OWNER_TOKEN));
      const responses: Array<Response> = [];
      for (const post of posts) {
        if (post.op === "start") {
          yield* events.append(post.runId, [created]);
          responses.push({ status: 200, body: null });
          continue;
        }
        if (post.op === "open" || post.op === "reopen") {
          yield* events.append(
            post.runId,
            post.op === "open"
              ? [created, started, gate]
              : [
                  { type: "loop.iteration.started", scope: roundTwo, data: {} },
                  { ...gate, scope: roundTwo, data: { gateId: "g2" } },
                ],
          );
          responses.push({ status: 200, body: null });
          continue;
        }
        const request =
          post.op === "snapshot"
            ? new Request(`http://fcktory/runs/${post.runId}/snapshot`, { headers: AUTH })
            : new Request(
                `http://fcktory${
                  post.op === "cancel"
                    ? `/runs/${post.runId}/cancel`
                    : `/gates/${post.gateId}/answer`
                }`,
                {
                  method: "POST",
                  headers: {
                    ...AUTH,
                    "content-type": "application/json",
                    ...(post.key === undefined ? {} : { "idempotency-key": post.key }),
                  },
                  body: JSON.stringify(
                    post.op === "answer"
                      ? {
                          runId: post.runId,
                          port: post.port,
                          selectedKey: post.selectedKey,
                          comment: post.comment,
                          ...(post.sourceTreeSha === undefined
                            ? {}
                            : { sourceTreeSha: post.sourceTreeSha }),
                          ...(post.artifactDigest === undefined
                            ? {}
                            : { artifactDigest: post.artifactDigest }),
                          ...(post.policyDigest === undefined
                            ? {}
                            : { policyDigest: post.policyDigest }),
                        }
                      : {},
                  ),
                },
              );
        const response = yield* call(request);
        const text = yield* Effect.promise(() => response.text());
        const body = text === "" ? null : JSON.parse(text);
        responses.push({
          status: response.status,
          body:
            response.status === 400
              ? null
              : post.op === "snapshot" && response.status === 200
                ? { asOfSeq: body.asOfSeq, status: body.state.status }
                : body,
        });
      }
      const log = yield* events.readRunEvents("r", 0);
      return {
        responses,
        resolved: log
          .filter((e) => e.type === "gate.resolved")
          .map(({ type, scope, nodeId, data }) => ({ type, scope, nodeId, data })),
      };
    }),
  );
};

oracleProperty({
  id: "factory-api",
  law: {
    statement:
      "Every endpoint requires owner Bearer authentication (401 on missing, wrong, or empty token); GET /runs/:id/events streams the Run's durable events with seq above the cursor (Last-Event-ID, else ?after, else 0) in seq order as `id: <seq>` frames, including events committed while it waits, one committed between its read and its wait (subscribe-read-wait), or written without a bell after the 5s safety timer, never another Run's; with ?ephemeral=1 it also streams that Run's ephemeral events as id-less `ephemeral` frames; GET /events does the same across Runs with `id: <gseq>` from Last-Event-ID or ?afterGseq; the snapshot is 404 for an unknown Run and otherwise its last seq and reduced state; POST /runs/:id/cancel and /gates/:gateId/answer require an Idempotency-Key (400), replay the stored response for a repeated request, answer 409 for a reused key with another request (before checking gate existence) or a refused lifecycle step, 404 for an unknown Run or gate, and append run.cancelled or gate.resolved (in the gate's scope and node, with the selected key and comment when given; stale scope or source tree returns 409).",
    authority: "M1 Phase 2 brief §1-5, docs/technical-decisions.md §3, v3→v4 #5, and audit B6/B7",
    limits:
      "In-process web handler; streams are read until the expected frame count, with a stall deadline that only a broken server reaches.",
  },
  histories: { enumerated: histories, states: ["race", "fallback", "ephemeral", "feed", "auth"] },
  label: (plan) =>
    plan.kind === "stream"
      ? `${plan.path}${plan.query} lei=${plan.lastEventId ?? "-"} during=${plan.during.length}${plan.race ? " race" : ""}${plan.fallback ? " fallback" : ""}`
      : plan.kind === "post"
        ? plan.posts.map((p) => p.op).join(",")
        : plan.kind,
  reached: (plan) =>
    plan.kind === "stream"
      ? [
          ...(plan.race ? ["race"] : []),
          ...(plan.fallback ? ["fallback"] : []),
          ...(plan.ephemeral ? ["ephemeral"] : []),
          ...(plan.path === "feed" ? ["feed"] : []),
        ]
      : plan.kind === "auth"
        ? ["auth"]
        : [],
  model: (plan) => JSON.parse(JSON.stringify(model(plan))),
  driver: async (plan, observe) => {
    try {
      const observed =
        plan.kind === "stream"
          ? await driveStream(plan)
          : plan.kind === "post"
            ? await drivePosts(plan.posts)
            : plan.kind === "bad"
              ? await driveBad(plan)
              : plan.kind === "auth"
                ? await driveAuth()
                : await driveContract();
      observe("api", JSON.parse(JSON.stringify(observed)));
    } catch (error) {
      observe("api", { error: String(error) });
    }
  },
  check: (_plan, trace, expected) =>
    differs("api", "http", valueAt(trace, "api"), expected) ?? pass,
  owns: ["src/stream/server.ts", "src/stream/api.ts"],
});
