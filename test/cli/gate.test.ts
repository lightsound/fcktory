import { NodeHttpServer } from "@effect/platform-node";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { Context, Effect, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { drive } from "../../src/engine/drive.ts";
import {
  AiExecutor,
  type AiInput,
  BrokerHost,
  GateDesk,
  MapSource,
  Secrets,
  Shipper,
  ToolRunner,
} from "../../src/engine/services.ts";
import { startRun } from "../../src/engine/start.ts";
import { compileGraph, loop, seq, step } from "../../src/ir/dsl.ts";
import { append, bellsLayer } from "../../src/store/events.ts";
import { seal } from "../../src/store/executions.ts";
import { layer as storeLayer, WriteSql } from "../../src/store/sql.ts";
import { FACTORY_ROUTER_CONFIG, factoryApiLayer } from "../../src/stream/server.ts";
import {
  aiStep,
  councilWorld,
  eventsOf,
  gate as councilGate,
  place,
  says,
  two,
} from "../support/council-world.ts";
import { created } from "../support/created.ts";
import { ENV } from "../support/hand-log.ts";
import { type Store, withTempDb } from "../support/harness.ts";
import { invokeCli } from "../support/invoke-cli.ts";
import { customAi, customTool, NON_ANTHROPIC_CAST, STRICT_OBJ } from "../support/sim-plans.ts";

const OWNER_TOKEN = "owner-cli-token-1234567890abcdef";
const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const userMsg = (err: unknown): string =>
  String((err as { userMessage?: string } | undefined)?.userMessage ?? "");

const startServerOnDb = (dbPath: string, token: string) =>
  Effect.gen(function* () {
    const store = Layer.merge(storeLayer(dbPath, "linux"), bellsLayer);
    const server = createServer();
    const built = yield* Layer.build(
      HttpRouter.serve(factoryApiLayer(token), {
        routerConfig: FACTORY_ROUTER_CONFIG,
        disableLogger: true,
        disableListenLog: true,
      }).pipe(
        Layer.provide(store),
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

let workDir = "";
let savedToken: string | undefined;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "fck-gate-cli-"));
  savedToken = process.env.FCK_OWNER_TOKEN;
  delete process.env.FCK_OWNER_TOKEN;
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
  if (savedToken === undefined) delete process.env.FCK_OWNER_TOKEN;
  else process.env.FCK_OWNER_TOKEN = savedToken;
});

describe("fcktory gate CLI", () => {
  it.effect("renders help for gate and its subcommands", () =>
    Effect.gen(function* () {
      const root = yield* invokeCli(["--help"]);
      expect(root.ok).toBe(true);
      expect(root.stdout).toContain("gate");

      const gateHelp = yield* invokeCli(["gate", "--help"]);
      expect(gateHelp.ok).toBe(true);
      expect(gateHelp.stdout).toContain("list");
      expect(gateHelp.stdout).toContain("show");
      expect(gateHelp.stdout).toContain("answer");

      for (const sub of ["list", "show", "answer"] as const) {
        const subHelp = yield* invokeCli(["gate", sub, "--help"]);
        expect(subHelp.ok).toBe(true);
        expect(subHelp.stdout).toContain("--json");
      }
    }),
  );

  it.effect("refuses missing DB without creating directories or files", () =>
    Effect.gen(function* () {
      const stateDir = join(workDir, "never-created");
      const listRes = yield* invokeCli(["gate", "list", "--state-dir", stateDir]);
      expect(listRes.ok).toBe(false);
      expect((listRes.error as { _tag?: string } | undefined)?._tag).toBe("UserError");
      expect(existsSync(stateDir)).toBe(false);

      const showRes = yield* invokeCli([
        "gate",
        "show",
        "g1",
        "--run-id",
        "r1",
        "--state-dir",
        stateDir,
      ]);
      expect(showRes.ok).toBe(false);
      expect(existsSync(stateDir)).toBe(false);

      const ansRes = yield* invokeCli([
        "gate",
        "answer",
        "g1",
        "--run-id",
        "r1",
        "--port",
        "approve",
        "--state-dir",
        stateDir,
      ]);
      expect(ansRes.ok).toBe(false);
      expect(existsSync(stateDir)).toBe(false);
    }),
  );

  it("lists open and all gates, and shows card details with safe diffArtifact preview", async () => {
    await withTempDb(async (dbPath) => {
      const diffContent = "diff --git a/a.ts b/a.ts\n+const x = 1;\n+const y = 2;\n";
      const diffPath = join(workDir, "change.diff");
      writeFileSync(diffPath, diffContent);
      const diffSha = sha256Hex(diffContent);
      const diffSize = Buffer.byteLength(diffContent, "utf8");

      const symlinkPath = join(workDir, "link.diff");
      symlinkSync(diffPath, symlinkPath);

      const realSubDir = join(workDir, "real-sub");
      mkdirSync(realSubDir);
      const realSubFile = join(realSubDir, "inside.diff");
      writeFileSync(realSubFile, diffContent);
      const parentSymDir = join(workDir, "sym-sub");
      symlinkSync(realSubDir, parentSymDir);
      const viaParentSym = join(parentSymDir, "inside.diff");

      const tamperedSubFile = join(realSubDir, "tampered-inside.diff");
      writeFileSync(tamperedSubFile, "diff --git a/a.ts b/a.ts\n+const x = 9;\n+const y = 2;\n");
      const viaParentSymTampered = join(parentSymDir, "tampered-inside.diff");

      const tamperedPath = join(workDir, "tampered.diff");
      writeFileSync(tamperedPath, "diff --git a/a.ts b/a.ts\n+const x = 9;\n+const y = 2;\n");

      const resizedPath = join(workDir, "resized.diff");
      writeFileSync(resizedPath, "short");

      const missingPath = join(workDir, "missing.diff");

      await Effect.runPromise(
        Effect.gen(function* () {
          yield* append("run-1", [
            created({ policyDigest: "pol-run-1" }),
            { type: "run.started", scope: [], data: {} },
            {
              type: "gate.opened",
              scope: [],
              nodeId: "review",
              data: {
                gateId: "gate_r1",
                options: ["approve", "pushback"],
                sourceTreeSha: "1".repeat(40),
                previousApprovedTreeSha: "0".repeat(40),
                sharedVendors: ["anthropic", "openai"],
                risk: {
                  tier: "tier2",
                  reasons: ["protected path touched"],
                  changedPaths: ["scripts/verify.ts"],
                  deletedPaths: ["old.ts"],
                  protectedHits: ["scripts/verify.ts"],
                },
                diffArtifact: {
                  artifactId: "diff-1",
                  kind: "git_diff",
                  title: "Review diff",
                  mimeType: "text/x-diff",
                  byteSize: diffSize,
                  sha256: diffSha,
                  uri: pathToFileURL(diffPath).href,
                },
                artifacts: [
                  {
                    artifactId: "report-1",
                    kind: "check_report",
                    title: "Checks",
                    mimeType: "text/plain",
                    byteSize: 12,
                    sha256: "cafebabe",
                    uri: "file:///tmp/checks.log",
                  },
                ],
              },
            },
          ]);
          yield* append("run-2", [
            created({ policyDigest: "pol-run-2" }),
            { type: "run.started", scope: [], data: {} },
            {
              type: "gate.opened",
              scope: [],
              nodeId: "symlink_gate",
              data: {
                gateId: "gate_sym",
                sourceTreeSha: "2".repeat(40),
                diffArtifact: {
                  artifactId: "diff-sym",
                  kind: "git_diff",
                  title: "Symlink diff",
                  mimeType: "text/x-diff",
                  byteSize: diffSize,
                  sha256: diffSha,
                  uri: pathToFileURL(symlinkPath).href,
                },
              },
            },
            {
              type: "gate.resolved",
              scope: [],
              nodeId: "symlink_gate",
              data: { gateId: "gate_sym", port: "pushback", comment: "needs work" },
            },
            {
              type: "gate.opened",
              scope: [],
              nodeId: "parent_sym_gate",
              data: {
                gateId: "gate_psym",
                sourceTreeSha: "2".repeat(40),
                diffArtifact: {
                  artifactId: "diff-psym",
                  kind: "git_diff",
                  title: "Parent symlink diff",
                  mimeType: "text/x-diff",
                  byteSize: diffSize,
                  sha256: diffSha,
                  uri: pathToFileURL(viaParentSym).href,
                },
              },
            },
            {
              type: "gate.resolved",
              scope: [],
              nodeId: "parent_sym_gate",
              data: { gateId: "gate_psym", port: "pushback" },
            },
            {
              type: "gate.opened",
              scope: [],
              nodeId: "parent_sym_tampered_gate",
              data: {
                gateId: "gate_psym_tamp",
                sourceTreeSha: "2".repeat(40),
                diffArtifact: {
                  artifactId: "diff-psym-tamp",
                  kind: "git_diff",
                  title: "Parent symlink tampered diff",
                  mimeType: "text/x-diff",
                  byteSize: diffSize,
                  sha256: diffSha,
                  uri: pathToFileURL(viaParentSymTampered).href,
                },
              },
            },
            {
              type: "gate.resolved",
              scope: [],
              nodeId: "parent_sym_tampered_gate",
              data: { gateId: "gate_psym_tamp", port: "pushback" },
            },
            {
              type: "gate.opened",
              scope: [],
              nodeId: "tampered_gate",
              data: {
                gateId: "gate_tamp",
                sourceTreeSha: "2".repeat(40),
                diffArtifact: {
                  artifactId: "diff-tamp",
                  kind: "git_diff",
                  title: "Tampered diff",
                  mimeType: "text/x-diff",
                  byteSize: diffSize,
                  sha256: diffSha,
                  uri: pathToFileURL(tamperedPath).href,
                },
              },
            },
            {
              type: "gate.resolved",
              scope: [],
              nodeId: "tampered_gate",
              data: { gateId: "gate_tamp", port: "pushback" },
            },
            {
              type: "gate.opened",
              scope: [],
              nodeId: "resized_gate",
              data: {
                gateId: "gate_size",
                sourceTreeSha: "2".repeat(40),
                diffArtifact: {
                  artifactId: "diff-size",
                  kind: "git_diff",
                  title: "Resized diff",
                  mimeType: "text/x-diff",
                  byteSize: diffSize,
                  sha256: diffSha,
                  uri: pathToFileURL(resizedPath).href,
                },
              },
            },
            {
              type: "gate.resolved",
              scope: [],
              nodeId: "resized_gate",
              data: { gateId: "gate_size", port: "pushback" },
            },
            {
              type: "gate.opened",
              scope: [],
              nodeId: "missing_gate",
              data: {
                gateId: "gate_miss",
                sourceTreeSha: "3".repeat(40),
                diffArtifact: {
                  artifactId: "diff-miss",
                  kind: "git_diff",
                  title: "Missing diff",
                  mimeType: "text/x-diff",
                  byteSize: 10,
                  sha256: "e".repeat(64),
                  uri: pathToFileURL(missingPath).href,
                },
              },
            },
          ]);
        }).pipe(Effect.provide(Layer.merge(storeLayer(dbPath, "linux"), bellsLayer))),
      );

      const listOpen = await Effect.runPromise(
        invokeCli(["gate", "list", "--db", dbPath, "--json"]),
      );
      expect(listOpen.ok).toBe(true);
      expect(listOpen.spans).toContain("fcktory.cli.gate.list");
      const openData = JSON.parse(listOpen.stdout) as { gates: ReadonlyArray<{ gateId: string }> };
      expect(openData.gates.map((g) => g.gateId)).toEqual(["gate_r1", "gate_miss"]);

      expect(openData.gates).toMatchObject([
        { sharedVendors: ["anthropic", "openai"] },
        { sharedVendors: [] },
      ]);
      const listText = await Effect.runPromise(invokeCli(["gate", "list", "--db", dbPath]));
      const [first, second] = listText.stdout.trim().split("\n");
      expect(first).toContain(" sharedVendors=anthropic,openai risk=tier2 ");
      expect(second).not.toContain("sharedVendors");

      const listAll = await Effect.runPromise(
        invokeCli(["gate", "list", "--db", dbPath, "--run-id", "run-2", "--all", "--json"]),
      );
      expect(listAll.ok).toBe(true);
      const allData = JSON.parse(listAll.stdout) as {
        gates: ReadonlyArray<{ gateId: string; status: string; port: string | null }>;
      };
      expect(allData.gates).toHaveLength(6);
      expect(allData.gates.find((g) => g.gateId === "gate_sym")).toMatchObject({
        status: "resolved",
        port: "pushback",
      });

      const showTrunc = await Effect.runPromise(
        invokeCli([
          "gate",
          "show",
          "gate_r1",
          "--run-id",
          "run-1",
          "--db",
          dbPath,
          "--max-diff-bytes",
          "20",
          "--json",
        ]),
      );
      expect(showTrunc.ok).toBe(true);
      expect(showTrunc.spans).toContain("fcktory.cli.gate.show");
      const card = JSON.parse(showTrunc.stdout) as {
        gateId: string;
        options?: ReadonlyArray<string>;
        policyDigest?: string;
        diffPreview?: string;
        diffTruncated?: boolean;
        risk?: { tier: string; protectedHits: ReadonlyArray<string> };
        sharedVendors?: ReadonlyArray<string>;
      };
      expect(card.gateId).toBe("gate_r1");
      expect(card.options).toEqual(["approve", "pushback"]);
      expect(card.policyDigest).toBe("pol-run-1");
      expect(card.diffPreview).toBe("diff --git a/a.ts b/");
      expect(card.diffTruncated).toBe(true);
      expect(card.sharedVendors).toEqual(["anthropic", "openai"]);
      expect(card.risk?.tier).toBe("tier2");
      expect(card.risk?.protectedHits).toEqual(["scripts/verify.ts"]);

      const showText = await Effect.runPromise(
        invokeCli(["gate", "show", "gate_r1", "--run-id", "run-1", "--db", dbPath]),
      );
      expect(showText.ok).toBe(true);
      expect(showText.stdout).toContain("tier2");
      expect(showText.stdout).toContain("scripts/verify.ts");
      expect(showText.stdout).toContain("+const x = 1;");
      expect(showText.stdout).toContain(`--db ${dbPath}`);

      const showSym = await Effect.runPromise(
        invokeCli(["gate", "show", "gate_sym", "--run-id", "run-2", "--db", dbPath, "--json"]),
      );
      expect(showSym.ok).toBe(true);
      const symCard = JSON.parse(showSym.stdout) as {
        diffPreview?: string;
        diffNote?: string;
        comment?: string;
      };
      expect(symCard.diffPreview).toBeUndefined();
      expect(symCard.diffNote).toMatch(/symlink/i);
      expect(symCard.comment).toBe("needs work");

      // Authentic diff reached through a symlinked ancestor directory (e.g. /home -> /var/home)
      // succeeds once byteSize and full sha256 match ArtifactRef
      const showParentSym = await Effect.runPromise(
        invokeCli(["gate", "show", "gate_psym", "--run-id", "run-2", "--db", dbPath, "--json"]),
      );
      expect(showParentSym.ok).toBe(true);
      const psymCard = JSON.parse(showParentSym.stdout) as {
        diffPreview?: string;
        diffNote?: string;
      };
      expect(psymCard.diffPreview).toBe(diffContent);
      expect(psymCard.diffNote).toBeUndefined();

      // Tampered diff behind a symlinked ancestor directory is still blocked by sha256 verification
      const showParentSymTamp = await Effect.runPromise(
        invokeCli([
          "gate",
          "show",
          "gate_psym_tamp",
          "--run-id",
          "run-2",
          "--db",
          dbPath,
          "--json",
        ]),
      );
      expect(showParentSymTamp.ok).toBe(true);
      const psymTampCard = JSON.parse(showParentSymTamp.stdout) as {
        diffPreview?: string;
        diffNote?: string;
      };
      expect(psymTampCard.diffPreview).toBeUndefined();
      expect(psymTampCard.diffNote).toMatch(/sha256/i);

      const showTampered = await Effect.runPromise(
        invokeCli(["gate", "show", "gate_tamp", "--run-id", "run-2", "--db", dbPath, "--json"]),
      );
      expect(showTampered.ok).toBe(true);
      const tampCard = JSON.parse(showTampered.stdout) as {
        diffPreview?: string;
        diffNote?: string;
      };
      expect(tampCard.diffPreview).toBeUndefined();
      expect(tampCard.diffNote).toMatch(/sha256/i);

      const showResized = await Effect.runPromise(
        invokeCli(["gate", "show", "gate_size", "--run-id", "run-2", "--db", dbPath, "--json"]),
      );
      expect(showResized.ok).toBe(true);
      const sizeCard = JSON.parse(showResized.stdout) as {
        diffPreview?: string;
        diffNote?: string;
      };
      expect(sizeCard.diffPreview).toBeUndefined();
      expect(sizeCard.diffNote).toMatch(/size/i);

      const showMiss = await Effect.runPromise(
        invokeCli(["gate", "show", "gate_miss", "--run-id", "run-2", "--db", dbPath, "--json"]),
      );
      expect(showMiss.ok).toBe(true);
      const missCard = JSON.parse(showMiss.stdout) as { diffPreview?: string; diffNote?: string };
      expect(missCard.diffPreview).toBeUndefined();
      expect(missCard.diffNote).toMatch(/not found/i);

      // Inherited Object.prototype keys must be treated as unknown gates, never fake success or TypeError
      for (const protoKey of ["toString", "constructor"] as const) {
        const protoJson = await Effect.runPromise(
          invokeCli(["gate", "show", protoKey, "--run-id", "run-1", "--db", dbPath, "--json"]),
        );
        expect(protoJson.ok).toBe(false);
        expect(userMsg(protoJson.error)).toMatch(/not found/i);

        const protoText = await Effect.runPromise(
          invokeCli(["gate", "show", protoKey, "--run-id", "run-1", "--db", dbPath]),
        );
        expect(protoText.ok).toBe(false);
        expect(userMsg(protoText.error)).toMatch(/not found/i);

        const protoAns = await Effect.runPromise(
          invokeCli([
            "gate",
            "answer",
            protoKey,
            "--run-id",
            "run-1",
            "--port",
            "pushback",
            "--db",
            dbPath,
          ]),
        );
        expect(protoAns.ok).toBe(false);
        expect(userMsg(protoAns.error)).toMatch(/not found/i);
      }

      // Dot-segment gateIds rejected up front
      const dotGate = await Effect.runPromise(
        invokeCli(["gate", "show", "..", "--run-id", "run-1", "--db", dbPath]),
      );
      expect(dotGate.ok).toBe(false);
      expect(userMsg(dotGate.error)).toMatch(/gateId/i);
    });
  });

  it("shows what the reviews found in their words, out of the run's log", async () => {
    const found = says([place(3)]).findings[0]!;
    const review = { ...says([]), findings: [{ ...found, evidence: "\u202E\u009B2J" }] };
    const { log } = await councilWorld(seq(aiStep("m"), two("c"), councilGate), [
      ["m"],
      ["c_a", "approved", review],
      { fail: "c_b" },
    ]);
    await withTempDb(async (dbPath) => {
      const { gateId } = eventsOf(log, "gate.opened")[0]!.data;
      const drafts = log
        .slice(0, log.findIndex((e) => e.type === "gate.opened") + 1)
        .map(({ type, scope, nodeId, execId, data }) => ({
          type,
          scope,
          data,
          ...(nodeId === undefined ? {} : { nodeId }),
          ...(execId === undefined ? {} : { execId }),
        }));
      const cli = (...args: ReadonlyArray<string>) =>
        Effect.runPromise(invokeCli(["gate", ...args]));
      await Effect.runPromise(
        append("r", drafts as never).pipe(
          Effect.provide(Layer.merge(storeLayer(dbPath, "linux"), bellsLayer)),
        ),
      );
      const text = (await cli("show", gateId, "--run-id", "r", "--db", dbPath)).stdout;
      expect(text).toContain('Anthropic の審査 c_a（答えは approved）: "it breaks"');
      expect(text).toContain("- OpenAI の審査 c_b: 時間切れ");
      // A person is sent to the JSON for all of it, so nothing hides there either.
      const raw = (await cli("show", gateId, "--run-id", "r", "--db", dbPath, "--json")).stdout;
      expect(raw.replaceAll("\n", "")).not.toMatch(/[\p{Cc}\p{Cf}]/u);
      const json = JSON.parse(raw);
      expect(json.told.groups[0].members[0].finding).toEqual(review.findings[0]);
      expect(json.told.groups[0].members[0].finding.claim).toBe("it breaks");
      const list = (await cli("list", "--db", dbPath)).stdout;
      expect(list).toContain(
        "findings=[1 社だけの指摘 1 件 / 結果が無い審査 1 件（合格に数えていません）]",
      );
      const { gates } = JSON.parse((await cli("list", "--json", "--db", dbPath)).stdout);
      expect(gates[0].findings).toEqual(json.findings);

      // Over HTTP there is no log to read: it says so, and with the database it reads there.
      process.env.FCK_OWNER_TOKEN = OWNER_TOKEN;
      const [far, both] = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const url = yield* startServerOnDb(dbPath, OWNER_TOKEN);
            const show = ["gate", "show", gateId, "--run-id", "r", "--url", url];
            return [yield* invokeCli(show), yield* invokeCli([...show, "--db", dbPath])];
          }),
        ),
      );
      expect(far!.stdout).toContain("ここでは指摘の中身を読めません");
      expect(far!.stdout).toContain("- 審査 c_b");
      expect(both!.stdout).toContain('"it breaks"');

      // Another record of the same name: none of its words, nor of its policy, beside that Gate.
      const changed = JSON.parse(JSON.stringify(drafts).replaceAll("it breaks", "all is well"));
      const usage = drafts.find(({ type }) => type === "usage.reported");
      for (const [name, theirs] of [
        ["words", changed],
        ["short", changed.slice(0, -1)],
        ["long", [...changed.slice(0, -1), usage, changed.at(-1)]],
      ] as const) {
        const other = `${dbPath}.${name}`;
        await Effect.runPromise(
          append("r", theirs as never).pipe(
            Effect.provide(Layer.merge(storeLayer(other, "linux"), bellsLayer)),
          ),
        );
        const mixed = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const url = yield* startServerOnDb(dbPath, OWNER_TOKEN);
              const show = ["gate", "show", gateId, "--run-id", "r", "--url", url, "--db", other];
              return yield* invokeCli(show);
            }),
          ),
        );
        expect(mixed.stdout).not.toContain("all is well");
        expect(mixed.stdout).not.toContain("it breaks");
        expect(mixed.stdout).toContain("ここでは指摘の中身を読めません");
        expect(mixed.stdout).toContain("同じ記録だと確かめられなかった");
        expect(mixed.stdout).not.toMatch(/^policyDigest/im);
      }

      // The very database, but a server that does not say what its log is.
      const { fetch } = globalThis;
      globalThis.fetch = ((url: string, init: RequestInit) =>
        url.includes("/events")
          ? Promise.resolve(new Response("", { status: 500 }))
          : fetch(url, init)) as typeof fetch;
      try {
        const unsaid = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const url = yield* startServerOnDb(dbPath, OWNER_TOKEN);
              const show = ["gate", "show", gateId, "--run-id", "r", "--url", url];
              return yield* invokeCli([...show, "--db", dbPath]);
            }),
          ),
        );
        expect(unsaid.stdout).toContain("同じ記録だと確かめられなかった");
        expect(unsaid.stdout).not.toContain("it breaks");
      } finally {
        globalThis.fetch = fetch;
      }
    });
  });

  it("says why the rounds before it ended, of a Gate with no findings too", async () => {
    const checked = seq(aiStep("m"), step(customTool("t", "t")));
    const spent = { id: "L", maxAuto: 5, maxHuman: 0, maxTotal: 5, stallFingerprints: 1 };
    const flow = loop({ ...spent, onExhausted: councilGate }, checked, { repeatOn: ["fail"] });
    const once = [["m"], ["t", "fail"]] as const;
    const { log } = await councilWorld(flow, [...once, ...once], { trees: () => "x" });
    await withTempDb(async (dbPath) => {
      const { gateId, findings } = eventsOf(log, "gate.opened")[0]!.data;
      expect(findings).toBeUndefined();
      const drafts = log.map(({ type, scope, nodeId, execId, data }) => ({
        type,
        scope,
        data,
        ...(nodeId === undefined ? {} : { nodeId }),
        ...(execId === undefined ? {} : { execId }),
      }));
      await Effect.runPromise(
        append("r", drafts as never).pipe(
          Effect.provide(Layer.merge(storeLayer(dbPath, "linux"), bellsLayer)),
        ),
      );
      const show = (...args: ReadonlyArray<string>) =>
        Effect.runPromise(
          invokeCli(["gate", "show", gateId, "--run-id", "r", "--db", dbPath, ...args]),
        );
      expect((await show()).stdout).toMatch(/止まった理由\n- 繰り返し L は 2 周目で止まりました/);
      expect(JSON.parse((await show("--json")).stdout).stops).toEqual([
        { loopId: "L", scope: [], rounds: 2, stall: { why: "tree", rounds: 1, ids: [] } },
      ]);
    });
  });

  it("says which reviews are missing before the risk, and which runs a quota holds", async () => {
    await withTempDb(async (dbPath) => {
      const part = {
        nodeId: "review_b",
        scope: [],
        why: "quota_exhausted",
        vendor: "openai",
        model: "gpt",
      } as const;
      const risk = {
        tier: "tier0",
        reasons: [],
        changedPaths: [],
        deletedPaths: [],
        protectedHits: [],
      } as const;
      const started = [created(), { type: "run.started", scope: [], data: {} }] as const;
      const held = (mode: "waiting" | "suspended") =>
        ({ type: "run.held", scope: [], data: { mode, parts: [part] } }) as const;
      const opened = (gateId: string, more: object) =>
        ({ type: "gate.opened", scope: [], nodeId: "g", data: { gateId, risk, ...more } }) as const;
      const missing = { parts: [part], more: 1 };
      const evil = "x\nrun=run-9 gate=ok\u001B[2J\u202E";
      const cli = (...args: ReadonlyArray<string>) =>
        Effect.runPromise(invokeCli(["gate", ...args, "--db", dbPath]));
      const write = (runId: string, events: ReadonlyArray<object>) =>
        Effect.runPromise(
          append(runId, [...started, ...events] as never).pipe(
            Effect.provide(Layer.merge(storeLayer(dbPath, "linux"), bellsLayer)),
          ),
        );

      await write("run-0", [opened("g0", {})]);
      const before = await cli("list");
      expect(before.stdout).toBe("run=run-0 gate=g0 node=g status=open risk=tier0");
      const plain = await cli("list", "--json");
      expect(Object.keys(JSON.parse(plain.stdout))).toEqual(["gates"]);
      expect(JSON.parse(plain.stdout).gates[0]).not.toHaveProperty("missing");
      expect((await cli("show", "g0", "--run-id", "run-0")).stdout).not.toContain("欠けた");

      await write("run-1", [opened("g1", { missing })]);
      await write("run-2", [held("suspended")]);
      await write("run-3", [
        { ...held("waiting"), data: { mode: "waiting", parts: [{ ...part, nodeId: evil }] } },
      ]);
      const list = await cli("list");
      expect(list.stdout.split("\n")).toEqual([
        "run=run-0 gate=g0 node=g status=open risk=tier0",
        "run=run-1 gate=g1 node=g status=open missing=2 risk=tier0",
        "中断: run=run-2 review_b は openai/gpt の利用枠切れ（回復時刻は不明）",
        "      続けるには: fcktory run --resume=run-2",
        "      （--run-id 以外の、始めたときと同じ指定も付けてください。止まった審査は合格に数えていません）",
        "      （戻る時刻は各社の画面で確かめてください。まだなら、もう一度中断するだけです）",
        expect.stringMatching(
          /^待機: run=run-3 "x\\nrun=run-9 gate=ok\\u001b\\u005b2J\\u202e" は /,
        ),
      ]);
      expect((await cli("list", "--state-dir", "/a b")).stdout).toContain(
        "fcktory run --resume=run-2 --state-dir '/a b'\n",
      );
      const json = JSON.parse((await cli("list", "--json")).stdout);
      expect(json.gates[1].missing).toEqual(missing);
      expect(json.held).toEqual([
        { runId: "run-2", mode: "suspended", parts: [part] },
        { runId: "run-3", mode: "waiting", parts: [{ ...part, nodeId: evil }] },
      ]);
      // Neither an empty list nor a filter hides that the run is held.
      expect((await cli("list", "--run-id", "run-2")).stdout).toMatch(/^No open gates\.\n中断: /);

      // A name makes no line of the list's (M4-3a-5 audit B1).
      await write("run-4", [{ ...opened(evil, {}), nodeId: evil }]);
      const quoted = '"x\\nrun=run-9 gate=ok\\u001b\\u005b2J\\u202e"';
      expect((await cli("list", "--run-id", "run-4")).stdout).toBe(
        `run=run-4 gate=${quoted} node=${quoted} status=open risk=tier0`,
      );

      const show = (await cli("show", "g1", "--run-id", "run-1")).stdout;
      expect(show).toContain("## 欠けた審査\n次の 2 件は");
      expect(show.indexOf("## 欠けた審査")).toBeLessThan(show.indexOf("## Risk"));
      expect(
        JSON.parse((await cli("show", "g1", "--run-id", "run-1", "--json")).stdout),
      ).toMatchObject({ missing });

      // What is not in its shape is refused, not left out.
      await Effect.runPromise(
        WriteSql.use(
          (sql) =>
            sql`UPDATE runs SET reduced_state_json = ${JSON.stringify({
              runId: "run-2",
              gates: {},
              held: { mode: "suspended", parts: "x" },
            })} WHERE run_id = 'run-2'`,
        ).pipe(Effect.provide(storeLayer(dbPath, "linux"))),
      );
      const bad = await cli("list");
      expect(bad.ok).toBe(false);
      expect(userMsg(bad.error)).toMatch(/failed to parse/);
    });
  });

  it("answers gates over online HTTP (--url) and enforces auth, policyDigest, StaleCard, state-dir, and cross-path idempotency", async () => {
    const stateDir = join(workDir, "state");
    mkdirSync(join(stateDir, "control"), { recursive: true });
    const dbPath = join(stateDir, "control", "factory.db");

    const localSecretPath = join(workDir, "local-secret.txt");
    const secretText = "PRIVATE_KEY_DO_NOT_LEAK_OVER_URL\n";
    writeFileSync(localSecretPath, secretText);

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* append("run-http", [
          created({ policyDigest: "pol-http-1" }),
          { type: "run.started", scope: [], data: {} },
          {
            type: "gate.opened",
            scope: [],
            nodeId: "review",
            data: {
              gateId: "gate_r1",
              options: ["approve", "pushback"],
              sourceTreeSha: "a".repeat(40),
              diffArtifact: {
                artifactId: "diff-secret",
                kind: "git_diff",
                title: "Remote diff",
                mimeType: "text/x-diff",
                byteSize: Buffer.byteLength(secretText, "utf8"),
                sha256: sha256Hex(secretText),
                uri: pathToFileURL(localSecretPath).href,
              },
            },
          },
        ]);
        yield* append("run-cross-1", [
          created({ policyDigest: "pol-cross-1" }),
          { type: "run.started", scope: [], data: {} },
          {
            type: "gate.opened",
            scope: [],
            nodeId: "review",
            data: { gateId: "gate_r1", sourceTreeSha: "c".repeat(40) },
          },
        ]);
        yield* append("run-cross-2", [
          created({ policyDigest: "pol-cross-2" }),
          { type: "run.started", scope: [], data: {} },
          {
            type: "gate.opened",
            scope: [],
            nodeId: "review",
            data: { gateId: "gate_r1", sourceTreeSha: "d".repeat(40) },
          },
        ]);
      }).pipe(Effect.provide(Layer.merge(storeLayer(dbPath, "linux"), bellsLayer))),
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const url = yield* startServerOnDb(dbPath, OWNER_TOKEN);

          // Missing token refused
          const noAuth = yield* invokeCli([
            "gate",
            "show",
            "gate_r1",
            "--run-id",
            "run-http",
            "--url",
            url,
          ]);
          expect(noAuth.ok).toBe(false);
          expect(userMsg(noAuth.error)).toContain("FCK_OWNER_TOKEN");

          // Wrong token returns 401 and never leaks token
          process.env.FCK_OWNER_TOKEN = "wrong-owner-token-1234567890";
          const badAuth = yield* invokeCli([
            "gate",
            "show",
            "gate_r1",
            "--run-id",
            "run-http",
            "--url",
            url,
          ]);
          expect(badAuth.ok).toBe(false);
          expect(userMsg(badAuth.error)).toMatch(/unauthorized.*401|401/i);
          expect(JSON.stringify(badAuth.error)).not.toContain("wrong-owner-token");

          // Valid token: show over HTTP NEVER reads client-side file:// diffArtifact
          process.env.FCK_OWNER_TOKEN = OWNER_TOKEN;
          const showHttp = yield* invokeCli([
            "gate",
            "show",
            "gate_r1",
            "--run-id",
            "run-http",
            "--url",
            url,
            "--json",
          ]);
          expect(showHttp.ok).toBe(true);
          const httpCard = JSON.parse(showHttp.stdout) as {
            runId: string;
            gateId: string;
            sourceTreeSha: string;
            diffPreview?: string;
            diffNote?: string;
          };
          expect(httpCard).toMatchObject({
            runId: "run-http",
            gateId: "gate_r1",
            sourceTreeSha: "a".repeat(40),
          });
          expect(httpCard.diffPreview).toBeUndefined();
          expect(httpCard.diffNote).toMatch(/--url/i);
          expect(showHttp.stdout).not.toContain("PRIVATE_KEY_DO_NOT_LEAK");

          // Text card over --url carries --url and placeholder --policy-digest
          const showHttpText = yield* invokeCli([
            "gate",
            "show",
            "gate_r1",
            "--run-id",
            "run-http",
            "--url",
            url,
          ]);
          expect(showHttpText.ok).toBe(true);
          expect(showHttpText.stdout).toContain(`--url ${url}`);
          expect(showHttpText.stdout).toContain("--policy-digest <policy-digest>");

          // --state-dir works with --url on show (populates options & policyDigest, still skips local file:// diff)
          const showWithStateDir = yield* invokeCli([
            "gate",
            "show",
            "gate_r1",
            "--run-id",
            "run-http",
            "--state-dir",
            stateDir,
            "--url",
            url,
            "--json",
          ]);
          expect(showWithStateDir.ok).toBe(true);
          const sdCard = JSON.parse(showWithStateDir.stdout) as {
            options?: ReadonlyArray<string>;
            policyDigest?: string;
            diffPreview?: string;
          };
          expect(sdCard.options).toEqual(["approve", "pushback"]);
          expect(sdCard.policyDigest).toBe("pol-http-1");
          expect(sdCard.diffPreview).toBeUndefined();

          // Dot-segment gateId rejected before HTTP call
          const dotAns = yield* invokeCli([
            "gate",
            "answer",
            "..",
            "--run-id",
            "run-http",
            "--port",
            "pushback",
            "--url",
            url,
          ]);
          expect(dotAns.ok).toBe(false);
          expect(userMsg(dotAns.error)).toMatch(/gateId/i);

          // Approve over HTTP without --policy-digest, --db, or --state-dir must fail
          const noPolicy = yield* invokeCli([
            "gate",
            "answer",
            "gate_r1",
            "--run-id",
            "run-http",
            "--port",
            "approve",
            "--url",
            url,
          ]);
          expect(noPolicy.ok).toBe(false);
          expect(userMsg(noPolicy.error)).toMatch(/policy-digest/i);

          // Stale sourceTreeSha over HTTP -> 409 Conflict and leaves gate open
          const stale = yield* invokeCli([
            "gate",
            "answer",
            "gate_r1",
            "--run-id",
            "run-http",
            "--port",
            "approve",
            "--source-tree-sha",
            "b".repeat(40),
            "--policy-digest",
            "pol-http-1",
            "--url",
            url,
          ]);
          expect(stale.ok).toBe(false);
          expect(userMsg(stale.error)).toMatch(/conflict.*409|409/i);

          const stillOpen = yield* invokeCli([
            "gate",
            "show",
            "gate_r1",
            "--run-id",
            "run-http",
            "--url",
            url,
            "--json",
          ]);
          expect(stillOpen.ok).toBe(true);
          expect(JSON.parse(stillOpen.stdout).status).toBe("open");

          // Approve over HTTP with --state-dir (auto-fills policyDigest & sourceTreeSha) succeeds
          const okAnswer = yield* invokeCli([
            "gate",
            "answer",
            "gate_r1",
            "--run-id",
            "run-http",
            "--port",
            "approve",
            "--comment",
            "approved via HTTP",
            "--idempotency-key",
            "http-ans-1",
            "--url",
            url,
            "--state-dir",
            stateDir,
            "--json",
          ]);
          expect(okAnswer.ok).toBe(true);
          expect(okAnswer.spans).toContain("fcktory.cli.gate.answer");
          expect(JSON.parse(okAnswer.stdout)).toMatchObject({
            runId: "run-http",
            seq: 4,
            gateId: "gate_r1",
            port: "approve",
          });

          // Cross-path idempotency with both selectedKey and comment: offline (--db) -> online (--url)
          const dbFirst = yield* invokeCli([
            "gate",
            "answer",
            "gate_r1",
            "--run-id",
            "run-cross-1",
            "--port",
            "pushback",
            "--selected-key",
            "style",
            "--comment",
            "cross path replay",
            "--idempotency-key",
            "cross-key-1",
            "--db",
            dbPath,
            "--json",
          ]);
          expect(dbFirst.ok).toBe(true);
          const httpReplay = yield* invokeCli([
            "gate",
            "answer",
            "gate_r1",
            "--run-id",
            "run-cross-1",
            "--port",
            "pushback",
            "--selected-key",
            "style",
            "--comment",
            "cross path replay",
            "--idempotency-key",
            "cross-key-1",
            "--url",
            url,
            "--json",
          ]);
          expect(httpReplay.ok).toBe(true);
          expect(JSON.parse(httpReplay.stdout).seq).toBe(JSON.parse(dbFirst.stdout).seq);

          // Cross-path idempotency reverse direction: online (--url) -> offline (--db)
          const httpFirst = yield* invokeCli([
            "gate",
            "answer",
            "gate_r1",
            "--run-id",
            "run-cross-2",
            "--port",
            "pushback",
            "--selected-key",
            "perf",
            "--comment",
            "reverse replay",
            "--idempotency-key",
            "cross-key-2",
            "--url",
            url,
            "--json",
          ]);
          expect(httpFirst.ok).toBe(true);
          const dbReplay = yield* invokeCli([
            "gate",
            "answer",
            "gate_r1",
            "--run-id",
            "run-cross-2",
            "--port",
            "pushback",
            "--selected-key",
            "perf",
            "--comment",
            "reverse replay",
            "--idempotency-key",
            "cross-key-2",
            "--db",
            dbPath,
            "--json",
          ]);
          expect(dbReplay.ok).toBe(true);
          expect(JSON.parse(dbReplay.stdout).seq).toBe(JSON.parse(httpFirst.stdout).seq);
        }),
      ),
    );
  });

  it("completes zero-slot wait -> offline gate answer (pushback + approve) -> drive resume", async () => {
    await withTempDb(async (dbPath) => {
      const policy = { visibility: "private" as const };
      const flow = seq(
        loop(
          { id: "L", maxAuto: 2, maxHuman: 2, maxTotal: 4, stallFingerprints: 1 },
          seq(
            step(customAi("impl", "@codex_dev")),
            step({
              kind: "gate",
              id: "review",
              label: "review",
              station: "control_tower",
              portJsonSchemas: { approve: STRICT_OBJ, pushback: STRICT_OBJ },
            }),
          ),
          { repeatOn: ["pushback"] },
        ),
        step({
          kind: "ship",
          id: "deliver",
          label: "deliver",
          station: "shipping_dock",
          action: "create_pr",
          capabilities: ["github_ship"],
          requiredChecks: [],
          portJsonSchemas: { shipped: STRICT_OBJ, blocked: STRICT_OBJ, conflict: STRICT_OBJ },
        }),
      );

      const seenInputs: Array<AiInput> = [];
      const shippedCalls: Array<{ readonly treeSha: string; readonly attestations: number }> = [];

      const runDriveOnce = () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const store = yield* Effect.context<Store>();
            const parts = Layer.mergeAll(
              Layer.succeed(AiExecutor, {
                run: (req) =>
                  Effect.gen(function* () {
                    seenInputs.push(req.input);
                    yield* seal(req.execId, "done", { ok: true }).pipe(
                      Effect.provide(store),
                      Effect.orDie,
                    );
                    return {
                      _tag: "submitted" as const,
                      treeSha: `tree-${seenInputs.length}`.padEnd(40, "0"),
                      tokens: 0,
                      costUsd: 0,
                    };
                  }),
                seal: () => Effect.die("unexpected seal"),
              }),
              Layer.succeed(ToolRunner, {
                fingerprint: Effect.succeed(ENV),
                check: () => Effect.die("no tool"),
              }),
              Layer.succeed(BrokerHost, {
                open: () => Effect.succeed({ handler: async () => new Response() }),
              }),
              Layer.succeed(MapSource, { keys: () => Effect.die("no map") }),
              Layer.succeed(Secrets, { capability: () => Effect.succeed("cap") }),
              Layer.succeed(GateDesk, {
                present: () => Effect.void,
              }),
              Layer.succeed(Shipper, {
                ship: (req) =>
                  Effect.sync(() => {
                    shippedCalls.push({
                      treeSha: req.treeSha,
                      attestations: req.attestations.length,
                    });
                    return { port: "shipped" as const, branch: "fcktory/z1" };
                  }),
              }),
            );
            return yield* drive("z1", "simulate").pipe(Effect.provide(parts));
          }).pipe(
            Effect.scoped,
            Effect.provide(Layer.merge(storeLayer(dbPath, "linux"), bellsLayer)),
          ),
        );

      // Start the run
      await Effect.runPromise(
        Effect.gen(function* () {
          const graph = yield* compileGraph(flow);
          yield* startRun({
            runId: "z1",
            graph,
            policy,
            cast: NON_ANTHROPIC_CAST,
            mode: "simulate",
            env: ENV,
          });
        }).pipe(Effect.provide(Layer.merge(storeLayer(dbPath, "linux"), bellsLayer))),
      );

      // 1. Drive until first gate opens (zero-slot exit)
      const firstPause = await runDriveOnce();
      expect(firstPause.run.status).toBe("running");
      expect(firstPause.run.gates.gate_r1?.status).toBe("open");

      // Over 64 KiB comment rejected without consuming key or closing gate
      const huge = "a".repeat(64 * 1024 + 1);
      const hugeRes = await Effect.runPromise(
        invokeCli([
          "gate",
          "answer",
          "gate_r1",
          "--run-id",
          "z1",
          "--port",
          "pushback",
          "--comment",
          huge,
          "--idempotency-key",
          "pb-1",
          "--db",
          dbPath,
        ]),
      );
      expect(hugeRes.ok).toBe(false);
      expect(userMsg(hugeRes.error)).toMatch(/65536|exceeds/i);
      const afterHuge = await Effect.runPromise(
        invokeCli(["gate", "show", "gate_r1", "--run-id", "z1", "--db", dbPath, "--json"]),
      );
      expect(JSON.parse(afterHuge.stdout).status).toBe("open");

      // 2. Offline pushback via CLI using the same key (not consumed by invalid comment)
      const pushbackRes = await Effect.runPromise(
        invokeCli([
          "gate",
          "answer",
          "gate_r1",
          "--run-id",
          "z1",
          "--port",
          "pushback",
          "--selected-key",
          "style",
          "--comment",
          "please rename variable",
          "--idempotency-key",
          "pb-1",
          "--db",
          dbPath,
          "--json",
        ]),
      );
      expect(pushbackRes.ok).toBe(true);

      // Idempotent replay succeeds with same seq, conflict fails
      const replayRes = await Effect.runPromise(
        invokeCli([
          "gate",
          "answer",
          "gate_r1",
          "--run-id",
          "z1",
          "--port",
          "pushback",
          "--selected-key",
          "style",
          "--comment",
          "please rename variable",
          "--idempotency-key",
          "pb-1",
          "--db",
          dbPath,
          "--json",
        ]),
      );
      expect(replayRes.ok).toBe(true);
      expect(JSON.parse(replayRes.stdout).seq).toBe(JSON.parse(pushbackRes.stdout).seq);

      const conflictRes = await Effect.runPromise(
        invokeCli([
          "gate",
          "answer",
          "gate_r1",
          "--run-id",
          "z1",
          "--port",
          "pushback",
          "--selected-key",
          "style",
          "--comment",
          "different comment",
          "--idempotency-key",
          "pb-1",
          "--db",
          dbPath,
        ]),
      );
      expect(conflictRes.ok).toBe(false);
      expect(userMsg(conflictRes.error)).toMatch(/already used differently/i);

      // 3. Resume drive -> AI runs round 2 with comment + selectedKey, stops at gate_r2
      const secondPause = await runDriveOnce();
      expect(secondPause.run.gates.gate_r2?.status).toBe("open");
      expect(seenInputs).toHaveLength(2);
      expect(seenInputs[1]!.gates).toEqual([
        {
          gateId: "gate_r1",
          nodeId: "review",
          scope: [{ kind: "loop", node: "L", iteration: 1, humanRound: 0 }],
          port: "pushback",
          selectedKey: "style",
          comment: "please rename variable",
        },
      ]);

      // Stale SHA on offline approve rejected without closing gate_r2
      const staleOffline = await Effect.runPromise(
        invokeCli([
          "gate",
          "answer",
          "gate_r2",
          "--run-id",
          "z1",
          "--port",
          "approve",
          "--source-tree-sha",
          "f".repeat(40),
          "--db",
          dbPath,
        ]),
      );
      expect(staleOffline.ok).toBe(false);
      expect(userMsg(staleOffline.error)).toMatch(/stale gate card.*sourceTreeSha/i);
      const gate2StillOpen = await Effect.runPromise(
        invokeCli(["gate", "show", "gate_r2", "--run-id", "z1", "--db", dbPath, "--json"]),
      );
      expect(gate2StillOpen.ok).toBe(true);
      expect(JSON.parse(gate2StillOpen.stdout).status).toBe("open");

      // 4. Offline approve (auto-fills sourceTreeSha from open gate & policyDigest from run.created)
      const approveRes = await Effect.runPromise(
        invokeCli([
          "gate",
          "answer",
          "gate_r2",
          "--run-id",
          "z1",
          "--port",
          "approve",
          "--comment",
          "ship it",
          "--db",
          dbPath,
          "--json",
        ]),
      );
      expect(approveRes.ok).toBe(true);

      // 5. Resume drive -> ships and completes!
      const done = await runDriveOnce();
      expect(done.run.status).toBe("completed");
      expect(shippedCalls).toHaveLength(1);
      expect(shippedCalls[0]).toEqual({
        treeSha: "tree-2".padEnd(40, "0"),
        attestations: 1,
      });
    });
  });

  it("refuses malformed gate snapshots from HTTP (--url) and SQLite (--db) with UserError instead of TypeError", async () => {
    await withTempDb(async (dbPath) => {
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* append("r-null", [created(), { type: "run.started", scope: [], data: {} }]);
          yield* append("r-risk", [created(), { type: "run.started", scope: [], data: {} }]);
          yield* WriteSql.use((sql) =>
            Effect.gen(function* () {
              yield* sql`UPDATE runs SET reduced_state_json = ${JSON.stringify({
                runId: "r-null",
                asOfSeq: 2,
                gates: { g1: null },
              })} WHERE run_id = 'r-null'`;
              yield* sql`UPDATE runs SET reduced_state_json = ${JSON.stringify({
                runId: "r-risk",
                asOfSeq: 2,
                gates: {
                  g1: {
                    scope: [],
                    nodeId: "review",
                    status: "open",
                    port: null,
                    selectedKey: null,
                    risk: { tier: "tier0" },
                  },
                },
              })} WHERE run_id = 'r-risk'`;
            }),
          );
        }).pipe(Effect.provide(Layer.merge(storeLayer(dbPath, "linux"), bellsLayer))),
      );

      for (const runId of ["r-null", "r-risk"] as const) {
        const showDb = await Effect.runPromise(
          invokeCli(["gate", "show", "g1", "--run-id", runId, "--db", dbPath]),
        );
        expect(showDb.ok).toBe(false);
        expect((showDb.error as { _tag?: string } | undefined)?._tag).toBe("UserError");
        expect(userMsg(showDb.error)).toMatch(/malformed/i);

        const listDb = await Effect.runPromise(
          invokeCli(["gate", "list", "--run-id", runId, "--db", dbPath]),
        );
        expect(listDb.ok).toBe(false);
        expect((listDb.error as { _tag?: string } | undefined)?._tag).toBe("UserError");

        const ansDb = await Effect.runPromise(
          invokeCli([
            "gate",
            "answer",
            "g1",
            "--run-id",
            runId,
            "--port",
            "pushback",
            "--db",
            dbPath,
          ]),
        );
        expect(ansDb.ok).toBe(false);
        expect((ansDb.error as { _tag?: string } | undefined)?._tag).toBe("UserError");
        expect(userMsg(ansDb.error)).toMatch(/malformed/i);
      }

      // Malformed HTTP snapshot over --url fails with structured invalid_response UserError
      const badServer = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ asOfSeq: 1, state: { runId: "r-http", gates: { g1: null } } }));
      });
      await new Promise<void>((resolve) => badServer.listen(0, "127.0.0.1", resolve));
      try {
        const addr = badServer.address() as { port: number };
        process.env.FCK_OWNER_TOKEN = OWNER_TOKEN;
        const showUrl = await Effect.runPromise(
          invokeCli([
            "gate",
            "show",
            "g1",
            "--run-id",
            "r-http",
            "--url",
            `http://127.0.0.1:${addr.port}`,
          ]),
        );
        expect(showUrl.ok).toBe(false);
        expect((showUrl.error as { _tag?: string } | undefined)?._tag).toBe("UserError");
        expect(userMsg(showUrl.error)).toMatch(/invalid_response/i);

        const ansUrl = await Effect.runPromise(
          invokeCli([
            "gate",
            "answer",
            "g1",
            "--run-id",
            "r-http",
            "--port",
            "approve",
            "--policy-digest",
            "pol-1",
            "--url",
            `http://127.0.0.1:${addr.port}`,
          ]),
        );
        expect(ansUrl.ok).toBe(false);
        expect((ansUrl.error as { _tag?: string } | undefined)?._tag).toBe("UserError");
        expect(userMsg(ansUrl.error)).toMatch(/invalid_response/i);
      } finally {
        badServer.closeAllConnections();
        await new Promise<void>((resolve) => badServer.close(() => resolve()));
      }
    });
  });
});
