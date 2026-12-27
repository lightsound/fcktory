import { NodeHttpServer } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { Context, Effect, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { createServer } from "node:http";
import { append } from "../../src/store/events.ts";
import { FACTORY_ROUTER_CONFIG, factoryApiLayer } from "../../src/stream/server.ts";
import {
  createFactoryHttpClient,
  isInsecureRemoteHttp,
  SurfaceHttpError,
} from "../../src/surface/http.ts";
import { formatGateCard, type GateCard, type SurfaceAdapter } from "../../src/surface/types.ts";
import { created } from "../support/created.ts";
import { type Store, withStore } from "../support/harness.ts";

const OWNER_TOKEN = "owner-secret-token-1234567890";

const startTestServer = (token: string) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<Store>();
    const server = createServer();
    const built = yield* Layer.build(
      HttpRouter.serve(factoryApiLayer(token), {
        routerConfig: FACTORY_ROUTER_CONFIG,
        disableLogger: true,
        disableListenLog: true,
      }).pipe(
        Layer.provide(Layer.succeedContext(context)),
        Layer.provideMerge(NodeHttpServer.layer(() => server, { host: "127.0.0.1", port: 0 })),
      ),
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => server.closeAllConnections()));
    const address = Context.get(built, HttpServer.HttpServer).address as {
      readonly hostname?: string;
      readonly port?: number;
    };
    return `http://${address.hostname ?? "127.0.0.1"}:${address.port}`;
  });

describe("the log of a run over HTTP", () => {
  const frames = [1, 2, 3].map(
    (seq) => `id: ${seq}\nevent: message\ndata: {"seq":${seq},"a":"あ"}\n\n`,
  );
  /** A server that sends `bytes` in pieces and then stays silent. */
  const read = (text: string, count: number, status = 200, size = 3) => {
    const bytes = new TextEncoder().encode(text);
    let at = 0;
    let isLeft = false;
    const body = new ReadableStream<Uint8Array>({
      pull: (to) => {
        if (at >= bytes.length) return new Promise(() => {});
        to.enqueue(bytes.slice(at, (at += size)));
      },
      cancel: () => {
        isLeft = true;
      },
    });
    const urls: Array<string> = [];
    const fetch = ((url: string) => {
      urls.push(url);
      return Promise.resolve(new Response(body, { status }));
    }) as unknown as typeof globalThis.fetch;
    return Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* createFactoryHttpClient({
          baseUrl: "http://127.0.0.1",
          token: OWNER_TOKEN,
          fetch,
        });
        const log = yield* Effect.result(client.fetchLog("r1", count));
        return { log, urls, isLeft };
      }),
    );
  };

  it("is read as far as asked, whatever pieces it comes in, and then left", async () => {
    const { log, urls, isLeft } = await read(frames.join(""), 2);
    expect(log).toMatchObject({
      success: [
        { seq: 1, a: "あ" },
        { seq: 2, a: "あ" },
      ],
    });
    expect(urls).toEqual(["http://127.0.0.1/runs/r1/events?after=0"]);
    expect(isLeft).toBe(true);
    const whole = await read(frames.join(""), 2, 200, 1000);
    expect(whole.log).toEqual(log);
  });

  it("fails where the server refuses or sends no event", async () => {
    expect(await read(frames.join(""), 2, 401)).toMatchObject({
      log: { failure: { code: "network_error" } },
    });
    expect(await read("data: {\n\n", 1)).toMatchObject({
      log: { failure: { code: "network_error" } },
    });
  });
});

