import { createHash } from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Option, Result, Tracer } from "effect";
import {
  postGateAnswer,
  readSseUntilTerminal,
  referenceCast,
  referencePipeline,
  referenceRepoPolicy,
  simulatePipeline,
  submitPortViaMcp,
  verifySimulationOutcome,
} from "../../src/engine/simulate.ts";
import { doctor } from "../../src/ir/doctor.ts";
import { compileGraph, loop, on, par, seq, shadow, step } from "../../src/ir/dsl.ts";
import type { Flow } from "../../src/ir/types.ts";
import { initialRunState } from "../../src/reducer/reduce-run.ts";
import { readRunEvents, readSnapshot } from "../../src/store/events.ts";
import { lookupProof } from "../../src/store/proof-cache.ts";
import { withStore } from "../support/harness.ts";
import { simPlanInput } from "../support/sim-plans.ts";

describe("simulatePipeline", () => {
  it("runs the 7-combinator reference pipeline dynamically with pushback + amend + approve and SSE === Snapshot", async () => {
    const spans: Array<string> = [];
    const tracer: Tracer.Tracer = {
      span: (opts) => {
        spans.push(opts.name);
        return Tracer.nativeTracer.span(opts);
      },
    };
    const { report, snapshot, cachedBase } = await withStore(
      Effect.gen(function* () {
        const report = yield* simulatePipeline({ runId: "sim-test-1" }).pipe(
          Effect.provideService(Tracer.Tracer, tracer),
        );
        const snapshot = Option.getOrUndefined(yield* readSnapshot("sim-test-1"));
        const proof = report.attestations.find(
          (att) => att.kind === "machine_proof" && att.checkId === "vp-check",
        );
        const cachedBase = yield* lookupProof({
          checkId: "vp-check",
          // W0b-N5: the digest compileGraph computed from the check's content.
          checkSpecDigest: proof?.kind === "machine_proof" ? proof.checkSpecDigest : "",
          toolchainDigest: "vp-1.10.0",
          depsDigest: "deps-v1",
          treeSha: "tree-r1-2",
          baseTreeSha: "base-tree-0",
          mode: "simulate",
        });
        return { report, snapshot, cachedBase };
      }),
    );

    expect(spans).toContain("fcktory.simulate");
    expect(spans).toContain("fcktory.engine.node.forge_impl");
    expect(spans).toContain("fcktory.engine.node.lab_check");
    expect(spans).toContain("fcktory.engine.node.gate_review");
    expect(spans).toContain("fcktory.engine.node.ship_pr");
    expect(Option.isSome(cachedBase)).toBe(true);

    expect(report.runId).toBe("sim-test-1");
    expect(report.graphDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(report.doctorDiagnostics).toEqual([]);
    expect(report.finalStatus).toBe("completed");
    expect(report.shipPort).toBe("shipped");
    expect(report.sseMatchesSnapshot).toBe(true);
    expect(report.sseEventCount).toBe(report.asOfSeq);
    expect(report.supersededNodeCount).toBeGreaterThan(0);
    expect(report.supersededGateCount).toBe(2);
    expect(report.supersededGateIds).toEqual(["gate_r1", "gate_r2"]);
    expect(report.proofCacheChecks).toEqual({
      round1CachedHit: true,
      round2NewTreeMiss: true,
      round2RecordedHit: true,
    });
    expect(report.attestations).toHaveLength(7);
    expect(report.usage.tokens).toBe(130);
    expect(report.usage.costUsd).toBeCloseTo(0.13, 6);
    expect(snapshot?.asOfSeq).toBe(report.asOfSeq);
    expect(snapshot?.state.gates.gate_r1?.status).toBe("superseded");
    expect(snapshot?.state.gates.gate_r2?.status).toBe("superseded");
    expect(snapshot?.state.gates.gate_r3?.status).toBe("resolved");
  });

  it("supports unique default runIds in the same DB, standalone tool step, non-Anthropic cast, and onExhausted", async () => {
    const customCast = {
      "@architect_a": {
        vendor: "openai" as const,
        cli: "codex" as const,
        accountId: "sub-o",
        model: "gpt-6.3-astra",
        authProfile: "subscription" as const,
        zdrVerified: true,
      },
    };
    const [r1, r2, toolOnly, customAi, exhausted] = await withStore(
      Effect.all([
        simulatePipeline(),
        simulatePipeline(),
        simulatePipeline({
          pipeline: step({
            kind: "tool",
            id: "solo_tool",
            checkId: "chk-solo",
            command: ["check", "spec-solo"],
            label: "solo_tool",
            station: "lab_fast",
            exitCodePortMap: { "0": "pass", "1": "fail" },
            covers: ["lint"],
            timeoutMs: 1000,
          }),
          cast: {},
          policy: { visibility: "private" },
        }),
        simulatePipeline({
          pipeline: step({
            kind: "ai",
            id: "custom_ai",
            executorId: "exec-custom",
            executorDigest: "d",
            label: "custom_ai",
            station: "forge",
            role: "@architect_a",
            workspace: "readonly",
            inputJsonSchema: {
              type: "object",
              properties: { ok: { type: "boolean" } },
              required: ["ok"],
              additionalProperties: false,
            },
            portJsonSchemas: {
              done: {
                type: "object",
                properties: { ok: { type: "boolean" } },
                required: ["ok"],
                additionalProperties: false,
              },
            },
            timeoutMs: 1000,
          }),
          cast: customCast,
          policy: referenceRepoPolicy,
        }),
        simulatePipeline({
          pipeline: loop(
            {
              id: "l_ex",
              maxAuto: 1,
              maxHuman: 0,
              maxTotal: 1,
              stallFingerprints: 1,
              onExhausted: step({
                kind: "ai",
                id: "ex_ai",
                executorId: "ex",
                executorDigest: "d",
                label: "ex_ai",
                station: "forge",
                role: "@architect_a",
                workspace: "readonly",
                inputJsonSchema: {
                  type: "object",
                  properties: { ok: { type: "boolean" } },
                  required: ["ok"],
                  additionalProperties: false,
                },
                portJsonSchemas: {
                  done: {
                    type: "object",
                    properties: { ok: { type: "boolean" } },
                    required: ["ok"],
                    additionalProperties: false,
                  },
                },
                timeoutMs: 1000,
              }),
            },
            step({
              kind: "ai",
              id: "loop_ai",
              executorId: "la",
              executorDigest: "d",
              label: "loop_ai",
              station: "forge",
              role: "@architect_a",
              workspace: "readonly",
              inputJsonSchema: {
                type: "object",
                properties: { ok: { type: "boolean" } },
                required: ["ok"],
                additionalProperties: false,
              },
              portJsonSchemas: {
                done: {
                  type: "object",
                  properties: { ok: { type: "boolean" } },
                  required: ["ok"],
                  additionalProperties: false,
                },
              },
              timeoutMs: 1000,
            }),
            { repeatOn: ["done"] },
          ),
          cast: customCast,
          policy: referenceRepoPolicy,
        }),
      ]),
    );
    expect(r1.runId).not.toBe(r2.runId);
    expect(toolOnly.finalStatus).toBe("completed");
    expect(toolOnly.shipPort).toBe("none");
    expect(customAi.finalStatus).toBe("completed");
    expect(exhausted.finalStatus).toBe("completed");
  });

  it("refuses simulation on doctor/compile errors, loop exhaustion without handler, and blocked ship", async () => {
    const [badPolicy, badCompile, exhaustedFail] = await withStore(
      Effect.all([
        Effect.result(simulatePipeline({ policy: { visibility: "public" } })),
        Effect.result(
          simulatePipeline({
            pipeline: step({
              kind: "ai",
              id: "bad",
              executorId: "e",
              executorDigest: "d",
              label: "bad",
              station: "forge",
              role: "@implementer",
              workspace: "readonly",
              inputJsonSchema: { type: "object" },
              portJsonSchemas: { done: { type: "object" } },
              timeoutMs: 1000,
              secrets: ["LEAK"],
            } as never),
            cast: referenceCast,
            policy: referenceRepoPolicy,
          }),
        ),
        Effect.result(
          simulatePipeline({
            pipeline: loop(
              { id: "l_no_ex", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
              step({
                kind: "ai",
                id: "loop_only",
                executorId: "lo",
                executorDigest: "d",
                label: "loop_only",
                station: "forge",
                role: "@implementer",
                workspace: "readonly",
                inputJsonSchema: {
                  type: "object",
                  properties: { value: { type: "string" } },
                  required: ["value"],
                  additionalProperties: false,
                },
                portJsonSchemas: {
                  done: {
                    type: "object",
                    properties: { value: { type: "string" } },
                    required: ["value"],
                    additionalProperties: false,
                  },
                },
                timeoutMs: 1000,
              }),
              { repeatOn: ["done"] },
            ),
          }),
        ),
      ]),
    );
    expect(Result.isFailure(badPolicy)).toBe(true);
    expect(Result.isFailure(badCompile)).toBe(true);
    expect(Result.isFailure(exhaustedFail)).toBe(true);
    if (Result.isFailure(badPolicy)) {
      expect(badPolicy.failure._tag).toBe("PartDefect");
    }
  });

  it("reads SSE safely across 1-byte UTF-8 chunks, CRLF, multi-line data, comments, and rejects non-ok/empty SSE", async () => {
    const eventsText =
      ": keepalive\r\n\r\n" +
      `id: 1\r\ndata: {"v":1,"runId":"r","seq":1,"gseq":1,"id":"01ARZ3NDEKTSV4RRFFQ69G5FAV","ts":0,"type":"run.created",\r\ndata: "scope":[],"data":{"note":"日本語"}}\r\n\r\n` +
      `id: 2\ndata: {"v":1,"runId":"r","seq":2,"gseq":2,"id":"01ARZ3NDEKTSV4RRFFQ69G5FAW","ts":0,"type":"run.completed","scope":[],"data":{}}\n\n`;
    const bytes = new TextEncoder().encode(eventsText);
    const oneByteStream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) {
          controller.enqueue(new Uint8Array([byte]));
        }
        controller.close();
      },
    });
    const okRes = await Effect.runPromise(
      readSseUntilTerminal(new Response(oneByteStream, { status: 200 }), "r"),
    );
    expect(okRes.count).toBe(2);
    expect(okRes.state.status).toBe("completed");
    expect(okRes.state.runId).toBe("r");

    const spaceTestStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            `data:{"v":1,"runId":"r","seq":1,"gseq":1,"id":"01ARZ3NDEKTSV4RRFFQ69G5FAV","ts":0,"type":"gate.opened","scope":[],"data":{"gateId":"g 1"}}\r\n\r\n` +
              `data: {"v":1,"runId":"r","seq":2,"gseq":2,"id":"01ARZ3NDEKTSV4RRFFQ69G5FAW","ts":0,"type":"run.cancelled","scope":[],"data":{}}\r\n\r\n`,
          ),
        );
        controller.close();
      },
    });
    const spaceRes = await Effect.runPromise(
      readSseUntilTerminal(new Response(spaceTestStream, { status: 200 }), "r"),
    );
    expect(spaceRes.state.gates["g 1"]).toBeDefined();
    expect(spaceRes.state.status).toBe("cancelled");

    const badMultiData = await Effect.runPromise(
      Effect.result(
        readSseUntilTerminal(new Response(`data: 1\ndata: 2\n\n`, { status: 200 }), "r"),
      ),
    );
    expect(Result.isFailure(badMultiData)).toBe(true);
    if (Result.isFailure(badMultiData)) {
      expect(badMultiData.failure.reason).toContain("SyntaxError");
    }

    const notCompleted = await Effect.runPromise(
      Effect.result(
        verifySimulationOutcome(
          { state: { ...initialRunState("r"), status: "running" }, count: 1 },
          new Response(
            JSON.stringify({ asOfSeq: 1, state: { ...initialRunState("r"), status: "running" } }),
            { status: 200 },
          ),
        ),
      ),
    );
    expect(Result.isFailure(notCompleted)).toBe(true);

    const nonOk = await Effect.runPromise(
      Effect.result(readSseUntilTerminal(new Response("err", { status: 500 }), "r")),
    );
    expect(Result.isFailure(nonOk)).toBe(true);

    const emptyRes = await Effect.runPromise(
      Effect.result(readSseUntilTerminal(new Response("", { status: 200 }), "r")),
    );
    expect(Result.isFailure(emptyRes)).toBe(true);
    if (Result.isFailure(emptyRes)) {
      expect(emptyRes.failure.reason).toContain("SSE stream closed before terminal run event");
    }

    const failedGate = await Effect.runPromise(
      Effect.result(
        postGateAnswer(async () => new Response("nope", { status: 500 }), "tok", "g1", "k1", {}),
      ),
    );
    expect(Result.isFailure(failedGate)).toBe(true);
    if (Result.isFailure(failedGate)) {
      expect(failedGate.failure.reason).toContain("POST /gates/g1/answer failed with 500");
    }
  });

  it("cancels the SSE body after a terminal event and when the reader is interrupted", async () => {
    const encoder = new TextEncoder();
    const openStream = (text: string, onCancel: () => Promise<void>) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(text));
        },
        cancel: onCancel,
      });

    let terminalCancelSettled = false;
    const terminal = await Effect.runPromise(
      readSseUntilTerminal(
        new Response(
          openStream(
            `data: {"v":1,"runId":"r","seq":1,"gseq":1,"id":"01ARZ3NDEKTSV4RRFFQ69G5FAW","ts":0,"type":"run.completed","scope":[],"data":{}}\n\n`,
            () =>
              new Promise<void>((resolve) =>
                setTimeout(() => {
                  terminalCancelSettled = true;
                  resolve();
                }, 20),
              ),
          ),
          { status: 200 },
        ),
        "r",
      ),
    );
    expect(terminal.state.status).toBe("completed");
    expect(terminalCancelSettled).toBe(true);

    let interruptedCancels = 0;
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          readSseUntilTerminal(
            new Response(
              openStream(": keepalive\n\n", async () => {
                interruptedCancels += 1;
              }),
              { status: 200 },
            ),
            "r",
          ),
        );
        yield* Effect.sleep("10 millis");
        yield* Fiber.interrupt(fiber);
        yield* Effect.sleep("10 millis");
      }),
    );
    expect(interruptedCancels).toBe(1);
  });

  it("awaits MCP notifications/initialized before tools/call, strips undefined policy keys, handles council par with mixed nodes and multi-port onExhausted", async () => {
    const order: Array<string> = [];
    let releaseInit: (() => void) | undefined;
    const initDone = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });
    let initArrived: (() => void) | undefined;
    const initStarted = new Promise<void>((resolve) => {
      initArrived = resolve;
    });
    const transport = async (req: Request): Promise<Response> => {
      const body = (await req.json()) as {
        id?: number;
        method: string;
        params?: {
          protocolVersion?: string;
          clientInfo?: { name?: string; version?: string };
        };
      };
      order.push(`start:${body.method}`);
      if (body.method === "initialize") {
        expect(body.params?.protocolVersion).toBe("2025-11-25");
        expect(body.params?.clientInfo).toEqual({ name: "fcktory-sim", version: "1" });
        order.push(`end:${body.method}`);
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), {
          status: 200,
          headers: { "mcp-session-id": "s1" },
        });
      }
      if (body.method === "notifications/initialized") {
        initArrived!();
        await initDone;
        order.push(`end:${body.method}`);
        return new Response(null, { status: 202 });
      }
      order.push(`end:${body.method}`);
      return {
        ok: true,
        status: 200,
        json: async () => {
          await new Promise((r) => setTimeout(r, 10));
          return {
            jsonrpc: "2.0",
            id: body.id,
            result: { structuredContent: { accepted: true, port: "done" } },
          };
        },
      } as Response;
    };
    const mcpTask = withStore(submitPortViaMcp("x", "cap", "done", { ok: true }, "cap", transport));
    // Waits for the notification to arrive, not for a fixed time a loaded machine outlasts.
    await initStarted;
    expect(order).toEqual([
      "start:initialize",
      "end:initialize",
      "start:notifications/initialized",
    ]);
    releaseInit!();
    await mcpTask;
    expect(order).toEqual([
      "start:initialize",
      "end:initialize",
      "start:notifications/initialized",
      "end:notifications/initialized",
      "start:tools/call",
      "end:tools/call",
    ]);

    const simpleSchema = {
      type: "object" as const,
      properties: { value: { type: "string" as const } },
      required: ["value"] as const,
      additionalProperties: false as const,
    };
    const makeAi = (
      id: string,
      station: "design_room" | "forge" | "council_room",
      role: `@${string}`,
    ) =>
      step({
        kind: "ai",
        id,
        executorId: id,
        executorDigest: id,
        label: id,
        station,
        role,
        workspace: "readonly",
        inputJsonSchema: simpleSchema,
        portJsonSchemas: { done: simpleSchema },
        timeoutMs: 1000,
      });

    const undefPolicyReport = await withStore(
      simulatePipeline({
        policy: { visibility: "private", requireZdr: undefined },
      }),
    );
    const expectedPolDigest = createHash("sha256").update('{"visibility":"private"}').digest("hex");
    expect(
      undefPolicyReport.attestations.some(
        (a) => a.kind === "human_approval" && a.policyDigest === expectedPolDigest,
      ),
    ).toBe(true);

    const mixedCouncilPipeline = seq(
      par(
        {
          a: seq(
            makeAi("prep_a", "forge", "@implementer"),
            makeAi("rev_a", "council_room", "@reviewer_a"),
          ),
          b: seq(
            makeAi("prep_b", "forge", "@implementer"),
            makeAi("rev_b", "council_room", "@reviewer_b"),
          ),
        },
        { id: "mixed_par", join: "all" },
      ),
      shadow(makeAi("tail_shadow_1", "design_room", "@observer")),
      shadow(makeAi("tail_shadow_2", "design_room", "@observer")),
    );
    const mixedRun = await withStore(
      Effect.gen(function* () {
        const rep = yield* simulatePipeline({ runId: "mixed-1", pipeline: mixedCouncilPipeline });
        const events = yield* readRunEvents("mixed-1", 0);
        return { rep, events };
      }),
    );
    expect(mixedRun.rep.finalStatus).toBe("completed");
    // D9 (W0c stage 0): the engine no longer emits findings.reconciled, even for council_room branches.
    expect(mixedRun.events.some((e) => e.type === "findings.reconciled")).toBe(false);

    const multiPortExhaustPipeline = loop(
      {
        id: "l_mp",
        maxAuto: 1,
        maxHuman: 0,
        maxTotal: 1,
        stallFingerprints: 1,
        onExhausted: makeAi("mp_ex", "forge", "@implementer"),
      },
      step({
        kind: "ai",
        id: "mp_ai",
        executorId: "mp_ai",
        executorDigest: "mp_ai",
        label: "mp_ai",
        station: "forge",
        role: "@implementer",
        workspace: "readonly",
        inputJsonSchema: simpleSchema,
        portJsonSchemas: { done: simpleSchema, alt: simpleSchema },
        timeoutMs: 1000,
      }),
      { repeatOn: ["done", "alt"] },
    );
    const mpRun = await withStore(
      Effect.gen(function* () {
        const rep = yield* simulatePipeline({ runId: "mp-1", pipeline: multiPortExhaustPipeline });
        const events = yield* readRunEvents("mp-1", 0);
        return { rep, events };
      }),
    );
    expect(mpRun.rep.finalStatus).toBe("completed");
    const exTraversed = mpRun.events.filter(
      (e): e is Extract<typeof e, { readonly type: "edge.traversed" }> =>
        e.type === "edge.traversed" && e.data.toNodeId === "mp_ex",
    );
    expect(exTraversed).toHaveLength(1);
    expect(exTraversed[0]?.data.fromPort).toBe("done");

    const makeTool = (id: string, checkId: string) =>
      step({
        kind: "tool",
        id,
        checkId,
        command: ["check", checkId],
        label: id,
        station: "lab_fast",
        exitCodePortMap: { "0": "pass", "1": "fail" },
        covers: ["lint"],
        timeoutMs: 1000,
      });

    const twoToolLoop = loop(
      { id: "l_2t", maxAuto: 3, maxHuman: 0, maxTotal: 6, stallFingerprints: 1 },
      seq(makeTool("t1", "c1"), makeTool("t2", "c2")),
      { repeatOn: ["fail"] },
    );
    const twoToolRun = await withStore(
      Effect.gen(function* () {
        const rep = yield* simulatePipeline({ runId: "two-t", pipeline: twoToolLoop, cast: {} });
        const events = yield* readRunEvents("two-t", 0);
        return { rep, events };
      }),
    );
    expect(twoToolRun.rep.finalStatus).toBe("completed");
    expect(
      twoToolRun.events.filter((e) => e.type === "edge.traversed" && e.data.isBackEdge),
    ).toHaveLength(2);

    const maxAuto1Loop = loop(
      { id: "l_ma1", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
      makeTool("t_ma1", "c_ma1"),
      { repeatOn: ["fail"] },
    );
    const maxAuto1Run = await withStore(
      simulatePipeline({ runId: "ma1", pipeline: maxAuto1Loop, cast: {} }),
    );
    expect(maxAuto1Run.finalStatus).toBe("completed");

    const humanBudgetLoop = loop(
      { id: "l_hb", maxAuto: 1, maxHuman: 1, maxTotal: 2, stallFingerprints: 1 },
      step({
        kind: "gate",
        id: "g_hb",
        label: "g_hb",
        station: "control_tower",
        portJsonSchemas: { approve: simpleSchema, pushback: simpleSchema },
      }),
      { repeatOn: ["pushback"] },
    );
    const humanBudgetRun = await withStore(
      simulatePipeline({ runId: "hb-1", pipeline: humanBudgetLoop, cast: {} }),
    );
    expect(humanBudgetRun.finalStatus).toBe("completed");

    const humanExhaustLoop = loop(
      {
        id: "l_he",
        maxAuto: 1,
        maxHuman: 0,
        maxTotal: 3,
        stallFingerprints: 1,
        onExhausted: makeAi("he_ex", "forge", "@implementer"),
      },
      step({
        kind: "gate",
        id: "g_he",
        label: "g_he",
        station: "control_tower",
        portJsonSchemas: { pushback: simpleSchema },
      }),
      { repeatOn: ["pushback"] },
    );
    const humanExhaustRun = await withStore(
      Effect.gen(function* () {
        const rep = yield* simulatePipeline({ runId: "he-1", pipeline: humanExhaustLoop });
        const events = yield* readRunEvents("he-1", 0);
        return { rep, events };
      }),
    );
    expect(humanExhaustRun.rep.finalStatus).toBe("completed");
    expect(humanExhaustRun.events.filter((e) => e.type === "loop.iteration.started")).toHaveLength(
      1,
    );

    for (const port of ["rejected", "conflict", "blocked", "error", "amend", "pushback"]) {
      const res = await withStore(
        Effect.result(
          simulatePipeline({
            pipeline: step({
              kind: "tool",
              id: `t_${port}`,
              checkId: `c_${port}`,
              command: ["check", "d"],
              label: "t",
              station: "lab_fast",
              exitCodePortMap: { "0": port },
              covers: [],
              timeoutMs: 1000,
            }),
            cast: {},
          }),
        ),
      );
      expect(Result.isFailure(res)).toBe(true);
    }

    const wrongPortMcp = await withStore(
      Effect.result(
        submitPortViaMcp("x", "cap", "done", { ok: true }, "cap", async (req) => {
          const body = (await req.json()) as { id?: number; method: string };
          if (body.method === "initialize") {
            return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }), {
              status: 200,
              headers: { "mcp-session-id": "s1" },
            });
          }
          if (body.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { structuredContent: { accepted: true, port: "wrong" } },
            }),
            { status: 200 },
          );
        }),
      ),
    );
    expect(Result.isFailure(wrongPortMcp)).toBe(true);

    const prefFlow = seq(
      step({
        kind: "ai",
        id: "ai_pref",
        executorId: "ai_pref",
        executorDigest: "ai_pref",
        label: "ai_pref",
        station: "forge",
        role: "@implementer",
        workspace: "isolated_write",
        inputJsonSchema: simpleSchema,
        portJsonSchemas: { zeta: simpleSchema, done: simpleSchema },
        timeoutMs: 1000,
      }),
      step({
        kind: "tool",
        id: "tool_pref",
        checkId: "c_pref",
        command: ["check", "c_pref"],
        label: "tool_pref",
        station: "lab_fast",
        // W0c stage 8 (D3): a tool's ports are pass, fail and inconclusive only.
        exitCodePortMap: { "0": "fail", "1": "pass" },
        covers: [],
        timeoutMs: 1000,
      }),
      step({
        kind: "gate",
        id: "gate_pref",
        label: "gate_pref",
        station: "control_tower",
        portJsonSchemas: { zeta: simpleSchema, approve: simpleSchema },
      }),
    );
    const prefRun = await withStore(
      Effect.gen(function* () {
        const rep = yield* simulatePipeline({ runId: "pref-1", pipeline: prefFlow });
        const events = yield* readRunEvents("pref-1", 0);
        return { rep, events };
      }),
    );
    expect(prefRun.rep.finalStatus).toBe("completed");
    expect(
      prefRun.events.some(
        (e) => e.type === "node.completed" && e.nodeId === "ai_pref" && e.data.port === "done",
      ),
    ).toBe(true);
    expect(
      prefRun.events.some(
        (e) => e.type === "node.completed" && e.nodeId === "tool_pref" && e.data.port === "pass",
      ),
    ).toBe(true);
    expect(
      prefRun.events.some(
        (e) => e.type === "node.completed" && e.nodeId === "gate_pref" && e.data.port === "approve",
      ),
    ).toBe(true);
    expect(
      prefRun.events.some((e) => e.type === "actor.activity" && e.data.toolKind === "edit"),
    ).toBe(true);
    expect(
      prefRun.events.some((e) => e.type === "exec.sealed" && e.data.treeSha === "tree-r1-1"),
    ).toBe(true);
  });

  it("W0c stage 0: AI attempt is the retry number, no findings.reconciled, join.resolved for every par with a non-shadow branch", async () => {
    // authority: architecture-blueprint §3-2 (attempt = retry number, execId per (scope, nodeId, attempt)),
    // docs/design/m2-w0c-engine.md D9 (no findings.reconciled from the engine) and D10 (join.resolved by structure).
    const happy = await withStore(
      Effect.gen(function* () {
        yield* simulatePipeline({ runId: "stage0-happy" });
        return yield* readRunEvents("stage0-happy", 0);
      }),
    );
    const aiStarts = happy.filter((e) => e.type === "node.started" && e.execId !== undefined);
    expect(aiStarts.length).toBeGreaterThan(0);
    expect(
      aiStarts.filter((e) => e.attempt !== 1).map((e) => [e.seq, e.nodeId, e.attempt]),
    ).toEqual([]);
    expect(happy.filter((e) => e.type === "findings.reconciled").map((e) => e.seq)).toEqual([]);

    const stage0Schema = {
      type: "object" as const,
      properties: { value: { type: "string" as const } },
      required: ["value"] as const,
      additionalProperties: false as const,
    };
    // seq(shadow(x), main) compiles to a par_shadow_* that has a main branch.
    const flow = seq(
      shadow(
        step({
          kind: "ai",
          id: "s0_obs",
          executorId: "s0_obs",
          executorDigest: "s0_obs",
          label: "s0_obs",
          station: "design_room",
          role: "@observer",
          workspace: "readonly",
          inputJsonSchema: stage0Schema,
          portJsonSchemas: { done: stage0Schema },
          timeoutMs: 1000,
        }),
      ),
      step({
        kind: "ai",
        id: "s0_main",
        executorId: "s0_main",
        executorDigest: "s0_main",
        label: "s0_main",
        station: "council_room",
        role: "@reviewer_a",
        workspace: "readonly",
        inputJsonSchema: stage0Schema,
        portJsonSchemas: { done: stage0Schema },
        timeoutMs: 1000,
      }),
    );
    const ir = await Effect.runPromise(compileGraph(flow));
    const parsWithMainBranch = Object.values(ir.pars)
      .filter((p) => p.branches.some((b) => !b.shadow))
      .map((p) => p.id);
    expect(parsWithMainBranch).toEqual(["par_shadow_1"]);
    const shadowRun = await withStore(
      Effect.gen(function* () {
        const rep = yield* simulatePipeline({ runId: "stage0-shadow", pipeline: flow });
        const events = yield* readRunEvents("stage0-shadow", 0);
        return { rep, events };
      }),
    );
    expect(shadowRun.rep.finalStatus).toBe("completed");
    expect(shadowRun.events.filter((e) => e.type === "join.resolved").map((e) => e.nodeId)).toEqual(
      parsWithMainBranch,
    );
    expect(shadowRun.events.some((e) => e.type === "findings.reconciled")).toBe(false);
  });

  it("passes doctor on the reference pipeline", async () => {
    const ir = await Effect.runPromise(compileGraph(referencePipeline));
    expect(doctor(ir, referenceCast, referenceRepoPolicy)).toEqual([]);
  });
});

