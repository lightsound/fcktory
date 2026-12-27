import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { OpenApi } from "effect/http-api";
import { TestClock } from "effect/testing";
import { formatUlid } from "../../src/schema/event.ts";
import { append, publishEphemeral } from "../../src/store/events.ts";
import { WriteSql } from "../../src/store/sql.ts";
import { FactoryApi } from "../../src/stream/api.ts";
import { factoryApiLayer } from "../../src/stream/server.ts";
import { frameReader, readFrames, webHandler, withStore } from "../support/harness.ts";
import { created } from "../support/created.ts";

const OWNER_TOKEN = "owner-token";
const AUTH = { authorization: `Bearer ${OWNER_TOKEN}` };

const get = (path: string, headers: Record<string, string> = AUTH) =>
  new Request(`http://fcktory${path}`, { headers });

const post = (
  path: string,
  key: string | undefined,
  body?: unknown,
  headers: Record<string, string> = AUTH,
) =>
  new Request(`http://fcktory${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...headers,
      ...(key === undefined ? {} : { "idempotency-key": key }),
    },
    body: JSON.stringify(body ?? {}),
  });

const json = (response: Response) =>
  Effect.promise(async () => ({ status: response.status, body: (await response.json()) as any }));

describe("FactoryApi", () => {
  it("refuses unauthenticated, wrong-token, and empty-owner-token requests with 401", async () => {
    const statuses = await withStore(
      Effect.gen(function* () {
        const call = yield* webHandler(factoryApiLayer(OWNER_TOKEN));
        const emptyOwnerCall = yield* webHandler(factoryApiLayer(""));
        const results = yield* Effect.forEach(
          [
            yield* call(get("/runs/r/snapshot", {})),
            yield* call(get("/runs/r/events", { authorization: "Bearer wrong" })),
            yield* call(post("/runs/r/cancel", "k", undefined, {})),
            yield* call(post("/gates/g1/answer", "k", { runId: "r", port: "pushback" }, {})),
            yield* emptyOwnerCall(get("/runs/r/snapshot", { authorization: "Bearer " })),
          ],
          (res) => Effect.promise(async () => res.status),
        );
        return results;
      }),
    );
    expect(statuses).toEqual([401, 401, 401, 401, 401]);
  });

  it("streams durable events with id:<seq> and resumes from Last-Event-ID", async () => {
    const result = await withStore(
      Effect.gen(function* () {
        const call = yield* webHandler(factoryApiLayer(OWNER_TOKEN));
        yield* append("r", [created(), { type: "run.started", scope: [], data: {} }]);
        const first = yield* call(get("/runs/r/events?after=0"));
        const head = yield* readFrames(first, (f) => f.length === 2);
        const resumed = yield* call(
          get("/runs/r/events?after=0", { ...AUTH, "last-event-id": "1" }),
        );
        const tail = yield* readFrames(resumed, (f) => f.length === 1);
        return { head, tail, contentType: first.headers.get("content-type") };
      }),
    );
    expect(result.contentType).toContain("text/event-stream");
    expect(result.head.frames.map((f) => f.id)).toEqual(["1", "2"]);
    expect(JSON.parse(result.head.frames[1]!.data)).toMatchObject({ type: "run.started", seq: 2 });
    expect(result.tail.frames.map((f) => f.id)).toEqual(["2"]);
  });

  it("streams a hold as it is logged, and the snapshot says it too (M4-3a)", async () => {
    const data = {
      mode: "suspended" as const,
      parts: [
        {
          nodeId: "review",
          scope: [],
          why: "quota_exhausted" as const,
          vendor: "openai" as const,
          model: "gpt",
          resumeAt: 5,
        },
      ],
    };
    const result = await withStore(
      Effect.gen(function* () {
        const call = yield* webHandler(factoryApiLayer(OWNER_TOKEN));
        yield* append("r", [
          created(),
          { type: "run.started", scope: [], data: {} },
          { type: "run.held", scope: [], data },
        ]);
        const { frames } = yield* readFrames(
          yield* call(get("/runs/r/events?after=2")),
          (f) => f.length === 1,
        );
        const { body } = yield* json(yield* call(get("/runs/r/snapshot")));
        return { frame: frames[0]!, body };
      }),
    );
    expect(result.frame).toMatchObject({ id: "3" });
    expect(JSON.parse(result.frame.data)).toMatchObject({ type: "run.held", seq: 3, data });
    expect(result.body).toMatchObject({ asOfSeq: 3, state: { status: "running", held: data } });
  });

  it("delivers events appended while the client waits, mixed with id-less ephemeral events", async () => {
    const result = await withStore(
      Effect.gen(function* () {
        const call = yield* webHandler(factoryApiLayer(OWNER_TOKEN));
        yield* append("r", [created()]);
        const reader = frameReader(yield* call(get("/runs/r/events?ephemeral=1")));
        yield* reader.until((f) => f.length === 1);
        for (const type of ["run.started", "run.completed"] as const) {
          yield* publishEphemeral({ runId: "other", type: "heartbeat", ts: 0, scope: [], data: 0 });
          yield* publishEphemeral({ runId: "r", type: "heartbeat", ts: 0, scope: [], data: type });
          yield* append("r", [{ type, scope: [], data: {} }]);
        }
        const all = yield* reader.until((f) => f.length === 5);
        yield* reader.cancel;
        return all;
      }),
    );
    expect(result.stalled).toBe(false);
    const durable = result.frames.filter((f) => f.id !== undefined);
    const ephemeral = result.frames.filter((f) => f.id === undefined);
    expect(durable.map((f) => f.id)).toEqual(["1", "2", "3"]);
    expect(ephemeral.map((f) => [f.event, JSON.parse(f.data).data])).toEqual([
      ["ephemeral", "run.started"],
      ["ephemeral", "run.completed"],
    ]);
  });

  it("catches up via the 5-second safety timer when an event is written without a bell", async () => {
    const result = await withStore(
      Effect.gen(function* () {
        const call = yield* webHandler(factoryApiLayer(OWNER_TOKEN));
        yield* append("r", [created()]);
        const reader = frameReader(yield* call(get("/runs/r/events?after=0")));
        yield* reader.until((f) => f.length === 1);
        const envelope = {
          v: 1,
          runId: "r",
          seq: 2,
          gseq: 2,
          id: formatUlid(0, 2),
          ts: 0,
          type: "run.started",
          scope: [],
          data: {},
        };
        yield* WriteSql.use(
          (sql) =>
            sql`INSERT INTO events (gseq, run_id, seq, id, envelope_json)
              VALUES (2, 'r', 2, ${envelope.id}, ${JSON.stringify(envelope)})`,
        );
        const waiting = yield* Effect.forkChild(reader.until((f) => f.length === 2));
        yield* Effect.promise(() => new Promise((r) => setTimeout(r, 20)));
        yield* TestClock.adjust("5 seconds");
        const got = yield* Fiber.join(waiting);
        yield* reader.cancel;
        return got;
      }),
    );
    expect(result.stalled).toBe(false);
    expect(result.frames.map((f) => f.id)).toEqual(["1", "2"]);
    expect(JSON.parse(result.frames[1]!.data)).toMatchObject({ type: "run.started", seq: 2 });
  });

  it("resolves a gate in its scope with the selected key, and serves the snapshot", async () => {
    const result = await withStore(
      Effect.gen(function* () {
        const call = yield* webHandler(factoryApiLayer(OWNER_TOKEN));
        const scope = [{ kind: "loop" as const, node: "L", iteration: 1, humanRound: 0 }];
        yield* append("r", [
          created(),
          { type: "run.started", scope: [], data: {} },
          { type: "gate.opened", scope, nodeId: "review", data: { gateId: "g1" } },
        ]);
        const answer = yield* json(
          yield* call(
            post("/gates/g1/answer", "a", { runId: "r", port: "pushback", selectedKey: "b" }),
          ),
        );
        const snapshot = yield* json(yield* call(get("/runs/r/snapshot")));
        const frames = yield* readFrames(
          yield* call(get("/runs/r/events?after=3")),
          (f) => f.length === 1,
        );
        return { answer, snapshot, event: JSON.parse(frames.frames[0]!.data) };
      }),
    );
    expect(result.answer).toEqual({ status: 200, body: { runId: "r", seq: 4 } });
    expect(result.snapshot.status).toBe(200);
    expect(Object.keys(result.snapshot.body).toSorted()).toEqual(["asOfSeq", "state"]);
    expect(result.snapshot.body.asOfSeq).toBe(4);
    expect(result.snapshot.body.state.gates.g1).toMatchObject({
      status: "resolved",
      selectedKey: "b",
    });
    expect(result.event).toMatchObject({
      type: "gate.resolved",
      nodeId: "review",
      scope: [{ kind: "loop", node: "L", iteration: 1, humanRound: 0 }],
      data: { gateId: "g1", port: "pushback", selectedKey: "b" },
    });
  });

  it("refuses an approve without the tree and policy it approves (audit B2)", async () => {
    const result = await withStore(
      Effect.gen(function* () {
        const call = yield* webHandler(factoryApiLayer(OWNER_TOKEN));
        yield* append("r", [
          created(),
          { type: "run.started", scope: [], data: {} },
          { type: "gate.opened", scope: [], data: { gateId: "g1" } },
        ]);
        const approve = { runId: "r", port: "approve" };
        const statuses = [
          (yield* call(post("/gates/g1/answer", "a1", approve))).status,
          (yield* call(post("/gates/g1/answer", "a2", { ...approve, sourceTreeSha: "t" }))).status,
          (yield* call(post("/gates/g1/answer", "a3", { ...approve, policyDigest: "p" }))).status,
          (yield* call(post("/gates/g1/answer", "a5", { ...approve, artifactDigest: "a" }))).status,
          (yield* call(
            post("/gates/g1/answer", "a4", { ...approve, sourceTreeSha: "t", policyDigest: "p" }),
          )).status,
        ];
        const snapshot = yield* json(yield* call(get("/runs/r/snapshot")));
        return { statuses, attestations: snapshot.body.state.attestations.length };
      }),
    );
    expect(result).toEqual({ statuses: [400, 400, 400, 400, 200], attestations: 1 });
  });

  it("accepts an approve of an artifact under a policy, with no tree (W0c audit R2-B2)", async () => {
    const result = await withStore(
      Effect.gen(function* () {
        const call = yield* webHandler(factoryApiLayer(OWNER_TOKEN));
        yield* append("r", [
          created(),
          { type: "run.started", scope: [], data: {} },
          { type: "gate.opened", scope: [], data: { gateId: "g1" } },
        ]);
        const answer = yield* call(
          post("/gates/g1/answer", "a1", {
            runId: "r",
            port: "approve",
            selectedKey: "approve",
            artifactDigest: "a".repeat(64),
            policyDigest: "p",
          }),
        );
        const snapshot = yield* json(yield* call(get("/runs/r/snapshot")));
        return { status: answer.status, attestations: snapshot.body.state.attestations };
      }),
    );
    expect(result.status).toBe(200);
    expect(result.attestations).toMatchObject([
      { kind: "human_approval", gateId: "g1", artifactDigest: "a".repeat(64), policyDigest: "p" },
    ]);
  });

  it("answers POSTs idempotently and returns 409 before 404 on a reused answer key", async () => {
    const result = await withStore(
      Effect.gen(function* () {
        const call = yield* webHandler(factoryApiLayer(OWNER_TOKEN));
        yield* append("r", [
          created(),
          { type: "run.started", scope: [], data: {} },
          { type: "gate.opened", scope: [], data: { gateId: "g1" } },
        ]);
        const answer = { runId: "r", port: "pushback" };
        const first = yield* json(yield* call(post("/gates/g1/answer", "a1", answer)));
        const retry = yield* json(yield* call(post("/gates/g1/answer", "a1", answer)));
        const conflict = yield* call(post("/gates/g1/answer", "a1", { ...answer, port: "x" }));
        const missingKey = yield* call(post("/gates/g1/answer", undefined, answer));
        const missingGate = yield* call(post("/gates/nope/answer", "a2", answer));
        const reusedKeyMissingGate = yield* call(post("/gates/nope/answer", "a1", answer));
        const cancel = yield* json(yield* call(post("/runs/r/cancel", "k3")));
        const cancelledAgain = yield* call(post("/runs/r/cancel", "k5"));
        // The cancel's key belongs to its run: the same key on another run is a conflict.
        const keyOfAnotherRun = yield* call(post("/runs/s/cancel", "k3"));
        const unknown = yield* call(post("/runs/nope/cancel", "k4"));
        // m2-contract §1 (B10): a run starts only through startRun, never over HTTP.
        const create = yield* call(post("/runs", "k6", { runId: "s" }));
        return {
          first,
          retry,
          statuses: [
            conflict.status,
            cancelledAgain.status,
            missingKey.status,
            missingGate.status,
            reusedKeyMissingGate.status,
            unknown.status,
            create.status,
            keyOfAnotherRun.status,
          ],
          cancel,
        };
      }),
    );
    expect(result.first).toEqual({ status: 200, body: { runId: "r", seq: 4 } });
    expect(result.retry).toEqual(result.first);
    expect(result.statuses).toEqual([409, 409, 400, 404, 409, 404, 404, 409]);
    expect(result.cancel).toEqual({ status: 200, body: { runId: "r", seq: 5 } });
  });
});

describe("FactoryApi contract", () => {
  it("documents the response shapes in OpenAPI", () => {
    const spec = OpenApi.fromApi(FactoryApi) as any;
    const schemaOf = (path: string, method: string) => {
      const schema = spec.paths[path][method].responses["200"].content["application/json"].schema;
      return schema.$ref === undefined
        ? schema
        : spec.components.schemas[schema.$ref.split("/").at(-1)];
    };
    expect(Object.keys(schemaOf("/runs/{id}/cancel", "post").properties).toSorted()).toEqual([
      "runId",
      "seq",
    ]);
    expect(spec.paths["/runs"]).toBeUndefined();
    expect(Object.keys(schemaOf("/runs/{id}/snapshot", "get").properties).toSorted()).toEqual([
      "asOfSeq",
      "state",
    ]);
  });

  it("answers a gate that has no node and omits optional attestation fields when absent", async () => {
    const result = await withStore(
      Effect.gen(function* () {
        const call = yield* webHandler(factoryApiLayer(OWNER_TOKEN));
        yield* append("r", [
          created(),
          { type: "run.started", scope: [], data: {} },
          { type: "gate.opened", scope: [], data: { gateId: "g" } },
        ]);
        const noAtt = yield* json(
          yield* call(post("/gates/g/answer", "a", { runId: "r", port: "pushback" })),
        );
        yield* append("r", [{ type: "gate.opened", scope: [], data: { gateId: "g2" } }]);
        const minimalAtt = yield* json(
          yield* call(
            post("/gates/g2/answer", "a2", {
              runId: "r",
              port: "pushback",
              policyDigest: "pol-1",
            }),
          ),
        );
        const frames = yield* readFrames(
          yield* call(get("/runs/r/events?after=3")),
          (f) => f.length === 3,
        );
        return {
          noAtt,
          minimalAtt,
          e1: JSON.parse(frames.frames[0]!.data) as { data: Record<string, unknown> },
          e2: JSON.parse(frames.frames[2]!.data) as {
            data: { attestation?: Record<string, unknown> };
          },
        };
      }),
    );
    expect(result.noAtt).toEqual({ status: 200, body: { runId: "r", seq: 4 } });
    expect(result.minimalAtt).toEqual({ status: 200, body: { runId: "r", seq: 6 } });
    expect(Object.hasOwn(result.e1.data, "attestation")).toBe(false);
    expect(result.e2.data.attestation).toBeDefined();
    expect(Object.hasOwn(result.e2.data.attestation!, "selectedKey")).toBe(false);
    expect(Object.hasOwn(result.e2.data.attestation!, "sourceTreeSha")).toBe(false);
    expect(Object.hasOwn(result.e2.data.attestation!, "artifactDigest")).toBe(false);
  });
});

it("M3 B3: rejects over 64 KiB of UTF-8 Gate feedback without consuming the key", async () => {
  const result = await withStore(
    Effect.gen(function* () {
      const call = yield* webHandler(factoryApiLayer(OWNER_TOKEN));
      yield* append("r", [
        created(),
        { type: "run.started", scope: [], data: {} },
        { type: "gate.opened", scope: [], data: { gateId: "g" } },
      ]);
      const answer = (comment: string) =>
        call(post("/gates/g/answer", "same", { runId: "r", port: "pushback", comment }));
      const limit = "愛".repeat(21845) + "a";
      return [(yield* answer(limit + "a")).status, (yield* answer(limit)).status];
    }),
  );
  expect(result).toEqual([400, 200]);
});
