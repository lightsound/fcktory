import { vi, afterAll } from "vitest";
import { NodeServices } from "@effect/platform-node";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { Console, Effect, Layer, Result } from "effect";
import { runCli } from "../../src/cli/cli.ts";
import {
  liveLayer,
  recordShipTarget,
  verifyShipTarget,
  withShipTarget,
} from "../../src/run/live-ship.ts";
import { prepareDirs } from "../../src/run/live.ts";
import { readRunSpec } from "../../src/run/run-spec.ts";
import { Shipper } from "../../src/engine/services.ts";
import { startRun } from "../../src/engine/start.ts";
import { initialEngineState } from "../../src/engine/trail.ts";
import { compileGraph } from "../../src/ir/dsl.ts";
import type { Flow } from "../../src/ir/types.ts";
import { bellsLayer } from "../../src/store/events.ts";
import { layer as storeLayer } from "../../src/store/sql.ts";
import { canStartMacBoxes } from "../support/seatbelt.ts";
import {
  CHECK_SPEC_DIGESTS,
  CREATE_PR_NODE,
  POLICY_DIGEST,
  SHIP_NODE,
  git,
  makeAttestations,
  makeTree,
  seedShipRepos,
  startMockGitHubForBareRepo,
} from "../support/ship-world.ts";

// live.ts resolves fck-stores on import. Give this worker a private root before
// importing it, and keep askpass directories inside the current test's fixture.
vi.mock("node:os", async (original) => {
  const os = await original<typeof import("node:os")>();
  const fs = await import("node:fs");
  const root = fs.mkdtempSync(os.tmpdir() + "/fck-ship-suite-");
  return { ...os, tmpdir: vi.fn(() => root) };
});
const suiteRoot = tmpdir();
afterAll(() => {
  if (basename(suiteRoot).startsWith("fck-ship-suite-"))
    rmSync(suiteRoot, { recursive: true, force: true });
});

let dir = "";
let remoteBare = "";
let keyFile = "";
let baseTreeSha = "";
let nextTreeSha = "";

beforeEach(() => {
  dir = mkdtempSync(join(suiteRoot, "fck-shipper-"));
  vi.mocked(tmpdir).mockReturnValue(dir);
  ({ remoteBare, keyFile, baseTreeSha, nextTreeSha } = seedShipRepos(dir));
});

afterEach(() => {
  vi.mocked(tmpdir).mockReturnValue(suiteRoot);
  rmSync(dir, { recursive: true, force: true });
});

const target = () => ({
  owner: "acme",
  repo: "widget",
  baseBranch: "main",
  remoteUrl: "https://github.com/acme/widget.git",
  appId: 101,
  installationId: 202,
  privateKeyFile: keyFile,
});

describe("the ship target a run records (M3-4 audit)", () => {
  it.effect("N2 removes unclaimed targets on interruption, defect, failure or empty success", () =>
    Effect.gen(function* () {
      const db = join(dir, "factory.db");
      for (const end of [
        Effect.interrupt,
        Effect.die("defect"),
        Effect.fail("failure"),
        Effect.void,
      ]) {
        let entered = false;
        const start = Effect.gen(function* () {
          yield* verifyShipTarget(db, "audit", target());
          entered = true;
          yield* end;
        });
        yield* Effect.exit(
          withShipTarget(db, "audit", target(), start).pipe(Effect.provide(storeLayer(db))),
        );
        expect(entered).toBe(true);
        expect(readdirSync(join(dir, "ship-targets"))).toEqual([]);
      }
    }),
  );

  it.effect("N2 replaces a stale target before Run creation", () =>
    Effect.gen(function* () {
      const db = join(dir, "factory.db");
      const next = { ...target(), baseBranch: "next" };
      yield* recordShipTarget(db, "audit", target());
      yield* recordShipTarget(db, "audit", next);
      yield* verifyShipTarget(db, "audit", next);
      expect(Result.isFailure(yield* Effect.result(verifyShipTarget(db, "audit", target())))).toBe(
        true,
      );
    }),
  );
});