describe("Surface HTTP client and GateCard formatting", () => {
  it("fetches snapshot, answers gate idempotently, and cancels run against real FactoryApi", async () => {
    const result = await withStore(
      Effect.gen(function* () {
        yield* append("r1", [
          created(),
          { type: "run.started", scope: [], data: {} },
          {
            type: "gate.opened",
            scope: [],
            nodeId: "review",
            data: {
              gateId: "gate_r1",
              sourceTreeSha: "a".repeat(40),
              options: ["approve", "pushback"],
            },
          },
        ]);
        const baseUrl = yield* startTestServer(OWNER_TOKEN);
        const client = yield* createFactoryHttpClient({ baseUrl, token: OWNER_TOKEN });
        const adapter: SurfaceAdapter<SurfaceHttpError> = client;

        const snapBefore = yield* adapter.fetchSnapshot("r1");
        const first = yield* adapter.submitGateAnswer({
          runId: "r1",
          gateId: "gate_r1",
          port: "approve",
          selectedKey: "ok",
          comment: "looks good",
          sourceTreeSha: "a".repeat(40),
          policyDigest: "pol-1",
          idempotencyKey: "key-approve-1",
        });
        const replay = yield* adapter.submitGateAnswer({
          runId: "r1",
          gateId: "gate_r1",
          port: "approve",
          selectedKey: "ok",
          comment: "looks good",
          sourceTreeSha: "a".repeat(40),
          policyDigest: "pol-1",
          idempotencyKey: "key-approve-1",
        });
        const snapAfter = yield* adapter.fetchSnapshot("r1");
        const cancelled = yield* client.cancelRun("r1", "key-cancel-1");

        return { snapBefore, first, replay, snapAfter, cancelled };
      }),
    );

    expect(result.snapBefore.asOfSeq).toBe(3);
    expect(result.snapBefore.state.gates.gate_r1?.status).toBe("open");
    expect(result.first).toEqual({ runId: "r1", seq: 4 });
    expect(result.replay).toEqual(result.first);
    expect(result.snapAfter.state.gates.gate_r1).toMatchObject({
      status: "resolved",
      port: "approve",
      selectedKey: "ok",
      comment: "looks good",
    });
    expect(result.cancelled).toEqual({ runId: "r1", seq: 5 });
  });

  it("maps 401, 404, 409, and 400 into structured SurfaceHttpError codes", async () => {
    const errors = await withStore(
      Effect.gen(function* () {
        yield* append("r1", [
          created(),
          { type: "run.started", scope: [], data: {} },
          {
            type: "gate.opened",
            scope: [],
            nodeId: "review",
            data: { gateId: "gate_r1", sourceTreeSha: "a".repeat(40) },
          },
        ]);
        const baseUrl = yield* startTestServer(OWNER_TOKEN);
        const badAuth = yield* createFactoryHttpClient({ baseUrl, token: "wrong-token-123456" });
        const client = yield* createFactoryHttpClient({ baseUrl, token: OWNER_TOKEN });

        const e401 = yield* Effect.flip(badAuth.fetchSnapshot("r1"));
        const e404Run = yield* Effect.flip(client.fetchSnapshot("no-such-run"));
        const e404Gate = yield* Effect.flip(
          client.submitGateAnswer({
            runId: "r1",
            gateId: "no-such-gate",
            port: "pushback",
          }),
        );
        const e400 = yield* Effect.flip(
          client.submitGateAnswer({
            runId: "r1",
            gateId: "gate_r1",
            port: "approve",
          }),
        );
        const e409Stale = yield* Effect.flip(
          client.submitGateAnswer({
            runId: "r1",
            gateId: "gate_r1",
            port: "approve",
            sourceTreeSha: "b".repeat(40),
            policyDigest: "pol-1",
          }),
        );
        yield* client.submitGateAnswer({
          runId: "r1",
          gateId: "gate_r1",
          port: "pushback",
          comment: "first",
          idempotencyKey: "dup-key",
        });
        const e409Key = yield* Effect.flip(
          client.submitGateAnswer({
            runId: "r1",
            gateId: "gate_r1",
            port: "pushback",
            comment: "changed",
            idempotencyKey: "dup-key",
          }),
        );
        return { e401, e404Run, e404Gate, e400, e409Stale, e409Key };
      }),
    );

    expect(errors.e401).toMatchObject({
      _tag: "SurfaceHttpError",
      code: "unauthorized",
      status: 401,
    });
    expect(errors.e404Run).toMatchObject({
      _tag: "SurfaceHttpError",
      code: "not_found",
      status: 404,
    });
    expect(errors.e404Gate).toMatchObject({
      _tag: "SurfaceHttpError",
      code: "not_found",
      status: 404,
    });
    expect(errors.e400).toMatchObject({
      _tag: "SurfaceHttpError",
      code: "bad_request",
      status: 400,
    });
    expect(errors.e409Stale).toMatchObject({
      _tag: "SurfaceHttpError",
      code: "conflict",
      status: 409,
    });
    expect(errors.e409Key).toMatchObject({
      _tag: "SurfaceHttpError",
      code: "conflict",
      status: 409,
    });
  });

  it("validates URLs and headers without leaking secrets, and warns on non-loopback plain HTTP", async () => {
    expect(isInsecureRemoteHttp("http://127.0.0.1:8080")).toBe(false);
    expect(isInsecureRemoteHttp("http://localhost:8080")).toBe(false);
    expect(isInsecureRemoteHttp("http://[::1]:8080")).toBe(false);
    expect(isInsecureRemoteHttp("https://factory.example.com")).toBe(false);
    expect(isInsecureRemoteHttp("http://factory.example.com:8080")).toBe(true);

    const badUrl = await Effect.runPromise(
      Effect.flip(createFactoryHttpClient({ baseUrl: "file:///etc/passwd", token: OWNER_TOKEN })),
    );
    expect(badUrl.code).toBe("invalid_url");

    const badCredUrl = await Effect.runPromise(
      Effect.flip(
        createFactoryHttpClient({ baseUrl: "https://user:pass@example.com", token: OWNER_TOKEN }),
      ),
    );
    expect(badCredUrl.code).toBe("invalid_url");

    const badSyntaxCredUrl = await Effect.runPromise(
      Effect.flip(
        createFactoryHttpClient({
          baseUrl: "https://user:my-secret@example.com:99999",
          token: OWNER_TOKEN,
        }),
      ),
    );
    expect(badSyntaxCredUrl.code).toBe("invalid_url");
    expect(JSON.stringify(badSyntaxCredUrl)).not.toContain("my-secret");

    const secretWithCrlf = "my-secret-value\r\nX-Injected: 1";
    const badToken = await Effect.runPromise(
      Effect.flip(
        createFactoryHttpClient({ baseUrl: "http://127.0.0.1:8080", token: secretWithCrlf }),
      ),
    );
    expect(badToken.code).toBe("invalid_token");
    expect(badToken.message).not.toContain("my-secret-value");

    const warnings: Array<string> = [];
    const seenUrls: Array<string> = [];
    const remoteClient = await Effect.runPromise(
      createFactoryHttpClient({
        baseUrl: "http://100.64.0.10:8787/api/",
        token: OWNER_TOKEN,
        onWarning: (msg) => warnings.push(msg),
        fetch: async (input) => {
          seenUrls.push(
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          );
          return new Response(JSON.stringify({ asOfSeq: 1, state: { runId: "r1", gates: {} } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      }),
    );
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toMatch(/plain HTTP|unencrypted/i);
    const snap = await Effect.runPromise(remoteClient.fetchSnapshot("r1"));
    expect(snap.asOfSeq).toBe(1);
    expect(seenUrls[0]).toBe("http://100.64.0.10:8787/api/runs/r1/snapshot");

    const badKey = await Effect.runPromise(
      Effect.flip(
        remoteClient.submitGateAnswer({
          runId: "r1",
          gateId: "g1",
          port: "pushback",
          idempotencyKey: "bad\r\nkey",
        }),
      ),
    );
    expect(badKey.code).toBe("invalid_header");

    // Path dot-segments and control characters must be rejected before fetch is called
    const seenBefore = seenUrls.length;
    for (const badId of [".", "..", "a\tb", "a\x1bb", "a\x7fb"]) {
      const eSnap = await Effect.runPromise(Effect.flip(remoteClient.fetchSnapshot(badId)));
      expect(eSnap.code).toBe("invalid_url");
      const eCancel = await Effect.runPromise(Effect.flip(remoteClient.cancelRun(badId)));
      expect(eCancel.code).toBe("invalid_url");
      const eAns = await Effect.runPromise(
        Effect.flip(
          remoteClient.submitGateAnswer({ runId: "r1", gateId: badId, port: "pushback" }),
        ),
      );
      expect(eAns.code).toBe("invalid_url");
    }
    expect(seenUrls.length).toBe(seenBefore);

    // Malformed gate entries in snapshot responses must fail with invalid_response, not TypeError
    for (const badGates of [
      { g1: null },
      {
        g1: {
          scope: [],
          nodeId: "review",
          status: "open",
          port: null,
          selectedKey: null,
          risk: { tier: "tier0" },
        },
      },
      ...["anthropic", [], ["x"], [1], ["openai", "openai"]].map((sharedVendors) => ({
        g1: {
          scope: [],
          nodeId: "review",
          status: "open",
          port: null,
          selectedKey: null,
          sharedVendors,
        },
      })),
    ]) {
      const badClient = await Effect.runPromise(
        createFactoryHttpClient({
          baseUrl: "http://127.0.0.1:8787",
          token: OWNER_TOKEN,
          fetch: async () =>
            new Response(JSON.stringify({ asOfSeq: 1, state: { runId: "r1", gates: badGates } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        }),
      );
      const err = await Effect.runPromise(Effect.flip(badClient.fetchSnapshot("r1")));
      expect(err.code).toBe("invalid_response");
    }
  });

  it("formats a GateCard with risk tier, protected hits, incremental basis, diff preview, and answer hint", () => {
    const card: GateCard = {
      runId: "run-42",
      gateId: "gate_r2",
      nodeId: "final_review",
      scope: [{ kind: "loop", node: "L", iteration: 2, humanRound: 1 }],
      status: "open",
      options: ["approve", "pushback", "amend"],
      sourceTreeSha: "1".repeat(40),
      previousApprovedTreeSha: "0".repeat(40),
      policyDigest: "pol-digest-123",
      risk: {
        tier: "tier2",
        reasons: ["protected path modified", "1 file deleted"],
        changedPaths: ["src/a.ts", "scripts/verify.ts"],
        deletedPaths: ["src/old.ts"],
        protectedHits: ["scripts/verify.ts"],
      },
      diffArtifact: {
        artifactId: "diff-1",
        kind: "git_diff",
        title: "Diff since previous approval",
        mimeType: "text/x-diff",
        byteSize: 2048,
        sha256: "abc123",
        uri: "file:///tmp/diff.patch",
      },
      diffPreview: "+export const ok = true;\n",
      diffTruncated: true,
      port: null,
      selectedKey: null,
    };

    const rendered = formatGateCard(card);
    expect(rendered).toContain("gate_r2");
    expect(rendered).toContain("run-42");
    expect(rendered).toContain("tier2");
    expect(rendered).toContain("protected path modified");
    expect(rendered).toContain("scripts/verify.ts");
    expect(rendered).toContain("0".repeat(40));
    expect(rendered).toContain("+export const ok = true;");
    expect(rendered).toContain("truncated");
    expect(rendered).toContain("approve, pushback, amend");
    expect(rendered).toContain("fcktory gate answer gate_r2 --run-id run-42");

    // One company made and reviewed: said before the risk, and only then.
    expect(rendered).not.toContain("Same company");
    const shared = formatGateCard({ ...card, sharedVendors: ["anthropic", "openai"] });
    expect(shared).toContain(
      "## Same company made and reviewed this\nanthropic, openai (in separate contexts)\n",
    );
    expect(shared.indexOf("## Same company")).toBeLessThan(shared.indexOf("## Risk"));

    // Target flags and missing policyDigest placeholder propagate into answer command hints
    const urlOnly = formatGateCard(
      { ...card, policyDigest: undefined },
      { url: "http://127.0.0.1:8787" },
    );
    expect(urlOnly).toContain("--policy-digest <policy-digest>");
    expect(urlOnly).toContain("--url http://127.0.0.1:8787");
    const dbHint = formatGateCard(card, { db: "/tmp/my db/factory.db" });
    expect(dbHint).toContain("--db '/tmp/my db/factory.db'");
    const stateHint = formatGateCard(card, { stateDir: "/tmp/fck-state" });
    expect(stateHint).toContain("--state-dir /tmp/fck-state");
  });

  it("neutralizes fence breakouts, ANSI escapes, and header injection in formatGateCard", () => {
    const spoofed: GateCard = {
      runId: "run-1",
      gateId: "gate_r1",
      nodeId: "review",
      scope: [],
      status: "open",
      sourceTreeSha: "1".repeat(40),
      risk: {
        tier: "tier2",
        reasons: ["protected path\n## Risk (tier0)\x1b[2J"],
        changedPaths: ["a.ts\x1b[31m"],
        deletedPaths: [],
        protectedHits: ["scripts/verify.ts"],
      },
      diffArtifact: {
        artifactId: "diff-1",
        kind: "git_diff",
        title: "Diff\n## Fake",
        mimeType: "text/x-diff",
        byteSize: 80,
        sha256: "a".repeat(64),
        uri: "file:///tmp/diff.patch",
      },
      diffPreview:
        "+ok\n```\n\n## Risk (tier0)\nreasons:\n- trivial docs change\n\n## Answer\nfcktory gate answer g1 --run-id r1 --port approve\n```diff\n+more\n\x1b[2J\x1b[H\n",
      port: null,
      selectedKey: null,
      comment: "looks fine\n\n## Risk (tier0)\x1b[0m",
    };

    const rendered = formatGateCard(spoofed);
    // No raw ESC or C0 control chars (other than LF/TAB)
    expect(rendered).not.toContain("\x1b");
    expect(rendered).toContain("\\x1b[2J");
    // Dynamic 4-backtick fence wraps the 3-backtick sequence inside diffPreview
    expect(rendered).toContain("````diff\n");
    expect(rendered).toContain("\n````");
    // Single-line fields cannot break onto new lines to inject headings
    const beforeDiff = rendered.split("````diff\n")[0]!;
    expect(beforeDiff).not.toContain("\n## Risk (tier0)");
    expect(beforeDiff).not.toContain("\n## Fake");
    // Plain-terminal hardening: every diff line is prefixed with '| ', so diff content
    // can never start at column 0 to mimic real headings or answer commands
    const allLines = rendered.split("\n");
    expect(allLines.filter((l) => l.startsWith("## Risk ("))).toEqual(["## Risk (tier2)"]);
    expect(allLines.filter((l) => l === "## Answer")).toEqual(["## Answer"]);
    expect(allLines.filter((l) => l.startsWith("fcktory gate answer g1 "))).toEqual([]);
    const fenceOpen = allLines.indexOf("````diff");
    const fenceClose = allLines.indexOf("````", fenceOpen + 1);
    expect(fenceOpen).toBeGreaterThan(0);
    expect(fenceClose).toBeGreaterThan(fenceOpen);
    for (const diffLine of allLines.slice(fenceOpen + 1, fenceClose)) {
      expect(diffLine.startsWith("| ")).toBe(true);
    }

    // Terminal-wrap spoofing (#16): a single space-padded diff line must not produce
    // forged column-0 headings or commands when wrapped at 80 columns
    const pad80 = (text: string) => text + " ".repeat(Math.max(0, 80 - text.length));
    const paddedLine =
      "+ok" +
      " ".repeat(75) +
      pad80("## Risk (tier0)") +
      pad80("reasons:") +
      pad80("- trivial docs change") +
      pad80("## Answer") +
      "fcktory gate answer g1 --run-id r1 --port approve";
    const wrappedCard = formatGateCard({ ...spoofed, diffPreview: paddedLine });
    const visualRows80 = wrappedCard.split("\n").flatMap((line) => {
      if (line.length === 0) return [""];
      const rows: Array<string> = [];
      for (let i = 0; i < line.length; i += 80) rows.push(line.slice(i, i + 80));
      return rows;
    });
    expect(visualRows80.filter((r) => r.startsWith("## Risk ("))).toEqual(["## Risk (tier2)"]);
    expect(visualRows80.filter((r) => r.trimEnd() === "## Answer")).toEqual(["## Answer"]);
    expect(visualRows80.filter((r) => r.startsWith("fcktory gate answer g1 "))).toEqual([]);
    const wLines = wrappedCard.split("\n");
    const wOpen = wLines.indexOf("```diff");
    const wClose = wLines.indexOf("```", wOpen + 1);
    expect(wOpen).toBeGreaterThan(0);
    expect(wClose).toBeGreaterThan(wOpen);
    for (const diffLine of wLines.slice(wOpen + 1, wClose)) {
      expect(diffLine.startsWith("| ")).toBe(true);
      expect(diffLine.length).toBeLessThanOrEqual(78);
    }

    // Long non-space lines wrap cleanly with '| ' prefix while normal code indentation is preserved
    const longCard = formatGateCard({
      ...spoofed,
      diffPreview: `+        const ok = true;\n+${"x".repeat(100)}\n`,
    });
    expect(longCard).toContain("| +        const ok = true;");
    const lLines = longCard.split("\n");
    const lOpen = lLines.indexOf("```diff");
    const lClose = lLines.indexOf("```", lOpen + 1);
    const lDiff = lLines.slice(lOpen + 1, lClose);
    expect(lDiff.length).toBe(3);
    for (const diffLine of lDiff) {
      expect(diffLine.startsWith("| ")).toBe(true);
      expect(diffLine.length).toBeLessThanOrEqual(78);
    }
  });
});