// Stage-4 mutation gaps (ledger §14): what the switched simulator reports.
describe("simulatePipeline after the switch", () => {
  const toolOn = (id: string, exitCodePortMap: Readonly<Record<string, string>>) =>
    step({
      kind: "tool",
      id,
      checkId: `chk-${id}`,
      command: ["check", `spec-${id}`],
      label: id,
      station: "lab_fast",
      exitCodePortMap,
      covers: ["lint"],
      timeoutMs: 1000,
    });
  const reasonOf = (pipeline: Flow) =>
    withStore(
      Effect.result(simulatePipeline({ pipeline, cast: {}, policy: { visibility: "private" } })),
    );

  it("says why a run failed", async () => {
    const unwired = await reasonOf(toolOn("t", { "1": "fail" }));
    expect(Result.isFailure(unwired) && unwired.failure.reason).toBe(
      "unwired non-advancing exit 'fail' on node 't'",
    );
    const spent = await reasonOf(
      loop(
        { id: "L", maxAuto: 1, maxHuman: 0, maxTotal: 1, stallFingerprints: 1 },
        toolOn("t", { "1": "fail" }),
        {
          repeatOn: ["fail"],
        },
      ),
    );
    expect(Result.isFailure(spent) && spent.failure.reason).toBe("run failed: budget_exceeded");
    const blocked = await withStore(
      Effect.result(simulatePipeline(simPlanInput("ship-blocked-fails"))),
    );
    expect(Result.isFailure(blocked) && blocked.failure.reason).toBe(
      "ship 's_blk' returned blocked",
    );
  });

  it("records an inconclusive check as inconclusive and stops", async () => {
    const events = await withStore(
      Effect.gen(function* () {
        yield* Effect.result(
          simulatePipeline({
            runId: "inc",
            pipeline: toolOn("t", { "2": "inconclusive" }),
            cast: {},
            policy: { visibility: "private" },
          }),
        );
        return yield* readRunEvents("inc", 0);
      }),
    );
    expect(events.filter((e) => e.type === "check.finished").map((e) => e.data.status)).toEqual([
      "inconclusive",
    ]);
    expect(events.at(-1)?.type).toBe("run.failed");
  });

  it("counts only passing checks for the proof-cache flags", async () => {
    const report = await withStore(
      simulatePipeline({
        pipeline: on(toolOn("t", { "1": "fail" }), {
          fail: toolOn("h", { "1": "fail", "0": "pass" }),
        }),
        cast: {},
        policy: { visibility: "private" },
      }),
    );
    expect(report.proofCacheChecks).toEqual({
      round1CachedHit: true,
      round2NewTreeMiss: false,
      round2RecordedHit: false,
    });
    const failingOnly = await withStore(
      simulatePipeline({
        pipeline: on(toolOn("t", { "1": "fail" }), {
          fail: step({
            kind: "gate",
            id: "g",
            label: "g",
            station: "control_tower",
            portJsonSchemas: {
              approve: {
                type: "object",
                properties: { value: { type: "string" } },
                required: ["value"],
                additionalProperties: false,
              },
            },
          }),
        }),
        cast: {},
        policy: { visibility: "private" },
      }),
    );
    expect(failingOnly.proofCacheChecks.round1CachedHit).toBe(false);
  });

  it("sees a later round's tree as cached when an earlier run in the same store proved it", async () => {
    const [first, second] = await withStore(
      Effect.all([simulatePipeline({ runId: "r-a" }), simulatePipeline({ runId: "r-b" })]),
    );
    expect(first.proofCacheChecks).toEqual({
      round1CachedHit: true,
      round2NewTreeMiss: true,
      round2RecordedHit: true,
    });
    expect(second.proofCacheChecks).toEqual({
      round1CachedHit: true,
      round2NewTreeMiss: false,
      round2RecordedHit: true,
    });
  });

  const strict = {
    type: "object" as const,
    properties: { value: { type: "string" as const } },
    required: ["value"],
    additionalProperties: false as const,
  };
  const gateOf = (id: string, ports: ReadonlyArray<string>) =>
    step({
      kind: "gate",
      id,
      label: id,
      station: "control_tower",
      portJsonSchemas: Object.fromEntries(ports.map((p) => [p, strict])),
    });

  it("names the failing node, not an earlier ship that went out", async () => {
    const failed = await reasonOf(
      seq(
        toolOn("c", { "0": "pass" }),
        gateOf("g", ["approve"]),
        step({
          kind: "ship",
          id: "s",
          label: "s",
          station: "shipping_dock",
          action: "create_pr",
          capabilities: ["github_ship"],
          requiredChecks: ["chk-c"],
          portJsonSchemas: { shipped: strict, conflict: strict, blocked: strict },
        }),
        toolOn("z", { "1": "fail" }),
      ),
    );
    expect(Result.isFailure(failed) && failed.failure.reason).toBe(
      "unwired non-advancing exit 'fail' on node 'z'",
    );
  });

  it("sees a later round's proof of a tree this run proved before as cached", async () => {
    const report = await withStore(
      simulatePipeline({
        pipeline: loop(
          { id: "L", maxAuto: 1, maxHuman: 1, maxTotal: 3, stallFingerprints: 1 },
          seq(toolOn("c", { "0": "pass" }), gateOf("g", ["approve", "pushback"])),
          { repeatOn: ["pushback"] },
        ),
        cast: {},
        policy: { visibility: "private" },
      }),
    );
    expect(report.proofCacheChecks).toEqual({
      round1CachedHit: true,
      round2NewTreeMiss: false,
      round2RecordedHit: true,
    });
  });
});