describe("a run's ship section, from the spec to the wired Shipper", () => {
  it.effect.skipIf(!canStartMacBoxes)(
    "8. readRunSpec validates ship config/key isolation, liveLayer wires Shipper, and --resume without ship is refused",
    () =>
      Effect.gen(function* () {
        const specDir = join(dir, "spec-project");
        const repoDir = join(specDir, "repo");
        const mountDir = join(dir, "mounted-ro");
        mkdirSync(repoDir, { recursive: true });
        mkdirSync(mountDir, { recursive: true });
        // Place valid 0600 key outside repo and mounts (relative path ../app.pem from specDir).
        const keyInRepo = join(repoDir, "leaked.pem");
        const keyInMount = join(mountDir, "mounted.pem");
        const looseKey = join(dir, "loose-0644.pem");
        const validPem = generateKeyPairSync("rsa", { modulusLength: 2048 })
          .privateKey.export({ type: "pkcs8", format: "pem" })
          .toString();
        writeFileSync(keyInRepo, validPem, { mode: 0o600 });
        writeFileSync(keyInMount, validPem, { mode: 0o600 });
        writeFileSync(looseKey, validPem, { mode: 0o644 });
        chmodSync(looseKey, 0o644);

        const baseSpec = {
          flow: {
            _tag: "step",
            def: {
              kind: "ai",
              id: "impl",
              executorId: "fix",
              executorDigest: "fix",
              label: "fix",
              station: "forge",
              role: "@dev",
              workspace: "isolated_write",
              inputJsonSchema: {
                type: "object",
                properties: {},
                required: [],
                additionalProperties: false,
              },
              portJsonSchemas: {
                done: { type: "object", properties: {}, required: [], additionalProperties: false },
              },
              timeoutMs: 60_000,
            },
          },
          cast: {
            "@dev": {
              vendor: "anthropic",
              cli: "claude",
              accountId: "a",
              model: "claude-haiku-5-5",
              authProfile: "subscription",
            },
          },
          policy: { visibility: "private" },
          repo: "repo",
          instructions: { fix: "fix it" },
        };

        // Without ship: backwards compatible
        const noShipPath = join(specDir, "no-ship.json");
        writeFileSync(noShipPath, JSON.stringify(baseSpec));
        const decodedNoShip = yield* readRunSpec(noShipPath);
        expect(decodedNoShip.ship).toBeUndefined();

        // Valid ship: resolves privateKeyFile relative to spec file and accepts timeoutMs
        const validShipPath = join(specDir, "with-ship.json");
        writeFileSync(
          validShipPath,
          JSON.stringify({
            ...baseSpec,
            ship: {
              owner: "acme",
              repo: "widget",
              baseBranch: "main",
              remoteUrl: "https://github.com/acme/widget.git",
              apiBaseUrl: "https://api.github.com",
              appId: 123,
              installationId: "456",
              privateKeyFile: "../app.pem",
              enqueue: true,
              timeoutMs: 120_000,
              author: { name: "Bot", email: "bot@example.com" },
            },
          }),
        );
        const decodedShip = yield* readRunSpec(validShipPath);
        expect(decodedShip.ship).toBeDefined();
        expect(decodedShip.ship?.privateKeyFile).toBe(keyFile);
        expect(decodedShip.ship?.enqueue).toBe(true);
        expect(decodedShip.ship?.timeoutMs).toBe(120_000);

        for (const [apiBaseUrl, remoteUrl] of [
          ["https://api.github.com", "https://github.com/acme/widget"],
          ["https://git.example.org:8443/api/v3", "https://git.example.org:8443/acme/widget.git"],
        ] as const) {
          writeFileSync(
            validShipPath,
            JSON.stringify({ ...baseSpec, ship: { ...target(), apiBaseUrl, remoteUrl } }),
          );
          expect((yield* readRunSpec(validShipPath)).ship?.remoteUrl).toBe(remoteUrl);
        }
        for (const remoteUrl of [
          "https://example.invalid/acme/widget.git",
          "https://github.com/other/widget",
          "https://github.com/acme/wrong.git",
          "https://github.com/acme/widget/",
          "https://github.com:8443/acme/widget",
          "https://github.com/other/../acme/widget",
        ]) {
          writeFileSync(
            validShipPath,
            JSON.stringify({ ...baseSpec, ship: { ...target(), remoteUrl } }),
          );
          const mismatch = yield* Effect.result(readRunSpec(validShipPath));
          expect(Result.isFailure(mismatch) && mismatch.failure.userMessage, remoteUrl).toContain(
            "ship.remoteUrl",
          );
        }

        // Invalid ship specs refused early (including unsafe int 1e30, bad author, 0644 key, key in repo/mount, missing key)
        for (const badSpec of [
          {
            ...baseSpec,
            ship: {
              owner: "../evil",
              repo: "widget",
              baseBranch: "main",
              remoteUrl: "https://github.com/acme/widget.git",
              appId: 1,
              installationId: 2,
              privateKeyFile: "../app.pem",
            },
          },
          {
            ...baseSpec,
            ship: {
              owner: "acme",
              repo: "widget",
              baseBranch: "main",
              remoteUrl: "ext::sh -c id",
              appId: 1,
              installationId: 2,
              privateKeyFile: "../app.pem",
            },
          },
          {
            ...baseSpec,
            ship: {
              owner: "acme",
              repo: "widget",
              baseBranch: "main",
              remoteUrl: "https://github.com/acme/widget.git",
              apiBaseUrl: "http://api.github.com",
              appId: 1,
              installationId: 2,
              privateKeyFile: "../app.pem",
            },
          },
          {
            ...baseSpec,
            ship: {
              owner: "acme",
              repo: "widget",
              baseBranch: "bad..branch",
              remoteUrl: "https://github.com/acme/widget.git",
              appId: 1,
              installationId: 2,
              privateKeyFile: "../app.pem",
            },
          },
          {
            ...baseSpec,
            ship: {
              owner: "acme",
              repo: "widget",
              baseBranch: "main",
              remoteUrl: "https://github.com/acme/widget.git",
              appId: 1e30,
              installationId: 2,
              privateKeyFile: "../app.pem",
            },
          },
          {
            ...baseSpec,
            ship: {
              owner: "acme",
              repo: "widget",
              baseBranch: "main",
              remoteUrl: "https://github.com/acme/widget.git",
              appId: 1,
              installationId: 2,
              privateKeyFile: "./repo/leaked.pem",
            },
          },
          {
            ...baseSpec,
            claude: { mounts: [{ host: mountDir }] },
            ship: {
              owner: "acme",
              repo: "widget",
              baseBranch: "main",
              remoteUrl: "https://github.com/acme/widget.git",
              appId: 1,
              installationId: 2,
              privateKeyFile: keyInMount,
            },
          },
          {
            ...baseSpec,
            ship: {
              owner: "acme",
              repo: "widget",
              baseBranch: "main",
              remoteUrl: "https://github.com/acme/widget.git",
              appId: 1,
              installationId: 2,
              privateKeyFile: looseKey,
            },
          },
          {
            ...baseSpec,
            ship: {
              owner: "acme",
              repo: "widget",
              baseBranch: "main",
              remoteUrl: "https://github.com/acme/widget.git",
              appId: 1,
              installationId: 2,
              privateKeyFile: "../missing.pem",
            },
          },
          {
            ...baseSpec,
            ship: {
              owner: "acme",
              repo: "widget",
              baseBranch: "main",
              remoteUrl: "https://github.com/acme/widget.git",
              appId: 1,
              installationId: 2,
              privateKeyFile: "../app.pem",
              author: { name: "Bot <bot@example.com>", email: "bot@example.com" },
            },
          },
          {
            ...baseSpec,
            flow: { _tag: "step", def: { ...CREATE_PR_NODE, requiredChecks: [] } },
            ship: {
              owner: "acme",
              repo: "widget",
              baseBranch: "main",
              remoteUrl: "https://github.com/acme/widget.git",
              appId: 1,
              installationId: 2,
              privateKeyFile: "../app.pem",
              enqueue: true,
            },
          },
        ]) {
          const badPath = join(specDir, `bad-${Math.random().toString(36).slice(2)}.json`);
          writeFileSync(badPath, JSON.stringify(badSpec));
          const r = yield* Effect.result(readRunSpec(badPath));
          expect(Result.isFailure(r), `expected refusal for ${JSON.stringify(badSpec.ship)}`).toBe(
            true,
          );
        }

        // Circular symlink privateKeyFile and control-char repo must return typed UserError (never uncaught Defect).
        const loopLink = join(dir, "loop.pem");
        symlinkSync(loopLink, loopLink);
        for (const defectCandidate of [
          {
            ...baseSpec,
            ship: {
              owner: "acme",
              repo: "widget",
              baseBranch: "main",
              remoteUrl: "https://github.com/acme/widget.git",
              appId: 1,
              installationId: 2,
              privateKeyFile: loopLink,
            },
          },
          {
            ...baseSpec,
            repo: "repo\t1",
            ship: {
              owner: "acme",
              repo: "widget",
              baseBranch: "main",
              remoteUrl: "https://github.com/acme/widget.git",
              appId: 1,
              installationId: 2,
              privateKeyFile: "../app.pem",
            },
          },
        ]) {
          const p = join(specDir, `err-${Math.random().toString(36).slice(2)}.json`);
          writeFileSync(p, JSON.stringify(defectCandidate));
          const r = yield* Effect.result(readRunSpec(p));
          expect(Result.isFailure(r)).toBe(true);
          if (Result.isFailure(r)) expect(r.failure._tag).toBe("UserError");
        }

        // prepareDirs refuses ship.privateKeyFile inside box-shared directories (e.g. dirs.work)
        // AND inside implicit box read-only mounts (e.g. macNodeMounts on macOS).
        const stateDir = join(dir, "live-state");
        const dirs = {
          db: join(stateDir, "control", "factory.db"),
          trees: join(stateDir, "control", "trees.git"),
          scratch: join(stateDir, "control", "scratch"),
          work: join(stateDir, "work"),
          homes: join(stateDir, "homes"),
          broker: join(stateDir, "broker"),
          checks: join(stateDir, "checks"),
          reports: join(stateDir, "control", "reports"),
          deps: join(stateDir, "deps"),
        };
        const prepRefused = yield* Effect.result(
          prepareDirs({
            platform: "mac",
            state: stateDir,
            dirs,
            repo: undefined,
            resume: false,
            shipPrivateKeyFile: join(dirs.work, "key.pem"),
          }),
        );
        expect(Result.isFailure(prepRefused)).toBe(true);

        const prepSeatbeltUsr = yield* Effect.result(
          prepareDirs({
            platform: "mac",
            state: stateDir,
            dirs,
            repo: undefined,
            resume: false,
            shipPrivateKeyFile: "/usr/local/etc/fcktory/app.pem",
          }),
        );
        expect(Result.isFailure(prepSeatbeltUsr)).toBe(true);

        const nodePrefix = dirname(dirname(realpathSync(process.execPath)));
        if (!["/usr", "/bin", "/sbin", "/System"].some((sys) => nodePrefix.startsWith(sys))) {
          const prepImplicitMount = yield* Effect.result(
            prepareDirs({
              platform: "mac",
              state: stateDir,
              dirs,
              repo: undefined,
              resume: false,
              shipPrivateKeyFile: join(nodePrefix, "secret.pem"),
            }),
          );
          expect(Result.isFailure(prepImplicitMount)).toBe(true);
        }

        for (const d of [
          join(stateDir, "control"),
          dirs.scratch,
          dirs.work,
          dirs.homes,
          dirs.broker,
          dirs.checks,
          dirs.reports,
        ]) {
          mkdirSync(d, { recursive: true });
        }

        const quietConsole: Console.Console = Object.assign(Object.create(console), {
          log: () => undefined,
          error: () => undefined,
        });

        // New run with a ship node in flow but no ship section in spec is refused BEFORE creating state.
        const noShipForShipFlowPath = join(specDir, "ship-flow-no-ship.json");
        writeFileSync(
          noShipForShipFlowPath,
          JSON.stringify({
            ...baseSpec,
            flow: { _tag: "step", def: { ...CREATE_PR_NODE, requiredChecks: [] } },
          }),
        );
        const newNoShip = yield* Effect.result(
          runCli([
            "run",
            "--spec",
            noShipForShipFlowPath,
            "--state-dir",
            join(dir, "unused-state"),
            "--driver",
            "mac",
            "--claude",
            "/opt/claude",
          ]).pipe(
            Effect.provide(NodeServices.layer),
            Effect.provideService(Console.Console, quietConsole),
          ),
        );
        expect(Result.isFailure(newNoShip)).toBe(true);
        if (Result.isFailure(newNoShip)) {
          const msg = String(
            (newNoShip.failure as { userMessage?: string }).userMessage ?? newNoShip.failure,
          );
          expect(msg).toMatch(/ship section is required/);
        }

        // Resuming a recorded run that has a ship node:
        // (a) without --spec -> refused; (b) with conflicting ship.enqueue -> refused; (c) with mismatched ship target -> refused.
        const shipFlow: Flow = {
          _tag: "step",
          def: { ...SHIP_NODE, requiredChecks: [] },
        };
        const shipGraph = yield* compileGraph(shipFlow);
        yield* recordShipTarget(dirs.db, "run-resume-needs-ship", target());
        yield* withShipTarget(
          dirs.db,
          "run-resume-needs-ship",
          {
            owner: "acme",
            repo: "widget-a",
            baseBranch: "main",
            remoteUrl: "https://github.com/acme/widget-a.git",
            appId: 1,
            installationId: 2,
            privateKeyFile: keyFile,
          },
          startRun({
            runId: "run-resume-needs-ship",
            graph: shipGraph,
            cast: {
              "@dev": {
                vendor: "anthropic",
                cli: "claude",
                accountId: "a",
                model: "claude-haiku-5-5",
                authProfile: "subscription",
              },
            },
            policy: { visibility: "private" },
            mode: "live",
            env: { baseTreeSha, toolchainDigest: "tc-1", depsDigest: "dep-1" },
          }),
        ).pipe(Effect.provide(Layer.merge(storeLayer(dirs.db), bellsLayer)));
        const shortBroker = mkdtempSync("/tmp/fck-b-");
        try {
          const resumeNoSpec = yield* Effect.result(
            runCli([
              "run",
              "--resume",
              "run-resume-needs-ship",
              "--state-dir",
              stateDir,
              "--broker-dir",
              shortBroker,
              "--driver",
              "mac",
              "--claude",
              "/opt/claude",
            ]).pipe(
              Effect.provide(NodeServices.layer),
              Effect.provideService(Console.Console, quietConsole),
            ),
          );
          expect(Result.isFailure(resumeNoSpec)).toBe(true);
          if (Result.isFailure(resumeNoSpec)) {
            const msg = String(
              (resumeNoSpec.failure as { userMessage?: string }).userMessage ??
                resumeNoSpec.failure,
            );
            expect(msg).toMatch(/contains a ship node.*--spec/);
          }

          // Conflicting enqueue=false against recorded action="enqueue_merge"
          const wrongEnqueueSpec = join(specDir, "resume-wrong-enqueue.json");
          writeFileSync(
            wrongEnqueueSpec,
            JSON.stringify({
              ...baseSpec,
              ship: {
                owner: "acme",
                repo: "widget-a",
                baseBranch: "main",
                remoteUrl: "https://github.com/acme/widget-a.git",
                appId: 1,
                installationId: 2,
                privateKeyFile: "../app.pem",
                enqueue: false,
              },
            }),
          );
          const resumeWrongEnqueue = yield* Effect.result(
            runCli([
              "run",
              "--resume",
              "run-resume-needs-ship",
              "--spec",
              wrongEnqueueSpec,
              "--state-dir",
              stateDir,
              "--broker-dir",
              shortBroker,
              "--driver",
              "mac",
              "--claude",
              "/opt/claude",
            ]).pipe(
              Effect.provide(NodeServices.layer),
              Effect.provideService(Console.Console, quietConsole),
            ),
          );
          expect(Result.isFailure(resumeWrongEnqueue)).toBe(true);
          if (Result.isFailure(resumeWrongEnqueue)) {
            const msg = String(
              (resumeWrongEnqueue.failure as { userMessage?: string }).userMessage ??
                resumeWrongEnqueue.failure,
            );
            expect(msg).toMatch(/conflicts with ship\.enqueue/);
          }

          // Mismatched ship target (repo B instead of recorded repo A)
          const wrongTargetSpec = join(specDir, "resume-wrong-target.json");
          writeFileSync(
            wrongTargetSpec,
            JSON.stringify({
              ...baseSpec,
              ship: {
                owner: "acme",
                repo: "widget-b",
                baseBranch: "main",
                remoteUrl: "https://github.com/acme/widget-b.git",
                appId: 1,
                installationId: 2,
                privateKeyFile: "../app.pem",
                enqueue: true,
              },
            }),
          );
          const resumeWrongTarget = yield* Effect.result(
            runCli([
              "run",
              "--resume",
              "run-resume-needs-ship",
              "--spec",
              wrongTargetSpec,
              "--state-dir",
              stateDir,
              "--broker-dir",
              shortBroker,
              "--driver",
              "mac",
              "--claude",
              "/opt/claude",
            ]).pipe(
              Effect.provide(NodeServices.layer),
              Effect.provideService(Console.Console, quietConsole),
            ),
          );
          expect(Result.isFailure(resumeWrongTarget)).toBe(true);
          if (Result.isFailure(resumeWrongTarget)) {
            const msg = String(
              (resumeWrongTarget.failure as { userMessage?: string }).userMessage ??
                resumeWrongTarget.failure,
            );
            expect(msg).toMatch(/does not match its recorded ship target/);
          }

          // Fail-closed when ship target file is missing, case-safe runId hashing on APFS, and author mismatch check.
          const shipA = {
            owner: "acme",
            repo: "widget-a",
            baseBranch: "main",
            remoteUrl: "https://github.com/acme/widget-a.git",
            appId: 1,
            installationId: 2,
            privateKeyFile: keyFile,
          };
          const shipB = {
            ...shipA,
            repo: "widget-b",
            remoteUrl: "https://github.com/acme/widget-b.git",
          };
          expect(
            Result.isFailure(
              yield* Effect.result(recordShipTarget(dirs.db, "run-resume-needs-ship", shipB)),
            ),
          ).toBe(true);
          yield* verifyShipTarget(dirs.db, "run-resume-needs-ship", shipA);
          const missingTarget = yield* Effect.result(
            verifyShipTarget(dirs.db, "run-never-recorded", shipA),
          );
          expect(Result.isFailure(missingTarget)).toBe(true);
          // Case-variant runIds ("Run-Case-1" vs "run-case-1") must not overwrite each other on macOS APFS.
          yield* recordShipTarget(dirs.db, "Run-Case-1", shipA);
          yield* recordShipTarget(dirs.db, "run-case-1", shipB);
          expect(
            Result.isSuccess(yield* Effect.result(verifyShipTarget(dirs.db, "Run-Case-1", shipA))),
          ).toBe(true);
          expect(
            Result.isSuccess(yield* Effect.result(verifyShipTarget(dirs.db, "run-case-1", shipB))),
          ).toBe(true);
          expect(
            Result.isFailure(yield* Effect.result(verifyShipTarget(dirs.db, "Run-Case-1", shipB))),
          ).toBe(true);
          // Changing ship.author on resume must also be rejected.
          expect(
            Result.isFailure(
              yield* Effect.result(
                verifyShipTarget(dirs.db, "Run-Case-1", {
                  ...shipA,
                  author: { name: "Other Bot", email: "other@example.com" },
                }),
              ),
            ),
          ).toBe(true);
        } finally {
          rmSync(shortBroker, { recursive: true, force: true });
        }

        // Verify liveLayer keeps noPart("shipping") when ship is omitted, and provides real Shipper when present.
        const env = { baseTreeSha, toolchainDigest: "tc-1", depsDigest: "dep-1" };
        const req = {
          scope: [] as const,
          state: initialEngineState("run-live-layer"),
          runId: "run-live-layer",
          node: SHIP_NODE,
          treeSha: nextTreeSha,
          baseTreeSha,
          attestations: makeAttestations(nextTreeSha, env),
          policyDigest: POLICY_DIGEST,
          env,
          checkSpecDigests: CHECK_SPEC_DIGESTS,
        };
        const defaultLayer = liveLayer({
          platform: "mac",
          dirs,
          controller: { id: "ctl-test", leaseMs: 30_000 },
          workerUid: undefined,
          claude: "/opt/claude",
          gitleaks: "/opt/gitleaks",
          tokenFile: join(dir, "tok"),
          reserve: 0.2,
          toolchain: undefined,
          lockfile: null,
          claudeOptions: {},
          say: () => Effect.void,
        });
        const defaultShipRes = yield* Effect.result(
          Effect.flatMap(Shipper, (s) => s.ship(req)).pipe(Effect.provide(defaultLayer)),
        );
        expect(Result.isFailure(defaultShipRes)).toBe(true);
        if (Result.isFailure(defaultShipRes)) {
          expect("reason" in defaultShipRes.failure ? defaultShipRes.failure.reason : "").toContain(
            "shipping is not part of M2",
          );
        }

        const gh = yield* Effect.promise(() =>
          startMockGitHubForBareRepo("acme", "widget", remoteBare),
        );
        try {
          git(dirs.trees, ["init", "--bare", "--initial-branch=main", dirs.trees]);
          makeTree(dirs.trees, { "README.md": "hello\n" });
          makeTree(dirs.trees, { "README.md": "hello\n", "src/app.ts": "export const x = 1;\n" });

          const wiredLayer = liveLayer({
            platform: "mac",
            dirs,
            controller: { id: "ctl-test", leaseMs: 30_000 },
            workerUid: undefined,
            claude: "/opt/claude",
            gitleaks: "/opt/gitleaks",
            tokenFile: join(dir, "tok"),
            reserve: 0.2,
            toolchain: undefined,
            lockfile: null,
            claudeOptions: {},
            ship: {
              owner: "acme",
              repo: "widget",
              baseBranch: "main",
              remoteUrl: `file://${remoteBare}`,
              allowLocalRemote: true,
              apiBaseUrl: gh.baseUrl,
              appId: 101,
              installationId: 202,
              privateKeyFile: keyFile,
              enqueue: true,
            },
            say: () => Effect.void,
          });
          const wiredRes = yield* Effect.flatMap(Shipper, (s) => s.ship(req)).pipe(
            Effect.provide(wiredLayer),
          );
          expect(wiredRes.port).toBe("shipped");
          expect(wiredRes.prNumber).toBe(10);
        } finally {
          yield* Effect.promise(() => gh.close());
        }
      }),
  );
});
